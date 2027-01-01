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
import { applySchemaWithRetry } from './pg-pool.js';
import { pgAdminUrl, pgTestUrl } from '../../test-support/pg-urls.js';

const PG_URL = pgTestUrl();
const DB = `cr_seed_probe_${process.pid}`;
let admin: pg.Pool;
let scratch: pg.Pool;
let scratchUrl = '';

/** One server boot: the bootstrap schema, applied as the app role. The store
 *  applies it once per process, and a real boot is a new process. */
const boot = async () => {
  const app = new pg.Client({ connectionString: scratchUrl });
  await app.connect();
  try { await applySchemaWithRetry((sql) => app.query(sql), PG_SCHEMA); } finally { await app.end(); }
};
const presence = async () =>
  (await scratch.query(`SELECT source_type, id, device FROM toolkit_presence ORDER BY 1, 2, 3`)).rows;

beforeAll(async () => {
  if (!PG_URL) return;
  admin = new pg.Pool({ connectionString: pgAdminUrl(), max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  // Owned by the role the store connects as, which is the production shape.
  const owner = decodeURIComponent(new URL(PG_URL).username);
  await admin.query(`CREATE DATABASE ${DB} OWNER "${owner}"`);
  const u = new URL(pgAdminUrl()!); u.pathname = `/${DB}`;
  const adminScratch = new pg.Pool({ connectionString: u.toString(), max: 1 });
  await adminScratch.query(`CREATE EXTENSION IF NOT EXISTS vector`).catch(() => {});
  await adminScratch.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`).catch(() => {});
  await adminScratch.query(`CREATE EXTENSION IF NOT EXISTS btree_gin`).catch(() => {});
  await adminScratch.end();
  const t = new URL(PG_URL); t.pathname = `/${DB}`;
  scratchUrl = t.toString();
  u.pathname = `/${DB}`;
  scratch = new pg.Pool({ connectionString: u.toString(), max: 1 });
}, 60_000);

afterAll(async () => {
  await scratch?.end();
  if (admin) {
    // PostgreSQL waits up to 5 s for the connections that close now. With FORCE it ended one of them, and that
    // error (57P01) failed the run.
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {});
    await admin.end();
  }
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
    // The head of the skill is valid, so the fill takes it for the text. The head of the command is old.
    await scratch.query(`INSERT INTO memory_metadata (tenant, id, source_type, title, mtime, indexed_at, author_sub, extra_json, extra_head, extra_head_at) VALUES
      ('initech', 'skill_a', 'skill', 'a', 5, 2, 'user-1', 'not json at all', '{"skillName":"from-head","tool":"codex"}', 2),
      ('initech', 'command_b', 'command', 'b', 6, 2, 'user-1', '{"commandName":"from-text","syncedDeviceId":"laptop"}', '{"commandName":"old"}', 1),
      ('initech', 'plan_c', 'plan', 'c', 7, 2, 'user-1', '{}', NULL, NULL),
      ('umbrella', 'hook_d', 'hook', 'd', 8, 2, NULL, '{"readonly":true}', NULL, NULL)`);
    await boot();
    const items = async () => (await scratch.query(
      `SELECT tenant, id, name, tool, device, readonly, mtime::int, author_sub FROM toolkit_items WHERE tenant IN ('initech', 'umbrella') ORDER BY id`)).rows;
    const filled = [
      { tenant: 'initech', id: 'command_b', name: 'from-text', tool: 'claude', device: 'laptop', readonly: false, mtime: 6, author_sub: 'user-1' },
      { tenant: 'umbrella', id: 'hook_d', name: 'd', tool: 'claude', device: '', readonly: true, mtime: 8, author_sub: null },
      { tenant: 'initech', id: 'skill_a', name: 'from-head', tool: 'codex', device: '', readonly: false, mtime: 5, author_sub: 'user-1' },
    ];
    expect(await items()).toEqual(filled);

    await scratch.query(`DELETE FROM memory_metadata WHERE id = 'hook_d'`);
    await boot();
    expect(await items()).toEqual(filled.filter((row) => row.id !== 'hook_d'));

    const policies = (await scratch.query(`SELECT policyname FROM pg_policies WHERE tablename = 'toolkit_items' ORDER BY 1`)).rows;
    expect(policies.map((p: { policyname: string }) => p.policyname)).toEqual(['author_visibility', 'tenant_isolation']);
  }, 60_000);
});
