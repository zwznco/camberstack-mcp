import { describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { openDb, now } from "./db.js";
import { Lifecycle } from "./lifecycle.js";
import { Announcements, PRESETS } from "./announce.js";
import { PAY_CHOICES, PAY_KEYS, PAY_SURVEY, PaySurvey } from "./pay-survey.js";
import { LANGS, langOf, langOfBrowser, parseLocale, recordLocale } from "./survey.js";

const KEY = Buffer.alloc(32, 7);
const DAY = 86_400;

function setup() {
  const db = openDb(":memory:");
  const notes: [string, string][] = [];
  const pay = new PaySurvey({ db, baseUrl: "https://camberstack.io", signingKey: KEY,
    submit: async (email, message) => { notes.push([email, message]); db.prepare("INSERT INTO feedback (at, email, user_id, kind, message) VALUES (?, ?, (SELECT id FROM users WHERE email = ?), 'other', ?)").run(now(), email, email, message); return true; } });
  const user = (id: string, o: { plan?: string; daysAgo?: number; calls?: number; optOut?: boolean; tz?: string; locale?: string } = {}) => {
    db.prepare("INSERT INTO users (id, google_sub, email, enc_refresh, created_at, plan, email_opt_out, time_zone, locale) VALUES (?, ?, ?, 'x', ?, ?, ?, ?, ?)")
      .run(id, `g-${id}`, `${id}@example.com`, now() - DAY * (o.daysAgo ?? 30), o.plan ?? "free", o.optOut ? 1 : 0, o.tz ?? null, o.locale ?? null);
    for (let i = 0; i < (o.calls ?? 0); i++) db.prepare("INSERT INTO tool_calls (at, user_id, tool, ok, ms, bytes) VALUES (?, ?, 'list_accounts', 1, 1, 1)").run(now(), id);
  };
  const sent: any[] = [];
  const lifecycle = new Lifecycle({ db, baseUrl: "https://camberstack.io", signingKey: KEY, internalEmails: new Set(), upgradeLink: () => null,
    mail: { apiKey: "re", from: "Adam <adam@camberstack.io>", replyTo: "adam@camberstack.io" },
    fetch: (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response("{}"); }) as any });
  const ann = new Announcements({ db, lifecycle, internalEmails: new Set(["me@example.com"]), canSend: true, paySurvey: pay, sleep: async () => {} });
  return { db, pay, user, sent, ann, notes };
}

async function serve(pay: PaySurvey, fn: (base: string) => Promise<void>) {
  const app = express();
  pay.mount(app, (lang, t, b) => `<html lang="${lang}"><h1>${t}</h1>${b}</html>`);
  const srv = app.listen(0);
  try { await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`); } finally { srv.close(); }
}
const local = (u: string) => u.replace("https://camberstack.io", "");

describe("browser language at sign-in", () => {
  it("keeps the first tag of Accept-Language, and ignores junk", () => {
    expect(parseLocale("pt-BR,pt;q=0.9,en-US;q=0.8")).toBe("pt-BR");
    expect(parseLocale("de")).toBe("de");
    expect(parseLocale("*")).toBeNull();
    expect(parseLocale(undefined)).toBeNull();
    expect(parseLocale("<script>")).toBeNull();
    const db = openDb(":memory:");
    db.prepare("INSERT INTO users (id, google_sub, email, enc_refresh, created_at) VALUES ('a', 'g', 'a@example.com', 'x', 0)").run();
    recordLocale(db, "a", "es-MX,es;q=0.9");
    recordLocale(db, "a", undefined);  // a sign-in without the header keeps what we had
    expect((db.prepare("SELECT locale FROM users WHERE id = 'a'").get() as any).locale).toBe("es-MX");
  });

  it("writes in the browser's language, else the time zone's, else English; an unsupported browser language gets English", () => {
    expect(langOf({ locale: "pt-BR", time_zone: "America/Chicago" })).toBe("pt");
    expect(langOf({ locale: null, time_zone: "Europe/Berlin" })).toBe("de");
    expect(langOf({ locale: "ja-JP", time_zone: "Europe/Berlin" })).toBe("en");
    expect(langOf({ locale: null, time_zone: null })).toBe("en");
    expect(langOfBrowser("ja,fr-CA;q=0.8")).toBe("fr");
    expect(langOfBrowser("*")).toBeNull();
  });
});

describe("pay survey announcement", () => {
  it("goes to Free logins with under 5 calls that signed up a week or more ago, nobody else", () => {
    const { ann, user } = setup();
    user("quiet");                       // 0 calls, 30 days ago
    user("four", { calls: 4 });
    user("five", { calls: 5 });          // used it
    user("new", { daysAgo: 3 });         // still in welcome / first_steps
    user("plus", { plan: "plus" });
    user("out", { optOut: true });
    const p = PRESETS.find((x) => x.id === PAY_SURVEY)!;
    expect(ann.recipients(p).map((u) => u.id).sort()).toEqual(["four", "quiet"]);
  });

  it("sends each recipient their own links, in their language; English opens with the language row", async () => {
    const { ann, user, sent } = setup();
    user("br", { locale: "pt-BR" }); user("sa", { tz: "Asia/Riyadh" }); user("us");
    expect(await ann.start(PAY_SURVEY)).toEqual({ sent: 3, left: 0 });
    const by = Object.fromEntries(sent.map((m) => [m.to[0].split("@")[0], m]));
    expect(by.us.subject).toBe("Would any of these be worth paying for?");
    expect(by.us.text).toContain("None of them runs on its own yet");
    for (const c of PAY_KEYS) expect(by.us.text).toContain(`https://camberstack.io/pick?u=us&c=${c}&s=`);
    expect(by.us.text).toContain("Ler em português (https://camberstack.io/pick/q?u=us&l=pt&s=");
    expect(by.us.text).not.toContain("u=br");
    expect(by.br.subject).toBe("Algum destes valeria a pena pagar?");
    expect(by.br.text).toContain("https://camberstack.io/pick?u=br&c=waste&l=pt&s=");
    expect(by.br.text).not.toContain("/pick/q");
    expect(by.br.text).toContain("(In English: would any of these be worth paying for?");
    expect(by.sa.html).toContain('dir="rtl"');
  });

  it("the English preview matches what an English recipient gets, apart from the links", () => {
    const { pay } = setup();
    const p = PRESETS.find((x) => x.id === PAY_SURVEY)!;
    const strip = (s: string) => s.replace(/\(https:\/\/camberstack\.io\/pick[^)]*\)/g, "(link)");
    expect(strip(pay.email("x").body)).toBe(strip(p.body));
    expect(`${p.subject}\n${p.body}`).not.toMatch(/\$\d/);
  });

  it("every language has every answer and page string", () => {
    const { pay } = setup();
    for (const l of LANGS) {
      const m = pay.email("x", l);
      expect(m.subject.length, l).toBeGreaterThan(5);
      expect(m.body.match(/^- \[/gm)?.length, l).toBe(PAY_KEYS.length);
    }
  });

  it("a test sends one copy per language", async () => {
    const { ann, sent } = setup();
    await ann.sendTest(PAY_SURVEY, "me@example.com");
    expect(sent).toHaveLength(LANGS.length);
    expect(sent.every((m) => m.subject.startsWith("[TEST] ") && m.html.includes("u=preview"))).toBe(true);
  });
});

describe("pay survey pages", () => {
  it("records a click on POST only (link scanners GET), keeps the latest, and stores a note as feedback", async () => {
    const { pay, user, notes, db } = setup();
    user("a");
    await serve(pay, async (base) => {
      const got = await fetch(base + local(pay.url("a", "start")));
      expect(got.status).toBe(200);
      expect(await got.text()).toContain("What should I fix first in my Google Ads account?");
      expect(pay.results().total).toBe(0);  // a GET records nothing
      await fetch(base + local(pay.url("a", "start")), { method: "POST" });
      await fetch(base + local(pay.url("a", "waste")), { method: "POST" });
      expect(pay.results()).toEqual({ total: 1, byChoice: { waste: 1 }, byLang: { en: 1 }, clicks: 2, notes: 0 });
      const bad = await fetch(base + local(pay.url("a", "waste")).replace(/s=[^&]+/, "s=forged"), { method: "POST" });
      expect(bad.status).toBe(400);
      await fetch(base + local(pay.url("a", "waste", "en")).replace("/pick?", "/pick/note?"), { method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" }, body: "note=Only+if+it+emails+me" });
      expect(notes).toEqual([["a@example.com", `Pay survey: ${PAY_CHOICES.waste} (en)\n\nOnly if it emails me`]]);
      expect(pay.results().notes).toBe(1);
      // Not a user (a test copy's links): the page shows, nothing is recorded.
      await fetch(base + local(pay.url("preview", "budget")), { method: "POST" });
      expect((db.prepare("SELECT count(*) n FROM survey_answers WHERE user_id = 'preview'").get() as any).n).toBe(0);
    });
  });

  it("the language row's page asks in that language with the reader's own answer links, and records nothing", async () => {
    const { pay, user } = setup();
    user("a");
    await serve(pay, async (base) => {
      const res = await fetch(base + local(pay.questionUrl("a", "de")));
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain('lang="de"');
      expect(html).toContain("Verschwendete Ausgaben stoppen");
      expect(html).toContain(`href="${local(pay.url("a", "waste", "de")).replace(/&/g, "&amp;")}"`);
      expect(pay.results().clicks).toBe(0);
      expect((await fetch(base + local(pay.questionUrl("a", "de")).replace(/s=[^&]+/, "s=forged"))).status).toBe(400);
      // Answering from there records the language it was asked in.
      await fetch(base + local(pay.url("a", "policy", "de")), { method: "POST" });
      expect(pay.results().byLang).toEqual({ de: 1 });
    });
  });

  it("an answer link with no language follows the browser", async () => {
    const { pay, user } = setup();
    user("a");
    await serve(pay, async (base) => {
      const html = await (await fetch(base + local(pay.url("a", "no_ads")), { headers: { "accept-language": "ar-SA,ar;q=0.9" } })).text();
      expect(html).toContain('lang="ar"');
      expect(html).toContain('dir="rtl"');
      expect(html).toContain("لا أستخدم Google Ads");
    });
  });
});
