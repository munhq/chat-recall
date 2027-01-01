/**
 * The head of a toolkit item: the short fields of its `extra_json`.
 *
 * `extra_json` of a skill holds the text of the skill and of each file next to it, so that
 * another machine can build the skill again. The cross-tool matrix needs the name, the tool
 * and the device of each item. It read all of that text to get them: 810 ms of a request of
 * 1,018 ms on 2026-12-31 (issue #119).
 *
 * `extra_head` holds the head as JSON, and `extra_head_at` holds the `indexed_at` of the
 * write that made it. A head is valid while both times are equal. A server of an earlier
 * version writes `indexed_at` and no head, so a read then takes `extra_json`.
 */
import { tenantTx } from './pg-pool.js';
import { runUnrestricted } from './tenant-context.js';

/** The source types whose items are toolkit items. */
export const HEAD_SOURCE_TYPES: readonly string[] = ['skill', 'mcp', 'command', 'agent', 'hook', 'plugin', 'claude_md'];

const HEAD_FIELDS = [
  'tool', 'skillName', 'mcpName', 'commandName', 'agentName', 'filename',
  'scope', 'readonly', 'shared', 'syncedDeviceId',
] as const;

/** The head of an item, or null for a source type that has none. */
export function itemHead(sourceType: string, extra: Record<string, unknown> | null | undefined): string | null {
  if (!HEAD_SOURCE_TYPES.includes(sourceType)) return null;
  const head: Record<string, unknown> = {};
  for (const field of HEAD_FIELDS) if (extra?.[field] !== undefined) head[field] = extra[field];
  return JSON.stringify(head);
}

/** The items that one transaction of `fillItemHeads` reads. Their texts are in memory together. */
const FILL_ROWS = 50;

/**
 * A shorter text is in the row itself, so a read of it costs no more than a read of the head.
 * The fill leaves such a row, which saves one update for each of them.
 */
const HEAD_MIN_BYTES = 1000;

interface FillPlace { source_type: string; id: string }

/**
 * Write the head of each toolkit item with a long text that has no valid one, and return how many it wrote.
 * The rows of an earlier version have none, and a sync leaves an unchanged row as it is.
 */
export async function fillItemHeads(pool: any, signal?: AbortSignal): Promise<number> {
  const { rows } = await pool.query(`SELECT tenant FROM tenants UNION SELECT 'default' ORDER BY tenant`);
  let filled = 0;
  for (const { tenant } of rows as Array<{ tenant: string }>) filled += await fillTenant(pool, tenant, signal); // desk: allow Q-PERF-5 the loop is over tenants, and the row rules of the database let one transaction read one tenant
  return filled;
}

async function fillTenant(pool: any, tenant: string, signal?: AbortSignal): Promise<number> {
  let filled = 0;
  let after: FillPlace | undefined = { source_type: '', id: '' };
  while (after && !signal?.aborted) {
    const from: FillPlace = after;
    const places = await runUnrestricted(() => tenantTx(pool, tenant, (client: any) => fillRows(client, tenant, from)));
    filled += places.length;
    after = places.at(-1);
  }
  return filled;
}

/**
 * Write the heads of the next rows after a place, and return the places of those rows. The read
 * passes over a row that another transaction holds: a sync or another server writes its head.
 */
async function fillRows(client: any, tenant: string, after: FillPlace): Promise<FillPlace[]> {
  const { rows } = await client.query(
    `SELECT id, source_type, extra_json FROM memory_metadata
      WHERE tenant=$1 AND source_type = ANY($2) AND extra_head_at IS DISTINCT FROM indexed_at
        AND (source_type, id) > ($3, $4) AND octet_length(extra_json) >= ${HEAD_MIN_BYTES}
      ORDER BY source_type, id LIMIT $5 FOR UPDATE SKIP LOCKED`,
    [tenant, HEAD_SOURCE_TYPES, after.source_type, after.id, FILL_ROWS]);
  if (rows.length === 0) return [];
  await client.query(
    `UPDATE memory_metadata m SET extra_head = v.head, extra_head_at = m.indexed_at
       FROM unnest($2::text[], $3::text[], $4::text[]) AS v(id, source_type, head)
      WHERE m.tenant=$1 AND m.id = v.id AND m.source_type = v.source_type`,
    [tenant, rows.map((r: any) => r.id), rows.map((r: any) => r.source_type), rows.map((r: any) => itemHead(r.source_type, parsed(r.extra_json)))]);
  return rows;
}

/** A text that is not JSON gives no fields, as the routes read it. */
function parsed(extraJson: string): Record<string, unknown> {
  try { return JSON.parse(extraJson || '{}'); } catch { return {}; }
}
