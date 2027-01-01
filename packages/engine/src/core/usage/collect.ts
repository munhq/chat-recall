/**
 * Collects the hourly token buckets of this machine.
 *
 * A read covers the hours from `openFrom` on and gives their full values, so the
 * server replaces what it has. A resumed session copies old replies with their
 * old times, so a copy never lands in an open hour. The first read of a tool, and
 * a read after a new account appears, covers all time.
 */
import { sourceId } from '../source-discovery.js';
import type { AiTool } from '../tool-backend.js';
import { USAGE_READERS } from './readers.js';
import { accountName, hourOf, HOUR_MS, UsageRollup } from './rollup.js';
import type { FileCursors, UsageBucket, UsageReader } from './types.js';

/** Raise this when a reader counts differently. The next sync then reads all time again. */
export const USAGE_VERSION = 1;

/** A reply can take more than an hour, and its record then lands in an earlier hour. */
const OPEN_HOURS = 3;

export interface ToolUsageState { openFrom: number; sources: string[]; files: FileCursors }
export interface UsageState { version: number; tools: Partial<Record<AiTool, ToolUsageState>> }

export interface CollectResult {
  buckets: UsageBucket[];
  /** Save this after the server has the buckets. */
  state: UsageState;
  /** Tools whose files could not be read, with the reason. Their old state stays. */
  failed: Array<{ tool: AiTool; error: string }>;
}

export async function collectUsage(
  previous: UsageState | null,
  opts: {
    now?: number; readers?: readonly UsageReader[];
    /** Says that the replies of a project do not count. The path is '' when the files name no project. */
    skipProject?: (projectPath: string) => boolean;
  } = {},
): Promise<CollectResult> {
  const now = opts.now ?? Date.now();
  const nextOpenFrom = hourOf(now) - (OPEN_HOURS - 1) * HOUR_MS;
  const before = previous?.version === USAGE_VERSION ? previous.tools : {};
  const state: UsageState = { version: USAGE_VERSION, tools: {} };
  const buckets: UsageBucket[] = [];
  const failed: CollectResult['failed'] = [];
  const verdicts = new Map<string, boolean>();
  const skipped = (path: string): boolean => {
    if (!opts.skipProject) return false;
    let v = verdicts.get(path);
    if (v === undefined) verdicts.set(path, v = opts.skipProject(path));
    return v;
  };

  for (const reader of opts.readers ?? USAGE_READERS) {
    const old = before[reader.tool];
    try {
      const paths = reader.sources();
      if (paths.length === 0) continue;
      const ids = paths.map(sourceId);
      const known = old !== undefined && ids.every((id) => old.sources.includes(id));
      const sinceMs = known && !reader.wholeSessions ? old.openFrom : 0;
      const files: FileCursors = {};
      const rollup = new UsageRollup();
      for (const [i, path] of paths.entries()) {
        const account = { id: ids[i], name: accountName(reader.tool, path) };
        const records = reader.read(path, {
          sinceMs, nextSinceMs: nextOpenFrom, cursors: known ? old.files : {}, nextCursors: files,
          projects: opts.skipProject !== undefined,
        });
        for await (const r of records) if (!skipped(r.project ?? '')) rollup.add(reader.tool, account, r);
      }
      for (const b of rollup.result()) buckets.push(b);
      state.tools[reader.tool] = { openFrom: nextOpenFrom, sources: ids, files };
    } catch (err) {
      failed.push({ tool: reader.tool, error: err instanceof Error ? err.message : String(err) });
      if (old) state.tools[reader.tool] = old;
    }
  }
  return { buckets, state, failed };
}
