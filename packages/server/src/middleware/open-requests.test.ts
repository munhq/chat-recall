import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@chat-recall/engine/core/logger.js', () => ({ createLogger: () => ({ warn }) }));

import { logWhenHeapIsHigh, safePath, trackOpenRequest } from './open-requests.js';

const MB = 1048576;
let now = Date.now();
beforeEach(() => { warn.mockClear(); now += 60_000; });

describe('open requests', () => {
  test('a high heap names each open request, and an ended request leaves the list', () => {
    const a = new EventEmitter(); const b = new EventEmitter();
    trackOpenRequest({ method: 'POST', originalUrl: '/api/sync/?x=1', headers: { 'content-length': '512' } } as unknown as Request, a as unknown as Response);
    trackOpenRequest({ method: 'GET', originalUrl: '/api/code/projects', headers: {} } as unknown as Request, b as unknown as Response);
    b.emit('finish');
    expect(logWhenHeapIsHigh(now, { usedBytes: 200 * MB, limitBytes: 256 * MB })).toBe(true);
    const line = warn.mock.calls[0][0];
    expect(line.heapUsedMb).toBe(200);
    expect(line.open).toEqual([expect.objectContaining({ method: 'POST', path: '/api/sync/', bodyBytes: 512 })]);
    a.emit('close');
  });

  test('a low heap writes no line, and a high heap writes one line in a second', () => {
    expect(logWhenHeapIsHigh(now, { usedBytes: 60 * MB, limitBytes: 256 * MB })).toBe(false);
    expect(logWhenHeapIsHigh(now, { usedBytes: 200 * MB, limitBytes: 256 * MB })).toBe(true);
    expect(logWhenHeapIsHigh(now + 10, { usedBytes: 210 * MB, limitBytes: 256 * MB })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('the path holds no query, no id and no token', () => {
    expect(safePath('/api/conversations/4f2a9c1e/markers?token=abc')).toBe('/api/conversations/:id/markers');
    expect(safePath(`/share/${'a'.repeat(32)}`)).toBe('/share/:id');
  });
});
