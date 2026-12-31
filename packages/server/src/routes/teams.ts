/**
 * Self-serve teams + admin tenant bootstrap (ported from cloud/server.mjs).
 *
 * Human-facing routes authenticate a Keycloak user directly (requireUser) —
 * they map identity → team, so they run BEFORE any tenant is established
 * and are mounted outside the tenantAuth middleware.
 *
 *   GET  /api/me                       → user + memberships
 *   POST /api/teams                    → create team (caller becomes owner; team = tenant)
 *   POST /api/teams/:slug/tokens       → mint a device sync token (members)
 *
 * Join and invite live on the `/api/team*` router (routes/team-artifacts.ts) —
 * that is what `engine/core/team-client.ts` calls. The duplicates that used to
 * sit here had no callers and were removed; see the note above the tokens route.
 *
 * Admin bootstrap (x-admin-key === ADMIN_KEY env) for self-host where no
 * Keycloak exists:
 *   POST /api/tenants                  → create tenant
 *   POST /api/tenants/:slug/tokens     → mint device token for tenant;
 *                                        an optional `email` gives the token
 *                                        to that member instead of the device
 *
 * ADMIN_KEY has no default: unset ⇒ the admin endpoints are disabled
 * (fail-closed) instead of guarded by a guessable 'dev-admin'.
 */

import express from 'express';
import { createControlPlane } from '../imports.js';
import { isOperator, isOperatorRequest, requireUser } from '../middleware/auth.js';
import { createTeamFor } from '../util/memberships.js';
import { loadMembershipsWithFirstRecall } from '../util/first-recall.js';
import { firstTouchFromCookieHeader, countryFromHeaders } from '@chat-recall/engine/core/attribution.js';
import { sensitiveLimiter } from '../middleware/rate-limit.js';
import { featureRequired } from '../util/entitlements.js';
import { tenantLimits } from '../util/billing.js';
import { isDemoEmail, visibleTeams } from '../auth/demo.js';
import { openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { deleteEvents } from '../data/client-events.js';
import { timingSafeEqual } from 'node:crypto';

const router = express.Router();

async function adminOk(req: express.Request, res: express.Response): Promise<boolean> {
  // The admin key comes FIRST. isOperatorRequest() answers a user provider
  // (keycloak, better-auth) from a session alone, so a caller that holds only
  // ADMIN_KEY was refused before its header was read. That caller is the demo
  // seeder: a CronJob with the key and no browser session. It mints the demo
  // device token, reads the device list and revokes the machines of earlier
  // visitors, and every one of those calls answered 401 'admin key required'.
  //
  // The key is checked before the session so a key-only caller never reaches
  // the identity provider: on the hosted service that provider builds a session
  // table from DATABASE_URL, and this guard must answer without it.
  //
  // The key stays off the operator surfaces (routes/admin.ts): a key in an env
  // var is not a person, and those routes act on accounts.
  const key = process.env.ADMIN_KEY;
  const given = req.get('x-admin-key');
  if (key && given) {
    // A request that carries a key is answered by the key alone: the right key
    // passes, a wrong key fails. It must not fall through to the identity
    // provider, because a caller with the wrong key has no session there and
    // the provider's error must not become the answer.
    if (keyMatches(given, key)) return true;
    res.status(401).json({ error: 'admin key required' });
    return false;
  }
  if (await isOperatorRequest(req)) return true;
  if (!key) {
    res.status(403).json({ error: 'admin endpoints disabled (ADMIN_KEY not set)' });
    return false;
  }
  res.status(401).json({ error: 'admin key required' });
  return false;
}

/** Constant-time compare, so a wrong key cannot be found one byte at a time. */
function keyMatches(given: string | undefined, key: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Raw-row shape; /api/team/me renames the same rows. See util/memberships.ts.
router.get('/me', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  // The first-run checklist on Overview reads `firstRecallAt` from here: the
  // moment the account ran a search that found something, the checklist leaves
  // the page. The marker is the FIRST team's row, the same team the client
  // treats as the current one (me.teams[0]), so the two never disagree.
  //
  // Each page load waits for this route, and its statements run one after the
  // other, so a stall of the database in any of them delays the page (issue
  // #112). It checks the session once and reads the rest in one statement.
  const { teams, firstRecallAt } = await loadMembershipsWithFirstRecall(user.sub);
  // `isOperator` so the client can HIDE the admin console rather than render it
  // and let the server refuse. Computed here, never trusted from the client:
  // every admin route still calls requireAdmin(), so flipping this in devtools
  // reveals an empty panel and nothing else.
  // `demo` is derived from the session's address, never from the client: it
  // only decides whether the demo bar renders, and the write guard does not
  // read it at all.
  res.json({ user, isOperator: isOperator(req, user), teams: visibleTeams(user.email, teams), firstRecallAt, demo: isDemoEmail(user.email) });
});

/** What a person types to delete their account. The client shows the same words. */
export const DELETE_ACCOUNT_PHRASE = 'delete my account';

/**
 * DELETE /api/me — a person deletes their own account and the workspaces that
 * only they use.
 *
 * It needs a browser session: an `Authorization` header is a token of an AI
 * tool or a computer, and such a caller cannot delete a person. It refuses while
 * a subscription is active, because the payments continue without the account,
 * and while other people are in a workspace of this person, because their work is
 * in it. Every refusal comes before the first delete, and a call that stops
 * halfway can run again.
 */
router.delete('/me', sensitiveLimiter, async (req, res) => {
  if (req.headers.authorization) return res.status(403).json({ error: 'Sign in with a browser to delete your account.' });
  const user = await requireUser(req, res);
  if (!user) return;
  if (!user.email) return res.status(400).json({ error: 'This account has no email address.' });
  const typed = typeof req.body?.confirm === 'string' ? req.body.confirm.trim().toLowerCase() : '';
  if (typed !== DELETE_ACCOUNT_PHRASE) return res.status(400).json({ error: `Type "${DELETE_ACCOUNT_PHRASE}" to confirm.` });

  const cp = await createControlPlane();
  try {
    const teams = await cp.listMemberships(user.sub);
    const owned = teams.filter((t) => t.role === 'owner');
    for (const t of owned) {
      if ((await cp.listMembers(t.team_slug)).length > 1) {
        return res.status(409).json({ code: 'has_members', error: `Other people use the workspace "${t.name}". Write to contact@chatrecall.dev to give it to one of them first.` });
      }
      const ent = await cp.getEntitlement(t.team_slug);
      if (ent?.stripeSubscriptionId && ent.status !== 'canceled' && ent.status !== 'none') {
        return res.status(409).json({ code: 'has_subscription', error: 'Cancel your subscription first. Then delete the account.' });
      }
    }
    for (const t of teams) {
      if (t.role !== 'owner') { await cp.removeMember(t.team_slug, user.sub); continue; }
      // desk: allow Q-PERF-5 row-level security opens one workspace at a time, and a person owns one or two
      await deleteEvents(await openPgPool(), t.team_slug);
      await cp.deleteTenant(t.team_slug);
    }
    const done = await cp.deleteAccount(user.email, user.sub);
    if (!done.deleted) return res.status(500).json({ error: 'Your data is deleted, but the account is not. Try again.' });
    res.json({ ok: true });
  } finally { await cp.close(); }
});

router.post('/teams', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });

  const t = await createTeamFor(
    user.sub, user.email, name,
    { ...firstTouchFromCookieHeader(req.headers.cookie ?? null),
      country: countryFromHeaders(req.headers) },
  );
  res.json({ slug: t.slug, name: t.name, role: 'owner' });
});

// REMOVED (no callers anywhere — client, CLI, engine or tests):
//   POST /api/teams/join          → the live redeemer is POST /api/team/join
//   GET  /api/teams/:slug/members
//   POST /api/teams/:slug/invites → the live minter is POST /api/team/:teamId/invite
// The `/api/team*` router (routes/team-artifacts.ts) owns join + invite because
// `engine/core/team-client.ts:120,130` is what actually calls them, via the
// `chat-recall team` CLI (cli.ts:1418). Removing the duplicates here loses only
// the ability to mint an OWNER invite, which nothing used. Same de-dup as the
// JWT-only `/api/teams/:slug/shares` removal recorded below.

router.post('/teams/:slug/tokens', sensitiveLimiter, async (req, res) => {
  const slug = String(req.params.slug);
  const user = await requireUser(req, res);
  if (!user) return;
  const cp = await createControlPlane();
  try {
    if (!(await cp.roleOf(user.sub, slug))) {
      return res.status(403).json({ error: 'not a member' });
    }
    const deviceId = (req.body?.device_id || 'default').slice(0, 64);

    // MACHINE CEILING — a boundary marker, not enforcement.
    //
    // /api/sync itself is deliberately NOT gated: a solo self-hoster pushing their
    // laptop to their own VM is the whole free story, and gating the route would
    // delete the free tier.
    //
    // Nor can this stop account sharing. One device token works from any number of
    // machines concurrently, so five people can share a single token and pass any
    // count we impose. That is unpreventable on hardware we do not control, and it
    // is a licence violation rather than a bug — the same legal-not-technical
    // boundary the anti-circumvention clause rests on.
    //
    // What the ceiling does is make crossing the line a CONSCIOUS act. TWO is the
    // number because the complaint it must not provoke is "I have a laptop and a
    // desktop" — that is exactly two, and the VM being self-hosted onto is a server,
    // not a client, so it needs no token. Three would start covering a team-shaped
    // pattern, which is precisely what should hit the wall.
    //
    // Re-minting an existing device id is a rotation, not a new machine. Revoked
    // tokens do not count, so retiring a machine frees its slot.
    // The ceiling is a plan limit (tenantLimits().maxMachines): two on Free,
    // none on a trial or a paid plan, and none when billing is off (self-host).
    const FREE_DEVICES = (await tenantLimits(slug)).maxMachines;
    if (FREE_DEVICES !== null) {
      const existing = (await cp.listAgentTokens(slug))
        .filter((t) => !t.revoked)
        .map((t) => t.deviceId);
      if (!existing.includes(deviceId) && existing.length >= FREE_DEVICES) {
        return res.status(402).json({
          ...featureRequired('sync'),
          error: `Free syncs ${FREE_DEVICES} machines. Solo has no machine limit.`,
          devices: existing.length,
          limit: FREE_DEVICES,
          hint: `${FREE_DEVICES} machines are free. Revoke a device token to move machines, or upgrade to sync more.`,
        });
      }
    }

    const token = await cp.mintAgentToken(slug, deviceId, user.sub);
    res.json({ token, tenant_slug: slug, device_id: deviceId, note: 'shown once' });
  } finally { await cp.close(); }
});

// List the team's connected devices (metadata only — token hashes never leave
// the store). Powers the Account page "Connected devices" card in onboarding.
// A revoked token is history, so the default leaves it out; `?includeRevoked=1`
// returns it for an operator who needs the full record.
router.get('/teams/:slug/tokens', async (req, res) => {
  const slug = String(req.params.slug);
  const user = await requireUser(req, res);
  if (!user) return;
  const cp = await createControlPlane();
  try {
    if (!(await cp.roleOf(user.sub, slug))) {
      return res.status(403).json({ error: 'not a member' });
    }
    const includeRevoked = req.query.includeRevoked === '1';
    res.json({ devices: await cp.listAgentTokens(slug, { includeRevoked }) });
  } finally { await cp.close(); }
});

// Revoke a device's sync token. The device keeps its local transcripts; it
// just can't push to / read from this team until a new token is minted.
router.delete('/teams/:slug/tokens/:deviceId', sensitiveLimiter, async (req, res) => {
  const slug = String(req.params.slug);
  const deviceId = String(req.params.deviceId);
  const user = await requireUser(req, res);
  if (!user) return;
  const cp = await createControlPlane();
  try {
    if (!(await cp.roleOf(user.sub, slug))) {
      return res.status(403).json({ error: 'not a member' });
    }
    const ok = await cp.revokeAgentToken(slug, deviceId);
    if (!ok) return res.status(404).json({ error: 'no active token for that device' });
    res.json({ revoked: deviceId });
  } finally { await cp.close(); }
});

// ── Per-project sharing (team collaboration) ────────────────────────────
// A member opts THEIR OWN work on a project into team visibility. Default is
// private — nothing is visible to teammates until shared.
//
// NOTE: per-project share management lives on the DATA-PLANE router
// `/api/shares` (routes/shares.ts), which runs after tenantAuth and therefore
// works for BOTH the web (JWT) and the CLI (ct_ device token). The earlier
// JWT-only /api/teams/:slug/shares routes were removed to avoid two surfaces
// (and their inverted GET defaults) for one feature.

// ── Admin bootstrap (self-host without Keycloak) ────────────────────────

router.post('/tenants', sensitiveLimiter, async (req, res) => {
  if (!(await adminOk(req, res))) return;
  const { slug, display_name } = req.body || {};
  if (!slug || !display_name) return res.status(400).json({ error: 'slug + display_name required' });
  const cp = await createControlPlane();
  try {
    await cp.ensureTenant(slug, display_name);
    res.json({ ok: true, slug });
  } finally { await cp.close(); }
});

router.post('/tenants/:slug/tokens', sensitiveLimiter, async (req, res) => {
  const slug = String(req.params.slug);
  if (!(await adminOk(req, res))) return;
  const deviceId = (req.body?.device_id || 'default').slice(0, 64);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const cp = await createControlPlane();
  try {
    let userSub: string | undefined;
    if (email) {
      // A token with an owner writes as that member, so the seeder's sessions,
      // messages and decisions appear in the member's web session. An email
      // that is not in THIS tenant must not mint a token that nothing owns.
      const memberSub = await cp.memberSubByEmail(slug, email);
      if (!memberSub) {
        return res.status(404).json({ error: 'no member with that email in this tenant' });
      }
      userSub = memberSub;
    }
    const token = await cp.mintAgentToken(slug, deviceId, userSub);
    res.json({ token, tenant_slug: slug, device_id: deviceId, note: 'shown once — store it' });
  } finally { await cp.close(); }
});

// Admin twin of GET /teams/:slug/tokens.
//
// The member route needs a signed-in user, so an operator holding only the
// admin key (or a seeding script holding a DEVICE token, which is not a user)
// cannot read the device list. The seeding script must prove that the demo
// tenant keeps exactly one device, and the tenant page of the operator needs
// the same answer without a Keycloak login. Same rows, same shape, and the
// same default: the connected devices. `?includeRevoked=1` adds the history.
router.get('/tenants/:slug/tokens', async (req, res) => {
  const slug = String(req.params.slug);
  if (!(await adminOk(req, res))) return;
  const cp = await createControlPlane();
  try {
    const includeRevoked = req.query.includeRevoked === '1';
    res.json({ devices: await cp.listAgentTokens(slug, { includeRevoked }) });
  } finally { await cp.close(); }
});

// Revoke one device of a tenant, admin-key only.
//
// The member route needs a signed-in user, so a seeding run that holds only a
// device token cannot clear the machines that signed into the demo tenant
// before it. The demo tenant must end every run with one live device, the one
// the seeder minted; the visitor's browser must never see another machine's
// name in the device list.
router.delete('/tenants/:slug/tokens/:deviceId', sensitiveLimiter, async (req, res) => {
  const slug = String(req.params.slug);
  const deviceId = String(req.params.deviceId);
  if (!(await adminOk(req, res))) return;
  const cp = await createControlPlane();
  try {
    const ok = await cp.revokeAgentToken(slug, deviceId);
    if (!ok) return res.status(404).json({ error: 'no active token for that device' });
    res.json({ revoked: deviceId });
  } finally { await cp.close(); }
});

// Purge a tenant and ALL of its data (control plane + tenant-scoped rows).
// Irreversible; admin-key only. Exists to clean up test tenants.
router.delete('/tenants/:slug', async (req, res) => {
  if (!(await adminOk(req, res))) return;
  const cp = await createControlPlane();
  try {
    // First, so a purge that fails here can run again: the second call still finds the tenant.
    await deleteEvents(await openPgPool(), req.params.slug);
    const deleted = await cp.deleteTenant(req.params.slug);
    if (!deleted) return res.status(404).json({ error: 'tenant not found' });
    res.json({ ok: true, deleted: req.params.slug });
  } finally { await cp.close(); }
});

/**
 * DELETE /api/accounts/:email — remove a PERSON, not a workspace.
 *
 * deleteTenant next door purges a workspace and leaves the human: memberships,
 * teams and entitlements gone, the `user` row still standing. That orphan can
 * sign in and get a fresh workspace, and can never sign UP again because the
 * address is taken — and there was no way to clear it except psql against
 * production, which is exactly the thing this codebase refuses to do by hand.
 *
 * Admin-only, and it REFUSES while the account still owns a workspace: deleting
 * the identity first would strand tenant rows nothing can reach. The response
 * names the tenants to delete, so the two calls compose.
 *
 * The email lives in the PATH, so it never reaches a log body — and it is
 * matched case-insensitively, because a person who typed Adrian@ on Tuesday and
 * adrian@ on Friday is one person.
 */
router.delete('/accounts/:email', async (req, res) => {
  if (!(await adminOk(req, res))) return;
  const email = decodeURIComponent(req.params.email || '');
  const cp = await createControlPlane();
  try {
    const r = await cp.deleteAccount(email);
    if (!r.deleted) {
      // 409 when it is a state problem the caller can fix (owns a workspace),
      // 404 when there is simply nobody by that address.
      const code = r.tenants?.length ? 409 : 404;
      return res.status(code).json({ error: r.reason || 'not deleted', tenants: r.tenants });
    }
    res.json({ ok: true, deleted: email });
  } finally { await cp.close(); }
});

/**
 * PUT /api/tenants/:slug/entitlement — set a plan without Stripe.
 *
 * Every entitlement until now came from one of two places: the Stripe webhook,
 * or ensureTrial's one-shot 7-day grant. Nothing could give a workspace a plan
 * outside those, so a demo or reviewer account was always on a SEVEN-DAY CLOCK —
 * and when it lapsed, recall switched off and every search was refused. A
 * connector-directory review can take longer than a week, which would have meant
 * the submission being judged on a paywall.
 *
 * `currentPeriodEnd: null` is the load-bearing part. isEntitled treats a null end
 * as live indefinitely (ensureTrial: `currentPeriodEnd == null || > now`), so
 * this is how a workspace stops expiring, rather than someone pushing its date
 * forward by hand every month and forgetting once.
 *
 * Admin key only, and deliberately not reachable by a signed-in user: it hands
 * out paid features.
 */
router.put('/tenants/:slug/entitlement', express.json({ limit: '2kb' }), async (req, res) => {
  if (!(await adminOk(req, res))) return;
  const slug = req.params.slug;
  const { plan, status, seats } = (req.body || {}) as { plan?: string; status?: string; seats?: number };
  const ALLOWED = ['active', 'trialing', 'past_due', 'canceled', 'none'];
  if (status && !ALLOWED.includes(status)) {
    return res.status(400).json({ error: `status must be one of ${ALLOWED.join(', ')}` });
  }
  const cp = await createControlPlane();
  try {
    // Refuse an unknown slug rather than conjuring an entitlement for a tenant
    // that does not exist: that row would be invisible and never cleaned up.
    const tenants = await cp.listTenants();
    if (!tenants.includes(slug)) return res.status(404).json({ error: 'tenant not found' });
    await cp.setEntitlement(slug, {
      plan: plan ?? 'solo',
      status: (status ?? 'active') as 'active',
      currentPeriodEnd: null,
      ...(seats !== undefined ? { seats } : {}),
    });
    res.json({ ok: true, tenant: slug, entitlement: await cp.getEntitlement(slug) });
  } finally { await cp.close(); }
});

export default router;
