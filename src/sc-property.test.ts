import { describe, expect, it } from "vitest";
import { coveringProperty, noCoverMessage, resolutionNote, ResolvingSearchConsole, ScPermissionError, type ScReads } from "./sc-property.js";
import { flagsOf } from "./tools.js";

describe("coveringProperty", () => {
  it("answers a subdomain with the domain property, limited to that subdomain (climb-up.fr, 2026-12-03)", () => {
    expect(coveringProperty("https://lille-centre.climb-up.fr/", ["sc-domain:climb-up.fr", "https://other.test/"]))
      .toEqual({ site: "sc-domain:climb-up.fr", host: "lille-centre.climb-up.fr" });
  });

  it("answers the bare or www address with the domain property, unfiltered", () => {
    expect(coveringProperty("https://kieet.com/", ["sc-domain:kieet.com"])).toEqual({ site: "sc-domain:kieet.com" });
    expect(coveringProperty("https://www.kieet.com/", ["sc-domain:kieet.com"])).toEqual({ site: "sc-domain:kieet.com" });
    expect(coveringProperty("kieet.com", ["sc-domain:kieet.com"])).toEqual({ site: "sc-domain:kieet.com" });
  });

  it("answers bare for www and the reverse with a URL-prefix property", () => {
    expect(coveringProperty("https://kieet.com/", ["https://www.kieet.com/"])).toEqual({ site: "https://www.kieet.com/" });
    expect(coveringProperty("sc-domain:kieet.com", ["https://www.kieet.com/"])).toEqual({ site: "https://www.kieet.com/" });
  });

  it("prefers the most specific domain property, and a domain property over URL prefixes", () => {
    expect(coveringProperty("https://a.b.example.com/", ["sc-domain:example.com", "sc-domain:b.example.com", "https://a.b.example.com/x/"]))
      .toEqual({ site: "sc-domain:b.example.com", host: "a.b.example.com" });
  });

  it("picks the deepest prefix the address is under, and the https one matching the host when several tie", () => {
    expect(coveringProperty("https://example.com/blog/post", ["https://example.com/", "https://example.com/blog/"]))
      .toEqual({ site: "https://example.com/blog/" });
    expect(coveringProperty("https://example.com", ["http://example.com/", "https://example.com/"])).toEqual({ site: "https://example.com/" });
  });

  it("prefers the asked host exactly, then the asked scheme", () => {
    expect(coveringProperty("sc-domain:example.com", ["https://www.example.com/", "https://example.com/"])).toEqual({ site: "https://example.com/" });
    expect(coveringProperty("http://www.example.com/page", ["https://www.example.com/", "http://www.example.com/", "https://example.com/"]))
      .toEqual({ site: "http://www.example.com/" });
  });

  it("gives null when nothing covers it, the property exists as asked, or a prefix is narrower than the address", () => {
    expect(coveringProperty("https://kieet.com/", ["sc-domain:other.com"])).toBeNull();
    expect(coveringProperty("https://kieet.com/", ["https://kieet.com/"])).toBeNull();
    expect(coveringProperty("https://kieet.com/", ["https://kieet.com/blog/"])).toBeNull();
    expect(coveringProperty("https://notkieet.com/", ["sc-domain:kieet.com"])).toBeNull();
  });
});

describe("ResolvingSearchConsole", () => {
  const fake = (owned: string[]) => {
    const calls: { site: string; req?: unknown }[] = [];
    let listed = 0;
    const deny = (site: string) => {
      if (!owned.includes(site)) throw new ScPermissionError(`Search Console API 403: User does not have sufficient permission for site '${site}'.`);
    };
    const inner: ScReads = {
      sites: async () => { listed++; return [...owned.map((siteUrl) => ({ siteUrl, permissionLevel: "siteOwner" })), { siteUrl: "https://unverified.test/", permissionLevel: "siteUnverifiedUser" }]; },
      searchAnalytics: async (site, req) => { calls.push({ site, req }); deny(site); return [{ keys: [], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }]; },
      sitemaps: async (site) => { calls.push({ site }); deny(site); return []; },
      inspect: async (site) => { calls.push({ site }); deny(site); return {}; },
      change: async (_m, site) => { calls.push({ site }); deny(site); },
    };
    return { inner, calls, listed: () => listed };
  };
  const req = { startDate: "2026-11-01", endDate: "2026-11-28", dimensions: [], rowLimit: 1 };

  it("reruns a refused read on the covering property, filtered to the subdomain, and remembers it", async () => {
    const f = fake(["sc-domain:climb-up.fr"]);
    const sc = new ResolvingSearchConsole(f.inner);
    expect(await sc.searchAnalytics("https://lille-centre.climb-up.fr/", req)).toHaveLength(1);
    expect(f.calls.map((c) => c.site)).toEqual(["https://lille-centre.climb-up.fr/", "sc-domain:climb-up.fr"]);
    expect((f.calls[1].req as any).dimensionFilterGroups).toEqual([{ filters: [{ dimension: "page", operator: "contains", expression: "://lille-centre.climb-up.fr/" }] }]);
    // The second tool goes straight to the property: no refused call, no second listing.
    await sc.sitemaps("https://lille-centre.climb-up.fr/");
    expect(f.calls.map((c) => c.site).slice(2)).toEqual(["sc-domain:climb-up.fr"]);
    expect(f.listed()).toBe(1);
    expect(sc.resolution("https://lille-centre.climb-up.fr/")).toEqual({ site: "sc-domain:climb-up.fr", host: "lille-centre.climb-up.fr" });
  });

  it("adds the subdomain filter to a caller's own filters", async () => {
    const f = fake(["sc-domain:climb-up.fr"]);
    const sc = new ResolvingSearchConsole(f.inner);
    const own = { dimension: "query", operator: "notIncludingRegex", expression: "brand" };
    await sc.searchAnalytics("https://dijon.climb-up.fr/", { ...req, dimensionFilterGroups: [{ filters: [own] }] });
    expect((f.calls[1].req as any).dimensionFilterGroups[0].filters).toEqual([own, { dimension: "page", operator: "contains", expression: "://dijon.climb-up.fr/" }]);
  });

  it("says no property covers the site, names what the login can read and where access comes from (kieet.com, 2026-12-14)", async () => {
    const f = fake(["sc-domain:other.com", "https://www.mine.com/"]);
    const sc = new ResolvingSearchConsole(f.inner);
    const err = await sc.searchAnalytics("https://kieet.com/", req).catch((e) => e);
    expect(err).toBeInstanceOf(ScPermissionError);
    expect(err.message).toMatch(/^Search Console API 403: This Google login can't read https:\/\/kieet\.com\/\. None of its Search Console properties covers it/);
    expect(err.message).toContain("The properties it can read: sc-domain:other.com, https://www.mine.com/.");
    expect(err.message).toContain("Settings → Users and permissions");
    expect(err.message).not.toContain("search_console_sites lists it");
    expect(err.message).not.toContain("not verified");
    expect(sc.resolution("https://kieet.com/")).toBeUndefined();
  });

  it("names an unverified property that covers the site, and a login with no verified property", async () => {
    const f = fake([]);
    const sc = new ResolvingSearchConsole(f.inner);
    const err = await sc.sitemaps("https://unverified.test/").catch((e) => e);
    expect(err.message).toContain("This login has no verified Search Console property.");
    expect(err.message).toContain("https://unverified.test/ is added to this login but not verified");
  });

  it("caps the list of properties", () => {
    const entries = Array.from({ length: 13 }, (_, i) => ({ siteUrl: `sc-domain:s${i}.com`, permissionLevel: "siteOwner" }));
    const m = noCoverMessage("https://kieet.com/", entries)!;
    expect(m).toContain("sc-domain:s9.com (and 3 more).");
    expect(m).not.toContain("s10.com");
  });

  it("keeps Google's own text when the site is itself a verified property, or the listing fails", async () => {
    expect(noCoverMessage("https://www.mine.com/", [{ siteUrl: "https://www.mine.com/", permissionLevel: "siteRestrictedUser" }])).toBeNull();
    const f = fake([]);
    const sc = new ResolvingSearchConsole({ ...f.inner, sites: async () => { throw new Error("Search Console API 500"); } });
    await expect(sc.sitemaps("https://kieet.com/")).rejects.toThrow(/sufficient permission/);
  });

  it("never reroutes a change, nor a skipped (demo) site, nor an error that isn't the permission 403", async () => {
    const f = fake(["sc-domain:kieet.com"]);
    const sc = new ResolvingSearchConsole(f.inner, (s) => s === "https://kieet.com/");
    await expect(sc.change("PUT", "https://www.kieet.com/", "https://www.kieet.com/sitemap.xml")).rejects.toThrow(ScPermissionError);
    await expect(sc.sitemaps("https://kieet.com/")).rejects.toThrow(ScPermissionError);
    expect(f.listed()).toBe(0);
    const other = new ResolvingSearchConsole({ ...f.inner, sitemaps: async () => { throw new Error("Search Console API 500: backend"); } });
    await expect(other.sitemaps("https://www.kieet.com/")).rejects.toThrow(/500/);
    expect(f.listed()).toBe(0);
  });
});

describe("resolutionNote", () => {
  it("tells the AI the property used and to keep using it; flagsOf logs it", () => {
    const n = resolutionNote("https://lille-centre.climb-up.fr/", { site: "sc-domain:climb-up.fr", host: "lille-centre.climb-up.fr" });
    expect(n.site_resolved).toMatchObject({ asked: "https://lille-centre.climb-up.fr/", used: "sc-domain:climb-up.fr", pages_on: "lille-centre.climb-up.fr" });
    expect(n.site_resolved!.note).toContain('Pass site_url "sc-domain:climb-up.fr"');
    expect(resolutionNote("https://x.test/", undefined)).toEqual({});
    expect(flagsOf("search_console_summary", n, null)).toBe("site_resolved");
  });
});
