import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { countOf, groupOf } from './group';
import { pollWhileVisible } from './poll';

describe('groupOf and countOf', () => {
  test('keep the order of the list and count each key', () => {
    const words = ['ab', 'c', 'de', 'f', 'g'];
    expect([...groupOf(words, (w) => w.length)]).toEqual([[2, ['ab', 'de']], [1, ['c', 'f', 'g']]]);
    expect([...countOf(words, (w) => w.length)]).toEqual([[2, 2], [1, 3]]);
    expect(countOf([], String).size).toBe(0);
  });
});

describe('pollWhileVisible', () => {
  const page = { visibilityState: 'visible' };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
    vi.stubGlobal('document', page);
    page.visibilityState = 'visible';
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  test('waits for a slow read before the next one', async () => {
    let end = () => {};
    const read = vi.fn(() => new Promise<void>((done) => { end = done; }));
    const stop = pollWhileVisible(read, 100);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
    end();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    end();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('does not read on a hidden page, and reads again when it shows', async () => {
    const read = vi.fn(async () => {});
    const stop = pollWhileVisible(read, 100);
    page.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(300);
    expect(read).toHaveBeenCalledTimes(0);
    page.visibilityState = 'visible';
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
  });
});
