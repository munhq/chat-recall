/**
 * Express server for chat-recall UI backend.
 */

// MUST be first. An instrumentation only patches a module that is required AFTER
// it registers, so tracing comes before express, pg and everything they reach.
import './otel-start.js';
// Second: it registers the clients of Postgres and Redis, before a file below can open a store.
import './data/register.js';
import { closeEvents } from './data/clients.js';
import { captureError } from '@munhq/otel-kit/errors';
import { setupExpress } from '@munhq/data-kit/express';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { classifyStaticPath, cacheControlFor, robotsTagFor, parseMovedPages, contentEtag } from './util/static-routing.js';
import searchRouter from './routes/search.js';
import conversationsRouter from './routes/conversations.js';
import statusRouter from './routes/status.js';
import memoryRouter from './routes/memory.js';
import analyticsRouter from './routes/analytics.js';
import usageRouter from './routes/usage.js';
import settingsRouter from './routes/settings.js';
import editsRouter from './routes/edits.js';
import activityRouter from './routes/activity.js';
import tasksRouter from './routes/tasks.js';
import sharesRouter from './routes/shares.js';
import toolkitRouter from './routes/toolkit.js';
import secretsRouter from './routes/secrets.js';
import { tenantAuth, validateAuthConfig, authProviderName, isOperatorRequest } from './middleware/auth.js';
// Only the NAMES — the ids and secrets never leave the server.
import { enabledSocialProviders as socialProviderNames } from './auth/better-auth.js';
import { apiLimiter, syncLimiter, rl } from './middleware/rate-limit.js';
import { ingestBodyGuard } from './middleware/ingest-body-guard.js';
import { costMiddleware, startCostTelemetry } from './middleware/request-cost.js';
import { startLoopWatch } from './middleware/loop-watch.js';
import metricsRouter, { startBacklogRefresher, startDashboardRefresher, logMetricsExposureAtBoot } from './routes/metrics.js';
import adminRouter from './routes/admin.js';
import clientEventsRouter from './routes/client-events.js';
import vaultRouter from './routes/vault.js';
import accountRouter from './routes/account.js';
import { requireEntitlement, requireFeature, billingEnabled } from './util/billing.js';
import { licenceFeatures, ssoAllowed } from './util/entitlements.js';
import projectsRouter from './routes/projects.js';
import ledgersRouter from './routes/ledgers.js';
import contactRouter from './routes/contact.js';
import telemetryFunnelRouter from './routes/telemetry-funnel.js';
import kgRouter from './routes/kg.js';
import decisionsRouter from './routes/decisions.js';
import kvRouter from './routes/kv.js';
import liveSessionsRouter from './routes/live-sessions.js';
import diaryRouter from './routes/diary.js';
import syncIntentsRouter from './routes/sync-intents.js';
import filesRouter from './routes/files.js';
import subagentsRouter from './routes/subagents.js';
import codeRouter from './routes/code.js';
import recommendationsRouter from './routes/recommendations.js';
import auditRouter from './routes/audit.js';
import licenceRouter from './routes/licence.js';
import syncRouter from './routes/sync.js';
import teamsRouter from './routes/teams.js';
import teamArtifactsRouter from './routes/team-artifacts.js';
import securityConfigRouter from './routes/security-config.js';
import syncConfigRouter from './routes/sync-config.js';
import fleetHealthRouter from './routes/fleet-health.js';
import billingRouter from './routes/billing.js';
import installRouter from './routes/install.js';
import demoEventRouter from './routes/demo-event.js';
import { demoRedirect } from './routes/demo.js';
import { demoGuard } from './middleware/demo-guard.js';
import dataControlsRouter from './routes/data-controls.js';
import mcpRouter from './routes/mcp.js';
import { capabilities, isServerMode } from './util/mode.js';
import { advertisedLimits } from './middleware/rate-limit-config.js';
import { cliRelease } from './util/cli-release.js';
import { generateMissingSummariesAllTenants, serverSummaryConfig } from './services/summary-worker.js';
import { sweepSyntheticRetention, sweepUserRetention, sweepLapsedRetention, lapsedRetentionDays } from './services/retention.js';
import { startTrialReminders } from './services/trial-reminders.js';
import { embedMissingVectors, serverEmbedderConfigured } from './services/vector-backfill-worker.js';
import { createLogger, setLogContextProvider } from '@chat-recall/engine/core/logger.js';
import { closePgPools } from '@chat-recall/engine/core/store/pg-pool.js';
import { afterCommitIdle } from '@chat-recall/engine/core/store/after-commit.js';
import { DATA_RULES, job, withMigration } from './data/rules.js';
import { requestContext, attachTenantToContext, logContext } from './middleware/request-context.js';
import { httpObservability } from './middleware/http-observability.js';
import { loadProductKit } from './util/product-kit.js';
import { loadAuthKit } from './util/auth-kit.js';
import {
  summarySweepsTotal, summariesGeneratedTotal, summariesFailedTotal, summariesSkippedTotal,
  summaryConcurrency, vectorSweepsTotal, vectorsEmbeddedTotal,
} from './metrics/registry.js';

const app = express();
// Each request has a budget with the limits of data/rules.ts.
setupExpress(app, DATA_RULES);
const PORT = parseInt(process.env.PORT || '5000', 10);
const log = createLogger('server');

// Every log line emitted while handling a request gets { reqId, tenant }.
setLogContextProvider(logContext);

// Fail-closed on auth misconfiguration BEFORE we bind a port: an unrecognized
// AUTH_PROVIDER would silently disable auth (SEC-01), and AUTH_DEV_USER=1 in
// production is a login bypass (SEC-04). Crash now rather than serve open.
validateAuthConfig();

// Flipped on SIGTERM so /health starts failing readiness and k8s drains us.
let shuttingDown = false;
const shutdownAbort = new AbortController();
const workerTimers: ReturnType<typeof setTimeout>[] = [];
const activeWorkers = new Set<Promise<void>>();

// Behind an ingress/Traefik/Cloudflare the client IP is in X-Forwarded-For.
// Trust the first proxy hop so rate limiting keys on the real client, not the
// proxy's single IP. (No proxy in local dev → harmless.)
app.set('trust proxy', 1);

// Where the built client lives. Hoisted above the security middleware because
// the CSP hashes the inline <script> in index.html, so it has to read the very
// file we serve. Consumed again by the static handler further down.
const STATIC_DIR = resolve(process.env.STATIC_DIR || '../client/dist');

/**
 * SHA-256 hashes of every INLINE <script> in every shipped HTML document, in
 * the base64 form a CSP wants.
 *
 * Derived, never typed. Each document carries a pre-paint theme bootstrap that has
 * to run before first paint (a persisted light theme would otherwise flash dark
 * and revert), so it cannot move to an external file, and 'unsafe-inline' would
 * defeat the point of having a script-src at all. A hash pinned by hand would
 * silently stop matching the first time that script is edited by one character,
 * and the failure mode is invisible in dev (no CSP) and total in prod (the
 * theme bootstrap is blocked). Reading it at boot means the policy cannot drift
 * from what actually ships.
 */
function inlineScriptHashes(): string[] {
  const hashes = new Set<string>();

  // EVERY served HTML document, not just the SPA shell. Getting this wrong is
  // not theoretical: the first version read index.html only, and the static
  // marketing pages added later carry their own pre-paint theme bootstrap and a
  // theme toggle. Both were blocked in production, so the public pages were
  // stuck in dark mode with a button that did nothing — a silent failure,
  // because the documents still rendered perfectly.
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      // assets/ is hashed JS and CSS, never HTML; skipping it keeps boot cheap.
      if (entry.isDirectory() && entry.name !== 'assets' && entry.name !== 'fonts') walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.html')) files.push(full);
    }
  };
  walk(STATIC_DIR, 0);

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    // Inline only: a tag carrying src= loads an external file, which 'self' covers.
    for (const m of source.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
      // A JSON-LD block is data, not script. The browser never executes it, so
      // it needs no hash, and including one would be noise in the header.
      if (/type=["']application\/ld\+json["']/i.test(m[0])) continue;
      hashes.add(`'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
    }
  }
  return [...hashes];
}

// The Grafana Faro collector of the browser telemetry, from FARO_URL (the chart
// sets it with observability.faro). Unset, the client sends no telemetry and the
// policy allows no other origin. A value that is not a URL counts as unset.
function faroUrl(): string {
  const raw = (process.env.FARO_URL || '').trim();
  try { return raw ? new URL(raw).toString() : ''; } catch { return ''; }
}
function faroOrigin(): string[] {
  const url = faroUrl();
  return url ? [new URL(url).origin] : [];
}

/** The origin of the Turnstile widget (sign-in, sign-up and /contact), when its keys are set. */
function turnstileOrigin(): string[] {
  return process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY
    ? ['https://challenges.cloudflare.com'] : [];
}

// ── Security headers ─────────────────────────────────────────────────────────
//
// The browser session is an httpOnly cookie (it was a Bearer token in
// localStorage through the Keycloak era; 6c7f46e moved it). httpOnly means
// script cannot read the session, so XSS no longer hands over a portable
// credential — but it can still act as the user from this origin, so the
// policy below is what keeps foreign script off it in the first place. The
// assumption that has to hold is that no script the app did not ship ever runs
// on this origin. Today it does — there is no dangerouslySetInnerHTML, no rehype-raw
// and no .innerHTML anywhere in the client, so markdown from indexed sessions
// renders through React's escaping. But "we audited it once" is not a control.
// This is the layer that survives one mistake: with a real script-src, an
// injected script cannot execute and cannot exfiltrate the token.
//
// CSP_REPORT_ONLY=1 emits Content-Security-Policy-Report-Only instead, so a
// policy change can be watched in prod before it is allowed to break anything.
const cspReportOnly = process.env.CSP_REPORT_ONLY === '1';
app.use(helmet({
  contentSecurityPolicy: {
    reportOnly: cspReportOnly,
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      // No 'unsafe-inline' and no 'unsafe-eval'. The one inline script is hashed.
      scriptSrc: ["'self'", ...inlineScriptHashes(), ...turnstileOrigin()],
      // 'unsafe-inline' IS required here and is a deliberate, bounded call:
      // React writes style="" attributes on nearly every component and several
      // components ship a <style> block. Removing it means rewriting the whole
      // client's styling. Injected CSS cannot run code, so the risk it leaves is
      // defacement and data-exfil via selectors, not session theft.
      // Both are 'self' only, because the three brand webfonts are vendored into
      // public/fonts (client/scripts/sync-fonts.mjs). Before that they came from
      // fonts.googleapis.com, which meant a third party was allowed to serve CSS
      // to this origin — and CSS it serves can restyle any element on the page.
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", ...faroOrigin()],
      // Nothing here is meant to be framed. Blocks clickjacking outright.
      frameAncestors: ["'none'"],
      // The Turnstile widget is a frame, and it is the only one this origin shows.
      frameSrc: turnstileOrigin().length ? turnstileOrigin() : ["'none'"],
      objectSrc: ["'none'"],
      // Stops an injected <base> from re-pointing every relative URL.
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: [],
      // Without a report sink, CSP_REPORT_ONLY only writes to each visitor's
      // browser console — which is exactly the audience that cannot report it.
      // /api/csp-report below logs violations so report-only mode is actually
      // observable before a policy change is enforced.
      reportUri: ['/api/csp-report'],
    },
  },
  // 1 year, subdomains included. NOT preloaded: the preload list is effectively
  // permanent and is the operator's decision, not a default.
  strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true, preload: false },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  // Keeps the API's JSON from being sniffed into something executable.
  xContentTypeOptions: true,
  // Same intent as frame-ancestors, for browsers that predate CSP Level 2.
  xFrameOptions: { action: 'deny' },
  // Off: it would require COEP on every embedded resource for no gain here.
  crossOriginEmbedderPolicy: false,
}));

// Middleware
// The browser session is an httpOnly cookie, so the SPA sends every request
// with credentials. Two consequences, both load-bearing:
//
//  1. credentials:true is required or the browser discards the response.
//  2. The spec forbids pairing credentials with a wildcard origin, so the
//     allowlist has to be an explicit origin.
//
// On the unset case, measured against cors@2.8.6 rather than assumed: its
// middlewareWrapper treats a FALSY `origin` as "emit no CORS headers at all"
// and calls next(). So `undefined` and `false` behave identically — neither
// reflects. An earlier revision of this comment claimed the unset case
// reflected the request Origin and was therefore a live vulnerability; that is
// wrong for this version, and reflection would need `origin: true`, a function
// or an array, none of which was ever configured.
//
// `false` is still set explicitly below, for two reasons that are about the
// next reader rather than today's behaviour: it states the intent where
// `undefined` merely happened to be safe, and it fails closed if someone later
// changes the default. It is a no-op for real traffic — this server serves the
// SPA from its own origin, so the browser needs no CORS grant, and the CLI is
// not a browser.
const corsOrigin = process.env.CORS_ORIGIN || undefined;

const authEnabled = !!process.env.AUTH_PROVIDER && process.env.AUTH_PROVIDER !== 'none';
const isProd = process.env.NODE_ENV === 'production';
let corsOriginSetting: string | boolean | undefined = corsOrigin;
if (!corsOrigin && authEnabled && isProd) {
  corsOriginSetting = false; // no Access-Control-Allow-Origin → same-origin only
  log.warn(
    'CORS_ORIGIN is unset while auth is enabled: no CORS headers are sent, so '
    + 'cross-origin calls are refused. Same-origin traffic (the app this server '
    + 'serves) is unaffected. Set CORS_ORIGIN only if another origin must call this API.',
  );
}
app.use(cors({
  origin: corsOriginSetting, // string = allowlist; falsy = emit no CORS headers
  credentials: true,
}));
// Gzip/deflate compression. Skips already-compressed responses (images,
// pre-compressed assets) automatically. Threshold avoids the overhead on
// tiny payloads where the per-response framing exceeds the savings. Most
// of our /api/* responses are JSON in the 1KB-5MB range — exactly where
// compression pays off (typically 70-85% wire-size reduction).
app.use(compression({ threshold: 1024 }));
// Establish per-request correlation (reqId + tenant, echoed as x-request-id)
// BEFORE the body parsers so even a parse error is traceable to one log line.
app.use(requestContext);
// Structured access logging + Prometheus RED metrics (duration/count/in-flight),
// one line per response, labelled by route template. Skips /health + /metrics.
// It stands before the body parsers and their limits, so a refused body (413,
// 429) has a line, and a request whose body is still read counts as open.
app.use(httpObservability);
// The demo session's write guard. Mounted here, before the JSON parsers and
// before every route, because it must answer its own 403 and it must answer it
// before a body is read or a limiter is charged. It costs one cookie test per
// request for a visitor who is not the demo account.
app.use(demoGuard);
// /api/sync carries whole (redacted) conversation batches — it gets its own
// 32mb parser below; everything else keeps the tight 100kb bound.
const smallJson = express.json({ limit: '100kb' });
// /api/sync gets a big parser; /api/billing/webhook must stay RAW (Stripe's
// signature is over the exact bytes — a JSON re-serialize would break it), so
// the billing router owns express.raw for that one path and we skip the global
// JSON parser for it here.
app.use((req, res, next) => {
  // better-auth reads its own request body — a pre-consumed stream breaks it.
  if (req.path.startsWith('/api/auth/')) return next();
  if (req.path.startsWith('/api/sync')) return next();
  // /api/code/index carries a full collector run (findings + map + actions) —
  // bigger than 100kb on a large repo. Its reads/PATCHes stay tight.
  if (req.path === '/api/code/index') return next();
  if (req.path === '/api/billing/webhook') return next();
  return smallJson(req, res, next);
});
// Per-IP ceiling BEFORE the 32mb parser + the route's token lookup — the
// general apiLimiter skips /api/sync, so this is the only per-IP bound on the
// pre-auth work an anonymous flood can trigger here (SEC-02 + SEC-03).
app.use('/api/sync', syncLimiter);
// Memory bound BEFORE the body is buffered: a declared body above the cap gets
// 413 with no buffer allocated, and the (N+1)th concurrent body gets 429 +
// Retry-After. Without it the pod's memory was the size of one request (issue
// #16: one 32 MB append needed ~280 MiB on a 512 MiB pod). The 32mb parser limit
// below stays as the ceiling for a chunked body, which declares no length.
app.use('/api/sync', ingestBodyGuard());
app.use('/api/sync', express.json({ limit: '32mb' }));
app.use('/api/code/index', express.json({ limit: '16mb' }));

// Cost telemetry: establish a per-request cost context (wall + DB time/queries)
// for every /api request and record a sample on finish. This is the DATA the
// rate-limit policy is derived from (see middleware/request-cost.ts). Mounted
// before the limiters so it measures the true cost of served requests; the
// pool sampler is started once here.
app.use('/api', costMiddleware);
startCostTelemetry();
startLoopWatch();

// Rate limiting: generous per-IP ceiling on the API surface (skips /api/sync
// batches + the /api/capabilities probe — see middleware/rate-limit.ts).
// Credential-minting endpoints get a tighter limiter applied at their routes.
app.use('/api', apiLimiter);

// Prometheus metrics — top-level, before tenantAuth, so a cluster scraper hits
// it without a tenant context (optionally gated by METRICS_TOKEN). Mounted
// before the /api rate-limiter too.
app.use('/metrics', metricsRouter);

// Public install surface (/install.sh + /install/chat-recall.tgz) — the
// funnel's first touch happens before any credential exists, so it mounts
// top-level like /metrics: outside /api auth, limiters, and entitlements.
// The demo door: starts a session for the seeded account and redirects into the
// app. 404 when DEMO_EMAIL is unset, so a server without a demo says nothing.
// Beside /install for the same reason: it must work before any credential.
app.get('/demo', rl('sensitive'), demoRedirect);
app.use('/', installRouter);

// CSP violation sink, named by report-uri above. Unauthenticated by necessity
// (the browser sends it with no credentials) and it stores nothing: it only
// logs, so it cannot be used to write to the database. Browsers post
// application/csp-report, which the global express.json() does not accept.
app.post(
  '/api/csp-report',
  express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }),
  (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const report = (body['csp-report'] ?? body) as Record<string, unknown>;
    // Coerce and truncate. The route is unauthenticated by necessity, the
    // fields are attacker-chosen, and pino will serialise whatever arrives —
    // including a nested object. 512 chars is far more than a real URI needs
    // and stops this being a cheap way to write bulk text into the log stream.
    const field = (v: unknown): string => String(v ?? '').slice(0, 512);
    log.warn({
      blockedUri: field(report['blocked-uri'] ?? report.blockedURL),
      violatedDirective: field(report['violated-directive'] ?? report.effectiveDirective),
      documentUri: field(report['document-uri'] ?? report.documentURL),
    }, 'csp violation');
    res.status(204).end();
  },
);

// SSO is a LICENSED feature, and this is the only place it can be enforced.
//
// It was in the plan map and on the pricing page while nothing checked it: an
// unlicensed self-hoster could point AUTH_PROVIDER at their own Keycloak realm
// and get the feature for free. Every other paid feature has a route to guard;
// this one is a boot-time configuration choice, so the gate has to be here.
//
// Self-host only. billingEnabled() means a Stripe key is configured, i.e. the
// hosted service, where the operator's own choice of identity provider is not a
// customer entitlement. The free tier keeps better-auth and 'none' — nobody is
// locked out of their own server, they just cannot bring an external IdP.
if (!ssoAllowed(authProviderName(), { hosted: billingEnabled(), licensed: licenceFeatures().has('sso') })) {
  log.error(
    'AUTH_PROVIDER=keycloak requires an SSO licence. Set CHAT_RECALL_LICENSE or '
    + 'CHAT_RECALL_LICENSE_SERIAL, or use AUTH_PROVIDER=better-auth (included, no licence).',
  );
  process.exit(1);
}

// Embedded auth (AUTH_PROVIDER=better-auth): better-auth owns everything
// under /api/auth/* — sign-in/up/out, get-session, and the RFC 8628 device
// flow the CLI uses. Registered BEFORE tenantAuth (it IS the login) and
// excluded from the JSON parsers above (the handler reads its own body).
// Boot-time migrations create/upgrade the auth tables in the same Postgres —
// same fail-fast contract as ensurePgSchema() below.
// The fleet kit (growth, mail, the auth funnel) loads before the auth instance
// exists, because the funnel is a better-auth plugin and the plugin list is fixed
// when the instance is built.
await loadProductKit();

if (authProviderName() === 'better-auth') {
  // The fleet auth kits (@munhq/auth, @munhq/mcp-kit), or the server's own
  // settings on a build without them. Loaded before the instance is built.
  await loadAuthKit();
  const { authHandler, runAuthMigrations, wellKnownNodeHandler, LEGACY_MCP_PATHS } = await import('./auth/better-auth.js');
  const moved = await runAuthMigrations();
  if (moved.clients || moved.refreshTokens) {
    console.log(`[auth] moved the 1.6 MCP grants: ${moved.clients} clients, ${moved.refreshTokens} refresh tokens`);
  }

  // The 1.6 paths of the MCP authorization server. A connector learns the token
  // endpoint once, at connect time, and refreshes against it while it stays
  // connected, so `/api/auth/mcp/token` and its siblings keep answering, with
  // the 1.7 endpoint behind each. The query string stays as it is.
  app.use((req, _res, next) => {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    const to = LEGACY_MCP_PATHS[path];
    if (to) req.url = to + (q < 0 ? '' : req.url.slice(q));
    next();
  });

  app.all('/api/auth/{*splat}', authHandler());

  // OAuth discovery, at the ROOT and not under /api/auth.
  //
  // An MCP client is handed one URL — https://chatrecall.dev/mcp — and finds
  // everything else by spec-fixed well-known paths on that origin: the
  // protected-resource document (RFC 9728), the authorization-server document
  // (RFC 8414) and the OpenID configuration, each at its root path and at the
  // path with the issuer or the resource inserted. Each is served by
  // better-auth under /api/auth; the handler maps the root paths to it.
  //
  // Mounted here, before every /api gate below, because discovery MUST be
  // reachable unauthenticated: a client cannot authenticate until it has read
  // these.
  const wellKnown = wellKnownNodeHandler();
  app.get('/.well-known/oauth-protected-resource', wellKnown);
  app.get('/.well-known/oauth-protected-resource/mcp', wellKnown);
  app.get('/.well-known/oauth-authorization-server', wellKnown);
  app.get('/.well-known/oauth-authorization-server/api/auth', wellKnown);
  app.get('/.well-known/openid-configuration', wellKnown);
  app.get('/.well-known/openid-configuration/api/auth', wellKnown);

  // The remote MCP endpoint. Mounted HERE, inside the better-auth branch and
  // above every /api gate, for three reasons:
  //
  //   - it authenticates with an OAuth access token, not a tenant session, so
  //     tenantAuth would reject it before its own auth ever ran;
  //   - its own tools call back through /api and pass those gates properly on
  //     the way in, which is where entitlement and rate limits belong;
  //   - it needs the raw body, and the /api JSON parsers are scoped below.
  //
  // It exists only under better-auth: the OAuth authorization server IS that
  // plugin, so a Keycloak or no-auth deployment has nothing to authenticate a
  // remote client with and must not advertise an endpoint that cannot work.
  // apiLimiter is scoped to /api, and this mount is deliberately outside it —
  // so without naming it here the endpoint is unauthenticated, unthrottled and
  // backed by a database lookup on every request (the OAuth token check). That
  // is a token-brute-force and DoS surface, and the Origin check does not cover
  // it: a non-browser client sends no Origin and is allowed by design.
  app.use('/mcp', apiLimiter, express.json({ limit: '4mb' }), mcpRouter);

  log.info('better-auth mounted at /api/auth; OAuth discovery at /.well-known/*; remote MCP at /mcp');
}

// Open metadata: lets the client decide which views to render before auth.
// `authProvider` tells the CLI which login flow to run: 'better-auth' → the
// server's own device flow; 'keycloak' → the realm device flow at
// `oidcIssuer`; 'none' → tokenless/token login (no baked-in issuer anywhere).
// `socialProviders` lists only the providers whose id AND secret are both set,
// so the sign-in page renders a Google/GitHub button only when pressing it can
// actually work. Advertising a button for an unconfigured provider sends the
// user to an IdP error page they cannot act on.
// Self-host licence activation. PUBLIC and pre-auth by necessity: the caller is a
// self-hosted server with no account here, and the serial is the credential. Mounted
// beside /api/capabilities, before tenantAuth.
// Enterprise/reseller enquiries. PUBLIC and pre-auth for the same reason as
// /api/licence: the sender has no account here yet. Rate limited as 'sensitive'
// because it is anonymous and it sends mail.
app.use('/api/contact', rl('sensitive'), contactRouter);
// The setup steps of `init`, before any login: public, rate limited, counts only.
app.use('/api/telemetry/funnel', rl('sensitive'), telemetryFunnelRouter);
// The one counter of the demo bar. Public and pre-auth: the demo visitor has a
// session, but the click is measured before any tenant is resolved.
app.use('/api/demo/event', rl('sensitive'), demoEventRouter);
app.use('/api/licence', licenceRouter);
app.get('/api/capabilities', (_req, res) => res.json({ ...capabilities(), cli: cliRelease(), authProvider: authProviderName(), oidcIssuer: process.env.OIDC_ISSUER || null, socialProviders: socialProviderNames(), limits: advertisedLimits(), faroUrl: faroUrl() || null }));

// Self-authenticating surfaces, mounted BEFORE tenantAuth:
//   /api/sync       — agent (device) token; resolves + scopes its own tenant.
//   /api (teams)    — /me, /teams*, /tenants* verify the Keycloak user or the
//                     admin key directly; they map identity → tenant, so they
//                     run before any tenant exists for the request.
app.use('/api/sync', syncRouter);
app.use('/api/team', teamArtifactsRouter);  // toolkit library (team-client.ts contract)
app.use('/api', teamsRouter);
// Billing is self-authenticating: /checkout verifies the Keycloak user
// (requireUser) and the webhook verifies a Stripe signature — both map to a
// tenant themselves, so this mounts BEFORE tenantAuth like teams.
app.use('/api/billing', billingRouter);

// Admin surface (P1-10): cross-tenant operator metrics. Self-authenticating via
// the Keycloak `chat-recall-admin` realm role (or the ADMIN_KEY header on
// self-host), so it mounts BEFORE tenantAuth — it must not run inside one
// tenant's RLS context.
app.use('/api/admin', adminRouter);

// Tenant auth: resolves req.tenant and makes it ambient for the request (see
// middleware/auth.ts). Scoped to /api so /health + the static client stay open.
// Provider is 'none' by default (self-host single-tenant, tenant='default').
app.use('/api', tenantAuth);

// Now that tenantAuth resolved req.tenant/req.userId, attach them to the
// request's log context so every subsequent line is tenant-attributed.
app.use('/api', attachTenantToContext);

// Tenant-scoped security configuration read by the sync collector.
// Mounted after tenantAuth so req.tenant is already resolved.
app.use('/api/teams/security-config', securityConfigRouter);
app.use('/api/sync-config', syncConfigRouter);
app.use('/api/client-events', clientEventsRouter);
// Per-device idempotency ledgers (team installs, vault uploads). Mounted after
// tenantAuth so req.tenant and the device identity are both resolved.
app.use('/api/ledgers', ledgersRouter);

// Vault key parameters (salt + keyId fingerprint). Ungated like /api/account:
// a device must be able to fetch these to set the vault up at all, and they are
// not the paid surface — no key material or blob content lives here.
app.use('/api/vault', vaultRouter);

// Account configuration (secret-alert webhook). Ungated so a lapsed/un-subscribed
// user can still reach their account to (re)subscribe and configure alerts.
app.use('/api/account', accountRouter);

// Entitlement gate (util/billing.ts): 402 when the tenant isn't active|trialing.
// NO-OP until billing is enabled (STRIPE_SECRET_KEY set) and on self-host, so it
// is safe to ship before Stripe go-live. Applied to the VALUE surfaces only —
// /api/status, /api/account, /api/billing, /api/teams stay reachable so a user
// can see state, subscribe, and configure without already being paid.
const paid = requireEntitlement;
// Collaboration gate. Distinct from `paid` because isEntitled() answers "may this
// tenant use the paid surface at all", not "which tier did they buy".
//
// This was requireTeamFeature, which opened with `if (billingEnabled()) return
// next()` on the reasoning that the subscription governs — but the only thing
// mounted beside it is `paid`, which any TRIALING or SOLO tenant passes. So these
// three mounts were guarded by "has a subscription" and never looked at the plan.
// requireFeature asks the one resolver instead (plan on cloud, licence on
// self-host), so the two editions cannot drift apart again.
const team = requireFeature('team');
// The rest of the paid packaging. Each is the feature name from
// util/entitlements.ts, resolved per tenant from the plan on cloud and the licence
// on self-host — so what a tier includes is edited in ONE map, not at these mounts.
//
// Always-free surfaces carry no gate at all and must not gain one: memory (search,
// conversations, memory, projects, edits) and the secret-scan VERDICT. Monitoring
// the scan — rules, dismissals, alerting, history — is 'alerts', which is why
// /api/secrets is gated while the finding counts a user sees are not.
const findings = requireFeature('findings');
const alerts = requireFeature('alerts');
const toolkit = requireFeature('toolkit');
const insights = requireFeature('insights');
// The task board for your OWN work. Separate from 'team' because it needs no
// second person: it was mounted behind the collaboration gate, so a paying Solo
// customer was refused a board they had every reason to expect. Assignment to
// someone else is still 'team', enforced inside the router.
const tasks = requireFeature('tasks');

// Routes. Per-tenant class limiters (token bucket + concurrency) sit after the
// per-IP apiLimiter and tenantAuth: 'read-heavy' for FTS/vector/analytics and
// per-session compute; 'read-light' for cheap reads; 'write-light' for the
// recall write surfaces. Report-only until RATE_LIMIT_ENFORCE=1.
app.use('/api/search', paid, rl('read-heavy'), searchRouter);
app.use('/api/conversations', paid, rl('read-heavy'), conversationsRouter);
app.use('/api/status', rl('read-light'), statusRouter);
// Fleet health — the one place that answers "is it working on my machines?".
// Mounted after tenantAuth like the other tenant-scoped reads.
app.use('/api/health', rl('read-light'), fleetHealthRouter);
app.use('/api/memory', paid, rl('read-heavy'), memoryRouter);
app.use('/api/analytics', paid, insights, rl('read-heavy'), analyticsRouter);
app.use('/api/usage', paid, insights, rl('read-heavy'), usageRouter);
// Team activity view (per-member × per-project). RLS-scoped to the requesting
// member's visibility, so it only ever shows own + team-shared work.
app.use('/api/activity', paid, team, rl('read-heavy'), activityRouter);
// Collaborative team tasks (server-authoritative board). Team-visible within
// the tenant; write-light covers the POST/PATCH.
app.use('/api/tasks', paid, tasks, rl('write-light'), tasksRouter);
// Per-project sharing, data-plane (device-token capable, for the CLI).
app.use('/api/shares', paid, team, rl('write-light'), sharesRouter);
// NOT alerts-gated at the mount. The scan VERDICT is free — counts, the finding
// list, which sessions carry them — because that is the one surface that pays out
// before any memory has accumulated, and it runs locally at no cost to us. The
// MONITORING half is gated inside the router: rules, dismissals, re-scans, trend
// history and task export. Gating the whole mount would have meant the free tier
// could not see its own findings in the dashboard at all, which is stricter than
// what was agreed.
app.use('/api/secrets', paid, rl('read-light'), secretsRouter);

// Store-backed in both modes: the edits timeline reads synced compute_cache
// diff rows, the projects tree reads memory_metadata project_ids.
app.use('/api/edits', paid, rl('read-heavy'), editsRouter);
// The user's own export and delete controls. DELIBERATELY UNGATED — do not add
// `paid` here. Taking your history with you must never require paying again, and
// erasing it must not either: a lapsed account that cannot delete its own data is
// a consumer-rights problem, not a monetisation lever. It used to sit behind
// `paid`, which passed the export GET and refused both delete POSTs — exactly
// backwards, and invisible while requireEntitlement let every read through.
app.use('/api/data', rl('write-light'), dataControlsRouter);
app.use('/api/projects', paid, rl('read-light'), projectsRouter);

// Recall surfaces for the thin-collector MCP: knowledge graph + key-value.
// Tenant-scoped via the same tenantAuth above; readable/writable over HTTP so
// the MCP server needs no local store.
app.use('/api/kg', paid, rl('write-light'), kgRouter);
// The decision register. Reads the same kg_triples as /api/kg, but returns
// the cascade already resolved — the dashboard and the MCP tool must not
// each re-implement project > account > user and disagree about it.
app.use('/api/decisions', paid, rl('write-light'), decisionsRouter);
app.use('/api/kv', paid, rl('write-light'), kvRouter);
app.use('/api/diary', paid, rl('write-light'), diaryRouter);
// Running sessions and the messages between them. The message hook posts here
// on every prompt, throttled tool call and turn end of a session.
app.use('/api/live-sessions', paid, rl('write-light'), liveSessionsRouter);
// Cross-tool sync intent queue (Model B). MUST be available in BOTH local and
// server mode: the SaaS UI enqueues intents here and the user's local CLI agent
// (which has the actual filesystem) drains + executes them. Unlike /api/toolkit
// (local-only, writes files), this only touches the DB queue.
app.use('/api/sync-intents', paid, rl('write-light'), syncIntentsRouter);
app.use('/api/files', paid, rl('read-light'), filesRouter);
app.use('/api/subagents', paid, rl('read-light'), subagentsRouter);

// Code intelligence (codeindex merge). Store-backed in BOTH modes: the local
// CLI `code index` POSTs collector output to /index; the dashboard reads it
// back. read-light for the GETs; the POST/PATCH are light DB writes. The
// collector runs on the user's machine, never here.
app.use('/api/code', paid, findings, rl('read-light'), codeRouter);
// Account-level recommendations (security + behaviour) — the actionable
// approach applied to chat-recall's own data.
// The recommendation engine reasons over the code findings, so it belongs with
// them rather than behind a gate of its own.
app.use('/api/recommendations', paid, findings, rl('read-light'), recommendationsRouter);

// Toolkit READS (status/browse/item/matrix) come from the synced store, so the
// router is available in BOTH modes — the Toolkit tab must render on the hosted
// SaaS and on a self-host Docker server (neither can see the user's local fs).
// The fs-mutating routes inside (promote/sync-all/delete) self-guard with
// requireLocalMode; cross-tool copy on a remote server goes via the local CLI
// agent draining /api/sync-intents.
app.use('/api/toolkit', paid, toolkit, rl('read-light'), toolkitRouter);
// Audit log export. The router gates itself on 'audit' for every route, since the
// whole surface IS the licensed feature — 'audit' was on the pricing page with
// nothing behind it until this existed.
app.use('/api/audit', paid, rl('read-light'), auditRouter);

// Settings editing genuinely mutates the local fs, so it stays local-only.
// (Projects config PUT is guarded inside the projects router.)
if (!isServerMode()) {
  app.use('/api/settings', settingsRouter);
}

// Health check. During graceful shutdown it returns 503 so the readiness probe
// pulls this pod out of the Service endpoints before we stop accepting — the
// other half of zero-downtime rolling (the rest is the preStop drain + SIGTERM
// handler below).
// build identifies the running image ("did the deploy actually roll?"). The
// Dockerfile stamps git sha or build time into BUILD_STAMP_FILE; 'dev' outside
// an image. Read once — it can't change while the process lives.
const BUILD_STAMP = process.env.BUILD_STAMP || (() => {
  try { return readFileSync(process.env.BUILD_STAMP_FILE || '/app/.build-stamp', 'utf-8').trim() || 'dev'; }
  catch { return 'dev'; }
})();

app.get('/health', (req, res) => {
  if (shuttingDown) return res.status(503).json({ status: 'shutting_down' });
  // The build stamp is OPERATOR data — /health is public, and advertising
  // image versions/deploy cadence to the internet is a free recon gift. Only
  // reveal it to requests that prove they're the operator: the admin key on a
  // self-host box, or a signed-in user with the operator role on the hosted
  // service, where ADMIN_KEY is never set and the key header decides nothing.
  // A failure to resolve the operator must not take the process down with an
  // unhandled rejection: fall back to the public answer.
  void isOperatorRequest(req)
    .catch(() => false)
    .then((isOperator) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString(), ...(isOperator ? { build: BUILD_STAMP } : {}) });
    });
});

// Serve the built React client from the same origin in production / Docker.
// Tries STATIC_DIR first (set in the Dockerfile), then falls back to the
// repo-relative path used during development.
if (existsSync(STATIC_DIR)) {
  const SPA_SHELL = resolve(STATIC_DIR, 'index.html');
  const LANDING = resolve(STATIC_DIR, 'landing.html');
  const hasLanding = existsSync(LANDING);

  // Two handlers answer 404 — the catch-all below, and /404.html itself, which
  // must not serve the not-found page with a 200. One page, one fallback,
  // declared once here because both are registered around express.static.
  const NOT_FOUND = resolve(STATIC_DIR, '404.html');
  const hasNotFound = existsSync(NOT_FOUND);
  const NOT_FOUND_FALLBACK =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="robots" content="noindex,follow"><title>Page not found</title></head>'
    + '<body><h1>That page does not exist.</h1><p><a href="/">Home</a></p></body></html>';

  /**
   * Does this request carry a live-looking session cookie?
   *
   * Presence only — this decides which HTML to hand back, never what anyone is
   * allowed to read. A forged cookie gets the app shell, whose every API call
   * then fails auth exactly as it should. Matching both the plain and
   * __Secure- prefixed names because better-auth adds the prefix only when the
   * deployment is https, so local dev and production differ.
   */
  const looksSignedIn = (req: express.Request): boolean =>
    /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/.test(req.headers.cookie || '');

  /**
   * '/' is the one path that serves two different documents.
   *
   * Registered BEFORE express.static, because static's own index resolution
   * would otherwise answer '/' with index.html (the SPA shell) and this would
   * never run.
   *
   *   no session  → landing.html, the static marketing page. This is what every
   *                 crawler gets, and it is the entire reason the page is not a
   *                 React component any more: a client-rendered SPA serves
   *                 `<div id="root"></div>` to anything that does not execute
   *                 JavaScript, which includes most AI crawlers.
   *   session     → the app shell, so returning users are not bounced through a
   *                 marketing page to reach their own data.
   *   any query   → the app shell. ?view=connect is the installer's token page
   *                 and ?view=account is where Stripe returns; both are app
   *                 routes that happen to live on '/'.
   *
   * Cache-Control is no-store rather than something edge-cacheable, and that is
   * a deliberate cost. The response varies on a cookie, and Cloudflare ignores
   * Vary: Cookie below Enterprise, so an edge-cached '/' would eventually serve
   * one user's document to the other kind of visitor. The page is a single
   * ~15KB file with inline CSS and no JavaScript, so serving it from origin is
   * cheap; serving the wrong one is not.
   */
  // Query params that mean "this is an app route", NOT merely "there is a query
  // string". `Object.keys(req.query).length > 0` was too broad: a marketing link
  // carrying ?utm_source= / ?ref= / ?gclid= handed the SPA shell to a logged-out
  // visitor, and since the shell's signed-out branch is now the sign-in form
  // (main.tsx), every campaign link to the bare domain opened a login box
  // instead of the landing page.
  const APP_QUERY_KEYS = new Set(['view', 'device', 'session', 'project', 'tool', 'user_code']);

  app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie');
    const wantsApp = looksSignedIn(req)
      || Object.keys(req.query).some((k) => APP_QUERY_KEYS.has(k));
    res.sendFile(wantsApp || !hasLanding ? SPA_SHELL : LANDING);
  });

  // Which files may be cached, and for how long, is decided by cacheControlFor
  // in util/static-routing.ts — pure, and unit-tested, because the rule it
  // replaces was three lines of endsWith() that quietly applied the SPA shell's
  // no-store to every marketing page as well.
  /**
   * Dotfile paths, which the mount below refuses to serve.
   *
   * serve-static defaults `dotfiles` to 'ignore', so every path with a
   * dot-prefixed segment answers 404 through the general mount no matter what
   * is on disk. That is a sane default and worth keeping: it is what stops a
   * stray .env or .git in dist/ from being readable. But it also silently
   * swallows /.well-known, which is where third parties are told by spec to
   * look for verification tokens.
   *
   * Mounting the directory explicitly keeps the default everywhere else: the
   * mount path is stripped before serve-static sees it, so only files INSIDE
   * dist/.well-known are reachable and the rest of dist/ keeps ignoring
   * dotfiles.
   *
   * AFTER the two OAuth discovery routes above deliberately — those are
   * generated per request from the live config and must win over any file that
   * ever lands on disk under the same name.
   *
   * no-store because the file's whole job is to be re-read on demand: the
   * OpenAI challenge token is rotated by the platform, and a token cached at
   * the edge outlives the one the form is currently checking for. It is a few
   * dozen bytes fetched a handful of times.
   *
   * The marketing build writes dist/.well-known/openai-apps-challenge when
   * OPENAI_APPS_CHALLENGE is set (chat-recall-site). Absent that file this
   * mount serves nothing and falls through, which is why it is safe to leave
   * mounted in every deployment.
   */
  app.use('/.well-known', express.static(resolve(STATIC_DIR, '.well-known'), {
    dotfiles: 'ignore',
    index: false,
    setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store'); },
  }));

  /**
   * The two built files that must not be reachable at their own file name.
   *
   * express.static is mounted at the root, so every file in dist/ has a URL —
   * including the two that are only ever meant to be served BY something else.
   * Measured on production before this handler existed:
   *
   *   GET /landing.html  -> 200, a byte-identical second address for '/'
   *   GET /404.html      -> 200, publicly cacheable, on a URL named 404
   *
   * The landing page's canonical points at '/', so the duplicate consolidates,
   * and that holds only for as long as the canonical stays correct. The 404
   * page carries `noindex,follow`, so what is left there is the status code,
   * which is the half a crawler acts on.
   *
   * Registered BEFORE express.static, whose own file lookup answers both.
   */
  app.get('/landing.html', (_req, res) => {
    res.redirect(301, '/');
  });

  /**
   * The marketing pages that moved, from moved-pages.json of the site build.
   * Each old path answers a 301 to its new path. A file that does not parse
   * stops the boot (parseMovedPages throws). Registered BEFORE express.static,
   * so a stale file at the old path cannot answer instead.
   */
  const MOVED_PAGES = resolve(STATIC_DIR, 'moved-pages.json');
  if (existsSync(MOVED_PAGES)) {
    // `/old`, `/old/` and `/OLD` are one page, as they are for a route of Express.
    const pageKey = (path: string): string => path.toLowerCase().replace(/\/$/, '');
    const moved = new Map(parseMovedPages(readFileSync(MOVED_PAGES, 'utf8')).map(([from, to]) => [pageKey(from), to]));
    app.use((req, res, next) => {
      const to = req.method === 'GET' || req.method === 'HEAD' ? moved.get(pageKey(req.path)) : undefined;
      if (to === undefined) next();
      else res.redirect(301, to);
    });
  }

  app.get('/404.html', (_req, res) => {
    res.status(404);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (hasNotFound) { res.sendFile(NOT_FOUND); return; }
    res.type('html').send(NOT_FOUND_FALLBACK);
  });

  /**
   * The documentation site, which the site repository builds with
   * @munhq/docs-kit into dist/docs. Docusaurus links a page as /docs/<page> and
   * writes <page>.html, so this mount adds the extension. The root mount below
   * adds none: there it would give every file of dist/ a second address.
   * redirect is off, so /docs serves docs/index.html with no slash appended.
   */
  // The ETags of the built files, by path. See contentEtag.
  const STATIC_ETAGS = new Map<string, string>();
  const docsStatic = express.static(resolve(STATIC_DIR, 'docs'), {
    extensions: ['html'],
    redirect: false,
    lastModified: false,
    etag: false,
    setHeaders: (res, filePath) => {
      res.setHeader('ETag', contentEtag(filePath, STATIC_ETAGS));
      const value = cacheControlFor(relative(STATIC_DIR, filePath));
      if (value) res.setHeader('Cache-Control', value);
    },
  });
  app.use('/docs', docsStatic);
  // serve-static hands a bare mount path to the next handler, and the root
  // mount then appended a slash (301 to /docs/), while the docs name /docs as
  // their canonical address. The home of the docs answers at /docs itself.
  const docsHome = (_req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const file = resolve(STATIC_DIR, 'docs', 'index.html');
    if (!existsSync(file)) { next(); return; }
    res.setHeader('ETag', contentEtag(file, STATIC_ETAGS));
    res.sendFile(file, { lastModified: false, etag: false }, (err) => { if (err) next(); });
  };
  app.get('/docs', docsHome);

  app.use(express.static(STATIC_DIR, {
    lastModified: false,
    etag: false,
    setHeaders: (res, filePath) => {
      res.setHeader('ETag', contentEtag(filePath, STATIC_ETAGS));
      const rel = relative(STATIC_DIR, filePath);
      const value = cacheControlFor(rel);
      if (value) res.setHeader('Cache-Control', value);
      // The SPA shell at its own file name. See robotsTagFor: the header the
      // catch-all sets on /app never reached /index.html, and robots.txt did
      // not name it either, so the one indexable copy of the shell was the one
      // nobody had thought about.
      const robots = robotsTagFor(rel);
      if (robots) res.setHeader('X-Robots-Tag', robots);
    },
  }));

  /**
   * The app shell for real app paths, a real 404 for everything else.
   *
   * WHY THIS IS NOT A BLANKET FALLBACK ANY MORE: it used to return the SPA shell
   * with status 200 for every unmatched path. So `/definitely-not-a-page`,
   * `/settings`, every typo and every retired link answered 200 with an
   * indexable document that canonicalised to `/app`. Google calls that a soft
   * 404 and it costs real indexing: dead URLs enter the crawl set, crawl budget
   * goes on addresses that do not exist, and the canonical points at a path
   * robots.txt disallows. A styled `404.html` was already being built and
   * shipped — carrying `noindex,follow` and deliberately no canonical — and this
   * handler was the reason nothing ever served it.
   *
   * The allowlist is exhaustive, not a guess: the client has no path router at
   * all (`services/url-state.ts` keeps navigational state in QUERY params on the
   * current path), so `/`, `/app` and `/device` are the only paths the app owns.
   * `/app/install/*` is served by its own router well before this one.
   *
   * The allowlist itself lives in util/static-routing.ts, because server.ts
   * starts listening on import and so cannot be unit-tested.
   */
  app.get(/^\/(?!api|health).*/, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    if (classifyStaticPath(req.path) === 'app-shell') {
      // The authenticated product has nothing to index, and this header is the
      // one thing that says so. robots.txt used to disallow /app as well: a
      // crawler that obeys a Disallow never fetches the page, so it never reads
      // this header, and Google stays free to list the bare URL it was never
      // allowed to look at. The Disallow is gone, so the crawl happens and the
      // header is read.
      res.setHeader('X-Robots-Tag', 'noindex');
      res.sendFile(SPA_SHELL);
      return;
    }

    res.status(404);
    res.setHeader('X-Robots-Tag', 'noindex');
    if (hasNotFound) {
      res.sendFile(NOT_FOUND);
      return;
    }
    // No 404.html in this build. Still answer 404 — the status code is the part
    // that matters to a crawler, and a wrong 200 is worse than a plain page.
    res.type('html').send(NOT_FOUND_FALLBACK);
  });
  log.info({ staticDir: STATIC_DIR, landing: hasLanding }, 'serving client');
}

// Error handler. captureError of @munhq/otel-kit marks the active span of the
// request as failed with the exception (Tempo), and writes the error through this
// pino logger, so the reqId and tenant of the request log context stay on the line.
const errorLog = {
  debug: (msg: string, fields?: Record<string, unknown>) => log.debug(fields ?? {}, msg),
  info: (msg: string, fields?: Record<string, unknown>) => log.info(fields ?? {}, msg),
  warn: (msg: string, fields?: Record<string, unknown>) => log.warn(fields ?? {}, msg),
  error: (msg: string, fields?: Record<string, unknown>) => log.error(fields ?? {}, msg),
  child() { return errorLog; },
};
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  captureError(err, { method: req.method, route: req.route?.path ?? req.path }, errorLog);
  res.status(500).json({
    error: 'Internal server error',
    message: err.message,
  });
});

// Validate the storage backend BEFORE serving: resolveBackend() is fail-closed
// (unset/unknown CHAT_RECALL_STORAGE throws), and we want that throw here at
// boot — one clear crash with a clear message — not on the first request that
// happens to touch the store. A server deployment must be postgres.
{
  const { resolveBackend } = await import('@chat-recall/engine/core/store/index.js');
  const backend = resolveBackend();
  if (isServerMode() && backend !== 'postgres') {
    throw new Error(
      `CHAT_RECALL_STORAGE=${backend} is not valid in server mode — a server deployment must use postgres. ` +
        'The sqlite backend exists for unit tests only.',
    );
  }
  log.info({ backend }, 'storage backend resolved');
}

// Schema bootstrap is now an EXPLICIT, primary-only step (decoupled from
// opening a pool — see pg-pool.ts). Run it once here, before we serve, so a
// misconfigured/unreachable primary fails fast at boot instead of erroring on
// the first request.
if (isServerMode()) {
  const { ensurePgSchema } = await import('@chat-recall/engine/core/store/pg-pool.js');
  await withMigration(() => ensurePgSchema());
  log.info('schema ensured on primary');
}

// Start server - bind to localhost by default, 0.0.0.0 for Docker/network access
const HOST = process.env.HOST || '127.0.0.1';
const httpServer = app.listen(PORT, HOST, () => {
  const caps = capabilities();
  log.info({ host: HOST, port: PORT, mode: caps.mode, edition: caps.edition }, 'server listening');

  // Tier role (see D-split): 'api' serves HTTP only and runs NO background sweeps
  // (so the API tier autoscales on real web traffic, never on worker CPU bursts);
  // 'worker' runs the summary + vector sweeps; 'all' (default = self-host) does
  // both. The HTTP server always starts (health/metrics probes) regardless.
  const role = process.env.CHAT_RECALL_ROLE || 'all';
  const runWorkers = role !== 'api';
  log.info({ role, backgroundWorkers: runWorkers }, 'tier role');

  // Backlog refresher: keep /metrics/backlog instant (background-computed) so the
  // KEDA scalers (OVMS summaries + Ollama embeddings) never time out reading it.
  // Runs on every tier that serves HTTP (the API service is what KEDA scrapes).
  // #9: capacity/fleet dashboard COUNTs also run on a background timer so
  // Prometheus scrapes never execute the per-tenant 5-subquery counts inline.
  if (isServerMode()) { startBacklogRefresher(); startDashboardRefresher(); }

  // Loud boot-time error when the cloud edition runs /metrics without a token
  // (business/security gauges guarded only by the private-peer-IP stopgap).
  logMetricsExposureAtBoot();

  // Server-side AI summary generation. Synced sessions arrive without an AI
  // summary (the thin collector only ships raw content + structured outcome);
  // this periodic sweep fills them in using the operator-configured provider.
  // Gated twice: server mode only (local mode generates summaries during its
  // own indexing), and only when a provider is actually configured — otherwise
  // it's a no-op and we say so once instead of spinning a useless timer.
  if (isServerMode() && runWorkers) {
    if (serverSummaryConfig()) {
      const SUMMARY_SWEEP_MS = 30 * 1000;      // sweep often; sweepInFlight prevents overlap
      // FIXED, provider-sized concurrency — the lease-based work queue (see
      // summary-worker.ts) keeps `concurrency` LLM calls in flight per worker pod,
      // claiming more leases as slots free. No AIMD: it was brittle (a transient
      // failure storm beat it to the floor, and it only ramped on *completed*
      // sweeps). One explicit number scales cleanly — raise it, or add worker
      // replicas, or let KEDA add model-tier pods; all independent. Per-tenant
      // quota (SUMMARY_CAP_PER_HOUR) stays the only deliberate rate limit.
      const concurrency = Math.max(1, Number(process.env.SUMMARY_CONCURRENCY) || 8);
      // Per-sweep ceiling on sessions TOUCHED — high so the FREE trivial sessions
      // (first_prompt, no LLM) drain fast; real LLM ones stay quota-capped downstream.
      const SUMMARY_BATCH = Math.max(200, Number(process.env.SUMMARY_BATCH) || 2000);
      let sweepInFlight = false;
      const sweep = async (): Promise<void> => {
        if (sweepInFlight || shutdownAbort.signal.aborted) return;
        sweepInFlight = true;
        const run = job('summaries', async () => {
          try {
            const r = await generateMissingSummariesAllTenants({ limit: SUMMARY_BATCH, concurrency, signal: shutdownAbort.signal });
            if (shutdownAbort.signal.aborted) {
              log.info({ generated: r.generated, failed: r.failed, skipped: r.skipped }, 'summary sweep stopped for shutdown');
              return;
            }
            summarySweepsTotal.inc({ result: 'ok' });
            summariesGeneratedTotal.inc(r.generated);
            summariesFailedTotal.inc(r.failed);
            summariesSkippedTotal.inc(r.skipped);
            summaryConcurrency.set(concurrency);
            if (r.generated > 0 || r.failed > 0) {
              log.info({ generated: r.generated, failed: r.failed, skipped: r.skipped, tenants: r.tenants, concurrency }, 'summary sweep');
            }
          } catch (err) {
            if (shutdownAbort.signal.aborted) {
              log.info('summary sweep stopped for shutdown');
            } else {
              summarySweepsTotal.inc({ result: 'error' });
              log.error({ err }, 'summary sweep failed');
            }
          } finally {
            sweepInFlight = false;
          }
        });
        activeWorkers.add(run);
        try { await run; } finally { activeWorkers.delete(run); }
      };
      // unref so the timer never keeps the process alive on its own.
      const summaryInterval = setInterval(() => { void sweep(); }, SUMMARY_SWEEP_MS);
      summaryInterval.unref();
      // Kick one sweep shortly after boot so the first batch doesn't wait a
      // full interval.
      const summaryBoot = setTimeout(() => { void sweep(); }, 5000);
      summaryBoot.unref();
      workerTimers.push(summaryInterval, summaryBoot);
      log.info('summary worker enabled (server mode)');
    } else {
      log.info('summary worker disabled (no SUMMARY_PROVIDER configured)');
    }
  }

  // Synthetic-tenant retention: purge healthcheck/probe sessions (tenant
  // allowlist SYNTHETIC_TENANTS, default 'synccheck') older than
  // SYNTHETIC_RETENTION_DAYS. Without this the sync probe grew the DB without
  // bound (15k sessions / 2.5 GB in 12 days). Hourly, bounded per tick.
  if (isServerMode() && runWorkers) {
    const RETENTION_SWEEP_MS = 60 * 60 * 1000;
    let retentionInFlight = false;
    const retentionSweep = async (): Promise<void> => {
      if (retentionInFlight || shutdownAbort.signal.aborted) return;
      retentionInFlight = true;
      const run = job('retention', async () => {
        try {
          await sweepSyntheticRetention({ signal: shutdownAbort.signal });
          if (shutdownAbort.signal.aborted) {
            log.info('retention sweep stopped for shutdown');
            return;
          }
          // The user's own window, on the same tick. Runs for every tenant that
          // set one and is a no-op for the rest (0 = keep everything, the default),
          // so this costs one tenant-setting read per workspace per sweep.
          await sweepUserRetention({ signal: shutdownAbort.signal });
          if (shutdownAbort.signal.aborted) {
            log.info('retention sweep stopped for shutdown');
            return;
          }
          // Off unless LAPSED_RETENTION_DAYS is set, and report-only unless
          // LAPSED_RETENTION_APPLY=1 as well. Two switches because this one
          // deletes paying-customers-who-stopped-paying data, and a deploy must
          // never be the thing that starts that.
          if (lapsedRetentionDays() > 0) await sweepLapsedRetention({ signal: shutdownAbort.signal });
        } catch (err) {
          if (shutdownAbort.signal.aborted) {
            log.info('retention sweep stopped for shutdown');
          } else {
            log.error({ err }, 'synthetic retention sweep failed');
          }
        } finally {
          retentionInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const retentionInterval = setInterval(() => { void retentionSweep(); }, RETENTION_SWEEP_MS);
    retentionInterval.unref();
    const retentionBoot = setTimeout(() => { void retentionSweep(); }, 30_000);
    retentionBoot.unref();
    workerTimers.push(retentionInterval, retentionBoot);
    log.info('synthetic-tenant retention sweep enabled');
  }

  // Trial reminders: warn a trialing tenant at 3 / 1 / 0 days left, once each.
  // The lifecycle scheduler of @munhq/product-kit runs the hourly sweep and
  // claims each stage in Postgres, so restarts and extra replicas cannot
  // re-send. Gated on billing being configured: self-host has no trials to
  // remind about.
  //
  // TRIAL_REMINDERS=0 (or LIFECYCLE_MAIL=0) stops every one of them at the
  // source, and the scheduler logs that it is disabled. The reason to stop is
  // usually about the recipients, and a variable stops the mail without a
  // release.
  if (isServerMode() && runWorkers && billingEnabled()) {
    startTrialReminders().catch((err) => log.error({ err }, 'trial reminder scheduler failed to start'));
  }

  // Licence activation refresh, for a SELF-HOSTED deployment holding a serial. Runs
  // hourly and refreshes only when the current token is past the halfway point of its
  // life, so a single failed call costs nothing and we do not hammer the service.
  //
  // Deliberately NOT gated on billingEnabled(): this is the path a self-hoster uses,
  // and they have no Stripe key. It no-ops when no serial is configured.
  if (isServerMode() && runWorkers) {
    const ACT_SWEEP_MS = 60 * 60 * 1000;
    let actInFlight = false;
    const actSweep = async (): Promise<void> => {
      if (actInFlight || shutdownAbort.signal.aborted) return;
      actInFlight = true;
      const run = job('licence', async () => {
        try {
          const { refreshDue, refreshEntitlement, serial } = await import('./util/licence-activation.js');
          if (shutdownAbort.signal.aborted || !serial() || !refreshDue()) return;
          const r = await refreshEntitlement();
          if (shutdownAbort.signal.aborted) return;
          if (r.ok) log.info('licence entitlement refreshed');
          else log.warn({ reason: r.reason }, 'licence refresh did not succeed; cached token still in force');
        } catch (err) {
          if (shutdownAbort.signal.aborted) {
            log.info('licence refresh sweep stopped for shutdown');
          } else {
            log.error({ err }, 'licence refresh sweep failed');
          }
        } finally {
          actInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const actInterval = setInterval(() => { void actSweep(); }, ACT_SWEEP_MS);
    actInterval.unref();
    // Early first run: a fresh install with a serial should activate at once.
    const actBoot = setTimeout(() => { void actSweep(); }, 10_000);
    actBoot.unref();
    workerTimers.push(actInterval, actBoot);
    log.info('licence activation refresh enabled');
  }

  // Vector backfill: embed chunks that are in FTS but missing from
  // memory_vectors (embedder switched on, model changed, missed batches).
  // New ingests embed on the fly; this sweep catches up the backlog across all
  // tenants so semantic search becomes complete on its own. Gated like the
  // summary worker: server mode + an embedder actually configured.
  // Master kill-switch: semantic search is OFF by default (SEMANTIC_SEARCH_ENABLED
  // unset). When off we do NOT embed — the vector tier is dormant (keyword FTS +
  // pg_trgm typo tolerance cover search), so we don't burn embed quota for a
  // feature nobody's querying. Flip SEMANTIC_SEARCH_ENABLED=true to bring it back
  // (embedder config is retained). All vector code is kept, just gated.
  const semanticEnabled = process.env.SEMANTIC_SEARCH_ENABLED === 'true';
  if (isServerMode() && runWorkers && semanticEnabled) {
    if (serverEmbedderConfigured()) {
      const VEC_SWEEP_MS = 30 * 1000;   // keep it moving; inFlight guard prevents overlap
      const VEC_BATCH = 256;
      let vecInFlight = false;
      const vecSweep = async (): Promise<void> => {
        if (vecInFlight || shutdownAbort.signal.aborted) return;
        vecInFlight = true;
        const run = job('vectors', async () => {
          try {
            const r = await embedMissingVectors({ batch: VEC_BATCH, signal: shutdownAbort.signal });
            if (shutdownAbort.signal.aborted) {
              log.info({ embedded: r.embedded, rewindowed: r.rewindowed }, 'vector backfill stopped for shutdown');
              return;
            }
            vectorSweepsTotal.inc({ result: 'ok' });
            vectorsEmbeddedTotal.inc(r.embedded);
            if (r.embedded > 0 || r.rewindowed > 0) {
              log.info({ embedded: r.embedded, tenants: r.tenants, rewindowed: r.rewindowed }, 'vector backfill');
            }
          } catch (err) {
            if (shutdownAbort.signal.aborted) {
              log.info('vector backfill stopped for shutdown');
            } else {
              vectorSweepsTotal.inc({ result: 'error' });
              log.error({ err }, 'vector backfill failed');
            }
          } finally {
            vecInFlight = false;
          }
        });
        activeWorkers.add(run);
        try { await run; } finally { activeWorkers.delete(run); }
      };
      const vecInterval = setInterval(() => { void vecSweep(); }, VEC_SWEEP_MS);
      vecInterval.unref();
      const vecBoot = setTimeout(() => { void vecSweep(); }, 8000);
      vecBoot.unref();
      workerTimers.push(vecInterval, vecBoot);
      log.info('vector backfill worker enabled (server mode)');
    } else {
      log.info('vector backfill worker disabled (no EMBEDDING_PROVIDER)');
    }
  } else if (isServerMode() && runWorkers && !semanticEnabled) {
    log.info('vector backfill worker disabled (SEMANTIC_SEARCH_ENABLED not set — no embedding)');
  }

  // Self-heal: rebuild any session whose rendered view is thinner than its own
  // shrink-protected raw archive (the Claude Code 2.1.20x resume-truncation
  // fingerprint). Fully automatic, no client/customer action. A pass
  // runs shortly after boot and then hourly. It opens the archives that changed
  // since their last check, and one worker holds it (services/sweep-lease.ts). Only ever grows a conversation, from its own archive.
  if (isServerMode() && runWorkers) {
    const SELFHEAL_SWEEP_MS = 60 * 60 * 1000;      // hourly recurring pass
    let healInFlight = false;
    const healSweep = async (sinceMs: number, label: string): Promise<void> => {
      if (healInFlight || shutdownAbort.signal.aborted) return;
      healInFlight = true;
      const run = job('self-heal', async () => {
        try {
          const { selfHealSweepAllTenants } = await import('./services/self-heal.js');
          if (shutdownAbort.signal.aborted) return;
          const r = await selfHealSweepAllTenants({ sinceMs, signal: shutdownAbort.signal });
          if (shutdownAbort.signal.aborted) {
            log.info({ scanned: r.scanned, pass: label }, 'self-heal sweep stopped for shutdown');
          } else if (r.heldElsewhere) {
            log.info({ pass: label }, 'self-heal sweep: another worker holds the pass');
          } else if (r.healed > 0) {
            log.info({ ...r, pass: label }, 'self-heal sweep healed sessions');
          } else {
            log.info({ scanned: r.scanned, tenants: r.tenants, pass: label }, 'self-heal sweep: nothing to heal');
          }
        } catch (err) {
          if (shutdownAbort.signal.aborted) {
            log.info({ pass: label }, 'self-heal sweep stopped for shutdown');
          } else {
            log.error({ err, pass: label }, 'self-heal sweep failed');
          }
        } finally {
          healInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    // A pass ~15s after boot, then hourly. Each one opens only the archives whose stored numbers differ.
    const healBoot = setTimeout(() => { void healSweep(0, 'backlog'); }, 15_000);
    healBoot.unref();
    const healInterval = setInterval(() => { void healSweep(0, 'recurring'); }, SELFHEAL_SWEEP_MS);
    healInterval.unref();
    workerTimers.push(healBoot, healInterval);
    log.info('self-heal sweep enabled (server mode)');
  }

  // The rows of client_events go to ClickHouse, and device_state is filled from
  // them. A pass also sends the rows that the stream did not take.
  if (isServerMode() && runWorkers) {
    const COPY_MS = 5 * 60 * 1000;
    let copyInFlight = false;
    const copyPass = async (): Promise<void> => {
      if (copyInFlight || shutdownAbort.signal.aborted) return;
      copyInFlight = true;
      const run = job('client-events-copy', async () => {
        try {
          const { copyClientEvents } = await import('./services/client-events-copy.js');
          const r = await copyClientEvents({ signal: shutdownAbort.signal });
          if (r.state === 'no-table' || r.state === 'seeded') clearInterval(copyInterval);
        } catch (err) {
          log.error({ err }, 'the copy of client_events failed');
        } finally {
          copyInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const copyBoot = setTimeout(() => { void copyPass(); }, 15_000);
    copyBoot.unref();
    const copyInterval = setInterval(() => { void copyPass(); }, COPY_MS);
    copyInterval.unref();
    workerTimers.push(copyBoot, copyInterval);
  }

  // Tail compaction (issue #27): merge the segments of an idle session back into
  // its base, one session at a time, so reads stay cheap.
  if (isServerMode() && runWorkers) {
    const COMPACT_MS = 10 * 60 * 1000;
    let compactInFlight = false;
    const compactPass = async (): Promise<void> => {
      if (compactInFlight || shutdownAbort.signal.aborted) return;
      compactInFlight = true;
      const run = job('tail-compaction', async () => {
        try {
          const { compactTailsAllTenants } = await import('./services/tail-compaction.js');
          if (shutdownAbort.signal.aborted) return;
          const r = await compactTailsAllTenants();
          if (r.sessions > 0 || r.failed > 0) log.info(r, 'tail compaction pass');
        } catch (err) {
          if (shutdownAbort.signal.aborted) {
            log.info('tail compaction pass stopped for shutdown');
          } else {
            log.error({ err }, 'tail compaction pass failed');
          }
        } finally {
          compactInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const compactBoot = setTimeout(() => { void compactPass(); }, 60_000);
    compactBoot.unref();
    const compactInterval = setInterval(() => { void compactPass(); }, COMPACT_MS);
    compactInterval.unref();
    workerTimers.push(compactBoot, compactInterval);
    log.info('tail compaction enabled (server mode)');
  }

  // Search index merge (issue #62): new text waits in a list of each search index. This pass merges the
  // lists each minute, so no sync has to.
  if (isServerMode() && runWorkers) {
    let mergeInFlight = false;
    const mergePass = async (): Promise<void> => {
      if (mergeInFlight || shutdownAbort.signal.aborted) return;
      mergeInFlight = true;
      const run = job('search-index-merge', async () => {
        try {
          const { mergeSearchIndexes } = await import('./services/search-index-merge.js');
          if (shutdownAbort.signal.aborted) return;
          const start = Date.now();
          const merged = (await mergeSearchIndexes()).filter((m) => m.pages > 0);
          if (merged.length > 0) log.info({ merged, ms: Date.now() - start }, 'search index merge pass');
        } catch (err) {
          log.error({ err }, 'search index merge pass failed');
        } finally {
          mergeInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const mergeBoot = setTimeout(() => { void mergePass(); }, 10_000);
    mergeBoot.unref();
    const mergeInterval = setInterval(() => { void mergePass(); }, 60_000);
    mergeInterval.unref();
    workerTimers.push(mergeBoot, mergeInterval);
  }

  // The heads of the toolkit items (issue #119). The first pass after the update writes the head of each stored
  // item. A later pass finds the items that a server of an earlier version wrote during the rollout.
  if (isServerMode() && runWorkers) {
    let headsInFlight = false;
    const headsPass = async (): Promise<void> => {
      if (headsInFlight || shutdownAbort.signal.aborted) return;
      headsInFlight = true;
      const run = job('item-heads', async () => {
        try {
          const { fillToolkitHeads } = await import('./services/item-heads.js');
          const start = Date.now();
          const filled = await fillToolkitHeads(undefined, shutdownAbort.signal);
          if (filled > 0) log.info({ filled, ms: Date.now() - start }, 'item heads pass');
        } catch (err) {
          log.error({ err }, 'item heads pass failed');
        } finally {
          headsInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const headsBoot = setTimeout(() => { void headsPass(); }, 5_000);
    headsBoot.unref();
    const headsInterval = setInterval(() => { void headsPass(); }, 60 * 60_000);
    headsInterval.unref();
    workerTimers.push(headsBoot, headsInterval);
  }

  // The copy of the frozen tables request_cost and pool_stats to ClickHouse (issue #76). It ends when the
  // counts of each day are equal.
  if (isServerMode() && runWorkers && process.env.CLICKHOUSE_URL?.trim()) {
    let samplesInFlight = false;
    const samplesPass = async (): Promise<void> => {
      if (samplesInFlight || shutdownAbort.signal.aborted) return;
      samplesInFlight = true;
      const run = job('cost-samples-copy', async () => {
        try {
          const { copyCostSamples } = await import('./services/cost-samples-copy.js');
          const r = await copyCostSamples(shutdownAbort.signal);
          if (r?.every((t) => t.state === 'equal')) clearInterval(samplesInterval);
        } catch (err) {
          log.error({ err }, 'the copy of the sample tables failed');
        } finally {
          samplesInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const samplesBoot = setTimeout(() => { void samplesPass(); }, 90_000);
    samplesBoot.unref();
    const samplesInterval = setInterval(() => { void samplesPass(); }, 10 * 60 * 1000);
    samplesInterval.unref();
    workerTimers.push(samplesBoot, samplesInterval);
  }

  // Evidence fill (issue #86): store the evidence of a code project from before the column, so the
  // recommendations of all projects include it. A server of the version before it can write one more
  // such project during a deploy, so the pass also runs each hour.
  if (isServerMode() && runWorkers) {
    let fillInFlight = false;
    const fillPass = async (): Promise<void> => {
      if (fillInFlight || shutdownAbort.signal.aborted) return;
      fillInFlight = true;
      const run = job('evidence-fill', async () => {
        try {
          const { fillEvidenceAllTenants } = await import('./services/evidence-fill.js');
          if (shutdownAbort.signal.aborted) return;
          const r = await fillEvidenceAllTenants({ signal: shutdownAbort.signal });
          if (r.filled > 0 || r.failed > 0) log.info(r, 'evidence fill pass');
        } catch (err) {
          if (shutdownAbort.signal.aborted) log.info('evidence fill pass stopped for shutdown');
          else log.error({ err }, 'evidence fill pass failed');
        } finally {
          fillInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    const fillBoot = setTimeout(() => { void fillPass(); }, 5_000);
    fillBoot.unref();
    const fillInterval = setInterval(() => { void fillPass(); }, 60 * 60 * 1000);
    fillInterval.unref();
    workerTimers.push(fillBoot, fillInterval);
    log.info('evidence fill enabled (server mode)');
  }

  // Secret re-scan: run TODAY's rules over text we ALREADY store. Detection
  // has to happen client-side (we never receive unredacted text), so the one
  // gap that leaves is a device whose redactor missed something — the secret is
  // then sitting in our DB in cleartext with nothing to notice it. This pass
  // notices, records it as a server-owned finding, and alerts. It runs after boot
  // and then daily, over the sessions whose text or rules changed since their last
  // scan. SECRET_RESCAN=0 turns it off.
  if (isServerMode() && runWorkers && process.env.SECRET_RESCAN !== '0') {
    const RESCAN_SWEEP_MS = 24 * 60 * 60 * 1000;
    const RESCAN_LIMIT = Math.max(0, parseInt(process.env.SECRET_RESCAN_LIMIT || '2000', 10));
    let rescanInFlight = false;
    const rescanSweep = async (sinceMs: number, label: string): Promise<void> => {
      if (rescanInFlight || shutdownAbort.signal.aborted) return;
      rescanInFlight = true;
      const run = job('secret-rescan', async () => {
        try {
          const { rescanAllTenants } = await import('./services/secret-rescan.js');
          if (shutdownAbort.signal.aborted) return;
          const r = await rescanAllTenants({ sinceMs, limit: RESCAN_LIMIT, signal: shutdownAbort.signal });
          if (shutdownAbort.signal.aborted) {
            log.info({ scanned: r.scanned, pass: label }, 'secret re-scan stopped for shutdown');
          } else if (r.heldElsewhere) {
            log.info({ pass: label }, 'secret re-scan: another worker holds the pass');
          } else if (r.sessionsWithMisses > 0) {
            log.warn({ ...r, pass: label }, 'secret re-scan found redaction misses');
          } else {
            log.info({ scanned: r.scanned, tenants: r.tenants, pass: label }, 'secret re-scan: nothing missed');
          }
        } catch (err) {
          if (shutdownAbort.signal.aborted) {
            log.info({ pass: label }, 'secret re-scan stopped for shutdown');
          } else {
            log.error({ err, pass: label }, 'secret re-scan failed');
          }
        } finally {
          rescanInFlight = false;
        }
      });
      activeWorkers.add(run);
      try { await run; } finally { activeWorkers.delete(run); }
    };
    // After self-heal's backlog pass, so re-scan sees healed (fuller) envelopes.
    const rescanBoot = setTimeout(() => { void rescanSweep(0, 'backlog'); }, 90_000);
    rescanBoot.unref();
    const rescanInterval = setInterval(() => { void rescanSweep(0, 'recurring'); }, RESCAN_SWEEP_MS);
    rescanInterval.unref();
    workerTimers.push(rescanBoot, rescanInterval);
    log.info('secret re-scan sweep enabled (server mode)');
  }

  // Cache prewarming only makes sense in local mode — in server mode there
  // is no filesystem to walk and (with keycloak auth) the warm fetches
  // would just 401.
  if (!isServerMode()) {
    // Pre-warm the caches that the UI hits on first page load. Without
    // this, the user's first /status, /analytics, /outcome calls each pay
    // their own 1-2s cold-walk cost. Better to absorb it once at boot.
    // All warmups run async in parallel — listen() doesn't block.
    void import('./routes/conversations.js').then(m => job('prewarm', () => m.prewarmConversationCaches()));

    // Warm the per-route TTL caches by hitting the actual HTTP endpoints.
    // Going through the routes (rather than calling the service classes
    // directly) guarantees we warm the SAME singleton instances the route
    // handlers use — calling `new Service()` from outside creates a
    // separate instance with its own empty cache, which doesn't help.
    setTimeout(() => {
      void Promise.all([
        fetch(`http://127.0.0.1:${PORT}/api/status`).then(() => 'status'),
        fetch(`http://127.0.0.1:${PORT}/api/analytics`).then(() => 'analytics'),
        fetch(`http://127.0.0.1:${PORT}/api/memory/status`).then(() => 'memory/status'),
        fetch(`http://127.0.0.1:${PORT}/api/edits/timeline?since_hours=24&limit=200`).then(() => 'edits/timeline'),
      ]).then(results => {
        log.info({ caches: results.filter(Boolean) }, 'route caches warmed');
      }).catch(() => { /* benign — first user request will pay */ });
    }, 300);
  }
});

// ── Graceful shutdown ────────────────────────────────────────────────────────
// On SIGTERM (rolling update / scale-down / node drain): stop readiness (above),
// stop accepting new connections, let in-flight requests finish, close the pg
// pools, then exit. A hard cap prevents a stuck socket from blocking the
// rollout. Paired with the k8s preStop sleep + terminationGracePeriodSeconds.
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownAbort.abort();
  for (const timer of workerTimers) {
    clearTimeout(timer);
    clearInterval(timer);
  }
  workerTimers.length = 0;
  log.info({ signal }, 'shutdown: draining connections');
  const forceMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 25000;
  const force = setTimeout(() => {
    log.warn('shutdown: forced exit after timeout');
    process.exit(0);
  }, forceMs);
  force.unref();
  const httpClosed = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
  await Promise.allSettled([httpClosed, ...activeWorkers]);
  await afterCommitIdle();
  try { await closeEvents(); } catch (err) { log.warn({ err }, 'shutdown: the event stream did not close'); }
  try { await closePgPools(); } catch (err) { log.warn({ err }, 'shutdown: pool close failed'); }
  log.info('shutdown: complete');
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
