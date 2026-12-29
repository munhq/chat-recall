/**
 * One worker holds a pass of a background job.
 *
 * Each worker starts the repair pass and the secret scan after its own start, so
 * two workers read the same archives at the same time. A pass now runs under a
 * lock of Postgres. The lock ends with the connection of its worker, so the pass
 * of a worker that crashed is free at once.
 */
import { directDatabaseUrl } from '@chat-recall/engine/core/store/pg-pool.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { PgLockLeases } from '../data/pg-lock-leases.js';
import type { Leases } from '../data/shared-counters.js';

const log = createLogger('sweep-lease');
/** A pass over every archive of a large tenant took about 40 minutes. */
const LEASE_MS = 6 * 60 * 60 * 1000;
const SCOPE = 'pass';

let pgLeases: PgLockLeases | null = null;
function sweepLeases(): Leases | null {
  // The direct address when the deployment has one: a lock belongs to one session.
  const url = directDatabaseUrl() || process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL;
  // A store in a local file has one worker.
  return url ? (pgLeases ??= new PgLockLeases(url, 'sweep')) : null;
}

/**
 * Run `pass` when no worker holds it, else return null. `stillHeld` tells a
 * long pass whether its lock is still there: a lost connection ends the lock.
 */
export async function holdPass<T>(name: string, pass: (stillHeld: () => Promise<boolean>) => Promise<T>, given?: Leases): Promise<T | null> {
  const leases = given ?? sweepLeases();
  if (!leases) return pass(async () => true);
  if ((await leases.claim(SCOPE, [name], LEASE_MS)).length === 0) {
    log.info({ pass: name }, 'another worker holds this pass');
    return null;
  }
  try {
    return await pass(async () => (await leases.held(SCOPE)).includes(name));
  } finally {
    await leases.release(SCOPE, [name]).catch((err) => log.warn({ err, pass: name }, 'the lock of the pass was not released'));
  }
}
