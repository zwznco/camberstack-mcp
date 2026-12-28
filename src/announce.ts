/**
 * Announcements: preset emails, written here and reviewed in a commit, each sent ONCE, when the operator clicks
 * Send on its page in the admin (admin.ts → Announcements → the preset's card). Nothing STARTS one on its own: no
 * job, no trigger (operator's rule, 2026-10-14; narrowed 2026-11-01, see batches below). The admin can't write or
 * edit one either: new text means a commit.
 *
 * Batches: at most DAILY_LIMIT a UTC day across all announcements, so one send leaves room in Resend's 100-a-day quota
 * for welcome and lifecycle mail. Once the operator has started a send, the hourly job (resume) carries on the next day
 * until everyone has it (operator, 2026-11-01). Only a started send continues: the recipient list stays fixed by started_at.
 *
 * They're account and feature updates, not promotions: under CAN-SPAM that makes them relationship messages
 * ("a change in the terms or features of" an account), which need an unsubscribe link but no postal address.
 * The footer carries MAIL_POSTAL_ADDRESS anyway whenever it's set.
 *
 * Recipients: the users table is the list, so there's one opt-out. Never anyone who unsubscribed (email_opt_out), never
 * an internal account (ADMIN_EMAILS, PRO_EMAILS), and only people who had signed up when the send started: someone who
 * joins later doesn't get old news. Each recipient is claimed in email_log (kind "announce:<id>") before the send, with
 * Resend's idempotency key too, so continuing a send, by the job or by "Finish sending" on its page, never sends anyone
 * twice. Once every recipient has it, the preset is marked sent and can't send again.
 */
import type { DB } from "./db.js";
/** many_accounts: a login reaching this many client accounts (users.ads_accounts) manages clients or several brands. */
export const MANY_ACCOUNTS = 5;
import { now } from "./db.js";
import type { Lifecycle } from "./lifecycle.js";
import { esc } from "./pages.js";
import { LANGS, SURVEY_ID, langOf, type Lang, type Survey } from "./survey.js";
import { PAY_SURVEY, type PaySurvey } from "./pay-survey.js";

/** barely_used: a Free login that made fewer than this many tool calls ever (PAY-SURVEY.md). */
export const BARELY_USED_CALLS = 5;
/** ...and signed up at least this many days before the send, so welcome and first_steps have had their go. */
export const BARELY_USED_MIN_DAYS = 7;

/** What a personal preset builds its links with. */
export interface SurveyLinks { survey?: Survey; pay?: PaySurvey }
/** Who an announcement goes to; time_zone and locale pick a personal preset's language (survey.ts langOf). */
export interface Recipient { id: string; email: string; plan: string; time_zone: string | null; locale: string | null }

export type Audience = "all" | "free" | "pro" | "many_accounts" | "barely_used";
export const AUDIENCES: Record<Audience, string> = { all: "Everyone", free: "Free plan", pro: "Paid and complimentary plans (Plus, Pro, Agency)",
  many_accounts: `Free or Plus logins reaching ${MANY_ACCOUNTS}+ Google Ads client accounts`,
  barely_used: `Free logins with fewer than ${BARELY_USED_CALLS} tool calls ever, signed up ${BARELY_USED_MIN_DAYS}+ days before the send` };

export interface Preset {
  id: string;
  /** When it's meant to go out, shown on its card: a note for the operator, nothing acts on it. */
  plan: string;
  audience: Audience;
  /** What it describes must be live before it can go out: Send stays locked until this is true. A test copy can still go. */
  ready?: () => boolean;
  subject: string;
  /** Plain text: blank lines between paragraphs, "- " bullets, **bold**, [text](https://…) links, bare https:// URLs. */
  body: string;
  /** A different email per recipient (their language, their own links); subject and body above are the English preview. */
  personal?: (u: Recipient, s: SurveyLinks, lang: Lang) => { subject: string; body: string; rtl?: boolean };
}

export const PRESETS: Preset[] = [
  {
    id: "ga4-open",
    plan: "Now: Google verified the Analytics scopes 2026-10-17 and they're on for everyone (projects/camberstack/README.md).",
    audience: "all",
    subject: "Google Analytics now works in Camberstack",
    body: `Hi,

Camberstack can now read your Google Analytics 4 data, alongside your Google Ads and Search Console. In Claude or ChatGPT, ask things like:

- Which landing pages turn ad clicks into conversions?
- How did paid and organic traffic compare last month?

New connections ask for Google Analytics on Google's sign-in screen, as an optional box. If you're already connected, the first time you ask, Camberstack gives you a link that adds it, no reconnecting. Changes to your Analytics settings still wait for your approval, and each one can be undone.

Everything else that changed recently: https://camberstack.io/changelog

Adam`,
  },
  {
    id: "merchant-center-open",
    plan: "Merchant Center went public 2026-11-04 (sent).",
    audience: "all",
    subject: "Google Merchant Center now works in Camberstack",
    body: `Hi,

Camberstack can now work with your Google Merchant Center products, alongside your Google Ads, Search Console and Google Analytics. In Claude or ChatGPT, ask things like:

- Why did my products stop showing on Google?
- Which disapproved products were earning the most from my Shopping ads?
- Fix the prices Google says don't match my site.

The first time you ask, Camberstack gives you a link that adds Merchant Center to your connection, no reconnecting. Product changes wait for your approval, your feed is never edited, and each change can be undone.

If your AI can't see it yet, reload Camberstack's tools. In Claude: start a new chat. In ChatGPT, only if you added Camberstack as a custom connector: Settings → Connectors → Camberstack → Refresh.

From November 15, Merchant Center is one of the services Free can cover, and Plus includes it. What each plan covers: https://camberstack.io/plans

Everything else that changed recently: https://camberstack.io/changelog

Adam`,
  },
  {
    id: "tag-manager-open",
    plan: "Tag Manager went public 2026-11-11 (Google verified the four tagmanager scopes that day; 0.30.0): send once 0.30.0 is live in prod. "
      + "~110 recipients at 50 a day, so it takes about three days.",
    audience: "all",
    subject: "Google Tag Manager now works in Camberstack",
    body: `Hi,

Camberstack can now work with your Google Tag Manager containers, alongside your Google Ads, Search Console, Google Analytics and Merchant Center. Tags are where conversion tracking quietly breaks, and now your AI can check them. In Claude or ChatGPT, ask things like:

- Is my Google Ads conversion tracking set up right?
- Why does Google Ads count more conversions than I get leads?
- Add a Conversion Linker and publish it.

It flags the usual problems: a conversion tag firing on every page, a missing Conversion Linker, tags that never fire, old Universal Analytics tags. Tag changes wait for your approval, nothing reaches your site until you approve a publish, and each change can be undone.

The first time you ask, Camberstack gives you a link that adds Tag Manager to your connection, no reconnecting. If your AI can't see it yet, reload Camberstack's tools. In Claude: start a new chat. In ChatGPT, only if you added Camberstack as a custom connector: Settings → Connectors → Camberstack → Refresh.

Tag Manager is included on every plan, Free too, alongside every other service. On Free, its changes count toward the same 10 applied changes a month as the rest. What each plan covers: https://camberstack.io/plans

More on what it can do: https://camberstack.com/google-tag-manager-mcp/

Adam`,
  },
  {
    id: "accounts-health",
    plan: "accounts_health went live in 0.51.0 (2026-11-29). Logins reaching 5+ client accounts on Free or Plus, where the "
      + "check shows other accounts' problems without their numbers: 11 on 2026-11-29. Written as a feature note; it never says how "
      + "many accounts the reader has (operator, 2026-11-29). No price, as every preset.",
    audience: "many_accounts",
    subject: "Check all your Google Ads accounts at once",
    body: `Hi,

If you look after more than one Google Ads account, Camberstack can now check all of them in one go. In Claude or ChatGPT, ask things like:

- Which of my clients need attention this week?
- Check all my Google Ads accounts for problems.
- Is anything broken across my accounts?

It looks at every account your Google login can reach, the last 30 days against the 30 before, and lists the ones that need a look, most urgent first:

- conversion tracking that stopped recording
- ads that stopped spending
- spend with no conversions
- conversions down by half on similar spend
- disapproved ads

Checking doesn't use any of your plan's accounts. Every plan shows which accounts have which problem; the numbers behind each show for the accounts your plan covers. What each plan covers: https://camberstack.io/plans

If your AI can't see it yet, reload Camberstack's tools. In Claude: start a new chat. In ChatGPT, only if you added Camberstack as a custom connector: Settings → Connectors → Camberstack → Refresh.

Adam`,
  },
  {
    id: "trend-report",
    plan: "performance_trend went live 2026-11-23 (0.48.0; Plus and above, demo for anyone). Everyone, no postal address (operator, "
      + "2026-11-23); no price in the text, as every preset (announce.test.ts). ~200 recipients at 50 a day, so about four days.",
    audience: "all",
    subject: "Ask Camberstack what changed in your ads, and why",
    body: `Hi,

When results move, the first question is "what changed?" Camberstack can now answer that in one go. In Claude or ChatGPT, ask things like:

- Why did my conversions drop this month?
- What changed in my account in the last two weeks?
- Is this campaign getting worse?

It compares the last few weeks with the weeks before, finds the campaigns that moved and the day each one shifted, and lines that day up with what was changed in your account around then. That covers a budget change, a paused campaign or a new bid strategy, whether it was made in Google Ads, through Camberstack, by another tool, or by one of Google's auto-applied recommendations. When the numbers point one way, it says what to look at next, such as a budget that started holding a campaign back.

It's part of Plus and above. On Free, you can try it on the demo account first: ask your AI what changed in Camberstack's demo account. What each plan covers: https://camberstack.io/plans

If your AI can't see it yet, reload Camberstack's tools. In Claude: start a new chat. In ChatGPT, only if you added Camberstack as a custom connector: Settings → Connectors → Camberstack → Refresh.

Adam`,
  },
  {
    id: SURVEY_ID,
    plan: "One-click survey (projects/camberstack/SURVEY-EMAIL.md): each answer is a signed link, so a click is the answer. "
      + "In the recipient's language by their Google Ads time zone (8 languages, English otherwise). Results on this page.",
    audience: "all",
    subject: "One click: what should Camberstack get better at?",
    body: `Hi,

You've been using Camberstack with your Google accounts. Which of these should it get better at first? One click is your answer, no reply needed.

- [Answering questions about my ads](https://camberstack.io/survey)
- [Checking my conversion tracking](https://camberstack.io/survey)
- [Cleaning up wasted search terms](https://camberstack.io/survey)
- [Keyword research](https://camberstack.io/survey)
- [Website traffic and SEO reports](https://camberstack.io/survey)
- [It already does what I need](https://camberstack.io/survey)

Thanks,
Adam`,
    personal: (u, s, lang) => need(s.survey).email(u.id, u.time_zone, lang),
  },
  {
    id: PAY_SURVEY,
    plan: "One-click question to Free users who connected but barely used it (projects/camberstack/PAY-SURVEY.md): which of four automations "
      + "would be worth paying for, or why none would. In the browser's language from sign-in, else the time zone's; English opens with a "
      + "row of links to the question in 7 other languages. Decision rule: PAY-SURVEY.md; counts on this page.",
    audience: "barely_used",
    subject: "Would any of these be worth paying for?",
    body: `[Ler em português](https://camberstack.io/pick/q) · [Leer en español](https://camberstack.io/pick/q) · [اقرأ بالعربية](https://camberstack.io/pick/q) · [Türkçe oku](https://camberstack.io/pick/q) · [Lire en français](https://camberstack.io/pick/q) · [Auf Deutsch lesen](https://camberstack.io/pick/q) · [中文阅读](https://camberstack.io/pick/q)

Hi,

You connected Camberstack to your Google account but haven't used it much, and I'd like to understand why. I'm Adam, and I built it.

Which of these, done for you automatically, would be worth paying for? One click is your answer, no reply needed. None of them runs on its own yet: your click decides which I build first.

- [Stop wasted spend: each week, find search terms that cost money but never convert, and block them once I approve](https://camberstack.io/pick)
- [Watch my conversion tracking: tell me when conversions stop recording, with the fix ready](https://camberstack.io/pick)
- [Catch disapproved ads: tell me when Google rejects an ad, with a compliant rewrite ready](https://camberstack.io/pick)
- [Guard my budget: tell me when spend jumps or a campaign stops showing ads](https://camberstack.io/pick)
- [I didn't know what to ask it: show me where to start](https://camberstack.io/pick)
- [I don't run Google Ads](https://camberstack.io/pick)
- [I was just looking](https://camberstack.io/pick)

Or just reply to this email. I read every one.

Thanks,
Adam`,
    personal: (u, s, lang) => need(s.pay).email(u.id, lang),
  },
];

function need<T>(x: T | undefined): T {
  if (!x) throw new Error("This announcement needs its survey links, which aren't set up.");
  return x;
}

export interface SendState { started_at: number | null; sent_at: number | null; sent: number }

/** Resend allows 2 requests a second by default; stay under it. */
const GAP_MS = 600;
/** Announcement emails a UTC day. */
export const DAILY_LIMIT = 50;
const DAY = 86_400;

export interface AnnounceDeps {
  db: DB;
  lifecycle: Lifecycle;
  internalEmails: Set<string>;
  /** False when Resend isn't configured: nothing can be sent. */
  canSend: boolean;
  dailyLimit?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Build the survey presets' per-recipient links; a personal preset can't send without its own. */
  survey?: Survey;
  paySurvey?: PaySurvey;
}

export class Announcements {
  /** Sends in progress in this process, so a double click doesn't start a second loop. */
  private sending = new Set<string>();
  constructor(private d: AnnounceDeps) {}

  get canSend(): boolean { return this.d.canSend; }

  /** The survey's answers so far (survey.ts), for its page in the admin. */
  surveyResults() { return this.d.survey?.results() ?? null; }
  /** The pay survey's answers so far (pay-survey.ts). */
  paySurveyResults() { return this.d.paySurvey?.results() ?? null; }

  /** False while what the preset describes isn't live yet. */
  ready(p: Preset): boolean { return p.ready?.() ?? true; }

  preset(id: string): Preset | undefined { return PRESETS.find((x) => x.id === id); }

  state(id: string): SendState & { running: boolean } {
    const r = this.d.db.prepare("SELECT started_at, sent_at FROM announcement_sends WHERE id = ?").get(id) as { started_at: number; sent_at: number | null } | undefined;
    const sent = (this.d.db.prepare("SELECT count(*) n FROM email_log WHERE kind = ?").get(`announce:${id}`) as { n: number }).n;
    return { started_at: r?.started_at ?? null, sent_at: r?.sent_at ?? null, sent, running: this.sending.has(id) };
  }

  /** How many more can go out today (UTC). */
  batchLeft(): number {
    const today = Math.floor(now() / DAY) * DAY;
    const n = (this.d.db.prepare("SELECT count(*) n FROM email_log WHERE kind LIKE 'announce:%' AND sent_at >= ?").get(today) as { n: number }).n;
    return Math.max(0, (this.d.dailyLimit ?? DAILY_LIMIT) - n);
  }

  /** Who it would go to now, or still will if a send was interrupted. Empty once it has been sent. */
  recipients(p: Preset): Recipient[] {
    const s = this.state(p.id);
    if (s.sent_at) return [];
    const plan = p.audience === "free" ? "AND u.plan = 'free'" : p.audience === "pro" ? "AND u.plan != 'free'"
      : p.audience === "many_accounts" ? `AND u.plan IN ('free', 'plus') AND coalesce(u.ads_accounts, 0) >= ${MANY_ACCOUNTS}`
      : p.audience === "barely_used" ? `AND u.plan = 'free' AND u.created_at <= ${(s.started_at ?? now()) - BARELY_USED_MIN_DAYS * DAY}
          AND (SELECT count(*) FROM tool_calls t WHERE t.user_id = u.id) < ${BARELY_USED_CALLS}` : "";
    return (this.d.db.prepare(`SELECT u.id, u.email, u.plan, u.time_zone, u.locale FROM users u WHERE u.email_opt_out = 0 ${plan} AND u.created_at <= ?
        AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.user_id = u.id AND e.kind = ?) ORDER BY u.created_at`)
      .all(s.started_at ?? now(), `announce:${p.id}`) as Recipient[])
      .filter((u) => !this.d.internalEmails.has(u.email.toLowerCase()));
  }

  /** One copy to one address, logged nowhere: for checking a preset before its send. A personal preset sends one per language. */
  async sendTest(id: string, to: string): Promise<void> {
    const p = this.preset(id);
    if (!p) throw new Error("No such announcement.");
    if (!this.d.canSend) throw new Error("Email isn't configured (RESEND_API_KEY).");
    if (!p.personal) { await this.d.lifecycle.sendAnnouncement(to, render(p, true), "preview"); return; }
    const sleep = this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for (const lang of LANGS) {
      await this.d.lifecycle.sendAnnouncement(to, this.message(p, { id: "preview", email: to, plan: "free", time_zone: null, locale: null }, true, lang), "preview");
      await sleep(GAP_MS);
    }
  }

  /** The email one recipient gets. */
  private message(p: Preset, u: Recipient, test: boolean, lang?: Lang) {
    if (!p.personal) return render(p, test);
    const m = p.personal(u, { survey: this.d.survey, pay: this.d.paySurvey }, lang ?? langOf(u));
    return render(m, test, m.rtl);
  }

  /**
   * The Send button: starts the send (fixing who's eligible) or continues one; refuses one that already went out. Sends
   * today's batch in the background; resume takes it from there.
   */
  start(id: string): Promise<{ sent: number; left: number }> {
    const p = this.preset(id);
    if (!p) throw new Error("No such announcement.");
    if (!this.d.canSend) throw new Error("Email isn't configured (RESEND_API_KEY).");
    if (!this.ready(p)) throw new Error("This announcement isn't ready: what it describes isn't live yet.");
    if (this.state(id).sent_at) throw new Error("This announcement was already sent; each one goes out once.");
    if (this.sending.has(id)) throw new Error("It's already sending.");
    this.d.db.prepare("INSERT OR IGNORE INTO announcement_sends (id, started_at) VALUES (?, ?)").run(id, now());
    this.sending.add(id);
    return this.run(p).finally(() => this.sending.delete(id));
  }

  /** The hourly job: the next batch of any send the operator started. Never starts one. */
  async resume(): Promise<void> {
    if (!this.d.canSend) return;
    for (const p of PRESETS) {
      const s = this.state(p.id);
      if (!s.started_at || s.sent_at || s.running || !this.ready(p) || !this.batchLeft()) continue;
      this.sending.add(p.id);
      await this.run(p).finally(() => this.sending.delete(p.id));
    }
  }

  /**
   * One batch. A failed send is unclaimed, so it's tried again. A 4xx is about that address: skip it, so it can't hold up
   * everyone else. Anything else (429 quota, 5xx, network) is about Resend: stop until the next run.
   */
  private async run(p: Preset): Promise<{ sent: number; left: number }> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const kind = `announce:${p.id}`;
    let sent = 0;
    for (const u of this.recipients(p).slice(0, this.batchLeft())) {
      if (!this.d.db.prepare("INSERT OR IGNORE INTO email_log (user_id, kind, sent_at) VALUES (?, ?, ?)").run(u.id, kind, now()).changes) continue;
      try {
        await this.d.lifecycle.sendAnnouncement(u.email, this.message(p, u, false), u.id, `${u.id}:${kind}`);
        sent++;
      } catch (e) {
        this.d.db.prepare("DELETE FROM email_log WHERE user_id = ? AND kind = ?").run(u.id, kind);
        console.error(`announcement ${p.id}: ${u.email}: ${(e as Error).message}`);
        if (!/^Resend 4(?!29)/.test((e as Error).message)) break;
      }
      await sleep(GAP_MS);
    }
    const left = this.recipients(p).length;
    if (!left) this.d.db.prepare("UPDATE announcement_sends SET sent_at = ? WHERE id = ? AND sent_at IS NULL").run(now(), p.id);
    return { sent, left };
  }
}

/** Subject + body as an email: paragraphs, "- " bullets, **bold**, [text](https://…) and bare https:// links. */
export function render(a: Pick<Preset, "subject" | "body">, test: boolean, rtl = false): { subject: string; text: string; html: string } {
  const inline = (s: string) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, (_m, t: string, u: string) => `<a href="${u}">${t}</a>`)
    // A sentence's closing punctuation isn't part of the URL.
    .replace(/(^|[\s(])(https:\/\/[^\s<)]*[^\s<).,;:!?'"])/g, (_m, pre: string, u: string) => `${pre}<a href="${u}">${u}</a>`);
  const html = a.body.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).map((b) => {
    const lines = b.split("\n");
    return lines.every((l) => l.startsWith("- "))
      ? `<ul style="margin:0 0 14px;padding-left:22px">${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join("")}</ul>`
      : `<p style="margin:0 0 14px">${lines.map(inline).join("<br>")}</p>`;
  }).join("");
  return {
    subject: `${test ? "[TEST] " : ""}${a.subject}`,
    text: a.body.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, "$1 ($2)"),
    html: `<div${rtl ? ' dir="rtl"' : ""} style="font:16px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;color:#1c1b19;max-width:560px">${html}</div>`,
  };
}
