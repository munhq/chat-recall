/**
 * Client failure/health telemetry.
 *
 * Collectors + the MCP POST redacted failure events here — mcp_crash,
 * sync_error, auth_error, tool_error, index_failed, etc. — so the operator can
 * SEE when a customer's recall breaks instead of waiting to be told. The tenant
 * comes from the authenticated request (tenantAuth); nothing crosses tenants.
 * On the SaaS this gives per-customer failure visibility; on self-host it stays
 * on the operator's own server. No transcript content or file paths — just the
 * error class + a redacted message + CLI/OS/version.
 */
import express from 'express';
import { openPgPool, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import { isEntitled } from '../util/billing.js';

const router = express.Router();
const MAX_BATCH = 50;
/** The first `n` characters. A NUL or the half of a pair of surrogates is no valid JSONB, and one of them would refuse the whole batch. */
const clip = (s: unknown, n: number): string => (typeof s === 'string' ? Buffer.from(s.slice(0, n).replaceAll('\0', '')).toString() : '');

interface InEvent {
  ts?: number; kind?: string; tool?: string;
  cliVersion?: string; os?: string; deviceId?: string; message?: string;
  /** Anything else on the event is a measurement — see `measurements()`. */
  [k: string]: unknown;
}

/** Known non-measurement fields, so everything else can be kept generically. */
const ENVELOPE = new Set(['ts', 'kind', 'tool', 'cliVersion', 'os', 'deviceId', 'message']);

/**
 * The event's numeric/boolean measurements, bounded and type-checked.
 *
 * Strings are DROPPED rather than stored: the collector sends only numbers plus
 * a couple of enumerated classes, so a string arriving here is either a bug or
 * an attempt to smuggle free text into a channel that promises not to carry it.
 * The one exception is a short enum-shaped value (error class, tool), which is
 * length-capped.
 */
function measurements(e: InEvent): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(e)) {
    if (ENVELOPE.has(k) || n >= 32) continue;
    if (typeof v === 'number' && Number.isFinite(v)) { out[k] = v; n++; }
    else if (typeof v === 'boolean') { out[k] = v; n++; }
    else if (typeof v === 'string' && v.length <= 40) { out[k] = clip(v, 40); n++; }
  }
  return out;
}

// POST /api/client-events  { events: [{ kind, ts?, tool?, cliVersion?, os?, deviceId?, message? }] }
router.post('/', async (req, res) => {
  const tenant = req.tenant;
  if (!tenant) return res.status(401).json({ error: 'no tenant' });
  // PAYING TENANTS ONLY, enforced HERE and not merely requested of the client.
  //
  // The collector also gates itself (telemetry-consent.ts) so a free tenant's
  // data never leaves the machine, but that is an optimisation: the client is
  // software on someone else's computer and cannot be the boundary. A free or
  // lapsed tenant's events are dropped with 204 rather than 402 — this is
  // fire-and-forget telemetry, and an error would make a collector log a failure
  // about failing to report failures.
  if (!(await isEntitled(tenant))) return res.status(204).end();
  const events: InEvent[] = Array.isArray(req.body?.events) ? req.body.events.slice(0, MAX_BATCH) : [];
  if (!events.length) return res.json({ ok: true, ingested: 0 });
  // The client can't know its own device id — the id lives on the token, which
  // only the server can resolve. Stamp it here from the authenticated identity
  // (`device:<id>`), and prefer it over anything the body claims: every event
  // ingested before this was attributed to nobody, which made the whole table
  // useless for answering "which machine is broken?".
  const authDevice = req.authorDevice || (req.userId?.startsWith('device:') ? req.userId.slice('device:'.length) : '');
  try {
    const rows = events.filter((e) => clip(e?.kind, 64)).map((e) => ({
      ts: Number(e.ts) || Date.now(), kind: clip(e.kind, 64), tool: clip(e.tool, 64),
      cli_version: clip(e.cliVersion, 32), os: clip(e.os, 32), device_id: clip(authDevice, 64) || clip(e.deviceId, 64),
      message: clip(e.message, 2000), data: measurements(e),
    }));
    if (rows.length > 0) {
      await tenantQuery(
        await openPgPool(), tenant,
        `INSERT INTO client_events (tenant, ts, kind, tool, cli_version, os, device_id, message, data)
         SELECT $1, e.* FROM jsonb_to_recordset($2::jsonb)
           AS e(ts bigint, kind text, tool text, cli_version text, os text, device_id text, message text, data jsonb)`,
        [tenant, JSON.stringify(rows)],
      );
    }
    res.json({ ok: true, ingested: rows.length });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'client-events ingest failed' });
  }
});

// GET /api/client-events?limit=&kind=  — recent events for this tenant (operator view)
router.get('/', async (req, res) => {
  const tenant = req.tenant;
  if (!tenant) return res.status(401).json({ error: 'no tenant' });
  const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit ?? '100'), 10) || 100));
  const kind = typeof req.query.kind === 'string' ? req.query.kind : null;
  try {
    const pool = await openPgPool();
    const sql =
      `SELECT ts, kind, tool, cli_version, os, device_id, message, data
         FROM client_events WHERE tenant=$1 ${kind ? 'AND kind=$2' : ''}
        ORDER BY ts DESC LIMIT ${limit}`;
    const r = await tenantQuery(pool, tenant, sql, kind ? [tenant, kind] : [tenant]);
    res.json({ events: r.rows });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'client-events list failed' });
  }
});

// DELETE /api/client-events?kind=<kind>  — purge this tenant's events of one
// kind (e.g. test/validation rows). Requires an explicit kind so a stray call
// can't wipe the whole log.
router.delete('/', async (req, res) => {
  const tenant = req.tenant;
  if (!tenant) return res.status(401).json({ error: 'no tenant' });
  const kind = typeof req.query.kind === 'string' ? req.query.kind : '';
  if (!kind) return res.status(400).json({ error: 'kind query param required (refusing to wipe all events)' });
  try {
    const pool = await openPgPool();
    const r = await tenantQuery(pool, tenant, `DELETE FROM client_events WHERE tenant=$1 AND kind=$2`, [tenant, kind]);
    res.json({ ok: true, deleted: r.rowCount ?? 0 });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'client-events delete failed' });
  }
});

export default router;
