/**
 * Google Analytics 4: reports (what happened on the site after the click) and the property reads the setup changes
 * (ga4-changes.ts) need. Its scopes are asked for at sign-in, as an untickable box; the first call without
 * them returns a personal /connect/analytics link (grant.ts) that adds them to the user's existing connection.
 *
 * The demo property (DEMO_PROPERTY) answers the same calls with sample data, like the demo Ads account and site.
 */
import type { DB } from "./db.js";
import { loadDemoState, saveDemoState } from "./db.js";
import { NotGrantedError, fetchGoogle, googleMessage, scopeMissing } from "./google.js";
import { allPages, withPage } from "./paging.js";

const ADMIN_API = "https://analyticsadmin.googleapis.com/v1beta";
const DATA_API = "https://analyticsdata.googleapis.com/v1beta";
export const DEMO_PROPERTY = "000000001";
const DEMO_NOTE = "Sample data from Camberstack's demo Google Analytics property (a fictional plumbing business), not a real property.";

export interface Property { property_id: string; name: string; account: string; account_id: string }
interface GaAccount { account_id: string; name: string }
interface ReportRequest {
  startDate: string;
  endDate: string;
  dimensions: string[];
  metrics: string[];
  /** Only rows whose `dimension` contains `value` (case-insensitive). */
  filter?: { dimension: string; value: string };
  /** A requested metric (highest first) or dimension (A to Z, dates oldest first); defaults to the first metric. */
  orderBy?: string;
  limit: number;
}
export interface Report { rows: Record<string, string | number>[]; row_count: number }

/** The GA4 calls the tools make; the demo property answers the same ones. */
export type Analytics = {
  /** Every account this login can see (including ones with no property yet) and every property in them. */
  summaries(): Promise<{ accounts: GaAccount[]; properties: Property[] }>;
  runReport(propertyId: string, req: ReportRequest): Promise<Report>;
  /** The property's own dimension and metric names (Data API getMetadata: standard ones plus its custom definitions). */
  fields?(propertyId: string): Promise<{ dimensions: string[]; metrics: string[] }>;
  /** An Admin API call by path under v1beta, e.g. GET properties/123/keyEvents. Writes go through ga4-changes.ts only. */
  admin(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object): Promise<any>;
};

/**
 * At most `max` Data API calls in flight per property, across every user and session; the rest queue. The Data API
 * caps concurrent requests per property (10 on standard properties) and answers over it with 429 "Exhausted concurrent
 * requests quota". On 2026-11-13, while Google's Data API was slow, ChatGPT sent nine analytics_report calls at once:
 * four hung 62s and came back 429, and every retry over the next two minutes hit the same 429, so the session ended on it.
 */
export class PropertySlots {
  private live = new Map<string, { n: number; waiting: (() => void)[] }>();
  constructor(private max: number) {}

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let s = this.live.get(key);
    if (!s) { s = { n: 0, waiting: [] }; this.live.set(key, s); }
    if (s.n >= this.max) await new Promise<void>((r) => s!.waiting.push(r));
    else s.n++;
    try { return await fn(); }
    finally {
      const next = s.waiting.shift();
      if (next) next();  // the slot passes straight to the next in line
      else if (--s.n === 0) this.live.delete(key);
    }
  }
}
const dataSlots = new PropertySlots(4);

/** Appended to a 429 that survived its retry, so the AI waits and runs reports one at a time instead of firing again. */
const QUOTA_HINT = " → Google Analytics is limiting reports on this property right now (too many at once, or its hourly quota)."
  + " Wait a minute, then run reports one at a time; if it persists, the hourly quota is used up and resets within the hour.";

/** Appended to a Data API 5xx that took ~60s: Google's front end gave up waiting on the report (prod, 2026-11-13: 22 of 74
 *  reports, 6 users, intermittent, the same users' other reports fast). Its body is an HTML error page, useless to the AI. */
const SLOW_HINT = " → Google Analytics gave up on this report after about a minute. That is on Google's side and comes and goes."
  + " Don't run the same report again unchanged: a lighter one usually returns. Use a shorter date range, fewer dimensions"
  + " (detailed ones like pagePath, landingPage or date multiply the work) or a lower limit, and run reports one at a time.";

/** A GA4 403 on a property this login can't read, or can't change: the user's situation, not a bug (sentry.ts). */
export class GaPermissionError extends Error {}

/**
 * Appended to a GA4 403 "permission" on a property. Google's text ("The caller does not have permission") gave the AI no
 * way forward: 3 users 2026-12-07 → 12-10, one session ended on it, one AI had called analytics_setup on a property it never
 * listed. Reads the login's properties and says which case it is.
 */
export function permissionHint(propertyId: string, write: boolean, listed: Property[] | null): string {
  const access = "access comes from an Administrator of that property adding this Google account in Google Analytics (Admin → Property access management)";
  const own = listed?.find((p) => p.property_id === propertyId);
  if (own) {
    return ` → this Google login can open property ${propertyId} ("${own.name}"), but its role there doesn't allow this`
      + (write ? " (changes need the Editor role or above)" : "")
      + ": an Administrator of that property raises this Google account's role in Google Analytics (Admin → Property access management).";
  }
  const names = (listed ?? []).slice(0, 10).map((p) => `${p.property_id} "${p.name}"`);
  const more = listed && listed.length > 10 ? `, and ${listed.length - 10} more` : "";
  return ` → this Google login can't read property ${propertyId}.`
    + (listed === null ? " Use a property_id exactly as analytics_properties lists it."
      : names.length ? ` The properties it can read: ${names.join(", ")}${more}. Use one of those; if the user meant another, ${access}.`
      : ` It can read no Google Analytics property at all: ${access}, or the user connects with the Google account that holds it.`);
}

/** One user's view of the GA4 Admin and Data APIs. */
export class AnalyticsClient implements Analytics {
  /** `quotaWaits`: how long a read waits before each retry of a 429, while the in-flight requests holding the quota finish. */
  constructor(private accessToken: () => Promise<string>, private grantLink: () => string | null, private f: typeof fetch = fetch,
    private quotaWaits: number[] = [10_000], private slots: PropertySlots = dataSlots) {}

  private async call(url: string, body?: object, method = body ? "POST" : "GET"): Promise<any> {
    // Reads retry a transient 5xx: the Admin API answers ~3% of analytics_setup's four parallel GETs with a 503 that the
    // same call clears seconds later (prod, 2026-10-14 → 11-03: 6 of 179, each followed by a success). Writes never retry.
    // Only a 5xx that came back fast: on 2026-11-13 the Data API answered 502 after ~60s, and two retries made each call 181s.
    const read = method === "GET" || url.startsWith(DATA_API);
    const property = url.startsWith(DATA_API) ? /properties\/(\d+)/.exec(url)?.[1] : undefined;
    const once = async () => {
      const started = Date.now();
      const res = await fetchGoogle(this.f, url, {
        method,
        headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { res, text: await res.text(), ms: Date.now() - started };
    };
    let res: Response, text: string, ms: number, quotaRetries = 0;
    for (let attempt = 0; ; attempt++) {
      ({ res, text, ms } = property ? await this.slots.run(property, once) : await once());
      if (read && res.status === 429 && quotaRetries < this.quotaWaits.length) {
        await new Promise((r) => setTimeout(r, this.quotaWaits[quotaRetries++]));
        continue;
      }
      if (!(read && attempt < 2 && ms < 10_000 && [500, 502, 503, 504].includes(res.status))) break;
      await new Promise((r) => setTimeout(r, 300 * 3 ** attempt));
    }
    if (!res.ok) {
      if (scopeMissing(res.status, text)) throw new NotGrantedError("analytics", this.grantLink(), method !== "GET" && url.startsWith(ADMIN_API));  // a report is a POST too
      const msg = /^\s*</.test(text) ? "Google returned a server error page with no details." : googleMessage(text);
      const named = /\/properties\/(\d+)/.exec(url)?.[1];
      if (res.status === 403 && named && /permission/i.test(msg)) {
        const listed = await this.summaries().then((s) => s.properties, () => null);
        throw new GaPermissionError(`Google Analytics API 403: ${msg}${permissionHint(named, !read, listed)}`);
      }
      const hint = res.status === 429 ? QUOTA_HINT : property && res.status >= 500 && ms >= 10_000 ? SLOW_HINT : "";
      throw new Error(`Google Analytics API ${res.status}: ${msg}${hint}`);
    }
    return text ? JSON.parse(text) : {};
  }

  async summaries(): Promise<{ accounts: GaAccount[]; properties: Property[] }> {
    const accounts: GaAccount[] = [], properties: Property[] = [];
    for (const a of await allPages((t) => this.call(withPage(`${ADMIN_API}/accountSummaries?pageSize=200`, t)), "accountSummaries")) {
      const account_id = String(a.account).replace("accounts/", "");
      accounts.push({ account_id, name: a.displayName });
      for (const p of a.propertySummaries ?? []) {
        properties.push({ property_id: String(p.property).replace("properties/", ""), name: p.displayName, account: a.displayName, account_id });
      }
    }
    return { accounts, properties };
  }

  admin(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object): Promise<any> {
    return this.call(`${ADMIN_API}/${path}`, body, method);
  }

  async runReport(propertyId: string, q: ReportRequest): Promise<Report> {
    const r = await this.call(`${DATA_API}/properties/${propertyId}:runReport`, {
      dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
      dimensions: q.dimensions.map((name) => ({ name })),
      metrics: q.metrics.map((name) => ({ name })),
      ...(q.filter ? { dimensionFilter: { filter: { fieldName: q.filter.dimension,
        stringFilter: { matchType: "CONTAINS", value: q.filter.value, caseSensitive: false } } } } : {}),
      orderBys: [q.orderBy && q.dimensions.includes(q.orderBy) && !q.metrics.includes(q.orderBy)
        ? { dimension: { dimensionName: q.orderBy }, desc: false } : { metric: { metricName: q.orderBy ?? q.metrics[0] }, desc: true }],
      limit: q.limit,
    });
    const dims = (r.dimensionHeaders ?? []).map((h: { name: string }) => h.name) as string[];
    const mets = (r.metricHeaders ?? []).map((h: { name: string; type: string }) => h) as { name: string; type: string }[];
    return {
      row_count: r.rowCount ?? 0,
      rows: (r.rows ?? []).map((row: any) => Object.fromEntries([
        ...dims.map((d, i) => [d, row.dimensionValues[i].value]),
        ...mets.map((m, i) => [m.name, num(row.metricValues[i].value, m.type)]),
      ])),
    };
  }

  async fields(propertyId: string): Promise<{ dimensions: string[]; metrics: string[] }> {
    const r = await this.call(`${DATA_API}/properties/${propertyId}/metadata`);
    const names = (xs?: { apiName: string }[]) => (xs ?? []).map((x) => x.apiName);
    return { dimensions: names(r.dimensions), metrics: names(r.metrics) };
  }
}

/** GA4 returns every metric as a string; rates and money to 4 and 2 decimals. */
function num(v: string, type: string): number {
  const n = Number(v);
  if (type === "TYPE_INTEGER") return Math.round(n);
  if (type === "TYPE_CURRENCY") return Math.round(n * 100) / 100;
  return Math.round(n * 10000) / 10000;
}

/** Sends the demo property's calls to the demo, everything else to Google. */
export function routedAnalytics(google: Analytics, demo: Analytics): Analytics {
  const isDemo = (path: string) => path.startsWith(`properties/${DEMO_PROPERTY}`);
  return {
    summaries: () => google.summaries(),
    runReport: (id, q) => (id === DEMO_PROPERTY ? demo.runReport(id, q) : google.runReport(id, q)),
    ...(google.fields ? { fields: (id: string) => (id === DEMO_PROPERTY ? Promise.reject(new Error("demo")) : google.fields!(id)) } : {}),
    admin: (method, path, body) => (isDemo(path) ? demo.admin(method, path, body) : google.admin(method, path, body)),
  };
}

// ---------------------------------------------------------------- what the tools return

const DAY = 86_400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * `days` up to yesterday (GA4's today is still filling in), with start_date and/or end_date overriding either end; a lone
 * end_date counts `days` back from it.
 */
function gaWindow(o: { days: number; start_date?: string; end_date?: string }): { startDate: string; endDate: string } {
  const endDate = o.end_date ?? ymd(Date.now() - DAY);
  const startDate = o.start_date ?? ymd(Date.parse(endDate) - (o.days - 1) * DAY);
  if (startDate > endDate) throw new Error("start_date is after end_date.");
  return { startDate, endDate };
}

/** Properties this login can read; the demo property only when there are none (or Analytics isn't granted). */
export async function listProperties(ga: Analytics) {
  const demo = [{ property_id: DEMO_PROPERTY, name: "DEMO: Northwind Plumbing (sample data)", account: "Demo", account_id: "demo" }];
  try {
    const { accounts, properties } = await ga.summaries();
    // The demo works by its ID for any login, but an AI shown only real properties told the user it didn't exist (2026-12-08,
    // recording the GA listing's demo). Name it beside the list, not in it, so real properties stay the list.
    if (properties.length) return { properties, accounts, demo_property: { ...demo[0], note: "Sample data. Works by its ID for any login; use it when the user asks about the demo." } };
    return { properties: demo, accounts, note: accounts.length
      ? "This login's Google Analytics account has no property yet, so the demo property (sample data) is offered. create_ga4_property "
        + "(through a proposal) can make one in an account listed here. Tell the user the data shown is a demo."
      : "This Google login has no Google Analytics account. The user creates one at analytics.google.com (Google requires accepting its "
        + "terms there); Camberstack can then add the property. Until then only the demo property (sample data) is offered: say so." };
  } catch (e) {
    if (!(e instanceof NotGrantedError)) throw e;
    return { properties: demo, not_granted: e.message, ...(e.link ? { grant_url: e.link } : {}),
      note: "Only the demo property is available until the user adds Google Analytics. Say so plainly and give them grant_url." };
  }
}

export async function report(ga: Analytics, propertyId: string, o: { days: number; start_date?: string; end_date?: string;
  dimensions: string[]; metrics: string[]; filter?: { dimension: string; contains: string }; order_by?: string; limit: number }) {
  // AIs ask for date order on trends (2026-10-23: three rejected calls), so a requested dimension sorts too.
  if (o.order_by && !o.metrics.includes(o.order_by) && !o.dimensions.includes(o.order_by))
    throw new Error(`order_by "${o.order_by}" isn't in this report. Use one of its metrics (${o.metrics.join(", ")})`
      + (o.dimensions.length ? ` or dimensions (${o.dimensions.join(", ")})` : "") + ", or add it to them.");
  const w = gaWindow(o);
  const r = await ga.runReport(propertyId, { ...w, dimensions: o.dimensions, metrics: o.metrics, limit: o.limit, orderBy: o.order_by,
    ...(o.filter ? { filter: { dimension: o.filter.dimension, value: o.filter.contains } } : {}) })
    // A missing grant passes through as itself: tools.ts turns it into a normal result with grant_url, and a rewrapped one
    // logged as a failure instead (prod #29821, 2026-11-18).
    .catch(async (e: Error) => { throw e instanceof NotGrantedError ? e : new Error(e.message + await fieldHint(ga, propertyId, e.message)); });
  return { property_id: propertyId, ...(propertyId === DEMO_PROPERTY ? { note: DEMO_NOTE } : {}), window: w, ...r };
}

/**
 * After GA4's "Field X is not a valid metric/dimension": the names this property really has that are closest to X, from its own
 * field list. Google's "Did you mean" is a spelling guess and was wrong, and an AI sent `purchases` five times in a row on its
 * word (it suggested purchaserRate; ecommercePurchases was meant, prod 2026-11-06). Empty when the list can't be read.
 */
async function fieldHint(ga: Analytics, propertyId: string, message: string): Promise<string> {
  const m = /Field (\S+) is not a valid (metric|dimension)/.exec(message);
  if (!m || !ga.fields) return "";
  const [, name, kind] = m as unknown as [string, string, "metric" | "dimension"];
  const all = await ga.fields(propertyId).catch(() => null);
  if (!all) return "";
  const pool = kind === "metric" ? all.metrics : all.dimensions;
  // Words of a name (camelCase, snake_case, customEvent:...). A real name scores 2 per asked word it has whole, 1 per word it
  // only contains a stem of: ecommercePurchases (has "purchases") ranks above purchaserRate (has "purchase").
  const words = (n: string) => n.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const asked = words(name).filter((w) => w.length >= 4);
  const score = (n: string) => {
    const has = words(n), low = n.toLowerCase();
    return asked.reduce((t, w) => t + (has.includes(w) ? 2 : low.includes(w.replace(/(es|s)$/, "")) ? 1 : 0), 0);
  };
  const close = pool.map((n) => ({ n, hits: score(n) }))
    .filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits || a.n.length - b.n.length).slice(0, 8).map((x) => x.n);
  // customEvent:/customUser:/customItem: names exist only as the property's registered custom definitions: list those instead.
  const scope = /^(custom(?:Event|User|Item)):/.exec(name)?.[1];
  if (scope) {
    const mine = pool.filter((n) => n.startsWith(`${scope}:`));
    // Camberstack registers either kind itself (ga4-changes.ts). Custom metrics are event-scoped only.
    const param = name.slice(scope.length + 1);
    const ok = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(param) && (kind === "dimension" || scope === "customEvent");
    const register = !ok ? ` ${name} can't be registered: ${kind === "metric" ? "custom metrics are customEvent: only, and a" : "a"} parameter name is letters, digits and underscores, starting with a letter.`
      : kind === "dimension"
        ? ` If the site sends ${param}, register it: propose the Google Analytics change register_custom_dimension (parameter_name ${param}, scope `
          + `${({ customEvent: "EVENT", customUser: "USER", customItem: "ITEM" } as Record<string, string>)[scope]}). GA4 counts it from then on, not for earlier dates, and reports have it after 24-48 hours.`
        : ` If the site sends ${param} as a number, register it: propose the Google Analytics change register_custom_metric (parameter_name ${param}, `
          + "unit STANDARD unless it's money, distance or time). GA4 counts it from then on, not for earlier dates, and reports have it after 24-48 hours.";
    return `\nThis property's own ${kind} list (GA4 metadata): ${name} isn't in it, and Google's "Did you mean" above is only a spelling guess. `
      + (mine.length ? `Its registered ${scope}: ${kind}s are: ${mine.slice(0, 20).join(", ")}${mine.length > 20 ? ` (and ${mine.length - 20} more)` : ""}.`
        : `It has no ${scope}: ${kind}s registered.`) + register;
  }
  // GA4 lists organicGoogleSearch* only on a property linked to Search Console.
  const search = name.startsWith("organicGoogleSearch") && !all.dimensions.some((d) => d.startsWith("organicGoogleSearch"))
    ? " This property has no organicGoogleSearch* fields: GA4 has them only when Search Console is linked to the property. For search queries, use search_console_performance." : "";
  return `\nThis property's own ${kind} list (GA4 metadata): ${name} isn't in it, and Google's "Did you mean" above is only a spelling guess. `
    + (close.length ? `Closest real ${kind}s: ${close.join(", ")}.` : `No ${kind} name is close.`) + search;
}

/**
 * Landing pages by sessions, with engagement and key events (GA4's conversions), optionally for one channel
 * ("Paid Search", "Organic Search", ...). The question it answers: where do visitors land, and does it work.
 */
export async function landingPages(ga: Analytics, propertyId: string, o: { days: number; start_date?: string; end_date?: string; channel?: string; limit: number }) {
  const w = gaWindow(o);
  const r = await ga.runReport(propertyId, { ...w, dimensions: ["landingPage"],
    metrics: ["sessions", "engagedSessions", "keyEvents", "totalUsers"], limit: o.limit,
    ...(o.channel ? { filter: { dimension: "sessionDefaultChannelGroup", value: o.channel } } : {}) });
  return {
    property_id: propertyId, ...(propertyId === DEMO_PROPERTY ? { note: DEMO_NOTE } : {}), window: w, ...(o.channel ? { channel: o.channel } : {}),
    landing_pages: r.rows.map((x) => {
      const s = Number(x.sessions) || 0;
      return { landing_page: x.landingPage, sessions: s, users: x.totalUsers, engagement_rate: s ? round4(Number(x.engagedSessions) / s) : null,
        key_events: x.keyEvents, key_event_rate: s ? round4(Number(x.keyEvents) / s) : null };
    }),
  };
}
const round4 = (n: number) => Math.round(n * 10000) / 10000;

// ---------------------------------------------------------------- demo property

const PAGES: [string, number][] = [["/", 0.34], ["/emergency-plumber", 0.22], ["/water-heater-repair", 0.15], ["/drain-cleaning", 0.12],
  ["/tankless-water-heaters", 0.09], ["/contact", 0.08]];
/** Channel: share of sessions, engagement rate, key event rate. */
const CHANNELS: [string, string, number, number, number][] = [
  ["Paid Search", "google / cpc", 0.38, 0.61, 0.071], ["Organic Search", "google / organic", 0.33, 0.68, 0.043],
  ["Direct", "(direct) / (none)", 0.16, 0.57, 0.052], ["Referral", "yelp.com / referral", 0.08, 0.64, 0.038],
  ["Organic Social", "facebook.com / referral", 0.05, 0.42, 0.012]];
const DEVICES: [string, number][] = [["mobile", 0.71], ["desktop", 0.26], ["tablet", 0.03]];
const SESSIONS_PER_DAY = 140;
const DEMO_DIMS = ["date", "landingPage", "sessionDefaultChannelGroup", "sessionSourceMedium", "deviceCategory"];
const DEMO_METRICS = ["sessions", "engagedSessions", "engagementRate", "keyEvents", "sessionKeyEventRate", "totalUsers", "screenPageViews"];

/** Each user's copy of the demo property's setup: what their applied changes left, so undo finds what it reverses. */
interface DemoGaState {
  keyEvents: { id: number; eventName: string; countingMethod: string }[];
  adsLinks: { id: number; customerId: string }[];
  /** Added 0.37.0: a state saved before then has none. */
  customDimensions?: { id: number; parameterName: string; displayName: string; scope: string }[];
  customMetrics?: { id: number; parameterName: string; displayName: string; measurementUnit: string; restrictedMetricType?: string[] }[];
  nextId: number;
}
const freshGa = (): DemoGaState => ({ keyEvents: [{ id: 1, eventName: "generate_lead", countingMethod: "ONCE_PER_EVENT" }], adsLinks: [], nextId: 2 });

export class DemoAnalytics implements Analytics {
  /** Without a db (tests, the tool catalog), changes last as long as this object. */
  private mem?: DemoGaState;
  constructor(private db?: DB, private userId?: string) {}

  private load(): DemoGaState {
    if (!this.db || !this.userId) return (this.mem ??= freshGa());
    return loadDemoState<DemoGaState>(this.db, "demo_ga_state", this.userId) ?? freshGa();
  }
  private save(s: DemoGaState): void {
    if (!this.db || !this.userId) { this.mem = s; return; }
    saveDemoState(this.db, "demo_ga_state", this.userId, s);
  }

  async summaries() { return { accounts: [], properties: [] }; }

  /** The demo property's setup: one web stream, plus this user's key events and Google Ads links. Changes stick, like the demo Ads account's. */
  async admin(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: any): Promise<any> {
    const p = `properties/${DEMO_PROPERTY}`, s = this.load();
    const keyName = (id: number) => `${p}/keyEvents/${id}`, linkName = (id: number) => `${p}/googleAdsLinks/${id}`;
    const dimName = (id: number) => `${p}/customDimensions/${id}`;
    const dims = (s.customDimensions ??= []);
    const mets = (s.customMetrics ??= []);
    if (method === "POST" && path === `${p}/customMetrics`) {
      const id = s.nextId++;
      mets.push({ id, parameterName: body.parameterName, displayName: body.displayName, measurementUnit: body.measurementUnit, restrictedMetricType: body.restrictedMetricType });
      this.save(s);
      return { name: `${p}/customMetrics/${id}`, ...body };
    }
    if (method === "PATCH" && path.startsWith(`${p}/customMetrics/`)) {
      const m = mets.find((x) => `${p}/customMetrics/${x.id}` === path.split("?")[0]);
      if (!m) throw new Error(`Google Analytics API 404: ${path.split("?")[0]} not found.`);
      m.measurementUnit = body.measurementUnit;
      m.restrictedMetricType = body.restrictedMetricType;
      this.save(s);
      return { name: path.split("?")[0], parameterName: m.parameterName, displayName: m.displayName, measurementUnit: m.measurementUnit };
    }
    if (method === "POST" && path.startsWith(`${p}/customMetrics/`) && path.endsWith(":archive")) {
      s.customMetrics = mets.filter((m) => `${p}/customMetrics/${m.id}:archive` !== path);
      this.save(s);
      return {};
    }
    if (method === "POST" && path === `${p}/customDimensions`) {
      const id = s.nextId++;
      dims.push({ id, parameterName: body.parameterName, displayName: body.displayName, scope: body.scope });
      this.save(s);
      return { name: dimName(id), parameterName: body.parameterName, displayName: body.displayName, scope: body.scope };
    }
    if (method === "POST" && path.startsWith(`${p}/customDimensions/`) && path.endsWith(":archive")) {
      s.customDimensions = dims.filter((d) => `${dimName(d.id)}:archive` !== path);
      this.save(s);
      return {};
    }
    if (method === "POST" && path === `${p}/keyEvents`) {
      const id = s.nextId++;
      s.keyEvents.push({ id, eventName: body.eventName, countingMethod: body.countingMethod ?? "ONCE_PER_EVENT" });
      this.save(s);
      return { name: keyName(id) };
    }
    if (method === "PATCH" && path.startsWith(`${p}/keyEvents/`)) {
      const k = s.keyEvents.find((x) => keyName(x.id) === path.split("?")[0]);
      if (!k) throw new Error(`Google Analytics API 404: ${path.split("?")[0]} not found.`);
      k.countingMethod = body.countingMethod;
      this.save(s);
      return { name: keyName(k.id), eventName: k.eventName, countingMethod: k.countingMethod };
    }
    if (method === "POST" && path === `${p}/googleAdsLinks`) {
      const id = s.nextId++;
      s.adsLinks.push({ id, customerId: body.customerId });
      this.save(s);
      return { name: linkName(id) };
    }
    if (method === "DELETE" && path.startsWith(`${p}/keyEvents/`)) {
      s.keyEvents = s.keyEvents.filter((k) => keyName(k.id) !== path);
      this.save(s);
      return {};
    }
    if (method === "DELETE" && path.startsWith(`${p}/googleAdsLinks/`)) {
      s.adsLinks = s.adsLinks.filter((l) => linkName(l.id) !== path);
      this.save(s);
      return {};
    }
    if (method !== "GET") throw new Error(`The demo property doesn't support ${method} ${path}.`);
    if (path === p) return { name: p, displayName: "DEMO: Northwind Plumbing (sample data)", timeZone: "America/Chicago", currencyCode: "USD" };
    if (path.startsWith(`${p}/dataStreams`)) return { dataStreams: [{ name: `${p}/dataStreams/1`, type: "WEB_DATA_STREAM", displayName: "northwindplumbing.example",
      webStreamData: { measurementId: "G-DEMO000001", defaultUri: "https://northwindplumbing.example" } }] };
    if (path.startsWith(`${p}/keyEvents`)) return { keyEvents: s.keyEvents.map((k) => ({ name: keyName(k.id), eventName: k.eventName, countingMethod: k.countingMethod, deletable: true })) };
    if (path.startsWith(`${p}/googleAdsLinks`)) return { googleAdsLinks: s.adsLinks.map((l) => ({ name: linkName(l.id), customerId: l.customerId })) };
    if (path.startsWith(`${p}/customDimensions`)) return { customDimensions: dims.map((d) => ({ name: dimName(d.id), parameterName: d.parameterName, displayName: d.displayName, scope: d.scope })) };
    if (path.startsWith(`${p}/customMetrics`)) return { customMetrics: mets.map((m) => ({ name: `${p}/customMetrics/${m.id}`, parameterName: m.parameterName,
      displayName: m.displayName, measurementUnit: m.measurementUnit, ...(m.restrictedMetricType?.length ? { restrictedMetricType: m.restrictedMetricType } : {}) })) };
    throw new Error(`The demo property doesn't support ${method} ${path}.`);
  }

  async runReport(_id: string, q: ReportRequest): Promise<Report> {
    const bad = [...q.dimensions.filter((d) => !DEMO_DIMS.includes(d)), ...q.metrics.filter((m) => !DEMO_METRICS.includes(m))];
    if (bad.length) throw new Error(`The demo property supports dimensions ${DEMO_DIMS.join(", ")} and metrics ${DEMO_METRICS.join(", ")}; not ${bad.join(", ")}.`);
    const start = Date.parse(`${q.startDate}T00:00:00Z`), end = Date.parse(`${q.endDate}T00:00:00Z`);
    if (!(start <= end)) throw new Error("Invalid date range.");
    const groups = new Map<string, { dims: Record<string, string>; s: number; e: number; k: number }>();
    for (let t = start; t <= end; t += DAY) {
      const day = new Date(t).getUTCDay();
      const daily = SESSIONS_PER_DAY * (day === 0 || day === 6 ? 0.75 : 1.08);
      for (const [page, ps] of PAGES) for (const [channel, sm, cs, er, kr] of CHANNELS) for (const [device, ds] of DEVICES) {
        const row = { date: ymd(t).replace(/-/g, ""), landingPage: page, sessionDefaultChannelGroup: channel, sessionSourceMedium: sm, deviceCategory: device };
        if (q.filter && !String(row[q.filter.dimension as keyof typeof row] ?? "").toLowerCase().includes(q.filter.value.toLowerCase())) continue;
        const s = daily * ps * cs * ds;
        // Paid traffic converts best on service pages and worst on the home page: a finding the demo should let someone reach.
        const fit = page === "/" ? 0.55 : page === "/contact" ? 1.6 : 1.15;
        const key = q.dimensions.map((d) => row[d as keyof typeof row]).join("\u0000");
        const g = groups.get(key) ?? { dims: Object.fromEntries(q.dimensions.map((d) => [d, row[d as keyof typeof row]])), s: 0, e: 0, k: 0 };
        g.s += s; g.e += s * er; g.k += s * kr * fit;
        groups.set(key, g);
      }
    }
    const metric = (g: { s: number; e: number; k: number }, m: string): number => ({
      sessions: Math.round(g.s), engagedSessions: Math.round(g.e), keyEvents: Math.round(g.k), totalUsers: Math.round(g.s * 0.83),
      screenPageViews: Math.round(g.s * 2.4), engagementRate: g.s ? round4(g.e / g.s) : 0, sessionKeyEventRate: g.s ? round4(g.k / g.s) : 0,
    } as Record<string, number>)[m]!;
    const by = q.orderBy ?? q.metrics[0]!;
    const byDim = q.dimensions.includes(by) && !q.metrics.includes(by);
    const rows = [...groups.values()].map((g) => ({ ...g.dims, ...Object.fromEntries(q.metrics.map((m) => [m, metric(g, m)])) }))
      .filter((r) => q.metrics.some((m) => Number(r[m]) > 0))
      .sort((a, b) => byDim ? String(a[by]).localeCompare(String(b[by])) : Number(b[by]) - Number(a[by]));
    return { row_count: rows.length, rows: rows.slice(0, q.limit) };
  }
}
