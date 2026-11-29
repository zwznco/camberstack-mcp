/**
 * accounts_health (0.51.0): every client account under a login checked at once, for "which of my clients need attention?".
 * An agency's question that no one-account tool answers: 12 of 13 agency-sized logins on Free had only ever looked at one
 * client (prod, 2026-11-29). Five light reads per account, each optional: a read Google refuses drops its check, never the
 * account. The window is the last 30 days to yesterday against the 30 before.
 *
 * What it flags, most urgent first (SEVERITY):
 *   tracking_stopped   a conversion action that was recording has gone quiet (checks.ts stoppedConversions, the same rule
 *                      account_overview uses), while the account is spending
 *   spend_stopped      it was spending (30+ clicks) and spent nothing this window
 *   wasted_spend       30+ clicks and spend this window, no conversions
 *   conversions_down   conversions at most half the window before (from 10+), with spend held at 70%+
 *   disapproved_ads    enabled ads in enabled ad groups and campaigns that Google disapproved
 */
import { CONVERSION_ACTIONS_QUERY, conversionCountsQuery, stoppedConversions } from "./checks.js";

export type Flag = "tracking_stopped" | "spend_stopped" | "wasted_spend" | "conversions_down" | "disapproved_ads";
export const SEVERITY: Flag[] = ["tracking_stopped", "spend_stopped", "wasted_spend", "conversions_down", "disapproved_ads"];
/** What each flag means, in words with no numbers: what Free sees for an account its plan doesn't cover. */
export const SAYS: Record<Flag, string> = {
  tracking_stopped: "conversion tracking may be broken: an action that was recording conversions has gone quiet",
  spend_stopped: "ads stopped spending: it was spending in the 30 days before and spent nothing in the last 30",
  wasted_spend: "spending with no conversions in the last 30 days",
  conversions_down: "conversions fell by half or more on similar spend",
  disapproved_ads: "Google disapproved some running ads",
};

/** Thresholds: small enough to catch a small client, big enough that one stray click doesn't flag an account. */
const MIN_CLICKS = 30, MIN_PRIOR_CONVERSIONS = 10, DROP = 0.5, SPEND_HELD = 0.7;
const DAY = 86400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

export interface Totals { cost: number; clicks: number; conversions: number }
export interface Health {
  flags: Flag[];
  /** The numbers behind each flag, and the window totals: shown only where the plan covers the account. */
  numbers: { last_30_days: Totals; previous_30_days: Totals; currency: string;
    top_spenders_without_conversions?: { campaign: string; cost: number; clicks: number }[];
    quiet_conversion_actions?: { name: string; last_conversion: string | null }[];
    disapproved_ads?: number };
  /** Checks Google didn't answer, so they say nothing either way. */
  unchecked?: string[];
}

const round = (n: number) => Math.round(n * 100) / 100;

function totals(rows: any[]): { all: Totals; byCampaign: Map<string, Totals & { name: string }> } {
  const all = { cost: 0, clicks: 0, conversions: 0 };
  const byCampaign = new Map<string, Totals & { name: string }>();
  for (const r of rows) {
    const cost = Number(r.metrics?.costMicros ?? 0) / 1e6, clicks = Number(r.metrics?.clicks ?? 0), conv = Number(r.metrics?.conversions ?? 0);
    all.cost += cost; all.clicks += clicks; all.conversions += conv;
    const id = String(r.campaign?.id ?? "");
    const c = byCampaign.get(id) ?? { name: String(r.campaign?.name ?? id), cost: 0, clicks: 0, conversions: 0 };
    c.cost += cost; c.clicks += clicks; c.conversions += conv;
    byCampaign.set(id, c);
  }
  return { all: { cost: round(all.cost), clicks: all.clicks, conversions: round(all.conversions) }, byCampaign };
}

export const campaignWindowQuery = (from: string, to: string) => `SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.clicks, metrics.conversions
    FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}'`;
export const DISAPPROVED_ADS_QUERY = `SELECT ad_group_ad.ad.id FROM ad_group_ad WHERE ad_group_ad.status = 'ENABLED' AND ad_group.status = 'ENABLED'
    AND campaign.status = 'ENABLED' AND ad_group_ad.policy_summary.approval_status = 'DISAPPROVED' LIMIT 1000`;

/**
 * One account's checks. `read` runs a GAQL query on it; `today` is YYYY-MM-DD. Null when Google answered neither window's
 * spend, which is every check that matters: the account is reported as not checked rather than as fine.
 */
export async function checkHealth(read: (q: string) => Promise<any[]>, today: string, currency: string): Promise<Health | null> {
  const t = Date.parse(`${today}T00:00:00Z`);
  const opt = (q: string) => read(q).catch(() => null);
  const [cur, prev, actions, counts, disapproved] = await Promise.all([
    opt(campaignWindowQuery(iso(t - 30 * DAY), iso(t - DAY))),
    opt(campaignWindowQuery(iso(t - 60 * DAY), iso(t - 31 * DAY))),
    opt(CONVERSION_ACTIONS_QUERY),
    opt(conversionCountsQuery(iso(t - 90 * DAY), today)),
    opt(DISAPPROVED_ADS_QUERY),
  ]);
  if (!cur && !prev) return null;
  const now = totals(cur ?? []), before = totals(prev ?? []);
  const a = now.all, b = before.all;
  const flags: Flag[] = [];
  const numbers: Health["numbers"] = { last_30_days: a, previous_30_days: b, currency };
  const unchecked: string[] = [];
  if (!cur || !prev) unchecked.push(!cur ? "last 30 days' spend" : "the 30 days before");

  if (actions && counts) {
    const stopped = stoppedConversions(actions, counts, today);
    const quiet = "conversions_stopped" in stopped.out ? (stopped.out.conversions_stopped as { actions: { name: string; last_conversion: string | null }[] }).actions : [];
    if (quiet.length && a.cost > 0) { flags.push("tracking_stopped"); numbers.quiet_conversion_actions = quiet.map((q) => ({ name: q.name, last_conversion: q.last_conversion })); }
  } else unchecked.push("conversion tracking");
  if (cur && prev && b.clicks >= MIN_CLICKS && b.cost > 0 && a.cost === 0) flags.push("spend_stopped");
  if (cur && a.clicks >= MIN_CLICKS && a.cost > 0 && a.conversions === 0) {
    flags.push("wasted_spend");
    numbers.top_spenders_without_conversions = [...now.byCampaign.values()].filter((c) => c.cost > 0 && c.conversions === 0)
      .sort((x, y) => y.cost - x.cost).slice(0, 3).map((c) => ({ campaign: c.name, cost: round(c.cost), clicks: c.clicks }));
  }
  if (cur && prev && b.conversions >= MIN_PRIOR_CONVERSIONS && a.conversions <= b.conversions * DROP && a.cost >= b.cost * SPEND_HELD) flags.push("conversions_down");
  if (disapproved) { if (disapproved.length) { flags.push("disapproved_ads"); numbers.disapproved_ads = disapproved.length; } }
  else unchecked.push("ad approvals");
  return { flags: SEVERITY.filter((f) => flags.includes(f)), numbers, ...(unchecked.length ? { unchecked } : {}) };
}

/** Most urgent first: by the worst flag, then by the most flags, then by spend. */
export function rank<T extends { flags: Flag[]; cost: number }>(xs: T[]): T[] {
  const worst = (x: T) => Math.min(...x.flags.map((f) => SEVERITY.indexOf(f)), SEVERITY.length);
  return [...xs].sort((x, y) => worst(x) - worst(y) || y.flags.length - x.flags.length || y.cost - x.cost);
}
