/**
 * When a connection ended, and how (2026-12-26). Before this only users.enc_refresh was cleared, so why someone was disconnected
 * had to be guessed from tool errors. One row per ending; connecting again leaves the row.
 *   account_page  the button on /account
 *   tool          the disconnect tool
 *   revoked       Google refused the stored token on a call (removed at myaccount.google.com, or a Workspace rule; not a password
 *                 change, which only ends tokens with Gmail scopes). Seen on their next call, so `at` can be later than the loss.
 *                 lifecycle.ts access_lost emails these; the two above chose to leave and are never emailed about it
 *   idle          retention.ts, after six months without use
 *
 * Someone who used the button is asked why on the page that confirms it: optional, one answer and a box to say more. The answer
 * goes to survey_answers (survey = DISCONNECT_SURVEY), a note to `feedback` and the operator, like cancel-survey.ts. Their
 * session is closed by then, so the form is signed.
 */
import express, { type Express } from "express";
import type { DB } from "./db.js";
import { now } from "./db.js";
import { safeEqual, sign } from "./crypto.js";
import { esc } from "./pages.js";

export type DisconnectHow = "account_page" | "tool" | "revoked" | "idle";
export const HOW_LABEL: Record<DisconnectHow, string> = {
  account_page: "account page", tool: "in chat", revoked: "Google revoked", idle: "idle 6 months",
};

/** Clear the user's Google token and log how it ended. Nothing is logged if there was no token to clear. */
export function endConnection(db: DB, userId: string, how: DisconnectHow, detail: string | null = null): void {
  db.transaction(() => {
    if (db.prepare("UPDATE users SET enc_refresh = NULL WHERE id = ? AND enc_refresh IS NOT NULL").run(userId).changes) {
      db.prepare("INSERT INTO disconnects (user_id, at, how, detail) VALUES (?, ?, ?, ?)").run(userId, now(), how, detail);
    }
  })();
}

export const DISCONNECT_SURVEY = "disconnect";
export const DISCONNECT_REASONS = {
  wrong_login: "I connected the wrong Google account",
  access: "I wasn't comfortable with the access it asks for",
  not_working: "I couldn't get it to work",
  missing: "It's missing something I need",
  switched: "I'm using a different tool",
  done: "I was only trying it out",
  other: "Another reason",
} as const;
type DisconnectReason = keyof typeof DISCONNECT_REASONS;
const NOTE_MAX = 5000;
const NOTE_PREFIX = "Disconnected: ";

export interface DisconnectSurveyDeps {
  db: DB;
  signingKey: Buffer;
  /** Stores a note in `feedback` and mails the operator (feedback.ts submitFeedback). */
  submit: (email: string, message: string) => Promise<boolean>;
}

export class DisconnectSurvey {
  constructor(private d: DisconnectSurveyDeps) {}

  private sig(userId: string): string { return sign(this.d.signingKey, `survey:${DISCONNECT_SURVEY}:${userId}`); }

  /** The question, for the page that confirms a disconnect. */
  form(userId: string): string {
    return `<h2>What made you disconnect?</h2>
<p>Optional. It helps me fix what didn't work.</p>
<form method="post" action="/account/disconnect/why?u=${encodeURIComponent(userId)}&s=${this.sig(userId)}">
${Object.entries(DISCONNECT_REASONS).map(([k, v]) => `<p><label><input type="radio" name="c" value="${k}" required> ${esc(v)}</label></p>`).join("\n")}
<p><label for="note">Anything to add? (optional)</label></p>
<p><textarea id="note" name="note" rows="4" maxlength="${NOTE_MAX}" style="width:100%;max-width:560px;font:inherit"></textarea></p>
<p><button class="btn" style="border:0;cursor:pointer">Send</button></p></form>`;
  }

  mount(app: Express, page: (title: string, body: string) => string): void {
    app.post("/account/disconnect/why", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
      const u = String(req.query.u ?? ""), c = String(req.body?.c ?? "");
      const user = u && Object.hasOwn(DISCONNECT_REASONS, c) && safeEqual(this.sig(u), String(req.query.s ?? ""))
        ? this.d.db.prepare("SELECT email FROM users WHERE id = ?").get(u) as { email: string } | undefined : undefined;
      if (!user) { res.status(400).type("html").send(page("That didn't send", "<p>This form isn't valid any more. You're still disconnected.</p>")); return; }
      this.d.db.prepare("INSERT INTO survey_answers (survey, user_id, choice, lang, at) VALUES (?, ?, ?, 'en', ?)").run(DISCONNECT_SURVEY, u, c, now());
      const note = String(req.body?.note ?? "").trim().slice(0, NOTE_MAX);
      if (note.length >= 3) await this.d.submit(user.email, `${NOTE_PREFIX}${DISCONNECT_REASONS[c as DisconnectReason]}\n\n${note}`);
      res.type("html").send(page("Thank you", "<p>Got it. I read every one. You can close this page.</p>"));
    });
  }
}

/** Each ending, newest first, for the admin: the answer and note given after it (before any later ending), if any. */
export interface DisconnectRow { id: string; email: string; plan: string; at: number; how: DisconnectHow; detail: string | null; connected: number; reason: string | null; note: string | null }
export function recentDisconnects(db: DB, exclude: string[], limit = 100): DisconnectRow[] {
  const ex = new Set(exclude.map((e) => e.toLowerCase()));
  const until = "coalesce((SELECT min(n.at) FROM disconnects n WHERE n.user_id = d.user_id AND n.at > d.at), 9e12)";
  return (db.prepare(`SELECT u.id, u.email, u.plan, d.at, d.how, d.detail, u.enc_refresh IS NOT NULL connected,
        (SELECT a.choice FROM survey_answers a WHERE a.survey = ? AND a.user_id = u.id AND a.at >= d.at AND a.at < ${until} ORDER BY a.id DESC LIMIT 1) reason,
        (SELECT f.message FROM feedback f WHERE f.user_id = u.id AND f.message LIKE '${NOTE_PREFIX}%' AND f.at >= d.at AND f.at < ${until} ORDER BY f.id DESC LIMIT 1) note
      FROM disconnects d JOIN users u ON u.id = d.user_id ORDER BY d.at DESC, d.id DESC`).all(DISCONNECT_SURVEY) as DisconnectRow[])
    .filter((r) => !ex.has(r.email.toLowerCase())).slice(0, limit)
    .map((r) => ({ ...r, reason: r.reason ? DISCONNECT_REASONS[r.reason as DisconnectReason] ?? r.reason : null,
      note: r.note ? r.note.replace(/^Disconnected: [^\n]*\n+/, "") : null }));
}
