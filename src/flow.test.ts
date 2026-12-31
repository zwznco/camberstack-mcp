/**
 * End to end over real HTTP against a fake Google: register an MCP client, authorize with PKCE,
 * bounce through "Google", get tokens, then drive the tools through MCP, including the
 * propose → apply → undo cycle and the guards around apply.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "./server.js";
import { now, openDb } from "./db.js";
import type { Config } from "./config.js";
import { decrypt, encrypt } from "./crypto.js";
import { AdsApiError, NotGrantedError } from "./google.js";
import { ChangeSchema, io, MERCHANT_LINK_CHANGES, PUBLIC_CHANGES, quotedKeywords } from "./changes.js";
import { PUBLIC_GA_CHANGES } from "./ga4-changes.js";
import { PUBLIC_SC_CHANGES } from "./search-console-changes.js";
import { PUBLIC_GTM_CHANGES } from "./gtm-changes.js";
import { PUBLIC_MC_CHANGES } from "./merchant-changes.js";
import { SERVER_VERSION, servicesOf } from "./tools.js";
import { CHANGELOG } from "./changelog.js";
import { adsMcpServersPage, chatgptGuidePage, claudeGuidePage, docsPage, geminiGuidePage, homePage, llmsTxt, merchantCenterPage, plansPage } from "./pages.js";
import { parseCapFrom, parseChangeCap, servicesAnd, servicesOr, setAgency75, setChangeCap, setDailyAds } from "./plans.js";
import { CATALOG_QUERY } from "./gaql.js";
import { reportBug } from "./sentry.js";
const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
import { UserSession, clearGoogleCache } from "./session.js";

vi.mock("./sentry.js", async (orig) => ({ ...(await orig<typeof import("./sentry.js")>()), reportBug: vi.fn() }));

const key = randomBytes(32);
const idToken = (sub: string, email: string) =>
  `h.${Buffer.from(JSON.stringify({ sub, email, email_verified: true })).toString("base64url")}.s`;

/** Who "Google" signs in as; a test can switch it to connect a second, brand-new user. */
const googleUser = { sub: "google-sub-1", email: "Owner@Example.com" };

/** What Google's token endpoint grants; the Analytics test widens it. */
/** Matomo events sent (analytics.ts), as [action, name]. */
const events: [string, string | undefined][] = [];
const analyticsFetch = (async (_u: string, init: RequestInit) => {
  const b = init.body as URLSearchParams;
  if (b.get("e_a")) events.push([b.get("e_a")!, b.get("e_n") ?? undefined]);
  return new Response(null, { status: 204 });
}) as unknown as typeof fetch;
const grantEvents = () => events.filter(([a]) => a.startsWith("grant_"));
const lastOffered = () => (db.prepare("SELECT grant_offered g FROM tool_calls ORDER BY id DESC LIMIT 1").get() as { g: string | null }).g;
const googleGrant = { scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/adwords", refresh: "g-refresh" };

/** Google's token endpoint. */
const googleFetch: typeof fetch = async (url) => {
  if (String(url).includes("oauth2.googleapis.com/token")) {
    return new Response(JSON.stringify({
      access_token: "g-access", expires_in: 3600, refresh_token: googleGrant.refresh,
      scope: googleGrant.scope,
      id_token: idToken(googleUser.sub, googleUser.email),
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  throw new Error(`unexpected fetch ${url}`);
};

/** A tiny in-memory Google Ads account. */
class FakeAds {
  mutations: { service: string; operations: any[]; validateOnly: boolean }[] = [];
  negatives: { text: string; matchType: string; rn: string }[] = [];
  kwStatus = "ENABLED";
  campaignStatus = "ENABLED";
  channel = "SEARCH";
  /** Google refuses the dry run as it does a campaign type that takes no keywords (ContextError). */
  contextRefusal = false;
  campaignEnd: string | undefined;
  /** campaign.contains_eu_political_advertising; undefined reads as Google's "not declared". */
  euPolitical: string | undefined;
  /** When set, Google refuses every mutate for want of the EU declaration, and these campaigns read as missing it. */
  euBlock: { id: string; name: string }[] | undefined;
  async listAccessibleCustomers() { return ["1112223333"]; }
  fieldQueries: string[] = [];
  /** Goal categories Google won't turn on (set_conversion_goal). */
  goalsRefused: string[] = [];
  /** Google's field catalog: a trimmed real v23 snapshot. Any other query is a run_gaql field lookup, answered as Google shapes it. */
  async searchFields(q: string) {
    if (q === CATALOG_QUERY) return JSON.parse(readFileSync(new URL("./fixtures/gaql-catalog.json", import.meta.url), "utf8"));
    this.fieldQueries.push(q);
    if (q.includes("quota")) throw new AdsApiError(429, JSON.stringify({ error: { code: 429, message: "Resource has been exhausted." } }));
    if (q.includes("bogus_column")) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { queryError: "UNRECOGNIZED_FIELD" },
        message: "Unrecognized field in the query: 'bogus_column'." }] }] } }));
    }
    return [{ resourceName: "googleAdsFields/segments.search_term", name: "segments.search_term", category: "SEGMENT", selectable: true,
      selectableWith: Array.from({ length: 650 }, (_, i) => `resource_${i}`) }];
  }
  /** The campaigns' location and language criteria (keyword-target.ts CRITERIA_QUERY); none unless a test sets them. */
  market: any[] = [];
  async search(_cid: string, q: string): Promise<any[]> {
    if (q.includes("campaign_criterion.type IN ('LOCATION', 'LANGUAGE') AND campaign_criterion.negative = FALSE")) return this.market;
    if (q.includes("geo_target_constant.parent_geo_target IS NULL")) return [
      { geoTargetConstant: { id: "2040", name: "Austria", countryCode: "AT" } }, { geoTargetConstant: { id: "2826", name: "United Kingdom", countryCode: "GB" } },
      { geoTargetConstant: { id: "2840", name: "United States", countryCode: "US" } }];
    if (q.includes("FROM language_constant WHERE language_constant.targetable")) return [
      { languageConstant: { id: "1000", name: "English", code: "en" } }, { languageConstant: { id: "1001", name: "German", code: "de" } }];
    if (q.includes("FROM language_constant WHERE language_constant.id = ")) {
      const name = ({ "1000": "English", "1001": "German" } as Record<string, string>)[/id = (\d+)/.exec(q)![1]!];
      return name ? [{ languageConstant: { name } }] : [];
    }
    if (q.includes("FROM geo_target_constant WHERE geo_target_constant.id IN")) return [
      { geoTargetConstant: { id: "2840", canonicalName: "United States", status: "ENABLED" } },
      { geoTargetConstant: { id: "2826", canonicalName: "United Kingdom", status: "ENABLED" } },
      { geoTargetConstant: { id: "2040", canonicalName: "Austria", status: "ENABLED" } },
      { geoTargetConstant: { id: "2764", canonicalName: "Thailand", status: "ENABLED" } },
      { geoTargetConstant: { id: "1012873", canonicalName: "Bangkok,Thailand", status: "REMOVAL_PLANNED" } },
    ].filter((r) => q.includes(r.geoTargetConstant.id));
    // 30-day spend per account (session.ts spendActivity): 2223334444 is the dormant one.
    if (q.includes("metrics.cost_micros FROM customer WHERE segments.date")) return [{ metrics: { costMicros: _cid === "2223334444" ? "0" : "5000000" } }];
    if (q.includes("missing_eu_political_advertising_declaration = TRUE")) return (this.euBlock ?? []).map((c) => ({ campaign: c }));
    if (q.endsWith("FROM customer")) return [{ customer: { containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING" } }];
    // Google's rule: no LIMIT at all with segments.search_term / search_subcategory on campaign_search_term_insight.
    if (q.includes("FROM campaign_search_term_insight") && /\bLIMIT\b/.test(q)) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { queryError: "LIMIT_NOT_ALLOWED_WITH_SEGMENTS" },
        message: "Cannot have a LIMIT clause when segmenting by \"segments.search_subcategory\"" }] }] } }));
    }
    if (q.includes("FROM campaign_search_term_insight")) return [{ campaignSearchTermInsight: { categoryLabel: "shoes" }, segments: { searchSubcategory: "running" } }];
    // Google's rule: a field in WHERE or ORDER BY must be in SELECT too.
    if (q.includes("ORDER BY campaign.status") && !/^SELECT[^]*campaign\.status[^]*FROM/.test(q)) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { queryError: "EXPECTED_REFERENCED_FIELD_IN_SELECT_CLAUSE" },
        message: "The following field must be present in SELECT clause: 'campaign.status'." }] }] } }));
    }
    if (q.includes("maximize_clicks")) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { queryError: "UNRECOGNIZED_FIELD" },
        message: "Unrecognized field in the query: 'campaign.maximize_clicks.cpc_bid_ceiling_micros'." }] }] } }));
    }
    if (q.includes("FROM customer_client")) {
      return [{ customerClient: { id: "1112223333", descriptiveName: "Acme", currencyCode: "USD", timeZone: "Europe/London", manager: false, level: 0 } }];
    }
    if (q.includes("FROM campaign_criterion")) {
      return this.negatives.map((n) => ({ campaign: { id: "10" }, campaignCriterion: { keyword: { text: n.text, matchType: n.matchType } } }));
    }
    if (q.includes("FROM ad_group_criterion")) {
      // Criteria 98 and 99 are Shopping product groups: real criteria with no `keyword`, which Google leaves out of a type = 'KEYWORD' query.
      // 99 is brand "Acme" (a UNIT, which holds a bid), 98 the root split by brand (a SUBDIVISION). Keyword 30 isn't a LISTING_GROUP.
      const shopping = { adGroup: { name: "AG", cpcBidMicros: this.agBid }, campaign: { name: "Shopping", biddingStrategyType: this.shoppingBidding } };
      if (q.includes("criterion_id = 99")) return q.includes("type = 'KEYWORD'") ? [] :
        [{ adGroupCriterion: { type: "LISTING_GROUP", cpcBidMicros: this.pgBid, negative: false,
          listingGroup: { type: "UNIT", parentAdGroupCriterion: "customers/1112223333/adGroupCriteria/20~98", caseValue: { productBrand: { value: "Acme" } } } }, ...shopping }];
      if (q.includes("criterion_id = 98")) return q.includes("type = 'KEYWORD'") ? [] :
        [{ adGroupCriterion: { type: "LISTING_GROUP", negative: false, listingGroup: { type: "SUBDIVISION" } }, ...shopping }];
      if (q.includes("type = 'LISTING_GROUP'")) return [];
      return [{ adGroupCriterion: { status: this.kwStatus, cpcBidMicros: this.kwBid, keyword: { text: "invoice", matchType: "BROAD" } }, adGroup: { name: "AG", cpcBidMicros: this.agBid }, campaign: { name: "Search" } }];
    }
    if (q.includes("WHERE campaign_conversion_goal.biddable = TRUE")) {
      return Object.entries(this.goals).filter(([, b]) => b).map(([cat]) => ({ campaignConversionGoal: { resourceName: `customers/1112223333/campaignConversionGoals/10~${cat}~WEBSITE` } }));
    }
    if (q.includes("FROM customer_conversion_goal")) {
      const cat = /category = '(\w+)'/.exec(q)![1]!;
      return cat in this.acctGoals ? [{ customerConversionGoal: { resourceName: `customers/1112223333/customerConversionGoals/${cat}~WEBSITE`, biddable: this.acctGoals[cat] } }] : [];
    }
    if (q.includes("FROM campaign_conversion_goal WHERE campaign_conversion_goal.category")) {
      const cat = /category = '(\w+)'/.exec(q)![1]!;
      return cat in this.goals ? [{ campaign: { name: "Search", status: "PAUSED" }, campaignConversionGoal: {
        resourceName: `customers/1112223333/campaignConversionGoals/10~${cat}~WEBSITE`, biddable: this.goals[cat] } }] : [];
    }
    if (q.includes("FROM campaign_conversion_goal")) {
      return Object.entries(this.goals).map(([cat, biddable]) => ({ campaign: { name: "Search" }, campaignConversionGoal: {
        resourceName: `customers/1112223333/campaignConversionGoals/10~${cat}~WEBSITE`, category: cat, origin: "WEBSITE", biddable } }));
    }
    if (q.includes("FROM ad_group WHERE")) return [{ adGroup: { name: "AG", cpcBidMicros: this.agBid }, campaign: { name: "Search", status: this.campaignStatus } }];
    if (q.includes("ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD'")) {
      return Array.from({ length: this.rsas }, (_, i) => ({ adGroupAd: { ad: { id: String(900 + i), responsiveSearchAd: { headlines: [{ text: `Ad ${i + 1}` }] } } } }));
    }
    if (q.includes("FROM ad_group_ad")) return [{ adGroupAd: { status: "ENABLED", ad: { finalUrls: ["https://example.com/old"] } }, adGroup: { name: "AG" }, campaign: { name: "Search" } }];
    if (q.includes("FROM conversion_action WHERE conversion_action.name")) return [];
    if (q.includes("AND conversion_action.google_analytics_4_settings.event_name")) {
      return q.includes("property_id = 321") && q.includes("'generate_lead'") ? [{ conversionAction: { resourceName: "customers/1112223333/conversionActions/90",
        name: "Site (web) generate_lead", category: "SUBMIT_LEAD_FORM", ...this.ga4Lead } }] : [];
    }
    if (q.includes("FROM conversion_action WHERE conversion_action.id = 78")) return [{ conversionAction: { name: "Site (web) generate_lead", countingType: "MANY_PER_CLICK", type: "GOOGLE_ANALYTICS_4_CUSTOM",
      googleAnalytics4Settings: { propertyId: "321", eventName: "generate_lead" } } }];
    if (q.includes("FROM conversion_action WHERE conversion_action.id = 79")) return [{ conversionAction: { name: "Local actions - Directions", type: "GOOGLE_HOSTED" } }];
    if (q.includes("FROM conversion_action WHERE conversion_action.id")) return [{ conversionAction: { name: "Signup", countingType: "MANY_PER_CLICK", type: "WEBPAGE" } }];
    if (q.includes("campaign.name = ")) return q.includes("campaign.name = 'Search'") ? [{ campaign: { id: "10" } }] : [];
    if (q.includes("FROM bidding_strategy WHERE bidding_strategy.name")) return q.includes("'Taken'") ? [{ biddingStrategy: { id: "5" } }] : [];
    if (q.includes("FROM bidding_strategy WHERE")) {
      return this.portfolio && q.includes(`bidding_strategy.id = ${this.portfolio.id}`)
        ? [{ biddingStrategy: { name: "Shared tCPA", type: "TARGET_CPA", targetCpa: { targetCpaMicros: this.portfolio.cpa } } }] : [];
    }
    if (q.includes("WHERE campaign.bidding_strategy = ")) {
      return (this.strategyCampaigns ?? [{ id: "10", name: "Search" }, { id: "11", name: "Brand" }]).map((c) => ({ campaign: c }));
    }
    if (q.includes("FROM campaign")) {
      return [{ campaign: { id: "10", name: "Search", status: this.campaignStatus, endDateTime: this.campaignEnd, advertisingChannelType: this.channel,
          ...(this.bidding ?? (this.portfolio ? { biddingStrategyType: "TARGET_CPA", biddingStrategy: `customers/1112223333/biddingStrategies/${this.portfolio.id}` }
            : { biddingStrategyType: "MANUAL_CPC", manualCpc: { enhancedCpcEnabled: false } })), finalUrlSuffix: "",
          containsEuPoliticalAdvertising: this.euPolitical },
        campaignBudget: { resourceName: "customers/1112223333/campaignBudgets/99", amountMicros: "20000000", explicitlyShared: false },
        metrics: { costMicros: "200000000", clicks: "80", impressions: "900", conversions: 4, conversionsValue: 400 } }];
    }
    if (q.includes("FROM search_term_view")) {
      return [
        { searchTermView: { searchTerm: "invoice app" }, campaign: { id: "10", name: "Search" }, metrics: { costMicros: "120000000", clicks: "30", conversions: 4 } },
        { searchTermView: { searchTerm: "free invoice maker" }, campaign: { id: "10", name: "Search" }, metrics: { costMicros: "60000000", clicks: "25", conversions: 0 } },
      ];
    }
    if (q.includes("FROM keyword_view")) return [];
    if (q.includes("FROM conversion_action")) {
      return [{ conversionAction: { id: "1", name: "Purchase", category: "PURCHASE", status: "ENABLED", primaryForGoal: true, type: "WEBPAGE" } }];
    }
    return [];
  }
  plannerCalls: { method: string; req: any }[] = [];
  /** A geo target whose single-location call answers 429, as Keyword Planner does to bursts. */
  planner429For: string | null = null;
  /** Google's place-name lookup: knows no place, so a name that isn't a country is refused. */
  async suggestGeoTargets(_names: string[]) { return []; }
  async keywordPlan(_cid: string, method: string, req: any) {
    this.plannerCalls.push({ method, req });
    if (this.planner429For && req.geoTargetConstants?.length === 1 && req.geoTargetConstants[0] === `geoTargetConstants/${this.planner429For}`)
      throw new AdsApiError(429, JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Too many requests. Retry in 41 seconds." } }));
    if ((req.geoTargetConstants ?? []).some((g: string) => !/\/(2840|2826|2040)$/.test(g)))
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { fieldError: "INVALID_VALUE" },
        message: "The input has an invalid value.", location: { fieldPathElements: [{ fieldName: "geo_target_constants" }] } }] }] } }));
    if (method === "generateKeywordIdeas") {
      return { results: [
        { text: "invoice", keywordIdeaMetrics: { avgMonthlySearches: "90500", competition: "HIGH", lowTopOfPageBidMicros: "2100000", highTopOfPageBidMicros: "9800000" } },
        { text: "invoice software", keywordIdeaMetrics: { avgMonthlySearches: "12100", competition: "HIGH", competitionIndex: "87", lowTopOfPageBidMicros: "8000000", highTopOfPageBidMicros: "31000000",
          monthlySearchVolumes: [{ year: "2026", month: "AUGUST", monthlySearches: "11000" }, { year: "2026", month: "SEPTEMBER", monthlySearches: "13000" }] } },
        { text: "free invoice maker", keywordIdeaMetrics: { avgMonthlySearches: "40", competition: "LOW" } },
        { text: "invoice template docx" },
      ] };
    }
    // A big list: one row per keyword, searches = its position, so a test can tell rows apart.
    if (req.keywords?.length > 100) return { results: req.keywords.map((text: string, i: number) => ({ text, keywordMetrics: {
      avgMonthlySearches: String(i), competition: "LOW", monthlySearchVolumes: [{ year: "2026", month: "SEPTEMBER", monthlySearches: String(i) }] } })) };
    // As Google answers (dev probe, 2026-11-19): a close variant asked for beside its group's keyword, and a keyword with no
    // data, each come back as a row with no keywordMetrics, not left out.
    return { results: [{ text: "invoice software", closeVariants: ["invoicing software"], keywordMetrics: {
      avgMonthlySearches: "12100", competition: "HIGH",
      monthlySearchVolumes: [{ year: "2026", month: "AUGUST", monthlySearches: "11000" }, { year: "2026", month: "SEPTEMBER", monthlySearches: "13000" }],
    } }, ...(req.keywords ?? []).filter((k: string) => k.toLowerCase() !== "invoice software").map((text: string) => ({ text }))] };
  }
  goals: Record<string, boolean> = { PURCHASE: true, SIGNUP: true };
  /** The HIDDEN copy Google Ads keeps of linked GA4 property 321's key event generate_lead. */
  ga4Lead = { status: "HIDDEN", primaryForGoal: false };
  /** The account's default conversion goals: category → biddable. */
  acctGoals: Record<string, boolean> = { PURCHASE: true, SIGNUP: false };
  /** When set, campaign 10 is on this shared (portfolio) Target CPA strategy, with campaign "Brand". */
  portfolio: { id: string; cpa: string } | undefined;
  bidding: Record<string, unknown> | undefined;
  /** Campaigns a strategy-membership query returns; default: Search and Brand. */
  strategyCampaigns: { id: string; name: string }[] | undefined;
  agBid = "1000000";
  rsas = 1;
  kwBid: string | undefined;
  pgBid: string | undefined = "500000";
  shoppingBidding = "MANUAL_CPC";
  removed: string[] = [];
  /** A test can make Google refuse operations mentioning `text`: at validation too, or only on the real write. */
  failOn: { text: string; writesOnly?: boolean } | undefined;
  euCode = "EU_POLITICAL_ADVERTISING_DECLARATION_REQUIRED";
  async mutate(_cid: string, service: string, operations: any[], opts: { validateOnly?: boolean } = {}) {
    if (this.euBlock) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { euPoliticalAdvertisingError: this.euCode },
        message: "Mutates are generally not allowed if the customer contains non-exempt campaigns without the EU political advertising declaration." }] }] } }));
    }
    if (this.contextRefusal) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { contextError: "OPERATION_NOT_PERMITTED_FOR_CONTEXT" },
        message: "The operation is not allowed for the given context.", location: { fieldPathElements: [{ fieldName: "operations" }, { fieldName: "create" }, { fieldName: "keyword" }] } }] }] } }));
    }
    // Google refuses to turn some goals on and v23 can't name the error (prod, 2026-11-15).
    if (service === "campaignConversionGoals" && operations.some((o) => o.update?.biddable && this.goalsRefused.some((c) => o.update.resourceName.includes(`~${c}~`)))) {
      throw new AdsApiError(400, JSON.stringify({ error: { details: [{ errors: [{ errorCode: { requestError: "UNKNOWN" },
        message: "The error code is not in this version.", location: { fieldPathElements: [{ fieldName: "operations" }] } }] }] } }));
    }
    if (this.failOn && JSON.stringify(operations).includes(this.failOn.text) && !(this.failOn.writesOnly && opts.validateOnly)) {
      throw new Error(`Google Ads API 400: refused ${this.failOn.text}`);
    }
    this.mutations.push({ service, operations, validateOnly: !!opts.validateOnly });
    if (opts.validateOnly) return { results: [] };
    if (service === "googleAds") {
      return { results: operations.map((op, i) => {
        const key = Object.keys(op)[0]!, inner = op[key];
        if (key === "conversionActionOperation" && inner.remove?.endsWith("/90")) { this.ga4Lead.status = "REMOVED"; return { resourceName: inner.remove }; }
        if (key === "campaignConversionGoalOperation") this.goals[inner.update.resourceName.split("~")[1]] = inner.update.biddable;
        if (key === "customerConversionGoalOperation") this.acctGoals[inner.update.resourceName.split("/").at(-1).split("~")[0]] = inner.update.biddable;
        if (key.endsWith("ConversionGoalOperation")) return { resourceName: inner.update.resourceName };
        if (inner.remove) { this.removed.push(inner.remove); return { resourceName: inner.remove }; }
        const coll = key.replace(/Operation$/, "").replace(/Criterion$/, "Criteria").replace(/y$/, "ie").replace(/^(?!.*Criteria$)(.*)$/, "$1s");
        return { resourceName: `customers/1112223333/${coll}/${500 + i}` };
      }) };
    }
    if (service === "campaignConversionGoals") {
      for (const op of operations) this.goals[op.update.resourceName.split("~")[1]] = op.update.biddable;
      return { results: operations.map((op) => ({ resourceName: op.update.resourceName })) };
    }
    if (operations[0]?.remove && service === "conversionActions" && operations[0].remove.endsWith("/90")) this.ga4Lead.status = "REMOVED";
    if (operations[0]?.remove && service !== "campaignCriteria") {
      this.removed.push(...operations.map((op) => op.remove));
      return { results: operations.map((op) => ({ resourceName: op.remove })) };
    }
    if (service === "adGroupCriteria" && operations[0]?.create) {
      return { results: operations.map((_op, i) => ({ resourceName: `customers/1112223333/adGroupCriteria/20~${700 + i}` })) };
    }
    return {
      results: operations.map((op, i) => {
        if (op.create?.negative) {
          const rn = `customers/1112223333/campaignCriteria/10~${900 + this.negatives.length + i}`;
          this.negatives.push({ text: op.create.keyword.text, matchType: op.create.keyword.matchType, rn });
          return { resourceName: rn };
        }
        if (service === "conversionActions" && op.update?.status) {
          Object.assign(this.ga4Lead, op.update);
          // Like Google: a primary action makes its category bid in the account's default goals, and in campaigns that use them.
          if (op.update.primaryForGoal) this.acctGoals.SUBMIT_LEAD_FORM = this.goals.SUBMIT_LEAD_FORM = true;
          return { resourceName: op.update.resourceName };
        }
        if (op.remove) { this.negatives = this.negatives.filter((n) => n.rn !== op.remove); return { resourceName: op.remove }; }
        if (op.updateMask === "cpc_bid_micros") {
          if (service === "adGroups") this.agBid = op.update.cpcBidMicros;
          else if (op.update.resourceName.endsWith("~99")) this.pgBid = op.update.cpcBidMicros;
          else this.kwBid = op.update.cpcBidMicros;
          return { resourceName: op.update.resourceName };
        }
        if (op.update?.containsEuPoliticalAdvertising) { this.euPolitical = op.update.containsEuPoliticalAdvertising; return { resourceName: op.update.resourceName }; }
        if (op.update?.endDateTime) { this.campaignEnd = op.update.endDateTime; return { resourceName: op.update.resourceName }; }
        if (op.update?.status && service === "campaigns") { this.campaignStatus = op.update.status; return { resourceName: op.update.resourceName }; }
        if (op.update?.status) { this.kwStatus = op.update.status; return { resourceName: op.update.resourceName }; }
        return { resourceName: op.update?.resourceName };
      }),
    };
  }
}

/** A tiny Search Console: one site whose queries overlap FakeAds' search terms. */
class FakeSearchConsole {
  /** The grant link to hand out as "Search Console not granted", or "" when it is. */
  notGranted = "";
  /** Site totals (no dimension) returned in call order. */
  totals: any[] = [];
  requests: { site: string; req: any }[] = [];
  /** Overrides the rows for a request (per window, per page of results); undefined falls through to the defaults. */
  rowsFor?: (req: any) => any[] | undefined;
  inspected: string[] = [];
  /** Sitemaps added since the start, and writes in the order they ran. */
  extraSitemaps: string[] = [];
  extraSites: { siteUrl: string; permissionLevel: string }[] = [];
  writes: string[] = [];
  async sites() {
    if (this.notGranted) throw new NotGrantedError("search-console", this.notGranted);
    return [{ siteUrl: "sc-domain:acme.test", permissionLevel: "siteOwner" }, { siteUrl: "https://other.test/", permissionLevel: "siteUnverifiedUser" }, ...this.extraSites];
  }
  async change(method: "PUT" | "DELETE", site: string, sitemap?: string) {
    this.writes.push(`${method} ${site}${sitemap ? ` ${sitemap}` : ""}`);
    if (sitemap) {
      this.extraSitemaps = this.extraSitemaps.filter((p) => p !== sitemap);
      if (method === "PUT") this.extraSitemaps.push(sitemap);
    } else {
      this.extraSites = this.extraSites.filter((x) => x.siteUrl !== site);
      if (method === "PUT") this.extraSites.push({ siteUrl: site, permissionLevel: "siteUnverifiedUser" });
    }
  }
  async searchAnalytics(site: string, req: any) {
    if (this.notGranted) throw new NotGrantedError("search-console", this.notGranted);
    this.requests.push({ site, req });
    if (!req.dimensions.length) return [this.totals.shift()!];
    const custom = this.rowsFor?.(req);
    if (custom) return custom;
    return [
      { keys: ["Invoice App"], clicks: 40, impressions: 800, ctr: 0.05, position: 2.14 },        // paid, ranks top 3
      { keys: ["free invoice maker"], clicks: 3, impressions: 400, ctr: 0.0075, position: 8.2 }, // paid, ranks lower
      { keys: ["invoice template"], clicks: 5, impressions: 900, ctr: 0.0056, position: 14 },    // gap
      { keys: ["invoice"], clicks: 9, impressions: 2000, ctr: 0.0045, position: 15 },            // already a keyword
      { keys: ["invoice pdf"], clicks: 0, impressions: 50, ctr: 0, position: 12 },               // too few impressions
    ];
  }
  async sitemaps(_site: string) {
    return [{ path: "https://acme.test/sitemap.xml", lastSubmitted: "2026-09-01T00:00:00Z", lastDownloaded: "2026-10-01T00:00:00Z",
      isPending: false, isSitemapsIndex: false, errors: "0", warnings: "2", contents: [{ type: "web", submitted: "36" }] },
      ...this.extraSitemaps.map((path) => ({ path }))];
  }
  async inspect(_site: string, url: string) {
    this.inspected.push(url);
    if (url.includes("broken")) throw new Error("Search Console API 403: You do not own this site, or the inspected URL is not part of this property.");
    if (url.endsWith("/queued")) return { indexStatusResult: { verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed",
      robotsTxtState: "ROBOTS_TXT_STATE_UNSPECIFIED", pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED", crawledAs: "CRAWLING_USER_AGENT_UNSPECIFIED" } };
    return { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: "2026-10-05T10:00:00Z",
      robotsTxtState: "ALLOWED", pageFetchState: "SUCCESSFUL", googleCanonical: "https://acme.test/a", userCanonical: url },
      richResultsResult: { verdict: "FAIL", detectedItems: [{ richResultType: "FAQ", items: [{ name: "x", issues: [{ issueMessage: "Missing field \"name\"", severity: "ERROR" }] }] }] } };
  }
}

/** Stripe, just enough of it: Checkout, session lookup, the sweep's list, subscriptions, the portal. */
const stripe = { subStatus: "active", checkouts: [] as URLSearchParams[], portalReturn: "" };
/** Set by the disconnect test: what it sent to subscriptions/sub_x, and whether Stripe is refusing. */
const subX = { writes: [] as string[], down: false };
const stripeFetch: typeof fetch = async (url, init) => {
  if (String(url).endsWith("/subscriptions/sub_x")) {
    if (subX.down) return new Response('{"error":{"message":"down"}}', { status: 500 });
    if (init?.method === "POST") subX.writes.push(String(init.body));
    return new Response(JSON.stringify({ status: "active", cancel_at_period_end: init?.method === "POST", current_period_end: 4072550400, items: { data: [{ price: { id: "price_pro" } }] } }));
  }
  const u = String(url).replace("https://api.stripe.com/v1/", "");
  const j = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  if (u === "checkout/sessions" && init?.method === "POST") {
    stripe.checkouts.push(init.body as URLSearchParams);
    return j({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
  }
  if (u === "checkout/sessions/cs_test_1") {
    const f = stripe.checkouts.at(-1)!;
    return j({ id: "cs_test_1", status: "complete", metadata: { app: f.get("metadata[app]") },
      client_reference_id: f.get("client_reference_id"), customer: "cus_1", subscription: "sub_1" });
  }
  if (u.startsWith("checkout/sessions?")) {
    const f = stripe.checkouts.at(-1);
    return j({ data: f ? [{ id: "cs_test_1", status: "complete", metadata: { app: f.get("metadata[app]") },
      client_reference_id: f.get("client_reference_id"), customer: "cus_1", subscription: "sub_1" }] : [] });
  }
  if (u === "subscriptions/sub_1") return j({ id: "sub_1", status: stripe.subStatus });
  if (u === "subscriptions/sub_gone") return new Response(JSON.stringify({ error: { message: "No such subscription" } }), { status: 404 });
  if (u === "subscriptions/sub_flaky") return new Response(JSON.stringify({ error: { message: "try again" } }), { status: 500 });
  if (u.startsWith("billing_portal/configurations")) return j({ data: [{ id: "bpc_1", is_default: false, active: true }] });
  if (u === "billing_portal/sessions") {
    expect((init?.body as URLSearchParams).get("configuration")).toBe("bpc_1");
    stripe.portalReturn = (init?.body as URLSearchParams).get("return_url") ?? "";
    return j({ url: "https://billing.stripe.com/p/session_1" });
  }
  throw new Error(`unexpected stripe ${u}`);
};

/** A Google Analytics connection: not granted until the user's stored token is the one the grant returned. */
const ga = {
  async summaries(userId: string) {
    const enc = (db.prepare("SELECT enc_refresh FROM users WHERE id = ?").get(userId) as { enc_refresh: string }).enc_refresh;
    if (decrypt(key, enc) !== "g-refresh-with-analytics") throw new NotGrantedError("analytics", grants.link("analytics", userId));
    return { accounts: [{ account_id: "77", name: "Example Inc" }], properties: [{ property_id: "321", name: "Example", account: "Example Inc", account_id: "77" }] };
  },
  async runReport() { return { row_count: 0, rows: [] }; },
  /** Property 321's setup, which the changes below alter. */
  keyEvents: [] as { name: string; eventName: string; countingMethod: string; deletable?: boolean }[],
  links: [] as { name: string; customerId: string }[],
  failOn: "",
  /** Writes of this method that answer 503 once before working, like a brief Google outage. */
  flaky: { method: "", times: 0 },
  async admin(method: string, path: string, body?: any): Promise<any> {
    if (this.flaky.times && method === this.flaky.method) { this.flaky.times--; throw new Error("Google Analytics API 503: The service is currently unavailable."); }
    if (this.failOn && path.includes(this.failOn) && method !== "GET") throw new Error(`Google Analytics API 400: refused ${this.failOn}`);
    if (method === "GET" && path === "properties/321") return { displayName: "Example", timeZone: "America/New_York", currencyCode: "USD" };
    if (method === "GET" && path.startsWith("properties/321/keyEvents")) return { keyEvents: this.keyEvents };
    if (method === "GET" && path.startsWith("properties/321/googleAdsLinks")) return { googleAdsLinks: this.links };
    if (method === "POST" && path === "properties/321/keyEvents") {
      const k = { name: `properties/321/keyEvents/${this.keyEvents.length + 1}`, eventName: body.eventName, countingMethod: body.countingMethod, deletable: true };
      this.keyEvents.push(k); return k;
    }
    if (method === "POST" && path === "properties/321/googleAdsLinks") {
      const l = { name: `properties/321/googleAdsLinks/${this.links.length + 1}`, customerId: body.customerId };
      this.links.push(l); return l;
    }
    if (method === "DELETE") {
      this.keyEvents = this.keyEvents.filter((k) => k.name !== path); this.links = this.links.filter((l) => l.name !== path); return {};
    }
    throw new Error(`fake GA: ${method} ${path}`);
  },
};

/** Operations (~/operations), which our own ad's conversions are handed to. */
const conversionUploads: any[] = [];
const adsConversionFetch: typeof fetch = async (url, init) => {
  if (String(url) === "http://operations.test/v1/conversions") {
    conversionUploads.push({ auth: (init?.headers as Record<string, string>).Authorization, ...JSON.parse(String(init?.body)) });
    return new Response('{"queued":true}', { status: 202 });
  }
  throw new Error(`unexpected ${url}`);
};

let app: ReturnType<typeof createApp>["app"];
let billing: ReturnType<typeof createApp>["billing"];
let grants: ReturnType<typeof createApp>["grants"];
let deps: ReturnType<typeof createApp>["deps"];
let server: Server;
let base = "";
const ads = new FakeAds();
const sc = new FakeSearchConsole();
const db = openDb(":memory:");
/** ALLOWED_EMAILS: empty (anyone may connect) except inside the test that fills it. */
const allowedEmails = new Set<string>();

beforeAll(async () => {
  const cfg: Config = {
    baseUrl: "http://localhost", port: 0, dataDir: ":memory:", encryptionKey: key,
    google: { clientId: "gid", clientSecret: "gsecret" },
    freeAccounts: 1, freeChangeCap: null, proAccounts: 5, stripe: { secretKey: "sk_test_x", proPriceId: "price_pro", plusPriceId: "price_plus" }, proEmails: new Set(), adminEmails: new Set(["owner@example.com"]), allowedEmails, gitSha: "test", gitCommitDate: "",
    matomo: { url: "http://matomo.test", siteId: "1", token: "" },
  };
  // Bind first so baseUrl (the OAuth issuer) is the real test origin.
  server = await new Promise<Server>((resolve) => { const s = createApp(cfg, db).app.listen(0, () => resolve(s)); });
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  server.close();
  server = await new Promise<Server>((resolve) => {
    ({ app, billing, grants, deps } = createApp({ ...cfg, baseUrl: base, adminUrl: base.replace("localhost", "127.0.0.1"), openaiAppsChallenge: "tok_test_123",
      conversions: { opsUrl: "http://operations.test/v1/conversions", opsKey: "crk_ours", actionId: "555" } }, db, { fetch: googleFetch, analyticsFetch, stripeFetch, adsConversionFetch, adsFactory: () => ads as any, scFactory: () => sc, gaFactory: (u) => ({ summaries: () => ga.summaries(u.id), runReport: () => ga.runReport(), admin: (m, p, b) => ga.admin(m, p, b) }),
        merchantFactory: (u) => ({ accounts: async () => { throw new NotGrantedError("merchant-center", grants.link("merchant-center", u.id)); },
          accountIssues: async () => ({ issues: [], skipped: [] }), search: async () => ({ rows: [], truncated: false }) }) }));
    const s = app.listen(Number(new URL(base).port), () => resolve(s));
  });
});
afterAll(() => { server?.close(); });

let lastClientId = "";
/** `ip`: a forwarded client address for /register, whose rate limit is per IP, so a test can connect without spending the shared budget. */
async function connect(cookie?: string, state = "xyz", ip?: string, resource?: string, reuseClientId?: string): Promise<string> {
  const redirect = "http://localhost:9999/callback";
  const reg = reuseClientId ? new Response(JSON.stringify({ client_id: reuseClientId }), { status: 201 }) : await fetch(`${base}/register`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(ip ? { "X-Forwarded-For": ip } : {}) },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "Test AI", token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  expect(reg.status).toBe(201);
  const client = await reg.json();
  lastClientId = client.client_id;

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const auth = new URL(`${base}/authorize`);
  auth.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256", state, scope: "ads", ...(resource ? { resource } : {}) }).toString();
  const { g, consent } = await approve(auth);
  expect(g.host).toBe("accounts.google.com");
  expect(g.searchParams.get("scope")).toContain("adwords");
  expect(g.searchParams.get("scope")!.split(" ")).toContain("https://www.googleapis.com/auth/webmasters");
  expect(g.searchParams.get("scope")).not.toContain("webmasters.readonly");

  const back = await fetch(`${base}/oauth/google/callback?code=gcode&state=${g.searchParams.get("state")}`,
    { redirect: "manual", headers: { cookie: [cookie, consent].filter(Boolean).join("; "), "accept-language": "pt-BR,pt;q=0.9,en;q=0.8" } });
  expect(back.status).toBe(302);
  lastCallbackCookies = back.headers.get("set-cookie") ?? "";
  const cb = new URL(back.headers.get("location")!);
  expect(cb.searchParams.get("state")).toBe(state);

  const tok = await fetch(`${base}/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: cb.searchParams.get("code")!, code_verifier: verifier,
      client_id: client.client_id, redirect_uri: redirect }),
  });
  expect(tok.status).toBe(200);
  return (await tok.json()).access_token;
}

/** /authorize → our consent page → "Continue to Google". Returns Google's URL and the browser's consent cookie. */
async function approve(auth: URL, decision = "approve"): Promise<{ g: URL; consent: string; html: string; id: string }> {
  const page = await fetch(auth, { redirect: "manual" });
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  const html = await page.text();
  const consent = page.headers.get("set-cookie")!.split(";")[0]!;
  expect(consent).toMatch(/^cs_auth_/);
  const id = html.match(/name="id" value="([^"]+)"/)![1]!;
  const post = await fetch(`${base}/oauth/consent`, {
    method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", cookie: consent },
    body: new URLSearchParams({ id, decision }),
  });
  expect(post.status).toBe(303);
  return { g: new URL(post.headers.get("location")!), consent, html, id };
}

/** The sign-in nonce cookie a page's /login set, which its callback needs to see from the same browser. */
const stateCookie = (login: Response) => login.headers.get("set-cookie")!.split(";")[0]!;

/** The test user's id (everyone here signs in as googleUser). */
const ownerId = () => (db.prepare("SELECT id FROM users WHERE google_sub = ?").get(googleUser.sub) as { id: string }).id;

/** Google → our shared callback → the page's own callback, which sets its session cookie. */
async function signIn(google: URL, state: string): Promise<string> {
  const back = await fetch(`${base}/oauth/google/callback?code=gcode&state=${google.searchParams.get("state")}`, { redirect: "manual" });
  expect(back.status).toBe(302);
  const hop = await fetch(new URL(back.headers.get("location")!, base), { redirect: "manual", headers: { cookie: state } });
  expect(hop.status).toBe(302);
  expect(hop.headers.get("set-cookie")).toContain("HttpOnly");
  return hop.headers.get("set-cookie")!.split(";")[0]!;
}

let lastCallbackCookies = "";
let rpcId = 0;
async function call(token: string, name: string, args: object = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text ?? "";
  return { isError: !!body.result?.isError, text, json: body.result?.isError ? null : JSON.parse(text || "null") };
}

/**
 * What every connection loads before its first call, so it can't grow unnoticed (2026-10-23: 18.5K tokens, a third of it
 * field descriptions repeated per change kind). The budgets sit just above that day's sizes: raising one is a decision,
 * not a side effect. Claude Code cuts any description past 4,096 characters (its MCP docs), so none may get there.
 */
function expectToolBudget(tools: { name: string; description?: string }[], b: { total: number; perTool: number; except?: Record<string, number> }) {
  expect(JSON.stringify(tools).length, "tools/list bytes").toBeLessThanOrEqual(b.total);
  for (const t of tools) {
    expect(JSON.stringify(t).length, t.name).toBeLessThanOrEqual(b.except?.[t.name] ?? b.perTool);
    expect((t.description ?? "").length, t.name).toBeLessThanOrEqual(4096);
  }
}

describe("OAuth + MCP end to end", () => {
  let token = "";

  it("rejects /mcp without a token and points at the resource metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("turns away a Google account not on ALLOWED_EMAILS, and stores nothing for it", async () => {
    allowedEmails.add("owner@example.com");
    googleUser.sub = "google-sub-stranger"; googleUser.email = "stranger@example.com";
    try {
      const redirect = "http://localhost:9999/callback";
      const client = await (await fetch(`${base}/register`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirect], client_name: "Test AI", token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
      })).json();
      const auth = new URL(`${base}/authorize`);
      auth.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code",
        code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s1", scope: "ads" }).toString();
      const { g, consent } = await approve(auth);
      const back = await fetch(`${base}/oauth/google/callback?code=gcode&state=${g.searchParams.get("state")}`,
        { redirect: "manual", headers: { cookie: consent } });
      const cb = new URL(back.headers.get("location")!);
      expect(cb.searchParams.get("error")).toBe("access_denied");
      expect(cb.searchParams.get("code")).toBeNull();
      expect(db.prepare("SELECT 1 FROM users WHERE google_sub = ?").get("google-sub-stranger")).toBeUndefined();
    } finally {
      allowedEmails.clear();
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
    }
  });

  it("connects through Google and stores the Google refresh token encrypted", async () => {
    token = await connect();
    const u = db.prepare("SELECT * FROM users").get() as any;
    expect(u.email).toBe("owner@example.com");
    expect(u.enc_refresh).not.toContain("g-refresh");
    expect(decrypt(key, u.enc_refresh)).toBe("g-refresh");
    const raw = db.prepare("SELECT token_hash FROM tokens").all() as any[];
    expect(raw.some((r) => r.token_hash === token)).toBe(false); // hashed, never stored raw
  });

  it("answers 401 once Google is disconnected, so the AI app signs in again instead of showing a dead connector", async () => {
    const saved = (db.prepare("SELECT enc_refresh FROM users WHERE email = 'owner@example.com'").get() as { enc_refresh: string }).enc_refresh;
    db.prepare("UPDATE users SET enc_refresh = NULL WHERE email = 'owner@example.com'").run();
    try {
      const res = await fetch(`${base}/mcp`, { method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "list_accounts", arguments: {} } }) });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
    } finally {
      db.prepare("UPDATE users SET enc_refresh = ? WHERE email = 'owner@example.com'").run(saved);
    }
    expect((await call(token, "list_accounts")).isError).toBe(false);
  });

  it("shows who's asking before Google, and won't finish a sign-in this browser didn't approve", async () => {
    // A stranger registers their own client (open DCR) and builds the links a phishing mail would carry.
    const evil = "https://attacker.example/cb";
    const reg = await (await fetch(`${base}/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [evil], client_name: "<b>Claude</b>", token_endpoint_auth_method: "none" }),
    })).json();
    const auth = new URL(`${base}/authorize`);
    auth.search = new URLSearchParams({ client_id: reg.client_id, redirect_uri: evil, response_type: "code",
      code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s1", scope: "ads" }).toString();

    // The page names the app (escaped) and where it returns to, and warns about an unknown host.
    const { g, html, id } = await approve(auth);
    expect(html).toContain("&lt;b&gt;Claude&lt;/b&gt;");
    expect(html).not.toContain("<b>Claude</b>");
    expect(html).toContain("attacker.example");
    expect(html).toContain("Unrecognized address");

    // The attacker approved in THEIR browser; the Google link they forward fails in the victim's (no cookie).
    const victim = await fetch(`${base}/oauth/google/callback?code=gcode&state=${g.searchParams.get("state")}`, { redirect: "manual" });
    expect(victim.status).toBe(400);
    expect(await victim.text()).toContain("wasn't started in this browser");

    // A cross-site auto-submit of the consent form carries no cookie either.
    const forged = await fetch(`${base}/oauth/consent`, {
      method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id, decision: "approve" }),
    });
    expect(forged.status).toBe(400);

    // Skipping the page: Google's URL for a request nobody approved is refused even with the right cookie.
    const page = await fetch(auth, { redirect: "manual" });
    const consent = page.headers.get("set-cookie")!.split(";")[0]!;
    const pid = (await page.text()).match(/name="id" value="([^"]+)"/)![1]!;
    const skipped = await fetch(`${base}/oauth/google/callback?code=gcode&state=${pid}`, { redirect: "manual", headers: { cookie: consent } });
    expect(skipped.status).toBe(400);
    expect(await skipped.text()).toContain("wasn't approved");

    // Cancel goes back to the app with access_denied, and the request is gone.
    const { g: denied } = await approve(auth, "deny");
    expect(denied.origin + denied.pathname).toBe(evil);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("state")).toBe("s1");

    // A known AI app gets no warning.
    const ok = await (await fetch(`${base}/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude", token_endpoint_auth_method: "none" }),
    })).json();
    auth.search = new URLSearchParams({ client_id: ok.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", response_type: "code",
      code_challenge: "x".repeat(43), code_challenge_method: "S256", scope: "ads" }).toString();
    expect(await (await fetch(auth)).text()).not.toContain("Unrecognized address");
  });

  it("lists tools", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = (await res.json()).result.tools;
    // Recorded as the tool set this user's app now holds (the admin's "tool list").
    await new Promise((r) => setTimeout(r, 20));  // written on the response's finish
    expect(db.prepare("SELECT version FROM client_tools").all()).toEqual([{ version: SERVER_VERSION }]);
    expect(tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["list_accounts", "account_overview", "keyword_ideas", "keyword_metrics", "propose_changes", "apply_changes", "undo_changes"]));
    // The AI sees what each change field means, and never the undo-only change type.
    // Merchant Center (2026-10-28) is listed for this internal user: +15K for its five tools, +0.6K in propose_changes for link/unlink; +1K with main through 0.20.0 (2026-10-29); +3.5K for the delete_ changes (2026-10-30).
    // Search Console changes (2026-10-31): +1K for propose_search_console_changes; +1K for send_feedback.
    // landing_page_speed (2026-11-04): +0.9K. Tag Manager (gtm branch, 2026-11-05): +7.2K for its three tools;
    // +0.2K for create_container and delete_container. apply_changes' proposal_ids, keyword text without quotes (2026-11-12): +0.8K.
    // change_results (2026-11-12): +1.2K. register_custom_dimension + analytics_setup's custom definitions (2026-11-16): +0.9K; register_custom_metric: +1.1K, taking propose_analytics_changes past 6K; set_custom_metric_unit: +0.65K; archive_custom_dimension / _metric public: +1.25K (propose_analytics_changes 9K).
    // +200 (0.40.0): the keyword tools' `months`; +300 (0.41.0): keyword_ideas `site`, keyword_metrics `by_location`. +800 (0.43.0): set_product_group_bid.
    // +1K (0.44.0): local_services_report, and account_overview naming its new checks.
    // +5.3K (0.45.0): campaign_details, conversion_tracking, search_terms_report, ads_report, keywords_report (the gap audit's top run_gaql reads).
    // +1.25K (0.46.0): search_console_site_audit.
    // +1.3K (0.48.0): performance_trend. +0.55K (0.48.1): place names in location_ids, campaign_details' conversions by action.
    // +0.25K: merchant_report names what the price and best-sellers views require (15 of 22 merchant_report errors in 14d to 2026-11-25).
    // +1K (0.51.0) accounts_health
    expectToolBudget(tools, { total: 136_050, perTool: 6_000, except: { propose_changes: 57_850, propose_merchant_changes: 11_000, propose_tag_manager_changes: 6_800, propose_analytics_changes: 9_200 } });  // +150 set_ad_schedule start_minute/end_minute, so undo keeps quarter-hour times
    const propose = JSON.stringify(tools.find((t: any) => t.name === "propose_changes").inputSchema);
    expect(propose).toContain("not micros");
    expect(propose).toContain("campaign_id from account_overview");
    expect(propose).not.toContain("remove_negative_keywords");
    // Directory listings read the human-readable name from annotations.title, and need the safety hints.
    for (const t of tools) {
      expect(t.annotations?.title, t.name).toBe(t.title);
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
      if (!t.annotations.readOnlyHint) expect(typeof t.annotations.destructiveHint, t.name).toBe("boolean");
    }
  });

  it("looks fields up in Google's catalog, and names the real ones when Google rejects a guessed field", async () => {
    // gaql_fields was removed in 0.29.2 (unlisted since 0.14.0, no call in 14 days); the lookup is run_gaql with no FROM.
    const gone = await call(token, "gaql_fields", { resource: "campaign" });
    expect(gone.json).toBeNull();  // an unknown tool: a JSON-RPC error or an isError result, never data
    const listed = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = (await listed.json()).result.tools.map((t: any) => t.name);
    expect(names).toContain("run_gaql");
    expect(names).not.toContain("gaql_fields");
    expect(await (await fetch(`${base}/tools`)).text()).not.toContain("gaql_fields");

    // The lookup every app has: run_gaql with no FROM (or FROM google_ads_field) reads the catalog, as Google shapes it.
    const look = await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT name, selectable_with FROM google_ads_field WHERE name = 'segments.search_term'" });
    expect(ads.fieldQueries.at(-1)).toBe("SELECT name, selectable_with WHERE name = 'segments.search_term'");
    expect(look.json.field_lookup).toBeDefined();
    expect(look.json.rows[0].resourceName).toBeUndefined();
    expect(look.json.rows[0].selectableWith).toHaveLength(501);
    expect(look.json.rows[0].selectableWith.at(-1)).toBe("… 150 more not shown");
    // A bad lookup gets the lookup's columns, not run_gaql's fixes for account queries (seen on dev, 2026-10-16).
    const wrong = await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT name, bogus_column WHERE name = 'campaign.id'" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("UNRECOGNIZED_FIELD Unrecognized field in the query: 'bogus_column'.");
    expect(wrong.text).not.toContain("prefixed with their resource");
    expect(wrong.text).toContain("A query with no FROM is a field lookup, which selects from: name, category");
    expect(wrong.text).toContain("Lookups have no OR");
    expect(wrong.text).toContain("To read the account instead, add FROM");
    // Only a rejected lookup (400) gets that: a quota or server error isn't a syntax problem.
    const busy = await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT name WHERE name = 'quota'" });
    expect(busy.isError).toBe(true);
    expect(busy.text).not.toContain("field lookup");

    const bad = await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.id, campaign.maximize_clicks.cpc_bid_ceiling_micros FROM campaign" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("UNRECOGNIZED_FIELD");   // Google's own words stay
    expect(bad.text).toContain("Google's field catalog: campaign.maximize_clicks.cpc_bid_ceiling_micros doesn't exist");
    expect(bad.text).toContain("campaign.target_spend.cpc_bid_ceiling_micros");
    // The same error a third time in a row (the quota error above broke the run): the model gets the feedback link to pass on, once.
    expect(bad.text).not.toContain("send_feedback");
    const again = () => call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.id, campaign.maximize_clicks.cpc_bid_ceiling_micros FROM campaign" });
    expect((await again()).text).not.toContain("send_feedback");
    expect((await again()).text).toContain("send_feedback passes on what they were trying to get");
    expect((await again()).text).not.toContain("send_feedback");
  });

  it("reads an account overview", async () => {
    const r = await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 });
    expect(r.isError).toBe(false);
    expect(r.json.campaigns.length).toBeGreaterThan(0);
  });

  it("says what needs a look in the overview, and a read that fails only drops its line", async () => {
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => {
      if (q.includes("FROM ad_group_ad")) return [{ adGroup: { name: "Drains" }, campaign: { name: "Search" }, adGroupAd: { ad: { id: "9" },
        policySummary: { approvalStatus: "DISAPPROVED", policyTopicEntries: [{ topic: "DESTINATION_NOT_WORKING", type: "PROHIBITED" }] } } }];
      if (q.includes("FROM recommendation")) throw new Error("not this time");
      if (q.includes("FROM conversion_action") && q.includes("conversion_last_conversion_date")) return [
        { conversionAction: { name: "Never", primaryForGoal: true } },
        { conversionAction: { name: "Old", primaryForGoal: true }, metrics: { conversionLastConversionDate: "2020-01-01" } },
        { conversionAction: { name: "Secondary", primaryForGoal: false } },
        { conversionAction: { name: "Recent", primaryForGoal: true }, metrics: { conversionLastConversionDate: new Date().toISOString().slice(0, 10) } }];
      return realSearch(cid, q);
    };
    try {
      const r = await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 });
      expect(r.json.attention).toEqual({
        ads_with_policy_problems: [{ ad_id: "9", status: "DISAPPROVED", ad_group: "Drains", campaign: "Search", reasons: ["DESTINATION_NOT_WORKING"] }],
        some_primary_conversions_quiet: { actions: [{ name: "Never", last_conversion: "never" }, { name: "Old", last_conversion: "2020-01-01" }],
          recorded_in_last_30_days: ["Recent"], note: expect.stringContaining("possible cleanup") },
      });
    } finally { ads.search = realSearch; }
  });

  it("remembers the time zone of the account they work on, for lifecycle email timing", async () => {
    await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 });
    expect(db.prepare("SELECT DISTINCT time_zone tz FROM users WHERE enc_refresh IS NOT NULL").all()).toEqual([{ tz: "Europe/London" }]);
  });

  it("records how many accounts the login can reach, for the admin's used-of-visible", async () => {
    await call(token, "list_accounts");
    expect(db.prepare("SELECT DISTINCT ads_accounts a, ads_managers m, ads_manager_ids ids FROM users WHERE enc_refresh IS NOT NULL AND ads_accounts_at IS NOT NULL").all())
      .toEqual([{ a: 1, m: 0, ids: "[]" }]);
  });

  it("keeps Google's reason when the list reads nothing, and clears it once an account is readable", async () => {
    const reason = () => db.prepare("SELECT DISTINCT ads_unreadable r, ads_unreadable_at IS NOT NULL at FROM users WHERE enc_refresh IS NOT NULL").all();
    const realList = ads.listAccessibleCustomers.bind(ads);
    ads.listAccessibleCustomers = async () => { throw new Error("Google Ads API 403: NOT_ADS_USER The login is not associated with any Ads accounts."); };
    try {
      await call(token, "list_accounts");
      expect(reason()).toEqual([{ r: "NOT_ADS_USER", at: 1 }]);
    } finally { ads.listAccessibleCustomers = realList; }
    await call(token, "list_accounts");
    expect(reason()).toEqual([{ r: null, at: 0 }]);
  });

  it("lists clients of a manager nested under another manager", async () => {
    const realList = ads.listAccessibleCustomers.bind(ads), realSearch = ads.search.bind(ads);
    // Google's customer_client: the root manager 9990001111, a sub-manager 9990002222 under it, and its client 2223334444.
    const tree = [
      { id: "9990001111", descriptiveName: "Agency", manager: true, level: 0 },
      { id: "9990002222", descriptiveName: "Agency East", manager: true, level: 1 },
      { id: "2223334444", descriptiveName: "Beta", manager: false, level: 2 },
    ];
    ads.listAccessibleCustomers = async () => ["9990001111"];
    ads.search = async (cid: string, q: string) => {
      if (!q.includes("FROM customer_client")) return realSearch(cid, q);
      const max = /level <= (\d+)/.exec(q)?.[1];
      return tree.filter((c) => max === undefined || c.level <= Number(max)).map((c) => ({ customerClient: { ...c, currencyCode: "USD", status: "ENABLED" } }));
    };
    try {
      const { accounts } = (await call(token, "list_accounts")).json as { accounts: { customerId: string; loginCustomerId: string | null }[] };
      expect(accounts.find((a) => a.customerId === "2223334444")).toMatchObject({ loginCustomerId: "9990001111" });
      expect(db.prepare("SELECT DISTINCT ads_accounts a, ads_managers m FROM users WHERE enc_refresh IS NOT NULL AND ads_accounts_at IS NOT NULL").all())
        .toEqual([{ a: 1, m: 2 }]);
      // A manager id names the clients to use instead; a sub-manager (its clients are recorded under the root) names every client.
      const root = await call(token, "run_gaql", { customer_id: "9990001111", query: "SELECT campaign.name FROM campaign" });
      expect(root.isError).toBe(true);
      expect(root.text).toContain("Clients under it: Beta (2223334444)");
      const sub = await call(token, "keyword_ideas", { customer_id: "9990002222", keywords: ["shoes"] });
      expect(sub.isError).toBe(true);
      expect(sub.text).toContain("Client accounts this login can open: Beta (2223334444)");
      // A manager's own resources (its clients, who has access) run on the manager itself (#80583, #82387).
      const clients = await call(token, "run_gaql", { customer_id: "9990001111", query: "SELECT customer_client.id, customer_client.descriptive_name, customer_client.status FROM customer_client" });
      expect(clients.isError).toBeFalsy();
      expect(clients.text).toContain("Agency East");
      // A FROM inside a quoted value doesn't count: this is still a campaign query on a manager.
      const quoted = await call(token, "run_gaql", { customer_id: "9990001111", query: "SELECT campaign.name FROM campaign WHERE campaign.name = 'x FROM customer_client'" });
      expect(quoted.text).toContain("is a manager account");
    } finally {
      ads.listAccessibleCustomers = realList;
      ads.search = realSearch;
      // Calls that ran on the manager would read as a used account once it's gone from the list.
      db.prepare("DELETE FROM tool_calls WHERE customer_id = '9990001111'").run();
      await call(token, "list_accounts");  // back to the usual one account for the tests after
    }
  });

  it("tells a login holding only a manager with no enabled client how to see why", async () => {
    const realList = ads.listAccessibleCustomers.bind(ads), realSearch = ads.search.bind(ads);
    ads.listAccessibleCustomers = async () => ["9990001111"];
    ads.search = async (cid: string, q: string) => {
      if (!q.includes("FROM customer_client")) return realSearch(cid, q);
      const rows = [{ id: "9990001111", descriptiveName: "Lone Agency", manager: true, level: 0, status: "ENABLED" },
        { id: "2223334444", descriptiveName: "Old client", manager: false, level: 1, status: "CANCELED" }];
      return rows.filter((c) => !q.includes("status = 'ENABLED'") || c.status === "ENABLED").map((c) => ({ customerClient: { ...c, currencyCode: "USD" } }));
    };
    try {
      await call(token, "list_accounts");
      const refused = await call(token, "run_gaql", { customer_id: "9990001111", query: "SELECT campaign.name FROM campaign" });
      expect(refused.text).toContain("can't open any enabled client account under it");
      expect(refused.text).toContain("FROM customer_client or customer_user_access works");
      const all = await call(token, "run_gaql", { customer_id: "9990001111", query: "SELECT customer_client.descriptive_name, customer_client.status FROM customer_client" });
      expect(all.isError).toBeFalsy();
      expect(all.text).toContain("CANCELED");
    } finally {
      ads.listAccessibleCustomers = realList;
      ads.search = realSearch;
      db.prepare("DELETE FROM tool_calls WHERE customer_id = '9990001111'").run();
      await call(token, "list_accounts");
    }
  });

  it("names the account a mistyped id was most likely meant to be", async () => {
    const q = { query: "SELECT campaign.name FROM campaign" };
    for (const typo of ["1112223334", "1112232333"]) {  // one digit off; two neighbours swapped
      const t = await call(token, "run_gaql", { customer_id: typo, ...q });
      expect(t.isError).toBe(true);
      expect(t.text).toContain("close to Acme (1112223333), which it can: most likely a typo");
    }
    const far = await call(token, "run_gaql", { customer_id: "4445556666", ...q });
    expect(far.text).toContain("most likely belongs to a different Google login");
  });

  it("says an account this login used to open is closed, not on another login", async () => {
    const q = { query: "SELECT campaign.name FROM campaign" };
    const uid = (db.prepare("SELECT user_id FROM tool_calls ORDER BY id DESC LIMIT 1").get() as any).user_id;
    db.prepare("INSERT INTO tool_calls (at, user_id, client_id, tool, customer_id, ok, ms, bytes) VALUES (?, ?, 'x', 'run_gaql', '9998887777', 1, 1, 1)")
      .run(Date.UTC(2026, 10, 6) / 1000, uid);
    try {
      const gone = await call(token, "run_gaql", { customer_id: "9998887777", ...q });
      expect(gone.isError).toBe(true);
      expect(gone.text).toContain("worked for");
      expect(gone.text).toContain("until 2026-11-06");
      expect(gone.text).toContain("Use Acme (1112223333) instead");
      expect(gone.text).not.toContain("different Google login");
      // A root Google refuses (a cancelled account is still returned by listAccessibleCustomers): quote its reason.
      const realList = ads.listAccessibleCustomers.bind(ads), realSearch = ads.search.bind(ads);
      ads.listAccessibleCustomers = async () => ["1112223333", "5554443333"];
      ads.search = async (cid: string, qq: string, ...rest: any[]) => {
        if (cid === "5554443333") throw new Error("Google Ads API 403: CUSTOMER_NOT_ENABLED The customer account can't be accessed because it is not yet enabled or has been deactivated.");
        return (realSearch as any)(cid, qq, ...rest);
      };
      try {
        const closed = await call(token, "run_gaql", { customer_id: "5554443333", ...q });
        expect(closed.text).toContain("CUSTOMER_NOT_ENABLED");
        // a brand-new account mid-setup gives the same error, so never "don't call it again"
        expect(closed.text).toContain("until its setup in Google Ads is finished");
        expect(closed.text).toContain("Ask the user whether it is new");
        expect(closed.text).not.toContain("don't call it again");
        expect(closed.text).toContain("Use Acme (1112223333) instead");
      } finally { ads.listAccessibleCustomers = realList; ads.search = realSearch; }
      // 2-Step Verification is an open account an admin locked behind 2SV, not a closed one (#69617, 2026-12-05).
      clearGoogleCache(uid);
      ads.listAccessibleCustomers = async () => ["1112223333", "5554443333"];
      ads.search = async (cid: string, qq: string, ...rest: any[]) => {
        if (cid === "5554443333") throw new Error("Google Ads API 401: TWO_STEP_VERIFICATION_NOT_ENROLLED An account administrator changed this account's authentication settings. To access this Google Ads account, enable 2-Step Verification in your Google account at https://www.google.com/landing/2step.");
        return (realSearch as any)(cid, qq, ...rest);
      };
      try {
        const tsv = await call(token, "run_gaql", { customer_id: "5554443333", ...q });
        expect(tsv.isError).toBe(true);
        expect(tsv.text).toContain("The account is open, not closed");
        expect(tsv.text).toContain("myaccount.google.com/security");
        expect(tsv.text).not.toContain("most likely closed");
        expect(tsv.text).not.toContain("don't call it again");
        const listed = await call(token, "list_accounts");
        const entry = listed.json.unreadable.find((u: any) => u.customerId === "5554443333");
        expect(entry.next_step).toContain("2-Step Verification");
      } finally { ads.listAccessibleCustomers = realList; ads.search = realSearch; clearGoogleCache(uid); }
    } finally {
      db.prepare("DELETE FROM tool_calls WHERE customer_id IN ('9998887777', '5554443333')").run();
    }
  });


  it("says retry, not gone, when Google doesn't answer the account listing", async () => {
    const q = { query: "SELECT campaign.name FROM campaign" };
    const uid = (db.prepare("SELECT user_id FROM tool_calls ORDER BY id DESC LIMIT 1").get() as any).user_id;
    clearGoogleCache(uid);  // the 10-minute account list has expired, so this call has to ask Google
    const realList = ads.listAccessibleCustomers.bind(ads);
    // 2026-11-10: the box's outbound network was down; undici gives up connecting with "fetch failed".
    ads.listAccessibleCustomers = async () => { throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }); };
    try {
      // The user's own account, used minutes ago.
      const down = await call(token, "run_gaql", { customer_id: "1112223333", ...q });
      expect(down.isError).toBe(true);
      expect(down.text).toContain("temporary error");
      expect(down.text).toContain("try the same call again");
      expect(down.text).not.toContain("worked for");
      expect(down.text).not.toContain("different Google login");
    } finally {
      ads.listAccessibleCustomers = realList;
    }
    // The failed listing wasn't cached: the next list is the real one, not the demo fallback.
    const { accounts } = (await call(token, "list_accounts")).json as { accounts: { customerId: string }[] };
    expect(accounts.map((a) => a.customerId)).toContain("1112223333");
  });
  it("lists accounts once across requests, not once per tool call", async () => {
    const real = ads.listAccessibleCustomers.bind(ads);
    let lists = 0;
    ads.listAccessibleCustomers = async () => { lists++; return real(); };
    await call(token, "list_accounts");
    for (let i = 0; i < 3; i++) expect((await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 })).isError).toBe(false);
    ads.listAccessibleCustomers = real;
    expect(lists).toBe(1);
  });

  it("serves 2026-07-28 clients: server/discover, then a tool call bound to the caller", async () => {
    const before = (db.prepare("SELECT COUNT(*) n FROM tool_calls").get() as any).n;
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const modern = (method: string, params: { name?: string; arguments?: object } = {}, auth = token) => fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method,
        ...("name" in params ? { "Mcp-Name": String(params.name) } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: meta } }),
    });
    expect((await modern("server/discover", {}, "bogus")).status).toBe(401);
    const disc = await modern("server/discover");
    const discovered = await disc.json();
    expect(disc.status, JSON.stringify(discovered)).toBe(200);
    expect(discovered.result.supportedVersions).toContain("2026-07-28");
    const res = await modern("tools/call", { name: "account_overview", arguments: { customer_id: "111-222-3333", days: 30 } });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0].text).campaigns.length).toBeGreaterThan(0);
    const row = db.prepare("SELECT * FROM tool_calls ORDER BY id DESC LIMIT 1").get() as any;
    expect((db.prepare("SELECT COUNT(*) n FROM tool_calls").get() as any).n).toBe(before + 1);
    expect(row).toMatchObject({ tool: "account_overview", ok: 1 });
    expect(row.user_id).toBeTruthy();
    expect(row.client_id).toBeTruthy();
  });

  it("proposes without writing, applies, and undoes", async () => {
    const p = await call(token, "propose_changes", { customer_id: "1112223333", changes: [
      { type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "free", match_type: "PHRASE" }] },
      { type: "pause_keyword", ad_group_id: "5", criterion_id: "7" },
    ] });
    expect(p.isError).toBe(false);
    expect(p.json.summary).toContain('"free"');
    expect(ads.mutations.every((m) => m.validateOnly)).toBe(true);
    expect(ads.negatives).toHaveLength(0);

    const a = await call(token, "apply_changes", { proposal_id: p.json.proposal_id });
    expect(a.json.status).toBe("applied");
    expect(ads.negatives.map((n) => n.text)).toEqual(["free"]);
    expect(ads.kwStatus).toBe("PAUSED");

    const again = await call(token, "apply_changes", { proposal_id: p.json.proposal_id });
    expect(again.isError).toBe(false);  // a repeat apply answers with the first one's results and writes nothing
    expect(again.json.status).toBe("applied");
    expect(again.json.note).toContain("Already applied");
    expect(again.json.results).toEqual(a.json.results);
    expect(ads.negatives).toHaveLength(1);

    const u = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(u.json.summary).toContain("Enable keyword");
    expect(u.json.summary).toContain('Remove 1 negative keyword(s) previously added to campaign "Search"');
    await call(token, "apply_changes", { proposal_id: u.json.proposal_id });
    expect(ads.negatives).toHaveLength(0);
    expect(ads.kwStatus).toBe("ENABLED");

    const h = await call(token, "change_history", {});
    expect(h.json.map((x: any) => x.status)).toEqual(["applied", "applied"]);
  });

  it("covers 1 account on Free with unlimited changes, asks to upgrade on a second; undo is never gated", async () => {
    const negative = async (text: string) => {
      const p = await call(token, "propose_changes", { customer_id: "1112223333",
        changes: [{ type: "add_negative_keywords", campaign_id: "10", keywords: [{ text, match_type: "PHRASE" }] }] });
      return p.json.proposal_id as string;
    };
    // The account already in use takes any number of changes.
    for (const t of ["jobs", "login", "how to"]) expect((await call(token, "apply_changes", { proposal_id: await negative(t) })).json.status).toBe("applied");
    const third = (await call(token, "change_history", {})).json[0].proposal_id as string;

    // Two accounts in use (2223334444, five days ago), so another is refused before any Google call, with a personal
    // upgrade link. 9998887777 is one this login can reach: one it can't fails on its own, not on the plan.
    const uid = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
    const realSearch875 = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => q.includes("FROM customer_client")
      ? [...await realSearch875(cid, q), { customerClient: { id: "9998887777", descriptiveName: "Gamma", currencyCode: "USD", manager: false, level: 1 } }]
      : realSearch875(cid, q);
    const switched = db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes) VALUES (?, ?, 'account_overview', '2223334444', 1, 1, 1)")
      .run(Math.floor(Date.now() / 1000) - 5 * 86400, uid).lastInsertRowid;
    try {
    // A locked account's first account_overview is a read-only preview (Forum & Lex, 2026-11-17): it takes nothing.
    const look = await call(token, "account_overview", { customer_id: "999-888-7777", days: 30 });
    expect(look.json.preview).toContain("the plan's accounts are taken (1112223333)");
    expect(look.json.campaigns).toBeDefined();
    expect(db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND customer_id = '9998887777'").get(uid)).toEqual({ n: 0 });
    // The next is the stop.
    const blocked = await call(token, "account_overview", { customer_id: "999-888-7777", days: 30 });
    // A notice, not an error (plans.ts SwitchNotice): errors count against the directories' reliability metrics.
    expect(blocked.isError).toBeFalsy();
    expect(blocked.text).toContain("Plan limit:");
    expect(blocked.text).toContain("2 Google Ads accounts in the last 30 days (1112223333, 2223334444)");
    expect(blocked.text).toContain("1 at a time (active: 1112223333), with no switching between them");
    // Tagged as handed out by a tool, for the paywall funnel (billing.ts track).
    const link = blocked.text.match(/https?:\/\/\S+\/upgrade\?t=[\w.-]+&src=tool/)![0];
    // The refusal is structured: facts as fields, no instructions to the assistant.
    const limit = JSON.parse(blocked.text);
    expect(limit).toMatchObject({ stop: "plan_limit", plan: "free", accounts_in_use: ["1112223333", "2223334444"], active_accounts: ["1112223333"], accounts_included: 1,
      refused_account: "9998887777", upgrade: { plan: "pro", accounts_included: 5 } });
    expect(limit.upgrade.upgrade_url).toBe(link);
    expect(blocked.text).not.toMatch(/word for word|Show the user/i);
    // change_history takes any account and is never gated, but it doesn't take one for the plan: it used to make the refused
    // account the active one, a switch around the gate (duosco, 2026-12-07).
    expect((await call(token, "change_history", { customer_id: "999-888-7777" })).isError).toBeFalsy();
    const still = await call(token, "account_overview", { customer_id: "999-888-7777", days: 30 });
    expect(still.text).toContain("1 at a time (active: 1112223333), with no switching between them");
    expect((await call(token, "account_overview", { customer_id: "1112223333", days: 30 })).text).not.toContain("Plan limit:");

    // ChatGPT connections (known by their chatgpt.com redirect) get the same limit with no plan pitch or checkout link:
    // its plugin guidelines bar promoting upgrades. The one link is /plans, which its guidelines allow (facts only).
    const clientId = (db.prepare("SELECT client_id FROM tool_calls WHERE client_id IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { client_id: string }).client_id;
    const info = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(clientId) as { info: string }).info;
    db.prepare("UPDATE clients SET info = ? WHERE client_id = ?")
      .run(JSON.stringify({ ...JSON.parse(info), redirect_uris: ["https://chatgpt.com/connector/oauth/abc"] }), clientId);
    const gpt = await call(token, "account_overview", { customer_id: "999-888-7777", days: 30 });
    expect(gpt.text).toContain("Plan limit:");
    expect(gpt.text).toContain("More accounts at a time need a different plan.");
    // A personal /plans link, so a view counts in the paywall funnel; its token is random, so leave it out of the word checks.
    const plansLink = /http:\/\/localhost:\d+\/plans\?t=[\w.-]+/g;
    expect(gpt.text.replace(plansLink, "")).not.toMatch(/upgrade|\bPro\b|\$|pricing/i);
    expect(gpt.json?.plans_page ?? JSON.parse(gpt.text.slice(gpt.text.indexOf("\n") + 1)).plans_page).toMatch(new RegExp(`^${base}/plans\\?t=`));
    const gptPlan = await call(token, "billing", {});
    expect(gptPlan.json).toMatchObject({ plan: "free", accounts_included: 1, plans_page: expect.stringMatching(new RegExp(`^${base}/plans\\?t=`)) });
    expect(JSON.stringify(gptPlan.json).replace(plansLink, "")).not.toMatch(/upgrade|\bPro\b|\$|account_page|https?:/i);
    await fetch(gptPlan.json.plans_page);
    expect(db.prepare("SELECT count(*) n FROM plan_events WHERE user_id = ? AND kind = 'plans_view'").get(uid)).toEqual({ n: 1 });
    // The change_limit email's copy of the link carries src=email (unsigned label); an unknown label records nothing.
    await fetch(`${gptPlan.json.plans_page}&src=email`);
    await fetch(`${gptPlan.json.plans_page}&src=bogus`);
    expect(db.prepare("SELECT src FROM plan_events WHERE user_id = ? AND kind = 'plans_view' ORDER BY rowid").all(uid))
      .toEqual([{ src: null }, { src: "email" }, { src: null }]);
    // The page it links to describes plans and starts nothing: no upgrade buttons, no checkout links.
    const plansHtml = await (await fetch(`${base}/plans`)).text();
    expect(plansHtml).toContain("<h2>Pro · $15/month</h2>");
    expect(plansHtml).not.toMatch(/upgrade=|\/checkout|Upgrade to/i);
    expect(plansHtml).toContain("Pro includes 2 logins and Agency 5");
    expect(gptPlan.json).not.toHaveProperty("teams");  // on ChatGPT only the page says it
    const list = await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
    const billingTool = (await list.json()).result.tools.find((t: { name: string }) => t.name === "billing");
    expect(billingTool.description).not.toMatch(/upgrade|\bPro\b/i);
    db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, clientId);
    // A refused call doesn't count as use, and the demo never counts.
    expect((await call(token, "account_overview", { customer_id: "0000000001", days: 30 })).isError).toBe(false);

    // Undo still works.
    const u = await call(token, "undo_changes", { proposal_id: third });
    expect((await call(token, "apply_changes", { proposal_id: u.json.proposal_id })).json.status).toBe("applied");

    const plan = await call(token, "billing", {});
    expect(plan.json).toMatchObject({ plan: "free", accounts_in_use: ["1112223333", "2223334444"], accounts_included: 1, window_days: 30 });
    expect(plan.json.upgrade_url).toContain("/upgrade?t=");
    expect(plan.json.teams).toContain("Pro includes 2 logins");

    // A tampered link is refused; the real one goes to Stripe Checkout as a subscription for this user.
    expect((await fetch(link.replace(/.(?=&src=)/, (c) => (c === "A" ? "B" : "A")), { redirect: "manual" })).status).toBe(400);
    const go = await fetch(link, { redirect: "manual" });
    expect(go.status).toBe(303);
    expect(go.headers.get("location")).toContain("checkout.stripe.com");
    const form = stripe.checkouts.at(-1)!;
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("customer_email")).toBe("owner@example.com");

    // Paid, but closed the tab before /upgraded: the gate asks Stripe first, so the very next call gets through.
    expect(db.prepare("SELECT plan FROM users WHERE email = 'owner@example.com'").get()).toEqual({ plan: "free" });
    const paidNoTab = await call(token, "account_overview", { customer_id: "999-888-7777", days: 30 });
    expect(paidNoTab.text).not.toContain("Plan limit:");  // past the gate
    expect(db.prepare("SELECT plan FROM users WHERE email = 'owner@example.com'").get()).toEqual({ plan: "pro" });
    } finally { ads.search = realSearch875; }
    db.prepare("DELETE FROM tool_calls WHERE id = ?").run(switched);
    db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id = '9998887777'").run(uid);

    // /upgraded is still fine afterwards (settling is idempotent).
    const done = await fetch(`${base}/upgraded?session_id=cs_test_1`);
    expect(done.status).toBe(200);
    const doneHtml = await done.text();
    expect(doneHtml).toContain("on Camberstack Pro");
    expect(doneHtml).toContain('href="/account"');
    expect(doneHtml).toContain("up to 5 Google Ads accounts");

    const pro = await call(token, "billing", {});
    expect(pro.json.plan).toBe("pro");
    expect(pro.json.team).toMatchObject({ role: "owner", logins_included: 2, logins_in_use: 1 });
    const portal = await fetch(pro.json.manage_billing, { redirect: "manual" });
    expect(portal.headers.get("location")).toContain("billing.stripe.com");
    expect(stripe.portalReturn).toBe(`${base}/account`);

    // Cancelled at period end: the hourly sweep drops the plan back to free.
    stripe.subStatus = "canceled";
    await billing.sweep();
    expect((await call(token, "billing", {})).json.plan).toBe("free");
    // Reloading the old /upgraded link doesn't bring Pro back.
    expect((await fetch(`${base}/upgraded?session_id=cs_test_1`)).status).toBe(400);
    expect((await call(token, "billing", {})).json.plan).toBe("free");
    // A completed checkout for a cancelled subscription never makes anyone Pro again, sweep after sweep.
    db.prepare("UPDATE users SET stripe_sub = NULL").run();
    await billing.sweep();
    expect((await call(token, "billing", {})).json.plan).toBe("free");
    // Not re-linked at all (the old sweep re-linked, then downgraded in the same pass: right result, wrong path).
    expect(db.prepare("SELECT count(*) n FROM users WHERE stripe_sub IS NOT NULL").get()).toEqual({ n: 0 });

    // One subscription Stripe has lost and one it fails to answer for: neither stops the sweep. The lost one ends Pro;
    // the failed one keeps Pro until Stripe answers.
    const add = db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at, stripe_sub) VALUES (?, ?, ?, 'pro', 0, ?)");
    add.run("u_flaky", "sub-flaky", "flaky@example.com", "sub_flaky");
    add.run("u_gone", "sub-gone", "gone@example.com", "sub_gone");
    await billing.sweep();
    const plans = db.prepare("SELECT id, plan FROM users WHERE id IN ('u_flaky', 'u_gone') ORDER BY id").all();
    expect(plans).toEqual([{ id: "u_flaky", plan: "pro" }, { id: "u_gone", plan: "free" }]);
    db.prepare("DELETE FROM users WHERE id IN ('u_flaky', 'u_gone')").run();
  });

  it("refuses to apply a proposal that doesn't exist or isn't the user's", async () => {
    const r = await call(token, "apply_changes", { proposal_id: "p_nope" });
    expect(r.isError).toBe(true);
  });

  it("applies a proposal once when the client sends apply twice at the same time", async () => {
    const p = await call(token, "propose_changes", { customer_id: "1112223333", changes: [
      { type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "twice", match_type: "PHRASE" }] }] });
    const writes = () => ads.mutations.filter((m) => !m.validateOnly).length;
    const before = writes();
    // A slow Google, so the second call arrives while the first is still re-reading the account.
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => { await new Promise((r) => setTimeout(r, 50)); return realSearch(cid, q); };
    const [a, b] = await Promise.all([1, 2].map(() => call(token, "apply_changes", { proposal_id: p.json.proposal_id })))
      .finally(() => { ads.search = realSearch; });
    expect([a, b].filter((r) => !r.isError).map((r) => r.json.status)).toEqual(["applied"]);
    expect([a, b].find((r) => r.isError)!.text).toMatch(/already (being )?applied/);
    expect(writes()).toBe(before + 1);
    expect(ads.negatives.filter((n) => n.text === "twice")).toHaveLength(1);
    // The undo still knows what to remove: the losing call didn't overwrite the result.
    const u = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(u.json.summary).toContain("Remove 1 negative keyword(s)");
    await call(token, "apply_changes", { proposal_id: u.json.proposal_id });
    expect(ads.negatives.filter((n) => n.text === "twice")).toHaveLength(0);
  });

  it("applies all of a proposal or none of it", async () => {
    const writes = () => ads.mutations.filter((m) => !m.validateOnly).length;
    const propose = async (text: string) => (await call(token, "propose_changes", { customer_id: "1112223333", changes: [
      { type: "pause_keyword", ad_group_id: "5", criterion_id: "7" },
      { type: "add_negative_keywords", campaign_id: "10", keywords: [{ text, match_type: "PHRASE" }] }] })).json.proposal_id as string;

    // Google would refuse the second change: checked before writing, so the first isn't written either.
    const p1 = await propose("refused-at-check");
    ads.failOn = { text: "refused-at-check" };
    const before = writes();
    const a1 = (await call(token, "apply_changes", { proposal_id: p1 })).json;
    ads.failOn = undefined;
    expect(a1).toMatchObject({ status: "failed", note: "Nothing was changed." });
    expect(a1.results[1].error).toContain("refused-at-check");
    expect(a1.results[0].error).toContain("another change in this proposal would fail");
    expect(writes()).toBe(before);
    expect(ads.kwStatus).toBe("ENABLED");

    // It passes the check but the write fails: the pause before it is rolled back.
    const p2 = await propose("refused-at-write");
    ads.failOn = { text: "refused-at-write", writesOnly: true };
    const a2 = (await call(token, "apply_changes", { proposal_id: p2 })).json;
    ads.failOn = undefined;
    expect(a2.status).toBe("failed");
    expect(a2.note).toContain("rolled back");
    expect(a2.results.map((r: any) => r.error)).toEqual(["rolled back", expect.stringContaining("refused-at-write")]);
    expect(ads.kwStatus).toBe("ENABLED");
    expect(ads.negatives.some((n) => n.text === "refused-at-write")).toBe(false);
    expect((await call(token, "undo_changes", { proposal_id: p2 })).text).toContain("Only applied proposals");
  });

  it("retakes an apply a dead server left behind, unless re-running could duplicate an ad", async () => {
    const neg = (await call(token, "propose_changes", { customer_id: "1112223333", changes: [
      { type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "interrupted", match_type: "PHRASE" }] }] })).json.proposal_id;
    const ad = (await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ type: "add_responsive_search_ad", ad_group_id: "5",
      ad: { headlines: ["One", "Two", "Three"], descriptions: ["First line.", "Second line."], final_url: "https://example.com/" } }] }));
    if (ad.isError) throw new Error(ad.text);
    const claim = db.prepare("UPDATE proposals SET applied_at = ? WHERE id = ?");
    const t = Math.floor(Date.now() / 1000);
    claim.run(t - 60, neg);
    expect((await call(token, "apply_changes", { proposal_id: neg })).text).toContain("already being applied");
    claim.run(t - 11 * 60, neg);
    expect((await call(token, "apply_changes", { proposal_id: neg })).json.status).toBe("applied");
    claim.run(t - 11 * 60, ad.json.proposal_id);
    expect((await call(token, "apply_changes", { proposal_id: ad.json.proposal_id })).text).toContain("interrupted while applying");
    await call(token, "apply_changes", { proposal_id: (await call(token, "undo_changes", { proposal_id: neg })).json.proposal_id });
  });

  it("adds Google Analytics to a connection through a personal link, for the same Google account only", async () => {
    // Not granted: the demo property, and a personal link to add Analytics.
    const before = (await call(token, "analytics_properties")).json;
    expect(before.properties[0].property_id).toBe("000000001");
    expect(before.not_granted).toContain("isn't part of this Google connection");
    const link: string = before.grant_url;
    expect(link).toContain("/connect/analytics?t=");
    expect(lastOffered()).toBe("analytics");
    events.length = 0;
    expect((await fetch(link.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { redirect: "manual" })).status).toBe(400);

    const start = async () => {
      const go = await fetch(link, { redirect: "manual" });
      const g = new URL(go.headers.get("location")!);
      return { g, state: g.searchParams.get("state")!, cookie: go.headers.get("set-cookie")!.split(";")[0]! };
    };
    const back = (s: { state: string }, cookie?: string) =>
      fetch(`${base}/oauth/google/callback?code=gcode&state=${s.state}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
    const first = await start();
    // Only Analytics is asked for, added to what was granted before, for the account already connected.
    expect(first.g.searchParams.get("scope")).toBe("openid email https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/analytics.edit");
    expect(first.g.searchParams.get("include_granted_scopes")).toBe("true");
    expect(first.g.searchParams.get("login_hint")).toBe("owner@example.com");

    googleGrant.scope += " https://www.googleapis.com/auth/analytics.readonly";
    googleGrant.refresh = "g-refresh-with-analytics";
    try {
      // From another browser (no cookie): refused, nothing stored.
      expect((await back(first)).status).toBe(400);
      // A different Google account: refused.
      const other = await start();
      googleUser.sub = "someone-else";
      const wrong = await back(other, other.cookie);
      googleUser.sub = "google-sub-1";
      expect(wrong.status).toBe(400);
      expect(await wrong.text()).toContain("different Google account");
      expect((await call(token, "analytics_properties")).json.not_granted).toBeTruthy();

      const ok = await start();
      const done = await back(ok, ok.cookie);
      expect(done.status).toBe(200);
      expect(await done.text()).toContain("Google Analytics is now part of your Camberstack connection");
      // Every valid link followed is an open (the bad-signature one isn't); only the one that landed is an add.
      expect(grantEvents()).toEqual([["grant_opened", "analytics"], ["grant_opened", "analytics"], ["grant_opened", "analytics"], ["grant_added", "analytics"]]);
      const listed = (await call(token, "analytics_properties")).json;
      expect(listed.properties).toEqual([{ property_id: "321", name: "Example", account: "Example Inc", account_id: "77" }]);
      // The demo is named beside real properties, so an AI asked about it doesn't conclude it's missing.
      expect(listed.demo_property).toMatchObject({ property_id: "000000001", name: "DEMO: Northwind Plumbing (sample data)" });
    } finally {
      googleGrant.scope = googleGrant.scope.replace(" https://www.googleapis.com/auth/analytics.readonly", "");
      googleGrant.refresh = "g-refresh";
    }
  });

  it("proposes, applies and undoes Google Analytics setup changes, all or nothing", async () => {
    // Runs after the grant above, so this connection has Google Analytics.
    const p = await call(token, "propose_analytics_changes", { changes: [
      { type: "mark_key_event", property_id: "321", event_name: "generate_lead", counting: "ONCE_PER_SESSION" },
      { type: "link_google_ads", property_id: "321", customer_id: "111-222-3333" }] });
    if (p.isError) throw new Error(p.text);
    expect(p.json.summary).toContain('Mark "generate_lead" as a key event in GA4 property "Example" (counted once per session)');
    expect(p.json.summary).toContain("import it there once this is applied (the import_ga4_key_event change");
    expect(p.json.summary).toContain('Link GA4 property "Example" to Google Ads account 111-222-3333');
    expect(ga.keyEvents).toHaveLength(0);  // proposing writes nothing

    expect((await call(token, "apply_changes", { proposal_id: p.json.proposal_id })).json.status).toBe("applied");
    expect(ga.keyEvents.map((k) => [k.eventName, k.countingMethod])).toEqual([["generate_lead", "ONCE_PER_SESSION"]]);
    expect(ga.links.map((l) => l.customerId)).toEqual(["1112223333"]);
    const again = await call(token, "propose_analytics_changes", { changes: [{ type: "mark_key_event", property_id: "321", event_name: "generate_lead" }] });
    expect(again.text).toContain("already in place");

    const setup = (await call(token, "analytics_setup", { property_id: "321" }));
    expect(setup.isError).toBe(true);  // the fake has no data streams; analytics_setup itself is covered in ga4.test.ts

    const u = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(u.json.summary).toContain('Unlink GA4 property "Example" from Google Ads account 111-222-3333');
    expect(u.json.summary).toContain('Stop counting "generate_lead" as a key event');
    expect((await call(token, "apply_changes", { proposal_id: u.json.proposal_id })).json.status).toBe("applied");
    expect([ga.keyEvents.length, ga.links.length]).toEqual([0, 0]);

    // An Ads account this login can't reach is refused when proposing, since GA4 has no dry run.
    const unreachable = await call(token, "propose_analytics_changes", { changes: [{ type: "link_google_ads", property_id: "321", customer_id: "123-456-7890" }] });
    expect(unreachable.text).toContain("isn't one this login can reach");

    // The link fails at write: the key event marked before it is rolled back.
    const p2 = await call(token, "propose_analytics_changes", { changes: [
      { type: "mark_key_event", property_id: "321", event_name: "sign_up" },
      { type: "link_google_ads", property_id: "321", customer_id: "111-222-3333" }] });
    ga.failOn = "googleAdsLinks";
    const a2 = (await call(token, "apply_changes", { proposal_id: p2.json.proposal_id })).json;
    ga.failOn = "";
    expect(a2.status).toBe("failed");
    expect(a2.results.map((r: any) => r.error)).toEqual(["rolled back", expect.stringContaining("refused googleAdsLinks")]);
    expect(ga.keyEvents).toHaveLength(0);

    // A brief outage on a delete is retried; on a create it isn't (Google may have made it), so that apply fails cleanly.
    const p3 = await call(token, "propose_analytics_changes", { changes: [{ type: "mark_key_event", property_id: "321", event_name: "purchase" }] });
    ga.flaky = { method: "POST", times: 1 };
    expect((await call(token, "apply_changes", { proposal_id: p3.json.proposal_id })).json.status).toBe("failed");
    const p4 = await call(token, "propose_analytics_changes", { changes: [{ type: "mark_key_event", property_id: "321", event_name: "purchase" }] });
    await call(token, "apply_changes", { proposal_id: p4.json.proposal_id });
    const u4 = await call(token, "undo_changes", { proposal_id: p4.json.proposal_id });
    ga.flaky = { method: "DELETE", times: 1 };
    expect((await call(token, "apply_changes", { proposal_id: u4.json.proposal_id })).json.status).toBe("applied");
    expect(ga.keyEvents).toHaveLength(0);

    // A built-in key event (purchase) can't be deleted: refused when proposing, not by a rollback at apply.
    ga.keyEvents.push({ name: "properties/321/keyEvents/9", eventName: "purchase", countingMethod: "ONCE_PER_EVENT" });
    const builtIn = await call(token, "propose_analytics_changes", { changes: [
      { type: "mark_key_event", property_id: "321", event_name: "sign_up" },
      { type: "unmark_key_event", property_id: "321", event_name: "purchase" }] });
    expect(builtIn.isError).toBe(true);
    expect(builtIn.text).toContain("built-in key event");
    ga.keyEvents = [];

    const h = (await call(token, "change_history", { customer_id: "ga4" })).json;
    expect(h[0].customer_id).toBe("ga4");
    // History for a non-Ads target never takes a Google Ads account for the plan.
    for (const t of ["search_console", "gtm"]) await call(token, "change_history", { customer_id: t });
    expect(JSON.stringify((await call(token, "billing")).json.accounts_in_use)).not.toMatch(/ga4|search_console|gtm/);
  });

  it("gives ChatGPT one propose tool per operation, with the same proposals, apply and undo", async () => {
    // ChatGPT's plugin guidelines: each model-callable operation is its own tool, not one picked by a `type` field.
    const clientId = (db.prepare("SELECT client_id FROM tool_calls WHERE client_id IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { client_id: string }).client_id;
    const info = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(clientId) as { info: string }).info;
    db.prepare("UPDATE clients SET info = ? WHERE client_id = ?")
      .run(JSON.stringify({ ...JSON.parse(info), redirect_uris: ["https://chatgpt.com/connector/oauth/abc"] }), clientId);
    try {
      const listed = await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
      const tools = (await listed.json()).result.tools as { name: string; description: string; inputSchema: { properties: Record<string, unknown> }; annotations: Record<string, unknown> }[];
      const names = tools.map((t) => t.name);
      // Merchant Center (2026-10-28): its tools and one propose tool per Merchant Center operation add 19K; +2K with main through 0.20.0 (2026-10-29); +7K for the propose_delete_ tools (2026-10-30).
      // Search Console changes (2026-10-31): +3K for its four propose tools; +1K for send_feedback.
      // landing_page_speed (2026-11-04): +0.9K. Tag Manager (gtm branch, 2026-11-05): +9.3K, two reads and eight propose tools;
      // +1.1K for propose_create_container and propose_delete_container. apply_changes' proposal_ids, keyword text without quotes (2026-11-12): +0.8K.
      // change_results (2026-11-12): +1.2K. propose_register_custom_dimension (2026-11-16): +1.3K; propose_register_custom_metric: +1.5K; propose_set_custom_metric_unit: +1.1K; propose_archive_custom_dimension / _metric: +2.2K.
      expectToolBudget(tools, { total: 177_800, perTool: 6_000 });  // +150 set_ad_schedule minutes, +1K (0.51.0) accounts_health, +250 merchant_report: required fields of the price and best-sellers views, +0.5K (0.48.1) place names, conversions by action, +1.35K (0.48.0) performance_trend, +1.25K (0.46.0) search_console_site_audit, +5.3K (0.45.0) the five read tools, +200 (0.40.0) keyword `months`, +300 (0.41.0) `site`, `by_location`, +1.35K (0.43.0) propose_set_product_group_bid, +0.9K (0.44.0) local_services_report + account_overview's checks
      expect(names).not.toContain("propose_changes");
      expect(names).not.toContain("propose_tag_manager_changes");
      expect(names).not.toContain("propose_analytics_changes");
      expect(names).not.toContain("undo_changes");
      // ChatGPT's review flagged switch_account's name as inconsistent with what it does (2026-11-11): it only takes the user's pick.
      expect(names).not.toContain("switch_account");
      const choose = tools.find((t) => t.name === "choose_account")!;
      expect(choose.description).not.toMatch(/switch/i);
      for (const n of ["propose_pause_campaign", "propose_create_performance_max_campaign", "propose_set_conversion_counting",
        "propose_link_google_ads", "propose_create_ga4_property", "propose_undo", "apply_changes"]) expect(names).toContain(n);
      expect(names.filter((n) => n.startsWith("propose_"))).toHaveLength(PUBLIC_CHANGES.length + MERCHANT_LINK_CHANGES.length + PUBLIC_GA_CHANGES.length + PUBLIC_SC_CHANGES.length + PUBLIC_MC_CHANGES.length + PUBLIC_GTM_CHANGES.length + 1);
      for (const t of tools) expect(t.description, t.name).not.toContain("switch_account");
      for (const t of tools.filter((t) => t.name.startsWith("propose_"))) {
        expect(t.description, t.name).not.toMatch(/undefined|propose_changes|undo_changes/);
        expect(t.inputSchema.properties, t.name).not.toHaveProperty("type");
        expect(t.annotations, t.name).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
      }
      // The Ads account a GA4 link names isn't logged as Google Ads use: it is ads_customer_id, not customer_id.
      expect(tools.find((t) => t.name === "propose_link_google_ads")!.inputSchema.properties).toHaveProperty("ads_customer_id");

      const p = await call(token, "propose_pause_keyword", { customer_id: "111-222-3333", ad_group_id: "5", criterion_id: "7" });
      if (p.isError) throw new Error(p.text);
      expect(p.json.summary).toContain("Pause keyword");
      const a = await call(token, "apply_changes", { proposal_id: p.json.proposal_id });
      expect(a.json.status).toBe("applied");
      expect(a.json.undo).toContain("call propose_undo with proposal_id");
      expect(ads.kwStatus).toBe("PAUSED");
      const u = await call(token, "propose_undo", { proposal_id: p.json.proposal_id });
      expect((await call(token, "apply_changes", { proposal_id: u.json.proposal_id })).json.status).toBe("applied");
      expect(ads.kwStatus).toBe("ENABLED");

      const before = (db.prepare("SELECT count(*) n FROM tool_calls WHERE customer_id = '1112223333'").get() as { n: number }).n;
      const g = await call(token, "propose_link_google_ads", { property_id: "321", ads_customer_id: "111-222-3333" });
      if (g.isError) throw new Error(g.text);
      expect(g.json.summary).toContain('Link GA4 property "Example" to Google Ads account 111-222-3333');
      expect((db.prepare("SELECT count(*) n FROM tool_calls WHERE customer_id = '1112223333'").get() as { n: number }).n).toBe(before);
      await call(token, "discard_proposal", { proposal_id: g.json.proposal_id });
    } finally {
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, clientId);
    }
  });

  it("undoes a change only once", async () => {
    const p = await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ type: "pause_campaign", campaign_id: "10" }] });
    await call(token, "apply_changes", { proposal_id: p.json.proposal_id });
    // Two undo proposals made before either is applied: the second can't run once the first has.
    const u1 = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    const u2 = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    expect((await call(token, "apply_changes", { proposal_id: u1.json.proposal_id })).json.status).toBe("applied");
    const again = await call(token, "apply_changes", { proposal_id: u2.json.proposal_id });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("already been undone");
    const third = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(third.isError).toBe(true);
    expect(third.text).toContain("already been undone");
    expect(ads.campaignStatus).toBe("ENABLED");
  });

  it("takes place names in a change's location_ids, stores ids, names them in the summary", async () => {
    const p = await call(token, "propose_changes", { customer_id: "0000000001", changes: [
      { type: "add_campaign_targeting", campaign_id: "2003", location_ids: ["United Kingdom", "AT", "Chicago", "2124"] },
    ] });
    if (p.isError) throw new Error(p.text);
    expect(p.json.summary).toMatch(/United Kingdom/);
    expect(p.json.summary).toMatch(/Chicago/);
    const stored = JSON.parse((db.prepare("SELECT changes FROM proposals WHERE id = ?").get(p.json.proposal_id) as { changes: string }).changes);
    expect(stored[0].location_ids.every((x: string) => /^\d+$/.test(x))).toBe(true);
    expect(stored[0].location_ids).toEqual(expect.arrayContaining(["2826", "2040", "2124"]));
    await call(token, "discard_proposal", { proposal_id: p.json.proposal_id });
    const world = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "add_campaign_targeting", campaign_id: "2003", location_ids: ["worldwide"] }] });
    expect(world.text).toMatch(/already shows everywhere.*Nothing was proposed/);
    const none = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "add_campaign_targeting", campaign_id: "2003", location_ids: ["Zzyzxland"] }] });
    expect(none.text).toMatch(/no location named "Zzyzxland".*Nothing was proposed/);
    expect(none.text).not.toMatch(/Keyword Planner/);
  });

  it("keeps the demo's statuses through bid, suffix and location-mode changes", async () => {
    const p = await call(token, "propose_changes", { customer_id: "0000000001", changes: [
      { type: "set_keyword_bid", ad_group_id: "3005", criterion_id: "4009", max_cpc: 3.5 },
      { type: "set_ad_group_bid", ad_group_id: "3005", max_cpc: 2.5 },
      { type: "set_url_suffix", campaign_id: "2003", suffix: "utm_source=google" },
      { type: "set_location_mode", campaign_id: "2003", presence_only: true },
      { type: "add_campaign_targeting", campaign_id: "2003", location_ids: ["2826"] },
    ] });
    if (p.isError) throw new Error(p.text);
    const a = (await call(token, "apply_changes", { proposal_id: p.json.proposal_id })).json;
    expect(a.status).toBe("applied");
    const q = (query: string) => call(token, "run_gaql", { customer_id: "0000000001", query });
    const camp = (await q("SELECT campaign.status FROM campaign WHERE campaign.id = 2003")).json.rows[0].campaign;
    const ag = (await q("SELECT ad_group.status FROM ad_group WHERE ad_group.id = 3005")).json.rows[0].adGroup;
    const kw = (await q("SELECT ad_group_criterion.status FROM ad_group_criterion WHERE ad_group_criterion.criterion_id = 4009")).json.rows[0].adGroupCriterion;
    expect([camp.status, ag.status, kw.status]).toEqual(["ENABLED", "ENABLED", "ENABLED"]);
    const bids = async () => (await q("SELECT ad_group.cpc_bid_micros, ad_group_criterion.cpc_bid_micros FROM ad_group_criterion WHERE ad_group_criterion.criterion_id = 4009")).json.rows[0];
    expect(await bids()).toMatchObject({ adGroup: { cpcBidMicros: "2500000" }, adGroupCriterion: { cpcBidMicros: "3500000" } });
    const u = await call(token, "undo_changes", { proposal_id: p.json.proposal_id });
    if (u.isError) throw new Error(u.text);
    expect((await call(token, "apply_changes", { proposal_id: u.json.proposal_id })).json.status).toBe("applied");
    const back = await bids();
    expect(back.adGroup.cpcBidMicros).toBe("2000000");
    expect(back.adGroupCriterion.cpcBidMicros).toBeUndefined();
  });

  it("heals demo state saved with a status wiped by an old bid change", async () => {
    const row = db.prepare("SELECT user_id, state FROM demo_state LIMIT 1").get() as { user_id: string; state: string };
    const s = JSON.parse(row.state);
    delete s.campaignStatus["2002"];
    db.prepare("UPDATE demo_state SET state = ? WHERE user_id = ?").run(JSON.stringify(s), row.user_id);
    const r = (await call(token, "run_gaql", { customer_id: "0000000001", query: "SELECT campaign.status FROM campaign WHERE campaign.id = 2002" })).json;
    expect(r.rows[0].campaign.status).toBe("ENABLED");
  });

  it("lets no more new accounts through than the plan allows when the AI calls them in parallel", async () => {
    const uid = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
    const saved = db.prepare("SELECT * FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").all(uid);
    db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
    const realSearch = ads.search.bind(ads);
    // All three reachable: an account the login can't open isn't counted at all (the next test).
    ads.search = async (cid: string, q: string) => {
      await new Promise((r) => setTimeout(r, 50));
      return q.includes("FROM customer_client") ? [...await realSearch(cid, q),
        ...["9998887777", "8887776666"].map((id) => ({ customerClient: { id, descriptiveName: id, currencyCode: "USD", manager: false, level: 1 } }))]
        : realSearch(cid, q);
    };
    try {
      // Free takes one account; the switch needs the user's say-so, so of three new accounts at once one gets through.
      const all = await Promise.all(["111-222-3333", "999-888-7777", "888-777-6666"].map((c) => call(token, "switch_account", { customer_id: c })));
      expect(all.filter((r) => !/Plan limit:|Account switch:/.test(r.text))).toHaveLength(1);
    } finally {
      ads.search = realSearch;
      // The stops are notices, logged with no account: remove them too, or their ids collide with a saved row's.
      db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND (customer_id IS NOT NULL OR error LIKE 'Plan limit:%' OR error LIKE 'Account switch:%')").run(uid);
      const put = db.prepare("INSERT INTO tool_calls (id, at, user_id, client_id, tool, customer_id, ok, error, ms, bytes) VALUES (@id, @at, @user_id, @client_id, @tool, @customer_id, @ok, @error, @ms, @bytes)");
      for (const r of saved) put.run(r);
    }
  });

  it("counts no unreachable account as in use while its call runs", async () => {
    const uid = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
    const saved = db.prepare("SELECT * FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").all(uid);
    const kept = db.prepare("SELECT id FROM tool_calls WHERE customer_id IS NULL").pluck().all() as number[];
    db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => { await new Promise((r) => setTimeout(r, 50)); return realSearch(cid, q); };
    try {
      await call(token, "switch_account", { customer_id: "111-222-3333" });
      // The login's one account plus two ids it can't open, at once (prod, 2026-11-05): the unreachable ones fail on their
      // own, and none of the three meets the plan gate.
      const all = await Promise.all(["111-222-3333", "222-333-4444", "333-444-5555"].map((c) =>
        call(token, "run_gaql", { customer_id: c, query: "SELECT customer.id FROM customer" })));
      expect(all.map((r) => r.text).filter((t) => /Plan limit:|Account switch:/.test(t))).toEqual([]);
      expect(all[0].isError).toBe(false);
    } finally {
      ads.search = realSearch;
      // Everything this test logged, with or without an account (ids are reused after the delete above).
      db.prepare(`DELETE FROM tool_calls WHERE customer_id IS NOT NULL AND user_id = ? OR customer_id IS NULL AND id NOT IN (${kept.join(",") || "0"})`).run(uid);
      const put = db.prepare("INSERT INTO tool_calls (id, at, user_id, client_id, tool, customer_id, ok, error, ms, bytes) VALUES (@id, @at, @user_id, @client_id, @tool, @customer_id, @ok, @error, @ms, @bytes)");
      for (const r of saved) put.run(r);
    }
  });

  it("has no account switch: a full plan refuses another account, and asks which to keep after a paid plan ends", async () => {
    const uid = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
    // An account this login can't reach: switch_account takes nothing, and a read fails on Google, not on the plan.
    const unreachable = await call(token, "switch_account", { customer_id: "222-333-4444" });
    expect(unreachable.isError).toBe(true);
    expect(unreachable.text).toContain("Nothing was taken");
    expect((await call(token, "account_overview", { customer_id: "222-333-4444", days: 30 })).text).not.toContain("Plan limit:");
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => q.includes("FROM customer_client")
      ? [...await realSearch(cid, q), { customerClient: { id: "2223334444", descriptiveName: "Beta", currencyCode: "USD", manager: false, level: 1 } }]
      : realSearch(cid, q);
    try {
      // One account in use on Free: a reachable second one is refused, by a read or by switch_account alike, after
      // account_overview's one preview of it. A refusal before the preview points to it.
      const offered = await call(token, "run_gaql", { customer_id: "222-333-4444", query: "SELECT campaign.id FROM campaign" });
      expect(offered.json.read_only_preview).toContain("account_overview on 2223334444 works once");
      expect((await call(token, "list_accounts")).json.plan.read_only_preview).toContain("once per account every 30 days");
      expect((await call(token, "account_overview", { customer_id: "222-333-4444", days: 30 })).json.preview).toContain("isn't one of the plan's");
      for (const r of [await call(token, "account_overview", { customer_id: "222-333-4444", days: 30 }), await call(token, "switch_account", { customer_id: "222-333-4444" })]) {
        expect(r.isError).toBeFalsy();
        expect(r.text).toContain("Plan limit:");
        expect(r.text).not.toContain("Account switch:");
        expect(JSON.parse(r.text)).toMatchObject({ stop: "plan_limit", active_accounts: ["1112223333"], refused_account: "2223334444", upgrade: { plan: "pro" } });
        expect(JSON.parse(r.text).read_only_preview).toBeUndefined();
      }
      expect((db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND customer_id = '2223334444' AND ok = 1").get(uid) as { n: number }).n).toBe(0);
      // A field lookup reads Google's catalog, not the account it names: never refused, and the account isn't logged as used.
      const look = await call(token, "run_gaql", { customer_id: "222-333-4444", query: "SELECT name, category WHERE name LIKE '%search_term%'" });
      expect(look.isError).toBe(false);
      expect(look.text).not.toContain("Plan limit:");
      expect(db.prepare("SELECT tool, customer_id, ok, query_shape FROM tool_calls WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(uid))
        .toEqual({ tool: "run_gaql", customer_id: null, ok: 1, query_shape: "SELECT name, category WHERE name LIKE ?" });
      // The account in use and the demo go through.
      expect((await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 })).text).not.toContain("Plan limit:");
      expect((await call(token, "account_overview", { customer_id: "0000000001", days: 30 })).isError).toBe(false);
      // list_accounts marks it locked, and says when it opens: 30 days after 1112223333 was last used.
      const list = (await call(token, "list_accounts")).json;
      expect(list.accounts.find((a: any) => a.customerId === "2223334444").plan_status).toBe("locked");
      expect(list.plan.switching).toContain("None:");
    } finally {
      ads.search = realSearch;
      db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id = '2223334444'").run(uid);
    }

    // As if they'd been on Pro: three accounts used, 2223334444 most recently. Free covers one, and it's taken.
    const saved = db.prepare("SELECT * FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").all(uid);
    db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
    const t = Math.floor(Date.now() / 1000);
    // No downgrade on record (an earlier test may have left one): a Pro's own window, still on Free.
    const endedBefore = (db.prepare("SELECT paid_ended_at FROM users WHERE id = ?").get(uid) as { paid_ended_at: number | null }).paid_ended_at;
    db.prepare("UPDATE users SET paid_ended_at = NULL WHERE id = ?").run(uid);
    const use = db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes) VALUES (?, ?, 'account_overview', ?, 1, 1, 1)");
    use.run(t - 10 * 86400, uid, "1112223333");
    use.run(t - 3 * 86400, uid, "3334445555");
    use.run(t - 86400, uid, "2223334444");
    try {
      const blocked = await call(token, "switch_account", { customer_id: "111-222-3333" });
      expect(blocked.text).toContain("Plan limit:");
      // Switching back to an account used before: lead with Pro, then when it opens again.
      expect(blocked.text).toContain("Pro ($15/month) covers up to 5, so 1112223333 works right away. On Free, 1112223333 opens again on ");
      const limit = JSON.parse(blocked.text);
      // Another opens once the plan is under its limit: when the most recent account (Free covers 1) ages out of the window.
      const opens = new Date((t - 86400 + 30 * 86400) * 1000).toISOString().slice(0, 10);
      expect(limit).toMatchObject({ active_accounts: ["2223334444"], accounts_in_use: ["2223334444", "3334445555", "1112223333"] });
      expect(limit.switching).toContain(opens);

      const list = (await call(token, "list_accounts")).json;
      expect(list.accounts.find((a: any) => a.customerId === "1112223333").plan_status).toBe("locked");
      expect(list.plan).toMatchObject({ plan: "free", accounts_included: 1, active_accounts: ["2223334444"] });
      expect(list.plan.switching).toContain(opens);

      // The login reaches two of the three (list_accounts reads it fresh).
      ads.search = async (cid: string, q: string) => q.includes("FROM customer_client")
        ? [...await realSearch(cid, q), { customerClient: { id: "2223334444", descriptiveName: "Beta", currencyCode: "USD", manager: false, level: 1 } }]
        : realSearch(cid, q);
      await call(token, "list_accounts");
      // The paid plan ended with only one account used on it: nothing to pick, the window runs as before.
      db.prepare("UPDATE users SET paid_ended_at = ? WHERE id = ?").run(t - 5 * 86400, uid);
      expect((await call(token, "run_gaql", { customer_id: "111-222-3333", query: "SELECT campaign.id FROM campaign" })).text).toContain("Plan limit:");
      // It ended after three were used (a trial on Agency): Free doesn't keep whichever the AI touched last, the user picks.
      db.prepare("UPDATE users SET paid_ended_at = ? WHERE id = ?").run(t - 3600, uid);
      const ask = await call(token, "run_gaql", { customer_id: "111-222-3333", query: "SELECT campaign.id FROM campaign" });
      expect(ask.json.notice).toContain("Account choice:");
      expect(ask.json.notice).toContain(`The paid plan ended on ${new Date((t - 3600) * 1000).toISOString().slice(0, 10)}, so the user picks which account the Free plan keeps`);
      expect(ask.json.notice).not.toContain("nothing has been used yet");
      expect((await call(token, "list_accounts")).json.plan.choosing).toContain("The paid plan ended on");
      expect((await call(token, "switch_account", { customer_id: "111-222-3333" })).json).toMatchObject({ switched_to: "1112223333", active_accounts: ["1112223333"] });
      expect((await call(token, "run_gaql", { customer_id: "111-222-3333", query: "SELECT campaign.id FROM campaign" })).text).not.toContain("Plan limit:");
      // The pick holds: the account Free kept before is now the locked one.
      expect((await call(token, "run_gaql", { customer_id: "222-333-4444", query: "SELECT campaign.id FROM campaign" })).text).toContain("Plan limit:");
      ads.search = realSearch;
      db.prepare("UPDATE users SET paid_ended_at = NULL WHERE id = ?").run(uid);

      // A reset by hand: usage before plan_reset_at no longer counts, so the locked account is the only one in use.
      db.prepare("UPDATE users SET plan_reset_at = ? WHERE id = ?").run(t, uid);
      const back = await call(token, "account_overview", { customer_id: "111-222-3333", days: 30 });
      expect(back.text).not.toContain("Plan limit:");
      ads.search = async (cid: string, q: string) => q.includes("FROM customer_client")
        ? [...await realSearch(cid, q), { customerClient: { id: "2223334444", descriptiveName: "Beta", currencyCode: "USD", manager: false, level: 1 } }]
        : realSearch(cid, q);
      expect((await call(token, "account_overview", { customer_id: "222-333-4444", days: 30 })).text).toContain("Plan limit:");
    } finally {
      ads.search = realSearch;
      db.prepare("UPDATE users SET plan_reset_at = NULL, paid_ended_at = ? WHERE id = ?").run(endedBefore, uid);
      db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
      // OR REPLACE: rows logged in the try reuse freed ids (no AUTOINCREMENT).
      const put = db.prepare("INSERT OR REPLACE INTO tool_calls (id, at, user_id, client_id, tool, customer_id, ok, error, ms, bytes) VALUES (@id, @at, @user_id, @client_id, @tool, @customer_id, @ok, @error, @ms, @bytes)");
      for (const r of saved) put.run(r);
    }
    // Back to normal: the one account in use is active, and a plan with nothing locked says nothing.
    const list = (await call(token, "list_accounts")).json;
    expect(list.plan).toBeUndefined();
    expect(list.accounts.find((a: any) => a.customerId === "1112223333").plan_status).toBe("active");
  });

  it("asks which account to start on when the login has more than the plan covers", async () => {
    const uid = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
    const saved = db.prepare("SELECT * FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").all(uid);
    db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
    const fresh = token;
    // One account: nothing to choose.
    expect((await call(fresh, "list_accounts")).json.plan).toBeUndefined();
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => q.includes("FROM customer_client")
      ? [...await realSearch(cid, q), { customerClient: { id: "2223334444", descriptiveName: "Beta", currencyCode: "USD", manager: false, level: 1 } }]
      : realSearch(cid, q);
    try {
      const list = (await call(fresh, "list_accounts")).json;
      expect(list.plan).toMatchObject({ plan: "free", accounts_included: 1, active_accounts: [] });
      expect(list.plan.choosing).toContain("ask the user which to work on");
      // Which accounts are live, so the user doesn't spend Free's one account on a dormant one.
      expect(list.accounts.filter((a: any) => !a.manager).map((a: any) => [a.customerId, a.spentLast30Days]))
        .toEqual(expect.arrayContaining([["1112223333", true], ["2223334444", false]]));
      expect(db.prepare("SELECT ads_accounts FROM users WHERE id = ?").get(uid)).toEqual({ ads_accounts: 2 });
      // An AI that goes ahead anyway, even on several at once, is stopped: none of them takes the plan, and nothing is spent.
      // The stop offers account_overview's preview of each, and says the dashes weren't the problem.
      db.prepare("DELETE FROM account_previews WHERE user_id = ?").run(uid);  // earlier tests' looks
      const since = (db.prepare("SELECT coalesce(max(id), 0) m FROM tool_calls").get() as { m: number }).m;
      const first = await call(fresh, "run_gaql", { customer_id: "111-222-3333", query: "SELECT campaign.id FROM campaign" });
      expect(first.json.notice).toContain("Nothing failed, and the customer_id is fine (with or without dashes)");
      expect(first.json.preview_with_account_overview).toEqual(["1112223333", "2223334444"]);
      // account_overview is that preview: read-only, the whole overview, and it takes no account (Forum & Lex, 2026-11-17).
      const looks = await Promise.all(["111-222-3333", "222-333-4444"].map((c) => call(fresh, "account_overview", { customer_id: c, days: 30 })));
      for (const t of looks) {
        expect(t.isError).toBe(false);
        expect(t.json.preview).toContain("read-only preview");
        expect(t.json.campaigns).toBeDefined();
      }
      expect(db.prepare("SELECT count(*) n FROM account_previews WHERE user_id = ? AND kind = 'choosing'").get(uid)).toEqual({ n: 2 });
      // Logged with the account it looked at in flags, never in customer_id (0.44.1).
      expect((db.prepare("SELECT flags FROM tool_calls WHERE user_id = ? AND id > ? AND flags LIKE 'preview:%' AND customer_id IS NULL").all(uid, since) as { flags: string }[])
        .map((r) => r.flags.split(",")[0]).sort()).toEqual(["preview:1112223333", "preview:2223334444"]);
      expect(db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").get(uid)).toEqual({ n: 0 });
      // One preview per account: a second look, like every other tool, stops for the choice, and offers no preview now.
      const tries = await Promise.all(["111-222-3333", "222-333-4444"].map((c) => call(fresh, "account_overview", { customer_id: c, days: 30 })));
      for (const t of tries) {
        expect(t.isError).toBe(false);
        expect(t.json.notice).toContain("Account choice: this plan covers 1 Google Ads account at a time and this login has 2.");
        expect(t.json).toMatchObject({ status: "account_choice_needed", accounts_included: 1 });
        expect(t.json.preview_with_account_overview).toBeUndefined();
        expect(t.json.accounts.map((a: any) => [a.customer_id, a.spent_last_30_days]).sort()).toEqual([["1112223333", true], ["2223334444", false]]);
        expect(t.json.note).toContain("may be dormant");
        expect(t.json.to_go_ahead).toContain("call switch_account with that customer_id");
      }
      // ChatGPT's notice names its own tool (tools.ts PICK_TOOLS).
      expect(UserSession.prototype.tool.call({ chatgpt: true } as UserSession, "switch_account")).toBe("choose_account");
      // Logged as ok with no account, and not as a switch notice, so no switch_wanted email.
      expect(db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").get(uid)).toEqual({ n: 0 });
      expect(db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND id > ? AND error LIKE 'Account choice:%' AND ok = 1").get(uid, since)).toEqual({ n: 3 });
      expect(db.prepare("SELECT count(*) n FROM tool_calls WHERE user_id = ? AND id > ? AND error LIKE 'Account switch:%'").get(uid, since)).toEqual({ n: 0 });
      // The demo never counts, so it stays open while choosing.
      expect((await call(fresh, "account_overview", { customer_id: "0000000001", days: 30 })).text).not.toContain("Account choice:");
      // The user picks: switch_account takes it, and the plan is full from there.
      const pick = await call(fresh, "switch_account", { customer_id: "111-222-3333" });
      expect(pick.json).toMatchObject({ switched_to: "1112223333", active_accounts: ["1112223333"] });
      const now = await call(fresh, "account_overview", { customer_id: "111-222-3333", days: 30 });
      expect(now.text).not.toContain("Account choice:");
      expect(now.text).not.toContain("Account switch:");
      // There is no switch: another account now is refused (its one preview already spent above).
      expect((await call(fresh, "account_overview", { customer_id: "222-333-4444", days: 30 })).text).toContain("Plan limit:");
      // Once one is in use the plan is full, and list_accounts says the others are locked, with no switch to offer.
      const after = (await call(fresh, "list_accounts")).json;
      expect(after.plan.choosing).toBeUndefined();
      expect(after.plan.switching).toContain("None:");
    } finally {
      ads.search = realSearch;
      db.prepare("DELETE FROM account_previews WHERE user_id = ?").run(uid);
      db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id IS NOT NULL").run(uid);
      const put = db.prepare("INSERT OR REPLACE INTO tool_calls (id, at, user_id, client_id, tool, customer_id, ok, error, ms, bytes) VALUES (@id, @at, @user_id, @client_id, @tool, @customer_id, @ok, @error, @ms, @bytes)");
      for (const r of saved) put.run(r);
    }
  });

  it("surfaces Google's refusal instead of reporting no accounts", async () => {
    const realSearch = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => {
      if (q.includes("FROM customer_client")) throw new Error("Google Ads API 403: ACTION_NOT_PERMITTED The Google Cloud project is only approved for use with test accounts.");
      return realSearch(cid, q);
    };
    // list_accounts always reads Google, so the accounts cached by earlier tests don't apply.
    const fresh = await connect();
    const r = await call(fresh, "list_accounts");
    ads.search = realSearch;
    // Not a dead end: the demo account is offered, and Google's reason is still reported.
    expect(r.isError).toBe(false);
    expect(r.json.accounts.map((x: any) => x.customerId)).toEqual(["0000000001"]);
    expect(r.json.unreadable[0].error).toContain("ACTION_NOT_PERMITTED");
    expect(r.json.note).toContain("demo");
    // Demo-only must not read as "signed out": the note names who is signed in.
    expect(r.json.note).toMatch(/IS connected and signed in, as \S+@/);
    // A refusal isn't "no accounts": nothing is recorded for the admin's used-of-visible.
    expect(db.prepare("SELECT count(*) n FROM users WHERE ads_accounts_at IS NOT NULL AND ads_accounts = 0").get()).toEqual({ n: 0 });
  });

  it("gets Keyword Planner ideas and metrics without changing anything", async () => {
    const before = ads.mutations.length;
    const i = await call(token, "keyword_ideas", { customer_id: "111-222-3333", keywords: ["invoice"], url: "https://acme.test/", min_searches: 100 });
    expect(i.isError).toBe(false);
    const sent = ads.plannerCalls.at(-1)!;
    expect(sent.method).toBe("generateKeywordIdeas");
    expect(sent.req).toMatchObject({ language: "languageConstants/1000", geoTargetConstants: ["geoTargetConstants/2840"],
      keywordAndUrlSeed: { keywords: ["invoice"], url: "https://acme.test/" } });
    // Biggest first; below min_searches and no-data ideas dropped; bids in currency units, not micros.
    expect(i.json.ideas.map((x: any) => x.keyword)).toEqual(["invoice", "invoice software"]);
    expect(i.json.ideas[1].top_of_page_bid).toEqual({ low: 8, high: 31 });
    // Each idea keeps Google's trend and 0-100 competition index, so the AI needn't re-ask keyword_metrics for them.
    expect(i.json.ideas[1]).toMatchObject({ competition_index: 87, monthly: { "2026-08": 11000, "2026-09": 13000 } });
    expect(i.json.ideas[0].competition_index).toBeNull();
    // No months asked: Google's default 12, no range sent.
    expect(sent.req.historicalMetricsOptions).toBeUndefined();
    expect(i.json.ideas[0].in_account).toBe("keyword");
    expect(i.json.ideas[1].in_account).toBeUndefined();
    // No campaign targets a location: the old default, said so, with names.
    expect(i.json.target).toMatchObject({ locations: [{ id: "2840", name: "United States" }], language: { id: "1000", name: "English" },
      locations_from: "default", language_from: "default" });
    expect(i.json.target.note).toContain("No campaign in this account targets a location");

    const m = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["Invoicing Software", "zzz"], location_ids: ["2826"] });
    expect(ads.plannerCalls.at(-1)!.req.geoTargetConstants).toEqual(["geoTargetConstants/2826"]);
    // A market the caller names counts every language: no language sent.
    expect(ads.plannerCalls.at(-1)!.req.language).toBeUndefined();
    expect(m.json.target).toMatchObject({ locations: [{ id: "2826", name: "United Kingdom" }], language: "all languages", locations_from: "given", language_from: "all" });
    expect(m.json.keywords[0]).toMatchObject({ keyword: "invoice software", avg_monthly_searches: 12100, monthly: { "2026-08": 11000, "2026-09": 13000 } });
    expect(m.json.no_data).toEqual(["zzz"]);
    // The variant's searches are in its group's row, and "zzz" has none: neither comes back as a row of nulls.
    expect(m.json.keywords.map((k: any) => k.keyword)).toEqual(["invoice software"]);

    // "Worldwide": no geo target sent, which Keyword Planner counts as every location (prod #30593).
    const w = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoice software"], location_ids: ["Worldwide"], language_id: "1000" });
    expect(ads.plannerCalls.at(-1)!.req.geoTargetConstants).toBeUndefined();
    expect(ads.plannerCalls.at(-1)!.req.language).toBe("languageConstants/1000");
    expect(w.json.target).toMatchObject({ locations: "worldwide", locations_from: "given", language_from: "given" });

    // months: a range ending last month, for year-over-year.
    await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoice software"], months: 24 });
    const range = ads.plannerCalls.at(-1)!.req.historicalMetricsOptions.yearMonthRange;
    const last = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
    expect(range.end).toEqual({ year: last.getUTCFullYear(), month: MONTHS[last.getUTCMonth()] });
    expect((range.end.year - range.start.year) * 12 + MONTHS.indexOf(range.end.month) - MONTHS.indexOf(range.start.month) + 1).toBe(24);
    expect((await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["x"], months: 49 })).isError).toBe(true);

    // by_location: the total, then each location alone, one call at a time, filed by name (close variants included).
    let n = ads.plannerCalls.length;
    const split = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoicing software"], location_ids: ["2840", "2826"], by_location: true });
    expect(ads.plannerCalls.slice(n).map((c) => c.req.geoTargetConstants)).toEqual([
      ["geoTargetConstants/2840", "geoTargetConstants/2826"], ["geoTargetConstants/2840"], ["geoTargetConstants/2826"]]);
    expect(split.json.keywords[0].by_location).toEqual({
      "United States": { searches: 12100, competition_index: null, bid_low: null, bid_high: null },
      "United Kingdom": { searches: 12100, competition_index: null, bid_low: null, bid_high: null } });
    expect(split.json.by_location_note).toBeUndefined();
    // With months, each location is counted over the same range as the total.
    n = ads.plannerCalls.length;
    await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoicing software"], location_ids: ["2840", "2826"], by_location: true, months: 24 });
    const ranges = ads.plannerCalls.slice(n).map((c) => JSON.stringify(c.req.historicalMetricsOptions));
    expect(ranges).toHaveLength(3);
    expect(new Set(ranges).size).toBe(1);
    expect(ranges[0]).toContain("yearMonthRange");
    // A 429 partway keeps what was counted and names the rest, instead of failing the whole answer.
    ads.planner429For = "2826";
    const half = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoice software"], location_ids: ["2840", "2826"], by_location: true });
    ads.planner429For = null;
    expect(Object.keys(half.json.keywords[0].by_location)).toEqual(["United States"]);
    expect(half.json.by_location_note).toContain("not counted on their own: United Kingdom");
    // One location: nothing to split, no extra call.
    n = ads.plannerCalls.length;
    await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoice software"], location_ids: ["2840"], by_location: true });
    expect(ads.plannerCalls.length - n).toBe(1);
    expect((await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: Array.from({ length: 101 }, (_, i) => `k ${i}`), by_location: true })).text)
      .toContain("by_location takes up to 100 keywords");

    // site: a whole domain as Google's site_seed, scheme and path stripped; it can't be mixed with the other seeds.
    await call(token, "keyword_ideas", { customer_id: "1112223333", site: "https://competitor.test/pricing" });
    expect(ads.plannerCalls.at(-1)!.req.siteSeed).toEqual({ site: "competitor.test" });
    expect((await call(token, "keyword_ideas", { customer_id: "1112223333", site: "competitor.test", keywords: ["invoice"] })).text).toContain("site can't be combined");

    // Over 100 keywords: a compact table, one header and arrays, instead of an object per keyword. Up to 500.
    const many = Array.from({ length: 150 }, (_, i) => `kw ${i}`);
    const big = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: many });
    expect(big.json.keywords).toBeUndefined();
    expect(big.json.columns).toEqual(["keyword", "avg_monthly_searches", "competition", "competition_index", "bid_low", "bid_high", "in_account", "monthly"]);
    expect(big.json.months).toEqual(["2026-09"]);
    expect(big.json.rows).toHaveLength(150);
    expect(big.json.rows[5]).toEqual(["kw 5", 5, "LOW", null, null, null, null, [5]]);
    expect(big.json.no_data).toEqual([]);
    expect((await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: [...many, ...Array.from({ length: 900 }, (_, i) => `x ${i}`)] })).isError).toBe(true);

    expect((await call(token, "keyword_ideas", { customer_id: "1112223333" })).isError).toBe(true);  // needs a seed

    // A location Google refuses: the message names which of the ids, instead of the generic lookup hint.
    const bad = await call(token, "keyword_ideas", { customer_id: "1112223333", keywords: ["invoice"], location_ids: ["2840", "1012873", "9999999"] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("not a usable geo target: 1012873 (Bangkok,Thailand, REMOVAL_PLANNED), 9999999 (no such location). These are fine: 2840 United States.");
    expect(bad.text).not.toContain("a location ID isn't a valid geo target");
    expect(ads.mutations.length).toBe(before);
  });

  it("counts Keyword Planner searches where the account's campaigns target, or in a market named in words", async () => {
    const crit = (campaign: string, status: string, k: object) => ({ campaign: { id: campaign, status }, campaignCriterion: { negative: false, status: "ENABLED", ...k } });
    ads.market = [
      crit("10", "ENABLED", { type: "LOCATION", location: { geoTargetConstant: "geoTargetConstants/2040" } }),
      crit("10", "ENABLED", { type: "LANGUAGE", language: { languageConstant: "languageConstants/1001" } }),
      crit("11", "PAUSED", { type: "LOCATION", location: { geoTargetConstant: "geoTargetConstants/2840" } }),
    ];
    try {
      const m = await call(token, "keyword_metrics", { customer_id: "1112223333", keywords: ["invoice software"] });
      expect(m.isError).toBe(false);
      expect(ads.plannerCalls.at(-1)!.req).toMatchObject({ geoTargetConstants: ["geoTargetConstants/2040"], language: "languageConstants/1001" });
      expect(m.json.target).toEqual({ locations: [{ id: "2040", name: "Austria" }], language: { id: "1001", name: "German" },
        locations_from: "campaigns", language_from: "campaigns", note: "Locations are the ones this account's campaigns target." });

      // Named in words: a country code and a language name, resolved before Keyword Planner is asked.
      const named = await call(token, "keyword_ideas", { customer_id: "1112223333", keywords: ["invoice"], location_ids: ["uk"], language_id: "english" });
      expect(ads.plannerCalls.at(-1)!.req).toMatchObject({ geoTargetConstants: ["geoTargetConstants/2826"], language: "languageConstants/1000" });
      expect(named.json.target).toMatchObject({ locations_from: "given", language_from: "given" });

      // A name nothing matches: refused before Keyword Planner, which isn't called.
      const calls = ads.plannerCalls.length;
      const none = await call(token, "keyword_ideas", { customer_id: "1112223333", keywords: ["invoice"], location_ids: ["Atlantis"] });
      expect(none.isError).toBe(true);
      expect(none.text).toContain(`no location named "Atlantis"`);
      expect(ads.plannerCalls.length).toBe(calls);
    } finally {
      ads.market = [];
    }
  });

  it("reads Search Console and joins it with the account's search terms, changing nothing", async () => {
    const before = ads.mutations.length;
    const sites = (await call(token, "search_console_sites")).json;
    expect(sites.sites).toEqual([{ site_url: "sc-domain:acme.test", permission: "siteOwner" }]);  // unverified dropped, no demo

    const perf = (await call(token, "search_console_performance", { site_url: "sc-domain:acme.test", dimensions: ["query"], query_contains: "invoice", limit: 10 })).json;
    expect(sc.requests.at(-1)!.req).toMatchObject({ dimensions: ["query"], rowLimit: 10,
      dimensionFilterGroups: [{ filters: [{ dimension: "query", operator: "contains", expression: "invoice" }] }] });
    expect(perf.rows[0]).toEqual({ query: "Invoice App", clicks: 40, impressions: 800, ctr_pct: 5, position: 2.1 });
    // The window ends 3 days ago (Search Console's recent days are incomplete) and spans the default 28 days.
    expect(Date.parse(perf.window.end) - Date.parse(perf.window.start)).toBe(27 * 86_400_000);

    sc.totals = [{ keys: [], clicks: 120, impressions: 4000, ctr: 0.03, position: 9.4 }, { keys: [], clicks: 100, impressions: 5000, ctr: 0.02, position: 10.1 }];
    const sum = (await call(token, "search_console_summary", { site_url: "sc-domain:acme.test", days: 28 })).json;
    sc.totals = [];
    expect(sum.current).toMatchObject({ clicks: 120, impressions: 4000, ctr_pct: 3, position: 9.4 });
    expect(sum.change).toEqual({ clicks_pct: 20, impressions_pct: -20, ctr_points: 1, position: -0.7 });
    // No dimension (true site totals); the previous window is the 28 days right before the current one.
    const [a, b] = sc.requests.slice(-2).map((r) => r.req);
    expect(a.dimensions).toEqual([]);
    expect(Date.parse(sum.current.window.start) - Date.parse(sum.previous.window.end)).toBe(86_400_000);
    expect([a.startDate, b.startDate].sort()).toEqual([sum.previous.window.start, sum.current.window.start]);

    const o = (await call(token, "paid_organic_overlap", { customer_id: "111-222-3333", site_url: "sc-domain:acme.test", days: 30 })).json;
    // Paid and in the top 3 organically, matched case-insensitively; "free invoice maker" ranks too low to count.
    expect(o.paid_and_ranking).toEqual([{ query: "Invoice App", organic_position: 2.1, organic_clicks: 40, organic_impressions: 800,
      ad_cost: 120, ad_clicks: 30, ad_conversions: 4, campaigns: ["Search"] }]);
    expect(o.paid_and_ranking_total).toEqual({ queries: 1, ad_cost: 120 });
    // Page 2+, enough impressions, not paid and not already a keyword.
    expect(o.organic_gaps.map((g: any) => g.query)).toEqual(["invoice template"]);
    // Both sides read over the same dates.
    expect(o.window).toEqual({ start: sc.requests.at(-1)!.req.startDate, end: sc.requests.at(-1)!.req.endDate });
    expect(ads.mutations.length).toBe(before);
  });

  it("reads exact date windows, fresh data and regex filters", async () => {
    const perf = (await call(token, "search_console_performance", { site_url: "sc-domain:acme.test", start_date: "2026-09-01", end_date: "2026-09-14",
      fresh: true, dimensions: ["page", "date"], query_regex: "(?i)invoice", exclude_query_regex: "(?i)acme", page_regex: "/tools/" })).json;
    expect(perf.window).toEqual({ start: "2026-09-01", end: "2026-09-14" });
    expect(sc.requests.at(-1)!.req).toMatchObject({ startDate: "2026-09-01", endDate: "2026-09-14", dataState: "all", dimensionFilterGroups: [{ filters: [
      { dimension: "query", operator: "includingRegex", expression: "(?i)invoice" },
      { dimension: "query", operator: "excludingRegex", expression: "(?i)acme" },
      { dimension: "page", operator: "includingRegex", expression: "/tools/" }] }] });
    expect(perf.note).toContain("still filling in");

    // fresh with a day count ends yesterday; without it, 3 days ago and no dataState sent.
    const f = (await call(token, "search_console_performance", { site_url: "sc-domain:acme.test", days: 7, fresh: true })).json;
    expect(f.window.end).toBe(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
    await call(token, "search_console_performance", { site_url: "sc-domain:acme.test", days: 7 });
    expect(sc.requests.at(-1)!.req.dataState).toBeUndefined();

    // Exact-date summary compares with the same number of days right before.
    const sum = (await call(token, "search_console_summary", { site_url: "sc-domain:acme.test", start_date: "2026-09-15", end_date: "2026-09-28" })).json;
    expect(sum.previous.window).toEqual({ start: "2026-09-01", end: "2026-09-14" });

    // One date alone fills the other end from days; a span past Google's 16 months starts 480 days before its end.
    const sc_ = (a: object) => call(token, "search_console_performance", { site_url: "sc-domain:acme.test", ...a });
    expect((await sc_({ end_date: "2026-09-14", days: 14 })).json.window).toEqual({ start: "2026-09-01", end: "2026-09-14" });
    expect((await sc_({ start_date: "2026-09-01" })).json.window).toEqual({ start: "2026-09-01", end: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10) });
    expect((await sc_({ start_date: "2024-01-01", end_date: "2026-01-01" })).json.window).toEqual({ start: "2024-09-09", end: "2026-01-01" });
    expect((await sc_({ start_date: "2026-09-10", end_date: "2026-09-01" })).isError).toBe(true);
  });

  it("compares two windows query by query and page by page, paging past 25,000 rows", async () => {
    const big = Array.from({ length: 25_000 }, (_, i) => ({ keys: [`tail ${i}`], clicks: 0, impressions: 1, ctr: 0, position: 50 }));
    sc.rowsFor = (req) => {
      const cur = req.startDate === "2026-09-15";
      if (req.dimensions[0] === "page") return cur
        ? [{ keys: ["https://acme.test/a"], clicks: 5, impressions: 300, ctr: 0.017, position: 12 }, { keys: ["https://acme.test/b/"], clicks: 0, impressions: 5, ctr: 0, position: 30 }]
        : [{ keys: ["https://acme.test/a"], clicks: 4, impressions: 100, ctr: 0.04, position: 15 }, { keys: ["https://acme.test/b/"], clicks: 1, impressions: 90, ctr: 0.01, position: 28 }];
      if (cur && !req.startRow) return big;
      if (cur) return [
        { keys: ["invoice template"], clicks: 3, impressions: 400, ctr: 0.0075, position: 18 },  // rising, losing ground
        { keys: ["markup calculator"], clicks: 1, impressions: 40, ctr: 0.025, position: 20 },   // falling
        { keys: ["plumbing invoice"], clicks: 0, impressions: 60, ctr: 0, position: 34 },        // new
      ];
      return [
        { keys: ["invoice template"], clicks: 4, impressions: 200, ctr: 0.02, position: 12 },
        { keys: ["markup calculator"], clicks: 2, impressions: 110, ctr: 0.018, position: 24 },
        { keys: ["deposit calculator"], clicks: 0, impressions: 30, ctr: 0, position: 40 },     // lost
        { keys: ["rare"], clicks: 0, impressions: 3, ctr: 0, position: 60 },                    // under min_impressions
      ];
    };
    sc.totals = [{ keys: [], clicks: 10, impressions: 1200, ctr: 0.008, position: 26 }, { keys: [], clicks: 8, impressions: 800, ctr: 0.01, position: 22 }];
    const n = sc.requests.length;
    try {
      const t = (await call(token, "search_console_trend", { site_url: "sc-domain:acme.test", start_date: "2026-09-15", end_date: "2026-09-28",
        exclude_query_regex: "(?i)acme" })).json;
      expect(t.prior_window).toEqual({ start: "2026-09-01", end: "2026-09-14" });
      expect(t.totals).toMatchObject({ current: { impressions: 1200 }, prior: { impressions: 800 }, impressions_pct: 50 });
      expect(t.rising_queries.map((r: any) => r.key)).toEqual(["invoice template"]);
      expect(t.falling_queries[0]).toMatchObject({ key: "markup calculator", impressions_change: -70, position_change: -4 });
      expect(t.new_queries.map((r: any) => r.key)).toEqual(["plumbing invoice"]);
      expect(t.lost_queries.map((r: any) => r.key)).toEqual(["deposit calculator"]);
      expect(t.losing_ground[0]).toMatchObject({ key: "invoice template", position_change: 6 });
      expect(t.rising_pages[0].key).toBe("https://acme.test/a");
      expect(t.falling_pages[0]).toMatchObject({ key: "https://acme.test/b/", impressions_change: -85 });
      expect(t.counts.queries_current).toBe(25_003);
      const reqs = sc.requests.slice(n).map((r) => r.req);
      // The second page was fetched; the brand filter went to Google on query pulls only.
      expect(reqs.some((r) => r.startRow === 25_000)).toBe(true);
      for (const r of reqs.filter((r) => r.dimensions[0] === "query")) expect(r.dimensionFilterGroups[0].filters[0].operator).toBe("excludingRegex");
      for (const r of reqs.filter((r) => r.dimensions[0] === "page")) expect(r.dimensionFilterGroups).toBeUndefined();
    } finally { sc.rowsFor = undefined; sc.totals = []; }
  });

  it("finds striking-distance queries and weak snippets", async () => {
    const o = (await call(token, "search_console_opportunities", { site_url: "sc-domain:acme.test" })).json;
    // Ranked by projected click gain from a ~3-place climb; "invoice pdf" has only 50 impressions but clears the 15 floor.
    expect(o.striking_distance.map((r: any) => r.query)).toEqual(["free invoice maker", "invoice", "invoice template", "invoice pdf"]);
    expect(o.striking_distance[0]).toMatchObject({ target_position: 5, projected_clicks: 20, click_gain: 17 });
    // Position 2 with 5% CTR, under half the usual 15%.
    expect(o.snippet_gaps).toEqual([{ query: "Invoice App", clicks: 40, impressions: 800, ctr_pct: 5, position: 2.1, typical_ctr_pct: 15, click_gain: 80 }]);
    expect(o.question_queries.map((r: any) => r.query)).toEqual(["free invoice maker"]);
    expect(Date.parse(o.window.end) - Date.parse(o.window.start)).toBe(89 * 86_400_000);
  });

  it("audits the demo Tag Manager container, fixes it with a publish proposed out of order, and undoes it", async () => {
    const C = "accounts/000000001/containers/000000001";
    const setup = async () => (await call(token, "tag_manager_setup", { container: C })).json;
    const s0 = await setup();
    expect(s0.note).toContain("demo");
    expect(s0.live_version.version_id).toBe("7");
    expect(s0.unpublished_changes).toEqual([]);
    const problems = s0.issues.map((i: any) => i.problem).join("\n");
    expect(problems).toContain("no Conversion Linker");
    expect(problems).toContain(`"Ads - Call clicks" fires on All Pages`);
    expect(problems).toContain("Universal Analytics");
    expect(s0.tags.find((t: any) => t.name === "Ads - Lead form")).toMatchObject({ type: "Google Ads conversion", sends_to: "AW-100000001/DemoLeadAbc",
      fires_on: ['Lead form sent (Custom event: {{_event}} equals "generate_lead")'] });

    // Listed first, the publish still runs last, and isn't skipped although the workspace has nothing unpublished yet.
    const p = (await call(token, "propose_tag_manager_changes", { changes: [
      { type: "publish_container", container: C }, { type: "add_conversion_linker", container: C }] })).json;
    // Published in the same proposal, so the add isn't called "not live yet".
    expect(p.summary).toMatch(/^1\. Add a Conversion Linker to .* firing on every page\n2\. Publish .*: the changes above ⚠/);
    expect(p.summary).toContain("Undo re-publishes version 7");
    const a = (await call(token, "apply_changes", { proposal_id: p.proposal_id })).json;
    expect(a.status).toBe("applied");
    expect(a.results[0].note).toBeUndefined();
    expect(a.results[1].note).toContain("Version 8 is live");
    const s1 = await setup();
    expect(s1.live_version.version_id).toBe("8");
    expect(s1.issues.map((i: any) => i.problem).join("\n")).not.toContain("no Conversion Linker");
    expect(s1.unpublished_changes).toEqual([]);

    // A conversion tag on every page is refused; one on the thank-you page reuses the matching trigger.
    const bad = await call(token, "propose_tag_manager_changes", { changes: [{ type: "add_ads_conversion_tag", container: C, name: "x",
      conversion_id: "AW-100000001", conversion_label: "NewLabel1", fires_on: { kind: "all_pages" } }] });
    expect(bad.text).toContain("counts each page view as a conversion");
    const ok = (await call(token, "propose_tag_manager_changes", { changes: [{ type: "add_ads_conversion_tag", container: C, name: "Ads - Booking",
      conversion_id: "AW-100000001", conversion_label: "NewLabel1", fires_on: { kind: "page_url_contains", value: "/thank-you" } }] })).json;
    expect(ok.summary).toContain('firing on Thank-you page (Page view: {{Page URL}} contains "/thank-you")');
    await call(token, "discard_proposal", { proposal_id: ok.proposal_id });

    // Undo puts version 7 back on the site and takes the linker out of the workspace.
    const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
    expect(u.summary).toContain("Re-publish version 7");
    expect(u.summary).toContain('Remove tag "Conversion Linker" that Camberstack added');
    expect((await call(token, "apply_changes", { proposal_id: u.proposal_id })).json.status).toBe("applied");
    const s2 = await setup();
    expect(s2.live_version.version_id).toBe("7");
    expect(s2.tags.some((t: any) => t.type === "Conversion Linker")).toBe(false);
    const h = (await call(token, "change_history", {})).json;
    expect(h.find((x: any) => x.proposal_id === p.proposal_id).customer_id).toBe("gtm");
  });

  it("inspects URLs one by one, keeping a failed URL from sinking the rest, and lists sitemaps", async () => {
    sc.inspected = [];
    const urls = ["https://acme.test/a", "https://acme.test/queued", "https://broken.test/x", "https://acme.test/d", "https://acme.test/e", "https://acme.test/f"];
    const r = (await call(token, "search_console_inspect_urls", { site_url: "sc-domain:acme.test", urls })).json;
    expect([...sc.inspected].sort()).toEqual([...urls].sort());
    expect(r.results.map((x: any) => x.url)).toEqual(urls);  // in the order asked, despite running in parallel
    expect(r.tally).toEqual({ "Submitted and indexed": 4, "Discovered - currently not indexed": 1, error: 1 });
    expect(r.results[2].error).toContain("not part of this property");
    expect(r.results[0]).toMatchObject({ indexed: true, last_crawl: "2026-10-05T10:00:00Z", google_canonical: "https://acme.test/a", declared_canonical: "https://acme.test/a" });
    expect(r.results[0].canonical_mismatch).toBeUndefined();
    expect(r.results[3]).toMatchObject({ canonical_mismatch: true });
    expect(r.results[0].structured_data).toEqual({ verdict: "FAIL", items: [{ type: "FAQ", severity: "ERROR", issues: ["Missing field \"name\""] }] });
    // Never crawled: Google's *_UNSPECIFIED placeholders come back as null.
    expect(r.results[1]).toMatchObject({ indexed: false, coverage_state: "Discovered - currently not indexed", last_crawl: null, robots_txt: null, fetch: null, crawled_as: null });
    expect(r.note).toContain("last crawl");
    expect((await call(token, "search_console_inspect_urls", { site_url: "sc-domain:acme.test", urls: Array(21).fill("https://acme.test/a") })).isError).toBe(true);

    const m = (await call(token, "search_console_sitemaps", { site_url: "sc-domain:acme.test" })).json;
    expect(m.sitemaps).toEqual([{ path: "https://acme.test/sitemap.xml", last_submitted: "2026-09-01T00:00:00Z", last_downloaded: "2026-10-01T00:00:00Z",
      pending: false, index: false, errors: 0, warnings: 2, urls_submitted: 36 }]);
  });

  it("hands out a link that adds Search Console when the connection doesn't include it, and offers the demo site", async () => {
    sc.notGranted = grants.link("search-console", ownerId());
    try {
      const s = (await call(token, "search_console_sites")).json;
      expect(s.sites).toEqual([{ site_url: "sc-domain:northwind-plumbing.example", permission: "demo" }]);
      expect(s.grant_url).toBe(sc.notGranted);
      expect(lastOffered()).toBe("search-console");  // from the result's grant_url, not an error
      const r = await call(token, "search_console_performance", { site_url: "sc-domain:acme.test" });
      // Not an error: the way forward, as a normal result (tools.ts wrap), logged ok with the grant offered.
      expect(r.isError).toBe(false);
      expect(r.json.grant_url).toContain("/connect/search-console?t=");
      expect(r.json.not_granted).toContain("isn't part of this Google connection");
      const row = db.prepare("SELECT ok, customer_id, service, error, grant_offered FROM tool_calls ORDER BY id DESC LIMIT 1").get() as
        { ok: number; customer_id: string | null; service: string | null; error: string; grant_offered: string };
      expect(row).toMatchObject({ ok: 1, customer_id: null, service: null, grant_offered: "search-console" });
      expect(row.error).toContain("isn't part of this Google connection");
      const go = await fetch(s.grant_url, { redirect: "manual" });
      expect(new URL(go.headers.get("location")!).searchParams.get("scope")).toBe("openid email https://www.googleapis.com/auth/webmasters");
    } finally { sc.notGranted = ""; }
  });

  describe("Search Console changes", () => {
    const EDIT = "https://www.googleapis.com/auth/webmasters";
    const SITE = "sc-domain:acme.test";
    const DS = "sc-domain:northwind-plumbing.example";
    const propose = (...changes: object[]) => call(token, "propose_search_console_changes", { changes });
    const scopes = (s: string | null) => db.prepare("UPDATE users SET google_scopes = ? WHERE id = ?").run(s, ownerId());
    let before: string | null;
    beforeAll(() => {
      before = (db.prepare("SELECT google_scopes s FROM users WHERE id = ?").get(ownerId()) as { s: string | null }).s;
      scopes(`openid ${EDIT}`);
    });
    afterAll(() => { scopes(before); });
    beforeEach(() => { sc.writes = []; sc.extraSitemaps = []; sc.extraSites = []; });

    it("gives a read-only connection from before 0.25.0 a link before anything is proposed", async () => {
      scopes("openid https://www.googleapis.com/auth/webmasters.readonly");
      try {
        const r = await propose({ type: "submit_sitemap", site_url: SITE, sitemap_url: "https://acme.test/new.xml" });
        expect(r.isError).toBe(false);
        expect(r.json.not_granted).toContain("Changing Search Console needs its edit access");
        expect(lastOffered()).toBe("search-console-edit");
        const link = r.json.grant_url as string;
        expect(link).toMatch(/\/connect\/search-console\?t=/);
        events.length = 0;
        const go = await fetch(link, { redirect: "manual" });
        const g = new URL(go.headers.get("location")!);
        expect(g.searchParams.get("scope")).toBe(`openid email ${EDIT}`);
        expect(sc.writes).toEqual([]);
        // Ticking the box upgrades the connection, and Matomo names it as an upgrade, not a first-time add.
        googleGrant.scope += ` ${EDIT}`;
        try {
          const done = await fetch(`${base}/oauth/google/callback?code=gcode&state=${g.searchParams.get("state")}`,
            { redirect: "manual", headers: { cookie: go.headers.get("set-cookie")!.split(";")[0]! } });
          expect(done.status).toBe(200);
        } finally { googleGrant.scope = googleGrant.scope.replace(` ${EDIT}`, ""); }
        expect(grantEvents()).toEqual([["grant_opened", "search-console-edit"], ["grant_added", "search-console-edit"]]);
      } finally { scopes(`openid ${EDIT}`); }
    });

    it("submits a new sitemap only on apply, and undo deletes it", async () => {
      const url = "https://blog.acme.test/new.xml";
      const p = (await propose({ type: "submit_sitemap", site_url: SITE, sitemap_url: url })).json;
      expect(p.summary).toBe(`1. Submit sitemap ${url} to Search Console for ${SITE}`);
      expect(sc.writes).toEqual([]);
      const a = (await call(token, "apply_changes", { proposal_id: p.proposal_id })).json;
      expect(a.status).toBe("applied");
      expect(a.results[0].note).toContain("search_console_sitemaps");
      expect(sc.writes).toEqual([`PUT ${SITE} ${url}`]);
      const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
      expect(u.summary).toContain(`Remove sitemap ${url}`);
      await call(token, "apply_changes", { proposal_id: u.proposal_id });
      expect(sc.writes).toEqual([`PUT ${SITE} ${url}`, `DELETE ${SITE} ${url}`]);
      const h = (await call(token, "change_history", {})).json;
      expect(h.find((x: any) => x.proposal_id === p.proposal_id).customer_id).toBe("search_console");
    });

    it("resubmits a known sitemap with no undo, and restores a deleted one", async () => {
      const url = "https://acme.test/sitemap.xml";
      const p = (await propose({ type: "submit_sitemap", site_url: SITE, sitemap_url: url })).json;
      expect(p.summary).toContain("Resubmit sitemap");
      expect((await call(token, "apply_changes", { proposal_id: p.proposal_id })).json.undo).toBeUndefined();
      const d = (await propose({ type: "delete_sitemap", site_url: SITE, sitemap_url: url })).json;
      await call(token, "apply_changes", { proposal_id: d.proposal_id });
      const u = (await call(token, "undo_changes", { proposal_id: d.proposal_id })).json;
      expect(u.summary).toContain("Resubmit sitemap");  // the fake keeps listing it, as Google's list can lag a delete
      const none = (await propose({ type: "delete_sitemap", site_url: SITE, sitemap_url: "https://acme.test/gone.xml" })).json;
      expect(none.status).toBe("already in place");
    });

    it("refuses a sitemap outside the property, an unknown site, and an unverified one", async () => {
      expect((await propose({ type: "submit_sitemap", site_url: SITE, sitemap_url: "https://notacme.test/s.xml" })).text).toContain("isn't inside property");
      expect((await propose({ type: "submit_sitemap", site_url: "sc-domain:nope.test", sitemap_url: "https://nope.test/s.xml" })).text).toContain("isn't a Search Console property");
      expect((await propose({ type: "submit_sitemap", site_url: "https://other.test/", sitemap_url: "https://elsewhere.test/s.xml" })).text).toContain("isn't inside property");
      expect((await propose({ type: "submit_sitemap", site_url: "https://other.test/", sitemap_url: "https://other.test/s.xml" })).text).toContain("Owner or Full access");
      expect((await propose({ type: "add_site", site_url: "https://no-slash.test" })).isError).toBe(true);
      expect(sc.writes).toEqual([]);
    });

    it("adds a property with a verify note and undoes it; removing a verified one warns and has no undo", async () => {
      const p = (await propose({ type: "add_site", site_url: "https://new.test/" })).json;
      expect(p.summary).toContain("stays unverified");
      const a = (await call(token, "apply_changes", { proposal_id: p.proposal_id })).json;
      expect(a.results[0].note).toContain("already owns the domain");
      const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
      expect(u.summary).toContain("unverified, so nothing is lost");
      expect(u.summary).not.toContain("⚠");
      await call(token, "apply_changes", { proposal_id: u.proposal_id });
      expect(sc.writes).toEqual(["PUT https://new.test/", "DELETE https://new.test/"]);

      const r = (await propose({ type: "remove_site", site_url: SITE })).json;
      expect(r.summary).toContain("⚠");
      const done = (await call(token, "apply_changes", { proposal_id: r.proposal_id })).json;
      expect(done.undo).toBeUndefined();
      expect(sc.writes.at(-1)).toBe(`DELETE ${SITE}`);
    });

    it("lets the demo site's sitemaps change without any grant, per user, and never touches Google", async () => {
      scopes("openid");
      try {
        const url = "https://northwind-plumbing.example/blog.xml";
        const p = (await propose({ type: "submit_sitemap", site_url: DS, sitemap_url: url })).json;
        await call(token, "apply_changes", { proposal_id: p.proposal_id });
        const paths = (await call(token, "search_console_sitemaps", { site_url: DS })).json.sitemaps.map((m: any) => m.path);
        expect(paths).toContain(url);
        const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
        await call(token, "apply_changes", { proposal_id: u.proposal_id });
        expect((await call(token, "search_console_sitemaps", { site_url: DS })).json.sitemaps.map((m: any) => m.path)).not.toContain(url);
        expect((await propose({ type: "remove_site", site_url: DS })).text).toContain("demo site");
        expect(sc.writes).toEqual([]);
      } finally { scopes(`openid ${EDIT}`); }
    });
  });

  it("connects with Search Console only, then adds Google Ads with one link", async () => {
    const saved = { ...googleGrant };
    googleGrant.scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/webmasters";
    const realList = ads.listAccessibleCustomers.bind(ads);
    try {
      const scOnly = await connect();  // Google Ads unticked: still connects
      ads.listAccessibleCustomers = async () => { throw new NotGrantedError("google-ads", grants.link("google-ads", ownerId())); };
      const l = (await call(scOnly, "list_accounts")).json;
      expect(l.accounts.map((a: any) => a.customerId)).toEqual(["0000000001"]);
      expect(l.note).toContain("without Google Ads access");
      const go = await fetch(l.grant_url, { redirect: "manual" });
      expect(new URL(go.headers.get("location")!).searchParams.get("scope")).toBe("openid email https://www.googleapis.com/auth/adwords");
      const state = new URL(go.headers.get("location")!).searchParams.get("state");
      googleGrant.scope += " https://www.googleapis.com/auth/adwords";
      const done = await fetch(`${base}/oauth/google/callback?code=gcode&state=${state}`,
        { redirect: "manual", headers: { cookie: go.headers.get("set-cookie")!.split(";")[0]! } });
      expect(await done.text()).toContain("Google Ads is now part of your Camberstack connection");
    } finally {
      Object.assign(googleGrant, saved);
      ads.listAccessibleCustomers = realList;
    }
  });

  it("connects with only Google Analytics ticked, since sign-in asks for it", async () => {
    const saved = { ...googleGrant };
    googleGrant.scope = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/analytics.readonly";
    try {
      expect(await connect()).toBeTruthy();
    } finally {
      Object.assign(googleGrant, saved);
      await connect();  // record the full grant again for the tests after this one
    }
  });

  it("serves the page beacon without a Google Analytics tag unless a measurement ID is configured", async () => {
    const js = await (await fetch(`${base}/e.js`)).text();
    expect(js).toContain("sendBeacon");
    expect(js).not.toContain("googletagmanager");
  });

  it("runs the whole flow on the demo account without touching Google or the free allowance", async () => {
    const before = ads.mutations.length;
    const left = (await call(token, "billing", {})).json;
    const w = (await call(token, "account_overview", { customer_id: "000-000-0001", days: 180 })).json;
    expect(w.note).toContain("Sample data");
    expect(w.campaigns.map((c: any) => c.name)).toContain("Drain Cleaning – Search");

    const ov = (await call(token, "paid_organic_overlap", { customer_id: "0000000001", site_url: "sc-domain:northwind-plumbing.example" })).json;
    expect(ov.note).toContain("Sample data");
    expect(ov.paid_and_ranking.map((x: any) => x.query)).toContain("emergency plumber near me");
    expect(ov.paid_and_ranking.map((x: any) => x.query)).not.toContain("tankless water heater");  // paid, but position 14
    expect(ov.organic_gaps.map((x: any) => x.query)).toContain("slab leak repair");

    const DS = "sc-domain:northwind-plumbing.example";
    const tr = (await call(token, "search_console_trend", { site_url: DS })).json;
    expect(tr.note).toContain("Sample data");
    expect(tr.rising_pages.map((x: any) => x.key)).toContain("https://northwind-plumbing.example/blog/noisy-water-heater");
    const ins = (await call(token, "search_console_inspect_urls", { site_url: DS,
      urls: ["https://northwind-plumbing.example/drains", "https://northwind-plumbing.example/blog/winterize-pipes", "https://northwind-plumbing.example/nope"] })).json;
    expect(ins.results.map((x: any) => x.coverage_state)).toEqual(["Submitted and indexed", "Discovered - currently not indexed", "URL is unknown to Google"]);
    expect((await call(token, "search_console_sitemaps", { site_url: DS })).json.sitemaps[0].errors).toBe(0);
    const op = (await call(token, "search_console_opportunities", { site_url: DS, exclude_query_regex: "(?i)northwind" })).json;
    expect(op.question_queries.map((x: any) => x.query)).toContain("how to shut off water main");
    expect(ov.organic_gaps.map((x: any) => x.query)).not.toContain("tankless water heater");      // already paid for
    const au = (await call(token, "search_console_site_audit", { site_url: DS })).json;
    expect(au.note).toContain("Sample data");
    expect(au.broken[0].url).toBe("https://northwind-plumbing.example/drains/old-guide");
    expect(au.sitemap.orphans).toEqual(["https://northwind-plumbing.example/blog/winterize-pipes"]);
    const stranger = await call(token, "search_console_site_audit", { site_url: "https://someone-else.test/" });
    expect(stranger.isError).toBe(true);
    expect(stranger.text).toContain("None of its Search Console properties covers it");
    expect(stranger.text).toContain("The audit only crawls sites the user has verified");
    expect(sc.requests.some((r) => r.site.includes("northwind"))).toBe(false);                     // never reached "Google"

    const q = (await call(token, "run_gaql", { customer_id: "0000000001",
      query: "SELECT ad_group_criterion.keyword.text, metrics.cost_micros FROM keyword_view WHERE campaign.id = 2003 AND segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC LIMIT 2" })).json;
    expect(q.rows).toHaveLength(2);
    expect(q.rows[0].adGroupCriterion.keyword.text).toBe("drain cleaning");

    const p = (await call(token, "propose_changes", { customer_id: "0000000001", changes: [
      { type: "pause_campaign", campaign_id: "2003" },
      { type: "add_negative_keywords", campaign_id: "2001", keywords: [{ text: "jobs", match_type: "PHRASE" }] },
      { type: "set_daily_budget", campaign_id: "2001", amount: 50 },
      { type: "set_end_date", campaign_id: "2001", end_date: "2030-01-31" },
    ] })).json;
    expect(p.summary).toContain('Pause campaign "Drain Cleaning – Search"');
    expect(p.summary).toContain('Set end date of campaign "Emergency Plumbing – Search" from no end date to 2030-01-31');
    const a = (await call(token, "apply_changes", { proposal_id: p.proposal_id })).json;
    expect(a.status).toBe("applied");
    const after = (await call(token, "account_overview", { customer_id: "0000000001", days: 30 })).json;
    expect(after.campaigns.find((c: any) => c.campaign_id === "2003").status).toBe("PAUSED");
    expect(after.campaigns.find((c: any) => c.campaign_id === "2001").daily_budget).toBe(50);

    const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
    await call(token, "apply_changes", { proposal_id: u.proposal_id });
    const reverted = (await call(token, "account_overview", { customer_id: "0000000001", days: 30 })).json;
    expect(reverted.campaigns.find((c: any) => c.campaign_id === "2003").status).toBe("ENABLED");
    expect(reverted.campaigns.find((c: any) => c.campaign_id === "2001").daily_budget).toBe(40);
    const endQ = `SELECT campaign.end_date_time FROM campaign WHERE campaign.id = 2001`;
    const end = (await call(token, "run_gaql", { customer_id: "0000000001", query: endQ })).json;
    expect(end.rows[0].campaign.endDateTime).toBe("2037-12-30 23:59:59");  // undo removed it

    // Every ad and device change can be tried on the demo, which is where reviewers are sent.
    const tryIt = async (change: object) => {
      const r = await call(token, "propose_changes", { customer_id: "0000000001", changes: [change] });
      expect(r.text, JSON.stringify(change)).not.toContain("supports these GAQL resources");
      expect(r.isError, r.text).toBe(false);
      const done = (await call(token, "apply_changes", { proposal_id: r.json.proposal_id })).json;
      expect(done.status, JSON.stringify(done)).toBe("applied");
      return r.json.proposal_id as string;
    };
    await tryIt({ type: "pause_ad", ad_group_id: "3001", ad_id: "6001" });
    await tryIt({ type: "add_responsive_search_ad", ad_group_id: "3002", ad: { headlines: ["One", "Two", "Three"], descriptions: ["First line.", "Second line."], final_url: "https://northwindplumbing.example/" } });
    const edited = await tryIt({ type: "edit_responsive_search_ad", ad_id: "6003", path1: "repairs" });
    expect((await call(token, "undo_changes", { proposal_id: edited })).isError).toBe(false);
    await tryIt({ type: "set_device_bid", campaign_id: "2002", device: "MOBILE", percent: -20 });
    await tryIt({ type: "set_ai_max", campaign_id: "2002", ai_max: true });
    await tryIt({ type: "set_ad_schedule", campaign_id: "2002", schedule: [{ day: "MONDAY", start_hour: 8, end_hour: 20 }] });
    await tryIt({ type: "add_campaign_assets", campaign_id: "2002", callouts: ["Same-day service"] });
    await tryIt({ type: "set_conversion_settings", conversion_action_id: "5002", default_value: 40 });
    await tryIt({ type: "delete_ad", ad_group_id: "3004", ad_id: "6004" });

    // Deleting on the demo: permanent ones say so and have no undo; a negative comes back.
    const del = (await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "delete_campaign", campaign_id: "2003" }] })).json;
    expect(del.summary).toContain("can't be undone");
    expect((await call(token, "apply_changes", { proposal_id: del.proposal_id })).json.undo).toBeUndefined();
    const neg = (await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "delete_negative_keywords", campaign_id: "2001", criterion_ids: ["9001"] }] })).json;
    await call(token, "apply_changes", { proposal_id: neg.proposal_id });
    const negUndo = (await call(token, "undo_changes", { proposal_id: neg.proposal_id })).json;
    expect(negUndo.summary).toContain('"diy"');
    await call(token, "apply_changes", { proposal_id: negUndo.proposal_id });

    // Conversion goals and shared bid strategies work there too: they failed on resources the demo didn't have (2026-10-30).
    const g = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "set_conversion_goal", campaign_id: "2002", category: "SUBMIT_LEAD_FORM" },
      { type: "create_shared_bid_strategy", name: "Demo tCPA", strategy: "TARGET_CPA", target_cpa: 30, campaign_ids: ["2002"] }] });
    if (g.isError) throw new Error(g.text);
    expect(g.json.summary).toContain("counts and bids on SUBMIT_LEAD_FORM conversions only");
    expect((await call(token, "apply_changes", { proposal_id: g.json.proposal_id })).json.status).toBe("applied");
    // Building is simulated on the demo: it proposes, applies and undoes without touching Google.
    const ad = { headlines: ["Sewer Line Repair", "Same-Day Service", "Licensed Plumbers"], descriptions: ["Call now.", "Upfront prices."], final_url: "https://example.com/sewer" };
    const b = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "create_campaign", name: "Sewer – Search", daily_budget: 15,
      ad_groups: [{ name: "Sewer", default_max_cpc: 6, keywords: [{ text: "sewer line repair", match_type: "PHRASE" }], ads: [ad] }] },
      { type: "add_keywords", ad_group_id: "3005", keywords: [{ text: "drain unclogging", match_type: "PHRASE" }] }] });
    if (b.isError) throw new Error(b.text);
    expect(b.json.summary).toContain('Create Search campaign "Sewer – Search", PAUSED');
    expect((await call(token, "apply_changes", { proposal_id: b.json.proposal_id })).json.status).toBe("applied");
    const bu = (await call(token, "undo_changes", { proposal_id: b.json.proposal_id })).json;
    expect(bu.summary).toContain('Remove campaign "Sewer – Search"');
    expect((await call(token, "apply_changes", { proposal_id: bu.proposal_id })).json.status).toBe("applied");

    // Attorney-advertising wording (Forum & Lex, 2026-11-17): flagged beside the summary when the text reads as a law firm's,
    // never in the stored summary (apply's drift check compares it), and nothing for a plumber's "expert".
    const law = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "add_responsive_search_ad", ad_group_id: "3002",
      ad: { headlines: ["Injury Attorneys", "Top-Rated Lawyers", "Free Consultation"], descriptions: ["Expert legal help.", "Call today."], final_url: "https://northwindplumbing.example/" } }] });
    expect(law.isError, law.text).toBe(false);
    expect(law.json.wording_review.items.map((x: any) => x.flagged)).toEqual(["Top-Rated", "Expert"]);
    expect(law.json.wording_review.note).toContain("not legal advice");
    expect(law.json.summary).not.toContain("Top-Rated\" is");
    expect((await call(token, "discard_proposal", { proposal_id: law.json.proposal_id })).isError).toBe(false);
    const plumber = await call(token, "propose_changes", { customer_id: "0000000001", changes: [{ type: "add_responsive_search_ad", ad_group_id: "3002",
      ad: { headlines: ["Expert Plumbers", "Best Prices", "Same-Day Service"], descriptions: ["Call now.", "Upfront prices."], final_url: "https://northwindplumbing.example/" } }] });
    expect(plumber.json.wording_review).toBeUndefined();
    expect((await call(token, "discard_proposal", { proposal_id: plumber.json.proposal_id })).isError).toBe(false);
    // Local Services ads: the demo has none, and says so rather than failing.
    const lsa = (await call(token, "local_services_report", { customer_id: "0000000001" })).json;
    expect(lsa.none).toContain("No Local Services campaign");
    expect(lsa.note).toContain("Read-only");

    const ideas = (await call(token, "keyword_ideas", { customer_id: "0000000001", keywords: ["water heater"] })).json;
    expect(ideas.note).toContain("Sample data");
    expect(ideas.ideas[0].keyword).toBe("tankless water heater");
    expect(ideas.ideas.find((x: any) => x.keyword === "water heater repair").in_account).toBe("keyword");
    // The demo's campaigns target Chicago in English, so that's the market counted.
    expect(ideas.target).toMatchObject({ locations: [{ id: "1016367", name: "Chicago,Illinois,United States" }], language: { id: "1000", name: "English" },
      locations_from: "campaigns", language_from: "campaigns" });
    const kws = (await call(token, "keyword_metrics", { customer_id: "0000000001", keywords: ["sewer line repair"] })).json;
    expect(Object.keys(kws.keywords[0].monthly)).toHaveLength(12);
    const yoy = (await call(token, "keyword_metrics", { customer_id: "0000000001", keywords: ["sewer line repair"], months: 24 })).json;
    expect(Object.keys(yoy.keywords[0].monthly)).toHaveLength(24);
    expect(ideas.ideas[0].competition_index).toEqual(expect.any(Number));
    expect(Object.keys(ideas.ideas[0].monthly)).toHaveLength(12);

    expect(ads.mutations.length).toBe(before);  // Google was never called
    const now = (await call(token, "billing", {})).json;  // allowance untouched (the signed link's expiry may tick)
    expect({ plan: now.plan, used: now.accounts_in_use }).toEqual({ plan: left.plan, used: left.accounts_in_use });
  });

  it("change_results on the demo: right away, blocked searches go to zero, a pause shows what it spent and the rest of its campaign", async () => {
    const p = (await call(token, "propose_changes", { customer_id: "0000000001", changes: [
      { type: "add_negative_keywords", campaign_id: "2002", keywords: [{ text: "reviews", match_type: "PHRASE" }, { text: "how to", match_type: "PHRASE" }] },
      { type: "pause_keyword", ad_group_id: "3005", criterion_id: "4009" },
      { type: "set_daily_budget", campaign_id: "2001", amount: 45 },
      { type: "set_url_suffix", campaign_id: "2001", suffix: "utm_source=google" },
    ] })).json;
    expect((await call(token, "apply_changes", { proposal_id: p.proposal_id })).json.status).toBe("applied");
    const h = (await call(token, "change_history", { customer_id: "0000000001" })).json;
    expect(h[0].change_results).toBe("ready (demo): call change_results");

    const r = await call(token, "change_results", { customer_id: "000-000-0001" });
    expect(r.isError).toBeFalsy();
    expect(r.json.note).toContain("Sample data");
    const [res] = r.json.results;
    expect(res.proposal_id).toBe(p.proposal_id);
    expect(res.days_compared).toBe(14);
    const [neg, pause, budget] = res.changes;
    expect(neg.measure).toBe("blocked");
    expect(neg.before.cost).toBeGreaterThan(0);
    expect(neg.after.cost).toBe(0);
    expect(neg.top_blocked_searches_before.map((x: any) => x.search_term)).toContain("tankless water heater reviews");
    expect(neg.reading).toMatch(/^Searches these negatives block cost \$[\d.]+ .* in the 14 days before; \$0\.00/);
    expect(pause.measure).toBe("stopped");
    expect(pause.before.cost).toBeGreaterThan(0);
    expect(pause.rest_of_campaign.before.cost).toBeGreaterThanOrEqual(0);
    expect(budget).toMatchObject({ measure: "campaign", campaign: "Emergency Plumbing – Search" });
    expect(res.not_measured).toHaveLength(1);
    expect(r.json.caveats[0]).toContain("not cause and effect");

    // Undone proposals drop out.
    const u = (await call(token, "undo_changes", { proposal_id: p.proposal_id })).json;
    await call(token, "apply_changes", { proposal_id: u.proposal_id });
    expect((await call(token, "change_results", { customer_id: "0000000001" })).json.results.map((x: any) => x.proposal_id)).not.toContain(p.proposal_id);
  });

  it("change_results on a real account: waits 7 days, then reads Google for equal windows either side of the apply day", async () => {
    const p = (await call(token, "propose_changes", { customer_id: "1112223333", changes: [
      { type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "free", match_type: "PHRASE" }] },
    ] })).json;
    await call(token, "apply_changes", { proposal_id: p.proposal_id });
    const early = (await call(token, "change_results", { customer_id: "1112223333" })).json;
    expect(early.results).toEqual([]);
    expect(early.waiting[0].proposal_id).toBe(p.proposal_id);
    expect((await call(token, "change_history", { customer_id: "1112223333" })).json[0].change_results).toMatch(/^from \d{4}-\d{2}-\d{2}$/);

    db.prepare("UPDATE proposals SET applied_at = ? WHERE id = ?").run(now() - 20 * 86400, p.proposal_id);
    const queries: string[] = [];
    const real = ads.search.bind(ads);
    ads.search = async (cid: string, q: string) => {
      if (q.includes("FROM change_event")) {
        queries.push(q);
        const day = new Date(Date.now() - 12 * 86400_000).toISOString().slice(0, 10);
        return [{ changeEvent: { changeDateTime: `${day} 09:00:00.5`, changeResourceType: "CAMPAIGN", resourceChangeOperation: "UPDATE",
          changedFields: "status", clientType: "GOOGLE_ADS_WEB_CLIENT", campaign: "customers/1112223333/campaigns/10", newResource: { campaign: { status: "PAUSED" } } } }];
      }
      if (!q.includes("FROM search_term_view")) return real(cid, q);
      queries.push(q);
      const start = /BETWEEN '([\d-]+)'/.exec(q)![1]!;
      const isBefore = Date.parse(start) < (now() - 20 * 86400) * 1000;
      return isBefore
        ? [{ searchTermView: { searchTerm: "free invoice template" }, metrics: { costMicros: "12500000", clicks: "6", conversions: 0 } },
           { searchTermView: { searchTerm: "invoice software" }, metrics: { costMicros: "30000000", clicks: "9", conversions: 2 } }]
        : [{ searchTermView: { searchTerm: "invoice software" }, metrics: { costMicros: "28000000", clicks: "8", conversions: 2 } }];
    };
    try {
      const r = (await call(token, "change_results", { customer_id: "1112223333", proposal_id: p.proposal_id })).json;
      expect(queries).toHaveLength(3);  // before, after, and Google's change log for the after window
      expect(queries.filter((q) => q.includes("FROM search_term_view")).every((q) => q.includes("AND campaign.id IN (10)"))).toBe(true);
      expect(r.results[0].days_compared).toBe(19);
      expect(r.results[0].changes[0]).toMatchObject({ measure: "blocked", before: { cost: 12.5, clicks: 6 }, after: { cost: 0, clicks: 0 } });
      // Something else stopped the campaign 12 days ago, inside the after window: the result says so.
      const paused = new Date(Date.now() - 12 * 86400_000).toISOString().slice(0, 10);
      expect(r.results[0].changes[0].also_changed_after).toEqual({ notable: [{ date: paused, what: "campaign paused", by: "in Google Ads" }], other_changes: 0 });
      expect(r.results[0].changes[0].reading).toBe("Searches these negatives block cost $12.50 (6 clicks, 0 conversions) in the 19 days before; $0.00 (0 clicks) in the 19 days after."
        + ` Also in the after window: campaign paused on ${paused} in Google Ads, so the after figures aren't this change alone.`);
      expect((await call(token, "change_history", { customer_id: "1112223333" })).json[0].change_results).toBe("ready: call change_results");
    } finally {
      ads.search = real;
    }
  });

  it("logs each tool call by name, without arguments or results; for run_gaql only the query's shape", async () => {
    await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.id, campaign.name FROM campaign WHERE campaign.name = 'Secret Brand' AND campaign.id = 10" });
    const gaql = db.prepare("SELECT query_shape FROM tool_calls WHERE tool = 'run_gaql' ORDER BY id DESC LIMIT 1").get();
    expect(gaql).toEqual({ query_shape: "SELECT campaign.id, campaign.name FROM campaign WHERE campaign.name = ? AND campaign.id = ?" });
    const rows = db.prepare("SELECT * FROM tool_calls ORDER BY id").all() as any[];
    expect(JSON.stringify(rows)).not.toContain("Secret Brand");
    expect(rows.filter((r) => r.tool !== "run_gaql").every((r) => r.query_shape === null)).toBe(true);
    const tools = rows.map((r) => r.tool);
    expect(tools).toContain("account_overview");
    expect(tools).toContain("apply_changes");
    const overview = rows.find((r) => r.tool === "account_overview" && r.customer_id === "1112223333");
    expect(overview).toMatchObject({ ok: 1, error: null, customer_id: "1112223333" });
    expect(overview.client_id).toBeTruthy();
    expect(overview.bytes).toBeGreaterThan(0);
    const failed = rows.find((r) => r.ok === 0);
    expect(failed?.error).toBeTruthy();
    expect(failed?.error).not.toMatch(/^Error: /);
    expect(JSON.stringify(rows)).not.toContain("free invoice maker");
  });

  it("serves the admin site only on its own host, behind a Google sign-in for ADMIN_EMAILS", async () => {
    const admin = base.replace("localhost", "127.0.0.1");
    // The main site has no /admin at all.
    expect((await fetch(`${base}/admin`, { redirect: "manual" })).status).toBe(404);
    const gate = await fetch(`${admin}/`, { redirect: "manual" });
    expect(gate.status).toBe(302);
    expect(gate.headers.get("location")).toBe("/login");
    const login = await fetch(`${admin}/login`, { redirect: "manual" });
    const g = new URL(login.headers.get("location")!);
    expect(g.searchParams.get("scope")).toBe("openid email");
    // Google returns to the main site's registered callback, which forwards to the admin host.
    expect(g.searchParams.get("redirect_uri")).toBe(`${base}/oauth/google/callback`);
    // A callback reached without the browser that started the sign-in (a link someone was sent) is refused.
    const other = await fetch(`${admin}/login`, { redirect: "manual" });
    const otherState = new URL(other.headers.get("location")!).searchParams.get("state");
    expect((await fetch(`${admin}/callback?code=gcode&state=${otherState}`, { redirect: "manual" })).status).toBe(400);
    const cookie = await signIn(g, stateCookie(login));
    expect(cookie).toMatch(/^cs_admin=/);
    // The operator (ADMIN_EMAILS) is always left out of the numbers; a customer with the owner's scopes and a call shows.
    const owner = db.prepare("SELECT google_scopes FROM users WHERE email = 'owner@example.com'").get() as { google_scopes: string };
    db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at, google_scopes, enc_refresh) VALUES ('u_cust', 'sub-cust', 'customer@example.com', 'free', unixepoch(), ?, 'x')")
      .run(owner.google_scopes);
    db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes) VALUES (unixepoch(), 'u_cust', 'account_overview', '1112223333', 1, 5, 10)").run();
    // A check raised and a preview (0.44.1): the Checks and Previews cards, and the preview's account in Recent calls.
    db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes, flags) VALUES (unixepoch(), 'u_cust', 'account_overview', NULL, 1, 5, 10, 'preview:9998887777,conversions_stopped')").run();
    db.prepare("INSERT INTO account_previews (user_id, customer_id, at, kind) VALUES ('u_cust', '9998887777', unixepoch(), 'locked')").run();
    // The New tools card drops a tool 30 days after its release, so date one now: the seeded 2026-11-23 expired.
    expect(db.prepare("UPDATE tool_releases SET at = unixepoch() WHERE tool = 'performance_trend'").run().changes).toBe(1);
    const page = await fetch(`${admin}/`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    // Cut 2026-11-23 (operator reads this on a phone): charts, funnel, permissions, use by service, top tools.
    for (const gone of ["Top tools", "Connects by app", "Use by service", "Funnel", "Google permissions", "Calls per", 'href="/feedback', 'href="/activity']) expect(html).not.toContain(gone);
    expect(html).toMatch(/Checks<[\s\S]*Conversions stopped/);
    // New tools (2026-11-23): each tool shipped in the last 30 days, real use only.
    expect(html).toMatch(/New tools<[\s\S]*<code>performance_trend<\/code>/);
    expect(html).not.toContain("<code>conversions_stopped</code>");  // the label alone, not the flag name beside it
    expect(html).toMatch(/Account previews[\s\S]*plan full \(locked\)/);
    expect(html).toContain("customer@example.com");
    expect(html).not.toContain("owner@example.com</a>");   // only as the signed-in admin, never as a user
    expect(html).not.toContain("internal=1");
    // The other pages, and a user's own page with their Google permissions.
    const users = await (await fetch(`${admin}/users`, { headers: { cookie } })).text();
    expect(users).toContain("customer@example.com");
    expect(users).not.toContain("owner@example.com</a>");
    const id = users.match(/href="\/users\/([^"?]+)/)![1]!;
    // The list is users seen today; ?all=1 keeps everyone reachable.
    const seen = db.prepare("SELECT last_seen_at, created_at FROM users WHERE id = ?").get(id) as { last_seen_at: number | null; created_at: number };
    db.prepare("UPDATE users SET last_seen_at = ?, created_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 100 * 86400, 1, id);
    const idle = await (await fetch(`${admin}/users`, { headers: { cookie } })).text();
    expect(idle).not.toContain(`href="/users/${id}`);
    expect(idle).toContain('href="?all=1">all</a>');
    expect(await (await fetch(`${admin}/users?all=1`, { headers: { cookie } })).text()).toContain(`href="/users/${id}`);
    db.prepare("UPDATE users SET last_seen_at = ?, created_at = ? WHERE id = ?").run(seen.last_seen_at, seen.created_at, id);
    const one = await fetch(`${admin}/users/${id}`, { headers: { cookie } });
    expect(one.status).toBe(200);
    const detail = await one.text();
    expect(detail).toContain("Google permissions");
    expect(detail).toContain(`<span class="chip on">Google Ads</span>`);  // recorded from the scopes Google granted at sign-in
    expect(detail).toContain("account_overview");
    expect((await fetch(`${admin}/users/nope`, { headers: { cookie } })).status).toBe(404);
    // Errors tab (was Activity): only failed calls, grouped and one by one with who hit it; the old path redirects.
    db.prepare("INSERT INTO tool_calls (at, user_id, tool, customer_id, ok, ms, bytes, error) VALUES (unixepoch(), 'u_cust', 'run_gaql', '1112223333', 0, 5, 10, 'boom <b>')").run();
    const errors = await (await fetch(`${admin}/errors`, { headers: { cookie } })).text();
    expect(errors).toMatch(/Errors by message[\s\S]*boom &lt;b&gt;/);
    expect(errors).toMatch(/Each error[\s\S]*customer@example\.com/);
    expect(errors).not.toContain("<code>account_overview</code>");  // successful calls aren't listed
    const moved = await fetch(`${admin}/activity?days=30`, { headers: { cookie }, redirect: "manual" });
    expect(moved.headers.get("location")).toBe("/errors?days=30");
    expect((await fetch(`${admin}/feedback`, { headers: { cookie } })).status).toBe(404);
    // Charts (2026-12-09): the only tab with the 7/30/90 filter; the others show today and carry no filter.
    const charts = await (await fetch(`${admin}/charts?days=7`, { headers: { cookie } })).text();
    expect(charts).toMatch(/Signups per day[\s\S]*Active users per day[\s\S]*Calls per day[\s\S]*Changes applied per day/);
    expect(charts).toContain('<a class="on" href="?days=7">7d</a>');
    expect((charts.match(/class="chart"/g) ?? []).length).toBe(4);
    expect((charts.match(/<div class="(zero)?" style/g) ?? []).length).toBe(4 * 7);   // one bar per day, empty days drawn
    expect(await (await fetch(`${admin}/charts?days=1`, { headers: { cookie } })).text()).toContain('<a class="on" href="?days=30">30d</a>');
    expect((await (await fetch(`${admin}/charts?format=json`, { headers: { cookie } })).json()).days).toBe(30);
    expect(html).not.toContain("?days=");
    const revenue = await fetch(`${admin}/revenue`, { headers: { cookie } });
    expect(revenue.status).toBe(200);
    expect(await revenue.text()).toContain("Cancelled");
    // A Free user whose AI asked about plans is on the Users tab's warm list.
    db.prepare("INSERT INTO tool_calls (at, user_id, tool, ok, ms, bytes) VALUES (?, ?, 'billing', 1, 10, 10)").run(Math.floor(Date.now() / 1000), id);
    const asked = await (await fetch(`${admin}/users`, { headers: { cookie } })).text();
    expect(asked).toContain("Asked about plans");
    expect(asked.slice(asked.indexOf("Asked about plans"), asked.indexOf("Asked about plans") + 2000)).toContain(`href="/users/${id}`);
    // Users sized for a bigger plan than theirs by the ad accounts their login sees: 2–5 Pro, 6–25 Agency, 26+ Agency 75 (while
    // it's sold; otherwise Agency is 6+). Whenever last seen: no window.
    const fit = async () => { const h = await (await fetch(`${admin}/users`, { headers: { cookie } })).text();
      const at = (t: string) => h.includes(t) ? h.slice(h.indexOf(t), h.indexOf("</section>", h.indexOf(t))) : "";
      return { pro: at("<h2>Pro <"), agency: at("<h2>Agency <"), a75: at("<h2>Agency 75 <") }; };
    const was = (db.prepare("SELECT plan, ads_accounts, last_seen_at, created_at FROM users WHERE id = ?").get(id)) as
      { plan: string; ads_accounts: number | null; last_seen_at: number | null; created_at: number };
    db.prepare("UPDATE users SET plan = 'free', ads_accounts = 4, last_seen_at = ?, created_at = 1 WHERE id = ?")
      .run(Math.floor(Date.now() / 1000) - 100 * 86400, id);     // idle 100 days: off the users table, still a lead
    let f = await fit();
    expect(f.pro).toContain(`href="/users/${id}`);
    expect(f.agency).not.toContain(`href="/users/${id}`);
    db.prepare("UPDATE users SET ads_accounts = 30 WHERE id = ?").run(id);
    f = await fit();
    expect(f.a75).toBe("");                                   // Agency 75 not sold: Agency takes 6+
    expect(f.agency).toContain(`href="/users/${id}`);
    setAgency75(true);
    try {
      f = await fit();
      expect(f.agency).not.toContain(`href="/users/${id}`);
      expect(f.a75).toContain(`href="/users/${id}`);
      db.prepare("UPDATE users SET ads_accounts = 10 WHERE id = ?").run(id);
      f = await fit();
      expect(f.agency).toContain(`href="/users/${id}`);
      expect(f.a75).not.toContain(`href="/users/${id}`);
      db.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(id);   // paid, on a smaller plan: still listed
      expect((await fit()).agency).toContain(`href="/users/${id}`);
      db.prepare("UPDATE users SET plan = 'agency' WHERE id = ?").run(id); // already on it: not
      expect((await fit()).agency).not.toContain(`href="/users/${id}`);
    } finally { setAgency75(false); }
    db.prepare("UPDATE users SET plan = 'free', ads_accounts = 1 WHERE id = ?").run(id);
    f = await fit();
    expect(f.pro + f.agency).not.toContain(`href="/users/${id}`);
    db.prepare("UPDATE users SET plan = ?, ads_accounts = ?, last_seen_at = ?, created_at = ? WHERE id = ?")
      .run(was.plan, was.ads_accounts, was.last_seen_at, was.created_at, id);
    // The Cap tab: in the nav and rendered only with the change cap on.
    expect(await (await fetch(`${admin}/cap`, { headers: { cookie } })).text()).toContain("Cap is off.");
    setChangeCap(10);
    try {
      // Stopped by the cap before, nothing left in the window: no longer capped, so not listed (operator, 2026-12-28).
      db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at) VALUES ('rolled', 'g-rolled', 'rolled-off@example.com', 'free', ?)").run(was.created_at);
      db.prepare("INSERT INTO tool_calls (at, user_id, tool, ok, error, ms, bytes) VALUES (?, 'rolled', 'apply_changes', 1, 'Change limit: nothing was applied.', 5, 10)").run(Math.floor(Date.now() / 1000) - 86400);
      // At the cap and emailed: the table shows the day the email went.
      db.prepare("INSERT INTO users (id, google_sub, email, plan, created_at) VALUES ('capped', 'g-capped', 'capped@example.com', 'free', ?)").run(was.created_at);
      db.prepare(`INSERT INTO proposals (id, user_id, customer_id, changes, summary, status, created_at, applied_at) VALUES ('p-capped', 'capped', '1112223333', ?, 's', 'applied', ?, ?)`)
        .run(JSON.stringify(Array(10).fill({ type: "pause_campaign" })), Math.floor(Date.now() / 1000) - 60, Math.floor(Date.now() / 1000) - 60);
      const mailedAt = Math.floor(Date.now() / 1000) - 30;
      db.prepare("INSERT INTO email_log (user_id, kind, sent_at) VALUES ('capped', 'change_limit', ?)").run(mailedAt);
      const capHtml = await (await fetch(`${admin}/cap`, { headers: { cookie } })).text();
      expect(capHtml).toContain("At cap");
      expect(capHtml).toContain("At the cap");
      expect(capHtml).not.toContain("rolled-off@example.com");
      expect(capHtml).toContain("capped@example.com");
      expect(capHtml).toContain(` UTC">${new Date(mailedAt * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</span></td>`);
      db.prepare("DELETE FROM email_log WHERE user_id = 'capped'").run();
      db.prepare("DELETE FROM proposals WHERE user_id = 'capped'").run();
      db.prepare("DELETE FROM users WHERE id = 'capped'").run();
      db.prepare("DELETE FROM tool_calls WHERE user_id = 'rolled'").run();
      db.prepare("DELETE FROM users WHERE id = 'rolled'").run();
      expect(capHtml).toContain("Counting");
      expect(capHtml).toContain('href="/cap"');
      // First in the nav while the cap is on.
      expect(capHtml.indexOf('href="/cap"')).toBeLessThan(capHtml.indexOf('href="/"'));
    } finally { setChangeCap(null); }
    expect((await fetch(`${admin}/users`, { redirect: "manual" })).status).toBe(302);  // every page is behind sign-in
    // Announcements: preset cards; a preset's page previews it and has the Send button; a POST from another site is refused;
    // with no email configured, nothing can send.
    const postForm = (path: string, fields: Record<string, string>, origin = new URL(admin).origin) => fetch(`${admin}${path}`, { method: "POST", redirect: "manual",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    const list = await (await fetch(`${admin}/announcements`, { headers: { cookie } })).text();
    expect(list).toContain('href="/announcements/ga4-open"');
    const preset = await (await fetch(`${admin}/announcements/ga4-open`, { headers: { cookie } })).text();
    expect(preset).toContain("<li>Which landing pages");   // the rendered preview
    expect(preset).toMatch(/<button class="primary" disabled>Send to \d+ (person|people)<\/button>/);   // disabled: no email configured
    expect((await postForm("/announcements/ga4-open/send", { count: "0" }, "https://evil.test")).status).toBe(403);
    expect((await postForm("/announcements/ga4-open/send", { count: "999" })).status).toBe(400);   // not the list the page showed
    expect((await fetch(`${admin}/announcements/nope`, { headers: { cookie } })).status).toBe(404);
    // The operator's own account is internal: always hidden, so only the customer counts.
    const json = await (await fetch(`${admin}/?format=json`, { headers: { cookie } })).json();  // still served, just not linked
    expect(json.funnel.all.connected).toBe(1);
    // The admin host serves nothing else from the public site.
    expect((await fetch(`${admin}/privacy`)).status).toBe(404);
    expect((await fetch(`${admin}/.well-known/oauth-authorization-server`)).status).toBe(404);
    // A replayed state is refused; a forged cookie gets the sign-in redirect.
    expect((await fetch(`${admin}/callback?code=gcode&state=${g.searchParams.get("state")}`, { redirect: "manual" })).status).toBe(400);
    expect((await fetch(`${admin}/`, { headers: { cookie: "cs_admin=forged" }, redirect: "manual" })).status).toBe(302);
  });

  it("shows a connected user their plan and changes at /account, and disconnects from there", async () => {
    expect(await (await fetch(`${base}/account`)).text()).toContain("Sign in with Google");
    // The pricing CTA's sign-in link carries the upgrade intent; a plain visit's doesn't, and no cookie lingers.
    const intent = await fetch(`${base}/account?upgrade=1`);
    expect(await intent.text()).toContain('href="/account/login?next=upgrade"');
    expect(intent.headers.get("set-cookie")).toBeNull();
    const login = await fetch(`${base}/account/login`, { redirect: "manual" });
    const g = new URL(login.headers.get("location")!);
    expect(g.searchParams.get("scope")).toBe("openid email");
    const cookie = await signIn(g, stateCookie(login));
    expect(cookie).toMatch(/^cs_account=/);
    // A sign-in started from the upgrade screen comes back to /account?upgrade=1; an ordinary one to /account.
    const upLogin = await fetch(`${base}/account/login?next=upgrade`, { redirect: "manual" });
    const viaUpgrade = new URL(upLogin.headers.get("location")!);
    const back = await fetch(`${base}/oauth/google/callback?code=gcode&state=${viaUpgrade.searchParams.get("state")}`, { redirect: "manual" });
    const hop = await fetch(new URL(back.headers.get("location")!, base), { redirect: "manual", headers: { cookie: stateCookie(upLogin) } });
    expect(hop.headers.get("location")).toBe("/account?upgrade=1");
    // Plus too: its checkout was lost on the way back (2026-10-30).
    const plusLogin = await fetch(`${base}/account/login?next=plus`, { redirect: "manual" });
    const viaPlus = new URL(plusLogin.headers.get("location")!);
    const plusBack = await fetch(`${base}/oauth/google/callback?code=gcode&state=${viaPlus.searchParams.get("state")}`, { redirect: "manual" });
    const plusHop = await fetch(new URL(plusBack.headers.get("location")!, base), { redirect: "manual", headers: { cookie: stateCookie(plusLogin) } });
    expect(plusHop.headers.get("location")).toBe("/account?upgrade=plus");
    expect((await fetch(`${base}/account`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(html).toContain("Pro includes 2 logins and Agency 5");
    expect(html).not.toContain("/account/team/");  // Free, not invited: nothing to manage
    // Invited: the invitation comes before the upgrade buttons.
    db.prepare("INSERT INTO team_members (owner_id, email, invited_at) SELECT id, 'owner@example.com', unixepoch() FROM users LIMIT 1").run();
    const invited = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(invited.indexOf(">Join<")).toBeGreaterThan(0);
    expect(invited.indexOf(">Join<")).toBeLessThan(invited.indexOf("Upgrade to Pro"));
    db.prepare("DELETE FROM team_members").run();
    expect(html).toContain("owner@example.com");
    expect(html).toContain('class="pill undone"');
    expect(html).toContain("data-copy=\"Undo Camberstack proposal ");
    expect(html).toContain('Add 1 negative keyword');
    // An applied undo folds into the change it reversed instead of being its own entry.
    expect(html).not.toContain('Remove 1 negative keyword');
    // Disconnect needs the explicit confirmation.
    const noConfirm = await fetch(`${base}/account/disconnect`, { method: "POST", headers: { cookie }, redirect: "manual" });
    expect(noConfirm.status).toBe(303);
    expect(db.prepare("SELECT enc_refresh FROM users").get()).not.toMatchObject({ enc_refresh: null });
    // (Disconnecting for real would end the shared test user's connection; covered by the tool's own path.)
    expect((await fetch(`${base}/account`, { headers: { cookie: "cs_account=forged" } })).status).toBe(200);
    expect(await (await fetch(`${base}/account`, { headers: { cookie: "cs_account=forged" } })).text()).toContain("Sign in with Google");
  });

  it("lets an admin log in as a user from the admin site, without billing or disconnect", async () => {
    const admin = base.replace("localhost", "127.0.0.1");
    const alogin = await fetch(`${admin}/login`, { redirect: "manual" });
    const acookie = await signIn(new URL(alogin.headers.get("location")!), stateCookie(alogin));
    const id = ownerId();
    expect(await (await fetch(`${admin}/users/${id}`, { headers: { cookie: acookie } })).text()).toContain(`action="/users/${id}/login-as"`);
    const loginAs = (origin = new URL(admin).origin, cookie = acookie, who = id) =>
      fetch(`${admin}/users/${who}/login-as`, { method: "POST", redirect: "manual", headers: { cookie, origin } });
    // Only from the admin site's own pages, signed in, for a real user.
    expect((await loginAs("https://evil.test")).status).toBe(403);
    expect((await loginAs(undefined, "")).headers.get("location")).toBe("/login");
    expect((await loginAs(undefined, acookie, "nope")).status).toBe(404);

    const go = await loginAs();
    expect(go.status).toBe(303);
    const link = go.headers.get("location")!;
    expect(link).toMatch(new RegExp(`^${base}/account/lau\\?t=`));
    const hop = await fetch(link, { redirect: "manual" });
    expect(hop.status).toBe(302);
    expect(hop.headers.get("location")).toBe("/account");
    const cookie = hop.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).toMatch(/^cs_account=/);
    expect(hop.headers.get("set-cookie")).toContain("Max-Age=3600");
    // The link works once.
    expect((await fetch(link, { redirect: "manual" })).status).toBe(400);

    db.prepare("UPDATE users SET last_seen_at = 1 WHERE id = ?").run(id);
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id = ?").get(id)).toEqual({ last_seen_at: 1 });   // not "seen" by an admin's look
    expect(html).toContain("Logged in as owner@example.com");
    expect(html).toContain("as admin owner@example.com");
    expect(html).toContain('class="pill undone"');   // the user's own page, changes and all
    expect(html).not.toContain("Disconnect Google Ads");
    expect(html).not.toMatch(/\/(upgrade|billing)\?t=/);
    // No checkout either, and the disconnect POST is refused outright.
    expect((await fetch(`${base}/account?upgrade=1`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);
    const before = db.prepare("SELECT enc_refresh FROM users WHERE id = ?").get(id);
    const disc = await fetch(`${base}/account/disconnect`, { method: "POST", redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: "confirm=yes" });
    expect(disc.status).toBe(403);
    expect(db.prepare("SELECT enc_refresh FROM users WHERE id = ?").get(id)).toEqual(before);
    // Ending it returns to that user on the admin site and ends the session.
    const end = await fetch(`${base}/account/logout`, { method: "POST", headers: { cookie }, redirect: "manual" });
    expect(end.headers.get("location")).toBe(`${admin}/users/${id}`);
    expect(await (await fetch(`${base}/account`, { headers: { cookie } })).text()).toContain("Sign in with Google");

    // A link older than a minute is refused.
    const stale = new URL((await loginAs()).headers.get("location")!);
    db.prepare("UPDATE pending_auth SET created_at = created_at - 61 WHERE client_id = '__lau'").run();
    expect((await fetch(stale, { redirect: "manual" })).status).toBe(400);
  });

  it("takes feedback in the AI app with send_feedback, up to the daily limit, and doesn't log the message", async () => {
    db.exec("DELETE FROM feedback");
    const r = await call(token, "send_feedback", { kind: "idea", message: "  Please add Tag Manager  " });
    expect(r.json).toEqual({ sent: true, note: "Sent. Any reply goes to owner@example.com." });
    expect(db.prepare("SELECT email, kind, message, user_id FROM feedback").get()).toEqual({ email: "owner@example.com", kind: "idea", message: "Please add Tag Manager", user_id: ownerId() });
    expect(JSON.stringify(db.prepare("SELECT * FROM tool_calls WHERE tool = 'send_feedback'").all())).not.toContain("Tag Manager");
    expect((await call(token, "send_feedback", { message: "x" })).isError).toBe(true);
    for (let i = 0; i < 4; i++) await call(token, "send_feedback", { message: `note ${i}` });
    const over = await call(token, "send_feedback", { message: "one too many" });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("wasn't sent");
    expect((db.prepare("SELECT count(*) n FROM feedback").get() as { n: number }).n).toBe(5);
    db.exec("DELETE FROM feedback");
  });

  it("takes feedback at /feedback from a signed-in Google account", async () => {
    // Public page; sending needs a sign-in, and a POST without one stores nothing.
    const open = await (await fetch(`${base}/feedback`)).text();
    expect(open).toContain('href="/feedback/login"');
    const post = (cookie: string, fields: Record<string, string>) => fetch(`${base}/feedback`, { method: "POST", redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    expect((await post("", { kind: "bug", message: "no session" })).headers.get("location")).toBe("/feedback");
    expect(db.prepare("SELECT count(*) n FROM feedback").get()).toEqual({ n: 0 });

    const login = await fetch(`${base}/feedback/login`, { redirect: "manual" });
    const g = new URL(login.headers.get("location")!);
    expect(g.searchParams.get("scope")).toBe("openid email");
    const cookie = await signIn(g, stateCookie(login));
    expect(cookie).toMatch(/^cs_feedback=/);
    expect(await (await fetch(`${base}/feedback`, { headers: { cookie } })).text()).toContain("Sending as owner@example.com");

    expect((await post(cookie, { kind: "nonsense", message: "hi there" })).status).toBe(400);
    expect((await post(cookie, { kind: "idea", message: "x".repeat(5001) })).status).toBe(400);
    const sent = await post(cookie, { kind: "idea", message: "Please add <b>Microsoft Ads</b>" });
    expect(sent.headers.get("location")).toBe("/feedback?sent=1");
    expect(db.prepare("SELECT email, kind, message, user_id IS NOT NULL connected FROM feedback").get())
      .toEqual({ email: "owner@example.com", kind: "idea", message: "Please add <b>Microsoft Ads</b>", connected: 1 });
    // Five a day per sender.
    for (let i = 0; i < 4; i++) expect((await post(cookie, { kind: "other", message: `more ${i}` })).status).toBe(303);
    expect((await post(cookie, { kind: "other", message: "one too many" })).status).toBe(429);

    // Stored (and emailed); the admin site no longer lists it (2026-11-23).
    expect(db.prepare("SELECT kind FROM feedback WHERE message = ?").get("Please add <b>Microsoft Ads</b>")).toEqual({ kind: "idea" });
    db.prepare("DELETE FROM feedback").run();
  });

  it("pauses and re-enables a campaign, warning before it spends again; flags big budget increases", async () => {
    db.prepare("UPDATE users SET plan = 'pro'").run();  // the free applies were used up above
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };

    const pause = await propose([{ type: "pause_campaign", campaign_id: "10" }]);
    expect(pause.summary).toContain('Pause campaign "Search" (now ENABLED)');
    expect(pause.summary).not.toContain("⚠");
    await call(token, "apply_changes", { proposal_id: pause.proposal_id });
    expect(ads.campaignStatus).toBe("PAUSED");

    // Pausing again is already in place: a plain answer, not an error, and nothing stored.
    const again = await propose([{ type: "pause_campaign", campaign_id: "10" }]);
    expect(again.status).toBe("already in place");
    expect(again.proposal_id).toBeUndefined();

    const enable = await propose([{ type: "enable_campaign", campaign_id: "10" }]);
    expect(enable.summary).toContain("⚠ it starts spending again, up to an average of 20.00/day");
    await call(token, "apply_changes", { proposal_id: enable.proposal_id });
    expect(ads.campaignStatus).toBe("ENABLED");

    // Undo of the pause re-enables; undo of the enable pauses.
    const u = await call(token, "undo_changes", { proposal_id: enable.proposal_id });
    expect(u.json.summary).toContain('Pause campaign "Search"');
    await call(token, "apply_changes", { proposal_id: u.json.proposal_id });
    expect(ads.campaignStatus).toBe("PAUSED");

    const big = await propose([{ type: "set_daily_budget", campaign_id: "10", amount: 100 }]);
    expect(big.summary).toContain("from 20.00 to 100.00 ⚠ 5.0× the current budget");
    const small = await propose([{ type: "set_daily_budget", campaign_id: "10", amount: 30 }]);
    expect(small.summary).not.toContain("⚠");
  });

  it("warns with the budget and end date a proposal sets, not the ones it replaces; end dates undo", async () => {
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };
    expect(ads.campaignStatus).toBe("PAUSED");

    // Budget $20 live; the proposal lowers it to $10 and caps the run, then enables.
    const test = await propose([
      { type: "set_daily_budget", campaign_id: "10", amount: 10 },
      { type: "set_end_date", campaign_id: "10", end_date: "2030-01-31" },
      { type: "enable_campaign", campaign_id: "10" },
    ]);
    expect(test.summary).toContain('Set end date of campaign "Search" from no end date to 2030-01-31 (it stops serving after that day)');
    expect(test.summary).toContain("⚠ it starts spending again, up to an average of 10.00/day until 2030-01-31");
    expect(test.summary).not.toContain("20.00/day");
    const applied = await call(token, "apply_changes", { proposal_id: test.proposal_id });
    expect(applied.json.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    expect(ads.campaignEnd).toBe("2030-01-31 23:59:59");
    expect(ads.campaignStatus).toBe("ENABLED");

    // Setting the same date again is already in place.
    expect((await propose([{ type: "set_end_date", campaign_id: "10", end_date: "2030-01-31" }])).status).toBe("already in place");

    // Undo pauses, restores the budget and removes the end date (Google's 2037-12-30 stand-in).
    const u = await call(token, "undo_changes", { proposal_id: test.proposal_id });
    expect(u.json.summary).toContain("from 2030-01-31 to no end date");
    await call(token, "apply_changes", { proposal_id: u.json.proposal_id });
    expect(ads.campaignEnd).toBe("2037-12-30 23:59:59");
    expect(ads.campaignStatus).toBe("PAUSED");
  });

  it("applies a proposal of any age that still reads the same, and re-proposes one the account has moved under", async () => {
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };
    const status = (id: string) => (db.prepare("SELECT status FROM proposals WHERE id = ?").get(id) as { status: string }).status;
    const age = (id: string) => db.prepare("UPDATE proposals SET created_at = created_at - 3 * 86400 WHERE id = ?").run(id);
    const was = { status: ads.campaignStatus, end: ads.campaignEnd };
    ads.campaignStatus = "ENABLED";
    ads.campaignEnd = "2030-01-31 23:59:59";

    // Three days old, account unchanged: applied as approved.
    const old = await propose([{ type: "set_end_date", campaign_id: "10", end_date: "2031-06-30" }]);
    age(old.proposal_id);
    const done = await call(token, "apply_changes", { proposal_id: old.proposal_id });
    expect(done.isError).toBe(false);
    expect(done.json.status).toBe("applied");
    expect(ads.campaignEnd).toBe("2031-06-30 23:59:59");

    // The end date moved after proposing: what was approved ("from 2031-06-30") no longer holds. Nothing is written, and
    // the answer is a fresh proposal to approve, not an error.
    const moved = await propose([{ type: "set_end_date", campaign_id: "10", end_date: "2032-03-31" }]);
    expect(moved.summary).toContain("from 2031-06-30 to 2032-03-31");
    ads.campaignEnd = "2031-09-30 23:59:59";
    const again = await call(token, "apply_changes", { proposal_id: moved.proposal_id });
    expect(again.isError).toBe(false);
    expect(again.json).toMatchObject({ status: "needs approval", replaces: moved.proposal_id });
    expect(again.json.summary).toContain("from 2031-09-30 to 2032-03-31");
    expect(again.json.note).toContain(`apply_changes with ${again.json.proposal_id} only after they approve`);
    expect(ads.campaignEnd).toBe("2031-09-30 23:59:59");
    expect(status(moved.proposal_id)).toBe("discarded");
    expect((await call(token, "apply_changes", { proposal_id: moved.proposal_id })).text).toContain("already discarded");
    expect((await call(token, "apply_changes", { proposal_id: again.json.proposal_id })).json.status).toBe("applied");
    expect(ads.campaignEnd).toBe("2032-03-31 23:59:59");

    // Done meanwhile by someone else: nothing left to apply, also not an error.
    const pause = await propose([{ type: "pause_campaign", campaign_id: "10" }]);
    ads.campaignStatus = "PAUSED";
    const noop = await call(token, "apply_changes", { proposal_id: pause.proposal_id });
    expect(noop.isError).toBe(false);
    expect(noop.json.status).toBe("already in place");
    expect(status(pause.proposal_id)).toBe("discarded");

    ads.campaignStatus = was.status;
    ads.campaignEnd = was.end;
  });

  it("builds a paused campaign atomically, adds keywords, scopes its conversion goal, and undoes each", async () => {
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };
    const ad = { headlines: ["Cleaning Invoice Template", "Send It With a Pay Button", "Start Free"], descriptions: ["Fill it in free.", "Clients pay by card."],
      final_url: "https://example.com/cleaning", path1: "cleaning" };
    const campaign = { type: "create_campaign", name: "Cleaning Test", daily_budget: 20, end_date: "2030-12-03",
      negative_keywords: [{ text: "jobs", match_type: "PHRASE" }],
      sitelinks: [{ text: "Pricing", url: "https://example.com/pricing", description1: "Free to start", description2: "No card" }],
      ad_groups: [{ name: "Invoicing", default_max_cpc: 4, keywords: [{ text: "cleaning invoice", match_type: "PHRASE", max_cpc: 3 }], ads: [ad] }] };

    // Name clash and manual CPC with no bid are refused before anything is stored.
    await expect(propose([{ ...campaign, name: "Search" }])).rejects.toThrow('A campaign named "Search" already exists');
    await expect(propose([{ ...campaign, ad_groups: [{ ...campaign.ad_groups[0], default_max_cpc: undefined, keywords: [{ text: "x", match_type: "PHRASE" }] }] }]))
      .rejects.toThrow("Manual CPC needs a bid");
    // Repeated ad text is refused by name, before Google (whose DUPLICATE_ASSET names only the field) is asked; capitals differ, so they pass.
    const sent = ads.mutations.length;
    const twice = { ...ad, headlines: ["Start Free", "Start  Free ", "Pay By Card"], descriptions: ["Fill it in free.", "Clients pay by card."] };
    await expect(propose([{ ...campaign, ad_groups: [{ ...campaign.ad_groups[0], ads: [twice] }] }])).rejects.toThrow('"Start Free" is in this list twice');
    await expect(propose([{ type: "add_responsive_search_ad", ad_group_id: "20", ad: { ...ad, descriptions: ["Fill it in free.", "Fill it in free."] } }]))
      .rejects.toThrow('"Fill it in free." is in this list twice');
    expect(ads.mutations.length).toBe(sent);
    expect((await propose([{ type: "add_responsive_search_ad", ad_group_id: "20", ad: { ...ad, headlines: ["Start Free", "start free", "Pay By Card"] } }])).summary)
      .toContain("3 headlines");
    // A 4th enabled responsive search ad: Google's RESOURCE_LIMIT says nothing of why, so it's refused first, naming the ads to pause.
    ads.rsas = 3;
    const sentBefore = ads.mutations.length;
    await expect(propose([{ type: "add_responsive_search_ad", ad_group_id: "20", ad }]))
      .rejects.toThrow('already has 3 enabled responsive search ads, Google\'s limit is 3: 900 ("Ad 1"), 901 ("Ad 2"), 902 ("Ad 3"). Ask the user which to replace, propose pause_ad');
    expect(ads.mutations.length).toBe(sentBefore);
    ads.rsas = 1;

    const before = ads.mutations.length;
    const p = await propose([campaign]);
    expect(p.summary).toContain('Create Search campaign "Cleaning Test", PAUSED (nothing spends until you enable it): 20.00/day, manual CPC');
    expect(p.summary).toContain("ends 2030-12-03");
    expect(p.summary).toContain('"Invoicing" (1 keyword(s), bid 4.00, 1 ad(s) → https://example.com/cleaning)');
    // One atomic, dry-run request: budget → campaign (PAUSED) → criteria → sitelink → ad group → ad → keyword.
    const dry = ads.mutations.slice(before);
    expect(dry).toHaveLength(1);
    expect(dry[0]!.service).toBe("googleAds");
    expect(dry[0]!.validateOnly).toBe(true);
    const ops = dry[0]!.operations;
    expect(ops[1].campaignOperation.create).toMatchObject({ status: "PAUSED", campaignBudget: ops[0].campaignBudgetOperation.create.resourceName,
      endDateTime: "2030-12-03 23:59:59", geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" } });
    expect(ops.filter((o: any) => o.campaignCriterionOperation)).toHaveLength(3); // US, English, 1 negative
    expect(ops.find((o: any) => o.adGroupCriterionOperation).adGroupCriterionOperation.create.cpcBidMicros).toBe("3000000");

    const applied = await call(token, "apply_changes", { proposal_id: p.proposal_id });
    expect(applied.json.status).toBe("applied");
    const u = await call(token, "undo_changes", { proposal_id: p.proposal_id });
    expect(u.json.summary).toContain('Remove campaign "Cleaning Test" that Camberstack created ⚠');
    await call(token, "apply_changes", { proposal_id: u.json.proposal_id });
    expect(ads.removed).toContain("customers/1112223333/campaigns/501");

    // Keywords: duplicates of what's there are skipped; undo removes exactly what was added.
    const k = await propose([{ type: "add_keywords", ad_group_id: "20", keywords: [
      { text: "invoice", match_type: "BROAD" }, { text: "cleaning invoice", match_type: "PHRASE", max_cpc: 3 }] }]);
    expect(k.summary).toContain('Add 1 keyword(s) to ad group "AG" (campaign "Search"): "cleaning invoice" @ 3.00 (1 already present or repeated, skipped)');
    await call(token, "apply_changes", { proposal_id: k.proposal_id });
    const ku = await call(token, "undo_changes", { proposal_id: k.proposal_id });
    await call(token, "apply_changes", { proposal_id: ku.json.proposal_id });
    expect(ads.removed).toContain("customers/1112223333/adGroupCriteria/20~700");

    // Conversion goal: bid on SIGNUP only, undo restores PURCHASE.
    await expect(propose([{ type: "set_conversion_goal", campaign_id: "10", category: "PHONE_CALL_LEAD" }])).rejects.toThrow(/No PHONE_CALL_LEAD goal.*import_ga4_key_event/);
    const g = await propose([{ type: "set_conversion_goal", campaign_id: "10", category: "SIGNUP" }]);
    expect(g.summary).toContain('Campaign "Search" counts and bids on SIGNUP conversions only (was: PURCHASE, SIGNUP)');
    await call(token, "apply_changes", { proposal_id: g.proposal_id });
    expect(ads.goals).toEqual({ PURCHASE: false, SIGNUP: true });
    const gu = await call(token, "undo_changes", { proposal_id: g.proposal_id });
    await call(token, "apply_changes", { proposal_id: gu.json.proposal_id });
    expect(ads.goals).toEqual({ PURCHASE: true, SIGNUP: true });

    // A goal newer than the API version reads as UNKNOWN, resource name included; Google won't update it, so it is left alone (2026-11-13).
    ads.goals.UNKNOWN = true;
    try {
      const gx = await propose([{ type: "set_conversion_goal", campaign_id: "10", category: "SIGNUP" }]);
      expect(gx.summary).toContain("was: PURCHASE, SIGNUP) ⚠ 1 more goal(s)");
      await call(token, "apply_changes", { proposal_id: gx.proposal_id });
      expect(ads.goals).toEqual({ PURCHASE: false, SIGNUP: true, UNKNOWN: true });
      await expect(propose([{ type: "set_conversion_goal", campaign_id: "10", category: "UNKNOWN" }])).rejects.toThrow(/No UNKNOWN goal.*PURCHASE, SIGNUP\./);
    } finally { ads.goals = { PURCHASE: true, SIGNUP: true }; }

    // A goal Google won't turn on stays off with a ⚠; if it is the only target goal, nothing is proposed (2026-11-15).
    ads.goals = { PURCHASE: true, SIGNUP: false, CONTACT: false };
    ads.goalsRefused = ["SIGNUP"];
    try {
      await expect(propose([{ type: "set_conversion_goal", campaign_id: "10", category: "SIGNUP" }])).rejects.toThrow(/doesn't let the API turn on this campaign's SIGNUP goal.*Nothing was proposed/);
      const gc = await propose([{ type: "set_conversion_goal", campaign_id: "10", category: "CONTACT" }]);
      expect(gc.summary).toContain("counts and bids on CONTACT conversions only (was: PURCHASE)");
    } finally { ads.goals = { PURCHASE: true, SIGNUP: true }; ads.goalsRefused = []; }
  });

  it("builds paused Display, Demand Gen (YouTube) and Performance Max campaigns with uploaded images, and undoes them", async () => {
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };
    const PNG = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([n])]);
    const fetched: string[] = [];
    const real = io.fetchImage;
    // The landscape and square URLs differ but the logo repeats the square's bytes: one upload, not two.
    io.fetchImage = async (u: string) => { fetched.push(u); return PNG(u.includes("wide") ? 1 : 2); };
    try {
      const display = { type: "create_display_campaign", name: "Display Test", daily_budget: 10, max_cpc_ceiling: 0.8,
        ad_groups: [{ name: "Remarketing", ads: [{ headlines: ["Invoices that get paid"], long_headline: "Send an invoice with a pay button",
          descriptions: ["Clients pay by card."], business_name: "Acme", final_url: "https://example.com/",
          marketing_images: ["https://img.example.com/wide.png"], square_marketing_images: ["https://img.example.com/square.png"],
          square_logo_images: ["https://img.example.com/logo.png"] }] }] };
      await expect(propose([{ ...display, ad_groups: [{ ...display.ad_groups[0], ads: [{ ...display.ad_groups[0]!.ads[0], marketing_images: ["123"] }] }] }]))
        .rejects.toThrow("Image asset 123 isn't in this account");

      const before = ads.mutations.length;
      const d = await propose([display]);
      expect(d.summary).toContain('Create Display campaign "Display Test", PAUSED (nothing spends until you enable it): 10.00/day, maximize clicks (max 0.80/click)');
      expect(d.summary).toContain("2 image(s) to upload");
      const ops = ads.mutations[before]!.operations;
      expect(ads.mutations[before]!.validateOnly).toBe(true);
      expect(ops[1].campaignOperation.create).toMatchObject({ status: "PAUSED", advertisingChannelType: "DISPLAY", targetSpend: { cpcBidCeilingMicros: "800000" } });
      expect(ops.filter((o: any) => o.assetOperation)).toHaveLength(2);
      expect(ops.find((o: any) => o.adGroupOperation).adGroupOperation.create.type).toBe("DISPLAY_STANDARD");
      const rda = ops.find((o: any) => o.adGroupAdOperation).adGroupAdOperation.create.ad.responsiveDisplayAd;
      expect(rda.squareLogoImages[0].asset).toBe(rda.squareMarketingImages[0].asset);
      expect(rda.marketingImages[0].asset).not.toBe(rda.squareMarketingImages[0].asset);
      expect(rda).toMatchObject({ longHeadline: { text: "Send an invoice with a pay button" }, businessName: "Acme" });

      const applied = await call(token, "apply_changes", { proposal_id: d.proposal_id });
      expect(applied.json.status).toBe("applied");
      const u = await call(token, "undo_changes", { proposal_id: d.proposal_id });
      expect(u.json.summary).toContain('Remove campaign "Display Test" that Camberstack created');

      // Demand Gen: targeting goes on the ad group; YouTube URLs and ids resolve to one video asset.
      const dg = await propose([{ type: "create_demand_gen_campaign", name: "YouTube Test", daily_budget: 15,
        ad_groups: [{ name: "Explainer", ads: [{ videos: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
          headlines: ["Invoices that get paid"], long_headlines: ["Send an invoice with a pay button"], descriptions: ["Clients pay by card."],
          business_name: "Acme", logo_image: "https://img.example.com/logo.png", final_url: "https://example.com/" }] }] }]);
      expect(dg.summary).toContain('Create Demand Gen (YouTube video ads) campaign "YouTube Test", PAUSED (nothing spends until you enable it): 15.00/day, maximize conversions');
      expect(dg.summary).toContain("Google may lay text from the ad over the videos");
      expect(dg.summary).toContain("⚠ bidding for conversions needs working conversion tracking");
      const gops = ads.mutations.at(-1)!.operations;
      expect(gops[1].campaignOperation.create).toMatchObject({ advertisingChannelType: "DEMAND_GEN", maximizeConversions: {} });
      expect(gops.filter((o: any) => o.campaignCriterionOperation)).toHaveLength(0);
      expect(gops.filter((o: any) => o.adGroupCriterionOperation)).toHaveLength(2);  // US + English on the ad group
      const vids = gops.filter((o: any) => o.assetOperation?.create.type === "YOUTUBE_VIDEO");
      expect(vids).toHaveLength(1);
      const ad = gops.find((o: any) => o.adGroupAdOperation).adGroupAdOperation.create.ad;
      expect(ad.name).toBe("Video ad 1");
      expect(ad.demandGenVideoResponsiveAd.videos).toEqual([{ asset: vids[0].assetOperation.create.resourceName }, { asset: vids[0].assetOperation.create.resourceName }]);
      await expect(propose([{ type: "create_demand_gen_campaign", name: "Bad", daily_budget: 5, ad_groups: [{ name: "x", ads: [{ ...{ headlines: ["a"], long_headlines: ["b"],
        descriptions: ["c"], business_name: "d", logo_image: "https://img.example.com/logo.png", final_url: "https://example.com/" }, videos: ["https://vimeo.com/123"] }] }] }]))
        .rejects.toThrow("isn't a YouTube video id or URL");

      // Performance Max: business name + logo on the campaign (brand guidelines), the rest on the asset group,
      // and text shared between two asset groups is one asset.
      const group = (name: string) => ({ name, final_url: "https://example.com/", headlines: ["Invoices that get paid", "Pay by card", "Start free"],
        long_headlines: ["Send an invoice with a pay button"], descriptions: ["Clients pay by card.", "Free to start."],
        marketing_images: ["https://img.example.com/wide.png"], square_marketing_images: ["https://img.example.com/square.png"] });
      await expect(propose([{ type: "create_performance_max_campaign", name: "P", daily_budget: 5, bidding: "MAXIMIZE_CONVERSION_VALUE", target_cpa: 9,
        business_name: "Acme", logo_images: ["https://img.example.com/logo.png"], asset_groups: [group("a")] }])).rejects.toThrow("target_cpa only goes with MAXIMIZE_CONVERSIONS");
      const pm = await propose([{ type: "create_performance_max_campaign", name: "PMax Test", daily_budget: 25, target_cpa: 12, business_name: "Acme",
        logo_images: ["https://img.example.com/logo.png"], asset_groups: [group("Invoicing"), { ...group("Payments"), videos: ["dQw4w9WgXcQ"] }] }]);
      expect(pm.summary).toContain('Create Performance Max campaign "PMax Test", PAUSED (nothing spends until you enable it): 25.00/day, maximize conversions (target 12.00/conversion)');
      expect(pm.summary).toContain("⚠ bidding for conversions needs working conversion tracking");
      const pops = ads.mutations.at(-1)!.operations;
      expect(pops[1].campaignOperation.create).toMatchObject({ advertisingChannelType: "PERFORMANCE_MAX", brandGuidelinesEnabled: true,
        maximizeConversions: { targetCpaMicros: "12000000" } });
      expect(pops.filter((o: any) => o.campaignAssetOperation).map((o: any) => o.campaignAssetOperation.create.fieldType)).toEqual(["BUSINESS_NAME", "LOGO"]);
      expect(pops.filter((o: any) => o.assetGroupOperation)).toHaveLength(2);
      expect(pops.filter((o: any) => o.assetOperation?.create.textAsset)).toHaveLength(7);  // 3 + 1 + 2 shared texts, plus the business name
      const links = pops.filter((o: any) => o.assetGroupAssetOperation).map((o: any) => o.assetGroupAssetOperation.create.fieldType);
      expect(links.filter((f: string) => f === "HEADLINE")).toHaveLength(6);
      expect(links).toContain("YOUTUBE_VIDEO");
      expect(links).not.toContain("BUSINESS_NAME");
      // Every asset is created before anything links to it.
      const firstLink = pops.findIndex((o: any) => o.campaignAssetOperation || o.assetGroupAssetOperation);
      expect(pops.slice(firstLink).some((o: any) => o.assetOperation)).toBe(false);
      await call(token, "apply_changes", { proposal_id: pm.proposal_id });
      const pu = await call(token, "undo_changes", { proposal_id: pm.proposal_id });
      expect(pu.json.summary).toContain('Remove campaign "PMax Test" that Camberstack created');
      // Applying a removal offers no undo: a removed campaign can't come back.
      const removed = await call(token, "apply_changes", { proposal_id: pu.json.proposal_id });
      expect(removed.json.status).toBe("applied");
      expect(removed.json.undo).toBeUndefined();
    } finally {
      io.fetchImage = real;
    }
  });

  it("tunes bids, ads, bidding, URL suffix and conversion actions, each with an undo", async () => {
    const propose = async (changes: object[]) => { const r = await call(token, "propose_changes", { customer_id: "1112223333", changes }); if (r.isError) throw new Error(r.text); return r.json; };
    const last = () => ads.mutations.filter((m) => !m.validateOnly).at(-1)!;
    const applyUndo = async (id: string) => {
      await call(token, "apply_changes", { proposal_id: id });
      const u = await call(token, "undo_changes", { proposal_id: id });
      return u.json;
    };

    const bid = await propose([{ type: "set_ad_group_bid", ad_group_id: "20", max_cpc: 3 }]);
    expect(bid.summary).toContain('Set default max CPC of ad group "AG" (campaign "Search") from 1.00 to 3.00 ⚠ 3.0× the current bid');
    const bidUndo = await applyUndo(bid.proposal_id);
    expect(bidUndo.summary).toContain("from 3.00 to 1.00");
    await call(token, "apply_changes", { proposal_id: bidUndo.proposal_id });
    expect(ads.agBid).toBe("1000000");

    const kw = await propose([{ type: "set_keyword_bid", ad_group_id: "20", criterion_id: "30", max_cpc: 2 }]);
    expect(kw.summary).toContain("from the ad group's 1.00 to 2.00");
    const kwUndo = await applyUndo(kw.proposal_id);
    expect(kwUndo.summary).toContain("to the ad group's 1.00");
    await call(token, "apply_changes", { proposal_id: kwUndo.proposal_id });
    expect(last().operations[0]).toEqual({ update: { resourceName: "customers/1112223333/adGroupCriteria/20~30" }, updateMask: "cpc_bid_micros" });  // cleared

    // A Shopping product group's criterion_id passed as a keyword's (2026-11-17: crashed reading keyword.text). Each keyword change says so.
    for (const change of [{ type: "set_keyword_bid", max_cpc: 2 }, { type: "pause_keyword" }, { type: "enable_keyword" }, { type: "delete_keyword" }]) {
      const r = await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ ...change, ad_group_id: "20", criterion_id: "99" }] });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Keyword 99 not found in ad group 20");
      expect(r.text).toContain("For a product group's bid, use set_product_group_bid");
    }

    // Shopping product group bids (0.43.0), named by what the group selects, with an undo.
    const pg = await propose([{ type: "set_product_group_bid", ad_group_id: "20", criterion_id: "99", max_cpc: 0.8 }]);
    expect(pg.summary).toContain('Set max CPC of product group brand "Acme" in ad group "AG" from 0.50 to 0.80');
    expect(pg.summary).not.toContain("⚠");
    const pgUndo = await applyUndo(pg.proposal_id);
    expect(ads.pgBid).toBe("800000");
    expect(pgUndo.summary).toContain("from 0.80 to 0.50");
    await call(token, "apply_changes", { proposal_id: pgUndo.proposal_id });
    expect(ads.pgBid).toBe("500000");
    ads.shoppingBidding = "TARGET_ROAS";
    expect((await propose([{ type: "set_product_group_bid", ad_group_id: "20", criterion_id: "99", max_cpc: 0.6 }])).summary)
      .toContain('⚠ campaign "Shopping" bids automatically (target roas), so Google ignores product group bids');
    ads.shoppingBidding = "MANUAL_CPC";
    const pgErr = async (criterion_id: string) => (await call(token, "propose_changes", { customer_id: "1112223333",
      changes: [{ type: "set_product_group_bid", ad_group_id: "20", criterion_id, max_cpc: 1 }] })).text;
    expect(await pgErr("98")).toContain("is split into smaller groups, and only those hold bids");
    expect(await pgErr("30")).toContain("Product group 30 not found in ad group 20");

    const ad = await propose([{ type: "pause_ad", ad_group_id: "20", ad_id: "40" }]);
    expect(ad.summary).toContain('Pause ad 40 (→ https://example.com/old) in ad group "AG"');

    const strat = await propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "MAXIMIZE_CLICKS", max_cpc_ceiling: 4 }]);
    expect(strat.summary).toContain('from manual CPC to maximize clicks (max 4.00/click) ⚠ Google re-learns');
    const stratUndo = await applyUndo(strat.proposal_id);
    expect(stratUndo.summary).toContain("back to manual CPC");
    await call(token, "apply_changes", { proposal_id: stratUndo.proposal_id });
    expect(last().operations[0]).toMatchObject({ update: { manualCpc: { enhancedCpcEnabled: false } }, updateMask: "manual_cpc.enhanced_cpc_enabled" });

    // Off maximize conversion value: undo restores it with its target ROAS.
    ads.bidding = { biddingStrategyType: "MAXIMIZE_CONVERSION_VALUE", maximizeConversionValue: { targetRoas: 4 } };
    const mcv = await propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "MAXIMIZE_CONVERSIONS" }]);
    expect(mcv.summary).toContain("from maximize conversion value (target ROAS 400%) to maximize conversions");
    const mcvUndo = await applyUndo(mcv.proposal_id);
    expect(mcvUndo.summary).toContain("back to maximize conversion value (target ROAS 400%)");
    await call(token, "apply_changes", { proposal_id: mcvUndo.proposal_id });
    expect(last().operations[0]).toMatchObject({ update: { maximizeConversionValue: { targetRoas: 4 } }, updateMask: "maximize_conversion_value.target_roas" });
    ads.bidding = undefined;

    // Target impression share (top of page): Search only, needs a share, and undo restores the old ceiling.
    ads.bidding = { biddingStrategyType: "TARGET_SPEND", targetSpend: { cpcBidCeilingMicros: "6000000" } };
    const tis = await propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "TARGET_IMPRESSION_SHARE", target_impression_share: 70, max_cpc_ceiling: 15 }]);
    expect(tis.summary).toContain("from maximize clicks (max 6.00/click) to target impression share (70% top of page, max 15.00/click)");
    await call(token, "apply_changes", { proposal_id: tis.proposal_id });
    expect(last().operations[0]).toEqual({ update: { resourceName: "customers/1112223333/campaigns/10",
      targetImpressionShare: { location: "TOP_OF_PAGE", locationFractionMicros: "700000", cpcBidCeilingMicros: "15000000" } },
      updateMask: "target_impression_share.location,target_impression_share.location_fraction_micros,target_impression_share.cpc_bid_ceiling_micros" });
    const tisUndo = (await call(token, "undo_changes", { proposal_id: tis.proposal_id })).json;
    expect(tisUndo.summary).toContain("back to maximize clicks (max 6.00/click)");
    await expect(propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "TARGET_IMPRESSION_SHARE" }])).rejects.toThrow("needs target_impression_share");
    await expect(propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "MAXIMIZE_CLICKS", target_impression_share: 50 }])).rejects.toThrow("only apply to TARGET_IMPRESSION_SHARE");
    // Off target impression share: undo puts back where, how much and the ceiling.
    ads.bidding = { biddingStrategyType: "TARGET_IMPRESSION_SHARE",
      targetImpressionShare: { location: "ABSOLUTE_TOP_OF_PAGE", locationFractionMicros: "955000", cpcBidCeilingMicros: "2000000" } };
    const offTis = await propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "MANUAL_CPC" }]);
    expect(offTis.summary).toContain("from target impression share (95.5% absolute top of page, max 2.00/click) to manual CPC");
    const offTisUndo = await applyUndo(offTis.proposal_id);
    await call(token, "apply_changes", { proposal_id: offTisUndo.proposal_id });
    expect(last().operations[0]).toMatchObject({ update: { targetImpressionShare: { location: "ABSOLUTE_TOP_OF_PAGE", locationFractionMicros: "955000", cpcBidCeilingMicros: "2000000" } } });
    ads.bidding = undefined;

    // On a shared (portfolio) strategy: one campaign moves off it, and undo puts it back on.
    ads.portfolio = { id: "88", cpa: "30000000" };
    const off = await propose([{ type: "set_bidding_strategy", campaign_id: "10", strategy: "MAXIMIZE_CLICKS" }]);
    expect(off.summary).toContain('from shared strategy "Shared tCPA" to maximize clicks (this campaign only; 1 other campaign stays on "Shared tCPA")');
    const offUndo = await applyUndo(off.proposal_id);
    expect(offUndo.summary).toContain('back to shared strategy "Shared tCPA"');
    await call(token, "apply_changes", { proposal_id: offUndo.proposal_id });
    expect(last().operations[0]).toEqual({ update: { resourceName: "customers/1112223333/campaigns/10", biddingStrategy: "customers/1112223333/biddingStrategies/88" }, updateMask: "bidding_strategy" });
    // The shared strategy itself: every campaign on it is named, and undo restores the old target.
    const sh = await propose([{ type: "set_shared_bid_strategy", bidding_strategy_id: "88", target_cpa: 40 }]);
    expect(sh.summary).toContain('Change shared bid strategy "Shared tCPA": target CPA 30.00 → 40.00 ⚠ applies to every campaign on it (2): "Search", "Brand"');
    await call(token, "apply_changes", { proposal_id: sh.proposal_id });
    expect(last()).toMatchObject({ service: "biddingStrategies", operations: [{ update: { resourceName: "customers/1112223333/biddingStrategies/88",
      targetCpa: { targetCpaMicros: "40000000" } }, updateMask: "target_cpa.target_cpa_micros" }] });
    const shUndo = (await call(token, "undo_changes", { proposal_id: sh.proposal_id })).json;
    expect(shUndo.summary).toContain('Set shared bid strategy "Shared tCPA" back to target CPA 30.00');
    await call(token, "apply_changes", { proposal_id: shUndo.proposal_id });
    expect(last().operations[0]).toEqual({ update: { resourceName: "customers/1112223333/biddingStrategies/88", targetCpa: { targetCpaMicros: "30000000" } },
      updateMask: "target_cpa.target_cpa_micros" });
    await expect(propose([{ type: "set_shared_bid_strategy", bidding_strategy_id: "88", target_roas: 4 }])).rejects.toThrow("TARGET_CPA, which has no target_roas. It takes: target_cpa, max_cpc_ceiling");
    await expect(propose([{ type: "set_shared_bid_strategy", bidding_strategy_id: "99", target_cpa: 4 }])).rejects.toThrow("not found");
    ads.portfolio = undefined;

    // Creating a shared strategy and moving a campaign onto it is one atomic request; undo moves it back, then removes the strategy.
    const mk = await propose([{ type: "create_shared_bid_strategy", name: "Solar tCPA", strategy: "TARGET_CPA", target_cpa: 25, campaign_ids: ["10"] }]);
    expect(mk.summary).toContain('Create shared bid strategy "Solar tCPA" (target CPA 25.00) and move 1 campaign onto it: "Search" (from manual CPC) ⚠');
    await call(token, "apply_changes", { proposal_id: mk.proposal_id });
    expect(last()).toMatchObject({ service: "googleAds", operations: [
      { biddingStrategyOperation: { create: { resourceName: "customers/1112223333/biddingStrategies/-1", name: "Solar tCPA", targetCpa: { targetCpaMicros: "25000000" } } } },
      { campaignOperation: { update: { resourceName: "customers/1112223333/campaigns/10", biddingStrategy: "customers/1112223333/biddingStrategies/-1" }, updateMask: "bidding_strategy" } }] });
    const created = "customers/1112223333/biddingStrategies/500";
    ads.strategyCampaigns = [{ id: "10", name: "Search" }, { id: "12", name: "Other" }];
    expect((await call(token, "undo_changes", { proposal_id: mk.proposal_id })).text).toContain('now also used by "Other"');  // someone else's campaign: refuse
    ads.strategyCampaigns = [{ id: "10", name: "Search" }];
    const mkUndo = (await call(token, "undo_changes", { proposal_id: mk.proposal_id })).json;
    expect(mkUndo.summary).toContain('Remove shared bid strategy "Solar tCPA" that Camberstack created, moving "Search" back to manual CPC');
    await call(token, "apply_changes", { proposal_id: mkUndo.proposal_id });
    expect(last().operations).toEqual([
      { campaignOperation: { update: { resourceName: "customers/1112223333/campaigns/10", manualCpc: { enhancedCpcEnabled: false } }, updateMask: "manual_cpc.enhanced_cpc_enabled" } },
      { biddingStrategyOperation: { remove: created } }]);
    ads.strategyCampaigns = undefined;
    await expect(propose([{ type: "create_shared_bid_strategy", name: "Taken", strategy: "MAXIMIZE_CLICKS" }])).rejects.toThrow("already exists");
    await expect(propose([{ type: "create_shared_bid_strategy", name: "X", strategy: "TARGET_ROAS" }])).rejects.toThrow("TARGET_ROAS needs target_roas");
    await expect(propose([{ type: "create_shared_bid_strategy", name: "X", strategy: "MAXIMIZE_CLICKS", target_cpa: 5 }])).rejects.toThrow("MAXIMIZE_CLICKS has no target_cpa");

    const sfx = await propose([{ type: "set_url_suffix", campaign_id: "10", suffix: "?utm_source=google&utm_term={keyword}" }]);
    expect(sfx.summary).toContain('from none to "utm_source=google&utm_term={keyword}"');

    // The EU political ads declaration: Google refuses every change to an account with an undeclared campaign (prod, 2026-10-22).
    // A first declaration can't be undone (Google has no "not declared" to go back to); a changed one can.
    const eu = await propose([{ type: "set_eu_political_advertising", campaign_id: "10", contains_eu_political_advertising: false }]);
    expect(eu.summary).toContain('Declare that campaign "Search" does not contain EU political advertising (was: not declared)');
    expect(eu.summary).not.toContain("⚠");
    const euApplied = (await call(token, "apply_changes", { proposal_id: eu.proposal_id })).json;
    expect(last().operations).toEqual([{ update: { resourceName: "customers/1112223333/campaigns/10",
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING" }, updateMask: "contains_eu_political_advertising" }]);
    expect(euApplied.undo).toBeUndefined();
    expect((await call(token, "undo_changes", { proposal_id: eu.proposal_id })).text).toContain("Nothing to undo");
    expect((await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ type: "set_eu_political_advertising", campaign_id: "10",
      contains_eu_political_advertising: false }] })).text).toContain("already in place");
    const euYes = await propose([{ type: "set_eu_political_advertising", campaign_id: "10", contains_eu_political_advertising: true }]);
    expect(euYes.summary).toContain('contains EU political advertising (was: does not contain) ⚠ Google no longer runs political ads in the EU');
    const euBack = await applyUndo(euYes.proposal_id);
    expect(ads.euPolitical).toBe("CONTAINS_EU_POLITICAL_ADVERTISING");
    expect(euBack.summary).toContain('does not contain EU political advertising (was: contains)');
    await call(token, "apply_changes", { proposal_id: euBack.proposal_id });
    expect(ads.euPolitical).toBe("DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");

    // Google refuses the change for want of the declaration: the undeclared campaigns are named, so the AI can propose them.
    const neg = { customer_id: "1112223333", changes: [{ type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "eu", match_type: "PHRASE" }] }] };
    ads.euBlock = [{ id: "10", name: "Search" }];
    const named = (await call(token, "propose_changes", neg)).text;
    expect(named).toContain('Not declared yet: "Search" (id 10)');
    expect(named).toContain("propose set_eu_political_advertising");
    // Google's other code for the same wall came through bare, and a model took three tries to find its way (prod, 2026-10-31).
    ads.euCode = "MISSING_EU_POLITICAL_ADVERTISING_SELF_DECLARATION";
    const other = (await call(token, "propose_changes", neg)).text;
    ads.euCode = "EU_POLITICAL_ADVERTISING_DECLARATION_REQUIRED";
    expect(other).toContain("MISSING_EU_POLITICAL_ADVERTISING_SELF_DECLARATION");
    expect(other).toContain('Not declared yet: "Search" (id 10)');
    // None reads as missing, yet Google still refuses (prod, 2026-10-22): the AI was left with nothing to propose and stopped.
    // Now it's told the user must answer in Google Ads, and the account state goes to Bugsink.
    ads.euBlock = [];
    const none = (await call(token, "propose_changes", neg)).text;
    ads.euBlock = undefined;
    expect(none).toContain("No campaign shows as missing it through the API");
    expect(none).toContain("in Google Ads");
    expect(none).not.toContain("propose set_eu_political_advertising");
    expect(reportBug).toHaveBeenCalledWith(expect.stringContaining("customer 1112223333, account DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING; "
      + "campaigns not declared: none"), "propose_changes");

    // A campaign type with no keywords is refused up front, saying why (a user hit Google's bare refusal twice, 2026-11-13/14).
    ads.channel = "SMART";
    const smart = (await call(token, "propose_changes", neg)).text;
    expect(smart).toContain('Campaign "Search" is a SMART campaign, and Google doesn\'t take negative keywords there');
    expect(smart).toContain("Keyword themes");
    // A type we don't know about yet: Google's refusal now names the campaign's type, so the AI stops retrying it.
    ads.channel = "DEMAND_GEN";
    ads.contextRefusal = true;
    const ctx = (await call(token, "propose_changes", neg)).text;
    ads.contextRefusal = false;
    ads.channel = "SEARCH";
    expect(ctx).toContain("OPERATION_NOT_PERMITTED_FOR_CONTEXT");
    expect(ctx).toContain('"Search" (id 10) is DEMAND_GEN');
    expect(ctx).toContain("don't retry the same change on that campaign");

    const ca = await propose([{ type: "create_conversion_action", name: "Provider signup", category: "SIGNUP" }]);
    expect(ca.summary).toContain('Create conversion action "Provider signup" (SIGNUP, uploaded click ids, one per click, primary) ⚠');
    // Calls from ads: what a clinic's user built by hand when Google's own call action couldn't be recounted (2026-10-26).
    const calls = await propose([{ type: "create_conversion_action", name: "Calls from ads", category: "PHONE_CALL_LEAD", source: "AD_CALL" }]);
    expect(calls.summary).toContain('Create conversion action "Calls from ads" (PHONE_CALL_LEAD, calls from ads lasting 60s or more, one per click, primary)');
    expect(ads.mutations.at(-1)!.operations[0].create).toMatchObject({ type: "AD_CALL", phoneCallDurationSeconds: "60", countingType: "ONE_PER_CLICK", valueSettings: { alwaysUseDefaultValue: true } });
    expect((await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ type: "create_conversion_action", name: "x", category: "SIGNUP", call_min_seconds: 30 }] })).text)
      .toContain("only for AD_CALL and WEBSITE_CALL");
    const cnt = await propose([{ type: "set_conversion_counting", conversion_action_id: "77", counting: "ONE_PER_CLICK" }]);
    expect(cnt.summary).toContain('"Signup" to count one conversion per click (was MANY_PER_CLICK)');
    // A GA4 import keeps its own Count in Google Ads, which only its UI changes: refused before Google is asked, with where.
    const ga4Counting = async () => (await call(token, "propose_changes", { customer_id: "1112223333",
      changes: [{ type: "set_conversion_counting", conversion_action_id: "78", counting: "ONE_PER_CLICK" }] })).text;
    ga.keyEvents = [{ name: "properties/321/keyEvents/9", eventName: "generate_lead", countingMethod: "ONCE_PER_SESSION" }];
    const ga4Count = await ga4Counting();
    expect(ga4Count).toContain('"Site (web) generate_lead" is imported (GOOGLE_ANALYTICS_4_CUSTOM)');
    expect(ga4Count).toContain('Goals → Conversions → Summary → "Site (web) generate_lead" → Edit settings → Count → One');
    expect(ga4Count).not.toContain("already in place");
    ga.keyEvents = [];
    expect(await ga4Counting()).toContain("isn't a key event in GA4 property 321 now");

    // Removing a conversion action: Google can't restore it, so it says so and offers no undo; a GA4 import's undo imports it again.
    const rm = await propose([{ type: "remove_conversion_action", conversion_action_id: "77" }]);
    expect(rm.summary).toContain('Remove conversion action "Signup" (secondary); its past conversions stay in reports ⚠ Google can\'t restore');
    expect(ads.mutations.at(-1)!.operations).toEqual([{ remove: "customers/1112223333/conversionActions/77" }]);
    const rmApplied = (await call(token, "apply_changes", { proposal_id: rm.proposal_id })).text;
    expect(rmApplied).not.toContain("undo_changes");
    const rmGa4 = await propose([{ type: "remove_conversion_action", conversion_action_id: "78" }]);
    expect(rmGa4.summary).not.toContain("⚠");
    await call(token, "apply_changes", { proposal_id: rmGa4.proposal_id });
    expect((await call(token, "undo_changes", { proposal_id: rmGa4.proposal_id })).text).toContain("Import GA4 key event");
    // Google's own conversion actions are read-only: refused before Google is asked, saying where it can be changed.
    const before = ads.mutations.length;
    const rmManaged = (await call(token, "propose_changes", { customer_id: "1112223333", changes: [{ type: "remove_conversion_action", conversion_action_id: "79" }] })).text;
    expect(rmManaged).toContain('"Local actions - Directions" is one Google creates and manages (GOOGLE_HOSTED)');
    expect(rmManaged).toContain("Goals → Conversions");
    expect(ads.mutations.length).toBe(before);
    // An undo of a create stored before the change was public named the action by resource name.
    expect(ChangeSchema.parse({ type: "remove_conversion_action", resource_name: "customers/1/conversionActions/55", name: "Old" }))
      .toEqual({ type: "remove_conversion_action", conversion_action_id: "55" });

    // Importing a GA4 key event enables Google's HIDDEN copy; Google can't hide it again, so undo removes it, and undoing that re-enables it.
    const imp = await propose([{ type: "import_ga4_key_event", property_id: "321", event_name: "generate_lead" }]);
    expect(imp.summary).toContain('Import GA4 key event "generate_lead" into Google Ads as "Site (web) generate_lead" (SUBMIT_LEAD_FORM, primary)');
    expect(imp.summary).toContain("⚠");
    await call(token, "apply_changes", { proposal_id: imp.proposal_id });
    expect(last().operations).toEqual([{ update: { resourceName: "customers/1112223333/conversionActions/90", status: "ENABLED", primaryForGoal: true },
      updateMask: "status,primary_for_goal" }]);
    expect((await call(token, "propose_changes", { customer_id: "111-222-3333", changes: [{ type: "import_ga4_key_event", property_id: "321", event_name: "generate_lead" }] })).text)
      .toContain("already in place");
    expect([ads.acctGoals.SUBMIT_LEAD_FORM, ads.goals.SUBMIT_LEAD_FORM]).toEqual([true, true]);
    // A campaign bidding only on the import's category can't be left with no goal: refused with what to do.
    const others = { ...ads.goals };
    ads.goals = { SUBMIT_LEAD_FORM: true, PURCHASE: false };
    expect((await call(token, "undo_changes", { proposal_id: imp.proposal_id })).text).toContain('"Search" bid only on SUBMIT_LEAD_FORM conversions');
    ads.goals = others;
    const impUndo = (await call(token, "undo_changes", { proposal_id: imp.proposal_id })).json;
    expect(impUndo.summary).toContain('Remove conversion action "Site (web) generate_lead" from Google Ads');
    expect(impUndo.summary).toContain(`and stop bidding on SUBMIT_LEAD_FORM conversions in the account's default goals and in campaign(s) "Search", which bid on them since the import`);
    await call(token, "apply_changes", { proposal_id: impUndo.proposal_id });
    expect(last()).toMatchObject({ service: "googleAds", operations: [
      { conversionActionOperation: { remove: "customers/1112223333/conversionActions/90" } },
      { customerConversionGoalOperation: { update: { resourceName: "customers/1112223333/customerConversionGoals/SUBMIT_LEAD_FORM~WEBSITE", biddable: false }, updateMask: "biddable" } },
      { campaignConversionGoalOperation: { update: { resourceName: "customers/1112223333/campaignConversionGoals/10~SUBMIT_LEAD_FORM~WEBSITE", biddable: false }, updateMask: "biddable" } }] });
    expect([ads.ga4Lead.status, ads.acctGoals.SUBMIT_LEAD_FORM, ads.goals.SUBMIT_LEAD_FORM]).toEqual(["REMOVED", false, false]);
    const redo = (await call(token, "undo_changes", { proposal_id: impUndo.proposal_id })).json;
    expect(redo.summary).toContain("Import GA4 key event");
    await call(token, "apply_changes", { proposal_id: redo.proposal_id });
    expect(ads.ga4Lead).toMatchObject({ status: "ENABLED", primaryForGoal: true });
    ads.ga4Lead = { status: "HIDDEN", primaryForGoal: false };
    delete ads.goals.SUBMIT_LEAD_FORM; delete ads.acctGoals.SUBMIT_LEAD_FORM;
    await expect(propose([{ type: "import_ga4_key_event", property_id: "321", event_name: "sign_up" }])).rejects.toThrow(/no conversion action for "sign_up".*link_google_ads/);
    // Marked as a key event but never applied (ChatGPT, prod 2026-10-25): the error names the open proposal to apply first.
    const mark = await call(token, "propose_analytics_changes", { changes: [{ type: "mark_key_event", property_id: "321", event_name: "sign_up" }] });
    if (mark.isError) throw new Error(mark.text);
    await expect(propose([{ type: "import_ga4_key_event", property_id: "321", event_name: "sign_up" }]))
      .rejects.toThrow(`Proposal ${mark.json.proposal_id} would do that but hasn't been applied`);
    await call(token, "discard_proposal", { proposal_id: mark.json.proposal_id });
  });

  it("uploads one conversion for a first connection that came from our ad, and none otherwise", async () => {
    // A visitor lands from an ad: the click id is kept in a first-party cookie and the page isn't shared-cached.
    const land = await fetch(`${base}/google-ads-claude?gclid=Cj0KCQtest_click_1234`);
    expect(land.headers.get("set-cookie")).toMatch(/cs_click=gclid:Cj0KCQtest_click_1234;.*HttpOnly/);
    expect(land.headers.get("cache-control")).toContain("private");
    const cookie = "cs_click=gclid:Cj0KCQtest_click_1234";

    // An existing user reconnecting from the ad: cookie cleared, nothing uploaded.
    await connect(cookie);
    expect(lastCallbackCookies).toContain("cs_click=;");
    await new Promise((r) => setTimeout(r, 20));
    expect(conversionUploads).toHaveLength(0);

    // A brand-new user connecting from the ad: exactly one upload, to OUR account and action.
    googleUser.sub = "google-sub-ads"; googleUser.email = "new@example.com";
    try { await connect(cookie); } finally { googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com"; }
    await new Promise((r) => setTimeout(r, 50));
    expect(conversionUploads).toHaveLength(1);
    const c = conversionUploads[0];
    expect(c).toMatchObject({ auth: "Bearer crk_ours", conversion_action_id: "555", gclid: "Cj0KCQtest_click_1234" });
    expect(c.conversion_time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(db.prepare("SELECT uploaded_at FROM ad_conversions").get()).toMatchObject({ uploaded_at: expect.any(Number) });
    // Nothing about the user travels with it.
    expect(JSON.stringify(conversionUploads)).not.toContain("new@example.com");
  });

  it("selects a field Google says WHERE or ORDER BY needs, and reruns", async () => {
    const r = await call(token, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.name FROM campaign ORDER BY campaign.status" });
    expect(r.isError).toBeFalsy();
    expect(r.json.added_to_select).toContain("campaign.status");
  });

  it("drops the LIMIT it added when Google refuses one for the query's segments, but not the model's own", async () => {
    const q = "SELECT campaign_search_term_insight.category_label, segments.search_subcategory, metrics.clicks FROM campaign_search_term_insight "
      + "WHERE campaign_search_term_insight.campaign_id = 10 AND segments.date DURING LAST_30_DAYS";
    const r = await call(token, "run_gaql", { customer_id: "1112223333", query: q });
    expect(r.isError).toBeFalsy();
    expect(r.json.total_rows).toBe(1);
    const own = await call(token, "run_gaql", { customer_id: "1112223333", query: `${q} LIMIT 50` });
    expect(own.isError).toBe(true);
    expect(own.text).toContain("LIMIT_NOT_ALLOWED_WITH_SEGMENTS");
  });

  it("refuses write GAQL", async () => {
    const r = await call(token, "run_gaql", { customer_id: "1112223333", query: "UPDATE campaign SET x" });
    expect(r.isError).toBe(true);
  });

  it("serves protected-resource metadata at the root path too, identical to the SDK's", async () => {
    const root = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    const sdk = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(root).toEqual(sdk);
    // Issuer is the bare origin (no trailing slash), and the two documents agree on it.
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.issuer).toBe(new URL(base).origin);
    expect(sdk.authorization_servers).toEqual([as.issuer]);
    expect(as.token_endpoint).toBe(`${new URL(base).origin}/token`);
    expect((await fetch(`${base}/geo-audit`)).status).toBe(410);
    expect((await fetch(`${base}/.well-known/glama.json`)).status).toBe(404);
  });

  it("serves the Google Analytics listing at /analytics/mcp: own metadata, same tools, GA4-led instructions, signup_entry", async () => {
    const url = `${base}/analytics/mcp`;
    const denied = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/analytics/mcp");
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/analytics/mcp`)).json();
    const main = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm).toEqual({ ...main, resource: url, resource_name: "Camberstack Google Analytics" });
    expect((await fetch(url)).status).toBe(405);

    googleUser.sub = "google-sub-ga-listing"; googleUser.email = "ga@example.com";
    try {
      const t = await connect(undefined, "ga", "10.9.9.9", url);
      expect(db.prepare("SELECT signup_entry e FROM users WHERE google_sub = 'google-sub-ga-listing'").get()).toEqual({ e: "analytics" });
      // The browser's language at sign-in, for writing emails in it (survey.ts recordLocale).
      expect(db.prepare("SELECT locale FROM users WHERE google_sub = 'google-sub-ga-listing'").get()).toEqual({ locale: "pt-BR" });
      const rpc = async (path: string, method: string, params: object = {}) => (await (await fetch(`${base}${path}`, {
        method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      })).json()).result;
      const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
      const ga = await rpc("/analytics/mcp", "initialize", init);
      const ads = await rpc("/mcp", "initialize", init);
      expect(ga.instructions).toMatch(/^Camberstack connects the user's Google Analytics 4 properties/);
      expect(ga.instructions).toContain(ads.instructions);
      expect(ads.instructions).toMatch(/^Camberstack connects the user's Google Ads account/);
      const names = (r: any) => r.tools.map((x: any) => x.name).sort();
      expect(names(await rpc("/analytics/mcp", "tools/list"))).toEqual(names(await rpc("/mcp", "tools/list")));
      // Each listing's disconnect says what it does there; the Ads listing keeps its approved wording.
      const disc = async (path: string) => (await rpc(path, "tools/list")).tools.find((x: any) => x.name === "disconnect");
      expect((await disc("/analytics/mcp")).title).toBe("Disconnect Camberstack from Google");
      expect((await disc("/analytics/mcp")).description).toContain("every Google service");
      expect((await disc("/mcp")).title).toBe("Disconnect Google Ads");
      // Each call records the URL it came in on, so the admin can tell the listings apart (both register as "ChatGPT").
      const uid = (db.prepare("SELECT id FROM users WHERE google_sub = 'google-sub-ga-listing'").get() as { id: string }).id;
      await rpc("/analytics/mcp", "tools/call", { name: "list_accounts", arguments: {} });
      await rpc("/mcp", "tools/call", { name: "list_accounts", arguments: {} });
      expect(db.prepare("SELECT entry FROM tool_calls WHERE user_id = ? AND tool = 'list_accounts' ORDER BY id").all(uid)).toEqual([{ entry: "analytics" }, { entry: null }]);
      // ChatGPT sends no `resource`: a user who signed in through a client without naming the URL is tagged on their
      // first call to /analytics/mcp, and later signups through a client already seen there are tagged at sign-in.
      googleUser.sub = "google-sub-ga-nores"; googleUser.email = "ga-nores@example.com";
      const t2 = await connect(undefined, "ga2", "10.9.9.11");
      const gaClient = lastClientId;
      const e2 = () => db.prepare("SELECT signup_entry e FROM users WHERE google_sub = 'google-sub-ga-nores'").get();
      expect(e2()).toEqual({ e: null });
      await fetch(`${base}/analytics/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t2}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "list_accounts", arguments: {} } }) });
      expect(e2()).toEqual({ e: "analytics" });
      googleUser.sub = "google-sub-ga-nores2"; googleUser.email = "ga-nores2@example.com";
      await connect(undefined, "ga3", undefined, undefined, gaClient);
      expect(db.prepare("SELECT signup_entry e FROM users WHERE google_sub = 'google-sub-ga-nores2'").get()).toEqual({ e: "analytics" });
      // A connection made through /mcp records no entry.
      googleUser.sub = "google-sub-ads-listing"; googleUser.email = "ads@example.com";
      await connect(undefined, "ads", "10.9.9.10");
      expect(db.prepare("SELECT signup_entry e FROM users WHERE google_sub = 'google-sub-ads-listing'").get()).toEqual({ e: null });
    } finally {
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
    }
  });

  it("serves the Tag Manager listing at /tag-manager/mcp, apart from the other two", async () => {
    const path = "/tag-manager/mcp", url = `${base}${path}`;
    const denied = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/tag-manager/mcp");
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/tag-manager/mcp`)).json();
    const main = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm).toEqual({ ...main, resource: url, resource_name: "Camberstack Tag Manager" });

    const entryOf = (sub: string) => (db.prepare("SELECT signup_entry e FROM users WHERE google_sub = ?").get(sub) as { e: string | null }).e;
    const rpcAs = (t: string) => async (p: string, method: string, params: object = {}) => (await (await fetch(`${base}${p}`, {
      method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    })).json()).result;
    try {
      googleUser.sub = "google-sub-tm-listing"; googleUser.email = "tm@example.com";
      const rpc = rpcAs(await connect(undefined, "tm", "10.9.9.12", url));
      expect(entryOf("google-sub-tm-listing")).toBe("tag_manager");
      const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
      const tm = await rpc(path, "initialize", init), ads = await rpc("/mcp", "initialize", init);
      expect(tm.instructions).toMatch(/^Camberstack connects the user's Google Tag Manager containers/);
      expect(tm.instructions).toContain(ads.instructions);
      const tools = (await rpc(path, "tools/list")).tools, names = (l: any[]) => l.map((x) => x.name).sort();
      expect(names(tools)).toEqual(names((await rpc("/mcp", "tools/list")).tools));
      expect(tools.find((x: any) => x.name === "disconnect").title).toBe("Disconnect Camberstack from Google");
      const demo = { name: "tag_manager_setup", arguments: { container: "accounts/000000001/containers/000000001" } };  // the demo never calls Google
      expect(JSON.stringify(await rpc(path, "tools/call", demo))).toContain("no Conversion Linker");
      expect(db.prepare("SELECT c.entry FROM tool_calls c JOIN users u ON u.id = c.user_id WHERE u.google_sub = 'google-sub-tm-listing'").all()).toEqual([{ entry: "tag_manager" }]);

      // ChatGPT sends no `resource`: tagged on the first call here, then at sign-in for that client's later signups.
      googleUser.sub = "google-sub-tm-nores"; googleUser.email = "tm-nores@example.com";
      const rpc2 = rpcAs(await connect(undefined, "tm2", "10.9.9.13")), client = lastClientId;
      expect(entryOf("google-sub-tm-nores")).toBeNull();
      await rpc2(path, "tools/call", demo);
      expect(entryOf("google-sub-tm-nores")).toBe("tag_manager");
      googleUser.sub = "google-sub-tm-nores2"; googleUser.email = "tm-nores2@example.com";
      await connect(undefined, "tm3", undefined, undefined, client);
      expect(entryOf("google-sub-tm-nores2")).toBe("tag_manager");
    } finally {
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
    }
  });

  it("documents every registered tool on /tools and in llms.txt", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const listed = (await res.json()).result.tools;
    const names: string[] = listed.map((t: any) => t.name);
    // /tools shows each parameter's description, so every one needs one.
    for (const t of listed) for (const [k, v] of Object.entries<any>(t.inputSchema.properties ?? {})) expect(v.description, `${t.name}.${k}`).toBeTruthy();
    const page = await (await fetch(`${base}/tools`)).text();
    const llms = await (await fetch(`${base}/llms.txt`)).text();
    for (const n of names) {
      expect(page, n).toContain(`id="${n}"`);
      expect(llms, n).toContain(n);
    }
    expect(page).toContain(`${names.length} tools`);
    // Parameters come from the schemas: defaults and descriptions, not hand-written copy.
    expect(page).toContain("<code>location_ids</code>");
    expect(page).toContain("leave out for where the account&#39;s campaigns target");
    expect(page).toContain("https://github.com/zwznco/camberstack-mcp");
    expect(page).toContain('<span class="pill act">Needs your go-ahead</span>');
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/tools`);
    // The changelog: every release from changelog.ts, and in the sitemap.
    const cl = await (await fetch(`${base}/changelog`)).text();
    for (const r of CHANGELOG) expect(cl).toContain(`id="v${r.version}"`);
    expect(cl).toContain("<strong>Shared (portfolio) bid strategies.</strong>");
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/changelog`);
  });

  it("serves /docs and points the OAuth metadata's documentation at it", async () => {
    const d = await fetch(`${base}/docs`);
    expect(d.status).toBe(200);
    const html = await d.text();
    expect(html).toContain("<h1>Camberstack documentation</h1>");
    expect(html).toContain(`${base}/mcp`);
    expect(html).toContain("under its own approved API access, with the user's Google OAuth consent");
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/docs`);
    expect(await (await fetch(`${base}/llms.txt`)).text()).toContain(`${base}/docs`);
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    expect(prm.resource_documentation).toBe(`${base}/docs`);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.service_documentation).toBe(`${base}/docs`);
  });

  it("serves the ChatGPT plugin domain token as bare plain text", async () => {
    const r = await fetch(`${base}/.well-known/openai-apps-challenge`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    expect(await r.text()).toBe("tok_test_123");
  });

  it("redirects the guides that moved to camberstack.com, and links them there", async () => {
    for (const path of ["/google-search-console-mcp", "/google-tag-manager-mcp"]) {
      const moved = `https://camberstack.com${path}/`;
      const r = await fetch(`${base}${path}`, { redirect: "manual" });
      expect(r.status).toBe(301);
      expect(r.headers.get("location")).toBe(moved);
      expect(await (await fetch(`${base}/sitemap.xml`)).text()).not.toContain(path);
      expect(await (await fetch(`${base}/llms.txt`)).text()).toContain(moved);
      expect(await (await fetch(`${base}/`)).text()).toContain(`href="${moved}"`);
    }
  });

  it("serves the Merchant Center page, listed and linked", async () => {
    const r = await fetch(`${base}/google-merchant-center-mcp`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("<h1>Google Merchant Center MCP server</h1>");
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/google-merchant-center-mcp`);
    expect(await (await fetch(`${base}/llms.txt`)).text()).toContain(`${base}/google-merchant-center-mcp`);
    expect(await (await fetch(`${base}/`)).text()).toContain('href="/google-merchant-center-mcp"');
  });

  it("serves the Google Analytics page, listed and linked from the home page and both Ads guides", async () => {
    const r = await fetch(`${base}/google-analytics-mcp`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("<h1>Google Analytics MCP server</h1>");
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/google-analytics-mcp`);
    expect(await (await fetch(`${base}/llms.txt`)).text()).toContain(`${base}/google-analytics-mcp`);
    for (const path of ["/", "/google-ads-claude", "/google-ads-chatgpt", "/docs"]) {
      const html = await (await fetch(`${base}${path}`)).text();
      for (const link of ["/google-analytics-mcp", "https://camberstack.com/google-search-console-mcp/", "/google-merchant-center-mcp"]) expect(html, `${path} → ${link}`).toContain(`href="${link}"`);
    }
  });

  it("serves the Claude guide and lists it in the sitemap", async () => {
    const g = await fetch(`${base}/google-ads-claude`);
    expect(g.status).toBe(200);
    const html = await g.text();
    expect(html).toContain("<h1>Connect Google Ads to Claude</h1>");
    expect(html).toContain(`${base}/mcp`);
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/google-ads-claude`);
    expect(await (await fetch(`${base}/`)).text()).toContain('href="/google-ads-claude"');
    const c = await fetch(`${base}/google-ads-chatgpt`);
    expect(c.status).toBe(200);
    const chatgpt = await c.text();
    // ChatGPT setup goes through the published plugin, not developer mode.
    expect(chatgpt).toContain('href="https://chatgpt.com/plugins/plugin_asdk_app_6ad5f787afc88191b997b629bbb30866"');
    expect(chatgpt).not.toContain("Developer mode");
    const claude = await (await fetch(`${base}/google-ads-claude`)).text() + await (await fetch(`${base}/google-ads-chatgpt`)).text()
      + await (await fetch(`${base}/google-ads-gemini`)).text();
    for (const m of claude.matchAll(/src="(\/shots\/[^"]+)"/g)) {
      const img = await fetch(`${base}${m[1]}`);
      expect(img.status).toBe(200);
      expect(img.headers.get("content-type")).toContain("image/webp");
    }
    // Claude setup goes through the connector directory, not a custom connector.
    const dir = await (await fetch(`${base}/google-ads-claude`)).text();
    expect(dir).toContain('href="https://claude.ai/directory/connectors/camberstack"');
    expect(dir).not.toContain("paste the server URL");
    // The Reddit "demo" ad lands here, so the demo is on the first screen, under a button to the directory.
    const firstScreen = dir.split('<h2 id="setup">Set it up</h2>')[0];
    expect(firstScreen).toContain('<a class="btn btn-lg" href="https://claude.ai/directory/connectors/camberstack">');
    expect(firstScreen).toContain("Show me Camberstack's demo account");
    // Error messages are troubleshot once, on /docs, in the words users see; each guide keeps its own app's fix and links there,
    // so the two guides don't repeat each other (Google declined to index them while they were 54% identical).
    const cg = await (await fetch(`${base}/google-ads-claude`)).text(), gg = await (await fetch(`${base}/google-ads-chatgpt`)).text();
    const docs = await (await fetch(`${base}/docs`)).text();
    for (const msg of ["NOT_ADS_USER", "TWO_STEP_VERIFICATION_NOT_ENROLLED", "The account changed since it was proposed", "Plan limit", "sufficient permission for site"])
      expect(docs).toContain(msg);
    for (const g of [cg, gg]) {
      expect(g).toContain('href="/docs#troubleshooting"');
      expect(g).not.toContain("TWO_STEP_VERIFICATION_NOT_ENROLLED");
    }
    expect(cg).toContain("turn Camberstack on");
    expect(gg).toContain("@Camberstack how did my campaigns");
    expect((await fetch(`${base}/shots/..%2Fserver.ts`)).status).toBe(404);
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/google-ads-chatgpt`);
    expect(await (await fetch(`${base}/`)).text()).toContain('href="/google-ads-chatgpt"');
    // The Portuguese copy (Brazil ad landing page): its own lang, hreflang both ways, in the sitemap.
    const pt = await (await fetch(`${base}/pt/google-ads-chatgpt`)).text();
    expect(pt).toContain('<html lang="pt-BR">');
    expect(pt).toContain("Conecte o Google Ads ao ChatGPT");
    expect(pt).toContain(`hreflang="en" href="${base}/google-ads-chatgpt"`);
    expect(gg).toContain(`hreflang="pt-BR" href="${base}/pt/google-ads-chatgpt"`);
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/pt/google-ads-chatgpt`);
    // The Spanish copy (Latin America ad landing page, 2026-11-17): same shape as the Portuguese one.
    const es = await (await fetch(`${base}/es/google-ads-chatgpt`)).text();
    expect(es).toContain('<html lang="es-419">');
    expect(es).toContain("Conecta Google Ads a ChatGPT");
    expect(es).toContain(`hreflang="pt-BR" href="${base}/pt/google-ads-chatgpt"`);
    expect(gg).toContain(`hreflang="es-419" href="${base}/es/google-ads-chatgpt"`);
    expect(pt).toContain(`hreflang="es-419" href="${base}/es/google-ads-chatgpt"`);
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`${base}/es/google-ads-chatgpt`);
    expect(claude).toContain('src="/shots/gemini-3.webp"');
    // Gemini doesn't complete the connection yet: the guide stays up but unlisted.
    expect(await (await fetch(`${base}/sitemap.xml`)).text()).not.toContain(`${base}/google-ads-gemini`);
    expect(await (await fetch(`${base}/`)).text()).not.toContain('href="/google-ads-gemini"');
    expect(await (await fetch(`${base}/google-ads-gemini`)).text()).toContain('<meta name="robots" content="noindex">');
  });

  it("hands back a Gemini-sized state (~1.4k chars, base64url) byte for byte", async () => {
    const state = randomBytes(1050).toString("base64url");
    expect(await connect(undefined, state)).toBeTruthy();
  });

  it("registers Gemini's relay as a public client, everyone else with a secret", async () => {
    const reg = (redirect_uris: string[]) => fetch(`${base}/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris, client_name: "Google", token_endpoint_auth_method: "client_secret_post",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const g = await reg(["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"].flatMap((h) =>
      ["r", "a"].map((k) => `https://${h}.googleusercontent.com/${k}/user_bound_custom-mcp-1-camberstack_io`)));
    expect(g.status).toBe(201);
    expect(g.body.token_endpoint_auth_method).toBe("none");
    expect(g.body.client_secret).toBeUndefined();
    const other = await reg(["https://claude.ai/api/mcp/auth_callback"]);
    expect(other.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(other.body.client_secret).toBeTruthy();
    const mixed = await reg(["https://oauth-redirect.googleusercontent.com/r/x", "https://evil.example/cb"]);
    expect(mixed.body.client_secret).toBeTruthy();
  });

  it("serves the pages Google's brand verification reads", async () => {
    const home = await (await fetch(`${base}/`)).text();
    expect(home).toContain('href="/privacy"');
    const privacy = await (await fetch(`${base}/privacy`)).text();
    expect(privacy).toContain("Limited Use");
    expect(privacy).toContain("auth/adwords");
    const logo = await fetch(`${base}/logo.png`);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toContain("image/png");
  });

  it("performance_trend is Plus and above: a Free call stops before the account gate, the demo answers anyone, ChatGPT names no plan", async () => {
    googleUser.sub = "google-sub-trend"; googleUser.email = "trend@example.com";
    const t = await connect(undefined, "xyz", "203.0.113.8");
    const uid = (db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-trend") as { id: string }).id;
    // Free, real account: a normal result offering Plus, nothing read, and the account not taken.
    const stop = await call(t, "performance_trend", { customer_id: "1112223333" });
    expect(stop.isError).toBe(false);
    expect(stop.json.notice).toMatch(/^Plan feature: nothing was read\. performance_trend is part of Plus and above/);
    expect(stop.json).toMatchObject({ stop: "plus_feature", tool: "performance_trend", demo_account: "000-000-0001",
      upgrade: { plan: "plus", upgrade_url: expect.stringContaining("http") }, or_pro: { plan: "pro" } });
    expect(db.prepare("SELECT ok, customer_id, error FROM tool_calls WHERE user_id = ? AND tool = 'performance_trend'").get(uid))
      .toMatchObject({ ok: 1, customer_id: null, error: expect.stringMatching(/^Plan feature:/) });
    expect((await call(t, "billing")).json.accounts_in_use).toEqual([]);
    // The demo answers Free.
    const demo = await call(t, "performance_trend", { customer_id: "0000000001", days: 14 });
    expect(demo.json).toMatchObject({ window: { days: 14 }, note: expect.any(String) });
    expect(demo.json.daily).toHaveLength(14);
    // ChatGPT: the same stop with only the plans page, and no plan names, prices or upgrade wording.
    const client = (db.prepare("SELECT client_id FROM tokens WHERE user_id = ? LIMIT 1").get(uid) as { client_id: string }).client_id;
    const info = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(client) as { info: string }).info;
    db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(JSON.stringify({ ...JSON.parse(info), redirect_uris: ["https://chatgpt.com/connector/oauth/trend"] }), client);
    const gpt = await call(t, "performance_trend", { customer_id: "1112223333" });
    expect(gpt.json).toMatchObject({ stop: "plus_feature", plans_page: expect.stringContaining("/plans") });
    expect(gpt.text.replace(/http:\/\/localhost:\d+\/plans\?t=[\w.-]+/g, "")).not.toMatch(/\bFree plan\b|\bPro\b|\bPlus\b|\$|upgrade/i);
    db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, client);
    // Plus reads the account.
    db.prepare("UPDATE users SET plan = 'plus' WHERE id = ?").run(uid);
    const paid = await call(t, "performance_trend", { customer_id: "1112223333", days: 7 });
    expect(paid.isError).toBe(false);
    expect(paid.json).toMatchObject({ account: expect.any(Object), window: { days: 7 }, totals: expect.any(Object) });
  });

  it("with FREE_CHANGE_CAP, stops Free's applies past the cap: the proposal stays open, undo and the demo don't count", async () => {
    googleUser.sub = "google-sub-change-cap"; googleUser.email = "changecap@example.com";
    setChangeCap(2);
    try {
      const t = await connect(undefined, "xyz", "203.0.113.7");
      const uid = (db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-change-cap") as { id: string }).id;
      const negative = async (text: string, customer_id = "1112223333") => (await call(t, "propose_changes", { customer_id,
        changes: [{ type: "add_negative_keywords", campaign_id: customer_id === "0000000001" ? "2001" : "10", keywords: [{ text, match_type: "PHRASE" }] }] })).json.proposal_id as string;
      const first = await negative("cap one");
      const one = (await call(t, "apply_changes", { proposal_id: first })).json;
      expect(one.status).toBe("applied");
      expect(one.change_limit).toBeUndefined();  // under 70% of the cap: nothing said
      // At 70%+ the apply result says how many are left, before the stop comes.
      const two = await call(t, "apply_changes", { proposal_id: await negative("cap two") });
      expect(two.json).toMatchObject({ status: "applied", change_limit: { changes_applied: 2, changes_included: 2, changes_left: 0,
        next_change_opens: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } });
      expect(two.json.change_limit.note).toContain("Plus or Pro has unlimited changes");
      expect((await call(t, "billing")).json).toMatchObject({ plan: "free", changes_applied: 2, changes_included: 2 });
      // Approvals before the cap's start don't count: everyone starts at 0 when it goes on.
      setChangeCap(2, now() + 1);
      expect((await call(t, "billing")).json.changes_applied).toBe(0);
      setChangeCap(2);
      // The third approval stops: a normal result, nothing written, the proposal still open.
      const before = ads.negatives.length;
      const third = await negative("cap three");
      const stop = await call(t, "apply_changes", { proposal_id: third });
      expect(stop.isError).toBe(false);
      expect(stop.json).toMatchObject({ stop: "change_limit", changes_applied: 2, changes_included: 2, proposal_id: third,
        next_change_opens: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
      expect(stop.text).toContain("Change limit: nothing was applied. The Free plan includes 2 applied changes every 30 days");
      expect(stop.text).toContain("Plus ($7/month) has unlimited changes on 1 Google Ads account");
      expect(stop.json.upgrade).toMatchObject({ plan: "plus", upgrade_url: expect.stringContaining("http") });
      expect(ads.negatives.length).toBe(before);
      expect((db.prepare("SELECT status FROM proposals WHERE id = ?").get(third) as { status: string }).status).toBe("proposed");
      expect(db.prepare("SELECT ok, error FROM tool_calls WHERE user_id = ? AND tool = 'apply_changes' ORDER BY id DESC LIMIT 1").get(uid))
        .toMatchObject({ ok: 1, error: expect.stringMatching(/^Change limit:/) });
      // Undo is never capped, and an applied undo doesn't count.
      const undo = (await call(t, "undo_changes", { proposal_id: first })).json.proposal_id as string;
      const undone = (await call(t, "apply_changes", { proposal_id: undo })).json;
      expect(undone.status).toBe("applied");
      expect(undone.change_limit).toBeUndefined();
      // Nor is the demo.
      const demo = (await call(t, "apply_changes", { proposal_id: await negative("demo", "0000000001") })).json;
      expect(demo.status).toBe("applied");
      expect(demo.change_limit).toBeUndefined();
      expect((await call(t, "billing")).json.changes_applied).toBe(2);
      // ChatGPT connections: the same stop, no price and no checkout link, only the plans page.
      const gptClient = (db.prepare("SELECT client_id FROM tokens WHERE user_id = ? LIMIT 1").get(uid) as { client_id: string }).client_id;
      const gptInfo = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(gptClient) as { info: string }).info;
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(JSON.stringify({ ...JSON.parse(gptInfo), redirect_uris: ["https://chatgpt.com/connector/oauth/cap"] }), gptClient);
      const gpt = await call(t, "apply_changes", { proposal_id: third });
      expect(gpt.json).toMatchObject({ stop: "change_limit", plans_page: expect.stringContaining("/plans") });
      expect(gpt.text).toContain("give the user the plans_page link");
      expect(gpt.text.replace(/http:\/\/localhost:\d+\/plans\?t=[\w.-]+/g, "")).not.toMatch(/\bFree plan\b|\bPro\b|\bPlus\b|\$|upgrade/i);
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(gptInfo, gptClient);
      // A retry while the same proposal's claim is still being written isn't stopped: it isn't over the cap, it's applying.
      db.prepare("UPDATE proposals SET applied_at = ? WHERE id = ?").run(now(), third);
      const retry = await call(t, "apply_changes", { proposal_id: third });
      expect(retry.text).toContain("is already being applied");
      expect(retry.text).not.toContain("Change limit");
      db.prepare("UPDATE proposals SET applied_at = NULL WHERE id = ?").run(third);
      // A paid plan has no cap.
      db.prepare("UPDATE users SET plan = 'plus' WHERE id = ?").run(uid);
      const paid = (await call(t, "apply_changes", { proposal_id: third })).json;
      expect(paid.status).toBe("applied");
      expect(paid.change_limit).toBeUndefined();
    } finally {
      setChangeCap(null);
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
      const u = db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-change-cap") as { id: string } | undefined;
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
        .filter((t) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === "user_id"));
      if (u) for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(u.id);
      db.prepare("DELETE FROM users WHERE google_sub = ?").run("google-sub-change-cap");
    }
  });

  it("applies several proposals approved together as one: all or nothing, each change counted under the cap (ChatGPT's per-type tools)", async () => {
    // Prod, 2026-11-12: a ChatGPT user swapping broad negatives for exact ones needed an add and a delete, two proposals,
    // so two approvals, where Claude's propose_changes made it one.
    googleUser.sub = "google-sub-batch"; googleUser.email = "batch@example.com";
    setChangeCap(4);
    try {
      const t = await connect(undefined, "xyz", "203.0.113.9");
      const uid = (db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-batch") as { id: string }).id;
      const gptClient = (db.prepare("SELECT client_id FROM tokens WHERE user_id = ? LIMIT 1").get(uid) as { client_id: string }).client_id;
      const gptInfo = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(gptClient) as { info: string }).info;
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(JSON.stringify({ ...JSON.parse(gptInfo), redirect_uris: ["https://chatgpt.com/connector/oauth/batch"] }), gptClient);
      const negative = async (text: string, customer_id = "111-222-3333") => {
        const r = await call(t, "propose_add_negative_keywords", { customer_id, campaign_id: customer_id === "0000000001" ? "2001" : "10", keywords: [{ text, match_type: "EXACT" }] });
        if (r.isError) throw new Error(r.text);
        return r.json.proposal_id as string;
      };
      const pause = async () => (await call(t, "propose_pause_keyword", { customer_id: "111-222-3333", ad_group_id: "5", criterion_id: "7" })).json.proposal_id as string;
      const status = (id: string) => (db.prepare("SELECT status FROM proposals WHERE id = ?").get(id) as { status: string }).status;
      const count = () => db.prepare("SELECT count(*) n FROM proposals WHERE user_id = ? AND status = 'applied'").get(uid) as { n: number };

      // Nothing applied yet and more changes than the whole cap: the stop, not a crash on an empty count.
      // Prod, 2026-11-25/26: 3 applies (14 and 12 changes, cap 10, none used) failed with "Invalid time value".
      const first: string[] = [];
      for (let k = 0; k < 5; k++) first.push(await negative(`first five ${k}`));
      const fresh = await call(t, "apply_changes", { proposal_ids: first });
      expect(fresh.isError).toBeFalsy();
      expect(fresh.json).toMatchObject({ stop: "change_limit", changes_applied: 0, changes_left: 4, proposal_changes: 5, proposal_fits_on: null, next_change_opens: null });
      expect(fresh.text).toContain("A smaller proposal of up to 4 can be applied now");
      expect(first.map(status)).toEqual(Array(5).fill("proposed"));
      for (const id of first) await call(t, "discard_proposal", { proposal_id: id });

      // Two proposals applied together: one merged proposal, both changes in, and both count.
      const a = await negative("batch one"), b = await pause();
      const both = await call(t, "apply_changes", { proposal_ids: [a, b] });
      expect(both.json).toMatchObject({ status: "applied", combined: [a, b] });
      expect(both.json.results).toHaveLength(2);
      expect(ads.negatives.map((n) => n.text)).toContain("batch one");
      expect(ads.kwStatus).toBe("PAUSED");
      expect([status(a), status(b)]).toEqual(["discarded", "discarded"]);
      expect(count().n).toBe(1);
      expect((await call(t, "billing")).json.changes_applied).toBe(2);
      // The merged proposal undoes as one, for free.
      const u = await call(t, "propose_undo", { proposal_id: both.json.proposal_id });
      expect((await call(t, "apply_changes", { proposal_id: u.json.proposal_id })).json.status).toBe("applied");
      expect(ads.kwStatus).toBe("ENABLED");
      expect(ads.negatives.map((n) => n.text)).not.toContain("batch one");

      // All or nothing: Google would refuse one, so neither is written, and neither original stays open (as a failed single apply).
      const c = await negative("batch refused"), d = await pause();
      ads.failOn = { text: "batch refused" };
      const failed = (await call(t, "apply_changes", { proposal_ids: [c, d] })).json;
      ads.failOn = undefined;
      expect(failed).toMatchObject({ status: "failed", note: "Nothing was changed." });
      expect(ads.kwStatus).toBe("ENABLED");

      // Refused before anything moves: an applied one, an undo, or two accounts in one batch.
      const e = await negative("batch e");
      expect((await call(t, "apply_changes", { proposal_ids: [e, a] })).text).toContain(`${a} is already discarded`);
      expect((await call(t, "apply_changes", { proposal_ids: [e, u.json.proposal_id] })).text).toContain("already applied");
      expect((await call(t, "apply_changes", { proposal_ids: [e, await negative("batch demo", "0000000001")] })).text).toContain("same account");
      expect(status(e)).toBe("proposed");
      expect((await call(t, "apply_changes", {})).text).toContain("Give proposal_id");

      // A proposal of more changes than the whole cap never fits on Free: it stops, and says to split it.
      // Prod, 2026-11-21: a Free ChatGPT user applied 12 proposals together, which had counted once.
      const five: string[] = [];
      for (let k = 0; k < 5; k++) five.push(await negative(`batch five ${k}`));
      const big = await call(t, "apply_changes", { proposal_ids: five });
      expect(big.json).toMatchObject({ stop: "change_limit", changes_applied: 2, changes_left: 2, proposal_changes: 5, proposal_fits_on: null, next_change_opens: null });
      expect(big.text).toContain("holds 5 changes with 2 left, more than the plan allows in 30 days");
      expect(big.text).toContain("A smaller proposal of up to 2 can be applied now");
      expect(five.map(status)).toEqual(Array(5).fill("proposed"));
      // 3 of 4, then a batch of two doesn't fit in the 1 left: nothing written, both originals open, and when it fits.
      expect((await call(t, "apply_changes", { proposal_id: e })).json.status).toBe("applied");
      const f = await negative("batch f"), g = await negative("batch g");
      const over = await call(t, "apply_changes", { proposal_ids: [f, g] });
      expect(over.json).toMatchObject({ stop: "change_limit", changes_applied: 3, changes_left: 1, proposal_changes: 2,
        proposal_fits_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), proposal_ids: [f, g] });
      expect(over.text).toContain("holds 2 changes with 1 left; all 2 fit on");
      expect([status(f), status(g)]).toEqual(["proposed", "proposed"]);
      expect(ads.negatives.map((n) => n.text)).not.toContain("batch f");
      // The one left takes a single change.
      expect((await call(t, "apply_changes", { proposal_id: f })).json.status).toBe("applied");
      expect((await call(t, "billing")).json.changes_applied).toBe(4);
      // At the cap, a batch stops like a single apply: nothing written, every original still open.
      const h = await negative("batch h"), i = await pause();
      const before = ads.negatives.length;
      const stop = await call(t, "apply_changes", { proposal_ids: [h, i] });
      expect(stop.isError).toBe(false);
      expect(stop.json).toMatchObject({ stop: "change_limit", proposal_ids: [h, i], plans_page: expect.stringContaining("/plans") });
      expect(stop.json.proposal_id).toBeUndefined();
      expect(stop.text).toContain(`Proposals ${h}, ${i} stay open`);
      expect(ads.negatives.length).toBe(before);
      expect(ads.kwStatus).toBe("ENABLED");
      expect([status(h), status(i)]).toEqual(["proposed", "proposed"]);
      // Undos together (prod, 2026-11-12: ChatGPT passed two and was refused): each applies on its own, free even at the cap.
      const fg = (db.prepare("SELECT id FROM proposals WHERE user_id = ? AND status = 'applied' AND changes LIKE '%batch f%'").get(uid) as { id: string }).id;
      const ue = (await call(t, "propose_undo", { proposal_id: e })).json.proposal_id as string;
      const ufg = (await call(t, "propose_undo", { proposal_id: fg })).json.proposal_id as string;
      expect((await call(t, "apply_changes", { proposal_ids: [ue, h] })).text).toContain("not both in one call");
      const undos = await call(t, "apply_changes", { proposal_ids: [ue, ufg] });
      expect(undos.isError).toBe(false);
      expect(undos.json).toMatchObject({ status: "applied", combined: [ue, ufg] });
      expect(undos.json.each.map((r: { status: string }) => r.status)).toEqual(["applied", "applied"]);
      expect(ads.negatives.map((n) => n.text).filter((x) => /^batch [efg]$/.test(x))).toEqual([]);
      expect((await call(t, "billing")).json.changes_applied).toBe(4);
    } finally {
      ads.failOn = undefined;
      setChangeCap(null);
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
      const u = db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-batch") as { id: string } | undefined;
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
        .filter((t) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === "user_id"));
      if (u) for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(u.id);
      db.prepare("DELETE FROM users WHERE google_sub = ?").run("google-sub-batch");
      ads.kwStatus = "ENABLED";
      ads.negatives = ads.negatives.filter((n) => !n.text.startsWith("batch"));
    }
  });

  it("refuses keyword text written with quote marks or brackets", async () => {
    // Prod, 2026-11-12: ChatGPT sent `champion"` and `"fighter jet'` as broad negatives; Google took them, and the summary read like phrase match.
    const propose = (keywords: { text: string; match_type: string }[]) => call(token, "propose_changes", { customer_id: "111-222-3333",
      changes: [{ type: "add_negative_keywords", campaign_id: "10", keywords }] });
    for (const text of ['champion"', '"fighter jet\'', "[exact words]", "'quoted'"]) {
      const r = await propose([{ text, match_type: "BROAD" }]);
      expect(r.text, text).toContain("Keyword text has quote marks or brackets");
      expect(r.text).toContain("Nothing was proposed");
    }
    const kw = await call(token, "propose_changes", { customer_id: "111-222-3333",
      changes: [{ type: "add_keywords", ad_group_id: "5", keywords: [{ text: '"phrase words"', match_type: "PHRASE" }] }] });
    expect(kw.text).toContain("Keyword text has quote marks or brackets");
    // An apostrophe inside the words is text, not notation.
    const ok = await propose([{ text: "fisherman's hat", match_type: "EXACT" }]);
    if (ok.isError) throw new Error(ok.text);
    expect(ok.json.summary).toContain("[fisherman's hat]");
    // Nested keywords (a campaign's ad groups) are found too. Undo and the drift re-proposal skip the check (session.ts propose):
    // they replay text already in an account, which may carry quotes.
    expect(quotedKeywords([{ type: "create_campaign", ad_groups: [{ keywords: [{ text: "ok words", match_type: "PHRASE" }, { text: "[bad]", match_type: "EXACT" }] }] }]))
      .toEqual(["[bad]"]);
  });

  it("with FREE_CHANGE_CAP, parallel applies can't pass on one count, and an undo of an undo counts", async () => {
    googleUser.sub = "google-sub-cap-race"; googleUser.email = "caprace@example.com";
    setChangeCap(2);
    try {
      const t = await connect(undefined, "xyz", "203.0.113.8");
      const negative = async (text: string) => (await call(t, "propose_changes", { customer_id: "1112223333",
        changes: [{ type: "add_negative_keywords", campaign_id: "10", keywords: [{ text, match_type: "PHRASE" }] }] })).json.proposal_id as string;
      // Four approvals at once against a cap of 2: each check sees the claims before it, so exactly two go through.
      const ids = [await negative("race a"), await negative("race b"), await negative("race c"), await negative("race d")];
      const results = await Promise.all(ids.map((proposal_id) => call(t, "apply_changes", { proposal_id })));
      expect(results.filter((r) => r.json.status === "applied")).toHaveLength(2);
      expect(results.filter((r) => r.json.stop === "change_limit")).toHaveLength(2);
      // An undo is free; an undo of that undo replays the original change, so it counts. Pause/enable reverses both ways.
      setChangeCap(3);
      const pause = (await call(t, "propose_changes", { customer_id: "1112223333",
        changes: [{ type: "pause_keyword", ad_group_id: "5", criterion_id: "7" }] })).json.proposal_id as string;
      expect((await call(t, "apply_changes", { proposal_id: pause })).json.status).toBe("applied");   // 3 of 3
      const undo = (await call(t, "undo_changes", { proposal_id: pause })).json.proposal_id as string;
      expect((await call(t, "apply_changes", { proposal_id: undo })).json.status).toBe("applied");    // free
      expect((await call(t, "billing")).json.changes_applied).toBe(3);
      const redo = (await call(t, "undo_changes", { proposal_id: undo })).json.proposal_id as string;
      expect((await call(t, "apply_changes", { proposal_id: redo })).json.stop).toBe("change_limit"); // counts: stopped
      setChangeCap(4);
      expect((await call(t, "apply_changes", { proposal_id: redo })).json.status).toBe("applied");
      expect((await call(t, "billing")).json.changes_applied).toBe(4);
      expect(ads.kwStatus).toBe("PAUSED");
      // Leave the shared fake keyword as the other tests expect it.
      ads.kwStatus = "ENABLED";
    } finally {
      setChangeCap(null);
      googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com";
      const u = db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-cap-race") as { id: string } | undefined;
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
        .filter((t) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === "user_id"));
      if (u) for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(u.id);
      db.prepare("DELETE FROM users WHERE google_sub = ?").run("google-sub-cap-race");
    }
  });

  it("with FREE_DAILY_ADS, stops a Free user's Google Ads calls past the day's limit; applying, the demo and listings never count", async () => {
    googleUser.sub = "google-sub-daily-ads"; googleUser.email = "dailyads@example.com";
    setChangeCap(10);
    setDailyAds(3, 50);
    try {
      const t = await connect(undefined, "xyz", "203.0.113.7");
      const uid = (db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-daily-ads") as { id: string }).id;
      const read = () => call(t, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.id, campaign.name FROM campaign" });
      expect((await call(t, "billing")).json).toMatchObject({ plan: "free", google_ads_requests_today: 0, google_ads_requests_per_day: 3, changes_included: 10 });
      const one = await read();
      expect(one.isError).toBe(false);
      expect(one.json.daily_limit).toBeUndefined();
      // A proposal reads the account, so it counts; applying it doesn't.
      const proposal = (await call(t, "propose_changes", { customer_id: "1112223333",
        changes: [{ type: "add_negative_keywords", campaign_id: "10", keywords: [{ text: "daily ads", match_type: "PHRASE" }] }] })).json.proposal_id as string;
      expect(proposal).toEqual(expect.any(String));
      // The third counted call carries the warning (80% of 3 rounds up to 3).
      const three = await read();
      expect(three.json.daily_limit).toMatchObject({ google_ads_requests_today: 3, google_ads_requests_per_day: 3, left: 0 });
      // The fourth stops: a normal result, logged as a notice with no service, account or query shape, so it never counts.
      const stop = await read();
      expect(stop.isError).toBe(false);
      expect(stop.json).toMatchObject({ stop: "daily_limit", google_ads_requests_today: 3, google_ads_requests_per_day: 3,
        upgrade: { plan: "plus", upgrade_url: expect.stringContaining("http") } });
      expect(stop.text).toContain("Daily limit: nothing ran. The Free plan includes 3 Google Ads requests a day");
      expect(stop.text).toContain("Paid plans include up to 50 a day, the fair-use limit");
      expect(db.prepare("SELECT ok, error, service, customer_id, query_shape FROM tool_calls WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(uid))
        .toMatchObject({ ok: 1, error: expect.stringMatching(/^Daily limit:/), service: null, customer_id: null, query_shape: null });
      expect((await call(t, "billing")).json.google_ads_requests_today).toBe(3);
      // Never counted, never stopped: the demo, listings, and applying (the change cap still applies to that).
      expect((await call(t, "run_gaql", { customer_id: "0000000001", query: "SELECT campaign.id FROM campaign" })).json.stop).toBeUndefined();
      expect((await call(t, "list_accounts")).json.stop).toBeUndefined();
      expect((await call(t, "apply_changes", { proposal_id: proposal })).json.status).toBe("applied");
      // ChatGPT: the same stop, no price, no plan name, only the plans page.
      const client = (db.prepare("SELECT client_id FROM tokens WHERE user_id = ? LIMIT 1").get(uid) as { client_id: string }).client_id;
      const info = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(client) as { info: string }).info;
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(JSON.stringify({ ...JSON.parse(info), redirect_uris: ["https://chatgpt.com/connector/oauth/daily"] }), client);
      const gpt = await read();
      expect(gpt.json).toMatchObject({ stop: "daily_limit", plans_page: expect.stringContaining("/plans") });
      expect(gpt.text.replace(/http:\/\/localhost:\d+\/plans\?t=[\w.-]+/g, "")).not.toMatch(/\bFree plan\b|\bPro\b|\bPlus\b|\$|upgrade/i);
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, client);
      // Yesterday's calls don't count today.
      db.prepare("UPDATE tool_calls SET at = at - 86400 WHERE user_id = ?").run(uid);
      expect((await read()).json.stop).toBeUndefined();
      // A paid plan isn't held to Free's limit, only to every plan's (50 here).
      db.prepare("UPDATE tool_calls SET at = at + 86400 WHERE user_id = ?").run(uid);
      db.prepare("UPDATE users SET plan = 'plus' WHERE id = ?").run(uid);
      expect((await read()).json.stop).toBeUndefined();
      expect((await call(t, "billing")).json).toMatchObject({ google_ads_requests_per_day: 50 });
    } finally {
      setChangeCap(null);
      setDailyAds(null, null);
    }
  });

  it("with DAILY_ADS_LIMIT, every plan stops at the fair-use ceiling with nothing to buy; unset, nothing is limited", async () => {
    googleUser.sub = "google-sub-daily-ceiling"; googleUser.email = "dailyceiling@example.com";
    const t = await connect(undefined, "xyz", "203.0.113.7");
    const uid = (db.prepare("SELECT id FROM users WHERE google_sub = ?").get("google-sub-daily-ceiling") as { id: string }).id;
    db.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(uid);
    const read = () => call(t, "run_gaql", { customer_id: "1112223333", query: "SELECT campaign.id, campaign.name FROM campaign" });
    // Off: no limit, no usage in billing.
    expect((await read()).json.stop).toBeUndefined();
    expect((await call(t, "billing")).json.google_ads_requests_per_day).toBeUndefined();
    setDailyAds(150, 2);
    try {
      // The one call already today counts; the second reaches the ceiling, the third stops.
      expect((await read()).json.daily_limit).toMatchObject({ google_ads_requests_today: 2, google_ads_requests_per_day: 2, left: 0 });
      const stop = await read();
      expect(stop.json).toMatchObject({ stop: "daily_limit", google_ads_requests_per_day: 2 });
      expect(stop.json.upgrade).toBeUndefined();
      expect(stop.text).toContain("Every plan has a fair-use limit of 2 Google Ads requests a day per login");
      expect(stop.text).toContain("adam@camberstack.io");
    } finally {
      setDailyAds(null, null);
    }
  });

  it("states the daily Google Ads limits in the docs, troubleshooting and /plans only when they're set", () => {
    expect(docsPage("https://x.test")).not.toContain("Daily limit");
    expect(plansPage("https://x.test")).not.toContain("Google Ads requests");
    setDailyAds(150, 1000);
    try {
      const line = "each login has a daily limit on Google Ads requests: 150 a day on Free and 1,000 on every other plan.";
      expect(docsPage("https://x.test")).toContain(line);
      expect(docsPage("https://x.test")).toContain('<h3>"Daily limit"</h3>');
      expect(plansPage("https://x.test")).toContain(line);
      // Not in the pitch: the home page and its pricing cards don't mention it.
      expect(homePage("https://x.test")).not.toContain("Google Ads requests");
    } finally {
      setDailyAds(null, null);
    }
  });

  it("with FREE_CHANGE_CAP, the pages name the cap and sell Plus as unlimited changes; unset, Free stays unlimited", () => {
    expect(parseChangeCap("10")).toBe(10);
    expect(parseChangeCap(undefined)).toBeNull();
    expect(parseChangeCap("0")).toBeNull();
    expect(parseCapFrom("2026-11-12T02:00:00Z")).toBe(Date.parse("2026-11-12T02:00:00Z") / 1000);
    expect(parseCapFrom(undefined)).toBe(0);
    expect(plansPage("https://x.test")).toContain("unlimited applied changes, on <strong>1 Google Ads account");
    expect(plansPage("https://x.test")).not.toContain("Plus");
    setChangeCap(10);
    try {
      const plans = plansPage("https://x.test"), home = homePage("https://x.test");
      expect(plans).toContain("10 applied changes every 30 days");
      expect(plans).toContain("Unlimited applied changes, on <strong>1 Google Ads account</strong>");
      expect(home).toContain("Free for one account. $7/month for unlimited changes");
      expect(home).toContain("Each change in a proposal you approve and apply counts, so a proposal of 5 edits uses 5");
      expect(home).not.toContain("unlimited applied changes, on <strong>1 Google Ads account");
      expect(docsPage("https://x.test")).toContain("<code>change_limit</code>");
      expect(llmsTxt("https://x.test", [])).toContain("Plus $7/month has unlimited applied changes");
    } finally { setChangeCap(null); }
  });

  it("describes Free on /plans with the change cap off and on", () => {
    const off = plansPage("https://x.test");
    setChangeCap(10);
    let on: string;
    try { on = plansPage("https://x.test"); } finally { setChangeCap(null); }
    expect(off).toContain("on <strong>1 Google Ads account</strong> at a time");
    expect(off).toContain("Search Console, Google Analytics and Tag Manager are included, for any number of sites, properties and containers. Merchant Center is included on 1 Merchant Center account.</p>");
    expect(on).toContain("Search Console, Google Analytics and Tag Manager are included, for any number of sites, properties and containers; their applied changes count toward the same allowance.");
    expect(off).toContain("Everything in Free with the trend report, on <strong>up to 5 Google Ads accounts</strong>");
    expect(on).toContain("Every tool but the trend report, with 10 applied changes every 30 days, on <strong>1 Google Ads account</strong> at a time");
    expect(on).toContain("<h2>Plus · $7/month</h2>");
    expect(on).toContain("Everything in Free with unlimited applied changes and the trend report, on <strong>up to 5 Google Ads accounts</strong>");
    // The body (the site header's nav is every page's): nothing that starts an upgrade or links the account page.
    for (const h of [off, on]) expect(h.slice(h.indexOf('<div class="legal">'))).not.toMatch(/upgrade=|Upgrade to|href="\/account/i);
  });

  it("says nothing on any page, with the change cap off or on, that the live Free plan makes untrue", () => {
    const render = () => [homePage("https://x.test"), claudeGuidePage("https://x.test"), chatgptGuidePage("https://x.test"), geminiGuidePage("https://x.test"),
      merchantCenterPage("https://x.test"), adsMcpServersPage("https://x.test"), docsPage("https://x.test"), plansPage("https://x.test"), llmsTxt("https://x.test", [])].join("\n");
    const off = render();
    setChangeCap(10);
    let on: string;
    try { on = render(); } finally { setChangeCap(null); }
    // Nothing of the one-service plan that never switched on.
    for (const h of [off, on]) expect(h).not.toMatch(/one Google service|November 1[56]|Service limit/);
    // Off: Free is unlimited, and Plus (which would equal Free) isn't offered.
    expect(off).not.toMatch(/\bPlus\b|upgrade=plus|Change limit|applied changes every/);
    // On: nothing says Free's changes are unlimited, and every place plans are detailed names the cap.
    expect(on).not.toMatch(/Free for one account, with unlimited|Free for 1 account with unlimited|every tool and unlimited changes|every tool, unlimited applied changes|Every tool, with unlimited applied changes(,| and undo,) on (<strong>)?1 Google Ads/i);
    expect(on.match(/10 applied changes every 30 days/g)!.length).toBeGreaterThanOrEqual(5);
    expect(on).toContain('"Change limit"');
    expect(on).not.toMatch(/don't count toward a plan|Plans count Google Ads accounts only/);
    expect(on).toContain("On Free, its applied changes count toward the 10 applied changes every 30 days");
    expect(on).toContain("What does Free cover?");
    // On, Plus is sold and is the highlighted plan (most users have one account); off, Pro is.
    expect(on).toContain('<div class="plan plan-pro"><h3>Plus</h3>');
    expect(on).toContain('<a class="btn" href="/account?upgrade=plus">Get Plus</a>');
    expect(on).toContain('<div class="plan"><h3>Pro</h3>');
    expect(on).toContain('<a class="btn btn-ghost" href="/account?upgrade=1">Upgrade to Pro</a>');
    expect(off).toContain('<div class="plan plan-pro"><h3>Pro</h3>');
    expect(on).toContain("<h2>Plus · $7/month</h2>");
    expect(on).toContain("Plus $7/month has unlimited applied changes and the trend report (what moved, on what day, and what changed around then) on 1 Google Ads account");
    expect(on).toContain('"name":"Plus","price":"7"');
  });

  it("names the Google services a call uses: none for the demo, listings, lookups and proposal bookkeeping", () => {
    expect(servicesOf("run_gaql", { customer_id: "111-222-3333", query: "SELECT campaign.id FROM campaign" })).toEqual(["ads"]);
    expect(servicesOf("run_gaql", { customer_id: "0000000001", query: "SELECT campaign.id FROM campaign" })).toEqual([]);
    expect(servicesOf("run_gaql", { customer_id: "111-222-3333", query: "SELECT name, category WHERE name LIKE 'campaign.%'" })).toEqual([]);
    expect(servicesOf("search_console_sites", {})).toEqual([]);
    expect(servicesOf("search_console_trend", { site_url: "sc-domain:acme.test" })).toEqual(["search_console"]);
    expect(servicesOf("analytics_report", { property_id: "123" })).toEqual(["analytics"]);
    expect(servicesOf("analytics_report", { property_id: "000000001" })).toEqual([]);
    expect(servicesOf("analytics_properties", {})).toEqual([]);
    expect(servicesOf("propose_mark_key_event", { property_id: "123" })).toEqual(["analytics"]);
    expect(servicesOf("propose_analytics_changes", { changes: [{ type: "create_ga4_property" }] })).toEqual(["analytics"]);
    expect(servicesOf("paid_organic_overlap", { customer_id: "111-222-3333", site_url: "sc-domain:acme.test" })).toEqual(["ads", "search_console"]);
    expect(servicesOf("search_console_summary", { site_url: "sc-domain:northwind-plumbing.example" })).toEqual([]);
    for (const n of ["apply_changes", "undo_changes", "change_history", "list_accounts", "switch_account", "choose_account", "billing"])
      expect(servicesOf(n, { customer_id: "111-222-3333" })).toEqual([]);
  });

  it("counts Merchant Center as a 4th service: its own for its tools, with Ads for merchant_ad_spend, none on the demo store", () => {
    expect(servicesOf("merchant_report", { account_id: "5878651753", query: "SELECT id FROM product_view" })).toEqual(["merchant"]);
    expect(servicesOf("merchant_product_issues", { account_id: "5878651753" })).toEqual(["merchant"]);
    expect(servicesOf("propose_set_product_attributes", { account_id: "5878651753", offer_id: "x" })).toEqual(["merchant"]);
    expect(servicesOf("merchant_report", { account_id: "000000001", query: "SELECT id FROM product_view" })).toEqual([]);
    expect(servicesOf("merchant_accounts", {})).toEqual([]);
    expect(servicesOf("merchant_ad_spend", { customer_id: "111-222-3333", account_id: "5878651753" })).toEqual(["ads", "merchant"]);
    expect(servicesOf("merchant_ad_spend", { customer_id: "000-000-0001", account_id: "000000001" })).toEqual([]);
    // Linking touches both services, in propose_changes as much as in ChatGPT's own tools.
    expect(servicesOf("propose_changes", { customer_id: "111-222-3333", changes: [{ type: "link_merchant_center" }] })).toEqual(["ads", "merchant"]);
    expect(servicesOf("propose_unlink_merchant_center", { customer_id: "111-222-3333" })).toEqual(["ads", "merchant"]);
    expect(servicesOf("propose_changes", { customer_id: "111-222-3333", changes: [{ type: "pause_campaign" }] })).toEqual(["ads"]);
    expect(servicesOf("propose_changes", { customer_id: "000-000-0001", changes: [{ type: "link_merchant_center" }] })).toEqual([]);
  });

  it("names Merchant Center in the plan copy", () => {
    expect(servicesOr()).toBe("Google Ads, Search Console, Google Analytics, Merchant Center or Tag Manager");
    expect(servicesAnd()).toBe("Google Ads, Search Console, Google Analytics, Merchant Center and Tag Manager");
  });

});

describe("crypto", () => {
  it("round-trips and uses a fresh IV each time", () => {
    const a = encrypt(key, "secret"), b = encrypt(key, "secret");
    expect(a).not.toBe(b);
    expect(decrypt(key, a)).toBe("secret");
  });
});

describe("Merchant Center rollout", () => {
  const listTools = async (token: string) => ((await (await fetch(`${base}/mcp`, { method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } })).json())
    .result.tools as { name: string }[]).map((t) => t.name).filter((n) => n.startsWith("merchant_"));

  it("lists the tools for every user, and adds Merchant Center by link with just its scope", async () => {
    const owner = await connect();
    expect(await listTools(owner)).toEqual(["merchant_accounts", "merchant_product_issues", "merchant_report", "merchant_ad_spend"]);
    const out = (await call(owner, "merchant_accounts")).json;
    expect(out.accounts[0].account_id).toBe("000000001");
    expect(out.grant_url).toContain("/connect/merchant-center?t=");
    const go = await fetch(out.grant_url, { redirect: "manual" });
    expect(new URL(go.headers.get("location")!).searchParams.get("scope")).toBe("openid email https://www.googleapis.com/auth/content");

    googleUser.sub = "google-sub-outsider"; googleUser.email = "outsider@example.com";
    let outsider = "";
    try { outsider = await connect(); } finally { googleUser.sub = "google-sub-1"; googleUser.email = "Owner@Example.com"; }
    expect(await listTools(outsider)).toEqual(["merchant_accounts", "merchant_product_issues", "merchant_report", "merchant_ad_spend"]);
    expect(await fetch(`${base}/terms`).then((r) => r.text())).toContain("Merchant Center");
  });
});

/** One connection for the Merchant Center tests below: connecting is rate limited. */
let mcOwner: Promise<string> | undefined;
const merchantOwner = () => (mcOwner ??= connect());

describe("Merchant Center changes on the demo account", () => {
  it("proposes an override, applies it, and undo puts the feed's value back", async () => {
    const owner = await merchantOwner();
    const priceIssue = async () => ((await call(owner, "merchant_product_issues", { account_id: "000000001" })).json.issues as { code: string; products: number }[])
      .find((i) => i.code === "price_mismatch")?.products ?? 0;
    expect(await priceIssue()).toBe(2);

    const p = await call(owner, "propose_merchant_changes", { account_id: "000000001", changes: [
      { type: "set_product_attributes", offer_id: "NW-TWH-50", attributes: { price: 1099 } }] });
    expect(p.json.summary).toContain("price 1,149.00 USD → 1,099.00 USD");
    expect(p.json.summary).toContain("ahead of feed");  // the one-time link is part of what's approved
    expect(await priceIssue()).toBe(2);  // proposing writes nothing

    const applied = await call(owner, "apply_changes", { proposal_id: p.json.proposal_id });
    expect(applied.json.status).toBe("applied");
    expect(await priceIssue()).toBe(1);

    const again = await call(owner, "propose_merchant_changes", { account_id: "000000001", changes: [
      { type: "set_product_attributes", offer_id: "NW-TWH-50", attributes: { price: 1099 } }] });
    expect(again.text).toContain("already in place");

    const undo = await call(owner, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(undo.json.summary).toContain("NW-TWH-50 (none: the feed's values)");
    expect((await call(owner, "apply_changes", { proposal_id: undo.json.proposal_id })).json.status).toBe("applied");
    expect(await priceIssue()).toBe(2);
  });

  it("excludes products from Shopping ads, and refuses a product that isn't there", async () => {
    const owner = await merchantOwner();
    const p = await call(owner, "propose_merchant_changes", { account_id: "000000001", changes: [
      { type: "exclude_products", offer_ids: ["NW-SP-12", "NW-GD-34"] }] });
    expect(p.json.summary).toMatch(/Exclude 2 products from shopping ads: NW-SP-12, NW-GD-34 ⚠/);
    expect((await call(owner, "apply_changes", { proposal_id: p.json.proposal_id })).json.status).toBe("applied");
    const clicks = (await call(owner, "merchant_report", { account_id: "000000001",
      query: "SELECT offer_id, clicks FROM product_performance_view WHERE date DURING LAST_7_DAYS AND marketing_method = 'ADS' AND offer_id = 'NW-SP-12'" })).json;
    expect(clicks.rows[0].clicks).toBe(0);
    const missing = await call(owner, "propose_merchant_changes", { account_id: "000000001", changes: [
      { type: "set_product_attributes", offer_id: "NOPE", attributes: { brand: "X" } }] });
    expect(missing.text).toContain("No product with offer_id NOPE");
    const lower = await call(owner, "propose_merchant_changes", { account_id: "000000001", changes: [
      { type: "set_product_attributes", offer_id: "nw-gd-34", attributes: { brand: "X" } }] });
    expect(lower.json.summary).toContain("NW-GD-34");
    await call(owner, "discard_proposal", { proposal_id: lower.json.proposal_id });
    await call(owner, "apply_changes", { proposal_id: (await call(owner, "undo_changes", { proposal_id: p.json.proposal_id })).json.proposal_id });
  });
});

describe("Merchant Center plan allowance", () => {
  it("counts Merchant Center accounts in their own pool, apart from Google Ads", async () => {
    const owner = await merchantOwner();
    // Earlier tests leave this user on Pro; the allowance is clearest on Free (1 of each).
    const was = db.prepare("SELECT plan, stripe_customer, stripe_sub FROM users WHERE email = 'owner@example.com'").get() as Record<string, unknown>;
    db.prepare("UPDATE users SET plan = 'free', stripe_customer = NULL, stripe_sub = NULL WHERE email = 'owner@example.com'").run();
    try {
      const report = (id: string) => call(owner, "merchant_report", { account_id: id, query: "SELECT id FROM product_view" });
      expect((await report("111")).isError).toBe(false);
      // Google Ads use (earlier tests) doesn't count here, and Free covers one Merchant Center account too.
      const second = await report("222");
      expect(second.text).toContain("Plan limit:");
      expect(second.text).toContain("Merchant Center account");
      expect(second.text).not.toContain("Account switch:");
      expect((await report("111")).isError).toBe(false);
      expect((await report("000000001")).isError).toBe(false);  // the demo never counts
      const plan = (await call(owner, "billing")).json;
      expect(plan.merchant_center_accounts_in_use).toEqual(["111"]);
      expect(plan.accounts_in_use).not.toContain("mc:111");

      // A login with more Merchant Center accounts than the plan covers: the user picks before the first call takes one.
      const id = (db.prepare("SELECT id FROM users WHERE email = 'owner@example.com'").get() as { id: string }).id;
      db.prepare("DELETE FROM tool_calls WHERE user_id = ? AND customer_id LIKE 'mc:%'").run(id);
      const factory = deps.merchantFactory!;
      deps.merchantFactory = (u) => ({ ...factory(u), accounts: async () => [{ account_id: "111", name: "One" }, { account_id: "222", name: "Two" }] });
      try {
        const asked = (await report("222")).json;
        expect(asked.notice).toContain("Account choice: this plan covers 1 Merchant Center account");
        expect(asked.accounts.map((a: { customer_id: string }) => a.customer_id)).toEqual(["mc:111", "mc:222"]);
        expect((await call(owner, "switch_account", { customer_id: "mc:222" })).isError).toBe(false);
        const after = await report("222");
        expect(after.isError).toBe(false);
        expect(after.text).not.toContain("Account choice");
      } finally { deps.merchantFactory = factory; }
    } finally {
      db.prepare("UPDATE users SET plan = ?, stripe_customer = ?, stripe_sub = ? WHERE email = 'owner@example.com'").run(was.plan, was.stripe_customer, was.stripe_sub);
    }
  });

  it("refuses a Merchant Center proposal on an account this login can't reach, before reading any product", async () => {
    // Security review 2026-11-13: Camberstack's own products are read from its database, so an update_product proposal on
    // another merchant's id printed that product's old title and price. The gate runs before anything resolves.
    const owner = await merchantOwner();
    const factory = deps.merchantFactory!;
    let ownReads = 0;
    deps.merchantFactory = (u) => {
      const m = factory(u);
      return { ...m, accounts: async () => [{ account_id: "111", name: "One" }],
        ownProducts: async (id: string) => { ownReads++; return (await (m as Partial<typeof m>).ownProducts?.(id)) ?? []; } };
    };
    try {
      const before = (db.prepare("SELECT count(*) n FROM proposals").get() as { n: number }).n;
      const r = await call(owner, "propose_merchant_changes", { account_id: "999", changes: [
        { type: "update_product", offer_id: "SKU-1", attributes: { price: 0.01 } }] });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("999 isn't a Merchant Center account this login can reach");
      expect(ownReads).toBe(0);
      expect((db.prepare("SELECT count(*) n FROM proposals").get() as { n: number }).n).toBe(before);
      // A reachable account gets past the gate to the product check itself: SKU-1 isn't a Camberstack product there.
      const ok = await call(owner, "propose_merchant_changes", { account_id: "111", changes: [
        { type: "update_product", offer_id: "SKU-1", attributes: { price: 1 } }] });
      expect(ok.text).not.toContain("this login can reach");
      expect(ok.text).toContain("isn't a product Camberstack created");
      expect(ownReads).toBe(1);
    } finally { deps.merchantFactory = factory; }
  });
});

describe("Merchant Center issues by ad spend (demo)", () => {
  it("ranks the problems by what they earned in Shopping ads, and flags the ones that stopped", async () => {
    const owner = await merchantOwner();
    const r = (await call(owner, "merchant_ad_spend", { customer_id: "000-000-0001", account_id: "000000001", days: 30 })).json;
    // Both accounts log, or the Merchant Center one never counts against its allowance.
    expect((db.prepare("SELECT customer_id c FROM tool_calls WHERE tool LIKE 'merchant_ad_spend%' ORDER BY rowid DESC LIMIT 2").all() as { c: string }[]).map((x) => x.c).sort())
      .toEqual(["0000000001", "mc:000000001"]);
    expect(r.note).toMatch(/demo/i);
    expect(r.shopping_ad_cost).toBeGreaterThan(0);
    // The two disapproved best sellers come first: they earned the most, and stopped 9 days ago.
    expect(r.products.slice(0, 2).map((p: any) => [p.offer_id, p.status, p.stopped_spending]))
      .toEqual([["NW-TWH-50", "NOT_ELIGIBLE_OR_DISAPPROVED", true], ["NW-TWH-38", "NOT_ELIGIBLE_OR_DISAPPROVED", true]]);
    expect(r.products[0].ad_conversion_value).toBeGreaterThan(0);
    // A demoted product still spends, at half strength.
    expect(r.products.find((p: any) => p.offer_id === "NW-GD-34")).toMatchObject({ status: "ELIGIBLE_LIMITED", stopped_spending: false });
    // Healthy products aren't listed; a product that never spent (pending review) isn't either.
    expect(r.products.map((p: any) => p.offer_id)).not.toContain("NW-SP-12");
    expect(r.products.map((p: any) => p.offer_id)).not.toContain("NW-TWH-27");
    expect(r.problem_products).toBe(8);
  });
});

describe("Merchant Center ↔ Google Ads link (demo)", () => {
  it("links, shows the link, and undo unlinks; only the demo store links to the demo Ads account", async () => {
    const owner = await merchantOwner();
    const links = async () => (await call(owner, "run_gaql", { customer_id: "000-000-0001",
      query: "SELECT product_link.resource_name, product_link.merchant_center.merchant_center_id FROM product_link" })).json.rows ?? [];
    expect((await call(owner, "propose_changes", { customer_id: "000-000-0001", changes: [{ type: "link_merchant_center", merchant_center_id: "5878651753" }] })).text)
      .toContain("links only the demo Merchant Center account");
    const p = await call(owner, "propose_changes", { customer_id: "000-000-0001", changes: [{ type: "link_merchant_center", merchant_center_id: "000000001" }] });
    expect(p.json.summary).toContain("Link Merchant Center account 000000001 to this Google Ads account");
    expect(await links()).toHaveLength(0);
    expect((await call(owner, "apply_changes", { proposal_id: p.json.proposal_id })).json.status).toBe("applied");
    expect(JSON.stringify(await links())).toContain("000000001");
    const again = await call(owner, "propose_changes", { customer_id: "000-000-0001", changes: [{ type: "link_merchant_center", merchant_center_id: "000000001" }] });
    expect(again.text).toContain("already in place");
    const undo = await call(owner, "undo_changes", { proposal_id: p.json.proposal_id });
    expect(undo.json.summary).toContain("Unlink Merchant Center account 000000001 from this Google Ads account ⚠");
    expect((await call(owner, "apply_changes", { proposal_id: undo.json.proposal_id })).json.status).toBe("applied");
    expect(await links()).toHaveLength(0);
  });
});

describe("shared plans: nothing of a teammate's reaches the other side", () => {
  it("every tool, the account page and the plan limit stay clean, on Claude and ChatGPT, as member and as owner", async () => {
    const token = await connect(), clientId = lastClientId;
    await call(token, "list_accounts");
    const uid = (db.prepare("SELECT user_id FROM tool_calls ORDER BY id DESC LIMIT 1").get() as { user_id: string }).user_id;
    const saved = db.prepare("SELECT plan, stripe_customer, stripe_sub, email, plan_reset_at FROM users WHERE id = ?").get(uid) as Record<string, string | null>;
    const info = (db.prepare("SELECT info FROM clients WHERE client_id = ?").get(clientId) as { info: string }).info;
    const t = Math.floor(Date.now() / 1000), secretIds = ["7770000001", "7770000002", "7770000003", "7770000004", "7770000005"];
    const secrets = [...secretIds, ...secretIds.map((c) => `${c.slice(0, 3)}-${c.slice(3, 6)}-${c.slice(6)}`), "88812345", "Secret campaign", "third@secret.example"];
    db.prepare("INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, created_at) VALUES ('mate', 'g-mate', 'mate@secret.example', 'pro', 'cus_mate', 'sub_mate', ?)").run(t);
    for (const c of [...secretIds.slice(0, 4), "mc:88812345"]) db.prepare("INSERT INTO tool_calls (at, user_id, customer_id, tool, ok, ms, bytes) VALUES (?, 'mate', ?, 'account_overview', 1, 1, 1)").run(t, c);
    db.prepare("INSERT INTO proposals (id, user_id, customer_id, changes, summary, status, created_at, applied_at) VALUES ('p-mate', 'mate', ?, '[]', 'Pause Secret campaign', 'applied', ?, ?)").run(secretIds[0], t, t);
    const login = await fetch(`${base}/account/login`, { redirect: "manual" });
    const cookie = await signIn(new URL(login.headers.get("location")!), stateCookie(login));
    const sweep = async (who: string, others: string[]) => {
      const texts: [string, string][] = [];
      // With room for this login's account, then with the teammate holding all five.
      for (const [full, chatgpt] of [[false, false], [false, true], [true, false], [true, true]]) {
        db.prepare("DELETE FROM tool_calls WHERE user_id = ? OR customer_id = ?").run(uid, secretIds[4]);
        if (full) db.prepare("INSERT INTO tool_calls (at, user_id, customer_id, tool, ok, ms, bytes) VALUES (?, 'mate', ?, 'account_overview', 1, 1, 1)").run(t, secretIds[4]);
        db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(chatgpt ? JSON.stringify({ ...JSON.parse(info), redirect_uris: ["https://chatgpt.com/connector/oauth/abc"] }) : info, clientId);
        const list = (await (await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } })).json()).result.tools as { name: string; annotations: { readOnlyHint: boolean }; inputSchema: { required?: string[] } }[];
        // Every read tool that needs nothing, or only an account; and the ways to name someone else's proposal.
        for (const x of list) {
          if (!x.annotations.readOnlyHint) continue;
          const need = x.inputSchema.required ?? [];
          if (need.length === 0) texts.push([x.name, (await call(token, x.name)).text]);
          else if (need.length === 1 && need[0] === "customer_id") for (const c of ["1112223333", "9998887777"]) texts.push([x.name, (await call(token, x.name, { customer_id: c })).text]);
        }
        for (const x of ["discard_proposal", "apply_changes", chatgpt ? "propose_undo" : "undo_changes"]) texts.push([x, (await call(token, x, { proposal_id: "p-mate" })).text]);
      }
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, clientId);
      const page = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
      expect(page).toContain('id="team"');
      texts.push(["/account", page]);
      expect(texts.length).toBeGreaterThan(20);
      expect(texts.some(([, x]) => x.includes("Plan limit:"))).toBe(true);
      for (const [name, text] of texts) for (const secret of others) expect(text.includes(secret), `${who}: ${name} shows ${secret}`).toBe(false);
      for (const [name, text] of texts) if (name !== "/account") expect(text.includes("mate@secret.example"), `${who}: ${name} shows the address`).toBe(false);
    };
    try {
      db.prepare("DELETE FROM tool_calls WHERE user_id = ?").run(uid);
      db.prepare("UPDATE users SET plan = 'pro', stripe_customer = NULL, stripe_sub = NULL WHERE id = ?").run(uid);
      db.prepare("INSERT INTO team_members (owner_id, email, member_id, invited_at, joined_at) VALUES ('mate', ?, ?, ?, ?)").run(saved.email, uid, t - 60, t - 60);
      db.prepare("INSERT INTO team_members (owner_id, email, invited_at) VALUES ('mate', 'third@secret.example', ?)").run(t - 60);
      await sweep("member", secrets);
      // The other way round: this user pays, the teammate is the member.
      db.prepare("DELETE FROM team_members").run(); db.prepare("DELETE FROM tool_calls WHERE user_id = ?").run(uid);
      db.prepare("UPDATE users SET stripe_customer = 'cus_o', stripe_sub = 'sub_o' WHERE id = ?").run(uid);
      db.prepare("UPDATE users SET stripe_sub = NULL WHERE id = 'mate'").run();
      db.prepare("INSERT INTO team_members (owner_id, email, member_id, invited_at, joined_at) VALUES (?, 'mate@secret.example', 'mate', ?, ?)").run(uid, t - 60, t - 60);
      await sweep("owner", secrets.slice(0, -1));
      // Clean at the source: the guard had nothing to blank.
      expect(db.prepare("SELECT count(*) n FROM team_events WHERE kind = 'leak'").get()).toEqual({ n: 0 });
    } finally {
      db.prepare("UPDATE clients SET info = ? WHERE client_id = ?").run(info, clientId);
      db.prepare("DELETE FROM team_members").run(); db.prepare("DELETE FROM users WHERE id = 'mate'").run(); db.prepare("DELETE FROM tool_calls WHERE user_id = 'mate'").run(); db.prepare("DELETE FROM proposals WHERE id = 'p-mate'").run();
      db.prepare("UPDATE users SET plan = ?, stripe_customer = ?, stripe_sub = ? WHERE id = ?").run(saved.plan, saved.stripe_customer, saved.stripe_sub, uid);
    }
  });
});

describe("disconnecting with a paid plan", () => {
  it("cancels it, and says so before and after, on the account page", async () => {
    const add = (id: string, plan: string, sub: string | null) => {
      db.prepare("INSERT INTO users (id, google_sub, email, plan, stripe_customer, stripe_sub, sub_period_end, created_at) VALUES (?, ?, ?, ?, ?, ?, 4072550400, 1)").run(id, `g-${id}`, `${id}@x.example`, plan, sub && "cus_x", sub);
      const g = db.prepare("SELECT enc_refresh FROM users WHERE email = 'owner@example.com'").get() as { enc_refresh: string };
      db.prepare("UPDATE users SET enc_refresh = ? WHERE id = ?").run(g.enc_refresh, id);
      db.prepare("INSERT INTO web_sessions (token_hash, kind, subject, expires_at) VALUES (?, 'acc_', ?, 4072550400)").run(createHash("sha256").update(id).digest("hex"), id);
    };
    add("dpay", "pro", "sub_x"); add("ddown", "pro", "sub_x"); add("dfree", "free", null);
    try {
      for (const [id, says] of [["dpay", true], ["ddown", true], ["dfree", false]] as const) {
        subX.down = id === "ddown";
        const cookie = `cs_account=${id}`;
        const before = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
        expect(before).toContain("I want to disconnect");
        expect(before.includes("Disconnecting also cancels your Pro plan: you keep it until January 20")).toBe(says);
        const done = await fetch(`${base}/account/disconnect`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: "confirm=yes" });
        const page = await done.text();
        expect(page).toContain("access to your Google Ads account is revoked");
        expect(page.includes("Your Pro plan is canceled: it ends on January 20")).toBe(id === "dpay");
        expect(page.includes("Your Pro plan isn&#39;t canceled yet")).toBe(id === "ddown");
        expect((db.prepare("SELECT enc_refresh e FROM users WHERE id = ?").get(id) as { e: string | null }).e).toBeNull();  // off either way
      }
      expect(subX.writes).toEqual(["cancel_at_period_end=true"]);
      // Back on the account page, the plan says it's ending and how to keep it.
      db.prepare("INSERT INTO web_sessions (token_hash, kind, subject, expires_at) VALUES (?, 'acc_', 'dpay', 4072550400)").run(createHash("sha256").update("dpay2").digest("hex"));
      expect(await (await fetch(`${base}/account`, { headers: { cookie: "cs_account=dpay2" } })).text()).toContain("Canceled: ends on January 20 and won&#39;t renew. To keep it, choose Manage billing.");
    } finally {
      subX.down = false;
      for (const id of ["dpay", "ddown", "dfree"]) { db.prepare("DELETE FROM disconnects WHERE user_id = ?").run(id); db.prepare("DELETE FROM web_sessions WHERE subject = ?").run(id); db.prepare("DELETE FROM users WHERE id = ?").run(id); }
    }
  });
});
