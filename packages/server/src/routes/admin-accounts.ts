/**
 * Operator-only account creation, for a production check of the first-run
 * checklist.
 *
 * The normal sign-up sends a 6-digit code by email, so nobody can open a fresh
 * account on the hosted server without a mailbox. This route is the door the
 * operator opens instead: it makes an account that is already verified, gives
 * it a workspace and a live plan, and answers the credentials. The address is
 * never mailed.
 *
 * It sits on `/api/admin`, which mounts BEFORE tenantAuth and gates every call
 * with `requireAdmin` — a `chat-recall-admin` session on the cloud, the
 * `ADMIN_KEY` header on a self-host box.
 *
 * The account is real, so a landing leaves it behind. The route refuses a
 * duplicate address instead of a second account, and `DELETE /api/admin/accounts/:email`
 * removes it again.
 */
import express from 'express';
import { hashPassword } from 'better-auth/crypto';
import { requireAdmin } from '../middleware/auth.js';
import { __auth, passwordSession } from '../auth/better-auth.js';
import { createTeamFor } from '../util/memberships.js';
import { createControlPlane } from '../imports.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('admin-accounts');

const router = express.Router();

/** The email an operator may create. A check account, not a person. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/admin/accounts — create a verified account with a workspace.
 *
 * Body: `{ email, password, name?, team?, session? }`. The answers: `{ ok, email,
 * team, user_sub, entitlement }`. With `session: true` the answer also has
 * `session: { token, cookie }`, a session of the new account: the password
 * sign-in of a server with Turnstile asks for a token that only a browser gets,
 * and the operator set the password in this same call. A second call for the same address is a 409, so a
 * check that reruns reads the account it made instead of making another one.
 */
router.post('/accounts', async (req, res) => {
  if (!(await requireAdmin(req, res))) return; // 401/403 already sent

  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  const name = String(req.body?.name ?? '').trim() || email.split('@')[0] || 'check account';
  const teamName = String(req.body?.team ?? '').trim() || 'check account';

  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'a valid email is required' });
  if (password.length < 12) return res.status(400).json({ error: 'a password of at least 12 characters is required' });

  let createdUserSub: string | null = null;
  let slug: string | null = null;
  try {
    const auth = __auth();
    // The internal adapter is the supported path for an account made outside
    // the sign-up endpoint: the same rows `signUpEmail` writes, with
    // `emailVerified` set, so no code is sent and no click is needed.
    const internal = (await auth.$context).internalAdapter;
    const existing = await internal.findUserByEmail(email);
    if (existing?.user) {
      return res.status(409).json({ error: 'an account with this email already exists', email });
    }

    const user = await internal.createUser(
      { email, emailVerified: true, name },
      { method: 'admin' },
    );
    createdUserSub = user.id;

    // The password lives on the credential account row, not on the user row.
    await internal.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: await hashPassword(password),
    });

    const team = await createTeamFor(user.id, email, teamName);
    slug = team.slug;

    // A live plan with no end date: the trial gate (`needsEmailConfirmation`)
    // reads the entitlement row and the verified member, and this account has
    // both, so the client opens Overview instead of the confirm-email screen.
    const cp = await createControlPlane();
    try {
      await cp.setEntitlement(slug, { status: 'active', plan: 'solo', currentPeriodEnd: null });
      const session = req.body?.session === true ? await passwordSession(email, password) : undefined;
      res.status(201).json({
        ok: true,
        email,
        team: slug,
        user_sub: user.id,
        entitlement: await cp.getEntitlement(slug),
        ...(session ? { session } : {}),
      });
    } finally {
      await cp.close();
    }
  } catch (e) {
    log.error({ err: e, email }, 'could not create the account');
    // Do not leave a half account behind: a user with no workspace would show
    // the empty state that this route exists to avoid.
    if (createdUserSub) {
      try {
        const cp = await createControlPlane();
        try { await cp.deleteAccount(email); } finally { await cp.close(); }
      } catch (err) {
        log.error({ err, email }, 'could not roll back the account');
      }
    }
    if (!res.headersSent) res.status(500).json({ error: 'account creation failed' });
  }
});

/**
 * DELETE /api/admin/accounts/:email — remove a check account again.
 *
 * The same deletion the admin block of `/api` offers, on the path a reader of
 * this router expects. It answers 404 for an address that is gone, so a check
 * that cleans up twice is not an error.
 */
router.delete('/accounts/:email', async (req, res) => {
  if (!(await requireAdmin(req, res))) return;

  const email = String(req.params.email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'a valid email is required' });

  const cp = await createControlPlane();
  try {
    const result = await cp.deleteAccount(email);
    if (!result.deleted) {
      return res.status(404).json({ error: 'no such account', reason: result.reason, tenants: result.tenants });
    }
    res.json({ ok: true, email });
  } finally {
    await cp.close();
  }
});

export default router;
