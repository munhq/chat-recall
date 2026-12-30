/**
 * The first-recall marker behind the first-run checklist on Overview.
 *
 * The checklist (client/src/components/FirstRunChecklist.tsx) shows four steps
 * with live state and leaves the page after the first search that finds
 * something. Three of the four steps read data that already exists (device
 * tokens, synced sessions, the tools that reported sources); the fourth — the
 * first search — had no durable record. `growth('funnel', …)` writes a funnel
 * event into the private product kit, which the self-host build does not load,
 * so the web client could never read it back.
 *
 * The marker is one row in the control plane's `tenant_settings` table (the
 * same table sync-config and the vault use). It holds the timestamp of the
 * first search WITH results, in milliseconds, and it is written once: a second
 * search reads the existing row and leaves it alone, so the value is the day
 * the account first found something.
 *
 * A failure here must never fail a search, so the write is fire-and-forget at
 * the call site and `recordFirstRecall` resolves on error.
 */

import type { ControlPlane } from '@chat-recall/engine/core/store/control-plane.js';
import { createControlPlane } from '../imports.js';
import type { MembershipRow } from './memberships.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';

export const FIRST_RECALL_KEY = 'first_recall_at';

const log = createLogger('first-recall');

function parse(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The teams of a user, and the first-recall timestamp of the FIRST team: null
 * when that team has not searched yet, or when the user has no team.
 */
export async function loadMembershipsWithFirstRecall(userSub: string): Promise<{ teams: MembershipRow[]; firstRecallAt: number | null }> {
  const cp = await createControlPlane();
  try {
    const rows = await cp.listMembershipsWithSetting(userSub, FIRST_RECALL_KEY);
    return {
      teams: rows.map(({ team_slug, name, role }) => ({ team_slug, name, role })),
      firstRecallAt: parse(rows[0]?.setting ?? null),
    };
  } finally { await cp.close(); }
}

/**
 * Record that `tenant` ran a search that found something. The first write wins:
 * later calls read the row and return the timestamp that is already there.
 * Returns the stored timestamp, or null when the marker could not be written.
 */
export async function recordFirstRecall(tenant: string): Promise<number | null> {
  if (!tenant) return null;
  let cp: ControlPlane | null = null;
  try {
    cp = await createControlPlane();
    const existing = parse(await cp.getTenantSetting(tenant, FIRST_RECALL_KEY));
    if (existing !== null) return existing;
    const at = Date.now();
    await cp.setTenantSetting(tenant, FIRST_RECALL_KEY, String(at));
    return at;
  } catch (error) {
    log.warn({ err: error, tenant }, 'could not write the first-recall marker');
    return null;
  } finally {
    if (cp) await cp.close().catch(() => {});
  }
}
