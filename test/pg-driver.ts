/**
 * The Postgres client of the tests: node-postgres alone, with the settings of
 * the server (packages/server/src/data/clients.ts). The engine tests run on a
 * public CI with no access to the data module of the platform.
 *
 * `pg` loads at the first pool, so a test file with no Postgres does not load it.
 */
import { setStoreClients } from '../packages/engine/src/core/store/clients.js';

setStoreClients({
  async pgPool(url, { max }) {
    const { default: pg } = await import('pg');
    pg.types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)) as unknown as string);
    return new pg.Pool({ connectionString: url, max, statement_timeout: 0 });
  },
});
