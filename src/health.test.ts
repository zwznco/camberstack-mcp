import { describe, expect, it } from "vitest";
import { openDb, now } from "./db.js";
import { checkHealth, rank } from "./health.js";

const TODAY = "2026-11-29";
const camp = (id: string, cost: number, clicks: number, conversions: number) =>
  ({ campaign: { id, name: `C${id}` }, metrics: { costMicros: String(cost * 1e6), clicks: String(clicks), conversions } });

/** A fake account: `cur`/`prev` are the two windows' campaign rows; the rest are the other reads' rows. */
function reader(o: { cur?: any[] | Error; prev?: any[] | Error; actions?: any[]; counts?: any[]; disapproved?: number }) {
  return async (q: string) => {
    const pick = (v: any[] | Error | undefined) => { if (v instanceof Error) throw v; return v ?? []; };
    if (q.includes("FROM campaign WHERE segments.date BETWEEN '2026-10-30'")) return pick(o.cur);
    if (q.includes("FROM campaign WHERE segments.date BETWEEN '2026-09-30'")) return pick(o.prev);
    if (q.includes("FROM conversion_action")) return o.actions ?? [];
    if (q.includes("segments.conversion_action")) return o.counts ?? [];
    if (q.includes("approval_status = 'DISAPPROVED'")) return Array.from({ length: o.disapproved ?? 0 }, (_, i) => ({ adGroupAd: { ad: { id: String(i) } } }));
    throw new Error(`unexpected query ${q}`);
  };
}

describe("accounts_health checks (health.ts)", () => {
  it("flags spend with no conversions, naming the campaigns that spent", async () => {
    const h = await checkHealth(reader({ cur: [camp("1", 400, 120, 0), camp("2", 50, 20, 0)], prev: [camp("1", 380, 110, 6)] }), TODAY, "USD");
    expect(h!.flags).toEqual(["wasted_spend"]);
    expect(h!.numbers.top_spenders_without_conversions).toEqual([{ campaign: "C1", cost: 400, clicks: 120 }, { campaign: "C2", cost: 50, clicks: 20 }]);
    expect(h!.numbers.last_30_days).toEqual({ cost: 450, clicks: 140, conversions: 0 });
  });

  it("doesn't flag a handful of clicks, or a quiet account", async () => {
    expect((await checkHealth(reader({ cur: [camp("1", 12, 8, 0)], prev: [] }), TODAY, "USD"))!.flags).toEqual([]);
    expect((await checkHealth(reader({ cur: [], prev: [] }), TODAY, "USD"))!.flags).toEqual([]);
  });

  it("flags ads that stopped spending, and conversions down by half on held spend (not on cut spend)", async () => {
    expect((await checkHealth(reader({ cur: [], prev: [camp("1", 300, 90, 12)] }), TODAY, "USD"))!.flags).toEqual(["spend_stopped"]);
    expect((await checkHealth(reader({ cur: [camp("1", 280, 90, 5)], prev: [camp("1", 300, 95, 12)] }), TODAY, "USD"))!.flags).toEqual(["conversions_down"]);
    expect((await checkHealth(reader({ cur: [camp("1", 100, 40, 5)], prev: [camp("1", 300, 95, 12)] }), TODAY, "USD"))!.flags).toEqual([]);
  });

  it("flags conversion tracking that stopped while spending, with account_overview's rule, and disapproved ads", async () => {
    const actions = [{ conversionAction: { id: "7", name: "Lead form", type: "WEBPAGE", primaryForGoal: true }, metrics: { conversionLastConversionDate: "2026-10-20" } }];
    const counts = [{ segments: { conversionAction: "customers/1/conversionActions/7" }, metrics: { allConversions: 40 } }];
    const h = await checkHealth(reader({ cur: [camp("1", 200, 60, 2)], prev: [camp("1", 210, 60, 20)], actions, counts, disapproved: 3 }), TODAY, "USD");
    expect(h!.flags).toEqual(["tracking_stopped", "conversions_down", "disapproved_ads"]);
    expect(h!.numbers.quiet_conversion_actions).toEqual([{ name: "Lead form", last_conversion: "2026-10-20" }]);
    expect(h!.numbers.disapproved_ads).toBe(3);
  });

  it("says which checks Google didn't answer, and reports the account as not checked when neither window came back", async () => {
    const h = await checkHealth(reader({ cur: [camp("1", 10, 5, 1)], prev: new Error("500") }), TODAY, "USD");
    expect(h!.unchecked).toEqual(["the 30 days before"]);
    expect(await checkHealth(reader({ cur: new Error("403"), prev: new Error("403") }), TODAY, "USD")).toBeNull();
  });

  it("ranks by the worst flag, then the number of flags, then spend", () => {
    const xs = [
      { id: "a", flags: ["disapproved_ads"] as const, cost: 900 },
      { id: "b", flags: ["wasted_spend"] as const, cost: 100 },
      { id: "c", flags: ["wasted_spend", "disapproved_ads"] as const, cost: 50 },
      { id: "d", flags: ["tracking_stopped"] as const, cost: 10 },
    ].map((x) => ({ ...x, flags: [...x.flags] }));
    expect(rank(xs).map((x) => x.id)).toEqual(["d", "c", "b", "a"]);
  });
});

describe("accounts_health in a session: what each plan sees", () => {
  const db = openDb(":memory:");
  // A login under one manager with three clients: Acme wastes spend, Beta's tracking stopped, Gamma is fine.
  const clients = [["2220000001", "Acme"], ["2220000002", "Beta"], ["2220000003", "Gamma"]] as const;
  const ads = {
    listAccessibleCustomers: async () => ["9990001111"],
    search: async (cid: string, q: string) => {
      if (q.includes("FROM customer_client")) return [{ customerClient: { id: "9990001111", descriptiveName: "Agency", manager: true, level: 0, currencyCode: "USD", status: "ENABLED" } },
        ...clients.map(([id, name]) => ({ customerClient: { id, descriptiveName: name, manager: false, level: 1, currencyCode: "USD", status: "ENABLED" } }))];
      const r = cid === "2220000001" ? reader({ cur: [camp("1", 500, 150, 0)], prev: [camp("1", 480, 140, 8)] })
        : cid === "2220000002" ? reader({ cur: [camp("1", 200, 60, 9)], prev: [camp("1", 200, 60, 10)],
          actions: [{ conversionAction: { id: "7", name: "Calls", primaryForGoal: true }, metrics: { conversionLastConversionDate: "2026-10-01" } }],
          counts: [{ segments: { conversionAction: "customers/2/conversionActions/7" }, metrics: { allConversions: 30 } }] })
        : reader({ cur: [camp("1", 100, 40, 6)], prev: [camp("1", 100, 40, 6)] });
      return r(q.replace(/BETWEEN '\d{4}-\d{2}-\d{2}'/, (m) => m));  // dates come from the real clock: route by window below
    },
  };
  // The session uses the real clock; map whatever window it asks for onto the fake's two.
  const today = new Date(now() * 1000).toISOString().slice(0, 10);
  const shift = (q: string) => {
    const t = Date.parse(`${today}T00:00:00Z`), iso = (d: number) => new Date(t - d * 86400_000).toISOString().slice(0, 10);
    return q.replace(`'${iso(30)}' AND '${iso(1)}'`, "'2026-10-30' AND '2026-11-28'").replace(`'${iso(60)}' AND '${iso(31)}'`, "'2026-09-30' AND '2026-10-29'");
  };
  const routed = { ...ads, search: (cid: string, q: string) => ads.search(cid, shift(q)) };
  const links = (kind: string, id: string) => `http://x/${kind}/${id}`;
  const load = async (id: string, plan: string, o: { chatgpt?: boolean } = {}) => {
    db.prepare("INSERT INTO users (id, google_sub, email, plan, enc_refresh, stripe_sub, created_at) VALUES (?, ?, ?, ?, 'x', ?, ?)")
      .run(id, `g-${id}`, `${id}@example.com`, plan, plan === "free" ? null : `sub_${id}`, now());
    const { UserSession } = await import("./session.js");
    return UserSession.load({ db, baseUrl: "http://x", google: { clientId: "c", clientSecret: "s" }, encryptionKey: Buffer.alloc(32, 2),
      freeAccounts: 1, proAccounts: 5, agencyAccounts: 25, proEmails: new Set(), billingLink: links, plansLink: (u: string) => `http://x/plans/${u}`,
      adsFactory: () => routed } as never, id, o as never);
  };
  const use = (userId: string, cid: string) => db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes) VALUES (?, ?, 'account_overview', ?, 1, 10, 10)")
    .run(now() - 60, userId, cid);

  it("on Free: every client's problem in words, numbers only for the active account, and the plans that show the rest", async () => {
    const s = await load("f1", "free");
    use("f1", "2220000003");
    const r = await s.accountsHealth() as any;
    expect(r.accounts_checked).toBe(3);
    expect(r.need_attention.map((x: any) => [x.name, x.attention.map((a: any) => a.flag)])).toEqual([["Beta", ["tracking_stopped"]], ["Acme", ["wasted_spend"]]]);
    expect(r.need_attention.every((x: any) => x.numbers === "not on this plan")).toBe(true);
    expect(r.nothing_flagged).toEqual([{ customer_id: "2220000003", name: "Gamma" }]);
    expect(r.plan.why).toContain("this plan's active account (2220000003)");
    expect(r.plan.numbers_for_every_account).toContain("Pro ($15/month) up to 5 accounts, Agency ($49/month) up to 25");
    expect(r.plan.upgrade_url).toBe("http://x/upgrade/f1");
    // Checking took no account: the active one is still the only one used.
    expect(db.prepare("SELECT DISTINCT customer_id c FROM tool_calls WHERE user_id = 'f1'").all()).toEqual([{ c: "2220000003" }]);
  });

  it("on Free, the active account's own numbers show", async () => {
    const s = await load("f2", "free");
    use("f2", "2220000001");
    const r = await s.accountsHealth() as any;
    const acme = r.need_attention.find((x: any) => x.name === "Acme");
    expect(acme.numbers.last_30_days).toEqual({ cost: 500, clicks: 150, conversions: 0 });
    expect(r.need_attention.find((x: any) => x.name === "Beta").numbers).toBe("not on this plan");
  });

  it("on Pro: every account's numbers, and no plan note", async () => {
    const r = await (await load("p1", "pro")).accountsHealth() as any;
    expect(r.need_attention.every((x: any) => typeof x.numbers === "object")).toBe(true);
    expect(r).not.toHaveProperty("plan");
  });

  it("on ChatGPT: no plan names or prices, the plans page instead", async () => {
    const r = await (await load("c1", "free", { chatgpt: true })).accountsHealth() as any;
    expect(r.plan).toEqual({ why: expect.any(String), numbers_for_every_account: "need a different plan", plans_page: "http://x/plans/c1" });
    expect(JSON.stringify(r)).not.toMatch(/Pro|Agency|\$\d/);
  });
});
