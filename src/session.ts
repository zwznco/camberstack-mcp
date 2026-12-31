/**
 * Everything one connected user can do, independent of MCP. The MCP tools in tools.ts are thin
 * wrappers over these methods, which keeps them testable with a fake Ads client.
 */
import { endConnection, type DisconnectHow } from "./disconnects.js";
import { invitesFor, logTeam, MEMBER_LIMIT_NOTE, seats, teamEndedAt, teamOf, type Team } from "./teams.js";
import { randomUUID } from "node:crypto";
import { nextStep } from "./unreadable.js";
import type { DisconnectCancel } from "./billing.js";
import type { DB, ProposalRow, UserRow } from "./db.js";
import { now } from "./db.js";
import { decrypt } from "./crypto.js";
import {
  AdsApiError, AdsClient, NotConnectedError, NotGrantedError, SEARCH_CONSOLE_SCOPE, SearchConsoleClient, micros, refreshGoogleToken, revokeGoogleToken,
  type GoogleCreds, type GrantKind, type SearchAnalyticsRequest, type SearchAnalyticsRow, type UrlInspection,
} from "./google.js";
import { AGENCY_LOGINS, PRO_LOGINS, ACCOUNT_CHOICE_PREFIX, ACCOUNT_WINDOW_DAYS, CHANGE_LIMIT_PREFIX, DAILY_LIMIT_PREFIX, dailyAds, freeDailyAds, utcDay, FREE_TOOLS, PLUS_FEATURE_PREFIX, PLUS_TOOLS, TREND_REPORT, changeCap, changeCapFrom, freeChanges, AGENCY_PRICE_LABEL, AGENCY75_ACCOUNTS, AGENCY75_PRICE_LABEL, PLAN_LIMIT_PREFIX, PLUS_ACCOUNTS, PLUS_PRICE_LABEL, PRO_PRICE_LABEL, SwitchNotice, accountsLabel, dateLabel, isPaid, payingSql, poolOf, planLabel, type Plan, type Pool } from "./plans.js";
import { AnalyticsClient, DEMO_PROPERTY, DemoAnalytics, routedAnalytics, type Analytics } from "./ga4.js";
import { oneRowPerOffer, DEMO_MERCHANT, DemoMerchant, MerchantClient, OverrideStore, routedMerchant, type Merchant, type MerchantAccount, type IssueCache } from "./merchant.js";
import { McChangeSchema, isMcTarget, resolveMcChange, writeMc, type McChange, type McOp, type McResolved } from "./merchant-changes.js";
import { GA_TARGET, GaChangeSchema, gaInverseAfterApply, gaNoteAfterApply, resolveGaChange, writeGa, type GaChange, type GaOp, type GaResolved } from "./ga4-changes.js";
import { GTM_TARGET, GtmChangeSchema, orderGtmChanges, gtmInverseAfterApply, gtmNoteAfterApply, resolveGtmChange, writeGtm, type GtmChange, type GtmOp, type GtmResolved } from "./gtm-changes.js";
import { DEMO_GTM_ACCOUNT, DemoTagManager, GtmClient, routedTagManager, sharedReads, type TagManager } from "./gtm.js";
import { SC_TARGET, ScChangeSchema, resolveScChange, scNoteAfterApply, writeSc, type ScChange, type ScOp, type ScResolved } from "./search-console-changes.js";
import { DEMO_CID, DEMO_NAME, DEMO_NOTE, DEMO_SITE, DemoAds, DemoSearchConsole, demoPageFetch } from "./demo.js";
import { fetchPage } from "./fetch-safe.js";
import { auditSite, type PageFetcher } from "./site-audit.js";
import { noCoverMessage, ResolvingSearchConsole, resolutionNote } from "./sc-property.js";
import { writeFileSync } from "node:fs";
import { CATALOG_QUERY, FIELD_COLUMNS, catalog, checkGaql, fieldQuery, queryShape } from "./gaql.js";
import { reportBug, reportError } from "./sentry.js";
import { CRITERIA_QUERY, campaignMarket, chooseTarget, closeVariantGroups, describeTarget, resolveLanguage, resolveLocations, type PlanTarget, type Search } from "./keyword-target.js";
import { markNoted, takeNote, type NoteVia } from "./result-notes.js";
import { CONVERSION_ACTIONS_QUERY, KEYWORD_URLS_QUERY, LIVE_ADS_QUERY, adCopyOf, adWording, bidStrategyChanges, callsQuery, campaignChangesQuery, conversionCountsQuery, flaggedWording, keywordUrlOverrides, looksLegal, shortCalls, stoppedConversions, WORDING_NOTE } from "./checks.js";
import { CAVEATS, MIN_DAYS, add, changeLogQuery, changeLogWindow, overlapNote, overlaps, addDays, between, blocks, localDay, measurable, minus, reading, shown, targets, windows, zero, type Metrics, type Target, type Windows } from "./results.js";
import { performanceTrend, type Applied } from "./trend.js";
import { SAYS, checkHealth, rank, type Health } from "./health.js";
import {
  ChangeSchema, MAX_CHANGES, inverseAfterApply, quotedKeywords, sameSummary, pendingOf, resolveChange, summarize,
  type Change, type ResolvedChange,
} from "./changes.js";

export interface Account {
  customerId: string;
  name: string;
  currency: string;
  manager: boolean;
  /** Header Google needs when the account is reached through a manager (MCC). */
  loginCustomerId: string | null;
  /** The account's IANA time zone, e.g. "America/New_York". */
  timeZone?: string;
  /** Whether it spent anything in the last 30 days (spendActivity); absent when not checked or Google didn't answer. */
  spentLast30Days?: boolean;
}

const tokenCache = new Map<string, { token: string; exp: number }>();
/** An account (or the whole login) Google refused to read, and why; `grant_url` when Google Ads isn't granted yet. */
type Unreadable = { customerId: string; error: string; grant_url?: string; transient?: boolean };
/**
 * A failure that says nothing about the account: no answer (network down, timeout) or Google erroring on its side.
 * 2026-11-10: a box-wide network outage made listAccessibleCustomers fail, and the account-is-gone message told the model
 * to stop calling an account the user had used 40 minutes earlier.
 */
const UNREADABLE_CODES = /NOT_ADS_USER|TWO_STEP_VERIFICATION_NOT_ENROLLED|CUSTOMER_NOT_ENABLED|USER_PERMISSION_DENIED|ACCOUNT_SUSPENDED|CUSTOMER_NOT_FOUND|DEVELOPER_TOKEN_\w+|AUTHORIZATION_ERROR/;

/** Google's reason(s) a fresh account list read nothing, for users.ads_unreadable: distinct codes, else the message start. */
export function unreadableReason(unreadable: Unreadable[]): string {
  const codes = unreadable.map((u) => u.grant_url ? "NOT_GRANTED" : UNREADABLE_CODES.exec(u.error)?.[0] ?? `OTHER: ${u.error.slice(0, 120)}`);
  return [...new Set(codes)].join(", ");
}

function isTransient(e: unknown): boolean {
  if (e instanceof AdsApiError) return e.status >= 500 || e.status === 429;
  const err = e as { name?: string; message?: string; cause?: { code?: string; name?: string } };
  return err?.name === "TimeoutError" || err?.name === "AbortError" || /fetch failed|couldn't reach Google|timed? ?out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket/i.test(`${err?.message} ${err?.cause?.code} ${err?.cause?.name}`);
}
/**
 * Each user's account list, shared across requests. A UserSession lives for one MCP request, so a cache on the
 * instance never hit and every account-scoped tool paid ~1s re-listing accounts before doing its own work.
 */
const accountsCache = new Map<string, { at: number; list: Account[]; unreadable: Unreadable[] }>();
const ACCOUNTS_TTL_MS = 10 * 60_000;
/** Which accounts spent in the last 30 days, per user: shown when the user picks an account (2026-10-26). */
const activityCache = new Map<string, { at: number; spent: boolean }>();  // keyed user|customer
const ACTIVITY_TTL_MS = 6 * 3600_000;
/** Accounts checked per listing, and how long a listing waits for Google before showing what it has. */
const ACTIVITY_MAX = 25;
const ACTIVITY_WAIT_MS = 4000;
/** accounts_health: client accounts checked per call, how many at once (5 reads each; keep box-wide outbound low), and the time budget. */
const HEALTH_MAX = 75, HEALTH_PARALLEL = 3, HEALTH_WAIT_MS = 40_000;
/** Drop a user's cached Google token and account list: on disconnect, and on reconnect (the old token may be revoked). */
export function clearGoogleCache(userId: string): void {
  tokenCache.delete(userId);
  accountsCache.delete(userId);
}
/** An apply claim older than this was left by a server that died mid-apply (a real apply takes seconds). */
const STALE_CLAIM = 10 * 60;
/** Changes that re-running could duplicate: nothing identifies what an earlier, interrupted run created. */
const NOT_REPEATABLE = new Set<string>(["add_ad_group", "add_responsive_search_ad", "add_sitelinks"]);
/** Per user: the tail of their plan-gate checks (run one at a time), and the accounts with a call running. */
const gateQueue = new Map<string, Promise<void>>();
const inFlight = new Map<string, Map<string, number>>();
/**
 * A proposal on sample data only: the demo Ads account or store, or Analytics, Search Console or Tag Manager changes that all
 * name the demo property, site or container. The change cap doesn't count these (creating a property names none: real).
 */
function isDemoProposal(customerId: string, changesJson: string): boolean {
  if (customerId === DEMO_CID || customerId === `mc:${DEMO_MERCHANT}`) return true;
  if (customerId !== GA_TARGET && customerId !== SC_TARGET && customerId !== GTM_TARGET) return false;
  let changes: Record<string, unknown>[];
  try { changes = JSON.parse(changesJson) as Record<string, unknown>[]; } catch { return false; }
  const demo = (c: Record<string, unknown>) => c.property_id === DEMO_PROPERTY || c.site_url === DEMO_SITE
    || [c.container, c.account].some((v) => typeof v === "string" && (v === DEMO_GTM_ACCOUNT || v.startsWith(`${DEMO_GTM_ACCOUNT}/`)));
  return changes.length > 0 && changes.every(demo);
}

/** An undo the cap leaves free: one that reverses an ordinary proposal. An undo of an undo replays the original change, so it counts. */
function isFreeUndo(db: DB, undoOf: string | null | undefined): boolean {
  if (!undoOf) return false;
  return !(db.prepare("SELECT undo_of FROM proposals WHERE id = ?").get(undoOf) as { undo_of: string | null } | undefined)?.undo_of;
}

/**
 * The changes the change cap counts for a user, oldest first: one entry per change (its proposal's applied_at, or claim
 * time while applying), so an approval holding 12 changes counts 12; one approved before CHANGES_COUNTED_FROM counts once (operator, 2026-11-21: one ChatGPT apply of 12
 * merged proposals had counted once). Real proposals applied since the latest of 30 days ago, plan_reset_at and the cap's
 * start (plans.ts changeCapFrom). Counted: applied ones, and ones claimed and still being written (status 'proposed' with
 * applied_at set, newer than STALE_CLAIM), so parallel applies each see the others. Not counted: failed or discarded ones,
 * a first-order undo (isFreeUndo), the demo (isDemoProposal) and a Tag Manager publish (capChanges). Changes applied on a
 * paid plan count after it ends. The gate (session.ts checkChangeCap) and the admin Cap tab (report.ts capUsage) both read this.
 */
export function capCounted(db: DB, userId: string, resetAt: number | null, t = now()): number[] {
  // Changes applied while on a paid plan count once it drops to Free: Free is 10 in any 30 days, however they were made.
  // Starting Free's count at the downgrade (0.32.1–0.58.1, paid_ended_at) gave every cancelled plan 10 more changes on top
  // of a month of unlimited ones (operator, 2026-12-13).
  const since = Math.max(t - ACCOUNT_WINDOW_DAYS * 86400, resetAt ?? 0, changeCapFrom());
  const rows = db.prepare(`SELECT p.customer_id, p.changes, p.applied_at FROM proposals p
      LEFT JOIN proposals o ON o.id = p.undo_of
      WHERE p.user_id = ? AND p.applied_at >= ?
        AND (p.status = 'applied' OR (p.status = 'proposed' AND p.applied_at >= ?))
        AND (p.undo_of IS NULL OR o.undo_of IS NOT NULL)
      ORDER BY p.applied_at`).all(userId, since, t - STALE_CLAIM) as { customer_id: string; changes: string; applied_at: number }[];
  return rows.filter((r) => !isDemoProposal(r.customer_id, r.changes))
    .flatMap((r) => Array<number>(r.applied_at < CHANGES_COUNTED_FROM ? Math.min(1, capChanges(r.changes)) : capChanges(r.changes)).fill(r.applied_at));
}

/**
 * When the cap began counting each change (0.47.0 went live). Applies before it count once each, as they did when they
 * were made, so nobody's count jumped on the switch (operator, 2026-11-21: don't back-date, to prevent confusion).
 */
export const CHANGES_COUNTED_FROM = Date.parse("2026-11-21T17:34:47Z") / 1000;

/**
 * How many changes in a proposal the cap counts: every one but a Tag Manager publish, whose tag changes were counted
 * when they were applied (publishing them separately would charge twice for one change).
 */
export function capChanges(changesJson: string): number {
  try {
    return (JSON.parse(changesJson) as { type?: string }[]).filter((c) => c.type !== "publish_container").length;
  } catch { return 0; }
}

/** How many ads account_overview's attention block names, and how long a primary conversion can stay quiet before it says so. */
const ATTENTION_ADS = 10, ATTENTION_CONVERSION_DAYS = 30;

/**
 * `fn` over `items`, at most `limit` at a time, results in input order. If any fail, throws the error of the
 * earliest item that failed, the same error a one-by-one loop would have thrown.
 */
async function mapLimited<T, R>(items: T[], fn: (x: T) => Promise<R>, limit = 6): Promise<R[]> {
  const out = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      out[i] = await fn(items[i]!).then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = out.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return out.map((r) => (r as PromiseFulfilledResult<R>).value);
}

export interface SessionDeps {
  db: DB;
  baseUrl: string;
  google: GoogleCreds;
  encryptionKey: Buffer;
  /** Google Ads accounts each plan covers, over ACCOUNT_WINDOW_DAYS (config.ts). */
  freeAccounts: number;
  proAccounts: number;
  /** Agency's accounts at a time; unset = no Agency plan (tests, and billing without STRIPE_AGENCY_PRICE_ID). */
  agencyAccounts?: number;
  /** Agency 75's accounts at a time; unset = not sold (STRIPE_AGENCY75_PRICE_ID). */
  agency75Accounts?: number;
  /** Plus is sold (STRIPE_PLUS_PRICE_ID). It is offered only while the change cap is on: without it, Free is the same. */
  plusAvailable?: boolean;
  proEmails: Set<string>;
  /** Asks Stripe whether this user just paid; true when that made them Pro (billing.ts refreshPlan). */
  refreshPlan?: (userId: string) => Promise<boolean>;
  /** Stops the user's own subscription renewing once they disconnect (billing.ts cancelOnDisconnect). Never throws. */
  cancelPlan?: (userId: string) => Promise<DisconnectCancel | null>;
  /** Signed per-user billing links (billing.ts); null when billing isn't configured. */
  billingLink?: (kind: "upgrade" | "billing" | "agency" | "agency75" | "plus", userId: string) => string | null;
  /** A personal /plans link, so a view counts in the paywall funnel (billing.ts plansLink). */
  plansLink?: (userId: string) => string;
  /** Tests inject a fake. */
  adsFactory?: (user: UserRow) => AdsClient;
  scFactory?: (user: UserRow) => SearchConsole;
  gaFactory?: (user: UserRow) => Analytics;
  merchantFactory?: (user: UserRow) => Merchant;
  gtmFactory?: (user: UserRow) => TagManager;
  /** The site audit's page fetcher; tests inject a fake (default: fetch-safe.ts fetchPage). */
  pageFetch?: PageFetcher;
  /** The personal link that adds one Google service to this user's connection (grant.ts). */
  grantLink?: (kind: GrantKind, userId: string) => string | null;
}

/** The Google Ads calls the tools make; the demo account answers the same ones. */
type Ads = Pick<AdsClient, "listAccessibleCustomers" | "search" | "mutate" | "keywordPlan" | "searchFields" | "suggestGeoTargets">;

/** Edits between two ids: insert, delete, change a digit, or swap two neighbouring digits, each counting 1. */
function digitEdits(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
  }
  return d[a.length]![b.length]!;
}

/** Sends the demo account's calls to the demo and everything else to Google. */
function routed(google: Ads, demo: DemoAds): Ads {
  return {
    listAccessibleCustomers: () => google.listAccessibleCustomers(),
    search: (cid, query, login) => (cid === DEMO_CID ? demo.search(cid, query) : google.search(cid, query, login)),
    mutate: (cid, service, ops, opts) => (cid === DEMO_CID ? demo.mutate(cid, service, ops, opts) : google.mutate(cid, service, ops, opts)),
    keywordPlan: (cid, method, req, login) => (cid === DEMO_CID ? demo.keywordPlan(cid, method, req) : google.keywordPlan(cid, method, req, login)),
    searchFields: (q) => google.searchFields(q),
    suggestGeoTargets: (names, cid) => (cid === DEMO_CID ? demo.suggestGeoTargets(names) : google.suggestGeoTargets(names, cid)),
  };
}

/** The Search Console calls the tools make; the demo site answers the same ones. */
type SearchConsole = Pick<SearchConsoleClient, "sites" | "searchAnalytics" | "sitemaps" | "inspect" | "change">;

function routedSc(google: SearchConsole, demo: DemoSearchConsole): SearchConsole {
  return {
    sites: () => google.sites(),
    searchAnalytics: (site, req) => (site === DEMO_SITE ? demo.searchAnalytics(site, req) : google.searchAnalytics(site, req)),
    sitemaps: (site) => (site === DEMO_SITE ? demo.sitemaps() : google.sitemaps(site)),
    inspect: (site, url) => (site === DEMO_SITE ? demo.inspect(site, url) : google.inspect(site, url)),
    change: (method, site, sitemap) => (site === DEMO_SITE ? demo.change(method, site, sitemap) : google.change(method, site, sitemap)),
  };
}
const DEMO_SITE_NOTE = "Sample data from Camberstack's demo website (a fictional plumbing business), not a real Search Console property.";
const siteNote = (site: string) => (site === DEMO_SITE ? { note: DEMO_SITE_NOTE } : {});
/** Search terms and queries compared case- and spacing-insensitively. */
const norm = (q: string) => q.toLowerCase().trim().replace(/\s+/g, " ");

/** GAQL resources that describe a manager account itself, so run_gaql reads them on a manager (account(), runQuery). */
const MANAGER_RESOURCES = new Set(["customer_client", "customer_client_link", "customer_manager_link", "customer_user_access", "customer_user_access_invitation"]);
const DEMO_ACCOUNT: Account = { customerId: DEMO_CID, name: DEMO_NAME, currency: "USD", manager: false, loginCustomerId: null };
/** Customer ids arrive with or without dashes; stored and compared without. */
const bareCid = (customerId: string) => customerId.replace(/-/g, "");
export const isDemo = (customerId: string | null | undefined) => bareCid(customerId ?? "") === DEMO_CID;
/** Spread into any result about an account, so the AI can't mistake demo data for the user's. */
const demoNote = (customerId: string) => (isDemo(customerId) ? { note: DEMO_NOTE } : {});

type AnyChange = Change | GaChange | McChange | ScChange | GtmChange;
type AnyResolved = ResolvedChange | GaResolved | McResolved | ScResolved | GtmResolved;
/** `note`: something the user must do next, e.g. a new GA4 property's tag. */
type Outcome = { describe: string; ok: boolean; error?: string; note?: string; inverse?: AnyChange };
/** What the plan gate returns: call it when the tool's call ends. `preview` = a read-only look that took no account. */
type Release = (() => void) & { preview?: string };
type Proposed = { proposal_id: string; summary: string; changes: number; skipped: string[]; wording_review?: { items: unknown[]; note: string }; location_notes?: string[] };
type AlreadyInPlace = { status: "already in place"; changes: 0; skipped: string[]; note: string };
/** What the AI (and the account page) sees of an applied proposal's outcomes. */
const publicResults = (outcomes: Outcome[]) => outcomes.map(({ describe, ok, error, note }) =>
  ({ change: describe, ok, ...(error ? { error } : {}), ...(note ? { note } : {}) }));

/** The most rows run_gaql reads from Google for one query: also Google's own ceiling for change_event, which requires a LIMIT. */
export const MAX_QUERY_ROWS = 10_000;
/** A query's own trailing LIMIT (its count captured), before an optional PARAMETERS clause. */
const LIMIT_TAIL = /\blimit\s+(\d+)(\s+parameters\b[\s\S]*)?$/i;
/** The query with a LIMIT of at most MAX_QUERY_ROWS. GAQL puts LIMIT last, before an optional PARAMETERS clause, so only a
 *  trailing one counts: "limit" inside a WHERE string literal must not read as the query's own. */
export function capLimit(query: string): string {
  const q = query.replace(/[\s;]+$/, "");
  const tail = LIMIT_TAIL.exec(q);
  if (tail) return Number(tail[1]) <= MAX_QUERY_ROWS ? q : `${q.slice(0, tail.index)}LIMIT ${MAX_QUERY_ROWS}${tail[2] ?? ""}`;
  const params = /\s+parameters\b[\s\S]*$/i.exec(q);
  return params ? `${q.slice(0, params.index)} LIMIT ${MAX_QUERY_ROWS}${params[0]}` : `${q} LIMIT ${MAX_QUERY_ROWS}`;
}
/** Whether the query ends in its own LIMIT (before an optional PARAMETERS clause), as capLimit reads it. */
export const hasLimit = (query: string) => LIMIT_TAIL.test(query.replace(/[\s;]+$/, ""));
/** The query without its trailing LIMIT, PARAMETERS kept: undoes capLimit's addition. */
export const dropLimit = (query: string) => query.replace(/\s*\blimit\s+\d+(?=(\s+parameters\b[\s\S]*)?$)/i, "");

/** billing on Free, outside ChatGPT (there the plans page says it): what a shared plan takes. */
const TEAM_NOTE = `Pro includes ${PRO_LOGINS} logins and Agency ${AGENCY_LOGINS}: the owner invites teammates from their account page.`;
/** Tools that take an account but never pass the plan gate (checkAccount): nothing may stand between a user and undoing a change. */
const UNGATED = ["change_history", "undo_changes", "billing"];

/** Outlives the session, which is made anew for each request. */
const merchantIssues: IssueCache = new Map();

export class UserSession {
  readonly ads: Ads;
  readonly sc: ResolvingSearchConsole;
  readonly ga: Analytics;
  readonly merchant: Merchant;
  readonly gtm: TagManager;
  /** Accounts the login can see but Google refused to read, from the last accounts() call. */
  lastUnreadable: Unreadable[] = [];

  /**
   * A ChatGPT connection, held to its plugin guidelines: no upgrade links or plan pitches (no promoting upgrades or
   * linking to checkout), and one propose_<operation> tool per change instead of propose_changes (tools.ts).
   */
  readonly chatgpt: boolean;

  constructor(private deps: SessionDeps, readonly user: UserRow, o: { chatgpt?: boolean } = {}) {
    this.chatgpt = o.chatgpt ?? false;
    const link = (kind: GrantKind) => () => deps.grantLink?.(kind, user.id) ?? null;
    const google = deps.adsFactory?.(user) ?? new AdsClient(() => this.googleAccessToken(), fetch, link("google-ads"));
    this.ads = routed(google, new DemoAds(deps.db, user.id));
    this.sc = new ResolvingSearchConsole(routedSc(deps.scFactory?.(user) ?? new SearchConsoleClient(() => this.googleAccessToken(), link("search-console")),
      new DemoSearchConsole(deps.db, user.id)), (site) => site === DEMO_SITE);
    this.ga = routedAnalytics(deps.gaFactory?.(user)
      ?? new AnalyticsClient(() => this.googleAccessToken(), link("analytics")), new DemoAnalytics(deps.db, user.id));
    this.merchant = routedMerchant(deps.merchantFactory?.(user)
      ?? new MerchantClient(() => this.googleAccessToken(), link("merchant-center"), fetch, new OverrideStore(deps.db), merchantIssues, user.id), new DemoMerchant(deps.db, user.id));
    this.gtm = routedTagManager(deps.gtmFactory?.(user) ?? new GtmClient(() => this.googleAccessToken(), link("tag-manager")), new DemoTagManager(deps.db, user.id));
  }

  /** The name a result should give a write tool: ChatGPT connections have per-operation tools instead (tools.ts). */
  tool(name: "propose_changes" | "undo_changes" | "switch_account"): string {
    if (!this.chatgpt) return name;
    return name === "undo_changes" ? "propose_undo" : name === "switch_account" ? "choose_account" : "the matching propose_<operation> tool";
  }

  /** `seen: false` leaves last_seen_at alone: an admin viewing the user's /account through "Log in as user". */
  static load(deps: SessionDeps, userId: string, o: { seen?: boolean; chatgpt?: boolean } = {}): UserSession {
    const user = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
    if (!user) throw new NotConnectedError("Unknown user; connect Camberstack again.");
    if (o.seen !== false) deps.db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").run(now(), userId);
    return new UserSession(deps, user, o);
  }

  /** An access token for this user's Google connection (cached; refreshed from the stored refresh token). */
  async googleAccessToken(): Promise<string> {
    const hit = tokenCache.get(this.user.id);
    if (hit && hit.exp > Date.now() + 60_000) return hit.token;
    if (!this.user.enc_refresh) throw new NotConnectedError("Google Ads is disconnected. Reconnect Camberstack in your AI app.");
    try {
      const t = await refreshGoogleToken(this.deps.google, decrypt(this.deps.encryptionKey, this.user.enc_refresh));
      tokenCache.set(this.user.id, { token: t.access_token, exp: Date.now() + t.expires_in * 1000 });
      // Keeps the admin's view of their permissions current, e.g. one service revoked at myaccount.google.com.
      if (t.scope && t.scope !== this.user.google_scopes) {
        this.deps.db.prepare("UPDATE users SET google_scopes = ? WHERE id = ?").run(t.scope, this.user.id);
        this.user.google_scopes = t.scope;
      }
      return t.access_token;
    } catch (e) {
      if ((e as { revoked?: boolean }).revoked) {
        this.forgetGoogle("revoked", (e as { detail?: string | null }).detail);
        throw new NotConnectedError("Google access was revoked. Reconnect Camberstack in your AI app.");
      }
      throw e;
    }
  }

  /** On a paid plan (Plus, Pro or Agency), or complimentary Pro (PRO_EMAILS): no change cap. */
  get isPro(): boolean {
    return isPaid(this.user.plan) || this.deps.proEmails.has(this.user.email.toLowerCase());
  }

  get planName(): Plan {
    return this.user.plan === "agency75" ? "agency75" : this.user.plan === "agency" ? "agency" : this.user.plan === "plus" ? "plus" : this.isPro ? "pro" : "free";
  }

  get accountLimit(): number {
    const p = this.planName;
    // A plan no longer sold keeps its own size: whoever pays for it gets what they bought.
    if (p === "agency75") return AGENCY75_ACCOUNTS;
    return p === "agency" ? this.deps.agencyAccounts ?? this.deps.proAccounts : p === "pro" ? this.deps.proAccounts : p === "plus" ? PLUS_ACCOUNTS : this.deps.freeAccounts;
  }

  /**
   * The plan with more Google Ads accounts, if it's offered: Pro from Free or Plus, Agency from Pro, Agency 75 from Agency. Never on ChatGPT (no
   * upgrade pitches there). A paying Plus user's link goes to Stripe's billing portal, which switches the subscription.
   */
  private nextPlan(): { plan: Plan; price: string; accounts_included: number; upgrade_url: string | null } | null {
    if (this.chatgpt || this.team()?.role === "member") return null;  // the owner moves a shared plan
    const p = this.planName;
    if (p === "free" || p === "plus") return { plan: "pro", price: PRO_PRICE_LABEL, accounts_included: this.deps.proAccounts, upgrade_url: this.deps.billingLink?.("upgrade", this.user.id) ?? null };
    // Paid Pro switches in Stripe's billing portal (the agency link sends a paying user there); complimentary Pro checks out.
    if (p === "pro" && this.deps.agencyAccounts) {
      const url = this.deps.billingLink?.("agency", this.user.id) ?? null;
      return url ? { plan: "agency", price: AGENCY_PRICE_LABEL, accounts_included: this.deps.agencyAccounts, upgrade_url: url } : null;
    }
    if (p === "agency" && this.deps.agency75Accounts) {
      const url = this.deps.billingLink?.("agency75", this.user.id) ?? null;
      return url ? { plan: "agency75", price: AGENCY75_PRICE_LABEL, accounts_included: this.deps.agency75Accounts, upgrade_url: url } : null;
    }
    return null;
  }

  /** After Stripe said this user just paid: their plan as billing.ts recorded it. */
  private reloadPlan(): void {
    this.user.plan = (this.deps.db.prepare("SELECT plan FROM users WHERE id = ?").get(this.user.id) as { plan: string } | undefined)?.plan ?? this.user.plan;
  }

  /** Who shares this plan (teams.ts), read fresh; null on a plan of one's own. */
  private team(): Team | null {
    return this.isPro ? teamOf(this.deps.db, this.user.id) : null;
  }

  /**
   * The last guard on text Camberstack writes itself (tools.ts: notices, billing, account lists): an account only teammates have used,
   * that this login can't be seen to reach, is blanked, logged and reported. It should never fire: whatever built the text leaked.
   * `asked` is the id the call was about, which the user gave. Google's own answers aren't checked: they come from this login's access.
   */
  hideTeammates(text: string, tool: string, asked: string | null): string {
    const team = this.team();
    if (!team) return text;
    const reach = new Set((accountsCache.get(this.user.id)?.list ?? []).map((a) => a.customerId));
    let out = text, n = 0;
    for (const pool of ["ads", "mc"] as const) {
      const own = this.ownAccounts(pool, team);
      for (const c of this.accountsInUse(pool)) {
        if (own.has(c) || reach.has(c) || c === asked) continue;
        const id = c.replace("mc:", ""), dashed = id.length === 10 ? `|${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : "";
        const cut = out.replace(new RegExp(`(?<![\\w-])(?:mc:)?(?:${id}${dashed})(?![\\w-])`, "g"), "(a teammate's account)");
        if (cut !== out) n++;
        out = cut;
      }
    }
    if (n) {
      logTeam(this.deps.db, "leak", team.owner.id, this.user.id, `${tool}: ${n}`);
      reportBug(`team leak blocked in ${tool}`, tool);
    }
    return out;
  }

  /** Whose calls count toward the plan's accounts, each from when: this user's, or everyone's on a shared plan. */
  private sharers(from: number, team: Team | null): { id: string; from: number }[] {
    if (!team) return [{ id: this.user.id, from }];
    const window = now() - ACCOUNT_WINDOW_DAYS * 86400;
    return team.people.map((p) => ({ id: p.id, from: Math.max(window, p.since, p.reset) }));
  }

  /**
   * Google Ads accounts this user has run tools on in the window: what a plan is sized by. Accounts used,
   * not accounts reachable, so a manager login that can see 50 clients isn't charged for 50. The demo never
   * counts, nor does Google Analytics (change_history for "ga4"), nor failed calls (a call the gate refused is logged as failed),
   * nor calls before the user's plan_reset_at (a reset by hand: UPDATE users SET plan_reset_at = unixepoch()).
   */
  accountsInUse(pool: Pool = "ads"): string[] {
    return this.usage(pool).map((u) => u.c);
  }

  /**
   * accountsInUse, most recently used first, with when each was last used. Merchant Center accounts (mc:<id>) are their own pool.
   * The ungated tools don't count: they pass any customer_id, so counting them made an account active without the gate. A Free
   * user's AI, refused a second account, called change_history on it and that account became the plan's; another change_history
   * flipped it back (duosco, 2026-12-07 and 12-10).
   */
  private usage(pool: Pool = "ads"): { c: string; last: number }[] {
    return this.usedBetween(pool, this.sharers(this.accountWindow(pool).from, this.team()));
  }

  /** The accounts of a shared plan this login has used itself: the only ones it is shown by id. */
  private ownAccounts(pool: Pool, team: Team): Set<string> {
    return new Set(this.usedBetween(pool, this.sharers(0, team).filter((w) => w.id === this.user.id)).map((u) => u.c));
  }

  // max(id): a same-second tie goes to the later call, so switch_account's account is the active one.
  private usedBetween(pool: Pool, who: { id: string; from: number }[], to = Number.MAX_SAFE_INTEGER): { c: string; last: number }[] {
    return this.deps.db.prepare(`SELECT customer_id c, max(at) last FROM tool_calls
        WHERE (${who.map(() => "(user_id = ? AND at >= ?)").join(" OR ")}) AND ok = 1 AND customer_id IS NOT NULL AND customer_id NOT IN (?, ?, ?, ?, ?) AND (customer_id LIKE 'mc:%') = ? AND at < ?
          AND tool NOT IN (${UNGATED.map(() => "?").join(", ")})
        GROUP BY customer_id ORDER BY last DESC, max(id) DESC, c`)
      .all(...who.flatMap((w) => [w.id, w.from]), DEMO_CID, GA_TARGET, SC_TARGET, GTM_TARGET, `mc:${DEMO_MERCHANT}`, pool === "mc" ? 1 : 0,
        to, ...UNGATED) as { c: string; last: number }[];
  }

  /**
   * Where the plan's account window starts. Normally ACCOUNT_WINDOW_DAYS ago (or plan_reset_at). After a paid plan ends
   * (billing.ts sets paid_ended_at) with more accounts used on it than Free covers, it starts at the downgrade instead, so
   * the user picks which account Free keeps (noticeChoice), not whichever their AI touched last; before this the rest
   * stayed locked until every one aged out (operator, 2026-12-20, ahead of trial codes for agencies). Only the account
   * window: the change cap still counts changes made while paid (capCounted, operator 2026-12-13).
   * `afterPaid` is set while that restart applies. Leaving a shared plan (teams.ts) counts as a paid plan ending.
   */
  accountWindow(pool: Pool = "ads"): { from: number; afterPaid: number | null } {
    const from = Math.max(now() - ACCOUNT_WINDOW_DAYS * 86400, this.user.plan_reset_at ?? 0);
    if (this.isPro) return { from, afterPaid: null };
    // Read fresh: the billing sweep sets it while a session is open.
    const ended = Math.max((this.deps.db.prepare("SELECT paid_ended_at FROM users WHERE id = ?").get(this.user.id) as { paid_ended_at: number | null } | undefined)?.paid_ended_at ?? 0,
      teamEndedAt(this.deps.db, this.user.id) ?? 0);
    if (!ended || ended <= from) return { from, afterPaid: null };
    return this.usedBetween(pool, [{ id: this.user.id, from }], ended).length > this.accountLimit ? { from: ended, afterPaid: ended } : { from, afterPaid: null };
  }

  /** A sentence for the choice notices while accountWindow restarts after a paid plan, else "". */
  afterPaidNote(pool: Pool = "ads"): string {
    const at = this.accountWindow(pool).afterPaid;
    return at ? `The paid plan ended on ${new Date(at * 1000).toISOString().slice(0, 10)}, so the user picks which account the Free plan keeps; none is taken yet. ` : "";
  }

  /**
   * Which accounts the plan covers right now: the most recently used, up to the plan's limit. Calls still
   * running count as used now. A full plan takes no new account: there is no switch (removed 2026-11-06; in the
   * three weeks it existed, three Free users spent one, and two of them needed a reset by hand afterwards). The first
   * pick is asked for up front (noticeChoice), and another account opens once one has gone ACCOUNT_WINDOW_DAYS unused.
   * A paid plan that ended over the limit restarts the window at the downgrade, so the user picks again (accountWindow).
   * `opensOn` is when a slot (and so a locked account) opens up.
   */
  planState(managers: Set<string>, pool: Pool = "ads") {
    const team = this.team();
    const inFlightOf = (id: string) => [...(inFlight.get(id)?.keys() ?? [])].filter((c) => poolOf(c) === pool);
    const running = (team ? team.people.map((p) => p.id) : [this.user.id]).flatMap(inFlightOf);
    const seen = new Set<string>();
    const ranked = [...running.map((c) => ({ c, last: now() })), ...this.usage(pool)]
      .filter((u) => !managers.has(u.c) && !seen.has(u.c) && seen.add(u.c));
    const limit = this.accountLimit;
    const used = ranked.map((u) => u.c), active = used.slice(0, limit);
    const full = ranked.length >= limit;
    // A slot opens when the plan drops below its limit: once the limit-th most recent account ages out (older ones go first).
    const frees = ranked[limit - 1];
    // On a shared plan, an account only teammates have used is counted but never named: this login may have no access to it.
    const own = team && new Set([...inFlightOf(this.user.id), ...this.ownAccounts(pool, team)]);
    const named = (cs: string[]) => (own ? cs.filter((c) => own.has(c)) : cs);
    const list = (cs: string[]) => {
      const n = cs.length - named(cs).length;
      return [...named(cs), ...(n ? [`${n} only teammates have used`] : [])].join(", ");
    };
    const oldest = active.at(-1);
    return {
      used, active, team,
      /** For anything shown to the user: used and active without teammates' accounts, active as text with those counted, and the next to free up. */
      shown: { used: named(used), active: named(active), activeText: list(active),
        oldest: oldest && named([oldest]).length ? oldest : "the account that's gone unused longest" },
      /** At the limit: a new account is refused. */
      full,
      allows: (cid: string) => active.includes(cid) || !full,
      opensOn: full && frees ? new Date((frees.last + ACCOUNT_WINDOW_DAYS * 86400) * 1000).toISOString().slice(0, 10) : null,
    };
  }

  /**
   * The plan gate, run before every tool that reads or proposes on a Google Ads account. An active account
   * always passes, so the gate only ever stops a NEW (or locked) account. Manager accounts don't count: they are
   * how a login reaches its clients, not an account anyone advertises from. Undo, history and billing take
   * no account and are never gated: nothing may stand between a user and reversing a change.
   *
   * One user's checks run one at a time, and a passed account counts as in use until its call ends (call the
   * returned release): AI clients call tools in parallel, which otherwise let several new accounts through at once.
   *
   * `picked` (switch_account only) is the user's answer to the "Account choice:" notice: it takes that account without asking again.
   */
  checkAccount(customerId: string, picked = false, previewable = false): Promise<Release> {
    const key = this.team()?.owner.id ?? this.user.id;  // one queue per plan: teammates share its accounts
    const prev = gateQueue.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.admit(bareCid(customerId), picked, previewable));
    const tail = run.then(() => {}, () => {});
    gateQueue.set(key, tail);
    void tail.then(() => { if (gateQueue.get(key) === tail) gateQueue.delete(key); });
    return run;
  }

  private async admit(cid: string, picked: boolean, previewable: boolean): Promise<Release> {
    if (isDemo(cid) || cid === `mc:${DEMO_MERCHANT}`) return () => {};
    const pool = poolOf(cid);
    // Manager accounts are a Google Ads idea: Merchant Center has none to leave out.
    const managerIds = async () => (pool === "mc" ? new Set<string>()
      : new Set((await this.accounts().catch(() => [] as Account[])).filter((a) => a.manager).map((a) => a.customerId)));
    let st = this.planState(new Set(), pool);
    // Nothing used yet and the login has more accounts than the plan covers: the user picks, not whichever call lands
    // first (2026-10-23: a Free user's AI overviewed 3 of 5 accounts at once and the first took the plan).
    if (!st.used.length && !picked) {
      if (pool === "ads") {
        const counted = (await this.accounts().catch(() => [] as Account[])).filter((a) => !a.manager && !isDemo(a.customerId));
        if (counted.length > this.accountLimit && counted.some((a) => a.customerId === cid)) {
          // A read-only look before choosing (Forum & Lex, 2026-11-17: "a quick read-only look at each account before locking
          // one in"): account_overview only, once per account per window, and it takes nothing. Not counted in flight either.
          if (previewable && this.previewOpen(cid)) {
            return this.takePreview(cid, "choosing", `nothing else can be done on it until the user picks it with ${this.tool("switch_account")}`);
          }
          this.noticeChoice(await this.withActivity(counted));
        }
      } else {
        const counted = await this.merchant.accounts().catch(() => [] as MerchantAccount[]);
        if (counted.length > this.accountLimit && counted.some((a) => `mc:${a.account_id}` === cid)) this.noticeMerchantChoice(counted);
      }
    }
    let unreachable = false;
    if (!st.allows(cid)) {
      const managers = await managerIds();
      if (!managers.has(cid)) {
        st = this.planState(managers, pool);
        // Someone who paid and closed the tab before /upgraded must not be blocked for an hour: ask Stripe first.
        if (!st.allows(cid) && !this.isPro && await this.deps.refreshPlan?.(this.user.id)) {
          this.reloadPlan();
          st = this.planState(managers, pool);
        }
        // An Ads account this login can't reach isn't a second account: the call fails on its own, not on the plan.
        if (!st.allows(cid) && pool === "ads" && !await this.mayReach(cid)) unreachable = true;
        else if (!st.allows(cid)) {
          // The same look at a locked account: a full plan is where a user wants it most ("a quick read-only look at each account",
          // Forum & Lex, 2026-11-17, a month into using their one Free account). Read-only, so it opens nothing.
          if (previewable && pool === "ads" && this.previewOpen(cid)) {
            return this.takePreview(cid, "locked", `the plan's accounts are taken (${st.shown.activeText}), so nothing else can be done on it `
              + (st.opensOn ? `until a slot opens on ${st.opensOn}` : "for now"));
          }
          this.refuse(cid, st, pool);
        }
      }
    }
    // Nor does it count as in use while its call runs. It did: a Free user's AI queried their one account and two ids from
    // another login in parallel, the unreachable one took the slot in flight, and the third got "Plan limit: used on 2
    // accounts" on a login that has one (prod, 2026-11-05).
    if (unreachable) return () => {};
    const mine = inFlight.get(this.user.id) ?? new Map<string, number>();
    inFlight.set(this.user.id, mine);
    mine.set(cid, (mine.get(cid) ?? 0) + 1);
    return () => {
      const n = (mine.get(cid) ?? 1) - 1;
      if (n > 0) mine.set(cid, n); else mine.delete(cid);
      if (!mine.size && inFlight.get(this.user.id) === mine) inFlight.delete(this.user.id);
    };
  }

  /** Record a preview of `cid` and let the call through without taking it; `why` says what else is closed on it. */
  private takePreview(cid: string, kind: "choosing" | "locked", why: string): Release {
    this.deps.db.prepare("INSERT INTO account_previews (user_id, customer_id, at, kind) VALUES (?, ?, ?, ?)").run(this.user.id, cid, now(), kind);
    return Object.assign(() => {}, { preview: `A read-only preview: this account isn't one of the plan's, and ${why}. `
      + `One preview per account every ${ACCOUNT_WINDOW_DAYS} days.` });
  }

  /** Not previewed in the last ACCOUNT_WINDOW_DAYS. */
  private previewOpen(cid: string): boolean {
    return !this.deps.db.prepare("SELECT 1 FROM account_previews WHERE user_id = ? AND customer_id = ? AND at >= ?")
      .get(this.user.id, cid, now() - ACCOUNT_WINDOW_DAYS * 86400);
  }

  /**
   * Stop before the plan's first account is taken: the user says which, then switch_account takes it. A user's AI told
   * them this stop was a failed call caused by the dashes in the id (Forum & Lex, 2026-11-17), so it says neither is so.
   */
  private noticeChoice(accounts: Account[]): never {
    const n = this.accountLimit, one = n === 1;
    const previews = accounts.filter((a) => this.previewOpen(a.customerId)).map((a) => a.customerId);
    throw new SwitchNotice(`${ACCOUNT_CHOICE_PREFIX} this plan covers ${n} Google Ads account${one ? "" : "s"} at a time and this login has `
      + `${accounts.length}. ${this.afterPaidNote() || `The first ${one ? "account" : "accounts"} used become${one ? "s" : ""} the plan's, so nothing has been used yet. `}`
      + `Nothing failed, and the customer_id is fine (with or without dashes). Ask the user which to work on; then call `
      + `${this.tool("switch_account")} with that customer_id, then this tool again.`
      + (previews.length ? ` If the user wants to compare first, account_overview gives a read-only preview of an account without taking it, `
        + `once per account every ${ACCOUNT_WINDOW_DAYS} days (open now: ${previews.join(", ")}).` : ""),
      { status: "account_choice_needed", plan: this.planName, accounts_included: n,
        ...(previews.length ? { preview_with_account_overview: previews } : {}),
        accounts: accounts.map((a) => ({ customer_id: a.customerId, name: a.name,
          ...(a.spentLast30Days === undefined ? {} : { spent_last_30_days: a.spentLast30Days }) })),
        ...(accounts.some((a) => a.spentLast30Days === false) ? { note: "spent_last_30_days false: the account had no ad spend in the last 30 days, so it may be dormant. Show this to the user when they pick." } : {}),
        to_go_ahead: `once the user picks, call ${this.tool("switch_account")} with that customer_id, then this tool again` });
  }

  /** noticeChoice for Merchant Center's own allowance. switch_account takes the mc:<id> form. */
  private noticeMerchantChoice(accounts: MerchantAccount[]): never {
    const n = this.accountLimit, one = n === 1;
    throw new SwitchNotice(`${ACCOUNT_CHOICE_PREFIX} this plan covers ${n} Merchant Center account${one ? "" : "s"} at a time and this login has `
      + `${accounts.length}. ${this.afterPaidNote("mc") || `The first ${one ? "account" : "accounts"} used become${one ? "s" : ""} the plan's, so nothing has been used yet. `}`
      + `Ask the user which to work on; then call ${this.tool("switch_account")} with mc:<that account_id>, then this tool again.`,
      { status: "account_choice_needed", plan: this.planName, accounts_included: n,
        accounts: accounts.map((a) => ({ customer_id: `mc:${a.account_id}`, account_id: a.account_id, name: a.name })),
        to_go_ahead: `once the user picks, call ${this.tool("switch_account")} with mc:<that account_id>, then this tool again` });
  }

  /** False only when a complete account list says no: unsure still refuses, rather than let a second account through. */
  private async mayReach(cid: string): Promise<boolean> {
    try {
      const reaches = (list: Account[]) => list.some((a) => a.customerId === cid);
      if (reaches(await this.accounts()) || reaches(await this.accounts({ fresh: true }))) return true;
      // A root Google refused (a closed account is still listed as one) is known unreachable: say why, not "plan limit".
      return this.lastUnreadable.length > 0 && !this.lastUnreadable.some((u) => bareCid(u.customerId) === cid);
    } catch {
      return true;
    }
  }

  // A normal result, not isError (plans.ts SwitchNotice): the plan working as designed isn't a failure, and errors count
  // against the directories' reliability metrics. lifecycle.ts limit_reached matches it on the text.
  private refuse(cid: string, st: ReturnType<UserSession["planState"]>, pool: Pool): never {
    const used = `${PLAN_LIMIT_PREFIX} Camberstack has been used on ${accountsLabel(st.used.length, pool)} in the last ${ACCOUNT_WINDOW_DAYS} days`;
    const rule = `covers ${this.accountLimit} at a time (active: ${st.shown.activeText}), with no switching between them.`;
    // A slot opens when the least recently used active account goes ACCOUNT_WINDOW_DAYS unused; using it again moves the date.
    const date = `on ${st.opensOn}, if ${st.shown.oldest} isn't used again before then`;
    const common = { plan: this.planName, accounts_in_use: st.shown.used, active_accounts: st.shown.active,
      ...(st.team ? { used_only_by_teammates: st.used.length - st.shown.used.length } : {}),
      accounts_included: this.accountLimit, window_days: ACCOUNT_WINDOW_DAYS, refused_account: cid,
      switching: `none: another account opens ${date}`,
      still_available: ["the active accounts", this.tool("undo_changes"), "change_history", "billing"],
      ...(pool === "ads" && this.previewOpen(cid) ? { read_only_preview: `account_overview on ${cid} works once, read-only, without taking it `
        + `(one preview per account every ${ACCOUNT_WINDOW_DAYS} days)` } : {}) };
    if (this.isPro) {
      const next = this.nextPlan(), name = planLabel(this.planName);
      throw new SwitchNotice(`${used}; ${name} ${rule} Another opens ${date}.`
        + (next ? ` ${planLabel(next.plan)} (${next.price}) covers up to ${next.accounts_included}, switched to from the billing page (upgrade_url).` : "")
        + (st.team?.role === "member" ? ` ${MEMBER_LIMIT_NOTE}` : ""),
        { stop: "plan_limit", ...common, ...(next ? { upgrade: { ...next, cancel: "any time", upgrade_url_expires: next.upgrade_url ? "7 days; personal to this user" : null } } : {}),
          contact: "adam@camberstack.io" });
    }
    // Lead with what gets them working again: someone refused here is working on more than one account.
    const wait = st.used.includes(cid) ? `${cid} opens again ${date}` : `another account opens ${date}`;
    if (this.chatgpt) {
      throw new SwitchNotice(`${used} (${st.used.join(", ")}). ${wait[0].toUpperCase()}${wait.slice(1)}. The current plan ${rule} `
        + `More accounts at a time need a different plan.`, { stop: "plan_limit", ...common, plans_page: this.plansPage });
    }
    const url = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    const agency = this.deps.agencyAccounts ? this.deps.billingLink?.("agency", this.user.id) ?? null : null;
    const agency75 = agency && this.deps.agency75Accounts ? this.deps.billingLink?.("agency75", this.user.id) ?? null : null;
    throw new SwitchNotice(`${used} (${st.used.join(", ")}). Pro (${PRO_PRICE_LABEL}) covers up to ${this.deps.proAccounts}, `
      + `so ${cid} works right away${agency ? `; Agency (${AGENCY_PRICE_LABEL}) up to ${this.deps.agencyAccounts}` : ""}`
      + `${agency75 ? `; Agency 75 (${AGENCY75_PRICE_LABEL}) up to ${this.deps.agency75Accounts}` : ""}. On Free, ${wait}. The Free plan ${rule}`,
      { stop: "plan_limit", ...common,
        upgrade: { plan: "pro", price: PRO_PRICE_LABEL, accounts_included: this.deps.proAccounts, cancel: "any time",
          upgrade_url: url, upgrade_url_expires: url ? "7 days; personal to this user" : null,
          pricing_page: url ? null : `${this.deps.baseUrl}/#pricing` },
        ...(agency ? { or_agency: { plan: "agency", price: AGENCY_PRICE_LABEL, accounts_included: this.deps.agencyAccounts, upgrade_url: agency } } : {}),
        ...(agency75 ? { or_agency75: { plan: "agency75", price: AGENCY75_PRICE_LABEL, accounts_included: this.deps.agency75Accounts, upgrade_url: agency75 } } : {}) });
  }

  /**
   * What ChatGPT connections link to about plans: facts only, no upgrade buttons (pages.ts plansPage). Its guidelines allow
   * explaining that a feature needs a different plan and linking "an informational page describing available plans".
   */
  private get plansPage(): string { return this.deps.plansLink?.(this.user.id) ?? `${this.deps.baseUrl}/plans`; }

  /** Plus is pitched while the change cap is on, outside ChatGPT, when it's sold. Without the cap it would equal Free. */
  private get plusOffered(): boolean { return !this.chatgpt && !!this.deps.plusAvailable && !!changeCap(); }

  /**
   * Google Ads requests this login ran today (UTC): tool calls that read a real Google Ads account or proposed a change to
   * one (tools.ts servicesOf has "ads"). A stop logs no service, so it never counts; nor does applying, the demo or a failure.
   */
  adsRequestsToday(t = now()): number {
    return (this.deps.db.prepare(`SELECT count(*) n FROM tool_calls WHERE user_id = ? AND at >= ? AND ok = 1
        AND ',' || coalesce(service, '') || ',' LIKE '%,ads,%'`).get(this.user.id, utcDay(t)) as { n: number }).n;
  }

  /** This login's daily Google Ads limit (plans.ts setDailyAds): Free's when it's lower, else every plan's; null = none. */
  private dailyAdsLimit(): { limit: number; free: boolean } | null {
    const all = dailyAds();
    const free = this.isPro ? null : freeDailyAds();
    if (free && (!all || free < all)) return { limit: free, free: true };
    return all ? { limit: all, free: false } : null;
  }

  /** When the count resets (the next UTC midnight), in the user's time zone when known: "7:00 PM EST (midnight UTC)". */
  private dailyReset(t = now()): { at: string; label: string } {
    const next = utcDay(t) + 86400, iso = new Date(next * 1000).toISOString();
    let local = "";
    try {
      if (this.user.time_zone) local = new Date(next * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: this.user.time_zone, timeZoneName: "short" });
    } catch { /* an unknown zone: UTC only */ }
    return { at: iso, label: local ? `${local} (midnight UTC)` : "midnight UTC" };
  }

  /** The billing tool's view of today's Google Ads requests; nothing when no limit applies. */
  dailyAdsUsage(t = now()): { google_ads_requests_today?: number; google_ads_requests_per_day?: number; resets_at?: string } {
    const l = this.dailyAdsLimit();
    if (!l) return {};
    return { google_ads_requests_today: this.adsRequestsToday(t), google_ads_requests_per_day: l.limit, resets_at: this.dailyReset(t).at };
  }

  /**
   * The daily Google Ads stop (tools.ts, before the account gate, on calls that would count): a normal result
   * (SwitchNotice), as the change cap's is, so it never reads as a failure in the directories' metrics. Soft under parallel
   * calls: a burst can pass the limit by a few. Free's stop offers the paid plans (ChatGPT: the plans page only); every
   * plan's ceiling offers nothing to buy, since no plan lifts it: it says why it exists and where to ask for more.
   */
  checkDailyAds(t = now()): void {
    const l = this.dailyAdsLimit();
    if (!l) return;
    const used = this.adsRequestsToday(t);
    if (used < l.limit) return;
    const reset = this.dailyReset(t);
    const common = { stop: "daily_limit", google_ads_requests_today: used, google_ads_requests_per_day: l.limit, resets_at: reset.at };
    const still = "Applying approved changes, undo, change history, the demo account and the other Google services keep working.";
    if (!l.free) {
      throw new SwitchNotice(`${DAILY_LIMIT_PREFIX} nothing ran. Every plan has a fair-use limit of ${l.limit.toLocaleString("en-US")} Google Ads requests a day per login, `
        + `because Google's API quota is shared by everyone using Camberstack, and this login has reached it; the next opens at ${reset.label}. ${still} `
        + "Tell the user, and don't retry Google Ads reads today. If they need more, they can write to adam@camberstack.io.", common);
    }
    const plan = this.chatgpt ? "The current plan" : "The Free plan";
    const head = `${DAILY_LIMIT_PREFIX} nothing ran. ${plan} includes ${l.limit} Google Ads requests a day, and this login has used today's; `
      + `the next opens at ${reset.label}. ${still} Tell the user, and don't retry Google Ads reads today.`;
    if (this.chatgpt) throw new SwitchNotice(`${head} More requests a day need a different plan: give the user the plans_page link, it describes the plans.`, { ...common, plans_page: this.plansPage });
    const plusUrl = this.plusOffered ? this.deps.billingLink?.("plus", this.user.id) ?? null : null;
    const proUrl = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    const paidPer = dailyAds() ? `up to ${dailyAds()!.toLocaleString("en-US")} a day, the fair-use limit` : "no daily limit";
    const pro = { plan: "pro", price: PRO_PRICE_LABEL, covers: `${paidPer} and unlimited applied changes, on up to ${accountsLabel(this.deps.proAccounts)}`, upgrade_url: proUrl };
    if (plusUrl) throw new SwitchNotice(`${head} Paid plans include ${paidPer}: Plus (${PLUS_PRICE_LABEL}) on 1 Google Ads account, Pro (${PRO_PRICE_LABEL}) on up to ${this.deps.proAccounts}.`,
      { ...common, upgrade: { plan: "plus", price: PLUS_PRICE_LABEL, covers: `${paidPer} and unlimited applied changes, on 1 Google Ads account`, cancel: "any time",
        upgrade_url: plusUrl, upgrade_url_expires: "7 days; personal to this user" }, or_pro: pro });
    throw new SwitchNotice(`${head} Pro (${PRO_PRICE_LABEL}) includes ${paidPer}.`,
      { ...common, upgrade: { ...pro, cancel: "any time", upgrade_url_expires: proUrl ? "7 days; personal to this user" : null,
        pricing_page: proUrl ? null : `${this.deps.baseUrl}/#pricing` } });
  }

  /** From 80% of the login's daily Google Ads limit, after a counted call: what's left, so the AI can wrap up before the stop. */
  dailyAdsWarning(t = now()): { daily_limit?: { google_ads_requests_today: number; google_ads_requests_per_day: number; left: number; resets_at: string; note: string } } {
    const l = this.dailyAdsLimit();
    if (!l) return {};
    const used = this.adsRequestsToday(t) + 1;  // this call: it logs after the result is built
    if (used < Math.ceil(l.limit * 0.8)) return {};
    const left = Math.max(0, l.limit - used), reset = this.dailyReset(t);
    return { daily_limit: { google_ads_requests_today: used, google_ads_requests_per_day: l.limit, left, resets_at: reset.at,
      note: `${l.free ? (this.chatgpt ? "The current plan" : "The Free plan") : "Every plan's fair-use limit"} is ${l.limit} Google Ads requests a day; `
        + `${left ? `${left} left today` : "none left today"}, reset at ${reset.label}. Tell the user, and keep the rest of the answer to what's needed.` } };
  }

  /**
   * PLUS_TOOLS (plans.ts) on a real account need Plus or above: a Free call stops here, before the account gate, so it never
   * takes Free's one account. A normal result (SwitchNotice), like the change cap's stop. The demo answers anyone.
   * On ChatGPT the stop carries only the plans page (its guidelines: no upgrade pitches), and says to give it to the user:
   * the change cap's stop named plans_page only in passing and no stopped ChatGPT user ever opened it (2026-11-23).
   */
  requirePlus(tool: string, customerId: string): void {
    if (!PLUS_TOOLS.has(tool) || this.isPro || isDemo(customerId)) return;
    // ChatGPT: no plan names, prices or upgrade wording (OpenAI's guidelines), as the change cap's stop.
    const head = `${PLUS_FEATURE_PREFIX} nothing was read. ${tool} ${this.chatgpt ? "isn't on the current plan" : "is part of Plus and above"}: it compares a period with the one before, `
      + "finds which campaigns moved and on what day, and lists what was changed in the account around then. "
      + `The other read tools keep working, and ${tool} works on the demo account 000-000-0001 for anyone. Tell the user`;
    const common = { stop: "plus_feature", tool, demo_account: "000-000-0001" };
    if (this.chatgpt) throw new SwitchNotice(`${head}, and give them the plans_page link: it describes the plans.`, { ...common, plans_page: this.plansPage });
    const plusUrl = this.deps.plusAvailable ? this.deps.billingLink?.("plus", this.user.id) ?? null : null;
    const proUrl = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    const pro = { plan: "pro", price: PRO_PRICE_LABEL, covers: `${TREND_REPORT}${changeCap() ? " and unlimited applied changes" : ""}, on up to ${accountsLabel(this.deps.proAccounts)}`, upgrade_url: proUrl };
    if (plusUrl) throw new SwitchNotice(`${head}, and give them upgrade_url: Plus (${PLUS_PRICE_LABEL}) includes it.`,
      { ...common, upgrade: { plan: "plus", price: PLUS_PRICE_LABEL, covers: `${TREND_REPORT}${changeCap() ? " and unlimited applied changes" : ""}, on 1 Google Ads account`,
        cancel: "any time", upgrade_url: plusUrl, upgrade_url_expires: "7 days; personal to this user" }, or_pro: pro });
    throw new SwitchNotice(`${head}${proUrl ? `, and give them upgrade_url: Pro (${PRO_PRICE_LABEL}) includes it.` : "."}`, { ...common, upgrade: { ...pro, cancel: "any time" } });
  }

  /** Changes Camberstack applied to this account in the last `days`, oldest first: date (UTC) and the summary the user approved. */
  private appliedIn(customerId: string, days: number): Applied[] {
    const rows = this.deps.db.prepare(`SELECT applied_at, summary FROM proposals WHERE user_id = ? AND customer_id = ? AND status = 'applied'
        AND applied_at >= ? ORDER BY applied_at`).all(this.user.id, bareCid(customerId), now() - (days + 1) * 86400) as { applied_at: number; summary: string | null }[];
    return rows.map((r) => ({ date: new Date(r.applied_at * 1000).toISOString().slice(0, 10), summary: String(r.summary ?? "").slice(0, 300) }));
  }

  /**
   * accounts_health (health.ts): every client account the login reaches, checked at once. Takes no account for the plan (the
   * call logs no customer_id), so a Free agency sees which clients need attention before choosing one. Numbers show where
   * the plan covers the account: every account on Pro and above, the active one on Free and Plus (operator, 2026-11-29: option A);
   * the rest say what's wrong in words. The demo account, when the login has nothing else, is checked like a real one.
   */
  async accountsHealth() {
    const list = (await this.accounts()).filter((a) => !a.manager);
    const real = list.filter((a) => !isDemo(a.customerId));
    const all = real.length ? real : list.filter((a) => isDemo(a.customerId));
    const targets = all.slice(0, HEALTH_MAX);
    const today = new Date(now() * 1000).toISOString().slice(0, 10);
    const deadline = Date.now() + HEALTH_WAIT_MS;
    const results = new Map<string, Health | null | "late">();
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const a = targets[next++]!;
        if (Date.now() > deadline) { results.set(a.customerId, "late"); continue; }
        try {
          results.set(a.customerId, await checkHealth((q) => this.ads.search(a.customerId, q, a.loginCustomerId), today, a.currency));
        } catch { results.set(a.customerId, null); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(HEALTH_PARALLEL, targets.length) }, worker));

    const managers = new Set((await this.accounts()).filter((a) => a.manager).map((a) => a.customerId));
    const active = this.planState(managers).active;
    const allNumbers = this.planName === "pro" || this.planName === "agency" || this.planName === "agency75";
    const shows = (cid: string) => allNumbers || isDemo(cid) || active.includes(cid);
    const checked = targets.filter((a) => { const r = results.get(a.customerId); return r && r !== "late"; });
    const flagged = rank(checked.map((a) => {
      const h = results.get(a.customerId) as Health;
      return { a, h, flags: h.flags, cost: h.numbers.last_30_days.cost };
    }).filter((x) => x.flags.length));
    const hidden = flagged.filter((x) => !shows(x.a.customerId)).length;
    const row = ({ a, h }: { a: Account; h: Health }) => ({
      customer_id: a.customerId, name: a.name,
      attention: h.flags.map((f) => ({ flag: f, says: SAYS[f] })),
      ...(shows(a.customerId) ? { numbers: h.numbers } : { numbers: "not on this plan" }),
      ...(h.unchecked ? { not_checked: h.unchecked } : {}),
    });
    const fine = checked.filter((a) => !(results.get(a.customerId) as Health).flags.length);
    const missed = targets.filter((a) => { const r = results.get(a.customerId); return !r || r === "late"; });
    return {
      window: "the last 30 days to yesterday, against the 30 days before",
      ...(isDemo(all[0]?.customerId ?? "") ? demoNote(DEMO_CID) : {}),
      accounts_checked: checked.length,
      need_attention: flagged.map(row),
      ...(fine.length ? { nothing_flagged: fine.map((a) => ({ customer_id: a.customerId, name: a.name })) } : {}),
      ...(missed.length ? { not_checked: missed.map((a) => ({ customer_id: a.customerId, name: a.name,
        why: results.get(a.customerId) === "late" ? "ran out of time; ask again to check the rest" : "Google didn't answer" })) } : {}),
      ...(all.length > targets.length ? { more_accounts: `${all.length - targets.length} more client accounts weren't checked: this checks up to ${HEALTH_MAX}.` } : {}),
      ...(hidden ? { plan: this.healthPlanNote(hidden, active) } : {}),
      note: "Checking takes none of the plan's accounts. To dig into one, use account_overview, conversion_tracking or search_terms_report on it "
        + "(that counts as using it). Say what each flag means in plain words and lead with the most urgent; don't run the other tools on every account unasked.",
    };
  }

  /** Why some accounts show no numbers, and the plans that show them (none named on ChatGPT: plansPage). */
  private healthPlanNote(hidden: number, active: string[]) {
    const covers = active.length ? `this plan's active account (${active.join(", ")})` : "the account this plan's user chooses to work on";
    const why = `Numbers are shown for ${covers}; ${hidden} flagged account${hidden === 1 ? "" : "s"} show${hidden === 1 ? "s" : ""} what's wrong without the numbers.`;
    if (this.chatgpt) return { why, numbers_for_every_account: "need a different plan", plans_page: this.plansPage };
    const pro = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    const agency = this.deps.agencyAccounts ? this.deps.billingLink?.("agency", this.user.id) ?? null : null;
    return { why,
      numbers_for_every_account: `Pro (${PRO_PRICE_LABEL}) up to ${this.deps.proAccounts} accounts`
        + `${agency ? `, Agency (${AGENCY_PRICE_LABEL}) up to ${this.deps.agencyAccounts}` : ""}`
        + `${agency && this.deps.agency75Accounts ? `, Agency 75 (${AGENCY75_PRICE_LABEL}) up to ${this.deps.agency75Accounts}` : ""}: each shows every account's numbers here and opens that many to work on.`,
      upgrade_url: pro, ...(agency ? { agency_upgrade_url: agency } : {}),
      upgrade_url_expires: pro ? "7 days; personal to this user" : null };
  }

  /** performance_trend (trend.ts): a period against the one before, the movers, and what changed around each shift. */
  async trend(customerId: string, o: { campaign_id?: string; days: number }) {
    return this.readOn(customerId, (read, demo) => performanceTrend(read, o, { demo, applied: demo ? [] : this.appliedIn(customerId, 2 * o.days) }));
  }

  private freeIncluded(): string {
    return `${FREE_TOOLS} on 1 Google Ads account, with ${freeChanges()}; undo and history always work`;
  }

  /** With the change cap on: how many of Free's applied changes this window has used. Nothing otherwise. */
  private changeUsage(): { changes_applied?: number; changes_included?: number } {
    const cap = changeCap();
    return cap ? { changes_applied: this.changesApplied().length, changes_included: cap } : {};
  }

  /** What billing shows of the plan's use: Google Ads accounts, and Merchant Center accounts once there are any (a separate allowance of the same size). */
  private planUsage() {
    const team = this.team();
    const count = (pool: Pool) => {
      const all = this.accountsInUse(pool), own = team && this.ownAccounts(pool, team), named = own ? all.filter((c) => own.has(c)) : all;
      return { all, named, hidden: all.length - named.length };
    };
    const ads = count("ads"), mc = count("mc");
    return { accounts_in_use: ads.named, ...(ads.hidden ? { accounts_used_only_by_teammates: ads.hidden } : {}),
      accounts_included: this.accountLimit, window_days: ACCOUNT_WINDOW_DAYS,
      ...(mc.all.length ? { merchant_center_accounts_in_use: mc.named.map((c) => c.slice(3)),
        ...(mc.hidden ? { merchant_center_accounts_used_only_by_teammates: mc.hidden } : {}), merchant_center_accounts_included: this.accountLimit } : {}) };
  }

  /** What billing says about sharing the plan (teams.ts): on ChatGPT too, since it's what the plan already has, or an invitation waiting. */
  private teamInfo() {
    if (this.isPro && this.team()?.role === "member") return { team: { role: "member", note: "This plan is shared with the user, and its owner pays for it. They can leave it on their Camberstack account page." } };
    const s = seats(this.deps.db, this.user.id);
    if (s) return { team: { role: "owner", logins_included: s.included, logins_in_use: s.used, note: "The user can invite or remove teammates on their Camberstack account page." } };
    return invitesFor(this.deps.db, this.user.email).length
      ? { team_invitation: "Someone invited the user to share their Camberstack plan. To join, they sign in on the account page at camberstack.io/account." } : {};
  }

  plan() {
    if (this.chatgpt) {
      const usage = this.planUsage();
      return this.isPro ? { plan: this.planName, ...usage, ...this.dailyAdsUsage(), ...this.teamInfo(), plans_page: this.plansPage }
        : { plan: "free", ...usage, ...this.teamInfo(), ...this.dailyAdsUsage(), ...this.changeUsage(), included: this.freeIncluded(),
            note: changeCap() ? "More applied changes, or more accounts at a time, need a different plan." : "More accounts at a time need a different plan.", plans_page: this.plansPage };
    }
    const upgrade = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    const plusUrl = this.plusOffered && !this.isPro ? this.deps.billingLink?.("plus", this.user.id) ?? null : null;
    const agencyUrl = this.deps.agencyAccounts ? this.deps.billingLink?.("agency", this.user.id) ?? null : null;
    const agency = agencyUrl ? { agency: `up to ${accountsLabel(this.deps.agencyAccounts!)}, ${AGENCY_PRICE_LABEL}, cancel any time`, agency_upgrade_url: agencyUrl } : {};
    const agency75Url = this.deps.agency75Accounts ? this.deps.billingLink?.("agency75", this.user.id) ?? null : null;
    const agency75 = agency75Url ? { agency75: `up to ${accountsLabel(this.deps.agency75Accounts!)}, ${AGENCY75_PRICE_LABEL}, cancel any time`, agency75_upgrade_url: agency75Url } : {};
    const account_page = `${this.deps.baseUrl}/account`;
    const usage = this.planUsage();
    // A member has nothing to manage, buy or cancel here: the owner does.
    if (this.team()?.role === "member") return { plan: this.planName, account_page, ...usage, ...this.dailyAdsUsage(), ...this.teamInfo() };
    return this.isPro
      ? { plan: this.planName, account_page, ...usage, ...this.dailyAdsUsage(), ...this.teamInfo(),
          // Paid is plan = 'plus', 'pro' or 'agency' with a Stripe customer. Otherwise it's complimentary (PRO_EMAILS, or
          // grandfathered Plus with no subscription): nothing to manage or cancel.
          ...(isPaid(this.user.plan) && this.user.stripe_customer
            ? { manage_billing: this.deps.billingLink?.("billing", this.user.id) ?? null }
            : { complimentary: true, manage_billing: null }),
          // Plus → Pro, Pro → Agency and Agency → Agency 75 switch on the billing page (Stripe's portal), with the difference prorated.
          ...(this.planName === "pro" ? { ...agency, ...agency75 } : {}),
          ...(this.planName === "agency" ? agency75 : {}),
          ...(this.planName === "plus" && upgrade ? { pro: `${changeCap() ? "unlimited applied changes, on " : ""}up to ${accountsLabel(this.deps.proAccounts)}, ${PRO_PRICE_LABEL}, cancel any time`, pro_upgrade_url: upgrade } : {}) }
      : { plan: "free", account_page, ...usage, ...this.dailyAdsUsage(), ...this.changeUsage(),
          included: this.freeIncluded(), ...this.teamInfo(), teams: TEAM_NOTE,
          ...(plusUrl ? { plus: `unlimited applied changes and ${TREND_REPORT}, on 1 Google Ads account, ${PLUS_PRICE_LABEL}, cancel any time`, plus_upgrade_url: plusUrl } : {}),
          pro: `${changeCap() ? "unlimited applied changes and the trend report, on " : "the trend report, on "}up to ${accountsLabel(this.deps.proAccounts)}, ${PRO_PRICE_LABEL}, cancel any time`,
          upgrade_url: upgrade, ...agency, ...agency75,
          note: upgrade ? "upgrade_url is personal to this user and expires in 7 days." : "Upgrades are not open yet." };
  }

  // ---------------------------------------------------------------- read

  /** `fresh` skips the cache: list_accounts, and an account id the cached list doesn't have (it may be new). */
  async accounts(opts: { fresh?: boolean } = {}): Promise<Account[]> {
    const hit = accountsCache.get(this.user.id);
    if (!opts.fresh && hit && Date.now() - hit.at < ACCOUNTS_TTL_MS) {
      this.lastUnreadable = hit.unreadable;
      return hit.list;
    }
    const out = new Map<string, Account>();
    const unreadable: Unreadable[] = [];
    let roots: string[] = [];
    try {
      roots = await this.ads.listAccessibleCustomers();
    } catch (e) {
      // A login with no Google Ads at all (NOT_ADS_USER), or that didn't grant Google Ads, gets the demo account instead of a dead end.
      if (e instanceof NotConnectedError) throw e;
      unreadable.push({ customerId: "this Google login", error: (e as Error).message, ...(e instanceof NotGrantedError && e.link ? { grant_url: e.link } : {}),
        ...(isTransient(e) ? { transient: true } : {}) });
    }
    // All roots at once; merged below in Google's order, so the result is the same as reading them one by one.
    // Every level, not just direct clients: a manager under a manager has its own clients, which a level <= 1 read never
    // listed (2026-10-23). The root works as login-customer-id at any depth below it.
    const perRoot = await Promise.all(roots.map((root) => this.ads.search(root, `SELECT customer_client.id, customer_client.descriptive_name,
        customer_client.currency_code, customer_client.time_zone, customer_client.manager, customer_client.status
      FROM customer_client WHERE customer_client.status = 'ENABLED'`, root)
      .then((rows) => ({ rows }), (e: Error) => ({ error: e.message, transient: isTransient(e) }))));
    for (const [i, root] of roots.entries()) {
      const got = perRoot[i]!;
      if ("error" in got) {
        // One cancelled account shouldn't hide the rest, but the reason must never be swallowed:
        // an empty list that is really an API refusal reads as "you have no accounts".
        unreadable.push({ customerId: root, error: got.error, ...(got.transient ? { transient: true } : {}) });
        continue;
      }
      for (const r of got.rows) {
        const c = r.customerClient;
        const cid = String(c.id);
        const viaSelf = cid === root;
        if (out.has(cid) && !viaSelf) continue;
        out.set(cid, {
          customerId: cid,
          name: c.descriptiveName ?? "(unnamed)",
          currency: c.currencyCode ?? "",
          manager: !!c.manager,
          loginCustomerId: viaSelf ? null : root,
          ...(c.timeZone ? { timeZone: c.timeZone } : {}),
        });
      }
    }
    const list = [...out.values()].sort((a, b) => Number(a.manager) - Number(b.manager) || a.name.localeCompare(b.name));
    // A list missing accounts only because Google didn't answer is neither counted nor cached: the next call asks again.
    const partial = unreadable.some((u) => u.transient);
    // Only when something was readable or nothing failed: a refusal would otherwise overwrite a real count with 0.
    if (!partial && (out.size || !unreadable.length)) {
      const managers = list.filter((a) => a.manager).map((a) => a.customerId);
      this.deps.db.prepare("UPDATE users SET ads_accounts = ?, ads_managers = ?, ads_manager_ids = ?, ads_accounts_at = ?, ads_unreadable = NULL, ads_unreadable_at = NULL WHERE id = ?")
        .run(list.length - managers.length, managers.length, JSON.stringify(managers), now(), this.user.id);
    } else if (!partial && unreadable.length) {
      // Nothing readable and Google said why: keep the reason, so "no account recorded" can be told apart later
      // (no Google Ads at all, 2-Step Verification, not granted…) instead of being lost with the session.
      this.deps.db.prepare("UPDATE users SET ads_unreadable = ?, ads_unreadable_at = ? WHERE id = ?")
        .run(unreadableReason(unreadable), now(), this.user.id);
    }
    // Nothing readable (no Ads access, or blocked e.g. by 2-Step Verification): offer the demo account,
    // and keep the reason in lastUnreadable so list_accounts still says why the real ones are missing.
    if (!list.some((a) => !a.manager)) list.push(DEMO_ACCOUNT);
    // A first guess at their time zone, until they work on a specific account (account() below).
    const tz = list.find((a) => !a.manager && a.timeZone)?.timeZone;
    if (tz) this.deps.db.prepare("UPDATE users SET time_zone = ? WHERE id = ? AND time_zone IS NULL").run(tz, this.user.id);
    this.lastUnreadable = unreadable;
    if (!partial) accountsCache.set(this.user.id, { at: Date.now(), list, unreadable });
    return list;
  }

  /**
   * Whether each ad account spent anything in the last 30 days, so the user picks a live account rather than a dormant
   * one by name (on Free that pick holds for 30 days). Only when the user is listing or choosing accounts, one small
   * query per account (up to ACTIVITY_MAX), never more than ACTIVITY_WAIT_MS. An account Google doesn't answer for is
   * left out, never guessed. Nothing is stored (users.ads_active was last written 0.44.2; nothing read it after 2026-11-09).
   */
  async spendActivity(list: Account[]): Promise<Map<string, boolean>> {
    const ads = list.filter((a) => !a.manager && !isDemo(a.customerId)).slice(0, ACTIVITY_MAX);
    const key = (c: string) => `${this.user.id}|${c}`;
    const fresh = (c: string) => { const h = activityCache.get(key(c)); return h && Date.now() - h.at < ACTIVITY_TTL_MS ? h : undefined; };
    const checks = mapLimited(ads.filter((a) => !fresh(a.customerId)), (a) => this.ads.search(a.customerId,
      "SELECT metrics.cost_micros FROM customer WHERE segments.date DURING LAST_30_DAYS", a.loginCustomerId)
      .then((rows) => { activityCache.set(key(a.customerId), { at: Date.now(), spent: rows.some((r) => Number(r.metrics?.costMicros ?? 0) > 0) }); }, () => {}));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([checks, new Promise((r) => { timer = setTimeout(r, ACTIVITY_WAIT_MS); })]);
    clearTimeout(timer);
    const done = new Map<string, boolean>();
    for (const a of ads) { const h = fresh(a.customerId); if (h) done.set(a.customerId, h.spent); }
    return done;
  }

  /** `list` with spentLast30Days set where it's known. */
  async withActivity(list: Account[]): Promise<Account[]> {
    const spent = await this.spendActivity(list);
    return list.map((a) => (spent.has(a.customerId) ? { ...a, spentLast30Days: spent.get(a.customerId) } : a));
  }

  async account(customerId: string, o: { manager?: boolean } = {}): Promise<Account> {
    const cid = bareCid(customerId);
    if (cid === DEMO_CID) return DEMO_ACCOUNT;  // anyone can try the demo by its id
    const a = (await this.accounts()).find((x) => x.customerId === cid)
      ?? (await this.accounts({ fresh: true })).find((x) => x.customerId === cid);
    // "Call list_accounts" alone sent a model that had already called it back in a loop, and the user gave up (2026-10-27).
    if (!a) {
      // Google didn't answer part of the listing: the account may well be fine, so say retry, never "gone" or "another login".
      const down = this.lastUnreadable.find((u) => u.transient);
      if (down) throw new Error(`Couldn't check account ${customerId}: Google didn't answer when Camberstack listed this login's `
        + `accounts (${down.error.slice(0, 200)}). This is a temporary error, not a sign the account is gone or on another login: `
        + "try the same call again in a minute.");
      // A mistyped id (one digit off) read as "another login", and the model retried it 5 times (99222daa, 2026-11-09):
      // name the near match, so the next call uses the right id.
      const near = (await this.accounts()).filter((x) => !x.manager && !isDemo(x.customerId) && digitEdits(cid, x.customerId) <= 2);
      if (near.length) throw new Error(`Account ${customerId} isn't one that ${this.user.email} can open, but it is close to `
        + `${near.map((x) => `${x.name} (${x.customerId})`).join(", ")}, which it can: most likely a typo. `
        + `Use ${near.length === 1 ? "that id" : "the right one of those ids"} (ask the user if unsure), not ${customerId} again.`);
      // An account this login used to open, now closed or its access removed, read as "another login": the model kept
      // coming back to it from memory, days apart (99222daa, 7343518086, 2026-11-06..10). Say what happened to it.
      const others = (await this.accounts()).filter((x) => !x.manager && !isDemo(x.customerId));
      const useInstead = others.length ? ` Use ${others.map((x) => `${x.name} (${x.customerId})`).join(", ")} instead, or ask the user which account they mean.` : "";
      const why = this.lastUnreadable.find((u) => bareCid(u.customerId) === cid);
      // CUSTOMER_NOT_ENABLED is also what a brand-new account returns until its setup in Google Ads is finished. Calling
      // that "closed, don't call again" would tell a user to give up on a working account (operator's own, 2026-11-13).
      if (why && /CUSTOMER_NOT_ENABLED/.test(why.error)) throw new Error(`Account ${customerId} can't be read yet: Google says `
        + `${why.error.slice(0, 300)} A new account stays like this until its setup in Google Ads is finished (Google's setup `
        + "steps, such as billing, business details and the first campaign it asks for); after that it usually opens within "
        + "minutes, sometimes a few hours. A closed or cancelled account gives the same answer. Ask the user whether it is new: "
        + `if so, they finish setup in Google Ads and you try again after; if not, it is likely closed.${useInstead}`);
      // Any other reason Google named has its own next step (unreadable.ts): 2-Step Verification read as "closed" (#69617).
      const step = why && nextStep(why.error);
      if (why && step?.model) throw new Error(`Account ${customerId} can't be read: Google says ${why.error.slice(0, 300)} `
        + `${step.model}${useInstead}`);
      if (why) throw new Error(`Account ${customerId} can't be read: Google says ${why.error.slice(0, 300)} `
        + `It is most likely closed or cancelled; don't call it again unless the user reopens it.${useInstead}`);
      const used = this.deps.db.prepare("SELECT max(at) last FROM tool_calls WHERE user_id = ? AND customer_id = ? AND ok = 1")
        .get(this.user.id, cid) as { last: number | null };
      if (used.last) throw new Error(`Account ${customerId} worked for ${this.user.email} until `
        + `${new Date(used.last * 1000).toISOString().slice(0, 10)}, but Google no longer lists it for this login: it was closed, `
        + `cancelled, or this login's access to it was removed. Don't call it again unless the user says it is back.${useInstead}`);
      // A user-typed id usually belongs to another Google login, so say which login this is and how to get access.
      throw new Error(`Account ${customerId} isn't one that ${this.user.email}, the Google login connected to Camberstack, can open. `
        + `If the user gave this id, it most likely belongs to a different Google login: give ${this.user.email} access to it in Google Ads `
        + "(Admin, then Access and security), or disconnect and connect again with the Google login that has it. "
        + `list_accounts lists the accounts ${this.user.email} can open.`);
    }
    // A bare "pick a client" left a Codex model nowhere to go: it dropped keyword_ideas rather than guess an id
    // (39e41733, 2026-11-18). Name them, as the not-found cases above do. accounts() records each client's root manager,
    // so clients of a sub-manager fall back to every client this login can open.
    if (a.manager && !o.manager) {
      const all = (await this.accounts()).filter((x) => !x.manager && !isDemo(x.customerId));
      const under = all.filter((x) => x.loginCustomerId === cid);
      const pick = (under.length ? under : all).slice(0, 10);
      const names = pick.map((x) => `${x.name} (${x.customerId})`).join(", ");
      throw new Error(`${a.name} (${cid}) is a manager account, which holds no campaigns or keyword data of its own; call this again with a client account. `
        + (pick.length ? `${under.length ? "Clients under it" : "Client accounts this login can open"}: ${names}${(under.length || all.length) > pick.length ? ", …" : ""}. `
          + "Ask the user which one if it isn't clear from the conversation."
          // A login holding only managers had nowhere to go (#80583, #82387, 2026-12-10): say how to see why.
          : "This login can't open any enabled client account under it. To see its clients of every status (a cancelled or "
            + `suspended client doesn't open), and who has access, run_gaql on ${cid} FROM customer_client or customer_user_access works.`));
    }
    // The account they actually work on sets their time zone (lifecycle emails go out in their morning).
    if (a.timeZone) this.deps.db.prepare("UPDATE users SET time_zone = ? WHERE id = ? AND time_zone IS NOT ?").run(a.timeZone, this.user.id, a.timeZone);
    return a;
  }

  async overview(customerId: string, days: number) {
    const a = await this.account(customerId);
    const rows = await this.ads.search(a.customerId, `SELECT campaign.id, campaign.name, campaign.status,
        campaign.advertising_channel_type, campaign_budget.amount_micros, campaign.bidding_strategy_type,
        metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value
      FROM campaign WHERE ${dateRange(days)} AND campaign.status != 'REMOVED'`, a.loginCustomerId);
    const summed = aggregate(rows, (r) => String(r.campaign.id), (r) => ({
      campaign_id: String(r.campaign.id), name: r.campaign.name, status: r.campaign.status, type: r.campaign.advertisingChannelType,
      bidding: r.campaign.biddingStrategyType, daily_budget: micros(r.campaignBudget?.amountMicros),
      cost: 0, clicks: 0, impressions: 0, conversions: 0, conversion_value: 0,
    }), (e, r) => {
      e.impressions += Number(r.metrics?.impressions ?? 0);
      e.conversion_value += Number(r.metrics?.conversionsValue ?? 0);
    });
    const campaigns = summed.map((c) => ({
      ...c, cost: round(c.cost), conversions: round(c.conversions),
      cost_per_conversion: c.conversions > 0 ? round(c.cost / c.conversions) : null,
    })).sort((x, y) => y.cost - x.cost);
    const cost = campaigns.reduce((s, c) => s + c.cost, 0);
    const conv = campaigns.reduce((s, c) => s + c.conversions, 0);
    return {
      account: accountHead(a),
      ...demoNote(a.customerId),
      window: `last ${days} days`,
      totals: { cost: round(cost), conversions: round(conv), cost_per_conversion: conv > 0 ? round(cost / conv) : null },
      campaigns,
      ...(isDemo(a.customerId) ? {} : await this.attention(a)),
      ...(isDemo(a.customerId) ? {} : this.resultsNote([a.customerId], "account_overview")),
    };
  }

  /**
   * Local Services ads, read-only (Forum & Lex, 2026-11-17: "We're setting up LSA too"): the LOCAL_SERVICES campaigns' spend,
   * the leads counted by type, status, charge and credit, and the verification checks Google runs on the business. Never the
   * leads' contact details: a count answers the question, and the people who called don't belong in a chat transcript.
   */
  async localServices(customerId: string, days: number) {
    const a = await this.account(customerId);
    const read = (q: string) => this.ads.search(a.customerId, q, a.loginCustomerId);
    // The demo has no Local Services sample data: an empty answer, said as such.
    const soft = (q: string) => (isDemo(a.customerId) ? read(q).catch(() => []) : read(q));
    const from = new Date(now() * 1000 - days * 86400_000).toISOString().slice(0, 10);
    const [campaignRows, leadRows, checkRows] = await Promise.all([
      soft(`SELECT campaign.id, campaign.name, campaign.status, campaign_budget.amount_micros, metrics.cost_micros, metrics.impressions,
          metrics.clicks, metrics.conversions FROM campaign WHERE campaign.advertising_channel_type = 'LOCAL_SERVICES' AND ${dateRange(days)}`),
      soft(`SELECT local_services_lead.id, local_services_lead.lead_type, local_services_lead.lead_status, local_services_lead.category_id,
          local_services_lead.service_id, local_services_lead.lead_charged, local_services_lead.credit_details.credit_state,
          local_services_lead.creation_date_time FROM local_services_lead WHERE local_services_lead.creation_date_time >= '${from} 00:00:00'
          LIMIT 10000`),
      soft(`SELECT local_services_verification_artifact.artifact_type, local_services_verification_artifact.status,
          local_services_verification_artifact.creation_date_time FROM local_services_verification_artifact LIMIT 100`),
    ]);
    const campaigns = aggregate(campaignRows, (r) => String(r.campaign.id), (r) => ({
      campaign_id: String(r.campaign.id), name: r.campaign.name, status: r.campaign.status, daily_budget: micros(r.campaignBudget?.amountMicros),
      cost: 0, clicks: 0, impressions: 0, conversions: 0,
    }), (e, r) => { e.impressions += Number(r.metrics?.impressions ?? 0); }).map((c) => ({ ...c, cost: round(c.cost), conversions: round(c.conversions) }));
    const tally = (pick: (l: any) => unknown) => {
      const m: Record<string, number> = {};
      for (const r of leadRows) { const k = String(pick(r.localServicesLead ?? {}) ?? "unknown").toLowerCase(); m[k] = (m[k] ?? 0) + 1; }
      return m;
    };
    const leads = leadRows.length ? {
      total: leadRows.length,
      charged: leadRows.filter((r) => r.localServicesLead?.leadCharged).length,
      by_type: tally((l) => l.leadType), by_status: tally((l) => l.leadStatus), by_category: tally((l) => l.categoryId),
      by_service: tally((l) => l.serviceId), credits: tally((l) => l.creditDetails?.creditState ?? "none"),
      cost_per_charged_lead: (() => {
        const n = leadRows.filter((r) => r.localServicesLead?.leadCharged).length, cost = campaigns.reduce((t, c) => t + c.cost, 0);
        return n ? round(cost / n) : null;
      })(),
    } : { total: 0 };
    const verification = checkRows.map((r) => ({ type: r.localServicesVerificationArtifact?.artifactType,
      status: r.localServicesVerificationArtifact?.status, created: String(r.localServicesVerificationArtifact?.creationDateTime ?? "").slice(0, 10) }));
    return {
      account: accountHead(a),
      ...demoNote(a.customerId),
      window: `last ${days} days`,
      ...(campaigns.length || leadRows.length || verification.length ? { campaigns, leads, ...(verification.length ? { verification } : {}) }
        : { none: "No Local Services campaign, lead or verification in this account. Local Services ads are set up in Google Ads "
          + "(Local Services campaigns); once one exists, its spend, leads and verification show here." }),
      note: "Read-only: Camberstack can't change Local Services ads yet. Profile, service areas, job types, budget and lead disputes "
        + "are managed in Google Ads' Local Services settings. Lead contact details are left out on purpose.",
    };
  }

  /** The read tools in reads.ts (0.45.0): the account's head and the demo note around what each returns. */
  async readOn<T extends object>(customerId: string, fn: (read: (q: string) => Promise<any[]>, demo: boolean) => Promise<T>) {
    const a = await this.account(customerId);
    const out = await fn((q) => this.ads.search(a.customerId, q, a.loginCustomerId), isDemo(a.customerId));
    return { account: accountHead(a), ...demoNote(a.customerId), ...out };
  }

  /** Results ready on these accounts that nothing has pointed out yet (result-notes.ts), once. Never breaks the tool it rides on. */
  resultsNote(customerIds: string[], via: NoteVia) {
    try { return takeNote(this.deps.db, this.user.id, customerIds, via); } catch (e) { reportError(e, `${via} note`); return {}; }
  }

  /**
   * What needs a look, read whatever the question was: models only found these if they knew the query. Each read is
   * optional, so a failed one drops its line and never the overview; an empty result adds nothing to the response.
   */
  private async attention(a: Account) {
    const read = (query: string) => this.ads.search(a.customerId, query, a.loginCustomerId);
    const today = new Date(now() * 1000).toISOString().slice(0, 10);
    const [adRows, recRows, actionRows, pageRows, liveAds, keywords, counts, calls, campaignChanges] = await Promise.all([
      read(`SELECT ad_group_ad.ad.id, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.policy_topic_entries, ad_group.name, campaign.name
        FROM ad_group_ad WHERE ad_group_ad.status = 'ENABLED' AND ad_group_ad.policy_summary.approval_status IN ('DISAPPROVED', 'APPROVED_LIMITED')
        AND campaign.status != 'REMOVED'`).catch(() => []),
      read(`SELECT recommendation.type FROM recommendation WHERE recommendation.dismissed = FALSE`).catch(() => []),
      read(CONVERSION_ACTIONS_QUERY).catch(() => []),
      read(`SELECT metrics.optimization_score_url FROM customer`).catch(() => []),
      // The ready-made checks (checks.ts): each read optional like the rest.
      read(LIVE_ADS_QUERY).catch(() => []),
      read(KEYWORD_URLS_QUERY).catch(() => []),
      read(conversionCountsQuery(addDays(today, -90), today)).catch(() => []),
      read(callsQuery(addDays(today, -30))).catch(() => []),
      read(campaignChangesQuery(addDays(today, -29), addDays(today, 1))).catch(() => []),
    ]);
    const ads = adRows.filter((r) => r.adGroupAd?.policySummary), recs = recRows.filter((r) => r.recommendation?.type);
    const actions = actionRows.filter((r) => r.conversionAction?.name);
    const policy = ads.slice(0, ATTENTION_ADS).map((r) => ({
      ad_id: String(r.adGroupAd.ad?.id), status: r.adGroupAd.policySummary.approvalStatus, ad_group: r.adGroup?.name, campaign: r.campaign?.name,
      reasons: (r.adGroupAd.policySummary.policyTopicEntries ?? []).map((t: { topic?: string }) => t.topic).filter(Boolean),
    }));
    const recommendations: Record<string, number> = {};
    for (const r of recs) recommendations[r.recommendation.type] = (recommendations[r.recommendation.type] ?? 0) + 1;
    const stopped = stoppedConversions(actions, counts, today);
    // Google leaves the date out for an action that has never had a conversion. One that stopped is named there, not twice.
    const cutoff = new Date(now() * 1000 - ATTENTION_CONVERSION_DAYS * 86400_000).toISOString().slice(0, 10);
    const quiet = actions.filter((r) => r.conversionAction.primaryForGoal && !(r.metrics?.conversionLastConversionDate >= cutoff)
        && !stopped.names.has(r.conversionAction.name))
      .map((r) => ({ name: r.conversionAction.name, last_conversion: r.metrics?.conversionLastConversionDate ?? "never" }));
    const attention = {
      ...(policy.length ? { ads_with_policy_problems: policy, ...(ads.length > policy.length ? { more_ads_with_policy_problems: ads.length - policy.length } : {}) } : {}),
      ...(recs.length ? { google_recommendations: recommendations } : {}),
      // Google's link carries placeholders for its own tracking; the page opens without them.
      ...(recs.length && pageRows[0]?.metrics?.optimizationScoreUrl ? { recommendations_page: String(pageRows[0].metrics.optimizationScoreUrl).replace(/&?[a-z]*=?%[A-Z_]+%/g, "") } : {}),
      ...stopped.out,
      // A note naming the next step, as conversions_stopped has (2026-12-17): without one, 42% of flagged accounts reached
      // conversion_tracking within the hour and most went back to reports (scripts/pain-points/README.md).
      ...(quiet.length ? { primary_conversions_quiet_for_30_days: { actions: quiet,
        note: `Bidding optimizes for these, and none recorded a conversion in ${ATTENTION_CONVERSION_DAYS} days. Before changing bids or budgets, `
          + `call conversion_tracking with days ${ATTENTION_CONVERSION_DAYS}: its fix gives the steps for each action, naming the change to propose `
          + `(repair the tag, form or import, or stop bidding on an action the business no longer uses).` } } : {}),
      ...shortCalls(actions, calls),
      ...keywordUrlOverrides(keywords, liveAds),
      ...bidStrategyChanges(campaignChanges),
      ...adWording(a.name, liveAds),
    };
    return Object.keys(attention).length ? { attention } : {};
  }

  async runQuery(customerId: string, query: string) {
    if (!/^\s*select\b/i.test(query)) throw new Error(`Only SELECT (read-only GAQL) queries are allowed. Use ${this.tool("propose_changes")} to change anything.`);
    const lookup = fieldQuery(query);
    if (lookup !== null) return this.fieldLookup(lookup);
    // A manager holds no campaigns, so the account check refuses it, but these resources are a manager's own: its clients,
    // links and who has access. Refusing them left logins holding only managers with no answer (#80583, #82387, 2026-12-10).
    const from = /\bFROM\s+([a-z_]+)/i.exec(query.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''"))?.[1]?.toLowerCase();
    const a = await this.account(customerId, { manager: !!from && MANAGER_RESOURCES.has(from) });
    const { query: current, renamed } = renameFields(query);
    const { query: expanded, rewrote } = expandDuring(current);
    // Every query gets a LIMIT (security review, 2026-11-13): without one a wide read (geo_target_constant is ~200k rows) was
    // buffered whole before the 500-row cap below, and a few in parallel could exhaust the memory every user on the color shares.
    let q = capLimit(expanded);
    // Google refuses any LIMIT with some segments (segments.search_term / search_subcategory FROM campaign_search_term_insight),
    // so a LIMIT we added, not the model, is dropped once and the query rerun; MAX_ADS_BODY_BYTES still bounds the read.
    // Since 0.35.6 these failed on a LIMIT the query never had, and the model looped on them (prod #24885–96, 2026-11-15).
    let ourLimit = !hasLimit(expanded);
    // Models filter or sort on a field they didn't select despite the rule in run_gaql's description. Google names the
    // field, so select it and rerun rather than spend the model's turn on the retry.
    const added: string[] = [];
    let rows: any[];
    for (;;) {
      try {
        rows = await this.ads.search(a.customerId, q, a.loginCustomerId);
        break;
      } catch (e) {
        if (ourLimit && e instanceof AdsApiError && e.body.includes("LIMIT_NOT_ALLOWED_WITH_SEGMENTS")) {
          ourLimit = false;
          q = dropLimit(q);
          continue;
        }
        const missing = e instanceof AdsApiError ? missingSelectFields(e.body).filter((f) => !added.includes(f)) : [];
        if (!missing.length || added.length >= 5) {
          // Google's own message is often vague ("Unrecognized field"); add what its field catalog says, by name.
          const found = e instanceof AdsApiError ? await this.gaqlCheck(q) : [];
          if (found.length) (e as Error).message += `\nGoogle's field catalog: ${found.join(" ")}`;
          throw e;
        }
        added.push(...missing);
        q = q.replace(/^\s*select\s+/i, `SELECT ${missing.join(", ")}, `);
      }
    }
    // A finding on a query Google ran is a bug in the check, not in the query: report it, never show it. To Bugsink as well
    // as the log, which every deploy replaces: none had survived to say whether the check was ever wrong (2026-10-22).
    // The shape, not the query: the event leaves the box, and the query carries the user's values.
    void this.gaqlCheck(q).then((found) => {
      if (!found.length) return;
      const msg = `gaql check false positive: ${found.join(" ")} | ${queryShape(q).slice(0, 300)}`;
      console.error(msg);
      reportBug(msg, "run_gaql");
    });
    return { ...demoNote(a.customerId), ...(rewrote.length ? { rewritten: `Google only accepts LAST_7/14/30_DAYS, so ran ${rewrote.join(", ")} (dates in UTC)` } : {}),
      ...(renamed.length ? { renamed: `These fields were renamed in the API, so ran ${renamed.join(", ")} (a date and time, e.g. 2026-01-31 23:59:59)` } : {}),
      ...(added.length ? { added_to_select: `Google requires fields used in WHERE or ORDER BY to be selected too, so added ${added.join(", ")} to SELECT` } : {}),
      rows: rows.slice(0, 500), truncated: rows.length > 500, total_rows: rows.length,
      ...(rows.length >= MAX_QUERY_ROWS ? { total_rows_note: `at least ${MAX_QUERY_ROWS}: Camberstack reads at most ${MAX_QUERY_ROWS} rows of one query, `
        + "so there may be more. Aggregate or filter to count them." } : {}) };
  }

  /**
   * run_gaql's field lookup: the query goes to Google's field catalog as written (its own filters, LIKE included), not
   * to an account, so it needs none and counts toward no plan (tools.ts skips the gate for it).
   */
  private async fieldLookup(query: string) {
    let rows: any[];
    try {
      rows = await this.ads.searchFields(query);
    } catch (e) {
      // A rejected lookup (400) would draw run_gaql's account-query fixes (UNRECOGNIZED_FIELD…), which don't apply: swap them
      // for the lookup's own, and say how to read an account, since a query that forgot its FROM lands here too.
      if (e instanceof AdsApiError && e.status === 400) (e as Error).message = (e as Error).message.replace(/ → .*?(?=; [A-Z_]{3,} |\n|$)/g, "")
        + `\nA query with no FROM is a field lookup, which selects from: ${FIELD_COLUMNS}. `
        + "E.g. SELECT name, category, selectable WHERE name LIKE '%search_term%', or SELECT attribute_resources, metrics, segments WHERE name = 'campaign'. "
        + "Lookups have no OR: run one LIKE per lookup. "
        + "To read the account instead, add FROM and a resource (FROM campaign).";
      throw e;
    }
    // A field's selectable_with can run to hundreds of names; WHERE filters rows, not a row's lists, so cap only well past the
    // longest a resource needs (campaign: ~200 metrics, 2026-10-16).
    const LIST = 500;
    const out = rows.slice(0, 500).map(({ resourceName: _, ...r }) => Object.fromEntries(Object.entries(r).map(([k, v]) =>
      [k, Array.isArray(v) && v.length > LIST ? [...v.slice(0, LIST), `… ${v.length - LIST} more not shown`] : v])));
    return { field_lookup: "Google's field catalog (no account involved)", rows: out, truncated: rows.length > 500, total_rows: rows.length };
  }

  /** What Google's field catalog finds wrong with a query; empty when nothing, or when the catalog can't be had. */
  private async gaqlCheck(query: string): Promise<string[]> {
    const cat = await this.fieldCatalog();
    return cat ? checkGaql(query, cat) : [];
  }

  private fieldCatalog() {
    return catalog(async () => {
      const rows = await this.ads.searchFields(CATALOG_QUERY);
      // Dev only: the replay (scripts/gaql-reliability) needs the whole catalog, and it's public schema, no account data.
      if (process.env.GAQL_CATALOG_SNAPSHOT) writeFileSync(process.env.GAQL_CATALOG_SNAPSHOT, JSON.stringify(rows));
      return rows;
    });
  }


  /** Keyword Planner ideas from seed keywords and/or a URL, biggest first, flagged where the account already has them. */
  async keywordIdeas(customerId: string, o: KeywordPlanOpts & { keywords?: string[]; url?: string; site?: string; min_searches: number; limit: number }) {
    const a = await this.account(customerId);
    const keywords = [...new Set((o.keywords ?? []).map((k) => k.trim()).filter(Boolean))];
    // Google's seed is one of: keywords, a page, both, or a whole site (site_seed: every page Google knows on the domain).
    const site = o.site?.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (site && (keywords.length || o.url)) throw new Error("site can't be combined with keywords or url: Keyword Planner takes a whole site on its own. Use url for one page with keywords.");
    if (!keywords.length && !o.url && !site) throw new Error("Give at least one seed keyword, a URL or a site.");
    const seed = site ? { siteSeed: { site } } : keywords.length && o.url ? { keywordAndUrlSeed: { keywords, url: o.url } }
      : keywords.length ? { keywordSeed: { keywords } } : { urlSeed: { url: o.url } };
    const t = await this.planTarget(a, o);
    const [res, have, target] = await Promise.all([
      this.keywordPlan(a, "generateKeywordIdeas", t, { includeAdultKeywords: false, ...seed, ...historyRange(o.months) }),
      this.keywordsInAccount(a),
      this.describePlanTarget(a, t),
    ]);
    // Google sends each idea's monthly searches too; the trend used to be dropped, so AIs re-asked keyword_metrics for it.
    const ideas = (res.results ?? [])
      .map((r) => ({ ...keywordRow(r.text, r.keywordIdeaMetrics, have), monthly: monthly(r.keywordIdeaMetrics?.monthlySearchVolumes) }))
      .filter((k) => k.avg_monthly_searches !== null && k.avg_monthly_searches >= o.min_searches)
      .sort((x, y) => y.avg_monthly_searches! - x.avg_monthly_searches!);
    const head = {
      account: accountHead(a),
      ...demoNote(a.customerId),
      target,
    };
    const shown = ideas.slice(0, o.limit);
    if (shown.length > COMPACT_OVER) return { ...head, ...compactRows(shown), total_ideas: ideas.length };
    return { ...head, ideas: shown, total_ideas: ideas.length };
  }

  /** Keyword Planner volume, competition and bids for an exact list, with the last 12 months of searches. */
  async keywordMetrics(customerId: string, o: KeywordPlanOpts & { keywords: string[]; by_location?: boolean }) {
    const a = await this.account(customerId);
    const keywords = [...new Set(o.keywords.map((k) => k.trim()).filter(Boolean))];
    if (o.by_location && keywords.length > COMPACT_OVER) throw new Error(`by_location takes up to ${COMPACT_OVER} keywords; split the list, or leave by_location out.`);
    const t = await this.planTarget(a, o);
    const [res, have, target] = await Promise.all([
      this.keywordPlan(a, "generateKeywordHistoricalMetrics", t, { includeAdultKeywords: false, keywords, ...historyRange(o.months) }),
      this.keywordsInAccount(a),
      this.describePlanTarget(a, t),
    ]);
    // Several locations count as one market; by_location also asks each one alone, after the total, one at a time.
    const split = o.by_location && t.location_ids.length > 1
      ? await this.splitByLocation(a, t, keywords, o.months, new Map(t.location_ids.map((id, i) => [id, (target.locations as { name: string }[])[i]?.name ?? id])))
      : null;
    const results: any[] = res.results ?? [];
    const variants = closeVariantGroups(results);
    const rows = results.filter((r) => r.keywordMetrics).map((r) => ({
      ...keywordRow(r.text, r.keywordMetrics, have),
      ...(variants.get(r) ? { close_variants: variants.get(r) } : {}),
      monthly: monthly(r.keywordMetrics?.monthlySearchVolumes),
      ...(split ? { by_location: split.per.get(String(r.text).toLowerCase()) ?? {} } : {}),
    }));
    // Keywords with no row of their own: no data, unless a row counted them as its close variant.
    const covered = new Set(rows.flatMap((r) => [r.keyword, ...(r.close_variants ?? [])].map((k: string) => k.toLowerCase())));
    const head = {
      account: accountHead(a),
      ...demoNote(a.customerId),
      target,
      ...(split?.note ? { by_location_note: split.note } : {}),
    };
    const noData = keywords.filter((k) => !covered.has(k.toLowerCase()));
    if (rows.length <= COMPACT_OVER) return { ...head, keywords: rows, no_data: noData };
    return { ...head, ...compactRows(rows), no_data: noData };
  }

  /**
   * Keyword Planner, naming the bad location when Google refuses one. Google's INVALID_VALUE on geo_target_constants doesn't
   * say which of several ids it means, and models passing a batch retried blind (prod 2026-11-04, #12283 and #12287, the
   * second ending the session). Only on that error: look the ids up, and say which ones Google doesn't know.
   */
  private async keywordPlan(a: Account, method: "generateKeywordIdeas" | "generateKeywordHistoricalMetrics", t: PlanTarget, req: object) {
    try {
      return await this.ads.keywordPlan(a.customerId, method, { ...plannerTarget(t), ...req }, a.loginCustomerId);
    } catch (e) {
      if (e instanceof AdsApiError && e.status === 400 && e.message.includes("(field geo_target_constants)")) {
        const fix = await this.badLocations(a, t.location_ids).catch(() => null);
        if (fix) (e as Error).message = e.message.replace(/→ a location ID isn't a valid geo target\..*?(?=; [A-Z_]{3,} |\n|$)/, `→ ${fix}`);
      }
      throw e;
    }
  }

  /**
   * Each location of the target on its own: one historical-metrics call per location, in turn, since Keyword Planner
   * rate-limits bursts (prod 429s). A 429 midway keeps the locations already counted and names the rest.
   */
  private async splitByLocation(a: Account, t: PlanTarget, keywords: string[], months: number | undefined, names: Map<string, string>) {
    type Cell = { searches: number | null; competition_index: number | null; bid_low: number | null; bid_high: number | null };
    const per = new Map<string, Record<string, Cell>>();
    for (const [i, id] of t.location_ids.entries()) {
      const name = names.get(id) ?? id;
      let res: { results?: any[] };
      try {
        res = await this.keywordPlan(a, "generateKeywordHistoricalMetrics", { ...t, location_ids: [id] }, { includeAdultKeywords: false, keywords, ...historyRange(months) });
      } catch (e) {
        if (!(e instanceof AdsApiError && e.status === 429)) throw e;
        const left = t.location_ids.slice(i).map((x) => names.get(x) ?? x);
        return { per, note: `Google's Keyword Planner rate limit stopped the split; not counted on their own: ${left.join("; ")}. Ask again in a minute with just those locations.` };
      }
      for (const r of res.results ?? []) {
        const row = keywordRow(r.text, r.keywordMetrics, new Map());
        const cell = { searches: row.avg_monthly_searches, competition_index: row.competition_index, bid_low: row.top_of_page_bid.low, bid_high: row.top_of_page_bid.high };
        // Google may name a keyword by a different close variant in each market: file it under all of them.
        for (const k of [r.text, ...(r.closeVariants ?? [])]) {
          const key = String(k).toLowerCase();
          if (!per.has(key)) per.set(key, {});
          per.get(key)![name] = cell;
        }
      }
    }
    return { per, note: null };
  }

  /**
   * The market a Keyword Planner call counts (keyword-target.ts): what the caller named, resolved to ids, else the
   * locations the account's campaigns target. A failed criteria read fails the call rather than quietly counting the default.
   */
  private async planTarget(a: Account, o: KeywordPlanOpts): Promise<PlanTarget> {
    const q: Search = (query) => this.ads.search(a.customerId, query, a.loginCustomerId);
    const named = !!o.location_ids?.length;
    const location_notes: string[] = [];
    const [location_ids, language_id, market] = await Promise.all([
      named ? resolveLocations(o.location_ids!, q, (names) => this.ads.suggestGeoTargets(names, a.customerId), location_notes) : undefined,
      o.language_id ? resolveLanguage(o.language_id, q) : undefined,
      named ? null : q(CRITERIA_QUERY).then(campaignMarket),
    ]);
    const t = chooseTarget({ location_ids, language_id }, market);
    return location_notes.length ? { ...t, location_notes } : t;
  }

  /** The result's `target`: the market with names. A failed name lookup leaves the ids; it never fails the call. */
  private async describePlanTarget(a: Account, t: PlanTarget) {
    const q: Search = (query) => this.ads.search(a.customerId, query, a.loginCustomerId);
    const [geo, lang] = await Promise.all([
      !t.location_ids.length ? new Map<string, string>() : q(`SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.status FROM geo_target_constant WHERE geo_target_constant.id IN (${t.location_ids.join(", ")})`)
        .then((rows) => new Map(rows.map((r: any) => [String(r.geoTargetConstant?.id), String(r.geoTargetConstant?.canonicalName)])))
        .catch(() => new Map<string, string>()),
      t.language_id ? q(`SELECT language_constant.id, language_constant.name FROM language_constant WHERE language_constant.id = ${t.language_id}`)
        .then((rows) => (rows[0]?.languageConstant?.name as string | undefined) ?? null).catch(() => null) : null,
    ]);
    return describeTarget(t, geo, lang);
  }

  /** Which of `ids` aren't enabled geo targets, as the message's fix; null when the lookup can't tell. */
  private async badLocations(a: Account, ids: string[]): Promise<string | null> {
    const want = [...new Set(ids)];
    const rows = await this.ads.search(a.customerId, `SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.status
      FROM geo_target_constant WHERE geo_target_constant.id IN (${want.join(", ")})`, a.loginCustomerId);
    const found = new Map(rows.map((r: any) => [String(r.geoTargetConstant?.id), r.geoTargetConstant]));
    const bad = want.filter((id) => !found.has(id) || found.get(id).status !== "ENABLED")
      .map((id) => found.has(id) ? `${id} (${found.get(id).canonicalName}, ${found.get(id).status})` : `${id} (no such location)`);
    if (!bad.length) return null;
    const good = want.filter((id) => found.get(id)?.status === "ENABLED").map((id) => `${id} ${found.get(id).canonicalName}`);
    return `not a usable geo target: ${bad.join(", ")}.${good.length ? ` These are fine: ${good.join("; ")}.` : ""} `
      + "Drop it, or look up the right id with run_gaql: SELECT geo_target_constant.id, geo_target_constant.canonical_name "
      + "FROM geo_target_constant WHERE geo_target_constant.name = 'Bangkok'";
  }

  /** Lowercased keyword text → "keyword" or "negative", across the whole account. */
  private async keywordsInAccount(a: Account): Promise<Map<string, "keyword" | "negative">> {
    const [kw, neg] = await Promise.all([
      this.ads.search(a.customerId, `SELECT ad_group_criterion.keyword.text, ad_group_criterion.negative
        FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED'`, a.loginCustomerId),
      this.ads.search(a.customerId, `SELECT campaign_criterion.keyword.text
        FROM campaign_criterion WHERE campaign_criterion.type = 'KEYWORD' AND campaign_criterion.negative = true`, a.loginCustomerId),
    ]);
    const m = new Map<string, "keyword" | "negative">();
    for (const r of kw) {
      const t = r.adGroupCriterion?.keyword?.text?.toLowerCase();
      if (t) m.set(t, r.adGroupCriterion.negative ? "negative" : "keyword");
    }
    for (const r of neg) {
      const t = r.campaignCriterion?.keyword?.text?.toLowerCase();
      if (t && !m.has(t)) m.set(t, "negative");
    }
    return m;
  }

  // ---------------------------------------------------------------- Search Console (reads; its changes are proposals)

  /** The demo note, or which property answered when the one asked for wasn't this login's (sc-property.ts). */
  private scNote(site: string) {
    return { ...siteNote(site), ...resolutionNote(site, this.sc.resolution(site)) };
  }

  /** Search Console properties this login can read; the demo site only when there are none. */
  async searchConsoleSites() {
    let sites: { siteUrl: string; permissionLevel: string }[];
    try {
      sites = (await this.sc.sites()).filter((x) => x.permissionLevel !== "siteUnverifiedUser");
    } catch (e) {
      if (!(e instanceof NotGrantedError)) throw e;
      return { sites: [{ site_url: DEMO_SITE, permission: "demo" }], not_granted: e.message, ...(e.link ? { grant_url: e.link } : {}),
        note: "Only the demo site is available until the user adds Search Console. Say so plainly and give them grant_url." };
    }
    if (sites.length) return { sites: sites.map((x) => ({ site_url: x.siteUrl, permission: x.permissionLevel })) };
    return { sites: [{ site_url: DEMO_SITE, permission: "demo" }],
      note: "This Google login has no verified Search Console property, so the demo site (sample data) is offered. Tell the user it is a demo." };
  }

  /**
   * Site-wide totals for the window and for the same number of days before it. With no dimension Google returns the
   * site's true totals, including the rare queries it leaves out of per-query rows.
   */
  async searchConsoleSummary(site: string, o: ScWindowOpts) {
    const cur = scWindow(o);
    const prev = priorWindow(cur);
    const [now_, before] = await Promise.all([this.scTotals(site, cur, o.fresh), this.scTotals(site, prev, o.fresh)]);
    return {
      site, ...this.scNote(site),
      current: { window: cur, ...now_ }, previous: { window: prev, ...before },
      change: {
        clicks_pct: pct(now_.clicks, before.clicks), impressions_pct: pct(now_.impressions, before.impressions),
        ctr_points: round(now_.ctr_pct - before.ctr_pct),
        position: now_.position != null && before.position != null ? round1(now_.position - before.position) : null,
      },
      note: "A lower position is better: a negative position change means the site moved up."
        + (o.fresh ? " " + FRESH_NOTE : ""),
    };
  }

  /** Undimensioned site totals: the only figure that includes the rare queries Google withholds from per-query rows. */
  private async scTotals(site: string, w: { start: string; end: string }, fresh?: boolean) {
    const [r] = await this.sc.searchAnalytics(site, { startDate: w.start, endDate: w.end, dimensions: [], rowLimit: 1, ...dataState(fresh) });
    return r ? organicMetrics(r) : { clicks: 0, impressions: 0, ctr_pct: 0, position: null };
  }

  /** Every row for one dimension, paging past Google's 25,000-row cap (up to SC_MAX_ROWS) so "lost" means lost, not truncated. */
  private async scAllRows(site: string, req: Omit<SearchAnalyticsRequest, "rowLimit" | "startRow">) {
    const out: SearchAnalyticsRow[] = [];
    for (let startRow = 0; startRow < SC_MAX_ROWS; startRow += 25_000) {
      const rows = await this.sc.searchAnalytics(site, { ...req, rowLimit: 25_000, startRow });
      out.push(...rows);
      if (rows.length < 25_000) return { rows: out, truncated: false };
    }
    return { rows: out, truncated: true };
  }

  /** Search performance (clicks, impressions, CTR, position) grouped by the given dimensions, most clicks first. */
  async searchConsolePerformance(site: string, o: ScWindowOpts & ScFilterOpts & { dimensions: string[]; limit: number }) {
    const w = scWindow(o);
    const rows = await this.sc.searchAnalytics(site, { startDate: w.start, endDate: w.end, dimensions: o.dimensions, rowLimit: o.limit,
      ...dataState(o.fresh), ...filterGroups(o) });
    return {
      site, ...this.scNote(site), window: w,
      rows: rows.map((r) => ({ ...Object.fromEntries(o.dimensions.map((d, i) => [d, r.keys[i]])), ...organicMetrics(r) })),
      note: "Search Console leaves out rare queries for privacy, so query rows don't add up to the site's total clicks."
        + (o.fresh ? " " + FRESH_NOTE : ""),
    };
  }

  /**
   * Two adjacent equal windows, compared query by query and page by page: what is rising, falling, new and gone,
   * and rising searches the site is sliding down on. Totals come from undimensioned requests, not row sums.
   */
  async searchConsoleTrend(site: string, o: ScWindowOpts & { exclude_query_regex?: string; min_impressions: number; limit: number }) {
    const cur = scWindow(o);
    const prev = priorWindow(cur);
    const exclude = filterGroups({ exclude_query_regex: o.exclude_query_regex });
    const pull = (w: { start: string; end: string }, dim: string) =>
      this.scAllRows(site, { startDate: w.start, endDate: w.end, dimensions: [dim], ...dataState(o.fresh), ...(dim === "query" ? exclude : {}) });
    const [qCur, qPrev, pCur, pPrev, tCur, tPrev] = await Promise.all([
      pull(cur, "query"), pull(prev, "query"), pull(cur, "page"), pull(prev, "page"),
      this.scTotals(site, cur, o.fresh), this.scTotals(site, prev, o.fresh),
    ]);
    const queries = diffWindows(qCur.rows, qPrev.rows, o.min_impressions);
    const pages = diffWindows(pCur.rows, pPrev.rows, o.min_impressions);
    const moving = queries.filter((r) => !r.state);
    const up = (a: TrendRow, b: TrendRow) => b.impressions_change - a.impressions_change;
    const down = (a: TrendRow, b: TrendRow) => a.impressions_change - b.impressions_change;
    return {
      site, ...this.scNote(site), current_window: cur, prior_window: prev,
      totals: { current: tCur, prior: tPrev, impressions_pct: pct(tCur.impressions, tPrev.impressions), clicks_pct: pct(tCur.clicks, tPrev.clicks) },
      counts: { queries_current: qCur.rows.length, queries_prior: qPrev.rows.length, compared: queries.length,
        new: queries.filter((r) => r.state === "new").length, lost: queries.filter((r) => r.state === "lost").length },
      ...(qCur.truncated || qPrev.truncated ? { truncated: `More than ${SC_MAX_ROWS} queries in a window; the rest weren't compared.` } : {}),
      rising_queries: moving.filter((r) => r.impressions_change > 0).sort(up).slice(0, o.limit),
      falling_queries: moving.filter((r) => r.impressions_change < 0).sort(down).slice(0, o.limit),
      new_queries: queries.filter((r) => r.state === "new").sort(up).slice(0, o.limit),
      lost_queries: queries.filter((r) => r.state === "lost").sort(down).slice(0, o.limit),
      losing_ground: moving.filter((r) => r.impressions_change > 0 && (r.position_change ?? 0) > 0.5).sort(up).slice(0, o.limit),
      rising_pages: pages.filter((r) => r.impressions_change > 0).sort(up).slice(0, o.limit),
      falling_pages: pages.filter((r) => r.impressions_change < 0).sort(down).slice(0, o.limit),
      how_to_read: `Rows need at least ${o.min_impressions} impressions in one of the windows. A negative position_change means the site moved up. `
        + "losing_ground: searches growing while the site's position gets worse. Adjacent windows mix trend with seasonality, so check "
        + "anything seasonal against the same dates a year earlier. A page that falls while a near-identical URL (trailing slash, www, "
        + "http) rises is Google consolidating duplicates, not lost demand: check it with search_console_inspect_urls before acting."
        + (o.fresh ? " " + FRESH_NOTE : ""),
    };
  }

  /**
   * Where more clicks are within reach: queries on positions 4-20 with real impressions (projected to a realistic climb),
   * top-5 queries whose CTR is under half of what that position usually gets (a title/description problem), and
   * question-shaped queries. Projections use a typical CTR-by-position curve, not the site's own.
   */
  async searchConsoleOpportunities(site: string, o: ScWindowOpts & { exclude_query_regex?: string; limit: number }) {
    const w = scWindow(o);
    const { rows } = await this.scAllRows(site, { startDate: w.start, endDate: w.end, dimensions: ["query"], ...dataState(o.fresh),
      ...filterGroups({ exclude_query_regex: o.exclude_query_regex }) });
    const q = (r: SearchAnalyticsRow) => ({ query: r.keys[0], ...organicMetrics(r) });
    const striking = rows.filter((r) => r.position >= 4 && r.position <= 20 && r.impressions >= 15).map((r) => {
      const target = Math.max(3, Math.floor(r.position) - 3);
      const projected = r.impressions * ctrAt(target);
      return { ...q(r), target_position: target, projected_clicks: round(projected), click_gain: round(projected - r.clicks) };
    }).sort((a, b) => b.click_gain - a.click_gain);
    const snippet = rows.filter((r) => r.position <= 5 && r.impressions >= 30 && r.ctr < ctrAt(r.position) * 0.5)
      .map((r) => ({ ...q(r), typical_ctr_pct: round(ctrAt(r.position) * 100), click_gain: round(r.impressions * ctrAt(r.position) - r.clicks) }))
      .sort((a, b) => b.click_gain - a.click_gain);
    const questions = rows.filter((r) => QUESTION.test(r.keys[0] ?? "") && r.impressions >= 10)
      .sort((a, b) => b.impressions - a.impressions).map(q);
    return {
      site, ...this.scNote(site), window: w,
      striking_distance: striking.slice(0, o.limit), striking_distance_total: striking.length,
      snippet_gaps: snippet.slice(0, o.limit), snippet_gaps_total: snippet.length,
      question_queries: questions.slice(0, o.limit), question_queries_total: questions.length,
      how_to_read: "striking_distance: positions 4-20 with 15+ impressions; click_gain assumes a climb of about 3 places (not to #1). "
        + "snippet_gaps: top-5 positions with 30+ impressions but under half the usual CTR there: rewrite the title and meta description, "
        + "or check for a missing rich result. question_queries: question- and comparison-shaped searches, the kind answer boxes and AI "
        + "answers draw on. Expected CTRs are industry averages, so treat click_gain as a ranking of opportunities, not a forecast. "
        + "Empty lists are a finding: nothing is close enough for a quick win. Exclude the brand name with exclude_query_regex."
        + (o.fresh ? " " + FRESH_NOTE : ""),
    };
  }

  /**
   * Google's index record for each URL: indexed or not and why, last crawl, canonical chosen vs declared, and
   * structured-data items. One call per URL, 10 at a time: each takes seconds at Google, and a call carries at most
   * 20 URLs, so that is two rounds at most (Google allows 600 a minute, 2,000 a day per property).
   */
  async searchConsoleInspectUrls(site: string, urls: string[]) {
    const results: Record<string, unknown>[] = await mapLimited(urls, (url) => this.sc.inspect(site, url).then(
      (r) => inspectionRow(url, r),
      (e: Error) => {
        if (e instanceof NotGrantedError) throw e;
        return { url, error: e.message };
      }), 10);
    const tally: Record<string, number> = {};
    for (const r of results) { const k = String(r.coverage_state ?? (r.error ? "error" : "unknown")); tally[k] = (tally[k] ?? 0) + 1; }
    return {
      site, ...this.scNote(site), tally, results,
      note: "Each verdict describes Google's last crawl (last_crawl), not the live page: a fix made after that date still shows the old state. "
        + "\"Discovered - currently not indexed\" means Google knows the URL but hasn't spent a crawl on it; \"Crawled - currently not indexed\" "
        + "means it crawled and declined. Google's index-coverage report in the Search Console UI lags this by days. Requesting indexing "
        + "and submitting sitemaps can only be done in Search Console itself.",
    };
  }

  /** Sitemaps submitted for the property: when Google last fetched each, URL counts and error/warning counts. Read-only. */
  async searchConsoleSitemaps(site: string) {
    const list = await this.sc.sitemaps(site);
    return {
      site, ...this.scNote(site),
      sitemaps: list.map((m) => ({
        path: m.path, last_submitted: m.lastSubmitted ?? null, last_downloaded: m.lastDownloaded ?? null, pending: m.isPending ?? false,
        index: m.isSitemapsIndex ?? false, errors: Number(m.errors ?? 0), warnings: Number(m.warnings ?? 0),
        urls_submitted: (m.contents ?? []).reduce((n, c) => n + Number(c.submitted ?? 0), 0),
      })),
      ...(list.length ? {} : { note: `No sitemap is submitted for this property. ${this.chatgpt ? "propose_submit_sitemap" : "propose_search_console_changes"} can submit one.` }),
    };
  }

  /**
   * Crawls a property's own site (site-audit.ts) and joins it to the property's sitemaps and a sample of URL Inspection
   * records. Only properties this login has verified, so the audit never crawls a site the user doesn't control.
   */
  async searchConsoleSiteAudit(site: string, o: { max_pages: number; index_sample: number; limit: number }) {
    const asked = site;
    if (site !== DEMO_SITE) {
      const entries = await this.sc.sites();
      const entry = entries.find((x) => x.siteUrl === site);
      if (!entry || entry.permissionLevel === "siteUnverifiedUser") {
        // A guessed property (sc-property.ts): audit the verified one that covers it, never an unverified site.
        const m = await this.sc.resolve(site);
        if (!m) {
          throw new Error(`${noCoverMessage(site, entries) ?? `This Google login can't read ${site}.`} `
            + "The audit only crawls sites the user has verified in Search Console.");
        }
        site = m.site;
      }
    }
    const sitemapPaths = await this.sc.sitemaps(site).then((l) => l.map((m) => m.path), () => [] as string[]);
    const result = await auditSite({ site, sitemapPaths, maxPages: o.max_pages, indexSample: o.index_sample, limit: o.limit,
      fetch: site === DEMO_SITE ? demoPageFetch : (this.deps.pageFetch ?? fetchPage),
      inspect: (url) => this.sc.inspect(site, url) });
    return {
      ...this.scNote(asked), ...result,
      how_to_read: "Fix in this order: broken pages that other pages link to, sitemap entries that fail, redirect, are noindex or name another "
        + "canonical (the sitemap should list only final, indexable URLs), canonical problems, then titles and descriptions. orphans are sitemap "
        + "pages no crawled page links to: Google finds them slowly, so link them from a related page. counts covers everything; each list "
        + "shows the first `limit`. The crawl fetched the live site just now, but index_sample is Google's record as of its last crawl. "
        + (result.crawl.complete ? "" : "The crawl stopped early, so counts cover only the pages fetched: raise max_pages for more. ")
        + "Titles over 65 characters and descriptions over 160 get cut in results; that is advice, not an error.",
    };
  }

  /**
   * Merchant Center product issues ranked by what the products earned in Shopping and Performance Max ads: which
   * problems cost money. Joins the Ads account's shopping_performance_view (item ids come back lowercased) with the
   * Merchant Center account's product statuses. A disapproved product stops spending, so a window that reaches back
   * before the disapproval shows what it was earning; last-7-day spend tells which have already stopped.
   */
  async merchantAdSpend(customerId: string, merchantId: string, o: { days: number; limit: number }) {
    const a = await this.account(customerId);
    const ymd = (daysAgo: number) => isoDay(Date.now() - daysAgo * DAY);
    // Google requires every filtered field in SELECT (seen live): product_merchant_id is there for the WHERE.
    const q = (from: number) => `SELECT segments.product_item_id, segments.product_merchant_id, segments.product_title, metrics.cost_micros, metrics.clicks, metrics.impressions,
        metrics.conversions, metrics.conversions_value FROM shopping_performance_view
      WHERE segments.date BETWEEN '${ymd(from)}' AND '${ymd(1)}' AND segments.product_merchant_id = ${merchantId}`;
    const [rows, recent, products] = await Promise.all([
      this.ads.search(a.customerId, q(o.days), a.loginCustomerId),
      this.ads.search(a.customerId, q(Math.min(7, o.days)), a.loginCustomerId),
      this.merchant.search(merchantId, "SELECT id, offer_id, title, aggregated_reporting_context_status, item_issues FROM product_view", 20_000),
    ]);
    const spend = new Map<string, { title: string; cost: number; clicks: number; conversions: number; value: number }>();
    for (const r of rows) {
      const id = String(r.segments?.productItemId ?? "").toLowerCase();
      const e = spend.get(id) ?? { title: String(r.segments?.productTitle ?? ""), cost: 0, clicks: 0, conversions: 0, value: 0 };
      e.cost += micros(r.metrics?.costMicros); e.clicks += Number(r.metrics?.clicks ?? 0);
      e.conversions += Number(r.metrics?.conversions ?? 0); e.value += Number(r.metrics?.conversionsValue ?? 0);
      spend.set(id, e);
    }
    const recentCost = new Map<string, number>();
    for (const r of recent) {
      const id = String(r.segments?.productItemId ?? "").toLowerCase();
      recentCost.set(id, (recentCost.get(id) ?? 0) + micros(r.metrics?.costMicros));
    }
    const problems = oneRowPerOffer((products.rows as any[]).filter((p) => p.aggregatedReportingContextStatus !== "ELIGIBLE" || (p.itemIssues ?? []).length));
    const ranked = problems.map((p) => {
      const s = spend.get(String(p.offerId).toLowerCase());
      return { offer_id: p.offerId, title: p.title, status: p.aggregatedReportingContextStatus,
        issues: (p.itemIssues ?? []).map((i: any) => ({ code: i.type?.code, ...(i.type?.canonicalAttribute ? { attribute: i.type.canonicalAttribute } : {}),
          severity: i.severity?.aggregatedSeverity })),
        ad_cost: round(s?.cost ?? 0), ad_clicks: s?.clicks ?? 0, ad_conversions: round(s?.conversions ?? 0), ad_conversion_value: round(s?.value ?? 0),
        ...(s && s.cost > 0 ? { stopped_spending: !(recentCost.get(String(p.offerId).toLowerCase()) ?? 0) } : {}) };
    }).sort((x, y) => y.ad_conversion_value - x.ad_conversion_value || y.ad_cost - x.ad_cost);
    const total = [...spend.values()].reduce((t, e) => t + e.cost, 0);
    const earning = ranked.filter((r) => r.ad_cost > 0 || r.ad_conversion_value > 0);
    return {
      ...demoNote(customerId), ads_account: a.customerId, merchant_account: merchantId, window: { start: ymd(o.days), end: ymd(1) },
      shopping_ad_cost: round(total),
      problem_products: problems.length, problem_products_that_had_ad_spend: earning.length,
      ad_value_on_problem_products: round(earning.reduce((t, r) => t + r.ad_conversion_value, 0)),
      products: earning.slice(0, o.limit),
      ...(products.truncated ? { partial: "Only the first 20,000 Merchant Center products were checked." } : {}),
      ...(!rows.length ? { note_no_spend: "No Shopping or Performance Max spend for this Merchant Center account in the window: check the accounts are linked "
        + "(Google Ads, Tools, Linked accounts) and that a Shopping or Performance Max campaign uses this feed." } : {}),
      how_to_use: "products: Merchant Center problems that were earning in ads, most ad conversion value first. stopped_spending: no ad cost in the "
        + "last 7 days, which for a disapproved product usually means it stopped serving. Fix the feed or store first; for a quick fix, "
        + "propose_merchant_changes (set_product_attributes) overrides the attribute an issue names.",
    };
  }

  /**
   * Ads search terms joined with the same site's organic queries over the same days: searches the account pays for
   * where the site already ranks near the top, and searches the site ranks on page 2+ for with no ads at all.
   */
  async paidOrganicOverlap(customerId: string, site: string, o: { days: number; max_position: number; min_impressions: number; limit: number }) {
    const a = await this.account(customerId);
    const w = searchConsoleWindow(o.days);
    const [terms, organic, have] = await Promise.all([
      this.ads.search(a.customerId, `SELECT search_term_view.search_term, campaign.id, campaign.name,
          metrics.cost_micros, metrics.clicks, metrics.conversions
        FROM search_term_view WHERE segments.date BETWEEN '${w.start}' AND '${w.end}'`, a.loginCustomerId),
      this.sc.searchAnalytics(site, { startDate: w.start, endDate: w.end, dimensions: ["query"], rowLimit: 25000 }),
      this.keywordsInAccount(a),
    ]);
    const paid = new Map(aggregate(terms, (r) => norm(String(r.searchTermView?.searchTerm ?? "")),
      (r) => ({ term: norm(String(r.searchTermView?.searchTerm ?? "")), cost: 0, clicks: 0, conversions: 0, campaigns: new Set<string>() }),
      (e, r) => { if (r.campaign?.name) e.campaigns.add(String(r.campaign.name)); })
      .filter((e) => e.term && e.cost > 0).map((e) => [e.term, e]));

    const paidAndRanking = organic.flatMap((r) => {
      const p = paid.get(norm(r.keys[0] ?? ""));
      return p && r.position <= o.max_position ? [{
        query: r.keys[0], organic_position: round1(r.position), organic_clicks: r.clicks, organic_impressions: r.impressions,
        ad_cost: round(p.cost), ad_clicks: p.clicks, ad_conversions: round(p.conversions), campaigns: [...p.campaigns],
      }] : [];
    }).sort((x, y) => y.ad_cost - x.ad_cost);

    const organicGaps = organic.flatMap((r) => {
      const q = norm(r.keys[0] ?? "");
      return r.position > 10 && r.impressions >= o.min_impressions && !paid.has(q) && !have.has(q)
        ? [{ query: r.keys[0], ...organicMetrics(r) }] : [];
    }).sort((x, y) => y.impressions - x.impressions);

    return {
      account: accountHead(a),
      site, ...demoNote(a.customerId), ...siteNote(site), window: w,
      paid_and_ranking: paidAndRanking.slice(0, o.limit),
      paid_and_ranking_total: { queries: paidAndRanking.length, ad_cost: round(paidAndRanking.reduce((s, x) => s + x.ad_cost, 0)) },
      organic_gaps: organicGaps.slice(0, o.limit), organic_gaps_total: organicGaps.length,
      how_to_use: `paid_and_ranking: searches the account pays for where the site already averages position ${o.max_position} or better organically. `
        + "Ads sit above organic results and brand terms defend against competitors, so don't cut them all: suggest testing one at a time "
        + "(set_keyword_bid lower, or add_negative_keywords) and comparing total clicks before and after. "
        + "organic_gaps: searches the site shows up for on page 2 or lower with no ad and no keyword in the account; check them with "
        + `keyword_metrics, then add_keywords or add_ad_group through ${this.tool("propose_changes")}. Search Console leaves out rare queries, so both lists are partial.`,
    };
  }

  // ---------------------------------------------------------------- write

  /**
   * Place names in a change's location_ids (or a Demand Gen ad group's) become Google geo target ids, through the keyword
   * tools' resolver (keyword-target.ts resolveLocations: countries by name or code, the rest by Google's lookup). Ids pass
   * through untouched, so an undo or a replay never looks anything up. A best match that might not be the place meant adds
   * a note; the summary the user approves names every place either way.
   */
  private async placesToIds(a: { customerId: string; loginCustomerId: string | null }, changes: Change[], notes: string[]): Promise<Change[]> {
    const named = (xs: unknown) => Array.isArray(xs) && xs.some((x) => !/^\d+$/.test(String(x)));
    const q: Search = (query) => this.ads.search(a.customerId, query, a.loginCustomerId);
    const ids = (xs: string[]) => resolveLocations(xs, q, (names) => this.ads.suggestGeoTargets(names, a.customerId), notes, "targeting");
    return Promise.all(changes.map(async (c: any) => {
      let out = c;
      if (named(c.location_ids)) out = { ...out, location_ids: await ids(c.location_ids) };
      if (Array.isArray(c.ad_groups) && c.ad_groups.some((g: any) => named(g.location_ids))) {
        out = { ...out, ad_groups: await Promise.all(c.ad_groups.map(async (g: any) => (named(g.location_ids) ? { ...g, location_ids: await ids(g.location_ids) } : g))) };
      }
      return out;
    }));
  }

  async propose(customerId: string, rawChanges: unknown[], undoOf?: string): Promise<Proposed | AlreadyInPlace> {
    const ga = customerId === GA_TARGET, mc = isMcTarget(customerId), sc = customerId === SC_TARGET, gtm = customerId === GTM_TARGET;
    const a = ga || mc || sc || gtm ? { customerId, loginCustomerId: null } : await this.account(customerId);
    // A Merchant Center id must be one this login reaches before anything resolves. Camberstack's own products are read
    // from its database, not from Google, so without this check an update_product proposal on someone else's Merchant
    // Center id printed that product's old title and values (security review, 2026-11-13). switch_account checks the same way.
    // An undo replays the user's own applied proposal, which passed this check when it was made.
    if (mc && !undoOf && customerId !== `mc:${DEMO_MERCHANT}`
      && !(await this.merchant.accounts()).some((m) => m.account_id === customerId.slice(3))) {
      throw new Error(`${customerId.slice(3)} isn't a Merchant Center account this login can reach (merchant_accounts shows the ones it can). Nothing was proposed.`);
    }
    // A new request only (undo and the drift re-proposal replay text already in the account): see quotedKeywords.
    const quoted = undoOf === undefined ? quotedKeywords(rawChanges) : [];
    if (quoted.length) {
      throw new Error(`Keyword text has quote marks or brackets: ${quoted.map((t) => JSON.stringify(t)).join(", ")}. Nothing was proposed. `
        + "Give the bare words and set match_type instead: PHRASE for \"words\", EXACT for [words].");
    }
    let changes: AnyChange[] = rawChanges.map((c) => (ga ? GaChangeSchema : mc ? McChangeSchema : sc ? ScChangeSchema : gtm ? GtmChangeSchema : ChangeSchema).parse(c));
    if (gtm) changes = orderGtmChanges(changes as GtmChange[]);
    const location_notes: string[] = [];
    if (!ga && !mc && !sc && !gtm) changes = await this.placesToIds(a, changes as Change[], location_notes);
    // Connections from before 0.25.0 can only read, and Search Console has no dry run: ask for the scope now, not after the
    // user approved something that can't run. Scopes not on record yet (null) go through: the write itself returns the same link.
    if (sc && (changes as ScChange[]).some((c) => c.site_url !== DEMO_SITE)
      && this.user.google_scopes != null && !this.user.google_scopes.split(" ").includes(SEARCH_CONSOLE_SCOPE)) {
      throw new NotGrantedError("search-console", this.deps.grantLink?.("search-console", this.user.id) ?? null, true);
    }
    // Linking has no dry run either: a Merchant Center account this login can't reach, or a test account (Google won't
    // link those), would only fail at apply. The demo Ads account links only the demo Merchant Center account.
    for (const c of changes) {
      // An undo isn't asked to prove access again: nothing may stand between a user and reversing a change, and Google answers at apply.
      if (c.type !== "link_merchant_center" || undoOf) continue;
      if (isDemo(a.customerId)) {
        if (c.merchant_center_id !== DEMO_MERCHANT) throw new Error(`The demo Google Ads account links only the demo Merchant Center account, ${DEMO_MERCHANT}.`);
        continue;
      }
      const m = (await this.merchant.accounts()).find((x) => x.account_id === c.merchant_center_id);
      if (!m) throw new Error(`Merchant Center account ${c.merchant_center_id} isn't one this login can reach (merchant_accounts shows them), so it can't be linked.`);
      if (m.test_account) throw new Error(`Merchant Center account ${c.merchant_center_id} is a test account, and Google doesn't link test accounts to Google Ads.`);
    }
    // GA4 has no dry run, so a Google Ads id this login can't reach would only fail at apply: check it now.
    for (const c of changes) {
      if (c.type !== "link_google_ads") continue;
      if (!(await this.accounts()).some((x) => x.customerId === c.customer_id && !isDemo(x.customerId))) {
        throw new Error(`Google Ads account ${c.customer_id} isn't one this login can reach (list_accounts shows them), so it can't be linked.`);
      }
    }
    const count = changes.reduce((n, c) => n + (c.type === "add_negative_keywords" || c.type === "add_keywords" ? c.keywords.length : 1), 0);
    if (count > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes per proposal (got ${count}). Split it.`);
    const pending = pendingOf(changes as Change[]);
    // Resolving only reads, and `pending` already carries what sibling changes set, so the changes resolve in parallel.
    const reads = sharedReads(this.gtm);  // one proposal's Tag Manager changes read the same workspace once
    const resolved = await mapLimited(changes, (c) => this.resolve(a.customerId, a.loginCustomerId, c, pending, reads))
      .catch((e) => this.explainUnappliedGa4(e, changes));
    const live = resolved.filter((r) => r.operations.length);
    // Not an error: the account already reads as asked, and that is the answer.
    if (!live.length) {
      return { status: "already in place", changes: 0, skipped: resolved.map((r) => r.describe),
        note: "Nothing to propose: every requested change is already in place in the account, so there's nothing to approve or apply." };
    }
    // Dry run against Google so problems surface now, not after the user approves.
    await mapLimited(live, (r) => this.write(a.customerId, a.loginCustomerId, r, true))
      .catch((e) => this.explainEuBlock(e, a.customerId, a.loginCustomerId))
      .catch((e) => this.explainContextRefusal(e, live, a.customerId, a.loginCustomerId));
    const id = `p_${randomUUID().slice(0, 8)}`;
    const summary = summarize(live);
    this.deps.db.prepare(`INSERT INTO proposals (id, user_id, customer_id, login_customer_id, changes, summary, status, undo_of, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`)
      .run(id, this.user.id, a.customerId, a.loginCustomerId, JSON.stringify(live.map((r) => r.change)), summary, undoOf ?? null, now());
    const skipped = resolved.filter((r) => !r.operations.length).map((r) => r.describe);
    const wording = ga || mc || sc || gtm || undoOf !== undefined ? null : await this.wordingReview(a as Account, live.flatMap((r) => adCopyOf(r.change)));
    return { proposal_id: id, summary, changes: live.length, skipped, ...(wording ? { wording_review: wording } : {}),
      ...(location_notes.length ? { location_notes } : {}) };
  }

  /**
   * Attorney-advertising wording in a proposal's ad text (checks.ts), shown beside the summary for the user to weigh
   * before approving. Not in the stored summary: apply's drift check compares that one. Never blocks, never fails the proposal.
   */
  private async wordingReview(a: Account, texts: string[]) {
    try {
      const flagged = flaggedWording(texts);
      if (!flagged.length) return null;
      // Only a law firm's account: its name, this text, or its live ads (read only when something is flagged).
      const legal = looksLegal([a.name ?? "", ...texts]) || (!isDemo(a.customerId) && looksLegal((await this.ads.search(a.customerId,
        LIVE_ADS_QUERY.replace("LIMIT 5000", "LIMIT 200"), a.loginCustomerId)).flatMap((r) => [
        ...(r.adGroupAd?.ad?.finalUrls ?? []),
        ...[...(r.adGroupAd?.ad?.responsiveSearchAd?.headlines ?? []), ...(r.adGroupAd?.ad?.responsiveSearchAd?.descriptions ?? [])].map((t: { text?: string }) => t.text ?? ""),
      ])));
      if (!legal) return null;
      return { items: flagged.slice(0, 10), note: `${WORDING_NOTE} Show these to the user with the summary before they approve.` };
    } catch (e) {
      reportError(e, "wording review");
      return null;
    }
  }

  async apply(proposalId: string) {
    const p = this.proposal(proposalId);
    if (p.status === "applied") return this.alreadyApplied(p);
    if (p.status !== "proposed") throw new Error(`Proposal ${proposalId} is already ${p.status}.`);
    // At the cap: someone who just paid from the stop's link and closed the tab before /upgraded must not stay stopped
    // until the hourly sweep. Ask Stripe first, as the account gate does. checkChangeCap still runs right before the claim.
    await this.refreshIfAtCap(p);
    this.checkChangeCap(p);
    const changes = JSON.parse(p.changes) as AnyChange[];
    // Claim it before any write: a client retrying after a timeout would otherwise apply it twice. applied_at
    // marks the claim, and an undo also claims the change it reverses, so two undos of one change can't both run.
    // A claim left by a server that died mid-apply can be retaken after STALE_CLAIM, unless re-running could
    // duplicate something (re-resolving skips what's already in place, but ads, ad groups and sitelinks have no
    // natural key to find them by).
    const retake = !changes.some((c) => NOT_REPEATABLE.has(c.type));
    const claimed = this.deps.db.prepare(`UPDATE proposals SET applied_at = ? WHERE id = ? AND status = 'proposed'
        AND (applied_at IS NULL OR (? AND applied_at < ?))
        AND (undo_of IS NULL OR NOT EXISTS (SELECT 1 FROM proposals o WHERE o.undo_of = proposals.undo_of AND o.id <> proposals.id
          AND o.applied_at IS NOT NULL AND o.status <> 'failed'))`).run(now(), p.id, retake ? 1 : 0, now() - STALE_CLAIM).changes;
    if (!claimed) {
      const cur = this.proposal(proposalId);
      if (cur.status === "applied") return this.alreadyApplied(cur);
      if (cur.status !== "proposed") throw new Error(`Proposal ${proposalId} is already ${cur.status}.`);
      if (cur.applied_at && cur.applied_at < now() - STALE_CLAIM) {
        throw new Error(`Proposal ${proposalId} was interrupted while applying, and it adds ads, ad groups or sitelinks, which re-running could duplicate. `
          + "Check the account with run_gaql and propose what's still missing.");
      }
      if (cur.applied_at) throw new Error(`Proposal ${proposalId} is already being applied.`);
      throw new Error(`Proposal ${p.undo_of} has already been undone.`);
    }
    const save = (status: "applied" | "failed", outcomes: Outcome[]) => this.deps.db
      .prepare("UPDATE proposals SET status = ?, result = ?, applied_at = ? WHERE id = ?").run(status, JSON.stringify(outcomes), now(), p.id);

    // All or nothing. Re-resolve (the account may have moved since the proposal was made) and validate every
    // change with Google before writing any; reads and validation run all at once, writes one at a time, in order.
    const pending = pendingOf(changes as Change[]);
    const reads = sharedReads(this.gtm);
    const checked = await mapLimited(changes, (c) => this.resolve(p.customer_id, p.login_customer_id, c, pending, reads)
      .then((r) => (r.operations.length ? this.write(p.customer_id, p.login_customer_id, r, true) : Promise.resolve(null))
        .then(() => ({ r }), (e: Error) => ({ e, describe: r.describe })), (e: Error) => ({ e, describe: c.type as string })));
    if (checked.some((x) => "e" in x)) {
      const outcomes = checked.map((x): Outcome => ("e" in x
        ? { describe: x.describe, ok: false, error: x.e.message }
        : { describe: x.r.describe, ok: false, error: "not applied: another change in this proposal would fail" }));
      save("failed", outcomes);
      return { proposal_id: p.id, status: "failed", note: "Nothing was changed.", results: publicResults(outcomes) };
    }
    const drift = await this.drifted(p, checked.map((x) => (x as { r: AnyResolved }).r));
    if (drift) return drift;

    const outcomes: Outcome[] = [];
    let failed: { at: number; error: string } | undefined;
    for (const [i, x] of checked.entries()) {
      const r = (x as { r: AnyResolved }).r;
      if (!r.operations.length) { outcomes.push({ describe: `${r.describe} (already in place)`, ok: true }); continue; }
      try {
        const w = await this.write(p.customer_id, p.login_customer_id, r);
        outcomes.push({ describe: r.describe, ok: true, inverse: w.inverse, ...(w.note ? { note: w.note } : {}) });
      } catch (e) {
        failed = { at: i, error: (e as Error).message };
        outcomes.push({ describe: r.describe, ok: false, error: failed.error });
        break;
      }
    }
    if (!failed) {
      save("applied", outcomes);
      return { proposal_id: p.id, status: "applied", results: publicResults(outcomes),
        // A removal has no inverse (a removed campaign can't be restored), so don't offer an undo that would fail.
        undo: outcomes.some((o) => o.inverse) ? `To reverse this, call ${this.tool("undo_changes")} with proposal_id "${p.id}".` : undefined,
        ...this.capWarning(p) };
    }

    return this.rollBack(p, outcomes, checked.slice(failed.at + 1).map((x) => (x as { r: AnyResolved }).r.describe), save);
  }

  /**
   * A write failed despite validating (the account changed in between, or Google hiccuped): roll back the writes before
   * it, newest first. One that can't be rolled back stays applied, and undo_changes can still try. `unwritten` are the
   * changes after the failed one.
   */
  private async rollBack(p: ProposalRow, outcomes: Outcome[], unwritten: string[], save: (status: "applied" | "failed", o: Outcome[]) => void) {
    for (const o of outcomes.slice(0, -1).reverse()) {
      if (!o.inverse) { if (!o.describe.endsWith("(already in place)")) o.error = "applied, and can't be rolled back"; continue; }
      try {
        const r = await this.resolve(p.customer_id, p.login_customer_id, o.inverse, pendingOf([]));
        if (r.operations.length) await this.write(p.customer_id, p.login_customer_id, r);
        Object.assign(o, { ok: false, error: "rolled back", inverse: undefined });
      } catch (e) {
        o.error = `applied, and rolling it back failed: ${(e as Error).message}`;
      }
    }
    for (const describe of unwritten) outcomes.push({ describe, ok: false, error: "not applied: an earlier change failed" });
    const stuck = outcomes.some((o) => o.ok && o.inverse);
    save(outcomes.some((o) => o.ok && !o.describe.endsWith("(already in place)")) ? "applied" : "failed", outcomes);
    return {
      proposal_id: p.id, status: outcomes.some((o) => o.ok && o.error) ? "partially applied" : "failed",
      note: outcomes.some((o) => o.ok && o.error) ? "Some changes stayed applied; see results." : "Nothing was changed: the changes made before the failure were rolled back.",
      results: publicResults(outcomes),
      undo: stuck ? `To reverse what stayed applied, call ${this.tool("undo_changes")} with proposal_id "${p.id}".` : undefined,
    };
  }

  /**
   * Several proposals the user approved together, applied as one: all or nothing (each change counts under the cap).
   * ChatGPT's propose_ tools make one change type per proposal, so a single request (swap broad negatives for exact ones:
   * an add and a delete) took two approvals there and one in Claude's propose_changes (prod, 2026-11-12). The proposals
   * are merged into a new one, the originals discarded, and that runs through apply() as it is: its claim, its drift check
   * (against the approved summaries, renumbered), its rollback. Undos go on their own (they're free anyway).
   */
  async applyMany(ids: string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 1) return this.apply(unique[0]!);
    const ps = unique.map((id) => this.proposal(id));
    const done = ps.filter((p) => p.status !== "proposed");
    if (done.length) throw new Error(`Nothing was applied: ${done.map((p) => `${p.id} is already ${p.status}`).join("; ")}. Pass only open proposals.`);
    if (ps.some((p) => p.applied_at)) throw new Error(`Nothing was applied: ${ps.filter((p) => p.applied_at).map((p) => p.id).join(", ")} is already being applied.`);
    // Undos only: each applied on its own, in order (they're free under the cap, and merging would lose undo_of). ChatGPT
    // passed two undos together and was refused before this (prod, 2026-11-12).
    if (ps.every((p) => p.undo_of)) {
      const each: Record<string, unknown>[] = [];
      for (const p of ps) {
        try { each.push(await this.apply(p.id) as Record<string, unknown>); }
        catch (e) { each.push({ proposal_id: p.id, status: "failed", error: (e as Error).message }); }
      }
      const all = each.every((r) => r.status === "applied");
      return { status: all ? "applied" : "see each", combined: unique, each,
        ...(all ? {} : { note: "Undos apply one by one, each all or nothing: some didn't apply; see each." }) };
    }
    if (ps.some((p) => p.undo_of)) throw new Error("Nothing was applied: apply undos together, or other proposals together, not both in one call.");
    const first = ps[0]!;
    if (ps.some((p) => p.customer_id !== first.customer_id || p.login_customer_id !== first.login_customer_id)) {
      throw new Error("Nothing was applied: proposals applied together must all be for the same account (or the same Google service). Apply the others separately.");
    }
    const changes = ps.flatMap((p) => JSON.parse(p.changes) as unknown[]);
    let n = 0;
    const summary = ps.map((p) => p.summary.replace(/^\d+\. /gm, () => `${++n}. `)).join("\n");
    const id = `p_${randomUUID().slice(0, 8)}`;
    const merged = { ...first, id, changes: JSON.stringify(changes), summary, created_at: now(), applied_at: null } as ProposalRow;
    // At the cap nothing should move: the originals stay open, as a single apply leaves its proposal open.
    await this.refreshIfAtCap(merged);
    try { this.checkChangeCap(merged); } catch (e) {
      if (e instanceof SwitchNotice) {
        const { proposal_id: _, ...detail } = e.detail;
        throw new SwitchNotice(e.message.replace(`Proposal ${id} stays open`, `Proposals ${unique.join(", ")} stay open`), { ...detail, proposal_ids: unique });
      }
      throw e;
    }
    const db = this.deps.db;
    db.transaction(() => {
      const taken = db.prepare(`UPDATE proposals SET status = 'discarded' WHERE user_id = ? AND status = 'proposed' AND applied_at IS NULL
          AND id IN (${unique.map(() => "?").join(",")})`).run(this.user.id, ...unique).changes;
      if (taken !== unique.length) throw new Error(`Nothing was applied: one of ${unique.join(", ")} changed while applying. Check change_history.`);
      db.prepare(`INSERT INTO proposals (id, user_id, customer_id, login_customer_id, changes, summary, status, undo_of, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'proposed', NULL, ?)`)
        .run(id, this.user.id, first.customer_id, first.login_customer_id, merged.changes, summary, merged.created_at);
    })();
    return { ...(await this.apply(id)), combined: unique };
  }

  /**
   * After a counted apply on Free, once 70% of the cap is used: how many are left and when the next opens, so the user
   * hears before the stop (operator, 2026-11-12: the first Plus buyer only knew at 8/10 because their AI kept calling
   * billing). Nothing for paid plans, undos, the demo or a publish on its own, which the cap doesn't count.
   */
  private capWarning(p: ProposalRow): { change_limit?: { changes_applied: number; changes_included: number; changes_left: number; next_change_opens: string; note: string } } {
    const cap = this.capFor(p);
    if (!cap) return {};
    const used = this.changesApplied();
    if (used.length < Math.ceil(cap * 0.7)) return {};
    const left = Math.max(0, cap - used.length);
    const opens = new Date((used[Math.max(0, used.length - cap)]! + ACCOUNT_WINDOW_DAYS * 86400) * 1000).toISOString().slice(0, 10);
    const plan = this.chatgpt ? "The current plan" : "The Free plan";
    return { change_limit: { changes_applied: used.length, changes_included: cap, changes_left: left, next_change_opens: opens,
      note: `${plan} includes ${cap} applied changes every ${ACCOUNT_WINDOW_DAYS} days; ${left ? `${left} left` : "none left"}, the next opens on ${opens}. `
        + `Tell the user${this.chatgpt ? "." : `, and that ${this.plusOffered ? "Plus or Pro" : "Pro"} has unlimited changes (billing has the link).`}` } };
  }

  /** The change cap that applies to this proposal: 0 on a paid plan, for a free undo, the demo or a publish on its own. */
  private capFor(p: ProposalRow): number {
    const cap = changeCap();
    if (!cap || this.isPro || isFreeUndo(this.deps.db, p.undo_of) || isDemoProposal(p.customer_id, p.changes) || !capChanges(p.changes)) return 0;
    return cap;
  }

  /** When this proposal wouldn't fit under the cap, ask Stripe whether the user just paid and reload the plan if so. */
  private async refreshIfAtCap(p: ProposalRow): Promise<void> {
    const cap = this.capFor(p);
    if (cap && this.changesApplied().length + capChanges(p.changes) > cap && await this.deps.refreshPlan?.(this.user.id)) this.reloadPlan();
  }

  /** What the change cap counts for this user now (capCounted). */
  changesApplied(): number[] {
    return capCounted(this.deps.db, this.user.id, this.user.plan_reset_at ?? null);
  }

  /**
   * The change cap (FREE_CHANGE_CAP, Free only): when the proposal's changes don't fit in what's left of the window's
   * allowance, applying stops with a Change limit notice (all or nothing: a proposal is never applied in part), a normal result (SwitchNotice) rather than an error. The proposal stays open. An undo and the demo are never
   * capped; an undo of an undo is (it would replay the original change for free). Runs synchronously right before the
   * claim, so with in-flight claims counted (capCounted) parallel applies can't all pass on the same count.
   */
  private checkChangeCap(p: ProposalRow): void {
    const cap = this.capFor(p);
    if (!cap) return;
    // A retry while this same proposal's claim is still being written: its claim is already counted, so stopping it would
    // say "nothing was applied" while it applies. The claim below answers "already being applied" instead.
    if (p.applied_at && p.applied_at >= now() - STALE_CLAIM) return;
    const used = this.changesApplied();
    const n = capChanges(p.changes);
    if (used.length + n <= cap) return;
    const left = Math.max(0, cap - used.length);
    const window = (i: number) => new Date((used[i]! + ACCOUNT_WINDOW_DAYS * 86400) * 1000).toISOString().slice(0, 10);
    // The next change opens when the cap-th most recent ages out; this proposal fits once enough have aged out for all n.
    // Nothing counted yet (a first proposal bigger than the whole cap): nothing ages out, so no date. It's only shown when
    // none are left, which needs a count of at least cap. Prod, 2026-11-25: used[0] undefined threw "Invalid time value".
    const opens = used.length ? window(Math.max(0, used.length - cap)) : null;
    const fits = n <= cap ? window(used.length + n - cap - 1) : null;
    const plan = this.chatgpt ? "The current plan" : "The Free plan";
    const common = { stop: "change_limit", changes_applied: used.length, changes_included: cap, changes_left: left, proposal_changes: n,
      window_days: ACCOUNT_WINDOW_DAYS, next_change_opens: left ? null : opens, proposal_fits_on: fits, proposal_id: p.id, proposal_status: "proposed (still open)" };
    const why = !left ? `and this login has used them; the next opens on ${opens}.`
      : `and this proposal holds ${n} changes with ${left} left${fits ? `; all ${n} fit on ${fits}` : `, more than ${plan === "The Free plan" ? "Free" : "the plan"} allows in ${ACCOUNT_WINDOW_DAYS} days`}. `
        + `A smaller proposal of up to ${left} can be applied now.`;
    const head = `${CHANGE_LIMIT_PREFIX} nothing was applied. ${plan} includes ${cap} applied changes every `
      + `${ACCOUNT_WINDOW_DAYS} days (each change in a proposal counts), ${why} Proposal ${p.id} stays open. `
      + "Reading, proposing, undo and change history keep working. Tell the user, and don't retry the apply.";
    // Says to hand over the link, as requirePlus does: "(plans_page)" in passing reached no one (0 of 4 stopped ChatGPT users
    // opened /plans, 2026-11-23; PRICING-TEST.md).
    if (this.chatgpt) throw new SwitchNotice(`${head} Unlimited changes need a different plan: give the user the plans_page link, it describes the plans.`, { ...common, plans_page: this.plansPage });
    const plusUrl = this.plusOffered ? this.deps.billingLink?.("plus", this.user.id) ?? null : null;
    const proUrl = this.deps.billingLink?.("upgrade", this.user.id) ?? null;
    if (plusUrl) throw new SwitchNotice(`${head} Plus (${PLUS_PRICE_LABEL}) has unlimited changes on 1 Google Ads account, so this proposal can be applied right away; `
      + `Pro (${PRO_PRICE_LABEL}) does on up to ${this.deps.proAccounts}.`,
      { ...common, upgrade: { plan: "plus", price: PLUS_PRICE_LABEL, covers: "unlimited applied changes, on 1 Google Ads account", cancel: "any time",
        upgrade_url: plusUrl, upgrade_url_expires: "7 days; personal to this user" },
        or_pro: { plan: "pro", price: PRO_PRICE_LABEL, covers: `unlimited applied changes, on up to ${accountsLabel(this.deps.proAccounts)}`, upgrade_url: proUrl } });
    throw new SwitchNotice(`${head} Pro (${PRO_PRICE_LABEL}) has unlimited changes, so this proposal can be applied right away.`,
      { ...common, upgrade: { plan: "pro", price: PRO_PRICE_LABEL, covers: `unlimited applied changes, on up to ${accountsLabel(this.deps.proAccounts)}`, cancel: "any time",
        upgrade_url: proUrl, upgrade_url_expires: proUrl ? "7 days; personal to this user" : null, pricing_page: proUrl ? null : `${this.deps.baseUrl}/#pricing` } });
  }

  /** A repeat apply of an applied proposal: not an error, the change is in, and that is the answer (2026-10-28: a model
   *  re-sent apply_changes 8s after it succeeded). Nothing is written again; the first apply's results are returned. */
  private alreadyApplied(p: ProposalRow) {
    const outcomes = p.result ? JSON.parse(p.result) as Outcome[] : [];
    const at = p.applied_at ? ` at ${new Date(p.applied_at * 1000).toISOString()}` : "";
    return { proposal_id: p.id, status: "applied", note: `Already applied${at}; nothing was changed again.`,
      results: publicResults(outcomes) };
  }

  /**
   * The user approved a summary, and the summary carries the account's values at proposal time ("now ENABLED",
   * "$10 → $20"). Re-resolved against the account as it is now, the same changes must read the same, however old the
   * proposal is; if they don't, the account moved and what they approved is no longer what would run. Then nothing is
   * written: the old proposal is discarded and the same request is proposed afresh, for the user to approve. Not an
   * error: it's the expected answer to an account that changed. (Replaced a flat 24-hour expiry, 2026-10-15.)
   */
  private async drifted(p: ProposalRow, resolved: AnyResolved[]) {
    const live = resolved.filter((r) => r.operations.length);
    if (live.length && sameSummary(summarize(live), p.summary)) return null;
    this.deps.db.prepare("UPDATE proposals SET status = 'discarded', applied_at = NULL WHERE id = ?").run(p.id);
    if (!live.length) {
      return { proposal_id: p.id, status: "already in place",
        note: "Nothing was applied: every change in this proposal is already in place in the account, so there's nothing left to do." };
    }
    // `live` is non-empty, so this stores a proposal.
    const fresh = await this.propose(p.customer_id, live.map((r) => r.change), p.undo_of ?? undefined) as Proposed;
    return { proposal_id: fresh.proposal_id, status: "needs approval", replaces: p.id, summary: fresh.summary, skipped: fresh.skipped,
      note: `Nothing was applied: the account changed since ${p.id} was proposed, so it no longer matches what was approved. `
        + `Show the user this updated summary and call apply_changes with ${fresh.proposal_id} only after they approve it.` };
  }

  /**
   * An import fails until its key event is marked and the property linked. ChatGPT proposed mark_key_event, never applied
   * it, and tried the import 18 minutes later (prod, 2026-10-25). If an open GA4 proposal would make the import work,
   * name it, so the AI asks the user to approve it instead of retrying or giving up.
   */
  private explainUnappliedGa4(e: unknown, changes: AnyChange[]): never {
    if (!(e instanceof Error) || !e.message.startsWith("Google Ads has no conversion action for")) throw e;
    const imports = changes.filter((c): c is Extract<Change, { type: "import_ga4_key_event" }> => c.type === "import_ga4_key_event");
    const open = this.deps.db.prepare(`SELECT id, changes FROM proposals WHERE user_id = ? AND customer_id = ? AND status = 'proposed'
        ORDER BY created_at DESC`).all(this.user.id, GA_TARGET) as { id: string; changes: string }[];
    const waiting = open.filter((p) => (JSON.parse(p.changes) as GaChange[]).some((g) => imports.some((i) => (g.type === "link_google_ads"
      && g.property_id === i.property_id) || (g.type === "mark_key_event" && g.property_id === i.property_id && g.event_name === i.event_name))));
    if (!waiting.length) throw e;
    const ids = waiting.map((p) => p.id).join(", ");
    e.message += ` Proposal ${ids} would do that but hasn't been applied: show the user its summary, call apply_changes with it `
      + `once they approve, then propose this import again.`;
    throw e;
  }

  /**
   * OPERATION_NOT_PERMITTED_FOR_CONTEXT means the campaign's type doesn't allow this change, but Google doesn't say which type.
   * Name each targeted campaign's type, so the AI tells the user instead of retrying, and the next alert shows the cause
   * (a user's add_negative_keywords got this twice, 2026-11-13/14, with no way to tell which campaign).
   */
  private async explainContextRefusal(e: unknown, live: AnyResolved[], customerId: string, login: string | null): Promise<never> {
    if (!(e instanceof AdsApiError) || !e.message.includes("OPERATION_NOT_PERMITTED_FOR_CONTEXT")) throw e;
    const ids = [...new Set(live.map((r) => (r.change as { campaign_id?: string }).campaign_id).filter((x): x is string => !!x && /^\d+$/.test(x)))];
    if (!ids.length) throw e;
    const rows = await this.ads.search(customerId, `SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.advertising_channel_sub_type `
      + `FROM campaign WHERE campaign.id IN (${ids.join(", ")})`, login).catch(() => null);
    if (!rows?.length) throw e;
    e.message += ` → Google doesn't allow this change on that type of campaign. Targeted: `
      + rows.map((r) => `"${r.campaign.name}" (id ${r.campaign.id}) is ${r.campaign.advertisingChannelType}`
        + (r.campaign.advertisingChannelSubType && r.campaign.advertisingChannelSubType !== "UNSPECIFIED" ? `/${r.campaign.advertisingChannelSubType}` : "")).join("; ")
      + `. Tell the user it can't be done there through the API; don't retry the same change on that campaign.`;
    throw e;
  }

  /**
   * Google refuses every change to an account with an undeclared campaign, and the hint alone left the AI to look them up.
   * When the lookup came back empty it had nothing to propose and stopped, twice for one user (prod, 2026-10-22). So
   * look them up here and name them, or say plainly that none show through the API and the user must answer in Google
   * Ads, and report that case: the account state that triggers it isn't known yet.
   */
  private async explainEuBlock(e: unknown, customerId: string, login: string | null): Promise<never> {
    const code = e instanceof AdsApiError ? /EU_POLITICAL_ADVERTISING_DECLARATION_REQUIRED|MISSING_EU_POLITICAL_ADVERTISING_SELF_DECLARATION/.exec(e.body)?.[0] : undefined;
    if (!(e instanceof AdsApiError) || !code) throw e;
    const head = `Google Ads API 400: ${code} Google refuses every change to this account until it has `
      + "the EU political advertising declaration. ";
    const missing = await this.ads.search(customerId, "SELECT campaign.id, campaign.name FROM campaign "
      + "WHERE campaign.missing_eu_political_advertising_declaration = TRUE AND campaign.status != 'REMOVED'", login).catch(() => null);
    if (!missing) throw e; // the static hint still says how to look them up
    if (missing.length) {
      e.message = head + `Not declared yet: ${missing.map((r) => `"${r.campaign.name}" (id ${r.campaign.id})`).join(", ")}. Ask the user whether `
        + "any of them run EU political ads (it is their legal declaration; most businesses answer no), propose set_eu_political_advertising "
        + "for each in one proposal, apply it, then propose this change again.";
      throw e;
    }
    e.message = head + "No campaign shows as missing it through the API, so Camberstack can't make the declaration. Ask the user to answer "
      + "the EU political ads question in Google Ads (in each campaign's settings, or Admin → Account settings), then propose this change again.";
    const state = await Promise.all([
      this.ads.search(customerId, "SELECT customer.contains_eu_political_advertising FROM customer", login),
      this.ads.search(customerId, "SELECT campaign.id, campaign.status, campaign.advertising_channel_type, campaign.contains_eu_political_advertising FROM campaign", login),
    ]).then(([[c], camps]) => `account ${c?.customer?.containsEuPoliticalAdvertising ?? "unset"}; campaigns not declared: `
      + (camps.filter((r) => !/^(CONTAINS|DOES_NOT_CONTAIN)_EU/.test(r.campaign.containsEuPoliticalAdvertising ?? ""))
        .map((r) => `${r.campaign.id} ${r.campaign.status} ${r.campaign.advertisingChannelType}`).join(", ") || "none"),
    (err: Error) => `state unreadable: ${err.message.slice(0, 200)}`);
    reportBug(`EU declaration required but none missing: customer ${customerId}, ${state}`, "propose_changes");
    throw e;
  }

  /** A GA4 key event's counting method, "none" if it isn't one, null when Google Analytics can't be read (not granted). */
  private async keyEventCounting(property: string, event: string): Promise<string | null> {
    try {
      const r = await this.ga.admin("GET", `properties/${property}/keyEvents?pageSize=200`);
      return ((r.keyEvents ?? []) as { eventName: string; countingMethod: string }[]).find((k) => k.eventName === event)?.countingMethod ?? "none";
    } catch { return null; }
  }

  /** Read what a change would do against the live account (Google Ads, Merchant Center), property (Google Analytics, Search Console) or container (Tag Manager). */
  private resolve(target: string, login: string | null, c: AnyChange, pending: ReturnType<typeof pendingOf>, gtm: TagManager = this.gtm): Promise<AnyResolved> {
    // Only reads, so a brief Google outage is retried once.
    return retryTransient<AnyResolved>(() => (target === GA_TARGET ? resolveGaChange(this.ga, c as GaChange)
      : target === SC_TARGET ? resolveScChange(this.sc, c as ScChange)
      : target === GTM_TARGET ? resolveGtmChange(gtm, c as GtmChange)
      : isMcTarget(target) ? resolveMcChange(this.merchant, target.slice(3), c as McChange)
      : resolveChange(this.ads, target, login, c as Change, { ...pending, keyEventCounting: (property, event) => this.keyEventCounting(property, event) })), true);
  }

  /** Write a resolved change; `validateOnly` is Google Ads' dry run (GA4 has none: re-resolving is its check). */
  private async write(target: string, login: string | null, r: AnyResolved, validateOnly = false): Promise<{ inverse?: AnyChange; note?: string }> {
    // A write that creates nothing (a status change, a delete) is safe to repeat after a brief outage; a create isn't,
    // since Google may have made it before failing to answer.
    const repeatable = !JSON.stringify(r.operations).includes('"create"') && !(r.service === "ga4" && r.operations.some((o) => o.method === "POST"));
    if (r.service === "merchant") {
      // No dry run in the Merchant API: re-resolving at apply is the check. Each write replaces a product's whole override set, so repeating is safe.
      if (validateOnly) return {};
      await retryTransient(() => writeMc(this.merchant, target.slice(3), r.operations as McOp[]), true);
      return { inverse: r.inverse };
    }
    if (r.service === "search_console") {
      // No dry run: re-resolving at apply is the check. Every write is a PUT or DELETE of one resource, so repeating is safe.
      if (validateOnly) return {};
      await retryTransient(() => writeSc(this.sc, r.operations as ScOp[]), true);
      return { inverse: r.inverse, note: scNoteAfterApply(r) };
    }
    if (r.service === "gtm") {
      // No dry run: re-resolving at apply is the check. Creates and publishes aren't repeated after an outage.
      if (validateOnly) return {};
      const res = await retryTransient(() => writeGtm(this.gtm, r.operations as GtmOp[]), r.operations.every((o) => (o as GtmOp).method !== "POST"));
      return { inverse: gtmInverseAfterApply(r, res), note: gtmNoteAfterApply(r, res) };
    }
    if (r.service === "ga4") {
      if (validateOnly) return {};
      const res = await retryTransient(() => writeGa(this.ga, r.operations as GaOp[]), repeatable);
      return { inverse: gaInverseAfterApply(r, res), note: gaNoteAfterApply(res) };
    }
    const res = await retryTransient(() => this.ads.mutate(target, (r as ResolvedChange).service, r.operations,
      { loginCustomerId: login, ...(validateOnly ? { validateOnly: true } : {}) }), validateOnly || repeatable);
    if (validateOnly) return {};
    return { inverse: inverseAfterApply(r, (res.results ?? []).map((n) => n.resourceName).filter((n): n is string => !!n)) };
  }

  async undo(proposalId: string) {
    const p = this.proposal(proposalId);
    if (p.status !== "applied") throw new Error(`Only applied proposals can be undone (${proposalId} is ${p.status}).`);
    if (this.deps.db.prepare("SELECT 1 FROM proposals WHERE undo_of = ? AND status = 'applied'").get(p.id)) {
      throw new Error(`Proposal ${proposalId} has already been undone.`);
    }
    const outcomes = JSON.parse(p.result ?? "[]") as Outcome[];
    const inverses = outcomes.map((o) => o.inverse).filter((x): x is AnyChange => !!x).reverse();
    if (!inverses.length) throw new Error("Nothing to undo: none of the changes in that proposal altered the account.");
    return this.propose(p.customer_id, inverses, p.id);
  }

  discard(proposalId: string) {
    const p = this.proposal(proposalId);
    if (p.status !== "proposed") throw new Error(`Proposal ${proposalId} is ${p.status}; only open proposals can be discarded.`);
    this.deps.db.prepare("UPDATE proposals SET status = 'discarded' WHERE id = ?").run(p.id);
    return { proposal_id: p.id, status: "discarded" };
  }

  history(customerId: string | undefined, limit: number) {
    const rows = (customerId
      ? this.deps.db.prepare("SELECT * FROM proposals WHERE user_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(this.user.id, bareCid(customerId), limit)
      : this.deps.db.prepare("SELECT * FROM proposals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(this.user.id, limit)) as ProposalRow[];
    return rows.map((p) => ({
      proposal_id: p.id, customer_id: p.customer_id, status: p.status, summary: p.summary,
      proposed_at: new Date(p.created_at * 1000).toISOString(),
      applied_at: p.applied_at ? new Date(p.applied_at * 1000).toISOString() : null,
      undo_of: p.undo_of,
      results: p.result ? publicResults(JSON.parse(p.result) as Outcome[]) : undefined,
      ...(p.status === "applied" && !p.undo_of && measurable(p.changes, p.result)
        ? { change_results: (p.applied_at ?? 0) <= now() - (MIN_DAYS + 1) * 86400 ? "ready: call change_results"
          : isDemo(p.customer_id) ? "ready (demo): call change_results"
          : `from ${isoDay(((p.applied_at ?? 0) + (MIN_DAYS + 1) * 86400) * 1000)}` }
        : {}),
    }));
  }

  /**
   * What applied Google Ads changes did, before vs after (results.ts has the method). The latest `limit` measurable
   * proposals on the account, or one by id. The demo shows results right away, as if 14 days had passed.
   */
  async changeResults(customerId: string, proposalId: string | undefined, limit: number) {
    const a = await this.account(customerId);
    const demo = isDemo(a.customerId), cur = a.currency;
    const rows = (proposalId
      ? this.deps.db.prepare("SELECT * FROM proposals WHERE id = ? AND user_id = ? AND customer_id = ?").all(proposalId, this.user.id, a.customerId)
      : this.deps.db.prepare("SELECT * FROM proposals WHERE user_id = ? AND customer_id = ? AND status = 'applied' AND undo_of IS NULL ORDER BY applied_at DESC, rowid DESC LIMIT 200")
        .all(this.user.id, a.customerId)) as ProposalRow[];
    if (proposalId && !rows.length) throw new Error(`No proposal ${proposalId} on account ${a.customerId} for this user. change_history lists them.`);
    const undone = new Set((this.deps.db.prepare("SELECT undo_of FROM proposals WHERE user_id = ? AND status = 'applied' AND undo_of IS NOT NULL")
      .all(this.user.id) as { undo_of: string }[]).map((r) => r.undo_of));
    const tz = a.timeZone ?? "UTC", today = localDay(now(), tz);

    const ready: { p: ProposalRow; w: Windows; t: ReturnType<typeof targets> }[] = [], waiting: object[] = [], skipped: object[] = [];
    for (const p of rows) {
      if (p.status !== "applied" || p.undo_of) { skipped.push({ proposal_id: p.id, why: p.undo_of ? "it's an undo" : `it was ${p.status}, not applied` }); continue; }
      if (undone.has(p.id)) { if (proposalId) skipped.push({ proposal_id: p.id, why: "it was undone" }); continue; }
      const t = targets(JSON.parse(p.changes), JSON.parse(p.result ?? "[]"));
      if (!t.measured.length) { if (proposalId) skipped.push({ proposal_id: p.id, why: "none of its changes has a before/after measure", not_measured: t.notMeasured }); continue; }
      const w = windows(demo ? addDays(today, -15) : localDay(p.applied_at ?? 0, tz), today);
      if ("readyOn" in w) { waiting.push({ proposal_id: p.id, summary: p.summary.split("\n")[0], results_from: w.readyOn }); continue; }
      if (ready.length < limit) ready.push({ p, w, t });
    }

    const ctx: ResultsCtx = { read: (q: string) => this.ads.search(a.customerId, q, a.loginCustomerId), demo, today };
    const results = await mapLimited(ready, async ({ p, w, t }) => { const log = await this.changeLogFor(ctx, w); return {
      proposal_id: p.id,
      applied_at: new Date((p.applied_at ?? 0) * 1000).toISOString(),
      days_compared: w.days,
      before_window: `${w.before[0]} to ${w.before[1]}`,
      after_window: `${w.after[0]} to ${w.after[1]}`,
      changes: await Promise.all(t.measured.map(async (m) => {
        try {
          const r = await this.measureChange(ctx, m, w) as { before?: Metrics; after: Metrics; campaigns: string[]; context?: { before: Metrics; after: Metrics }; extra?: object };
          const o = log.window && r.campaigns.length ? overlaps(log.rows, new Set(r.campaigns), log.window) : { notable: [], other: 0 };
          return {
            change: m.describe, measure: m.kind, ...(r.extra ?? {}),
            ...(r.before ? { before: shown(r.before) } : {}), [m.kind === "new" ? "since" : "after"]: shown(r.after),
            ...(r.context ? { rest_of_campaign: { before: shown(r.context.before), after: shown(r.context.after) } } : {}),
            ...(o.notable.length || o.other ? { also_changed_after: { notable: o.notable, other_changes: o.other } } : {}),
            reading: reading(m, w.days, cur, r.before ?? zero(), r.after, r.context) + overlapNote(o),
          };
        } catch (e) {
          return { change: m.describe, measure: m.kind, error: `Couldn't read it from Google: ${(e as Error).message}` };
        }
      })),
      ...(t.notMeasured.length ? { not_measured: t.notMeasured } : {}),
      ...(log.note ? { change_log_note: log.note } : {}),
    }; }, 3);
    // Shown now, so no note raises them again (result-notes.ts); a note that came first keeps its record.
    if (!demo) try { markNoted(this.deps.db, this.user.id, ready.map(({ p }) => ({ proposal_id: p.id, customer_id: p.customer_id })), "change_results"); }
    catch (e) { reportError(e, "change_results note"); }

    return {
      account: { customer_id: a.customerId, name: a.name, currency: cur, time_zone: tz },
      ...demoNote(a.customerId),
      ...(demo ? { demo_timing: "The demo shows results right away, as if the changes were applied 15 days ago." } : {}),
      results,
      ...(waiting.length ? { waiting: waiting.slice(0, 10) } : {}),
      ...(skipped.length ? { skipped } : {}),
      ...(!results.length && !waiting.length && !skipped.length
        ? { note: "No applied changes with a before/after measure on this account yet. Negative keywords, pauses, budgets, bid strategies and new campaigns, ad groups and keywords are measured." }
        : {}),
      caveats: CAVEATS,
    };
  }

  /** One measured change's before and after (results.ts targets), read from Google for the windows `w`. */
  private async measureChange(ctx: ResultsCtx, t: Target, w: Windows) {
    const both = async (q: (range: string) => string) => {
      const before = await ctx.read(q(between(w.before)));
      return { before, after: ctx.demo ? before : await ctx.read(q(between(w.after))) };
    };
    if (t.kind === "blocked") {
      const scope = t.campaigns ? ` AND campaign.id IN (${t.campaigns.join(", ")})` : t.adGroup ? ` AND ad_group.id = ${t.adGroup}` : "";
      const r = await both((d) => `SELECT campaign.id, search_term_view.search_term, metrics.cost_micros, metrics.clicks, metrics.conversions FROM search_term_view WHERE ${d}${scope}`);
      const hit = (x: any) => t.negatives.some((n) => blocks(String(x.searchTermView?.searchTerm ?? ""), n));
      const before = sumRows(r.before, hit), after = ctx.demo ? zero() : sumRows(r.after, hit);
      const terms = new Map<string, number>();
      for (const x of r.before.filter(hit)) terms.set(x.searchTermView.searchTerm, (terms.get(x.searchTermView.searchTerm) ?? 0) + micros(x.metrics?.costMicros));
      const top = [...terms].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([search_term, cost]) => ({ search_term, cost: round(cost) }));
      const campaigns = t.campaigns ?? (t.adGroup ? [...new Set(r.before.concat(r.after).map((x) => String(x.campaign?.id)).filter((x) => x !== "undefined"))] : []);
      return { before, after, campaigns, extra: top.length ? { top_blocked_searches_before: top } : {} };
    }
    if (t.kind === "stopped") {
      const fields = "campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions";
      const q = t.level === "keyword" ? (d: string) => `SELECT ${fields} FROM keyword_view WHERE ${d} AND ad_group.id = ${t.adGroup} AND ad_group_criterion.criterion_id = ${t.id}`
        : t.level === "ad_group" ? (d: string) => `SELECT ${fields} FROM ad_group WHERE ${d} AND ad_group.id = ${t.id}`
        : t.level === "ad" ? (d: string) => `SELECT ${fields} FROM ad_group_ad WHERE ${d} AND ad_group.id = ${t.adGroup} AND ad_group_ad.ad.id = ${t.id}`
        : (d: string) => `SELECT ${fields} FROM campaign WHERE ${d} AND campaign.id = ${t.id}`;
      const r = await both(q);
      const before = sumRows(r.before), after = ctx.demo ? zero() : sumRows(r.after);
      const camp = r.before[0]?.campaign?.id ?? r.after[0]?.campaign?.id;
      if (t.level === "campaign" || !camp) return { before, after, campaigns: t.level === "campaign" ? [t.id] : [] };
      const c = await both((d) => `SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM campaign WHERE ${d} AND campaign.id = ${camp}`);
      const cb = sumRows(c.before), ca = ctx.demo ? cb : sumRows(c.after);
      return { before, after, campaigns: [String(camp)], context: { before: minus(cb, before), after: minus(ca, after) } };
    }
    if (t.kind === "campaign") {
      const r = await both((d) => `SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.clicks, metrics.conversions FROM campaign WHERE ${d} AND campaign.id = ${t.campaign}`);
      return { before: sumRows(r.before), after: sumRows(r.after), campaigns: [t.campaign], extra: r.before[0]?.campaign?.name ? { campaign: r.before[0].campaign.name } : {} };
    }
    // New: only the after window means anything. Keywords are "<ad group>~<criterion>" pairs.
    const ids = t.ids.map((x) => x.split("~"));
    const q = t.level === "campaign" ? `SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM campaign WHERE ${between(w.after)} AND campaign.id IN (${t.ids.join(", ")})`
      : t.level === "ad_group" ? `SELECT campaign.id, ad_group.id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM ad_group WHERE ${between(w.after)} AND ad_group.id IN (${t.ids.join(", ")})`
      : `SELECT campaign.id, ad_group.id, ad_group_criterion.criterion_id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM keyword_view WHERE ${between(w.after)} AND ad_group_criterion.criterion_id IN (${ids.map((x) => x[1]).join(", ")})`;
    const pairs = new Set(t.ids);
    const rs = (await ctx.read(q)).filter((r) => t.level !== "keyword" || pairs.has(`${r.adGroup?.id}~${r.adGroupCriterion?.criterionId}`));
    return { before: undefined, after: sumRows(rs), campaigns: t.level === "campaign" ? t.ids : [...new Set(rs.map((r) => String(r.campaign?.id)))] };
  }

  /** Google's change log for a result's after window: other changes to the same campaigns (results.ts overlaps). */
  private async changeLogFor(ctx: ResultsCtx, w: Windows) {
    if (ctx.demo) return { rows: [] as any[], window: null as [string, string] | null, note: undefined as string | undefined };
    const cw = changeLogWindow(w.after, ctx.today);
    if (!cw) return { rows: [], window: null, note: "Google's change log only reaches back 30 days, so other changes in this after window can't be checked." };
    const rows = await ctx.read(changeLogQuery(cw)).catch(() => null);
    if (!rows) return { rows: [], window: null, note: "Couldn't read Google's change log, so other changes in the after window weren't checked." };
    return { rows, window: cw, note: cw[0] > w.after[0] ? `Other changes checked from ${cw[0]}: Google's change log only reaches back 30 days.` : undefined };
  }

  private forgetGoogle(how: DisconnectHow, detail?: string | null): void {
    endConnection(this.deps.db, this.user.id, how, detail);
    clearGoogleCache(this.user.id);
  }

  private proposal(id: string): ProposalRow {
    const p = this.deps.db.prepare("SELECT * FROM proposals WHERE id = ? AND user_id = ?").get(id, this.user.id) as ProposalRow | undefined;
    if (!p) throw new Error(`No proposal ${id} for this user.`);
    return p;
  }

  /**
   * What disconnecting does to the user's own Stripe subscription: it stops renewing (billing.ts cancelOnDisconnect, 2026-12-28).
   * Null without one (Free, complimentary, on a teammate's plan).
   */
  planAfterDisconnect(): string | null {
    const s = this.deps.db.prepare(`SELECT plan, sub_period_end ends, coalesce(sub_cancel_at_end, 0) cancel, sub_past_due_at due FROM users WHERE id = ? AND ${payingSql()}`)
      .get(this.user.id) as { plan: Plan; ends: number | null; cancel: number; due: number | null } | undefined;
    if (!s) return null;
    const name = planLabel(s.plan), on = s.ends && s.ends > now() ? dateLabel(s.ends) : null;
    if (s.due) return `Disconnecting also cancels your ${name} plan right away, and the payment that failed won't be tried again.`;
    return s.cancel ? `Your ${name} plan is already canceled: it ends ${on ? `on ${on}` : "with the period you paid for"} and won't renew.`
      : `Disconnecting also cancels your ${name} plan: you keep it until ${on ?? "the end of the period you paid for"}, and it won't renew.`;
  }

  /** What disconnecting did to it. */
  private planDisconnected(c: DisconnectCancel | null | undefined): string | null {
    if (!c) return null;
    const name = planLabel(c.plan), ends = c.ends && c.ends > now() ? `on ${dateLabel(c.ends)}` : "with the period you paid for";
    const keep = ` To keep it, connect again, then sign in at ${this.deps.baseUrl}/account and choose Manage billing before it ends.`;
    return c.state === "ended" ? `Your ${name} plan has ended, and you won't be charged again.`
      : c.state === "already" ? `Your ${name} plan was already canceled: it ends ${ends} and won't renew.`
      : c.state === "scheduled" ? `Your ${name} plan is canceled: it ends ${ends} and won't renew.${keep}`
      : `Your ${name} plan isn't canceled yet: our payment provider didn't confirm it. We'll keep trying every hour. To cancel it yourself, sign in at ${this.deps.baseUrl}/account and choose Manage billing.`;
  }

  /** Revoke at Google, forget the refresh token and every token we issued. Change history is kept. */
  async disconnect(how: "tool" | "account_page" = "tool") {
    if (this.user.enc_refresh) await revokeGoogleToken(decrypt(this.deps.encryptionKey, this.user.enc_refresh));
    this.forgetGoogle(how);
    this.deps.db.prepare("DELETE FROM tokens WHERE user_id = ?").run(this.user.id);
    // Last, and it never throws: a Stripe failure must not leave them connected.
    const subscription = this.planDisconnected(await this.deps.cancelPlan?.(this.user.id));
    return { disconnected: true, ...(subscription ? { subscription } : {}), note: `Google access revoked and stored credentials deleted.${subscription ? " Tell the user what `subscription` says about their plan." : ""} To delete your change history too, email adam@camberstack.io.` };
  }
}

/** What the caller named; either left out means "work it out" (keyword-target.ts). */
interface KeywordPlanOpts { location_ids?: string[]; language_id?: string; months?: number }

/** The keyword tools answer with one object per keyword up to this many, a compact table above it. */
const COMPACT_OVER = 100;

/**
 * Keyword Planner returns the last 12 months unless asked for a range; it keeps 4 years. `months` ends at last month
 * (Google returns only the months it has, so a month it hasn't finished counting is just left out).
 */
function historyRange(months?: number) {
  if (!months) return {};
  const today = new Date();
  const ym = (back: number) => {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1));
    return { year: d.getUTCFullYear(), month: MONTHS[d.getUTCMonth()] };
  };
  return { historicalMetricsOptions: { yearMonthRange: { start: ym(months), end: ym(1) } } };
}

type KeywordRow = ReturnType<typeof keywordRow> & { monthly: Record<string, number> };
/** A big list as objects repeats every field name per row and floods the AI's context: one header, then arrays. */
function compactRows(rows: KeywordRow[]) {
  const months = [...new Set(rows.flatMap((r) => Object.keys(r.monthly)))].sort();
  return {
    columns: ["keyword", "avg_monthly_searches", "competition", "competition_index", "bid_low", "bid_high", "in_account", "monthly"],
    months,
    rows: rows.map((r) => [r.keyword, r.avg_monthly_searches, r.competition, r.competition_index, r.top_of_page_bid.low, r.top_of_page_bid.high,
      (r as { in_account?: string }).in_account ?? null, months.map((m) => r.monthly[m] ?? null)]),
  };
}

/** Keyword Planner's targeting fields; no language means every language. */
const plannerTarget = (t: PlanTarget) => ({
  ...(t.language_id ? { language: `languageConstants/${t.language_id}` } : {}),
  ...(t.location_ids.length ? { geoTargetConstants: t.location_ids.map((id) => `geoTargetConstants/${id}`) } : {}),  // none: worldwide
  keywordPlanNetwork: "GOOGLE_SEARCH",
});

/** One Keyword Planner result, bids in the account's currency; `metrics` is keywordIdeaMetrics or keywordMetrics. */
function keywordRow(text: string, metrics: any, have: Map<string, "keyword" | "negative">) {
  const bid = (m: unknown) => (m == null ? null : round(micros(m)));
  const inAccount = have.get(String(text).toLowerCase());
  return {
    keyword: String(text),
    avg_monthly_searches: metrics?.avgMonthlySearches == null ? null : Number(metrics.avgMonthlySearches),
    competition: metrics?.competition ?? null,
    /** 0-100: the share of ad slots filled for this keyword, finer than LOW/MEDIUM/HIGH. */
    competition_index: metrics?.competitionIndex == null ? null : Number(metrics.competitionIndex),
    top_of_page_bid: { low: bid(metrics?.lowTopOfPageBidMicros), high: bid(metrics?.highTopOfPageBidMicros) },
    ...(inAccount ? { in_account: inAccount } : {}),
  };
}

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
/** Monthly searches as { "2026-08": 1900, ... }, oldest first: the last 12 months, or the range asked for. */
function monthly(volumes: { year?: number | string; month?: string; monthlySearches?: number | string }[] | undefined) {
  return Object.fromEntries((volumes ?? []).map((v) =>
    [`${v.year}-${String(MONTHS.indexOf(v.month ?? "") + 1).padStart(2, "0")}`, Number(v.monthlySearches ?? 0)]));
}

/**
 * Search Console's window: its last ~2 days are still incomplete, so it ends 3 days ago. The overlap tool reads the
 * Ads side over the same dates, so the two sides compare like for like.
 */
function searchConsoleWindow(days: number, fresh = false): { start: string; end: string } {
  const d = Math.max(1, Math.min(480, Math.floor(days)));
  const end = Date.now() - (fresh ? 1 : 3) * DAY;
  return { start: isoDay(end - (d - 1) * DAY), end: isoDay(end) };
}

export interface ScWindowOpts { days: number; start_date?: string; end_date?: string; fresh?: boolean }
interface ScFilterOpts { query_contains?: string; page_contains?: string; query_regex?: string; exclude_query_regex?: string; page_regex?: string }
const SC_MAX_ROWS = 100_000;
const FRESH_NOTE = "The window includes the last 2-3 days, which Google is still filling in, so recent days read low.";
const dataState = (fresh?: boolean): { dataState?: "all" } => (fresh ? { dataState: "all" } : {});
const DAY = 86_400_000;
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * The window a Search Console tool reads: the last `days` days ending 3 days ago (or yesterday with fresh data), with
 * start_date and/or end_date overriding either end; a lone end_date counts `days` back from it. Google keeps about 16
 * months, so a longer span starts 480 days before its end (each result echoes its window). Models asked for "since
 * launch" or "all time" and got refusals in a row (prod, 2026-11).
 */
function scWindow(o: ScWindowOpts): { start: string; end: string } {
  if (!o.start_date && !o.end_date) return searchConsoleWindow(o.days, o.fresh);
  const end = o.end_date ?? searchConsoleWindow(1, o.fresh).end;
  const b = Date.parse(end);
  const a = o.start_date ? Date.parse(o.start_date) : b - (Math.max(1, Math.floor(o.days)) - 1) * DAY;
  if (Number.isNaN(a) || Number.isNaN(b)) throw new Error("start_date and end_date must be real dates, YYYY-MM-DD.");
  if (a > b) throw new Error("start_date is after end_date.");
  return { start: isoDay(Math.max(a, b - 479 * DAY)), end };
}

/** The same number of days immediately before a window. */
function priorWindow(w: { start: string; end: string }): { start: string; end: string } {
  const len = Date.parse(w.end) - Date.parse(w.start);
  const end = Date.parse(w.start) - DAY;
  return { start: isoDay(end - len), end: isoDay(end) };
}

/** Text and regex filters; regexes use Google's RE2 syntax, case-sensitive unless prefixed with (?i). */
function scFilters(o: ScFilterOpts) {
  return [
    ...(o.query_contains ? [{ dimension: "query", operator: "contains", expression: o.query_contains }] : []),
    ...(o.page_contains ? [{ dimension: "page", operator: "contains", expression: o.page_contains }] : []),
    ...(o.query_regex ? [{ dimension: "query", operator: "includingRegex", expression: o.query_regex }] : []),
    ...(o.exclude_query_regex ? [{ dimension: "query", operator: "excludingRegex", expression: o.exclude_query_regex }] : []),
    ...(o.page_regex ? [{ dimension: "page", operator: "includingRegex", expression: o.page_regex }] : []),
  ];
}

/** scFilters as the request's dimensionFilterGroups, or nothing when there are none. */
function filterGroups(o: ScFilterOpts) {
  const filters = scFilters(o);
  return filters.length ? { dimensionFilterGroups: [{ filters }] } : {};
}

interface TrendRow {
  key: string; impressions: number; prior_impressions: number; impressions_change: number; impressions_pct: number | null;
  clicks: number; prior_clicks: number; position: number | null; prior_position: number | null; position_change: number | null;
  state?: "new" | "lost";
}
/** Per-key comparison of two windows; keys under minImpressions in both are noise (1 -> 3 is +200% and means nothing). */
function diffWindows(cur: SearchAnalyticsRow[], prev: SearchAnalyticsRow[], minImpressions: number): TrendRow[] {
  const c = new Map(cur.map((r) => [r.keys[0] ?? "", r])), p = new Map(prev.map((r) => [r.keys[0] ?? "", r]));
  const out: TrendRow[] = [];
  for (const key of new Set([...c.keys(), ...p.keys()])) {
    const a = c.get(key), b = p.get(key);
    const ai = a?.impressions ?? 0, bi = b?.impressions ?? 0;
    if (Math.max(ai, bi) < minImpressions) continue;
    const pos = (r?: SearchAnalyticsRow) => (r && r.impressions ? round1(r.position) : null);
    out.push({
      key, impressions: ai, prior_impressions: bi, impressions_change: ai - bi, impressions_pct: pct(ai, bi),
      clicks: a?.clicks ?? 0, prior_clicks: b?.clicks ?? 0, position: pos(a), prior_position: pos(b),
      position_change: ai && bi ? round1(a!.position - b!.position) : null,
      ...(bi === 0 ? { state: "new" as const } : ai === 0 ? { state: "lost" as const } : {}),
    });
  }
  return out;
}

/** Typical organic CTR by position (blended desktop and mobile); used only to rank opportunities. */
const CTR_BY_POSITION = [0.28, 0.15, 0.10, 0.07, 0.05, 0.04, 0.032, 0.026, 0.022, 0.019];
const ctrAt = (pos: number) => (pos <= 10 ? CTR_BY_POSITION[Math.max(1, Math.round(pos)) - 1]! : pos <= 20 ? 0.010 : 0.005);
const QUESTION = /^(how|what|why|when|where|which|who|can|do|does|is|are|should|will)\b|\bvs\b|alternative|best|free|cost|price/i;

/** Google fills fields it has no answer for with *_UNSPECIFIED (e.g. a never-crawled URL's fetch state); report those as null. */
const known = (v?: string) => (v && !v.endsWith("_UNSPECIFIED") ? v : null);

function inspectionRow(url: string, r: UrlInspection) {
  const s = r.indexStatusResult ?? {};
  const items = (r.richResultsResult?.detectedItems ?? []).flatMap((d) => (d.items ?? [{}]).map((it) => {
    const issues = it.issues ?? [];
    return { type: d.richResultType, severity: issues.some((x) => x.severity === "ERROR") ? "ERROR" : issues.length ? "WARNING" : "VALID",
      issues: issues.map((x) => x.issueMessage) };
  }));
  return {
    url, indexed: s.verdict === "PASS", coverage_state: s.coverageState ?? null, last_crawl: s.lastCrawlTime ?? null,
    robots_txt: known(s.robotsTxtState), indexing_allowed: known(s.indexingState), fetch: known(s.pageFetchState),
    google_canonical: s.googleCanonical ?? null, declared_canonical: s.userCanonical ?? null,
    ...(s.googleCanonical && s.userCanonical && s.googleCanonical !== s.userCanonical ? { canonical_mismatch: true } : {}),
    crawled_as: known(s.crawledAs), ...(s.sitemap?.length ? { in_sitemaps: s.sitemap } : {}),
    ...(s.referringUrls?.length ? { referring_urls: s.referringUrls.slice(0, 5) } : {}),
    structured_data: r.richResultsResult ? { verdict: r.richResultsResult.verdict ?? null, items } : null,
  };
}

const organicMetrics = (r: SearchAnalyticsRow) => ({
  clicks: r.clicks, impressions: r.impressions, ctr_pct: round(r.ctr * 100), position: round1(r.position),
});

function dateRange(days: number): string {
  const d = Math.max(1, Math.min(365, Math.floor(days)));
  const end = Date.now() - DAY;                            // yesterday: today is partial
  return `segments.date BETWEEN '${isoDay(end - (d - 1) * DAY)}' AND '${isoDay(end)}'`;
}

/**
 * AIs reach for DURING LAST_90_DAYS, which Google rejects (INVALID_VALUE_WITH_DURING_OPERATOR): it only has
 * LAST_7/14/30_DAYS. Run any other LAST_N_DAYS as the same window in explicit dates instead of failing.
 */
export function expandDuring(query: string): { query: string; rewrote: string[] } {
  const rewrote: string[] = [];
  const q = query.replace(/([\w.]+)\s+DURING\s+LAST_(\d+)_DAYS\b/gi, (m, field: string, n: string) => {
    if (["7", "14", "30"].includes(n)) return m;
    const r = dateRange(Number(n)).replace(/^segments\.date/, field);
    rewrote.push(`LAST_${n}_DAYS as ${r}`);
    return r;
  });
  return { query: q, rewrote };
}

/**
 * Fields the API dropped for a renamed one, which models still write from older docs: sent as is they can only fail
 * (UNRECOGNIZED_FIELD), so they're renamed before the query goes out, like expandDuring. Only exact one-to-one renames
 * belong here; a field that moved somewhere with a different shape (url_expansion_opt_out) gets a hint instead.
 */
const RENAMED_FIELDS: Record<string, string> = {
  "campaign.start_date": "campaign.start_date_time",
  "campaign.end_date": "campaign.end_date_time",
};
export function renameFields(query: string): { query: string; renamed: string[] } {
  const renamed: string[] = [];
  let q = query;
  for (const [old, now] of Object.entries(RENAMED_FIELDS)) {
    const re = new RegExp(`\\b${old.replace(".", "\\.")}\\b`, "g");
    if (re.test(q)) { q = q.replace(re, now); renamed.push(`${old} as ${now}`); }
  }
  return { query: q, renamed };
}

/** Fields Google says a GAQL query must also SELECT (EXPECTED_REFERENCED_FIELD_IN_SELECT_CLAUSE), from its error body. */
export function missingSelectFields(body: string): string[] {
  try {
    const j = JSON.parse(body);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    return (e?.details ?? []).flatMap((d: any) => d.errors ?? [])
      .filter((d: any) => d.errorCode?.queryError === "EXPECTED_REFERENCED_FIELD_IN_SELECT_CLAUSE")
      .map((d: any) => /'([a-z_]+(?:\.[a-z0-9_]+)+)'/.exec(String(d.message ?? ""))?.[1])
      .filter((f: string | undefined): f is string => !!f);
  } catch {
    return [];
  }
}

/** Google's "try again" answers (503 UNAVAILABLE): retried once, after a second, when `safe` says repeating can't duplicate anything. */
async function retryTransient<T>(fn: () => Promise<T>, safe: boolean): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!safe || !/\b503\b|UNAVAILABLE/.test((e as Error).message)) throw e;
    await new Promise((r) => setTimeout(r, 1000));
    return fn();
  }
}

/** Two decimals, for money and fractional conversions. */
const round = (n: number) => Math.round(n * 100) / 100;
/** What change_results reads with: the account's Google Ads search, whether it's the demo, and today in its time zone. */
type ResultsCtx = { read: (q: string) => Promise<any[]>; demo: boolean; today: string };
/** Cost, clicks and conversions summed over the rows `keep` accepts. */
const sumRows = (rs: any[], keep: (r: any) => boolean = () => true) => rs.filter(keep).reduce((m, r) => add(m, r), zero());
/** The account line at the top of a report. */
const accountHead = (a: Account) => ({ customer_id: a.customerId, name: a.name, currency: a.currency });
const round1 = (n: number) => Math.round(n * 10) / 10;
/** Change from b to a in percent; null with no base. */
const pct = (a: number, b: number) => (b > 0 ? round(((a - b) / b) * 100) : null);

/** Sum rows' cost, clicks and conversions per key (Google returns one row per segment); `add` sums any extra metrics. */
function aggregate<T extends { cost: number; clicks: number; conversions: number }>(
  rows: any[], key: (r: any) => string, init: (r: any) => T, add?: (e: T, r: any) => void,
): T[] {
  const m = new Map<string, T>();
  for (const r of rows) {
    const k = key(r);
    const e = m.get(k) ?? init(r);
    e.cost += micros(r.metrics?.costMicros);
    e.clicks += Number(r.metrics?.clicks ?? 0);
    e.conversions += Number(r.metrics?.conversions ?? 0);
    add?.(e, r);
    m.set(k, e);
  }
  return [...m.values()];
}
