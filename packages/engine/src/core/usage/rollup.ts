/** Adds usage records into hourly buckets and counts each reply one time. */
import { createHash } from 'node:crypto';
import { basename, dirname, sep } from 'node:path';
import type { AiTool } from '../tool-backend.js';
import type { UsageAccount, UsageBucket, UsageRecord } from './types.js';

export const HOUR_MS = 3_600_000;

export function hourOf(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

/** 12 hex digits: the length of the hash in `sourceId()`. */
export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** 52 bits of the key: a map of numbers holds a million replies in about 40 MB. */
function keyNumber(tool: string, key: string): number {
  return parseInt(createHash('sha1').update(tool).update('\0').update(key).digest('hex').slice(0, 13), 16);
}

/**
 * The name of the account that a source path belongs to: the folder of the tool
 * home, with no leading dot. `/home/user/.claude-work/projects` is `claude-work`.
 */
export function accountName(tool: AiTool, sourcePath: string): string {
  const parts = sourcePath.split(sep).filter(Boolean);
  if (tool === 'hermes') {
    const i = parts.lastIndexOf('profiles');
    return i > 0 && parts[i + 1] ? `hermes-${parts[i + 1]}` : 'hermes';
  }
  if (tool === 'pi') {
    const home = parts.find((p) => p.startsWith('.pi'));
    return home ? home.slice(1) : 'pi';
  }
  if (tool === 'agy') {
    const home = basename(dirname(sourcePath)).replace(/^\./, '');
    return home === 'antigravity-cli' ? 'agy' : home.replace(/^antigravity-cli/, 'agy');
  }
  return basename(dirname(sourcePath)).replace(/^\./, '') || tool;
}

export class UsageRollup {
  private readonly buckets = new Map<string, UsageBucket>();
  /** The highest output of each reply and the bucket that has it. */
  private readonly seen = new Map<number, { output: number; reasoning: number; bucket: UsageBucket }>();

  add(tool: AiTool, source: UsageAccount, r: UsageRecord): void {
    if (!Number.isFinite(r.ts) || r.ts <= 0) return;
    if (r.input + r.output + r.cacheRead + r.cacheWrite === 0) return;
    const id = keyNumber(tool, r.key);
    const before = this.seen.get(id);
    if (before) {
      // A later line of the same reply can hold a higher output count.
      if (r.output > before.output) {
        before.bucket.output += r.output - before.output;
        before.output = r.output;
      }
      if (r.reasoning > before.reasoning) {
        before.bucket.reasoning += r.reasoning - before.reasoning;
        before.reasoning = r.reasoning;
      }
      return;
    }
    const hour = hourOf(r.ts);
    const account = r.account ?? source;
    const session = r.session ?? '';
    const origin = r.origin ?? '';
    const name = JSON.stringify([hour, session, origin, account.id, tool, r.provider, r.model]);
    let b = this.buckets.get(name);
    if (!b) {
      b = {
        hour, accountId: account.id, account: account.name, tool, session, origin, provider: r.provider, model: r.model,
        replies: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      };
      this.buckets.set(name, b);
    }
    b.replies += 1;
    b.input += r.input;
    b.output += r.output;
    b.cacheRead += r.cacheRead;
    b.cacheWrite += r.cacheWrite;
    b.reasoning += r.reasoning;
    this.seen.set(id, { output: r.output, reasoning: r.reasoning, bucket: b });
  }

  result(): UsageBucket[] {
    return [...this.buckets.values()].sort((a, b) => a.hour - b.hour);
  }
}
