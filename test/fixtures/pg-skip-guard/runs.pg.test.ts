import pg from 'pg';
import { expect, test } from 'vitest';

test('the database applies row-level security to the role and has pgvector', async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT rolsuper OR rolbypassrls AS exempt, '[1,2]'::vector <-> '[1,4]'::vector AS distance FROM pg_roles WHERE rolname = current_user`);
    expect(rows).toEqual([{ exempt: false, distance: 2 }]);
  } finally {
    await client.end();
  }
});
