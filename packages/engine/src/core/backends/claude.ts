/**
 * Claude Code backend. Owns ~/.claude (overridable via CHAT_RECALL_CLAUDE_HOME).
 *
 * Claude session ids are bare UUIDs — there is no string prefix. Sessions
 * live as JSONL transcripts under <home>/projects/<encoded-project>/<uuid>.jsonl,
 * with optional sibling subagents/<id>.jsonl files for /explore-style splits.
 */

import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'fs';
import { memoInSessionScope } from '../live-session-scan.js';
import { join, basename } from 'path';
import { claudeHomeDir, claudeProjectDirs } from '../tool-paths.js';

import type {
  ToolBackend,
  RawSessionExport,
  SessionLocation,
  SessionRef,
  ListSessionsOpts,
  ExtractTurnsOpts,
  LiveScanEditsResult,
  CanonicalEvent,
  EventLineReader,
  EditDelta,
  CollectRecentEditsOpts,
} from '../tool-backend.js';
import type { ExtractedTurns } from '../session-turns.js';
import type { SessionDiffResult } from '../session-replay.js';
import type { SessionOutcome } from '../session-outcome.js';
import type { SessionCommitsResult } from '../session-git.js';
import type { EditOp, SessionEdit } from '../live-session-scan.js';

import {
  findSessionFile, findSessionFiles, resolveSessionContentPaths,
  resolveSessionContentGroups, readSessionGroupText,
} from '../live-session-scan.js';
import { computeOutcome } from '../session-outcome.js';
import { getSessionCommits } from '../session-git.js';
import { extractFirstUserPromptSync } from '../first-prompt.js';
import { readTailFromOffset, readSourcesFromOffset, type TailRead } from './tail-read.js';
import { resolveProjectDirName } from '../project-dir-name.js';
import { originFromText, queuedCommandPrompt, userRecordOrigin } from '../claude-prompt-origin.js';
import {
  extractTurnsFromEvents,
  liveScanEditsFromEvents,
  replayFromEvents,
} from '../generic-engine.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Remove system-reminder blocks and return what the person actually typed.
 *
 * The harness appends these to genuine prompts, so a contains-check that
 * discards the whole record loses the prompt as well as the reminder.
 */
function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

export class ClaudeBackend implements ToolBackend {
  readonly id = 'claude' as const;
  readonly idPrefix = '';
  readonly displayName = 'Claude';

  homeDir(): string { return claudeHomeDir(); }

  // ── Subpath helpers used by the parser/source layer ─────────────
  projectsDir(): string { return join(this.homeDir(), 'projects'); }
  plansDir(): string { return join(this.homeDir(), 'plans'); }
  todosDir(): string { return join(this.homeDir(), 'todos'); }
  /** Legacy task-list directory still used by older Claude Code releases. */
  tasksDir(): string { return join(this.homeDir(), 'tasks'); }
  pasteCacheDir(): string { return join(this.homeDir(), 'paste-cache'); }
  skillsDir(): string { return join(this.homeDir(), 'skills'); }
  agentsDir(): string { return join(this.homeDir(), 'agents'); }
  commandsDir(): string { return join(this.homeDir(), 'commands'); }
  pluginsManifestPath(): string { return join(this.homeDir(), 'plugins', 'installed_plugins.json'); }
  hooksFile(): string { return join(this.homeDir(), 'hooks.json'); }
  settingsFile(): string { return join(this.homeDir(), 'settings.json'); }
  historyFile(): string { return join(this.homeDir(), 'history.jsonl'); }

  isAvailable(): boolean {
    return existsSync(this.projectsDir());
  }

  // ── ID handling ────────────────────────────────────────────────
  /**
   * Claude IDs are bare UUIDs. We don't need to reject sibling-tool
   * prefixes here — `getBackendForId` tries every prefixed backend
   * first, and only falls through to Claude when none match. So this
   * matcher only sees non-prefixed inputs.
   */
  matchesId(id: string): boolean {
    return UUID_RE.test(id);
  }
  toRawId(id: string): string { return id; }
  toPrefixedId(rawId: string): string { return rawId; }

  // ── Location ───────────────────────────────────────────────────
  /** Claude Code writes an `ai-title` event (`{type:'ai-title', aiTitle}`) into
   *  the transcript when it auto-titles a session. Return the most recent one.
   *  Only JSON.parse lines that mention the marker — cheap even on big files. */
  getNativeTitle(rawId: string): string | null {
    const located = findSessionFile(rawId);
    if (!located) return null;
    // Claude writes the `ai-title` event EARLY (≈line 12) and it's stable
    // (verified: first == last). Read only the head (64 KB) — a transcript can
    // be many MB and reconciliation scans thousands of them, so reading whole
    // files was the dominant cost. Return on the first ai-title found.
    let head: string;
    try {
      const fd = openSync(located.path, 'r');
      try {
        const buf = Buffer.alloc(65536);
        const n = readSync(fd, buf, 0, buf.length, 0);
        head = buf.toString('utf-8', 0, n);
      } finally { closeSync(fd); }
    } catch { return null; }
    for (const line of head.split('\n')) {
      if (!line.includes('"ai-title"')) continue;
      try {
        const o = JSON.parse(line);
        if (o?.type === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle.trim()) {
          return o.aiTitle.trim().slice(0, 200);
        }
      } catch { /* skip malformed (e.g. the truncated last line of the 64KB window) */ }
    }
    return null;
  }

  findSession(id: string): SessionLocation | null {
    const rawId = this.toRawId(id);
    const copies = findSessionFiles(rawId);
    const located = copies[0];
    if (!located) return null;
    // Path stays the primary home's (it is the canonical location for project
    // grouping), but mtime is the NEWEST across homes — otherwise a session
    // whose live half sits in a secondary profile reports the stale primary's
    // timestamp and every freshness check downstream believes it is untouched.
    let mtime = 0;
    for (const c of copies) {
      try { mtime = Math.max(mtime, statSync(c.path).mtimeMs); } catch { /* skip */ }
    }
    return {
      path: located.path,
      format: 'jsonl',
      projectDir: located.projectDir,
      projectPath: located.projectPath,
      mtime,
    };
  }

  listSessions(opts: ListSessionsOpts = {}): SessionRef[] {
    const cutoff = opts.sinceMs ?? 0;
    const filter = opts.projectFilter?.toLowerCase();
    const byId = new Map<string, SessionRef>();

    // A listing with a cutoff builds a ref only for a session that has a file at
    // or above it. Building all 12,000 refs and dropping the old ones afterwards
    // cost about 100 MB for each tick of the watch daemon (issue #22).
    const roots = claudeProjectDirs();
    const fresh = cutoff > 0 ? this.sessionIdsChangedSince(roots, cutoff) : null;

    // All configured homes (~/.claude, ~/.claude-* profiles, CLAUDE_DIRS) —
    // same set the indexer scans, so index and sync stay consistent.
    for (const root of roots) {
      this.collectSessionsFromRoot(root, filter, byId, opts.previews !== false, fresh);
    }

    // The cutoff applies to the session, so a session whose primary copy is old
    // and whose live copy is new is listed.
    const out = [...byId.values()].filter((r) => r.mtime >= cutoff);
    out.sort((a, b) => b.mtime - a.mtime);
    return opts.limit ? out.slice(0, opts.limit) : out;
  }

  /**
   * Add this root's sessions to `byId`. A session resumed under a second
   * profile has one file in each home under the same id. It is ONE session: the
   * first home keeps its path, and its mtime is the newest of all copies.
   *
   * Each copy was listed as its own ref before. Session 8da8d72b had a primary
   * copy frozen at 05:55 and a second-home copy growing until 12:00; the walk
   * handled both refs under one ledger row with two different mtimes, and the
   * row that shipped nothing stamped the other copy's mtime.
   */
  /**
   * The ids of the sessions that have a transcript file with an mtime at or above
   * `cutoff`, in any home. One directory read per project and one stat per file,
   * with no file content read and no ref built. A session with a copy in two
   * homes is in the set when either copy is new, which is the rule the cutoff
   * of `listSessions` applies to the merged session.
   */
  private sessionIdsChangedSince(roots: string[], cutoff: number): Set<string> {
    const ids = new Set<string>();
    for (const root of roots) {
      if (!existsSync(root)) continue;
      let projects;
      try { projects = readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const proj of projects) {
        if (!proj.isDirectory()) continue;
        const projPath = join(root, proj.name);
        let files: string[];
        try { files = readdirSync(projPath); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.jsonl') || f === 'sessions-index.json') continue;
          try { if (statSync(join(projPath, f)).mtimeMs >= cutoff) ids.add(basename(f, '.jsonl')); } catch { /* gone since the listing */ }
        }
      }
    }
    return ids;
  }

  private collectSessionsFromRoot(
    root: string,
    filter: string | undefined,
    byId: Map<string, SessionRef>,
    previews: boolean,
    fresh: ReadonlySet<string> | null = null,
  ): void {
    const add = (ref: SessionRef): void => {
      const prior = byId.get(ref.rawId);
      if (!prior) { byId.set(ref.rawId, ref); return; }
      if (ref.mtime > prior.mtime) {
        prior.mtime = ref.mtime;
        prior.modified = ref.modified;
      }
    };
    if (!existsSync(root)) return;

    for (const proj of readdirSync(root, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      if (filter && !proj.name.toLowerCase().includes(filter)) continue;
      const projPath = join(root, proj.name);
      const projectPath = resolveProjectDirName(proj.name);

      // Prefer the indexer's sessions-index.json shortcut when present —
      // it carries pre-computed first-prompt + messageCount so we skip
      // re-reading every transcript header.
      const indexPath = join(projPath, 'sessions-index.json');
      const indexed = new Set<string>();
      if (existsSync(indexPath)) {
        try {
          const indexData = JSON.parse(readFileSync(indexPath, 'utf-8'));
          const entries = (indexData.entries || []) as Array<{
            sessionId: string;
            fullPath: string;
            projectPath?: string;
            created?: string;
            modified?: string;
            fileMtime?: number;
            firstPrompt?: string;
            messageCount?: number;
          }>;
          for (const entry of entries) {
            if (fresh && !fresh.has(entry.sessionId)) { indexed.add(entry.sessionId); continue; }
            if (!entry.fullPath || !existsSync(entry.fullPath)) continue;
            indexed.add(entry.sessionId);
            add({
              toolId: 'claude',
              rawId: entry.sessionId,
              prefixedId: entry.sessionId,
              projectPath: entry.projectPath || projectPath,
              projectDir: proj.name,
              fullPath: entry.fullPath,
              created: entry.created || '',
              modified: entry.modified || '',
              mtime: entry.fileMtime || 0,
              firstPrompt: entry.firstPrompt || '',
              messageCount: entry.messageCount || 0,
            });
          }
        } catch { /* malformed index — fall through to direct walk */ }
      }

      // Direct walk for any .jsonl not covered by the index.
      let files: string[];
      try { files = readdirSync(projPath); } catch { continue; }

      for (const f of files) {
        if (!f.endsWith('.jsonl') || f === 'sessions-index.json') continue;
        const sessionId = basename(f, '.jsonl');
        if (indexed.has(sessionId)) continue;
        if (fresh && !fresh.has(sessionId)) continue;
        const fullPath = join(projPath, f);
        let stat;
        try { stat = statSync(fullPath); } catch { continue; }
        const prior = byId.get(sessionId);
        if (prior) { add({ ...prior, mtime: stat.mtimeMs, modified: stat.mtime.toISOString() }); continue; }
        const firstPrompt = previews ? extractFirstUserPromptSync(fullPath, { maxLength: 200 }) : '';

        add({
          toolId: 'claude',
          rawId: sessionId,
          prefixedId: sessionId,
          projectPath,
          projectDir: proj.name,
          fullPath,
          created: stat.birthtime.toISOString(),
          modified: stat.mtime.toISOString(),
          mtime: stat.mtimeMs,
          firstPrompt,
          messageCount: 0,
        });
      }
    }
  }

  // ── Generic-engine inputs ───────────────────────────────────────

  /** Tool-call name → EditOp. Anything else is treated as non-file-touching. */
  readonly fileToolMap: Record<string, EditOp> = {
    Edit:         'edit',
    Write:        'write',
    MultiEdit:    'multi_edit',
    NotebookEdit: 'notebook_edit',
    Read:         'read',
  };

  /**
   * For Claude, the diff is carried inline in the tool input:
   *   - Edit:  { file_path, old_string, new_string, replace_all? }
   *   - Write: { file_path, content }
   *
   * MultiEdit (multiple sequential edits) and NotebookEdit (cell-level)
   * carry richer shapes; we leave them to the legacy replay path until
   * the generic engine grows multi-stage diff support.
   */
  extractEditDelta(toolName: string, input: unknown): EditDelta | null {
    if (input == null || typeof input !== 'object') return null;
    const inp = input as Record<string, unknown>;
    if (toolName === 'Edit') {
      const before = typeof inp.old_string === 'string' ? inp.old_string : null;
      const after  = typeof inp.new_string === 'string' ? inp.new_string : null;
      if (before === null && after === null) return null;
      return { before, after };
    }
    if (toolName === 'Write') {
      const after = typeof inp.content === 'string' ? inp.content : null;
      return { before: '', after }; // Write replaces the file wholesale
    }
    return null;
  }

  /**
   * Stream every line of the session's JSONL transcript into canonical
   * events. Handles:
   *   - type='user'      → 'user' event (skipping system reminders) plus
   *                        any embedded tool_result blocks
   *   - type='assistant' → 'assistant_text' for text parts, 'tool_use'
   *                        for tool invocations
   *
   * Walks subagent transcripts (via resolveSessionContentPaths) so /explore
   * splits show up alongside the parent.
   */
  readEvents(rawId: string): CanonicalEvent[] {
    // Parsing the transcript into canonical events does not depend on what the
    // caller intends to do with them, so it is memoised for the whole derive
    // rather than per question. extractTurns asks for assistantMax 2000 and
    // maxTurns 50000 in the same scope — two different answers, one identical
    // parse underneath, and the parse is the expensive half.
    return memoInSessionScope(`events:claude:${rawId}`, () => this.#readEventsUncached(rawId));
  }

  #readEventsUncached(rawId: string): CanonicalEvent[] {
    // Groups, not paths: the same logical transcript can exist in several homes
    // holding disjoint records (a session resumed under another
    // CLAUDE_CONFIG_DIR). Each group is unioned by record uuid before parsing,
    // so a session split across profiles replays as one conversation instead of
    // whichever half happened to be in the primary home.
    const groups = resolveSessionContentGroups(rawId);
    if (groups.length === 0) return [];
    const events: CanonicalEvent[] = [];
    let lineNum = 0;
    for (const group of groups) {
      const { text, mtime } = readSessionGroupText(group);
      if (!text) continue;
      lineNum = this.appendEventsFromText(events, text, mtime, lineNum);
    }
    return events;
  }

  /**
   * Parse events from one file's JSONL TEXT (not a path) — so the server can
   * replay a session's diff from its archived/shadow container bytes, not just
   * the live file. `startLine` continues line numbering across a multi-file
   * (main + subagents) container; returns the next line number. Same per-line
   * logic as readEvents (extracted verbatim). */
  readEventsFromText(text: string, mtimeFallback = 0): CanonicalEvent[] {
    const events: CanonicalEvent[] = [];
    this.appendEventsFromText(events, text, mtimeFallback, 0);
    return events;
  }

  private appendEventsFromText(events: CanonicalEvent[], raw: string, mtime: number, startLine: number): number {
    const reader = this.eventReader(mtime, startLine);
    const lines = raw.split('\n');
    for (const line of lines) for (const e of reader.read(line)) events.push(e);
    if (reader.superseded.size > 0) {
      let w = 0;
      for (const e of events) if (!reader.superseded.has(e)) events[w++] = e;
      events.length = w;
    }
    return startLine + lines.length;
  }

  eventReader(mtime = 0, startLine = 0): EventLineReader {
    let lineNum = startLine;
    // A prompt typed while the agent works is written twice: first as a
    // queue-operation enqueue, then as the record that delivers it (a user
    // record or a queued_command attachment). The delivering record is the one
    // the transcript view shows, so its line is kept and the enqueue dropped.
    const queued = new Map<string, CanonicalEvent[]>();
    const superseded = new Set<CanonicalEvent>();
    const pushPrompt = (events: CanonicalEvent[], e: CanonicalEvent): void => {
      const pending = queued.get(e.text!);
      const earlier = pending?.shift();
      if (earlier) superseded.add(earlier);
      events.push(e);
    };
    const read = (line: string): CanonicalEvent[] => {
        const events: CanonicalEvent[] = [];
        lineNum++;
        if (!line.trim()) return events;
        let obj: Record<string, unknown>;
        try { obj = JSON.parse(line); } catch { return events; }

        const tsIso = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
        const ts = tsIso ? Date.parse(tsIso) || mtime : mtime;

        if (obj.type === 'queue-operation') {
          // 'enqueue' holds the text the person typed; 'remove' is the dequeue
          // half and carries the same string, so only 'enqueue' is read.
          if (obj.operation === 'enqueue' && typeof obj.content === 'string') {
            const text = stripReminders(obj.content);
            if (text && originFromText(text) === 'human') {
              const e: CanonicalEvent = { kind: 'user', ts, tsIso, line: lineNum, text };
              events.push(e);
              const list = queued.get(text);
              if (list) list.push(e); else queued.set(text, [e]);
            }
          }
          return events;
        }

        const delivered = queuedCommandPrompt(obj);
        if (delivered) {
          const text = stripReminders(delivered.text);
          if (text && delivered.origin === 'human') pushPrompt(events, { kind: 'user', ts, tsIso, line: lineNum, text });
          return events;
        }

        if (obj.type === 'user') {
          const msg = obj.message as Record<string, unknown> | undefined;
          const content = msg?.content;
          let text = '';
          const toolResults: Array<{ id: string; body: string; isError: boolean }> = [];
          if (typeof content === 'string') text = content;
          else if (Array.isArray(content)) {
            for (const item of content) {
              if (!item || typeof item !== 'object') continue;
              const it = item as Record<string, unknown>;
              if (it.type === 'text' && typeof it.text === 'string') {
                text += (text ? '\n' : '') + it.text;
              } else if (it.type === 'tool_result') {
                const id = typeof it.tool_use_id === 'string' ? it.tool_use_id : '';
                let body = '';
                const c = it.content;
                if (typeof c === 'string') body = c;
                else if (Array.isArray(c)) {
                  for (const sub of c) {
                    if (sub && typeof sub === 'object' && (sub as Record<string, unknown>).type === 'text') {
                      const t = (sub as Record<string, unknown>).text;
                      if (typeof t === 'string') body += t;
                    }
                  }
                }
                toolResults.push({ id, body, isError: it.is_error === true });
              }
            }
          }
          // A reminder is APPENDED to a real prompt: strip the block, keep the
          // words. Dropping the whole record threw the prompt away with it.
          const spoken = stripReminders(text);
          if (spoken && userRecordOrigin(obj, spoken) === 'human') {
            pushPrompt(events, { kind: 'user', ts, tsIso, line: lineNum, text: spoken });
          }
          for (const tr of toolResults) {
            events.push({
              kind: 'tool_result', ts, tsIso, line: lineNum,
              toolUseId: tr.id, resultBody: tr.body, resultIsError: tr.isError,
              resultExitCode: parseExitCode(tr.body),
              resultBytes: tr.body.length,
            });
          }
        } else if (obj.type === 'summary') {
          // Claude writes session-summary entries at the top of long
          // transcripts. Surface them as a canonical 'summary' event so
          // recall_show / recall_context can render them.
          const summary = typeof obj.summary === 'string' ? obj.summary : '';
          if (summary) {
            events.push({ kind: 'summary', ts, tsIso, line: lineNum, text: summary });
          }
        } else if (obj.type === 'assistant') {
          const msg = obj.message as Record<string, unknown> | undefined;
          const content = msg?.content;
          if (!Array.isArray(content)) return events;
          for (const item of content) {
            if (!item || typeof item !== 'object') continue;
            const it = item as Record<string, unknown>;
            if (it.type === 'text' && typeof it.text === 'string' && it.text.trim()) {
              events.push({ kind: 'assistant_text', ts, tsIso, line: lineNum, text: it.text });
            } else if (it.type === 'tool_use') {
              const toolName = typeof it.name === 'string' ? it.name : '';
              const id = typeof it.id === 'string' ? it.id : '';
              const command = toolName === 'Bash' && typeof (it.input as Record<string, unknown>)?.command === 'string'
                ? ((it.input as Record<string, unknown>).command as string)
                : undefined;
              events.push({
                kind: 'tool_use', ts, tsIso, line: lineNum,
                toolName, toolUseId: id, toolInput: it.input,
                command,
              });
            }
          }
        }
        return events;
    };
    return { read, superseded };
  }

  // ── Per-session operations — all delegate to the generic engine ─

  extractTurns(id: string, opts: ExtractTurnsOpts = {}): ExtractedTurns {
    const events = this.readEvents(this.toRawId(id));
    return extractTurnsFromEvents(this.toPrefixedId(id), events, opts);
  }

  liveScanEdits(id: string): LiveScanEditsResult {
    const rawId = this.toRawId(id);
    const located = findSessionFile(rawId);
    if (!located) {
      return { found: false, projectPath: '', projectDir: '', edits: [], fileMtime: 0, tool: 'claude' };
    }
    const events = this.readEvents(rawId);
    let fileMtime = 0;
    try { fileMtime = statSync(located.path).mtimeMs; } catch { /* ignore */ }
    return liveScanEditsFromEvents(events, this.fileToolMap, {
      sessionId: rawId,
      tool: 'claude',
      projectPath: located.projectPath,
      projectDir: located.projectDir,
      fileMtime,
      found: true,
    });
  }

  replay(id: string): SessionDiffResult {
    const rawId = this.toRawId(id);
    const located = findSessionFile(rawId);
    if (!located) {
      return { sessionId: rawId, found: false, projectPath: '', files: [], totalLinesAdded: 0, totalLinesRemoved: 0 };
    }
    const events = this.readEvents(rawId);
    return replayFromEvents(rawId, events, this.fileToolMap, this.extractEditDelta.bind(this), {
      projectPath: located.projectPath,
      found: true,
    });
  }

  computeOutcome(id: string, opts?: { commitBufferMinutes?: number }): SessionOutcome {
    return computeOutcome(this.toRawId(id), opts);
  }

  /**
   * Walk the projects tree, collect rollups whose own mtime OR any
   * subagent transcript's mtime is past `sinceMs`, run liveScanEdits
   * on each. Subagent mtime is folded into the parent so a session
   * with quiet main + active subagents still surfaces.
   */
  collectRecentEdits(opts: CollectRecentEditsOpts): SessionEdit[] {
    const candidates: { rawId: string; mtime: number }[] = [];
    for (const root of claudeProjectDirs()) {
      if (!existsSync(root)) continue;
      for (const projEntry of readdirSync(root, { withFileTypes: true })) {
        if (!projEntry.isDirectory()) continue;
        if (opts.projectFilter && !projEntry.name.toLowerCase().includes(opts.projectFilter.toLowerCase())) continue;
        const projPath = join(root, projEntry.name);
        let files: string[];
        try { files = readdirSync(projPath); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.jsonl') || f === 'sessions-index.json') continue;
          const fp = join(projPath, f);
          try {
            const st = statSync(fp);
            let mtime = st.mtimeMs;
            const subDir = join(projPath, f.slice(0, -6), 'subagents');
            if (existsSync(subDir)) {
              for (const sub of readdirSync(subDir)) {
                try {
                  const subSt = statSync(join(subDir, sub));
                  if (subSt.mtimeMs > mtime) mtime = subSt.mtimeMs;
                } catch { /* ignore */ }
              }
            }
            if (mtime < opts.sinceMs) continue;
            candidates.push({ rawId: basename(f, '.jsonl'), mtime });
          } catch { /* skip */ }
        }
      }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);
    const limited = opts.limitSessions ? candidates.slice(0, opts.limitSessions) : candidates;

    const edits: SessionEdit[] = [];
    for (const c of limited) {
      const scan = this.liveScanEdits(c.rawId);
      edits.push(...scan.edits);
    }
    return edits;
  }
  getCommits(
    id: string,
    files: string[],
    startMs: number,
    endMs: number,
    bufferMinutes?: number,
  ): SessionCommitsResult {
    return getSessionCommits(this.toRawId(id), files, startMs, endMs, bufferMinutes);
  }

  /**
   * The container shipped to the server's raw archive. Each logical file is the
   * UNION of its copies across homes — if this exported only the primary home's
   * half of a split session, the archive would be missing records that exist on
   * this very machine, and the server's shrink guard would then refuse the
   * fuller version that a later sync tried to send.
   */
  exportRawSession(id: string): RawSessionExport | null {
    const rawId = this.toRawId(id);
    const groups = resolveSessionContentGroups(rawId);
    if (groups.length === 0) return null;
    const files: RawSessionExport['files'] = [];
    let mtime = 0;
    for (const group of groups) {
      const { text, mtime: groupMtime } = readSessionGroupText(group);
      if (!text) continue;
      const name = group.name === 'main' ? `${rawId}.jsonl` : group.name;
      files.push({ name, bytes: Buffer.from(text, 'utf-8') });
      if (groupMtime > mtime) mtime = groupMtime;
    }
    return files.length > 0 ? { tool: 'claude', mtime, files } : null;
  }

  isAppendOnly(): boolean { return true; }

  /**
   * Total bytes across every home's copy. This drives append-only change
   * detection, so it has to grow when a SECONDARY home receives the writes —
   * reading only the primary made a session resumed under another profile look
   * frozen forever, which is precisely how one went 24h without re-indexing.
   */
  fileSize(prefixedId: string): number {
    let total = 0;
    for (const located of findSessionFiles(this.toRawId(prefixedId))) {
      try { total += statSync(located.path).size; } catch { /* skip */ }
    }
    return total;
  }

  /**
   * True when this session exists in MORE THAN ONE home.
   *
   * Measured on ec05f266: ~/.claude 1715 records, ~/.claude-work 205 records,
   * zero overlap. `fileSize()` is the sum across the copies, and
   * `readFromOffset()` reads them joined end to end, primary first.
   */
  spansMultipleSources(prefixedId: string): boolean {
    return findSessionFiles(this.toRawId(prefixedId)).length > 1;
  }

  /**
   * The copies before the last one, each with its size. Claude Code writes to
   * the home of the profile that runs the session, so the live copy can grow,
   * appear, vanish or merge back into the primary. Each of those moves bytes
   * under an offset into the joined copies; this key changes with all of them.
   */
  sourceLayout(prefixedId: string): string {
    const copies = findSessionFiles(this.toRawId(prefixedId));
    if (copies.length < 2) return '';
    return copies.slice(0, -1).map((c) => {
      let size = -1;
      try { size = statSync(c.path).size; } catch { /* missing */ }
      return `${c.path}:${size}`;
    }).join('|');
  }

  /**
   * Session 8de13d0a had 31 MB in ~/.claude and 2 MB in ~/.claude-work. Over
   * the 24 MB build ceiling a sync ships the transcript in chunks read here,
   * and this returned no text for a session in two homes. Each sync shipped
   * nothing, and the server stayed three hours behind.
   */
  async readFromOffset(prefixedId: string, offset: number, maxBytes?: number): Promise<TailRead> {
    const copies = findSessionFiles(this.toRawId(prefixedId));
    if (copies.length === 0) return { text: '', newOffset: offset };
    if (copies.length === 1) return readTailFromOffset(copies[0].path, offset, maxBytes);
    return readSourcesFromOffset(copies.map((c) => c.path), offset, maxBytes);
  }
}

/** Extract `exit code: N` from a tool result body. */
function parseExitCode(text: string): number | undefined {
  const m = text.match(/(?:^|\n)\s*(?:exit\s+code|returncode|exit\s+status|exit)\s*[:=]\s*(\d+)\b/i);
  return m ? Number(m[1]) : undefined;
}

export const claudeBackend = new ClaudeBackend();
