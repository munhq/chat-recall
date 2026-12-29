/** The rules of the events and of the device state that need no database. */
import { afterEach, describe, expect, test, vi } from 'vitest';

const sendEvent = vi.hoisted(() => vi.fn(async () => true));
vi.mock('./clients.js', () => ({ sendEvent }));

import { deviceStates, publishEvents, storedTime, type ClientEvent, type DeviceStateRow } from './client-events.js';
import { countCollectors, lastFailureCounts } from '../routes/metrics.js';
import { mergeDays } from '../services/client-events-copy.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

const event = (o: Partial<ClientEvent> = {}): ClientEvent => ({
  ts: NOW, kind: 'sync_walk', tool: '', cli_version: '1.2.3', os: 'linux', device_id: 'laptop', message: '', data: {}, ...o,
});
const state = (o: Partial<DeviceStateRow> = {}): DeviceStateRow => ({
  deviceId: 'laptop', lastReportAt: NOW - MIN, lastHeartbeatAt: null, lastFailureAt: null,
  lastFailureKind: '', lastFailureClass: '', cliVersion: '1.2.3', os: 'linux', ...o,
});

afterEach(() => { vi.unstubAllEnvs(); sendEvent.mockClear(); });

describe('the state of a device', () => {
  test('holds the newest report, heartbeat and failure, in any order of the events', () => {
    const [s, ...rest] = deviceStates([
      event({ ts: NOW, kind: 'collector_heartbeat', cli_version: '1.2.4' }),
      event({ ts: NOW - 2 * MIN, kind: 'sync_error', data: { errorClass: 'dns' } }),
      event({ ts: NOW - MIN, kind: 'breaker_trip', data: { errorClass: 'timeout' } }),
      event({ device_id: '' }),
    ]);
    expect(rest).toEqual([]);
    expect(s).toEqual({
      deviceId: 'laptop', lastReportAt: NOW, lastHeartbeatAt: NOW, lastFailureAt: NOW - MIN,
      lastFailureKind: 'breaker_trip', lastFailureClass: 'timeout', cliVersion: '1.2.4', os: 'linux',
    });
  });
});

describe('the events', () => {
  test('go to the stream with their workspace and the id of their row, and a refused event is not counted', async () => {
    vi.stubEnv('NATS_URL', 'nats://nats.example:4222');
    vi.stubEnv('CLICKHOUSE_URL', 'http://clickhouse.example:8123');
    sendEvent.mockResolvedValueOnce(false);
    expect(await publishEvents('acme', [{ ...event(), id: 7 }, { ...event({ kind: 'mcp_crash' }), id: 8 }])).toBe(1);
    expect(sendEvent).toHaveBeenLastCalledWith('mcp_crash',
      { user_id: 'acme', ts: NOW, tool: '', cli_version: '1.2.3', os: 'linux', device_id: 'laptop', message: '', data: {} },
      'client_events-8', storedTime(NOW));
  });

  test('a second send after one hour has the id and the time of the first one, so the writer keeps one row', async () => {
    vi.stubEnv('NATS_URL', 'nats://nats.example:4222');
    vi.stubEnv('CLICKHOUSE_URL', 'http://clickhouse.example:8123');
    vi.useFakeTimers({ now: NOW });
    try {
      // The stream has the event, and its answer is lost.
      sendEvent.mockResolvedValueOnce(false);
      await publishEvents('acme', [{ ...event(), id: 7 }]);
      vi.setSystemTime(NOW + HOUR);
      await publishEvents('acme', [{ ...event(), id: 7 }]);
    } finally {
      vi.useRealTimers();
    }
    const [first, second] = sendEvent.mock.calls as unknown[][];
    expect(second).toEqual(first);
    expect(second.slice(2)).toEqual(['client_events-7', new Date(NOW).toISOString()]);
  });

  test('a server with Postgres only sends nothing', async () => {
    vi.stubEnv('NATS_URL', '');
    vi.stubEnv('CLICKHOUSE_URL', '');
    expect(await publishEvents('acme', [{ ...event(), id: 7 }])).toBe(0);
    expect(sendEvent).not.toHaveBeenCalled();
  });
});

describe('the fleet counts', () => {
  test('a device with a heartbeat is stale after 30 minutes, one with none after 6 hours', () => {
    const count = (s: Partial<DeviceStateRow>) => countCollectors([state(s)], NOW);
    expect(count({ lastHeartbeatAt: NOW - 31 * MIN })).toEqual({ active: 1, stale: 1 });
    expect(count({ lastHeartbeatAt: NOW - 5 * MIN })).toEqual({ active: 1, stale: 0 });
    expect(count({ lastReportAt: NOW - 5 * HOUR })).toEqual({ active: 1, stale: 0 });
    expect(count({ lastReportAt: NOW - 7 * HOUR })).toEqual({ active: 1, stale: 1 });
    expect(count({ lastReportAt: NOW - 8 * DAY, lastHeartbeatAt: NOW - 8 * DAY })).toEqual({ active: 0, stale: 0 });
  });

  test('with no event store, each device counts one time under its last failure of the day', () => {
    expect(lastFailureCounts([
      state({ lastFailureAt: NOW - HOUR, lastFailureKind: 'breaker_trip' }),
      state({ lastFailureAt: NOW - 2 * DAY, lastFailureKind: 'breaker_trip' }),
      state(),
    ], NOW)).toEqual({ breaker_trip: 1 });
  });
});

describe('the comparison of the days', () => {
  test('a day of one store only has 0 in the other', () => {
    expect(mergeDays([{ day: '2026-01-02', n: 3 }], [{ day: '2026-01-01', n: '1' }, { day: '2026-01-02', n: '3' }])).toEqual([
      { day: '2026-01-01', postgres: 0, clickhouse: 1 },
      { day: '2026-01-02', postgres: 3, clickhouse: 3 },
    ]);
  });

  test('a time that no month can hold is 1970-01-01', () => {
    expect(storedTime(-5)).toBe('1970-01-01T00:00:00.000Z');
    expect(storedTime(1e18)).toBe('1970-01-01T00:00:00.000Z');
    expect(storedTime(NOW)).toBe(new Date(NOW).toISOString());
  });
});
