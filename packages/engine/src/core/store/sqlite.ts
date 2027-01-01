/**
 * SqliteStore — the default StorageDriver. Wraps the existing synchronous
 * `MemoryStore` (better-sqlite3) and exposes every method as async, so the
 * same call sites work unchanged against SQLite (solo/local) or Postgres
 * (team/cloud) once they `await`.
 *
 * better-sqlite3 is synchronous by design (fast, single-process); wrapping
 * each call in `async` adds a microtask but no real latency. Behavior is
 * identical to MemoryStore — this is delegation, not a reimplementation.
 */

import { MemoryStore } from '../memory-store.js';
import { isEmptyBatch, emptyCounts, type IngestBatch, type IngestCounts, type IngestMetaWriter, type IngestSideWriters } from './ingest-batch.js';
import { messagesOf, TAIL_SOURCE_TYPE, tailRowId, tailStateOf, mergeEnvelopeWithTails, pageEnvelope, peekEnvelopeTail, markerTail, rebuildTailId, splitInRowRebuild, scanEnvelopeText, type EnvelopePage, type TailBody, type TailState } from './session-tails.js';

import type { LiveSession, StorageDriver } from './driver.js';
import { itemBytes } from './driver.js';
import { toolkitItemOf } from './toolkit-item.js';
import type { MemoryMetadataRow, SourceType } from '../../types/memory.js';

type Args<M extends keyof MemoryStore> = MemoryStore[M] extends (...a: infer A) => any ? A : never;

async function* onePiece<T>(piece: T): AsyncGenerator<T> { yield piece; }

export class SqliteStore implements StorageDriver {
  /** The wrapped synchronous store. Exposed for the few SQLite-only call
   *  sites (e.g. backends that share the same db file) during migration. */
  readonly inner: MemoryStore;

  constructor(dbPath?: string) {
    this.inner = new MemoryStore(dbPath);
  }

  // ── metadata / items ──
  async setItem(...a: Args<'setItem'>) { return this.inner.setItem(...a); }
  async setItems(...a: Args<'setItems'>) { return this.inner.setItems(...a); }
  async getItem(...a: Args<'getItem'>) { return this.inner.getItem(...a); }
  async getItems(ids: readonly string[], sourceType: SourceType) {
    const out = new Map<string, MemoryMetadataRow>();
    for (const id of ids) { const r = this.inner.getItem(id, sourceType); if (r) out.set(id, r); }
    return out;
  }
  async listDiaryEntries(agent: string, limit: number) {
    const slug = (r: MemoryMetadataRow) => {
      try { return String(JSON.parse(r.extra_json || '{}').agent ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '_'); } catch { return ''; }
    };
    return this.inner.listItems('diary', 10_000, 0).filter((r) => slug(r) === agent).slice(0, limit);
  }
  async needsUpdate(...a: Args<'needsUpdate'>) { return this.inner.needsUpdate(...a); }
  async listItems(...a: Args<'listItems'>) { return this.inner.listItems(...a); }
  async listToolkitItems(sourceTypes: readonly SourceType[], limit: number) {
    return sourceTypes.flatMap((type) => this.inner.listItems(type, limit))
      .sort((a, b) => b.mtime - a.mtime).slice(0, limit)
      .map(toolkitItemOf);
  }
  async exportPage(sourceType: SourceType, projectId: string | null, offset: number, maxBytes: number) {
    const found = this.inner.listItems(sourceType, 1_001, offset);
    let bytes = 0;
    const end = found.slice(0, 1_000).findIndex((row) => (bytes += itemBytes(row)) >= maxBytes);
    const rows = found.slice(0, end < 0 ? 1_000 : end + 1);
    const wanted = rows.filter((row) => projectId === null || row.project_id === projectId);
    return {
      parts: wanted.length > 0 ? [wanted.map((row) => JSON.stringify(row) + '\n').join('')] : [],
      written: wanted.length, rows: rows.length, more: rows.length < found.length,
    };
  }
  async listItemsByProject(...a: Args<'listItemsByProject'>) { return this.inner.listItemsByProject(...a); }
  async listItemsByProjectId(...a: Args<'listItemsByProjectId'>) { return this.inner.listItemsByProjectId(...a); }
  async listAllProjectIdPaths(...a: Args<'listAllProjectIdPaths'>) { return this.inner.listAllProjectIdPaths(...a); }
  async listProjectsSummary(...a: Args<'listProjectsSummary'>) { return this.inner.listProjectsSummary(...a); }
  async listAllSessionsForPrecompute(...a: Args<'listAllSessionsForPrecompute'>) { return this.inner.listAllSessionsForPrecompute(...a); }
  async listAllSessionProjectPaths(...a: Args<'listAllSessionProjectPaths'>) { return this.inner.listAllSessionProjectPaths(...a); }
  async listSessionsModifiedSince(...a: Args<'listSessionsModifiedSince'>) { return this.inner.listSessionsModifiedSince(...a); }
  async listAllSessionPaths(...a: Args<'listAllSessionPaths'>) { return this.inner.listAllSessionPaths(...a); }
  async querySessionIndex(...a: Args<'querySessionIndex'>) { return this.inner.querySessionIndex(...a); }
  async getStats(...a: Args<'getStats'>) { return this.inner.getStats(...a); }
  async clearSourceType(...a: Args<'clearSourceType'>) { return this.inner.clearSourceType(...a); }
  async deleteItem(...a: Args<'deleteItem'>) { return this.inner.deleteItem(...a); }
  async updateItemProjectPath(...a: Args<'updateItemProjectPath'>) { return this.inner.updateItemProjectPath(...a); }
  // Team activity is a cloud/multi-user (Postgres) concept — sqlite is single-user.
  async teamActivity(): Promise<Array<{ authorSub: string | null; projectId: string; sessions: number; lastMtime: number }>> { return []; }

  // Collaborative tasks are a cloud/team (Postgres) feature; sqlite is single-user.
  async createTeamTask(): Promise<never> { throw new Error('team tasks require the Postgres backend (cloud/team mode)'); }
  async setTeamTaskIdentities(): Promise<void> {}
  async listTeamTasks(): Promise<[]> { return []; }
  async teamTaskCounts(): Promise<[]> { return []; }
  async getTeamTask(): Promise<null> { return null; }
  async updateTeamTask(): Promise<null> { return null; }
  async addTeamTaskComment(): Promise<null> { return null; }
  async teamTasksByFindingIds(): Promise<never[]> { return []; }

  // Messages between sessions live on the server's Postgres, like the board.
  async upsertLiveSession(): Promise<never> { throw new Error('session messages require the Postgres backend'); }
  async stopLiveSessions(): Promise<number> { return 0; }
  async reopenLiveSessions(): Promise<number> { return 0; }
  async getLiveSession(): Promise<null> { return null; }
  async getLiveSessions(): Promise<Map<string, LiveSession>> { return new Map(); }
  async listLiveSessions(): Promise<[]> { return []; }
  async listEndedSessions(): Promise<{ sessions: []; hasMore: false }> { return { sessions: [], hasMore: false }; }
  async resolveLiveSessions(): Promise<[]> { return []; }
  async liveSessionLabelHolder(): Promise<null> { return null; }
  async sendSessionMessages(): Promise<never> { throw new Error('session messages require the Postgres backend'); }
  async listOpenAsks(): Promise<[]> { return []; }
  async listThread(): Promise<[]> { return []; }
  async takeSessionMessages(): Promise<[]> { return []; }
  async ackSessionMessages(): Promise<number> { return 0; }
  async touchLiveSession(): Promise<null> { return null; }
  async listSessionMessages(): Promise<[]> { return []; }

  // ── links ──
  async addLink(...a: Args<'addLink'>) { return this.inner.addLink(...a); }
  async addLinks(...a: Args<'addLinks'>) { return this.inner.addLinks(...a); }
  async getLinksFrom(...a: Args<'getLinksFrom'>) { return this.inner.getLinksFrom(...a); }
  async getLinksTo(...a: Args<'getLinksTo'>) { return this.inner.getLinksTo(...a); }
  async getAllLinks(...a: Args<'getAllLinks'>) { return this.inner.getAllLinks(...a); }
  async getLinkCount(...a: Args<'getLinkCount'>) { return this.inner.getLinkCount(...a); }

  // ── content cache ──
  async getCachedContent(...a: Args<'getCachedContent'>) {
    const base = this.inner.getCachedContent(...a);
    return base !== null && a[1] === 'session' ? mergeEnvelopeWithTails(base, this.tailRows(a[0])) : base;
  }
  async getCachedContentStale(...a: Args<'getCachedContentStale'>) {
    const r = this.inner.getCachedContentStale(...a);
    if (!r || a[1] !== 'session' || !r.content) return r;
    return { ...r, content: mergeEnvelopeWithTails(r.content, this.tailRows(a[0])) };
  }
  async setCachedContent(...a: Args<'setCachedContent'>) {
    const r = this.inner.setCachedContent(...a);
    // A new base replaces what the old base and its segments held, as in the Postgres store.
    if (a[1] === 'session') this.dropTails(a[0]);
    return r;
  }

  // ── tail segments (issue #27) ──
  // Segments are rows of the same content cache under the id of
  // `tailRowId`. A segment that was dropped is overwritten with an empty body,
  // and the first missing or empty row ends a session's segments.
  private tailRows(sessionId: string): Array<{ seq: number; body: string }> {
    const out: Array<{ seq: number; body: string }> = [];
    for (let seq = 0; ; seq++) {
      const r = this.inner.getCachedContentStale(tailRowId(sessionId, seq), TAIL_SOURCE_TYPE);
      if (!r || !r.content) break;
      out.push({ seq, body: r.content });
    }
    return out;
  }
  private dropTails(sessionId: string): void {
    for (const t of this.tailRows(sessionId)) this.inner.setCachedContent(tailRowId(sessionId, t.seq), TAIL_SOURCE_TYPE, 0, '');
  }
  async getSessionTailStates(sessionIds: string[]) {
    const out = new Map<string, TailState>();
    for (const id of sessionIds) {
      const rows = this.tailRows(id);
      const last = rows[rows.length - 1];
      const state = last ? tailStateOf(last.seq, last.body) : null;
      if (state) out.set(id, state);
    }
    return out;
  }
  async seedSessionTailStates(sessionIds: string[], version = 6) {
    const out = new Map<string, TailState>();
    for (const id of new Set(sessionIds.filter(Boolean))) {
      const row = this.inner.getCachedContentStale(id, 'session');
      if (row?.content && !peekEnvelopeTail(row.content)) row.content = this.splitLegacyRebuild(id, row.mtime, row.content);
      const peek = row?.content ? peekEnvelopeTail(row.content) : null;
      if (!row || !peek) continue;
      this.inner.setCachedContent(tailRowId(id, 0), TAIL_SOURCE_TYPE, row.mtime, JSON.stringify(markerTail(version, peek.o, peek.lastLine)));
      out.set(id, { seq: 0, o: peek.o, lastLine: peek.lastLine, bytes: 0 });
    }
    return out;
  }
  async getSessionPage(id: string, opts: { offset: number; limit: number; minMtime?: number }): Promise<EnvelopePage | null> {
    const row = this.inner.getCachedContentStale(id, 'session');
    if (!row || !row.content || row.mtime < (opts.minMtime ?? 0)) return null;
    return pageEnvelope(row.content, this.tailRows(id), opts.offset, opts.limit, row.mtime);
  }
  async visitSessionMessages(id: string, visit: (messages: unknown[]) => void): Promise<boolean> {
    const base = messagesOf(this.inner.getCachedContentStale(id, 'session')?.content ?? null);
    if (!base) return false;
    visit(base);
    for (const { body } of this.tailRows(id)) {
      const messages = messagesOf(body);
      if (!messages) break;
      visit(messages);
    }
    return true;
  }
  async getSessionTailBody(sessionId: string, seq: number): Promise<TailBody | null> {
    const r = this.inner.getCachedContentStale(tailRowId(sessionId, seq), TAIL_SOURCE_TYPE);
    if (!r || !r.content) return null;
    try { return JSON.parse(r.content) as TailBody; } catch { return null; }
  }
  /** The test driver does not report sessions without content. */
  async listSessionsToSendAgain(): Promise<string[]> { return []; }
  /** The test driver keeps no index of segments by size; compaction is called per session. */
  async sessionsNeedingCompaction(): Promise<string[]> { return []; }
  async compactSessionTails(sessionId: string, version = 6) {
    const tails = this.tailRows(sessionId);
    if (tails.length < 2) return null;
    const row = this.inner.getCachedContentStale(sessionId, 'session');
    if (!row || !row.content) return null;
    const merged = mergeEnvelopeWithTails(row.content, tails);
    const env = JSON.parse(merged) as { messages: Array<{ line?: number }>; o?: number };
    const last = env.messages[env.messages.length - 1];
    this.inner.setCachedContent(sessionId, 'session', row.mtime, merged);
    this.dropTails(sessionId);
    this.inner.setCachedContent(tailRowId(sessionId, 0), TAIL_SOURCE_TYPE, row.mtime,
      JSON.stringify(markerTail(version, typeof env.o === 'number' ? env.o : 0, last?.line ?? 0)));
    return { segments: tails.length, messages: env.messages.length };
  }

  /** See the Postgres driver: a `rebuild` field in the stored row is cut off. */
  private splitLegacyRebuild(sessionId: string, mtime: number, base: string): string {
    const split = splitInRowRebuild(base);
    if (!split) return base;
    this.inner.setCachedContent(sessionId, 'session', mtime, split.stored);
    return split.stored;
  }
  async sessionContentBytesMany(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const id of new Set(ids.filter(Boolean))) {
      const row = this.inner.getCachedContentStale(id, 'session');
      if (row) out.set(id, Buffer.byteLength(row.content ?? '', 'utf8'));
    }
    return out;
  }
  async sessionMessageCounts(ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const count = (body: string): number => {
      try { const env = JSON.parse(body) as { messages?: unknown[] }; return Array.isArray(env.messages) ? env.messages.length : 0; }
      catch { return scanEnvelopeText(body)?.messages ?? 0; }
    };
    for (const id of new Set(ids.filter(Boolean))) {
      const row = this.inner.getCachedContentStale(id, 'session');
      if (!row) continue;
      out.set(id, (row.content ? count(row.content) : 0) + this.tailRows(id).reduce((n, t) => n + count(t.body), 0));
    }
    return out;
  }
  async dropSessionRebuild(sessionIds: string[], staged = rebuildTailId): Promise<void> {
    for (const id of new Set(sessionIds.filter(Boolean))) this.dropTails(staged(id));
  }
  async promoteSessionRebuild(sessionId: string, mtime: number, staged = rebuildTailId): Promise<{ promoted: boolean; storedCount: number; rebuiltCount: number } | null> {
    const rid = staged(sessionId);
    const rows = this.tailRows(rid);
    if (rows.length === 0) return null;
    const count = (body: string): number => {
      try { const env = JSON.parse(body) as { messages?: unknown[] }; return Array.isArray(env.messages) ? env.messages.length : 0; } catch { return 0; }
    };
    const rebuiltCount = rows.reduce((n, t) => n + count(t.body), 0);
    const storedCount = (await this.sessionMessageCounts([sessionId])).get(sessionId) ?? 0;
    if (rebuiltCount < storedCount) {
      this.dropTails(rid);
      return { promoted: false, storedCount, rebuiltCount };
    }
    const prior = this.inner.getCachedContentStale(sessionId, 'session');
    this.inner.setCachedContent(sessionId, 'session', Math.max(prior?.mtime ?? 0, mtime), rows[0].body);
    this.dropTails(sessionId);
    for (const t of rows.slice(1)) this.inner.setCachedContent(tailRowId(sessionId, t.seq - 1), TAIL_SOURCE_TYPE, mtime, t.body);
    this.dropTails(rid);
    return { promoted: true, storedCount, rebuiltCount };
  }
  async *sessionTailBodies(sessionId: string): AsyncIterable<string | null> {
    for (const t of this.tailRows(sessionId)) yield t.body;
  }
  async *sessionBodyPieces(sessionId: string): AsyncIterable<AsyncIterable<string>> {
    const row = this.inner.getCachedContentStale(sessionId, 'session');
    if (!row?.content) return;
    yield onePiece(row.content);
    for (const t of this.tailRows(sessionId)) yield onePiece(t.body);
  }
  async appendSessionTails(rows: Array<{ sessionId: string; seq: number; mtime: number; tail: TailBody }>) {
    for (const r of rows) this.inner.setCachedContent(tailRowId(r.sessionId, r.seq), TAIL_SOURCE_TYPE, r.mtime, JSON.stringify(r.tail));
  }
  /**
   * One ingest request's writes, ROW BY ROW.
   *
   * The Postgres driver runs this as set-based statements in one transaction,
   * because its cost is network round trips. This store is a local file used by
   * the unit tests, where a loop costs microseconds — so the loop is the right
   * shape here, and any test that measures statement counts must run against
   * Postgres. The ORDER is the same in both, and it matters: writing items
   * clears each session's cached summary, so the session-metadata rows go in
   * after it. See docs/SYNC-BATCH-WRITES.md §4.
   *
   * `meta` is required here and ignored by the Postgres driver. session_metadata
   * and compute_cache live in the metadata cache, which for SQLite is a SEPARATE
   * FILE this store cannot reach; in Postgres they are tables in the same
   * database, so that driver writes them inside its own transaction and needs no
   * collaborator. Omitting it here silently skips those two tables and the
   * tool titles. `side` does the same for the outcome cache and the knowledge
   * graph; omitting it skips those.
   */
  async writeIngestBatch(batch: IngestBatch, meta?: IngestMetaWriter, side?: IngestSideWriters): Promise<IngestCounts> {
    const counts: IngestCounts = emptyCounts();
    if (isEmptyBatch(batch)) return counts;
    if (batch.items?.length) this.inner.setItems(batch.items);
    for (const t of batch.touchMtime ?? []) this.inner.touchSessionMtime(t.sessionId, t.mtime);
    for (const m of batch.sessionMeta ?? []) await meta?.setMany([m]);
    for (const t of batch.toolTitles ?? []) await meta?.setToolTitle(t.sessionId, t.title);
    for (const c of batch.cachedContent ?? []) {
      this.inner.setCachedContent(c.id, c.sourceType, c.mtime, c.content);
      if (c.sourceType === 'session') this.dropTails(c.id);
    }
    if (batch.sessionTails?.length) await this.appendSessionTails(batch.sessionTails);
    if (batch.chunks?.length) counts.chunks += this.inner.addChunksFTS(batch.chunks);
    if (batch.appendChunks?.length) counts.chunks += this.inner.appendChunksFTS(batch.appendChunks);
    for (const f of batch.findings ?? []) counts.findings += this.inner.replaceSecretFindings(f.sessionId, f.findings).written;
    if (batch.compute?.length && meta) counts.computeOffered += await meta.setComputeMany(batch.compute);
    if (batch.links?.length) this.inner.addLinks(batch.links);
    if (batch.outcomes?.length && side?.outcomes) {
      const outcomes = await side.outcomes();
      try { await outcomes.putMany(batch.outcomes); } finally { await outcomes.close(); }
    }
    if ((batch.kgEntities?.length || batch.kgTriples?.length) && side?.knowledgeGraph) {
      const kg = await side.knowledgeGraph();
      try {
        for (const e of batch.kgEntities ?? []) await kg.addEntity(e.name, e.type, e.properties);
        if (batch.kgTriples?.length) counts.kgTriplesInserted += (await kg.importTriples(batch.kgTriples)).inserted;
      } finally { await kg.close(); }
    }
    return counts;
  }

  async rawSessionMetaMany(sessionIds: string[]) {
    const out = new Map<string, { size: number; mtime: number; project_id: string }>();
    for (const id of sessionIds) {
      const r = this.inner.getRawSession(id);
      if (r) out.set(id, { size: Number(r.size), mtime: Number(r.mtime), project_id: '' });
    }
    return out;
  }
  async getCachedContentStaleMany(sourceType: string, ids: string[]) {
    const out = new Map<string, { content: string; mtime: number }>();
    for (const id of ids) {
      const r = this.inner.getCachedContentStale(id, sourceType);
      if (!r) continue;
      out.set(id, sourceType === 'session' && r.content ? { ...r, content: mergeEnvelopeWithTails(r.content, this.tailRows(id)) } : r);
    }
    return out;
  }
  async maxSyncChunkIndexMany(itemIds: string[]) {
    const out = new Map<string, number>();
    for (const id of itemIds) out.set(id, this.inner.maxSyncChunkIndex(id));
    return out;
  }
  async existingItemIds(sourceType: string, ids: string[]) {
    const out = new Set<string>();
    for (const id of ids) if (this.inner.getItem(id, sourceType as never)) out.add(id);
    return out;
  }

  // ── secret findings ──
  async secretFindingsSummary(...a: Args<'secretFindingsSummary'>) { return this.inner.secretFindingsSummary(...a); }
  async secretFindingsBySession(...a: Args<'secretFindingsBySession'>) { return this.inner.secretFindingsBySession(...a); }
  async secretFindingsByProject(...a: Args<'secretFindingsByProject'>) { return this.inner.secretFindingsByProject(...a); }
  async secretFindingsTrend(...a: Args<'secretFindingsTrend'>) { return this.inner.secretFindingsTrend(...a); }
  async secretFindingsByRule(...a: Args<'secretFindingsByRule'>) { return this.inner.secretFindingsByRule(...a); }
  async secretProjects(...a: Args<'secretProjects'>) { return this.inner.secretProjects(...a); }
  async secretPreviewTotals(...a: Args<'secretPreviewTotals'>) { return this.inner.secretPreviewTotals(...a); }
  async secretFindingsByDistinctSecret(...a: Args<'secretFindingsByDistinctSecret'>) { return this.inner.secretFindingsByDistinctSecret(...a); }
  async secretCrossSessionCount(...a: Args<'secretCrossSessionCount'>) { return this.inner.secretCrossSessionCount(...a); }
  async secretFindingsForSession(...a: Args<'secretFindingsForSession'>) { return this.inner.secretFindingsForSession(...a); }

  // ── secret findings writer ──
  async ensureSecretFindingsTable(...a: Args<'ensureSecretFindingsTable'>) { return this.inner.ensureSecretFindingsTable(...a); }
  async replaceSecretFindings(...a: Args<'replaceSecretFindings'>) { return this.inner.replaceSecretFindings(...a); }
  async addSecretFindings(...a: Args<'addSecretFindings'>) { return this.inner.addSecretFindings(...a); }

  // ── secret rules + dismissals ──
  async ensureSecretRulesTable(...a: Args<'ensureSecretRulesTable'>) { return this.inner.ensureSecretRulesTable(...a); }
  async listSecretRules(...a: Args<'listSecretRules'>) { return this.inner.listSecretRules(...a); }
  async upsertSecretRule(...a: Args<'upsertSecretRule'>) { return this.inner.upsertSecretRule(...a); }
  async deleteSecretRule(...a: Args<'deleteSecretRule'>) { return this.inner.deleteSecretRule(...a); }
  async ensureSecretDismissalsTable(...a: Args<'ensureSecretDismissalsTable'>) { return this.inner.ensureSecretDismissalsTable(...a); }
  async setSecretDismissal(...a: Args<'setSecretDismissal'>) { return this.inner.setSecretDismissal(...a); }
  async clearSecretDismissal(...a: Args<'clearSecretDismissal'>) { return this.inner.clearSecretDismissal(...a); }
  async getSecretDismissals(...a: Args<'getSecretDismissals'>) { return this.inner.getSecretDismissals(...a); }

  // ── FTS5 ──
  async addChunksFTS(...a: Args<'addChunksFTS'>) { return this.inner.addChunksFTS(...a); }
  async appendChunksFTS(...a: Args<'appendChunksFTS'>) { return this.inner.appendChunksFTS(...a); }
  async maxSyncChunkIndex(...a: Args<'maxSyncChunkIndex'>) { return this.inner.maxSyncChunkIndex(...a); }
  async touchSessionMtime(...a: Args<'touchSessionMtime'>) { return this.inner.touchSessionMtime(...a); }
  async subagentChunks(sessionIds: readonly string[], needle: string, opts: { kind?: string; limit: number }) {
    const wanted = (type: string) => (opts.kind ? type === `subagent:${opts.kind}` : type.startsWith('subagent:'));
    return sessionIds.flatMap((session_id) => this.inner.listChunksByItem('session', session_id)
      .filter((c) => wanted(c.chunk_type) && c.text.toLowerCase().includes(needle.toLowerCase()))
      .map(({ chunk_id, text, chunk_type }) => ({ session_id, chunk_id, text, chunk_type }))).slice(0, opts.limit);
  }
  async listChunksByItem(...a: Args<'listChunksByItem'>) { return this.inner.listChunksByItem(...a); }
  async pruneEmptySessions(...a: Args<'pruneEmptySessions'>) { return this.inner.pruneEmptySessions(...a); }
  async deleteItemFTS(...a: Args<'deleteItemFTS'>) { return this.inner.deleteItemFTS(...a); }
  async rebuildFTS(...a: Args<'rebuildFTS'>) { return this.inner.rebuildFTS(...a); }
  async clearFTS(...a: Args<'clearFTS'>) { return this.inner.clearFTS(...a); }
  async searchFTS(...a: Args<'searchFTS'>) { return this.inner.searchFTS(...a); }
  async topImportantChunks(...a: Args<'topImportantChunks'>) { return this.inner.topImportantChunks(...a); }
  async countItemChunks(...a: Args<'countItemChunks'>) { return this.inner.countItemChunks(...a); }
  async getFTSCount(...a: Args<'getFTSCount'>) { return this.inner.getFTSCount(...a); }

  async approxStoredBytes(...a: Args<'approxStoredBytes'>) { return this.inner.approxStoredBytes(...a); }
  async *rawSessions(sessionIds: readonly string[]) {
    for (const session_id of sessionIds) {
      const r = await this.getRawSession(session_id);
      if (r) yield { session_id, ...r };
    }
  }
  async itemsWithChunks(sourceType: string, itemIds: readonly string[]) {
    const out = new Set<string>();
    for (const id of itemIds) if (await this.countItemChunks(sourceType, id) > 0) out.add(id);
    return out;
  }
  async topicSessions(keywords: readonly string[], samples: number) {
    return keywords.map((topic) => {
      const byId = new Map(this.inner.searchFTS(topic, { topK: samples * 2, sourceTypes: ['session'] })
        .map((h) => [h.itemId, { id: h.itemId, project: h.projectPath, text: h.text || h.title || '' }]));
      return { topic, sessionCount: this.inner.countDistinctItemsMatching(topic, { sourceTypes: ['session'] }), samples: [...byId.values()].slice(0, samples) };
    });
  }
  async countDistinctItemsMatching(...a: Args<'countDistinctItemsMatching'>) { return this.inner.countDistinctItemsMatching(...a); }

  // ── tombstones / purge ──
  async addTombstone(...a: Args<'addTombstone'>) { return this.inner.addTombstone(...a); }
  async listSessionTimes() { return this.inner.listAllSessionsForPrecompute().map(({ id, mtime }) => ({ id, mtime })); }
  async listTombstones(...a: Args<'listTombstones'>) { return this.inner.listTombstones(...a); }
  async removeTombstone(...a: Args<'removeTombstone'>) { return this.inner.removeTombstone(...a); }
  async purgeSession(...a: Args<'purgeSession'>) { return this.inner.purgeSession(...a); }
  // Row by row, per the driver contract: this is the unit-test driver and its
  // store is a local file, so a loop costs microseconds. Statement counts mean
  // nothing here — measure them against Postgres.
  async purgeSessionsMany(sessionIds: string[]) {
    for (const id of sessionIds) { this.dropTails(id); this.inner.purgeSession(id); }
  }
  async removeTombstonesMany(sessionIds: readonly string[]) {
    const known = new Set(this.inner.listTombstones().map((t) => t.session_id));
    const lifted = [...new Set(sessionIds)].filter((id) => known.has(id));
    for (const id of lifted) this.inner.removeTombstone(id);
    return lifted;
  }
  async sessionIds({ projectId, limit }: { projectId?: string; limit: number }) {
    return this.inner.listItems('session', 1_000_000, 0)
      .filter((r) => projectId === undefined || r.project_id === projectId).slice(0, limit).map((r) => r.id);
  }
  async setCodeActionStatuses(items: ReadonlyArray<{ id: string; status: Args<'setCodeActionStatus'>[1]; queued: boolean }>) {
    return new Set(items.filter((i) => this.inner.setCodeActionStatus(i.id, i.status, i.queued)).map((i) => i.id));
  }
  async addTombstonesMany(sessionIds: string[]) {
    for (const id of sessionIds) this.inner.addTombstone(id);
  }
  // No pooling and no row-level security here, so there is no per-statement
  // transaction to save: the calls already run against one local file.
  async withTransaction<T>(fn: () => Promise<T>): Promise<T> { return fn(); }
  /** The test driver keeps every body in its row. */
  async moveBodiesToObjects() { return { moved: 0, failed: 0 }; }
  // No row-level security here, so nothing reads an author back.
  async itemAuthor(_id: string, _sourceType: string) { return null; }
  async sourceToolCounts() {
    const out: Record<string, Record<string, number>> = {};
    const types = ['session', 'plan', 'task', 'claude_md', 'paste', 'history', 'diary',
      'skill', 'mcp', 'command', 'agent', 'hook', 'plugin'];
    for (const t of types) {
      const items = this.inner.listItems(t as never, 50_000, 0);
      if (items.length === 0) continue;
      const m: Record<string, number> = {};
      for (const it of items) {
        let tool = 'claude';
        try { tool = JSON.parse((it as { extra_json?: string }).extra_json || '{}').tool || 'claude'; } catch { /* default */ }
        m[tool] = (m[tool] || 0) + 1;
      }
      out[t] = m;
    }
    return out;
  }
  async sessionProjectCounts() {
    const projects: Record<string, number> = {};
    let total = 0;
    for (const it of this.inner.listItems('session' as never, 100_000, 0)) {
      total++;
      const p = (it as { project_path?: string }).project_path || '';
      if (p) projects[p] = (projects[p] || 0) + 1;
    }
    return { projects, total };
  }
  async countRawSessions() { return this.inner.listRawSessionVersions().length; }
  async openCodeActionRoots() {
    const open = new Set<string>();
    for (const a of this.inner.listCodeActions(undefined, { limit: 100000 })) {
      if (a.status !== 'dismissed' && a.projectId) open.add(a.projectId);
    }
    const roots = this.inner.listCodeProjects().filter((p) => p.rootPath && open.has(p.projectId)).map((p) => p.rootPath);
    return [...new Set(roots)].sort();
  }
  async tombstonedWithRemains(limit: number) { return this.inner.tombstonedWithRemains(limit); }
  async reconcileToolkitInventory(device: string, entries: Array<{ sourceType: string; ids: string[] }>) { return this.inner.reconcileToolkitInventory(device, entries); }
  async tombstonedAmongAt(sessionIds: string[]) {
    const want = new Set(sessionIds.filter(Boolean));
    const out = new Map<string, number>();
    for (const t of this.inner.listTombstones()) if (want.has(t.session_id)) out.set(t.session_id, Number(t.deleted_at));
    return out;
  }
  async tombstonedAmong(sessionIds: string[]) {
    const want = new Set(sessionIds.filter(Boolean));
    const out = new Set<string>();
    for (const t of this.inner.listTombstones()) if (want.has(t.session_id)) out.add(t.session_id);
    return out;
  }

  // ── raw archive ──
  async putRawSession(...a: Args<'putRawSession'>) { return this.inner.putRawSession(...a); }
  async replaceRawSession(...a: Args<'replaceRawSession'>) { return this.inner.replaceRawSession(...a); }
  async getRawSession(...a: Args<'getRawSession'>) { return this.inner.getRawSession(...a); }
  async rawSessionRow(sessionId: string) {
    const r = this.inner.getRawSession(sessionId);
    return r ? { tool: r.tool, mtime: r.mtime, size: r.size, project_id: r.project_id, project_path: r.project_path } : null;
  }
  async rawSessionSource(sessionId: string) {
    const r = this.inner.getRawSession(sessionId);
    if (!r) return null;
    const { gz, ...row } = r;
    return { ...row, open: async (): Promise<AsyncIterable<Uint8Array>> => onePiece<Uint8Array>(gz) };
  }
  async rawSessionBytes(sessionId: string): Promise<AsyncIterable<Uint8Array> | null> {
    const row = await this.getRawSession(sessionId);
    return row ? onePiece<Uint8Array>(row.gz) : null;
  }
  async replaceRawSessionStream(sessionId: string, read: { size: number; mtime: number }, bytes: AsyncIterable<Uint8Array>, size: () => number): Promise<boolean> {
    const held: Uint8Array[] = [];
    for await (const b of bytes) held.push(b);
    return this.replaceRawSession(sessionId, read, Buffer.concat(held), size());
  }
  async rawSessionsToCheck(...a: Args<'rawSessionsToCheck'>) { return this.inner.rawSessionsToCheck(...a); }
  async markRawSessionChecked(...a: Args<'markRawSessionChecked'>) { return this.inner.markRawSessionChecked(...a); }
  async sessionsToScan(...a: Args<'sessionsToScan'>) { return this.inner.sessionsToScan(...a); }
  async markSessionsScanned(...a: Args<'markSessionsScanned'>) { return this.inner.markSessionsScanned(...a); }
  async listRawSessionVersions(...a: Args<'listRawSessionVersions'>) { return this.inner.listRawSessionVersions(...a); }
  async listEnvelopesMissingRawArchive(...a: Args<'listEnvelopesMissingRawArchive'>) { return this.inner.listEnvelopesMissingRawArchive(...a); }

  // ── KV ──
  async kvSet(...a: Args<'kvSet'>) { return this.inner.kvSet(...a); }
  async kvGet(...a: Args<'kvGet'>) { return this.inner.kvGet(...a); }
  async kvDelete(...a: Args<'kvDelete'>) { return this.inner.kvDelete(...a); }
  async kvList(...a: Args<'kvList'>) { return this.inner.kvList(...a); }
  async kvSetMany(...a: Args<'kvSetMany'>) { return this.inner.kvSetMany(...a); }
  async kvLockMany(...a: Args<'kvLockMany'>) { return this.inner.kvLockMany(...a); }
  async kvDeleteMany(...a: Args<'kvDeleteMany'>) { return this.inner.kvDeleteMany(...a); }
  async kvKeysBefore(...a: Args<'kvKeysBefore'>) { return this.inner.kvKeysBefore(...a); }

  // ── cross-tool sync intents (Model B queue) ──
  async enqueueSyncIntent(...a: Args<'enqueueSyncIntent'>) { return this.inner.enqueueSyncIntent(...a); }
  async listPendingSyncIntents(...a: Args<'listPendingSyncIntents'>) { return this.inner.listPendingSyncIntents(...a); }
  async listAllPendingSyncIntents(...a: Args<'listAllPendingSyncIntents'>) { return this.inner.listAllPendingSyncIntents(...a); }
  async ackSyncIntent(...a: Args<'ackSyncIntent'>) { return this.inner.ackSyncIntent(...a); }
  async expireStaleSyncIntents(...a: Args<'expireStaleSyncIntents'>) { return this.inner.expireStaleSyncIntents(...a); }
  async listSyncIntents(...a: Args<'listSyncIntents'>) { return this.inner.listSyncIntents(...a); }

  // ── code intelligence (codeindex merge) ──
  async upsertCodeProject(...a: Args<'upsertCodeProject'>) { return this.inner.upsertCodeProject(...a); }
  async getCodeProject(...a: Args<'getCodeProject'>) { return this.inner.getCodeProject(...a); }
  async codeProjectSignals() {
    const stored = this.inner.codeEvidence();
    return this.inner.listCodeProjects().flatMap((project) => {
      const own = stored.get(project.projectId);
      if (!own) return [];
      const { cycles, ...evidence } = own;
      return [{
        project: { ...project, map: { buckets: { cycles } } },
        ...evidence,
        sessionIds: this.inner.listItemsByProjectId('session', project.projectId, 200).map((s) => s.id),
      }];
    });
  }
  async codeProjectsWithoutEvidence(...a: Args<'codeProjectsWithoutEvidence'>) { return this.inner.codeProjectsWithoutEvidence(...a); }
  async fillCodeEvidence(...a: Args<'fillCodeEvidence'>) { return this.inner.fillCodeEvidence(...a); }
  async listCodeProjects(...a: Args<'listCodeProjects'>) { return this.inner.listCodeProjects(...a); }
  async setCodeProjectLabel(...a: Args<'setCodeProjectLabel'>) { return this.inner.setCodeProjectLabel(...a); }
  async deleteCodeProject(...a: Args<'deleteCodeProject'>) { return this.inner.deleteCodeProject(...a); }
  async replaceCodeFindings(...a: Args<'replaceCodeFindings'>) { return this.inner.replaceCodeFindings(...a); }
  async listCodeFindings(...a: Args<'listCodeFindings'>) { return this.inner.listCodeFindings(...a); }
  async codeFindingsByIds(...a: Args<'codeFindingsByIds'>) { return this.inner.codeFindingsByIds(...a); }
  async codeFindingsSummary(...a: Args<'codeFindingsSummary'>) { return this.inner.codeFindingsSummary(...a); }
  async replaceCodeHotspots(...a: Args<'replaceCodeHotspots'>) { return this.inner.replaceCodeHotspots(...a); }
  async listCodeHotspots(...a: Args<'listCodeHotspots'>) { return this.inner.listCodeHotspots(...a); }
  async upsertCodeActions(...a: Args<'upsertCodeActions'>) { return this.inner.upsertCodeActions(...a); }
  async listCodeActions(...a: Args<'listCodeActions'>) { return this.inner.listCodeActions(...a); }
  async setCodeActionStatus(...a: Args<'setCodeActionStatus'>) { return this.inner.setCodeActionStatus(...a); }

  // ── lifecycle ──
  async close(...a: Args<'close'>) { return this.inner.close(...a); }
}
