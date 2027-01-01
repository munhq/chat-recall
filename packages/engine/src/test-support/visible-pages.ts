import { openPgPool } from '../core/store/pg-pool.js';
import { pgAdminUrl } from './pg-urls.js';

/** The scans of a plan. */
const leaves = (plan: any): any[] => (plan.Plans ? plan.Plans.flatMap(leaves) : [plan]);

/**
 * Vacuum the tables until the rows of the tenant are on pages that the visibility map names.
 *
 * VACUUM leaves a page out until the commit of its rows is in the log on the disk, and while a
 * transaction of another test file is older than its rows. An index-only scan reads the table once
 * for each row of such a page. On 2027-01-01 a wait for 90 % of the pages of the whole table let a
 * list of 10,000 sessions read 2,240 blocks, and it reads about 1,000 when its pages are visible.
 *
 * The scan that counts here runs as the privileged role: the policies read columns that the index
 * does not hold, and a scan that reads the table gives no count.
 */
export async function vacuumUntilVisible(tenant: string, tables: string[]): Promise<void> {
  const client = await (await openPgPool(pgAdminUrl()!)).connect();
  try {
    await client.query('SET enable_seqscan = off');
    await client.query('SET enable_bitmapscan = off');
    await client.query('SET max_parallel_workers_per_gather = 0');
    const counts = tables.map((table) => `SELECT count(*) FROM ${table} WHERE tenant = $1`).join(' UNION ALL ');
    for (;;) {
      await client.query(`VACUUM ANALYZE ${tables.join(', ')}`);
      const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${counts}`, [tenant]);
      const scans = leaves(rows[0]['QUERY PLAN'][0].Plan);
      const other = scans.find((scan) => scan['Heap Fetches'] === undefined);
      if (other) throw new Error(`the count of ${other['Relation Name']} is no index-only scan: ${other['Node Type']}`);
      if (scans.every((scan) => scan['Heap Fetches'] <= 0.01 * scan['Actual Rows'])) break;
      await new Promise((done) => setTimeout(done, 100));
    }
  } finally {
    await client.query('RESET ALL');
    client.release();
  }
}
