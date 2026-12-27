/**
 * The clients of Postgres and Redis that the process gave to the stores.
 *
 * The engine builds no client. The process that opens a Postgres store gives
 * the builders first: the server gives the ones of the data module of the
 * platform (packages/server/src/data/clients.ts), and the tests give a plain
 * driver (test/pg-driver.ts). The CLI uses SQLite and gives none.
 *
 * The registry is on globalThis. A process can hold two copies of this file,
 * and both must see the same clients.
 */
export interface StoreClients {
  /** Build a pool of node-postgres for `url`, with no statement timeout. BIGINT columns give numbers. */
  pgPool(url: string, options: { max: number }): any | Promise<any>;
  /** The shared Redis client, or null when the process has no Redis. */
  redis?(): any | null;
}

const KEY = Symbol.for('chat-recall.store-clients');
const holder = globalThis as unknown as Record<symbol, StoreClients | undefined>;

export function setStoreClients(clients: StoreClients | undefined): void {
  holder[KEY] = clients;
}

/** The builder of Postgres pools. It throws when the process gave none. */
export function pgPoolBuilder(): StoreClients['pgPool'] {
  const clients = holder[KEY];
  if (!clients) throw new Error('Postgres: no client is registered. Call setStoreClients() before the first store opens.');
  return clients.pgPool;
}

/** The shared Redis client, or null. */
export function sharedRedis(): any | null {
  return holder[KEY]?.redis?.() ?? null;
}
