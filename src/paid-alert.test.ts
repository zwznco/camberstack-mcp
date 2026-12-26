import { describe, expect, it } from "vitest";
import { openDb, now } from "./db.js";
import { notifyPaid, notifyPastDue, notifySwitched, renderPaid } from "./paid-alert.js";

describe("new-subscriber alert", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at) VALUES (?, ?, ?, ?, ?)").run("u1", "g1", "Buyer@example.com", "pro", now() - 3 * 86400);
  db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at) VALUES (?, ?, ?, ?, ?)").run("me", "g2", "Op@example.com", "pro", now());
  db.prepare("INSERT INTO plan_events (user_id, kind, src, at) VALUES (?, ?, ?, ?)").run("u1", "upgrade_click", "tool", now());

  const capture = () => {
    const sent: { body: any; key: string | null }[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      sent.push({ body: JSON.parse(String(init.body)), key: (init.headers as Record<string, string>)["Idempotency-Key"] ?? null });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return { sent, f };
  };

  it("says who, which plan, and where the upgrade link came from", () => {
    const m = renderPaid({ db, adminUrl: "https://admin.x" }, "u1", "agency");
    expect(m.subject).toBe("New Agency subscriber: Buyer@example.com");
    expect(m.text).toContain("Plan: Agency ($49/month)");
    expect(m.text).toContain("Signed up: 3 days ago");
    expect(m.text).toContain("Upgrade link from: tool");
    expect(m.text).toContain("https://admin.x/users/u1");
  });

  it("mails the operator once per subscription, never for an internal account, and never throws", async () => {
    const { sent, f } = capture();
    const d = { db, internalEmails: new Set(["op@example.com"]), mail: { apiKey: "k", from: "a@x" }, to: "op@x", fetch: f };
    await notifyPaid(d, "u1", "pro", "sub_1");
    await notifyPaid(d, "me", "pro", "sub_2");
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ to: ["op@x"], subject: "New Pro subscriber: Buyer@example.com" });
    expect(sent[0].key).toBe("paid:sub_1");
    const broken = (async () => new Response("no", { status: 500 })) as typeof fetch;
    await expect(notifyPaid({ ...d, fetch: broken }, "u1", "pro", "sub_3")).resolves.toBeUndefined();
  });

  it("mails the operator when a renewal fails, with what's owed and the next retry, never for an internal account", async () => {
    const { sent, f } = capture();
    const d = { db, internalEmails: new Set(["op@example.com"]), mail: { apiKey: "k", from: "a@x" }, to: "op@x", adminUrl: "https://admin.x", fetch: f };
    const inv = { id: "in_1", amount: 1500, currency: "usd", nextRetry: Date.UTC(2026, 11, 27, 9, 22) / 1000 };
    await notifyPastDue(d, "u1", "pro", inv);
    await notifyPastDue(d, "me", "pro", inv);
    await notifyPastDue(d, "u1", "pro", { id: null, amount: null, currency: null, nextRetry: null });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.subject).toBe("Payment failed, Pro: Buyer@example.com");
    for (const s of ["Owed: 15.00 USD", "Next retry: 2026-12-27 09:22 UTC", "https://dashboard.stripe.com/invoices/in_1", "https://admin.x/users/u1"]) expect(sent[0]!.body.text).toContain(s);
    expect(sent[0]!.key).toBe("pastdue:in_1");
    expect(sent[1]!.body.text).toContain("check Stripe");
    const broken = (async () => new Response("no", { status: 500 })) as typeof fetch;
    await expect(notifyPastDue({ ...d, fetch: broken }, "u1", "pro", inv)).resolves.toBeUndefined();
  });

  it("mails the operator on a switch between paid plans, up or down, never for an internal account", async () => {
    const { sent, f } = capture();
    const d = { db, internalEmails: new Set(["op@example.com"]), mail: { apiKey: "k", from: "a@x" }, to: "op@x", adminUrl: "https://admin.x", fetch: f };
    await notifySwitched(d, "u1", "pro", "agency", 100);
    await notifySwitched(d, "u1", "agency", "pro", 200);
    await notifySwitched(d, "me", "pro", "agency", 300);
    expect(sent.map((s) => s.body.subject)).toEqual(["Upgraded Pro → Agency: Buyer@example.com", "Downgraded Agency → Pro: Buyer@example.com"]);
    expect(sent[0].body.text).toContain("from Pro ($15/month) to Agency ($49/month)");
    expect(sent[0].body.text).toContain("https://admin.x/users/u1");
    expect(sent[0].key).toBe("switch:u1:pro>agency:100");
    const broken = (async () => new Response("no", { status: 500 })) as typeof fetch;
    await expect(notifySwitched({ ...d, fetch: broken }, "u1", "pro", "agency")).resolves.toBeUndefined();
  });
});
