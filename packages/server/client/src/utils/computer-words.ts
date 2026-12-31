import type { CollectorEvent, DeviceInfo, FleetDeviceHealth } from '../services/api';

/** What each report of a computer means. An unknown kind shows its own name. */
const EVENTS: Record<string, string> = {
  breaker_trip: 'Stopped sending after repeated failures', target_failure: 'An upload failed', sync_failure: 'An upload failed', sync_error: 'The sync failed',
  auth_error: 'The sign-in was refused', mcp_crash: 'The chat-recall tools stopped', index_failed: 'Files could not be read', tool_error: 'A chat-recall tool failed',
  auto_update_failed: 'The update failed', auto_update: 'Updated itself', walk: 'Looked for new conversations', scan: 'Looked for new conversations', sync: 'Sent conversations',
};
const FAILED = new Set(['breaker_trip', 'target_failure', 'sync_failure', 'sync_error', 'auth_error', 'mcp_crash', 'index_failed', 'tool_error', 'auto_update_failed']);

export const eventLabel = (kind: string): string => EVENTS[kind] ?? kind.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
export const isFailure = (e: Pick<CollectorEvent, 'kind'>): boolean => FAILED.has(e.kind);

/** The message of the report, or its measurements. */
export function eventDetail(e: CollectorEvent): string {
  if (e.message) return e.message;
  return Object.entries(e.data ?? {}).filter(([, v]) => v !== '' && v !== 0 && v !== null).slice(0, 5).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ');
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export interface Computer extends FleetDeviceHealth { connectedAt?: number }

/** Each computer that can still sync, the ones with a problem first. */
export function computersOf(health: FleetDeviceHealth[], tokens: DeviceInfo[]): Computer[] {
  const byId = new Map(tokens.map((t) => [t.deviceId, t]));
  return health.filter((d) => !byId.get(d.deviceId)?.revoked)
    .map((d) => ({ ...d, connectedAt: byId.get(d.deviceId)?.createdAt }))
    .sort((a, b) => Number(b.warnings.length > 0) - Number(a.warnings.length > 0) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
}
