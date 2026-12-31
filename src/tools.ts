import type { Entry } from "./entries.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { MAX_CHANGES, MERCHANT_LINK_CHANGES, PUBLIC_CHANGES, PublicChangeSchema } from "./changes.js";
import { DEMO_PROPERTY, landingPages, listProperties, report } from "./ga4.js";
import { DEMO_MERCHANT, listMerchantAccounts, merchantReport, productIssues } from "./merchant.js";
import { PUBLIC_MC_CHANGES, PublicMcChangeSchema, mcTarget } from "./merchant-changes.js";
import { fieldQuery, queryShape } from "./gaql.js";
import { reachDays } from "./reach.js";
import { GA_TARGET, PUBLIC_GA_CHANGES, PublicGaChangeSchema, gaSetup } from "./ga4-changes.js";
import { PUBLIC_SC_CHANGES, SC_TARGET, ScChangeSchema } from "./search-console-changes.js";
import { FEEDBACK_KINDS, type FeedbackKind } from "./feedback.js";
import { ACCOUNT_CHOICE_PREFIX, ACCOUNT_WINDOW_DAYS, DAILY_LIMIT_PREFIX, AGENCY_ACCOUNTS, AGENCY75_ACCOUNTS, PLUS_TOOLS, agency75On, PRO_ACCOUNTS, PlanLimitError, SwitchNotice, type Service } from "./plans.js";
import { MEMBER_LIMIT_NOTE } from "./teams.js";
import { DEMO_SITE } from "./demo.js";
import { isDemo, type Account, type ScWindowOpts, type UserSession } from "./session.js";
import { isUnexpected, reportError } from "./sentry.js";
import { MAX_URLS, PageSpeedClient, type Strategy } from "./pagespeed.js";
import { CONTAINER_PATH, DEMO_GTM_ACCOUNT, listContainers, tagManagerSetup } from "./gtm.js";
import { GTM_TARGET, PUBLIC_GTM_CHANGES, PublicGtmChangeSchema } from "./gtm-changes.js";
import { NotGrantedError, grantName } from "./google.js";
import { adsReport, campaignDetails, conversionTracking, keywordsReport, searchTerms } from "./reads.js";
import { nextStep } from "./unreadable.js";

const SERVER_NAME = "camberstack";
export const SERVER_VERSION = "0.63.2";

const INSTRUCTIONS = `Camberstack connects the user's Google Ads account.
Start with list_accounts. With several accounts (an agency's clients, or several brands), accounts_health checks every one at once for what needs attention, without using any of the plan's accounts. Answer the user's questions with account_overview, campaign_details, conversion_tracking, search_terms_report, ads_report and keywords_report; performance_trend (Plus and above) for what changed lately and why; run_gaql (read-only) for anything they don't cover. To change something: propose_changes → show the user the summary and ask for approval → apply_changes.
Never call apply_changes unless the user has explicitly approved that specific proposal in this conversation. Applied proposals can be reversed with undo_changes, except deletions Google can't reverse: their summary says so with a ⚠, so tell the user before they approve.
Each Google service is added separately: when a result says one isn't part of the connection, give the user its grant_url (one click adds it); never tell them to reconnect.
For keyword_ideas and keyword_metrics, leave out location_ids to count searches where the account's campaigns target; pass them (a country, a place or an id) to research another market, or "worldwide" for every location. Each result's target says which market was counted.
For Search Console, lead with search_console_summary (per-query rows leave out rare queries). Camberstack can submit and remove sitemaps and add or remove properties, as proposals like any other change. It can't request indexing, and verifying a property's ownership is done in Search Console.
Account 000-000-0001 is a demo with sample data: anyone can try every tool on it, and changes there never touch Google. Always say when you are using it.`;

/** ChatGPT's connections have no propose_changes or undo_changes: one propose_<operation> tool per change, and propose_undo. */
const CHATGPT_INSTRUCTIONS = INSTRUCTIONS
  .replace("propose_changes → show", "the propose_<operation> tool for that change (propose_pause_campaign, propose_set_daily_budget, …) → show")
  .replace("reversed with undo_changes", "reversed with propose_undo (a proposal like any other: approve, then apply_changes)")
  // OpenAI's guidelines: no plan names or upgrade pitches in ChatGPT (session.ts plansPage).
  .replace("performance_trend (Plus and above)", "performance_trend (not on every plan)");

/** Added where the Merchant Center tools are listed: a store owner may have no Google Ads account at all. */
const MERCHANT_INSTRUCTIONS = `
Camberstack also connects Google Merchant Center: for products and Shopping, start with merchant_accounts, not list_accounts. Merchant Center needs no Google Ads account.
For a site's tags and conversion tracking, start with tag_manager_containers, then tag_manager_setup. Tag Manager changes reach the site only once publish_container runs.`;

/** Put first on /analytics/mcp, the Google Analytics listing's URL: its users come for GA4, many with no Google Ads account. */
const ANALYTICS_LEAD = `Camberstack connects the user's Google Analytics 4 properties, alongside Google Ads, Search Console, Merchant Center and Tag Manager.
For Google Analytics, start with analytics_properties, then analytics_report for any GA4 question, analytics_landing_pages for where visitors land and whether they convert, and analytics_setup for how a property is set up (streams, key events, Google Ads links). Google Analytics property 000000001 is a demo with sample data: say so when you use it. Merchant Center's demo account has the same number, so a "property" or a GA4 question means the Google Analytics tools, never the Merchant Center ones.
The rest of this applies when the user asks about Google Ads or the other services.

`;

/** Put first on /tag-manager/mcp, the Tag Manager listing's URL. The applying and undo rules follow in the main instructions. */
const TAG_MANAGER_LEAD = `Camberstack connects the user's Google Tag Manager containers, alongside Google Ads, Google Analytics 4, Search Console and Merchant Center.
For Tag Manager, start with tag_manager_containers, then tag_manager_setup on a container: its issues are the tracking problems found, each with its fix. Tag changes reach the site only once publish_container is approved and applied, so say when something isn't live yet. When conversions are missing, check the other side too: conversion_tracking for Google Ads conversion actions, analytics_setup for GA4 key events and measurement IDs. Container GTM-DEMO01 is a demo with sample data: say so when you use it.
The rest of this applies when the user asks about Google Ads or the other services.

`;

const LEADS: Record<Entry, string> = { ads: "", analytics: ANALYTICS_LEAD, tag_manager: TAG_MANAGER_LEAD };

/**
 * The user's pick after an "Account choice:" notice. ChatGPT gets it as choose_account: its review flagged the name
 * switch_account as inconsistent with the tool once 0.29.0 removed switching (2026-11-11). Other clients keep
 * switch_account, since they cache tool lists.
 */
const PICK_TOOLS = new Set(["switch_account", "choose_account"]);

/** The read tools in reads.ts (0.45.0), for what users most often wrote run_gaql for. */
const READ_TOOLS = ["campaign_details", "conversion_tracking", "search_terms_report", "ads_report", "keywords_report", "performance_trend"];

/** Tools that read or propose on one Google Ads account, so count toward the plan's accounts (session.ts checkAccount). */
const GATED = new Set(["merchant_ad_spend", "account_overview", "local_services_report", ...READ_TOOLS, "change_results", "run_gaql", "keyword_ideas", "keyword_metrics", "propose_changes", "paid_organic_overlap", "switch_account", "choose_account",
  ...[...PUBLIC_CHANGES, ...MERCHANT_LINK_CHANGES].map((c) => `propose_${c.shape.type.value}`)]);

const LINK_CHANGES = new Set(MERCHANT_LINK_CHANGES.map((c) => c.shape.type.value as string));
const LINK_TOOLS = new Set([...LINK_CHANGES].map((c) => `propose_${c}`));
/** Tools that read or change one Merchant Center account (account_id): their own allowance, logged as mc:<id>. */
const MC_GATED = new Set(["merchant_product_issues", "merchant_report", "propose_merchant_changes", ...PUBLIC_MC_CHANGES.map((c) => `propose_${c.shape.type.value}`)]);

const GA_PROPOSES = new Set(PUBLIC_GA_CHANGES.map((c) => `propose_${c.shape.type.value}`));
const SC_PROPOSES = new Set(PUBLIC_SC_CHANGES.map((c) => `propose_${c.shape.type.value}`));
const GTM_PROPOSES = new Set(PUBLIC_GTM_CHANGES.map((c) => `propose_${c.shape.type.value}`));
/**
 * The Google services a call uses on real data, logged per call (tool_calls.service) for the reports. Listing what a
 * login can reach (list_accounts, search_console_sites, analytics_properties, merchant_accounts) and the demo account, site, property and store
 * use none; nor do apply/undo/history, which act on an existing proposal.
 */
export function servicesOf(name: string, a: unknown): Service[] {
  const x = (a ?? {}) as { customer_id?: unknown; site_url?: unknown; property_id?: unknown; account_id?: unknown; container?: unknown;
    account?: unknown; changes?: { property_id?: unknown; site_url?: unknown; type?: unknown; container?: unknown; account?: unknown }[] };
  const realGa = (p: unknown) => p !== DEMO_PROPERTY;
  const realMc = typeof x.account_id === "string" && x.account_id !== DEMO_MERCHANT;
  // Linking touches Ads and Merchant Center both.
  if (LINK_TOOLS.has(name) || (name === "propose_changes" && x.changes?.some((c) => LINK_CHANGES.has(String(c?.type)))))
    return typeof x.customer_id === "string" && !isDemo(x.customer_id) ? ["ads", "merchant"] : [];
  if (name === "merchant_ad_spend")
    return [...(typeof x.customer_id === "string" && !isDemo(x.customer_id) ? ["ads" as const] : []), ...(realMc ? ["merchant" as const] : [])];
  if (MC_GATED.has(name)) return realMc ? ["merchant"] : [];
  // Reads every client account of the login; the demo-only login is the one case it isn't real Ads data, and rare.
  if (name === "accounts_health") return ["ads"];
  if (name === "paid_organic_overlap")
    return [...(typeof x.customer_id === "string" && !isDemo(x.customer_id) ? ["ads" as const] : []), ...(x.site_url !== DEMO_SITE ? ["search_console" as const] : [])];
  if (GATED.has(name) && !PICK_TOOLS.has(name)) return typeof x.customer_id === "string" && !isDemo(x.customer_id) && !isLookup(name, a) ? ["ads"] : [];
  if ((name.startsWith("search_console_") && name !== "search_console_sites") || SC_PROPOSES.has(name)) return x.site_url !== DEMO_SITE ? ["search_console"] : [];
  if (name === "propose_search_console_changes") return (x.changes ?? []).some((c) => c?.site_url !== DEMO_SITE) ? ["search_console"] : [];
  if (["analytics_report", "analytics_landing_pages", "analytics_setup"].includes(name) || GA_PROPOSES.has(name)) return realGa(x.property_id) ? ["analytics"] : [];
  // The demo account and everything in it (its container, and containers created there) are sample data.
  const realGtm = (c: unknown) => !(typeof c === "string" && (c === DEMO_GTM_ACCOUNT || c.startsWith(`${DEMO_GTM_ACCOUNT}/`)));
  if (name === "tag_manager_setup" || GTM_PROPOSES.has(name)) return realGtm(x.container ?? x.account) ? ["tag_manager"] : [];
  if (name === "propose_tag_manager_changes") return (x.changes ?? []).some((c) => realGtm(c?.container ?? c?.account)) ? ["tag_manager"] : [];
  // create_ga4_property has no property_id: a new property is real.
  if (name === "propose_analytics_changes") return (x.changes ?? []).some((c) => realGa(c?.property_id)) ? ["analytics"] : [];
  return [];
}

/** A run_gaql field lookup reads Google's field catalog, not the account named: no plan gate, and no account in the log. */
const isLookup = (name: string, a: unknown) => {
  const q = (a as { query?: unknown } | undefined)?.query;
  return name === "run_gaql" && typeof q === "string" && fieldQuery(q) !== null;
};

const customerId = z.string().describe("Google Ads customer ID, with or without dashes (from list_accounts)");
const locationIds = z.array(z.string().trim().min(1).max(80)).min(1).max(10).optional()
  .describe("Where to count searches; leave out for where the account's campaigns target. Each a geo target id (2840 United States, "
    + "2040 Austria), a country or its code (\"Austria\", \"AT\"), a place (\"Springfield, Illinois\"), or \"worldwide\" alone for every location");
const languageId = z.string().trim().min(1).max(40).optional()
  .describe("Language id (1000 English, 1001 German), name or code (\"de\"). Leave out for the campaigns' language, or every language when you name locations");
const months = z.number().int().min(1).max(48).optional()
  .describe("Months of history to last month: 12 if left out, 48 most");
const siteUrl = z.string().min(1).describe("Search Console property exactly as search_console_sites lists it, e.g. sc-domain:example.com or https://www.example.com/");
const days = z.number().int().min(1).max(365).default(30).describe("Look-back window in days, ending yesterday");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Window options shared by the Search Console tools: a day count, or exact dates; optionally Google's not-yet-final recent days. */
type ScArgs = { site_url: string } & ScWindowOpts;
const exactDates = {
  start_date: ymd.optional().describe("Exact first day, YYYY-MM-DD"),
  end_date: ymd.optional().describe("Exact last day, YYYY-MM-DD"),
};
const scWindowShape = (defaultDays: number, maxDays: number) => ({
  days: z.number().int().min(1).max(maxDays).default(defaultDays).describe("Look-back window in days, ending 3 days ago (yesterday with fresh)"),
  ...exactDates,
  fresh: z.boolean().default(false).describe("Include the last 2-3 days, which Google is still filling in (they read low). Use to check something from the last few days"),
});
const gtmContainer = z.string().regex(CONTAINER_PATH, "accounts/<id>/containers/<id>").describe("The container, as tag_manager_containers lists it, e.g. accounts/123/containers/456");
const merchantId = z.string().regex(/^\d+$/, "digits only").describe("Merchant Center account ID, digits only (from merchant_accounts)");
const propertyId = z.string().regex(/^\d+$/, "digits only").describe("GA4 property id, digits only (from analytics_properties)");
/** Window options shared by the Google Analytics tools: a day count ending yesterday, or exact dates. */
const gaWindowShape = {
  days: z.number().int().min(1).max(540).default(28).describe("Look-back window in days, ending yesterday"),
  ...exactDates,
};
type GaWindow = { days: number; start_date?: string; end_date?: string };
const excludeQueryRegex = z.string().min(1).max(500).optional()
  .describe("Leave out queries matching this RE2 regex, typically the brand name, e.g. (?i)acme|ac me");

/** Past this, indentation is most of the reply (a 100-row table pretty-printed is one number per line): send it on one line. */
const PRETTY_MAX = 20_000;
function ok(data: unknown) {
  const pretty = JSON.stringify(data, null, 2);
  return { content: [{ type: "text" as const, text: pretty.length > PRETTY_MAX ? JSON.stringify(data) : pretty }] };
}
function fail(e: unknown) {
  // A plan limit carries its facts as fields (plans.ts PlanLimitError); the first line stays the sentence logs match on.
  const detail = e instanceof PlanLimitError ? `\n${JSON.stringify(e.detail, null, 2)}` : "";
  return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}${detail}` }], isError: true };
}

/** Tools whose answer says which accounts the plan has in use, in our words (session.ts hideTeammates). */
const OWN_TEXT = new Set(["billing", "list_accounts", "switch_account", "choose_account"]);

interface ToolCall {
  tool: string;
  customerId: string | null;
  ok: boolean;
  error: string | null;
  ms: number;
  bytes: number;
  /** run_gaql and merchant_report (MCQL quotes values the same way): gaql.ts queryShape, never the values. */
  queryShape?: string | null;
  /** servicesOf, comma-joined, on a call that ran (null when it used none, or was refused). */
  service?: string | null;
  /** The grant link this call handed out (google.ts grantName), in an error or a result's grant_url. */
  grantOffered?: string | null;
  /** What the result raised (flagsOf), comma-joined. */
  flags?: string | null;
  /** How far back the call's data reaches, in days (reach.ts); null with no window. */
  reachDays?: number | null;
}

/**
 * What a result raised, for the admin's Checks and Previews cards (0.44.1): account_overview's attention keys (the counts
 * and links riding along aside), preview:<account> for a preview, wording_review on a proposal, and whether a Local
 * Services report found anything. Keys and ids only, never values.
 */
export function flagsOf(name: string, result: unknown, previewOf: string | null): string | null {
  const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const f: string[] = [];
  if (previewOf) f.push(`preview:${previewOf}`);
  if (r.attention && typeof r.attention === "object") f.push(...Object.keys(r.attention).filter((k) => !k.startsWith("more_") && k !== "recommendations_page"));
  if (r.wording_review) f.push("wording_review");
  // A guessed Search Console property answered by the one that covers it (sc-property.ts, 0.55.0).
  if (r.site_resolved) f.push("site_resolved");
  if (name === "local_services_report") f.push(r.none ? "lsa_empty" : "lsa_data");
  // accounts_health: which kinds of problem it found, and whether the plan hid some accounts' numbers (the upsell's reach).
  if (name === "accounts_health" && Array.isArray(r.need_attention)) {
    f.push(...new Set((r.need_attention as { attention: { flag: string }[] }[]).flatMap((x) => x.attention.map((a) => a.flag))));
    if (r.plan) f.push("numbers_hidden");
  }
  return f.length ? f.join(",") : null;
}

/** A personal grant link (grant.ts) in a tool's output; the group is its kind. */
const GRANT_LINK = /\/connect\/([a-z-]+)\?t=/;

/** What the /tools page and llms.txt show about each tool; filled as buildServer registers them. */
export interface ToolDoc { name: string; title: string; description: string; inputSchema?: z.ZodRawShape; annotations: ToolAnnotations }

export function buildServer(session: () => UserSession, log: (c: ToolCall) => void = () => {}, catalog: ToolDoc[] = [],
  o: { chatgpt?: boolean; entry?: Entry; pagespeed?: PageSpeedClient; stuck?: (tool: string, error: string) => string | null;
    feedback?: (kind: FeedbackKind, message: string) => Promise<{ sent: boolean; email: string }> } = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: LEADS[o.entry ?? "ads"] + (o.chatgpt ? CHATGPT_INSTRUCTIONS : INSTRUCTIONS) + MERCHANT_INSTRUCTIONS });
  const wrap = <A>(name: string, fn: (a: A) => Promise<unknown> | unknown) => {
    return async (a: A) => {
      const t0 = Date.now();
      const lookup = isLookup(name, a);
      const acc = (a as { account_id?: unknown } | undefined)?.account_id;
      const cid = lookup ? undefined : MC_GATED.has(name) && typeof acc === "string" ? mcTarget(acc)
        : (a as { customer_id?: unknown } | undefined)?.customer_id;
      let out: ReturnType<typeof ok> | ReturnType<typeof fail>;
      let release = () => {};
      let notice: string | null = null;
      let preview = false;
      let previewText: string | null = null;
      let flags: string | null = null;
      let offered: string | null = null;
      const services = servicesOf(name, a);
      // Counts toward the daily Google Ads limits (plans.ts setDailyAds): a call on a real Google Ads account.
      const adsCall = services.includes("ads");
      try {
        // The daily Google Ads limits stop a counted call before anything else, so a stopped call takes no account.
        if (adsCall) session().checkDailyAds();
        // A Plus tool stops a Free user before the account gate, so the stop never takes Free's one account (session.ts requirePlus).
        if (PLUS_TOOLS.has(name) && typeof cid === "string") session().requirePlus(name, cid);
        if ((GATED.has(name) || MC_GATED.has(name)) && typeof cid === "string") {
          // switch_account/choose_account is the user's pick after an "Account choice:" notice: it takes the account without asking again.
          const done = await session().checkAccount(cid, PICK_TOOLS.has(name), name === "account_overview");
          previewText = done.preview ?? null;
          preview = !!previewText;
          release = done;
        }
        const result = await fn(a);
        try { flags = flagsOf(name, result, preview && typeof cid === "string" ? cid.replace(/-/g, "") : null); } catch { /* never breaks a tool */ }
        // A look before the plan's first pick (session.ts admit): it took no account, and the model should say so.
        const body = previewText ? { preview: previewText, ...(result as object) } : result;
        const warn = adsCall ? session().dailyAdsWarning() : {};
        out = ok(warn.daily_limit && body && typeof body === "object" && !Array.isArray(body) ? { ...(body as object), ...warn } : body);
      } catch (e) {
        if (e instanceof SwitchNotice) {
          // A question for the user, not a failure: a normal result (plans.ts SwitchNotice).
          notice = e.message;
          out = ok({ notice: e.message, ...e.detail });
        } else if (e instanceof NotGrantedError) {
          // A service the user hasn't added yet: the way forward, not a failure. A normal result shaped like the listing
          // tools' (search_console_sites, …), logged like a notice (ok, no account or service, the text kept in error),
          // so it stays out of error counts, alerts and the directories' reliability metrics.
          if (e.link) offered = grantName(e.kind, e.edit);
          notice = e.message;
          out = ok({ not_granted: e.message, ...(e.link ? { grant_url: e.link } : {}),
            note: "Nothing failed: this needs a Google service the user hasn't added yet. Say so plainly and give them grant_url "
              + "(one click adds it, then ask again); never tell them to reconnect." });
        } else {
          out = fail(e);
          if (isUnexpected(e)) reportError(e, name);
        }
      }
      // Not the account choice notice: it lists what Google says this login can reach.
      if ((notice || previewText || OWN_TEXT.has(name)) && !notice?.startsWith(ACCOUNT_CHOICE_PREFIX)) {
        try {
          out.content[0]!.text = session().hideTeammates(out.content[0]!.text, name, typeof cid === "string" ? cid.replace(/-/g, "") : null);
        } catch { /* a guard must never break a tool */ }
      }
      try {
        log({
          // A notice logs as ok but with no account, since none was used (session.ts usage); its text stays in error.
          // A preview logs no account either: tool_calls.customer_id is what takes one for the plan (session.ts usage).
          tool: name, customerId: typeof cid === "string" && !notice && !preview ? (cid.startsWith("mc:") ? cid : cid.replace(/-/g, "")) : null,
          ok: !("isError" in out), error: "isError" in out ? out.content[0]!.text.slice(7, 1007) : notice?.slice(0, 1000) ?? null,
          ms: Date.now() - t0, bytes: out.content[0]!.text.length,
          // A daily-limit stop ran no query: no shape, so the gap and reliability audits don't read it as one.
          queryShape: (name === "run_gaql" || name === "merchant_report") && typeof (a as { query?: unknown })?.query === "string"
            && !notice?.startsWith(DAILY_LIMIT_PREFIX) ? queryShape((a as { query: string }).query) : null,
          service: services.length && !("isError" in out) && !notice && !preview ? services.join(",") : null,
          // A result's grant_url (search_console_sites, analytics_properties, …) names only the service, never edit.
          grantOffered: offered ?? GRANT_LINK.exec(out.content[0]!.text)?.[1] ?? null,
          flags,
          reachDays: reachDays(name, a),
        });
      } catch { /* logging must never break a tool */ }
      release();  // after the log: the account now counts as used from tool_calls instead
      // The same wall a third time: only the user knows what they were after, so give the model a line to pass on.
      // After the log: stuckNow counts this error, and the log keeps it as Google or our code wrote it.
      if ("isError" in out) {
        try {
          const extra = o.stuck?.(name, out.content[0]!.text.slice(7));
          if (extra) out = { ...out, content: [{ type: "text" as const, text: `${out.content[0]!.text}\n\n${extra}` }] };
        } catch { /* a hint must never break a tool */ }
      }
      return out;
    };
  };
  // annotations.title repeats each tool's title: Claude's connector directory reads the name from there.
  // `as never`: registerTool infers its handler type from a literal inputSchema, which a helper cannot pass through.
  const tool = <A>(name: string, config: { title: string; description: string; inputSchema?: z.ZodRawShape; annotations: ToolAnnotations },
    fn: (a: A) => Promise<unknown> | unknown) => (catalog.push({ name, ...config }),
    server.registerTool(name, {
      ...config,
      inputSchema: config.inputSchema && z.object(config.inputSchema),
      annotations: { ...config.annotations, title: config.title },
    }, wrap(name, fn) as never));
  // Every tool sets all three hints (publish.test.ts): ChatGPT's plugin review rejects an unset one.
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

  tool("list_accounts", {
    title: "List Google Ads accounts",
    description: "Lists every Google Ads account this login can reach, including client accounts under a manager (MCC). Start here. "
      + "spentLast30Days says whether an account had ad spend in the last 30 days (show it when the user picks one). "
      + "When the user's plan is at its limit, each account also says whether the plan covers it (plan_status: active or locked).",
    annotations: read,
  }, async () => {
    const s = session();
    const accounts = await s.withActivity(await s.accounts({ fresh: true }));
    const demo = accounts.some((a) => isDemo(a.customerId));
    const grantUrl = s.lastUnreadable.find((u) => u.grant_url)?.grant_url;
    // Only a plan at its limit says anything: until then every account is open, and there's nothing to explain.
    const st = s.planState(new Set(accounts.filter((a) => a.manager).map((a) => a.customerId)));
    const counted = (a: Account) => !a.manager && !isDemo(a.customerId);
    const status = (c: string) => (st.active.includes(c) ? "active" : "locked");
    return {
      accounts: st.full ? accounts.map((a) => counted(a) ? { ...a, plan_status: status(a.customerId) } : a) : accounts,
      ...(st.full && accounts.some((a) => counted(a) && !st.active.includes(a.customerId)) ? { plan: {
        plan: s.planName, accounts_included: s.accountLimit, active_accounts: st.shown.active,
        read_only_preview: `account_overview on a locked account gives a read-only look without taking it, once per account every ${ACCOUNT_WINDOW_DAYS} days`,
        switching: `None: this plan's accounts are taken. Another opens on ${st.opensOn} if ${st.shown.oldest} isn't used again before then`
            + (st.team?.role === "member" ? `. ${MEMBER_LIMIT_NOTE}` : s.chatgpt || s.planName === "agency75" ? "." : s.planName === "agency" ? (agency75On() ? ", or on Agency 75, which covers more (the billing tool has the switch link)." : ".")
              : s.planName === "plus" ? ", or on Pro or Agency, which cover more (the billing tool has the switch link)."
              : s.isPro ? ", or on Agency, which covers more (the billing tool has the switch link)."
              : ", or on Pro or Agency, which cover more (the billing tool has the upgrade links)."),
      } } : {}),
      // Before the limit, the first accounts any tool touches become the plan's, unasked: a Free user with 5 accounts was
      // given whichever the AI overviewed first (2026-10-23). With more accounts than the plan has room for, ask first.
      ...(!st.full && accounts.filter((a) => counted(a) && !st.used.includes(a.customerId)).length > s.accountLimit - st.used.length ? { plan: {
        plan: s.planName, accounts_included: s.accountLimit, active_accounts: st.shown.active,
        choosing: `${s.afterPaidNote()}This plan covers ${s.accountLimit} Google Ads account${s.accountLimit === 1 ? "" : "s"} at a time, and the first `
          + `${s.accountLimit === 1 ? "account" : "accounts"} a tool is used on become${s.accountLimit === 1 ? "s" : ""} the plan's `
          + `(after that, no switching until one has gone ${ACCOUNT_WINDOW_DAYS} days unused). This login has more, so ask the user which to work on before `
          + "calling any tool with a customer_id, and don't survey several on your own. If the user wants to compare before choosing, "
          + "accounts_health checks every account at once without taking any, and "
          + `account_overview gives a read-only preview of an account without taking it, once per account every ${ACCOUNT_WINDOW_DAYS} days. The demo account never counts.`,
      } } : {}),
      // Each with what to do about it (unreadable.ts), so the AI isn't left to read Google's code alone.
      ...(s.lastUnreadable.length ? { unreadable: s.lastUnreadable.map((u) => {
        const step = u.grant_url ? null : nextStep(u.error);
        return step?.model ? { ...u, next_step: step.model } : u;
      }) } : {}),
      // Results waiting on accounts the plan covers (a locked account's change_results would be refused): result-notes.ts.
      ...s.resultsNote(accounts.filter((a) => counted(a) && (!st.full || st.active.includes(a.customerId))).map((a) => a.customerId), "list_accounts"),
      // Google Ads wasn't granted (connected for Search Console only): one link adds it, nothing to reconnect.
      ...(grantUrl ? { grant_url: grantUrl, note: `The user IS connected, as ${s.user.email}, but without Google Ads access, so only the demo `
        + "account (sample data) is offered. Tell the user plainly, and give them grant_url: it adds Google Ads to this connection." }
      // Without "signed in as", models read demo-only as "not signed in" and send the user to reconnect, which changes nothing.
      : demo ? { note: `The user IS connected and signed in, as ${s.user.email}; there is nothing to reconnect. That Google login has no `
        + "readable Google Ads account, so only the demo account (sample data, a fictional business) is offered. Tell the user plainly that "
        + "it is a demo, and if `unreadable` is present, explain why their real accounts are missing. To use a real account: give "
        + `${s.user.email} access in Google Ads (Admin, then Access and security), or disconnect and connect again with the Google login that has it.` } : {}),
    };
  });

  tool("account_overview", {
    title: "Account overview",
    description: "Spend, clicks, conversions and cost per conversion per campaign over a window, plus `attention` when something needs a look: "
      + "disapproved ads, Google's recommendations, conversions that stopped or went quiet, short calls not counted, keyword URLs overriding "
      + "the ad's, recent bid strategy changes, and wording attorney advertising rules restrict.",
    inputSchema: { customer_id: customerId, days },
    annotations: read,
  }, ({ customer_id, days }: { customer_id: string; days: number }) => session().overview(customer_id, days));

  tool("local_services_report", {
    title: "Local Services ads report",
    description: "Local Services ads (read-only): spend per Local Services campaign, leads by type, status, charge and credit, "
      + "and Google's verification checks on the business. No lead contact details.",
    inputSchema: { customer_id: customerId, days: z.number().int().min(1).max(90).default(30).describe("Look-back window in days") },
    annotations: read,
  }, ({ customer_id, days }: { customer_id: string; days: number }) => session().localServices(customer_id, days));

  const scopeIds = {
    campaign_id: z.string().regex(/^\d+$/, "digits only").optional().describe("Only this campaign (campaign_id from account_overview)"),
    ad_group_id: z.string().regex(/^\d+$/, "digits only").optional().describe("Only this ad group (from campaign_details)"),
  };
  tool("campaign_details", {
    title: "Campaign details",
    description: "One campaign's setup and results in one call: status and why it isn't serving, budget, bid strategy and targets, networks, "
      + "start/end, locations by name (with radius and exclusions), languages, ad schedule, location mode, negative keywords and shared negative "
      + "lists, sitelinks/callouts/call assets (its own and the account's it inherits), conversion goals it bids on and its conversions per conversion action, its ad groups with results, and search impression share lost to budget and rank.",
    inputSchema: { customer_id: customerId, campaign_id: z.string().regex(/^\d+$/, "digits only").describe("campaign_id from account_overview"), days },
    annotations: read,
  }, ({ customer_id, campaign_id, days }: { customer_id: string; campaign_id: string; days: number }) =>
    session().readOn(customer_id, (r, demo) => campaignDetails(r, campaign_id, days, demo)));

  tool("conversion_tracking", {
    title: "Conversion tracking",
    description: "How the account counts conversions: every conversion action (primary or not, type, source, counting, value, lookback, "
      + "attribution, GA4 event) with its conversions and last conversion date, auto-tagging and conversion "
      + "settings, the goals bidding uses, a `watch` list of problems, and `fix`: steps for each, naming the change to propose.",
    inputSchema: { customer_id: customerId, days },
    annotations: read,
  }, ({ customer_id, days }: { customer_id: string; days: number }) =>
    session().readOn(customer_id, (r, demo) => conversionTracking(r, days, demo)));

  tool("search_terms_report", {
    title: "Search terms report",
    description: "What people actually searched before clicking the ads: each term with the keyword it matched, cost, clicks and conversions, "
      + "sorted by cost, with totals for spend on terms that never converted. Whole account, or one campaign or ad group.",
    inputSchema: { customer_id: customerId, ...scopeIds, days,
      limit: z.number().int().min(1).max(500).default(100).describe("Terms to list, by cost") },
    annotations: read,
  }, (a: { customer_id: string; campaign_id?: string; ad_group_id?: string; days: number; limit: number }) =>
    session().readOn(a.customer_id, (r) => searchTerms(r, a)));

  tool("ads_report", {
    title: "Ads report",
    description: "The account's ads with their headlines and descriptions (pins and Google's performance labels), final URL, ad strength, "
      + "approval and policy issues, why one isn't serving, and results in the window. Whole account, or one campaign or ad group.",
    inputSchema: { customer_id: customerId, ...scopeIds, days,
      include_paused: z.boolean().default(false).describe("Also list paused ads"),
      limit: z.number().int().min(1).max(200).default(50).describe("Ads to list, by cost") },
    annotations: read,
  }, (a: { customer_id: string; campaign_id?: string; ad_group_id?: string; days: number; include_paused: boolean; limit: number }) =>
    session().readOn(a.customer_id, (r) => adsReport(r, a)));

  tool("keywords_report", {
    title: "Keywords report",
    description: "The account's keywords with match type, status and why one isn't serving, Quality Score and its three parts, bid, "
      + "and results in the window, plus ad-group negative keywords. Whole account, or one campaign or ad group.",
    inputSchema: { customer_id: customerId, ...scopeIds, days,
      include_paused: z.boolean().default(false).describe("Also list paused keywords"),
      limit: z.number().int().min(1).max(500).default(100).describe("Keywords to list, by cost") },
    annotations: read,
  }, (a: { customer_id: string; campaign_id?: string; ad_group_id?: string; days: number; include_paused: boolean; limit: number }) =>
    session().readOn(a.customer_id, (r) => keywordsReport(r, a)));

  tool("accounts_health", {
    title: "Check every account at once",
    description: "Checks every Google Ads client account this login reaches (up to 75), in one call, for what needs attention in the last 30 days "
      + "against the 30 before: conversion tracking that stopped recording, ads that stopped spending, spend with no conversions, conversions down by "
      + "half on similar spend, and disapproved ads. Returns the accounts that need attention, most urgent first, and the ones with nothing flagged. "
      + "Use it for \"which of my clients need attention\", \"check all my accounts\", \"anything wrong across my accounts this week\", or to help choose which "
      + "account to work on. It uses none of the plan's accounts; numbers show for the accounts the plan covers, and the rest say what's wrong in words. "
      + "Takes 5 to 40 seconds with many accounts.",
    annotations: read,
  }, () => session().accountsHealth());

  tool("performance_trend", {
    title: "Performance trend: what changed and why",
    description: `${o.chatgpt ? "Not on every plan" : "Plus and above"} (works on the demo account for anyone). `
      + "What changed lately: the last `days` against the same length before, "
      + "for the account or one campaign. Lists the campaigns that moved (spend, conversions, cost per conversion), the day each one shifted, "
      + "budget- and rank-lost impression share before and after, and what was changed in the account around that day, from Google's change log "
      + "(made anywhere: Google Ads, Camberstack, other tools, rules, auto-applied recommendations), and the day-by-day line. "
      + "Use it for \"why did conversions drop\", \"what changed this month\", \"is this campaign getting worse\".",
    inputSchema: { customer_id: customerId, campaign_id: z.string().regex(/^\d+$/, "digits only").optional().describe("Only this campaign (campaign_id from account_overview)"),
      days: z.number().int().min(7).max(90).default(28).describe("Days in each period, ending yesterday; compared with the same number of days before") },
    annotations: read,
  }, (a: { customer_id: string; campaign_id?: string; days: number }) => session().trend(a.customer_id, a));

  tool("run_gaql", {
    title: "Run a read-only GAQL query",
    description: "Runs any read-only Google Ads Query Language SELECT for questions the other tools don't cover (campaign_details, conversion_tracking, search_terms_report, ads_report and keywords_report cover the common reads). Returns up to 500 rows. "
      + "Google rejects queries that break these rules: selecting or segmenting by segments.date needs a finite range in WHERE "
      + "(segments.date DURING LAST_30_DAYS, or BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD'); click_view needs a single day (segments.date = 'YYYY-MM-DD'); "
      + "every field used in WHERE or ORDER BY must also be in SELECT. "
      + "Maximize clicks is target_spend in the API: campaign.target_spend.cpc_bid_ceiling_micros (there is no campaign.maximize_clicks). "
      + "Unsure of a field's name or whether it fits this FROM? Look it up first with a query that has no FROM, which reads Google's field "
      + "catalog instead of the account (any customer_id): SELECT name, category, selectable WHERE name LIKE '%search_term%', or "
      + "SELECT attribute_resources, metrics, segments WHERE name = 'campaign' for what can be used FROM campaign.",
    inputSchema: { customer_id: customerId, query: z.string().describe("A GAQL SELECT statement") },
    annotations: read,
  }, ({ customer_id, query }: { customer_id: string; query: string }) => session().runQuery(customer_id, query));

  tool("keyword_ideas", {
    title: "Keyword ideas (Keyword Planner)",
    description: "Google Keyword Planner ideas from seed keywords, a landing-page URL or a whole site: average and monthly searches, competition and the top-of-page bid range in the account's currency, biggest first. Ideas the account already targets, or already blocks as negatives, are marked in_account. Changes nothing.",
    inputSchema: {
      customer_id: customerId,
      keywords: z.array(z.string().min(1).max(80)).max(20).optional().describe("Up to 20 seed keywords"),
      url: z.string().url().optional().describe("A page to pull ideas from, such as the ad's landing page"),
      site: z.string().min(3).max(253).optional().describe("A whole site's domain, yours or a competitor's (example.com), on its own"),
      location_ids: locationIds, language_id: languageId, months,
      min_searches: z.number().int().min(0).default(0).describe("Drop ideas below this many average monthly searches"),
      limit: z.number().int().min(1).max(200).default(50).describe("Most ideas to return"),
    },
    annotations: read,
  }, ({ customer_id, ...o }: { customer_id: string; keywords?: string[]; url?: string; site?: string; location_ids?: string[]; language_id?: string; months?: number; min_searches: number; limit: number }) =>
    session().keywordIdeas(customer_id, o));

  tool("keyword_metrics", {
    title: "Keyword volume and bids (Keyword Planner)",
    description: "Google Keyword Planner numbers for an exact list of keywords: average and monthly searches, competition and the top-of-page bid range in the account's currency. Use it to size keywords before adding them or to check a trend. "
      + "Send the whole list in one call, not one per keyword: Keyword Planner rate-limits bursts. "
      + "Over 100 come back as a compact table (columns, months, rows). Changes nothing.",
    inputSchema: {
      customer_id: customerId,
      keywords: z.array(z.string().min(1).max(80)).min(1).max(500).describe("Keywords to look up, up to 500"),
      location_ids: locationIds, language_id: languageId, months,
      by_location: z.boolean().optional().describe("Also count each location alone, to compare markets (up to 100 keywords)"),
    },
    annotations: read,
  }, ({ customer_id, ...o }: { customer_id: string; keywords: string[]; location_ids?: string[]; language_id?: string; months?: number; by_location?: boolean }) =>
    session().keywordMetrics(customer_id, o));

  tool("search_console_sites", {
    title: "List Search Console sites",
    description: "Lists the websites (Search Console properties) this Google login can read. Use a site_url from here in the other Search Console tools.",
    annotations: read,
  }, async () => { const s = session(); return s.searchConsoleSites(); });

  tool("search_console_summary", {
    title: "Search Console summary",
    description: "A website's total organic Google Search clicks, impressions, CTR and average position over a window, next to the same "
      + "number of days before it, with the change. Site-wide totals, more complete than adding up per-query rows. Changes nothing.",
    inputSchema: { site_url: siteUrl, ...scWindowShape(28, 240) },
    annotations: read,
  }, ({ site_url, ...o }: ScArgs) => session().searchConsoleSummary(site_url, o));

  tool("search_console_performance", {
    title: "Search Console performance",
    description: "Organic Google Search clicks, impressions, CTR and average position for a website, grouped by query, page, country, device or date, most clicks first. "
      + "Search Console's last 2-3 days are incomplete, so the window ends 3 days ago unless fresh is set. Group by query and page together "
      + "to see whether several pages compete for the same search; by page and date to see when a page's impressions or position changed. Changes nothing.",
    inputSchema: {
      site_url: siteUrl,
      ...scWindowShape(28, 480),
      dimensions: z.array(z.enum(["query", "page", "country", "device", "date"])).min(1).max(3).default(["query"]).describe("What to group by"),
      query_contains: z.string().min(1).max(200).optional().describe("Only queries containing this text"),
      page_contains: z.string().min(1).max(500).optional().describe("Only pages whose URL contains this text"),
      query_regex: z.string().min(1).max(500).optional().describe("Only queries matching this RE2 regex"),
      exclude_query_regex: excludeQueryRegex,
      page_regex: z.string().min(1).max(500).optional().describe("Only pages whose URL matches this RE2 regex"),
      limit: z.number().int().min(1).max(1000).default(50).describe("Most rows to return"),
    },
    annotations: read,
  }, ({ site_url, ...o }: ScArgs & { dimensions: string[];
    query_contains?: string; page_contains?: string; query_regex?: string; exclude_query_regex?: string; page_regex?: string; limit: number }) =>
    session().searchConsolePerformance(site_url, o));

  tool("search_console_trend", {
    title: "Search Console trend",
    description: "Compares a window with the same number of days right before it, query by query and page by page: rising, falling, new and "
      + "lost queries, rising searches the site is losing position on, and rising and falling pages. Totals are the site's true totals. Changes nothing.",
    inputSchema: {
      site_url: siteUrl, ...scWindowShape(28, 240), exclude_query_regex: excludeQueryRegex,
      min_impressions: z.number().int().min(0).default(10).describe("Skip queries and pages under this many impressions in both windows"),
      limit: z.number().int().min(1).max(200).default(25).describe("Most rows in each list"),
    },
    annotations: read,
  }, ({ site_url, ...o }: ScArgs & { exclude_query_regex?: string; min_impressions: number; limit: number }) =>
    session().searchConsoleTrend(site_url, o));

  tool("search_console_opportunities", {
    title: "Search Console opportunities",
    description: "Finds where more organic clicks are within reach: queries on positions 4-20 with the clicks a realistic climb would add, top-5 "
      + "queries with an unusually low click-through rate (a title or description to fix), and question-shaped queries. Changes nothing.",
    inputSchema: {
      site_url: siteUrl, ...scWindowShape(90, 480), exclude_query_regex: excludeQueryRegex,
      limit: z.number().int().min(1).max(200).default(25).describe("Most rows in each list"),
    },
    annotations: read,
  }, ({ site_url, ...o }: ScArgs & { exclude_query_regex?: string; limit: number }) =>
    session().searchConsoleOpportunities(site_url, o));

  tool("search_console_inspect_urls", {
    title: "Inspect URLs in Google's index",
    description: "Google's index record for each page: indexed or not and the reason (for example \"Discovered - currently not indexed\"), "
      + "last crawl, robots.txt and fetch result, the canonical Google chose against the one the page declares, and structured-data items "
      + "with their errors. Use it when a page gets no impressions, or seems to have dropped, before assuming a ranking problem. Changes nothing.",
    inputSchema: {
      site_url: siteUrl,
      urls: z.array(z.string().url().max(2000)).min(1).max(20).describe("Full page URLs inside the property, up to 20 per call (Google allows 2,000 a day per site)"),
    },
    annotations: read,
  }, ({ site_url, urls }: { site_url: string; urls: string[] }) => session().searchConsoleInspectUrls(site_url, urls));

  tool("search_console_sitemaps", {
    title: "Search Console sitemaps",
    description: "The sitemaps submitted for a website: when Google last downloaded each one, how many URLs it lists, and its error and "
      + `warning counts. Changes nothing: ${o.chatgpt ? "propose_submit_sitemap" : "propose_search_console_changes"} submits one.`,
    inputSchema: { site_url: siteUrl },
    annotations: read,
  }, ({ site_url }: { site_url: string }) => session().searchConsoleSitemaps(site_url));

  tool("search_console_site_audit", {
    title: "Site audit (crawl)",
    description: "Crawls a Search Console property's own website, politely and up to max_pages, and reports what holds back indexing and clicks: "
      + "broken pages and the links to them, redirect chains, noindex or redirecting pages in the sitemap, canonical conflicts, missing or duplicate "
      + "titles and descriptions, H1 problems, orphan pages nothing links to, pages missing from the sitemap, slow pages, and Google's index status "
      + "for a sample. Only verified properties. Takes up to a minute. Changes nothing.",
    inputSchema: {
      site_url: siteUrl,
      max_pages: z.number().int().min(10).max(300).default(100).describe("Most pages to fetch"),
      index_sample: z.number().int().min(0).max(20).default(10).describe("Pages to check in Google's index (URL Inspection), likeliest problems first"),
      limit: z.number().int().min(1).max(100).default(15).describe("Most rows in each list"),
    },
    annotations: read,
  }, ({ site_url, ...o }: { site_url: string; max_pages: number; index_sample: number; limit: number }) =>
    session().searchConsoleSiteAudit(site_url, o));

  if (!o.chatgpt) tool("propose_search_console_changes", {
    title: "Propose Search Console changes (applies nothing)",
    description: "Checks Search Console changes against the live property and stores them as a proposal with a plain-English summary; nothing is changed. "
      + "Show the summary to the user and apply only after they approve, with apply_changes (undo_changes reverses it, except where a ⚠ line says it can't). "
      + "Supported: submit_sitemap (also resubmits, so Google reads it again), delete_sitemap, add_site (unless the login already owns the domain, it stays unverified until the user verifies ownership in Search Console), "
      + "remove_site. Requesting indexing isn't possible through Google's API. A connection made before editing existed answers with a link that adds it. Point out any ⚠ line before they approve.",
    inputSchema: { changes: z.array(ScChangeSchema).min(1).max(20).describe("Changes to propose; several can go in one proposal") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ changes }: { changes: unknown[] }) => session().propose(SC_TARGET, changes));

  tool("paid_organic_overlap", {
    title: "Paid vs organic overlap",
    description: "Joins a Google Ads account's search terms with a website's Search Console queries over the same days. Returns paid_and_ranking "
      + "(searches you pay for where the site already ranks near the top organically, with ad spend) and organic_gaps (searches the site "
      + "shows up for on page 2 or lower with no ad or keyword). Changes nothing; follow up with propose_changes.",
    inputSchema: {
      customer_id: customerId, site_url: siteUrl,
      days: z.number().int().min(7).max(480).default(90).describe("Look-back window in days, ending 3 days ago"),
      max_position: z.number().min(1).max(10).default(3).describe("paid_and_ranking: average organic position at or better than this"),
      min_impressions: z.number().int().min(0).default(100).describe("organic_gaps: only queries with at least this many impressions"),
      limit: z.number().int().min(1).max(200).default(25).describe("Most rows in each list"),
    },
    annotations: read,
  }, ({ customer_id, site_url, ...o }: { customer_id: string; site_url: string; days: number; max_position: number; min_impressions: number; limit: number }) =>
    session().paidOrganicOverlap(customer_id, site_url, o));

  tool("analytics_properties", {
    title: "List Google Analytics properties",
    description: "Lists the Google Analytics 4 properties this Google login can read. Use a property_id from here in the other Google Analytics tools. "
      + "If Google Analytics isn't part of the connection yet, says so and returns grant_url, a personal link the user opens to add it.",
    annotations: read,
  }, async () => { const s = session(); return listProperties(s.ga); });

  tool("analytics_setup", {
    title: "Google Analytics setup",
    description: "How a GA4 property is set up: its web streams with their measurement IDs (what the site's tag must use), which events are key events "
      + "(GA4's conversions), which Google Ads accounts it's linked to, and its custom dimensions and metrics with the name analytics_report takes. "
      + "Check this before proposing setup changes. Changes nothing.",
    inputSchema: { property_id: propertyId },
    annotations: read,
  }, ({ property_id }: { property_id: string }) => gaSetup(session().ga, property_id));

  if (!o.chatgpt) tool("propose_analytics_changes", {
    title: "Propose Google Analytics changes (applies nothing)",
    description: "Checks Google Analytics setup changes against the live property and stores them as a proposal with a plain-English summary; "
      + "nothing is changed. Show the summary to the user and apply only after they approve, with apply_changes (undo_changes reverses it). "
      + "Supported: create_ga4_property (a property plus a web stream; the applied result gives the measurement ID and the tag the site needs), "
      + "mark_key_event / unmark_key_event (GA4's conversions), set_key_event_counting (GA4 only: an Ads import keeps its own Count), link_google_ads / unlink_google_ads, register_custom_dimension / register_custom_metric (make a parameter reportable), set_custom_metric_unit, archive_custom_dimension / archive_custom_metric. Point out any ⚠ line before they approve.",
    inputSchema: { changes: z.array(PublicGaChangeSchema).min(1).max(20).describe("Changes to propose; several can go in one proposal") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ changes }: { changes: unknown[] }) => session().propose(GA_TARGET, changes));

  tool("analytics_landing_pages", {
    title: "Google Analytics landing pages",
    description: "Where visitors land and whether it works: sessions, users, engagement rate, key events (GA4's conversions) and key event rate "
      + "per landing page, most sessions first. Pass channel to see one source, e.g. \"Paid Search\" for Google Ads traffic or \"Organic Search\". Changes nothing.",
    inputSchema: { property_id: propertyId, ...gaWindowShape,
      channel: z.string().min(1).max(100).optional().describe("Only sessions whose default channel group contains this, e.g. Paid Search, Organic Search, Direct"),
      limit: z.number().int().min(1).max(500).default(25).describe("Most landing pages to return") },
    annotations: read,
  }, ({ property_id, ...o }: GaWindow & { property_id: string; channel?: string; limit: number }) => landingPages(session().ga, property_id, o));

  tool("analytics_report", {
    title: "Run a Google Analytics report",
    description: "Any GA4 report: dimensions and metrics by their GA4 API names, highest first. Common dimensions: date, landingPage, pagePath, "
      + "sessionDefaultChannelGroup, sessionSourceMedium, sessionCampaignName, sessionGoogleAdsCampaignName, deviceCategory, country, eventName. "
      + "Common metrics: sessions, totalUsers, engagedSessions, engagementRate, keyEvents, sessionKeyEventRate, screenPageViews, ecommercePurchases, purchaseRevenue. "
      + "For Google search queries, clicks and positions use search_console_performance: GA4's organicGoogleSearch* fields need Search Console linked in GA4 and combine with few dimensions. Changes nothing.",
    inputSchema: { property_id: propertyId, ...gaWindowShape,
      dimensions: z.array(z.string().regex(/^[A-Za-z][\w:]*$/)).max(5).default([]).describe("GA4 dimension names; none gives totals"),
      metrics: z.array(z.string().regex(/^[A-Za-z][\w:]*$/)).min(1).max(10).describe("GA4 metric names"),
      filter: z.object({ dimension: z.string().regex(/^[A-Za-z][\w:]*$/), contains: z.string().min(1).max(200) }).optional()
        .describe("Only rows whose dimension contains this text (case-insensitive)"),
      order_by: z.string().optional().describe("A requested metric (highest first) or dimension (A to Z, dates oldest first); defaults to the first metric"),
      limit: z.number().int().min(1).max(1000).default(50).describe("Most rows to return") },
    annotations: read,
  }, ({ property_id, ...o }: GaWindow & { property_id: string; dimensions: string[]; metrics: string[];
    filter?: { dimension: string; contains: string }; order_by?: string; limit: number }) => report(session().ga, property_id, o));

  tool("landing_page_speed", {
    title: "Landing page speed (PageSpeed Insights)",
    description: "Google PageSpeed Insights: whether real visitors get a fast page (Core Web Vitals, last 28 days), a Lighthouse "
      + "score, and the fixes worth most. Use it on ad landing pages (from landing_page_view or analytics_landing_pages) when clicks don't convert; "
      + "landing-page experience is part of Quality Score. Any public URL. Send a whole site at once; the rest come back in remaining. Changes nothing.",
    inputSchema: {
      urls: z.array(z.string().url().max(2000).regex(/^https?:\/\//i, "http(s) URLs only")).min(1).max(MAX_URLS).describe("Page URLs"),
      strategy: z.enum(["mobile", "desktop"]).default("mobile").describe("Device to test as"),
      fixes: z.number().int().min(0).max(15).default(5).describe("Fixes per page"),
    },
    annotations: read,
  }, ({ urls, strategy, fixes }: { urls: string[]; strategy: Strategy; fixes: number }) =>
    (o.pagespeed ?? new PageSpeedClient(undefined)).check(urls, { strategy, fixes, token: () => session().googleAccessToken(), userId: session().user.id }));

  // Tag Manager.
  tool("tag_manager_containers", {
    title: "List Tag Manager containers",
    description: "Lists the Google Tag Manager web containers this Google login can read. Use a container from here in the other Tag Manager tools, "
      + "and an account_id to create a container in (create_container). "
      + "If Tag Manager isn't part of the connection yet, says so and returns grant_url, a personal link the user opens to add it.",
    annotations: read,
  }, async () => { const s = session(); return listContainers(s.gtm); });

  tool("tag_manager_setup", {
    title: "Tag Manager setup and tracking check",
    description: "A container's tags (what each sends where, and when it fires), its triggers, what isn't published yet, and `issues`: tracking "
      + "problems worth fixing, such as a Google Ads conversion tag with no Conversion Linker or firing on every page, a tag that never fires, or "
      + "retired Universal Analytics. Use it when conversions are missing or look wrong. Changes nothing.",
    inputSchema: { container: gtmContainer },
    annotations: read,
  }, ({ container }: { container: string }) => tagManagerSetup(session().gtm, container));

  if (!o.chatgpt) tool("propose_tag_manager_changes", {
    title: "Propose Tag Manager changes (applies nothing)",
    description: "Checks Tag Manager changes against the container's workspace and stores them as a proposal with a plain-English summary; nothing is "
      + "changed. Show the summary to the user and apply only after they approve, with apply_changes (undo_changes reverses it). Supported: create_container, "
      + "delete_container, add_google_tag, add_ads_conversion_tag, add_ga4_event_tag, add_conversion_linker, pause_tag, unpause_tag, delete_tag, and publish_container. Tag changes stay "
      + "in the workspace until publish_container makes them live: include it to put them on the site (it runs last). Point out any ⚠ line before they approve.",
    inputSchema: { changes: z.array(PublicGtmChangeSchema).min(1).max(20).describe("Changes to propose; several can go in one proposal") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ changes }: { changes: unknown[] }) => session().propose(GTM_TARGET, changes));

  // Merchant Center.
  tool("merchant_accounts", {
    title: "List Merchant Center accounts",
    description: "Lists the Google Merchant Center accounts this Google login can read, including sub-accounts of an advanced (multi-client) account. "
      + "Use an account_id from here in the other Merchant Center tools. If Merchant Center isn't part of the connection yet, says so and returns grant_url, "
      + "a personal link the user opens to add it.",
    annotations: read,
  }, async () => { const s = session(); return listMerchantAccounts(s.merchant); });

  tool("merchant_product_issues", {
    title: "Merchant Center product issues",
    description: "Why products aren't showing on Google (Shopping ads, free listings): account issues, how many products are eligible, "
      + "limited, pending or disapproved, and every product issue (price mismatch, missing GTIN…) with how many products it affects, "
      + "worst first, a few examples. With offer_id, one product's issues in full and its product_data (link, description, sale_price…). "
      + "Use it when Shopping or Performance Max clicks drop or products go missing. Changes nothing.",
    inputSchema: {
      account_id: merchantId,
      offer_id: z.string().min(1).max(150).regex(/^[^'\\]+$/, "no quotes or backslashes").optional()
        .describe("One product's ID as in the feed (offer_id), to see its issues in full"),
      examples: z.number().int().min(0).max(20).default(5).describe("Example products listed per issue"),
    },
    annotations: read,
  }, ({ account_id, ...o }: { account_id: string; offer_id?: string; examples: number }) => productIssues(session().merchant, account_id, o));

  tool("merchant_report", {
    title: "Run a Merchant Center report",
    description: "Runs a read-only Merchant Center Query Language (MCQL) query on one account and returns up to `limit` rows. One view per query. "
      + "product_performance_view: segments date, week, offer_id, title, brand, marketing_method (ADS or ORGANIC), customer_country_code, "
      + "category_l1…l5, product_type_l1…l5, custom_label0…4; metrics clicks, impressions, click_through_rate (conversions, conversion_value and "
      + "conversion_rate count free listings only). It needs a date range and at least one metric, e.g. SELECT offer_id, title, clicks, impressions "
      + "FROM product_performance_view WHERE date DURING LAST_30_DAYS AND marketing_method = 'ADS' ORDER BY clicks DESC LIMIT 50. "
      + "product_view (current status): id, offer_id, title, brand, price, availability, gtin, feed_label, aggregated_reporting_context_status "
      + "(ELIGIBLE, ELIGIBLE_LIMITED, PENDING, NOT_ELIGIBLE_OR_DISAPPROVED), item_issues, click_potential (LOW, MEDIUM, HIGH); id must be selected. "
      + "price_competitiveness_product_view (benchmark_price) needs id and report_country_code selected; price_insights_product_view "
      + "(suggested_price, effectiveness) needs id. best_sellers_product_cluster_view and best_sellers_brand_view need report_date, "
      + "report_granularity, report_country_code and report_category_id selected and WHERE report_granularity = 'WEEKLY' (or 'MONTHLY') AND "
      + "report_country_code = 'US'; ORDER BY rank. "
      + "WHERE joins conditions with AND only (no OR); dates as date BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD' or date DURING LAST_7_DAYS / LAST_30_DAYS. "
      + "Reports work on standalone accounts and sub-accounts, not on an advanced account itself. Changes nothing.",
    inputSchema: {
      account_id: merchantId,
      query: z.string().min(1).max(5000).describe("An MCQL SELECT statement"),
      limit: z.number().int().min(1).max(1000).default(500).describe("Most rows to return"),
    },
    annotations: read,
  }, ({ account_id, query, limit }: { account_id: string; query: string; limit: number }) => merchantReport(session().merchant, account_id, query, limit));

  tool("merchant_ad_spend", {
    title: "Merchant Center issues by ad spend",
    description: "Which Merchant Center problems cost money: products that are disapproved, limited or pending, joined with what they earned in "
      + "Shopping and Performance Max ads (cost, clicks, conversions, conversion value) over the window, most value first, and whether each "
      + "has stopped spending in the last 7 days. Use it when Shopping or Performance Max results drop, before fixing issues one by one. Changes nothing.",
    inputSchema: { customer_id: customerId, account_id: merchantId,
      days: z.number().int().min(7).max(90).default(30).describe("Look-back window in days, ending yesterday; reach back before a drop"),
      limit: z.number().int().min(1).max(200).default(25).describe("Most products to return") },
    annotations: read,
  }, async ({ customer_id, account_id, ...o }: { customer_id: string; account_id: string; days: number; limit: number }) => {
    // The Ads account is gated and logged by wrap; the Merchant Center one here, or it would never count as used. Under
    // its own name: it's a marker, not a second call, so per-tool counts stay right.
    const release = await session().checkAccount(mcTarget(account_id));
    try {
      const out = await session().merchantAdSpend(customer_id, account_id, o);
      log({ tool: "merchant_ad_spend.account", customerId: mcTarget(account_id), ok: true, error: null, ms: 0, bytes: 0, queryShape: null, service: null });
      return out;
    } finally { release(); }
  });

  if (!o.chatgpt) tool("propose_merchant_changes", {
    title: "Propose Merchant Center changes (applies nothing)",
    description: "Checks Merchant Center product changes against the live account and stores them as a proposal with a plain-English summary; "
      + "nothing is changed. Show the summary to the user and apply only after they approve, with apply_changes (undo_changes reverses it). "
      + "Supported: set_product_attributes (override a product's price, sale price, GTIN, brand, title, availability, …, e.g. to fix a price "
      + "mismatch or a missing GTIN), exclude_products / include_products (from Shopping ads or free listings), clear_product_overrides; "
      + "and add_product / update_product / delete_product for products Camberstack creates in its own data source. "
      + "Changes to products from the merchant's feed are overrides in Camberstack's own supplemental data source, layered on top: the feed itself is never edited. "
      + "Point out any ⚠ line before they approve. A fix in the feed or the store (Shopify, …) lasts longer: suggest it too.",
    inputSchema: { account_id: merchantId,
      changes: z.array(PublicMcChangeSchema).min(1).max(20).describe("Changes to propose; several can go in one proposal") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ account_id, changes }: { account_id: string; changes: unknown[] }) => session().propose(mcTarget(account_id), changes));

  if (!o.chatgpt) tool("propose_changes", {
    title: "Propose Google Ads changes (applies nothing)",
    description: `Checks a set of changes against the live account and dry-runs them with Google, then stores them as a proposal and returns a plain-English summary. Nothing is changed. Show the summary to the user and apply only after they approve. Supported: add_negative_keywords, pause_campaign, enable_campaign, pause_keyword, enable_keyword, pause_ad_group, enable_ad_group, set_daily_budget, set_end_date, and building: create_campaign (Search), create_display_campaign, create_demand_gen_campaign (YouTube), create_performance_max_campaign, all created paused; add_ad_group, add_keywords, add_responsive_search_ad, add_sitelinks, set_conversion_goal; and tuning: set_keyword_bid, set_product_group_bid (Shopping), set_ad_group_bid, pause_ad, enable_ad (to replace an ad rather than edit it: add the new one and pause the old in one proposal), add_campaign_targeting, remove_campaign_targeting, set_location_mode, set_bidding_strategy, set_shared_bid_strategy, create_shared_bid_strategy, set_url_suffix, set_eu_political_advertising (Google refuses every change to an account until each campaign has declared this), create_conversion_action, set_conversion_counting, import_ga4_key_event, remove_conversion_action; and deleting: delete_keyword, delete_ad, delete_ad_group, delete_campaign (ads, ad groups and campaigns can't be undone), delete_negative_keywords, delete_sitelinks; and negatives: add_ad_group_negatives, delete_ad_group_negatives, create_negative_list, edit_negative_list, apply_negative_list, delete_negative_list; and edit_responsive_search_ad, which keeps the ad instead of replacing it; and set_ad_schedule, set_device_bid, add_campaign_assets, delete_campaign_assets, set_ai_max, set_conversion_settings; and create_remarketing_list, set_campaign_audience, act_on_recommendation; and link_merchant_center / unlink_merchant_center (Shopping and Performance Max need the link). Point out any ⚠ line in the summary to the user before they approve. At most ${MAX_CHANGES} changes per proposal, counting each keyword in add_keywords and add_negative_keywords as one (a create_campaign or add_ad_group counts as one however much it holds); for more, split them into several proposals up front and show the user all the summaries together.`,
    inputSchema: { customer_id: customerId, changes: z.array(PublicChangeSchema).min(1).max(MAX_CHANGES).describe(`Changes to propose; several can go in one proposal, up to ${MAX_CHANGES} (each keyword counts as one)`) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ customer_id, changes }: { customer_id: string; changes: unknown[] }) => session().propose(customer_id, changes));

  // ChatGPT's plugin guidelines want each model-callable operation exposed as its own tool, not picked by a `type` field.
  // Same schemas and the same proposal: each tool proposes one change, which apply_changes applies once approved.
  const proposeNote = "Changes nothing: checks the change against the live account, stores it as a proposal and returns a plain-English summary. "
    + "Show the summary, and any ⚠ line in it, to the user and call apply_changes only after they approve.";
  const proposes = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
  type Args = Record<string, unknown>;
  /** One propose_<op> tool per change type; `target` picks the proposal's target and the change's fields from the call's arguments. */
  const proposeTools = (changes: readonly { shape: z.ZodRawShape & { type: z.ZodLiteral<string> }; description?: string }[], service: string,
    target: (a: Args) => [string, Args], extra: z.ZodRawShape = {}, title = (op: string) => op.replace(/_/g, " ")) => {
    for (const c of changes) {
      const { type, ...shape } = c.shape;
      const op = type.value;
      tool(`propose_${op}`, {
        title: `Propose: ${title(op)}`,
        description: `${c.description}. ${service}${proposeNote}`,
        inputSchema: { ...extra, ...shape },
        annotations: proposes,
      }, (a: Args) => { const [t, rest] = target(a); return session().propose(t, [{ type: op, ...rest }]); });
    }
  };
  if (o.chatgpt) {
    proposeTools([...PUBLIC_CHANGES, ...MERCHANT_LINK_CHANGES], "", ({ customer_id, ...rest }) => [customer_id as string, rest], { customer_id: customerId });
    // A top-level customer_id would be logged as Google Ads use (wrap), so the Ads account a link names is ads_customer_id here.
    const gaChanges = PUBLIC_GA_CHANGES.map((c) => {
      const { customer_id: ads, ...shape } = c.shape as typeof c.shape & { customer_id?: z.ZodString };
      return { description: c.description, shape: { ...shape, ...(ads ? { ads_customer_id: ads } : {}) } };
    });
    proposeTools(gaChanges, "", ({ ads_customer_id, ...rest }) => [GA_TARGET, { ...rest, ...(ads_customer_id ? { customer_id: ads_customer_id } : {}) }],
      {}, (op) => op.replace(/_/g, " ").replace("ga4", "GA4"));
    proposeTools(PUBLIC_SC_CHANGES, "Search Console. ", (rest) => [SC_TARGET, rest]);
    proposeTools(PUBLIC_MC_CHANGES, "Merchant Center. ", ({ account_id, ...rest }) => [mcTarget(account_id as string), rest], { account_id: merchantId });
    proposeTools(PUBLIC_GTM_CHANGES, "Tag Manager. ", (rest) => [GTM_TARGET, rest]);
    tool("propose_undo", {
      title: "Propose reversing an applied proposal",
      description: "Builds a new proposal that would reverse an applied one (removes the negatives it added, restores statuses and budgets). "
        + "Changes nothing by itself: like any proposal, it must be approved and then applied with apply_changes.",
      inputSchema: { proposal_id: z.string().describe("The id of an applied proposal, from change_history or apply_changes") },
      annotations: proposes,
    }, ({ proposal_id }: { proposal_id: string }) => session().undo(proposal_id));
  }

  tool("apply_changes", {
    title: "Apply an approved proposal",
    description: `Applies a proposal from ${o.chatgpt ? "a propose_ tool" : "propose_changes"} to the account. Only call this after the user has explicitly approved that proposal. All or nothing: every change is checked with Google first, and if one still fails the ones before it are rolled back. Each change is logged and, unless its summary says otherwise, can be reversed with ${o.chatgpt ? "propose_undo" : "undo_changes"}. `
      + "If the account changed since the proposal, nothing is applied and the result (status \"needs approval\") is a new proposal with the updated summary: show it to the user and apply it only after they approve. "
      + "When one request took several proposals (e.g. add exact negatives, delete the broad ones they replace), show the summaries together and, "
      + "once approved, pass them all in proposal_ids: one apply, all or nothing.",
    inputSchema: {
      proposal_id: z.string().optional().describe("The proposal_id a propose tool returned"),
      proposal_ids: z.array(z.string()).min(1).max(MAX_CHANGES).optional()
        .describe("Instead of proposal_id: several proposals for the same account that the user approved together, applied as one"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, ({ proposal_id, proposal_ids }: { proposal_id?: string; proposal_ids?: string[] }) => {
    const ids = [...(proposal_id ? [proposal_id] : []), ...(proposal_ids ?? [])];
    if (!ids.length) throw new Error("Give proposal_id, or proposal_ids for several approved together.");
    return session().applyMany(ids);
  });

  if (!o.chatgpt) tool("undo_changes", {
    title: "Propose reversing an applied proposal",
    description: "Builds a new proposal that would reverse an applied one (removes the negatives it added, restores statuses and budgets). Changes nothing by itself: like any proposal, it must be approved and then applied with apply_changes.",
    inputSchema: { proposal_id: z.string().describe("The id of an applied proposal, from change_history or apply_changes") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, ({ proposal_id }: { proposal_id: string }) => session().undo(proposal_id));

  tool("discard_proposal", {
    title: "Discard a proposal",
    description: "Marks an open proposal as discarded so it can never be applied; this can't be reversed (propose again instead). Changes nothing in the Google Ads account.",
    inputSchema: { proposal_id: z.string().describe("The proposal_id a propose tool returned") },
    // Cancelling counts as destructive in ChatGPT's annotation rules, even though the account is untouched.
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, ({ proposal_id }: { proposal_id: string }) => session().discard(proposal_id));

  tool("change_history", {
    title: "Change history",
    description: "Every proposal made through Camberstack, with what was applied, what failed, and what was undone. Applied Google Ads changes that can be measured carry change_results: ready, or the date their results start.",
    inputSchema: { customer_id: customerId.optional(), limit: z.number().int().min(1).max(100).default(20).describe("Most proposals to return, newest first") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, ({ customer_id, limit }: { customer_id?: string; limit: number }) => session().history(customer_id, limit));

  tool("change_results", {
    title: "Results of applied changes",
    description: "What applied Google Ads changes did, before vs after, from Google's numbers: negatives (what the searches they block cost), "
      + "pauses (what it spent; the rest of its campaign), budgets, bidding and enabling (the campaign), and new campaigns, ad groups and keywords "
      + "(since added). Ready 7 days after applying (change_history says when). Offer it when the user returns to an account with results ready, "
      + "and give each reading with the caveats.",
    inputSchema: {
      customer_id: customerId,
      proposal_id: z.string().optional().describe("One applied proposal; omit for the latest"),
      limit: z.number().int().min(1).max(25).default(10).describe("Most proposals to measure"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, ({ customer_id, proposal_id, limit }: { customer_id: string; proposal_id?: string; limit: number }) => session().changeResults(customer_id, proposal_id, limit));

  const picked = o.chatgpt ? "chosen" : "switched_to";
  tool(o.chatgpt ? "choose_account" : "switch_account", {
    title: o.chatgpt ? "Choose the plan's account" : "Pick the plan's account",
    description: o.chatgpt
      ? "Records the account the user chose as one of the accounts their Camberstack plan covers. Call it only after a tool answered \"Account choice:\" "
        + "and the user chose this account. The choice holds until the account goes 30 days unused, so it can't be undone sooner. "
        + "Once the plan's accounts are chosen, another account answers \"Plan limit:\" with the date one opens. "
        + "Changes nothing in Google Ads; a no-op for an account already chosen."
        + " Merchant Center accounts are a separate allowance: pass mc:<account_id>, as the notice gives it."
      : "Takes customer_id as one of the plan's accounts. Call it after a tool answered \"Account choice:\" and the user picked this account. "
        + "Once the plan's accounts are taken there is no switching: another account answers \"Plan limit:\" with when it opens and the upgrade options. "
        + "Changes nothing in Google Ads; a no-op for an account that is already active."
        + " Merchant Center accounts are a separate allowance: pass mc:<account_id>, as the notice gives it.",
    inputSchema: { customer_id: customerId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ customer_id }: { customer_id: string }) => {
    const s = session(), id = customer_id.startsWith("mc:") ? customer_id : customer_id.replace(/-/g, "");
    if (id.startsWith("mc:")) {
      if (!(await s.merchant.accounts()).some((a) => a.account_id === id.slice(3)))
        throw new Error(`${id.slice(3)} isn't a Merchant Center account this login can reach (merchant_accounts shows the ones it can). Nothing was taken.`);
      return { [picked]: id, active_merchant_center_accounts: s.planState(new Set(), "mc").shown.active.map((c) => c.slice(3)) };
    }
    // Throwing logs the call as failed, which takes nothing: never take a plan slot for an account the login can't use.
    const reaches = (list: Account[]) => list.some((a) => a.customerId === id);
    if (!reaches(await s.accounts()) && !reaches(await s.accounts({ fresh: true })))
      throw new Error(`${id} isn't a Google Ads account this login can reach (list_accounts shows the ones it can). Nothing was taken.`);
    return { [picked]: id, active_accounts: s.planState(new Set()).shown.active };
  });

  tool("billing", {
    title: "Plan and billing",
    description: o.chatgpt
      ? "Shows the user's Camberstack plan: Google Ads accounts used in the last 30 days against the plan's limit, and on Free the applied changes used. This is the Camberstack subscription only, not a Google Ads account's own billing, invoices or ad spend."
      : `Shows the user's Camberstack plan: the Google Ads accounts used in the last 30 days against the number the plan covers (Free 1, Plus 1, Pro ${PRO_ACCOUNTS}, Agency ${AGENCY_ACCOUNTS}${agency75On() ? `, Agency 75 ${AGENCY75_ACCOUNTS}` : ""}), and on Free the applied changes used of those included. Returns personal links to upgrade (Free to Plus or Pro, Plus to Pro, Pro to Agency${agency75On() ? ", Agency to Agency 75" : ""}) or to change card and cancel (paid plans). This is the Camberstack subscription only, not a Google Ads account's own billing, invoices or ad spend.`,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, () => session().plan());

  // Only when the user wants it: ChatGPT's guidelines bar descriptions that trigger beyond the user's intent, and any
  // message past what they read and agreed to, so no conversation context goes in (OpenAI plugin guidelines, 2026-10-31).
  tool("send_feedback", {
    title: "Send feedback to Camberstack",
    description: "Sends the user's message to Camberstack's maintainer, who reads every one and can reply to the user's Google email. Use it when the user "
      + "wants to report a bug or ask for something Camberstack doesn't do. Show them the exact message first and send it only after they agree. "
      + "Put in only what they want said: no account IDs, campaign data or conversation history.",
    inputSchema: {
      kind: z.enum(Object.keys(FEEDBACK_KINDS) as [FeedbackKind, ...FeedbackKind[]]).default("idea").describe("bug, idea (a request), or other"),
      message: z.string().trim().min(3).max(2000).describe("The message, as the user approved it"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ kind, message }: { kind: FeedbackKind; message: string }) => {
    if (!o.feedback) throw new Error("Feedback isn't available here.");
    const { sent, email } = await o.feedback(kind, message);
    if (!sent) throw new Error("That's the daily limit for feedback. It wasn't sent: the user can email adam@camberstack.io instead.");
    return { sent: true, note: `Sent. Any reply goes to ${email}.` };
  });

  const listing = (o.entry ?? "ads") !== "ads";
  tool("disconnect", {
    // ChatGPT's review of the Google Analytics listing flagged "Disconnect Google Ads" as inconsistent with what it does there (2026-12-08):
    // it revokes every service. The Ads listing keeps the wording it was approved with.
    title: listing ? "Disconnect Camberstack from Google" : "Disconnect Google Ads",
    description: listing
      ? "Revokes Camberstack's access to every Google service the user granted (Google Analytics, Google Ads, Search Console, Merchant Center, "
        + "Tag Manager) and deletes the stored credentials. Nothing in those accounts changes. Stops a paid plan renewing. The user must confirm."
      : "Revokes Camberstack's Google access, deletes stored credentials, stops a paid plan renewing. The user must confirm.",
    inputSchema: { confirm: z.literal(true).describe("Ask the user first") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, () => session().disconnect());

  return server;
}

/** Every tool in registration (workflow) order, without a session: nothing is ever called. */
export function toolCatalog(): ToolDoc[] {
  const catalog: ToolDoc[] = [];
  buildServer(() => { throw new Error("catalog only"); }, undefined, catalog);
  return catalog;
}
