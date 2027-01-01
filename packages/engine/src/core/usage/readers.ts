/** The usage reader of each AI tool that records tokens on disk. */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agyProjectOf } from '../backends/agy.js';
import { opencodeProjectPath } from '../backends/opencode-project.js';
import { installOpencodeV2Views } from '../backends/opencode-v2.js';
import { readPiHeader } from '../backends/pi.js';
import { openSqliteReadonly } from '../sqlite-reader.js';
import { claude } from './claude.js';
import { agyBrainDirs, codexSessionDirs, hermesDbPaths, opencodeDbPaths, piSessionDirs } from '../tool-paths.js';
import { matchingLines, recordsOfAppendOnlyFiles, transcriptsSince } from './jsonl.js';
import { field, packedInts, utf8 } from './protobuf.js';
import { count, parseJson, text, type Json, type ReadUsageOpts, type UsageOrigin, type UsageReader, type UsageRecord } from './types.js';

export function piRecord(line: string): UsageRecord | null {
  const o = parseJson(line);
  const m = o?.message;
  const u = m?.usage;
  if (!u || typeof u !== 'object') return null;
  const ts = typeof m.timestamp === 'number' ? m.timestamp : Date.parse(text(o?.timestamp));
  return {
    key: `${text(o?.id)}:${ts}`,
    ts,
    provider: text(m.provider),
    model: text(m.model),
    input: count(u.input),
    output: count(u.output),
    cacheRead: count(u.cacheRead),
    cacheWrite: count(u.cacheWrite),
    reasoning: count(u.reasoning),
  };
}

/** Pi names a file `<time>_<id>.jsonl`. */
function piSessionId(path: string): string {
  const name = basename(path, '.jsonl');
  return name.slice(name.indexOf('_') + 1);
}

const pi: UsageReader = {
  tool: 'pi',
  sources: () => piSessionDirs(),
  read: (source, opts) => {
    const projects = new Map<string, string>();
    const projectOf = (path: string): string => {
      let p = projects.get(path);
      if (p === undefined) projects.set(path, p = readPiHeader(path)?.cwd ?? '');
      return p;
    };
    return recordsOfAppendOnlyFiles(source, '"usage"', (line, path) => {
      const rec = piRecord(line);
      return rec && { ...rec, session: `pi_${piSessionId(path)}`, ...(opts.projects ? { project: projectOf(path) } : {}) };
    }, opts);
  },
};

/**
 * Codex writes a `token_count` event with the total of the session and the usage
 * of the last reply. It repeats the event with the same total, so a record is an
 * event whose total changed. `turn_context` gives the model for the events after
 * it, so a read starts at the first line of the file.
 */
async function* readCodex(source: string, opts: ReadUsageOpts): AsyncGenerator<UsageRecord> {
  for (const { path } of transcriptsSince(source, opts.sinceMs)) {
    let model = '';
    let provider = 'openai';
    let lastTotal = '';
    let session = '';
    let origin: UsageOrigin = '';
    let project: string | undefined;
    for await (const { line } of matchingLines(path, ['"token_count"', '"turn_context"', '"session_meta"'])) {
      const o = parseJson(line);
      const p = o?.payload;
      if (!p || typeof p !== 'object') continue;
      if (o!.type === 'session_meta') {
        provider = text(p.model_provider) || provider;
        // A resumed session repeats the line of its parent after its own.
        project ??= text(p.cwd);
        session ||= text(p.id) && `codex_${text(p.id)}`;
        if (text(p.originator) === 'codex_exec') origin = 'script';
        continue;
      }
      if (o!.type === 'turn_context') { model = text(p.model) || model; continue; }
      const total = p.info?.total_token_usage;
      const last = p.info?.last_token_usage;
      if (p.type !== 'token_count' || !total || !last) continue;
      const mark = `${total.input_tokens}:${total.cached_input_tokens}:${total.output_tokens}`;
      if (mark === lastTotal) continue;
      lastTotal = mark;
      const ts = Date.parse(text(o!.timestamp));
      if (!(ts >= opts.sinceMs)) continue;
      const cacheRead = count(last.cached_input_tokens);
      const cacheWrite = count(last.cache_write_input_tokens);
      yield {
        key: `${text(o!.timestamp)}:${mark}`,
        ts, provider, model, session, origin, project,
        // The input count of Codex holds the cached tokens.
        input: Math.max(0, count(last.input_tokens) - cacheRead - cacheWrite),
        output: count(last.output_tokens),
        cacheRead, cacheWrite,
        reasoning: count(last.reasoning_output_tokens),
      };
    }
  }
}

const codex: UsageReader = { tool: 'codex', sources: () => codexSessionDirs(), read: readCodex };

/** The sessions that another session started. */
function opencodeChildren(db: NonNullable<ReturnType<typeof openSqliteReadonly>>): Set<string> {
  try {
    const rows = db.prepare('SELECT id FROM session WHERE parent_id IS NOT NULL').all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } catch (err) {
    // An older database has no such column.
    if (/no such (table|column)/.test(String(err))) return new Set();
    throw err;
  }
}

/** The project path of each session, by the rule of the session list. */
function opencodeProjects(db: NonNullable<ReturnType<typeof openSqliteReadonly>>): Map<string, string> {
  const rows = db.prepare('SELECT s.id, s.directory, p.worktree FROM session s LEFT JOIN project p ON s.project_id = p.id')
    .all() as Array<{ id: string; directory: string | null; worktree: string | null }>;
  return new Map(rows.map((r) => [r.id, opencodeProjectPath(r.worktree, r.directory)]));
}

async function* readOpencode(source: string, opts: ReadUsageOpts): AsyncGenerator<UsageRecord> {
  const db = openSqliteReadonly(source);
  if (!db) return;
  try {
    installOpencodeV2Views(db);
    const children = opencodeChildren(db);
    const projects = opts.projects ? opencodeProjects(db) : null;
    const rows = db.prepare(`
      SELECT id, session_id, time_created AS ts,
             json_extract(data, '$.providerID')         AS provider,
             json_extract(data, '$.modelID')            AS model,
             json_extract(data, '$.tokens.input')       AS input,
             json_extract(data, '$.tokens.output')      AS output,
             json_extract(data, '$.tokens.reasoning')   AS reasoning,
             json_extract(data, '$.tokens.cache.read')  AS cache_read,
             json_extract(data, '$.tokens.cache.write') AS cache_write
        FROM message
       WHERE time_created >= ? AND json_extract(data, '$.role') = 'assistant'`).iterate(opts.sinceMs) as Iterable<Json>;
    for (const r of rows) {
      yield {
        session: `opencode_${text(r.session_id)}`, origin: children.has(text(r.session_id)) ? 'subagent' : '',
        ...(projects ? { project: projects.get(text(r.session_id)) ?? '' } : {}),
        key: String(r.id), ts: Number(r.ts), provider: text(r.provider), model: text(r.model),
        input: count(r.input),
        // OpenCode counts the reasoning tokens apart from the output.
        output: count(r.output) + count(r.reasoning),
        cacheRead: count(r.cache_read), cacheWrite: count(r.cache_write), reasoning: count(r.reasoning),
      };
    }
  } finally {
    db.close();
  }
}

const opencode: UsageReader = {
  tool: 'opencode',
  sources: () => opencodeDbPaths().filter((p) => existsSync(p)),
  read: readOpencode,
};

/**
 * Antigravity keeps one SQLite file for each conversation. A `gen_metadata` row
 * is one reply: field 2 lists the steps it made, 1.4 holds the counts and 1.19
 * the model. The time of the reply is the start of its first step.
 */
async function* readAgy(brainDir: string, opts: ReadUsageOpts): AsyncGenerator<UsageRecord> {
  const dir = join(dirname(brainDir), 'conversations');
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.db')); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    if (Math.max(mtime(path), mtime(`${path}-wal`)) < opts.sinceMs) continue;
    const db = openSqliteReadonly(path);
    if (!db) continue;
    const project = opts.projects ? { project: agyProjectOf(brainDir, basename(name, '.db')) } : {};
    try {
      const stepAt = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
      const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all() as Array<{ idx: number; data: Uint8Array | null }>;
      for (const row of rows) {
        const rec = row.data ? agyRecord(name, row.idx, row.data, (step) => {
          const m = (stepAt.get(step) as { metadata?: Uint8Array } | undefined)?.metadata;
          const sec = m ? field(m, 1, 1) : undefined;
          return typeof sec === 'number' ? sec * 1000 : 0;
        }) : null;
        if (rec && rec.ts >= opts.sinceMs) yield { ...rec, ...project, session: `agy_${basename(name, '.db')}` };
      }
    } catch (err) {
      // A conversation of an older version has no such table.
      if (!/no such (table|column)/.test(String(err))) throw err;
    } finally {
      db.close();
    }
  }
}

export function agyRecord(conversation: string, idx: number, data: Uint8Array, stepTime: (step: number) => number): UsageRecord | null {
  try {
    const usage = field(data, 1, 4);
    if (!(usage instanceof Uint8Array)) return null;
    const n = (id: number): number => count(field(usage, id));
    let ts = 0;
    for (const step of packedInts(field(data, 2))) if ((ts = stepTime(step)) > 0) break;
    if (ts === 0) return null;
    return {
      key: `${conversation}:${idx}`, ts, provider: 'google', model: utf8(field(data, 1, 19)),
      input: n(2), output: n(3), cacheRead: n(5), cacheWrite: 0, reasoning: n(9),
    };
  } catch { return null; }
}

function mtime(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return 0; }
}

const agy: UsageReader = { tool: 'agy', sources: () => agyBrainDirs(), read: readAgy };

/** Hermes keeps one total for each session, so the total counts at the start of the session. */
async function* readHermes(source: string, opts: ReadUsageOpts): AsyncGenerator<UsageRecord> {
  const db = openSqliteReadonly(source);
  if (!db) return;
  try {
    const rows = db.prepare(`
      SELECT id, started_at, model, billing_provider, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, reasoning_tokens
             ${opts.projects ? ', git_repo_root, cwd' : ''}
        FROM sessions`).iterate() as Iterable<Json>;
    for (const r of rows) {
      yield {
        session: `hermes_${String(r.id)}`,
        ...(opts.projects ? { project: text(r.git_repo_root) || text(r.cwd) } : {}),
        key: String(r.id), ts: Math.round(Number(r.started_at) * 1000), provider: text(r.billing_provider), model: text(r.model),
        input: count(r.input_tokens), output: count(r.output_tokens),
        cacheRead: count(r.cache_read_tokens), cacheWrite: count(r.cache_write_tokens), reasoning: count(r.reasoning_tokens),
      };
    }
  } catch (err) {
    if (!/no such (table|column)/.test(String(err))) throw err;
  } finally {
    db.close();
  }
}

const hermes: UsageReader = {
  tool: 'hermes',
  sources: () => hermesDbPaths().filter((p) => existsSync(p)),
  read: readHermes,
  wholeSessions: true,
};

export const USAGE_READERS: readonly UsageReader[] = [claude, codex, opencode, pi, agy, hermes];
