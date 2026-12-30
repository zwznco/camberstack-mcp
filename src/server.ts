import express, { type Express } from "express";
import { existsSync } from "node:fs";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { loadConfig, type Config } from "./config.js";
import { now, openDb, sweep, type DB } from "./db.js";
import { deriveKey } from "./crypto.js";
import { CamberstackProvider, MCP_SCOPE, consentCookie } from "./provider.js";
import { UserSession, clearGoogleCache, type SessionDeps } from "./session.js";
import { Grants } from "./grant.js";
import { buildServer, SERVER_VERSION, toolCatalog } from "./tools.js";
import { recordReleases } from "./new-tools.js";
import { Analytics, BEACON_JS, gtagJs, parseBeacon } from "./analytics.js";
import { mountAdmin } from "./admin.js";
import { mountAccount } from "./account.js";
import { mountFeedback, submitFeedback } from "./feedback.js";
import { checkTeams } from "./teams.js";
import { Billing } from "./billing.js";
import { AdConversions } from "./adconversions.js";
import { Lifecycle, RUN_EVERY, lifecycleSigningKey } from "./lifecycle.js";
import { retain } from "./retention.js";
import { Announcements } from "./announce.js";
import { Survey, recordLocale } from "./survey.js";
import { CancelSurvey } from "./cancel-survey.js";
import { DisconnectSurvey } from "./disconnects.js";
import { PaySurvey } from "./pay-survey.js";
import { CHANGELOG } from "./changelog.js";
import { aboutPage, changelogPage, docsPage, errorPage, infoPage, surveyPage, homePage, chatgptGuidePage, chatgptGuidePagePt, chatgptGuidePageEs, claudeGuidePage, geminiGuidePage, adsMcpServersPage, llmsTxt, merchantCenterPage, analyticsPage, plansPage, privacyPage, robotsTxt, SITEMAP_PATHS, sitemapXml, termsPage, toolsPage } from "./pages.js";
import { AGENCY75_ACCOUNTS, setAgency75, setChangeCap, setDailyAds } from "./plans.js";
import { indexNowKey, pageDates, pingIndexNow } from "./lastmod.js";
import { readCookie } from "./http.js";
import { initErrorReporting, reportError } from "./sentry.js";
import { ENTRIES, LISTING_ENTRIES, type Entry } from "./entries.js";
import { teeToFile } from "./logfile.js";
import { ErrorAlerts, stuckNow, UNSUPPORTED_PREFIX } from "./alerts.js";
import { notifyCancelled, notifyCancelStuck, notifyPaid, notifyPastDue, notifySwitched } from "./paid-alert.js";
import { PageSpeedClient } from "./pagespeed.js";
const DRAIN_FILE = "/tmp/drain";

/** brand/ sits beside src/ and dist/ at the package root. */
const BRAND_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "brand");
/** Gemini's OAuth relay; it registers its /r/ and /a/ paths on all three hosts. */
const GEMINI_REDIRECT = /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\//;
const HOUR = 3600_000;
/** POST /mcp slower than this gets a diagnostic log line (traefik saw 240–295s Claude requests; tools never exceed ~14s). */
const SLOW_MCP_MS = 10_000;

export interface Overrides extends Partial<SessionDeps> {
  fetch?: typeof fetch;
  analyticsFetch?: typeof fetch;
  stripeFetch?: typeof fetch;
  adsConversionFetch?: typeof fetch;
  mailFetch?: typeof fetch;
  indexNowFetch?: typeof fetch;
  pagespeedFetch?: typeof fetch;
}

export interface Service {
  app: Express;
  billing: Billing;
  /** The background sweeps. Not started by createApp, so tests run without timers. */
  startJobs(): void;
  /** Links that add one Google service to a connection, so tests can follow one. */
  grants: Grants;
  /** What every session reads, so tests can change a setting (plusAvailable) without a second server. */
  deps: SessionDeps;
}

export function createApp(cfg: Config, db: DB, overrides: Overrides = {}): Service {
  setChangeCap(cfg.freeChangeCap, cfg.freeChangeCapFrom);
  setDailyAds(cfg.freeDailyAds, cfg.dailyAdsLimit);
  const app = express();
  app.set("trust proxy", 1); // behind Traefik: one hop
  app.disable("x-powered-by");
  const adConversions = new AdConversions(db, cfg.conversions, cfg.baseUrl.startsWith("https://"), overrides.adsConversionFetch);
  const internalEmails = new Set([...cfg.adminEmails, ...cfg.proEmails]);
  const operator = cfg.feedbackTo ?? cfg.mail?.replyTo ?? "adam@camberstack.io";
  const alertDeps = { db, internalEmails, mail: cfg.mail, adminUrl: cfg.adminUrl, fetch: overrides.mailFetch, to: cfg.alertTo ?? operator };
  const billing = new Billing({ db, baseUrl: cfg.baseUrl, stripe: cfg.stripe, fetch: overrides.stripeFetch, onPaid: (id, plan, subId) => {
    adConversions.paid(id, plan);
    void notifyPaid(alertDeps, id, plan, subId);
  },
    onTrial: (id, plan, subId) => { void notifyPaid(alertDeps, id, plan, subId, true); },
    onCancel: (id, plan, endsAt, disconnected) => { void notifyCancelled(alertDeps, id, plan, endsAt, disconnected); },
    onCancelStuck: (id, plan, error) => { void notifyCancelStuck(alertDeps, id, plan, error); },
    onSwitch: (id, from, to) => { void notifySwitched(alertDeps, id, from, to); },
    onPastDue: (id, plan, inv) => { void notifyPastDue(alertDeps, id, plan, inv); },
    signingKey: deriveKey(cfg.encryptionKey, "billing-links") });
  // Every page and email that lists the plans reads this (plans.ts agency75On).
  setAgency75(billing.agency75Enabled);
  // Same key as unsubscribe links (a different message is signed). A note from its page is feedback like any other.
  const cancelSurvey = new CancelSurvey({ db, baseUrl: cfg.baseUrl, signingKey: lifecycleSigningKey(cfg.encryptionKey),
    submit: (email, message) => submitFeedback({ db, mailFetch: overrides.mailFetch, operator,
      mail: cfg.mail && { apiKey: cfg.mail.apiKey, from: cfg.mail.from, replyTo: cfg.mail.replyTo } }, email, "other", message, "cancellation email") });
  const disconnectSurvey = new DisconnectSurvey({ db, signingKey: lifecycleSigningKey(cfg.encryptionKey),
    submit: (email, message) => submitFeedback({ db, mailFetch: overrides.mailFetch, operator,
      mail: cfg.mail && { apiKey: cfg.mail.apiKey, from: cfg.mail.from, replyTo: cfg.mail.replyTo } }, email, "other", message, "disconnect page") });
  const lifecycle = new Lifecycle({
    db, baseUrl: cfg.baseUrl, mail: cfg.mail, fetch: overrides.mailFetch, internalEmails,
    signingKey: lifecycleSigningKey(cfg.encryptionKey),
    upgradeLink: (userId) => billing.link("upgrade", userId, "email"),
    agencyLink: (userId) => billing.link("agency", userId, "email"),
    agency75Link: (userId) => billing.link("agency75", userId, "email"),
    plusLink: (userId) => billing.link("plus", userId, "email"),
    plansLink: (userId) => billing.plansLink(userId, "email"),
    cancelLinks: (userId) => cancelSurvey.links(userId),
    billingLink: (userId) => billing.link("billing", userId),
  });
  // Same key as unsubscribe links (a different message is signed), so no new secret.
  const survey = new Survey({ db, baseUrl: cfg.baseUrl, signingKey: lifecycleSigningKey(cfg.encryptionKey) });
  const paySurvey = new PaySurvey({ db, baseUrl: cfg.baseUrl, signingKey: lifecycleSigningKey(cfg.encryptionKey),
    submit: (email, message) => submitFeedback({ db, mailFetch: overrides.mailFetch, operator,
      mail: cfg.mail && { apiKey: cfg.mail.apiKey, from: cfg.mail.from, replyTo: cfg.mail.replyTo } }, email, "other", message, "pay survey email") });
  const announcements = new Announcements({ db, lifecycle, internalEmails, canSend: !!cfg.mail, survey, paySurvey });
  const info = (title: string, body: string) => infoPage(cfg.baseUrl, title, body);

  const provider = new CamberstackProvider(db, {
    baseUrl: cfg.baseUrl, google: cfg.google, encryptionKey: cfg.encryptionKey, fetch: overrides.fetch, allowedEmails: cfg.allowedEmails,
  });
  const analytics = new Analytics({ matomoUrl: cfg.matomo?.url ?? "", siteId: cfg.matomo?.siteId ?? "",
    token: cfg.matomo?.token ?? "", site: cfg.baseUrl, fetch: overrides.analyticsFetch });
  const grants = new Grants({ db, baseUrl: cfg.baseUrl, google: cfg.google, encryptionKey: cfg.encryptionKey,
    signingKey: deriveKey(cfg.encryptionKey, "grant-links"), forgetToken: clearGoogleCache, fetch: overrides.fetch,
    track: (req, action, name) => analytics.event(req, action, name) });
  const deps: SessionDeps = {
    db, baseUrl: cfg.baseUrl, google: cfg.google, encryptionKey: cfg.encryptionKey,
    freeAccounts: cfg.freeAccounts, proAccounts: cfg.proAccounts, proEmails: cfg.proEmails,
    agencyAccounts: billing.agencyEnabled ? cfg.agencyAccounts : undefined,
    agency75Accounts: billing.agency75Enabled ? AGENCY75_ACCOUNTS : undefined, plusAvailable: billing.plusEnabled,
    billingLink: (kind, userId) => billing.link(kind, userId, "tool"), plansLink: (userId) => billing.plansLink(userId),
    refreshPlan: (userId) => billing.refreshPlan(userId), cancelPlan: (userId) => billing.cancelOnDisconnect(userId),
    grantLink: (kind, userId) => grants.link(kind, userId), ...overrides,
  };
  const accountDeps: SessionDeps = { ...deps, billingLink: overrides.billingLink ?? ((kind, userId) => billing.link(kind, userId, "account")) };
  const mcpUrl = new URL(`${cfg.baseUrl}/mcp`);
  const entryUrl = (e: Entry) => new URL(`${cfg.baseUrl}${ENTRIES[e].path}`);
  const logCall = db.prepare(`INSERT INTO tool_calls (at, user_id, client_id, tool, customer_id, ok, error, ms, bytes, query_shape, service, grant_offered, flags, reach_days, entry)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const markListingSignup = db.prepare("UPDATE users SET signup_entry = ? WHERE id = ? AND signup_entry IS NULL AND signup_client_id = ?");


  app.use((req, res, next) => {
    analytics.aiFetch(req, res);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    // Here, not a traefik middleware: changing a router's labels makes blue and green disagree mid-deploy,
    // and traefik drops a router defined two ways. No includeSubDomains: browsers remember it for a year.
    if (cfg.baseUrl.startsWith("https://")) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  // Before every public route: the admin host serves only the admin site.
  const admin = mountAdmin(app, {
    db, google: cfg.google, baseUrl: cfg.baseUrl, adminUrl: cfg.adminUrl, adminEmails: cfg.adminEmails,
    internalEmails, announcements, fetch: overrides.fetch,
  });

  // Gemini (Spark custom apps) registers asking for client_secret_post, takes the secret, then its
  // redirect page fails ("Cannot Complete Request") without ever calling /token. Registered as a public
  // client (PKCE only, no secret) it completes, as in ghchinoy/spark-agent-tools' field notes. Only
  // clients whose every redirect is Google's relay get this; everyone else keeps the SDK default.
  app.post("/register", express.json({ limit: "100kb" }), (req, _res, next) => {
    const uris = (req.body as { redirect_uris?: unknown })?.redirect_uris;
    if (Array.isArray(uris) && uris.length > 0
      && uris.every((u) => typeof u === "string" && GEMINI_REDIRECT.test(u))) {
      req.body.token_endpoint_auth_method = "none";
    }
    next();
  });

  // Issuer without the trailing slash the SDK always adds ("https://camberstack.io/"): for a bare origin
  // RFC 8414 derives the metadata URL from "https://camberstack.io", and Gemini abandoned the flow after
  // /register with the slashed form. Served ahead of the SDK router; every other field is the SDK's.
  const issuer = new URL(cfg.baseUrl).origin;
  const resourceMetadata = {
    resource: mcpUrl.href, authorization_servers: [issuer], scopes_supported: [MCP_SCOPE],
    resource_name: ENTRIES.ads.name, resource_documentation: `${cfg.baseUrl}/docs`,
  };
  app.get(["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"], (_q, r) => {
    r.set("Access-Control-Allow-Origin", "*").json(resourceMetadata);
  });
  for (const e of LISTING_ENTRIES) app.get(`/.well-known/oauth-protected-resource${ENTRIES[e].path}`, (_q, r) => {
    r.set("Access-Control-Allow-Origin", "*").json({ ...resourceMetadata, resource: entryUrl(e).href, resource_name: ENTRIES[e].name });
  });
  app.get("/.well-known/oauth-authorization-server", (_q, r) => {
    r.set("Access-Control-Allow-Origin", "*").json({
      issuer, service_documentation: `${cfg.baseUrl}/docs`,
      authorization_endpoint: `${issuer}/authorize`, response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint: `${issuer}/token`, token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
      grant_types_supported: ["authorization_code", "refresh_token"], scopes_supported: [MCP_SCOPE],
      revocation_endpoint: `${issuer}/revoke`, revocation_endpoint_auth_methods_supported: ["client_secret_post"],
      registration_endpoint: `${issuer}/register`,
    });
  });

  // OAuth: /.well-known/*, /authorize, /token, /register, /revoke
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: new URL(cfg.baseUrl),
    resourceServerUrl: mcpUrl,
    scopesSupported: [MCP_SCOPE],
    resourceName: ENTRIES.ads.name,
    serviceDocumentationUrl: new URL(`${cfg.baseUrl}/docs`),
  }));

  if (cfg.glamaClaim) {
    app.get("/.well-known/glama.json", (_q, r) => {
      r.json({ $schema: "https://glama.ai/mcp/schemas/connector.json", claim: cfg.glamaClaim });
    });
  }
  if (cfg.openaiAppsChallenge) {
    // ChatGPT's plugin portal wants the bare token as plain text, not JSON.
    app.get("/.well-known/openai-apps-challenge", (_q, r) => { r.type("text/plain").send(cfg.openaiAppsChallenge); });
  }
  // The GEO audit that used to live on this domain. Gone for good, so say so instead of a plain 404.
  for (const p of ["/geo-audit", "/aeo-audit", "/ai-visibility-audit", "/ai-visibility-checker", "/methodology", "/report/:id", "/fixpack/:id"]) {
    app.get(p, (_q, r) => { r.status(410).type("html").send(errorPage(cfg.baseUrl, "That page belonged to an earlier product and has been removed.")); });
  }

  const account = mountAccount(app, {
    db, google: cfg.google, baseUrl: cfg.baseUrl, fetch: overrides.fetch,
    // The account page's buttons come from the same plan() as the billing tool; label their clicks "account", not "tool".
    session: (userId, o) => UserSession.load(accountDeps, userId, o),
    adminUrl: cfg.adminUrl,
    whyDisconnect: (userId) => disconnectSurvey.form(userId),
    mail: cfg.mail, mailFetch: overrides.mailFetch,
  });
  disconnectSurvey.mount(app, info);
  const feedbackDeps = {
    db, google: cfg.google, baseUrl: cfg.baseUrl, fetch: overrides.fetch, mailFetch: overrides.mailFetch,
    mail: cfg.mail && { apiKey: cfg.mail.apiKey, from: cfg.mail.from, replyTo: cfg.mail.replyTo }, operator: cfg.feedbackTo ?? cfg.mail?.replyTo ?? "adam@camberstack.io",
  };
  const feedback = mountFeedback(app, feedbackDeps);

  // The consent page's answer (provider.authorize renders it). Same-origin form POST; the cookie the page set
  // is what proves this browser saw it, so a cross-site auto-submit or a forwarded link gets nowhere.
  app.post("/oauth/consent", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const id = typeof req.body?.id === "string" ? req.body.id : undefined;
    try {
      const to = provider.consent(id, req.body?.decision === "approve", id ? readCookie(req, consentCookie(id)) : undefined);
      res.redirect(303, to);
    } catch (e) {
      res.status(400).type("html").send(errorPage(cfg.baseUrl, (e as Error).message));
    }
  });

  app.get("/oauth/google/callback", async (req, res) => {
    // One registered redirect URI serves every Google flow. Web sign-ins (the admin site, /account) are told
    // apart by their state prefix and finish on their own path, where their session cookie is scoped.
    const site = [admin, account, feedback].find((s) => s?.owns(req.query.state));
    if (site) {
      res.redirect(302, `${site.callbackUrl}?${new URLSearchParams(req.query as Record<string, string>)}`);
      return;
    }
    const state = typeof req.query.state === "string" ? req.query.state : undefined;
    if (grants.owns(state)) {
      await grants.finish(req, res, info).catch((e: Error) => void res.status(400).type("html").send(errorPage(cfg.baseUrl, e.message)));
      return;
    }
    try {
      const done = await provider.completeGoogleCallback({
        code: typeof req.query.code === "string" ? req.query.code : undefined,
        state,
        error: typeof req.query.error === "string" ? req.query.error : undefined,
      }, state ? readCookie(req, consentCookie(state)) : undefined);
      res.append("Set-Cookie", `${consentCookie(state!)}=; Path=/oauth/; Max-Age=0; SameSite=Lax${cfg.baseUrl.startsWith("https://") ? "; Secure" : ""}`);
      if (done.userId) {
        recordLocale(db, done.userId, req.headers["accept-language"]);
        analytics.event(req, "connect");
        adConversions.record(req, res, done.userId, !!done.created);
      }
      res.redirect(302, done.to);
    } catch (e) {
      res.status(400).type("html").send(errorPage(cfg.baseUrl, (e as Error).message));
    }
  });

  // Each entry's 401 names its own metadata, so the app asks for a token for that URL (tokens.resource, users.signup_entry).
  const bearerFor = (e: Entry) => requireBearerAuth({
    verifier: provider,
    requiredScopes: [MCP_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(entryUrl(e)),
  });

  // ChatGPT's plugin guidelines bar upgrade prompts and checkout links, so its connections get none. Known by the
  // redirect_uri it registered (chatgpt.com/connector/oauth/…): its client_name is whatever the user typed.
  const clientInfo = db.prepare("SELECT info FROM clients WHERE client_id = ?");
  const isChatGpt = (clientId: string | null) => {
    const row = clientId ? clientInfo.get(clientId) as { info: string } | undefined : undefined;
    const uris = row ? (JSON.parse(row.info) as { redirect_uris?: string[] }).redirect_uris ?? [] : [];
    return uris.some((u) => { try { return new URL(u).hostname === "chatgpt.com"; } catch { return false; } });
  };


  const pagespeed = new PageSpeedClient(cfg.pagespeedApiKey, overrides.pagespeedFetch, db);
  // A fresh server per request, bound to the caller the bearer middleware verified.
  const serverFor = (auth: AuthInfo | undefined, entry: Entry = "ads") => {
    const userId = String(auth?.extra?.userId ?? "");
    const clientId = auth?.clientId ?? null;
    const chatgpt = isChatGpt(clientId);
    let session: UserSession | undefined;
    const email = (db.prepare("SELECT email FROM users WHERE id = ?").get(userId) as { email: string } | undefined)?.email.toLowerCase();
    // A user who signed up through the client now calling a listing's own URL came from that listing: ChatGPT sends no
    // `resource`, so provider.ts can't always tell at sign-in (it can once the client has made a call here).
    if (entry !== "ads" && userId && clientId) markListingSignup.run(entry, userId, clientId);
    return buildServer(() => (session ??= UserSession.load(deps, userId, { chatgpt })), (c) => {
      logCall.run(now(), userId, clientId, c.tool, c.customerId, c.ok ? 1 : 0, c.error, c.ms, c.bytes, c.queryShape ?? null, c.service ?? null, c.grantOffered ?? null, c.flags ?? null, c.reachDays ?? null, entry === "ads" ? null : entry);
    }, [], { chatgpt, pagespeed, entry,
      feedback: async (kind, message) => {
        if (!email) throw new Error("Feedback needs a connected account.");
        return { sent: await submitFeedback(feedbackDeps, email, kind, message, "sent from their AI app"), email };
      },
      stuck: (tool, error) => (!userId || !stuckNow(db, userId, tool, error) ? null
        : error.startsWith(UNSUPPORTED_PREFIX)
          ? "Tell the user Camberstack can't do this yet, and that they can ask for it: with their OK, send_feedback passes "
            + "their request to the maintainer, who reads every one."
          : "This is the same error a third time. If you can't get the user what they asked for, tell them they can report it "
            + "to Camberstack's maintainer: with their OK, send_feedback passes on what they were trying to get.") });
  };
  // 2026-07-28 traffic (server/discover, per-request _meta envelope). The SDK's own legacy leg would
  // answer 2025-era requests over SSE, so it is off and those keep the JSON-response wiring below.
  // The OAuth server (mcpAuthRouter, requireBearerAuth) stays on SDK 1.x: v2 ships no authorization server.
  const modernFor = (e: Entry) => toNodeHandler(createMcpHandler((ctx) => serverFor(ctx.authInfo as AuthInfo | undefined, e), {
    legacy: "reject",
    onerror: (err) => console.warn(`mcp error: ${err.message}`),
  }));

  // CORS for browser-based MCP clients (the OAuth endpoints already get it from mcpAuthRouter). Every
  // call still needs a bearer token, so any origin is fine; no cookies are involved.
  app.use(Object.values(ENTRIES).map((e) => e.path), (req, res, next) => {
    if (req.path !== "/") { next(); return; }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate");
    if (req.method !== "OPTIONS") { next(); return; }
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.status(204).end();
  });

  const noteToolList = db.prepare(`INSERT INTO client_tools (user_id, client_id, version, fetched_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, client_id) DO UPDATE SET version = excluded.version, fetched_at = excluded.fetched_at`);
  // Stamped before bearer + body parsing, so a slow request's log line splits auth/upload time (pre) from handling.
  const stampStart = (_req: express.Request, res: express.Response, next: express.NextFunction) => { res.locals.t0 = Date.now(); next(); };
  const mcpPost = (entry: Entry) => {
    const modern = modernFor(entry);
    return async (req: express.Request, res: express.Response) => {
      const t0 = res.locals.t0 as number;
      const tHandler = Date.now();
      let leg = "?";
      // Diagnostics for rejected, slow (>= SLOW_MCP_MS) or client-aborted requests: JSON-RPC method, tool
      // name, protocol header and timings, never arguments or data.
      const diagnose = (outcome: string) => {
        const ms = Date.now() - t0;
        if (outcome === "finish" && res.statusCode < 400 && ms < SLOW_MCP_MS) return;
        type Msg = { method?: string; params?: { name?: unknown } };
        const label = (b: Msg | undefined) => b?.method === "tools/call" && typeof b.params?.name === "string" ? `tools/call:${b.params.name}` : b?.method;
        const body = req.body as Msg | Msg[] | undefined;
        const method = Array.isArray(body) ? `batch[${body.map(label).join(",")}]` : label(body);
        const status = outcome === "finish" ? String(res.statusCode) : "aborted";
        console.warn(`mcp ${status} ms=${ms} pre=${tHandler - t0} leg=${leg} method=${method ?? "?"} protocol=${req.get("mcp-protocol-version") ?? "-"} accept=${req.get("accept") ?? "-"} ua=${req.get("user-agent") ?? "-"}`);
      };
      res.on("finish", () => {
        diagnose("finish");
        // A served tools/list is the tool set this app now holds (client_tools in db.ts).
        const msgs = [req.body].flat() as { method?: string }[];
        if (res.statusCode === 200 && msgs.some((m) => m?.method === "tools/list") && req.auth?.clientId) {
          noteToolList.run(String(req.auth.extra?.userId ?? ""), req.auth.clientId, SERVER_VERSION, now());
        }
      });
      // subscriptions/listen is a long-lived SSE stream the client holds open and hangs up on by design
      // (Claude at ~295s, then reconnects), so its "abort" is the normal end, not a failure.
      res.on("close", () => { if (!res.writableFinished && (req.body as { method?: string } | undefined)?.method !== "subscriptions/listen") diagnose("close"); });
      try {
        leg = (await isLegacyRequest(await toWebRequest(req, req.body), req.body)) ? "legacy" : "modern";
        if (leg === "modern") return await modern(req, res, req.body);
        // 2025-era: stateless, one JSON body per request, as before v2.
        const server = serverFor(req.auth, entry);
        const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { void transport.close(); void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (e) {
        reportError(e, "mcp");
        if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: (e as Error).message }, id: null });
      }
    };
  };
  const noSessions = (_req: express.Request, res: express.Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null });
  };
  for (const e of Object.keys(ENTRIES) as Entry[]) {
    app.post(ENTRIES[e].path, stampStart, bearerFor(e), express.json({ limit: "1mb" }), mcpPost(e));
    app.get(ENTRIES[e].path, noSessions);
    app.delete(ENTRIES[e].path, noSessions);
  }

  // Each page rendered once at boot (FREE_CHANGE_CAP is read then too).
  const tools = toolCatalog();
  recordReleases(db, tools.map((t) => t.name), SERVER_VERSION);
  const pages: Record<string, string> = {
    "/": homePage(cfg.baseUrl),
    "/google-ads-claude": claudeGuidePage(cfg.baseUrl),
    "/google-ads-chatgpt": chatgptGuidePage(cfg.baseUrl),
    "/pt/google-ads-chatgpt": chatgptGuidePagePt(cfg.baseUrl),
    "/es/google-ads-chatgpt": chatgptGuidePageEs(cfg.baseUrl),
    "/google-analytics-mcp": analyticsPage(cfg.baseUrl),
    "/google-merchant-center-mcp": merchantCenterPage(cfg.baseUrl),
    "/ads-mcp-servers": adsMcpServersPage(cfg.baseUrl),
    "/docs": docsPage(cfg.baseUrl),
    "/tools": toolsPage(cfg.baseUrl, tools),
    "/changelog": changelogPage(cfg.baseUrl, CHANGELOG),
    "/about": aboutPage(cfg.baseUrl),
    "/privacy": privacyPage(cfg.baseUrl),
    "/terms": termsPage(cfg.baseUrl),
    "/google-ads-gemini": geminiGuidePage(cfg.baseUrl),
    // Not in the sitemap: the homepage #pricing is the page for search; this one is what ChatGPT connections link to.
    "/plans": plansPage(cfg.baseUrl),
    "/llms.txt": llmsTxt(cfg.baseUrl, tools),
  };
  const page = (path: string) => (req: express.Request, res: express.Response) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    adConversions.captureClick(req, res);  // keeps an ad click id; makes the response private if it does
    res.type("html").send(pages[path]!);
  };
  for (const path of Object.keys(pages)) if (path !== "/llms.txt" && path !== "/plans") app.get(path, page(path));
  // Moved (Tag Manager 2026-12-28, Search Console 2026-12-30) to test whether Google indexes guides on a domain with no history (~/camberstack-com/README.md).
  for (const guide of ["/google-tag-manager-mcp", "/google-search-console-mcp"]) app.get(guide, (req, r) => {
    adConversions.captureClick(req, r);
    r.redirect(301, `https://camberstack.com${guide}/`);
  });
  for (const alias of ["/contact", "/contact-us", "/about-us"]) app.get(alias, (_q, r) => r.redirect(301, "/about"));
  // A personal link (session.ts plansPage) counts the view in the paywall funnel; the page is the same for everyone.
  app.get("/plans", (req, _res, next) => { const u = billing.verify("plans", req.query.t); if (u) billing.track(u, "plans_view", Billing.src(req.query.src)); next(); },
    page("/plans"));
  const indexed = Object.fromEntries(SITEMAP_PATHS.map((p) => [p, pages[p]!]));
  const { dates: lastmod, changed: changedPages } = pageDates(db, indexed, cfg.gitCommitDate);
  const inKey = indexNowKey(cfg.encryptionKey);
  app.get(`/${inKey}.txt`, (_q, r) => { r.type("text/plain").send(inKey); });
  app.get("/robots.txt", (_q, r) => { r.type("text/plain").send(cfg.noindex ? "User-agent: *\nDisallow: /\n" : robotsTxt(cfg.baseUrl)); });
  app.get("/llms.txt", (_q, r) => { r.type("text/plain").send(pages["/llms.txt"]!); });
  app.get("/sitemap.xml", (_q, r) => { r.type("application/xml").send(sitemapXml(cfg.baseUrl, lastmod)); });
  // Brand assets: the SVG is the source; the PNGs are rendered from it (brand/).
  const brand = (file: string, type: string) => (_q: express.Request, r: express.Response) => {
    r.setHeader("Cache-Control", "public, max-age=86400");
    r.type(type).sendFile(file, { root: BRAND_DIR });
  };
  app.get("/favicon.svg", brand("logo.svg", "image/svg+xml"));
  app.get("/favicon.png", brand("favicon-32.png", "image/png"));
  app.get("/favicon.ico", brand("favicon-32.png", "image/png"));
  app.get("/logo.png", brand("logo-wordmark-480.png", "image/png"));
  app.get("/adam-williams.webp", brand("adam-williams.webp", "image/webp"));
  // Self-hosted IBM Plex (OFL, brand/fonts/OFL.txt), so pages make no third-party font requests.
  app.get("/fonts/:file", (q, r, next) => {
    if (!/^[a-z0-9-]+\.woff2$/.test(q.params.file)) return next();
    brand(`fonts/${q.params.file}`, "font/woff2")(q, r);
  });
  // Setup-guide screenshots (brand/shots/): cropped, personal data painted out, WebP.
  app.get("/shots/:file", (q, r, next) => {
    if (!/^[a-z0-9-]+\.webp$/.test(q.params.file)) return next();
    brand(`shots/${q.params.file}`, "image/webp")(q, r);
  });
  billing.mount(app, info);
  grants.mount(app, info);
  lifecycle.mount(app, info);
  survey.mount(app, (lang, title, body) => surveyPage(cfg.baseUrl, lang, title, body));
  cancelSurvey.mount(app, (title, body) => surveyPage(cfg.baseUrl, "en", title, body));
  paySurvey.mount(app, (lang, title, body) => surveyPage(cfg.baseUrl, lang, title, body));

  // Page-view beacon (analytics.ts): only browsers that run JS are counted, which keeps bots out.
  const beaconJs = BEACON_JS + (cfg.ga4MeasurementId ? gtagJs(cfg.ga4MeasurementId) : "");
  app.get("/e.js", (_q, r) => { r.setHeader("Cache-Control", "public, max-age=86400"); r.type("application/javascript").send(beaconJs); });

  app.post("/e", express.urlencoded({ extended: false, limit: "2kb" }), (req, res) => {
    const b = parseBeacon(req.body ?? {});
    if (b) analytics.pageview(req, b);
    res.status(204).end();
  });
  // Blue/green drain hook: deploy.sh touches DRAIN_FILE in the outgoing color, traefik's healthcheck sees 503
  // and stops routing new requests to it, while requests already in flight still finish. Then it is stopped.
  app.get("/healthz", (_q, r) => {
    if (existsSync(DRAIN_FILE)) { r.status(503).json({ ok: false, draining: true, sha: cfg.gitSha }); return; }
    r.json({ ok: true, version: SERVER_VERSION, sha: cfg.gitSha });
  });

  app.use((_req, res) => { res.status(404).type("html").send(errorPage(cfg.baseUrl, "Page not found.")); });
  // A route that threw: report it, then let express answer as before. A 4xx error is the client's (body-parser's 400
  // for a body that isn't JSON: coda-agent-runtime POSTs "not-json" to /register every few hours, 2026-10-23 →), not a bug.
  app.use((e: unknown, _req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const status = (e as { status?: unknown })?.status;
    if (!(typeof status === "number" && status >= 400 && status < 500)) reportError(e, "http");
    next(e);
  });

  const errorAlerts = new ErrorAlerts({ db, internalEmails, mail: cfg.mail, adminUrl: cfg.adminUrl,
    to: cfg.alertTo ?? cfg.feedbackTo ?? cfg.mail?.replyTo ?? "adam@camberstack.io", fetch: overrides.mailFetch });
  const every = (ms: number, name: string, job: () => unknown) => {
    const run = async () => { try { await job(); } catch (e) { console.error(`${name}: ${(e as Error).message}`); reportError(e, name); } };
    setInterval(run, ms).unref();
    return run;
  };
  const startJobs = () => {
    every(10 * 60_000, "db sweep", () => sweep(db));
    void every(HOUR, "billing sweep", async () => { await billing.sweep(); checkTeams(db); })();  // also at boot: a restart mustn't delay a downgrade an hour
    every(RUN_EVERY, "lifecycle", () => lifecycle.run());  // upgrade emails go when a session ends, not on the hour
    every(HOUR, "announcements", () => announcements.resume());
    every(60_000, "transactional mail", () => lifecycle.transactional());
    every(15 * 60_000, "error alerts", () => errorAlerts.run());
    every(HOUR, "ad conversions", () => adConversions.flush());
    every(HOUR, "retention", () => retain({ db, encryptionKey: cfg.encryptionKey, internalEmails }));
    // Pages new or changed since the last boot. Production only: a dev or test origin isn't ours to submit.
    if (cfg.baseUrl.startsWith("https://") && !cfg.noindex) {
      pingIndexNow(cfg.baseUrl, inKey, changedPages, overrides.indexNowFetch)
        .then(() => changedPages.length && console.log(`IndexNow: submitted ${changedPages.join(" ")}`))
        .catch((e) => console.error(`IndexNow: ${(e as Error).message}`));
    }
  };
  return { app, billing, startJobs, grants, deps };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  teeToFile(process.env.LOG_FILE);
  const cfg = loadConfig();
  initErrorReporting(cfg.gitSha);
  const { app, startJobs } = createApp(cfg, openDb(cfg.dataDir));
  startJobs();
  app.listen(cfg.port, () => console.log(`camberstack-mcp ${SERVER_VERSION} on :${cfg.port} (${cfg.baseUrl})`));
}
