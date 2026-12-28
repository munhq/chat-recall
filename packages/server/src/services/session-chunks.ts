/**
 * Shared FTS chunk-building for a session's conversation — the single source of
 * truth used by BOTH the sync ingest path (routes/sync.ts) and the server-side
 * self-heal (services/self-heal.ts). Kept here so a rebuilt-from-archive session
 * indexes identically to a freshly-synced one; no divergence between the two
 * write paths.
 */
import { createHash } from 'node:crypto';
import type { SourceType } from '../imports.js';
import { classifyChunk } from '../imports.js';

export interface SessionTurn {
  role: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'harness';
  text: string;
}

export interface SessionChunk {
  chunkId: string;
  itemId: string;
  sourceType: SourceType;
  title: string;
  text: string;
  chunkType: string;
  projectPath: string;
  projectId?: string;
  filePath: string;
  mtime: number;
}

/** Chunk a conversation's turns for FTS. Text turns only (Bash outputs would
 *  bury conversational content in ranking); long turns split so a wall-of-text
 *  doesn't dominate BM25. Chunk ids are `<session>:sync:<i>` — the ingest and
 *  heal paths share this scheme so re-indexing replaces cleanly. */
const MAX_CHARS = 2000;
const OVERLAP = 100;

/**
 * Split a turn's text into ≤MAX_CHARS windows on PARAGRAPH boundaries (C6):
 * pack whole paragraphs together until the next won't fit, and only hard-cut
 * (with overlap) a single paragraph that's itself larger than the window. This
 * keeps chunks readable in isolation instead of slicing mid-sentence.
 */
function windowText(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const paras = text.split(/\n\s*\n/);
  const out: string[] = [];
  let buf = '';
  const flush = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (const p of paras) {
    if (p.length > MAX_CHARS) {
      flush();
      for (let off = 0; off < p.length; off += (MAX_CHARS - OVERLAP)) out.push(p.slice(off, off + MAX_CHARS));
      continue;
    }
    if (buf.length + p.length + 2 > MAX_CHARS) flush();
    buf += (buf ? '\n\n' : '') + p;
  }
  flush();
  return out;
}

/**
 * The chunk role for one envelope message. A user message the harness wrote
 * (a task notification, hook feedback, a subagent's task prompt) is indexed
 * as `harness`: searchable, ranked like a tool result, and kept out of the
 * classifier that tags the person's decisions and preferences.
 */
export function chunkRole(m: { role: string; origin?: unknown }): SessionTurn['role'] {
  if (m.role === 'user') return m.origin ? 'harness' : 'user';
  return m.role as SessionTurn['role'];
}

export function chunksFromTurns(
  sessionId: string,
  turns: SessionTurn[],
  projectPath: string,
  mtime: number,
  projectId?: string,
  firstPrompt?: string,
): SessionChunk[] {
  const builder = new ChunkBuilder(sessionId, projectPath, mtime, projectId, firstPrompt);
  return [...builder.start(), ...turns.flatMap((t) => builder.add(t))];
}

/** Builds the chunks of a conversation one turn at a time. It keeps a short digest of each text, and no text. */
export class ChunkBuilder {
  private static readonly TOOL_RESULT_CAP = 60;
  // Harness text has its own cap, so a session full of task notifications
  // cannot push its tool results out of the index.
  private static readonly HARNESS_CAP = 60;
  private i = 0;
  private toolResults = 0;
  private harness = 0;
  private readonly title: string;
  private readonly firstPrompt: string;
  // C5: skip near-duplicate windows within a session (a decision restated
  // across turns, boilerplate) so the index isn't diluted with repetition.
  // The digest is of the normalized 200-char prefix; cheap and exact enough for FTS.
  private readonly seen = new Set<string>();

  constructor(
    private readonly sessionId: string,
    private readonly projectPath: string,
    private readonly mtime: number,
    private readonly projectId?: string,
    // C3/C4: the session's opening prompt — used to build a self-describing title
    // for every chunk and to emit one dedicated searchable first_prompt chunk.
    firstPrompt?: string,
  ) {
    // A human-readable descriptor so an isolated search hit says what it is,
    // instead of showing a blank title (C3): "<opening prompt> · <date> · <project>".
    const proj = projectPath.split('/').filter(Boolean).pop() || '';
    const date = mtime ? new Date(mtime).toISOString().slice(0, 10) : '';
    this.firstPrompt = (firstPrompt || '').replace(/\s+/g, ' ').trim();
    this.title = [this.firstPrompt.slice(0, 70), date, proj].filter(Boolean).join(' · ');
  }

  // C4: a dedicated first_prompt chunk — the opening intent is high-signal for
  // "find the session where I was working on X" and wasn't searchable before.
  start(): SessionChunk[] {
    return this.firstPrompt ? this.chunk(this.firstPrompt.slice(0, MAX_CHARS), 'first_prompt') : [];
  }

  add(t: SessionTurn): SessionChunk[] {
    let base: 'user_context' | 'assistant' | 'tool_result' | 'harness';
    if (t.role === 'user') base = 'user_context';
    else if (t.role === 'assistant') base = 'assistant';
    else if (t.role === 'tool_result') {
      if (this.toolResults >= ChunkBuilder.TOOL_RESULT_CAP) return [];
      base = 'tool_result';
    } else if (t.role === 'harness') {
      if (this.harness >= ChunkBuilder.HARNESS_CAP) return [];
      base = 'harness';
    } else return []; // tool_use (the call input) is noise; only results are indexed
    if (!t.text?.trim()) return [];
    if (base === 'tool_result') this.toolResults++;
    if (base === 'harness') this.harness++;
    return windowText(t.text).flatMap((text) => {
      let chunkType: string = base;
      // Tool output and harness text are not the person's decisions or
      // preferences, and the classifier mislabels command output as a
      // "milestone", so neither is classified.
      if (base !== 'tool_result' && base !== 'harness') {
        const cls = classifyChunk(text);
        if (cls.memoryType !== 'general') chunkType = `${base}:${cls.memoryType}:imp${cls.importance}`;
      }
      return this.chunk(text, chunkType);
    });
  }

  private chunk(text: string, chunkType: string): SessionChunk[] {
    const sig = text.replace(/\s+/g, ' ').trim().slice(0, 200).toLowerCase();
    if (sig) {
      const digest = createHash('sha1').update(sig).digest('base64').slice(0, 12);
      if (this.seen.has(digest)) return [];
      this.seen.add(digest);
    }
    return [{ chunkId: `${this.sessionId}:sync:${this.i++}`, itemId: this.sessionId, sourceType: 'session' as SourceType, title: this.title, text, chunkType, projectPath: this.projectPath, projectId: this.projectId, filePath: '', mtime: this.mtime }];
  }
}

export interface EnvSubagent { id?: string; kind?: string; messages?: Array<{ content?: string }> }

const SUBAGENT_WINDOW = 2000, SUBAGENT_OVERLAP = 100, SUBAGENT_MAX_WINDOWS = 120;

/** Window each subagent transcript into ≤2000-char slices (embed-safe: a single
 *  200k-char chunk HARD-FAILS a hosted embedder's token limit). Window id
 *  `<session>:subagent:<id>[:w<N>]` keeps the marker recall_subagent_search
 *  parses; the first window keeps the legacy bare id for backward-compat. */
export function subagentChunks(
  sessionId: string,
  subagents: EnvSubagent[],
  projectPath: string,
  mtime: number,
): SessionChunk[] {
  return subagents.flatMap((sa) => {
    const text = (sa.messages ?? []).map((m) => m.content).filter((c): c is string => !!c && c.trim().length > 0).join('\n');
    if (!text.trim() || !sa.id) return [];
    const kind = sa.kind || 'other';
    const step = Math.max(1, SUBAGENT_WINDOW - SUBAGENT_OVERLAP);
    const windows: string[] = [];
    for (let i = 0; i < text.length && windows.length < SUBAGENT_MAX_WINDOWS; i += step) {
      windows.push(text.slice(i, i + SUBAGENT_WINDOW));
    }
    return windows.map((w, wi): SessionChunk => ({
      chunkId: wi === 0 ? `${sessionId}:subagent:${sa.id}` : `${sessionId}:subagent:${sa.id}:w${wi}`,
      itemId: sessionId,
      sourceType: 'session' as SourceType,
      title: `subagent ${sa.id} [${kind}]${wi > 0 ? ` (${wi + 1})` : ''}`,
      text: w,
      chunkType: `subagent:${kind}`,
      projectPath,
      filePath: '',
      mtime,
    }));
  });
}
