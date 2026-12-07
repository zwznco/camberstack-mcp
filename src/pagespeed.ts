/**
 * Landing-page speed: Google's PageSpeed Insights API, which returns both what real Chrome visitors experienced over the
 * last 28 days (the Chrome UX Report, "field data") and a fresh Lighthouse run ("lab data"), with the fixes worth most.
 *
 * Public data. Called with the user's own Google access token: the API takes OAuth in place of a key, needs only the
 * openid scope every connection has, and bills quota to Camberstack's Cloud project (the Cloud console offers no API key
 * for it there). PAGESPEED_API_KEY, if ever set, is used instead. No Google service in the plan gate, nothing stored. Google fetches the page, not us, so there is no SSRF surface here. Pages on the demo site
 * (northwind-plumbing.example) answer with sample results.
 */

import type { DB } from "./db.js";

/** Pages a user may test a day. Everyone shares the Cloud project's 25,000 a day; checking a few landing pages is ~5-20.
 *  A guard against one runaway AI draining the shared pool, not a plan limit: the same on every plan, and no upgrade lifts
 *  it. Don't raise it to fix whole-site sweeps: all users together tested 907 pages 2026-11-05..12-07, nowhere near the
 *  pool, and the trouble at 100 was scheduling. An AI sweeping a site (~100 pages, 2026-12-07) sent 20-30 calls of 2-5
 *  pages at once, ~31 failed waiting for MAX_IN_FLIGHT, it retried, and it spent the 100 on near-duplicates (each page's
 *  language copy). So a call takes up to MAX_URLS, tests what fits in CALL_MS and today's pages, hands the rest back in
 *  `remaining` for the next call, and tests one page of each set of language copies (pageKey) (0.56.0).
 *  Still to do: ad landing pages first, a site summary. */
export const DAILY_PAGES = 100;

const PSI = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const DEMO_HOST = "northwind-plumbing.example";
/** A Lighthouse run takes 10-40s. AI apps give up on a tool call at ~60s (Claude Code aborted at 60.0s, 2026-11-05), so
 *  a slow page ends here as its own error and the others still come back. */
const TIMEOUT_MS = 45_000;
/** Tests one user may have running at Google at once, across all their calls. An AI fired 6 calls of ~5 pages together
 *  (28 tests) and Google turned every one away in 0.6s with "Unable to process request" (prod, 2026-11-19). */
export const MAX_IN_FLIGHT = 4;
/** URLs one call takes. It tests only what fits (about 8-12 pages in CALL_MS) and returns the rest in `remaining`. */
export const MAX_URLS = 25;
/** The whole call's budget, under the ~60s an AI app waits for a tool. A page that waited for a slot gets what's left. */
const CALL_MS = 55_000;
/** How long a page waits for a free slot before giving up untested. It was 8s, shorter than one test (10-20s), so a second
 *  call sent alongside a first of 4+ pages failed whole (prod, 2026-11-19, Codex). 30s leaves the page 25s to run. */
const QUEUE_MS = 30_000;
/** A throttled page is retried only if at least this much of the call's budget is left after the pause. */
const MIN_RETRY_MS = 10_000;
const RETRY_MS = 2_500;
/** A call starts another of its pages only with this much of its budget left (a test takes 10-20s); the rest go in
 *  `remaining` untouched rather than starting a test that would be cut off. */
const START_MIN_MS = 20_000;
/** Google's reply when it turns a burst of tests away; it says nothing about the page. */
const THROTTLED = /Unable to process request/i;

/** A page Google never tested (busy, throttled, over quota, unreachable): it doesn't count against the daily cap. */
class Untested extends Error {}

export type Strategy = "mobile" | "desktop";
type Rating = "good" | "needs improvement" | "poor";

/** The Core Web Vitals and their companions, as PSI names them in field data, with Google's good / poor thresholds. */
const FIELD = {
  LARGEST_CONTENTFUL_PAINT_MS: { name: "lcp_ms", good: 2500, poor: 4000 },
  INTERACTION_TO_NEXT_PAINT: { name: "inp_ms", good: 200, poor: 500 },
  CUMULATIVE_LAYOUT_SHIFT_SCORE: { name: "cls", good: 0.1, poor: 0.25 },
  FIRST_CONTENTFUL_PAINT_MS: { name: "fcp_ms", good: 1800, poor: 3000 },
  EXPERIMENTAL_TIME_TO_FIRST_BYTE: { name: "ttfb_ms", good: 800, poor: 1800 },
} as const;
const CORE = ["lcp_ms", "inp_ms", "cls"];

const LAB = {
  "largest-contentful-paint": "lcp_ms",
  "cumulative-layout-shift": "cls",
  "total-blocking-time": "tbt_ms",
  "first-contentful-paint": "fcp_ms",
  "speed-index": "speed_index_ms",
} as const;

export interface PageSpeed {
  url: string;
  strategy: Strategy;
  /** Real Chrome visitors, 75th percentile over 28 days; null when Google has too few visits to report. */
  field: {
    /** "page" = this URL's own data; "site" = the whole origin's, because the page alone has too little traffic. */
    scope: "page" | "site";
    passes_core_web_vitals: boolean | null;
    metrics: Record<string, { value: number; rating: Rating }>;
  } | null;
  /** One Lighthouse run from Google's servers on a throttled connection: varies run to run, best for finding causes. */
  lab: { performance_score: number | null; metrics: Record<string, number>; no_score?: string } | null;
  /** Lighthouse's failed checks that would save time, biggest saving first. */
  fixes: { id: string; title: string; detail?: string; saves?: string }[];
  error?: string;
}

const rate = (v: number, t: { good: number; poor: number }): Rating => (v <= t.good ? "good" : v <= t.poor ? "needs improvement" : "poor");

function field(exp: any): PageSpeed["field"] {
  if (!exp?.metrics || !Object.keys(exp.metrics).length) return null;
  const metrics: Record<string, { value: number; rating: Rating }> = {};
  for (const [key, t] of Object.entries(FIELD)) {
    const m = exp.metrics[key];
    if (typeof m?.percentile !== "number") continue;
    // CrUX reports CLS ×100 as an integer.
    const value = key === "CUMULATIVE_LAYOUT_SHIFT_SCORE" ? m.percentile / 100 : m.percentile;
    metrics[t.name] = { value, rating: rate(value, t) };
  }
  // Google's rule: passing needs LCP, INP and CLS all good; with one missing it can't say.
  const core = CORE.map((n) => metrics[n]);
  return {
    scope: exp.origin_fallback || /^https?:\/\/[^/]+$/.test(String(exp.id ?? "")) ? "site" : "page",
    passes_core_web_vitals: core.every(Boolean) ? core.every((m) => m!.rating === "good") : null,
    metrics,
  };
}

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);

/** What a failed audit would save: its own estimate, else the sum of the metric savings Lighthouse attributes to it. */
function savings(a: any): { rank: number; text?: string } {
  const overall = a.details?.overallSavingsMs;
  if (typeof overall === "number" && overall > 0) return { rank: overall, text: `~${ms(overall)}` };
  const s = a.metricSavings ?? {};
  const parts: string[] = [];
  let rank = 0;
  for (const k of ["LCP", "FCP", "TBT", "INP"]) if (s[k] > 0) { parts.push(`${k} ${ms(s[k])}`); rank += s[k]; }
  if (s.CLS > 0) { parts.push(`CLS ${s.CLS.toFixed(2)}`); rank += s.CLS * 5000; }
  return { rank, text: parts.length ? parts.join(", ") : undefined };
}

export function summarize(url: string, strategy: Strategy, r: any, maxFixes: number): PageSpeed {
  const L = r.lighthouseResult;
  let lab: PageSpeed["lab"] = null;
  const fixes: (PageSpeed["fixes"][number] & { rank: number })[] = [];
  if (L?.audits && !L.runtimeError) {
    const metrics: Record<string, number> = {};
    for (const [id, name] of Object.entries(LAB)) {
      const v = L.audits[id]?.numericValue;
      if (typeof v === "number") metrics[name] = name === "cls" ? Math.round(v * 1000) / 1000 : Math.round(v);
    }
    const score = L.categories?.performance?.score;
    const missing = Object.values(LAB).filter((m) => !(m in metrics));
    lab = { performance_score: typeof score === "number" ? Math.round(score * 100) : null, metrics,
      // A page that paints but never settles on a largest element (prod, 2026-11-18) gets metrics without a score.
      ...(typeof score !== "number" ? { no_score: `Lighthouse gives no score when it can't measure every metric; it couldn't measure ${missing.join(", ") || "one of them"}. The metrics shown are still real.` } : {}) };
    for (const ref of L.categories?.performance?.auditRefs ?? []) {
      const a = L.audits[ref.id];
      if (!a || ref.group === "metrics" || ref.group === "hidden" || a.score === null || a.score >= 0.9) continue;
      if (["informative", "notApplicable", "manual", "error"].includes(a.scoreDisplayMode)) continue;
      const s = savings(a);
      // A check with no time saved (a 100-score page still "fails" its cache or dependency-tree insight) isn't a fix.
      if (s.rank <= 0) continue;
      fixes.push({ id: ref.id, title: a.title, ...(a.displayValue ? { detail: a.displayValue } : {}), ...(s.text ? { saves: s.text } : {}), rank: s.rank });
    }
    fixes.sort((x, y) => y.rank - x.rank);
  }
  return {
    url: L?.finalDisplayedUrl || L?.finalUrl || url, strategy,
    field: field(r.loadingExperience) ?? field(r.originLoadingExperience),
    lab,
    fixes: fixes.slice(0, maxFixes).map(({ rank: _, ...f }) => f),
    ...(L?.runtimeError?.message ? { error: `Lighthouse couldn't load the page: ${L.runtimeError.message}` } : {}),
  };
}

export class PageSpeedClient {
  /** Tests running and waiting, per user (or "" with no user). One process serves prod, so in-memory is enough. */
  private running = new Map<string, number>();
  private waiting = new Map<string, (() => void)[]>();

  constructor(private apiKey: string | undefined, private f: typeof fetch = fetch, private db?: DB,
    private limits = { inFlight: MAX_IN_FLIGHT, queueMs: QUEUE_MS, retryMs: RETRY_MS, callMs: CALL_MS, startMinMs: START_MIN_MS }) {}

  /** Waits for one of the user's test slots; resolves to a release function, or throws Untested after queueMs. */
  private async slot(key: string, url: string): Promise<() => void> {
    const release = () => {
      const next = this.waiting.get(key)?.shift();
      if (next) next(); else this.running.set(key, (this.running.get(key) ?? 1) - 1);
    };
    if ((this.running.get(key) ?? 0) < this.limits.inFlight) { this.running.set(key, (this.running.get(key) ?? 0) + 1); return release; }
    return new Promise((resolve, reject) => {
      const q = this.waiting.get(key) ?? []; this.waiting.set(key, q);
      const go = () => { clearTimeout(timer); resolve(release); };  // the slot passes straight from releaser to waiter
      const timer = setTimeout(() => { q.splice(q.indexOf(go), 1); reject(new Untested(
        `Not tested: ${url} waited ${this.limits.queueMs / 1000}s while ${this.limits.inFlight} other pages were being tested for this account `
        + `(Google turns away more at once). It didn't count against the daily limit, and it's in remaining.`)); }, this.limits.queueMs);
      q.push(go);
    });
  }

  /** Reserves up to `pages` of the user's day and returns how many it got; refuses (nothing counted) only when none are left. */
  private spend(userId: string, pages: number): number {
    if (!this.db || !pages) return pages;
    const day = new Date().toISOString().slice(0, 10);
    const used = (this.db.prepare("SELECT pages FROM pagespeed_usage WHERE user_id = ? AND day = ?").get(userId, day) as { pages: number } | undefined)?.pages ?? 0;
    const got = Math.min(pages, DAILY_PAGES - used);
    if (got <= 0) throw new Error(`Daily page speed limit reached: ${used} of ${DAILY_PAGES} pages tested today (UTC); it resets at midnight UTC. Nothing was tested.`);
    this.db.prepare("INSERT INTO pagespeed_usage (user_id, day, pages) VALUES (?, ?, ?) ON CONFLICT (user_id, day) DO UPDATE SET pages = pages + excluded.pages")
      .run(userId, day, got);
    return got;
  }

  private left(userId: string): number {
    if (!this.db) return DAILY_PAGES;
    const row = this.db.prepare("SELECT pages FROM pagespeed_usage WHERE user_id = ? AND day = ?").get(userId, new Date().toISOString().slice(0, 10)) as { pages: number } | undefined;
    return DAILY_PAGES - (row?.pages ?? 0);
  }

  /** Gives back pages Google never tested. Same UTC day as spend() except across midnight, where it errs toward the user. */
  private refund(userId: string, pages: number): void {
    if (!this.db || !pages) return;
    this.db.prepare("UPDATE pagespeed_usage SET pages = MAX(0, pages - ?) WHERE user_id = ? AND day = ?")
      .run(pages, userId, new Date().toISOString().slice(0, 10));
  }

  /** `token`: the calling user's Google access token, used when there is no API key. Tests the pages in order, at most
   *  `inFlight` at once, starting one only while the call has startMinMs left and the user has pages left today; every page
   *  not tested (never started, over the day, or Untested) is returned in `remaining`, in order, for the next call. */
  async check(urls: string[], o: { strategy: Strategy; fixes: number; token?: () => Promise<string>; userId?: string }):
      Promise<{ pages: PageSpeed[]; remaining?: string[]; copies?: { url: string; same_as: string }[]; note: string }> {
    // One page per language copy: the first of each group is tested, the rest point at it (pageKey).
    const first = new Map<string, string>(), copyOf = new Map<string, string>();
    for (const u of [...new Set(urls)]) { const k = pageKey(u); if (first.has(k)) copyOf.set(u, first.get(k)!); else first.set(k, u); }
    const all = urls;
    urls = [...first.values()];
    const real = urls.filter((u) => !isDemoUrl(u)).length;
    const granted = o.userId ? this.spend(o.userId, real) : real;
    // Pages past today's allowance never start: demo pages are free, real ones take the reserved allowance in order.
    let budget = granted;
    const allowed = urls.map((u) => isDemoUrl(u) || budget-- > 0);
    const run = { ...o, deadline: Date.now() + this.limits.callMs };
    type Result = PageSpeed & { untested?: true };
    const results: (Result | undefined)[] = new Array(urls.length);
    let next = 0;
    const worker = async () => {
      for (;;) {
        while (next < urls.length && !allowed[next]) next++;
        if (next >= urls.length || run.deadline - Date.now() < this.limits.startMinMs) return;
        const i = next++, u = urls[i]!;
        results[i] = await this.queued(u, run).catch((e: Error): Result =>
          ({ url: u, strategy: o.strategy, field: null, lab: null, fixes: [], error: e.message, ...(e instanceof Untested ? { untested: true as const } : {}) }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.limits.inFlight, urls.length) }, worker));
    const pages = results.filter((p): p is Result => !!p);
    // A copy whose original wasn't tested goes back with it, so the next call groups them again; one whose original
    // failed (a 404, say) goes back too, and next call tests it on its own, since that result says nothing about it.
    const result = (u: string) => results[urls.indexOf(u)];
    const remaining = [...new Set(all)].filter((u) => {
      const orig = copyOf.get(u), r = result(orig ?? u);
      return !r || r.untested || (!!orig && !!r.error);
    });
    const copies = [...copyOf].filter(([u]) => !remaining.includes(u)).map(([url, same_as]) => ({ url, same_as }));
    // Refund every real page reserved but not tested: never started, or Untested.
    if (o.userId) this.refund(o.userId, granted - pages.filter((p) => !isDemoUrl(p.url) && !p.untested).length);
    for (const p of pages) delete p.untested;
    if (pages.length === 0) throw new Error("Nothing was tested: the call ran out of time before any page started. Call again with the same urls.");
    // Every page failed: throw so the call logs as failed, unless pages are still waiting their turn (time or the day).
    const waiting = remaining.some((u) => !result(copyOf.get(u) ?? u));
    if (pages.every((p) => p.error) && !waiting) throw new Error(pages.length === 1 && !remaining.length ? pages[0]!.error! : `No page could be checked. ${pages.map((p) => p.error).join(" ")}`);
    const demo = urls.some((u) => isDemoUrl(u));
    const overDay = remaining.filter((u) => { const o = copyOf.get(u) ?? u; return !isDemoUrl(o) && !allowed[urls.indexOf(o)]; }).length;
    const later = remaining.length - overDay;
    return {
      pages,
      ...(remaining.length ? { remaining } : {}),
      ...(copies.length ? { copies } : {}),
      note: (copies.length ? `${copies.length} page(s) in copies are language versions of a page tested here (same_as) and weren't tested: they share its `
            + "template, so its fixes apply to them, and it saves the daily allowance. To test one anyway, send it in a call without its original. " : "")
        + (later ? `${later} page(s) in remaining weren't tested yet (a call tests what fits in about 50s). Call again with remaining as urls, `
            + "one call at a time, until it's gone. " : "")
        + (overDay ? `${overDay} page(s) in remaining are over today's page speed limit (${DAILY_PAGES} pages per user, the same on every plan; `
            + `${o.userId ? this.left(o.userId) : 0} left after this call, resets at midnight UTC). Tell the user which pages are left and offer to test `
            + "them tomorrow; where pages are copies of one template (a language version, say), testing one of each saves the allowance. " : "")
        + (demo ? "Sample results for the demo website (a fictional plumbing business), not a real page. " : "")
        + "field is what real Chrome visitors experienced (75th percentile, last 28 days) and is what Google uses for Core Web Vitals; "
        + "when its scope is \"site\" the page has too little traffic and the whole site's numbers stand in, and null means the whole site has too "
        + "little Chrome traffic for Google to report it (not an error). lab is one test run that varies "
        + "between runs: use it to find causes, not to judge the page. Landing-page experience is part of an ad's Quality Score.",
    };
  }

  private async queued(url: string, o: { strategy: Strategy; fixes: number; token?: () => Promise<string>; userId?: string; deadline: number }): Promise<PageSpeed> {
    if (isDemoUrl(url)) return demoResult(url, o.strategy, o.fixes);
    const release = await this.slot(o.userId ?? "", url);
    try {
      try { return await this.one(url, o); } catch (e) {
        if (!(e instanceof Untested) || !THROTTLED.test((e as Error).message)) throw e;
        if (o.deadline - Date.now() - this.limits.retryMs < MIN_RETRY_MS) throw e;
        await new Promise((r) => setTimeout(r, this.limits.retryMs));
        return await this.one(url, o);
      }
    } finally { release(); }
  }

  private async one(url: string, o: { strategy: Strategy; fixes: number; token?: () => Promise<string>; deadline: number }): Promise<PageSpeed> {
    if (!this.apiKey && !o.token) throw new Untested("Page speed checks need a connected Google account.");
    // A page that waited its turn runs on what's left of the call, so the call still answers before the AI app gives up.
    const timeoutMs = Math.min(TIMEOUT_MS, o.deadline - Date.now());
    const outOfTime = `Not tested: ${url} waited its turn behind this account's other tests and then ran out of the time an AI app waits `
      + `for a tool. It didn't count against the daily limit, and it's in remaining.`;
    if (timeoutMs <= 0) throw new Untested(outOfTime);
    const q = new URLSearchParams({ url, strategy: o.strategy, category: "performance", ...(this.apiKey ? { key: this.apiKey } : {}) });
    const headers: Record<string, string> = this.apiKey ? {} : { Authorization: `Bearer ${await o.token!()}` };
    const res = await this.f(`${PSI}?${q}`, { headers, signal: AbortSignal.timeout(timeoutMs) }).catch((e: Error) => {
      // "Try it again" sent one model back three times on the same page, each run hitting the cap (prod, 2026-11-15): a page
      // whose test runs this long usually does every time, so point the user at the web tool, which has no deadline.
      if (e.name !== "TimeoutError") throw new Untested(`PageSpeed Insights unreachable: ${e.message}`);
      if (timeoutMs < TIMEOUT_MS) throw new Untested(outOfTime);
      throw new Error(`Google's ${o.strategy} test of ${url} didn't finish within ${TIMEOUT_MS / 1000}s, about as long as an AI app waits for a tool. A page that `
          + `tests this slowly usually does so every time, so don't retry it now. Tell the user to run it at `
          + `https://pagespeed.web.dev/report?url=${encodeURIComponent(url)}, which waits for the test to finish.`);
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try { msg = JSON.parse(text).error?.message ?? msg; } catch { /* not JSON */ }
      // A page Google couldn't load (DNS, 4xx/5xx, timeout) comes back as a 400/500 with Lighthouse's reason.
      if (res.status === 429) throw new Untested("PageSpeed Insights is over its quota right now; try again in a minute.");
      if (THROTTLED.test(msg)) {
        throw new Untested(`Google turned away the ${o.strategy} test of ${url} ("${msg}"): it limits how many tests one account runs at once, and `
          + `this says nothing about the page. It didn't count against the daily limit, and it's in remaining.`);
      }
      // Lighthouse's own NO_FCP text says to keep the browser window in the foreground, which means nothing here, and a model
      // retried the same page at once and got Google's cached failure back (prod, 2026-11-18).
      if (/\(NO_FCP\)/.test(msg)) {
        throw new Error(`Google's ${o.strategy} test of ${url} loaded the page, but nothing appeared on screen before it gave up (Lighthouse NO_FCP), so there are no numbers. `
          + (o.strategy === "mobile"
            ? "The mobile test plays a mid-range phone on a slow network; a page that shows nothing there is usually waiting on large scripts or styles, or hides its content until scripts run. Real mobile visitors may stare at a blank page for a while. Test it with strategy desktop for numbers. "
            : "The page may hide its content until scripts run, or block automated browsers. ")
          + "Don't repeat the same test: Google returns the same result for a while.");
      }
      throw new Error(`PageSpeed Insights couldn't test ${url}: ${msg}`);
    }
    return summarize(url, o.strategy, JSON.parse(text), o.fixes);
  }
}

/** Language codes a site puts in a path segment (/pt/, /pt-br/), a slug suffix (/fibroids-ar/) or a query (?lang=ar). */
const LANGS = new Set(("ar en es pt fr de it nl ru tr zh ja ko hi ur fa he pl sv da no nb fi el cs ro hu id ms th vi uk bn "
  + "sk bg hr sr sl lt lv et ca").split(" "));
const LANG_PARAMS = ["lang", "hl", "language", "locale"];
const isLang = (seg: string) => { const m = /^([a-z]{2})(?:[-_][a-z]{2})?$/i.exec(seg); return !!m && LANGS.has(m[1]!.toLowerCase()); };

/** The page a URL is a language copy of: the same host, path and query with the language taken out. Only language is
 *  merged, never other slugs, since merging two different pages would hide a slow one. A site's copies share a template,
 *  so one test finds the same problems: 32 of the 108 pages in the 2026-12-07 sweep were -ar copies. */
export function pageKey(u: string): string {
  const x = new URL(u);
  const segs = x.pathname.split("/").filter(Boolean).filter((s) => !isLang(s));
  if (segs.length) segs[segs.length - 1] = segs[segs.length - 1]!.replace(/[-_]([a-z]{2})$/i, (m, l: string) => (LANGS.has(l.toLowerCase()) ? "" : m));
  for (const p of LANG_PARAMS) x.searchParams.delete(p);
  x.searchParams.sort();
  return `${x.host.replace(/^www\./, "")}/${segs.join("/")}?${x.searchParams}`;
}

export function isDemoUrl(u: string): boolean {
  try { return new URL(u).hostname.replace(/^www\./, "") === DEMO_HOST; } catch { return false; }
}

/** Sample results, stable per page: the home page is fine, deeper pages progressively worse, mobile worse than desktop. */
function demoResult(url: string, strategy: Strategy, maxFixes: number): PageSpeed {
  const path = new URL(url).pathname;
  const depth = path.split("/").filter(Boolean).length;
  const m = strategy === "mobile" ? 1 : 0.55;
  const lcp = Math.round((1900 + depth * 1300) * m);
  const cls = depth > 1 ? 0.18 : 0.04;
  const inp = Math.round((140 + depth * 90) * m);
  const metric = (value: number, t: { good: number; poor: number }) => ({ value, rating: rate(value, t) });
  const fieldM = {
    lcp_ms: metric(lcp, FIELD.LARGEST_CONTENTFUL_PAINT_MS),
    inp_ms: metric(inp, FIELD.INTERACTION_TO_NEXT_PAINT),
    cls: metric(cls, FIELD.CUMULATIVE_LAYOUT_SHIFT_SCORE),
    fcp_ms: metric(Math.round(lcp * 0.6), FIELD.FIRST_CONTENTFUL_PAINT_MS),
    ttfb_ms: metric(Math.round(620 * m + depth * 150), FIELD.EXPERIMENTAL_TIME_TO_FIRST_BYTE),
  };
  const fixes = [
    { id: "image-delivery-insight", title: "Improve image delivery", detail: "Est savings of 1,240 KiB", saves: `LCP ${ms(lcp * 0.35)}` },
    { id: "render-blocking-insight", title: "Render blocking requests", saves: `LCP ${ms(lcp * 0.2)}, FCP ${ms(lcp * 0.25)}` },
    ...(depth > 1 ? [{ id: "cls-culprits-insight", title: "Layout shift culprits", detail: "Unsized images in the reviews widget", saves: `CLS ${cls.toFixed(2)}` }] : []),
    { id: "third-parties-insight", title: "Third parties", detail: "Chat widget: 410 ms of main-thread time", saves: `TBT ${ms(410 * m)}` },
  ];
  const core = [fieldM.lcp_ms, fieldM.inp_ms, fieldM.cls];
  return {
    url, strategy,
    field: { scope: depth > 1 ? "site" : "page", passes_core_web_vitals: core.every((x) => x.rating === "good"), metrics: Object.fromEntries(Object.entries(fieldM)) },
    lab: { performance_score: Math.min(100, Math.max(18, Math.round((96 - depth * 22) * (strategy === "mobile" ? 1 : 1.15)))),
      metrics: { lcp_ms: Math.round(lcp * 1.3), cls, tbt_ms: Math.round(380 * m * (1 + depth)), fcp_ms: Math.round(lcp * 0.7), speed_index_ms: Math.round(lcp * 1.1) } },
    fixes: fixes.slice(0, maxFixes),
  };
}
