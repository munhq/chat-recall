/**
 * The migration 0020 on a database where another role owns one of its tables.
 *
 * In production another role owns session_tombstones_bak_20261114. The step
 * failed with "must be owner of table", and no new server started. The whole
 * test runs in one transaction that it rolls back.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { describe, expect, test } from 'vitest';
import { pgAdminUrl, pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';

const url = pgTestUrl();
if (!url) console.warn('classify-tables.pg.test.ts skipped: DATABASE_URL is not set');
const SQL = readFileSync(new URL('../../cloud/migrations/0020_classify_legacy_tables.sql', import.meta.url), 'utf8');

// The admin role: the test makes a role of its own, which the role of the server may not do.
describe.skipIf(!url)('migration 0020', () => {
  test('it comments the tables of its role and goes on past a table of another role', async () => {
    const client = new pg.Client({ connectionString: pgAdminUrl() });
    await client.connect();
    const notices: string[] = [];
    client.on('notice', (n) => { notices.push(n.message ?? ''); });
    const role = `classify_${randomUUID().replace(/-/g, '')}`;
    const comment = async (table: string) =>
      (await client.query(`SELECT obj_description(to_regclass($1), 'pg_class') AS text`, [`public.${table}`])).rows[0].text;
    try {
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`GRANT ${role} TO CURRENT_USER`);
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
      await client.query('CREATE TABLE IF NOT EXISTS public.session_tombstones_bak_20261114 (id int)');
      await client.query('DROP TABLE IF EXISTS public.pool_stats');
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query('CREATE TABLE public.pool_stats (id int)');

      await client.query(SQL);

      expect(await comment('pool_stats')).toMatch(/^data-class: analytics/);
      expect(await comment('session_tombstones_bak_20261114')).toBeNull();
      expect(notices).toContain('no comment on session_tombstones_bak_20261114: another role owns it');
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});
