/**
 * Work that a committed request leaves behind: the bodies on their way to object
 * storage, and the objects that no row names (issue #62).
 *
 * The answer of a sync waited for this work. On 2026-12-28 a call to the bucket
 * took 0.3 to 1.0 s, and the p95 of POST /api/sync was 1,250 ms. The data is
 * committed before a task starts, so a task that is lost loses no data: a body
 * stays in its row until the next pass of the worker, and an object stays unread.
 */
import { AsyncResource } from 'node:async_hooks';
import { createLogger } from '../logger.js';

/** Tasks that run at the same time in this process. */
const MAX_RUNNING = 2;
/** The bodies that waiting tasks keep in memory. A task above it reads its body from the row. */
const MAX_HELD_BYTES = 16 * 1024 * 1024;

/** One piece of work. `bytes` is the size of the body that it keeps, and `drop` lets that body go. */
export interface CommitHook { run: () => Promise<void>; bytes?: number; drop?: () => void }

/** The tasks that wait, in their order: a Set keeps it, and it removes the first one at a fixed cost. */
const waiting = new Set<() => Promise<void>>();
let running = 0;
let heldBytes = 0;
let idle: Array<() => void> = [];

function next(): void {
  for (const task of waiting) {
    if (running >= MAX_RUNNING) return;
    waiting.delete(task);
    running++;
    void task()
      .catch((err: unknown) => createLogger('after-commit').warn({ err }, 'after-commit work failed'))
      .finally(() => {
        running--;
        next();
        if (running === 0) { for (const done of idle) done(); idle = []; }
      });
  }
}

/** Run each hook in its order. One that fails does not end the others: the data is committed. */
export async function runHooks(hooks: CommitHook[]): Promise<void> {
  for (const hook of hooks) {
    try { await hook.run(); } catch (err) { createLogger('after-commit').warn({ err }, 'after-commit work failed'); }
  }
}

/** Run `hooks` in the background as one task, with the tenant and the author of the caller. */
export function runAfterCommit(hooks: CommitHook[]): void {
  if (hooks.length === 0) return;
  let held = 0;
  for (const hook of hooks) {
    const bytes = hook.bytes ?? 0;
    if (heldBytes + bytes > MAX_HELD_BYTES) { hook.drop?.(); continue; }
    heldBytes += bytes;
    held += bytes;
  }
  // A task starts when another one ends, so without the binding it would run in the context of that other request.
  waiting.add(AsyncResource.bind(async () => {
    try { await runHooks(hooks); } finally { heldBytes -= held; }
  }));
  next();
}

/** Resolves when no task runs or waits. The shutdown calls it before it closes the pools. */
export function afterCommitIdle(): Promise<void> {
  return running === 0 ? Promise.resolve() : new Promise((done) => { idle.push(done); });
}
