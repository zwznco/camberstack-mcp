import type { Q } from "./db.js";
import { payingSql } from "./plans.js";

/**
 * How far back users read (tool_calls.reach_days, 2026-11-30), for the admin's "History reach" card: sizes a possible
 * 30-day history window on Free (PRICING-TEST.md). Only calls on the user's own data with a window (a `service`, so not
 * the demo), and not Search Console-only calls, which stay free whatever the window. Free users who came from an ad
 * (ad_conversions) are their own row: ChatGPT ads test 2 brought mostly people with no Ads account.
 */
export const REACH_BUCKETS = [[0, 7, "≤7d"], [8, 30, "8–30d"], [31, 90, "31–90d"], [91, 365, "91–365d"], [366, 1e9, ">1y"]] as const;
export const WINDOW_DAYS = 30;

export interface ReachRow {
  group: "Free" | "Free (from ads)" | "Paid";
  /** Users with any call in scope in the window, and those reaching past WINDOW_DAYS. */
  users: number; over: number;
  calls: number; overCalls: number;
  /** Calls per REACH_BUCKETS entry. */
  buckets: number[];
}

export function historyReport(q: Q, since: number): { since: number; rows: ReachRow[] } {
  const from = Math.max(since, q<{ at: number | null }>("SELECT min(at) at FROM tool_calls WHERE reach_days IS NOT NULL")[0]?.at ?? since);
  const calls = q<{ user_id: string; reach: number; paying: number; ad: number }>(
    `SELECT c.user_id, c.reach_days reach, (${payingSql("u.")}) paying,
       EXISTS (SELECT 1 FROM ad_conversions a WHERE a.user_id = c.user_id) ad
     FROM tool_calls c JOIN {U} u ON u.id = c.user_id
     WHERE c.at >= ? AND c.ok = 1 AND c.reach_days IS NOT NULL AND coalesce(c.service, '') NOT IN ('', 'search_console')`, from);
  const groups = new Map<ReachRow["group"], { users: Set<string>; over: Set<string>; calls: number; overCalls: number; buckets: number[] }>();
  for (const g of ["Free", "Free (from ads)", "Paid"] as const) groups.set(g, { users: new Set(), over: new Set(), calls: 0, overCalls: 0, buckets: REACH_BUCKETS.map(() => 0) });
  for (const c of calls) {
    const g = groups.get(c.paying ? "Paid" : c.ad ? "Free (from ads)" : "Free")!;
    g.users.add(c.user_id); g.calls++;
    if (c.reach > WINDOW_DAYS) { g.over.add(c.user_id); g.overCalls++; }
    const b = REACH_BUCKETS.findIndex(([lo, hi]) => c.reach >= lo && c.reach <= hi);
    if (b >= 0) g.buckets[b]!++;
  }
  return {
    since: from,
    rows: [...groups].map(([group, g]) => ({ group, users: g.users.size, over: g.over.size, calls: g.calls, overCalls: g.overCalls, buckets: g.buckets })),
  };
}
