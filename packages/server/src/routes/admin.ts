/**
 * Platform-operator admin surface (P1-10).
 *
 * Unlike the Prometheus `/metrics` endpoint (machine scrape, token-gated, plain
 * text), this is the human-facing admin view: a logged-in operator with the
 * Keycloak `chat-recall-admin` realm role gets a JSON breakdown of every
 * tenant's footprint. On self-host it falls back to the `ADMIN_KEY` header.
 *
 * Mounted at `/api/admin` BEFORE tenantAuth — it is deliberately cross-tenant,
 * so it must NOT run inside a single tenant's RLS context. Each per-tenant count
 * is taken INSIDE that tenant's RLS context (tenantQuery) AND filtered on
 * `tenant=$1`, identical to routes/metrics.ts, so the totals are correct on both
 * the RLS cloud and non-RLS self-host.
 */
import express from 'express';
import { openPgPoolRo, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { requireAdmin } from '../middleware/auth.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import accountsRouter from './admin-accounts.js';

const log = createLogger('admin');

const router = express.Router();

// Operator-only account creation. It answers `POST /api/admin/accounts` and is
// mounted here so the gate story of the admin surface stays in one place.
router.use(accountsRouter);

/**
 * The counts read every row of every tenant, and nobody acts on a count that is
 * a minute old. The key is the operator view: requireAdmin runs before each read.
 */
const FOOTPRINT_TTL_MS = 60_000;
let footprints: { rows: Record<string, string>[]; until: number } | null = null;

async function tenantFootprints(): Promise<Record<string, string>[]> {
  if (footprints && footprints.until > Date.now()) return footprints.rows;
  const { rows } = await tenantQuery(await openPgPoolRo(), 'default', 'SELECT * FROM tenant_footprints()', []);
  footprints = { rows, until: Date.now() + FOOTPRINT_TTL_MS };
  return rows;
}

interface TenantRow {
  tenant: string;
  sessions: number;
  chunks: number;
  raw: number;
  findings: number;
  verified: number;
}

// GET /api/admin/metrics — per-tenant footprint + totals, for the admin UI.
router.get('/metrics', async (req, res) => {
  if (!(await requireAdmin(req, res))) return; // 401/403 already sent
  try {
    // Cross-tenant operator metrics: pure per-tenant COUNT reads (+ tenant
    // listing), lag-tolerant → read replica (falls back to primary when no RO
    // DSN is set). Admin auth already enforced above via requireAdmin.
    const rows = await tenantFootprints();
    const tenants: TenantRow[] = rows.map((r: Record<string, string>) => ({
      tenant: r.slug,
      sessions: Number(r.sessions),
      chunks: Number(r.chunks),
      raw: Number(r.raw),
      findings: Number(r.findings),
      verified: Number(r.verified),
    }));

    const totals = tenants.reduce(
      (acc, t) => ({
        tenants: acc.tenants + 1,
        sessions: acc.sessions + t.sessions,
        chunks: acc.chunks + t.chunks,
        raw: acc.raw + t.raw,
        findings: acc.findings + t.findings,
        verified: acc.verified + t.verified,
      }),
      { tenants: 0, sessions: 0, chunks: 0, raw: 0, findings: 0, verified: 0 },
    );

    res.json({ totals, tenants });
  } catch (e) {
    log.error({ err: e }, 'metrics query failed');
    res.status(500).json({ error: 'admin metrics query failed' });
  }
});

export default router;
