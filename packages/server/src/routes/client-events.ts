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
 *
 * Each event goes to NATS and then to ClickHouse, and Postgres keeps the last
 * state of each device (data/client-events.ts). The table client_events gets the
 * event too, because the cockpit reads its rows there.
 */
import express from 'express';
import { openPgPool } from '@chat-recall/engine/core/store/pg-pool.js';
import { deleteEvents, recentEvents, saveEvents, type ClientEvent } from '../data/client-events.js';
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
  const accepted: ClientEvent[] = [];
  const now = Date.now();
  for (const e of events) {
    // The kind is a part of the subject of the stream, which has letters, digits, `_` and `-`.
    const kind = clip(e?.kind, 64).replace(/[^\w-]+/g, '_');
    if (!kind) continue;
    accepted.push({
      // A clock that runs ahead would hold the state of the device at a time that no later report reaches.
      ts: Number(e.ts) > 0 && Number(e.ts) <= now ? Math.trunc(Number(e.ts)) : now,
      kind,
      tool: clip(e.tool, 64),
      cli_version: clip(e.cliVersion, 32),
      os: clip(e.os, 32),
      device_id: clip(authDevice, 64) || clip(e.deviceId, 64),
      message: clip(e.message, 2000),
      data: measurements(e),
    });
  }
  try {
    if (accepted.length > 0) await saveEvents(await openPgPool(), tenant, accepted);
    res.json({ ok: true, ingested: accepted.length });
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
    res.json({ events: await recentEvents(await openPgPool(), tenant, limit, kind) });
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
    res.json({ ok: true, deleted: await deleteEvents(await openPgPool(), tenant, kind) });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'client-events delete failed' });
  }
});

export default router;
