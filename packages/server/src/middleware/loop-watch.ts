/**
 * Names the open requests while the event loop is blocked.
 *
 * On 2026-12-28 a server died with "Reached heap limit" and wrote no "heap is
 * high" line, although a timer reads the heap each second. One synchronous step
 * held the loop while the heap grew from 68 MB to 255 MB, so no timer ran. A
 * worker thread has its own loop. It holds a copy of the open requests, and it
 * writes them to stdout when the main thread sends no beat for BLOCKED_MS.
 */
import { Worker } from 'node:worker_threads';

export const BEAT_MS = 500;
export const BLOCKED_MS = 1_500;

export interface WatchedRequest { method: string; path: string; bodyBytes: number; startedAt: number }

/* The source is text, so the tests (TypeScript) and the build (dist) start the
 * same thread. fs.writeSync goes to the file of stdout and needs no main thread. */
const SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const open = new Map();
let last = Date.now();
let named = false;
parentPort.on('message', (m) => {
  last = Date.now();
  named = false;
  if (m.open) open.set(m.id, m.open);
  else if (m.id) open.delete(m.id);
});
setInterval(() => {
  const now = Date.now();
  if (named || now - last < workerData.blockedMs) return;
  named = true;
  const list = [...open.values()].slice(0, 30)
    .map((r) => ({ method: r.method, path: r.path, bodyBytes: r.bodyBytes, ageMs: now - r.startedAt }));
  const line = { level: 'warn', time: new Date(now).toISOString(), component: 'loop-watch', silentMs: now - last, openCount: open.size, open: list, msg: 'event loop is blocked' };
  try { fs.writeSync(workerData.fd, JSON.stringify(line) + '\\n'); } catch { /* the next block writes again */ }
}, workerData.beatMs);
`;

let worker: Worker | undefined;
let beat: NodeJS.Timeout | undefined;
let nextId = 1;

/** Starts the thread. `fd` is the file that gets the lines. */
export function startLoopWatch(opts: { fd?: number; blockedMs?: number; beatMs?: number } = {}): void {
  if (worker) return;
  const beatMs = opts.beatMs ?? BEAT_MS;
  worker = new Worker(SOURCE, {
    eval: true,
    workerData: { fd: opts.fd ?? 1, blockedMs: opts.blockedMs ?? BLOCKED_MS, beatMs },
    resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
  });
  // The watch is an aid: a fault of its thread stops the watch, and the server goes on.
  worker.on('error', () => { void stopLoopWatch(); });
  worker.unref();
  beat = setInterval(() => { worker?.postMessage({}); }, beatMs).unref();
}

export async function stopLoopWatch(): Promise<void> {
  const w = worker;
  worker = undefined;
  clearInterval(beat);
  await w?.terminate();
}

/** Tells the thread that a request is open. The result tells it that the request ended. */
export function watchRequest(open: WatchedRequest): () => void {
  if (!worker) return () => {};
  const id = nextId++;
  worker.postMessage({ id, open });
  return () => { worker?.postMessage({ id }); };
}
