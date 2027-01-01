/**
 * The usage of Claude Code.
 *
 * Claude Code writes one line for each content block of a reply, and each line
 * repeats the usage of the whole reply. `message.id` names the reply.
 *
 * A `session-owner` line names the account that ran the session. People copy
 * transcripts between homes, so this line decides the account and the folder is
 * the second source. Transcripts of older versions have no such line.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { resolveProjectDirName } from '../project-dir-name.js';
import { sourceId } from '../source-discovery.js';
import { claudeHomeDir, claudeProjectDirs } from '../tool-paths.js';
import { matchingLines, startOf, transcriptsSince } from './jsonl.js';
import { accountName, shortHash } from './rollup.js';
import { count, parseJson, text, type Json, type ReadUsageOpts, type UsageAccount, type UsageOrigin, type UsageReader, type UsageRecord } from './types.js';

const NEEDLES = ['"usage"', '"session-owner"'];

export function claudeRecord(o: Json): UsageRecord | null {
  const m = o.message;
  const u = m?.usage;
  if (o.type !== 'assistant' || !u || typeof u !== 'object') return null;
  return {
    key: text(m.id) || text(o.uuid),
    ts: Date.parse(text(o.timestamp)),
    provider: 'anthropic',
    model: text(m.model),
    input: count(u.input_tokens),
    output: count(u.output_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    cacheWrite: count(u.cache_creation_input_tokens),
    reasoning: count(u.output_tokens_details?.thinking_tokens),
  };
}

/** Claude Code writes `cli` or the name of an editor for a person, and `sdk-…` for `claude -p` and the SDK. */
function originOf(o: Json, isSubagent: boolean): UsageOrigin {
  if (isSubagent || o.isSidechain === true) return 'subagent';
  const entry = text(o.entrypoint);
  if (!entry) return '';
  return entry.startsWith('sdk') ? 'script' : 'person';
}

function ownerOf(o: Json): string {
  return o.type === 'session-owner' && text(o.accountUuid) ? shortHash(o.accountUuid) : '';
}

/** The homes, with the main home last: a copy in the main home has its original in another home. */
function homesMainLast(): string[] {
  const main = join(claudeHomeDir(), 'projects');
  const dirs = claudeProjectDirs();
  return [...dirs.filter((d) => d !== main), ...dirs.filter((d) => d === main)];
}

/** The account of each home that has a login, by the hash of the account id. */
function accountsByOwner(): Map<string, UsageAccount> {
  const found = new Map<string, UsageAccount>();
  const main = claudeHomeDir();
  for (const projects of homesMainLast()) {
    const home = dirname(projects);
    // The default home keeps this file next to its folder.
    const files = [join(home, '.claude.json')];
    if (home === main) files.push(join(dirname(home), '.claude.json'));
    for (const file of files) {
      try {
        const id = JSON.parse(readFileSync(file, 'utf8'))?.oauthAccount?.accountUuid;
        if (typeof id === 'string' && id) {
          found.set(shortHash(id), { id: sourceId(projects), name: accountName('claude', projects) });
        }
      } catch { /* this home has no login */ }
    }
  }
  return found;
}

/** The account when a transcript names no owner. */
export function accountWithoutOwner(projects: string, homes: string[]): UsageAccount | undefined {
  const isMain = projects === homes[homes.length - 1];
  return isMain && homes.length > 1 ? { id: '', name: '' } : undefined;
}

/** `<project>/<session>/subagents/…/<agent>.jsonl` belongs to `<project>/<session>.jsonl`. */
function parentTranscript(path: string): string | null {
  const at = path.lastIndexOf(`${sep}subagents${sep}`);
  return at === -1 ? null : `${path.slice(0, at)}.jsonl`;
}

async function firstOwner(path: string): Promise<string> {
  try {
    for await (const { line } of matchingLines(path, [NEEDLES[1]])) {
      const owner = ownerOf(parseJson(line) ?? {});
      if (owner) return owner;
    }
  } catch { /* the parent transcript is gone */ }
  return '';
}

async function* readClaude(projects: string, opts: ReadUsageOpts): AsyncGenerator<UsageRecord> {
  const accounts = accountsByOwner();
  const fallback = accountWithoutOwner(projects, homesMainLast());
  const owners = new Map<string, string>();
  const files = transcriptsSince(projects, opts.sinceMs);
  // A parent goes before its subagents, so that its owner is known.
  files.sort((a, b) => Number(parentTranscript(a.path) !== null) - Number(parentTranscript(b.path) !== null));

  for (const { path, size } of files) {
    const parent = parentTranscript(path);
    const session = basename(parent ?? path, '.jsonl');
    const project = opts.projects ? { project: resolveProjectDirName(relative(projects, path).split(sep)[0]) } : {};
    const at = startOf(path, size, opts);
    let owner = at.owner ?? '';
    let next = -1;
    const records: UsageRecord[] = [];
    try {
      for await (const { line, offset } of matchingLines(path, NEEDLES, at.offset)) {
        const o = parseJson(line);
        if (!o) continue;
        owner ||= ownerOf(o);
        const rec = claudeRecord(o);
        if (!rec) continue;
        if (next === -1 && rec.ts >= opts.nextSinceMs) next = offset;
        if (rec.ts >= opts.sinceMs) records.push({ ...rec, ...project, session, origin: originOf(o, parent !== null) });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (!owner && parent && records.length > 0) {
      if (!owners.has(parent)) owners.set(parent, await firstOwner(parent));
      owner = owners.get(parent)!;
    }
    if (!parent) owners.set(path, owner);
    if (next !== -1) opts.nextCursors[path] = { offset: next, size, ...(owner ? { owner } : {}) };

    const account = owner
      ? accounts.get(owner) ?? { id: `src_${owner}`, name: `claude-${owner.slice(0, 6)}` }
      : fallback;
    for (const rec of records) yield account ? { ...rec, account } : rec;
  }
}

export const claude: UsageReader = { tool: 'claude', sources: homesMainLast, read: readClaude };
