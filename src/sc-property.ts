/**
 * The Search Console property an AI meant when it named one this login doesn't have (0.55.0).
 *
 * AIs guess the property from the site's address: https://example.com/ when the login has sc-domain:example.com or
 * https://www.example.com/, or a subdomain under a domain property. Google answers 403 "User does not have sufficient
 * permission". From 2026-10-10 the error told the AI to use a property exactly as search_console_sites lists it; only 7
 * of 19 sessions that hit it called search_console_sites, and 9 never got Search Console data back (prod tool_calls to
 * 2026-12-03). So on that 403 the client now looks the property up itself and reruns the call, and the result says so.
 */
import type { SearchAnalyticsRequest, SearchConsoleClient } from "./google.js";

export type ScReads = Pick<SearchConsoleClient, "sites" | "searchAnalytics" | "sitemaps" | "inspect" | "change">;

/** A property to use in place of the one asked for; host limits search analytics to one subdomain of a domain property. */
export interface PropertyMatch { site: string; host?: string }

/** Google's 403 for a property the login can't read (google.ts SearchConsoleClient.get). */
export class ScPermissionError extends Error {}

function parse(site: string): { host: string; path: string } | null {
  const s = site.trim();
  if (/^sc-domain:/i.test(s)) return { host: s.slice("sc-domain:".length).toLowerCase().replace(/\.$/, ""), path: "/" };
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    return { host: u.hostname.toLowerCase(), path: u.pathname || "/" };
  } catch { return null; }
}
const bare = (host: string) => host.replace(/^www\./, "");

/**
 * Which of `sites` (the login's verified properties) covers `asked`, or null when none does or it exists as asked. A domain
 * property wins over URL prefixes, the most specific domain first, since it holds the whole site. Otherwise a URL prefix for
 * the same host, www or not, whose path the asked address starts with: the deepest, then the asked host exactly, then the
 * asked scheme (https when it named none). Those leave no tie between real properties.
 */
export function coveringProperty(asked: string, sites: string[]): PropertyMatch | null {
  const a = parse(asked);
  if (!a || !a.host || sites.includes(asked)) return null;
  const domains = sites.filter((s) => s.startsWith("sc-domain:"))
    .map((s) => ({ s, d: s.slice("sc-domain:".length).toLowerCase() }))
    .filter(({ d }) => a.host === d || a.host.endsWith(`.${d}`))
    .sort((x, y) => y.d.length - x.d.length);
  if (domains.length) {
    const { s, d } = domains[0];
    // A subdomain other than www is its own site inside the domain property: keep its numbers apart.
    return bare(a.host) !== d ? { site: s, host: a.host } : { site: s };
  }
  const scheme = /^http:\/\//i.test(asked) ? "http://" : "https://";
  const score = (s: string) => { const p = parse(s)!; return p.path.length * 4 + (p.host === a.host ? 2 : 0) + (s.startsWith(scheme) ? 1 : 0); };
  const prefixes = sites.filter((s) => !s.startsWith("sc-domain:")).filter((s) => {
    const p = parse(s);
    return p && bare(p.host) === bare(a.host) && a.path.startsWith(p.path);
  }).sort((x, y) => score(y) - score(x));
  return prefixes.length ? { site: prefixes[0] } : null;
}

/** Search analytics on a domain property, limited to one subdomain's pages. */
function onHost(req: SearchAnalyticsRequest, host: string): SearchAnalyticsRequest {
  const filter = { dimension: "page", operator: "contains", expression: `://${host}/` };
  const [first, ...rest] = req.dimensionFilterGroups ?? [];
  return { ...req, dimensionFilterGroups: [{ filters: [...(first?.filters ?? []), filter] }, ...rest] };
}

/**
 * The session's Search Console client, rerunning a read on the covering property when Google refuses the one asked for.
 * Changes are never rerouted: a proposal names its property exactly. The first answer is kept for the session, so a
 * guessed property costs one refused call, not one per tool.
 */
export class ResolvingSearchConsole implements ScReads {
  private matches = new Map<string, PropertyMatch>();

  constructor(private inner: ScReads, private skip: (site: string) => boolean = () => false) {}

  /** What `asked` was answered with, when that wasn't `asked` itself. */
  resolution(asked: string): PropertyMatch | undefined { return this.matches.get(asked); }

  /** The verified property to use for `asked`, or null when none covers it. */
  async resolve(asked: string): Promise<PropertyMatch | null> {
    const known = this.matches.get(asked);
    if (known) return known;
    const sites = (await this.inner.sites()).filter((x) => x.permissionLevel !== "siteUnverifiedUser").map((x) => x.siteUrl);
    const m = coveringProperty(asked, sites);
    if (m) this.matches.set(asked, m);
    return m;
  }

  private async on<T>(asked: string, run: (m: PropertyMatch) => Promise<T>): Promise<T> {
    const known = this.matches.get(asked);
    if (known) return run(known);
    try {
      return await run({ site: asked });
    } catch (e) {
      if (!(e instanceof ScPermissionError) || this.skip(asked)) throw e;
      const m = await this.resolve(asked).catch(() => null);
      if (!m) throw e;
      return run(m);
    }
  }

  sites() { return this.inner.sites(); }

  searchAnalytics(site: string, req: SearchAnalyticsRequest) {
    return this.on(site, (m) => this.inner.searchAnalytics(m.site, m.host ? onHost(req, m.host) : req));
  }

  sitemaps(site: string) { return this.on(site, (m) => this.inner.sitemaps(m.site)); }

  inspect(site: string, url: string) { return this.on(site, (m) => this.inner.inspect(m.site, url)); }

  change(method: "PUT" | "DELETE", site: string, sitemap?: string) { return this.inner.change(method, site, sitemap); }
}

/** Spread into a Search Console result whose property was looked up, so the AI uses the real one from then on. */
export function resolutionNote(asked: string, m: PropertyMatch | undefined) {
  if (!m) return {};
  return {
    site_resolved: {
      asked, used: m.site, ...(m.host ? { pages_on: m.host } : {}),
      note: `${asked} isn't a Search Console property of this login, so this used ${m.site}, the property that covers it`
        + (m.host ? `, with search results limited to pages on ${m.host} (sitemaps and URL checks cover the whole property)` : "")
        + `. Pass site_url "${m.site}" from now on, and tell the user which property the numbers come from.`,
    },
  };
}
