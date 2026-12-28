/**
 * Paid plans (Plus, Pro, Agency, Agency 75) billing: a Stripe Checkout subscription, no webhook. Which plan someone is on follows their
 * subscription's price, so switching between Pro and Agency in Stripe's billing portal moves the plan too (the sweep).
 *
 * The user is in a chat, not on our site, so every billing link we hand out is a signed, expiring,
 * per-user URL (the AI shows it; the user clicks it). Paying lands on /upgraded, which verifies the
 * Checkout Session server-side and flips the plan. Two things that page can't see are covered by an
 * hourly sweep against Stripe: a buyer who pays
 * and closes the tab, and a subscription that later ends (cancelled at period end, unpaid).
 * past_due keeps the plan while Stripe retries the card; the sweep stamps users.sub_past_due_at and tells onPastDue once.
 */
import type { Express, Request, Response } from "express";
import type { DB, UserRow } from "./db.js";
import { now } from "./db.js";
import { safeEqual, sign } from "./crypto.js";
import { esc } from "./pages.js";
import { reconcileTeams } from "./teams.js";
import { isPaid, payingSql, planAccounts, planLabel, type Plan } from "./plans.js";

const LINK_TTL = 7 * 86400;
/** Subscription statuses that keep a paid plan (past_due: Stripe is still retrying the card). */
const LIVE = new Set(["active", "trialing", "past_due"]);
const APP = "camberstack-mcp";
/** Where a personal upgrade link was handed out (plan_events.src): an AI tool result, a lifecycle email, the account page. */
export type LinkSrc = "tool" | "email" | "account";
const SRCS = new Set<string>(["tool", "email", "account"]);

export interface BillingDeps {
  db: DB;
  baseUrl: string;
  /** Signs billing links; derived from ENCRYPTION_KEY so no new secret is needed. */
  signingKey: Buffer;
  stripe?: { secretKey: string; proPriceId: string; agencyPriceId?: string; agency75PriceId?: string; plusPriceId?: string };
  fetch?: typeof fetch;
  /** Told once per new subscription (adconversions.ts reports it for a user who came from a ChatGPT ad; paid-alert.ts mails the operator). */
  onPaid?: (userId: string, plan: Plan, subId: string) => void;
  /** A $0 checkout (a free first month): the plan started, nothing paid yet. The operator alert only; no ad conversion. */
  onTrial?: (userId: string, plan: Plan, subId: string) => void;
  /** Told once when a renewing subscription is set to cancel at period end, by them or by disconnecting (paid-alert.ts mails the operator). */
  onCancel?: (userId: string, plan: Plan, endsAt: number | null, disconnected?: boolean) => void;
  /** Told once when a disconnect couldn't cancel the plan at Stripe; the sweep keeps trying (paid-alert.ts mails the operator). */
  onCancelStuck?: (userId: string, plan: Plan, error: string) => void;
  /** Told once when the sweep sees a move between paid plans (the billing portal; paid-alert.ts mails the operator). */
  onSwitch?: (userId: string, from: Plan, to: Plan) => void;
  /** Told once when the sweep first sees a renewal payment failed (paid-alert.ts mails the operator). */
  onPastDue?: (userId: string, plan: Plan, inv: FailedInvoice) => void;
}

/** The unpaid renewal invoice, as far as Stripe told us: nulls when it couldn't be read. Amount in the currency's minor unit. */
export interface FailedInvoice { id: string | null; amount: number | null; currency: string | null; nextRetry: number | null }

/**
 * What disconnecting did to their plan. scheduled: it won't renew. already: they had cancelled it. ended: a failed renewal was
 * still being retried, so it ended now. pending: Stripe didn't confirm, and the sweep retries.
 */
export interface DisconnectCancel { state: "scheduled" | "already" | "ended" | "pending"; plan: Plan; ends: number | null }

export class Billing {
  constructor(private d: BillingDeps) {}

  get enabled(): boolean { return Boolean(this.d.stripe?.secretKey && this.d.stripe.proPriceId); }

  private sign(payload: string): string {
    return sign(this.d.signingKey, `billing:${payload}`);
  }

  get agencyEnabled(): boolean { return this.enabled && Boolean(this.d.stripe?.agencyPriceId); }
  get plusEnabled(): boolean { return this.enabled && Boolean(this.d.stripe?.plusPriceId); }
  /** Agency 75 is sold above Agency, so it needs Agency's price too. */
  get agency75Enabled(): boolean { return this.agencyEnabled && Boolean(this.d.stripe?.agency75PriceId); }

  /**
   * A link for one user, valid for a week. Null when billing (or, for "agency"/"agency75"/"plus", that plan) isn't configured.
   * "agency", "agency75" and "plus" are the upgrade link with plan=…: which plan to buy is the user's choice, so it isn't signed.
   */
  link(kind: "upgrade" | "billing" | "agency" | "agency75" | "plus", userId: string, src?: LinkSrc): string | null {
    if (!this.enabled || (kind === "agency" && !this.agencyEnabled) || (kind === "agency75" && !this.agency75Enabled)
      || (kind === "plus" && !this.plusEnabled)) return null;
    const plan = kind === "agency" || kind === "agency75" || kind === "plus";
    const k = plan ? "upgrade" : kind;
    const payload = `${userId}.${now() + LINK_TTL}`;
    // src isn't signed: it only labels the click for the funnel.
    return `${this.d.baseUrl}/${k}?t=${payload}.${this.sign(`${k}:${payload}`)}${plan ? `&plan=${kind}` : ""}${src && k === "upgrade" ? `&src=${src}` : ""}`;
  }

  /**
   * The /plans page through a personal link, so a view counts in the paywall funnel (ChatGPT connections get this instead
   * of an upgrade link). Works without Stripe: the page is facts only.
   */
  plansLink(userId: string, src?: LinkSrc): string {
    const payload = `${userId}.${now() + LINK_TTL}`;
    return `${this.d.baseUrl}/plans?t=${payload}.${this.sign(`plans:${payload}`)}${src ? `&src=${src}` : ""}`;
  }

  /** A link's unsigned `src` label, if it's one we hand out (plan_events.src); anything else is null. */
  static src(q: unknown): LinkSrc | null { return SRCS.has(String(q)) ? String(q) as LinkSrc : null; }

  /** One paywall funnel step (db.ts plan_events). Never throws: tracking must not break a page. */
  track(userId: string, kind: "upgrade_click" | "plans_view" | "paid" | "switch" | "lapsed", src: string | null = null): void {
    try {
      this.d.db.prepare("INSERT INTO plan_events (user_id, kind, src, at) VALUES (?, ?, ?, ?)").run(userId, kind, src, now());
    } catch { /* best effort */ }
  }

  /** The plan a live subscription pays for: Agency 75, Agency or Plus by its price, anything else Pro (the old $49 Pro price included). */
  private planOf(sub: any): Plan {
    const prices = (sub?.items?.data ?? []).map((i: any) => i.price?.id);
    if (this.d.stripe?.agency75PriceId && prices.includes(this.d.stripe.agency75PriceId)) return "agency75";
    if (this.d.stripe?.agencyPriceId && prices.includes(this.d.stripe.agencyPriceId)) return "agency";
    return this.d.stripe?.plusPriceId && prices.includes(this.d.stripe.plusPriceId) ? "plus" : "pro";
  }

  verify(kind: "upgrade" | "billing" | "plans", t: unknown): string | null {
    const [userId, exp, sig] = String(t ?? "").split(".");
    if (!userId || !exp || !sig) return null;
    return safeEqual(this.sign(`${kind}:${userId}.${exp}`), sig) && Number(exp) >= now() ? userId : null;
  }

  private async stripe(path: string, form?: Record<string, string>, method = form ? "POST" : "GET"): Promise<any> {
    const res = await (this.d.fetch ?? fetch)(`https://api.stripe.com/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${this.d.stripe!.secretKey}`, "content-type": "application/x-www-form-urlencoded" },
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(`Stripe ${path}: ${data?.error?.message ?? res.status}`), { status: res.status });
    return data;
  }

  private user(id: string): UserRow | undefined {
    return this.d.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  }

  /**
   * When the subscription's current period ends (it renews then, or ends if cancelled at period end). Stripe API versions from
   * 2025-03 moved current_period_end onto each item; older ones keep it on the subscription, so read either.
   */
  private period(sub: any): { end: number | null; cancel: number } {
    const item = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end;
    // A cancellation scheduled for a set date (cancel_at) ends it then, if that's sooner.
    const end = typeof sub?.cancel_at === "number" && (typeof item !== "number" || sub.cancel_at < item) ? sub.cancel_at : item;
    return { end: typeof end === "number" ? end : null, cancel: sub?.cancel_at_period_end || sub?.cancel_at ? 1 : 0 };
  }

  /** Records the period; a renewing subscription newly set to cancel stamps sub_cancel_seen_at and tells onCancel, once. */
  private savePeriod(userId: string, sub: any): void {
    const p = this.period(sub);
    const was = this.d.db.prepare("SELECT plan, sub_cancel_at_end c FROM users WHERE id = ?").get(userId) as { plan: Plan; c: number | null } | undefined;
    const newly = was?.c === 0 && p.cancel === 1;
    this.d.db.prepare(`UPDATE users SET sub_period_end = ?, sub_cancel_at_end = ?${newly ? ", sub_cancel_seen_at = ?" : p.cancel ? "" : ", sub_cancel_seen_at = NULL"} WHERE id = ?`)
      .run(...(newly ? [p.end, p.cancel, now(), userId] : [p.end, p.cancel, userId]));
    if (newly) try { this.d.onCancel?.(userId, was!.plan, p.end); } catch { /* an alert must not break the sweep */ }
  }

  /**
   * They disconnected: their plan won't renew (operator, 2026-12-28; someone paid for two logins). It runs to the end of the
   * period they paid for, so connecting again with another login loses nothing, and they can turn renewal back on in Manage
   * billing. Only for someone who disconnected themselves (session.ts disconnect), never a revoked or idle connection. Null
   * without a subscription of their own. Never throws: what Stripe didn't confirm stays in sub_cancel_wanted_at for the sweep.
   */
  async cancelOnDisconnect(userId: string): Promise<DisconnectCancel | null> {
    const u = this.d.db.prepare(`SELECT plan, stripe_sub, sub_period_end ends FROM users WHERE id = ? AND ${payingSql()}`).get(userId) as
      { plan: Plan; stripe_sub: string; ends: number | null } | undefined;
    if (!u) return null;
    this.d.db.prepare("UPDATE users SET sub_cancel_wanted_at = ? WHERE id = ?").run(now(), userId);
    try {
      if (!this.enabled) throw new Error("billing isn't configured");
      return await this.applyCancel(userId, u.plan, await this.stripe(`subscriptions/${u.stripe_sub}`), u.stripe_sub);
    } catch (e) {
      console.error(`billing: cancel on disconnect: ${userId}: ${(e as Error).message}`);
      try { this.d.onCancelStuck?.(userId, u.plan, (e as Error).message); } catch { /* an alert must not break a disconnect */ }
      return { state: "pending", plan: u.plan, ends: u.ends };
    }
  }

  /** Cancel at Stripe what a disconnect asked for, and record it. Throws if Stripe refuses, leaving sub_cancel_wanted_at set. */
  private async applyCancel(userId: string, plan: Plan, sub: any, subId: string): Promise<DisconnectCancel> {
    const done = (state: DisconnectCancel["state"], ends: number | null): DisconnectCancel => {
      this.d.db.prepare("UPDATE users SET sub_cancel_wanted_at = NULL WHERE id = ?").run(userId);
      return { state, plan, ends };
    };
    const end = () => {
      this.d.db.prepare("UPDATE users SET plan = 'free', paid_ended_at = ?, sub_past_due_at = NULL WHERE id = ?").run(now(), userId);
      this.syncTeams();
      return done("ended", null);
    };
    if (!LIVE.has(sub.status)) return end();
    // The period they'd keep was never paid for, and Stripe would go on charging the card for it. Ending now stops the retries.
    if (sub.status === "past_due") { await this.stripe(`subscriptions/${subId}`, undefined, "DELETE"); return end(); }
    const was = this.period(sub);
    const after = was.cancel ? was : this.period(await this.stripe(`subscriptions/${subId}`, { cancel_at_period_end: "true" }));
    if (!after.cancel) throw new Error("Stripe left it renewing");
    // Not savePeriod: it stamps sub_cancel_seen_at, which sends cancel_feedback. Disconnecting has its own question (disconnects.ts).
    this.d.db.prepare("UPDATE users SET sub_period_end = ?, sub_cancel_at_end = 1 WHERE id = ?").run(after.end, userId);
    if (!was.cancel) try { this.d.onCancel?.(userId, plan, after.end, true); } catch { /* an alert must not break a disconnect */ }
    return done(was.cancel ? "already" : "scheduled", after.end);
  }

  /**
   * A renewal that failed: stamp when its invoice was made and tell onPastDue, once per failure; clear the stamp once Stripe
   * collects. The invoice read is best effort, since the alert is worth more than its details.
   */
  private async trackPastDue(userId: string, plan: Plan, sub: any): Promise<void> {
    const was = (this.d.db.prepare("SELECT sub_past_due_at t FROM users WHERE id = ?").get(userId) as { t: number | null } | undefined)?.t;
    const set = (t: number | null) => this.d.db.prepare("UPDATE users SET sub_past_due_at = ? WHERE id = ?").run(t, userId);
    if (sub.status !== "past_due") { if (was) set(null); return; }
    if (was) return;
    const id = typeof sub.latest_invoice === "string" ? sub.latest_invoice : null;
    let inv: any = null;
    if (id) try { inv = await this.stripe(`invoices/${id}`); } catch (e) { console.error(`billing sweep: invoice of ${userId}: ${(e as Error).message}`); }
    set(inv?.created ?? now());
    try {
      this.d.onPastDue?.(userId, plan, { id, amount: inv?.amount_due ?? null, currency: inv?.currency ?? null, nextRetry: inv?.next_payment_attempt ?? null });
    } catch { /* an alert must not break the sweep */ }
  }

  /**
   * users.paid_months: how many months this customer has paid for, from Stripe's invoices, so it covers subscriptions older than
   * our own events and skips a free first month ($0). A plan switch's proration isn't a month. Read once per period: again only
   * when the period moves, or while an invoice is still draft or open (Stripe renews about an hour before it charges).
   */
  private async countMonths(userId: string, customer: string | null, sub: any): Promise<void> {
    if (!customer) return;
    const end = this.period(sub).end;
    const was = this.d.db.prepare("SELECT paid_months n, paid_months_for f FROM users WHERE id = ?").get(userId) as { n: number | null; f: number | null };
    if (sub?.status === "active" && was.n !== null && end && was.f === end) return;
    try {
      const inv: any[] = (await this.stripe(`invoices?customer=${encodeURIComponent(customer)}&limit=100`)).data ?? [];
      const months = inv.filter((i) => i.status === "paid" && i.amount_paid > 0 && ["subscription_create", "subscription_cycle"].includes(i.billing_reason)).length;
      const waiting = inv.some((i) => i.status === "draft" || i.status === "open");
      this.d.db.prepare("UPDATE users SET paid_months = ?, paid_months_for = ? WHERE id = ?").run(months, waiting ? 0 : end ?? 0, userId);
    } catch (e) { console.error(`billing sweep: months of ${userId}: ${(e as Error).message}`); }
  }

  /** Did a subscription that ended end for want of payment? Someone who cancelled, past due or not, already knows. */
  private lapsed(userId: string, sub: any): boolean {
    const reason = sub?.cancellation_details?.reason;
    if (reason === "cancellation_requested") return false;
    return sub?.status === "unpaid" || reason === "payment_failed"
      || Boolean((this.d.db.prepare("SELECT sub_past_due_at t FROM users WHERE id = ?").get(userId) as { t: number | null } | undefined)?.t);
  }

  /** The first real payment on a subscription: one paid event (its id in src), and onPaid (ad conversion, operator alert). */
  private recordPaid(userId: string, plan: Plan, subId: string): void {
    if (this.d.db.prepare("SELECT 1 FROM plan_events WHERE user_id = ? AND kind = 'paid' AND src = ?").get(userId, subId)) return;
    this.track(userId, "paid", subId);
    try { this.d.onPaid?.(userId, plan, subId); } catch { /* reporting must not break a payment */ }
  }

  /**
   * A free first month that renewed into a paid one: the subscription is active (its invoice paid; past_due doesn't count)
   * and its period now ends past the free one. Then it's paid: recordPaid, once per subscription.
   */
  private convertTrial(userId: string, plan: Plan, subId: string, sub: any): void {
    const t = (this.d.db.prepare("SELECT trial_end FROM users WHERE id = ?").get(userId) as { trial_end: number | null } | undefined)?.trial_end;
    const end = this.period(sub).end;
    if (t && sub.status === "active" && end && end > t + 86400) this.recordPaid(userId, plan, subId);
  }

  /** Members follow their owner's plan (teams.ts). A failure there must not break a payment or the sweep, which retries hourly. */
  private syncTeams(): void {
    try { reconcileTeams(this.d.db); } catch (e) { console.error(`billing: teams: ${(e as Error).message}`); }
  }

  /** Apply a completed Checkout Session, on the plan its live subscription pays for. Idempotent; returns the user it upgraded. */
  private settle(session: any, sub: any): string | null {
    if (session?.status !== "complete" || session?.metadata?.app !== APP || !session.client_reference_id) return null;
    // A $0 checkout is a free first month (a 100%-off code): the plan starts, but nothing has been paid yet. Its paid event and
    // ad conversion wait for the first real invoice (sweep → convertTrial), and revenue counts leave it out until then.
    const trial = session.amount_total === 0;
    const r = this.d.db.prepare("UPDATE users SET plan = ?, stripe_customer = ?, stripe_sub = ? WHERE id = ?")
      .run(this.planOf(sub), String(session.customer ?? ""), String(session.subscription ?? ""), session.client_reference_id);
    if (r.changes && trial) {
      const first = this.d.db.prepare("UPDATE users SET trial_end = ? WHERE id = ? AND trial_end IS NULL").run(this.period(sub).end, session.client_reference_id);
      if (first.changes) try { this.d.onTrial?.(session.client_reference_id, this.planOf(sub), String(session.subscription)); } catch { /* an alert must not break a checkout */ }
    }
    // Settling repeats (the sweep, a reload of /upgraded): one paid event per subscription, its id in src.
    if (r.changes && !trial && session.subscription) this.recordPaid(session.client_reference_id, this.planOf(sub), String(session.subscription));
    if (r.changes) { this.savePeriod(session.client_reference_id, sub); this.syncTeams(); }
    return r.changes ? session.client_reference_id : null;
  }

  /**
   * Link completed checkouts whose subscription is still live (payers who closed the tab before /upgraded).
   * With `onlyUser`, just that user's, over the last day: run at the moment it matters (see refreshPlan).
   * Returns the users it upgraded.
   */
  private async settleCompleted(onlyUser?: string): Promise<string[]> {
    const since = now() - (onlyUser ? 86400 : 3 * 86400);
    const recent = await this.stripe(`checkout/sessions?limit=100&status=complete&created[gte]=${since}`);
    const upgraded: string[] = [];
    for (const s of recent.data ?? []) {
      if (onlyUser && s.client_reference_id !== onlyUser) continue;
      const u = s.metadata?.app === APP && s.client_reference_id ? this.user(s.client_reference_id) : undefined;
      if (!u || u.stripe_sub === s.subscription || !s.subscription) continue;
      // Only a subscription that is still live makes someone Pro. Without this, a checkout completed and then
      // cancelled within the 3-day window was re-linked (Pro) on every sweep and only undone by the next loop.
      const sub = await this.stripe(`subscriptions/${s.subscription}`);
      if (LIVE.has(sub.status) && this.settle(s, sub)) upgraded.push(u.id);
    }
    return upgraded;
  }

  /**
   * Called when a free user hits the paywall: did they just pay (and close the tab before /upgraded)?
   * Without this they'd stay blocked until the hourly sweep, right after paying. Never throws: if Stripe is
   * unreachable the paywall shows as usual and the sweep catches up.
   */
  async refreshPlan(userId: string): Promise<boolean> {
    if (!this.enabled) return false;
    try { return (await this.settleCompleted(userId)).includes(userId); } catch { return false; }
  }

  /** Hourly backstop: settle missed checkouts; follow a switch between paid plans; drop a plan whose subscription has ended. */
  async sweep(): Promise<void> {
    if (!this.enabled) return;
    // One bad answer from Stripe must not stop the rest: each step and each user fails on its own.
    try { await this.settleCompleted(); } catch (e) { console.error(`billing sweep: settle: ${(e as Error).message}`); }
    const paying = this.d.db.prepare(`SELECT id, plan, stripe_sub, stripe_customer, sub_cancel_wanted_at wanted FROM users WHERE ${payingSql()}`).all() as
      { id: string; plan: Plan; stripe_sub: string; stripe_customer: string | null; wanted: number | null }[];
    for (const p of paying) {
      let sub: any;
      try {
        sub = await this.stripe(`subscriptions/${p.stripe_sub}`);
      } catch (e) {
        // A subscription Stripe no longer has (deleted, or from test mode) has ended; anything else, retry next hour.
        if ((e as { status?: number }).status !== 404) { console.error(`billing sweep: ${p.id}: ${(e as Error).message}`); continue; }
        sub = { status: "missing" };
      }
      // Disconnected while Stripe was down: finish cancelling before anything below reads it as renewing.
      if (p.wanted && LIVE.has(sub.status)) {
        try {
          if ((await this.applyCancel(p.id, p.plan, sub, p.stripe_sub)).state === "ended") continue;
          sub = await this.stripe(`subscriptions/${p.stripe_sub}`);
        } catch (e) { console.error(`billing sweep: cancel ${p.id}: ${(e as Error).message}`); }
      }
      const plan = LIVE.has(sub.status) ? this.planOf(sub) : "free";
      // Back on Free: approvals made while paid were unlimited, so the change cap counts from now (session.ts capCounted).
      // A move between paid plans (the billing portal) is a funnel event; lifecycle.ts's plan_switch email reads it.
      if (plan !== p.plan && plan !== "free") {
        this.track(p.id, "switch", `${p.plan}>${plan}`);
        try { this.d.onSwitch?.(p.id, p.plan, plan); } catch { /* an alert must not break the sweep */ }
      }
      // Ended because the payment never came, not because they cancelled: lifecycle.ts's plan_lapsed email reads it.
      if (plan === "free" && this.lapsed(p.id, sub)) this.track(p.id, "lapsed", p.plan);
      if (plan !== p.plan) this.d.db.prepare(`UPDATE users SET plan = ?${plan === "free" ? ", paid_ended_at = ?, sub_past_due_at = NULL, sub_cancel_wanted_at = NULL" : ""} WHERE id = ?`)
        .run(...(plan === "free" ? [plan, now(), p.id] : [plan, p.id]));
      if (plan !== "free") { this.savePeriod(p.id, sub); this.convertTrial(p.id, plan, p.stripe_sub, sub); await this.trackPastDue(p.id, plan, sub); }
      await this.countMonths(p.id, p.stripe_customer, sub);
    }
    this.syncTeams();
    // Subscriptions that had ended before months were counted: once each.
    const ended = this.d.db.prepare("SELECT id, stripe_customer FROM users WHERE plan = 'free' AND paid_ended_at IS NOT NULL AND paid_months IS NULL")
      .all() as { id: string; stripe_customer: string | null }[];
    for (const e of ended) await this.countMonths(e.id, e.stripe_customer, null);
  }

  private portal?: string;
  /** A portal configuration made through the API is not Stripe's default, so name it explicitly. */
  /** A Stripe billing portal session for the customer, returning to /account. */
  private async portalUrl(customer: string): Promise<string> {
    const s = await this.stripe("billing_portal/sessions", { customer, return_url: `${this.d.baseUrl}/account`, ...(await this.portalConfig()) });
    return s.url as string;
  }

  private async portalConfig(): Promise<Record<string, string>> {
    if (!this.portal) {
      const list = await this.stripe("billing_portal/configurations?limit=10&active=true");
      const c = (list.data ?? []).find((x: any) => x.is_default) ?? list.data?.[0];
      if (!c) return {};
      this.portal = c.id as string;
    }
    return { configuration: this.portal };
  }

  mount(app: Express, page: (title: string, body: string) => string): void {
    const send = (res: Response, status: number, title: string, body: string) =>
      res.status(status).setHeader("Cache-Control", "no-store").type("html").send(page(title, body));
    const expired = (res: Response) => send(res, 400, "Link expired",
      `<p>This billing link has expired or is not valid. Ask your AI assistant to run Camberstack's <code>billing</code> tool for a fresh one.</p>`);

    app.get("/upgrade", async (req: Request, res: Response) => {
      const userId = this.verify("upgrade", req.query.t);
      const u = userId ? this.user(userId) : undefined;
      if (!u || !this.enabled) return expired(res);
      this.track(u.id, "upgrade_click", Billing.src(req.query.src));
      const want: Plan = req.query.plan === "agency75" && this.agency75Enabled ? "agency75" : req.query.plan === "agency" && this.agencyEnabled ? "agency"
        : req.query.plan === "plus" && this.plusEnabled ? "plus" : "pro";
      const name = planLabel(want);
      if (u.plan === want) return send(res, 200, `Already on ${name}`, `<p>${esc(u.email)} is already on Camberstack ${name}. Go back to your AI assistant and carry on.</p>`);
      // Already paying for the other plan: a second subscription would bill twice, so switch in Stripe's billing portal.
      // stripe_sub too: someone on a teammate's plan (teams.ts) may be an old customer with nothing to switch.
      if (isPaid(u.plan) && u.stripe_customer && u.stripe_sub) {
        try {
          return res.redirect(303, await this.portalUrl(u.stripe_customer));
        } catch (e) {
          return send(res, 502, "Billing unavailable", `<p>Stripe's billing page is not available (${esc((e as Error).message)}). Email us to change your plan.</p>`);
        }
      }
      try {
        const s = await this.stripe("checkout/sessions", {
          mode: "subscription",
          "line_items[0][price]": want === "agency75" ? this.d.stripe!.agency75PriceId! : want === "agency" ? this.d.stripe!.agencyPriceId! : want === "plus" ? this.d.stripe!.plusPriceId! : this.d.stripe!.proPriceId,
          "metadata[plan]": want,
          "line_items[0][quantity]": "1",
          client_reference_id: u.id,
          customer_email: u.email,
          allow_promotion_codes: "true",
          "metadata[app]": APP,
          "subscription_data[metadata][user_id]": u.id,
          success_url: `${this.d.baseUrl}/upgraded?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${this.d.baseUrl}/#pricing`,
        });
        res.redirect(303, s.url);
      } catch (e) {
        send(res, 502, "Checkout unavailable", `<p>Stripe could not start checkout (${esc((e as Error).message)}). Try again in a minute.</p>`);
      }
    });

    app.get("/upgraded", async (req: Request, res: Response) => {
      const id = String(req.query.session_id ?? "");
      if (!/^cs_[A-Za-z0-9_]+$/.test(id) || !this.enabled) return expired(res);
      try {
        const session = await this.stripe(`checkout/sessions/${id}`);
        // The link stays valid after a cancellation, so reloading it must not bring a plan back.
        const sub = session?.subscription ? await this.stripe(`subscriptions/${session.subscription}`) : null;
        const ok = sub && LIVE.has(sub.status) && this.settle(session, sub);
        if (!ok) return send(res, 400, "Payment not complete", `<p>We could not confirm this payment. If you were charged, email us and we will sort it out.</p>`);
        const plan = this.planOf(sub), name = planLabel(plan);
        send(res, 200, `You're on ${name}`, `<p><strong>Thanks, you're on Camberstack ${name}.</strong></p>
<p>Go back to your AI assistant and ask it to try again. ${plan === "plus" ? "Plus has unlimited applied changes on 1 Google Ads account."
  : `${name} has unlimited applied changes on up to ${planAccounts(plan)} Google Ads accounts.`}</p>
<p><a class="btn" href="/account">Go to your account</a></p>
<p class="muted">Change your card or cancel any time from your account page.</p>`);
      } catch (e) {
        send(res, 502, "Could not confirm", `<p>Stripe did not answer (${esc((e as Error).message)}). Your payment is safe; your plan updates within the hour.</p>`);
      }
    });

    app.get("/billing", async (req: Request, res: Response) => {
      const userId = this.verify("billing", req.query.t);
      const u = userId ? this.user(userId) : undefined;
      if (!u || !this.enabled) return expired(res);
      if (!u.stripe_customer) return send(res, 200, "No subscription", `<p>${esc(u.email)} has no Camberstack subscription.</p>`);
      try {
        res.redirect(303, await this.portalUrl(u.stripe_customer));
      } catch (e) {
        send(res, 502, "Billing unavailable", `<p>Stripe's billing page is not available (${esc((e as Error).message)}). Email us to change or cancel your plan.</p>`);
      }
    });
  }
}
