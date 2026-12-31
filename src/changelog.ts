/**
 * What changed in each version, for people using Camberstack: /changelog renders it, and a GitHub release's notes
 * come from the same entry (`npx tsx src/changelog.ts <version>`). Newest first. Keep it to what users notice;
 * internal work (admin pages, deploys) stays in git.
 */
export interface Release { version: string; date: string; summary: string; items?: string[] }

export const CHANGELOG: Release[] = [
  { version: "0.63.2", date: "2026-12-31", summary: "The account overview is more careful about conversions that have gone quiet. It now treats them as a problem only when your account spent money and none of your primary conversions recorded anything in 30 days. If others did record, it mentions the quiet ones as a possible cleanup, and if you had no ad spend it says that is expected." },
  { version: "0.63.1", date: "2026-12-31", summary: "Checking many Merchant Center products one by one no longer uses up Google's daily limit on your store's account checks: your AI's lookups now share one read of the account's issues for up to ten minutes. And when Google doesn't answer one of those checks, your AI is told the list may be incomplete, instead of seeing nothing wrong." },
  { version: "0.63.0", date: "2026-12-28", summary: "Disconnecting Camberstack now cancels your paid plan too. You keep it to the end of the period you paid for, and it won't renew. If you connect again before then and want to keep it, turn renewal back on under Manage billing. Removing our access at Google, instead of on your account page, doesn't cancel a plan." },
  { version: "0.62.3", date: "2026-12-28", summary: "The Conversion Linker change now tells your AI when you don't need one: a Google tag on every page already does its job." },
  { version: "0.62.2", date: "2026-12-28", summary: "The Tag Manager check no longer tells you to add a Conversion Linker when your container already has a Google tag on every page: Google says that tag does the same job. If we suggested one and you added it, it does no harm and can stay." },
  { version: "0.62.1", date: "2026-12-28", summary: "Disconnecting Camberstack now tells you if you still have a paid plan, when it renews and how to cancel it. Disconnecting only removes our access to Google; it never canceled a plan, and nothing said so." },
  { version: "0.62.0", date: "2026-12-28", summary: "Share one plan with your team. Pro now includes 2 logins, and Agency and Agency 75 include 5, at the same price: invite teammates by email from your account page. Each person keeps their own Google sign-in and sees only what Google lets them open. You share the plan's account limit, and an account two of you use counts once. If the shared plan ends, gets smaller or no longer includes you, we email you what changes." },
  { version: "0.61.3", date: "2026-12-28", summary: "Working as a team? The plans page and your account page now say how to ask about sharing one plan: email us. Outside ChatGPT, your AI can tell you too when you ask about your plan. Today each person still needs their own plan." },
  { version: "0.61.2", date: "2026-12-22", summary: "Asking where your ads showed by country is more reliable. When your AI asked Google Ads for countries under the wrong name, our error sent it to a report that couldn't answer either; it now names the one that does." },
  { version: "0.61.1", date: "2026-12-21", summary: "Listing your Tag Manager containers now also names the demo container (sample data), so your AI can use it when you ask about the demo instead of saying it doesn't exist." },
  { version: "0.61.0", date: "2026-12-21", summary: "Camberstack has another address, for apps that list it under Tag Manager: https://camberstack.io/tag-manager/mcp. It's the same connection with every tool, and your AI starts from your Tag Manager containers instead of Google Ads. Nothing changes if you connected through https://camberstack.io/mcp." },
  { version: "0.60.0", date: "2026-12-20", summary: "When a paid plan ends after you used it on more Google Ads accounts than Free covers, you now pick which account Free keeps. Before, it kept whichever account your AI happened to use last, and the others stayed locked for up to 30 days." },
  { version: "0.59.3", date: "2026-12-20", summary: "Clearer Google Ads query errors in three cases. Asking for phone calls or top impression share for the whole account now points your AI to campaigns, where Google reports them, instead of to niche reports. Asking for a detail Google only returns inside a larger setting (such as a location group's radius) now says to ask for that setting whole, instead of saying it doesn't exist. And a report name that doesn't exist now names the fields that hold what it was after." },
  { version: "0.59.2", date: "2026-12-19", summary: "Excluding a Merchant Center product from Shopping ads or free listings (and including it again) now works when the same offer_id is in several languages or feeds, as a store selling in two languages has: every copy changes, and the summary names them. It used to refuse and send you to Merchant Center." },
  { version: "0.59.1", date: "2026-12-17", summary: "When account_overview finds primary conversions that recorded nothing in 30 days, your AI is now pointed to conversion_tracking, which gives the steps that fix each one, before it changes bids or budgets. It used to get only the list of quiet actions." },
  { version: "0.59.0", date: "2026-12-17", summary: "campaign_details now says whose conversion goals a campaign bids on: the account's defaults (change them and every campaign using them changes), goals set for that campaign alone, or a custom goal, with its name and the conversion actions in it." },
  { version: "0.58.3", date: "2026-12-15", summary: "When your Google login can't read a site in Search Console under any spelling of its address, your AI now hears that, which properties the login can read, and how to get access (the property's owner adds your Google account in Search Console). It used to be told to look the property up again, which couldn't help." },
  { version: "0.58.1", date: "2026-12-13", summary: "Ad schedules with quarter-hour times (like 8:30 or 17:45) can now be changed through Camberstack, and undo puts those exact times back. Your AI can also set quarter-hour times itself. A campaign whose schedule had them used to be refused." },
  { version: "0.58.0", date: "2026-12-10", summary: "Your AI can now read a Merchant Center product's own data: ask about one product and merchant_product_issues returns its link, description, price, sale price, images and the rest as Google holds them, alongside its issues. No Merchant Center report has these, so asking a report for them now says where they are." },
  { version: "0.57.8", date: "2026-12-10", summary: "When Google Analytics refuses a property your Google login can't read, your AI now hears which properties it can read, or that its role there is too low, and how access is granted, instead of a bare \"no permission\"." },
  { version: "0.57.7", date: "2026-12-10", summary: "Looking at an account's change history no longer counts as using that account, so it can no longer change which account your plan covers." },
  { version: "0.57.6", date: "2026-12-10", summary: "On a manager account, run_gaql now reads the manager's own details: its client accounts of every status and who has access. A login that holds only manager accounts used to be refused with no way forward." },
  { version: "0.57.5", date: "2026-12-08", summary: "Asking to change how a conversion imported from Google Analytics counts (one vs every) now tells you where to change it: Google Ads keeps its own Count setting for that conversion, separate from GA4, and only the Google Ads interface edits it. 0.57.4 could wrongly say nothing needed changing." },
  { version: "0.57.4", date: "2026-12-08", summary: "Asking to change how a conversion imported from Google Analytics counts now checks its key event in GA4: if it already counts the way you asked, you're told nothing needs changing; if not, your AI gets the exact GA4 change to propose." },
  { version: "0.57.3", date: "2026-12-08", summary: "Listing your Google Analytics properties now also names the demo property (sample data), so your AI can use it when you ask about the demo instead of saying it doesn't exist." },
  { version: "0.57.2", date: "2026-12-08", summary: "On https://camberstack.io/analytics/mcp, asking about demo property 000000001 now goes to the Google Analytics demo, not the Merchant Center demo that shares its number." },
  { version: "0.57.1", date: "2026-12-08", summary: "On https://camberstack.io/analytics/mcp, the disconnect tool now says it removes Camberstack's access to every Google service you added, not only Google Ads." },
  {
    version: "0.57.0", date: "2026-12-08",
    summary: "Camberstack has a second address for apps that list it under Google Analytics: https://camberstack.io/analytics/mcp. It's the same connection with every tool, and your AI starts from your GA4 properties instead of Google Ads. Nothing changes if you connected through https://camberstack.io/mcp.",
  },
  {
    version: "0.56.0", date: "2026-12-07",
    summary: "Page speed checks handle a whole site: your AI can send up to 25 pages in one call, and Camberstack tests them a few at a time and hands back the ones still to do, instead of your AI firing many calls at once and most of them failing.",
    items: [
      "Near the daily limit (100 pages a day, the same on every plan), a call tests the pages that fit and returns the rest, rather than testing none. Your AI hears how many are left and when the limit resets.",
      "Language versions of a page (/es/…, …-ar, ?lang=…) are tested once: they share a template, so the result covers them all and your daily pages go further. Your AI can still test one on its own.",
    ],
  },
  { version: "0.55.4", date: "2026-12-06", summary: "Behind-the-scenes fix to our error reporting. Nothing changes for you." },
  {
    version: "0.55.3", date: "2026-12-06",
    summary: "When your AI writes a Google Ads query Google rejects, the error now points it at what works more often: which fields it can filter on, which field a value belongs to, and the report that has the numbers, so it comes back with the data instead of moving on without it.",
  },
  {
    version: "0.55.2", date: "2026-12-06",
    summary: "When Google won't open your Google Ads account, your AI now says why and what to do: turn on 2-Step Verification, finish the account's setup in Google Ads, or ask an admin for access. It used to call some of these accounts closed. The first email after you connect says the same, instead of suggesting a question that can't work yet.",
  },
  {
    version: "0.55.1", date: "2026-12-04",
    summary: "Merchant Center finds a product when your AI gives its ID in a different case, such as shopify_gb_… for shopify_GB_…. Google Ads reports product IDs in lowercase, so an ID copied from your ads used to find nothing.",
  },
  {
    version: "0.55.0", date: "2026-12-03",
    summary: "Search Console finds the right property when your AI names a site the way you'd type it: https://example.com/ for a property listed as https://www.example.com/ or sc-domain:example.com, or a subdomain of a domain property. It used to stop at Google's \"insufficient permission\" error.",
    items: [
      "A subdomain such as https://shop.example.com/ is answered from the domain property, with search results limited to that subdomain's pages.",
      "The result says which property it used, so your AI tells you where the numbers come from. Changes still name the property exactly, as Search Console lists it.",
    ],
  },
  {
    version: "0.54.0", date: "2026-12-02",
    summary: "Campaign details now show the sitelinks, callouts, call and snippet assets set on the whole account, and which of them serve on the campaign, so your AI sees every asset a campaign's ads can show.",
  },
  {
    version: "0.53.0", date: "2026-11-30",
    summary: "Free is 10 applied changes every 30 days again, for everyone. New accounts from 0.52.0 move to it, with no daily request count.",
    items: [
      "Google's API quota is shared by everyone using Camberstack, so each login now has a daily limit on Google Ads requests: 150 a day on Free and 1,000 on paid plans. Few people ever reach it: it's above almost every day anyone has used Camberstack.",
      "A request is a read of, or proposal for, a real Google Ads account. Applying approved changes, undo, change history, the demo account and the other Google services never count, and the count resets at midnight UTC. Your AI hears when a few are left, so it can wrap up.",
    ],
  },
  {
    version: "0.52.0", date: "2026-11-30",
    summary: "New Free accounts get 20 requests a day in place of 10 applied changes a month, and your first day is unlimited.",
  },
  {
    version: "0.51.0", date: "2026-11-29",
    summary: "New: ask \"which of my clients need attention?\" and your AI checks every Google Ads account you manage at once.",
    items: [
      "**`accounts_health`** checks up to 75 client accounts in one go, last 30 days against the 30 before, and lists the ones that need a look, most urgent first: conversion tracking that stopped recording, ads that stopped spending, spend with no conversions, conversions down by half on similar spend, and disapproved ads.",
      "Checking doesn't use any of your plan's accounts. Every plan sees which accounts have which problem; the numbers behind each show for the accounts your plan covers (every account on Pro and above).",
    ],
  },
  {
    version: "0.50.0", date: "2026-11-29",
    summary: "New plan: Agency 75 covers up to 75 Google Ads accounts for $99/month. Agency users can switch from their account page, and the difference is prorated.",
  },
  {
    version: "0.49.5", date: "2026-11-29",
    summary: "Your AI can now change the default value and click window of a conversion imported from Google Analytics, with undo. Only its attribution stays locked, because Google doesn't allow changing it there.",
  },
  {
    version: "0.49.4", date: "2026-11-29",
    summary: "When your AI tries to change the value, conversion window or attribution of a conversion imported from Google Analytics, it's told where in Google Ads you can change it, instead of only that it can't.",
  },
  {
    version: "0.49.3", date: "2026-11-26",
    summary: "On Free, applying more changes at once than the plan includes now says so and how many fit, instead of failing with a date error.",
  },
  {
    version: "0.49.2", date: "2026-11-25",
    summary: "When a Merchant Center report query fails, your AI is told everything that's wrong with it at once, so it fixes it in one try.",
    items: [
      "**`merchant_report` errors** now add what Google's published Merchant field list finds: every field a view requires in SELECT, every condition it requires in WHERE (with the allowed values), and the view's real fields when a name doesn't exist. Google's own message names one problem per try; best-seller reports took four tries.",
      "**`merchant_report`'s description** names what the price competitiveness, price insights and best sellers views require, and adds `best_sellers_brand_view`.",
      "**Privacy:** the usage log now keeps the shape of a custom Merchant Center query, as it does for a custom Google Ads query: which fields and views it asked for, with every value removed. The privacy policy says so (updated 2026-11-25).",
    ],
  },
  {
    version: "0.49.1", date: "2026-11-24",
    summary: "When short answered calls from your ads aren't counted as conversions, your AI can now change the call length, with undo.",
    items: [
      "**Call length** (`set_conversion_settings`, new `call_min_seconds`): how long a call from your ads must last to count as a conversion, for call conversion actions. Undo puts the old length back.",
      "**`account_overview`'s short-calls check** now names the conversion action and shows how many of last month's answered calls each shorter length would have counted, so you can pick one.",
    ],
  },
  {
    version: "0.49.0", date: "2026-11-24",
    summary: "When conversions stop recording, conversion_tracking now says how to fix each one, so your AI can propose the fix, not just name the problem.",
    items: [
      "**`conversion_tracking` gives a `fix` for each problem**: a primary conversion action that recorded nothing, no primary action at all, or auto-tagging off. The steps depend on where the conversion comes from: a site tag (check Tag Manager for it, then add the conversion tag with its send_to filled in, a Conversion Linker, and publish), a GA4 import (is GA4 still recording the event?), an upload (did Google receive any?), or calls.",
      "Each one also offers to stop bidding on an action you no longer use, such as an old product's.",
    ],
  },
  {
    version: "0.48.1", date: "2026-11-23",
    summary: "Target a campaign by place name, and see a campaign's conversions per conversion action.",
    items: [
      "**Place names in targeting**: creating a campaign or changing its locations takes names (\"Austin, Texas\", \"Germany\", \"AT\") as well as Google's ids, matched with Google's own location lookup, as the keyword tools already do. The proposal's summary names every place before you approve it, and a match that might not be the place meant is pointed out.",
      "**`campaign_details`** now lists the campaign's conversions per conversion action in the window, with all conversions too, so secondary actions show up.",
    ],
  },
  {
    version: "0.48.0", date: "2026-11-23",
    summary: "New on Plus and above: ask what changed lately, and see which campaigns moved, on what day, and what was changed in the account around then.",
    items: [
      "**`performance_trend`**: the last 7 to 90 days against the same length before, for the account or one campaign. It lists the campaigns that moved (spend, conversions, cost per conversion), finds the day each one shifted, shows impression share lost to budget and rank before and after, and lines that day up against Google's change log: every change, whether made in Google Ads, through Camberstack, by another tool, a rule or an auto-applied recommendation. Where the numbers point one way it says what to look at next, such as a budget that started limiting a campaign. Plus the day-by-day line.",
      "It's on Plus, Pro and Agency, and works on the demo account for anyone. On Free, it says it's part of a paid plan and the other read tools keep working.",
    ],
  },
  {
    version: "0.47.2", date: "2026-11-22",
    summary: "Asking for your account-level negative keywords now gets them, instead of a dead end.",
    items: [
      "**Account-level negative keywords:** they live in a negative keyword list, not on the account itself, so the AI's first guess at reading them failed and it often went on without them. The error it gets now names where the keywords are (the list's own entries) and how to reach that list from the account, and does the same for any field that only exists under another part of Google Ads.",
    ],
  },
  {
    version: "0.47.1", date: "2026-11-21",
    summary: "What you applied before 0.47.0 still counts as it did, once per approval.",
    items: [
      "**No back-dating:** approvals applied before Free began counting each change (0.47.0, earlier today) count once each, as they did when you made them. Only changes applied from 0.47.0 on count one by one, so nobody's count jumped.",
    ],
  },
  {
    version: "0.47.0", date: "2026-11-21",
    summary: "On Free, each change in a proposal now counts toward the 10 a month, not each approval.",
    items: [
      "**Free counts changes, not approvals:** a proposal of 5 edits uses 5 of Free's 10 applied changes every 30 days. Before, one approval counted once however many edits it held, so a single apply could make dozens of changes.",
      "**A proposal that doesn't fit stops whole:** nothing is applied in part. The answer says how many changes are left, that a smaller proposal can be applied now, and the date the whole one fits (or that it's larger than Free allows in 30 days). Undo, the demo account and publishing Tag Manager changes still don't count.",
    ],
  },
  {
    version: "0.46.5", date: "2026-11-19",
    summary: "An Analytics report on a connection without Google Analytics now answers with the link to add it, not an error.",
    items: [
      "**`analytics_report` without Google Analytics added:** it came back as an error (with the link inside the message) instead of the normal answer the other tools give: what's missing and a one-click `grant_url` to add it.",
    ],
  },
  {
    version: "0.46.4", date: "2026-11-19",
    summary: "Page speed checks sent alongside another check now wait their turn instead of failing.",
    items: [
      "**`landing_page_speed` called twice at once:** a page waiting for one of your 4 test slots gave up after 8 seconds, shorter than a single test, so a second check sent alongside a first of 4 or more pages came back as \"No page could be checked\". Pages now wait up to 30 seconds, and one that waited runs on the time left before your AI stops waiting. If that runs out, it says so and doesn't count toward your daily limit.",
    ],
  },
  {
    version: "0.46.3", date: "2026-11-19",
    summary: "Page speed checks of many pages at once no longer all fail, and pages Google never tested don't use up your daily limit.",
    items: [
      "**`landing_page_speed` and many pages:** Google turns away tests when one account starts too many at once. An AI that checked about 30 pages in parallel got every one back as \"No page could be checked\". Now at most 4 of your pages are tested at a time and the rest wait their turn. A page Google turns away is tried once more, and a page that can't get a turn says so.",
      "**Daily limit:** pages Google never tested (turned away, over quota, unreachable, or still waiting their turn) no longer count toward your 100 pages a day.",
    ],
  },
  {
    version: "0.46.2", date: "2026-11-19",
    summary: "Keyword numbers no longer show a close variant as a keyword with no searches.",
    items: [
      "**`keyword_metrics` and close variants:** Keyword Planner counts close variants (\"surf school\", \"surf schools\", \"surfing school\") as one keyword. A variant used to come back as its own row with no numbers, which read as no searches. Now the row with the numbers lists the others as `close_variants`, and `no_data` holds only keywords Google has no numbers for.",
    ],
  },
  {
    version: "0.46.1", date: "2026-11-19",
    summary: "Keyword research understands more place names, and picks the likeliest place instead of refusing.",
    items: [
      "**Locations by name:** `keyword_ideas` and `keyword_metrics` now look places up with Google's own place search, so names in other languages (\"Nueva York\") and full names that several places share (\"Las Palmas de Gran Canaria, Canary Islands, Spain\") work. When a name fits several places, the most populous is counted, and the result names it with the others' ids so your AI can pick another. Country codes and \"worldwide\" work as before.",
    ],
  },
  {
    version: "0.46.0", date: "2026-11-18",
    summary: "A site audit: Camberstack crawls your website and reports what holds back indexing and clicks.",
    items: [
      "**`search_console_site_audit`**: crawls a verified Search Console property's own site (up to 300 pages, politely, obeying robots.txt) and reports broken pages and the links to them, redirect chains, noindex or redirecting pages in the sitemap, canonical conflicts, missing or duplicate titles and descriptions, H1 problems, orphan pages nothing links to, pages missing from the sitemap and slow pages. It also checks a sample of pages in Google's index, the likeliest problems first. It changes nothing.",
    ],
  },
  {
    version: "0.45.1", date: "2026-11-18",
    summary: "Campaign details list the keywords in the shared negative lists a campaign uses.",
    items: [
      "**Shared negative lists:** `campaign_details` now shows each list's keywords and match types, not just its name and size (up to 200 keywords across lists).",
    ],
  },
  {
    version: "0.45.0", date: "2026-11-18",
    summary: "Five new read tools answer the questions people most often asked for a custom query: a campaign's setup, conversion tracking, search terms, ads and keywords.",
    items: [
      "**`campaign_details`**: one campaign's status and why it isn't serving, budget, bid strategy and targets, networks, locations by name, languages, ad schedule, negative keywords and shared lists, sitelinks and other assets, the conversion goals it bids on, its ad groups with results, and impression share lost to budget and rank.",
      "**`conversion_tracking`**: every conversion action with its conversions in the window and last conversion date, primary or secondary, how it counts and values them, the GA4 event behind an imported one, plus the account's auto-tagging and the goals bidding uses. It flags primary actions that recorded nothing.",
      "**`search_terms_report`**: what people searched before clicking, with the keyword each matched, sorted by cost, and how much went to terms that never converted.",
      "**`ads_report`** and **`keywords_report`**: ads with their headlines, descriptions, ad strength and policy issues; keywords with Quality Score and its three parts. Each covers the whole account, or one campaign or ad group.",
    ],
  },
  {
    version: "0.44.6", date: "2026-11-18",
    summary: "Keyword research can count searches worldwide.",
    items: [
      "**Worldwide:** `keyword_ideas` and `keyword_metrics` take `\"worldwide\"` (or \"global\", \"all countries\") as the location, and count searches in every country. Leaving the location out still counts where your campaigns run.",
    ],
  },
  {
    version: "0.44.5", date: "2026-11-18",
    summary: "Page speed tests explain a page that shows nothing in Google's mobile test, and a result with no score.",
    items: [
      "**Blank pages:** when Google's mobile test sees nothing appear on screen, `landing_page_speed` says what that means for real visitors and suggests the desktop test, instead of passing on Lighthouse's advice about browser windows.",
      "**Every page named:** when none of several pages could be tested, each one's reason is listed.",
      "**No score:** a test that ran but has no score says which measurement was missing; the other numbers still stand.",
    ],
  },
  {
    version: "0.44.4", date: "2026-11-18",
    summary: "When Google won't let a campaign bid on a conversion goal, the proposal now says why, in Google's words.",
    items: [
      "**Conversion goals:** `set_conversion_goal` leaves a goal Google refuses to turn on as it is, whatever error Google gives, and quotes Google's reason in the ⚠ line when it names one. The rest of the proposal goes ahead as before.",
    ],
  },
  {
    version: "0.44.3", date: "2026-11-18",
    summary: "Search Console and Google Analytics reports take a start or end date on its own, and long Search Console ranges no longer fail.",
    items: [
      "**One date is enough:** give only a start date and the report runs to the latest day with data; give only an end date and it counts the usual number of days back from it.",
      "**All-time Search Console questions:** a range longer than the 16 months Google keeps now starts at the oldest day Google has, instead of failing. The result shows the dates it covered.",
      "**Keyword volumes by location** now cover the same months as the total when you ask for a longer history.",
    ],
  },
  {
    version: "0.44.0", date: "2026-11-17",
    summary: "The account overview now runs ready-made checks for problems that used to take custom queries, and Local Services ads have their own report.",
    items: [
      "**Ready-made checks** in `account_overview`: conversion actions that were recording and stopped (a lead form or tag that broke), answered calls from ads too short to count as conversions, keywords whose own final URL replaces the ad's page, and bid strategy changes from the last 30 days with who made them.",
      "**Attorney advertising wording:** on a law firm's account, the overview points out words like \"expert\", \"specialist\", \"top-rated\" or \"guaranteed\" in live ads, and a proposal flags them in new ad text before you approve. Rules differ by state, so it's a prompt to check, not legal advice.",
      "**Local Services ads** (`local_services_report`, read-only): spend, leads by type, status and charge, credits, and Google's verification checks on the business. Lead contact details are left out.",
      "**A look at your other accounts:** when your login has more accounts than your plan covers, before you choose or after, `account_overview` can preview any of them once every 30 days, read-only, without changing which accounts your plan covers.",
    ],
  },
  {
    version: "0.43.0", date: "2026-11-17",
    summary: "Your AI can now change the bid on a Shopping product group, with an undo like any other change.",
    items: [
      "**Product group bids** (`set_product_group_bid`): raise, lower or clear the max CPC of one product group in a Shopping campaign. The proposal names the group by what it holds, such as brand \"Acme\" or custom label 0 \"sale\", and shows the bid before and after.",
      "**Warnings first:** the proposal flags a bid more than twice the current one, and a campaign that bids automatically, where Google ignores product group bids.",
    ],
  },
  {
    version: "0.42.2", date: "2026-11-17",
    summary: "Asking to change a Shopping product group as if it were a keyword now gets a clear answer instead of an error.",
    items: [
      "**Shopping product groups:** keyword bid, pause, enable and delete changes take keywords only. Given a product group (or an audience), they now say so and point your AI to the ad group's bid, instead of failing with an internal error.",
    ],
  },
  {
    version: "0.42.1", date: "2026-11-17",
    summary: "Keyword research takes Taiwan, Hong Kong and the other places Google doesn't list as countries, and says which Chinese to count.",
    items: [
      "**Markets by code:** \"TW\", \"HK\", \"PR\" and 24 more places Google keeps apart from its country list (Macao, Puerto Rico, Greenland, Kosovo, …) now work by name or two-letter code, like any country.",
      "**Chinese:** Keyword Planner counts Chinese only as simplified or traditional. Asking for \"zh\" or \"Chinese\" now names both, so your AI can pick one instead of hitting a dead end.",
    ],
  },
  {
    version: "0.42.0", date: "2026-11-16",
    summary: "Camberstack now uses Google Ads API v26, ahead of v23's retirement in February 2027.",
    items: [
      "Your questions and changes work as before. A few old field names Google retired are now pointed to their replacements when your AI asks for them.",
      "**Demand Gen video campaigns:** Google now lays text from the ad over the videos by default for new video ads, and the proposal says so before you approve.",
    ],
  },
  {
    version: "0.41.0", date: "2026-11-16",
    summary: "Keyword research across markets, and from a whole website.",
    items: [
      "**Compare markets in one ask** (`by_location` on keyword volume): each country or place is counted on its own as well as together, with its searches, competition and bids, instead of one question per market.",
      "**Ideas from a whole site** (`site` on keyword ideas): give a domain, yours or a competitor's, and Keyword Planner draws ideas from every page it knows there, not just one.",
    ],
  },
  {
    version: "0.40.0", date: "2026-11-16",
    summary: "Keyword research shows the trend and up to four years of history.",
    items: [
      "**Keyword ideas show their trend.** Each idea now comes with its searches month by month, so your AI no longer looks the same ideas up a second time to see whether they're growing.",
      "**Up to four years of history** (`months`, on keyword ideas and keyword volume): compare this year with last, or see a keyword's season, instead of only the last 12 months.",
      "**Competition as a number from 0 to 100**, next to Google's low/medium/high, so keywords at the same level can be told apart.",
    ],
  },
  {
    version: "0.39.0", date: "2026-11-16",
    summary: "Fix or retire Google Analytics custom definitions without leaving the chat.",
    items: [
      "**Change a metric's unit** (`set_custom_metric_unit`): a plain number that's really seconds or miles is changed in place, keeping the metric; a money metric can switch between revenue and cost data. Undo puts it back.",
      "**Archive a custom dimension or metric** (`archive_custom_dimension`, `archive_custom_metric`), including ones registered in Google Analytics itself. Google Analytics can't restore an archived one, and the proposal says so.",
      "Google Analytics sets a money unit only when a metric is registered and never changes it after. When that's what you ask for, your AI is told the way through: archive the metric, then register it again as money.",
    ],
  },
  {
    version: "0.38.0", date: "2026-11-16",
    summary: "Custom metrics too: Camberstack can register a number your site sends as a Google Analytics custom metric.",
    items: [
      "**Register custom metrics** (`register_custom_metric`): a numeric parameter like an order's weight or a video's watch time, as a plain number, money, distance or time. A money metric is marked as revenue or cost data, as Google requires, and the proposal says who in Google Analytics stops seeing it. Undo archives it.",
      "Asking for an unregistered custom metric in a report now leads to that proposal instead of Google Analytics' admin, so custom definitions no longer need a trip there.",
    ],
  },
  {
    version: "0.37.0", date: "2026-11-16",
    summary: "Report on the parameters your site sends: Camberstack can register them as Google Analytics custom dimensions.",
    items: [
      "**Register custom dimensions.** Google Analytics reports an event parameter (a form's id, a plan name) only once it's registered as a custom dimension. Your AI used to send you to Google Analytics' admin to do that. It can now propose it (`register_custom_dimension`) for you to approve, and undo archives it.",
      "**See what's registered.** Analytics setup now lists the property's custom dimensions and metrics, with the exact name a report uses (for example customEvent:form_id).",
      "Google Analytics counts a new custom dimension from when it's registered, not for earlier visits, and it shows in reports after 24 to 48 hours. The proposal says so before you approve.",
    ],
  },
  {
    version: "0.36.0", date: "2026-11-16",
    summary: "Keyword research counts searches where your campaigns run, and you can name a market in words.",
    items: [
      "**Your own market by default.** Keyword ideas and search volumes used to count the United States in English unless your AI passed a location. They now count the locations your campaigns target, in your campaigns' language. An account with no location targeting still gets the United States in English.",
      "**Markets in words.** Your AI can ask for \"Austria\", \"AT\" or \"Springfield, Illinois\" instead of looking up Google's location ids first, and a language as \"German\" or \"de\". A place name that matches several places comes back with each one's id to pick from.",
      "**Every result says which market it counted**, by name, and whether that came from your campaigns, from the request or from the default. A market you name counts searches in every language unless a language is named too.",
    ],
  },
  {
    version: "0.35.12", date: "2026-11-15",
    summary: "Switching a campaign's conversion goal works when Google won't turn one of its goals on.",
    items: [
      "Google refuses to turn on some conversion goals through the API, and one refusal failed the whole change. Camberstack now checks each goal first, leaves a refused one as it is and says so in the summary.",
      "A page speed test that runs too long now links the test on pagespeed.web.dev instead of suggesting a retry that would time out again.",
    ],
  },
  {
    version: "0.35.11", date: "2026-11-15",
    summary: "Search category reports by subcategory or search term run again.",
    items: [
      "Google refuses a LIMIT on search category insights split by subcategory or search term. Camberstack's own row cap added one, so those queries failed since 0.35.6 although the query had none. It now drops the LIMIT it added and runs the query.",
    ],
  },
  {
    version: "0.35.10", date: "2026-11-14",
    summary: "Merchant Center account problems now include what Merchant Center's own diagnostics show.",
    items: [
      "**Fuller account issues.** When you ask why products aren't showing, account-level problems now also come from Merchant Center's own diagnostics list, and a missing business address in Business info is flagged, so your AI sees what the Merchant Center \"Needs attention\" page sees.",
    ],
  },
  {
    version: "0.35.9", date: "2026-11-14",
    summary: "Negative keywords on a campaign type that can't take them now say why.",
    items: [
      "**Clear answers on negative keywords.** Smart, App, Hotel and Local Services campaigns don't take negative keywords, and Google's refusal didn't say so. Your AI now hears the reason (and, for Smart campaigns, where to edit keyword themes instead), and if Google refuses on any other campaign type, it's told which type so it stops retrying.",
    ],
  },
  {
    version: "0.35.8", date: "2026-11-14",
    summary: "Setting a campaign's conversion goal no longer fails on goals Google can't name.",
    items: [
      "**Conversion goals with an unrecognized type.** Some campaigns carry a goal that Google's API reports only as UNKNOWN, and Google refuses any change to it, so asking your AI to scope the campaign to one goal used to fail outright. Camberstack now leaves that goal alone and makes the rest of the change. If it still counts toward bidding, the summary says so and tells you where to turn it off in Google Ads.",
    ],
  },
  {
    version: "0.35.7", date: "2026-11-14",
    summary: "Your AI can now bid to show at the top of the page.",
    items: [
      "**Target impression share bidding.** Ask your AI to put a Search campaign at the top of the page (or the very first ad, or anywhere on the page) for a share of searches, like 70%, with an optional most-per-click. Like every bid strategy change, it's a proposal you approve, and undo restores the strategy you had.",
    ],
  },
  {
    version: "0.35.6", date: "2026-11-13",
    summary: "Change-history queries no longer need a LIMIT, and very large queries are capped.",
    items: [
      "**Change-history queries just work.** Google requires a LIMIT on `change_event` queries, so ones without it used to fail. Camberstack now adds one when your AI leaves it out.",
      "**Very large queries are capped at 10,000 rows.** Your AI still sees the first 500, as before. When a query matches more than 10,000 rows, it now says the count is a floor and to aggregate or filter instead.",
      "**A Google service that doesn't answer is cut off after 90 seconds** with a plain message, instead of leaving the request hanging.",
    ],
  },
  {
    version: "0.35.5", date: "2026-11-13",
    summary: "A Google service you haven't added yet no longer shows as an error.",
    items: [
      "**Asking for a Google service you haven't added no longer looks like a failure.** When a request needs Search Console, Analytics, Tag Manager, Merchant Center or Google Ads edit access that your connection doesn't have yet, your AI now gets a plain answer with the one-click link to add it, instead of an error.",
    ],
  },
  {
    version: "0.35.4", date: "2026-11-13",
    summary: "A Google Analytics report Google gives up on gets a lighter retry.",
    items: [
      "**When Google Analytics times out on a report, your AI tries a lighter one.** Google sometimes gives up on a report after about a minute. Your AI used to get only Google's error page and run the same report again; it now hears what happened and asks for a shorter date range or fewer details, which usually returns.",
    ],
  },
  {
    version: "0.35.3", date: "2026-11-13",
    summary: "A new Google Ads account isn't mistaken for a closed one.",
    items: [
      "**A brand-new account still being set up in Google Ads is no longer called closed.** Google answers the same way for both, so your AI now explains that a new account opens once its setup is finished, and asks you, instead of telling you to stop using it.",
    ],
  },
  {
    version: "0.35.2", date: "2026-11-13",
    summary: "Fewer emails at once.",
    items: [
      "**Camberstack's emails are spaced out.** At most one at a time, a few days apart, so a note about a plan limit and a check-in never land together.",
    ],
  },
  {
    version: "0.35.1", date: "2026-11-13",
    summary: "Google Analytics reports hold up better when Google is slow.",
    items: [
      "**Many reports at once no longer trip Google's limit.** Camberstack runs a few Analytics reports at a time and queues the rest, waits and retries once if Google still says too many, and if it persists, tells your AI to wait a minute and run reports one at a time.",
    ],
  },
  {
    version: "0.35.0", date: "2026-11-12",
    summary: "Your AI tells you when a change's results are in.",
    items: [
      "**Come back after a change and you'll hear about it.** Once a change's before/after results are ready, 7 days after it applied, your AI mentions it the next time you look at your accounts, once, and can show you the figures.",
    ],
  },
  {
    version: "0.34.1", date: "2026-11-12",
    summary: "On Free, a heads-up before your 10 changes run out.",
    items: [
      "**From your 7th applied change,** each apply says how many of Free's 10 changes are left this month and when the next one opens, so the limit never comes as a surprise.",
    ],
  },
  {
    version: "0.34.0", date: "2026-11-12",
    summary: "See what your changes did: before vs after, from Google's own numbers.",
    items: [
      "**Ask \"how did my changes do?\"** From 7 days after a change, your AI can compare the days before and after it: what the searches your negative keywords block cost, what a paused keyword or campaign was spending and how the rest of its campaign did, a campaign before and after a budget or bid strategy change, and what new campaigns, ad groups and keywords have done since.",
      "**If something else changed the campaign meanwhile** (it was paused, or its budget or bid strategy changed, in Google Ads or anywhere else), the result says so, so a drop isn't credited to the wrong change.",
      "**Change history says when** each change's results are ready. Try it now on the demo account, which shows results straight away.",
    ],
  },
  {
    version: "0.33.2", date: "2026-11-12",
    summary: "On Plus or Pro, one email when you reach your plan's accounts.",
    items: [
      "**Reached your plan's Google Ads accounts?** The next morning, one email says when another account opens and what the plan above covers, with a link to switch.",
    ],
  },
  {
    version: "0.33.1", date: "2026-11-12",
    summary: "Undoing several changes at once works in one step.",
    items: [
      "**Approve several undos together** and each one is applied in turn, still free under Free's 10 changes.",
    ],
  },
  {
    version: "0.33.0", date: "2026-11-12",
    summary: "Approve several proposals together and they apply as one change.",
    items: [
      "**One request, one change**: when a request takes more than one proposal (adding exact-match negatives and removing the broad ones they replace), approving them together applies them as one, all or nothing, and it counts once toward Free's 10 changes.",
      "**Keywords are checked for quote marks and brackets**: match type is set on its own, so text like \"fighter jet\" or [diy] is caught before it reaches Google as part of the keyword.",
    ],
  },
  {
    version: "0.32.1", date: "2026-11-12",
    summary: "Free's 10 changes a month: publishing tags is free, and a cancelled plan starts Free at 0.",
    items: [
      "**Publishing Tag Manager changes on their own doesn't count** toward Free's 10 changes: the tag changes were counted when you applied them.",
      "**After a paid plan ends, Free starts at 0**: changes applied while you were on Plus, Pro or Agency don't count.",
      "**Applied changes on every service count toward the same 10**, so the email about the limit only comes while you're still at it, with the date the next change opens.",
    ],
  },
  {
    version: "0.32.0", date: "2026-11-11",
    summary: "Free's 10 changes a month are counted the same however they're applied.",
    items: [
      "**Several approvals at once** count each one: applying many proposals in parallel can't go past Free's 10 changes every 30 days.",
      "**Undo is still free**, but undoing an undo counts as a change: it applies the original change again.",
      "**\"Change limit\" in the docs**: what it means, and what keeps working (asking, reading, proposing, undo and change history).",
    ],
  },
  {
    version: "0.31.1", date: "2026-11-11",
    summary: "Free includes 10 applied changes every 30 days, and keeps every Google service. Plus has unlimited changes.",
    items: [
      "**Free keeps every service.** The one-service Free plan announced for November 15 isn't happening: Google Ads, Search Console, Google Analytics, Merchant Center and Tag Manager stay on Free together.",
      "**Free includes 10 applied changes every 30 days**, counted from November 12, so everyone starts at 0. A change counts when you approve and apply a proposal, however many edits it holds. Undo and the demo account don't count, and asking, reading and proposing are never limited. Past the limit, nothing is applied: the proposal stays open, and the answer says when the next change opens. Changes on every service (Google Ads, Search Console, Google Analytics, Merchant Center and Tag Manager) count toward the same 10.",
      "**Plus ($7/month) has unlimited applied changes** on one Google Ads account; Pro and Agency do on more.",
    ],
  },
  {
    version: "0.30.1", date: "2026-11-11",
    summary: "In ChatGPT, the tool that takes the account you pick is now named for what it does.",
    items: [
      "**`choose_account`** (ChatGPT): when your plan asks which Google Ads or Merchant Center account to work on, ChatGPT records your choice with `choose_account`. It was `switch_account`, but there has been no switching since 0.29.0. Claude and other apps keep `switch_account`, which works the same way.",
    ],
  },
  {
    version: "0.30.0", date: "2026-11-11",
    summary: "Google Tag Manager: check your conversion tracking, and fix tags with your approval.",
    items: [
      "**Tracking check** (`tag_manager_setup`): a container's tags, what each sends where and when it fires, what isn't published yet, and the problems worth fixing: a Google Ads conversion tag with no Conversion Linker or firing on every page, a tag that never fires, retired Universal Analytics.",
      "**Tag changes** (`propose_tag_manager_changes`): add a Google tag, Google Ads conversion tag, GA4 event tag or Conversion Linker; pause, unpause or delete a tag; create a container; and publish. Changes stay in the workspace until a publish you approve puts them on your site, and each one can be undone. Deleting a container can't be, and the proposal warns you first.",
      "**Tag Manager is a box on the sign-in screen**, next to the other four services. Already connected? The first time you ask about Tag Manager, you get a link that adds it; no reconnecting. `tag_manager_containers` lists your web containers, and a demo container with sample data is there to try first.",
      "**Tag Manager is included on every plan**, Free too. It needs no Google Ads account.",
    ],
  },
  {
    version: "0.29.2", date: "2026-11-08",
    summary: "Google Analytics setup reads ride out Google's brief outages.",
    items: [
      "**`analytics_setup`**: when Google Analytics briefly answers \"service unavailable\", Camberstack retries the read instead of failing, so your AI gets the property's streams, key events and Google Ads links in one call. Changes are never retried.",
      "`gaql_fields` is gone: field lookups have been part of `run_gaql` (a query with no FROM) since 0.14.0, and no app has called it in two weeks.",
    ],
  },
  {
    version: "0.29.1", date: "2026-11-06",
    summary: "Google Analytics reports recover from a wrong field name in one step.",
    items: [
      "**`analytics_report`**: when GA4 rejects a metric or dimension name, the answer now lists the closest names your property really has (for `purchases`, `ecommercePurchases` first), and for a custom field, the custom definitions registered on the property. Google's own \"Did you mean\" is a spelling guess and was often wrong.",
      "For Google search queries, clicks and positions, `analytics_report` now points to `search_console_performance`: GA4's Search Console fields need the two linked and combine with few dimensions.",
    ],
  },
  {
    version: "0.29.0", date: "2026-11-06",
    summary: "A plan's Google Ads accounts no longer switch: once they're taken, another opens after one has gone 30 days unused, or on a bigger plan.",
    items: [
      "**No account switch.** Your AI still asks which account to use first. After that, a different account answers `Plan limit` with the date it opens and the upgrade options, instead of offering to switch and lock the one you were using.",
      "`list_accounts` marks each account `active` or `locked` once the plan is full; `switch_account` is now only how the AI takes the account you picked.",
    ],
  },
  {
    version: "0.28.0", date: "2026-11-05",
    summary: "Merchant Center is a box on the sign-in screen.",
    items: [
      "**Merchant Center is a box on the sign-in screen**, next to Google Ads, Search Console and Google Analytics. Untick it if you don't sell products; you can add it later through a link Camberstack gives you. Already connected? The first time you ask about Merchant Center, you get that link; no reconnecting.",
    ],
  },
  {
    version: "0.27.0", date: "2026-11-04",
    summary: "Landing page speed: check whether your ad landing pages are fast for real visitors, and what to fix first.",
    items: [
      "**`landing_page_speed`** runs Google PageSpeed Insights on up to 5 pages: Core Web Vitals from real Chrome visitors over the last 28 days, a fresh Lighthouse score, and the fixes worth most, biggest saving first. Landing-page experience is part of an ad's Quality Score.",
      "Works on any public page and needs no Google service in your connection, so it's on every plan. Try it on the demo website, northwind-plumbing.example.",
    ],
  },
  {
    version: "0.26.1", date: "2026-11-04",
    summary: "Camberstack's listings now describe all four Google services it connects: Google Ads, Search Console, Google Analytics 4 and Merchant Center. No change to tools.",
  },
  {
    version: "0.26.0", date: "2026-11-04",
    summary: "Google Merchant Center: find out why products aren't showing on Google, and fix them with your approval.",
    items: [
      "**Product problems** (`merchant_product_issues`): account issues, how many products are eligible, limited, pending or disapproved, and every issue with the products it affects, worst first.",
      "**What a problem costs** (`merchant_ad_spend`): products with problems next to what each earned in Shopping and Performance Max ads, most value first. Uses Google Ads and Merchant Center together.",
      "**Reports** (`merchant_report`): clicks and impressions per product across Shopping ads and free listings.",
      "**Product fixes** (`propose_merchant_changes`): change a price, GTIN or title, leave a product out of Shopping ads or free listings, or add products of your own. Your feed is never edited, nothing applies until you approve it, and each change can be undone.",
      "**Merchant Center is a service of its own on every plan.** Accounts count separately from Google Ads, and the first call gives you a link that adds Merchant Center to your connection, no reconnecting.",
    ],
  },
  {
    version: "0.25.0", date: "2026-10-31",
    summary: "Search Console changes: submit and remove sitemaps, and add or remove properties, with your approval.",
    items: [
      "**Sitemaps** (`submit_sitemap`, `delete_sitemap`): submit a new one, resubmit one so Google reads it again, or remove one. Undo reverses a new submission and a removal.",
      "**Properties** (`add_site`, `remove_site`): a new property stays unverified until you verify it in Search Console, unless you already own its domain there. Removing a verified one can't be undone, and the summary warns you first.",
      "**Send feedback from your AI app** (`send_feedback`): report a bug or ask for something Camberstack can't do, without leaving the chat. You see the message first, and it goes straight to the person who builds Camberstack.",
      "**Search Console access now includes editing**, and every change still needs your approval. If you connected before this, your first change gives you a link that adds it, with no reconnecting.",
    ],
  },
  {
    version: "0.23.0", date: "2026-10-30",
    summary: "Remarketing lists, acting on Google's recommendations, review requests, and a fix for logos on Search.",
    items: [
      "**Remarketing lists** (`create_remarketing_list`): a list of your site's visitors built from the Google tag, with no customer data uploaded. `set_campaign_audience` adds a list to a campaign in observation, with an optional bid change, and takes it off again.",
      "**Google's recommendations** (`act_on_recommendation`): apply or dismiss one. Applying has no undo and Google picks the details, so the summary warns you first. `account_overview` also links to the recommendations page.",
      "**Ask Google to review a refused ad or keyword:** when a refusal is exemptible and you say it complies, your assistant can resubmit it with a review request. It can't run until Google approves, and prohibited content can't be exempted.",
      "**Fixed:** adding a logo to a Search campaign failed. It now uses Google's business logo, and says so if the campaign already has one.",
    ],
  },
  {
    version: "0.22.0", date: "2026-10-30",
    summary: "Ad schedules, device bids, callouts and other assets, AI Max, and conversion settings.",
    items: [
      "**Ad schedules** (`set_ad_schedule`): choose which days and hours a campaign runs, with optional bid changes. The summary warns that hours left out stop showing ads.",
      "**Device bids** (`set_device_bid`): raise or lower bids on desktop, mobile or tablet. Smart bidding ignores everything except -100%, and the summary says so.",
      "**More campaign assets:** add callouts, structured snippets, a business name, logos and images (`add_campaign_assets`), and take them off again (`delete_campaign_assets`).",
      "**AI Max and Google-written text** (`set_ai_max`): turn them on or off in one change. Google only allows Google-written text on Search with AI Max on, and turning AI Max off turns that text off too.",
      "**Conversion settings** (`set_conversion_settings`): change a conversion action's value, counting window or attribution, with undo. Actions imported from GA4 stay managed there.",
    ],
  },
  {
    version: "0.21.0", date: "2026-10-30",
    summary: "Delete what you no longer want, edit an ad in place, manage ad group and shared negatives, and see what needs a look in the overview.",
    items: [
      "**Delete what you no longer want:** keywords, ads, ad groups, campaigns, a campaign's negative keywords and its sitelinks. Google can't restore a deleted ad, ad group or campaign, so the summary warns you before you approve and there's no undo. Undo adds a keyword, negative or sitelink back; a sitelink comes back as a new one, so its history restarts.",
      "**To change a sitelink,** your assistant replaces it: Google can't edit one in place.",
      "**Edit a responsive search ad in place** (`edit_responsive_search_ad`): change its words or link and it keeps its ID and its stats, instead of starting again as a new ad. Google reviews it again, and undo puts the old text and pins back.",
      "**Negatives at every level:** ad group negatives, so one group stops catching another's searches, and shared negative lists you can create, edit, and put on or take off campaigns.",
      "**`account_overview` now says what needs a look:** ads with policy problems and why, Google's open recommendations, and primary conversions with nothing recorded in 30 days.",
      "**A safer account switch:** `switch_account` waits until you've seen what a switch would lock, and an account your login can't reach no longer uses it up.",
    ],
  },
  {
    version: "0.20.0", date: "2026-10-29",
    summary: "Remove a conversion action, recount a GA4 key event, and track calls from ads.",
    items: [
      "**Remove a conversion action** (`remove_conversion_action`). Google can't restore a removed action, so the summary warns you before you approve and there's no undo, except for one imported from GA4, which undo imports again. Past conversions stay in your reports.",
      "**Recount a GA4 key event** (`set_key_event_counting`): once per event or once per session, with undo. Google Ads won't recount a conversion imported from GA4, so when you ask, your assistant now proposes this instead.",
      "**Count phone calls as conversions:** `create_conversion_action` takes calls from the number in your ads or from a Google forwarding number on your site, counting those that last a minimum length (60 seconds by default).",
      "**A campaign on maximize conversion value can switch bid strategy**, with undo. Before, Camberstack refused because it couldn't put it back.",
      "**Accounts under a manager inside another manager now show up** in `list_accounts`; only the first level was read before.",
      "**Plans:** Pro covers 5 Google Ads accounts, and Agency covers 25. From November 15, Free covers one Google service at a time (Google Ads, Search Console or Google Analytics), and Plus covers all three on one Google Ads account. /plans lists what each includes.",
      "**Clearer answers:** a change that's already in place says so instead of failing; an experiment's trial campaign is named as one; an account you can't reach names the login and how to get access; and more `run_gaql` errors point at the field or filter that works.",
    ],
  },
  {
    version: "0.19.0", date: "2026-10-23",
    summary: "Pick your account first, and an account switch is a question, not an error.",
    items: [
      "**With more Google Ads accounts than your plan covers, your assistant asks which to start on** before using any of them, instead of the plan taking whichever it opened first.",
      "**Asking about a new account on a full plan now answers with what a switch would lock and until when**, as a normal reply rather than an error. Nothing is spent until you agree.",
      "**A clearer fix for change history older than Google allows:** `change_event` reaches back 30 days to the second, so the assistant starts a day inside it.",
    ],
  },
  {
    version: "0.18.0", date: "2026-10-22",
    summary: "Clear Google's EU political ads block from the chat, and fewer failed retries.",
    items: [
      "**Declare whether a campaign contains EU political advertising** (`set_eu_political_advertising`). Google refuses every change to an account while any campaign lacks this declaration; when that happens, your assistant now finds those campaigns, asks you, and proposes the declaration for your approval.",
      "**Repeated ad text is caught before Google sees it:** a headline or description that appears twice in one ad is named, so the assistant fixes the right one first time. Spacing doesn't make two texts different; capitals do.",
      "**Clearer fixes for more Google Ads errors:** `OR` in a query, a segment that can't split cost, and duplicated assets. An error Google repeats for every item is shown once.",
    ],
  },
  {
    version: "0.17.0", date: "2026-10-19",
    summary: "Import a GA4 key event into Google Ads without leaving the chat.",
    items: [
      "**Import a GA4 key event into Google Ads** (`import_ga4_key_event`), so a campaign can count and bid on it, such as a `generate_lead` you just marked as a key event. The GA4 property must be linked to the Ads account. Like every change, it waits for your approval.",
      "**Undo removes the import** (Google can't hide one again; importing again brings it back), and stops bidding on any goals the import turned on. If a campaign bids only on that conversion, undo says to give it another goal first.",
      "**Clearer pointers:** marking a key event says how to import it next, and asking a campaign to bid on a goal the account doesn't have yet explains why.",
    ],
  },
  {
    version: "0.16.0", date: "2026-10-19",
    summary: "Switching accounts is its own step, and ChatGPT gets a tool for each kind of change.",
    items: [
      "**Switching your plan's active account is a separate, explicit step** (`switch_account`). Asking about a new account still stops first and says what the switch would lock and until when; nothing is spent until you agree. A switch is never spent on an account your login can't reach.",
      "**In ChatGPT, every kind of change has its own tool**, such as `propose_pause_campaign`, `propose_set_daily_budget` or `propose_mark_key_event`, plus `propose_undo`. Each still makes a proposal that waits for your approval. In ChatGPT, after updating, refresh the connector to get the new tools. Claude and other apps keep the same tools as before.",
      "**Clearer names for undo and discard:** undo makes a proposal that reverses an applied change, which you approve like any other, and a discarded proposal can't be brought back.",
    ],
  },
  {
    version: "0.15.0", date: "2026-10-17",
    summary: "Google Analytics 4 for everyone.",
    items: [
      "**Google Analytics tools are open to every account.** Google verified Camberstack's Analytics access, so your AI can list your GA4 properties, read reports and landing pages, and check each property's setup. Changes to that setup (a new property, key events, a Google Ads link) still wait for your approval, and each one can be undone.",
      "**Google Analytics is a box on the sign-in screen**, next to Google Ads and Search Console. Any of the three can be unticked and added later through a link Camberstack gives you. Already connected? The first time you ask about Analytics, you get that link; no reconnecting.",
    ],
  },
  {
    version: "0.14.1", date: "2026-10-16",
    summary: "Query-error fixes for the usual slips.",
    items: [
      "**Suggestions for the usual slips are back.** `metrics.cost` points at `metrics.cost_micros`, `keyword_text` at `keyword.text`, `segments.device_type` at `segments.device`, which 0.14.0's stricter matching had dropped.",
      "**A query that forgot its FROM** now says to add one, and a temporary Google error on a field lookup no longer reads as a syntax problem.",
    ],
  },
  {
    version: "0.14.0", date: "2026-10-16",
    summary: "Field lookups inside custom queries, and query errors that name the fix.",
    items: [
      "**Look fields up with `run_gaql`.** A query with no FROM reads Google's field catalog instead of an account: `SELECT name, category WHERE name LIKE '%search_term%'`, or `SELECT attribute_resources, metrics, segments WHERE name = 'campaign'` for what a resource can use. It works in every AI app without refreshing the connector, and doesn't count toward your plan's accounts. (`gaql_fields` keeps working where your app already has it.)",
      "**Query errors name the fix.** A segment the resource has as its own field now points at that field (`campaign_search_term_view.search_term`, not `segments.search_term`); a mistyped field only gets suggestions that are close to it, otherwise the lookup that finds it; and errors never send your AI to a tool its app may not have.",
    ],
  },
  {
    version: "0.13.0", date: "2026-10-16",
    summary: "Price up to 500 keywords at once, and a clear way back in when Google access is revoked.",
    items: [
      "**`keyword_metrics` takes up to 500 keywords** (was 100). Over 100, the result comes back as a compact table, so a big list doesn't fill your AI's context.",
      "**Reconnecting after Google access is revoked.** Camberstack now tells your AI app to sign in again, instead of answering every request with \"reconnect\" while the app still showed it as connected.",
    ],
  },
  {
    version: "0.12.0", date: "2026-10-16",
    summary: "A warning before switching accounts on the Free plan, and approved proposals stay valid until the account changes.",
    items: [
      "**Switching accounts asks first.** The Free plan covers one Google Ads account at a time, with one switch every 30 days. Your AI now tells you which account the switch would lock, and until when, before anything is spent, and you can upgrade to keep both instead.",
      "**Proposals don't expire after 24 hours.** Approving an older proposal now checks whether the account changed since; if nothing did, it applies.",
    ],
  },
  {
    version: "0.11.0", date: "2026-10-14",
    summary: "Shared bid strategies, a field lookup for custom queries, and clearer query errors.",
    items: [
      "**Shared (portfolio) bid strategies.** Move one campaign off a shared strategy onto its own (undo puts it back); change a shared strategy's target CPA, target ROAS or max CPC ceiling, with every campaign it affects named before you approve; or create a new shared strategy and move campaigns onto it in one step (undo moves them back and removes it). Camberstack still never deletes a strategy you built.",
      "**`gaql_fields`**: your AI can look fields up in Google's own field catalog before writing a custom query, instead of guessing names.",
      "**Clearer errors on custom queries.** When Google rejects a query, Camberstack adds what Google's field catalog says: the real fields closest to a mistyped one, and where a field can be queried instead. Plus specific fixes for recommendation impact, Maximize clicks (`target_spend` in the API), and items Google won't let the API change.",
      "**Emails**: a welcome after you connect, and a confirmation when you subscribe to Pro.",
    ],
  },
  { version: "0.10.1", date: "2026-10-12", summary: "The source code moved to github.com/zwznco/camberstack-mcp. No changes to how Camberstack works." },
  {
    version: "0.10.0", date: "2026-10-12",
    summary: "Three more campaign types, each proposed, approved, then created paused.",
    items: [
      "**Performance Max**: asset groups of headlines, descriptions, images and YouTube videos, with your business name and logo.",
      "**Display**: responsive display ads from image URLs or images already in your account.",
      "**YouTube**, through Demand Gen video campaigns (Google's API doesn't allow creating Video campaigns).",
      "Clearer fixes for ad policy rejections, wrong image sizes and common query mistakes.",
    ],
  },
  { version: "0.9.0", date: "2026-10-09", summary: "Supports the newest version of the MCP protocol, alongside the previous one. Nothing changes for you." },
  { version: "0.8.0", date: "2026-10-06", summary: "Search Console: what's rising and falling, near-page-one opportunities, whether Google has indexed a page and why not, and when it last read your sitemaps." },
  { version: "0.7.0", date: "2026-10-06", summary: "Search Console, read-only and optional: your sites, their search totals, queries and pages, and searches you pay for that already rank organically." },
  { version: "0.6.0", date: "2026-10-04", summary: "Tuning: keyword and ad group bids, pausing and enabling ads, locations and languages, bid strategy, URL tracking suffix, and conversion actions." },
  { version: "0.5.0", date: "2026-10-04", summary: "Campaign building: a whole Search campaign with ad groups, keywords, ads and sitelinks, created paused; plus adding ad groups, keywords and ads to existing ones." },
  { version: "0.4.0", date: "2026-10-02", summary: "Set a campaign's end date. Turning a campaign on now warns with the budget it will spend." },
  { version: "0.3.0", date: "2026-10-02", summary: "Plans count Google Ads accounts: Free covers one, Pro up to ten." },
  { version: "0.2.0", date: "2026-10-02", summary: "Keyword Planner: keyword ideas, and search volume and bids for your own list." },
  { version: "0.1.0", date: "2026-09-29", summary: "First release: read your Google Ads account, and make changes you approve one proposal at a time, each with an undo." },
];

/** A release's notes as Markdown, for its GitHub release. */
export function releaseNotes(version: string): string {
  const r = CHANGELOG.find((x) => x.version === version);
  if (!r) throw new Error(`No changelog entry for ${version}`);
  return [r.summary, ...(r.items?.length ? [r.items.map((i) => `- ${i}`).join("\n")] : []), "Full history: https://camberstack.io/changelog"].join("\n\n");
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(releaseNotes(process.argv[2] ?? CHANGELOG[0]!.version));
