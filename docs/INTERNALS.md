# Camberstack internals

Reference for running and maintaining the server. The product overview is the [README](../README.md); every tool is also documented at https://camberstack.io/tools.

## How auth works

Camberstack is an OAuth 2.1 authorization server for MCP clients (dynamic client registration,
PKCE). Its `/authorize` sends the user to Google for `openid email` plus `adwords` (Google Ads), `webmasters`
(Search Console) and `analytics.readonly` + `analytics.edit` (Google Analytics). Any one is enough to connect ("à la carte"), Google Ads included: a tool that needs a missing one returns a personal
`/connect/<google-ads|search-console|analytics>` link that adds just that service to the same Google account. Connections from before 0.25.0 hold `webmasters.readonly`, which still reads: their first Search Console proposal returns the `/connect/search-console` link. The Google refresh
token is stored AES-256-GCM encrypted and never leaves the server. The MCP client gets
Camberstack's own tokens, which are stored only as SHA-256 hashes.

## Tools (full reference)

| tool | writes? | what it does |
|---|---|---|
| `list_accounts` | no | every account the login reaches, including client accounts under a manager (MCC) |
| `account_overview` | no | spend, conversions, cost per conversion per campaign, plus `attention` when something needs a look: ads with policy problems and why, Google's open recommendations, primary conversions quiet for 30 days, and the ready-made checks in `checks.ts` (0.44.0): conversion actions that stopped (3+ in 90 days, none for 14), answered ad calls shorter than the call action's length, keyword final URLs that override their ads' page, campaign bid strategy changes in `change_event` (last 30 days), and attorney-advertising wording in live ads on an account that reads as a law firm. On an account the plan doesn't cover (before the first pick, or locked on a full plan) it is the read-only **preview** instead of the stop: once per account per 30 days (table `account_previews`), it takes no account and logs none; the choice notice, the Plan limit stop and `list_accounts` say when one is open |
| *(admin, 0.44.1)* | — | `tool_calls.flags` records what a result raised (`tools.ts flagsOf`): `account_overview`'s attention keys, `preview:<account>`, `wording_review`, `lsa_data`/`lsa_empty`; keys and ids only. The admin overview's **Checks raised** card counts each flag by calls and users against the window's real overviews, and **Account previews** reads `account_previews` (`kind` choosing/locked) with what followed: took that account, clicked upgrade, paid. Recent calls show a preview's account with a chip |
| `local_services_report` | no | Local Services ads (0.44.0): LOCAL_SERVICES campaigns' spend, leads counted by type, status, category, service, charge and credit, verification artifacts. Never `contact_details`. Read-only: no Local Services changes |
| `campaign_details` | no | one campaign (0.45.0, `reads.ts`): settings with `primary_status_reasons`, budget, bidding + targets, networks, start/end, location mode, locations/languages resolved to names, radius, ad schedule, device bid adjustments, campaign negatives (first 200) and attached shared sets with their keywords (0.45.1, `shared_criterion`, 200 across lists), campaign assets, `campaign_conversion_goal`, ad groups with window metrics, search impression share lost to budget/rank, and (0.48.1) `conversions_by_action`: `FROM campaign` by `segments.conversion_action_name`, conversions and all_conversions (secondary actions count only in the latter), skipped on the demo. Sections other than the settings read drop on failure |
| `conversion_tracking` | no | (0.45.0) every non-removed conversion action with config, last conversion date and per-action `conversions`/`all_conversions` in the window (`FROM customer` segmented by `segments.conversion_action`; skipped on the demo), account auto-tagging/tracking/call settings, `customer_conversion_goal`, and a `watch` list. (0.49.0) `fix`: per silent primary action (and no-primary / auto-tagging off), ordered steps by type (`reads.ts conversionFixes`: site tag → GTM check + add_ads_conversion_tag/linker/publish with the parsed send_to; GA4 import; upload → `offline_conversion_upload_conversion_action_summary`; calls), each ending in a retire option. `tag_snippets` is read only for silent WEBPAGE actions, by id, and reduced to send_to. `customer.conversion_tracking_setting.enhanced_conversions_for_leads_enabled` doesn't exist (UNRECOGNIZED_FIELD, 2026-11-18) |
| `search_terms_report` | no | (0.45.0) `search_term_view` merged per term + ad group with matched keywords (`segments.keyword.info`), by cost, totals incl. spend on terms without conversions. Not PMax |
| `ads_report` / `keywords_report` | no | (0.45.0) ads with RSA headlines/descriptions (pins, performance labels), strength, approval and policy topics; keywords with Quality Score parts, bids, ad-group negatives. Enabled only unless `include_paused`; `limit` by cost (default 50 ads / 100 keywords) |
| *(0.48.1, changes)* | — | Every change's `location_ids` (create_*_campaign, Demand Gen ad groups, add/remove_campaign_targeting) takes ids or place names. `session.ts placesToIds` resolves names right after parsing, Ads accounts only, through `keyword-target.ts resolveLocations(…, "targeting")` (countries by name or code, the rest by Google's lookup; "worldwide" is refused for targeting). Ids pass through untouched, so undo never looks anything up. A doubtful best match comes back as `location_notes`; the approved summary names every place |
| `performance_trend` | no | **Plus and above** (0.48.0, `trend.ts`; `plans.ts PLUS_TOOLS`). A Free call on a real account stops in `tools.ts` *before* the account gate (`session.ts requirePlus`: a `SwitchNotice`, prefix `Plan feature:`, logged ok with no account, so it never takes Free's one account; ChatGPT gets `plans_page` and no plan names). The demo answers anyone. Reads `FROM campaign` by `segments.date` over both periods (budget/rank lost IS included) and `change_event` for the part Google's 30 days cover (`LIMIT 1000`; budget changes mapped to campaigns through `campaign.campaign_budget`). Movers: enough of the account's spend or conversions to matter, top 5. `findShift` picks the split with the largest noise-scaled gap (≥3 days each side, score ≥ 2.5) and lists changes from 3 days before to 1 after. `next` only where the numbers point one way (budget-lost up ≥10 pts to ≥20%; paused; conversions down with spend held and an empty change log → `conversion_tracking`). Camberstack's own applies come from `proposals`. Says "around then", never "caused" |
| `keyword_ideas` | no | Keyword Planner ideas from seed keywords and/or a URL: monthly searches, competition, top-of-page bid range; marks ideas the account already targets or blocks |
| `keyword_metrics` | no | Keyword Planner numbers for an exact list, with the last 12 months of searches |
| `run_gaql` | no | any read-only GAQL `SELECT` |
| `search_console_sites` | no | the websites (Search Console properties) the login can read |
| `search_console_summary` | no | site-wide clicks, impressions, CTR and position for a window vs. the window before it |
| `search_console_performance` | no | organic clicks, impressions, CTR and position by query, page, country, device or date; text or RE2 regex filters |
| `search_console_trend` | no | a window vs. the one before it, per query and per page: rising, falling, new, lost, and rising searches losing position |
| `search_console_opportunities` | no | queries on positions 4-20 with projected click gain, top-5 queries with weak CTR, question-shaped queries |
| `search_console_inspect_urls` | no | URL Inspection for up to 20 pages: indexed or why not, last crawl, canonical chosen vs declared, structured-data errors |
| `search_console_sitemaps` | no | submitted sitemaps: last downloaded, URL count, errors and warnings |
| `search_console_site_audit` | no | (0.46.0, `site-audit.ts`) crawls a property's own site through `fetch-safe.ts fetchPage` (SSRF guard, http/https standard ports, 10s, 2 MB): robots.txt obeyed, sitemaps from Search Console + robots.txt (else `/sitemap.xml`, ≤20 files, ≤5,000 URLs), links breadth-first then sitemap URLs, redirects followed by hand and kept inside the property. **2 fetches at a time per audit, at most 2 audits server-wide (`AUDITS_AT_ONCE`), 40s budget**: bursts of parallel outbound from the box broke all its outbound on 2026-11-10. Only properties `sites()` lists as verified. Title/description/H1 checks skip noindex and canonicalised pages; titles are read from the body when a streaming framework sends them there. `index_sample` URL Inspections (default 10, orphans first). The demo site crawls `demo.ts demoPageFetch` (one planted problem of each kind) |
| `send_feedback` | no | sends the user's approved message to the maintainer; no account data or conversation |
| `propose_search_console_changes` | no | checks sitemap and property changes against the live property and stores a proposal |
| `paid_organic_overlap` | no | joins an Ads account's search terms with a site's organic queries: searches paid for that already rank near the top, and page-2+ searches with no ad |
| `analytics_properties` | no | the Google Analytics 4 properties the login can read; if Analytics isn't granted yet, a personal link that adds it |
| `analytics_setup` | no | a property's web streams (measurement IDs), key events and Google Ads links |
| `propose_analytics_changes` | no | like `propose_changes`, for GA4 setup: `create_ga4_property` (with a web stream; the applied result gives the tag), `mark_key_event`/`unmark_key_event`, `link_google_ads`/`unlink_google_ads`. Applied and undone with `apply_changes`/`undo_changes` |
| `analytics_landing_pages` | no | sessions, users, engagement rate, key events and key event rate per landing page, optionally for one channel (e.g. Paid Search) |
| `analytics_report` | no | any GA4 Data API report by dimension and metric names, with a contains filter |
| `landing_page_speed` | no | PageSpeed Insights for up to 5 pages: Core Web Vitals from real Chrome visitors (28 days), a Lighthouse score, and the fixes worth most. Any public URL, no Google service needed |
| `merchant_accounts` | no | the Merchant Center accounts the login can read (sub-accounts included); if Merchant Center isn't granted yet, a personal link that adds it |
| `merchant_product_issues` | no | account issues, product status counts, and each product issue with how many products it hits and examples; or one product's issues in full |
| `merchant_report` | no | any read-only Merchant Center Query Language (MCQL) query, e.g. Shopping clicks per product from `product_performance_view` |
| `merchant_ad_spend` | no | Merchant Center problems (disapproved, limited, pending) joined with what each product earned in Shopping and Performance Max ads, most value first, and whether it stopped spending in the last 7 days |
| `propose_merchant_changes` | no | like `propose_changes`, for Merchant Center products: `set_product_attributes` (price, GTIN, title, …), `exclude_products`/`include_products`, `clear_product_overrides`, and `add_product`/`update_product`/`delete_product` for products in Camberstack's own "Camberstack products" source. Applied and undone with `apply_changes`/`undo_changes` |
| `propose_changes` | no | resolves changes against the live account, dry-runs them with Google (`validateOnly`), stores a proposal with a plain-English summary. Ad text that attorney advertising rules commonly restrict (expert, specialist, superlatives, guarantees) comes back as `wording_review` beside the summary when the account reads as a law firm (0.44.0); never stored in the summary, since apply's drift check compares that |
| `apply_changes` | **yes** | applies a stored proposal (the user's own, un-applied, still matching the account; if the account moved, returns an updated proposal to approve instead); records each change's inverse |
| `undo_changes` | no | builds the reversing proposal for an applied one |
| `switch_account` (`choose_account` on ChatGPT) | plan only | takes the account the user picked after an "Account choice:" notice as one of the plan's; changes nothing in Google Ads. No switching since 0.29.0; ChatGPT's review flagged the old name as inconsistent with that (0.30.1) |
| `billing` | no | plan, Google Ads accounts in use (last 30 days) vs. the plan's limit, and a personal upgrade or manage-billing link |
| `discard_proposal` | no | marks an open proposal discarded so it can't be applied |
| `change_history` | no | every proposal, with what was applied, what failed and what was undone; measurable Ads proposals say when `change_results` is ready |
| `change_results` | no | before vs after for applied Ads changes (`results.ts`): blocked searches' cost for negatives, spend stopped and the rest of the campaign for pauses, the campaign for budget/bidding/enable/schedule, since-added for new campaigns, ad groups and keywords. Equal windows either side of the apply day in the account's time zone, 7–30 days; the demo shows results at once. Each result names other changes to the same campaigns in the after window (pauses, budgets, bid strategy spelled out, the rest counted) from Google's `change_event`, which only reaches back 30 days. `list_accounts` and `account_overview` carry `results_ready` once per proposal when results are ready and nothing has raised them (`result-notes.ts`, table `result_notes`; local, no Google call; changes applied in the last 60 days; admin Overview's Results notes card shows whether `change_results` followed within the hour) |
| `disconnect` | no | revokes Camberstack's Google access and deletes the stored credentials (the user confirms) |

The Search Console tools take either `days` or exact `start_date`/`end_date`, and `fresh: true` to include the last 2-3
days Google is still filling in. Sitemaps and properties change through `propose_search_console_changes`
(submit or delete a sitemap, add or remove a property). Requesting indexing has no API, and verifying a property is
done in Search Console.

What a proposal can do:

- **Control:** add negative keywords; pause or enable a campaign, ad group, keyword or ad; set a campaign's
  daily budget (never a shared budget) or its end date.
- **Build**, always created **paused** (building and spending are two separate approvals):
  - a **Search** campaign: ad groups, keywords, responsive search ads, targeting, negatives, sitelinks;
  - a **Performance Max** campaign: asset groups of text, images and YouTube videos, with the business name and
    logo on the campaign as Google's brand guidelines require (no shopping feed);
  - a **Display** campaign: responsive display ads;
  - a **Demand Gen** campaign with YouTube video ads, the API's only way onto YouTube (it refuses to create
    Video campaigns: `MUTATE_NOT_ALLOWED`, v23).

  Images are existing image assets or https URLs, which are downloaded SSRF-safe (`src/fetch-safe.ts`) and
  uploaded. A proposal can also add an ad group, keywords, an ad or sitelinks to an existing campaign.
- **Tune:** keyword and ad group bids, bid strategy, location and language targeting, presence-only location
  mode, final URL suffix, and a campaign's EU political advertising declaration (Google refuses every change to an
  account while any campaign lacks one).
- **Delete:** keywords, ads, ad groups, campaigns, a campaign's negatives and sitelinks (`delete_*`).
- **Edit and organize:** edit a responsive search ad in place (it keeps its id and stats), ad group negatives, shared negative lists, ad schedules, device bids, callouts, snippets, business name, logos and images, AI Max and Google-written text, conversion value, window and attribution, remarketing lists, applying or dismissing recommendations, and review requests for exemptible refusals.
- **Measure:** create or remove a conversion action, set its counting, import a GA4 key event, scope a campaign to one conversion goal.
- **Connect:** link or unlink a Merchant Center account (`productLinks:create`/`:remove`; neither dry-runs: create has
  none and remove's always answers 500, so propose checks the account is reachable and not a test account, which Google won't link).

Risky changes carry a ⚠ line in the proposal summary: enabling a campaign, more than doubling a budget or a
bid, switching bid strategy, removing the last location, a new primary conversion action, removing a conversion
action, deleting an ad, ad group or campaign. Undo removes only what Camberstack itself created. Google can't restore a removed
ad, ad group, campaign or conversion action, so those carry a ⚠ and no undo (a GA4 import is the exception: undo imports it
again). Undo adds a deleted keyword back with its id and stats, and a negative or sitelink as a new one; a paused keyword has no undo. (Undoing a GA4 import removes the action, since Google can't hide it again; importing again
restores it.) Removing a verified Search Console property carries a ⚠ and no undo: it has to be added and verified again.

## Merchant Center, Analytics and SDK notes

The Google Analytics tools need `analytics.readonly` and `analytics.edit` (Google-verified sensitive scopes). Sign-in
asks for them alongside Ads and Search Console; a connection made before they were added gets a personal
`/connect/analytics` link on its first Analytics call, which adds both to the same Google account. The Cloud project
needs the Google Analytics Data API and Admin API enabled.

Merchant Center accounts are their own plan allowance, the same size as Google Ads' (Free 1, Plus 1, Pro 5, Agency 25), counted as
`mc:<id>` in `tool_calls` with their own switch (`switch_account` takes `mc:<id>`).

The Merchant Center tools need `content`, which isn't part of connecting: the first call without it
returns a personal `/connect/merchant-center` link that adds it. Before any call works, the Cloud project needs
the Merchant API enabled and **registered once** with a production Merchant Center account the operator administers
(`POST https://merchantapi.googleapis.com/accounts/v1/accounts/{ID}/developerRegistration:registerGcp`); merchants
don't register. Unregistered, calls answer 401 "not registered", which the tools report as Camberstack's to fix.
Reports work on standalone accounts and sub-accounts, not on an advanced account itself. Account `000000001` is the
demo (sample data: two best sellers disapproved for a price mismatch 9 days ago; overrides there fix the issue).

Products Camberstack creates live in its own primary API source ("Camberstack products"); only those can be updated in
place or deleted (undo re-creates them from Camberstack's copy). Adding an offer_id another feed already has is refused,
since Google would move that product into our source ("offer stealing").

Merchant Center changes never edit the merchant's feed. Each is an override in Camberstack's own supplemental data source
("Camberstack overrides"), created on the first write. Google applies a supplemental source only once it's in a primary
source's rules, so the first override on a feed's products also patches that feed's `defaultRule` to put ours first
(every source already there is kept): the summary shows it as a ⚠ line. Feeds made in the Merchant Center UI or by
autofeed can't be patched, and the proposal says so. Google can't read overrides back, so `merchant_overrides` keeps
Camberstack's copy per product; undo restores exactly that (removing the input when there was none). The Merchant API
has no dry run: re-resolving at apply is the check, as with GA4.

Two MCP SDKs, on purpose: `/mcp` is served by SDK v2 (`@modelcontextprotocol/server` + `/node`), which
answers both 2026-07-28 clients (`server/discover`) and 2025-era ones (`initialize`, kept on a
JSON-response transport). The authorization server (`mcpAuthRouter`, `requireBearerAuth`) stays on
`@modelcontextprotocol/sdk` 1.x, because v2 ships only the resource-server half. Don't drop 1.x
until v2 (or a companion package) has `/authorize`, `/token` and `/register`.

## Run it

```bash
npm ci && npm test
ENCRYPTION_KEY=$(openssl rand -hex 32) \
GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… \
BASE_URL=https://your.host npm run dev
```

| env | |
|---|---|
| `ENCRYPTION_KEY` | 32 bytes, hex or base64. **Losing it only forces users to reconnect**; leaking it exposes stored Google tokens |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | OAuth client from a **dedicated** Google Cloud project with Google Ads API access. Redirect URI: `<BASE_URL>/oauth/google/callback`. Unset = pages only, sign-in reports "not open yet" |
| `BASE_URL` | public origin, the OAuth issuer (default `https://camberstack.io`) |
| `DATA_DIR` | SQLite location (default `./data`) |
| `PRO_EMAILS` | emails treated as Pro |
| `FREE_CHANGE_CAP` | Free applies at most this many changes per 30 days (a whole number; unset = unlimited). Each change in an applied proposal counts (0.47.0; before, one `apply_changes` counted once however many it held); undo, the demo, a Tag Manager publish and calls before `plan_reset_at` don't count. A proposal that doesn't fit in what's left stops whole, with `changes_left`, `proposal_changes` and `proposal_fits_on` (null when it holds more than the cap). Past it, `apply_changes` returns a `Change limit:` notice (a normal result, not an error) with the date the next opens, and the proposal stays open; Plus, Pro and Agency are unlimited. The site, `billing`, the account page and the welcome email describe the cap, Plus is sold as unlimited changes on 1 account, and the `change_limit` email goes out an hour after the session ends, in the user's daytime (08:00–21:00 local). Prod: `10` since 0.31.0, replacing one-service Free (removed in 0.32.0) before it switched on |
| `FREE_DAILY_CAP` | Requests a UTC day for Free users who signed up at or after `FREE_DAILY_CAP_FROM`, in place of the change cap (a whole number; unset = off, everyone on the change cap). A request is a call that ran on the user's own data outside Search Console (`tool_calls.ok = 1`, `service` not empty or `search_console`); the demo, listings, failed calls and `apply_changes` never count, and nothing counts on the signup's UTC day. Past it, a counted call returns a `Daily limit:` notice (a normal result, before the account gate, logged with no service or query shape) with the reset time; from 80% the result carries `daily_limit` with what's left. `billing` and the account page show `requests_today`; the `daily_limit` email goes once, an hour after the session ends. Spec: `projects/camberstack/DAILY-CAP.md` |
| `FREE_DAILY_CAP_FROM` | ISO time the daily cap went on: signups from then are the daily cohort; earlier Free users keep `FREE_CHANGE_CAP`, and their personal `/plans` link says so |
| `FREE_CHANGE_CAP_FROM` | ISO time the cap went on; changes before it don't count, so everyone started at 0 (prod: `2026-11-12T01:54:44Z`, when 0.31.0 went live). Also the start of the admin paywall read. Unset = the whole 30 days count |
| `STRIPE_SECRET_KEY` / `STRIPE_PRO_PRICE_ID` | Pro subscription via Stripe Checkout; unset = no upgrade links |
| `STRIPE_PLUS_PRICE_ID` | the Plus plan's price; unset = no Plus offered |
| `STRIPE_AGENCY_PRICE_ID` | the Agency plan's price (its own product); unset = no Agency offered. Which plan a user is on follows their subscription's price, so a plan switch in Stripe's billing portal (which must list the prices) moves it within the hour |

The hosted HTTP server is `npm run start:http` (the Docker image runs `node dist/server.js`).
`npm start` is a stdio mode that needs no env, database or Google login: it lists every tool for
directory inspectors (Glama runs `mcp-proxy -- pnpm run start`), and any tool call answers with
the hosted URL to connect to. `pnpm-workspace.yaml` turns off native builds for pnpm installs, so
stdio mode installs anywhere; production installs with npm.

