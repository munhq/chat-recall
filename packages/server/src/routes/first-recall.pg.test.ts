/**
 * First-run checklist, end to end.
 *
 * The four steps the Overview plate shows come from four different places:
 * device tokens (control plane), synced sessions and the tools that reported
 * them (status and sync-config), and the first search (the first-recall
 * marker). This file checks that the markers are recorded where a search finds
 * something, that the read behind `/api/me` answers the marker, and that the checklist
 * rule — four open items for a new account, all four done after a device, a
 * sync and a search, plate gone — holds on real data.
 *
 * Runs in this order on one Postgres control plane, with no HTTP client and no
 * browser: the derivation is the same function the client renders
 * (packages/server/client/src/services/first-run.ts), imported directly.
 *
 * Gated on DATABASE_URL.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createControlPlane, type ControlPlane } from '@chat-recall/engine/core/store/control-plane.js';
import { pgAdminUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { FIRST_RECALL_KEY, loadMembershipsWithFirstRecall, recordFirstRecall } from '../util/first-recall.js';
import { deriveFirstRun, firstRunDone, firstRunSearchExamples } from '../../client/src/services/first-run';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const OWNER = `first_run_owner_${Date.now()}`;

(PG_URL ? describe : describe.skip)('the first-run checklist', () => {
  let admin: any;
  let cp: ControlPlane;
  let TENANT: string;
  const marker = async () => (await loadMembershipsWithFirstRecall(OWNER)).firstRecallAt;

  const savedStorage = process.env.CHAT_RECALL_STORAGE;

  beforeAll(async () => {
    // recordFirstRecall opens the control plane of the environment, as the server does.
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    admin = new pg.Pool({ connectionString: pgAdminUrl() });
    cp = await createControlPlane({ backend: 'postgres', databaseUrl: PG_URL as string });
    TENANT = (await cp.createTeam('First Run', OWNER)).slug;
  }, 30_000);

  afterAll(async () => {
    try { await cp.deleteTenant(TENANT); } catch { /* best effort */ }
    await cp?.close().catch(() => {});
    await admin?.end();
    if (savedStorage === undefined) delete process.env.CHAT_RECALL_STORAGE; else process.env.CHAT_RECALL_STORAGE = savedStorage;
  });

  test('a new account has no marker, so the checklist shows four open steps', async () => {
    expect(await marker()).toBeNull();
    const items = deriveFirstRun({ devices: [], sessions: 0, tools: [], firstRecallAt: null, projects: [] });
    expect(items).toHaveLength(4);
    expect(items.every((i) => i.state === 'open')).toBe(true);
    expect(firstRunDone(items)).toBe(false);
  });

  test('a search that finds something writes the marker, once', async () => {
    const first = await recordFirstRecall(TENANT);
    expect(first).toBeGreaterThan(0);
    // The row is the visible evidence: the control plane's setting table,
    // keyed by tenant, not a value only this process remembers.
    const row = await admin.query('SELECT value FROM tenant_settings WHERE tenant = $1 AND key = $2', [TENANT, FIRST_RECALL_KEY]);
    expect(row.rows).toHaveLength(1);
    expect(Number(row.rows[0].value)).toBe(first);
    // A second search reads the row and leaves the timestamp where it was.
    expect(await recordFirstRecall(TENANT)).toBe(first);
    expect(await marker()).toBe(first);
    const after = await admin.query('SELECT count(*)::int AS n FROM tenant_settings WHERE tenant = $1 AND key = $2', [TENANT, FIRST_RECALL_KEY]);
    expect(after.rows[0].n).toBe(1);
  });

  test('after a device, a sync and a search all four are done and the plate is gone', async () => {
    const firstRecallAt = await marker();
    const items = deriveFirstRun({
      devices: ['laptop'],
      sessions: 12,
      tools: ['claude'],
      firstRecallAt,
      projects: ['acme/app'],
    });
    expect(items.map((i) => i.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(firstRunDone(items)).toBe(true);
    // The search row is the gate: with the other three done and the marker
    // unset, the plate stays.
    const beforeSearch = deriveFirstRun({ devices: ['laptop'], sessions: 12, tools: ['claude'], firstRecallAt: null, projects: [] });
    expect(beforeSearch.map((i) => i.state)).toEqual(['done', 'done', 'done', 'open']);
    expect(firstRunDone(beforeSearch)).toBe(false);
  });

  test('the example queries name the account own project', () => {
    expect(firstRunSearchExamples(['acme/app'])).toEqual(['acme/app', 'error', 'config']);
  });
});
