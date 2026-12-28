import express from "express";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Billing } from "./billing.js";
import { openDb, now, type DB, type UserRow } from "./db.js";
import { payingSql } from "./plans.js";
import { ACCOUNT_DAYS, retain } from "./retention.js";
import { UserSession } from "./session.js";
import { Lifecycle } from "./lifecycle.js";
import { checkTeams, endOwn, invite, invitesFor, join, mountTeams, reconcileTeams, seats, teamLabel, teamOf, teamSection } from "./teams.js";

const DAY = 86400;
const mk = () => {
  const db = openDb(":memory:");
  const user = (id: string, plan = "free", sub: string | null = plan === "free" ? null : `sub_${id}`) => db.prepare(
    "INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, `g-${id}`, `${id}@example.com`, plan, sub ? `cus_${id}` : null, sub, now());
  const row = (id: string) => db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
  const add = (owner: string, member: string) => { invite(db, owner, `${member}@example.com`); join(db, member, invitesFor(db, `${member}@example.com`)[0]!.id); };
  const call = (id: string, cid: string, daysAgo = 0) => db.prepare("INSERT INTO tool_calls (at, user_id, customer_id, tool, ok, ms, bytes) VALUES (?, ?, ?, 'account_overview', 1, 1, 1)")
    .run(now() - daysAgo * DAY, id, cid);
  const reach: Record<string, string[]> = {};
  const load = (id: string, o: { chatgpt?: boolean } = {}) => {
    const s = UserSession.load({ db, baseUrl: "http://x", google: { clientId: "c", clientSecret: "s" }, encryptionKey: Buffer.alloc(32, 2),
      freeAccounts: 1, proAccounts: 5, agencyAccounts: 25, proEmails: new Set(), billingLink: (k: string, u: string) => `http://x/${k}/${u}` } as never, id, o);
    s.accounts = async () => (reach[id] ?? []).map((customerId) => ({ customerId, name: customerId, currency: "USD", manager: false, loginCustomerId: null }));
    return s;
  };
  return { db, user, row, add, call, load, reach };
};
const A = (n: number) => `100000000${n}`;
const why = (db: DB) => (db.prepare("SELECT ended_why w FROM team_members ORDER BY id").all() as { w: string | null }[]).map((r) => r.w);

describe("team seats", () => {
  it("only a paying Pro or Agency owner can invite, up to the plan's logins", () => {
    const { db, user } = mk();
    user("free"); user("plus", "plus"); user("comp", "pro", null); user("pro", "pro"); user("ag", "agency"); user("ag75", "agency75");
    for (const id of ["free", "plus", "comp"]) expect(() => invite(db, id, "x@example.com")).toThrow("no extra logins");
    invite(db, "pro", " Mate@Example.com ");
    expect(seats(db, "pro")).toMatchObject({ included: 2, used: 2, rows: [{ email: "mate@example.com" }] });
    expect(() => invite(db, "pro", "mate@example.com")).toThrow("already");
    expect(() => invite(db, "pro", "two@example.com")).toThrow("All 2");
    for (const id of ["ag", "ag75"]) {
      for (let i = 0; i < 4; i++) invite(db, id, `m${i}@example.com`);
      expect(() => invite(db, id, "m5@example.com")).toThrow("All 5");
    }
  });

  it("refuses a bad or own address, and more than 10 invitations a day", () => {
    const { db, user } = mk();
    user("o", "pro");
    for (const bad of ["", "nope", "a@b", "a@b.com,c@d.com", "a b@c.com", "<a@b.com>"]) expect(() => invite(db, "o", bad)).toThrow("email address");
    expect(() => invite(db, "o", "O@example.com")).toThrow("your own");
    for (let i = 0; i < 10; i++) { invite(db, "o", `m${i}@example.com`); endOwn(db, { id: "o", email: "o@example.com" }, seats(db, "o")!.rows[0]!.id); }
    expect(() => invite(db, "o", "m11@example.com")).toThrow("daily limit");
  });

  it("joins only as the invited address, only from Free, and only once", () => {
    const { db, user, row } = mk();
    user("o", "agency"); user("m"); user("thief"); user("payer", "plus");
    invite(db, "o", "m@example.com"); invite(db, "o", "payer@example.com");
    const id = invitesFor(db, "M@example.com")[0]!.id;
    expect(() => join(db, "thief", id)).toThrow("no longer open");
    expect(row("thief").plan).toBe("free");
    expect(() => join(db, "payer", invitesFor(db, "payer@example.com")[0]!.id)).toThrow("End that plan first");
    expect(row("payer")).toMatchObject({ plan: "plus", stripe_sub: "sub_payer" });
    join(db, "m", id);
    expect(row("m").plan).toBe("agency");
    expect(() => join(db, "m", id)).toThrow("no longer open");
    user("o2", "pro"); invite(db, "o2", "m@example.com");
    expect(() => join(db, "m", invitesFor(db, "m@example.com")[0]!.id)).toThrow("already on Agency");
    expect(teamLabel(db, "m")).toBe("on o@example.com's plan");
    expect(teamLabel(db, "o")).toBe("owner, with m@example.com, payer@example.com (invited)");
  });

  it("never counts a member as a subscriber, even one with an old ended subscription", async () => {
    const { db, user, row, add } = mk();
    user("o", "pro"); user("ex", "free", "sub_old");
    add("o", "ex");
    expect(row("ex")).toMatchObject({ plan: "pro", stripe_sub: null, stripe_customer: "cus_ex" });
    expect((db.prepare(`SELECT id FROM users WHERE ${payingSql()}`).all() as { id: string }[]).map((r) => r.id)).toEqual(["o"]);
    endOwn(db, row("ex"), 1);
    expect(row("ex")).toMatchObject({ plan: "free", paid_ended_at: null });  // not a lost subscription in the reports
  });

  it("lets only the owner remove, the member leave and the invitee decline", () => {
    const { db, user, row, add } = mk();
    user("o", "agency"); user("m"); user("i"); user("x");
    add("o", "m"); invite(db, "o", "i@example.com");
    endOwn(db, row("x"), 1); endOwn(db, row("m"), 2); endOwn(db, row("i"), 1);
    expect(why(db)).toEqual([null, null]);
    endOwn(db, row("i"), 2); endOwn(db, row("m"), 1);
    expect(why(db)).toEqual(["left", "declined"]);
    expect([row("m").plan, row("o").plan]).toEqual(["free", "agency"]);
    add("o", "m"); endOwn(db, row("o"), 3);
    expect(why(db)[2]).toBe("removed");
    expect(row("m").plan).toBe("free");
  });
});

describe("the owner's plan moves", () => {
  const setup = () => {
    const t = mk();
    const subs = new Map<string, { status: string; price: string }>(), sessions: unknown[] = [];
    const stripe = (async (u: string, init?: RequestInit) => {
      const p = new URL(String(u)).pathname.replace("/v1/", ""), json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (p === "checkout/sessions" && init?.method === "POST") return json({ url: "https://checkout.test/new" });
      if (p === "checkout/sessions") return json({ data: sessions });
      if (p.startsWith("subscriptions/")) { const s = subs.get(p.split("/")[1]!); return s ? json({ status: s.status, items: { data: [{ price: { id: s.price }, current_period_end: now() + DAY }] } }) : json({}, 404); }
      if (p === "billing_portal/sessions") return json({ url: "https://portal.test" });
      return json({ data: [] });
    }) as typeof fetch;
    const switches: string[] = [];
    const billing = new Billing({ db: t.db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), fetch: stripe, onSwitch: (id) => { switches.push(id); },
      stripe: { secretKey: "sk", proPriceId: "pro", agencyPriceId: "agency", plusPriceId: "plus" } });
    return { ...t, subs, sessions, billing, switches };
  };

  it("carries members up and down, drops the last in when seats shrink, and ends the team with the plan", async () => {
    const { db, user, row, add, subs, billing, switches } = setup();
    user("o", "pro"); user("a"); user("b");
    subs.set("sub_o", { status: "active", price: "pro" });
    add("o", "a");
    await billing.sweep();
    expect(row("a").plan).toBe("pro");  // the sweep leaves a member alone
    subs.set("sub_o", { status: "active", price: "agency" });
    await billing.sweep();
    expect(row("a").plan).toBe("agency");
    add("o", "b"); invite(db, "o", "c@example.com");
    subs.set("sub_o", { status: "past_due", price: "pro" });
    await billing.sweep();
    expect([row("a").plan, row("b").plan]).toEqual(["pro", "free"]);
    expect(why(db)).toEqual([null, "plan_ended", "plan_ended"]);
    expect(switches).toEqual(["o", "o"]);  // alerts are about the owner only
    subs.set("sub_o", { status: "canceled", price: "pro" });
    await billing.sweep();
    expect([row("o").plan, row("a").plan]).toEqual(["free", "free"]);
    expect(teamOf(db, "a")).toBeNull();
  });

  it("a member who buys their own plan checks out (never the portal), keeps it, and frees the seat", async () => {
    const { db, user, row, add, subs, sessions, billing } = setup();
    user("o", "pro"); user("m", "free", "sub_old");
    subs.set("sub_o", { status: "active", price: "pro" }); subs.set("sub_new", { status: "active", price: "agency" });
    add("o", "m");
    const app = express(); billing.mount(app, (h, b) => h + b);
    const server = app.listen(0); await new Promise((r) => server.once("listening", r));
    const hop = await fetch(billing.link("agency", "m")!.replace("http://x", `http://localhost:${(server.address() as AddressInfo).port}`), { redirect: "manual" });
    server.close();
    expect(hop.headers.get("location")).toBe("https://checkout.test/new");
    sessions.push({ status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "m", customer: "cus_m", subscription: "sub_new", amount_total: 4900 });
    await billing.sweep();
    expect(row("m")).toMatchObject({ plan: "agency", stripe_sub: "sub_new" });
    expect(why(db)).toEqual(["own_plan"]);
    expect(seats(db, "o")!.used).toBe(1);
  });

  it("lapses an invitation after 30 days and erases the address 90 days after it ends", () => {
    const { db, user } = mk();
    user("o", "pro"); invite(db, "o", "m@example.com");
    db.prepare("UPDATE team_members SET invited_at = ?").run(now() - 31 * DAY);
    expect(invitesFor(db, "m@example.com")).toEqual([]);
    reconcileTeams(db);
    expect(why(db)).toEqual(["expired"]);
    reconcileTeams(db, now() + 89 * DAY);
    expect(db.prepare("SELECT email FROM team_members").get()).toEqual({ email: "m@example.com" });
    reconcileTeams(db, now() + 91 * DAY);
    expect(db.prepare("SELECT email FROM team_members").get()).toEqual({ email: "" });
  });

  it("deletes a removed user's team rows, on either side", async () => {
    const { db, user, add } = mk();
    user("o", "agency"); user("m"); user("n"); add("o", "m"); add("o", "n");
    // Their address changed after joining, so only member_id finds the row.
    db.prepare("UPDATE users SET email = 'new@example.com', created_at = 1, last_seen_at = ? WHERE id = 'm'").run(now() - (ACCOUNT_DAYS + 1) * DAY);
    await retain({ db, encryptionKey: Buffer.alloc(32, 1), internalEmails: new Set() });
    expect(db.prepare("SELECT member_id FROM team_members").all()).toEqual([{ member_id: "n" }]);
  });
});

describe("the shared account limit", () => {
  it("counts an account both use once, and a member's use only from when they joined", () => {
    const { db, user, add, call, load } = mk();
    user("o", "pro"); user("m");
    call("m", A(9), 2);                       // before joining
    add("o", "m");
    db.prepare("UPDATE team_members SET joined_at = ?").run(now() - DAY);
    call("o", A(1)); call("o", A(2)); call("m", A(1)); call("m", A(3)); call("m", "mc:7");
    expect(load("o").accountsInUse().sort()).toEqual([A(1), A(2), A(3)]);
    expect(load("m").accountsInUse().sort()).toEqual([A(1), A(2), A(3)]);
    expect(load("o").plan()).toMatchObject({ accounts_used_only_by_teammates: 1, merchant_center_accounts_in_use: [], merchant_center_accounts_used_only_by_teammates: 1 });
  });

  it("refuses a sixth account across the team without naming a teammate's, and offers a member nothing to buy", async () => {
    const { user, add, call, load, reach } = mk();
    user("o", "pro"); user("m"); add("o", "m");
    for (const n of [1, 2, 3, 4]) call("o", A(n));
    call("m", A(5));
    reach.m = [A(5), A(6)]; reach.o = [A(1), A(2), A(3), A(4), A(6)];
    for (const o of [{}, { chatgpt: true }]) {
      const e = await load("m", o).checkAccount(A(6)).then(() => null, (x) => x);
      const said = `${e.message} ${JSON.stringify(e.detail)}`;
      expect(e.message).toContain("Plan limit:");
      expect(e.message).toContain("4 only teammates have used");
      for (const n of [1, 2, 3, 4]) expect(said).not.toContain(A(n));
      expect(said).toContain(A(5));
      expect(e.detail).toMatchObject({ used_only_by_teammates: 4 });
      expect(e.detail).not.toHaveProperty("upgrade");
      expect(e.message).toContain("its owner manages it");
    }
    const owner = await load("o").checkAccount(A(6)).then(() => null, (x) => x);
    expect(`${owner.message} ${JSON.stringify(owner.detail)}`).not.toContain(A(5));
    expect(owner.detail.upgrade).toMatchObject({ plan: "agency" });
    (await load("m").checkAccount(A(5)))();   // what's already in use stays open
  });

  it("holds the limit when two teammates take the last slot at once", async () => {
    const { user, add, call, load, reach } = mk();
    user("o", "pro"); user("m"); add("o", "m");
    for (const n of [1, 2, 3, 4]) call("o", A(n));
    reach.o = [A(5)]; reach.m = [A(6)];
    const got = await Promise.allSettled([load("o").checkAccount(A(5)), load("m").checkAccount(A(6))]);
    expect(got.map((g) => g.status)).toEqual(["fulfilled", "rejected"]);
    (got[0] as PromiseFulfilledResult<() => void>).value();
    (await load("m").checkAccount(A(6)))();   // released: the slot is open again
  });

  it("holds the limit when a new team's first calls all land at once", async () => {
    // The first call of an unused plan waits on Google's account list, so only one queue per plan keeps the count right.
    const { user, add, load, reach } = mk();
    user("o", "pro"); user("m"); add("o", "m");
    reach.o = [1, 2, 3, 4, 5].map(A); reach.m = [A(6)];
    const got = await Promise.allSettled([...reach.o.map((c) => load("o").checkAccount(c)), load("m").checkAccount(A(6))]);
    expect(got.map((g) => g.status)).toEqual([...Array(5).fill("fulfilled"), "rejected"]);
    for (const g of got) if (g.status === "fulfilled") g.value();
  });

  it("gives someone who leaves with several accounts the choice of which Free keeps", () => {
    const { db, user, row, add, call, load } = mk();
    user("o", "pro"); user("m"); add("o", "m");
    db.prepare("UPDATE team_members SET joined_at = ?").run(now() - 5 * DAY);
    call("m", A(1), 2); call("m", A(2), 1); call("o", A(3), 1);
    endOwn(db, row("m"), 1);
    expect(load("m").accountWindow().afterPaid).toBeGreaterThan(0);
    expect(load("m").accountsInUse()).toEqual([]);
    expect(load("o").accountsInUse()).toEqual([A(3)]);
  });

  it("billing says what each side can do", () => {
    const { db, user, add, load } = mk();
    user("o", "pro"); user("m"); user("i");
    expect(load("m").plan()).not.toHaveProperty("team_invitation");
    invite(db, "o", "m@example.com");
    for (const o of [{}, { chatgpt: true }]) expect(load("m", o).plan()).toHaveProperty("team_invitation");
    endOwn(db, { id: "o", email: "" }, 1); add("o", "m");
    const m = load("m").plan();
    expect(m).toMatchObject({ plan: "pro", accounts_included: 5, team: { role: "member" } });
    for (const k of ["manage_billing", "complimentary", "agency_upgrade_url", "upgrade_url"]) expect(m).not.toHaveProperty(k);
    expect(load("o").plan()).toMatchObject({ manage_billing: "http://x/billing/o", team: { role: "owner", logins_included: 2, logins_in_use: 2 } });
    expect(load("m", { chatgpt: true }).plan()).toMatchObject({ team: { role: "member" } });
  });
});

describe("/account/team", () => {
  it("invites, joins and removes over HTTP; refuses signed-out visitors and an admin logged in as the user", async () => {
    const { db, user, row } = mk();
    user("o", "pro"); user("m");
    let who: { u: UserRow; by: string | null } | undefined, ok = true;
    const mails: any[] = [];
    const app = express();
    mountTeams(app, { db, baseUrl: "http://x", mail: { apiKey: "k", from: "f", replyTo: "r" }, signedIn: () => who, page: (h, b) => h + b,
      mailFetch: (async (_u: string, i: RequestInit) => { mails.push(JSON.parse(String(i.body))); return new Response("{}", { status: ok ? 200 : 500 }); }) as typeof fetch });
    const server = app.listen(0); await new Promise((r) => server.once("listening", r));
    const post = (path: string, body: Record<string, string>) => fetch(`http://localhost:${(server.address() as AddressInfo).port}/account/team/${path}`,
      { method: "POST", body: new URLSearchParams(body), redirect: "manual" });
    try {
      expect((await post("invite", { email: "m@example.com" })).headers.get("location")).toBe("/account");
      who = { u: row("o"), by: "admin@x" };
      expect((await post("invite", { email: "m@example.com" })).status).toBe(403);
      expect([mails.length, seats(db, "o")!.used]).toEqual([0, 1]);
      who = { u: row("o"), by: null };
      expect((await post("invite", { email: "m@example.com" })).status).toBe(303);
      expect(mails[0]).toMatchObject({ to: ["m@example.com"], reply_to: "r" });
      expect(mails[0].text).toContain("o@example.com invited you");
      expect((await post("invite", { email: "<script>@x.com" })).status).toBe(400);
      expect(teamSection(db, row("o"))).toContain("(invited)");
      expect(teamSection(db, row("o"), true)).not.toContain("<form");
      who = { u: row("m"), by: null };
      expect(teamSection(db, row("m"))).toContain(">Join<");
      expect((await post("join", { id: "nonsense" })).status).toBe(400);
      expect((await post("join", { id: "1" })).status).toBe(303);
      expect(row("m").plan).toBe("pro");
      expect(teamSection(db, row("m"))).toContain("Leave this plan");
      who = { u: row("o"), by: null };
      await post("end", { id: "1" });
      expect(row("m").plan).toBe("free");
      expect(teamSection(db, row("m"))).toBe("");
      ok = false;
      const failed = await post("invite", { email: "z@example.com" });
      expect([failed.status, await failed.text()]).toEqual([400, expect.stringMatching(/^Invited, but not emailed/)]);
      expect(seats(db, "o")!.used).toBe(2);
    } finally { server.close(); }
  });
});

describe("telling members", () => {
  const mailer = (db: DB) => {
    const sent: { to: string[]; subject: string; text: string; html: string }[] = [];
    let ok = true;
    const lc = new Lifecycle({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 7), internalEmails: new Set(["boss@example.com"]), upgradeLink: () => "http://x/up",
      mail: { apiKey: "k", from: "f", replyTo: "r" }, fetch: (async (_u: string, i: RequestInit) => { if (ok) sent.push(JSON.parse(String(i.body))); return new Response("{}", { status: ok ? 200 : 500 }); }) as typeof fetch } as never);
    const run = async () => { sent.length = 0; await lc.transactional(); return sent.filter((m) => /shared Camberstack plan/.test(m.subject)); };
    return { run, down: (d: boolean) => { ok = !d; } };
  };
  const setPlan = (db: DB, id: string, plan: string) => { db.prepare("UPDATE users SET plan = ? WHERE id = ?").run(plan, id); reconcileTeams(db); };

  it("mails a member once when the shared plan ends, retries a failed send, and names no owner, reason or account", async () => {
    const { db, user, add, call } = mk();
    user("o", "agency"); user("a"); user("b"); user("out"); user("boss"); user("left");
    for (const m of ["a", "b", "out", "boss"]) add("o", m);
    db.prepare("UPDATE users SET email_opt_out = 1 WHERE id = 'out'").run();
    call("o", A(1));
    const { run, down } = mailer(db);
    setPlan(db, "o", "free");
    down(true); expect(await run()).toEqual([]);
    down(false);
    const got = await run();
    expect(got.map((m) => m.to[0]).sort()).toEqual(["a@example.com", "b@example.com"]);
    for (const m of got) {
      expect(m.subject).toBe("You're no longer on a shared Camberstack plan");
      for (const no of ["o@example.com", A(1), "payment", "cancel", "removed", "downgrad"]) expect(`${m.text} ${m.html}`.toLowerCase()).not.toContain(no);
    }
    expect(await run()).toEqual([]);
  });

  it("mails on removal, not on leaving or when they're back on a plan by then", async () => {
    const { db, user, row, add } = mk();
    user("o", "agency"); user("a"); user("b"); user("c");
    for (const m of ["a", "b", "c"]) add("o", m);
    endOwn(db, row("o"), 1); endOwn(db, row("b"), 2); endOwn(db, row("o"), 3); add("o", "c");
    expect((await mailer(db).run()).map((m) => m.to[0])).toEqual(["a@example.com"]);
  });

  it("tells those still on it when the plan gets smaller, not when it grows", async () => {
    const { db, user, add } = mk();
    user("o", "agency"); user("a"); user("b"); add("o", "a"); add("o", "b");
    const { run } = mailer(db);
    setPlan(db, "o", "agency75"); expect(await run()).toEqual([]);
    setPlan(db, "o", "pro");
    const got = await run();
    expect(got.map((m) => [m.to[0], m.subject])).toEqual([["b@example.com", "You're no longer on a shared Camberstack plan"], ["a@example.com", "Your shared Camberstack plan changed"]]);
    expect(got[1]!.text).toContain("now Pro. It covers up to 5");
    expect(got[1]!.text).not.toContain("o@example.com");
    expect(await run()).toEqual([]);
  });
});

describe("the team log and checks", () => {
  const events = (db: DB) => db.prepare("SELECT kind, owner_id o, user_id u, detail d FROM team_events ORDER BY id").all();

  it("records each step by id, never an address or account", async () => {
    const { db, user, row, add } = mk();
    user("o", "agency"); user("m"); add("o", "m");
    db.prepare("UPDATE users SET plan = 'pro' WHERE id = 'o'").run(); reconcileTeams(db); reconcileTeams(db);
    endOwn(db, row("m"), 1);
    expect(events(db)).toEqual([{ kind: "invited", o: "o", u: null, d: null }, { kind: "joined", o: "o", u: "m", d: null },
      { kind: "plan", o: "o", u: "m", d: "agency>pro" }, { kind: "ended", o: "o", u: "m", d: "left" }]);
    expect(JSON.stringify(events(db))).not.toContain("@");
  });

  it("finds nothing on healthy teams, and reports each kind of broken one once a day", () => {
    const { db, user, add } = mk();
    const said: string[] = [], check = () => checkTeams(db, (m) => { said.push(m); });
    user("comp", "plus", null); user("o", "agency"); user("m"); user("n"); add("o", "m"); add("o", "n");
    expect(check()).toEqual([]);
    const broken: [string, string, string][] = [
      ["UPDATE users SET plan = 'pro' WHERE id = 'm'", "UPDATE users SET plan = 'agency' WHERE id = 'm'", "member's plan differs from the owner's: m"],
      ["UPDATE users SET stripe_sub = 's' WHERE id = 'm'", "UPDATE users SET stripe_sub = NULL WHERE id = 'm'", "member counted as a subscriber: m"],
      ["UPDATE users SET stripe_sub = NULL WHERE id = 'o'", "UPDATE users SET stripe_sub = 's' WHERE id = 'o'", "team without a paying owner: o"],
      ["UPDATE team_members SET ended_at = 1 WHERE member_id = 'm'", "UPDATE team_members SET ended_at = NULL WHERE member_id = 'm'", "paid plan kept after leaving: m"],
      ["INSERT INTO team_members (owner_id, email, invited_at) VALUES ('m', 'z@x', 1)", "DELETE FROM team_members WHERE owner_id = 'm'", "member also owns a team: m"],
      ["UPDATE users SET plan = 'pro' WHERE id IN ('o', 'm', 'n')", "UPDATE users SET plan = 'agency' WHERE id IN ('o', 'm', 'n')", "more logins than the plan includes: o"],
    ];
    for (const [breakIt, fix, what] of broken) {
      db.prepare(breakIt).run();
      const before = said.length;
      expect(check()).toContain(what);
      const after = said.length;
      expect(after).toBeGreaterThan(before);
      check(); expect(said.length).toBe(after);
      db.prepare(fix).run(); expect(check()).toEqual([]);
    }
    expect(said.join()).not.toContain("@");
  });

  it("blanks and logs a teammate's account if one ever reaches our own text, in any form", () => {
    const { db, user, add, call, load } = mk();
    user("o", "pro"); user("m"); add("o", "m");
    call("o", A(1)); call("o", "mc:555"); call("m", A(2));
    const m = load("m");
    const text = `${A(1)} 100-000-0001 mc:555 "555" ${A(2)} 15551 1${A(1)}`;
    expect(m.hideTeammates(text, "billing", null)).toBe(`(a teammate's account) (a teammate's account) (a teammate's account) "(a teammate's account)" ${A(2)} 15551 1${A(1)}`);
    expect(events(db).at(-1)).toEqual({ kind: "leak", o: "o", u: "m", d: "billing: 2" });
    const n = events(db).length;
    expect(m.hideTeammates(`${A(1)}`, "billing", A(1))).toBe(A(1));  // the user named it
    user("solo", "pro"); expect(load("solo").hideTeammates(A(1), "billing", null)).toBe(A(1));
    expect(events(db).length).toBe(n);
  });
});
