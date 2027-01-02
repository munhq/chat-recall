/**
 * The bootstrap seeds toolkit_presence for each tenant that has no presence yet.
 *
 * Every existing toolkit row gets presence for the devices recorded on it, so a
 * device that has not sent an inventory yet keeps its items. A seed on every
 * boot would put back presence that a device has since removed, and the row
 * would never be deleted. Runs on its own scratch database, because the seed
 * happens only where the table does not exist yet.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';

import { PG_SCHEMA } from './pg-schema.js';
import { applySchemaWithRetry, fillChunkTotals } from './pg-pool.js';
import { pgAdminUrl, pgTestUrl } from '../../test-support/pg-urls.js';
import { canOpenPostgres, openMemoryPostgres } from '../../../../../test/memory-postgres.js';

const PG_URL = pgTestUrl();
let scratch: pg.Pool;
let scratchUrl = '';
let scratchAdminUrl = '';

/** One server boot: the bootstrap schema, applied as the app role. The store
 *  applies it once per process, and a real boot is a new process. */
const boot = async (schema = PG_SCHEMA) => {
  const app = new pg.Client({ connectionString: scratchUrl });
  await app.connect();
  try {
    await applySchemaWithRetry((sql) => app.query(sql), schema);
    await fillChunkTotals(app);
  } finally { await app.end(); }
};
const presence = async () =>
  (await scratch.query(`SELECT source_type, id, device FROM toolkit_presence ORDER BY 1, 2, 3`)).rows;

let close: () => Promise<void> = async () => {};

/** An empty database that the role of the store owns, which is the production shape. */
async function emptyDatabase(owner: string): Promise<{ app: string; admin: string }> {
  const extensions = (admin: pg.Pool) => admin.query(['vector', 'pg_trgm', 'btree_gin'].map((name) => `CREATE EXTENSION IF NOT EXISTS ${name}`).join('; '));
  if (canOpenPostgres) {
    const own = await openMemoryPostgres();
    close = () => own.stop();
    await own.pg.exec(`CREATE ROLE "${owner}" LOGIN; ALTER DATABASE postgres OWNER TO "${owner}"`);
    const admin = new pg.Pool({ connectionString: own.url, max: 1 });
    try { await extensions(admin); } finally { await admin.end(); }
    return { app: own.urlOf(owner), admin: own.url };
  }
  const name = `cr_seed_probe_${process.pid}`;
  const server = new pg.Pool({ connectionString: pgAdminUrl(), max: 1 });
  close = async () => {
    // PostgreSQL waits up to 5 s for the connections that close now. With FORCE it ended one of them, and that
    // error (57P01) failed the run.
    await server.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await server.end();
  };
  await server.query(`DROP DATABASE IF EXISTS ${name}`);
  await server.query(`CREATE DATABASE ${name} OWNER "${owner}"`);
  const at = (url: string) => Object.assign(new URL(url), { pathname: `/${name}` }).toString();
  const admin = new pg.Pool({ connectionString: at(pgAdminUrl()!), max: 1 });
  try { await extensions(admin); } finally { await admin.end(); }
  return { app: at(PG_URL!), admin: at(pgAdminUrl()!) };
}

beforeAll(async () => {
  if (!PG_URL) return;
  const urls = await emptyDatabase(decodeURIComponent(new URL(PG_URL).username));
  scratchUrl = urls.app;
  scratchAdminUrl = urls.admin;
  scratch = new pg.Pool({ connectionString: urls.admin, max: 1 });
}, 60_000);

afterAll(async () => {
  await scratch?.end();
  await close();
});

const pgTest = PG_URL ? test : test.skip;

describe('toolkit_presence seed', () => {
  pgTest('an empty table is seeded from the devices each row records, and a seeded one is not', async () => {
    await boot();
    // Back to the state before this release: the item rows exist, presence not.
    // The rows have an author, as every production row does: author_visibility
    // hides those from a boot that sets no viewer, and the first production
    // seed read 0 rows that way.
    await scratch.query(`DELETE FROM toolkit_presence`);
    await scratch.query(`INSERT INTO tenants (tenant, created_at) VALUES ('acme', 1), ('globex', 1) ON CONFLICT DO NOTHING`);
    await scratch.query(`INSERT INTO memory_metadata (tenant, id, source_type, title, indexed_at, author_sub, author_device, extra_json) VALUES
      ('acme', 'claude_mcp_a', 'mcp', 'a', 1, 'user-1', 'laptop', '{"syncedDeviceId":"desktop"}'),
      ('acme', 'claude_skill_b', 'skill', 'b', 1, 'user-1', 'laptop', 'not json at all'),
      ('acme', 'plan_c', 'plan', 'c', 1, 'user-1', 'laptop', '{}'),
      ('globex', 'claude_mcp_g', 'mcp', 'g', 1, 'user-2', 'tablet', '{}')`);
    // globex is past its seed: it already has presence, for another device.
    await scratch.query(`INSERT INTO toolkit_presence (tenant, source_type, id, device, seen_at) VALUES ('globex', 'mcp', 'claude_mcp_g', 'phone', 1)`);

    await boot();
    // Both recorded devices for the MCP row, the first uploader for the skill
    // row whose extra is not JSON, nothing for a plan, and globex untouched.
    expect(await presence()).toEqual([
      { source_type: 'mcp', id: 'claude_mcp_a', device: 'desktop' },
      { source_type: 'mcp', id: 'claude_mcp_a', device: 'laptop' },
      { source_type: 'mcp', id: 'claude_mcp_g', device: 'phone' },
      { source_type: 'skill', id: 'claude_skill_b', device: 'laptop' },
    ]);

    // A device removes its presence, then the server boots again.
    await scratch.query(`DELETE FROM toolkit_presence WHERE device = 'desktop'`);
    await boot();
    expect(await presence()).toEqual([
      { source_type: 'mcp', id: 'claude_mcp_a', device: 'laptop' },
      { source_type: 'mcp', id: 'claude_mcp_g', device: 'phone' },
      { source_type: 'skill', id: 'claude_skill_b', device: 'laptop' },
    ]);

    const policies = (await scratch.query(`SELECT policyname FROM pg_policies WHERE tablename = 'toolkit_presence'`)).rows;
    expect(policies.map((p: { policyname: string }) => p.policyname)).toContain('tenant_isolation');
  }, 60_000);
});

describe('toolkit_items seed', () => {
  pgTest('the first start of this version fills the table, and a later start keeps it', async () => {
    await boot();
    await scratch.query(`INSERT INTO tenants (tenant, created_at) VALUES ('initech', 1), ('umbrella', 1) ON CONFLICT DO NOTHING`);
    // Back to a database of the version before: the items exist, the table and its triggers do not.
    await scratch.query(`DROP TRIGGER toolkit_item_added ON memory_metadata; DROP TRIGGER toolkit_item_changed ON memory_metadata;
      DROP TRIGGER toolkit_item_deleted ON memory_metadata; DROP TABLE toolkit_items`);
    await scratch.query(`INSERT INTO memory_metadata (tenant, id, source_type, title, mtime, indexed_at, author_sub, extra_json) VALUES
      ('initech', 'skill_a', 'skill', 'a', 5, 2, 'user-1', 'not json at all'),
      ('initech', 'command_b', 'command', 'b', 6, 2, 'user-1', '{"commandName":"from-text","syncedDeviceId":"laptop"}'),
      ('initech', 'plan_c', 'plan', 'c', 7, 2, 'user-1', '{}'),
      ('umbrella', 'hook_d', 'hook', 'd', 8, 2, NULL, '{"readonly":true}')`);
    await boot();
    const items = async () => (await scratch.query(
      `SELECT tenant, id, name, tool, device, readonly, mtime::int, author_sub FROM toolkit_items WHERE tenant IN ('initech', 'umbrella') ORDER BY id`)).rows;
    const filled = [
      { tenant: 'initech', id: 'command_b', name: 'from-text', tool: 'claude', device: 'laptop', readonly: false, mtime: 6, author_sub: 'user-1' },
      { tenant: 'umbrella', id: 'hook_d', name: 'd', tool: 'claude', device: '', readonly: true, mtime: 8, author_sub: null },
      { tenant: 'initech', id: 'skill_a', name: 'a', tool: 'claude', device: '', readonly: false, mtime: 5, author_sub: 'user-1' },
    ];
    expect(await items()).toEqual(filled);

    await scratch.query(`DELETE FROM memory_metadata WHERE id = 'hook_d'`);
    await boot();
    expect(await items()).toEqual(filled.filter((row) => row.id !== 'hook_d'));

    const policies = (await scratch.query(`SELECT policyname FROM pg_policies WHERE tablename = 'toolkit_items' ORDER BY 1`)).rows;
    expect(policies.map((p: { policyname: string }) => p.policyname)).toEqual(['author_visibility', 'tenant_isolation']);
  }, 60_000);
});

describe('chunk_totals first fill (#79)', () => {
  const wrong = async () => (await scratch.query(`SELECT t.tenant, w.* FROM tenants t CROSS JOIN LATERAL chunk_totals_wrong(t.tenant) w`)).rows;
  const owners = async () => (await scratch.query(`SELECT item_id, author_sub, project_id, chunks FROM item_chunks WHERE tenant = 'hooli' ORDER BY 1`)).rows;
  const chunk = (tenant: string, id: string, item: string, rest = `false, false, 'words'`) =>
    `INSERT INTO memory_chunks (tenant, chunk_id, item_id, source_type, chunk_type, author_sub, has_vector, trivial, text) VALUES ('${tenant}', '${id}', '${item}', 'session', 'user', 'user-1', ${rest})`;

  pgTest('the stored chunks and the writes during the fill are each counted one time', async () => {
    await boot();
    await scratch.query(`INSERT INTO tenants (tenant, created_at) VALUES ('hooli', 1), ('vandelay', 1) ON CONFLICT DO NOTHING`);
    await scratch.query(`INSERT INTO memory_metadata (tenant, id, source_type, title, indexed_at, author_sub, project_id) VALUES
      ('hooli', 'a', 'session', 'a', 1, 'user-1', 'p1'), ('hooli', 'b', 'session', 'b', 1, NULL, 'p2')`);
    // Chunks of the version before: no trigger counts them.
    await scratch.query(`ALTER TABLE memory_chunks DISABLE TRIGGER USER`);
    await scratch.query([chunk('hooli', 'a1', 'a'), chunk('hooli', 'a2', 'a', `true, false, 'words'`), chunk('hooli', 'b1', 'b', `false, true, 'words'`),
      chunk('hooli', 'b2', 'b', `false, false, ''`), chunk('hooli', 'c1', 'c'), chunk('hooli', 'gone1', 'gone'), chunk('vandelay', 'v1', 'v')].join(';'));
    await scratch.query(`ALTER TABLE memory_chunks ENABLE TRIGGER USER`);
    expect((await wrong()).length).toBeGreaterThan(0);

    // An old server writes between the triggers and the fill: a new chunk, a vector and a delete.
    await scratch.query(chunk('hooli', 'a3', 'a'));
    await scratch.query(`UPDATE memory_chunks SET has_vector = true WHERE tenant = 'hooli' AND chunk_id = 'a1'`);
    await scratch.query(`DELETE FROM memory_chunks WHERE tenant = 'hooli' AND item_id = 'gone'`);
    // One more write is open when the fill starts. On a PostgreSQL in memory the fill waits for its end. On a server both run
    // at the same time, and the write ends after the read of the fill.
    const late = new pg.Client({ connectionString: scratchAdminUrl });
    await late.connect();
    await late.query('BEGIN');
    await late.query(chunk('hooli', 'b3', 'b'));
    await late.query(`UPDATE memory_metadata SET author_sub = 'user-2' WHERE tenant = 'hooli' AND id = 'a'`);
    // The schema is in place, so this start does only the fill.
    const start = boot('SELECT 1');
    await new Promise((done) => setTimeout(done, 500));
    await late.query('COMMIT');
    await late.end();
    await start;

    expect(await wrong()).toEqual([]);
    const filled = [
      { item_id: 'a', author_sub: 'user-2', project_id: 'p1', chunks: 3 },
      { item_id: 'b', author_sub: null, project_id: 'p2', chunks: 3 },
      { item_id: 'c', author_sub: 'user-1', project_id: null, chunks: 1 },
    ];
    expect(await owners()).toEqual(filled);
    expect((await scratch.query(`SELECT tenant FROM chunk_totals_filled WHERE tenant IN ('hooli', 'vandelay') ORDER BY 1`)).rows).toEqual([{ tenant: 'hooli' }, { tenant: 'vandelay' }]);

    // A start that ended before its mark runs the fill again, and adds nothing.
    await scratch.query(`DELETE FROM chunk_totals_filled`);
    await boot();
    expect(await wrong()).toEqual([]);
    expect(await owners()).toEqual(filled);
  }, 60_000);
});
