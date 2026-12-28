/**
 * Team logins (0.62.0): Pro, Agency and Agency 75 include extra logins (plans.ts planLogins). The owner invites by email on
 * /account; the invitee signs in there with that Google address and joins. Each person keeps their own Google connection and
 * sees only what Google lets them open: what's shared is the plan and its account allowance (session.ts sharers).
 *
 * A member's users.plan is set to the owner's, with no stripe_sub, so everything that asks "Free or paid?" already gets it
 * right, and nothing that asks "is this a subscriber?" (payingSql: revenue, the Stripe sweep, paid emails) counts them.
 * reconcileTeams is the one place that keeps that true when the owner's plan moves; billing.ts runs it after every change.
 *
 * Joining takes a sign-in as the invited address, not a secret link, so a forwarded email lets nobody else in.
 */
import express, { type Express, type Request, type Response } from "express";
import type { DB, UserRow } from "./db.js";
import { now } from "./db.js";
import { esc } from "./pages.js";
import { sendMail } from "./lifecycle.js";
import { reportBug, reportError } from "./sentry.js";
import { ACCOUNT_WINDOW_DAYS, isPaid, planLabel, planLogins, type Plan } from "./plans.js";

/** A pending invitation lapses after this many days. */
const INVITE_DAYS = 30;
/** Invitations one owner may send a day: removing and inviting again must not become a way to send mail. */
const INVITES_PER_DAY = 10;
/** The invited address is erased this long after the invitation or membership ends (privacy policy). */
const KEEP_EMAIL_DAYS = 90;

export type TeamEnd = "removed" | "left" | "declined" | "expired" | "plan_ended" | "own_plan";
interface TeamRow { id: number; owner_id: string; email: string; member_id: string | null; invited_at: number; joined_at: number | null; ended_at: number | null }

const paysFor = (u: Pick<UserRow, "plan" | "stripe_sub"> | undefined) => Boolean(u && isPaid(u.plan) && u.stripe_sub);
const userOf = (db: DB, id: string) => db.prepare("SELECT id, email, plan, stripe_sub, plan_reset_at FROM users WHERE id = ?").get(id) as
  Pick<UserRow, "id" | "email" | "plan" | "stripe_sub" | "plan_reset_at"> | undefined;
/** An owner's members (first joined first), then pending invitations. */
const rowsOf = (db: DB, ownerId: string) => db.prepare(
  "SELECT * FROM team_members WHERE owner_id = ? AND ended_at IS NULL ORDER BY joined_at IS NULL, joined_at, id").all(ownerId) as TeamRow[];

type TeamEvent = "invited" | "joined" | "ended" | "plan" | "refused" | "mail_failed" | "check" | "leak";
/** One line in team_events and the server log: ids and codes only. Never throws: logging must not undo what it describes. */
export function logTeam(db: DB, kind: TeamEvent, ownerId: string | null, userId: string | null, detail: string | null = null): void {
  try {
    db.prepare("INSERT INTO team_events (at, owner_id, user_id, kind, detail) VALUES (?, ?, ?, ?, ?)").run(now(), ownerId, userId, kind, detail);
    console.log(`team ${kind}: owner=${ownerId ?? "-"} user=${userId ?? "-"}${detail ? ` ${detail}` : ""}`);
  } catch (e) { console.error(`team log: ${(e as Error).message}`); }
}

/** End an invitation or membership. A member goes back to Free, unless they now pay for a plan of their own. */
function end(db: DB, r: TeamRow, why: TeamEnd): void {
  db.prepare("UPDATE team_members SET ended_at = ?, ended_why = ? WHERE id = ? AND ended_at IS NULL").run(now(), why, r.id);
  logTeam(db, "ended", r.owner_id, r.member_id, why);
  if (r.joined_at && r.member_id && !paysFor(userOf(db, r.member_id))) db.prepare("UPDATE users SET plan = 'free' WHERE id = ?").run(r.member_id);
}

/**
 * Make every membership match its owner's plan: members follow it, the ones it no longer has room for (last joined first out) go
 * back to Free, and someone who bought their own plan leaves the team. Safe to repeat.
 */
export function reconcileTeams(db: DB, t = now()): void {
  db.transaction(() => {
    const owners = db.prepare("SELECT DISTINCT owner_id id FROM team_members WHERE ended_at IS NULL").all() as { id: string }[];
    for (const { id } of owners) {
      const owner = userOf(db, id);
      let room = paysFor(owner) ? planLogins(owner!.plan) - 1 : 0;
      for (const r of rowsOf(db, id)) {
        if (r.member_id && paysFor(userOf(db, r.member_id))) end(db, r, "own_plan");
        else if (!r.joined_at && r.invited_at < t - INVITE_DAYS * 86400) end(db, r, "expired");
        else if (room <= 0) end(db, r, "plan_ended");
        else {
          room--;
          const was = r.member_id ? userOf(db, r.member_id)?.plan : undefined;
          if (was && was !== owner!.plan) {
            db.prepare("UPDATE users SET plan = ? WHERE id = ?").run(owner!.plan, r.member_id);
            logTeam(db, "plan", id, r.member_id, `${was}>${owner!.plan}`);
          }
        }
      }
    }
    db.prepare("UPDATE team_members SET email = '' WHERE ended_at < ? AND email != ''").run(t - KEEP_EMAIL_DAYS * 86400);
  })();
}

/**
 * Things that must never be true of a shared plan, looked for after each billing sweep (server.ts), which has just reconciled:
 * anything found is a bug. Each goes to team_events and the error tracker, at most once a day.
 */
const CHECKS: Record<string, string> = {
  "member's plan differs from the owner's": `SELECT m.member_id id FROM team_members m JOIN users u ON u.id = m.member_id JOIN users o ON o.id = m.owner_id
    WHERE m.ended_at IS NULL AND u.plan != o.plan`,
  "member counted as a subscriber": `SELECT m.member_id id FROM team_members m JOIN users u ON u.id = m.member_id WHERE m.ended_at IS NULL AND coalesce(u.stripe_sub, '') != ''`,
  "team without a paying owner": `SELECT DISTINCT m.owner_id id FROM team_members m JOIN users o ON o.id = m.owner_id WHERE m.ended_at IS NULL AND (o.plan = 'free' OR coalesce(o.stripe_sub, '') = '')`,
  // Members join from Free only, so without a subscription there is nowhere else a plan could have come from.
  "paid plan kept after leaving": `SELECT DISTINCT m.member_id id FROM team_members m JOIN users u ON u.id = m.member_id WHERE u.plan != 'free' AND coalesce(u.stripe_sub, '') = ''
    AND NOT EXISTS (SELECT 1 FROM team_members n WHERE n.member_id = u.id AND n.ended_at IS NULL)`,
  "member also owns a team": `SELECT DISTINCT m.member_id id FROM team_members m JOIN team_members n ON n.owner_id = m.member_id WHERE m.ended_at IS NULL AND n.ended_at IS NULL`,
};
export function checkTeams(db: DB, report: (message: string, where: string) => void = reportBug): string[] {
  const found = Object.entries(CHECKS).flatMap(([what, sql]) => (db.prepare(sql).all() as { id: string }[]).map((r) => ({ what, id: r.id })));
  for (const o of db.prepare("SELECT owner_id id, count(*) n FROM team_members WHERE ended_at IS NULL GROUP BY 1").all() as { id: string; n: number }[])
    if (o.n > planLogins(userOf(db, o.id)?.plan ?? "free") - 1) found.push({ what: "more logins than the plan includes", id: o.id });
  for (const f of found) {
    if (db.prepare("SELECT 1 FROM team_events WHERE kind = 'check' AND user_id = ? AND detail = ? AND at > ?").get(f.id, f.what, now() - 86400)) continue;
    logTeam(db, "check", null, f.id, f.what);
    report(`team check: ${f.what}`, "teams");
  }
  return found.map((f) => `${f.what}: ${f.id}`);
}

export interface Team {
  owner: { id: string; email: string; plan: Plan };
  role: "owner" | "member";
  /** Everyone whose use counts toward the plan, the owner first. `since`: a member's use counts from when they joined. */
  people: { id: string; since: number; reset: number }[];
}

/** The team a user shares a plan with, or null: on their own, or nobody has joined yet. */
export function teamOf(db: DB, userId: string): Team | null {
  const mine = db.prepare("SELECT owner_id FROM team_members WHERE member_id = ? AND ended_at IS NULL").get(userId) as { owner_id: string } | undefined;
  const ownerId = mine?.owner_id ?? userId;
  const members = rowsOf(db, ownerId).filter((r) => r.member_id);
  const owner = members.length ? userOf(db, ownerId) : undefined;
  if (!owner) return null;
  return { owner: { id: owner.id, email: owner.email, plan: owner.plan as Plan }, role: mine ? "member" : "owner",
    people: [{ id: owner.id, since: 0, reset: owner.plan_reset_at ?? 0 },
      ...members.map((r) => ({ id: r.member_id!, since: r.joined_at!, reset: userOf(db, r.member_id!)?.plan_reset_at ?? 0 }))] };
}

/** When the user's last membership ended (session.ts accountWindow treats it like a paid plan ending), or null. */
export const teamEndedAt = (db: DB, userId: string): number | null =>
  (db.prepare("SELECT max(ended_at) t FROM team_members WHERE member_id = ? AND joined_at IS NOT NULL").get(userId) as { t: number | null }).t;

/** Open invitations to this address, newest first, with who sent each. */
export const invitesFor = (db: DB, email: string) => db.prepare(`SELECT m.id, o.email owner, o.plan FROM team_members m JOIN users o ON o.id = m.owner_id
    WHERE m.email = ? AND m.joined_at IS NULL AND m.ended_at IS NULL AND m.invited_at >= ? ORDER BY m.id DESC`)
  .all(email.toLowerCase(), now() - INVITE_DAYS * 86400) as { id: number; owner: string; plan: string }[];

/** Logins the user's own subscription includes, and how many are taken (pending invitations too); null when it has no extra ones. */
export function seats(db: DB, userId: string): { included: number; used: number; rows: TeamRow[] } | null {
  const u = userOf(db, userId);
  if (!paysFor(u) || planLogins(u!.plan) < 2) return null;
  const rows = rowsOf(db, userId);
  return { included: planLogins(u!.plan), used: rows.length + 1, rows };
}

/** "owner, with a@x.com, b@y.com (invited)" / "on a@x.com's plan" for the admin's user page; null when not on a team. */
export function teamLabel(db: DB, userId: string): string | null {
  const t = teamOf(db, userId);
  if (t?.role === "member") return `on ${t.owner.email}'s plan`;
  const rows = rowsOf(db, userId);
  return rows.length ? `owner, with ${rows.map((r) => `${r.email}${r.joined_at ? "" : " (invited)"}`).join(", ")}` : null;
}

/** Why an action didn't go as asked, for the page. Unless `title` says otherwise, nothing was changed. */
class TeamError extends Error {
  constructor(message: string, readonly title = "Nothing changed") { super(message); }
}

export function invite(db: DB, ownerId: string, address: string): string {
  const email = address.trim().toLowerCase();
  return db.transaction(() => {
    const s = seats(db, ownerId);
    if (!s) throw new TeamError("Your plan has no extra logins. Pro includes 2 and Agency 5.");
    if (email.length > 254 || !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email)) throw new TeamError("That doesn't look like an email address.");
    if (email === userOf(db, ownerId)!.email.toLowerCase()) throw new TeamError("That's your own address.");
    if (s.rows.some((r) => r.email === email)) throw new TeamError(`${email} is already on your team or invited.`);
    if (s.used >= s.included) throw new TeamError(`All ${s.included} of your plan's logins are taken. Remove one first.`);
    const today = (db.prepare("SELECT count(*) n FROM team_members WHERE owner_id = ? AND invited_at > ?").get(ownerId, now() - 86400) as { n: number }).n;
    if (today >= INVITES_PER_DAY) throw new TeamError("That's the daily limit for invitations. Try again tomorrow.");
    db.prepare("INSERT INTO team_members (owner_id, email, invited_at) VALUES (?, ?, ?)").run(ownerId, email, now());
    logTeam(db, "invited", ownerId, null);
    return email;
  })();
}

/** The signed-in user takes an invitation sent to their address. */
export function join(db: DB, userId: string, inviteId: number): void {
  db.transaction(() => {
    reconcileTeams(db);  // the owner's plan may have moved since the invitation
    const u = userOf(db, userId)!;
    const r = db.prepare("SELECT * FROM team_members WHERE id = ? AND email = ? AND joined_at IS NULL AND ended_at IS NULL").get(inviteId, u.email.toLowerCase()) as TeamRow | undefined;
    if (!r) throw new TeamError("That invitation is no longer open. Ask for a new one.");
    // Free only: joining must never replace a plan they pay for, and a member is never on two teams.
    if (u.plan !== "free") throw new TeamError(ownPlanFirst(u.plan));
    // An ended subscription's id would make them read as a subscriber (payingSql). stripe_customer stays: it finds their old invoices.
    db.prepare("UPDATE users SET plan = ?, stripe_sub = NULL WHERE id = ?").run(userOf(db, r.owner_id)!.plan, userId);
    db.prepare("UPDATE team_members SET member_id = ?, joined_at = ? WHERE id = ?").run(userId, now(), r.id);
    logTeam(db, "joined", r.owner_id, userId);
  })();
}
const ownPlanFirst = (plan: string) => `You're already on ${planLabel(plan)}. End that plan first (Manage billing), then join once it has ended, so you don't pay twice.`;

/** The owner removes a member or invitation; a member leaves; an invitee declines. Anyone else's row is left alone. */
export function endOwn(db: DB, u: Pick<UserRow, "id" | "email">, rowId: number): void {
  db.transaction(() => {
    const r = db.prepare("SELECT * FROM team_members WHERE id = ? AND ended_at IS NULL").get(rowId) as TeamRow | undefined;
    if (!r) return;
    if (r.owner_id === u.id) end(db, r, "removed");
    else if (r.member_id === u.id) end(db, r, "left");
    else if (!r.joined_at && r.email === u.email.toLowerCase()) end(db, r, "declined");
  })();
}

/** The Team section of /account; "" when there's nothing to say. `readOnly`: an admin logged in as the user. */
export function teamSection(db: DB, u: UserRow, readOnly = false): string {
  const button = (action: string, id: number, label: string, cls = "linkish") => readOnly ? ""
    : ` <form method="post" action="/account/team/${action}" style="display:inline"><input type="hidden" name="id" value="${id}"><button class="${cls}">${label}</button></form>`;
  const out: string[] = [];
  const mine = db.prepare("SELECT m.id, o.email FROM team_members m JOIN users o ON o.id = m.owner_id WHERE m.member_id = ? AND m.ended_at IS NULL").get(u.id) as { id: number; email: string } | undefined;
  if (mine) out.push(`<p>You're on <strong>${esc(mine.email)}</strong>'s ${planLabel(u.plan)} plan. They pay for it, and you share its account limit. Leaving puts you on Free.</p>
<p>${button("end", mine.id, "Leave this plan")}</p>`);
  else for (const i of invitesFor(db, u.email)) out.push(`<p><strong>${esc(i.owner)}</strong> invited you to share their ${planLabel(i.plan)} plan. You keep your own Google sign-in, and you don't see each other's changes. They'll see your email address.</p>
<p>${u.plan === "free" ? button("join", i.id, "Join", "btn") : esc(ownPlanFirst(u.plan))}${button("end", i.id, "Decline")}</p>`);
  const s = seats(db, u.id);
  if (s) out.push(`<p>${planLabel(u.plan)} includes ${s.included} logins, and ${s.used} ${s.used === 1 ? "is" : "are"} in use. Each person signs in with their own Google account and sees only what Google lets them open. You share the plan's account limit; an account two of you use counts once.</p>
<ul><li>${esc(u.email)} (you)</li>${s.rows.map((r) => `<li>${esc(r.email)}${r.joined_at ? "" : ` <span class="muted">(invited)</span>`}${button("end", r.id, "Remove")}</li>`).join("")}</ul>
${readOnly || s.used >= s.included ? "" : `<form class="invite" method="post" action="/account/team/invite"><label for="invite-email">Their Google account's email</label><div><input type="email" id="invite-email" name="email" placeholder="name@company.com" autocomplete="off" required maxlength="254"><button class="btn">Invite</button></div></form>`}`);
  return out.length ? `<h2 id="team">Team</h2>\n<div class="card team">${out.join("\n")}</div>` : "";
}

export interface TeamDeps {
  db: DB;
  baseUrl: string;
  mail?: { apiKey: string; from: string; replyTo: string };
  mailFetch?: typeof fetch;
  signedIn: (req: Request) => { u: UserRow; by: string | null } | undefined;
  page: (title: string, body: string) => string;
}

async function sendInvite(d: TeamDeps, owner: UserRow, to: string): Promise<void> {
  if (!d.mail) { console.log("team invite (mail off)"); return; }
  const what = `${owner.email} invited you to share their Camberstack ${planLabel(owner.plan)} plan. Camberstack lets your AI app read and, with your approval, change Google Ads.`;
  const steps = [`Connect Camberstack to your AI app, signing in with ${to} (skip this if you already have): ${d.baseUrl}/#setup`,
    `Sign in at ${d.baseUrl}/account with the same address and press Join.`];
  const foot = `The invitation is open for ${INVITE_DAYS} days. If you weren't expecting it, ignore this email.`;
  await sendMail(d.mail.apiKey, { from: d.mail.from, to: [to], reply_to: d.mail.replyTo, subject: "You're invited to share a Camberstack plan",
    text: [what, "", ...steps.map((s, i) => `${i + 1}. ${s}`), "", foot].join("\n"),
    html: `<p>${esc(what)}</p><ol>${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol><p style="color:#666">${esc(foot)}</p>` }, d.mailFetch);
}

export function mountTeams(app: Express, d: TeamDeps): void {
  const post = (path: string, act: (me: UserRow, body: Record<string, unknown>) => void | Promise<void>) =>
    app.post(`/account/team/${path}`, express.urlencoded({ extended: false, limit: "1kb" }), async (req: Request, res: Response) => {
      const s = d.signedIn(req);
      if (!s) { res.redirect(303, "/account"); return; }
      const fail = (status: number, why: string, title = "Nothing changed") => void res.status(status).type("html").send(d.page(title, `<p>${esc(why)}</p><p><a href="/account#team">Back to your account</a></p>`));
      if (s.by) return fail(403, "Only the user can change their team.");
      try { await act(s.u, req.body ?? {}); } catch (e) {
        if (e instanceof TeamError) {
          logTeam(d.db, "refused", null, s.u.id, `${path}: ${e.message.replace(/\S+@\S+/g, "<address>")}`);
          return fail(400, e.message, e.title);
        }
        throw e;
      }
      res.redirect(303, "/account#team");
    });
  post("invite", async (me, b) => {
    const to = invite(d.db, me.id, String(b.email ?? ""));
    try { await sendInvite(d, me, to); } catch (e) {
      logTeam(d.db, "mail_failed", me.id, null);
      reportError(e, "team invite");
      throw new TeamError(`${to} is invited, but the email didn't send. Ask them to sign in at ${d.baseUrl}/account with that address and press Join.`, "Invited, but not emailed");
    }
  });
  post("join", (me, b) => join(d.db, me.id, Number(b.id)));
  post("end", (me, b) => endOwn(d.db, me, Number(b.id)));
}

/** Said when a plan's accounts are taken: the member can't move the plan themselves. */
export const MEMBER_LIMIT_NOTE = `This plan is shared, and its owner manages it. An account opens once nobody on the team has used it for ${ACCOUNT_WINDOW_DAYS} days.`;
