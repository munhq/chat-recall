import { expect, test } from 'vitest';
import type { DeviceInfo, FleetDeviceHealth } from '../services/api';
import { computersOf, duration, eventLabel } from './computer-words';

const device = (deviceId: string, lastSeenAt: number, warnings: string[] = []) => ({ deviceId, lastSeenAt, warnings }) as FleetDeviceHealth;

test('a problem comes first, and a disconnected computer is not in the list', () => {
  const list = computersOf([device('old', 1), device('new', 9), device('bad', 2, ['no contact']), device('gone', 5)], [{ deviceId: 'gone', createdAt: 0, revoked: true }] as DeviceInfo[]);
  expect(list.map((d) => d.deviceId)).toEqual(['bad', 'new', 'old']);
});
test('reports read as words', () => {
  expect(eventLabel('breaker_trip')).toBe('Stopped sending after repeated failures');
  expect(eventLabel('new_kind')).toBe('New kind');
  expect([duration(820), duration(1500), duration(120_000)]).toEqual(['820 ms', '1.5 s', '2 min']);
});
