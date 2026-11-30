import { describe, expect, it } from "vitest";
import { reachDays } from "./reach.js";

const now = Date.parse("2026-11-30T15:00:00Z");

describe("reachDays", () => {
  it("takes a days tool's window, and twice it for performance_trend", () => {
    expect(reachDays("campaign_details", { customer_id: "1", days: 30 }, now)).toBe(30);
    expect(reachDays("performance_trend", { customer_id: "1", days: 28 }, now)).toBe(56);
  });

  it("lets start_date win over days, in either form", () => {
    expect(reachDays("analytics_report", { days: 28, start_date: "2026-08-02" }, now)).toBe(120);
    expect(reachDays("analytics_report", { start_date: "90daysAgo" }, now)).toBe(90);
    expect(reachDays("analytics_report", { start_date: "yesterday" }, now)).toBe(1);
  });

  it("reads a query's DURING range and its quoted dates, keeping the furthest", () => {
    expect(reachDays("run_gaql", { query: "SELECT metrics.clicks FROM campaign WHERE segments.date DURING LAST_30_DAYS" }, now)).toBe(30);
    expect(reachDays("run_gaql", { query: "SELECT metrics.clicks FROM campaign WHERE segments.date DURING last_90_days" }, now)).toBe(90);
    expect(reachDays("run_gaql", { query: "SELECT metrics.clicks FROM customer WHERE segments.date DURING LAST_MONTH" }, now)).toBe(62);
    expect(reachDays("run_gaql", { query: "SELECT metrics.clicks FROM campaign WHERE segments.date BETWEEN '2026-01-01' AND '2026-11-29'" }, now)).toBe(333);
    expect(reachDays("merchant_report", { query: "SELECT x FROM y WHERE date BETWEEN \"2026-11-01\" AND \"2026-11-29\"" }, now)).toBe(29);
  });

  it("is null when the call names no window", () => {
    expect(reachDays("run_gaql", { query: "SELECT campaign.id FROM campaign" }, now)).toBeNull();
    expect(reachDays("list_accounts", {}, now)).toBeNull();
    expect(reachDays("propose_pause_campaign", { customer_id: "1", campaign_id: "2" }, now)).toBeNull();
    expect(reachDays("run_gaql", undefined, now)).toBeNull();
  });
});
