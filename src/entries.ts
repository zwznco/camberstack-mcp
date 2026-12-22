/**
 * The MCP URLs, one per ChatGPT listing (OpenAI wants one app per URL, 2026-12-08). Every entry is the same server, tools
 * and accounts; only its name, instructions and disconnect wording lead with that listing's service. tool_calls.entry records
 * which URL a call came in on and users.signup_entry which listing a user signed up through, both NULL for /mcp
 * (projects/camberstack/README.md, Second and Third ChatGPT listing).
 */
export const ENTRIES = {
  ads: { path: "/mcp", name: "Camberstack Google Ads", listing: "" },
  analytics: { path: "/analytics/mcp", name: "Camberstack Google Analytics", listing: " · Google Analytics" },
  tag_manager: { path: "/tag-manager/mcp", name: "Camberstack Tag Manager", listing: " · Tag Manager" },
} as const;

export type Entry = keyof typeof ENTRIES;
/** The entries with a listing of their own beside the main one: what entry and signup_entry can hold. */
export type ListingEntry = Exclude<Entry, "ads">;
export const LISTING_ENTRIES = (Object.keys(ENTRIES) as Entry[]).filter((e): e is ListingEntry => e !== "ads");

/** The listing an MCP URL belongs to; null for /mcp and anything else. */
export const listingOf = (url: string): ListingEntry | null => {
  const path = new URL(url).pathname;
  return LISTING_ENTRIES.find((e) => ENTRIES[e].path === path) ?? null;
};

/** SQL: the suffix naming the listing in column `col`, '' for /mcp. All listings register as "ChatGPT", so an app's name needs it. */
export const listingSuffix = (col: string) =>
  `CASE ${col} ${LISTING_ENTRIES.map((e) => `WHEN '${e}' THEN '${ENTRIES[e].listing}'`).join(" ")} ELSE '' END`;
