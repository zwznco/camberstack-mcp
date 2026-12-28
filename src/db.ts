import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  google_sub    TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL,
  enc_refresh   TEXT,            -- AES-GCM(Google refresh token); NULL once disconnected
  plan          TEXT NOT NULL DEFAULT 'free',
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);

-- MCP clients registered through dynamic client registration (RFC 7591).
CREATE TABLE IF NOT EXISTS clients (
  client_id   TEXT PRIMARY KEY,
  info        TEXT NOT NULL,     -- OAuthClientInformationFull as JSON
  created_at  INTEGER NOT NULL
);

-- When each user's AI app last fetched the tool list, and the SERVER_VERSION live then: clients keep the
-- list they fetched (ChatGPT until the user refreshes the connector), so this is the tool set they have.
-- Per user and client, since one OAuth client can serve many users.
CREATE TABLE IF NOT EXISTS client_tools (
  user_id     TEXT NOT NULL,
  client_id   TEXT NOT NULL,
  version     TEXT NOT NULL,
  fetched_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);

-- An MCP client's /authorize request, parked while the user is at Google.
CREATE TABLE IF NOT EXISTS pending_auth (
  id          TEXT PRIMARY KEY,  -- also the Google 'state'
  client_id   TEXT NOT NULL,
  params      TEXT NOT NULL,     -- redirectUri, codeChallenge, state, scopes, resource
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  resource       TEXT,
  scopes         TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  client_id   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  scopes      TEXT NOT NULL,
  resource    TEXT,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

-- A set of changes the AI proposed. Nothing touches the account until apply.
CREATE TABLE IF NOT EXISTS proposals (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  customer_id        TEXT NOT NULL,
  login_customer_id  TEXT,
  changes            TEXT NOT NULL,   -- Change[] as JSON
  summary            TEXT NOT NULL,   -- human-readable diff shown before approval
  status             TEXT NOT NULL CHECK (status IN ('proposed','applied','failed','discarded')),
  result             TEXT,            -- per-change outcome + inverse ops (for undo)
  undo_of            TEXT,            -- proposal this one reverses
  created_at         INTEGER NOT NULL,
  applied_at         INTEGER
);
CREATE INDEX IF NOT EXISTS proposals_user ON proposals(user_id, created_at);

-- One row per MCP tool call: usage + failures. Metadata only, never arguments or Ads data
-- (the privacy page promises the Google data goes nowhere else).
CREATE TABLE IF NOT EXISTS tool_calls (
  id           INTEGER PRIMARY KEY,
  at           INTEGER NOT NULL,
  user_id      TEXT NOT NULL,
  client_id    TEXT,            -- which registered MCP client (clients.info has its client_name)
  tool         TEXT NOT NULL,
  customer_id  TEXT,
  ok           INTEGER NOT NULL,
  error        TEXT,            -- first 1000 chars of the message shown to the AI (300 before 2026-10-15)
  ms           INTEGER NOT NULL,
  bytes        INTEGER NOT NULL, -- size of the result text
  query_shape  TEXT,             -- run_gaql and merchant_report: the query with every value replaced by ? (gaql.ts queryShape)
  service      TEXT,             -- Google services a real (non-demo) call used, comma-joined (tools.ts servicesOf), for the reports
  reach_days   INTEGER,          -- how far back the call's data reaches, in days (reach.ts); null with no window
  entry        TEXT              -- the MCP URL the call came in on (entries.ts): 'analytics' or 'tag_manager', else NULL (/mcp)
);
CREATE INDEX IF NOT EXISTS tool_calls_at ON tool_calls(at);
-- Per-user lookups (the admin report's per-user columns, session gates): without it each one scanned the table (2.2 s a page).
CREATE INDEX IF NOT EXISTS tool_calls_user ON tool_calls(user_id, at);

-- Browser sign-ins to our own pages (signin.ts): kind = the page's state prefix, subject = an email
-- (/admin) or a user id (/account). Tokens stored as hashes.
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);
DROP TABLE IF EXISTS admin_sessions;  -- replaced by web_sessions 2026-10-01

-- Our own ad campaign's conversions (adconversions.ts): one per user, on their first connection.
CREATE TABLE IF NOT EXISTS ad_conversions (
  user_id      TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('gclid','gbraid','wbraid','oppref')),  -- oppref: a ChatGPT Ads click (2026-11-15)
  click_id     TEXT NOT NULL,
  at           INTEGER NOT NULL,
  uploaded_at  INTEGER,
  error        TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0
);

-- A ChatGPT-ad user's first paid plan (adconversions.ts paid()): that click's second conversion, sent once.
CREATE TABLE IF NOT EXISTS ad_paid (
  user_id      TEXT PRIMARY KEY,
  plan         TEXT NOT NULL,
  at           INTEGER NOT NULL,
  uploaded_at  INTEGER,
  error        TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0
);

-- Lifecycle emails (lifecycle.ts): one row per user per kind, so each is sent at most once.
-- Other writers: announcements ('announce:<id>', announce.ts) and the operator's personal follow-ups ('followup:<tool_calls.id>',
-- written outside this server by ~/scripts/gaql-reliability/run.sh followup, which also records 'check_in'). Match kinds exactly
-- or by prefix, never with a broad LIKE, and don't prune them: the follow-up spacing rules read them back.
CREATE TABLE IF NOT EXISTS email_log (
  user_id  TEXT NOT NULL,
  kind     TEXT NOT NULL,
  sent_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);

-- The paywall funnel past the stop itself (billing.ts track; PRICING-TEST.md): a click on a personal upgrade link
-- (src = where the link was handed out), a view of /plans through a personal link, a paid checkout. The stops are
-- tool_calls rows already (error 'Change limit:' etc.), and the emails are email_log.
-- When each tool in the catalog (tools.ts toolCatalog) first booted here, and the version that shipped it (new-tools.ts
-- recordReleases, 2026-11-23): the admin's New tools card shows the ones from the last 30 days.
CREATE TABLE IF NOT EXISTS tool_releases (
  tool     TEXT PRIMARY KEY,
  version  TEXT NOT NULL,
  at       INTEGER NOT NULL
);

-- When a user's Google connection ended, and how (disconnects.ts, 2026-12-26). Reconnecting leaves the row.
CREATE TABLE IF NOT EXISTS disconnects (
  id       INTEGER PRIMARY KEY,
  user_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  how      TEXT NOT NULL,     -- account_page | tool | revoked | idle
  detail   TEXT               -- revoked: Google's error_description and error_subtype, e.g. "Token has been expired or revoked."
);
CREATE INDEX IF NOT EXISTS disconnects_user ON disconnects(user_id, at);

CREATE TABLE IF NOT EXISTS plan_events (
  user_id  TEXT NOT NULL,
  kind     TEXT NOT NULL CHECK (kind IN ('upgrade_click','plans_view','paid','switch','lapsed')),
  src      TEXT,
  at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plan_events_user ON plan_events (user_id, kind);

-- Announcement presets (announce.ts) the operator has sent from the admin: each goes out once. Who got one is in
-- email_log, kind 'announce:<id>'. started_at also fixes who's eligible (users who'd signed up by then).
CREATE TABLE IF NOT EXISTS announcement_sends (
  id          TEXT PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
-- landing_page_speed pages tested per user per UTC day (pagespeed.ts DAILY_PAGES): every user shares the Cloud
-- project's PageSpeed quota, so one can't spend it for everyone. Demo pages don't count.
CREATE TABLE IF NOT EXISTS pagespeed_usage (
  user_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  pages    INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
DROP TABLE IF EXISTS announcements;  -- the admin compose box (2709633, never used: 0 rows), replaced by presets 2026-10-14

-- Each user's copy of the demo account (demo.ts): only what their changes altered, as JSON.
CREATE TABLE IF NOT EXISTS demo_state (
  user_id     TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- The same for the demo Tag Manager container (gtm.ts DemoTagManager): its tags, triggers and versions.
CREATE TABLE IF NOT EXISTS demo_gtm_state (
  user_id     TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- The same for the demo Google Analytics property (ga4.ts DemoAnalytics): its key events and Google Ads links.
CREATE TABLE IF NOT EXISTS demo_ga_state (
  user_id     TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- The same for the demo website's Search Console (demo.ts DemoSearchConsole): its submitted sitemaps.
CREATE TABLE IF NOT EXISTS demo_sc_state (
  user_id     TEXT PRIMARY KEY,
  state       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- What Camberstack's supplemental Merchant Center source holds per product (merchant.ts OverrideStore): Google applies
-- overrides but can't return them, and undo restores exactly these. Keyed by account; demo:<user id> for the demo's.
CREATE TABLE IF NOT EXISTS merchant_overrides (
  account_id  TEXT NOT NULL,
  product     TEXT NOT NULL,
  attrs       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (account_id, product)
);

-- Public pages' content hashes, so the sitemap's lastmod moves only when a page really changes (lastmod.ts).
CREATE TABLE IF NOT EXISTS page_versions (
  path     TEXT PRIMARY KEY,
  hash     TEXT NOT NULL,
  changed  TEXT NOT NULL      -- YYYY-MM-DD
);

-- Messages from /feedback (feedback.ts). email is the sender's verified Google address; user_id is set
-- when that address has connected Camberstack.
CREATE TABLE IF NOT EXISTS feedback (
  id       INTEGER PRIMARY KEY,
  at       INTEGER NOT NULL,
  email    TEXT NOT NULL,
  user_id  TEXT,
  kind     TEXT NOT NULL,     -- bug | idea | other
  message  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_email_at ON feedback (email, at);

-- Stuck-user alerts already mailed (alerts.ts): per user + tool + error, the last tool_calls.id mailed, so no error is mailed twice.
CREATE TABLE IF NOT EXISTS error_alerts (
  k        TEXT PRIMARY KEY,      -- user_id|tool family|error key
  last_id  INTEGER NOT NULL,      -- tool_calls.id
  at       INTEGER NOT NULL       -- when it was mailed (rows go after 30 days)
);

-- Applied changes whose before/after results were pointed out (result-notes.ts), so none is raised twice. via = the tool that
-- raised it (list_accounts, account_overview), or change_results when the user got there without a note.
CREATE TABLE IF NOT EXISTS result_notes (
  proposal_id  TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  customer_id  TEXT NOT NULL,
  via          TEXT NOT NULL,
  noted_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS result_notes_at ON result_notes(noted_at);

-- Clicks on a survey email's answer links (survey.ts). Every click is kept; a user's latest one is their answer.
CREATE TABLE IF NOT EXISTS survey_answers (
  id       INTEGER PRIMARY KEY,
  survey   TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  choice   TEXT NOT NULL,
  lang     TEXT NOT NULL,      -- the email's language
  at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS survey_answers_user ON survey_answers(survey, user_id);

-- Read-only looks at an account before the plan's first pick (session.ts admit, account_overview only): one per account per
-- ACCOUNT_WINDOW_DAYS. Kept apart from tool_calls, whose customer_id is what takes an account for the plan.
CREATE TABLE IF NOT EXISTS account_previews (
  user_id      TEXT NOT NULL,
  customer_id  TEXT NOT NULL,
  at           INTEGER NOT NULL,
  kind         TEXT              -- choosing (before the first pick) | locked (on a full plan)
);
CREATE INDEX IF NOT EXISTS account_previews_user ON account_previews(user_id, customer_id);

-- Logins sharing one plan (teams.ts): invited by email, joined once joined_at is set, over once ended_at is.
CREATE TABLE IF NOT EXISTS team_members (
  id          INTEGER PRIMARY KEY,
  owner_id    TEXT NOT NULL,     -- whose subscription it is
  email       TEXT NOT NULL,     -- invited address, lower case; erased 90 days after ended_at
  member_id   TEXT,              -- the user who joined
  invited_at  INTEGER NOT NULL,
  joined_at   INTEGER,
  ended_at    INTEGER,
  ended_why   TEXT               -- teams.ts TeamEnd
);
CREATE INDEX IF NOT EXISTS team_members_owner ON team_members(owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS team_members_member ON team_members(member_id) WHERE ended_at IS NULL AND member_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS team_members_invite ON team_members(owner_id, email) WHERE ended_at IS NULL;

-- What happened on shared plans (teams.ts logTeam): ids and codes only, never an address or a Google account.
CREATE TABLE IF NOT EXISTS team_events (
  id        INTEGER PRIMARY KEY,
  at        INTEGER NOT NULL,
  owner_id  TEXT,
  user_id   TEXT,               -- the member, or whoever acted
  kind      TEXT NOT NULL,      -- invited | joined | ended | plan | refused | mail_failed | check | leak
  detail    TEXT                -- ended: TeamEnd; plan: <from>><to>; refused: the action and why; check, leak: what was found
);
CREATE INDEX IF NOT EXISTS team_events_kind ON team_events(kind, at);
`;

export function openDb(dataDir: string): DB {
  let path = ":memory:";
  if (dataDir !== ":memory:") {
    mkdirSync(dataDir, { recursive: true });
    path = join(dataDir, "camberstack.sqlite");
  }
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const had = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const newDisconnects = had("tool_calls") && !had("disconnects");
  db.exec(SCHEMA);
  // Endings from before the table: only the ones Google refused left a trace (their last call's error), for users still off.
  if (newDisconnects) db.exec(`INSERT INTO disconnects (user_id, at, how) SELECT u.id, max(c.at), 'revoked' FROM users u
    JOIN tool_calls c ON c.user_id = u.id AND c.error LIKE '%Google access was revoked%' WHERE u.enc_refresh IS NULL GROUP BY u.id`);
  // Columns added after launch; CREATE TABLE IF NOT EXISTS won't add them to an existing table.
  const cols = new Set((db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("stripe_customer")) db.exec("ALTER TABLE users ADD COLUMN stripe_customer TEXT");
  if (!cols.has("stripe_sub")) db.exec("ALTER TABLE users ADD COLUMN stripe_sub TEXT");
  if (!cols.has("email_opt_out")) db.exec("ALTER TABLE users ADD COLUMN email_opt_out INTEGER NOT NULL DEFAULT 0");
  // IANA zone of the Google Ads account they use (session.ts); lifecycle.ts sends in their morning.
  if (!cols.has("time_zone")) db.exec("ALTER TABLE users ADD COLUMN time_zone TEXT");
  // Google scopes on their token as Google last reported them (sign-in, /connect, every refresh); NULL = not seen yet.
  if (!cols.has("google_scopes")) db.exec("ALTER TABLE users ADD COLUMN google_scopes TEXT");
  // Operator courtesy reset of plan accounts (session.ts usage): calls before it don't count. NULL = never reset.
  if (!cols.has("plan_reset_at")) db.exec("ALTER TABLE users ADD COLUMN plan_reset_at INTEGER");
  // When their paid plan last ended (billing.ts sweep): the change cap counts from then (session.ts capCounted). NULL = never.
  if (!cols.has("paid_ended_at")) db.exec("ALTER TABLE users ADD COLUMN paid_ended_at INTEGER");
  // A subscription whose first invoice was $0 (a free-month code, 2026-12-20): when that free period ends. billing.ts sets it
  // at checkout and records the paid event only once a real invoice renews it; revenue counts leave it out until then.
  if (!cols.has("trial_end")) db.exec("ALTER TABLE users ADD COLUMN trial_end INTEGER");
  // Their subscription's current period end, and whether it's set to cancel then, as of the last Stripe read (billing.ts
  // settle + hourly sweep, 2026-11-29): the admin Revenue tab's renewal date. NULL = not read since this was added.
  // When the sweep first saw it set to cancel (it was renewing on the read before): cancel-survey.ts emails then. Cleared if
  // they turn renewal back on. NULL for anyone already cancelling when this shipped, so they're not mailed late.
  for (const c of ["sub_period_end", "sub_cancel_at_end", "sub_cancel_seen_at"]) if (!cols.has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} INTEGER`);
  // They disconnected and Stripe hasn't confirmed the cancellation yet (billing.ts cancelOnDisconnect, 2026-12-28): the hourly
  // sweep retries until it does. NULL = nothing waiting.
  if (!cols.has("sub_cancel_wanted_at")) db.exec("ALTER TABLE users ADD COLUMN sub_cancel_wanted_at INTEGER");
  // When the renewal invoice Stripe is still retrying was made (billing.ts sweep, 2026-12-26). They keep the plan meanwhile, but
  // revenue counts leave them out (report.ts). NULL = nothing owed; cleared when a retry works or the plan ends.
  if (!cols.has("sub_past_due_at")) db.exec("ALTER TABLE users ADD COLUMN sub_past_due_at INTEGER");
  // Months they've paid for, over every subscription: Stripe's paid renewal invoices (billing.ts countMonths, 2026-12-27), and the
  // period end that count was read for (0 = an invoice was still open, so read it again). NULL = not counted yet.
  for (const c of ["paid_months", "paid_months_for"]) if (!cols.has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} INTEGER`);
  // Where their first connection came from, from a ?ref= link (adconversions.ts REF_COOKIE, 2026-11-24). NULL = no ref.
  if (!cols.has("signup_ref")) db.exec("ALTER TABLE users ADD COLUMN signup_ref TEXT");
  // What their Google login can reach, as of its last fresh account list (session.ts accounts(), 2026-10-22): ad accounts
  // (not managers, not the demo) and manager accounts. NULL = not listed since this was added.
  for (const c of ["ads_accounts", "ads_managers", "ads_accounts_at"]) if (!cols.has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} INTEGER`);
  // Why a fresh account list read nothing (session.ts accounts(), 2026-11-30): Google's code(s), e.g. NOT_ADS_USER,
  // TWO_STEP_VERIFICATION_NOT_ENROLLED, CUSTOMER_NOT_ENABLED, NOT_GRANTED, or "OTHER: <start of the message>"; and when.
  // Cleared when a later list reads an account. NULL = readable, or not listed since this was added (39% of users had no
  // recorded count on 2026-11-30 and the reason wasn't kept anywhere).
  if (!cols.has("ads_unreadable")) db.exec("ALTER TABLE users ADD COLUMN ads_unreadable TEXT");
  if (!cols.has("ads_unreadable_at")) db.exec("ALTER TABLE users ADD COLUMN ads_unreadable_at INTEGER");
  // Which manager accounts, as a JSON array of IDs (2026-10-22): logins under one manager are how Free could be multiplied (report.ts sharing).
  if (!cols.has("ads_manager_ids")) db.exec("ALTER TABLE users ADD COLUMN ads_manager_ids TEXT");
  // How many of those ad accounts spent in the last 30 days, and when that was read (session.ts spendActivity, 2026-10-26):
  // only a count, read while the user lists or picks accounts. NULL = never fully read.
  for (const c of ["ads_active", "ads_active_at"]) if (!cols.has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} INTEGER`);
  // The registered MCP client the account was created through (provider.ts, 2026-10-23): names the app for a connect the
  // app never finished (a Codex sign-in that never swapped its code for a token left no call or token to name it).
  if (!cols.has("signup_client_id")) db.exec("ALTER TABLE users ADD COLUMN signup_client_id TEXT");
  // Which MCP URL a user first connected through (entries.ts): 'analytics' or 'tag_manager', else NULL (/mcp).
  if (!cols.has("signup_entry")) db.exec("ALTER TABLE users ADD COLUMN signup_entry TEXT");
  // The browser's preferred language at the last Google sign-in (Accept-Language's first tag, e.g. "pt-BR"; survey.ts
  // recordLocale, 2026-12-20): what emails are written in. time_zone only fills once an account is picked, so the users
  // who never got that far had no language at all (105 of 112 barely-used Free users).
  if (!cols.has("locale")) db.exec("ALTER TABLE users ADD COLUMN locale TEXT");
  // ad_conversions.kind gained 'oppref' (2026-11-15). SQLite can't alter a CHECK, so a table made before then is rebuilt.
  const adc = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ad_conversions'").get() as { sql: string } | undefined)?.sql ?? "";
  if (adc && !adc.includes("'oppref'")) {
    db.exec(`BEGIN;
      CREATE TABLE ad_conversions_new (
        user_id      TEXT PRIMARY KEY,
        kind         TEXT NOT NULL CHECK (kind IN ('gclid','gbraid','wbraid','oppref')),
        click_id     TEXT NOT NULL,
        at           INTEGER NOT NULL,
        uploaded_at  INTEGER,
        error        TEXT,
        attempts     INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO ad_conversions_new (user_id, kind, click_id, at, uploaded_at, error, attempts)
        SELECT user_id, kind, click_id, at, uploaded_at, error, attempts FROM ad_conversions;
      DROP TABLE ad_conversions;
      ALTER TABLE ad_conversions_new RENAME TO ad_conversions;
      COMMIT;`);
  }
  // plan_events.kind gained 'switch' (2026-11-24: a move between paid plans in Stripe's portal, src '<from>><to>'), then 'lapsed'
  // (2026-12-26: a plan that ended because its payment failed, src the plan). Rebuilt
  // like ad_conversions above, since SQLite can't alter a CHECK.
  const pe = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plan_events'").get() as { sql: string } | undefined)?.sql ?? "";
  if (pe && !pe.includes("'lapsed'")) {
    db.exec(`BEGIN;
      CREATE TABLE plan_events_new (
        user_id  TEXT NOT NULL,
        kind     TEXT NOT NULL CHECK (kind IN ('upgrade_click','plans_view','paid','switch','lapsed')),
        src      TEXT,
        at       INTEGER NOT NULL
      );
      INSERT INTO plan_events_new (user_id, kind, src, at) SELECT user_id, kind, src, at FROM plan_events;
      DROP TABLE plan_events;
      ALTER TABLE plan_events_new RENAME TO plan_events;
      CREATE INDEX IF NOT EXISTS plan_events_user ON plan_events (user_id, kind);
      COMMIT;`);
  }
  // First-touch utm source (2026-10-16 → 10-22) tagged 2 of 34 users; the AI app a user connected from (report.ts) replaced it.
  for (const c of ["src_source", "src_campaign", "src_content", "src_click"]) if (cols.has(c)) db.exec(`ALTER TABLE users DROP COLUMN ${c}`);
  // run_gaql's query shape (2026-10-15): which fields custom queries ask for, never the values in them.
  const tc = new Set((db.prepare("PRAGMA table_info(tool_calls)").all() as { name: string }[]).map((c) => c.name));
  if (!tc.has("query_shape")) db.exec("ALTER TABLE tool_calls ADD COLUMN query_shape TEXT");
  // Which Google service each call used (2026-10-28), for the reports.
  if (!tc.has("service")) db.exec("ALTER TABLE tool_calls ADD COLUMN service TEXT");
  // Which services a call stopped by the one-service gate was after (2026-10-31). Unwritten since that gate was removed
  // (2026-11-11); the column stays for the rows it has.
  if (!tc.has("service_wanted")) db.exec("ALTER TABLE tool_calls ADD COLUMN service_wanted TEXT");
  // Which grant link the call handed the user (2026-11-02): grantName(), e.g. search-console-edit. Offered vs grant_added in Matomo.
  if (!tc.has("grant_offered")) db.exec("ALTER TABLE tool_calls ADD COLUMN grant_offered TEXT");
  // How far back each call reads (2026-11-30, reach.ts): sizes a history window on Free. A day count, never the dates.
  if (!tc.has("reach_days")) db.exec("ALTER TABLE tool_calls ADD COLUMN reach_days INTEGER");
  // Which listing a call came through (2026-12-10): both ChatGPT listings register as "ChatGPT", so the name can't tell them apart.
  if (!tc.has("entry")) db.exec("ALTER TABLE tool_calls ADD COLUMN entry TEXT");
  // What a call's result raised (tools.ts flagsOf, 0.44.1), comma-joined: account_overview's attention keys, preview:<account>,
  // wording_review, lsa_data / lsa_empty. For the admin's Checks and Previews cards; never the values.
  if (!tc.has("flags")) db.exec("ALTER TABLE tool_calls ADD COLUMN flags TEXT");
  // account_previews.kind came a release after the table (0.44.1).
  const ap = new Set((db.prepare("PRAGMA table_info(account_previews)").all() as { name: string }[]).map((c) => c.name));
  if (!ap.has("kind")) db.exec("ALTER TABLE account_previews ADD COLUMN kind TEXT");
  // The admin's email on an /account session opened through "Log in as user" (account.ts); NULL = the user's own.
  const ws = new Set((db.prepare("PRAGMA table_info(web_sessions)").all() as { name: string }[]).map((c) => c.name));
  if (!ws.has("impersonator")) db.exec("ALTER TABLE web_sessions ADD COLUMN impersonator TEXT");
  // The conversion and keyword relays moved to ~/operations (2026-10-16): their tables go.
  db.exec("DROP TABLE IF EXISTS relay_conversions; DROP TABLE IF EXISTS relay_keys");
  return db;
}

export const now = () => Math.floor(Date.now() / 1000);

/** A query runner over the report's tables (report.ts buildReport's `q`): the rows of `sql` with `p` bound. */
export type Q = <T>(sql: string, ...p: unknown[]) => T[];

/** Each user's copy of a demo account, site, property or container: what their changes altered, as JSON. */
export type DemoTable = "demo_state" | "demo_ga_state" | "demo_sc_state" | "demo_gtm_state";
export function loadDemoState<T>(db: DB, table: DemoTable, userId: string): T | undefined {
  const row = db.prepare(`SELECT state FROM ${table} WHERE user_id = ?`).get(userId) as { state: string } | undefined;
  return row ? JSON.parse(row.state) as T : undefined;
}
export function saveDemoState(db: DB, table: DemoTable, userId: string, state: unknown): void {
  db.prepare(`INSERT INTO ${table} (user_id, state, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`).run(userId, JSON.stringify(state), now());
}

export interface UserRow {
  id: string;
  google_sub: string;
  email: string;
  enc_refresh: string | null;
  plan: string;
  created_at: number;
  last_seen_at: number | null;
  stripe_customer?: string | null;
  stripe_sub?: string | null;
  time_zone?: string | null;
  /** Calls before this don't count toward plan accounts (session.ts usage); set by hand as a courtesy reset. */
  plan_reset_at?: number | null;
  /** When a paid plan last ended (billing.ts sweep); Free's change cap counts from then. */
  paid_ended_at?: number | null;
  trial_end?: number | null;
  sub_past_due_at?: number | null;
  sub_period_end?: number | null;
  sub_cancel_at_end?: number | null;
  google_scopes?: string | null;
}

export interface ProposalRow {
  id: string;
  user_id: string;
  customer_id: string;
  login_customer_id: string | null;
  changes: string;
  summary: string;
  status: "proposed" | "applied" | "failed" | "discarded";
  result: string | null;
  undo_of: string | null;
  created_at: number;
  applied_at: number | null;
}

/** Drop expired rows. Cheap; run on an interval. */
export function sweep(db: DB): void {
  const t = now();
  db.prepare("DELETE FROM auth_codes WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM tokens WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM pending_auth WHERE created_at < ?").run(t - 3600);
  db.prepare("DELETE FROM web_sessions WHERE expires_at < ?").run(t);
}
