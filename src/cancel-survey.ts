/**
 * Why they cancelled (2026-11-29). When the hourly Stripe sweep first sees a subscription set to cancel at period end
 * (billing.ts sub_cancel_seen_at), lifecycle.ts sends `cancel_feedback`: a note from the operator asking what Camberstack
 * was missing. A reply goes straight to the operator; for anyone who won't write, each reason below is a signed one-click
 * link, and the page it opens offers a box to say more (stored in `feedback`, mailed to the operator like any message).
 * The aim is gaps, not win-back: gap-audit infers what users want from tool calls and can't see why someone leaves.
 *
 * Clicks are kept in survey_answers (survey = CANCEL_SURVEY), every click; the admin's Revenue tab counts each user's latest.
 * Link scanners: as in survey.ts, the GET page records nothing and posts the answer from JavaScript.
 * English only: few enough cancellations that the replies matter more than the counts.
 */
import express, { type Express } from "express";
import type { DB } from "./db.js";
import { now } from "./db.js";
import { safeEqual, sign } from "./crypto.js";
import { esc } from "./pages.js";

export const CANCEL_SURVEY = "cancel";
export const CANCEL_REASONS = {
  missing: "It's missing something I need",
  quality: "Its answers or suggestions weren't good enough",
  price: "It costs more than it's worth to me",
  usage: "I don't use it enough",
  switched: "I'm using something else",
  done: "I only needed it for a while",
} as const;
export type CancelReason = keyof typeof CANCEL_REASONS;
const NOTE_MAX = 5000;

export interface CancelSurveyDeps {
  db: DB;
  baseUrl: string;
  signingKey: Buffer;
  /** Stores a note in `feedback` and mails the operator (feedback.ts submitFeedback). */
  submit: (email: string, message: string) => Promise<boolean>;
}

export class CancelSurvey {
  constructor(private d: CancelSurveyDeps) {}

  private sig(userId: string): string { return sign(this.d.signingKey, `survey:${CANCEL_SURVEY}:${userId}`); }

  url(userId: string, reason: CancelReason): string {
    return `${this.d.baseUrl}/why?u=${encodeURIComponent(userId)}&c=${reason}&s=${this.sig(userId)}`;
  }

  links(userId: string): { label: string; url: string }[] {
    return (Object.keys(CANCEL_REASONS) as CancelReason[]).map((c) => ({ label: CANCEL_REASONS[c], url: this.url(userId, c) }));
  }

  mount(app: Express, page: (title: string, body: string) => string): void {
    const parse = (q: Record<string, unknown>) => {
      const u = String(q.u ?? ""), c = String(q.c ?? "");
      return { u, c: c as CancelReason, ok: !!u && c in CANCEL_REASONS && safeEqual(this.sig(u), String(q.s ?? "")) };
    };
    const qs = (p: { u: string; c: string }, s: unknown) => `u=${encodeURIComponent(p.u)}&c=${p.c}&s=${encodeURIComponent(String(s ?? ""))}`;
    const invalid = (res: express.Response) => res.status(400).type("html").send(page("Thanks", "<p>This link isn't valid. Thanks anyway!</p>"));
    const noteForm = (p: { u: string; c: string }, s: unknown) => `<form method="post" action="/why/note?${qs(p, s)}">
<p><label for="note">Anything to add? What would it have needed to do for you? (optional)</label></p>
<p><textarea id="note" name="note" rows="6" maxlength="${NOTE_MAX}" style="width:100%;max-width:560px;font:inherit"></textarea></p>
<p><button class="btn" style="border:0;cursor:pointer">Send</button></p></form>`;

    app.use("/why", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Robots-Tag", "noindex, nofollow"); next(); });

    app.get("/why", (req, res) => {
      const p = parse(req.query as Record<string, unknown>);
      if (!p.ok) return invalid(res);
      // Recorded by the POST, which the script sends at once; the button is for browsers without JavaScript.
      res.type("html").send(page("Thanks for telling me", `<form id="answer" method="post" action="/why?${qs(p, req.query.s)}">
<p>Your answer: <strong>${esc(CANCEL_REASONS[p.c])}</strong>.</p><noscript><button class="btn" style="border:0;cursor:pointer">Send my answer</button></noscript></form>
<script>fetch(document.getElementById("answer").action,{method:"POST"}).catch(function(){});</script>
${noteForm(p, req.query.s)}`));
    });

    app.post("/why", (req, res) => {
      const p = parse(req.query as Record<string, unknown>);
      if (!p.ok) { res.status(400).end(); return; }
      // A link for someone who isn't a user (a test copy) records nothing.
      if (this.d.db.prepare("SELECT 1 FROM users WHERE id = ?").get(p.u)) {
        this.d.db.prepare("INSERT INTO survey_answers (survey, user_id, choice, lang, at) VALUES (?, ?, ?, 'en', ?)").run(CANCEL_SURVEY, p.u, p.c, now());
      }
      res.type("html").send(page("Thanks for telling me", `<p>Your answer: <strong>${esc(CANCEL_REASONS[p.c])}</strong>.</p>${noteForm(p, req.query.s)}`));
    });

    app.post("/why/note", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
      const p = parse(req.query as Record<string, unknown>);
      if (!p.ok) return invalid(res);
      const note = String(req.body?.note ?? "").trim().slice(0, NOTE_MAX);
      const u = this.d.db.prepare("SELECT email FROM users WHERE id = ?").get(p.u) as { email: string } | undefined;
      if (u && note.length >= 3) await this.d.submit(u.email, `Cancelled: ${CANCEL_REASONS[p.c]}\n\n${note}`);
      res.type("html").send(page("Thank you", "<p>Got it. I read every one. You can close this page.</p>"));
    });
  }
}

/** Each user's latest reason, newest first, for the admin (internal accounts left out by the caller's `exclude`). */
export interface CancelAnswer { id: string; email: string; plan: string; reason: string; at: number; note: string | null }
/** The note is their latest one from the answer page (feedback rows starting "Cancelled: "), without that first line. */
export function cancelReasons(db: DB, exclude: string[]): CancelAnswer[] {
  const ex = new Set(exclude.map((e) => e.toLowerCase()));
  return (db.prepare(`SELECT u.id, u.email, u.plan, a.choice reason, a.at,
        (SELECT f.message FROM feedback f WHERE f.user_id = u.id AND f.message LIKE 'Cancelled: %' ORDER BY f.at DESC LIMIT 1) note
      FROM survey_answers a JOIN users u ON u.id = a.user_id
      WHERE a.survey = ? AND a.id = (SELECT max(id) FROM survey_answers b WHERE b.survey = a.survey AND b.user_id = a.user_id)
      ORDER BY a.at DESC`).all(CANCEL_SURVEY) as CancelAnswer[])
    .filter((r) => !ex.has(r.email.toLowerCase()))
    .map((r) => ({ ...r, note: r.note ? r.note.replace(/^Cancelled: [^\n]*\n+/, "") : null }));
}
