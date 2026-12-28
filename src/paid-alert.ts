/**
 * New-subscriber alert: mail the operator when someone starts a paid plan. billing.ts's onPaid fires once per new
 * subscription (the /upgraded page, a paywall refresh or the hourly sweep, whichever settles it first), so this sends
 * once per subscription; the subscription id is the Resend idempotency key, for a retry inside Resend's window.
 * A switch between paid plans in Stripe's portal (billing.ts onSwitch, from the hourly sweep) gets its own alert, notifySwitched,
 * as does a cancellation (notifyCancelled): neither is a new subscription. So does a failed renewal (notifyPastDue). Before 2026-12-09 switches weren't mailed at all.
 * Internal accounts (ADMIN_EMAILS, PRO_EMAILS) are left out, so testing checkout doesn't mail. Never throws.
 */
import type { FailedInvoice } from "./billing.js";
import type { DB } from "./db.js";
import { now } from "./db.js";
import { sendMail } from "./lifecycle.js";
import { esc } from "./pages.js";
import { PAID_PLANS, planLabel, planPrice, type Plan } from "./plans.js";

export interface PaidAlertDeps {
  db: DB;
  internalEmails: Set<string>;
  /** Resend, as in config.ts; unset (dev) = logged only. */
  mail?: { apiKey: string; from: string };
  to: string;
  adminUrl?: string;
  fetch?: typeof fetch;
}

const price = (p: Plan) => planPrice(p);

export function renderPaid(d: Pick<PaidAlertDeps, "db" | "adminUrl">, userId: string, plan: Plan, t = now(), trial = false) {
  const u = d.db.prepare("SELECT email, created_at FROM users WHERE id = ?").get(userId) as { email: string; created_at: number } | undefined;
  const email = u?.email ?? userId;
  const app = (d.db.prepare(`SELECT json_extract(cl.info, '$.client_name') app FROM tool_calls c JOIN clients cl ON cl.client_id = c.client_id
    WHERE c.user_id = ? ORDER BY c.at DESC LIMIT 1`).get(userId) as { app: string | null } | undefined)?.app ?? null;
  const click = (d.db.prepare("SELECT src FROM plan_events WHERE user_id = ? AND kind = 'upgrade_click' ORDER BY at DESC LIMIT 1")
    .get(userId) as { src: string | null } | undefined)?.src ?? null;
  const days = u ? Math.floor((t - u.created_at) / 86400) : null;
  const lines: [string, string][] = [
    ["Plan", `${planLabel(plan)} (${price(plan)})`],
    ["Signed up", days === null ? "unknown" : days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"} ago`],
    ...(app ? [["AI app", app] as [string, string]] : []),
    ...(click ? [["Upgrade link from", click] as [string, string]] : []),
  ];
  const link = d.adminUrl ? `${d.adminUrl}/users/${encodeURIComponent(userId)}` : "";
  // A free first month (a 100%-off code): said so, since nothing was paid. The paid alert follows if it renews.
  const what = trial ? `started a free month of Camberstack ${planLabel(plan)} (first invoice $0; paid if it renews)` : `subscribed to Camberstack ${planLabel(plan)}`;
  const subject = trial ? `New ${planLabel(plan)} free month: ${email}` : `New ${planLabel(plan)} subscriber: ${email}`;
  const text = [`${email} ${what}.`, "", ...lines.map(([k, v]) => `${k}: ${v}`), ...(link ? ["", link] : [])].join("\n");
  const html = `<p><strong>${esc(email)}</strong> ${esc(what)}.</p>
<table>${lines.map(([k, v]) => `<tr><td style="padding-right:12px;color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>
${link ? `<p><a href="${esc(link)}">Open in admin</a></p>` : ""}`;
  return { subject, text, html, email };
}

/** A subscriber set their plan to cancel at period end (billing.ts onCancel). Once per cancellation; never throws. */
export async function notifyCancelled(d: PaidAlertDeps, userId: string, plan: Plan, endsAt: number | null, disconnected = false): Promise<void> {
  try {
    const u = d.db.prepare("SELECT email, created_at FROM users WHERE id = ?").get(userId) as { email: string; created_at: number } | undefined;
    const email = u?.email ?? userId;
    if (d.internalEmails.has(email.toLowerCase())) return;
    const ends = endsAt ? new Date(endsAt * 1000).toISOString().slice(0, 10) : "unknown";
    const link = d.adminUrl ? `${d.adminUrl}/users/${encodeURIComponent(userId)}` : "";
    const subject = `Cancelled ${planLabel(plan)}: ${email}`;
    const did = disconnected ? `disconnected, so Camberstack ${planLabel(plan)} won't renew` : `set Camberstack ${planLabel(plan)} to cancel`;
    const note = disconnected ? "They were told when it ends, and don't get the cancel_feedback email." : "They get the cancel_feedback email asking what it was missing; replies and notes come to you.";
    const text = [`${email} ${did}. It stays active until ${ends}.`, note, ...(link ? ["", link] : [])].join("\n");
    const html = `<p><strong>${esc(email)}</strong> ${esc(did)}. It stays active until ${esc(ends)}.</p>
<p style="color:#666">${esc(note)}</p>${link ? `<p><a href="${esc(link)}">Open in admin</a></p>` : ""}`;
    if (!d.mail) { console.log(`cancel alert (mail off): ${subject}`); return; }
    await sendMail(d.mail.apiKey, { from: d.mail.from, to: [d.to], subject, text, html }, d.fetch, `cancel:${userId}:${endsAt ?? 0}`);
  } catch (e) {
    console.error(`cancel alert: ${(e as Error).message}`);
  }
}

/** They disconnected and Stripe didn't confirm the cancellation (billing.ts onCancelStuck); the hourly sweep retries. Never throws. */
export async function notifyCancelStuck(d: PaidAlertDeps, userId: string, plan: Plan, error: string): Promise<void> {
  try {
    const email = (d.db.prepare("SELECT email FROM users WHERE id = ?").get(userId) as { email: string } | undefined)?.email ?? userId;
    const subject = `Not cancelled yet, ${planLabel(plan)}: ${email}`;
    const lines = [`${email} disconnected, but Stripe didn't confirm cancelling Camberstack ${planLabel(plan)}: ${error}`,
      "The billing sweep retries every hour. If the admin Revenue tab still shows it renewing tomorrow, cancel it in Stripe."];
    if (!d.mail) { console.log(`cancel stuck alert (mail off): ${subject}`); return; }
    await sendMail(d.mail.apiKey, { from: d.mail.from, to: [d.to], subject, text: lines.join("\n"), html: lines.map((l) => `<p>${esc(l)}</p>`).join("") }, d.fetch, `cancelstuck:${userId}:${now()}`);
  } catch (e) {
    console.error(`cancel stuck alert: ${(e as Error).message}`);
  }
}

/** A subscriber moved between paid plans (billing.ts onSwitch). Once per switch the sweep sees; never throws. */
export async function notifySwitched(d: PaidAlertDeps, userId: string, from: Plan, to: Plan, t = now()): Promise<void> {
  try {
    const u = d.db.prepare("SELECT email, created_at FROM users WHERE id = ?").get(userId) as { email: string; created_at: number } | undefined;
    const email = u?.email ?? userId;
    if (d.internalEmails.has(email.toLowerCase())) return;
    const rank = (p: Plan) => (PAID_PLANS as readonly string[]).indexOf(p);
    const way = rank(to) > rank(from) ? "Upgraded" : "Downgraded";
    const fromL = `${planLabel(from)} (${price(from)})`, toL = `${planLabel(to)} (${price(to)})`;
    const link = d.adminUrl ? `${d.adminUrl}/users/${encodeURIComponent(userId)}` : "";
    const subject = `${way} ${planLabel(from)} → ${planLabel(to)}: ${email}`;
    const text = [`${email} switched Camberstack from ${fromL} to ${toL} in Stripe's billing portal.`,
      `They get the plan_switch email confirming it.`, ...(link ? ["", link] : [])].join("\n");
    const html = `<p><strong>${esc(email)}</strong> switched Camberstack from ${esc(fromL)} to ${esc(toL)} in Stripe's billing portal.</p>
<p style="color:#666">They get the plan_switch email confirming it.</p>${link ? `<p><a href="${esc(link)}">Open in admin</a></p>` : ""}`;
    if (!d.mail) { console.log(`switch alert (mail off): ${subject}`); return; }
    await sendMail(d.mail.apiKey, { from: d.mail.from, to: [d.to], subject, text, html }, d.fetch, `switch:${userId}:${from}>${to}:${t}`);
  } catch (e) {
    console.error(`switch alert: ${(e as Error).message}`);
  }
}

/** A renewal payment failed and Stripe is retrying it (billing.ts onPastDue). Once per failed invoice; never throws. */
export async function notifyPastDue(d: PaidAlertDeps, userId: string, plan: Plan, inv: FailedInvoice): Promise<void> {
  try {
    const u = d.db.prepare("SELECT email, last_seen_at FROM users WHERE id = ?").get(userId) as { email: string; last_seen_at: number | null } | undefined;
    const email = u?.email ?? userId;
    if (d.internalEmails.has(email.toLowerCase())) return;
    const utc = (t: number) => `${new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const lines: [string, string][] = [
      ["Plan", `${planLabel(plan)} (${price(plan)})`],
      ...(inv.amount !== null ? [["Owed", `${(inv.amount / 100).toFixed(2)} ${(inv.currency ?? "usd").toUpperCase()}`] as [string, string]] : []),
      ["Next retry", inv.nextRetry ? utc(inv.nextRetry) : "none scheduled that we could read: check Stripe"],
      ["Last used", u?.last_seen_at ? utc(u.last_seen_at) : "never"],
    ];
    const note = "They keep the plan while Stripe retries, and get the payment_failed email with a link to update their payment method.";
    const links: [string, string][] = [
      ...(inv.id ? [["Invoice in Stripe (why it failed)", `https://dashboard.stripe.com/invoices/${encodeURIComponent(inv.id)}`] as [string, string]] : []),
      ...(d.adminUrl ? [["Open in admin", `${d.adminUrl}/users/${encodeURIComponent(userId)}`] as [string, string]] : []),
    ];
    const subject = `Payment failed, ${planLabel(plan)}: ${email}`;
    const text = [`${email}'s Camberstack ${planLabel(plan)} renewal didn't go through.`, "", ...lines.map(([k, v]) => `${k}: ${v}`), "", note,
      ...links.map(([k, v]) => `${k}: ${v}`)].join("\n");
    const html = `<p><strong>${esc(email)}</strong>'s Camberstack ${esc(planLabel(plan))} renewal didn't go through.</p>
<table>${lines.map(([k, v]) => `<tr><td style="padding-right:12px;color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>
<p style="color:#666">${esc(note)}</p>${links.map(([k, v]) => `<p><a href="${esc(v)}">${esc(k)}</a></p>`).join("")}`;
    if (!d.mail) { console.log(`past due alert (mail off): ${subject}`); return; }
    await sendMail(d.mail.apiKey, { from: d.mail.from, to: [d.to], subject, text, html }, d.fetch, `pastdue:${inv.id ?? `${userId}:${now()}`}`);
  } catch (e) {
    console.error(`past due alert: ${(e as Error).message}`);
  }
}

export async function notifyPaid(d: PaidAlertDeps, userId: string, plan: Plan, subId: string, trial = false): Promise<void> {
  try {
    const m = renderPaid(d, userId, plan, now(), trial);
    if (d.internalEmails.has(m.email.toLowerCase())) return;
    if (!d.mail) { console.log(`paid alert (mail off): ${m.subject}`); return; }
    await sendMail(d.mail.apiKey, { from: d.mail.from, to: [d.to], subject: m.subject, text: m.text, html: m.html }, d.fetch, `${trial ? "trial" : "paid"}:${subId}`);
  } catch (e) {
    console.error(`paid alert: ${(e as Error).message}`);
  }
}
