/**
 * Leases for replicas that share a Postgres and no Redis, as session locks of
 * Postgres. They need no table and no write.
 *
 * One connection holds each lock of the process, so it must reach Postgres
 * directly: a transaction pooler gives each statement a different session. The
 * locks of a stopped worker end with its connection. A lease that its worker
 * does not release ends after its time limit, at the next call.
 */
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { pgPool } from './clients.js';
import type { Leases } from './shared-counters.js';

const LOCK = `SELECT id FROM unnest($2::text[]) AS id WHERE pg_try_advisory_lock(hashtext($1), hashtext(id))`;
const UNLOCK = `SELECT pg_advisory_unlock(hashtext($1), hashtext(id)) FROM unnest($2::text[]) AS id`;

const log = createLogger('pg-lock-leases');
const closeFailed = (err: unknown) => {
  log.warn({ err: err instanceof Error ? err.message : String(err) }, 'the connection of the leases did not close');
};

export class PgLockLeases implements Leases {
  private client: Promise<any> | null = null;
  /** The leases of this process: the end of each one, by scope and id. */
  private readonly own = new Map<string, Map<string, number>>();

  constructor(private readonly url: string, private readonly name: string) {}

  private lockName(scope: string): string { return `cr:lease:${this.name}:${scope}`; }

  private connection(): Promise<any> {
    if (!this.client) {
      const opened = (async () => {
        const pool = pgPool(this.url, { max: 1 });
        const forget = () => {
          if (this.client !== opened) return;
          // Postgres released the locks with the connection.
          this.client = null;
          this.own.clear();
          void pool.end().catch(closeFailed);
        };
        pool.on('error', forget);
        const client = await pool.connect();
        client.on('error', forget);
        client.on('end', forget);
        return client;
      })();
      this.client = opened;
      opened.catch(() => { if (this.client === opened) this.client = null; });
    }
    return this.client;
  }

  private ids(scope: string): Map<string, number> {
    let ids = this.own.get(scope);
    if (!ids) { ids = new Map(); this.own.set(scope, ids); }
    return ids;
  }

  /** The leases of this process. `claim` finds the ones of the other processes. */
  async held(scope: string): Promise<string[]> {
    const now = Date.now();
    await this.release(scope, [...this.ids(scope)].filter(([, end]) => end <= now).map(([id]) => id));
    return [...this.ids(scope).keys()];
  }

  async claim(scope: string, ids: string[], ttlMs: number): Promise<string[]> {
    // A session can take its own lock two times, so an id of this process is left out here.
    const wanted = [...new Set(ids)].filter((id) => !this.ids(scope).has(id));
    if (!wanted.length) return [];
    const client = await this.connection();
    const got = (await client.query(LOCK, [this.lockName(scope), wanted])).rows.map((r: { id: string }) => r.id) as string[];
    const end = Date.now() + ttlMs;
    for (const id of got) this.ids(scope).set(id, end);
    return got;
  }

  async release(scope: string, ids: string[]): Promise<void> {
    const mine = ids.filter((id) => this.ids(scope).delete(id));
    if (!mine.length) return;
    const client = await this.connection();
    await client.query(UNLOCK, [this.lockName(scope), mine]);
  }

  /** Close the connection, which ends each lease of this process. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.own.clear();
    if (client) await client.then((c) => c.release(true)).catch(closeFailed);
  }
}
