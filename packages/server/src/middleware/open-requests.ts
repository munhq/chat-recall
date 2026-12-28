/**
 * Names the open requests while the heap is high.
 *
 * A request writes its log line when it ends, so a process that dies with
 * "Reached heap limit" writes no line for the request that filled the heap. On
 * 2026-12-28 the servers died six times, and the log named the cause of two.
 * This module keeps the open requests, and it logs them when the heap passes a
 * share of its limit: at the start of a request, and at each tick of a timer.
 */
import v8 from 'node:v8';
import type { Request, Response } from 'express';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { watchRequest } from './loop-watch.js';

const log = createLogger('heap');

/** The share of the heap limit at which the open requests go to the log. */
export const HEAP_HIGH_SHARE = 0.6;
const LINE_GAP_MS = 1_000;
const TICK_MS = 1_000;
const MAX_NAMED = 30;

interface OpenRequest { method: string; path: string; bodyBytes: number; startedAt: number }
const open = new Set<OpenRequest>();

/** The path with no query, and with each segment that can be an id or a token replaced. */
export function safePath(url: string): string {
  return url.split('?')[0].split('/').map((s) => (/\d/.test(s) || s.length > 24 ? ':id' : s)).join('/').slice(0, 120);
}

export interface HeapUse { usedBytes: number; limitBytes: number }
function heapUse(): HeapUse {
  const h = v8.getHeapStatistics();
  return { usedBytes: h.used_heap_size, limitBytes: h.heap_size_limit };
}

let lastLine = 0;
/** Logs the open requests when the heap is high. Returns true when it wrote a line. */
export function logWhenHeapIsHigh(now = Date.now(), heap = heapUse()): boolean {
  if (heap.usedBytes < heap.limitBytes * HEAP_HIGH_SHARE || now - lastLine < LINE_GAP_MS) return false;
  lastLine = now;
  log.warn({
    heapUsedMb: Math.round(heap.usedBytes / 1048576),
    heapLimitMb: Math.round(heap.limitBytes / 1048576),
    openCount: open.size,
    open: [...open].slice(0, MAX_NAMED).map((r) => ({ method: r.method, path: r.path, bodyBytes: r.bodyBytes, ageMs: now - r.startedAt })),
  }, 'heap is high');
  return true;
}

let timer: NodeJS.Timeout | undefined;
/** Keeps the request until its response ends or its client leaves. */
export function trackOpenRequest(req: Request, res: Response): void {
  timer ??= setInterval(() => { logWhenHeapIsHigh(); }, TICK_MS).unref();
  const entry: OpenRequest = {
    method: req.method, path: safePath(req.originalUrl || req.url),
    bodyBytes: Number(req.headers['content-length']) || 0, startedAt: Date.now(),
  };
  open.add(entry);
  const unwatch = watchRequest(entry);
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    open.delete(entry);
    unwatch();
  };
  res.once('finish', end);
  res.once('close', end);
  logWhenHeapIsHigh();
}
