import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Billing } from "./billing.js";
import { openDb, now } from "./db.js";

const PRO = "price_pro", AGENCY = "price_agency";

/** A fake Stripe: checkout sessions and subscriptions, each subscription on one price. */
function fakeStripe() {
  const subs = new Map<string, { status: string; price: string; end?: number; cancel?: boolean; onItem?: boolean; invoice?: string; reason?: string }>();
  const invoices = new Map<string, any>(), byCustomer = new Map<string, any[]>(), lists: string[] = [];
  const sessions = new Map<string, any>();
  const writes: string[] = [], down = { on: false };
  const created: Record<string, string>[] = [];
  const f = (async (u: string, init?: RequestInit) => {
    const url = new URL(String(u)), path = url.pathname.replace("/v1/", "");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (path === "checkout/sessions" && init?.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(String(init.body)));
      created.push(form);
      return json({ id: "cs_new", url: `https://checkout.stripe.test/${form["line_items[0][price]"]}` });
    }
    if (path.startsWith("checkout/sessions/")) return json(sessions.get(path.split("/")[2]!) ?? {}, sessions.has(path.split("/")[2]!) ? 200 : 404);
    if (path === "checkout/sessions") return json({ data: [...sessions.values()] });
    if (path.startsWith("subscriptions/")) {
      const s = subs.get(path.split("/")[1]!);
      if (init?.method && init.method !== "GET") {
        writes.push(`${init.method} ${path} ${init.body ?? ""}`.trim());
        if (down.on) return json({ error: { message: "down" } }, 500);
        if (s && init.method === "DELETE") Object.assign(s, { status: "canceled", reason: "cancellation_requested" });
        else if (s && String(init.body).includes("cancel_at_period_end=true")) s.cancel = true;
      }
      return s ? json({ status: s.status, latest_invoice: s.invoice, cancellation_details: { reason: s.reason ?? null }, cancel_at_period_end: Boolean(s.cancel), ...(s.onItem ? {} : { current_period_end: s.end }),
        items: { data: [{ price: { id: s.price }, ...(s.onItem ? { current_period_end: s.end } : {}) }] } }) : json({ error: { message: "No such subscription" } }, 404);
    }
    if (path === "invoices") { lists.push(url.searchParams.get("customer")!); return json({ data: byCustomer.get(url.searchParams.get("customer")!) ?? [] }); }
    if (path.startsWith("invoices/")) return json(invoices.get(path.split("/")[1]!) ?? { error: { message: "down" } }, invoices.has(path.split("/")[1]!) ? 200 : 500);
    if (path === "billing_portal/configurations") return json({ data: [{ id: "bpc_1", is_default: true }] });
    if (path === "billing_portal/sessions") return json({ url: "https://billing.stripe.test/portal" });
    return json({ error: { message: `unexpected ${path}` } }, 400);
  }) as typeof fetch;
  return { f, subs, invoices, byCustomer, lists, sessions, created, writes, down };
}

describe("Agency plan billing", () => {
  const db = openDb(":memory:");
  const stripe = fakeStripe();
  const paidCalls: [string, string][] = [];
  const switchCalls: string[] = [];
  const trialCalls: [string, string][] = [];
  const pastDueCalls: unknown[][] = [];
  const billing = new Billing({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), fetch: stripe.f, onPaid: (id, p) => { paidCalls.push([id, p]); },
    onTrial: (id, p) => { trialCalls.push([id, p]); }, onPastDue: (...a) => { pastDueCalls.push(a); }, onSwitch: (id, from, to) => { switchCalls.push(`${id}:${from}>${to}`); },
    stripe: { secretKey: "sk", proPriceId: PRO, agencyPriceId: AGENCY, plusPriceId: "price_plus" } });
  let base = "";
  let server: ReturnType<ReturnType<typeof express>["listen"]>;
  const plan = (id: string) => (db.prepare("SELECT plan FROM users WHERE id = ?").get(id) as { plan: string }).plan;
  const user = (id: string, p = "free", sub: string | null = null) => db.prepare(
    "INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, `g-${id}`, `${id}@example.com`, p, sub ? `cus_${id}` : null, sub, now());

  beforeAll(async () => {
    const app = express();
    billing.mount(app, (title, body) => `<h1>${title}</h1>${body}`);
    server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());
  const visit = (link: string) => fetch(link.replace("http://x", base), { redirect: "manual" });

  it("checks out Agency on its own price, and only links Agency when it's configured", async () => {
    user("a");
    const link = billing.link("agency", "a")!;
    expect(link).toContain("/upgrade?t=");
    expect(link).toMatch(/&plan=agency$/);
    expect((await visit(link)).headers.get("location")).toBe("https://checkout.stripe.test/price_agency");
    expect(stripe.created.at(-1)).toMatchObject({ "line_items[0][price]": AGENCY, "metadata[plan]": "agency" });
    expect((await visit(billing.link("upgrade", "a")!)).headers.get("location")).toBe("https://checkout.stripe.test/price_pro");
    const noAgency = new Billing({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), stripe: { secretKey: "sk", proPriceId: PRO } });
    expect(noAgency.link("agency", "a")).toBeNull();
  });

  it("settles a paid checkout on the plan its subscription's price pays for", async () => {
    user("b");
    stripe.subs.set("sub_b", { status: "active", price: AGENCY });
    stripe.sessions.set("cs_b", { id: "cs_b", status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "b", customer: "cus_b", subscription: "sub_b" });
    const page = await visit(`${base}/upgraded?session_id=cs_b`);
    expect(await page.text()).toContain("you're on Camberstack Agency");
    expect(plan("b")).toBe("agency");
    // onPaid is told once per subscription, with the plan, however often the page is reloaded.
    await visit(`${base}/upgraded?session_id=cs_b`);
    expect(paidCalls.filter(([id]) => id === "b")).toEqual([["b", "agency"]]);
  });

  it("checks out Plus on its own price and settles a Plus subscription as plus; a paying Plus user moves to Pro in the portal", async () => {
    user("p");
    const link = billing.link("plus", "p", "tool")!;
    expect(link).toMatch(/&plan=plus&src=tool$/);
    expect((await visit(link)).headers.get("location")).toBe("https://checkout.stripe.test/price_plus");
    expect(stripe.created.at(-1)).toMatchObject({ "line_items[0][price]": "price_plus", "metadata[plan]": "plus" });
    stripe.subs.set("sub_p", { status: "active", price: "price_plus" });
    stripe.sessions.set("cs_p", { id: "cs_p", status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "p", customer: "cus_p", subscription: "sub_p" });
    const page = await (await visit(`${base}/upgraded?session_id=cs_p`)).text();
    expect(page).toContain("you're on Camberstack Plus");
    expect(page).toContain("Plus has unlimited applied changes on 1 Google Ads account.");
    expect(plan("p")).toBe("plus");
    // The sweep keeps Plus as Plus, follows a portal switch to Pro, and drops it when it ends.
    await billing.sweep();
    expect(plan("p")).toBe("plus");
    stripe.subs.set("sub_p", { status: "active", price: PRO });
    await billing.sweep();
    expect(plan("p")).toBe("pro");
    // Paying already: Pro goes to the billing portal, never a second checkout.
    db.prepare("UPDATE users SET plan = 'plus' WHERE id = 'p'").run();
    expect((await visit(billing.link("upgrade", "p")!)).headers.get("location")).toBe("https://billing.stripe.test/portal");
    const noPlus = new Billing({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), stripe: { secretKey: "sk", proPriceId: PRO } });
    expect(noPlus.link("plus", "p")).toBeNull();
    // When it ends, Free's change cap counts from then: approvals made while paid don't (session.ts capCounted).
    expect((db.prepare("SELECT paid_ended_at FROM users WHERE id = 'p'").get() as { paid_ended_at: number | null }).paid_ended_at).toBeNull();
    stripe.subs.set("sub_p", { status: "canceled", price: PRO });
    await billing.sweep();
    expect(db.prepare("SELECT plan, paid_ended_at FROM users WHERE id = 'p'").get()).toMatchObject({ plan: "free", paid_ended_at: expect.any(Number) });
  });

  it("tracks the paywall funnel: upgrade clicks by where the link came from, one paid event per subscription, /plans links", async () => {
    user("f");
    const events = (kind: string) => db.prepare("SELECT src FROM plan_events WHERE user_id = 'f' AND kind = ?").all(kind).map((r: any) => r.src);
    expect(billing.link("upgrade", "f", "email")).toMatch(/&src=email$/);
    expect(billing.link("billing", "f", "tool")).not.toContain("src=");
    await visit(billing.link("upgrade", "f", "email")!);
    await visit(billing.link("upgrade", "f")!);
    await visit(`${billing.link("upgrade", "f")!}&src=bogus`);
    expect(events("upgrade_click")).toEqual(["email", null, null]);
    // A forged or expired token is no click.
    await visit("http://x/upgrade?t=f.9999999999.bad&src=tool");
    expect(events("upgrade_click")).toHaveLength(3);
    stripe.subs.set("sub_f", { status: "active", price: PRO });
    stripe.sessions.set("cs_f", { id: "cs_f", status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "f", customer: "cus_f", subscription: "sub_f" });
    await visit(`${base}/upgraded?session_id=cs_f`);
    await visit(`${base}/upgraded?session_id=cs_f`);
    await billing.sweep();
    expect(events("paid")).toEqual(["sub_f"]);
    const t = new URL(billing.plansLink("f")).searchParams.get("t");
    expect(billing.verify("plans", t)).toBe("f");
    expect(billing.verify("upgrade", t)).toBeNull();
  });

  it("counts months paid from Stripe's invoices, once per period, and once for a subscription that had already ended", async () => {
    const months = (id: string) => (db.prepare("SELECT paid_months n FROM users WHERE id = ?").get(id) as { n: number | null }).n;
    const reads = () => stripe.lists.filter((c) => c === "cus_mo").length;
    const inv = (billing_reason: string, status = "paid", amount_paid = 700) => ({ billing_reason, status, amount_paid });
    user("mo", "pro", "sub_mo");
    stripe.subs.set("sub_mo", { status: "active", price: PRO, end: 1_800_000_000 });
    // A free first month and a plan switch's proration aren't months paid.
    const paid = [inv("subscription_create", "paid", 0), inv("subscription_cycle"), inv("subscription_update")];
    stripe.byCustomer.set("cus_mo", paid);
    await billing.sweep(); await billing.sweep();
    expect([months("mo"), reads()]).toEqual([1, 1]);
    // Renewed, its invoice still a draft: read again until it settles.
    stripe.subs.set("sub_mo", { status: "active", price: PRO, end: 1_802_592_000 });
    stripe.byCustomer.set("cus_mo", [...paid, inv("subscription_cycle", "draft", 0)]);
    await billing.sweep();
    expect(months("mo")).toBe(1);
    stripe.byCustomer.set("cus_mo", [...paid, inv("subscription_cycle")]);
    await billing.sweep(); await billing.sweep();
    expect([months("mo"), reads()]).toEqual([2, 3]);
    // The next renewal fails and the plan ends: that month was never paid.
    stripe.subs.set("sub_mo", { status: "canceled", price: PRO });
    stripe.byCustomer.set("cus_mo", [...paid, inv("subscription_cycle"), inv("subscription_cycle", "void", 0)]);
    await billing.sweep();
    expect([plan("mo"), months("mo")]).toEqual(["free", 2]);
    user("old", "free", "sub_old");
    db.prepare("UPDATE users SET paid_ended_at = ? WHERE id = 'old'").run(now());
    stripe.byCustomer.set("cus_old", [inv("subscription_create")]);
    await billing.sweep(); await billing.sweep();
    expect([months("old"), stripe.lists.filter((c) => c === "cus_old").length]).toEqual([1, 1]);
  });

  it("a failed renewal keeps the plan, is told once per failure, and clears when Stripe collects or the plan ends", async () => {
    const owed = (id: string) => (db.prepare("SELECT sub_past_due_at t FROM users WHERE id = ?").get(id) as { t: number | null }).t;
    const calls = () => pastDueCalls.filter(([id]) => id === "pd");
    user("pd", "pro", "sub_pd");
    stripe.invoices.set("in_1", { created: 1_790_000_000, amount_due: 1500, currency: "usd", next_payment_attempt: 1_790_200_000 });
    stripe.subs.set("sub_pd", { status: "past_due", price: PRO, invoice: "in_1" });
    await billing.sweep(); await billing.sweep();
    expect(plan("pd")).toBe("pro");
    expect(owed("pd")).toBe(1_790_000_000);
    expect(calls()).toEqual([["pd", "pro", { id: "in_1", amount: 1500, currency: "usd", nextRetry: 1_790_200_000 }]]);
    stripe.subs.set("sub_pd", { status: "active", price: PRO, invoice: "in_1" });
    await billing.sweep();
    expect(owed("pd")).toBeNull();
    // The next failure is told again, even when Stripe won't give its invoice.
    stripe.subs.set("sub_pd", { status: "past_due", price: PRO, invoice: "in_gone" });
    await billing.sweep();
    expect(owed("pd")).toBeGreaterThan(1_790_000_000);
    expect(calls()[1]).toEqual(["pd", "pro", { id: "in_gone", amount: null, currency: null, nextRetry: null }]);
    stripe.subs.set("sub_pd", { status: "canceled", price: PRO });
    await billing.sweep();
    expect([plan("pd"), owed("pd")]).toEqual(["free", null]);
  });

  it("records a plan that ended for want of payment as lapsed, and one the user cancelled not", async () => {
    const lapsed = () => (db.prepare("SELECT user_id, src FROM plan_events WHERE kind = 'lapsed' AND user_id LIKE 'l_%' ORDER BY user_id").all() as { user_id: string; src: string }[]).map((e) => `${e.user_id}:${e.src}`);
    for (const id of ["l_retries", "l_unpaid", "l_pastdue", "l_cancelled", "l_gaveup"]) { user(id, "pro", `sub_${id}`); stripe.subs.set(`sub_${id}`, { status: "active", price: PRO }); }
    for (const id of ["l_pastdue", "l_gaveup"]) stripe.subs.set(`sub_${id}`, { status: "past_due", price: PRO });
    await billing.sweep();
    expect(lapsed()).toEqual([]);
    stripe.subs.set("sub_l_retries", { status: "canceled", price: PRO, reason: "payment_failed" });
    stripe.subs.set("sub_l_unpaid", { status: "unpaid", price: PRO });
    stripe.subs.delete("sub_l_pastdue");                                                                // gone from Stripe while past due
    stripe.subs.set("sub_l_cancelled", { status: "canceled", price: PRO, reason: "cancellation_requested" });
    stripe.subs.set("sub_l_gaveup", { status: "canceled", price: PRO, reason: "cancellation_requested" });  // cancelled while past due
    await billing.sweep(); await billing.sweep();
    expect(lapsed()).toEqual(["l_pastdue:pro", "l_retries:pro", "l_unpaid:pro"]);
    expect(["l_retries", "l_unpaid", "l_pastdue", "l_cancelled", "l_gaveup"].map(plan)).toEqual(Array(5).fill("free"));
  });

  it("a $0 checkout (a free-month code) starts the plan as a free month: no paid event or onPaid until a real invoice renews it", async () => {
    const paidEvents = (id: string) => (db.prepare("SELECT count(*) n FROM plan_events WHERE user_id = ? AND kind = 'paid'").get(id) as { n: number }).n;
    const trialEnd = (id: string) => (db.prepare("SELECT trial_end t FROM users WHERE id = ?").get(id) as { t: number | null }).t;
    user("tr");
    stripe.subs.set("sub_tr", { status: "active", price: "price_plus", end: 1_800_000_000 });
    stripe.sessions.set("cs_tr", { id: "cs_tr", status: "complete", amount_total: 0, metadata: { app: "camberstack-mcp" }, client_reference_id: "tr", customer: "cus_tr", subscription: "sub_tr" });
    expect(await (await visit(`${base}/upgraded?session_id=cs_tr`)).text()).toContain("you're on Camberstack Plus");
    await visit(`${base}/upgraded?session_id=cs_tr`);  // a reload
    expect(plan("tr")).toBe("plus");
    expect(trialEnd("tr")).toBe(1_800_000_000);
    expect(trialCalls).toEqual([["tr", "plus"]]);
    expect(paidEvents("tr")).toBe(0);
    expect(paidCalls.filter(([id]) => id === "tr")).toEqual([]);
    // The sweep before it renews, and one where the renewal invoice failed (past_due), still aren't paid.
    await billing.sweep();
    stripe.subs.set("sub_tr", { status: "past_due", price: "price_plus", end: 1_802_592_000 });
    await billing.sweep();
    expect(paidEvents("tr")).toBe(0);
    // Renewed and paid: the paid event and onPaid, once.
    stripe.subs.set("sub_tr", { status: "active", price: "price_plus", end: 1_802_592_000 });
    await billing.sweep(); await billing.sweep();
    expect(paidEvents("tr")).toBe(1);
    expect(paidCalls.filter(([id]) => id === "tr")).toEqual([["tr", "plus"]]);
    expect(trialCalls).toEqual([["tr", "plus"]]);
  });

  it("records when each subscription renews, and whether it's set to end then, from either Stripe API shape", async () => {
    const period = (id: string) => db.prepare("SELECT sub_period_end e, sub_cancel_at_end c FROM users WHERE id = ?").get(id);
    stripe.subs.set("sub_r", { status: "active", price: PRO, end: 1_800_000_000 });
    stripe.sessions.set("cs_r", { id: "cs_r", status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "r", customer: "cus_r", subscription: "sub_r" });
    user("r");
    await visit(`${base}/upgraded?session_id=cs_r`);
    expect(period("r")).toEqual({ e: 1_800_000_000, c: 0 });
    // Newer API versions put the period on the item; cancelling in the portal keeps the plan until then.
    stripe.subs.set("sub_r", { status: "active", price: PRO, end: 1_802_592_000, cancel: true, onItem: true });
    await billing.sweep();
    expect(period("r")).toEqual({ e: 1_802_592_000, c: 1 });
    expect(plan("r")).toBe("pro");
  });

  it("follows a switch between Pro and Agency made in the billing portal, and drops either when it ends", async () => {
    user("c", "pro", "sub_c");
    stripe.subs.set("sub_c", { status: "active", price: AGENCY });
    await billing.sweep();
    expect(plan("c")).toBe("agency");
    stripe.subs.set("sub_c", { status: "active", price: PRO });
    await billing.sweep();
    expect(plan("c")).toBe("pro");
    stripe.subs.set("sub_c", { status: "canceled", price: PRO });
    await billing.sweep();
    expect(plan("c")).toBe("free");
    // Each paid-to-paid move is a funnel event (lifecycle.ts plan_switch reads it); ending isn't, and nothing repeats.
    await billing.sweep();
    expect(db.prepare("SELECT src FROM plan_events WHERE user_id = 'c' AND kind = 'switch' ORDER BY rowid").all().map((r: any) => r.src))
      .toEqual(["pro>agency", "agency>pro"]);
    // The operator is told of each switch once (paid-alert.ts notifySwitched); ending is onCancel's/the sweep's, not a switch.
    expect(switchCalls.filter((c) => c.startsWith("c:"))).toEqual(["c:pro>agency", "c:agency>pro"]);
  });

  it("sends a paying user who wants the other plan to the billing portal, never a second checkout", async () => {
    user("d", "pro", "sub_d");
    const before = stripe.created.length;
    expect((await visit(billing.link("agency", "d")!)).headers.get("location")).toBe("https://billing.stripe.test/portal");
    expect(stripe.created.length).toBe(before);
    expect(await (await visit(billing.link("upgrade", "d")!)).text()).toContain("already on Camberstack Pro");
  });
});

describe("Agency 75 plan", () => {
  const db = openDb(":memory:");
  const stripe = fakeStripe();
  const billing = new Billing({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), fetch: stripe.f,
    stripe: { secretKey: "sk", proPriceId: PRO, agencyPriceId: AGENCY, agency75PriceId: "price_agency75" } });
  let base = "";
  let server: ReturnType<ReturnType<typeof express>["listen"]>;
  beforeAll(async () => {
    const app = express();
    billing.mount(app, (title, body) => `<h1>${title}</h1>${body}`);
    server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());
  const visit = (link: string) => fetch(link.replace("http://x", base), { redirect: "manual" });

  it("checks out on its own price and settles as agency75; not sold without its price, or without Agency's", async () => {
    db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at) VALUES ('a', 'g-a', 'a@example.com', 'free', ?)").run(now());
    const link = billing.link("agency75", "a")!;
    expect(link).toMatch(/&plan=agency75$/);
    expect((await visit(link)).headers.get("location")).toBe("https://checkout.stripe.test/price_agency75");
    expect(stripe.created.at(-1)).toMatchObject({ "line_items[0][price]": "price_agency75", "metadata[plan]": "agency75" });
    stripe.subs.set("sub_a", { status: "active", price: "price_agency75" });
    stripe.sessions.set("cs_a", { id: "cs_a", status: "complete", metadata: { app: "camberstack-mcp" }, client_reference_id: "a", customer: "cus_a", subscription: "sub_a" });
    const page = await (await visit(`${base}/upgraded?session_id=cs_a`)).text();
    expect(page).toContain("you're on Camberstack Agency 75");
    expect(page).toContain("up to 75 Google Ads accounts");
    expect((db.prepare("SELECT plan FROM users WHERE id = 'a'").get() as { plan: string }).plan).toBe("agency75");
    const k = Buffer.alloc(32, 1);
    expect(new Billing({ db, baseUrl: "http://x", signingKey: k, stripe: { secretKey: "sk", proPriceId: PRO, agencyPriceId: AGENCY } }).link("agency75", "a")).toBeNull();
    expect(new Billing({ db, baseUrl: "http://x", signingKey: k, stripe: { secretKey: "sk", proPriceId: PRO, agency75PriceId: "price_agency75" } }).agency75Enabled).toBe(false);
  });
});

describe("Agency plan in a session", () => {
  const db = openDb(":memory:");
  const links = (kind: string, id: string) => `http://x/${kind}/${id}`;
  const session = async (id: string, plan: string, sub: string | null) => {
    db.prepare("INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, `g-${id}`, `${id}@example.com`, plan, sub ? `cus_${id}` : null, sub, now());
    const { UserSession } = await import("./session.js");
    return UserSession.load({ db, baseUrl: "http://x", google: { clientId: "c", clientSecret: "s" }, encryptionKey: Buffer.alloc(32, 2),
      freeAccounts: 1, proAccounts: 5, agencyAccounts: 25, proEmails: new Set(), billingLink: links } as never, id);
  };

  it("covers 25 accounts on Agency; Pro is offered the switch, Free sees both plans", async () => {
    const agency = await session("s1", "agency", "sub_1");
    expect([agency.planName, agency.accountLimit]).toEqual(["agency", 25]);
    expect(agency.plan()).toMatchObject({ plan: "agency", accounts_included: 25, manage_billing: "http://x/billing/s1" });
    expect(agency.plan()).not.toHaveProperty("agency_upgrade_url");
    const pro = await session("s2", "pro", "sub_2");
    expect(pro.plan()).toMatchObject({ plan: "pro", accounts_included: 5, agency_upgrade_url: "http://x/agency/s2" });
    const free = await session("s3", "free", null);
    expect(free.plan()).toMatchObject({ plan: "free", upgrade_url: "http://x/upgrade/s3", agency_upgrade_url: "http://x/agency/s3" });
  });

  it("with Agency 75 sold: Agency is offered the switch, Agency 75 covers 75 and is offered nothing", async () => {
    const { UserSession } = await import("./session.js");
    const load = (id: string, plan: string) => {
      db.prepare("INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, `g-${id}`, `${id}@example.com`, plan, `cus_${id}`, `sub_${id}`, now());
      return UserSession.load({ db, baseUrl: "http://x", google: { clientId: "c", clientSecret: "s" }, encryptionKey: Buffer.alloc(32, 2),
        freeAccounts: 1, proAccounts: 5, agencyAccounts: 25, agency75Accounts: 75, proEmails: new Set(), billingLink: links } as never, id);
    };
    const agency = await load("t1", "agency");
    expect(agency.plan()).toMatchObject({ plan: "agency", accounts_included: 25, agency75_upgrade_url: "http://x/agency75/t1" });
    const top = await load("t2", "agency75");
    expect([top.planName, top.accountLimit]).toEqual(["agency75", 75]);
    expect(top.plan()).toMatchObject({ plan: "agency75", accounts_included: 75, manage_billing: "http://x/billing/t2" });
    expect(top.plan()).not.toHaveProperty("agency75_upgrade_url");
  });
});

describe("plan_events kinds", () => {
  it("adds 'lapsed' to a database from before it, keeping its events", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "cs-pe-")), "t.sqlite");
    const old = openDb(file);
    old.exec(`DROP TABLE plan_events; CREATE TABLE plan_events (user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('upgrade_click','plans_view','paid','switch')), src TEXT, at INTEGER NOT NULL);
      INSERT INTO plan_events VALUES ('a', 'paid', 'sub_1', 5), ('a', 'switch', 'pro>agency', 6);`);
    old.close();
    openDb(file).close();
    const db = openDb(file);  // a second boot (the other color) leaves it alone
    db.prepare("INSERT INTO plan_events (user_id, kind, src, at) VALUES ('a', 'lapsed', 'pro', 7)").run();
    expect(db.prepare("SELECT kind, src, at FROM plan_events ORDER BY at").all()).toEqual([
      { kind: "paid", src: "sub_1", at: 5 }, { kind: "switch", src: "pro>agency", at: 6 }, { kind: "lapsed", src: "pro", at: 7 }]);
    db.close();
  });
});

describe("disconnecting cancels the plan", () => {
  const END = now() + 20 * 86400;
  const setup = () => {
    const db = openDb(":memory:"), stripe = fakeStripe(), cancels: unknown[][] = [], stuck: unknown[][] = [];
    const billing = new Billing({ db, baseUrl: "http://x", signingKey: Buffer.alloc(32, 1), fetch: stripe.f, stripe: { secretKey: "sk", proPriceId: PRO },
      onCancel: (...a) => { cancels.push(a); }, onCancelStuck: (...a) => { stuck.push(a); } });
    const user = (id: string, plan: string, sub: string | null) => db.prepare("INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, sub_period_end, sub_cancel_at_end, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)")
      .run(id, `g-${id}`, `${id}@example.com`, plan, sub && `cus_${id}`, sub, END);
    const row = (id: string) => db.prepare("SELECT plan, sub_cancel_at_end c, sub_cancel_seen_at seen, sub_cancel_wanted_at wanted FROM users WHERE id = ?").get(id);
    return { stripe, billing, cancels, stuck, user, row };
  };

  it("stops it renewing, keeps the paid period, alerts once and doesn't set off cancel_feedback", async () => {
    const t = setup(); t.user("a", "pro", "sub_a"); t.stripe.subs.set("sub_a", { status: "active", price: PRO, end: END });
    expect(await t.billing.cancelOnDisconnect("a")).toEqual({ state: "scheduled", plan: "pro", ends: END });
    expect(t.row("a")).toEqual({ plan: "pro", c: 1, seen: null, wanted: null });
    expect(await t.billing.cancelOnDisconnect("a")).toMatchObject({ state: "already" });
    await t.billing.sweep();
    expect(t.row("a")).toEqual({ plan: "pro", c: 1, seen: null, wanted: null });
    expect(t.cancels).toEqual([["a", "pro", END, true]]);
    expect(t.stripe.writes).toEqual(["POST subscriptions/sub_a cancel_at_period_end=true"]);
    // They came back and turned renewal on in the portal: the sweep must not cancel it again.
    t.stripe.subs.get("sub_a")!.cancel = false;
    await t.billing.sweep(); await t.billing.sweep();
    expect(t.row("a")).toMatchObject({ plan: "pro", c: 0 });
    expect(t.stripe.writes).toHaveLength(1);
  });

  it("ends a past-due plan now, so the failed payment isn't retried", async () => {
    const t = setup(); t.user("p", "pro", "sub_p"); t.stripe.subs.set("sub_p", { status: "past_due", price: PRO, end: END });
    expect(await t.billing.cancelOnDisconnect("p")).toMatchObject({ state: "ended" });
    expect(t.stripe.writes).toEqual(["DELETE subscriptions/sub_p"]);
    expect(t.row("p")).toMatchObject({ plan: "free", wanted: null });
  });

  it("retries from the sweep when Stripe is down, and leaves people without a subscription alone", async () => {
    const t = setup(); t.user("d", "pro", "sub_d"); t.stripe.subs.set("sub_d", { status: "active", price: PRO, end: END });
    t.stripe.down.on = true;
    expect(await t.billing.cancelOnDisconnect("d")).toMatchObject({ state: "pending" });
    expect(t.stuck).toHaveLength(1);
    await t.billing.sweep();
    expect(t.row("d")).toMatchObject({ c: 0, wanted: expect.any(Number) });
    t.stripe.down.on = false;
    await t.billing.sweep();
    expect(t.row("d")).toEqual({ plan: "pro", c: 1, seen: null, wanted: null });
    expect(t.cancels).toEqual([["d", "pro", END, true]]);
    t.user("free", "free", null); t.user("comp", "pro", null); const n = t.stripe.writes.length;
    for (const id of ["free", "comp"]) expect(await t.billing.cancelOnDisconnect(id)).toBeNull();
    expect(t.stripe.writes).toHaveLength(n);
  });
});
