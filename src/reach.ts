/**
 * How far back a call's data reaches, in whole days before today (tool_calls.reach_days, 2026-11-30). Sizes a possible
 * history window on Free: how many users read beyond 30 days, and how often. A number only: never the dates, the query
 * or anything else the user asked. Null when the call names no window (listings, changes, a query with no date clause).
 *
 * - `days` tools: the window itself; performance_trend compares two windows of `days`, so twice that.
 * - start_date (YYYY-MM-DD, or GA4's NdaysAgo / yesterday / today) wins over `days`, as the tools do.
 * - run_gaql / merchant_report: the furthest of the DURING literal and every quoted YYYY-MM-DD in the query.
 */
const DAY = 86_400_000;

/** GAQL's named ranges, as the furthest day each can reach back (a month-based range at its longest). */
const DURING: Record<string, number> = {
  TODAY: 0, YESTERDAY: 1, THIS_WEEK_MON_TODAY: 7, THIS_WEEK_SUN_TODAY: 7, LAST_WEEK_MON_SUN: 14, LAST_WEEK_SUN_SAT: 14,
  LAST_BUSINESS_WEEK: 14, THIS_MONTH: 31, LAST_MONTH: 62, THIS_YEAR: 366, LAST_YEAR: 731, ALL_TIME: 9999,
};

function daysBefore(date: string, today: number): number | null {
  const t = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((today - t) / DAY));
}

/** A start_date as the tools take it: YYYY-MM-DD, or GA4's relative forms. */
function startReach(start: string, today: number): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return daysBefore(start, today);
  const rel = /^(\d+)daysAgo$/.exec(start);
  if (rel) return Number(rel[1]);
  return start === "yesterday" ? 1 : start === "today" ? 0 : null;
}

function queryReach(query: string, today: number): number | null {
  let reach: number | null = null;
  const max = (n: number | null) => { if (n !== null && (reach === null || n > reach)) reach = n; };
  for (const m of query.matchAll(/\bDURING\s+([A-Z0-9_]+)/gi)) {
    const k = m[1]!.toUpperCase();
    const n = /^LAST_(\d+)_DAYS$/.exec(k);
    max(n ? Number(n[1]) : DURING[k] ?? null);
  }
  for (const m of query.matchAll(/['"](\d{4}-\d{2}-\d{2})['"]/g)) max(daysBefore(m[1]!, today));
  return reach;
}

export function reachDays(tool: string, args: unknown, now = Date.now()): number | null {
  if (!args || typeof args !== "object") return null;
  const a = args as { query?: unknown; days?: unknown; start_date?: unknown };
  const today = Math.floor(now / DAY) * DAY;
  if ((tool === "run_gaql" || tool === "merchant_report") && typeof a.query === "string") return queryReach(a.query, today);
  if (typeof a.start_date === "string") return startReach(a.start_date, today);
  if (typeof a.days === "number" && Number.isFinite(a.days)) return tool === "performance_trend" ? a.days * 2 : a.days;
  return null;
}
