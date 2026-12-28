/**
 * The job that stores the evidence of a code project from before its column (issue #86).
 *
 * The recommendations of all projects read the stored evidence only. So a
 * project with none is not in their answer until this job has run. The suite
 * runs on a local file always, and on Postgres when DATABASE_URL is set.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import { buildRecommendations } from '@chat-recall/engine/core/code/recommendations.js';
import { createStore, type StorageDriver } from '@chat-recall/engine/core/store/index.js';
import { fillEvidenceAllTenants, fillEvidenceOfTenant } from './evidence-fill.js';

const PG_URL = process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
const [OLD, NEW] = ['git:github.com/acme/old', 'git:github.com/acme/new'];
let seq = 0;

interface Harness {
  store: StorageDriver;
  tenant: string;
  /** Take the evidence of a project away, as in a database from before the column. */
  forget: (projectId: string) => Promise<void>;
  close: () => Promise<void>;
}

async function sqlite(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'cr-evidence-'));
  const sqlitePath = join(dir, 't.db');
  const store = await createStore({ sqlitePath });
  return {
    store,
    tenant: 'default',
    forget: async (projectId) => {
      const db = new Database(sqlitePath);
      db.prepare('UPDATE code_projects SET evidence_json = NULL WHERE project_id = ?').run(projectId);
      db.close();
    },
    close: async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

async function onTenant<T>(tenant: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  try {
    await client.query(`SELECT set_config('app.tenant', $1, false), set_config('app.viewer', '*', false)`, [tenant]);
    return await work(client);
  } finally {
    await client.end();
  }
}

async function postgres(): Promise<Harness> {
  const tenant = `evidence_${++seq}_${process.pid}`;
  const store = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant } as never);
  return {
    store,
    tenant,
    forget: async (projectId) => {
      const r = await onTenant(tenant, (c) => c.query('UPDATE code_projects SET evidence = NULL WHERE tenant = $1 AND project_id = $2', [tenant, projectId]));
      expect(r.rowCount).toBe(1);
    },
    close: () => store.close(),
  };
}

/** Write the index of a project as the route does. */
async function index(store: StorageDriver, projectId: string): Promise<void> {
  await store.upsertCodeProject({
    projectId, rootPath: '/home/user/code/example', fileCount: 9, symbolCount: 90, langs: { typescript: 9 },
    health: { score: 60, aiAuthoredPct: 0.9 }, lastIndexedAt: 1000,
    map: { nodes: [], edges: [], buckets: { god_modules: [], stable_cores: [], unstable_drivers: [], islands: [], cycles: [['a.ts', 'b.ts', 'a.ts']] } },
  } as never);
  await store.replaceCodeFindings(projectId, [
    { category: 'security', severity: 'critical', rule: 'secret', file: 'a.ts', line: 1, title: 'A secret' },
    { category: 'duplication', severity: 'medium', rule: 'copy', file: 'b.ts', line: 2, title: 'A copy' },
  ] as never);
  await store.replaceCodeHotspots(projectId, [1, 2, 3, 4].map((n) => ({ file: `h${n}.ts`, churn: n, complexity: n, score: n })) as never);
}

const signalOf = async (store: StorageDriver, projectId: string) =>
  (await store.codeProjectSignals()).find((s) => s.project.projectId === projectId);

for (const [name, open] of [['sqlite', sqlite], ...(PG_URL ? [['postgres', postgres] as const] : [])] as const) {
  describe(`evidence fill [${name}]`, () => {
    let h: Harness;
    beforeEach(async () => {
      h = await open();
      for (const id of [OLD, NEW]) await index(h.store, id);
    });
    afterEach(() => h.close());

    test('a project from before the column gets the evidence that a write of its index gives', async () => {
      const written = await signalOf(h.store, OLD);
      await h.forget(OLD);
      expect(await signalOf(h.store, OLD)).toBeUndefined();

      expect(await fillEvidenceOfTenant(h.store)).toEqual({ filled: 1, failed: 0 });

      const filled = await signalOf(h.store, OLD);
      expect(filled).toEqual(written);
      expect(filled).toMatchObject({ criticalSecurity: 1, hotspotCount: 4, summary: { total: 2 } });
      const whole = buildRecommendations({
        project: (await h.store.getCodeProject(OLD))!, summary: await h.store.codeFindingsSummary(OLD),
        findings: await h.store.listCodeFindings(OLD, { limit: 500 }), hotspots: await h.store.listCodeHotspots(OLD, 50),
      });
      expect(whole.length).toBeGreaterThan(2);
      expect(buildRecommendations(filled!)).toEqual(whole);
    });

    test('a second pass finds no project', async () => {
      await h.forget(OLD);
      await fillEvidenceOfTenant(h.store);
      expect(await fillEvidenceOfTenant(h.store)).toEqual({ filled: 0, failed: 0 });
      expect(await h.store.fillCodeEvidence(OLD)).toBe(false);
    });

    test('a write of an index before the job leaves the project to the job', async () => {
      await h.forget(OLD);
      await index(h.store, OLD);
      expect(await h.store.codeProjectsWithoutEvidence()).toEqual([OLD]);
      expect(await fillEvidenceOfTenant(h.store)).toEqual({ filled: 1, failed: 0 });
      expect(await signalOf(h.store, OLD)).toBeDefined();
    });

    test('one project that fails does not stop the others', async () => {
      await h.forget(OLD);
      await h.forget(NEW);
      const store = {
        codeProjectsWithoutEvidence: () => h.store.codeProjectsWithoutEvidence(),
        fillCodeEvidence: async (id: string) => { if (id === OLD) throw new Error('broken'); return h.store.fillCodeEvidence(id); },
      };
      expect(await fillEvidenceOfTenant(store)).toEqual({ filled: 1, failed: 1 });
      expect(await h.store.codeProjectsWithoutEvidence()).toEqual([OLD]);
    });
  });
}

describe.skipIf(!PG_URL)('evidence fill of every tenant [postgres]', () => {
  test('the job fills the projects of each tenant, and waits for a write of the project', async () => {
    const [one, two] = [await postgres(), await postgres()];
    try {
      for (const h of [one, two]) { await index(h.store, OLD); await h.forget(OLD); }
      // A write of the findings is open: it holds the row of the project, and its rows are not visible yet.
      const filling = await onTenant(one.tenant, async (c) => {
        await c.query('BEGIN');
        await c.query('DELETE FROM code_findings WHERE tenant = $1 AND project_id = $2', [one.tenant, OLD]);
        await c.query('UPDATE code_projects SET evidence = evidence WHERE tenant = $1 AND project_id = $2', [one.tenant, OLD]);
        const run = one.store.fillCodeEvidence(OLD);
        await new Promise((done) => setTimeout(done, 200));
        await c.query('COMMIT');
        return run;
      });
      expect(filling).toBe(true);
      expect(await signalOf(one.store, OLD)).toMatchObject({ criticalSecurity: 0, summary: { total: 0 } });

      expect(await two.store.codeProjectsWithoutEvidence()).toEqual([OLD]);
      const leases = { claim: async (_scope: string, names: string[]) => names, held: async () => ['evidence-fill'], release: async () => {} };
      const env = process.env.CHAT_RECALL_STORAGE;
      process.env.CHAT_RECALL_STORAGE = 'postgres';
      try {
        expect(await fillEvidenceAllTenants({ leases: leases as never })).toMatchObject({ failed: 0 });
      } finally {
        if (env === undefined) delete process.env.CHAT_RECALL_STORAGE; else process.env.CHAT_RECALL_STORAGE = env;
      }
      expect(await two.store.codeProjectsWithoutEvidence()).toEqual([]);
      expect(await signalOf(two.store, OLD)).toMatchObject({ criticalSecurity: 1 });
    } finally {
      await one.close();
      await two.close();
    }
  });
});
