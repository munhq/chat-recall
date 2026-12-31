/** The kinds of data that a tenant excluded, for the two routes that receive data. A save holds from the next request on every replica. */
import { createControlPlane } from '../imports.js';
import { syncKindsOf, type SyncKind } from '@chat-recall/engine/core/sync-kinds.js';

export const SYNC_CONFIG_KEY = 'sync_config';

export async function excludedKinds(tenant: string): Promise<ReadonlySet<SyncKind>> {
  const cp = await createControlPlane();
  let raw: string | null | undefined;
  try { raw = await cp.getTenantSetting(tenant, SYNC_CONFIG_KEY); }
  finally { await cp.close(); }
  if (!raw) return new Set();
  try { return new Set(syncKindsOf((JSON.parse(raw) as { excludeKinds?: unknown }).excludeKinds)); }
  catch { return new Set(); /* a corrupt setting excludes nothing, as in GET /api/sync-config */ }
}
