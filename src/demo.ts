/**
 * The demo account: a fictional advertiser ("Northwind Plumbing") that behaves like a Google Ads account
 * behind the same search/mutate interface, so every tool works on it unchanged. It exists so people can
 * try the whole flow (diagnose → propose → apply → undo) before trusting a tool with their real account,
 * and so directory reviewers never need a shared Google login with Ads access.
 *
 * Shown in list_accounts only when a login has no readable real account; reachable by its id always.
 * Writes change a per-user copy kept in SQLite (demo_state), never Google.
 *
 * search() understands the GAQL the tools send and simple hand-written queries (run_gaql): FROM one of
 * the resources below, WHERE conditions joined by AND (=, !=, <, >, <=, >=, IN, LIKE), ORDER BY, LIMIT.
 * Rows come back whole (camelCase, like the API); metrics scale with the segments.date window.
 */
import { demoShopping } from "./merchant.js";
import type { DB } from "./db.js";
import { loadDemoState, saveDemoState } from "./db.js";
import type { SearchAnalyticsRequest, Sitemap, UrlInspection } from "./google.js";
import type { PageResponse } from "./fetch-safe.js";

export const DEMO_CID = "0000000001";
export const DEMO_NAME = "DEMO: Northwind Plumbing (sample data)";
export const DEMO_NOTE = "Sample data from Camberstack's demo account (a fictional plumbing business), not a real Google Ads account. Changes apply to the demo only.";

const HISTORY_DAYS = 180;

// ---------------------------------------------------------------- the account, 180 days of history

type Campaign = { id: string; name: string; type: string; bidding: string; budget: number; status: string; hidden?: { cost: number; clicks: number; conv: number } };
const CAMPAIGNS: Campaign[] = [
  { id: "2001", name: "Emergency Plumbing – Search", type: "SEARCH", bidding: "MAXIMIZE_CONVERSIONS", budget: 40, status: "ENABLED" },
  { id: "2002", name: "Water Heaters – Search", type: "SEARCH", bidding: "MANUAL_CPC", budget: 25, status: "ENABLED" },
  { id: "2003", name: "Drain Cleaning – Search", type: "SEARCH", bidding: "MANUAL_CPC", budget: 20, status: "ENABLED" },
  { id: "2004", name: "Brand – Northwind", type: "SEARCH", bidding: "TARGET_IMPRESSION_SHARE", budget: 10, status: "ENABLED" },
  { id: "2005", name: "Performance Max – Services", type: "PERFORMANCE_MAX", bidding: "MAXIMIZE_CONVERSIONS", budget: 30, status: "ENABLED",
    hidden: { cost: 1624.35, clicks: 1208, conv: 9 } },
  { id: "2006", name: "Bathroom Remodels – Search", type: "SEARCH", bidding: "MANUAL_CPC", budget: 15, status: "PAUSED" },
];
const AD_GROUPS: { id: string; campaign: string; name: string; status: string }[] = [
  { id: "3001", campaign: "2001", name: "Emergency Plumber", status: "ENABLED" },
  { id: "3002", campaign: "2001", name: "Burst Pipes & Leaks", status: "ENABLED" },
  { id: "3003", campaign: "2002", name: "Water Heater Install", status: "ENABLED" },
  { id: "3004", campaign: "2002", name: "Water Heater Repair", status: "ENABLED" },
  { id: "3005", campaign: "2003", name: "Drain Cleaning", status: "ENABLED" },
  { id: "3006", campaign: "2003", name: "Sewer Line", status: "PAUSED" },
  { id: "3007", campaign: "2004", name: "Brand", status: "ENABLED" },
  { id: "3008", campaign: "2006", name: "Bathroom Remodel", status: "ENABLED" },
];
const KEYWORDS: { id: string; adGroup: string; text: string; match: string; status: string }[] = [
  { id: "4001", adGroup: "3001", text: "emergency plumber", match: "PHRASE", status: "ENABLED" },
  { id: "4002", adGroup: "3001", text: "24 hour plumber", match: "PHRASE", status: "ENABLED" },
  { id: "4003", adGroup: "3001", text: "plumber near me", match: "BROAD", status: "ENABLED" },
  { id: "4004", adGroup: "3002", text: "burst pipe repair", match: "PHRASE", status: "ENABLED" },
  { id: "4005", adGroup: "3002", text: "water leak repair", match: "BROAD", status: "ENABLED" },
  { id: "4006", adGroup: "3003", text: "water heater installation", match: "PHRASE", status: "ENABLED" },
  { id: "4007", adGroup: "3003", text: "tankless water heater", match: "BROAD", status: "ENABLED" },
  { id: "4008", adGroup: "3004", text: "water heater repair", match: "PHRASE", status: "ENABLED" },
  { id: "4009", adGroup: "3005", text: "drain cleaning", match: "BROAD", status: "ENABLED" },
  { id: "4010", adGroup: "3005", text: "clogged drain", match: "BROAD", status: "ENABLED" },
  { id: "4011", adGroup: "3006", text: "sewer line repair", match: "PHRASE", status: "ENABLED" },
  { id: "4012", adGroup: "3007", text: "northwind plumbing", match: "EXACT", status: "ENABLED" },
  { id: "4013", adGroup: "3008", text: "bathroom remodel", match: "PHRASE", status: "ENABLED" },
];
// [keyword id, search term, cost, clicks, conversions] over 180 days
const TERMS: [string, string, number, number, number][] = [
  ["4001", "emergency plumber near me", 412.5, 96, 14], ["4001", "emergency plumber", 288.1, 70, 9],
  ["4002", "24 hour plumber near me", 196.4, 44, 6], ["4003", "plumber near me", 355.2, 118, 7],
  ["4003", "plumber jobs near me", 84.6, 31, 0], ["4003", "plumber salary", 41.2, 16, 0],
  ["4003", "how to become a plumber", 37.9, 12, 0], ["4003", "plumbing apprenticeship near me", 52.3, 15, 0],
  ["4004", "burst pipe repair", 164.8, 29, 4], ["4005", "water leak repair near me", 121.4, 33, 3],
  ["4005", "how to fix a leaking pipe", 63.7, 27, 0], ["4005", "free leak detection", 38.2, 11, 0],
  ["4006", "water heater installation", 302.6, 58, 5], ["4007", "tankless water heater", 241.3, 87, 1],
  ["4007", "tankless water heater reviews", 118.9, 44, 0], ["4007", "best tankless water heater", 97.4, 39, 0],
  ["4007", "how to install a tankless water heater", 72.1, 25, 0], ["4008", "water heater repair", 188.7, 41, 4],
  ["4008", "water heater repair free estimate", 46.3, 12, 1],
  ["4009", "drain cleaning", 214.4, 61, 0], ["4009", "drain cleaning near me", 176.2, 49, 0],
  ["4010", "how to unclog a drain", 118.6, 52, 0], ["4010", "diy drain cleaner", 66.3, 28, 0],
  ["4010", "free drain cleaning", 44.9, 14, 0], ["4010", "clogged drain", 129.8, 40, 0],
  ["4011", "sewer line repair", 98.2, 15, 0],
  ["4012", "northwind plumbing", 62.4, 88, 11], ["4012", "northwind plumbing reviews", 18.3, 21, 2],
  ["4013", "bathroom remodel near me", 140.2, 30, 1], ["4013", "bathroom remodel ideas", 88.5, 41, 0],
];
const CONVERSION_ACTIONS = [
  { id: "5001", name: "Calls from ads", category: "PHONE_CALL_LEAD", status: "ENABLED", primaryForGoal: true, type: "AD_CALL" },
  { id: "5002", name: "Online booking", category: "SUBMIT_LEAD_FORM", status: "ENABLED", primaryForGoal: true, type: "WEBPAGE" },
  { id: "5003", name: "Thank-you page view", category: "PAGE_VIEW", status: "ENABLED", primaryForGoal: false, type: "WEBPAGE" },
];
/** Keyword Planner sample: [text, avg monthly searches, competition, low bid, high bid]. Fictional, US-plumbing-shaped. */
const PLANNER: [string, number, string, number, number][] = [
  ["plumber near me", 246000, "MEDIUM", 9.8, 38.5], ["emergency plumber", 40500, "MEDIUM", 14.2, 61.0],
  ["emergency plumber near me", 33100, "MEDIUM", 15.1, 64.3], ["24 hour plumber", 14800, "MEDIUM", 13.0, 55.2],
  ["24 hour plumber near me", 12100, "HIGH", 13.6, 58.9], ["plumbing companies near me", 22200, "MEDIUM", 10.4, 41.7],
  ["water heater repair", 27100, "HIGH", 8.9, 34.0], ["water heater installation", 14800, "HIGH", 9.7, 39.8],
  ["water heater replacement", 18100, "HIGH", 10.2, 42.6], ["tankless water heater", 49500, "HIGH", 2.1, 9.4],
  ["tankless water heater installation", 9900, "HIGH", 11.3, 44.1], ["water heater repair near me", 12100, "HIGH", 9.4, 36.2],
  ["drain cleaning", 18100, "MEDIUM", 7.6, 29.9], ["drain cleaning near me", 14800, "MEDIUM", 8.3, 32.4],
  ["clogged drain", 9900, "LOW", 3.2, 14.8], ["hydro jetting", 6600, "MEDIUM", 9.1, 35.5],
  ["sewer line repair", 8100, "HIGH", 16.4, 72.0], ["sewer line replacement", 5400, "HIGH", 18.9, 80.3],
  ["sewer camera inspection", 3600, "MEDIUM", 8.0, 30.1], ["burst pipe repair", 2900, "MEDIUM", 11.8, 46.0],
  ["water leak repair", 4400, "MEDIUM", 10.6, 40.2], ["slab leak repair", 3600, "HIGH", 14.7, 59.1],
  ["leak detection", 9900, "MEDIUM", 9.3, 37.4], ["diy drain cleaning", 2400, "LOW", 0.8, 3.1],
  ["plumber salary", 27100, "LOW", 0.6, 2.2], ["plumber jobs near me", 14800, "LOW", 0.9, 3.6],
];
/** Seasonal shape for the demo's monthly searches, January first (frozen pipes in winter). */
const MONTH_NAMES = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const SEASON = [1.25, 1.2, 1.0, 0.92, 0.88, 0.86, 0.9, 0.92, 0.95, 1.0, 1.08, 1.24];

/** Searches Google hides below its privacy threshold: campaign totals run this much above their terms. */
const HIDDEN_SHARE = 1.12;
/** Every demo ad group's default max CPC until changed: $2.00. */
const DEFAULT_BID = "2000000";

// ---------------------------------------------------------------- per-user mutable state

interface State {
  campaignStatus: Record<string, string>;
  /** Merchant Center links this user made on the demo (link_merchant_center); optional: older saved states have none. */
  productLinks?: { resourceName: string; merchantCenterId: string }[];
  budget: Record<string, number>;
  /** Optional: states saved before end dates existed have none. */
  endDateTime?: Record<string, string>;
  adGroupStatus: Record<string, string>;
  keywordStatus: Record<string, string>;
  /** Optional, like endDateTime: max CPCs set through the tools, in micros. A keyword with none uses its ad group's. */
  adGroupBid?: Record<string, string>;
  keywordBid?: Record<string, string>;
  negatives: { resourceName: string; campaign: string; text: string; match: string }[];
  nextId: number;
}

function fresh(): State {
  return {
    campaignStatus: Object.fromEntries(CAMPAIGNS.map((c) => [c.id, c.status])),
    budget: Object.fromEntries(CAMPAIGNS.map((c) => [c.id, c.budget])),
    adGroupStatus: Object.fromEntries(AD_GROUPS.map((g) => [g.id, g.status])),
    keywordStatus: Object.fromEntries(KEYWORDS.map((k) => [k.id, k.status])),
    negatives: [{ resourceName: `customers/${DEMO_CID}/campaignCriteria/2001~9001`, campaign: "2001", text: "diy", match: "PHRASE" }],
    nextId: 9100,
  };
}

export class DemoAds {
  constructor(private db: DB, private userId: string) {}

  private load(): State {
    const s = loadDemoState<State>(this.db, "demo_state", this.userId);
    if (!s) return fresh();
    // Before 2026-10-13 a bid or URL-suffix change saved its entity's status as undefined, which JSON drops;
    // fill any missing status back in from the base data.
    const f = fresh();
    for (const k of ["campaignStatus", "adGroupStatus", "keywordStatus"] as const) s[k] = { ...f[k], ...s[k] };
    return s;
  }
  private save(s: State): void {
    saveDemoState(this.db, "demo_state", this.userId, s);
  }

  /** Every row of a resource, built from the base data plus this user's changes, scaled to `days`. */
  private rows(resource: string, s: State, days: number): any[] {
    const f = Math.min(days, HISTORY_DAYS) / HISTORY_DAYS;
    const m = (cost: number, clicks: number, conv: number, share = 1) => ({
      costMicros: String(Math.round(cost * share * f * 1e6)), clicks: String(Math.round(clicks * share * f)),
      impressions: String(Math.round(clicks * share * f * 14)), conversions: Math.round(conv * f * 10) / 10, conversionsValue: 0,
    });
    const camp = (id: string) => {
      const c = CAMPAIGNS.find((x) => x.id === id)!;
      return { id: c.id, name: c.name, status: s.campaignStatus[c.id], endDateTime: s.endDateTime?.[c.id], advertisingChannelType: c.type, biddingStrategyType: c.bidding,
        resourceName: `customers/${DEMO_CID}/campaigns/${c.id}` };
    };
    const group = (id: string) => {
      const g = AD_GROUPS.find((x) => x.id === id)!;
      return { id: g.id, name: g.name, status: s.adGroupStatus[g.id], cpcBidMicros: s.adGroupBid?.[g.id] ?? DEFAULT_BID, resourceName: `customers/${DEMO_CID}/adGroups/${g.id}` };
    };
    const kwOf = (k: typeof KEYWORDS[number]) => ({
      criterionId: k.id, status: s.keywordStatus[k.id], cpcBidMicros: s.keywordBid?.[k.id], type: "KEYWORD", keyword: { text: k.text, matchType: k.match },
      resourceName: `customers/${DEMO_CID}/adGroupCriteria/${k.adGroup}~${k.id}`,
    });
    const termsOfKw = (kid: string) => TERMS.filter((t) => t[0] === kid);
    const sum = (ts: typeof TERMS) => ts.reduce((a, t) => [a[0] + t[2], a[1] + t[3], a[2] + t[4]], [0, 0, 0]);
    const goal = (path: string, a: typeof CONVERSION_ACTIONS[number]) =>
      ({ resourceName: `customers/${DEMO_CID}/${path}`, category: a.category, origin: "GOOGLE_HOSTED", biddable: a.primaryForGoal });
    const groupOfKw = (kid: string) => KEYWORDS.find((k) => k.id === kid)!.adGroup;
    const campOfGroup = (gid: string) => AD_GROUPS.find((g) => g.id === gid)!.campaign;

    switch (resource) {
      // The demo store's products (merchant.ts), as a Performance Max campaign's Shopping ads report them; the window ends yesterday.
      case "shopping_performance_view":
        return demoShopping(days, 1);
      case "product_link":
        return (s.productLinks ?? []).map((l) => ({ productLink: { resourceName: l.resourceName, type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: l.merchantCenterId } } }));
      case "customer":
        return [{ customer: { id: DEMO_CID, descriptiveName: DEMO_NAME, currencyCode: "USD", timeZone: "America/Chicago", manager: false } }];
      case "customer_client":
        return [{ customerClient: { id: DEMO_CID, descriptiveName: DEMO_NAME, currencyCode: "USD", manager: false, level: 0, status: "ENABLED" } }];
      case "campaign":
        return CAMPAIGNS.map((c) => {
          const ts = TERMS.filter((t) => campOfGroup(groupOfKw(t[0])) === c.id);
          const [cost, clicks, conv] = c.hidden ? [c.hidden.cost, c.hidden.clicks, c.hidden.conv] : sum(ts);
          return { campaign: camp(c.id),
            campaignBudget: { resourceName: `customers/${DEMO_CID}/campaignBudgets/${c.id}`, amountMicros: String(Math.round(s.budget[c.id]! * 1e6)), explicitlyShared: false },
            metrics: m(cost, clicks, conv, c.hidden ? 1 : HIDDEN_SHARE) };
        });
      case "ad_group":
        return AD_GROUPS.map((g) => {
          const [cost, clicks, conv] = sum(TERMS.filter((t) => groupOfKw(t[0]) === g.id));
          return { campaign: camp(g.campaign), adGroup: group(g.id), metrics: m(cost, clicks, conv, HIDDEN_SHARE) };
        });
      case "keyword_view":
      case "ad_group_criterion":
        return KEYWORDS.map((k) => {
          const [cost, clicks, conv] = sum(termsOfKw(k.id));
          return { campaign: camp(campOfGroup(k.adGroup)), adGroup: group(k.adGroup), adGroupCriterion: kwOf(k), metrics: m(cost, clicks, conv) };
        });
      case "search_term_view":
        return TERMS.map(([kid, term, cost, clicks, conv]) => ({
          campaign: camp(campOfGroup(groupOfKw(kid))), adGroup: group(groupOfKw(kid)),
          searchTermView: { searchTerm: term, status: "NONE" }, metrics: m(cost, clicks, conv),
        }));
      case "conversion_action":
        return CONVERSION_ACTIONS.map((a) => ({ conversionAction: { ...a, resourceName: `customers/${DEMO_CID}/conversionActions/${a.id}` } }));
      case "campaign_criterion":
        return [...s.negatives.map((n) => ({
          campaign: camp(n.campaign),
          campaignCriterion: { resourceName: n.resourceName, criterionId: n.resourceName.split("~")[1], type: "KEYWORD", negative: true,
            keyword: { text: n.text, matchType: n.match } },
        })),
        // Every campaign has these three, as on a real account.
        ...CAMPAIGNS.flatMap((c) => (["DESKTOP", "MOBILE", "TABLET"] as const).map((type, i) => ({ campaign: camp(c.id),
          campaignCriterion: { resourceName: `customers/${DEMO_CID}/campaignCriteria/${c.id}~${30000 + i}`, criterionId: String(30000 + i), type: "DEVICE", negative: false, device: { type } } }))),
        // A local business: every campaign targets its city, in English (Keyword Planner's market when none is named).
        ...CAMPAIGNS.flatMap((c) => [
          { type: "LOCATION", id: DEMO_CITY, location: { geoTargetConstant: `geoTargetConstants/${DEMO_CITY}` } },
          { type: "LANGUAGE", id: "1000", language: { languageConstant: "languageConstants/1000" } },
        ].map(({ id: cid, ...k }) => ({ campaign: camp(c.id), campaignCriterion: { resourceName: `customers/${DEMO_CID}/campaignCriteria/${c.id}~${cid}`,
          criterionId: cid, status: "ENABLED", negative: false, ...k } })))];
      // One sample responsive search ad per ad group, so ad changes can be tried; the sample reports don't change.
      case "ad_group_ad":
        return AD_GROUPS.map((g, i) => ({ campaign: camp(g.campaign), adGroup: group(g.id), adGroupAd: {
          resourceName: `customers/${DEMO_CID}/adGroupAds/${g.id}~${6001 + i}`, status: "ENABLED", policySummary: { reviewStatus: "REVIEWED", approvalStatus: "APPROVED" },
          ad: { id: String(6001 + i), type: "RESPONSIVE_SEARCH_AD", finalUrls: ["https://northwindplumbing.example/"], responsiveSearchAd: {
            headlines: [{ text: g.name.slice(0, 30) }, { text: "Northwind Plumbing" }, { text: "Licensed Local Plumbers" }],
            descriptions: [{ text: "Fast, upfront pricing from licensed plumbers." }, { text: "Call now or book online today." }] } } } }));
      // A goal per conversion category, on the account and each campaign. Changing them is simulated, like bid strategies.
      case "customer_conversion_goal":
        return CONVERSION_ACTIONS.map((a) => ({ customerConversionGoal: goal(`customerConversionGoals/${a.category}~GOOGLE_HOSTED`, a) }));
      case "campaign_conversion_goal":
        return CAMPAIGNS.flatMap((c) => CONVERSION_ACTIONS.map((a) => ({ campaign: camp(c.id),
          campaignConversionGoal: goal(`campaignConversionGoals/${c.id}~${a.category}~GOOGLE_HOSTED`, a) })));
      // Every sample campaign bids on the account's default goals.
      case "conversion_goal_campaign_config":
        return CAMPAIGNS.map((c) => ({ campaign: camp(c.id), conversionGoalCampaignConfig: {
          resourceName: `customers/${DEMO_CID}/conversionGoalCampaignConfigs/${c.id}`, goalConfigLevel: "CUSTOMER" } }));
      // Account-level assets: every sample campaign inherits them (none has its own).
      case "customer_asset":
        return [
          { type: "SITELINK", sitelinkAsset: { linkText: "Book Online", description1: "Pick a time that suits you", description2: "Same-day slots" }, finalUrls: ["https://northwindplumbing.example/book"] },
          { type: "SITELINK", sitelinkAsset: { linkText: "Our Prices", description1: "Upfront, no call-out fee", description2: "See every service" }, finalUrls: ["https://northwindplumbing.example/prices"] },
          { type: "CALLOUT", calloutAsset: { calloutText: "Licensed & Insured" } },
          { type: "CALLOUT", calloutAsset: { calloutText: "24/7 Emergency Service" } },
          { type: "CALL", callAsset: { phoneNumber: "(555) 010-0142" } },
        ].map((a, i) => ({ asset: { resourceName: `customers/${DEMO_CID}/assets/${7001 + i}`, id: String(7001 + i), policySummary: { approvalStatus: "APPROVED" }, ...a },
          customerAsset: { resourceName: `customers/${DEMO_CID}/customerAssets/${7001 + i}~${a.type}`, fieldType: a.type, status: "ENABLED", primaryStatus: "ELIGIBLE" } }));
      // Sitelinks a build adds are simulated, so the sample has none to delete.
      case "asset":
      case "bidding_strategy":
      case "campaign_asset":
      case "shared_set":
      case "shared_criterion":
      case "campaign_shared_set":
      case "user_list":
      case "recommendation":
        return [];
      // So a build's summary names its targeting ("United States, English") as it does on a real account.
      case "geo_target_constant":
        return Object.entries(GEOS).map(([id, [canonicalName, countryCode]]) =>
          ({ geoTargetConstant: { resourceName: `geoTargetConstants/${id}`, id, name: canonicalName.split(",")[0], canonicalName, countryCode,
            targetType: canonicalName.includes(",") ? "City" : "Country", status: "ENABLED",
            // Countries have no parent (keyword-target.ts COUNTRIES_QUERY); the demo's one city sits under the United States.
            ...(canonicalName.includes(",") ? { parentGeoTarget: "geoTargetConstants/2840" } : {}) } }));
      case "language_constant":
        return Object.entries(LANGUAGES).map(([id, [name, code]]) => ({ languageConstant: { resourceName: `languageConstants/${id}`, id, name, code, targetable: true } }));
      default:
        throw new Error(`The demo account supports these GAQL resources: customer, customer_client, campaign, ad_group, keyword_view, ad_group_criterion, `
          + `search_term_view, campaign_criterion, ad_group_ad, asset, campaign_asset, customer_asset, shared_set, shared_criterion, campaign_shared_set, user_list, recommendation, `
          + `bidding_strategy, conversion_action, customer_conversion_goal, campaign_conversion_goal, conversion_goal_campaign_config, shopping_performance_view, product_link, geo_target_constant, language_constant. "${resource}" isn't one of them.`);
    }
  }

  async listAccessibleCustomers(): Promise<string[]> { return [DEMO_CID]; }

  async search(_cid: string, query: string): Promise<any[]> {
    const q = parse(query);
    const s = this.load();
    let rows = this.rows(q.from, s, q.days).filter((r) => q.where.every((w) => w(r)));
    if (q.byDate && q.range && q.from === "campaign") rows = byDay(rows, q.range);
    if (q.orderBy) {
      const { path, desc } = q.orderBy;
      rows = rows.sort((a, b) => cmp(get(a, path), get(b, path)) * (desc ? -1 : 1));
    }
    return q.limit ? rows.slice(0, q.limit) : rows;
  }

  /** Google's place-name lookup over GEOS: places whose canonical name starts with the name's first part. */
  async suggestGeoTargets(names: string[]) {
    return names.flatMap((term) => Object.entries(GEOS)
      .filter(([, [canonicalName]]) => canonicalName.toLowerCase().startsWith(term.split(",")[0]!.trim().toLowerCase()))
      .map(([id, [canonicalName]]) => ({ term, id, canonicalName, targetType: canonicalName.includes(",") ? "City" : "Country", status: "ENABLED" })));
  }

  /** Keyword Planner over PLANNER: ideas share a word with a seed (or everything, for a URL seed); metrics are exact matches. */
  async keywordPlan(_cid: string, method: "generateKeywordIdeas" | "generateKeywordHistoricalMetrics", req: any): Promise<{ results?: any[] }> {
    // Sample history ends September 2026 whatever was asked; a range only sets how many months come back.
    const r = req.historicalMetricsOptions?.yearMonthRange;
    const span = r ? Math.min(48, (r.end.year - r.start.year) * 12 + MONTH_NAMES.indexOf(r.end.month) - MONTH_NAMES.indexOf(r.start.month) + 1) : 12;
    const metrics = ([, vol, comp, low, high]: typeof PLANNER[number]) => ({
      avgMonthlySearches: String(vol), competition: comp,
      lowTopOfPageBidMicros: String(Math.round(low * 1e6)), highTopOfPageBidMicros: String(Math.round(high * 1e6)),
      competitionIndex: String({ LOW: 22, MEDIUM: 51, HIGH: 84 }[comp as string] ?? 50),
      monthlySearchVolumes: Array.from({ length: span }, (_, i) => {
        const d = new Date(Date.UTC(2026, 9 - span + i, 1));  // the 12 months to September 2026, or the range asked for
        return { year: String(d.getUTCFullYear()), month: MONTH_NAMES[d.getUTCMonth()], monthlySearches: String(Math.round(vol * SEASON[d.getUTCMonth()]!)) };
      }),
    });
    if (method === "generateKeywordHistoricalMetrics") {
      const want = new Set((req.keywords as string[]).map((k) => k.toLowerCase()));
      return { results: PLANNER.filter((p) => want.has(p[0])).map((p) => ({ text: p[0], keywordMetrics: metrics(p) })) };
    }
    const seeds: string[] = req.keywordSeed?.keywords ?? req.keywordAndUrlSeed?.keywords ?? [];
    const words = new Set(seeds.flatMap((k) => k.toLowerCase().split(/\s+/)).filter((w) => w.length > 2));
    const hits = words.size ? PLANNER.filter((p) => p[0].split(" ").some((w) => words.has(w))) : PLANNER;
    return { results: hits.map((p) => ({ text: p[0], keywordIdeaMetrics: metrics(p) })) };
  }

  async mutate(_cid: string, service: string, operations: any[], opts: { validateOnly?: boolean } = {}): Promise<{ results: { resourceName?: string }[] }> {
    const s = this.load();
    const id = (rn: string) => rn.split("/").pop()!;
    if (service === "productLinks") {
      const op = operations[0] as { create?: { merchantCenter: { merchantCenterId: string } }; remove?: string };
      if (opts.validateOnly) return { results: [] };
      s.productLinks ??= [];
      if (op.create) {
        const resourceName = `customers/${DEMO_CID}/productLinks/${s.nextId++}`;
        s.productLinks.push({ resourceName, merchantCenterId: op.create.merchantCenter.merchantCenterId });
        this.save(s);
        return { results: [{ resourceName }] };
      }
      s.productLinks = s.productLinks.filter((l) => l.resourceName !== op.remove);
      this.save(s);
      return { results: [{ resourceName: op.remove! }] };
    }
    // Building (campaigns, ad groups, keywords, ads, sitelinks) is simulated: it validates and returns
    // resource names, so propose → apply → undo all work, but the sample account's reports don't change.
    if (service === "googleAds" || service === "adGroupAds" || (service === "adGroupCriteria" && (op0(operations).create || op0(operations).remove))
      || ((service === "campaigns" || service === "adGroups") && op0(operations).remove)) {
      const results = operations.map((op) => {
        const inner = service === "googleAds" ? Object.values(op)[0] as any : op;
        const coll = service === "googleAds" ? collectionOf(Object.keys(op)[0]!) : service;
        if (inner.remove) return { resourceName: inner.remove as string };
        return { resourceName: `customers/${DEMO_CID}/${coll}/${s.nextId++}` };
      });
      if (!opts.validateOnly) this.save(s);
      return { results: opts.validateOnly ? [] : results };
    }
    const results = operations.map((op) => {
      if (service === "campaignCriteria" && op.create?.keyword) {
        const camp = id(op.create.campaign);
        if (!CAMPAIGNS.some((c) => c.id === camp)) throw new Error(`Campaign ${camp} not found in the demo account`);
        const resourceName = `customers/${DEMO_CID}/campaignCriteria/${camp}~${s.nextId++}`;
        s.negatives.push({ resourceName, campaign: camp, text: op.create.keyword.text, match: op.create.keyword.matchType });
        return { resourceName };
      }
      if (service === "campaignCriteria" && op.remove) {
        s.negatives = s.negatives.filter((n) => n.resourceName !== op.remove);
        return { resourceName: op.remove };
      }
      // Targeting, conversion settings, URL suffixes and bid strategies are simulated like builds:
      // accepted, but the sample reports don't change. Only status, budget, end date and bids are tracked.
      if (op.create) return { resourceName: `customers/${DEMO_CID}/${service}/${s.nextId++}` };
      if (op.remove) return { resourceName: op.remove as string };
      const u = op.update;
      if (!u) throw new Error(`Unsupported demo operation on ${service}`);
      if (service === "campaigns" && u.endDateTime) (s.endDateTime ??= {})[id(u.resourceName)] = u.endDateTime;
      if (op.updateMask === "cpc_bid_micros" && service === "adGroups") (s.adGroupBid ??= {})[id(u.resourceName)] = u.cpcBidMicros;
      if (op.updateMask === "cpc_bid_micros" && service === "adGroupCriteria") {
        const kw = id(u.resourceName).split("~")[1]!;
        if (u.cpcBidMicros === undefined) delete s.keywordBid?.[kw]; else (s.keywordBid ??= {})[kw] = u.cpcBidMicros;
      }
      if (u.status !== undefined) {
        if (service === "campaigns") s.campaignStatus[id(u.resourceName)] = u.status;
        else if (service === "adGroups") s.adGroupStatus[id(u.resourceName)] = u.status;
        else if (service === "adGroupCriteria") s.keywordStatus[id(u.resourceName).split("~")[1]!] = u.status;
      }
      if (service === "campaignBudgets") s.budget[id(u.resourceName)] = Number(u.amountMicros) / 1e6;
      return { resourceName: u.resourceName };
    });
    if (!opts.validateOnly) this.save(s);
    return { results: opts.validateOnly ? [] : results };
  }
}

const op0 = (ops: any[]) => ops[0] ?? {};
/** "campaignBudgetOperation" → "campaignBudgets", "adGroupCriterionOperation" → "adGroupCriteria". */
function collectionOf(opKey: string): string {
  const base = opKey.replace(/Operation$/, "");
  return base.endsWith("Criterion") ? base.replace(/Criterion$/, "Criteria") : `${base}s`;
}

// ---------------------------------------------------------------- a small GAQL reader

const camel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
/** The locations and languages the demo can name: the ones the tools' descriptions use as examples, plus the demo's own city. */
const DEMO_CITY = "1016367";
const GEOS: Record<string, [canonicalName: string, countryCode: string]> = {
  "2840": ["United States", "US"], "2826": ["United Kingdom", "GB"], "2124": ["Canada", "CA"], "2036": ["Australia", "AU"],
  "2372": ["Ireland", "IE"], "2554": ["New Zealand", "NZ"], "2040": ["Austria", "AT"],
  [DEMO_CITY]: ["Chicago,Illinois,United States", "US"],
};
const LANGUAGES: Record<string, [name: string, code: string]> = {
  "1000": ["English", "en"], "1003": ["Spanish", "es"], "1002": ["French", "fr"], "1001": ["German", "de"], "1014": ["Portuguese", "pt"],
};

const get = (row: any, path: string[]) => path.reduce((o, k) => (o == null ? undefined : o[k]), row);
const lit = (v: string): string | number => {
  const t = v.trim();
  if (/^'.*'$|^".*"$/.test(t)) return t.slice(1, -1);
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : t.toUpperCase() === "TRUE" ? 1 : t.toUpperCase() === "FALSE" ? 0 : t;
};
const norm = (v: unknown): string | number => (typeof v === "boolean" ? Number(v) : typeof v === "number" ? v
  : v != null && /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v) : String(v ?? ""));
const cmp = (a: unknown, b: unknown) => { const x = norm(a), y = norm(b); return x < y ? -1 : x > y ? 1 : 0; };

function parse(query: string) {
  const q = query.replace(/\s+/g, " ").trim();
  const from = /\bFROM\s+(\w+)/i.exec(q)?.[1]?.toLowerCase();
  if (!from) throw new Error("GAQL query needs a FROM clause");
  const where = /\bWHERE\s+(.+?)(?:\s+ORDER BY\s+|\s+LIMIT\s+|$)/i.exec(q)?.[1] ?? "";
  const orderBy = /\bORDER BY\s+([\w.]+)(?:\s+(ASC|DESC))?/i.exec(q);
  const limit = Number(/\bLIMIT\s+(\d+)/i.exec(q)?.[1] ?? 0) || undefined;
  let days = HISTORY_DAYS;
  let range: [string, string] | undefined;
  const byDate = /^\s*SELECT\b.*\bsegments\.date\b.*\bFROM\b/i.test(q);
  const conds: ((r: any) => boolean)[] = [];
  // Split on AND outside quotes and outside BETWEEN … AND …
  const parts = where ? where.replace(/BETWEEN\s+('[^']*')\s+AND\s+('[^']*')/gi, "BETWEEN $1 && $2").split(/\s+AND\s+(?=(?:[^']*'[^']*')*[^']*$)/i) : [];
  for (const part of parts) {
    const p = part.trim();
    const dr = /^segments\.date\s+BETWEEN\s+'([\d-]+)'\s+&&\s+'([\d-]+)'$/i.exec(p);
    if (dr) { days = Math.round((Date.parse(dr[2]!) - Date.parse(dr[1]!)) / 86_400_000) + 1; range = [dr[1]!, dr[2]!]; continue; }
    const during = /^segments\.date\s+DURING\s+LAST_(\d+)_DAYS$/i.exec(p);
    if (during) { days = Number(during[1]); continue; }
    if (/^segments\./i.test(p)) continue;
    const isNull = /^([\w.]+)\s+IS\s+(NOT\s+)?NULL$/i.exec(p);
    if (isNull) {
      const path = isNull[1]!.split(".").map(camel), not = !!isNull[2];
      conds.push((r) => (get(r, path) == null) !== not);
      continue;
    }
    const m = /^([\w.]+)\s*(=|!=|<=|>=|<|>|NOT IN|IN|LIKE|NOT LIKE)\s*(.+)$/i.exec(p);
    if (!m) throw new Error(`The demo account can't read this condition: ${p}`);
    const path = m[1]!.split(".").map(camel);
    const op = m[2]!.toUpperCase();
    const raw = m[3]!;
    if (op === "IN" || op === "NOT IN") {
      const list = raw.replace(/^\(|\)$/g, "").split(",").map((x) => String(lit(x)));
      conds.push((r) => list.includes(String(norm(get(r, path)))) === (op === "IN"));
    } else if (op === "LIKE" || op === "NOT LIKE") {
      const re = new RegExp(`^${String(lit(raw)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "i");
      conds.push((r) => re.test(String(get(r, path) ?? "")) === (op === "LIKE"));
    } else {
      const v = lit(raw);
      conds.push((r) => {
        const c = cmp(get(r, path), v);
        return op === "=" ? c === 0 : op === "!=" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
      });
    }
  }
  return { from, byDate, range, where: conds, orderBy: orderBy ? { path: orderBy[1]!.split(".").map(camel), desc: orderBy[2]?.toUpperCase() === "DESC" } : undefined, limit, days };
}

/**
 * A campaign query that selects segments.date (performance_trend, or run_gaql by day): each campaign's window totals spread
 * over the days, weekends lighter, and one story so a trend has something to find: Drain Cleaning's spend and conversions
 * double from 9 days ago (as after a budget raise). Totals over the window stay close to the undivided figures.
 */
function byDay(rows: any[], [from, to]: [string, string]): any[] {
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  const step = new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10);
  const weight = (d: string, id: string) => ([0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()) ? 0.7 : 1.12) * (id === "2003" && d >= step ? 2 : 1);
  return rows.flatMap((r) => {
    const total = days.reduce((a, d) => a + weight(d, String(r.campaign?.id)), 0);
    return days.map((d) => {
      const k = weight(d, String(r.campaign?.id)) / total;
      const m = r.metrics ?? {};
      return { ...r, segments: { date: d }, metrics: { ...m, costMicros: String(Math.round(Number(m.costMicros ?? 0) * k)),
        clicks: String(Math.round(Number(m.clicks ?? 0) * k)), impressions: String(Math.round(Number(m.impressions ?? 0) * k)),
        conversions: Math.round(Number(m.conversions ?? 0) * k * 100) / 100, conversionsValue: 0 } };
    });
  });
}

// ---------------------------------------------------------------- Search Console: the demo's website

export const DEMO_SITE = "sc-domain:northwind-plumbing.example";
const SITE_HOME = "https://northwind-plumbing.example";
// [query, page path, clicks, impressions, average position] over 180 days. Some overlap the demo's paid
// search terms (ranking well and paid for anyway), some are pages ranking on page 2 with no ads at all.
const ORGANIC: [string, string, number, number, number][] = [
  ["northwind plumbing", "/", 1840, 2310, 1.1], ["northwind plumbing reviews", "/reviews", 212, 640, 1.6],
  ["emergency plumber near me", "/emergency", 410, 9800, 2.4], ["emergency plumber", "/emergency", 236, 7200, 3.1],
  ["water heater repair", "/water-heaters/repair", 198, 5400, 2.8], ["burst pipe repair", "/emergency/burst-pipes", 74, 1500, 4.2],
  ["drain cleaning", "/drains", 61, 6900, 7.4], ["plumber near me", "/", 120, 21400, 9.6],
  ["tankless water heater", "/water-heaters/tankless", 22, 8800, 14.2],
  ["water heater replacement", "/water-heaters/replacement", 31, 5200, 11.8], ["slab leak repair", "/leaks/slab", 12, 4200, 18.3],
  ["hydro jetting", "/drains/hydro-jetting", 18, 3100, 12.5], ["sewer camera inspection", "/sewer/camera", 6, 1900, 22.0],
  ["leak detection near me", "/leaks", 27, 2600, 10.9], ["how to shut off water main", "/blog/shut-off-water-main", 520, 6100, 2.9],
  ["why is my water heater making noise", "/blog/noisy-water-heater", 340, 7900, 4.4],
];

/** The demo website's Search Console, answering the calls the tools make. Sitemap changes stick, per user, like the demo Ads account's. */
export class DemoSearchConsole {
  /** Without a db (tests), changes last as long as this object. */
  private mem?: string[];
  constructor(private db?: DB, private userId?: string) {}

  private load(): string[] {
    if (!this.db || !this.userId) return (this.mem ??= [SITE_HOME + "/sitemap.xml"]);
    return loadDemoState<string[]>(this.db, "demo_sc_state", this.userId) ?? [SITE_HOME + "/sitemap.xml"];
  }
  private save(s: string[]): void {
    if (!this.db || !this.userId) { this.mem = s; return; }
    saveDemoState(this.db, "demo_sc_state", this.userId, s);
  }

  async sites() { return [{ siteUrl: DEMO_SITE, permissionLevel: "siteOwner" }]; }

  async searchAnalytics(_site: string, req: SearchAnalyticsRequest) {
    if (req.startRow) return [];
    const days = Math.round((Date.parse(req.endDate) - Date.parse(req.startDate)) / 86_400_000) + 1;
    // Guides and blog posts are growing and the service pages slowly fading, so the trend tool has something to show.
    const age = Math.max(0, (Date.now() - Date.parse(req.endDate)) / 86_400_000 + days / 2) / HISTORY_DAYS;
    const filters = req.dimensionFilterGroups?.flatMap((g) => g.filters) ?? [];
    const value = (r: (typeof ORGANIC)[number], dim: string) =>
      dim === "query" ? r[0] : dim === "page" ? SITE_HOME + r[1] : dim === "country" ? "usa" : dim === "device" ? "MOBILE" : req.endDate;
    const groups = new Map<string, { keys: string[]; clicks: number; impressions: number; posSum: number }>();
    for (const r of ORGANIC) {
      if (!filters.every((x) => {
        const v = value(r, x.dimension), e = x.expression;
        if (x.operator === "includingRegex" || x.operator === "excludingRegex") {
          const hit = new RegExp(e.replace(/^\(\?i\)/, ""), e.startsWith("(?i)") ? "i" : "").test(v);
          return x.operator === "includingRegex" ? hit : !hit;
        }
        const lv = v.toLowerCase(), le = e.toLowerCase();
        return x.operator === "contains" ? lv.includes(le) : x.operator === "notContains" ? !lv.includes(le) : lv === le;
      })) continue;
      const growth = r[1].startsWith("/blog") ? 1.4 - 0.8 * age : 1.1 - 0.2 * age;
      const f = (Math.min(days, HISTORY_DAYS) / HISTORY_DAYS) * Math.max(0.2, growth);
      const keys = req.dimensions.map((d) => value(r, d));
      const g = groups.get(keys.join("\u0000")) ?? { keys, clicks: 0, impressions: 0, posSum: 0 };
      g.clicks += Math.round(r[2] * f); g.impressions += Math.round(r[3] * f); g.posSum += r[4] * Math.round(r[3] * f);
      groups.set(keys.join("\u0000"), g);
    }
    return [...groups.values()].filter((g) => g.impressions > 0)
      .map((g) => ({ keys: g.keys, clicks: g.clicks, impressions: g.impressions, ctr: g.clicks / g.impressions, position: g.posSum / g.impressions }))
      .sort((a, b) => b.clicks - a.clicks).slice(0, req.rowLimit);
  }

  async sitemaps(): Promise<Sitemap[]> {
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    return this.load().map((path) => (path === SITE_HOME + "/sitemap.xml"
      ? { path, lastSubmitted: day(40), lastDownloaded: day(2), isPending: false, isSitemapsIndex: false,
        errors: "0", warnings: "0", contents: [{ type: "web", submitted: String(new Set(ORGANIC.map((r) => r[1])).size + 1) }] }
      : { path, lastSubmitted: day(0), isPending: true, isSitemapsIndex: false, errors: "0", warnings: "0" }));
  }

  /** Only sitemaps: the demo site itself can't be added or removed (search-console-changes.ts). */
  async change(method: "PUT" | "DELETE", _site: string, sitemap?: string): Promise<void> {
    if (!sitemap) throw new Error("The demo site can't be added or removed.");
    const rest = this.load().filter((p) => p !== sitemap);
    this.save(method === "PUT" ? [...rest, sitemap] : rest);
  }

  /** Every page with organic traffic is indexed; /blog/winterize-pipes is waiting in the queue; anything else is unknown. */
  async inspect(_site: string, url: string): Promise<UrlInspection> {
    const path = url.startsWith(SITE_HOME) ? url.slice(SITE_HOME.length) || "/" : null;
    const crawled = new Date(Date.now() - 6 * 86_400_000).toISOString();
    if (path && ORGANIC.some((r) => r[1] === path)) {
      return { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: crawled, robotsTxtState: "ALLOWED",
        indexingState: "INDEXING_ALLOWED", pageFetchState: "SUCCESSFUL", googleCanonical: url, userCanonical: url, crawledAs: "MOBILE",
        sitemap: [SITE_HOME + "/sitemap.xml"] },
        richResultsResult: { verdict: "PASS", detectedItems: [{ richResultType: "Breadcrumbs", items: [{ name: "Unnamed item", issues: [] }] }] } };
    }
    if (path === "/blog/winterize-pipes") {
      return { indexStatusResult: { verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed", robotsTxtState: "ALLOWED",
        indexingState: "INDEXING_ALLOWED", sitemap: [SITE_HOME + "/sitemap.xml"] } };
    }
    return { indexStatusResult: { verdict: "NEUTRAL", coverageState: "URL is unknown to Google" } };
  }
}

// ---------------------------------------------------------------- the demo website's pages, for search_console_site_audit

/**
 * The demo site as a crawler sees it: every page with organic traffic plus a few planted problems, so an audit of the
 * demo finds one of each kind: a link to a 404, a two-hop redirect, a canonical pointing at that redirect, a noindex
 * page in the sitemap, two pages sharing a title, a missing description, an over-long title, a sitemap page nothing
 * links to (also "Discovered - currently not indexed" in DemoSearchConsole.inspect), and a page missing from the sitemap.
 */
const DEMO_LINKS: Record<string, string[]> = {
  "/": ["/emergency", "/water-heaters/repair", "/drains", "/leaks", "/reviews", "/blog/shut-off-water-main", "/specials"],
  "/emergency": ["/emergency/burst-pipes"],
  "/water-heaters/repair": ["/water-heaters/tankless", "/water-heaters/replacement"],
  "/drains": ["/drains/hydro-jetting", "/drains/old-guide"],
  "/leaks": ["/leaks/slab", "/sewer/camera"],
  "/blog/shut-off-water-main": ["/blog/noisy-water-heater"],
};
const DEMO_TITLES: Record<string, string> = {
  "/water-heaters/tankless": "Water Heaters | Northwind Plumbing", "/water-heaters/replacement": "Water Heaters | Northwind Plumbing",
  "/blog/noisy-water-heater": "Why Is My Water Heater Making Noise? Popping, Rumbling, Ticking and Screeching Explained | Northwind Plumbing",
};
const demoPage = (path: string, o: { noindex?: boolean; canonical?: string } = {}) => {
  const title = DEMO_TITLES[path] ?? `${path === "/" ? "Northwind Plumbing" : path.split("/").filter(Boolean).at(-1)!.replace(/-/g, " ")} | Northwind Plumbing`;
  const links = [...(DEMO_LINKS[path] ?? []), "/"].map((l) => `<a href="${l}">${l}</a>`).join(" ");
  return `<!doctype html><html><head><title>${title}</title>`
    + (path === "/drains/hydro-jetting" ? "" : `<meta name="description" content="Northwind Plumbing: ${path} in Springfield, same-day service.">`)
    + (o.noindex ? `<meta name="robots" content="noindex">` : "")
    + `<link rel="canonical" href="${SITE_HOME}${o.canonical ?? path}"></head><body><h1>${title}</h1><nav>${links}</nav></body></html>`;
};

export async function demoPageFetch(url: string): Promise<PageResponse> {
  const ok = (body: string, contentType = "text/html; charset=utf-8"): PageResponse => ({ status: 200, contentType, xRobots: "", body, truncated: false, ms: 120 });
  const moved = (to: string): PageResponse => ({ status: 301, location: to, contentType: "", xRobots: "", body: "", truncated: false, ms: 40 });
  const path = url.startsWith(SITE_HOME) ? url.slice(SITE_HOME.length) || "/" : null;
  if (path === "/robots.txt") return ok(`User-agent: *\nDisallow: /admin\nSitemap: ${SITE_HOME}/sitemap.xml\n`, "text/plain");
  if (path === "/sitemap.xml") {
    const paths = [...new Set(ORGANIC.map((r) => r[1])), "/blog/winterize-pipes"];
    return ok(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<url><loc>${SITE_HOME}${p}</loc></url>`).join("")}</urlset>`, "application/xml");
  }
  if (path === "/specials") return moved("/offers");
  if (path === "/offers") return moved("/offers/");
  if (path === "/offers/") return ok(demoPage("/offers/"));
  if (path === "/reviews") return ok(demoPage(path, { canonical: "/specials" }));
  if (path === "/sewer/camera") return ok(demoPage(path, { noindex: true }));
  if (path && (ORGANIC.some((r) => r[1] === path) || path === "/blog/winterize-pipes")) return ok(demoPage(path));
  return { status: 404, contentType: "text/html", xRobots: "", body: "<h1>Not found</h1>", truncated: false, ms: 60 };
}
