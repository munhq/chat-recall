/**
 * A toolkit item in the columns that the cross-tool matrix and the counts read.
 *
 * `extra_json` of a skill holds the text of the skill and of each file next to it. The matrix needs
 * the name, the tool and the device of each item. 900 items in `memory_metadata` were 86 blocks of
 * a request of 107 blocks on 2027-01-01 (issue #123).
 *
 * PostgreSQL keeps these rows in `toolkit_items`: the triggers in pg-schema.ts write a row with each
 * write of its item, by the rules of `toolkitItemOf`. toolkit-items.pg.test.ts compares the two.
 */
import type { MemoryMetadataRow } from '../../types/memory.js';
import type { ToolkitItemRow } from './driver.js';

/** The field of `extra_json` that holds the name, by source type. */
const NAME_FIELDS: Record<string, string> = {
  skill: 'skillName', mcp: 'mcpName', command: 'commandName', agent: 'agentName', claude_md: 'filename',
};

/** The source types whose items are toolkit items. */
export const TOOLKIT_SOURCE_TYPES: readonly string[] = [...Object.keys(NAME_FIELDS), 'hook', 'plugin'];

/** The columns of an item. A text that is not JSON gives no fields. */
export function toolkitItemOf(row: Pick<MemoryMetadataRow, 'id' | 'source_type' | 'title' | 'extra_json'>): ToolkitItemRow {
  let extra: Record<string, unknown> | null = null;
  try { extra = JSON.parse(row.extra_json || '{}'); } catch { /* no fields */ }
  return {
    id: row.id,
    source_type: row.source_type,
    name: String(extra?.[NAME_FIELDS[row.source_type]] || row.title || ''),
    tool: String(extra?.tool || 'claude'),
    device: String(extra?.syncedDeviceId || ''),
    readonly: Boolean(extra?.readonly),
    shared: Boolean(extra?.shared),
  };
}
