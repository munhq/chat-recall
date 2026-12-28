/**
 * The repair of one session from an archive that is too large to hold.
 *
 * healSessionFromArchive (self-heal.ts) reads a small archive as one object. This
 * file makes the same repair with one line of the archive in memory:
 *
 *   1. Count: read each line, count the messages and the broken lines. A healthy
 *      session ends here, and nothing is written.
 *   2. View: read the lines again, and write the messages as segments of 256 KB to
 *      staged rows and the search chunks in groups. One promotion makes the staged
 *      rows the view, so a reader sees the old view or the new one.
 *   3. Diff and prompt row: read the lines again as events.
 *   4. Archive: write the archive with its broken lines repaired, last, because the
 *      passes before it read the stored one.
 *
 * The view of a large session has the cuts that the collector makes before it sends
 * a session (transcript/trim.ts), so both ways give a view of the same size.
 */
import {
  createMetadataCache, createStore, getBackend, runWithAuthor, TRANSCRIPT_VERSION,
  type SourceType,
} from '../imports.js';
import {
  budgetedCut, LineMessages, repairedArchive, repairedLine, scanArchive, unescapeLine,
  SYNC_PAYLOAD_BUDGET, SYNC_PAYLOAD_CAP, SYNC_PAYLOAD_CAP_TIGHT, SYNC_TEXT_BUDGET, SYNC_TEXT_CAP, SYNC_TEXT_CAP_TIGHT,
  type ArchiveBytes, type LineCuts, type Subagent, type TranscriptMessage,
} from '@chat-recall/engine/transcript/index.js';
import { subagentKind } from '@chat-recall/engine/transcript/raw.js';
import { DiffReplay } from '@chat-recall/engine/core/generic-engine.js';
import { markersFromTurns, markersVersion, MARKERS_VERSION, MARKERS_TURN_OPTS, type MarkersPayload } from '@chat-recall/engine/core/session-sentiment.js';
import type { CanonicalEvent } from '@chat-recall/engine/core/tool-backend.js';
import { COMPUTE_PAYLOAD_MAX_CHARS } from '@chat-recall/engine/core/compute-limits.js';
import { isPersonMessage } from '@chat-recall/engine/core/claude-prompt-origin.js';
import { markerTail, rebuildHeadBody, repairTailId, TAIL_SEGMENT_TARGET_BYTES, type TailBody } from '@chat-recall/engine/core/store/session-tails.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { ChunkBuilder, chunkRole, subagentChunks, type EnvSubagent, type SessionChunk } from './session-chunks.js';
import type { HealResult } from './self-heal.js';

const log = createLogger('self-heal');

type Store = Awaited<ReturnType<typeof createStore>>;
type MetaCache = Awaited<ReturnType<typeof createMetadataCache>>;

/** Characters of subagent messages in one view. They are in one row, so their budget is small. */
const SUBAGENT_BUDGET = 4 * 1024 * 1024;
/** Search chunks that one statement writes. */
const CHUNK_ROWS = 200;
/** A session with this key was stopped while its search chunks were written. */
const CHUNKS_SCOPE = 'heal_chunks';

const isSub = (name: string): boolean => name.startsWith('subagents/');
const subId = (name: string): string => name.replace(/^subagents\//, '').replace(/\.jsonl$/i, '');

interface FileFacts { name: string; messages: number; hasText: boolean; firstPrompt?: string }

/** What one read of the archive found. */
interface Facts {
  main: FileFacts | null;
  /** Compaction records: their messages come in front of the main file. */
  compacts: FileFacts[];
  panels: FileFacts[];
  meta: Map<string, { agentType?: unknown; description?: unknown }>;
  edits: boolean;
  repairedLines: number;
  longLines: number;
}

/** Which transcript files a tool has: the main one is the first that is no subagent. */
function isTranscript(tool: string, name: string, mainSeen: boolean): boolean {
  if (tool === 'claude' || tool === 'codex') return name.endsWith('.jsonl') && (isSub(name) || !mainSeen);
  return !isSub(name) && !mainSeen;
}

export interface LargeArchive {
  sessionId: string;
  tool: string;
  mtime: number;
  size: number;
  projectPath: string;
  projectId: string;
  /** The bytes from their start, for each read. */
  open(): Promise<ArchiveBytes>;
}

type FileReader = { line(text: string | null): void | Promise<void>; end?(): void | Promise<void> };

/** Read each line of the files that `reader` wants. A line too long to parse is null. */
async function readFiles(archive: LargeArchive, reader: (name: string) => FileReader | null): Promise<boolean> {
  let name = '';
  let file: FileReader | null = null;
  const header = await scanArchive(await archive.open(), (t) => {
    if (t.kind === 'file') { name = t.name; file = reader(name); return; }
    if (t.kind === 'raw' || !file) return;
    if (t.kind === 'end') { const f = file; file = null; return f.end?.(); }
    if (t.kind === 'long') return t.end ? file.line(null) : undefined;
    const text = unescapeLine(t.escaped);
    return file.line(repairedLine(name, text) ?? text);
  });
  return header !== null;
}

/** A reader that gives the messages of one file to `on` as soon as no later line changes them. */
function messageReader(archive: LargeArchive, cuts: LineCuts, on: (messages: TranscriptMessage[]) => void | Promise<void>, end?: () => void | Promise<void>): FileReader {
  const lines = new LineMessages(archive.tool, archive.mtime, cuts);
  return {
    line(text) {
      lines.add(text);
      const ready = lines.take();
      if (ready.length > 0) return on(ready);
    },
    async end() {
      const rest = lines.take(true);
      if (rest.length > 0) await on(rest);
      if (lines.withoutResult > 0) log.info({ session: archive.sessionId, calls: lines.withoutResult }, 'self-heal: messages left without the result of a call');
      await end?.();
    },
  };
}

async function countArchive(archive: LargeArchive): Promise<Facts | null> {
  const facts: Facts = { main: null, compacts: [], panels: [], meta: new Map(), edits: false, repairedLines: 0, longLines: 0 };
  const fileToolMap = getBackend(archive.tool as Parameters<typeof getBackend>[0]).fileToolMap;
  let file: FileFacts | null = null;
  let name = '';
  let small: string[] | null = null;
  let messages: FileReader | null = null;
  const complete = await scanArchive(await archive.open(), (t) => {
    if (t.kind === 'file') {
      name = t.name;
      messages = null;
      small = isSub(name) && name.endsWith('.meta.json') ? [] : null;
      if (!isTranscript(archive.tool, name, facts.main !== null)) return;
      const f: FileFacts = { name, messages: 0, hasText: false };
      file = f;
      if (!isSub(name)) facts.main = f;
      else (subagentKind(subId(name)) === 'compact' ? facts.compacts : facts.panels).push(f);
      messages = messageReader(archive, {}, (ready) => {
        f.messages += ready.length;
        for (const m of ready) {
          if (m.toolCalls?.some((c) => fileToolMap[c.name] && fileToolMap[c.name] !== 'read')) facts.edits = true;
          if (!m.content?.trim()) continue;
          f.hasText ||= isSub(f.name) || ['user', 'assistant', 'tool_result', 'harness'].includes(chunkRole(m));
          if (f.firstPrompt === undefined && isPersonMessage(m)) f.firstPrompt = m.content;
        }
      });
      return;
    }
    if (t.kind === 'raw') return;
    if (t.kind === 'end') {
      if (small) { try { facts.meta.set(name.replace(/\.meta\.json$/, ''), JSON.parse(small.join('\n'))); } catch { /* optional */ } }
      return file && messages ? messages.end?.() : undefined;
    }
    if (t.kind === 'long') {
      if (!t.end) return;
      facts.longLines++;
      return messages?.line(null);
    }
    const text = unescapeLine(t.escaped);
    const fixed = repairedLine(name, text);
    if (fixed !== null) facts.repairedLines++;
    small?.push(text);
    return messages?.line(fixed ?? text);
  });
  return complete ? facts : null;
}

/** Writes the messages of a view as segments of the staged rows. */
class StagedView {
  private seq = 2;                    // 0 is the head and 1 is the marker
  private page: TranscriptMessage[] = [];
  private pageChars = 0;
  private lastLine = 0;

  constructor(private readonly store: Store, private readonly sessionId: string, private readonly mtime: number, private readonly offset: number) {}

  async add(m: TranscriptMessage): Promise<void> {
    this.page.push(m);
    this.pageChars += JSON.stringify(m).length + 1;
    this.lastLine = m.line;
    // A full segment has at least the target: the compaction counts the smaller ones.
    if (this.pageChars >= TAIL_SEGMENT_TARGET_BYTES) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.page.length === 0) return;
    const tail: TailBody = { v: TRANSCRIPT_VERSION, base: this.offset, o: this.offset, lastLine: this.lastLine, messages: this.page };
    this.page = [];
    this.pageChars = 0;
    await this.store.appendSessionTails([{ sessionId: repairTailId(this.sessionId), seq: this.seq++, mtime: this.mtime, tail }]);
  }

  /** Write the head, and make the staged rows the view. */
  async promote(subagents: Subagent[]): Promise<boolean> {
    await this.flush();
    const sessionId = repairTailId(this.sessionId);
    await this.store.appendSessionTails([
      { sessionId, seq: 0, mtime: this.mtime, tail: rebuildHeadBody({ v: TRANSCRIPT_VERSION, messages: [], subagents }, this.offset, this.lastLine) },
      { sessionId, seq: 1, mtime: this.mtime, tail: markerTail(TRANSCRIPT_VERSION, this.offset, this.lastLine) },
    ]);
    return (await this.store.promoteSessionRebuild(this.sessionId, this.mtime, repairTailId))?.promoted === true;
  }
}

/** Writes the search chunks of a session in groups. The first group replaces the chunks that the session has. */
class ChunkWriter {
  private held: SessionChunk[] = [];
  private started = false;

  constructor(private readonly store: Store, private readonly sessionId: string) {}

  async add(chunks: SessionChunk[]): Promise<void> {
    for (const c of chunks) this.held.push(c);
    if (this.held.length >= CHUNK_ROWS) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.held.length === 0) return;
    const rows = this.held;
    this.held = [];
    // The chunks belong to the owner of the session, as in healSessionFromArchive.
    const owner = await this.store.itemAuthor(this.sessionId, 'session' as SourceType);
    const write = () => (this.started ? this.store.appendChunksFTS(rows) : this.store.addChunksFTS(rows));
    if (!this.started) await this.store.kvSet(CHUNKS_SCOPE, this.sessionId, '1');
    if (owner) await runWithAuthor(owner, write); else await write();
    this.started = true;
  }

  async end(): Promise<void> {
    await this.flush();
    if (this.started) await this.store.kvDelete(CHUNKS_SCOPE, this.sessionId);
  }
}

/** Read the messages of the view in their order, with the cuts of a full sync, and then each subagent. */
async function readView(archive: LargeArchive, facts: Facts, on: { message(m: TranscriptMessage): void | Promise<void>; subagent(s: Subagent): void | Promise<void> }): Promise<void> {
  const cuts: LineCuts = {
    cut: budgetedCut(SYNC_PAYLOAD_CAP, SYNC_PAYLOAD_BUDGET, SYNC_PAYLOAD_CAP_TIGHT),
    cutText: budgetedCut(SYNC_TEXT_CAP, SYNC_TEXT_BUDGET, SYNC_TEXT_CAP_TIGHT),
  };
  const subCuts: LineCuts = {
    cut: budgetedCut(SYNC_PAYLOAD_CAP, SUBAGENT_BUDGET, SYNC_PAYLOAD_CAP_TIGHT),
    cutText: budgetedCut(SYNC_TEXT_CAP, SUBAGENT_BUDGET, SYNC_PAYLOAD_CAP_TIGHT),
  };
  // A stitched view numbers its messages from 1, as parseTranscriptFromContainer does.
  const stitched = facts.compacts.length > 0;
  let line = 0;
  const emit = async (messages: TranscriptMessage[]): Promise<void> => {
    for (const m of messages) {
      line++;
      await on.message(stitched ? { ...m, line } : m);
    }
  };
  if (stitched) {
    const compact = new Set(facts.compacts.map((f) => f.name));
    await readFiles(archive, (name) => (compact.has(name)
      ? messageReader(archive, cuts, emit, () => emit([{ line: 0, role: 'summary', content: `— conversation compacted here (${subId(name)}) — earlier history above is the compaction record —` }]))
      : null));
  }
  const panel = new Set(facts.panels.map((f) => f.name));
  await readFiles(archive, (name) => {
    if (name === facts.main?.name) return messageReader(archive, cuts, emit);
    if (!panel.has(name)) return null;
    const id = subId(name);
    const meta = facts.meta.get(name.replace(/\.jsonl$/i, ''));
    const messages: TranscriptMessage[] = [];
    return messageReader(archive, subCuts, (ready) => { for (const m of ready) messages.push(m); }, async () => {
      const sub: Subagent = {
        id, kind: subagentKind(id),
        agentType: typeof meta?.agentType === 'string' ? meta.agentType : undefined,
        description: typeof meta?.description === 'string' ? meta.description : undefined,
        filePath: '', messageCount: messages.length,
        toolUseCount: messages.reduce((n, m) => n + (m.toolCalls?.length ?? 0), 0),
        messages,
      };
      await on.subagent(sub);
    });
  });
}

/** The view of an archive as one object, with the cuts of a full sync, and the number of its broken lines. Null when it cannot be read. */
export async function viewOfArchive(archive: LargeArchive): Promise<{ messages: TranscriptMessage[]; subagents: Subagent[]; repairedLines: number } | null> {
  const facts = await countArchive(archive);
  if (!facts) return null;
  const view = { messages: [] as TranscriptMessage[], subagents: [] as Subagent[], repairedLines: facts.repairedLines };
  await readView(archive, facts, { message(m) { view.messages.push(m); }, subagent(s) { view.subagents.push(s); } });
  return view;
}

/** The messages that the view of an archive has, or null when the archive cannot be read. */
export async function countArchiveMessages(archive: LargeArchive): Promise<number | null> {
  const facts = await countArchive(archive);
  return facts && messagesInView(facts);
}

/** Each compaction record ends with one divider message. */
const messagesInView = (facts: Facts): number =>
  [...facts.compacts, ...(facts.main ? [facts.main] : [])].reduce((n, f) => n + f.messages, 0) + facts.compacts.length;

/** Read the archive and write the view (`view`) and the search chunks (`chunks`). */
async function writeView(store: Store, archive: LargeArchive, facts: Facts, at: { mtime: number; offset: number; projectPath: string; projectId?: string; firstPrompt?: string }, want: { view: boolean; chunks: boolean }): Promise<boolean> {
  const { sessionId } = archive;
  const staged = want.view ? new StagedView(store, sessionId, at.mtime, at.offset) : null;
  const chunks = want.chunks ? new ChunkWriter(store, sessionId) : null;
  const builder = new ChunkBuilder(sessionId, at.projectPath, at.mtime, at.projectId, at.firstPrompt);
  if (staged) await store.dropSessionRebuild([sessionId], repairTailId);
  await chunks?.add(builder.start());

  const subagents: Subagent[] = [];
  await readView(archive, facts, {
    async message(m) {
      await staged?.add(m);
      if (chunks && m.content?.trim()) await chunks.add(builder.add({ role: chunkRole(m), text: m.content }));
    },
    async subagent(sub) {
      if (staged) subagents.push(sub);
      await chunks?.add(subagentChunks(sessionId, [sub as unknown as EnvSubagent], at.projectPath, at.mtime));
    },
  });
  const promoted = staged ? await staged.promote(subagents) : true;
  await chunks?.end();
  return promoted;
}

/** The diff and the prompt row of a Claude session, from one read of its events. */
async function readDerived(archive: LargeArchive, want: { diff: boolean; markers: boolean }, projectPath: string): Promise<{ diff: { files: unknown[] } | null; markers: MarkersPayload | null }> {
  const backend = getBackend('claude');
  const replay = new DiffReplay(backend.fileToolMap, backend.extractEditDelta?.bind(backend));
  let diffFits = want.diff;
  const prompts: CanonicalEvent[] = [];
  let superseded: ReadonlySet<CanonicalEvent> = new Set();
  let mainSeen = false;
  let turns = 0;
  await readFiles(archive, (name) => {
    if (!name.endsWith('.jsonl')) return null;
    // The main transcript only: a subagent record is never a prompt of the person.
    const isMain = !name.includes('/') && !mainSeen;
    if (isMain) mainSeen = true;
    if (!diffFits && !(isMain && want.markers)) return null;
    const reader = backend.eventReader!(archive.mtime);
    if (isMain) superseded = reader.superseded;
    return {
      line(text) {
        for (const e of reader.read(text ?? '')) {
          if (diffFits && replay.edits(e)) {
            replay.add(e);
            // The payload holds these texts and their patches, and setCompute drops a larger one.
            if (replay.chars > COMPUTE_PAYLOAD_MAX_CHARS / 2) diffFits = false;
          }
          if (!isMain || !want.markers || turns >= MARKERS_TURN_OPTS.maxTurns) continue;
          if (e.kind === 'user' ? e.text : e.kind === 'assistant_text' ? e.text : e.kind !== 'summary') turns++;
          if (e.kind === 'user' && e.text) prompts.push(e);
        }
      },
    };
  });
  let diff: { files: unknown[] } | null = null;
  if (diffFits) {
    const d = replay.result(archive.sessionId, { projectPath, found: true });
    if (JSON.stringify(d).length <= COMPUTE_PAYLOAD_MAX_CHARS) diff = d as { files: unknown[] };
  }
  const markers = want.markers
    ? markersFromTurns(archive.sessionId, prompts.filter((e) => !superseded.has(e)).map((e) => ({ kind: 'user', line: e.line, ts: e.ts, tsIso: e.tsIso, text: e.text })))
    : null;
  return { diff, markers };
}

export async function healLargeArchive(
  store: Store,
  archive: LargeArchive,
  opts: { dryRun?: boolean; metaCache?: MetaCache; mark: (size: number, messages: number, hasText: boolean, checkedAt: number) => Promise<void> },
): Promise<HealResult> {
  const { sessionId } = archive;
  const startedAt = Date.now();
  const facts = await countArchive(archive);
  if (!facts) {
    await opts.mark(archive.size, 0, false, startedAt);
    return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'corrupt-archive' };
  }
  if (facts.longLines > 0) log.warn({ session: sessionId, longLines: facts.longLines }, 'self-heal: lines too long to parse are not in the view');
  const inView = [...facts.compacts, ...(facts.main ? [facts.main] : [])];
  const archiveMsgs = messagesInView(facts);
  const hasText = [...inView, ...facts.panels].some((f) => f.hasText);
  const firstPrompt = inView.find((f) => f.firstPrompt !== undefined)?.firstPrompt;

  const itemMsgs = (await store.sessionMessageCounts([sessionId])).get(sessionId) ?? 0;
  const envelopeDamaged = archiveMsgs > itemMsgs; // only ever grow
  const chunksMissing = archiveMsgs > 0 && hasText
    && ((await store.countItemChunks('session', sessionId)) === 0 || (await store.kvGet(CHUNKS_SCOPE, sessionId)) !== null);
  const item = await store.getItem(sessionId, 'session');
  const metadataMissing = !item && archiveMsgs > 0;
  const projectPath = item?.project_path || archive.projectPath;
  const projectId = item?.project_id || archive.projectId || undefined;
  const mtime = Math.max(archive.mtime || 0, item?.mtime || 0);

  let diff: { files: unknown[] } | null = null;
  let markers: MarkersPayload | null = null;
  if (opts.metaCache && archive.tool === 'claude') {
    let storedFiles = 0, storedVersion = 0;
    try {
      const files = ((await opts.metaCache.getComputeStale<{ files?: unknown[] }>(sessionId, 'diff'))?.data)?.files;
      storedFiles = Array.isArray(files) ? files.length : 0;
    } catch { /* no stored diff */ }
    try {
      const row = await opts.metaCache.getComputeStale<unknown>(sessionId, 'markers');
      if (row) storedVersion = markersVersion(row.data);
    } catch { /* no stored row */ }
    const want = {
      diff: facts.edits && (envelopeDamaged || storedFiles === 0),
      markers: archiveMsgs > 0 && archiveMsgs >= itemMsgs && facts.main !== null && (storedVersion < MARKERS_VERSION || envelopeDamaged),
    };
    if (want.diff || want.markers) {
      const derived = await readDerived(archive, want, projectPath);
      if (derived.diff && derived.diff.files.length > storedFiles) diff = derived.diff;
      markers = derived.markers;
    }
  }

  const viewRebuilt = envelopeDamaged || markers !== null;
  const damaged = viewRebuilt || diff !== null || chunksMissing || metadataMissing;
  const result: HealResult = { sessionId, damaged, healed: false, from: itemMsgs, to: archiveMsgs, prompts: markers !== null };
  if (opts.dryRun) return damaged ? result : { ...result, reason: 'healthy' };

  if (metadataMissing) {
    await store.setItem({
      id: sessionId, sourceType: 'session' as SourceType, title: (firstPrompt ?? '').slice(0, 100),
      projectPath, projectId, contentPreview: (firstPrompt ?? '').slice(0, 200), filePath: '', mtime,
      extra: { tool: archive.tool, healed: true },
    } as Parameters<typeof store.setItem>[0]);
  }
  if (diff) await opts.metaCache!.setCompute(sessionId, 'diff', mtime, diff);
  if (markers) await opts.metaCache!.setCompute(sessionId, 'markers', mtime, markers);
  diff = markers = null;
  if (viewRebuilt || chunksMissing) {
    // The offset that the stored view is synced through, so the next append continues it.
    let offset = 0;
    if (viewRebuilt) {
      const state = (await store.getSessionTailStates([sessionId])).get(sessionId) ?? (await store.seedSessionTailStates([sessionId], TRANSCRIPT_VERSION)).get(sessionId);
      offset = state?.o ?? 0;
      // The promotion moves the staged head over the base row, so a base row must be there.
      if (!(await store.sessionContentBytesMany([sessionId])).has(sessionId)) {
        await store.setCachedContent(sessionId, 'session', mtime, JSON.stringify({ v: TRANSCRIPT_VERSION, messages: [], subagents: [], o: offset }), 0);
      }
    }
    const promoted = await writeView(store, archive, facts, { mtime, offset, projectPath, projectId, firstPrompt }, { view: viewRebuilt, chunks: hasText });
    if (!promoted) {
      log.info({ session: sessionId, archiveMsgs }, 'self-heal: the stored view grew during the repair and stays');
      return result;
    }
  }

  let size = archive.size;
  if (facts.repairedLines > 0) {
    const fixed = repairedArchive(await archive.open());
    const replaced = await store.replaceRawSessionStream(sessionId, { size: archive.size, mtime: archive.mtime }, fixed.bytes, fixed.size);
    if (replaced) size = fixed.size();
    log.info({ session: sessionId, repairedLines: facts.repairedLines, replaced }, 'raw archive: repaired lines an older redactor broke');
  }
  await opts.mark(size, archiveMsgs, hasText, damaged ? Date.now() : startedAt);
  return damaged ? { ...result, healed: true } : { ...result, reason: 'healthy' };
}
