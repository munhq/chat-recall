/**
 * The clients of Postgres and Redis of this server, from the data module of the
 * platform (`@munhq/data-kit`). It is the one file that builds a client.
 *
 * The import registers the clients for the stores of the engine, so server.ts
 * imports this file before each file that can open a store.
 */
import pg from 'pg';
import { connectPool } from '@munhq/data-kit/pg';
import { createRedis } from '@munhq/data-kit/redis';
import { setStoreClients } from '@chat-recall/engine/core/store/clients.js';

let int8Parsed = false;

/**
 * One pool. The boot, the workers and the requests share it, so its queries can
 * run outside a request. The database sets the statement timeout, so the pool
 * sets none.
 */
export function pgPool(url: string, options: { max: number }): pg.Pool {
  if (!int8Parsed) {
    pg.types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)) as unknown as string);
    int8Parsed = true;
  }
  return connectPool(url, options.max, 0, {}, 'chat-recall', { migration: true });
}

// A command waits 1 s at most, so a slow Redis delays a request and never stops it.
const kit = createRedis('chat-recall', { options: { maxRetriesPerRequest: 1, commandTimeout: 1000, connectTimeout: 1500 } });
let listening = false;

/** The shared Redis (Dragonfly), or null when REDIS_URL is not set. The first command opens the connection. */
export function redis(): typeof kit.redis | null {
  if (!process.env.REDIS_URL?.trim()) return null;
  if (!listening) {
    // The error of a command reaches its caller. This event has no caller, and Node stops a process on an unheard one.
    kit.redis.on('error', () => {});
    listening = true;
  }
  return kit.redis;
}

setStoreClients({ pgPool, redis });
