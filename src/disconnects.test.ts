import { describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { openDb, now, type DB } from "./db.js";
import { encrypt } from "./crypto.js";
import { Lifecycle } from "./lifecycle.js";
import { UserSession } from "./session.js";
import { DISCONNECT_REASONS, DisconnectSurvey, endConnection, recentDisconnects } from "./disconnects.js";

const DAY = 86400, KEY = Buffer.alloc(32, 7);
const addUser = (db: DB, id: string, extra: Record<string, unknown> = {}) => {
  db.prepare("INSERT INTO users (id, google_sub, email, enc_refresh, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, `g-${id}`, `${id}@example.com`, encrypt(KEY, `rt-${id}`), now() - 60 * DAY);
  for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(v, id);
};
const log = (db: DB) => db.prepare("SELECT user_id, how FROM disconnects ORDER BY id").all();

describe("disconnect log", () => {
  it("records each way a connection ends, once, from the session's own paths", async () => {
    const db = openDb(":memory:");
    for (const id of ["button", "tool", "gone"]) addUser(db, id);
    const real = globalThis.fetch;
    const fake = vi.fn(async (u: any) => String(u).includes("revoke") ? new Response("{}") : new Response('{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', { status: 400 }));
    globalThis.fetch = fake as any;
    try {
      const s = (id: string) => UserSession.load({ db, baseUrl: "https://camberstack.io", encryptionKey: KEY,
        google: { clientId: "c", clientSecret: "s" } } as any, id);
      await s("button").disconnect("account_page");
      await s("tool").disconnect();
      await s("tool").disconnect();  // already off: nothing new to log
      await expect(s("gone").googleAccessToken()).rejects.toThrow("Google access was revoked");
    } finally { globalThis.fetch = real; }
    expect(log(db)).toEqual([{ user_id: "button", how: "account_page" }, { user_id: "tool", how: "tool" }, { user_id: "gone", how: "revoked" }]);
    expect(db.prepare("SELECT detail FROM disconnects ORDER BY id").all()).toEqual([{ detail: null }, { detail: null }, { detail: "Token has been expired or revoked." }]);
    expect(db.prepare("SELECT count(*) n FROM users WHERE enc_refresh IS NOT NULL").get()).toEqual({ n: 0 });
  });

  it("says a paid plan keeps running, and nothing to anyone without their own subscription", async () => {
    const db = openDb(":memory:"), ends = Date.UTC(2099, 0, 20) / 1000;
    addUser(db, "pays", { plan: "pro", stripe_sub: "s", sub_period_end: ends });
    addUser(db, "stops", { plan: "pro", stripe_sub: "s", sub_period_end: ends, sub_cancel_at_end: 1 });
    addUser(db, "stale", { plan: "agency", stripe_sub: "s", sub_period_end: 5 });
    addUser(db, "free"); addUser(db, "comp", { plan: "plus" }); addUser(db, "lapsed", { plan: "free", stripe_sub: "s" });
    const s = (id: string) => UserSession.load({ db, baseUrl: "https://camberstack.io", encryptionKey: KEY, google: { clientId: "c", clientSecret: "s" } } as any, id);
    expect(s("pays").planAfterDisconnect()).toBe("Disconnecting doesn't cancel your Pro plan: it's still active and renews on January 20. To cancel it, sign in at https://camberstack.io/account and choose Manage billing.");
    expect(s("stops").planAfterDisconnect()).toBe("Your Pro plan is already canceled: it ends on January 20 and won't renew.");
    expect(s("stale").planAfterDisconnect()).toContain("still active and renews as usual.");
    for (const id of ["free", "comp", "lapsed"]) expect(s(id).planAfterDisconnect()).toBeNull();
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}")) as any;
    try {
      expect((await s("pays").disconnect() as any).subscription).toContain("still active");
      expect(await s("free").disconnect()).not.toHaveProperty("subscription");
    } finally { globalThis.fetch = real; }
    expect(db.prepare("SELECT plan, stripe_sub FROM users WHERE id = 'pays'").get()).toEqual({ plan: "pro", stripe_sub: "s" });
  });

  it("fills in endings Google caused from before the table, once, for users still off", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-disc-"));
    try {
      let db = openDb(dir);
      addUser(db, "lost", { enc_refresh: null }); addUser(db, "back"); addUser(db, "left", { enc_refresh: null });
      const err = db.prepare("INSERT INTO tool_calls (at, user_id, tool, ok, error, ms, bytes) VALUES (?, ?, 'run_gaql', 0, 'Google access was revoked. Reconnect Camberstack in your AI app.', 1, 1)");
      err.run(100, "lost"); err.run(200, "lost"); err.run(100, "back");
      db.exec("DROP TABLE disconnects"); db.close();
      db = openDb(dir);
      expect(db.prepare("SELECT user_id, at, how FROM disconnects").all()).toEqual([{ user_id: "lost", at: 200, how: "revoked" }]);
      db.close(); db = openDb(dir);
      expect(log(db)).toHaveLength(1);
      db.close();
    } finally { rmSync(dir, { recursive: true }); }
  });
});

describe("access_lost", () => {
  function setup(clock = new Date("2026-12-26T16:00:00Z")) {
    const db = openDb(":memory:"), sent: any[] = [], c = { at: clock };
    const lc = new Lifecycle({ db, clock: () => c.at, baseUrl: "https://camberstack.io", signingKey: KEY, internalEmails: new Set(["me@example.com"]),
      mail: { apiKey: "re", from: "a@camberstack.io", replyTo: "adam@camberstack.io" }, upgradeLink: () => null,
      fetch: (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response("{}"); }) as any });
    const ended = (id: string, how: string, ago: number, extra: Record<string, unknown> = {}) => {
      addUser(db, id, { enc_refresh: null, ...extra });
      db.prepare("INSERT INTO disconnects (user_id, at, how) VALUES (?, ?, ?)").run(id, now() - ago, how);
    };
    return { db, lc, sent, ended, c };
  }

  it("goes a day after Google refused the token, once, only to users who didn't choose it and haven't come back", async () => {
    const { db, lc, sent, ended } = setup();
    ended("lost", "revoked", 1.5 * DAY);
    ended("payer", "revoked", 1.5 * DAY, { plan: "pro" });
    ended("fresh", "revoked", 0.5 * DAY);
    ended("old", "revoked", 8 * DAY);
    ended("button", "account_page", 1.5 * DAY);
    ended("tool", "tool", 1.5 * DAY);
    ended("idle", "idle", 1.5 * DAY);
    ended("optout", "revoked", 1.5 * DAY, { email_opt_out: 1 });
    ended("me", "revoked", 1.5 * DAY);
    ended("back", "revoked", 1.5 * DAY, { enc_refresh: "x" });
    // Refused, came back, then left on purpose: the latest ending counts.
    ended("left", "revoked", 3 * DAY); db.prepare("INSERT INTO disconnects (user_id, at, how) VALUES ('left', ?, 'account_page')").run(now() - 2 * DAY);
    expect(await lc.run()).toBe(2);
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["lost@example.com", "payer@example.com"]);
    expect(sent[0].subject).toBe("Camberstack lost access to your Google account");
    expect(sent[0].text).toContain("https://camberstack.io/docs");
    expect(sent[0].text).not.toMatch(/password|undefined/);
    expect(sent[0].text).toContain("We found out on ");
    expect(await lc.run()).toBe(0);
    // Lost again within the month: not a second email.
    db.prepare("INSERT INTO disconnects (user_id, at, how) VALUES ('lost', ?, 'revoked')").run(now() - 1.1 * DAY);
    expect(await lc.run()).toBe(0);
  });

  it("waits for daytime, and holds back a check_in due in the same run", async () => {
    const { db, lc, sent, ended, c } = setup(new Date("2026-12-26T09:00:00Z"));  // 3am in Chicago
    ended("lost", "revoked", 2 * DAY);
    db.prepare(`INSERT INTO proposals (id, user_id, customer_id, changes, summary, status, created_at, applied_at) VALUES ('p', 'lost', '1112223333', '[]', 's', 'applied', ?, ?)`)
      .run(now() - 5 * DAY, now() - 5 * DAY);
    expect(await lc.run()).toBe(0);
    c.at = new Date("2026-12-26T16:00:00Z");
    expect(await lc.run()).toBe(1);
    expect(sent.map((m) => m.subject)).toEqual(["Camberstack lost access to your Google account"]);
  });
});

describe("disconnect question", () => {
  it("stores the answer and note from the signed form, and shows them with that ending in the admin's list", async () => {
    const db = openDb(":memory:"), notes: string[] = [];
    addUser(db, "a"); addUser(db, "me");
    endConnection(db, "a", "account_page"); endConnection(db, "me", "tool");
    const survey = new DisconnectSurvey({ db, signingKey: KEY, submit: async (email, message) => {
      notes.push(message); db.prepare("INSERT INTO feedback (at, email, user_id, kind, message) VALUES (?, ?, 'a', 'other', ?)").run(now(), email, message); return true; } });
    const app = express();
    survey.mount(app, (t, b) => `<h1>${t}</h1>${b}`);
    const srv = app.listen(0);
    try {
      const form = survey.form("a");
      for (const r of Object.keys(DISCONNECT_REASONS)) expect(form).toContain(`value="${r}"`);
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}${/action="([^"]+)"/.exec(form)![1]}`;
      const post = (u: string, body: Record<string, string>) => fetch(u, { method: "POST", body: new URLSearchParams(body) });
      expect((await post(url.replace("u=a", "u=me"), { c: "done" })).status).toBe(400);  // someone else's signature
      expect((await post(url, { c: "toString" })).status).toBe(400);
      expect(db.prepare("SELECT count(*) n FROM survey_answers").get()).toEqual({ n: 0 });
      expect((await post(url, { c: "done", note: "" })).status).toBe(200);
      expect(notes).toEqual([]);  // no note, no mail
      expect((await post(url, { c: "missing", note: "Bing Ads" })).status).toBe(200);
      expect(notes).toEqual([`Disconnected: ${DISCONNECT_REASONS.missing}\n\nBing Ads`]);
    } finally { srv.close(); }
    expect(recentDisconnects(db, ["ME@example.com"])).toEqual([expect.objectContaining({ id: "a", how: "account_page", connected: 0, reason: DISCONNECT_REASONS.missing, note: "Bing Ads" })]);
  });
});
