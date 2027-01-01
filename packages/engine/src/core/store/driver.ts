/**
 * StorageDriver — the async storage contract the whole app talks to.
 *
 * Why this exists: `MemoryStore` is hard-wired to synchronous better-sqlite3.
 * To let `storage: sqlite | postgres` be a config flag (solo-local vs
 * team/cloud), every store call must be `await`-able so a Postgres driver
 * (node-postgres, inherently async) can satisfy the same interface.
 *
 * The interface is *derived* from `MemoryStore`'s public method types — each
 * method keeps its exact parameters and return type, just wrapped in a Promise.
 * That keeps this file DRY and impossible to drift from the SQLite source of
 * truth: change a signature on MemoryStore and this interface follows.
 *
 * Implementations:
 *   - SqliteStore (store/sqlite.ts) — wraps the existing MemoryStore. Default.
 *   - PgStore     (store/pg.ts)     — Postgres + pgvector. Team / cloud.
 */

import type { IngestBatch, IngestCounts, IngestMetaWriter, IngestSideWriters } from './ingest-batch.js';
import type { MemoryStore } from '../memory-store.js';
import type { RecommendationEvidence } from '../code/recommendations.js';
import type { MemoryMetadataRow, SourceType } from '../../types/memory.js';

/** Any method → the same method returning a Promise of its (awaited) result. */
type AsyncMethod<M> = M extends (...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;

// ── Collaborative tasks (Phase 3) ────────────────────────────────────────
/**
 * `rejected` is the human verdict: not a real problem, stop showing it. `done`
 * is the machine's: the work happened and can be checked. A person can reject a
 * card; a person cannot declare one done, because "done" here claims a code
 * change exists. `blocked` stays only so rows written before this still load —
 * nothing writes it.
 */
/**
 * `done` is EARNED — the API refuses it without the session that did the work.
 * `closed` is the honest alternative for a card that stopped being relevant:
 * its finding is no longer reported, or it duplicates another card. `rejected`
 * stays the human verdict "this is not a real problem".
 */
/**
 * What the closer offers as proof of the fix, scoped to the card's own project.
 * `commits` are the checkable half — a sha exists or it does not.
 */
export interface DoneEvidence {
  /**
   * THE CHANGE ITSELF, as a unified diff, recorded by whoever closed the card.
   *
   * This is the evidence. Everything else on this object describes it. The first
   * design required commits and re-derived the diff from the session's Edit/Write
   * records or a git scan — and both are blind to an agent that edits through a
   * shell or works in a repository the session never tool-touched, which is most
   * of them. The closer knows exactly what it changed; asking it is not only
   * simpler, it is the only source that is always right.
   */
  diff?: string;
  /** The commits carrying that change, if it was committed. */
  commits?: string[];
  files?: string[];
  /** Free text: what changed, in one line. */
  summary?: string;
}

export type TeamTaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done' | 'rejected' | 'closed';
export interface TeamTask {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TeamTaskStatus;
  assigneeSub: string | null;
  createdBy: string;
  blocks: string[];
  blockedBy: string[];
  linkedSessionId: string | null;
  /** The finding/code-action this card was auto-materialized from, or null. */
  linkedFindingId: string | null;
  /**
   * The finding's IDENTITY, which survives its id changing. Null on cards filed
   * before this existed, and on anything a person created.
   *
   * linkedFindingId is a hash over data that moves, so its absence from the open
   * set means either "fixed" or "renamed" and the close sweep could not tell
   * which. It guessed fixed, 93 times out of 97, while every finding was open.
   */
  linkedFindingIdentity: string | null;
  /** Why a `closed` card was closed. Required when closing; null otherwise. */
  closedReason: string | null;
  /** What proves a `done` card was done: commits, and the files they touched. */
  doneEvidence: DoneEvidence | null;
  due: number | null;
  createdAt: number;
  updatedAt: number;
}
/** The number of cards of one project with one status. `linked` says whether they come from a finding. */
export interface TeamTaskCount { projectId: string; status: TeamTaskStatus; linked: boolean; count: number; }
export interface TeamTaskComment { id: string; taskId: string; authorSub: string; body: string; createdAt: number; }

/**
 * Where a running AI session is, as far as the message hook last reported it.
 * 'working' is set by a prompt or a tool call, 'idle' by the end of a turn or
 * the start of a session, 'ended' by SessionEnd.
 */
export type LiveSessionState = 'working' | 'idle' | 'ended';

import type { MessageKind, SessionProcessKind } from '../session-messages.js';

/** The process a session runs in, as its hook last reported it. Two sessions of
 * one tool look the same without it: an opencode TUI and the headless
 * `opencode serve` behind it both report `opencode_…` ids from one process. */
export type LiveSessionKind = SessionProcessKind;

/**
 * A recipient address that names a folder rather than a session. A presence
 * row counts as a session only while its TUI is still polling, so the folder
 * of a TUI that was killed does not answer for hours.
 */
export const LIVE_SESSION_STALE_MS = 90_000;

export function isFolderAddress(address: string): boolean {
  return address.startsWith('/') || /^[A-Za-z]:[\\/]/.test(address);
}

/** `to` and `expect_cwd` compare by one spelling of a folder. */
export function normalizeFolder(folder: string): string {
  return folder.replace(/[\\/]+$/, '');
}

export interface LiveSession {
  sessionId: string;
  ownerSub: string;
  /** A name other sessions can send to in place of the id. */
  label: string | null;
  parentSession: string | null;
  cwd: string | null;
  /** What the session says it works on, in one line. */
  doing: string | null;
  state: LiveSessionState;
  lastEvent: string | null;
  startedAt: number;
  updatedAt: number;
  /** The last poll of the session's waiter hook, or null when it never polled. */
  lastSeen: number | null;
  /** Messages sent to this session that it has not received yet. */
  unread: number;
  /** The process the session runs in, or null before a hook reported it. */
  processKind: LiveSessionKind | null;
  /** The process id, so a local view can tell a running process from a stale row. */
  pid: number | null;
  /** The repository the folder belongs to (`owner/repo`), as the hook found it; null when unknown. */
  project: string | null;
  /** Where the session runs or ran, such as `zellij work`; null when it has no terminal. */
  pane: string | null;
  /** When a reboot or a crash stopped it; null while it runs and when the user ended it. */
  stoppedAt: number | null;
}
/** The part of the ended sessions that a page asks for. */
export interface EndedSessionsQuery { project?: string; tool?: string; sinceMs?: number; quiet?: boolean; limit: number; offset: number }
/** A write named a session id that another user's session already holds. */
export class SessionOwnedElsewhereError extends Error {
  constructor(readonly sessionId: string) { super(`session ${sessionId} belongs to another user`); }
}
export interface LiveSessionUpdate {
  sessionId: string;
  ownerSub: string;
  state?: LiveSessionState;
  lastEvent?: string;
  cwd?: string;
  /** Empty string clears the label. */
  label?: string;
  /** Empty string clears the parent. */
  parentSession?: string;
  /** Empty string clears it. */
  doing?: string;
  /**
   * The process kind. `tui` sticks: the TUI plugin reports the session it
   * shows, and the service plugin behind it reports `serve` for the same
   * session on its next event. Without the rule the two would overwrite each
   * other at every prompt.
   */
  processKind?: LiveSessionKind;
  /** The process id that runs the session. */
  pid?: number;
  /** The repository of the session's folder. Empty string clears it. */
  project?: string;
  pane?: string;
}
export interface SessionMessage {
  id: string;
  fromSession: string | null;
  toSession: string;
  body: string;
  replyTo: string | null;
  createdAt: number;
  /** When the recipient received it; null while it waits. */
  deliveredAt: number | null;
  /** What the message is. A row written before the column existed reads as `fyi`. */
  kind: MessageKind;
  /** The task or issue the message is about, such as `owner/repo#42`. */
  topic: string | null;
  /** The id of the first message of the conversation; a first message names itself. */
  threadId: string | null;
  /** When the recipient answered it with a reply; null while it is open. */
  answeredAt: number | null;
  /** The id of the reply that answered it. */
  answeredBy: string | null;
}
export interface SendSessionMessagesInput {
  fromSession: string | null;
  toSessions: string[];
  body: string;
  replyTo?: string | null;
  kind?: MessageKind;
  topic?: string | null;
}
export interface CreateTeamTaskInput {
  title: string;
  createdBy: string;
  projectId?: string;
  description?: string;
  assigneeSub?: string | null;
  due?: number | null;
  linkedSessionId?: string | null;
  linkedFindingId?: string | null;
  linkedFindingIdentity?: string | null;
}
export interface UpdateTeamTaskPatch {
  title?: string;
  description?: string;
  status?: TeamTaskStatus;
  assigneeSub?: string | null;
  due?: number | null;
  blocks?: string[];
  blockedBy?: string[];
  linkedSessionId?: string | null;
  linkedFindingId?: string | null;
  linkedFindingIdentity?: string | null;
  /** Why the card was closed. The API requires it when status becomes 'closed'. */
  closedReason?: string | null;
  /** Proof for a `done`. The API requires at least one commit with it. */
  doneEvidence?: DoneEvidence | null;
}

/**
 * Async mirror of MemoryStore's public surface. Listed explicitly (not a
 * mapped type over `keyof MemoryStore`) so private fields/methods don't leak
 * into the contract and break `implements` on the Postgres side.
 */
export interface RawSessionArchive { session_id: string; tool: string; mtime: number; size: number; gz: Buffer; project_id: string; project_path: string }

export interface TopicSessions {
  topic: string;
  sessionCount: number;
  samples: Array<{ id: string; project: string; text: string }>;
}

export interface CodeProjectSignals extends RecommendationEvidence {
  /** `map` holds the import cycles only: a recommendation reads no other part. */
  project: ReturnType<MemoryStore['listCodeProjects']>[number] & { map: { buckets: { cycles: string[][] } } };
  summary: ReturnType<MemoryStore['codeFindingsSummary']>;
  sessionIds: string[];
}

/** One page of an export. */
export interface ExportPage { parts: string[]; written: number; rows: number; more: boolean }
/** The length of one part of an export page. */
const EXPORT_PART_LENGTH = 1024 * 1024;
/** Cut a text of lines into parts of whole lines. */
export function linesInParts(text: string, length = EXPORT_PART_LENGTH): string[] {
  const parts: string[] = [];
  for (let from = 0; from < text.length;) {
    const end = text.indexOf('\n', from + length - 1);
    const to = end < 0 ? text.length : end + 1;
    parts.push(text.slice(from, to));
    from = to;
  }
  return parts;
}

/** The bytes that `exportPage` counts for the short columns of a row. */
export const ITEM_ROW_BYTES = 400;
/** The bytes of a row, as `exportPage` counts them. */
export const itemBytes = (row: MemoryMetadataRow): number =>
  ITEM_ROW_BYTES + Buffer.byteLength(row.extra_json) + Buffer.byteLength(row.content_preview);

/** A toolkit item in the matrix and in the counts. */
export interface ToolkitItemRow {
  id: string;
  source_type: string;
  /** The name that the tool uses, or the title of the item. */
  name: string;
  tool: string;
  /** The device that sent the item last, or '' for an item with none. */
  device: string;
  /** The item belongs to the system or to a bundle. */
  readonly: boolean;
  /** The item is one file that several tools read. */
  shared: boolean;
}

export interface StorageDriver {
  // ── metadata / items ──
  setItem: AsyncMethod<MemoryStore['setItem']>;
  setItems: AsyncMethod<MemoryStore['setItems']>;
  getItem: AsyncMethod<MemoryStore['getItem']>;
  /** The items of the ids in one query, by id. An id with no item is not in the map. */
  getItems(ids: readonly string[], sourceType: SourceType): Promise<Map<string, MemoryMetadataRow>>;
  /** The newest diary entries of one agent. `agent` is the slug of its name: lower case, `_` for other characters. */
  listDiaryEntries(agent: string, limit: number): Promise<MemoryMetadataRow[]>;
  needsUpdate: AsyncMethod<MemoryStore['needsUpdate']>;
  listItems: AsyncMethod<MemoryStore['listItems']>;
  /**
   * The rows of `listItems` from `offset` as JSON, one row on each line, up to about
   * `maxBytes` of text and at least one row. `parts` holds the lines of the project
   * (null: of all projects), `written` counts them, and `rows` counts the rows read.
   * `more` tells whether rows follow.
   */
  exportPage(sourceType: SourceType, projectId: string | null, offset: number, maxBytes: number): Promise<ExportPage>;
  /** The newest items of these toolkit types in one read, the newest first. */
  listToolkitItems(sourceTypes: readonly SourceType[], limit: number): Promise<ToolkitItemRow[]>;
  listItemsByProject: AsyncMethod<MemoryStore['listItemsByProject']>;
  listItemsByProjectId: AsyncMethod<MemoryStore['listItemsByProjectId']>;
  listAllProjectIdPaths: AsyncMethod<MemoryStore['listAllProjectIdPaths']>;
  listProjectsSummary: AsyncMethod<MemoryStore['listProjectsSummary']>;
  listAllSessionsForPrecompute: AsyncMethod<MemoryStore['listAllSessionsForPrecompute']>;
  listAllSessionProjectPaths: AsyncMethod<MemoryStore['listAllSessionProjectPaths']>;
  listSessionsModifiedSince: AsyncMethod<MemoryStore['listSessionsModifiedSince']>;
  listAllSessionPaths: AsyncMethod<MemoryStore['listAllSessionPaths']>;
  querySessionIndex: AsyncMethod<MemoryStore['querySessionIndex']>;
  getStats: AsyncMethod<MemoryStore['getStats']>;
  clearSourceType: AsyncMethod<MemoryStore['clearSourceType']>;
  deleteItem: AsyncMethod<MemoryStore['deleteItem']>;
  updateItemProjectPath: AsyncMethod<MemoryStore['updateItemProjectPath']>;

  /**
   * Per-(author, project) session-activity rollup for the team view (Phase 2).
   * RLS-scoped to what the current viewer may see (own + shared), so a member's
   * team activity naturally shows their own work plus teammates' work on
   * projects shared into the team — never a private project.
   */
  teamActivity(opts?: { projectId?: string; author?: string; sinceMs?: number; limit?: number }):
    Promise<Array<{ authorSub: string | null; projectId: string; sessions: number; lastMtime: number }>>;

  // ── Collaborative tasks (Phase 3). Team-visible within the tenant (RLS by
  //    tenant only — tasks ARE the collaboration surface, independent of the
  //    per-project content boundary). Cloud/Postgres only; the sqlite driver
  //    (single-user) throws on writes and returns empty on reads. ──
  createTeamTask(input: CreateTeamTaskInput): Promise<TeamTask>;
  /** Give cards that have no finding identity the identity of their finding. */
  setTeamTaskIdentities(items: ReadonlyArray<{ id: string; identity: string }>): Promise<void>;
  /**
   * The cards, the last changed first. `project` matches a part of the project id
   * without regard to case, and also the cards with no project. With `limit`, the
   * open cards come before the closed ones.
   */
  listTeamTasks(opts?: { projectId?: string; project?: string; assigneeSub?: string; status?: TeamTaskStatus; linkedSessionIds?: readonly string[]; limit?: number }): Promise<TeamTask[]>;
  /** The numbers of cards, counted by the database. */
  teamTaskCounts(): Promise<TeamTaskCount[]>;
  /** `comments` limits the answer to the newest ones. */
  getTeamTask(id: string, opts?: { comments?: number }): Promise<{ task: TeamTask; comments: TeamTaskComment[] } | null>;
  updateTeamTask(id: string, patch: UpdateTeamTaskPatch): Promise<TeamTask | null>;
  addTeamTaskComment(taskId: string, authorSub: string, body: string): Promise<TeamTaskComment | null>;
  /** Cards materialized from findings — the auto-task dedup + auto-close set.
   *  Empty `ids` returns every finding-linked card (for the close sweep). */
  teamTasksByFindingIds(ids?: string[]): Promise<TeamTask[]>;

  // ── Messages between running sessions. Every call is scoped to one owner
  //    (the user sub behind the token), so a session only reaches the
  //    sessions of the same person. Cloud/Postgres only, like the board. ──
  upsertLiveSession(update: LiveSessionUpdate): Promise<LiveSession>;
  /** End the sessions that a reboot or a crash stopped, and mark them. The next update of a session clears its mark. Returns how many changed. */
  stopLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<number>;
  /** Clear that mark for the sessions that run again. Returns how many had it. */
  reopenLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<number>;
  getLiveSession(ownerSub: string, sessionId: string): Promise<LiveSession | null>;
  /** The sessions of the ids in one query, by id. An id with no session is not in the map. */
  getLiveSessions(ownerSub: string, sessionIds: readonly string[]): Promise<Map<string, LiveSession>>;
  /**
   * Newest first. `parentSession` limits the list to that session's children.
   * `stoppedSince` gives only the sessions that a reboot or a crash stopped
   * after that time and that did not start again.
   */
  listLiveSessions(ownerSub: string, opts?: { parentSession?: string; includeEnded?: boolean; stoppedSince?: number; limit?: number }): Promise<LiveSession[]>;
  /**
   * The ended sessions that have a stored conversation, newest first. `project` is
   * the repository name or the project id of the sessions. Without `quiet`, a
   * session with one prompt and no changed file is left out: most are automated runs.
   */
  listEndedSessions(ownerSub: string, opts: EndedSessionsQuery): Promise<{ sessions: LiveSession[]; hasMore: boolean }>;
  /** The sessions an address names: an exact session id, else every non-ended session with that label. */
  resolveLiveSessions(ownerSub: string, address: string): Promise<LiveSession[]>;
  /** The id of a running session, other than `exceptSession`, that has this label. */
  liveSessionLabelHolder(ownerSub: string, label: string, exceptSession: string): Promise<string | null>;
  /**
   * Store one message for each recipient. A message with `replyTo` joins the
   * thread of the message it answers, and marks that message answered when the
   * sender is its recipient.
   */
  sendSessionMessages(ownerSub: string, input: SendSessionMessagesInput): Promise<SessionMessage[]>;
  /** The `ask` and `blocked` messages that nobody answered yet, newest first. */
  listOpenAsks(ownerSub: string, opts?: { sinceMs?: number; limit?: number }): Promise<SessionMessage[]>;
  /** The messages of one thread, oldest first. */
  listThread(ownerSub: string, threadId: string, limit?: number): Promise<SessionMessage[]>;
  /**
   * Lease the waiting messages for a session and return them oldest first.
   * A leased message is offered to nobody else until the lease ends. If it is
   * not acknowledged by then, it is offered again.
   */
  takeSessionMessages(ownerSub: string, sessionId: string, limit?: number, leaseMs?: number): Promise<SessionMessage[]>;
  /** Record a waiter poll. Returns the session's state, or null when it is not this owner's. */
  touchLiveSession(ownerSub: string, sessionId: string): Promise<LiveSession['state'] | null>;
  /** Mark leased messages received. Returns how many it marked. */
  ackSessionMessages(ownerSub: string, sessionId: string, ids: string[]): Promise<number>;
  /** Messages sent to or from a session, newest first. */
  listSessionMessages(ownerSub: string, sessionId: string, limit?: number): Promise<SessionMessage[]>;

  // ── links ──
  addLink: AsyncMethod<MemoryStore['addLink']>;
  addLinks: AsyncMethod<MemoryStore['addLinks']>;
  getLinksFrom: AsyncMethod<MemoryStore['getLinksFrom']>;
  getLinksTo: AsyncMethod<MemoryStore['getLinksTo']>;
  getAllLinks: AsyncMethod<MemoryStore['getAllLinks']>;
  getLinkCount: AsyncMethod<MemoryStore['getLinkCount']>;

  // ── content cache ──
  getCachedContent: AsyncMethod<MemoryStore['getCachedContent']>;
  getCachedContentStale: AsyncMethod<MemoryStore['getCachedContentStale']>;
  setCachedContent: AsyncMethod<MemoryStore['setCachedContent']>;
  // ── Batch ingest ────────────────────────────────────────────────────────
  //
  // Three reads that answer for a whole batch, and ONE write that takes it.
  //
  // THE DRIVERS DIFFER HERE, deliberately. The Postgres driver runs the batch
  // as set-based statements in a single transaction, because its cost is
  // network round trips. The SQLite driver loops row by row: it is the unit-test
  // driver, its store is a local file, and a loop there costs microseconds. Any
  // caller measuring statement counts must run against Postgres — the SQLite
  // numbers mean nothing. See docs/SYNC-BATCH-WRITES.md.

  /** What the raw archive already holds for these sessions, in one query. */
  rawSessionMetaMany(sessionIds: string[]): Promise<Map<string, { size: number; mtime: number; project_id: string }>>;
  /** Prior cached content for a whole batch, in one query. */
  getCachedContentStaleMany(sourceType: string, ids: string[]): Promise<Map<string, { content: string; mtime: number }>>;
  /** The tail-append chunk cursor for a whole batch, in one query. */
  maxSyncChunkIndexMany(itemIds: string[]): Promise<Map<string, number>>;
  /**
   * Where each session's appended tail ends (issue #27): the sequence number, the
   * byte offset and the last line of its newest segment. It never reads the stored
   * envelope. A session with no segment has no entry.
   */
  getSessionTailStates(sessionIds: string[]): Promise<Map<string, import('./session-tails.js').TailState>>;
  /**
   * Give sessions that have no tail state one, read from the end of the stored
   * envelope's text without parsing it. One session at a time. A session whose
   * envelope does not end like an envelope gets no entry.
   */
  seedSessionTailStates(sessionIds: string[], version?: number): Promise<Map<string, import('./session-tails.js').TailState>>;
  /**
   * One page of a session's messages from its base and segments, without building
   * the merged envelope. `limit` 0 returns every message; `minMtime` keeps out a
   * row older than that. Null when there is no envelope.
   */
  getSessionPage(id: string, opts: { offset: number; limit: number; minMtime?: number }): Promise<import('./session-tails.js').EnvelopePage | null>;
  /**
   * Give the messages of a session to `visit` in their order, one stored part at
   * a time, so the caller never holds the whole session. False when there is no
   * envelope that can be read. A segment that cannot be read ends the visit.
   */
  visitSessionMessages(id: string, visit: (messages: unknown[]) => void): Promise<boolean>;
  /** The body of one segment, or null when it does not exist or cannot be read. */
  getSessionTailBody(sessionId: string, seq: number): Promise<import('./session-tails.js').TailBody | null>;
  /** Sessions with no stored conversation, or with an archive row that holds no archive: a collector sends them again. */
  listSessionsToSendAgain(): Promise<string[]>;
  /** Sessions whose segments passed a limit and have been idle, largest first. */
  sessionsNeedingCompaction(opts?: { limit?: number; maxSegments?: number; maxBytes?: number; idleMs?: number }): Promise<string[]>;
  /**
   * Merge a session's base and segments into a new base, drop the segments and
   * leave the marker. One session at a time. Null when there was nothing to merge.
   */
  compactSessionTails(sessionId: string, version?: number): Promise<{ segments: number; messages: number } | null>;
  /** The stored size in bytes of each session's base row, without reading its body. */
  sessionContentBytesMany(ids: string[]): Promise<Map<string, number>>;
  /**
   * The message count of each session: its base row and its segments. It reads
   * the stored counts, and a body only when a row has no count; a body above
   * INGEST_PARSE_MAX_BYTES is counted by a scan of its text, with no parse.
   */
  sessionMessageCounts(ids: string[]): Promise<Map<string, number>>;
  /** Drop the staged rebuild of these sessions (the rows of `<session>~r`), or the rows of `staged(id)`. */
  dropSessionRebuild(sessionIds: string[], staged?: (sessionId: string) => string): Promise<void>;
  /**
   * Replace a session with its staged rebuild when the rebuild holds at least as
   * many messages: the head becomes the base and the rebuild segments become the
   * segments of the session, by row moves. Otherwise the rebuild is dropped.
   */
  promoteSessionRebuild(sessionId: string, mtime: number, staged?: (sessionId: string) => string): Promise<{ promoted: boolean; storedCount: number; rebuiltCount: number } | null>;
  /**
   * The bodies of a session's segments in order, null for one that has no body. The
   * store reads VISIT_SEGMENTS of them at a time, with the calls to object storage of a group in parallel.
   */
  sessionTailBodies(sessionId: string): AsyncIterable<string | null>;
  /** The bodies of a session's base and segments in order, each one as pieces of text, so a body of any size is read with a fixed memory. */
  sessionBodyPieces(sessionId: string): AsyncIterable<AsyncIterable<string>>;
  /** Write tail segments, outside an ingest batch. */
  appendSessionTails(rows: Array<{ sessionId: string; seq: number; mtime: number; tail: import('./session-tails.js').TailBody }>): Promise<void>;
  /**
   * The raw archives of many sessions, in the order of the ids. Postgres sends
   * them in batches of about 8 MB. A session with no archive is left out.
   */
  rawSessions(sessionIds: readonly string[]): AsyncIterable<RawSessionArchive>;
  /**
   * The ids of the newest sessions, of one project or of all. `limit` bounds one
   * read, so a caller that needs every session reads until a page is not full.
   */
  sessionIds(opts: { projectId?: string; limit: number }): Promise<string[]>;
  /** Lift the tombstones of these sessions, and give the ids that had one. */
  removeTombstonesMany(sessionIds: readonly string[]): Promise<string[]>;
  /** Set the status of many code actions in one statement, and give the ids that exist. */
  setCodeActionStatuses(items: ReadonlyArray<{ id: string; status: Parameters<MemoryStore['setCodeActionStatus']>[1]; queued: boolean }>): Promise<Set<string>>;
  /** Which of these items have a search chunk, in one query. */
  itemsWithChunks(sourceType: string, itemIds: readonly string[]): Promise<Set<string>>;
  /** Which of these ids already have a metadata row — one query for a batch. */
  existingItemIds(sourceType: string, ids: string[]): Promise<Set<string>>;
  /** Who owns this item — for repair paths that must write as its author. */
  itemAuthor(id: string, sourceType: string): Promise<{ sub: string | null; device: string | null } | null>;
  /** Item counts by (source_type, tool), aggregated by the database. */
  sourceToolCounts(): Promise<Record<string, Record<string, number>>>;
  /** Sessions per project path, aggregated by the database not by the caller. */
  sessionProjectCounts(): Promise<{ projects: Record<string, number>; total: number }>;
  /** How many archives this tenant holds, without listing them. */
  countRawSessions(): Promise<number>;
  /** Sorted root paths of the projects that have an action nobody has dismissed. */
  openCodeActionRoots(): Promise<string[]>;
  /** Purge a whole set of sessions in a fixed number of statements. */
  purgeSessionsMany(sessionIds: string[]): Promise<void>;
  /** Tombstone a whole set of sessions in one statement. */
  addTombstonesMany(sessionIds: string[]): Promise<void>;
  /** Which of these sessions are tombstoned — bounded by the batch, not by
   *  how many the tenant has ever deleted. */
  tombstonedAmong(sessionIds: string[]): Promise<Set<string>>;
  /** The same question, answered with the time of each tombstone in ms. */
  tombstonedAmongAt(sessionIds: string[]): Promise<Map<string, number>>;
  /** Tombstoned sessions that still have a row in any session table. A delete
   *  leaves none, so each id here is a purge that did not complete. */
  tombstonedWithRemains(limit: number): Promise<string[]>;
  /** Replace one device's toolkit inventory; delete item rows no device has. */
  reconcileToolkitInventory(device: string, entries: Array<{ sourceType: string; ids: string[] }>): Promise<{ removed: number }>;
  /**
   * Run everything `fn` does on ONE transaction.
   *
   * On Postgres the tenant GUC that RLS reads is transaction-local, so a store
   * call outside a transaction has to open one for itself: the ingest route
   * measured 6 transactions and 40 round trips for a push, 25 of them BEGIN,
   * COMMIT and set_config, and 6 PgBouncer checkouts from a pool of 20.
   * Reentrant: a nested call joins the transaction already open.
   *
   * After the commit, bodies go to object storage and objects that no row names are
   * deleted. `afterCommit: 'background'` returns before that work ends (after-commit.ts).
   */
  withTransaction<T>(fn: () => Promise<T>, opts?: { afterCommit?: 'wait' | 'background' }): Promise<T>;
  /** Move the bodies and archives that an ingest left in their rows to object storage. */
  moveBodiesToObjects(opts?: { limit?: number }): Promise<{ moved: number; failed: number }>;
  /**
   * One ingest request's writes, in order, in one transaction.
   *
   * `meta` and `side` are used only by the SQLite driver, whose metadata cache,
   * outcome cache and knowledge graph are separate FILES it cannot reach.
   * Postgres keeps all of them in the same database and writes them inside its
   * own transaction, so it ignores both arguments. Omitting them on SQLite
   * silently skips those tables.
   */
  writeIngestBatch(batch: IngestBatch, meta?: IngestMetaWriter, side?: IngestSideWriters): Promise<IngestCounts>;

  // ── secret findings (security dashboard) ──
  secretFindingsSummary: AsyncMethod<MemoryStore['secretFindingsSummary']>;
  secretFindingsBySession: AsyncMethod<MemoryStore['secretFindingsBySession']>;
  secretFindingsByProject: AsyncMethod<MemoryStore['secretFindingsByProject']>;
  /** Sessions + newest activity per device (fleet health). Optional: only the
   *  pg driver implements it; the sqlite test driver has no fleet. */
  sessionCountsByDevice?: () => Promise<Array<{ device: string | null; sessions: number; lastIndexedAt: number }>>;
  secretFindingsTrend: AsyncMethod<MemoryStore['secretFindingsTrend']>;
  secretFindingsByRule: AsyncMethod<MemoryStore['secretFindingsByRule']>;
  secretPreviewTotals: AsyncMethod<MemoryStore['secretPreviewTotals']>;
  secretProjects: AsyncMethod<MemoryStore['secretProjects']>;
  secretFindingsByDistinctSecret: AsyncMethod<MemoryStore['secretFindingsByDistinctSecret']>;
  secretCrossSessionCount: AsyncMethod<MemoryStore['secretCrossSessionCount']>;
  secretFindingsForSession: AsyncMethod<MemoryStore['secretFindingsForSession']>;

  // ── secret findings writer (scanner) ──
  ensureSecretFindingsTable: AsyncMethod<MemoryStore['ensureSecretFindingsTable']>;
  replaceSecretFindings: AsyncMethod<MemoryStore['replaceSecretFindings']>;
  addSecretFindings: AsyncMethod<MemoryStore['addSecretFindings']>;

  // ── secret rules + dismissals ──
  ensureSecretRulesTable: AsyncMethod<MemoryStore['ensureSecretRulesTable']>;
  listSecretRules: AsyncMethod<MemoryStore['listSecretRules']>;
  upsertSecretRule: AsyncMethod<MemoryStore['upsertSecretRule']>;
  deleteSecretRule: AsyncMethod<MemoryStore['deleteSecretRule']>;
  ensureSecretDismissalsTable: AsyncMethod<MemoryStore['ensureSecretDismissalsTable']>;
  setSecretDismissal: AsyncMethod<MemoryStore['setSecretDismissal']>;
  clearSecretDismissal: AsyncMethod<MemoryStore['clearSecretDismissal']>;
  getSecretDismissals: AsyncMethod<MemoryStore['getSecretDismissals']>;

  // ── FTS5 full-text search ──
  addChunksFTS: AsyncMethod<MemoryStore['addChunksFTS']>;
  appendChunksFTS: AsyncMethod<MemoryStore['appendChunksFTS']>;
  maxSyncChunkIndex: AsyncMethod<MemoryStore['maxSyncChunkIndex']>;
  touchSessionMtime: AsyncMethod<MemoryStore['touchSessionMtime']>;
  listChunksByItem: AsyncMethod<MemoryStore['listChunksByItem']>;
  /**
   * The subagent chunks of these sessions whose text contains `needle`, without
   * regard to case, in the order of the ids and at most `limit`.
   */
  subagentChunks(sessionIds: readonly string[], needle: string, opts: { kind?: string; limit: number }): Promise<Array<{ session_id: string; chunk_id: string; text: string; chunk_type: string }>>;
  pruneEmptySessions: AsyncMethod<MemoryStore['pruneEmptySessions']>;
  deleteItemFTS: AsyncMethod<MemoryStore['deleteItemFTS']>;
  rebuildFTS: AsyncMethod<MemoryStore['rebuildFTS']>;
  clearFTS: AsyncMethod<MemoryStore['clearFTS']>;
  searchFTS: AsyncMethod<MemoryStore['searchFTS']>;
  /**
   * For each keyword, how many sessions match it and the newest of its matches,
   * at most one for each session. One query for all the keywords.
   */
  topicSessions(keywords: readonly string[], samples: number): Promise<TopicSessions[]>;
  topImportantChunks: AsyncMethod<MemoryStore['topImportantChunks']>;
  countItemChunks: AsyncMethod<MemoryStore['countItemChunks']>;
  getFTSCount: AsyncMethod<MemoryStore['getFTSCount']>;
  countDistinctItemsMatching: AsyncMethod<MemoryStore['countDistinctItemsMatching']>;
  approxStoredBytes: AsyncMethod<MemoryStore['approxStoredBytes']>;

  // ── tombstones / purge ──
  addTombstone: AsyncMethod<MemoryStore['addTombstone']>;
  /** Each session with its time, newest first. */
  listSessionTimes(): Promise<Array<{ id: string; mtime: number }>>;
  listTombstones: AsyncMethod<MemoryStore['listTombstones']>;
  removeTombstone: AsyncMethod<MemoryStore['removeTombstone']>;
  purgeSession: AsyncMethod<MemoryStore['purgeSession']>;

  // ── raw session archive ──
  /**
   * `known` is the prefetched archive row for this session, from
   * rawSessionMetaMany. `undefined` means the driver reads it itself;
   * `null` means the caller read it and there is none.
   */
  putRawSession(
    ...a: [...Parameters<MemoryStore['putRawSession']>, known?: { size: number; mtime: number; project_id: string } | null]
  ): Promise<ReturnType<MemoryStore['putRawSession']>>;
  /** Present only on a driver backed by object storage (Postgres). */
  putRawSessionObject?(sessionId: string, tool: string, mtime: number, objectKey: string, uncompressedSize: number, projectId?: string, projectPath?: string, known?: { size: number; mtime: number; project_id: string } | null): Promise<'stored' | 'shrink-protected' | 'unchanged'>;
  /** Delete the archive rows of these sessions that hold no bytes and no object key. Present only on Postgres. */
  dropEmptyArchiveRows?(sessionIds: string[]): Promise<void>;
  replaceRawSession: AsyncMethod<MemoryStore['replaceRawSession']>;
  getRawSession: AsyncMethod<MemoryStore['getRawSession']>;
  /** The row of an archive without its bytes. */
  rawSessionRow(sessionId: string): Promise<{ tool: string; mtime: number; size: number; project_id: string; project_path: string } | null>;
  /** The row of an archive, and `open`, which gives its gzipped bytes from their start at each call and makes no query. */
  rawSessionSource(sessionId: string): Promise<{ tool: string; mtime: number; size: number; captured_at: number; project_id: string; project_path: string; open: () => Promise<AsyncIterable<Uint8Array>> } | null>;
  /** The gzipped bytes of an archive as they arrive, or null when there is none. */
  rawSessionBytes(sessionId: string): Promise<AsyncIterable<Uint8Array> | null>;
  /** replaceRawSession for a copy that is written while it is made. `size` is read after the last byte. */
  replaceRawSessionStream(sessionId: string, read: { size: number; mtime: number }, bytes: AsyncIterable<Uint8Array>, size: () => number): Promise<boolean>;
  rawSessionsToCheck: AsyncMethod<MemoryStore['rawSessionsToCheck']>;
  markRawSessionChecked: AsyncMethod<MemoryStore['markRawSessionChecked']>;
  sessionsToScan: AsyncMethod<MemoryStore['sessionsToScan']>;
  markSessionsScanned: AsyncMethod<MemoryStore['markSessionsScanned']>;
  listRawSessionVersions: AsyncMethod<MemoryStore['listRawSessionVersions']>;
  listEnvelopesMissingRawArchive: AsyncMethod<MemoryStore['listEnvelopesMissingRawArchive']>;

  // ── KV store ──
  kvSet: AsyncMethod<MemoryStore['kvSet']>;
  kvGet: AsyncMethod<MemoryStore['kvGet']>;
  kvDelete: AsyncMethod<MemoryStore['kvDelete']>;
  kvList: AsyncMethod<MemoryStore['kvList']>;
  kvSetMany: AsyncMethod<MemoryStore['kvSetMany']>;
  /**
   * The values of the keys that exist, by key. On Postgres the rows stay locked until the
   * transaction ends, so a second caller waits and reads what the first one wrote.
   */
  kvLockMany: AsyncMethod<MemoryStore['kvLockMany']>;
  kvDeleteMany: AsyncMethod<MemoryStore['kvDeleteMany']>;
  /** The keys of a scope that nothing wrote since `before`, oldest first. */
  kvKeysBefore: AsyncMethod<MemoryStore['kvKeysBefore']>;

  // ── cross-tool sync intents (Model B queue) ──
  enqueueSyncIntent: AsyncMethod<MemoryStore['enqueueSyncIntent']>;
  listPendingSyncIntents: AsyncMethod<MemoryStore['listPendingSyncIntents']>;
  listAllPendingSyncIntents: AsyncMethod<MemoryStore['listAllPendingSyncIntents']>;
  ackSyncIntent: AsyncMethod<MemoryStore['ackSyncIntent']>;
  expireStaleSyncIntents: AsyncMethod<MemoryStore['expireStaleSyncIntents']>;
  listSyncIntents: AsyncMethod<MemoryStore['listSyncIntents']>;

  // ── code intelligence (codeindex merge) ──
  upsertCodeProject: AsyncMethod<MemoryStore['upsertCodeProject']>;
  getCodeProject: AsyncMethod<MemoryStore['getCodeProject']>;
  /**
   * What the recommendations of every indexed project are built from: the stored evidence
   * and the 200 newest session ids of each project. A project whose evidence is not stored
   * yet is not in the answer: `fillCodeEvidence` stores it.
   */
  codeProjectSignals(): Promise<CodeProjectSignals[]>;
  /** The ids of the projects that have no stored evidence. */
  codeProjectsWithoutEvidence: AsyncMethod<MemoryStore['codeProjectsWithoutEvidence']>;
  /** Store the evidence of a project that has none, from its rows. False when it has it already. */
  fillCodeEvidence: AsyncMethod<MemoryStore['fillCodeEvidence']>;
  listCodeProjects: AsyncMethod<MemoryStore['listCodeProjects']>;
  setCodeProjectLabel: AsyncMethod<MemoryStore['setCodeProjectLabel']>;
  deleteCodeProject: AsyncMethod<MemoryStore['deleteCodeProject']>;
  replaceCodeFindings: AsyncMethod<MemoryStore['replaceCodeFindings']>;
  listCodeFindings: AsyncMethod<MemoryStore['listCodeFindings']>;
  /** Findings by exact id. Needed because listCodeFindings is CAPPED, and a
   *  capped list cannot answer "does this card's finding still exist" — beyond
   *  the cap every finding looks deleted. */
  codeFindingsByIds: AsyncMethod<MemoryStore['codeFindingsByIds']>;
  codeFindingsSummary: AsyncMethod<MemoryStore['codeFindingsSummary']>;
  replaceCodeHotspots: AsyncMethod<MemoryStore['replaceCodeHotspots']>;
  listCodeHotspots: AsyncMethod<MemoryStore['listCodeHotspots']>;
  upsertCodeActions: AsyncMethod<MemoryStore['upsertCodeActions']>;
  listCodeActions: AsyncMethod<MemoryStore['listCodeActions']>;
  setCodeActionStatus: AsyncMethod<MemoryStore['setCodeActionStatus']>;

  // ── lifecycle ──
  close: AsyncMethod<MemoryStore['close']>;
}

export type StorageBackend = 'sqlite' | 'postgres';
