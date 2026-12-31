/**
 * The operator's live view of usage (report.ts), served ONLY on its own host (ADMIN_URL, e.g.
 * https://admin.camberstack.io), at its root. Google sign-in (signin.ts) allowed for ADMIN_EMAILS;
 * with ADMIN_URL or that list unset, the admin site does not exist. The main site has no /admin.
 */
import express, { type Express, type Request } from "express";
import type { DB } from "./db.js";
import type { GoogleCreds } from "./google.js";
import { SignIn } from "./signin.js";
import { startLoginAs } from "./account.js";
import { buildReport, capUsage, chartSeries, type ChartSeries, type CapRow, MONTHLY, permissionLabels, RETENTION_WEEKS, SCOPE_LABELS, userDetail, windowStart, type Report, type UserDetail } from "./report.js";
import { now } from "./db.js";
import { DEMO_CID } from "./demo.js";
import { GA_TARGET } from "./ga4-changes.js";
import { GTM_TARGET } from "./gtm-changes.js";
import { SC_TARGET } from "./search-console-changes.js";
import { esc } from "./pages.js";
import { AGENCY_ACCOUNTS, agency75On, changeCap, changeCapFrom, planLabel, PRO_ACCOUNTS } from "./plans.js";
import { SERVER_VERSION } from "./tools.js";
import { AUDIENCES, DAILY_LIMIT, PRESETS, render as renderAnnouncement, type Announcements, type Preset, type SendState } from "./announce.js";
import { CHOICES, LANGS, SURVEY_ID, choiceLabel, langOf } from "./survey.js";
import { CANCEL_REASONS, type CancelReason } from "./cancel-survey.js";
import { HOW_LABEL } from "./disconnects.js";
import { AUTOMATIONS, PAY_CHOICES, PAY_SURVEY, type PayChoice } from "./pay-survey.js";
import { REACH_BUCKETS, WINDOW_DAYS } from "./history.js";

export interface AdminDeps {
  db: DB;
  google: GoogleCreds;
  baseUrl: string;
  /** The admin site's origin. */
  adminUrl?: string;
  adminEmails: Set<string>;
  /** Always left out of the numbers (operator + testers: ADMIN_EMAILS, PRO_EMAILS). */
  internalEmails: Set<string>;
  /** Announcement emails (announce.ts); unset = no Announcements page. */
  announcements: Announcements;
  fetch?: typeof fetch;
}

/** Mount first: requests for the admin host never reach the public site's routes. */
export function mountAdmin(app: Express, d: AdminDeps): SignIn | null {
  if (!d.adminUrl || !d.adminEmails.size) return null;
  const host = new URL(d.adminUrl).host;
  const auth = new SignIn(d, "adm_", "cs_admin", "/", 12 * 3600, d.adminUrl);
  const email = (req: Request) => {
    const e = auth.subject(req);
    return e && d.adminEmails.has(e) ? e : null;
  };

  const site = express.Router();
  site.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    next();
  });
  site.get("/robots.txt", (_q, r) => { r.type("text/plain").send("User-agent: *\nDisallow: /\n"); });
  site.get("/login", (_req, res) => {
    if (!d.google.clientId) { res.status(503).send("Google sign-in is not configured."); return; }
    auth.start(res);
  });
  site.get("/callback", async (req, res) => {
    const who = await auth.finish(req);
    if (!who) { res.status(400).send('Sign-in expired or was cancelled. <a href="/login">Try again</a>.'); return; }
    if (!d.adminEmails.has(who.email)) { res.status(403).send("Not an admin account."); return; }
    auth.open(res, who.email);
    res.redirect(302, "/");
  });
  site.post("/logout", (req, res) => { auth.close(req, res); res.redirect(303, d.baseUrl); });
  // Every tab but Charts shows today (whole UTC day since 00:00): the operator only ever read Today (2026-12-09), so the
  // 7/30/90 filter lives on Charts alone (?days=7|30|90, default 30). The operator's and testers' accounts (ADMIN_EMAILS,
  // PRO_EMAILS) are always left out. ?all=1 lists every user on /users, whenever last seen.
  const view = (req: Request) => {
    const report = buildReport(d.db, { days: 1, exclude: [...d.internalEmails] });
    return { days: 1, all: req.query.all === "1", report, cap: capUsage(d.db, [...d.internalEmails]) };
  };
  const pages: Record<string, (v: ReturnType<typeof view>) => string> = {
    "/": overviewPage, "/users": usersPage, "/errors": errorsPage, "/revenue": revenuePage, "/cap": capPage,
  };
  /** A signed-in GET page: anyone else goes to /login. */
  const get = (path: string, h: (req: Request, res: express.Response, who: string) => void) =>
    site.get(path, (req, res) => {
      const who = email(req);
      if (!who) { res.redirect(302, "/login"); return; }
      h(req, res, who);
    });
  get("/charts", (req, res, who) => {
    const days = CHART_DAYS.includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const series = chartSeries(d.db, { days, exclude: [...d.internalEmails] });
    if (req.query.format === "json") { res.json(series); return; }
    res.type("html").send(shell("/charts", who, view(req), chartsPage(series), undefined, days));
  });
  // Old bookmarks: Activity became Errors (2026-11-23).
  site.get("/activity", (req, res) => { res.redirect(302, `/errors${req.url.slice("/activity".length)}`); });
  for (const [path, render] of Object.entries(pages)) {
    get(path, (req, res, who) => {
      const v = view(req);
      if (req.query.format === "json") { res.json(v.report); return; }
      res.type("html").send(shell(path, who, v, render(v)));
    });
  }
  get("/users/:id", (req, res, who) => {
    // A user's own page reads their last 30 days: today alone is empty for anyone not seen today.
    const v = { ...view(req), days: USER_DAYS };
    const u = userDetail(d.db, String(req.params.id), windowStart(v.days));
    if (!u) { res.status(404).send("No such user."); return; }
    if (req.query.format === "json") { res.json(u); return; }
    const heading = `<a class="muted" href="/users">Users</a> <span class="dim">/</span> ${esc(u.user.email)} ${planBadge(u.user.plan, Boolean(u.user.stripe_sub))}${
      d.internalEmails.has(u.user.email.toLowerCase()) ? ` <span class="chip">internal</span>` : ""}`;
    res.type("html").send(shell("/users", who, v, userPage(u, v), heading));
  });
  const form = express.urlencoded({ extended: false, limit: "4kb" });
  // POSTs must come from this site's own pages: the cookie is SameSite=Lax, and this checks the Origin as well.
  const post = (path: string, h: (req: Request, res: express.Response, who: string) => unknown) =>
    site.post(path, form, async (req, res) => {
      const who = email(req);
      if (!who) { res.redirect(303, "/login"); return; }
      if (req.get("origin") !== new URL(d.adminUrl!).origin) { res.status(403).send("Cross-site request refused."); return; }
      try { await h(req, res, who); } catch (e) { res.status(400).send(esc((e as Error).message)); }
    });
  // "Log in as user": the user's /account page, opened as them in this browser (account.ts startLoginAs).
  post("/users/:id/login-as", (req, res, who) => {
    const id = String(req.params.id);
    if (!d.db.prepare("SELECT 1 FROM users WHERE id = ?").get(id)) { res.status(404).send("No such user."); return; }
    res.redirect(303, startLoginAs(d.db, d.baseUrl, id, who));
  });
  const ann = d.announcements;
  get("/announcements", (req, res, who) => {
    res.type("html").send(shell("/announcements", who, view(req), announcementsPage(ann)));
  });
  get("/announcements/:id", (req, res, who) => {
    const p = ann.preset(String(req.params.id));
    if (!p) { res.status(404).send("No such announcement."); return; }
    const heading = `<a class="muted" href="/announcements">Announcements</a> <span class="dim">/</span> ${esc(p.subject)}`;
    res.type("html").send(shell("/announcements", who, view(req), announcementPage(ann, p, who, String(req.query.note ?? "")), heading));
  });
  post("/announcements/:id/test", async (req, res, who) => {
    await ann.sendTest(String(req.params.id), who);
    res.redirect(303, `/announcements/${req.params.id}?note=test`);
  });
  post("/announcements/:id/send", (req, res) => {
    const p = ann.preset(String(req.params.id));
    // The count the page showed must still hold: a stale tab can't send to a different list than the one confirmed.
    if (!p || String(ann.recipients(p).length) !== (req.body as Record<string, string>).count) {
      throw new Error("The recipient list changed since the page loaded; go back, reload and check it again.");
    }
    void ann.start(p.id).catch((e) => console.error(`announcement ${p.id}: ${(e as Error).message}`));
    res.redirect(303, `/announcements/${p.id}?note=sending`);
  });
  site.use((_req, res) => { res.status(404).send("Not found."); });

  app.use((req, res, next) => (req.get("host") === host ? site(req, res, next) : next()));
  return auth;
}


// ---------------------------------------------------------------- views

type View = { days: number; all: boolean; report: Report; cap: CapRow[] };

/** Monthly recurring revenue: each paying customer at their plan's price (report.ts MONTHLY). Complimentary plans aren't in it. */
const monthly = (byPlan: { plan: string; n: number }[]) => byPlan.reduce((a, p) => a + p.n * (MONTHLY[p.plan] ?? 0), 0);
const mrr = (r: Report) => monthly(r.payingByPlan);
/** "1 Pro · 2 Plus". */
const byPlan = (r: Report) => r.payingByPlan.map((p) => `${p.n} ${planLabel(p.plan)}`).join(" · ");
const ago = (t: number | null) => {
  if (!t) return "—";
  const s = now() - t;
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
/** A subscription's period end: "Dec 14 · in 15d", in red when it's cancelled at period end. */
const renews = (t: number | null, cancelling: boolean) => {
  if (!t) return `<span class="dim">—</span>`;
  const d = new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }), days = Math.ceil((t - now()) / 86400);
  const rel = days > 0 ? `in ${days}d` : "due";
  return cancelling ? `<span class="bad" title="${date(t)} UTC · cancelling">${d}</span> <span class="dim">${rel}</span>`
    : `<span title="${date(t)} UTC">${d}</span> <span class="dim">${rel}</span>`;
};
/** A renewal Stripe is still retrying. The period end has already moved on a month, so showing that would read as paid. */
const pastDue = (since: number) => `<span class="bad" title="renewal of ${date(since)} UTC not paid; Stripe is retrying">past due</span> <span class="dim">since ${
  new Date(since * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</span>`;
/** Relative time, with the exact UTC time on hover. */
const when = (t: number | null) => (t ? `<span title="${date(t)} UTC">${ago(t)}</span>` : `<span class="dim">—</span>`);
const num = (n: number | null | undefined) => `<span class="n">${(n ?? 0).toLocaleString("en-US")}</span>`;
const bad = (n: number) => (n ? `<span class="n bad">${n}</span>` : `<span class="n dim">0</span>`);
/** Windows the Charts tab offers (whole UTC days, counting today); a user's page reads USER_DAYS. */
const CHART_DAYS = [7, 30, 90];
const USER_DAYS = 30;
/** Tabs whose numbers are windowed (today; a user's own page, USER_DAYS), labelled as such beside the heading. */
const TODAY_TABS = ["/", "/users", "/errors", "/revenue"];
/** The window in words: "today", or "7d" counting today. `lastW` and `inW` read as a phrase ("last 7d", "in 7d"). */
const range = (days: number) => (days === 1 ? "today" : `${days}d`);
const lastW = (days: number) => (days === 1 ? "today" : `last ${days}d`);
const inW = (days: number) => (days === 1 ? "today" : `in ${days}d`);
/** A tool error: Google's code as a chip and its message as text (all red was a wall), the whole of it on hover. */
function errorText(e: string | null): string {
  const m = /^(Google [\w ]+? API \d{3}): ([A-Z][A-Z0-9_]{3,}) ([\s\S]*)$/.exec(e ?? "");
  return m ? `<span title="${esc(e)}"><span class="chip badc">${esc(m[2]!)}</span> ${esc(m[3]!)}</span>` : `<span title="${esc(e)}">${esc(e)}</span>`;
}
const userLink = (_v: View, id: string, email: string) => `<a href="/users/${encodeURIComponent(id)}">${esc(email)}</a>`;
const cid = (c: string | null) => (c ? `<code>${esc(c.replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3"))}</code>` : `<span class="dim">—</span>`);

const SHORT: Record<string, string> = { "Google Ads": "Ads", "Search Console": "GSC", "Search Console read-only": "GSC read", "GA4 read": "GA4", "GA4 edit": "GA4 edit", "Merchant Center": "MC", "Tag Manager": "GTM" };
/** Permission chips: granted ones solid; with `missing`, the rest outlined. */
function perms(scopes: string | null, connected: number | boolean, o: { short?: boolean; missing?: boolean } = {}): string {
  if (!connected) return `<span class="dim">disconnected</span>`;
  const have = permissionLabels(scopes);
  if (!have) return `<span class="dim" title="Not reported by Google yet: filled in on their next call">unknown</span>`;
  const label = (l: string) => (o.short ? SHORT[l] ?? l : l);
  const on = have.map((l) => `<span class="chip on">${label(l)}</span>`);
  const off = o.missing ? Object.values(SCOPE_LABELS).filter((l) => !have.includes(l)).map((l) => `<span class="chip">${label(l)}</span>`) : [];
  return [...on, ...off].join(" ") || `<span class="dim">none</span>`;
}
const planBadge = (plan: string, paying: number | boolean) =>
  plan === "free" ? `<span class="chip">free</span>` : `<span class="chip pro">${esc(plan)}${paying ? "" : "*"}</span>`;

function table(cols: (string | [string, "r"])[], rows: unknown[][], empty = "Nothing yet.", cls = ""): string {
  if (!rows.length) return `<p class="empty">${empty}</p>`;
  const right = cols.map((c) => Array.isArray(c));
  return `<div class="tbl"><table${cls ? ` class="${cls}"` : ""}><thead><tr>${cols.map((c) => `<th${Array.isArray(c) ? ' class="r"' : ""}>${Array.isArray(c) ? c[0] : c}</th>`).join("")}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((v, i) => `<td${right[i] ? ' class="r"' : ""}>${v}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
const card = (title: string, body: string, extra = "") => `<section class="card"><header><h2>${title}</h2>${extra}</header>${body}</section>`;
const stat = (label: string, value: string, sub = "") => `<div class="stat"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;

/** Outside dashboards the operator checks alongside this one. */
const EXTERNAL: [string, string][] = [
  ["Claude directory", "https://claude.ai/directory/manage/camberstack"],  // submission + Observability; public listing: /directory/connectors/camberstack
  ["Stripe", "https://dashboard.stripe.com/subscriptions"],
  ["Glama", "https://glama.ai/mcp/servers/zwznco/camberstack-mcp"],
  ["MCP registry", "https://registry.modelcontextprotocol.io/?q=io.camberstack"],
  ["Matomo", "https://matomo.zwznco.com/index.php?module=CoreHome&action=index&idSite=7&period=day&date=today"],
  ["GitHub", "https://github.com/zwznco/camberstack-mcp"],
];

/** `chartDays`: the Charts tab's window, the only page with the 7/30/90 filter. */
function shell(path: string, who: string, v: View, body: string, heading?: string, chartDays?: number): string {
  // Counts as of page load (no live polling): users all time, tool errors in the window (red), paying users.
  const errs = v.report.errorsInWindow;
  const nav: [string, string, string][] = [
    // Cap first while it's on: the operator checks it daily on a phone (2026-11-11).
    ...(changeCap() ? [["/cap", "Cap", (() => { const n = v.cap.filter((r) => r.atCap).length; return n ? `<b class="bad" title="${n} Free users at the cap now">${n}</b>` : ""; })()] as [string, string, string]] : []),
    ["/", "Overview", ""],
    ["/users", "Users", String(v.report.funnel.all.connected)],
    ["/errors", "Errors", errs ? `<b class="bad" title="${errs} tool errors today">${errs}</b>` : ""],
    ["/revenue", "Revenue", String(v.report.funnel.all.paid || "")],
    ["/charts", "Charts", ""],
    ["/announcements", "Announcements", ""],
  ];
  const title = nav.find(([p]) => p === path)?.[1] ?? "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title} · Camberstack admin</title><style>
:root{--bg:#fafafa;--panel:#fff;--fg:#0a0a0a;--muted:#6b6b6b;--dim:#a3a3a3;--line:#e8e8e8;--hover:#f4f4f5;--accent:#2563eb;--ok:#16a34a;--bad:#dc2626;--chip:#f4f4f5;--pro:#7c3aed;--bar:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--panel:#111;--fg:#ededed;--muted:#8f8f8f;--dim:#5c5c5c;--line:#222;--hover:#181818;--accent:#60a5fa;--ok:#4ade80;--bad:#f87171;--chip:#1c1c1c;--pro:#a78bfa;--bar:#3b82f6}}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--fg);font:13px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
code,.n,.mono{font-family:ui-monospace,SFMono-Regular,"JetBrains Mono",Menlo,monospace;font-size:12px;font-variant-numeric:tabular-nums}
a{color:inherit;text-decoration:none}a:hover{color:var(--accent)}td a{border-bottom:1px dotted var(--dim)}
.app{display:grid;grid-template-columns:216px 1fr;min-height:100vh}
aside{border-right:1px solid var(--line);padding:16px 12px;display:flex;flex-direction:column;gap:4px;position:sticky;top:0;height:100vh}
.brand{font:600 13px/1 ui-monospace,Menlo,monospace;padding:4px 8px 18px;letter-spacing:-.2px;white-space:nowrap}.brand span{color:var(--dim);font-weight:400}
aside nav a{display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-radius:6px;color:var(--muted)}
aside nav a:hover{background:var(--hover);color:var(--fg)}aside nav a.on{background:var(--hover);color:var(--fg);font-weight:500}
aside nav a em{font:normal 11px ui-monospace,Menlo,monospace;color:var(--dim)}aside nav a em b{font-weight:400}
.ext{margin-top:20px;padding-top:12px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:1px}.ext span{display:none}
.ext a{padding:4px 8px;border-radius:6px;color:var(--muted);font-size:12px}.ext a:hover{background:var(--hover);color:var(--fg)}.ext i{font-style:normal;color:var(--dim)}
.who{margin-top:auto;padding:8px;color:var(--dim);font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:8px}
.who span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.who form{margin:0}.who button{border:0;padding:0;color:var(--dim)}
main{min-width:0;padding:20px 28px 48px;max-width:1240px}
.top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:20px}
h1{font-size:18px;font-weight:600;margin:0;letter-spacing:-.2px}h2{font-size:13px;font-weight:600;margin:0}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--panel)}
.seg a{padding:4px 10px;color:var(--muted);font:12px ui-monospace,Menlo,monospace;border-left:1px solid var(--line)}.seg a:first-child{border-left:0}
.seg a.on{background:var(--fg);color:var(--bg)}.tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}

.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));border:1px solid var(--line);border-radius:8px;background:var(--panel);margin-bottom:16px;overflow:hidden}
.stat{padding:14px 16px;border-right:1px solid var(--line);border-bottom:1px solid var(--line);margin:0 -1px -1px 0}
.stat span{display:block;color:var(--muted);font-size:12px}.stat b{display:block;font:500 22px/1.3 ui-monospace,Menlo,monospace;letter-spacing:-.5px;margin-top:4px}
.stat b .n{font-size:inherit}.stat b span.chip{display:inline-block;font-size:13px;margin-top:6px}.stat small{color:var(--dim);font-size:11px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:16px;margin-bottom:16px}.grid2>.card{margin-bottom:0}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;margin-bottom:16px;min-width:0}
.card>header{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line)}
.card>header{gap:12px}.card>header small{color:var(--dim);font-size:12px;text-align:right}
.card>.pad{padding:14px}
.mfoot{display:none}.tbl{overflow-x:auto}table{border-collapse:collapse;width:100%}
th{font-weight:500;color:var(--muted);font-size:12px;text-align:left;padding:7px 14px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:7px 14px;border-bottom:1px solid var(--line);white-space:nowrap;vertical-align:top}tr:last-child td{border-bottom:0}tbody tr:hover{background:var(--hover)}
.r{text-align:right}td.wrap{white-space:normal;min-width:280px}.empty{color:var(--dim);padding:14px;margin:0}
.chip{display:inline-block;font:11px/1.6 ui-monospace,Menlo,monospace;padding:0 6px;border-radius:4px;border:1px solid var(--line);color:var(--dim)}
.chip.on{background:var(--chip);color:var(--fg);border-color:var(--chip)}.chip.pro{color:var(--pro);border-color:var(--pro)}
.chip.okc{color:var(--ok);border-color:var(--ok)}.chip.badc{color:var(--bad);border-color:var(--bad)}
.dim{color:var(--dim)}.bad{color:var(--bad)}.ok{color:var(--ok)}.muted{color:var(--muted)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dim)}.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}
.chart{display:flex;align-items:flex-end;gap:2px;height:120px;padding:14px 14px 0}.chart.dense{gap:1px}
.chart div{flex:1;position:relative;overflow:hidden;background:var(--bar);opacity:.85;min-height:2px;border-radius:2px 2px 0 0}.chart div:hover{opacity:1}
.chart div.zero{background:var(--line)}.months{list-style:none;margin:0;padding:0}.months li{display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:baseline;padding:10px 14px;border-bottom:1px solid var(--line)}
.months li:last-child{border-bottom:0}.months b{font-weight:500}.months small{grid-column:1/-1;color:var(--muted);font-size:12px}
.mbar{grid-column:1/-1;display:flex;gap:2px;height:8px}.mbar i{background:var(--bar);border-radius:2px;min-width:3px}.mbar .pastdue{background:var(--bad)}.mbar .ended{background:var(--dim)}
.chart i{position:absolute;left:0;right:0;bottom:0;background:var(--bad)}
.axis{display:flex;justify-content:space-between;gap:8px;padding:6px 14px 10px;color:var(--dim);font:11px ui-monospace,Menlo,monospace}.axis b{font-weight:400}
.err{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;max-width:90ch}.err .chip{vertical-align:1px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 20px;margin:0;padding:14px}dt{color:var(--muted)}dd{margin:0;min-width:0;overflow-wrap:anywhere}
button{font:inherit;font-size:12px;background:none;border:1px solid var(--line);color:var(--muted);border-radius:6px;padding:3px 10px;cursor:pointer}button:hover{color:var(--fg)}
@media (max-width:760px){.app{display:block}aside{position:sticky;top:0;z-index:2;height:auto;flex-direction:row;align-items:center;gap:8px;overflow-x:auto;border-right:0;border-bottom:1px solid var(--line);padding:8px 12px;background:var(--bg)}
.brand{padding:4px 4px}.brand span{display:none}aside nav{display:flex;gap:2px}aside nav a{white-space:nowrap;gap:6px}.who,.ext{display:none}main{padding:16px}
.mfoot{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:24px;padding-top:16px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.mfoot span{flex-basis:100%;color:var(--dim);font-size:12px}.mfoot button{border:0;padding:0;color:var(--dim)}.grid2{grid-template-columns:1fr}
.top{margin-bottom:14px}h1{font-size:16px}
table.users thead{display:none}table.users tr{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:10px 14px;border-bottom:1px solid var(--line)}
table.users tr:last-child{border-bottom:0}table.users td{padding:0;border:0}table.users td:first-child{flex-basis:100%}
table.users td:nth-child(3),table.users td:nth-child(5),table.users td:nth-child(6),table.users td:nth-child(7),table.users td:nth-child(9){display:none}
table.users td:nth-child(4){margin-left:auto;color:var(--dim);font-size:12px}
table.stack thead{display:none}table.stack tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:10px 14px;border-bottom:1px solid var(--line)}
table.stack tr:last-child{border-bottom:0}table.stack td{padding:0;border:0;font-size:12px;color:var(--muted)}table.stack td.wrap{flex-basis:100%;min-width:0;color:var(--fg);font-size:13px}
table.stack .err{max-width:none}
table.subs td:first-child{flex-basis:100%;font-size:13px}table.subs td:nth-child(n+5),table.subs td:has(.note:empty){display:none}
}
</style></head><body><div class="app">
<aside><div class="brand">camberstack<span>/admin</span></div><nav>${nav.map(([p, l, c]) =>
  `<a class="${p === path ? "on" : ""}" href="${p}">${l}<em>${c}</em></a>`).join("")}</nav>
<div class="ext"><span>Links</span>${EXTERNAL.map(([l, href]) => `<a href="${href}" target="_blank" rel="noopener">${l} <i>↗</i></a>`).join("")}</div>
<div class="who"><span title="${esc(who)}">${esc(who)}</span><form method="post" action="/logout"><button>Sign out</button></form></div></aside>
<main><div class="top"><h1>${heading ?? title}</h1><div class="tools">${chartDays ? `
<span class="seg" title="Whole days in UTC, counting today">${CHART_DAYS.map((d) => `<a class="${d === chartDays ? "on" : ""}" href="?days=${d}">${d}d</a>`).join("")}</span>`
  : TODAY_TABS.includes(path) ? `<span class="dim" title="Whole UTC days, counting today">${v.days === 1 ? "today" : `last ${v.days}d`} · UTC</span>` : ""}</div></div>
${body}
<footer class="mfoot">${EXTERNAL.map(([l, href]) => `<a href="${href}" target="_blank" rel="noopener">${l} ↗</a>`).join("")}
<span>${esc(who)} · <form method="post" action="/logout" style="display:inline"><button>Sign out</button></form></span></footer>
</main></div></body></html>`;
}

function overviewPage(v: View): string {
  const r = v.report, w = range(v.days);
  const errs = r.errorsInWindow;
  const paying = r.paying;
  const callsInWindow = r.daily.reduce((a, x) => a + x.calls, 0);
  return `<div class="stats">
${stat("Users", num(r.funnel.all.connected), `+${r.funnel.window.connected} ${inW(v.days)}`)}
${stat(`Active · ${w}`, num(r.activeInWindow), `${callsInWindow.toLocaleString("en-US")} calls`)}
${stat(`Applied a change · ${w}`, num(r.appliedInWindow.users), `${r.appliedInWindow.changes} change${r.appliedInWindow.changes === 1 ? "" : "s"} · ${r.funnel.all.applied} all time`)}
${stat("Paying", num(paying), `$${mrr(r)} MRR`)}
${stat(`Tool errors · ${w}`, errs ? `<span class="n bad">${errs}</span>` : num(0), callsInWindow ? `${((100 * errs) / callsInWindow).toFixed(1)}% of calls` : "")}
</div>
${newToolsCard(v)}
${sharingCard(v)}
${resultsCard(v)}
<div class="grid2">
${checksCard(v)}
${previewsCard(v)}
</div>
${historyCard(v)}
${card("Latest signups", table(["user", "plan", ["signed up", "r"]], [...r.users].sort((a, b) => b.created_at - a.created_at).slice(0, 6)
    .map((u) => [userLink(v, u.id, u.email), planBadge(u.plan, u.paying), `<span class="r">${when(u.created_at)}</span>`])),
    `<a class="muted" href="/users">all users →</a>`)}`;
}

/**
 * New tools (new-tools.ts): real use of each tool shipped in the last 30 days. users = on their own data in the window
 * (% of active users); returned = of everyone who used it since release, those back on another day. Stacks on a phone.
 */
function newToolsCard(v: View): string {
  const t = v.report.newTools, active = v.report.activeInWindow;
  const pct = (n: number) => (active && n ? ` <span class="dim">${Math.round((100 * n) / active)}%</span>` : "");
  const day = (s: number) => new Date(s * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return card("New tools", table(["tool", ["users", "r"], ["calls", "r"], ["returned", "r"], ""], t.rows.map((x) => [
    `<code>${esc(x.tool)}</code> <span class="dim">${day(x.shipped)}</span>`,
    `${num(x.users)} users${pct(x.users)}`, `${num(x.calls)} calls`,
    `${num(x.repeat)} of ${num(x.ever)} returned`,
    [x.stops ? `paywall ${num(x.stops.users)} → plans ${num(x.stops.to_plans)}` : "", x.demo ? `demo ${num(x.demo)}` : "",
      x.errors ? `<b class="bad">${x.errors} errors</b>` : ""].filter(Boolean).join(" · "),
  ]), "Nothing new in 30 days.", "stack").replaceAll("<td><code>", '<td class="wrap"><code>'),
    `<small title="Own data only. %: of active users. Returned: used it on 2+ days since release. Paywall → plans: Free users stopped, then opened plans within a day.">${lastW(v.days)}${
      t.gaqlShare == null ? "" : ` · run_gaql ${Math.round(100 * t.gaqlShare)}%`}</small>`);
}

/** The account a preview looked at, from tool_calls.flags (tools.ts flagsOf). */
const previewOf = (flags: string | null | undefined) => flags?.split(",").find((f) => f.startsWith("preview:"))?.slice(8) ?? null;

/** What each check found, for the Checks card. */
const CHECK_LABELS: Record<string, string> = {
  conversions_stopped: "Conversions stopped", primary_conversions_quiet_for_30_days: "Primary conversions quiet 30 days",
  no_primary_conversions_for_30_days: "Spending, no primary conversions 30 days", some_primary_conversions_quiet: "Some primary conversions quiet",
  primary_conversions_quiet_no_spend: "Conversions quiet, no spend",
  short_calls_not_counted: "Short calls not counted", keyword_urls_override_ads: "Keyword URL overrides the ad's",
  bid_strategy_changes_last_30_days: "Bid strategy changed", attorney_advertising_wording: "Legal wording in live ads",
  wording_review: "Legal wording in a proposal", ads_with_policy_problems: "Ads with policy problems",
  google_recommendations: "Google recommendations",
};

/** Ready-made checks (checks.ts checksReport): users each fired for, and how many acted within the hour. */
function checksCard(v: View): string {
  const c = v.report.checks;
  const share = (n: number) => (c.overview_users ? ` <span class="dim">${Math.round((100 * n) / c.overview_users)}%</span>` : "");
  return card("Checks", table(["found", ["users", "r"], ["acted ≤1h", "r"]], c.flags.map((f) => [
    esc(CHECK_LABELS[f.flag] ?? f.flag), `${num(f.users)}${share(f.users)}`, f.acted == null ? `<span class="dim">—</span>` : num(f.acted)]),
    "No check fired in this window."),
    `<small title="% of users with an overview · acted = proposed a change there within the hour">${lastW(v.days)} · ${num(c.overview_users)} users</small>`);
}

/**
 * History reach (history.ts): how far back users read, sizing a 30-day history window on Free (PRICING-TEST.md). Own data
 * only, Search Console left out (it stays free). Past 30d = users with any call reaching further, and their share of calls.
 */
function historyCard(v: View): string {
  const h = v.report.history;
  const pct = (n: number, of: number) => (of && n ? ` <span class="dim">${Math.round((100 * n) / of)}%</span>` : "");
  const started = new Date(h.since * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return card("History reach", table(["", ["users", "r"], [`past ${WINDOW_DAYS}d`, "r"], ["calls", "r"], [`calls past ${WINDOW_DAYS}d`, "r"],
    ...REACH_BUCKETS.map(([, , l]) => [l, "r"] as [string, "r"])],
    h.rows.filter((r) => r.calls).map((r) => [esc(r.group), num(r.users), `${num(r.over)}${pct(r.over, r.users)}`, num(r.calls),
      `${num(r.overCalls)}${pct(r.overCalls, r.calls)}`, ...r.buckets.map((b) => num(b))]), "No calls with a date window yet."),
    `<small title="How far back each call reads (tool_calls.reach_days). Own data only; Search Console left out, since it stays free.">${lastW(v.days)} · since ${started}</small>`);
}

/** Read-only looks at accounts the plan doesn't cover (account_previews): what the user did next. */
function previewsCard(v: View): string {
  return card("Account previews", table(["when", ["previews", "r"], ["users", "r"], ["took it", "r"], ["clicked upgrade", "r"], ["paid", "r"]],
    v.report.previews.map((p) => [p.kind === "locked" ? "plan full (locked)" : p.kind === "choosing" ? "before first pick" : esc(p.kind),
      num(p.previews), num(p.users), num(p.took), num(p.clicked), num(p.paid)]), "No previews in this window."),
    `<small title="took it = that account used for real after the preview; clicked upgrade / paid = users, any time after their preview">${lastW(v.days)}</small>`);
}

/**
 * Results-ready nudges (result-notes.ts): list_accounts / account_overview tell the AI "before/after results are ready";
 * did the user then open them (change_results within the hour)? The change_results row is users who opened results
 * with no nudge first, so it has nothing to follow: it's a count of times, not of nudges.
 */
function resultsCard(v: View): string {
  const rows = v.report.resultNotes;
  return card("Results-ready nudges", table(["", ["times", "r"], ["users", "r"], ["opened ≤1h", "r"]], rows.map((x) => {
    const own = x.via === "change_results";
    return [own ? `<span class="dim">opened results, no nudge</span>` : `nudged by <code>${esc(x.via)}</code>`, num(x.notes), num(x.users),
      own ? `<span class="dim">—</span>` : `${num(x.followed)} <span class="dim">${x.notes ? Math.round((100 * x.followed) / x.notes) : 0}%</span>`];
  }), "No results ready in this window."),
    `<small title="A tool told the AI a change's before/after results were ready; opened = change_results on that account within the hour">${lastW(v.days)}</small>`);
}

/** Retention (report.ts retention), as one share. Not windowed. */
function retentionCard(v: View): string {
  // One number (operator, 2026-11-26; was a weekly cohort grid): of users who applied a real-account change, the share that
  // applied one 7–14 days after their own signup. Pooled over cohorts whose second week has ended for everyone in them.
  const ended = v.report.retention.filter((c) => c.done > 1);
  const of = ended.reduce((a, c) => a + c.appliers, 0), n = ended.reduce((a, c) => a + (c.applied[1] ?? 0), 0);
  return `<div class="stats" title="Of users who applied a real-account change (demo excluded), those who applied one 7–14 days after signing up. Signups in the last ${RETENTION_WEEKS} weeks whose second week has ended.">
${stat("Still applying in week 2", of ? `${Math.round((100 * n) / of)}%` : "—", `${n} of ${of} who applied`)}
</div>
`;
}

function usersPage(v: View): string {
  const r = v.report, since = windowStart(v.days);
  // Users seen in the window (last seen, else signed up); ?all=1 keeps everyone, so users idle past 90d stay reachable.
  const users = v.all ? r.users : r.users.filter((u) => (u.last_seen_at ?? u.created_at) >= since);
  const shown = v.all && users.length < r.funnel.all.connected ? `${users.length} of ${r.funnel.all.connected} users` : `${users.length} users`;
  const toggle = v.all ? `all time · <a href="/users">seen ${inW(v.days)}</a>` : `seen ${inW(v.days)} · <a href="?all=1">all</a>`;
  return switchingCard(v) + askedPlansCard(v) + fitsCards(v) + retentionCard(v) + sharingCard(v, true) + card(shown, table(["user", "plan", "signed up", "last seen", ["calls", "r"], ["errors", "r"], ["applied", "r"], ["accounts", "r"], "app"],
    users.map((u) => [userLink(v, u.id, u.email), planBadge(u.plan, u.paying),
      when(u.created_at), when(u.last_seen_at), num(u.calls), bad(u.errors), num(u.applied), usedOf(u.used_accounts, u.ads_accounts, u.ads_managers),
      `<span class="muted">${esc(u.client ?? "—")}</span>`]), "No users.", "users"),
    `<small>${toggle}</small>`) + disconnectedCard(v);
}

/** Connections to Google that ended, how, and the reason given (disconnects.ts). A paying one is also tagged on the Revenue tab. */
function disconnectedCard(v: View): string {
  return card("Disconnected", table(["user", "how", "when", "reason"], v.report.disconnects.map((x) => [userLink(v, x.id, x.email),
    `${esc(HOW_LABEL[x.how] ?? x.how)}${x.connected ? ` <span class="chip okc">back</span>` : ""}${x.detail ? `<br><small class="dim">${esc(x.detail)}</small>` : ""}`, when(x.at),
    `<span class="note">${[x.reason, x.note].filter(Boolean).map((t) => esc(t!)).join("<br>")}</span>`]), "Nobody yet.", "stack subs")
    .replaceAll('<td><span class="note">', '<td class="wrap"><span class="note">'),
    "<small>since Dec 26</small>");
}

/** Plans smallest first, for "on a smaller plan than the one they fit". */
const PLAN_RANK: Record<string, number> = { free: 0, plus: 1, pro: 2, agency: 3, agency75: 4 };

/**
 * Users sized for a bigger plan than theirs by the Google Ads ad accounts their login sees (report.ts fits: users.ads_accounts as
 * of their last account list, managers not counted): Pro is 2–PRO_ACCOUNTS, Agency up to AGENCY_ACCOUNTS, Agency 75 above it
 * while it's sold (agency75On; otherwise Agency takes everyone above Pro). Free and paid alike, whenever last seen: a lead list,
 * so the users table's window doesn't apply. A login whose accounts were never listed isn't sized.
 */
function fitsCards(v: View): string {
  const cols: (string | [string, "r"])[] = ["user", ["accounts", "r"], ["applied", "r"], ["last seen", "r"]];
  const one = (plan: string, key: string, lo: number, hi = Infinity) => {
    const us = v.report.fits.filter((u) => u.ads_accounts >= lo && u.ads_accounts <= hi && (PLAN_RANK[u.plan] ?? 0) < PLAN_RANK[key]!);
    const range = hi === Infinity ? `${lo}+` : `${lo}–${hi}`;
    return card(`${plan} <span class="dim">${us.length}</span>`,
      table(cols, us.map((u) => [`${userLink(v, u.id, u.email)} ${planBadge(u.plan, u.paying)}`, usedOf(u.used_accounts, u.ads_accounts, u.ads_managers),
        num(u.applied), `<span class="r">${when(u.last_seen_at)}</span>`]), `Nobody on a smaller plan sees ${range} Google Ads accounts.`),
      `<small title="On a smaller plan than ${plan}, and their login sees ${range} Google Ads ad accounts (managers not counted) as of its last account list. accounts: used / visible.">fits · ${range} accounts · all time</small>`);
  };
  return one("Pro", "pro", 2, PRO_ACCOUNTS) + (agency75On()
    ? one("Agency", "agency", PRO_ACCOUNTS + 1, AGENCY_ACCOUNTS) + one("Agency 75", "agency75", AGENCY_ACCOUNTS + 1)
    : one("Agency", "agency", PRO_ACCOUNTS + 1));
}

/** Accounts shared across logins (report.ts sharing): how Free could be multiplied. On the overview only when there is one. */
function sharingCard(v: View, always = false): string {
  const rows = v.report.sharing;
  if (!rows.length && !always) return "";
  return card("Shared across logins", table(["", "account", "users", ["last", "r"]], rows.map((s) => {
    const users = JSON.parse(s.users) as { id: string; email: string; plan: string }[];
    return [s.kind, cid(s.customer_id), users.map((u) => `${userLink(v, u.id, u.email)} ${planBadge(u.plan, true)}`).join("<br>"),
      `<span class="r">${when(s.last)}</span>`];
  }), "No ad or manager account is shared by two logins."), `<small>ad account: tools run by 2+ users · manager: reachable by 2+</small>`);
}

/** Users not paying who asked about plans (report.ts askedPlans): the warm list. */
function askedPlansCard(v: View): string {
  return card("Asked about plans", table(["user", ["asks", "r"], ["last asked", "r"], ["last seen", "r"]],
    v.report.askedPlans.map((a) => [`${userLink(v, a.id, a.email)}${a.clicks ? ` <span class="chip" title="opened plans or an upgrade link ${a.clicks}×">clicked</span>` : ""}`,
      num(a.asks), `<span class="r">${when(a.last)}</span>`, `<span class="r">${when(a.last_seen_at)}</span>`]),
    `Nobody has asked about plans without buying ${inW(v.days)}.`),
    `<small title="Not paying, and their AI called billing (asks) or they opened plans or an upgrade link (clicked). 5 of the first 6 payers called billing just before paying.">not paying · ${lastW(v.days)}</small>`);
}

/** Users who tried to move to another Google Ads account after their first day (report.ts switching). */
function switchingCard(v: View): string {
  return card("Tried to switch accounts", table(["user", ["last tried", "r"]],
    v.report.switching.map((s) => [`${userLink(v, s.id, s.email)} ${planBadge(s.plan, true)}`, `<span class="r">${when(s.last)}</span>`]),
    `Nobody tried to switch accounts ${inW(v.days)}.`),
    `<small title="After their first day: switch_account to a different Google Ads account than the one their plan covers, or stopped by the account limit. A first pick doesn't count.">${lastW(v.days)}</small>`);
}

/** Accounts used (all time, demo excluded) over those the login can reach, managers counted on both sides since tool_calls
 *  can't tell them apart; "?" until a fresh account list records it. */
function usedOf(used: number, ads: number | null, managers: number | null): string {
  const title = ads === null ? "accounts used / visible (not recorded yet)" : `accounts used / visible: ${ads} ad + ${managers ?? 0} manager`;
  return `<span title="${title}">${num(used)}<span class="dim"> / ${ads === null ? "?" : num(ads + (managers ?? 0))}</span></span>`;
}

function userPage(x: UserDetail, v: View): string {
  const u = x.user, w = lastW(v.days);
  const stripe = u.stripe_customer ? `<a href="https://dashboard.stripe.com/customers/${encodeURIComponent(u.stripe_customer)}" target="_blank" rel="noopener"><code>${esc(u.stripe_customer)}</code> ↗</a>` : `<span class="dim">—</span>`;
  return `<div class="stats">
${stat(`Calls · ${w}`, num(x.totals.calls), `avg ${x.totals.avg_ms} ms`)}
${stat(`Errors · ${w}`, x.totals.errors ? `<span class="n bad">${x.totals.errors}</span>` : num(0), x.totals.calls ? `${((100 * x.totals.errors) / x.totals.calls).toFixed(1)}%` : "")}
${stat("Changes applied · 30 days", num(x.applied), `${x.proposals.length} proposal${x.proposals.length === 1 ? "" : "s"} ${inW(v.days)}`)}
${stat("Ads accounts used", num(x.accounts.filter((a) => a.ok_calls > 0 && a.customer_id !== DEMO_CID && a.customer_id !== GA_TARGET && a.customer_id !== SC_TARGET && a.customer_id !== GTM_TARGET && !a.customer_id.startsWith("mc:")).length),
    u.ads_accounts === null ? (u.ads_unreadable ? `${w} · none readable: ${esc(u.ads_unreadable)} (${ago(u.ads_unreadable_at!)})` : `${w} · visible not recorded yet`)
      : `${w} · of ${u.ads_accounts} visible${u.ads_managers ? ` + ${u.ads_managers} manager${u.ads_managers > 1 ? "s" : ""}` : ""} (${ago(u.ads_accounts_at!)})`)}
</div>
<div class="grid2">
${card("Account", `<dl>
<dt>Status</dt><dd>${u.connected ? `<i class="dot ok"></i> connected` : `<i class="dot"></i> disconnected`}</dd>
<dt>Google permissions</dt><dd>${perms(u.google_scopes, u.connected, { missing: true })}</dd>
<dt>Signed up</dt><dd>${date(u.created_at)} UTC <span class="dim">(${ago(u.created_at)})</span></dd>
<dt>Last seen</dt><dd>${when(u.last_seen_at)}</dd>
<dt>Came from</dt><dd>${u.came_from ? esc(u.came_from) : `<span class="dim">unknown</span>`}</dd>
<dt>Time zone</dt><dd>${esc(u.time_zone ?? "—")}</dd>
<dt>Stripe</dt><dd>${stripe}${u.stripe_sub ? ` <code class="dim">${esc(u.stripe_sub)}</code>` : ""}</dd>
${x.team ? `<dt>Team</dt><dd>${esc(x.team)}</dd>
` : ""}<dt>Emails</dt><dd>${u.email_opt_out ? `<span class="bad">unsubscribed</span>` : "subscribed"}</dd>
<dt>User id</dt><dd><code>${esc(u.id)}</code></dd>
</dl>
<form method="post" action="/users/${encodeURIComponent(u.id)}/login-as" target="_blank"><button>Log in as user ↗</button></form>`)}
${card("Accounts used", table(["account", ["calls", "r"], "first", "last"], x.accounts.map((a) => [cid(a.customer_id) + (a.customer_id === DEMO_CID ? ` <span class="chip">demo</span>` : "")
      + (a.ok_calls ? "" : ` <span class="chip">not used</span>`), num(a.calls), when(a.first), when(a.last)]),
    "No calls in this window."), `<small>${w}</small>`)}
</div>
<div class="grid2">
${card("AI apps", table(["app", ["calls", "r"], "last", "tool list"], x.clients.map((c) => [esc(c.client), num(c.calls), when(c.last), toolList(x, c.client)]), "No calls in this window."),
    `<small>${w} · tool list: our version when the app last fetched it</small>`)}
${card("Tools", table(["tool", ["calls", "r"], ["errors", "r"]], x.tools.map((t) => [`<code>${esc(t.tool)}</code>`, num(t.calls), bad(t.errors)]), "No calls in this window."), `<small>${w}</small>`)}
</div>
${card("Proposals", table(["id", "account", "status", "summary", "created"], x.proposals.map((p) => [`<code>${esc(p.id)}</code>`, cid(p.customer_id),
    `<span class="chip ${p.status === "applied" ? "okc" : p.status === "failed" ? "badc" : ""}">${esc(p.status)}${p.undo_of ? " · undo" : ""}</span>`,
    `<span class="muted">${esc(p.summary).replace(/\n/g, "<br>")}</span>`, when(p.created_at)]), "No proposals in this window.").replaceAll("<td><span class=\"muted\">", "<td class=\"wrap\"><span class=\"muted\">"), `<small>${w}</small>`)}
${card("Emails sent", table(["email", "sent"], x.emails.map((e) => [`<code>${esc(e.kind)}</code>`, `${date(e.sent_at)} UTC`]), "None sent."))}
${card("Recent calls", callsTable(x.recent.map((c) => ({ ...c, email: null }))), `<small>${w} · last ${x.recent.length}</small>`)}`;
}

/**
 * The tool set an app holds: our version when it last fetched the list. Apps keep it until they fetch again. ChatGPT's
 * published app fetches once for everyone, so its users show that fetch (appToolLists in report.ts).
 */
function toolList(x: UserDetail, client: string): string {
  const own = x.toolLists.find((l) => l.client === client);  // newest first
  const t = own ?? x.appToolLists.find((l) => l.client === client);
  if (!t) return `<span class="dim" title="Hasn't fetched the tool list since 2026-10-15, when this started being recorded">unknown</span>`;
  const stale = t.version !== SERVER_VERSION;
  const how = own ? "Fetched" : "ChatGPT fetches the tool list once for every user of the app, not per user; last fetched";
  return `<span class="${stale ? "bad" : "ok"}" title="${how} ${date(t.fetched_at)} UTC${stale ? `; current is ${SERVER_VERSION}` : ""}">${esc(t.version)}</span> <span class="dim">${ago(t.fetched_at)}</span>`;
}

function callsTable(rows: { at: number; email: string | null; id?: string; tool: string; customer_id: string | null; ok: number; error: string | null; ms: number; client: string; flags?: string | null }[], v?: View): string {
  const withUser = rows.some((c) => c.email);
  return table(["when", ...(withUser ? ["user"] : []), "tool", "account", ["ms", "r"], "result", "app"], rows.map((c) => [
    `<span class="mono" title="${date(c.at)} UTC">${date(c.at).slice(5)}</span>`, ...(withUser ? [v && c.id ? userLink(v, c.id, c.email!) : esc(c.email ?? "")] : []),
    // A preview logs no account (it takes none for the plan): show the one it looked at, marked.
    `<code>${esc(c.tool)}</code>`, previewOf(c.flags) ? `${cid(previewOf(c.flags))} <span class="chip">preview</span>` : cid(c.customer_id), num(c.ms),
    c.ok ? `<span class="ok">ok</span>` : `<span class="err">${errorText(c.error)}</span>`, `<span class="muted">${esc(c.client)}</span>`]))
    .replaceAll('<td><span class="err">', '<td class="wrap"><span class="err">');
}

/** "Dec 2 · 6d" (when, and days from now), the exact UTC time on hover. */
const ends = (t: number | null) => {
  if (!t) return `<span class="dim">—</span>`;
  const d = Math.ceil((t - now()) / 86400);
  return `<span title="${date(t)} UTC">${new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} <span class="dim">· ${d <= 0 ? "now" : `${d}d`}</span></span>`;
};

/**
 * The change cap (FREE_CHANGE_CAP; projects/camberstack/PRICING-TEST.md): who hit it, then everyone else counting toward it
 * (dropped 2026-11-12, back 2026-11-13 at the operator's ask). Free only: anyone on another plan, paid or complimentary, has no cap
 * and drops off the page (operator, 2026-11-26; the "Paid after" stat went with it). At the cap = right now: once changes age out
 * of the window a user moves to Counting, or off the page at 0, however often they were stopped before (operator, 2026-12-28).
 * Kept narrow for a phone: five columns, short labels, plan and app as chips beside the email, details on hover. Not
 * filtered by ?days: the cap's own 30-day window decides.
 */
function capPage(v: View): string {
  const cap = changeCap();
  if (!cap) return card("Change cap", `<p class="empty">Cap is off.</p>`);
  const rows = v.cap.filter((r) => r.plan === "free"), at = rows.filter((r) => r.atCap), below = rows.filter((r) => !r.atCap && r.used);
  const line = (r: (typeof rows)[number]) => [
    `${userLink(v, r.id, r.email)}${r.chatgpt ? ` <span class="chip">GPT</span>` : ""}`,
    `${num(r.used)}<span class="dim">/${cap}</span>`, ends(r.windowEnds),
    r.stops ? `<span title="last ${r.lastStop ? date(r.lastStop) : ""} UTC">${bad(r.stops)}</span>` : `<span class="n dim">0</span>`,
    r.emailed ? `<span title="${date(r.emailed)} UTC">${new Date(r.emailed * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</span>` : `<span class="dim">—</span>`];
  const cols: (string | [string, "r"])[] = ["user", ["used", "r"], "opens", ["stops", "r"], "emailed"];
  // Counting: not at the cap now, so last seen replaces the stops and emailed columns.
  const counting = (r: (typeof rows)[number]) => [...line(r).slice(0, 3), when(r.lastSeen)];
  return `<div class="stats">
${stat("At cap", num(at.length))}
${stat("Counting", num(below.length))}
</div>
${card("At the cap", table(cols, at.map(line), "Nobody right now."), `<small>right now</small>`)}
${card("Counting", table(["user", ["used", "r"], "opens", "seen"], below.map(counting), "Nothing yet."),
    `<small>since ${new Date(changeCapFrom() * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</small>`)}`;
}

/**
 * Tool errors only: grouped by message, then each failed call with who hit it. Both tables stack into cards on a phone
 * (class "stack"): the operator reads this on mobile (2026-11-23).
 */
function errorsPage(v: View): string {
  const r = v.report, w = lastW(v.days);
  return `${card("Errors by message", table(["error", "tool", ["errors", "r"], ["users", "r"], "last"], r.errors.map((e) => [`<span class="err">${errorText(e.error)}</span>`,
    // Units in the cell: on a phone the header is hidden and two bare numbers read alike.
    `<code>${esc(e.tool)}</code>`, `${num(e.n)} ${e.n === 1 ? "error" : "errors"}`, `${num(e.users)} ${e.users === 1 ? "user" : "users"}`, when(e.last)]), "No errors in this window.", "stack")
    .replaceAll('<td><span class="err">', '<td class="wrap"><span class="err">'), `<small>${w} · newest first</small>`)}
${card("Each error", table(["error", "user", "tool", "account", "when"], r.recentErrors.map((c) => [`<span class="err">${errorText(c.error)}</span>`,
    userLink(v, c.id, c.email), `<code>${esc(c.tool)}</code> <span class="muted">${esc(c.client)}</span>`, cid(c.customer_id), when(c.at)]), "No errors in this window.", "stack")
    .replaceAll('<td><span class="err">', '<td class="wrap"><span class="err">'), `<small>${w} · last ${r.recentErrors.length}</small>`)}`;
}

/** Every UTC day of the window, oldest first, with that day's row or `zero` (days with nothing have no row). */
function fill<T extends object>(s: ChartSeries, rows: ({ day: string } & T)[], zero: T): ({ day: string } & T)[] {
  const by = new Map(rows.map((r) => [r.day, r]));
  return Array.from({ length: s.days }, (_, i) => {
    const day = new Date((s.since + i * 86400) * 1000).toISOString().slice(0, 10);
    return { ...zero, ...by.get(day), day };
  });
}

/** One bar per day scaled to the tallest, the exact numbers on hover, first/last day and a legend under it. */
function bars<B extends { day: string }>(rows: B[], value: (b: B) => number, title: (b: B) => string, legend: string, inner: (b: B) => string = () => ""): string {
  const max = Math.max(1, ...rows.map(value));
  return `<div class="chart${rows.length > 45 ? " dense" : ""}">${rows.map((b) => {
    const n = value(b);
    return `<div class="${n ? "" : "zero"}" style="height:${n ? Math.max(2, Math.round((100 * n) / max)) : 1}%" title="${b.day}: ${title(b)}">${inner(b)}</div>`;
  }).join("")}</div>
<div class="axis"><span>${rows[0]!.day.slice(5)}</span><span>${legend}</span><span>${rows.at(-1)!.day.slice(5)}</span></div>`;
}

const sum = <B>(rows: B[], f: (b: B) => number) => rows.reduce((a, b) => a + f(b), 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Charts (back 2026-12-09, cut from Overview and Users 2026-11-23): signups, active users, calls with errors, and changes
 * applied, one bar per UTC day. The only tab with the 7/30/90 filter; every other tab is today.
 */
function chartsPage(s: ChartSeries): string {
  const calls = fill(s, s.calls, { calls: 0, users: 0, errors: 0 });
  const signups = fill(s, s.signups, { n: 0 });
  const applied = fill(s, s.applied, { users: 0, changes: 0 });
  const w = `last ${s.days}d · UTC`;
  const peak = <B>(rows: B[], f: (b: B) => number) => Math.max(0, ...rows.map(f));
  const nCalls = sum(calls, (b) => b.calls), nErrors = sum(calls, (b) => b.errors), nSignups = sum(signups, (b) => b.n), nChanges = sum(applied, (b) => b.changes);
  return `<div class="stats">
${stat("Signups", num(nSignups), `${(nSignups / s.days).toFixed(1)} a day`)}
${stat("Active users a day", num(Math.round(sum(calls, (b) => b.users) / s.days)), `avg · peak ${peak(calls, (b) => b.users)}`)}
${stat("Calls", num(nCalls), nCalls ? `${((100 * nErrors) / nCalls).toFixed(1)}% errors` : "")}
${stat("Changes applied", num(nChanges), `${(nChanges / s.days).toFixed(1)} a day`)}
</div>
${card("Signups per day", bars(signups, (b) => b.n, (b) => plural(b.n, "signup"), `peak ${peak(signups, (b) => b.n)}/day`), `<small>${w}</small>`)}
${card("Active users per day", bars(calls, (b) => b.users, (b) => `${plural(b.users, "user")} · ${plural(b.calls, "call")}`, `peak ${peak(calls, (b) => b.users)}/day`),
    `<small title="Users with at least one call that ran">${w}</small>`)}
${card("Calls per day", bars(calls, (b) => b.calls, (b) => `${plural(b.calls, "call")} · ${plural(b.errors, "error")}`, `peak ${peak(calls, (b) => b.calls)}/day · <b class="bad">■</b> errors`,
    (b) => (b.errors ? `<i style="height:${Math.round((100 * b.errors) / b.calls)}%"></i>` : "")), `<small>${w}</small>`)}
${card("Changes applied per day", bars(applied, (b) => b.changes, (b) => `${plural(b.changes, "change")} · ${plural(b.users, "user")}`, `peak ${peak(applied, (b) => b.changes)}/day`),
    `<small title="Real accounts only (demo left out), counted as the change cap counts them">${w}</small>`)}`;
}

/**
 * Months paid: a bar per month count, split by where those customers are now, sized against the biggest. "Renewed" is of those
 * whose next payment has come due: paid it, against past due or ended at this count. Anyone still inside their latest month
 * isn't counted either way. A list rather than a table, so a phone shows all of it.
 */
function monthsPaid(rows: Report["months"]): string {
  if (!rows.length) return `<p class="empty">Nobody has paid yet.</p>`;
  const all = (m: Report["months"][number]) => m.paying + m.past_due + m.ended, max = Math.max(...rows.map(all));
  return `<ul class="months">${rows.map((m) => {
    const on = sum(rows.filter((x) => x.months > m.months), all), due = on + m.past_due + m.ended;
    const parts = ([["paying", m.paying], ["past due", m.past_due], ["ended", m.ended]] as const).filter(([, n]) => n);
    return `<li><b>${plural(m.months, "month")}</b><span class="dim">${due ? `${on} of ${due} renewed` : "none due yet"}</span>
<div class="mbar">${parts.map(([k, n]) => `<i class="${k.replace(" ", "")}" style="width:${((100 * n) / max).toFixed(1)}%"></i>`).join("")}</div>
<small>${parts.map(([k, n]) => `${n} ${k}`).join(" · ")}</small></li>`;
  }).join("")}</ul>`;
}

/** How long a free-month code can be redeemed (expires_at in scripts/gaql-reliability/outreach.mjs). */
const TRIAL_CODE_DAYS = 30;

function revenuePage(v: View): string {
  const r = v.report;
  // Complimentary plans (paid plan, no live subscription) are left out: this tab is revenue.
  // Past due first, then disconnected (paying for something that can't work until they reconnect), then the soonest renewal; one not read from Stripe yet (before the first sweep) last.
  const pros = r.users.filter((u) => u.plan !== "free" && u.paying && !u.free_month)
    .sort((a, b) => Number(Boolean(b.sub_past_due_at)) - Number(Boolean(a.sub_past_due_at)) || a.connected - b.connected
      || (a.sub_period_end ?? Infinity) - (b.sub_period_end ?? Infinity));
  const paying = r.paying, owed = sum(r.pastDueByPlan, (p) => p.n);
  return `<div class="stats">
${stat("Paying", num(paying))}
${stat("MRR", `$${mrr(r)}`, byPlan(r) || "no paid plans")}
${stat("Past due", bad(owed), owed ? `$${monthly(r.pastDueByPlan)}/month not collected; not in Paying or MRR` : "every renewal collected")}
${stat("Cancelled", bad(r.cancelled.n), `${num(r.cancelled.in_window)} ${lastW(v.days)}`)}
${stat("Free month", num(r.freeMonth), "first invoice $0; not in Paying or MRR until it renews")}
</div>
${card("Months paid", monthsPaid(r.months), "<small>renewals due so far</small>")}
${card("Paying", table(["user", "plan", "paid for", "renews", "signed up", "last seen", ["calls", "r"]], pros.map((u) => [userLink(v, u.id, u.email), planBadge(u.plan, u.paying) + (u.connected ? "" : ` <span class="chip badc">disconnected</span>`),
    u.paid_months ? plural(u.paid_months, "month") : `<span class="dim">—</span>`, u.sub_past_due_at ? pastDue(u.sub_past_due_at) : renews(u.sub_period_end, Boolean(u.sub_cancel_at_end)), when(u.created_at), when(u.last_seen_at), num(u.calls)]), "No paying users yet.", "stack subs"),
    "<small>renewal as of the last hourly Stripe check</small>")}
${card("By app", table(["app", ["users", "r"], [`new · ${lastW(v.days)}`, "r"], ["used own data", "r"], ["applied", "r"], ["paying", "r"]],
    r.sources.map((s) => [esc(s.app ?? "unknown"), num(s.connected), num(s.in_window), num(s.used_real), num(s.applied), num(s.paying)])),
    "<small>the app each user signed up through; each ChatGPT listing is its own row</small>")}
${card("Trials", table(["user", "trial", "sent", "result", ["used since", "r"], "last seen"], r.trials.map((t) => [userLink(v, t.id, t.email),
    `<code>${esc(t.kind)}</code>`, when(t.sent_at),
    t.paying && t.free_month ? `${planBadge(t.plan, true)} free month · ${t.cancelling ? `<span class="bad">cancelling</span>, ends` : "renews"} ${date(t.period_end ?? 0).slice(0, 10)}`
      : t.past_due ? `${planBadge(t.plan, true)} <span class="bad">past due</span>`
      : t.paying ? `${planBadge(t.plan, true)} paid · ${t.cancelling ? `<span class="bad">cancelling</span> · ends ${date(t.period_end ?? 0).slice(0, 10)}` : `renews ${date(t.period_end ?? 0).slice(0, 10)}`}`
      : t.paid_at ? `<span class="bad">paid ${date(t.paid_at).slice(0, 10)}, ended</span>`
      : t.sent_at < now() - TRIAL_CODE_DAYS * 86400 ? `<span class="dim">expired, not used</span>`
      : t.clicks ? `not redeemed · ${plural(t.clicks, "plan view")}` : `<span class="dim">not redeemed</span>`,
    `${plural(t.days, "day")} · ${num(t.calls)} calls`, when(t.last_seen_at)]), "No trial notes sent yet.", "stack subs"),
    "<small>free-month codes sent by hand (run.sh outreach); the test is whether month 2 renews</small>")}
${card("Why they cancelled", table(["user", "reason", "note", "answered"], r.cancelReasons.map((c) => [userLink(v, c.id, c.email),
    esc(CANCEL_REASONS[c.reason as CancelReason] ?? c.reason), `<span class="note">${c.note ? esc(c.note) : `<span class="dim">—</span>`}</span>`, when(c.at)]), "No answers yet.", "stack")
    .replaceAll('<td><span class="note">', '<td class="wrap"><span class="note">'),
    "<small>one click from the cancel_feedback email · email replies go to your inbox</small>")}
<p class="dim">Usage comes from our own database; page visits are in Matomo (site 7).</p>`;
}

// ---------------------------------------------------------------- announcements

function sendStatus(st: SendState & { running: boolean }, left: number): string {
  if (st.sent_at) return `<span class="chip okc">sent</span>`;
  if (st.running) return `<span class="chip pro">sending</span>`;
  if (st.started_at) return `<span class="chip pro">in batches · ${left} left</span>`;
  return `<span class="chip">not sent</span>`;
}

function announcementsPage(ann: Announcements): string {
  return `${ann.canSend ? "" : `<p class="warn">Email isn't configured (RESEND_API_KEY): nothing can be sent.</p>`}
<p class="dim" style="margin:0 0 16px">Preset emails, written in <code>src/announce.ts</code>. Each goes out once, when you press Send on its page: up to ${DAILY_LIMIT} a day (UTC), and the rest continue by themselves.</p>
<div class="cards">${PRESETS.map((p) => {
    const st = ann.state(p.id), left = ann.recipients(p).length;
    return `<a class="pcard" href="/announcements/${p.id}"><div class="row">${sendStatus(st, left)}<span class="dim">${AUDIENCES[p.audience]}</span></div>
<h3>${esc(p.subject)}</h3><p class="dim">${st.sent_at ? `Sent ${date(st.sent_at)} UTC to ${st.sent}` : esc(p.plan)}</p></a>`;
  }).join("")}</div>
${STYLE}`;
}

function announcementPage(ann: Announcements, p: Preset, who: string, note: string): string {
  const st = ann.state(p.id), to = ann.recipients(p), m = renderAnnouncement(p, false);
  const notes: Record<string, string> = { test: `Test sent to ${esc(who)}.`, sending: `Sending up to ${DAILY_LIMIT} today, about one email a second, and the rest by themselves after midnight UTC. Reload to follow along.` };
  const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
  const batch = ann.batchLeft();
  const label = st.sent_at ? `Sent ${date(st.sent_at)} UTC to ${people(st.sent)}` : st.running ? "Sending…"
    : st.started_at ? (batch ? `Finish sending (${people(to.length)} left)` : `${people(to.length)} left: continues after midnight UTC`) : `Send to ${people(to.length)}`;
  const ready = ann.ready(p);
  const off = !!st.sent_at || st.running || !ann.canSend || !to.length || !ready || (!!st.started_at && !batch);
  return `${note && notes[note] ? `<p class="okmsg">${notes[note]}</p>` : ""}
<div class="stats">
${stat("Status", sendStatus(st, to.length))}
${stat("Audience", esc(AUDIENCES[p.audience]))}
${stat(st.sent_at ? "Sent to" : st.started_at ? "Still to send" : "Would go to", `<span class="n">${st.sent_at ? st.sent : to.length}</span>`)}
${stat("Planned", `<span style="font:13px/1.4 inherit;font-family:inherit">${esc(p.plan)}</span>`)}
</div>
<div class="actions">
<form method="post" action="/announcements/${p.id}/send" data-confirm="${esc(`Send “${p.subject}” to ${people(to.length)}? It goes out once and can't be undone. Up to ${batch} go today; the rest continue by themselves, ${DAILY_LIMIT} a day.`)}" onsubmit="return confirm(this.dataset.confirm)">
<input type="hidden" name="count" value="${to.length}"><button class="primary"${off ? " disabled" : ""}>${label}</button></form>
<form method="post" action="/announcements/${p.id}/test"><button${ann.canSend ? "" : " disabled"}>Send a test to ${esc(who)}</button></form>
</div>
${ann.canSend ? "" : `<p class="warn">Email isn't configured (RESEND_API_KEY): nothing can be sent.</p>`}
${ready ? "" : `<p class="warn">Locked: what this describes isn't live yet. A test copy still works.</p>`}
<div class="grid2">
${card("Preview", `<div class="pad"><p class="dim" style="margin:0 0 4px">Subject</p><p style="margin:0 0 16px;font-weight:600">${esc(m.subject)}</p>
<div class="mail">${m.html}<hr><p class="dim" style="font-size:12px">You're getting this because you connected Camberstack (camberstack.io) to Google Ads. … Unsubscribe</p></div></div>`)}
${card(st.sent_at ? "Recipients" : `Recipients (${to.length})`, st.sent_at ? `<p class="empty">Sent to ${people(st.sent)}. It can't send again.</p>`
    : p.personal ? table(["email", "plan", "language"], to.map((u) => [esc(u.email), esc(u.plan), esc(langOf(u))]), "Nobody matches this audience.")
    : table(["email", "plan"], to.map((u) => [esc(u.email), esc(u.plan)]), "Nobody matches this audience."))}
</div>
${p.id === SURVEY_ID ? surveyCard(ann, to) : p.id === PAY_SURVEY ? paySurveyCard(ann) : ""}
${STYLE}`;
}

/** The survey's answers: each user's latest click, by choice and by the email's language; plus who gets which language. */
function surveyCard(ann: Announcements, to: { time_zone: string | null; locale: string | null }[]): string {
  const r = ann.surveyResults();
  if (!r) return "";
  const pct = (n: number) => r.total ? ` <span class="dim">${Math.round(100 * n / r.total)}%</span>` : "";
  const planned: Record<string, number> = {};
  for (const u of to) planned[langOf(u)] = (planned[langOf(u)] ?? 0) + 1;
  return `<div class="grid2">
${card(`Answers (${r.total} ${r.total === 1 ? "person" : "people"}, ${r.clicks} clicks)`, table(["answer", "people"],
    CHOICES.map((c) => [esc(choiceLabel(c)), `${r.byChoice[c] ?? 0}${pct(r.byChoice[c] ?? 0)}`]), "No answers yet."))}
${card("By language", table(["language", "answered", "still to send"],
    LANGS.map((l) => [l, String(r.byLang[l] ?? 0), String(planned[l] ?? 0)]), "—"))}
</div>`;
}

/** The pay survey's answers (each user's latest click), automations first; notes arrive as feedback (PAY-SURVEY.md). */
function paySurveyCard(ann: Announcements): string {
  const r = ann.paySurveyResults();
  if (!r) return "";
  const pct = (n: number) => r.total ? ` <span class="dim">${Math.round(100 * n / r.total)}%</span>` : "";
  const row = (c: PayChoice) => [esc(PAY_CHOICES[c]), `${r.byChoice[c] ?? 0}${pct(r.byChoice[c] ?? 0)}`];
  const order = [...AUTOMATIONS, ...(Object.keys(PAY_CHOICES) as PayChoice[]).filter((c) => !AUTOMATIONS.includes(c))];
  return `<div class="grid2">
${card(`Answers (${r.total} ${r.total === 1 ? "person" : "people"}, ${r.clicks} clicks, ${r.notes} ${r.notes === 1 ? "note" : "notes"})`,
    table(["answer", "people"], order.map(row), "No answers yet."))}
${card("Answered in", table(["language", "people"], LANGS.map((l) => [l, String(r.byLang[l] ?? 0)]), "—"))}
</div>`;
}

const STYLE = `<style>
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}
.pcard{display:block;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px 16px;color:var(--fg)}
.pcard:hover{border-color:var(--muted);color:var(--fg)}.pcard h3{font-size:14px;font-weight:600;margin:10px 0 6px}.pcard p{margin:0;font-size:12px}
.pcard .row{display:flex;justify-content:space-between;align-items:center;font-size:12px}
button.primary{background:var(--fg);color:var(--bg);border-color:var(--fg);padding:6px 14px}button[disabled]{opacity:.45;cursor:not-allowed}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}.actions form{margin:0}
.warn{border:1px solid var(--bad);color:var(--bad);border-radius:6px;padding:8px 12px}.okmsg{border:1px solid var(--ok);color:var(--ok);border-radius:6px;padding:8px 12px}
.mail{background:#fff;color:#1c1b19;border-radius:6px;padding:16px;font-size:14px}.mail a{color:#1f5f4a;text-decoration:underline}.mail hr{border:0;border-top:1px solid #ddd}
</style>`;
