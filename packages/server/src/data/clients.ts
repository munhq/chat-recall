/**
 * The clients of Postgres, Redis and NATS of this server, from the data module of the
 * platform (`@munhq/data-kit`). It is the one file that builds a client.
 * register.ts gives the clients to the stores of the engine.
 */
import pg from 'pg';
import { connectPool } from '@munhq/data-kit/pg';
import { createRedis } from '@munhq/data-kit/redis';
import { createEvents } from '@munhq/data-kit/events';

let int8Parsed = false;

/**
 * Write the loss of a connection to the log. Postgres ends each connection when it restarts. A query that runs gets the
 * error itself, and the pool opens a new connection for the next one. Node stops a process on an `error` event that
 * nobody hears: on 2027-01-01 each restart of Postgres stopped every pod of this server.
 */
function connectionLost(e: Error): void {
  console.warn(`[pg] a connection ended (${e.message})`);
}

/**
 * One pool. The boot, the workers and the requests share it. Each query counts in
 * the budget that is open: the request, or a job or a migration of rules.ts. A
 * query with none writes a log line. The database sets the statement timeout, so
 * the pool sets none.
 */
export function pgPool(url: string, options: { max: number }): pg.Pool {
  if (!int8Parsed) {
    pg.types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)) as unknown as string);
    int8Parsed = true;
  }
  const pool = connectPool(url, options.max, 0, {}, 'chat-recall');
  // The pool hears a connection that waits in it, and the connection itself is heard while a caller holds it.
  pool.on('error', connectionLost);
  pool.on('connect', (client) => { client.on('error', connectionLost); });
  return pool;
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

const events = createEvents({ service: 'chat-recall' });

/**
 * Send one event to the stream of `NATS_URL`. False when the stream does not have it.
 * The event writer finds a stored event by its id at its time, so each send of one event has the same `at`.
 */
export async function sendEvent(name: string, data: Record<string, unknown>, id: string, at: string): Promise<boolean> {
  return events.event(name, data, { id, at });
}

/** Send the events that wait and close the connection of NATS. */
export async function closeEvents(): Promise<void> {
  await events.close();
}
