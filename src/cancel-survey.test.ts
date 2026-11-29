import { describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { openDb, now } from "./db.js";
import { Billing } from "./billing.js";
import { Lifecycle } from "./lifecycle.js";
import { CANCEL_REASONS, CancelSurvey, cancelReasons } from "./cancel-survey.js";

const KEY = Buffer.alloc(32, 7);

function setup() {
  const db = openDb(":memory:");
  const notes: [string, string][] = [];
  const survey = new CancelSurvey({ db, baseUrl: "https://camberstack.io", signingKey: KEY,
    submit: async (email, message) => { notes.push([email, message]); db.prepare("INSERT INTO feedback (at, email, user_id, kind, message) VALUES (?, ?, (SELECT id FROM users WHERE email = ?), 'other', ?)").run(now(), email, email, message); return true; } });
  const sent: any[] = [];
  const lc = new Lifecycle({ db, baseUrl: "https://camberstack.io", signingKey: KEY, internalEmails: new Set(["me@example.com"]),
    mail: { apiKey: "re", from: "Adam <adam@camberstack.io>", replyTo: "adam@camberstack.io" }, upgradeLink: () => null,
    cancelLinks: (u) => survey.links(u),
    fetch: (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response("{}"); }) as any });
  // Stripe: one subscription whose cancel flag the test flips.
  const sub = { status: "active", cancel_at_period_end: false, current_period_end: 1_800_000_000, items: { data: [{ price: { id: "price_pro" } }] } };
  const cancels: [string, string, number | null][] = [];
  const billing = new Billing({ db, baseUrl: "https://camberstack.io", signingKey: KEY, stripe: { secretKey: "sk", proPriceId: "price_pro" },
    onCancel: (id, plan, end) => cancels.push([id, plan, end]),
    fetch: (async (u: string) => new Response(JSON.stringify(String(u).includes("checkout/sessions") ? { data: [] } : sub))) as any });
  const user = (id: string, email: string, extra: Record<string, unknown> = {}) => {
    db.prepare("INSERT INTO users (id, google_sub, email, enc_refresh, created_at, plan, stripe_customer, stripe_sub) VALUES (?, ?, ?, 'x', ?, 'pro', ?, ?)")
      .run(id, `g-${id}`, email, now() - 86400 * 30, `cus_${id}`, `sub_${id}`);
    for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(v, id);
  };
  return { db, survey, lc, sent, sub, billing, cancels, user, notes };
}

describe("cancel_feedback", () => {
  it("asks once, when the sweep first sees a renewing plan set to cancel; not anyone already cancelling when it shipped", async () => {
    const { db, lc, sent, sub, billing, cancels, user } = setup();
    user("a", "a@example.com", { sub_cancel_at_end: 0 });  // renewing on the last read
    user("old", "old@example.com", { sub_cancel_at_end: 1 });  // already cancelling before this shipped
    user("me", "me@example.com", { sub_cancel_at_end: 0 });  // internal
    db.prepare("INSERT INTO email_log (user_id, kind, sent_at) SELECT id, 'pro_welcome', 0 FROM users").run();
    expect(await lc.transactional()).toBe(0);  // nobody newly cancelled
    sub.cancel_at_period_end = true;
    await billing.sweep();
    expect(cancels.map((c) => c[0]).sort()).toEqual(["a", "me"]);  // the alert filters internal itself (paid-alert.ts)
    expect(cancels[0]).toEqual(["a", "pro", 1_800_000_000]);
    expect(await lc.transactional()).toBe(1);
    expect(sent.map((m) => m.to[0])).toEqual(["a@example.com"]);
    const m = sent[0];
    expect(m.subject).toBe("What was Camberstack missing?");
    expect(m.reply_to).toBe("adam@camberstack.io");
    expect(m.text).toContain("I saw you cancelled Camberstack Pro. It stays active until January 15, and you won't be charged again.");
    expect(m.text).toContain(`- ${CANCEL_REASONS.missing}: https://camberstack.io/why?u=a&c=missing&s=`);
    expect(m.text).toContain("https://camberstack.io/account");
    // Never twice, not on the next sweep, not after turning renewal back on and cancelling again.
    await billing.sweep();
    expect(await lc.transactional()).toBe(0);
    sub.cancel_at_period_end = false; await billing.sweep();
    expect((db.prepare("SELECT sub_cancel_seen_at s FROM users WHERE id = 'a'").get() as any).s).toBeNull();
    sub.cancel_at_period_end = true; await billing.sweep();
    await lc.transactional();  // "old" shares the fake subscription, so it now newly cancels and is asked
    expect(sent.filter((x) => x.to[0] === "a@example.com")).toHaveLength(1);
    expect(cancels.filter((c) => c[0] === "a")).toHaveLength(2);  // the operator hears about each cancellation
  });

  it("records a click on POST only (link scanners GET), keeps the latest, and stores a note as feedback", async () => {
    const { survey, user, notes, db } = setup();
    user("a", "a@example.com");
    const app = express();
    survey.mount(app, (t, b) => `<h1>${t}</h1>${b}`);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const url = (c: "price" | "missing") => survey.url("a", c).replace("https://camberstack.io", base);
      const page = await (await fetch(url("price"))).text();
      expect(page).toContain("It costs more than it&#39;s worth to me");
      expect(page).toContain('action="/why/note?');
      expect(cancelReasons(db, [])).toEqual([]);
      await fetch(url("price"), { method: "POST" });
      await fetch(url("missing"), { method: "POST" });
      expect(cancelReasons(db, []).map((r) => r.reason)).toEqual(["missing"]);
      const forged = url("missing").replace(/s=[^&]+/, "s=bad");
      expect((await fetch(forged, { method: "POST" })).status).toBe(400);
      const note = url("missing").replace("/why?", "/why/note?");
      await fetch(note, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "note=Needed+Meta+ads+too" });
      expect(notes).toEqual([["a@example.com", `Cancelled: ${CANCEL_REASONS.missing}\n\nNeeded Meta ads too`]]);
      expect(cancelReasons(db, [])[0]).toMatchObject({ reason: "missing", note: "Needed Meta ads too" });
      expect(cancelReasons(db, ["a@example.com"])).toEqual([]);
    } finally { srv.close(); }
  });
});
