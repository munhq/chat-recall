/**
 * OpenCode backend. Owns ~/.local/share/opencode/opencode.db
 * (overridable via CHAT_RECALL_OPENCODE_DB).
 *
 * OpenCode stores everything in SQLite — sessions in `session`, messages in
 * `message`, parts (text + tool calls) in `part`. There is no per-session
 * file on disk, so SessionLocation.path points at the DB and every backend
 * read goes through queries scoped by session_id.
 *
 * IDs are prefixed: 'opencode_<session-id>'.
 */

import { opencodeProjectPath } from './opencode-project.js';
import type { DatabaseSync } from 'node:sqlite';
import { openOpencodeDb, openOpencodeDbOrThrow } from './opencode-v2.js';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { opencodeDbPath, opencodeDbPaths } from '../tool-paths.js';

/**
 * Byte budget for one `exportRawSession` dump.
 *
 * A part row holds a full tool output, and the dump keeps every row buffer plus
 * the final concatenation, so an unbounded dump holds the session twice. A
 * session with large parts took the watch process to 1.5 GiB of anonymous
 * memory for 20 s while the rest of the walk stayed under 500 MB. Past the
 * budget the dump keeps the rows that fit and appends a `truncated` marker, so
 * a reader knows the dump is short instead of reading a cut line.
 *
 * Override with CHAT_RECALL_OPENCODE_DUMP_MAX_BYTES.
 */
export const DEFAULT_DUMP_MAX_BYTES = 64 * 1024 * 1024;

export function dumpMaxBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CHAT_RECALL_OPENCODE_DUMP_MAX_BYTES;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DUMP_MAX_BYTES;
}

// OpenCode keeps its sessions in its own SQLite file, so indexing it means
// reading that file. That read is the ONLY reason this project touches SQLite
// at all — every one of chat-recall's own stores is Postgres.
//
// It uses Node's built-in `node:sqlite` (22.5+, stable on the 24 we ship), not
// better-sqlite3. The old driver was a native optionalDependency, so this file
// carried a lazy loader that degraded to "OpenCode sessions will be skipped"
// whenever the module failed to build or was omitted — a whole tool silently
// missing because of a C++ toolchain. The runtime provides the reader now, so
// availability is just "does the file exist".

import type {
  ToolBackend,
  SessionLocation,
  SessionRef,
  ListSessionsOpts,
  ExtractTurnsOpts,
  LiveScanEditsResult,
  CanonicalEvent,
  EditDelta,
  CollectRecentEditsOpts,
  RawSessionExport,
} from '../tool-backend.js';
import type { ExtractedTurns } from '../session-turns.js';
import type { SessionDiffResult } from '../session-replay.js';
import type { SessionOutcome } from '../session-outcome.js';
import type { SessionCommitsResult } from '../session-git.js';
import type { EditOp, SessionEdit } from '../live-session-scan.js';

import { computeOutcome } from '../session-outcome.js';
import { getSessionCommits } from '../session-git.js';
import {
  extractTurnsFromEvents,
  liveScanEditsFromEvents,
  replayFromEvents,
} from '../generic-engine.js';
import { flatString } from '../flat-string.js';

const PREFIX = 'opencode_';

export class OpencodeBackend implements ToolBackend {
  readonly id = 'opencode' as const;
  readonly idPrefix = PREFIX;
  readonly displayName = 'OpenCode';

  /**
   * Path to the SQLite db. Env override is the *full path*, not a directory,
   * so users can point at a fixture without juggling subpath conventions.
   */
  dbPath(): string { return opencodeDbPath(); }

  homeDir(): string {
    // The "home" is the directory that contains the db, plus its sibling
    // assets (plans/, etc.).
    return dirname(this.dbPath());
  }

  // ── Subpath helpers ────────────────────────────────────────────
  plansDir(): string { return join(this.homeDir(), 'plans'); }
  /** Root that holds OpenCode's global config dir (~/.config/opencode). */
  private configRoot(): string {
    return join(process.env.HOME || homedir(), '.config', 'opencode');
  }
  /**
   * Canonical OpenCode skills location. The current docs use the plural
   * `skills/`; the singular `skill/` (and `~/.opencode/skill[s]/`) are read
   * for backwards compat and surfaced by `SkillsSource`. We WRITE to the
   * plural canonical dir for "promote skill to OpenCode" actions.
   */
  skillsDir(): string { return join(this.configRoot(), 'skills'); }
  /** Custom slash commands — markdown with frontmatter, plural canonical dir. */
  commandsDir(): string { return join(this.configRoot(), 'commands'); }
  /** Agent/subagent definitions — markdown with frontmatter. */
  agentsDir(): string { return join(this.configRoot(), 'agents'); }

  /** Every configured OpenCode database, primary first. Unlike the other tools
   *  OpenCode stores sessions in a FILE, so a second profile means a second db
   *  (`~/.local/share/opencode-work/opencode.db`) rather than a second dir. */
  dbPaths(): string[] { return opencodeDbPaths(); }

  isAvailable(): boolean {
    return this.dbPaths().some((p) => existsSync(p));
  }

  /**
   * Which database holds this session. Sessions are keyed by id inside a db, so
   * a per-session query has to be routed to the right file — using the primary
   * for everything made every session in a secondary profile look absent.
   * Cached because it costs one query per db and is asked repeatedly.
   */
  dbPathFor(rawId: string): string {
    const cached = this._dbForSession.get(rawId);
    if (cached) return cached;
    for (const path of this.dbPaths()) {
      if (!existsSync(path)) continue;
      const db = openReadonly(path);
      if (!db) continue;
      try {
        const row = db.prepare('SELECT 1 AS ok FROM session WHERE id = ?').get(rawId);
        if (row) { this._dbForSession.set(rawId, path); return path; }
      } catch { /* schema mismatch — try the next db */ }
      finally { db.close(); }
    }
    // Not found anywhere: return the primary so callers fail the same way they
    // did before rather than throwing.
    return this.dbPaths()[0] ?? opencodeDbPath();
  }

  private readonly _dbForSession = new Map<string, string>();

  /** Tests, and anything that adds a profile mid-process. */
  _clearDbRouting(): void { this._dbForSession.clear(); }

  // ── ID handling ────────────────────────────────────────────────
  matchesId(id: string): boolean { return id.startsWith(PREFIX); }
  toRawId(id: string): string { return id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id; }
  toPrefixedId(rawId: string): string { return rawId.startsWith(PREFIX) ? rawId : PREFIX + rawId; }

  // ── Location ───────────────────────────────────────────────────
  findSession(id: string): SessionLocation | null {
    if (!this.isAvailable()) return null;
    const rawId = this.toRawId(id);
    const db = openReadonly(this.dbPathFor(rawId));
    if (!db) return null;
    try {
      const row = db.prepare(`
        SELECT s.id, s.directory, s.time_updated, p.worktree as project_path
        FROM session s LEFT JOIN project p ON s.project_id = p.id
        WHERE s.id = ?
      `).get(rawId) as { directory: string | null; time_updated: number; project_path: string | null } | undefined;
      if (!row) return null;
      return {
        path: this.dbPathFor(rawId),
        format: 'sqlite',
        projectDir: '',
        projectPath: opencodeProjectPath(row.project_path, row.directory),
        mtime: row.time_updated || 0,
      };
    } finally { db.close(); }
  }

  listSessions(opts: ListSessionsOpts = {}): SessionRef[] {
    if (!this.isAvailable()) return [];
    // Sessions live in a db per profile, so listing spans every db. Dedupe by
    // id (one conversation, wherever it is stored) keeping the freshest row.
    const byId = new Map<string, SessionRef>();
    for (const dbPath of this.dbPaths()) {
      for (const ref of this.listSessionsInDb(dbPath, opts)) {
        const prior = byId.get(ref.rawId);
        if (!prior || ref.mtime > prior.mtime) byId.set(ref.rawId, ref);
      }
    }
    const all = [...byId.values()].sort((a, b) => b.mtime - a.mtime);
    return opts.limit ? all.slice(0, opts.limit) : all;
  }

  /** listSessions against ONE database. */
  private listSessionsInDb(dbPath: string, opts: ListSessionsOpts): SessionRef[] {
    const cutoff = opts.sinceMs ?? 0;
    const filter = opts.projectFilter?.toLowerCase();
    const db = openReadonly(dbPath);
    if (!db) return [];

    try {
      const rows = db.prepare(`
        SELECT s.id, s.directory, s.time_created, s.time_updated,
               p.worktree as project_path
        FROM session s
        LEFT JOIN project p ON s.project_id = p.id
        WHERE s.time_updated >= ?
        ORDER BY s.time_updated DESC
      `).all(cutoff) as Array<{
        id: string;
        directory: string | null;
        time_created: number;
        time_updated: number;
        project_path: string | null;
      }>;

      const out: SessionRef[] = [];
      for (const row of rows) {
        const projectPath = opencodeProjectPath(row.project_path, row.directory);
        if (filter && !projectPath.toLowerCase().includes(filter)) continue;

        const firstPrompt = opts.previews === false ? '' : this.firstUserPrompt(db, row.id);
        const messageCount = opts.previews === false
          ? 0
          : (db.prepare('SELECT COUNT(*) as c FROM message WHERE session_id = ?').get(row.id) as { c: number } | undefined)?.c ?? 0;

        const created = new Date(row.time_created || row.time_updated).toISOString();
        const modified = new Date(row.time_updated).toISOString();
        out.push({
          toolId: 'opencode',
          rawId: row.id,
          prefixedId: this.toPrefixedId(row.id),
          projectPath,
          projectDir: '',
          fullPath: dbPath,
          created,
          modified,
          mtime: row.time_updated,
          firstPrompt,
          messageCount,
        });

        if (opts.limit && out.length >= opts.limit) break;
      }
      return out;
    } finally { db.close(); }
  }

  /**
   * The first user text part of a session.
   *
   * Walks the session's user messages oldest first through the
   * (session_id, time_created, id) index and stops at the first one with a
   * text part. The role and the text are read by SQLite: a first message can
   * carry whole diffs in `summary` (107 MB on one row), and parsing that in JS
   * to read one field took the process to 510 MB. The earlier query filtered
   * every part and message with LIKE and then sorted, so it read all of a
   * session's data: 423 MB for a 236-session listing.
   */
  private firstUserPrompt(db: DatabaseSync, sessionId: string): string {
    try {
      // Older OpenCode schemas have no time_created column. Insertion order
      // (rowid) is the order there.
      const has = (table: string, col: string) =>
        !!db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`).get(table, col);
      const msgOrder = has('message', 'time_created') ? 'time_created, id' : 'rowid';
      const partOrder = has('part', 'time_created') ? 'time_created, id' : 'rowid';
      const nextUser = db.prepare(
        `SELECT id, ${msgOrder === 'rowid' ? 'rowid AS k1, 0 AS k2' : 'time_created AS k1, id AS k2'} FROM message
          WHERE session_id = ? AND (${msgOrder === 'rowid' ? 'rowid, 0' : 'time_created, id'}) > (?, ?)
            AND json_extract(data, '$.role') = 'user'
          ORDER BY ${msgOrder} LIMIT 1`,
      );
      const firstText = db.prepare(
        `SELECT substr(json_extract(data, '$.text'), 1, 400) AS text FROM part
          WHERE message_id = ? AND json_extract(data, '$.type') = 'text'
            AND length(trim(json_extract(data, '$.text'))) > 0
          ORDER BY ${partOrder} LIMIT 1`,
      );
      let k1: number | string = Number.MIN_SAFE_INTEGER, k2: number | string = msgOrder === 'rowid' ? 0 : '';
      for (;;) {
        const m = nextUser.get(sessionId, k1, k2) as { id: string; k1: number | string; k2: number | string } | undefined;
        if (!m) return '';
        k1 = m.k1; k2 = m.k2;
        const t = firstText.get(m.id) as { text: string | null } | undefined;
        if (t?.text) return flatString(t.text.slice(0, 200));
      }
    } catch {
      return '';   // a preview must never fail a listing
    }
  }

  /** OpenCode auto-generates a session title (model-written, distinct from the
   *  first prompt — e.g. "Replacing Claude with Gemini CLI"). It's a plain
   *  column on the session row. */
  getNativeTitle(rawId: string): string | null {
    const db = openReadonly(this.dbPathFor(rawId));
    if (!db) return null;
    try {
      const row = db.prepare('SELECT title FROM session WHERE id = ?').get(rawId) as { title: string | null } | undefined;
      const t = row?.title?.trim();
      return t ? t.slice(0, 200) : null;
    } catch { return null; } finally { db.close(); }
  }

  // ── Generic-engine inputs ───────────────────────────────────────

  readonly fileToolMap: Record<string, EditOp> = {
    edit:  'edit',
    write: 'write',
    read:  'read',
  };

  /**
   * OpenCode's edit/write parts carry the diff inline:
   *   - edit:  { state.input: { filePath, oldString, newString } }
   *   - write: { state.input: { filePath, content } }
   *
   * Note: readEvents already extracts state.input as toolInput, so the
   * input shape here matches exactly.
   */
  extractEditDelta(toolName: string, input: unknown): EditDelta | null {
    if (input == null || typeof input !== 'object') return null;
    const inp = input as Record<string, unknown>;
    if (toolName === 'edit') {
      const before = typeof inp.oldString === 'string' ? inp.oldString
                  : typeof inp.old_string === 'string' ? inp.old_string : null;
      const after  = typeof inp.newString === 'string' ? inp.newString
                  : typeof inp.new_string === 'string' ? inp.new_string : null;
      if (before === null && after === null) return null;
      return { before, after };
    }
    if (toolName === 'write') {
      const after = typeof inp.content === 'string' ? inp.content : null;
      return { before: '', after };
    }
    return null;
  }

  /**
   * Read every part for the session and emit canonical events. OpenCode
   * stores parts in SQLite — `data` is JSON with `{type:'text'|'tool', ...}`,
   * and the `message.role` lives in a sibling table.
   */
  readEvents(rawId: string, opts?: { payloadCap?: number }): CanonicalEvent[] {
    if (!this.isAvailable()) return [];
    const ocId = this.toRawId(rawId);
    const db = openReadonly(this.dbPathFor(rawId));
    if (!db) return [];

    try {
      const sessRow = db.prepare('SELECT id FROM session WHERE id = ?').get(ocId);
      if (!sessRow) return [];

      // Stream rows with .iterate() instead of .all() so large sessions (100MB+)
      // never materialize every raw part.data + message.data row in V8 heap at once.
      const stmt = db.prepare(`
        SELECT p.id, p.message_id, p.time_created, p.data, m.data AS msg_data
        FROM part p JOIN (SELECT id, data FROM message WHERE session_id = ?) m ON m.id = p.message_id
        WHERE p.session_id = ? ORDER BY p.time_created ASC
      `);
      const events: CanonicalEvent[] = [];
      let lineNum = 0;
      const payloadCap = opts?.payloadCap;
      for (const row of stmt.iterate(ocId, ocId)) {
        lineNum++;
        pushPartRowEvents(
          row as { id: string; message_id: string; time_created: number; data: string; msg_data: string },
          lineNum,
          events,
          payloadCap,
        );
      }
      return events;
    } finally { db.close(); }
  }

  readEventsFromText(text: string): CanonicalEvent[] {
    const parts: Array<{ id: string; message_id: string; time_created: number; data: string; msg_data: string }> = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      let parsed: any; try { parsed = JSON.parse(line); } catch { continue; }
      if (parsed?.kind !== 'part' || !parsed.row) continue;
      const r = parsed.row;
      parts.push({
        id: String(r.part_id ?? r.id ?? ''),
        message_id: String(r.message_id ?? ''),
        time_created: Number(r.time_created ?? 0),
        data: String(r.part_data ?? r.data ?? ''),
        msg_data: String(r.message_data ?? r.msg_data ?? '{}'),
      });
    }
    return partRowsToEvents(parts);
  }

  isAppendOnly(): boolean {
    return true;
  }

  appendCursor(prefixedId: string): number {
    if (!this.isAvailable()) return 0;
    const realId = this.toRawId(prefixedId);
    const db = openReadonly(this.dbPathFor(realId));
    if (!db) return 0;
    try {
      // OpenCode 2.x exposes `part` as a TEMP VIEW (no `rowid` column), so
      // use a deterministic row count instead of MAX(rowid).
      const row = db.prepare('SELECT COUNT(*) AS cur FROM part WHERE session_id = ?')
        .get(realId) as { cur: number } | undefined;
      return Number(row?.cur ?? 0);
    } catch { return 0; } finally { db.close(); }
  }

  async readFromOffset(prefixedId: string, offset: number, maxBytes = 8 * 1024 * 1024): Promise<{ text: string; newOffset: number; skippedBytes?: number }> {
    if (!this.isAvailable()) return { text: '', newOffset: offset };
    const realId = this.toRawId(prefixedId);
    const db = openReadonly(this.dbPathFor(realId));
    if (!db) return { text: '', newOffset: offset };
    try {
      // OpenCode 2.x exposes `part` as a TEMP VIEW (no `rowid` column), so
      // page by deterministic (time_created, id) order using OFFSET.
      const rows = db.prepare(`
        SELECT m.id AS message_id, m.data AS message_data, p.id AS part_id, p.data AS part_data, p.time_created
        FROM part p JOIN (SELECT id, data FROM message WHERE session_id = ?) m ON p.message_id = m.id
        WHERE p.session_id = ?
        ORDER BY p.time_created ASC, p.id ASC
        LIMIT -1 OFFSET ?
      `);
      const lines: string[] = [];
      let bytes = 0;
      let lastCursor = offset;
      for (const raw of rows.iterate(realId, realId, Math.max(0, offset))) {
        const r = raw as Record<string, unknown>;
        const line = `${JSON.stringify({ kind: 'part', row: r })}\n`;
        if (bytes > 0 && bytes + line.length > maxBytes) break;
        lines.push(line);
        bytes += line.length;
        lastCursor++;
        if (bytes >= maxBytes) break;
      }
      if (lines.length === 0) return { text: '', newOffset: offset };
      return { text: lines.join(''), newOffset: lastCursor };
    } catch {
      return { text: '', newOffset: offset };
    } finally { db.close(); }
  }

  // ── Per-session operations — all delegate to the generic engine ─

  extractTurns(id: string, opts: ExtractTurnsOpts = {}): ExtractedTurns {
    const events = this.readEvents(this.toRawId(id));
    return extractTurnsFromEvents(this.toPrefixedId(id), events, opts);
  }

  liveScanEdits(id: string): LiveScanEditsResult {
    const located = this.findSession(this.toRawId(id));
    if (!located) {
      return { found: false, projectPath: '', projectDir: '', edits: [], fileMtime: 0, tool: 'opencode' };
    }
    const events = this.readEvents(this.toRawId(id));
    return liveScanEditsFromEvents(events, this.fileToolMap, {
      sessionId: this.toPrefixedId(id),
      tool: 'opencode',
      projectPath: located.projectPath,
      projectDir: located.projectDir,
      fileMtime: located.mtime,
      found: true,
    });
  }

  replay(id: string): SessionDiffResult {
    const located = this.findSession(this.toRawId(id));
    if (!located) {
      return { sessionId: this.toPrefixedId(id), found: false, projectPath: '', files: [], totalLinesAdded: 0, totalLinesRemoved: 0 };
    }
    const events = this.readEvents(this.toRawId(id));
    return replayFromEvents(this.toPrefixedId(id), events, this.fileToolMap, this.extractEditDelta.bind(this), {
      projectPath: located.projectPath,
      found: true,
    });
  }

  computeOutcome(id: string, opts?: { commitBufferMinutes?: number }): SessionOutcome {
    return computeOutcome(this.toPrefixedId(id), opts);
  }

  /**
   * Native fast-path for `computeOutcome` — OpenCode stores
   * `summary_files` / `summary_additions` / `summary_deletions` directly
   * on the session row. Reading those + a SELECT DISTINCT for file paths
   * is far cheaper than replaying every part. Returns null when the row
   * is missing or the totals are zero (in which case the composer falls
   * through to the generic replay).
   */
  preComputedOutcomeStats(id: string): { filesChanged: string[]; totalLinesAdded: number; totalLinesRemoved: number } | null {
    if (!this.isAvailable()) return null;
    const ocId = this.toRawId(id);
    const db = openReadonly(this.dbPathFor(this.toRawId(id)));
    if (!db) return null;
    try {
      const row = db.prepare(`
        SELECT summary_additions, summary_deletions
        FROM session WHERE id = ?
      `).get(ocId) as { summary_additions: number | null; summary_deletions: number | null } | undefined;
      if (!row) return null;
      const totalAdd = row.summary_additions || 0;
      const totalRem = row.summary_deletions || 0;
      // Pull the list of file paths touched by tool parts in this session.
      const fileRows = db.prepare(`
        SELECT DISTINCT data
        FROM part
        WHERE session_id = ?
          AND data LIKE '%"type":"tool"%'
          AND (data LIKE '%"tool":"edit"%' OR data LIKE '%"tool":"write"%')
      `).all(ocId) as Array<{ data: string }>;
      const files = new Set<string>();
      for (const r of fileRows) {
        try {
          const d = JSON.parse(r.data);
          const file = d?.state?.input?.filePath || d?.state?.input?.file_path || d?.state?.input?.path;
          if (typeof file === 'string' && file.trim()) files.add(file);
        } catch { /* skip */ }
      }
      return { filesChanged: [...files], totalLinesAdded: totalAdd, totalLinesRemoved: totalRem };
    } finally { db.close(); }
  }

  /**
   * Batched recent-edits collector — single SQL across all parts since
   * `sinceMs`, no per-session loop. Materially faster than calling
   * `liveScanEdits` per session for activity-timeline-style queries.
   */
  collectRecentEdits(opts: CollectRecentEditsOpts): SessionEdit[] {
    if (!this.isAvailable()) return [];
    const db = openReadonly(this.dbPath());
    if (!db) return [];

    try {
      const rows = db.prepare(`
        SELECT
          p.session_id,
          p.time_created,
          p.data,
          s.directory,
          pr.worktree AS project_path
        FROM part p
        JOIN session s ON s.id = p.session_id
        LEFT JOIN project pr ON pr.id = s.project_id
        WHERE p.time_created >= ?
          AND p.data LIKE '%"type":"tool"%'
          AND (p.data LIKE '%"tool":"edit"%' OR p.data LIKE '%"tool":"write"%' OR p.data LIKE '%"tool":"read"%')
        ORDER BY p.time_created DESC
      `).all(opts.sinceMs) as Array<{
        session_id: string;
        time_created: number;
        data: string;
        directory: string | null;
        project_path: string | null;
      }>;

      const edits: SessionEdit[] = [];
      for (const r of rows) {
        const projectPath = opencodeProjectPath(r.project_path, r.directory);
        if (opts.projectFilter && !projectPath.toLowerCase().includes(opts.projectFilter.toLowerCase())) continue;

        let d: any;
        try { d = JSON.parse(r.data); } catch { continue; }
        const name = d?.tool as string;
        if (!name || !(name in this.fileToolMap)) continue;
        const inp = d?.state?.input || {};
        const file = inp.filePath || inp.file_path || inp.path;
        if (typeof file !== 'string' || !file.trim()) continue;

        edits.push({
          ts: r.time_created,
          tsIso: new Date(r.time_created).toISOString(),
          sessionId: this.toPrefixedId(r.session_id),
          projectPath,
          file,
          op: this.fileToolMap[name],
          toolName: name,
          tool: 'opencode',
          line: 0,
        });
      }
      return edits;
    } finally { db.close(); }
  }
  getCommits(
    id: string,
    files: string[],
    startMs: number,
    endMs: number,
    bufferMinutes?: number,
  ): SessionCommitsResult {
    return getSessionCommits(this.toPrefixedId(id), files, startMs, endMs, bufferMinutes);
  }
  /** The bytes of the dump of a session, summed in SQLite: no row is read into the process. */
  rawSessionBytes(id: string): number {
    const dbPath = this.dbPath();
    if (!existsSync(dbPath)) return 0;
    const realId = this.toRawId(id);
    const db = openOpencodeDbOrThrow(dbPath);
    try {
      const row = db.prepare(`
        SELECT COALESCE(SUM(LENGTH(CAST(p.data AS BLOB)) + LENGTH(CAST(m.data AS BLOB))), 0) AS bytes
        FROM part p JOIN (SELECT id, data FROM message WHERE session_id = ?) m ON p.message_id = m.id
        WHERE p.session_id = ?
      `).get(realId, realId) as { bytes: number } | undefined;
      return Number(row?.bytes ?? 0);
    } catch { return 0; } finally { db.close(); }
  }

  /** The lines of the dump, one row at a time. Every line ends with a newline. */
  *iterateRawSessionLines(id: string): Iterable<string> {
    const dbPath = this.dbPath();
    if (!existsSync(dbPath)) return;
    const realId = this.toRawId(id);
    const db = openOpencodeDbOrThrow(dbPath);
    try {
      const session = db.prepare(`SELECT * FROM session WHERE id = ?`).get(realId);
      if (!session) return;
      yield `${JSON.stringify({ kind: 'session', row: session })}\n`;
      const rows = db.prepare(`
        SELECT m.id AS message_id, m.data AS message_data, p.id AS part_id, p.data AS part_data, p.time_created
        FROM part p JOIN (SELECT id, data FROM message WHERE session_id = ?) m ON p.message_id = m.id
        WHERE p.session_id = ?
        ORDER BY p.time_created ASC, p.id ASC
      `);
      for (const r of rows.iterate(realId, realId)) yield `${JSON.stringify({ kind: 'part', row: r })}\n`;
    } finally { db.close(); }
  }

  exportRawSession(id: string): RawSessionExport | null {
    // DB-based tool: a deterministic JSONL dump of this session's rows —
    // one line per row, stable ordering — so the archive is independent of
    // OpenCode's mutable SQLite file (vacuum/compaction/deletion).
    const dbPath = this.dbPath();
    if (!existsSync(dbPath)) return null;
    const realId = this.toRawId(id);
    const db = openOpencodeDbOrThrow(dbPath);
    try {
      const session = db.prepare(`SELECT * FROM session WHERE id = ?`).get(realId);
      if (!session) return null;
      const rows = db.prepare(`
        SELECT m.id AS message_id, m.data AS message_data, p.id AS part_id, p.data AS part_data, p.time_created
        FROM part p JOIN (SELECT id, data FROM message WHERE session_id = ?) m ON p.message_id = m.id
        WHERE p.session_id = ?
        ORDER BY p.time_created ASC, p.id ASC
      `);
      // ONE encoded Buffer per row, not four copies of the whole session.
      // Read as .all(): every part row (each holding full tool output) landed in
      // an array, then JSON.stringify produced one string per row, then
      // lines.join('\n') built one string the size of the session, then
      // Buffer.from copied it again. On a session with large parts that is four
      // live copies, and a walk capped at a 384 MB V8 heap reached 1.6 GiB RSS
      // on it — the container half of the memory came from here. Iterating and
      // encoding per row holds the row buffers plus the final buffer.
      // The dump also stays inside a byte budget: rows past it are skipped and
      // one `truncated` line says how many, so memory stays bounded whatever
      // size the session grew to.
      const budget = dumpMaxBytes();
      const chunks: Buffer[] = [Buffer.from(`${JSON.stringify({ kind: 'session', row: session })}\n`, 'utf-8')];
      let used = chunks[0].length;
      let skipped = 0;
      for (const r of rows.iterate(realId, realId)) {
        const encoded = Buffer.from(`${JSON.stringify({ kind: 'part', row: r })}\n`, 'utf-8');
        if (used + encoded.length > budget) { skipped++; continue; }
        used += encoded.length;
        chunks.push(encoded);
      }
      if (skipped > 0) {
        chunks.push(Buffer.from(`${JSON.stringify({ kind: 'truncated', skipped_rows: skipped, limit_bytes: budget })}\n`, 'utf-8'));
      }
      const mtime = (session as any).time_updated || (session as any).time_created || Date.now();
      return {
        tool: 'opencode',
        mtime: Number(mtime),
        files: [{ name: `${realId}.dump.jsonl`, bytes: Buffer.concat(chunks) }],
      };
    } catch { return null; } finally { db.close(); }
  }
}

export const opencodeBackend = new OpencodeBackend();

// ── Local helpers ────────────────────────────────────────────────────

function openReadonly(path: string): DatabaseSync | null {
  return openOpencodeDb(path);
}

function capToolInput(value: unknown, cap: number): unknown {
  if (typeof value === 'string') {
    return value.length > cap ? `${value.slice(0, cap)}… [truncated ${value.length - cap} chars]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => capToolInput(v, cap));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = capToolInput(v, cap);
    }
    return out;
  }
  return value;
}

function pushPartRowEvents(
  p: { id: string; message_id: string; time_created: number; data: string; msg_data: string },
  lineNum: number,
  events: CanonicalEvent[],
  payloadCap?: number,
): void {
  const ts = p.time_created;
  const tsIso = ts ? new Date(ts).toISOString() : undefined;
  let d: any; try { d = JSON.parse(p.data); } catch { return; }
  let role = '';
  try { role = String(JSON.parse(p.msg_data || '{}').role || ''); } catch { /* leave blank */ }

  if (d?.type === 'text') {
    const rawText = String(d.text || '').trim();
    if (!rawText) return;
    events.push({
      kind: role === 'user' ? 'user' : 'assistant_text',
      ts, tsIso, line: lineNum, text: rawText,
    });
  } else if (d?.type === 'tool') {
    const toolName = String(d.tool || '');
    const callId = String(d.callID || d.id || p.id);
    const rawInput = d?.state?.input || {};
    const command = toolName === 'bash' && typeof rawInput.command === 'string'
      ? (rawInput.command as string) : undefined;
    const toolInput = payloadCap && payloadCap > 0 ? capToolInput(rawInput, payloadCap) : rawInput;
    events.push({
      kind: 'tool_use', ts, tsIso, line: lineNum,
      toolName, toolUseId: callId, toolInput, command: payloadCap && payloadCap > 0 && command && command.length > payloadCap ? command.slice(0, payloadCap) : command,
    });
    const out = d?.state?.output;
    if (out !== undefined && out !== null) {
      const body = typeof out === 'string' ? out : JSON.stringify(out);
      const resultBody = payloadCap && payloadCap > 0 && body.length > payloadCap
        ? `${body.slice(0, payloadCap)}… [truncated ${body.length - payloadCap} chars]`
        : body;
      events.push({
        kind: 'tool_result', ts, tsIso, line: lineNum,
        toolUseId: callId, toolName, resultBody,
        resultIsError: d?.state?.status === 'error',
        resultBytes: body.length,
      });
    }
  }
}

function partRowsToEvents(
  parts: Array<{ id: string; message_id: string; time_created: number; data: string; msg_data: string }>,
  payloadCap?: number,
): CanonicalEvent[] {
  const events: CanonicalEvent[] = [];
  let lineNum = 0;
  for (const p of parts) {
    lineNum++;
    pushPartRowEvents(p, lineNum, events, payloadCap);
  }
  return events;
}
