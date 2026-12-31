/**
 * Server-side automatic self-heal.
 *
 * The shrink-protected raw archive (`raw_sessions`) is the full history — the
 * shrink guard in putRawSession never lets a smaller capture overwrite it. So
 * whenever a session's rendered view (content_cache envelope + FTS chunks) is
 * THINNER than what its own archive parses to, the server can rebuild the view
 * from the archive with zero client involvement. That is the exact damage the
 * Claude Code 2.1.20x resume-truncation caused, and this is its automatic,
 * customer-action-free cure.
 *
 * Invariant: rebuild the view ONLY when the archive is strictly fuller (more
 * messages) than the current view, or holds as many and the view was parsed by
 * an older prompt reader. It can only ever GROW a conversation, never shrink
 * it, and it rebuilds from the session's OWN archived bytes — nothing is
 * fabricated.
 *
 * Two complementary mechanisms:
 *   - ingest shrink-guard (routes/sync.ts) PREVENTS new damage: a truncated
 *     sync can't overwrite a fuller stored conversation, so nothing goes thin.
 *   - background sweep (this file, wired in server.ts) CURES existing damage:
 *     a full backlog pass shortly after boot + an hourly windowed pass, across
 *     every tenant. Together they need zero client or customer action.
 * (No heal-on-read: the sweep clears the backlog within one cycle and the guard
 *  stops new damage, so paying archive-parse latency on every open buys nothing.)
 */
import {
  createStore, createControlPlane, createMetadataCache, runWithTenant, runWithAuthor,
  readRawContainer, readsByLine, gzipContainerStreamed, repairContainer, parseTranscriptFromContainer, TRANSCRIPT_VERSION, RAW_PARSE_MAX_BYTES,
  getBackend, decodeComputePayload,
  type SourceType,
} from '../imports.js';
import { replayFromEvents, extractTurnsFromEvents } from '@chat-recall/engine/core/generic-engine.js';
import { markersFromTurns, markersVersion, MARKERS_VERSION, MARKERS_TURN_OPTS, type MarkersPayload } from '@chat-recall/engine/core/session-sentiment.js';
import { chunksFromTurns, chunkRole, subagentChunks, type EnvSubagent } from './session-chunks.js';
import { healLargeArchive } from './self-heal-stream.js';
import { sizeBatches } from '../util/size-batches.js';
import { holdPass } from './sweep-lease.js';
import type { Leases } from '../data/shared-counters.js';
import { COMPUTE_PAYLOAD_MAX_CHARS } from '@chat-recall/engine/core/compute-limits.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import { isPersonMessage } from '@chat-recall/engine/core/claude-prompt-origin.js';

const log = createLogger('self-heal');

type Store = Awaited<ReturnType<typeof createStore>>;
type MetaCache = Awaited<ReturnType<typeof createMetadataCache>>;

/** An archive above this size is read one line at a time (self-heal-stream.ts). */
export const HEAL_STREAM_MIN_BYTES = 8 * 1024 * 1024;

/** What the damage check of a session reads. */
interface HealReads {
  tombstonedAmong: Store['tombstonedAmong'];
  getRawSession(id: string): Promise<Omit<NonNullable<Awaited<ReturnType<Store['getRawSession']>>>, 'captured_at'> | null>;
  getCachedContentStale: Store['getCachedContentStale'];
  hasChunks(id: string): Promise<boolean>;
  getItem: Store['getItem'];
  computeStale(id: string, kind: 'diff' | 'markers'): Promise<{ data: unknown } | null>;
}

function storeReads(store: Store, metaCache?: MetaCache): HealReads {
  return {
    tombstonedAmong: (ids) => store.tombstonedAmong(ids),
    getRawSession: (id) => store.getRawSession(id),
    getCachedContentStale: (id, type) => store.getCachedContentStale(id, type),
    hasChunks: async (id) => (await store.countItemChunks('session', id)) > 0,
    getItem: (id, type) => store.getItem(id, type),
    computeStale: async (id, kind) => (await metaCache?.getComputeStale<unknown>(id, kind)) ?? null,
  };
}

/** The same facts for one batch of sessions, with one statement for each kind of fact. */
async function batchReads(store: Store, metaCache: MetaCache, ids: string[]): Promise<HealReads> {
  const computed = async (kind: string) => {
    const out = new Map<string, { data: unknown }>();
    for await (const row of metaCache.rawComputeRows(ids, kind)) {
      const data = decodeComputePayload(row);
      if (data !== null) out.set(row.session_id, { data });
    }
    return out;
  };
  const archived = async () => {
    const out = new Map<string, NonNullable<Awaited<ReturnType<HealReads['getRawSession']>>>>();
    for await (const row of store.rawSessions(ids)) out.set(row.session_id, row);
    return out;
  };
  const [deleted, archives, contents, chunked, items, diff, markers] = await Promise.all([
    store.tombstonedAmong(ids), archived(), store.getCachedContentStaleMany('session', ids),
    store.itemsWithChunks('session', ids), store.getItems(ids, 'session'), computed('diff'), computed('markers'),
  ]);
  const derived = { diff, markers };
  return {
    tombstonedAmong: async (asked) => new Set(asked.filter((id) => deleted.has(id))),
    getRawSession: async (id) => archives.get(id) ?? null,
    getCachedContentStale: async (id) => contents.get(id) ?? null,
    hasChunks: async (id) => chunked.has(id),
    getItem: async (id) => items.get(id) ?? null,
    computeStale: async (id, kind) => derived[kind].get(id) ?? null,
  };
}

// Edit-tool markers — a cheap gate before the (heavier) diff replay: no edit
// tool in the transcript ⇒ the diff is legitimately empty, skip the replay.
const EDIT_TOOL_RE = /"(Edit|Write|MultiEdit|NotebookEdit)"/;

// pg.Pool throws this synchronously/immediately on every query once pool.end()
// has started. Catching it per session and continuing through tens of thousands
// of cached rows turns a single shutdown into a log burst that rate-limits Loki.
const POOL_ENDED_RE = /cannot use a pool after calling end/i;
function isPoolEndedError(err: unknown): boolean {
  return err instanceof Error && POOL_ENDED_RE.test(err.message);
}

/**
 * What a check depends on. Increase the first number when this file finds other
 * damage in an archive that did not change; every archive is then opened one time.
 */
const CHECK_VERSION = `1.${TRANSCRIPT_VERSION}.${MARKERS_VERSION}`;

export interface HealResult {
  sessionId: string;
  damaged: boolean;  // archive is fuller than the current view
  healed: boolean;   // we actually rebuilt (damaged && !dryRun && wrote)
  from: number;      // message count before
  to: number;        // message count after / would-be (archive count)
  prompts?: boolean; // the prompt row predates MARKERS_VERSION and is rebuilt
  reason?: 'no-archive' | 'corrupt-archive' | 'healthy' | 'deleted' | 'too-large' | 'error';
}

/** Whether chunksFromTurns or subagentChunks has a text to write for this transcript. */
function hasChunkText(t: ReturnType<typeof parseTranscriptFromContainer>): boolean {
  return t.messages.some((m) => m.content?.trim() && ['user', 'assistant', 'tool_result', 'harness'].includes(chunkRole(m)))
    || t.subagents.some((s) => s.id && s.messages.some((m) => m.content?.trim()));
}

/**
 * Rebuild ONE session from its raw archive: the conversation VIEW (envelope +
 * FTS chunks) AND the derived DIFF (the Changes tab). Both were clobbered by the
 * truncated re-sync — the envelope by the thin transcript, the diff by replaying
 * the truncated disk file. Heal both from the archive (the full, untrimmed
 * bytes). Only ever GROWS (more messages / more changed files); never shrinks.
 * With `dryRun`, detects damage but writes nothing. `opts.metaCache` enables the
 * diff heal (it lives in the metadata cache, not the store). Must run inside the
 * target tenant's context.
 */
export async function healSessionFromArchive(store: Store, sessionId: string, opts: { dryRun?: boolean; metaCache?: MetaCache; reads?: HealReads; mark?: boolean; size?: number; streamMinBytes?: number } = {}): Promise<HealResult> {
  const reads = opts.reads ?? storeReads(store, opts.metaCache);
  const startedAt = Date.now();
  try {
    // A deleted session is not damaged. Rebuilding it from an archive the purge
    // left behind brought 392 deleted sessions back on one tenant.
    if ((await reads.tombstonedAmong([sessionId])).has(sessionId)) {
      return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'deleted' };
    }
    const listed = opts.size ?? (await store.rawSessionMetaMany([sessionId])).get(sessionId)?.size ?? 0;
    if (listed > (opts.streamMinBytes ?? HEAL_STREAM_MIN_BYTES)) {
      const row = await store.rawSessionRow(sessionId);
      if (row && readsByLine(row.tool)) {
        return await healLargeArchive(store, {
          sessionId, tool: row.tool, mtime: row.mtime, size: row.size, projectPath: row.project_path, projectId: row.project_id,
          open: async () => {
            const bytes = await store.rawSessionBytes(sessionId);
            if (!bytes) throw new Error('the archive was deleted during its repair');
            return bytes;
          },
        }, {
          dryRun: opts.dryRun, metaCache: opts.metaCache,
          mark: async (size, messages, hasText, checkedAt) => {
            if (opts.mark && !opts.dryRun) await store.markRawSessionChecked(sessionId, { size, mtime: row.mtime }, { version: CHECK_VERSION, messages, hasText, checkedAt });
          },
        });
      }
      // The lines of this tool are read together, so the heap sets the limit.
      if (row && row.size > RAW_PARSE_MAX_BYTES) {
        log.info({ session: sessionId, size: row.size, tool: row.tool }, 'self-heal: archive too large to unpack here');
        return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'too-large' };
      }
    }
    const raw = await reads.getRawSession(sessionId);
    if (!raw) return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'no-archive' };
    let size = raw.size;
    // A diff or a prompt row that a sync writes during the check is newer than its
    // start, so the next pass opens the session again. A repair writes these rows
    // itself, and its check ends with the last write.
    const mark = async (messages: number, hasText: boolean, checkedAt: number) => {
      if (opts.mark && !opts.dryRun) await store.markRawSessionChecked(sessionId, { size, mtime: raw.mtime }, { version: CHECK_VERSION, messages, hasText, checkedAt });
    };
    // An archive above the limit of the stream belongs to a tool with no line reader, or a test asked for this path.
    let stored0 = await readRawContainer(raw.gz, Math.max(RAW_PARSE_MAX_BYTES, HEAL_STREAM_MIN_BYTES));
    if (!stored0) await mark(0, false, startedAt);
    if (!stored0) return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'corrupt-archive' };
    // Lines a pre-0.7.12 redactor made unparseable. Every reader skipped them,
    // so their records are absent from the view, and the repaired archive
    // parses to more messages, which the check below rebuilds from.
    const { container, repaired: repairedLines } = repairContainer(stored0);
    // The unrepaired text is as large as the repaired text and nothing reads it again.
    stored0 = null;

    // The archive, with its broken lines repaired, is written before the
    // transcript is parsed. Written after the parse, its JSON text and the
    // parsed transcript took a 40 MB archive past the 259 MB heap of a
    // 512 MiB worker. The worker died before the write, so
    // every sweep met the same archive and the worker restarted 138 times.
    // A repair that removes a stray backslash makes the archive shorter, and
    // replaceRawSession stores it when the row is still the one read above.
    if (repairedLines > 0 && !opts.dryRun) {
      const fixed = await gzipContainerStreamed(container);
      const replaced = await store.replaceRawSession(sessionId, raw, fixed.gz, fixed.size);
      if (replaced) size = fixed.size;
      log.info({ session: sessionId, repairedLines, replaced }, 'raw archive: repaired lines an older redactor broke');
    }

    const parsed = parseTranscriptFromContainer(container);
    const archiveMsgs = parsed.messages.length;

    // Current rendered view (stale read: latest regardless of mtime).
    const stored = await reads.getCachedContentStale(sessionId, 'session');
    let itemMsgs = 0, storedOffset = 0;
    if (stored?.content) {
      try {
        const e = JSON.parse(stored.content) as { messages?: unknown[]; o?: number };
        itemMsgs = Array.isArray(e.messages) ? e.messages.length : 0;
        if (typeof e.o === 'number') storedOffset = e.o;
      } catch { /* corrupt envelope — treat as 0, heal will replace it */ }
    }
    const envelopeDamaged = archiveMsgs > itemMsgs; // only ever grow
    // S2: listed-but-unsearchable — the session has content (archive/envelope)
    // but ZERO search chunks. Happens when ingest wrote metadata + envelope but
    // the chunk batch didn't land (non-atomic write). The envelope check above
    // won't catch it (envelope is fine), so search silently misses the session.
    // A session whose messages hold no text (tool calls only) has no chunk to
    // write, so its count stays at zero and it is healthy.
    const hasText = hasChunkText(parsed);
    const chunksMissing = archiveMsgs > 0 && hasText && !(await reads.hasChunks(sessionId));

    const item = await reads.getItem(sessionId, 'session');
    // Hard-deleted item (archive survives, metadata row gone) — recreate it from
    // the archive, using the project id stamped into raw_sessions so listing AND
    // grouping are restored server-side with zero client involvement.
    // An archive that parses to no message gets no row: pruneEmptySessions
    // deletes a session with no content after each sync, and the next pass
    // recreated it.
    const metadataMissing = !item && archiveMsgs > 0;
    const projectPath = item?.project_path || raw.project_path || '';
    const projectId = item?.project_id || raw.project_id || undefined;
    // Heal with an mtime >= whatever the read path requests, so the primary
    // getCachedContent(>=mtime) hits (not just the stale fallback).
    const mtime = Math.max(raw.mtime || 0, item?.mtime || 0);

    // ── Derived diff: replay the archive's edit tool-calls and (re)build the
    // diff when it's thinner than the archive's. Gated to claude sessions that
    // actually edited files, and — to bound replay cost — only when the envelope
    // is damaged (a truncation victim, its diff is clobbered too) or the stored
    // diff is empty. The archive holds the full, untrimmed tool inputs replay needs.
    let newDiff: { files?: unknown[] } | null = null;
    if (opts.metaCache && container.tool === 'claude') {
      const jsonlText = container.files.filter((f) => f.name.endsWith('.jsonl')).map((f) => f.text).join('\n');
      if (EDIT_TOOL_RE.test(jsonlText)) {
        let storedFiles = 0;
        try {
          const files = ((await reads.computeStale(sessionId, 'diff'))?.data as { files?: unknown[] } | undefined)?.files;
          storedFiles = Array.isArray(files) ? files.length : 0;
        } catch { /* no stored diff */ }
        if (envelopeDamaged || storedFiles === 0) {
          try {
            const backend = getBackend('claude');
            const events = container.files
              .filter((f) => f.name.endsWith('.jsonl'))
              .flatMap((f) => backend.readEventsFromText?.(f.text, raw.mtime) ?? []);
            const d = replayFromEvents(sessionId, events, backend.fileToolMap, backend.extractEditDelta?.bind(backend), { projectPath, found: true }) as { files?: unknown[] };
            // setCompute drops a larger payload, so the diff would be missing again on the next pass.
            const fits = JSON.stringify(d).length <= COMPUTE_PAYLOAD_MAX_CHARS;
            if (fits && (Array.isArray(d.files) ? d.files.length : 0) > storedFiles) newDiff = d;
          } catch (e) { log.error({ err: e, session: sessionId }, 'diff replay from archive failed'); }
        }
      }
    }
    const diffDamaged = newDiff !== null;

    // ── Prompt row: a Claude session synced before the current MARKERS_VERSION
    // counted harness text as the person's prompts, and a client sends a session again
    // only when its file changes. On one tenant 11 126 of 11 138 rows were
    // version 1, and 692 of the 10 280 that could be compared held harness
    // text or missed a queued prompt. The archive is parsed again with the
    // current reader, and the envelope and chunks are rebuilt with it, so the
    // view, search and the prompt row agree. An archive with fewer messages
    // than the view is older than the appends the view holds, and rebuilding
    // from it would drop them, so that session is left as it is.
    let newMarkers: MarkersPayload | null = null;
    if (opts.metaCache && container.tool === 'claude' && archiveMsgs > 0 && archiveMsgs >= itemMsgs) {
      let storedVersion = 0;
      try {
        const sm = await reads.computeStale(sessionId, 'markers');
        if (sm) storedVersion = markersVersion(sm.data);
      } catch { /* no stored row */ }
      // The main transcript only: subagent records are never the person's
      // prompts, and the client numbers the main file's lines from 1 too.
      const main = container.files.find((f) => f.name.endsWith('.jsonl') && !f.name.includes('/'));
      // A fuller archive holds prompts the stored row lacks, whatever its version.
      if ((storedVersion < MARKERS_VERSION || envelopeDamaged) && main) {
        const events = getBackend('claude').readEventsFromText?.(main.text, raw.mtime) ?? [];
        newMarkers = markersFromTurns(sessionId, extractTurnsFromEvents(sessionId, events, MARKERS_TURN_OPTS).turns);
      }
    }
    const promptsStale = newMarkers !== null;
    const viewRebuilt = envelopeDamaged || promptsStale;

    const damaged = envelopeDamaged || diffDamaged || chunksMissing || metadataMissing || promptsStale;
    if (!damaged) await mark(archiveMsgs, hasText, startedAt);
    if (!damaged) return { sessionId, damaged: false, healed: false, from: itemMsgs, to: archiveMsgs, reason: 'healthy' };
    if (opts.dryRun) return { sessionId, damaged: true, healed: false, from: itemMsgs, to: archiveMsgs, prompts: promptsStale };

    // 0. Metadata row — recreate the item when the archive exists but its
    //    memory_metadata row was hard-deleted (restores listing + grouping).
    if (metadataMissing) {
      const healFirst = parsed.messages.find((m) => isPersonMessage(m) && m.content?.trim())?.content || '';
      await store.setItem({
        id: sessionId, sourceType: 'session' as SourceType, title: healFirst.slice(0, 100),
        projectPath, projectId, contentPreview: healFirst.slice(0, 200), filePath: '', mtime,
        extra: { tool: container.tool, healed: true },
      } as Parameters<typeof store.setItem>[0]);
    }

    // 1. Envelope — the viewer's source of truth. Rebuilt when the archive is
    //    fuller (a truncation victim) or holds as many messages and the prompt
    //    row is stale; a chunks-only gap leaves it untouched.
    if (viewRebuilt) {
      const envelope = { v: TRANSCRIPT_VERSION, messages: parsed.messages, subagents: parsed.subagents, o: storedOffset };
      await store.setCachedContent(sessionId, 'session', mtime, JSON.stringify(envelope), parsed.messages.length);
    }

    // 2. FTS chunks — search. Rebuilt when the envelope grew OR when the session
    //    has none at all (the S2 orphan). Same builders the sync ingest uses;
    //    addChunksFTS deletes the item's rows first, so it replaces cleanly.
    if (viewRebuilt || chunksMissing) {
      const textSource = parsed.messages
        .filter((m) => m.content?.trim())
        .map((m) => ({ role: chunkRole(m), text: m.content! }));
      const healFirstPrompt = parsed.messages.find((m) => isPersonMessage(m) && m.content?.trim())?.content;
      const cks = chunksFromTurns(sessionId, textSource, projectPath, mtime, projectId, healFirstPrompt);
      const subs = subagentChunks(sessionId, (parsed.subagents ?? []) as unknown as EnvSubagent[], projectPath, mtime);
      const all = subs.length > 0 ? [...cks, ...subs] : cks;
      // WRITE AS THE SESSION'S OWNER, not as nobody. The sweep runs inside
      // runWithTenant alone, so currentAuthor() is empty and addChunksFTS
      // stamped author_sub = NULL — which the chunk policy now reads as
      // "unattributed", visible to no member. That is what put 162 of one
      // tenant's chunks outside their owner's reach. The author comes from the
      // parent row, so a genuinely legacy session still heals to NULL rather
      // than being handed to whoever happens to sweep it.
      if (all.length > 0) {
        const owner = await store.itemAuthor(sessionId, 'session' as SourceType);
        // No parent row means this session's metadata was hard-deleted and the
        // block above just recreated it from the archive — which also wrote a
        // NULL author, because the archive records project_id and not who owned
        // the session. The author is genuinely unknowable here, so the chunks
        // inherit that NULL rather than being handed to whoever swept them.
        if (owner) await runWithAuthor(owner, () => store.addChunksFTS(all));
        else await store.addChunksFTS(all);
      }
    }

    // 3. Derived diff — the Changes tab. Same store/key /api/.../diff reads.
    if (diffDamaged && newDiff && opts.metaCache) {
      await opts.metaCache.setCompute(sessionId, 'diff', mtime, newDiff);
    }

    // 4. Prompt row — what recall_user_prompts and the markers route read.
    if (newMarkers && opts.metaCache) {
      await opts.metaCache.setCompute(sessionId, 'markers', mtime, newMarkers);
    }

    await mark(archiveMsgs, hasText, Date.now());
    return { sessionId, damaged: true, healed: true, from: itemMsgs, to: archiveMsgs, prompts: promptsStale };
  } catch (err) {
    if (isPoolEndedError(err)) throw err;
    log.error({ err, session: sessionId }, 'self-heal failed for session');
    return { sessionId, damaged: false, healed: false, from: 0, to: 0, reason: 'error' };
  }
}

/** A pending intent older than this is expired by the sweep. The UI waits about
 *  a minute for an intent to apply, and a device that is on drains within one
 *  poll, so an intent this old is addressed to a device that is gone. */
export const SYNC_INTENT_TTL_MS = 14 * 24 * 3600 * 1000;

export interface SweepResult {
  scanned: number; healed: number; damaged: number; recheckEnqueued: number; tenants: number;
  /** Another worker holds the pass, so this one read nothing. */
  heldElsewhere?: boolean;
}

/** Heal every session in ONE (already tenant-scoped) store whose archive is
 *  fuller than its view; then enqueue client-recheck intents for sessions the
 *  server CANNOT heal (an envelope but no raw archive — the client may hold the
 *  fuller copy in its shadow). `changedOnly` opens only the archives whose stored
 *  numbers differ, and stores the numbers of each one it opens. Returns per-tenant counts. */
export async function selfHealTenant(store: Store, opts: { sinceMs?: number; dryRun?: boolean; limit?: number; changedOnly?: boolean; signal?: AbortSignal } = {}): Promise<{ scanned: number; healed: number; damaged: number; recheckEnqueued: number; damagedIds: string[]; eligible: number; truncated: boolean; deletedPurged: number; tooLarge: number; stopped?: boolean }> {
  const sinceMs = opts.sinceMs ?? 0;
  let scanned = 0, healed = 0, damaged = 0, recheckEnqueued = 0;
  let eligible = 0, truncated = false, tooLarge = 0, stopped = false;
  const damagedIds: string[] = [];

  if (opts.signal?.aborted) {
    return { scanned, healed, damaged, recheckEnqueued, damagedIds, eligible, truncated, deletedPurged: 0, tooLarge, stopped: true };
  }

  // 0. Finish every delete that left rows behind. Before the purge deleted its
  //    parent row last, a delete kept the session's archive, derived data and
  //    outcome, and step 1 then rebuilt the session from that archive. The
  //    purge also deletes the archive's object.
  let deletedPurged = 0;
  if (!opts.dryRun) {
    const PURGE_BATCH = 200;
    let previousFirst: string | null = null;
    for (;;) {
      if (opts.signal?.aborted) { stopped = true; break; }
      try {
        const ids = await store.tombstonedWithRemains(PURGE_BATCH);
        if (ids.length === 0) break;
        // The list is ordered, so a first id seen twice is a purge that left rows.
        // Without this stop, that batch would repeat forever.
        if (ids[0] === previousFirst) {
          log.error({ sessionId: ids[0] }, 'purge of a deleted session left rows; stopping this pass');
          break;
        }
        previousFirst = ids[0];
        await store.purgeSessionsMany(ids);
        deletedPurged += ids.length;
      } catch (err) {
        if (isPoolEndedError(err)) {
          log.info('self-heal: database pool ended during purge, stopping pass');
          stopped = true;
          break;
        }
        throw err;
      }
    }
    if (deletedPurged > 0) log.info({ deletedPurged }, 'self-heal: purged the remains of deleted sessions');
  }
  if (stopped) {
    return { scanned, healed, damaged, recheckEnqueued, damagedIds, eligible, truncated, deletedPurged, tooLarge, stopped: true };
  }

  // The diff heal lives in the metadata cache (compute_cache), not the store.
  const metaCache = await createMetadataCache();
  try {
    // 1. Server-side heal (archive fuller than view). No cap — a full backlog
    //    pass must cover EVERY session, or old-but-damaged ones get left behind.
    let rows: Array<{ session_id: string; mtime?: number; size: number }>;
    try {
      rows = opts.changedOnly ? await store.rawSessionsToCheck(CHECK_VERSION) : await store.listRawSessionVersions();
    } catch (err) {
      if (isPoolEndedError(err)) {
        log.info('self-heal: database pool ended while listing sessions, stopping pass');
        return { scanned, healed, damaged, recheckEnqueued, damagedIds, eligible, truncated, deletedPurged, tooLarge, stopped: true };
      }
      throw err;
    }
    if (sinceMs > 0) rows = rows.filter((r) => (r.mtime || 0) >= sinceMs);
    rows.sort((a, b) => (b.mtime || 0) - (a.mtime || 0)); // freshest first — this is what makes a cap safe
    // `limit` exists for CALLERS THAT HAVE A DEADLINE, i.e. the HTTP route. A
    // full pass costs ~150ms per session, so a tenant with 15k sessions needs
    // ~40 minutes and no gateway will hold that connection: the route returned
    // 524 every time it was called with its own documented default. The
    // background sweep passes no limit and still covers every session.
    // Freshest-first ordering means a capped pass covers the sessions most
    // likely to be damaged, and `truncated` tells the caller what it missed —
    // a silent cap would read as "your whole history is healthy".
    eligible = rows.length;
    if (opts.limit && rows.length > opts.limit) { rows = rows.slice(0, opts.limit); truncated = true; }
    // A caller with a deadline skips the archives that take many seconds to read.
    // A capped audit answers a request and writes nothing, so it reads the facts
    // of its sessions in batches.
    const batchOf = new Map(opts.dryRun && opts.limit
      ? sizeBatches(rows.filter((r) => r.size <= HEAL_STREAM_MIN_BYTES)).map((b) => [b[0].session_id, b]) : []);
    let reads: HealReads | undefined;
    for (const r of rows) {
      if (opts.signal?.aborted) { stopped = true; break; }
      scanned++;
      if (opts.limit && r.size > RAW_PARSE_MAX_BYTES) { tooLarge++; continue; }
      let res: HealResult;
      try {
        const batch = batchOf.get(r.session_id);
        // The batch before it is free before the next one loads.
        if (batch) reads = undefined;
        if (batch) reads = await batchReads(store, metaCache, batch.map((b) => b.session_id));
        res = await healSessionFromArchive(store, r.session_id, { dryRun: opts.dryRun, metaCache, reads: r.size <= HEAL_STREAM_MIN_BYTES ? reads : undefined, mark: opts.changedOnly, size: r.size });
        if (res.reason === 'too-large') tooLarge++;
      } catch (err) {
        if (isPoolEndedError(err)) {
          log.info({ scanned, remaining: rows.length - scanned }, 'self-heal: database pool ended, stopping pass');
          stopped = true;
          break;
        }
        throw err;
      }
      if (res.damaged) { damaged++; if (damagedIds.length < 200) damagedIds.push(`${r.session_id}:${res.from}->${res.to}${res.prompts ? ':prompts' : ''}`); }
      if (res.healed) healed++;
    }
    if (tooLarge > 0) log.info({ tooLarge, maxBytes: RAW_PARSE_MAX_BYTES }, 'self-heal: archives too large to read here');
  } finally {
    await metaCache.close();
  }

  // 2. Client-recheck for what the server can't heal: sessions that HAVE a view
  //    but NO raw archive — the archive is the only server-side truth, so if
  //    it's absent the client (disk + shadow) is the only fuller source. Ask it.
  //    Deduped against already-pending recheck intents; bounded per tick.
  if (!opts.dryRun && !stopped && !opts.signal?.aborted && typeof store.listEnvelopesMissingRawArchive === 'function') {
    try {
      const RECHECK_CAP = 200;
      const missing = await store.listEnvelopesMissingRawArchive(sinceMs, RECHECK_CAP);
      if (missing.length > 0) {
        const pending = await store.listPendingSyncIntents(undefined, 5000);
        const pendingRecheck = new Set(
          (pending as Array<{ kind?: string; name?: string }>).filter((p) => p.kind === 'recheck_session').map((p) => p.name),
        );
        for (const sid of missing) {
          if (opts.signal?.aborted) { stopped = true; break; }
          if (pendingRecheck.has(sid)) continue;
          await store.enqueueSyncIntent({ kind: 'recheck_session', name: sid });
          recheckEnqueued++;
        }
        log.info({ missing: missing.length, asked: recheckEnqueued }, 'self-heal: sessions with no archive on the server, and the collector is asked for them');
      }
    } catch (err) {
      if (isPoolEndedError(err)) {
        log.info('self-heal: database pool ended during recheck enqueue, stopping pass');
        stopped = true;
      } else {
        log.error({ err }, 'recheck-intent enqueue failed');
      }
    }
  }

  return { scanned, healed, damaged, recheckEnqueued, damagedIds, eligible, truncated, deletedPurged, tooLarge, ...(stopped ? { stopped: true } : {}) };
}

/**
 * Sweep every tenant. Enumerates tenants from the control plane (like the
 * vector/summary workers). It opens the archives whose stored numbers differ, and
 * one worker holds the pass. `sinceMs` bounds to recently-captured archives
 * (0 = every archive). `dryRun` = audit only, writes nothing.
 */
export async function selfHealSweepAllTenants(opts: { sinceMs?: number; dryRun?: boolean; signal?: AbortSignal; leases?: Leases } = {}): Promise<SweepResult> {
  const none = { scanned: 0, healed: 0, damaged: 0, recheckEnqueued: 0, tenants: 0 };
  if (opts.signal?.aborted) return none;
  return await holdPass('self-heal', (stillHeld) => sweepTenants(opts, stillHeld), opts.leases) ?? { ...none, heldElsewhere: true };
}

async function sweepTenants(opts: { sinceMs?: number; dryRun?: boolean; signal?: AbortSignal }, stillHeld: () => Promise<boolean>): Promise<SweepResult> {
  const sinceMs = opts.sinceMs ?? 0;

  const cp = await createControlPlane();
  let tenants: string[] = [];
  try { tenants = await cp.listTenants(); } catch { /* fall through */ }
  finally { await cp.close?.(); }
  if (opts.signal?.aborted) return { scanned: 0, healed: 0, damaged: 0, recheckEnqueued: 0, tenants: 0 };
  if (tenants.length === 0) tenants = [process.env.CHAT_RECALL_TENANT || 'default'];
  const excluded = new Set((process.env.SELFHEAL_EXCLUDE_TENANTS ?? 'synccheck').split(',').map((s) => s.trim()).filter(Boolean));
  tenants = tenants.filter((t) => !excluded.has(t));

  let scanned = 0, healed = 0, damaged = 0, recheckEnqueued = 0;
  for (const tenant of tenants) {
    if (opts.signal?.aborted || !await stillHeld()) break;
    let stopSweep = false;
    await runWithTenant(tenant, async () => {
      const store = await createStore();
      try {
        const r = await selfHealTenant(store, { sinceMs, dryRun: opts.dryRun, changedOnly: true, signal: opts.signal });
        if (r.stopped || opts.signal?.aborted) {
          stopSweep = true;
        } else if (!opts.dryRun) {
          try {
            const expired = await store.expireStaleSyncIntents(Date.now() - SYNC_INTENT_TTL_MS);
            if (expired > 0) log.info({ tenant, expired }, 'sync intents expired');
          } catch (err) {
            if (isPoolEndedError(err)) {
              log.info({ tenant }, 'self-heal: database pool ended during sync intent expiry, stopping pass');
              stopSweep = true;
            } else {
              log.error({ err, tenant }, 'sync intent expiry failed');
            }
          }
        }
        scanned += r.scanned; healed += r.healed; damaged += r.damaged; recheckEnqueued += r.recheckEnqueued;
        if (r.healed > 0 || r.recheckEnqueued > 0 || r.deletedPurged > 0) {
          log.info({ tenant, ...r }, opts.dryRun ? 'self-heal audit (tenant)' : 'self-heal sweep (tenant)');
        }
      } finally {
        await store.close();
      }
    });
    if (stopSweep) break;
  }
  return { scanned, healed, damaged, recheckEnqueued, tenants: tenants.length };
}
