/**
 * /api/live-sessions — running AI sessions and the messages between them.
 *
 * The message hook reports every prompt, tool call and turn end of a Claude
 * Code session here, and receives the messages that wait for that session in
 * the same round trip. The MCP tools send messages, name a session, link a
 * child to its parent, and read the state of the children.
 *
 * Every row carries the user behind the token (`owner_sub`), and every query
 * filters on it, so a session reaches only the sessions of the same person.
 *
 *   POST /api/live-sessions/event     {sessionId, event, cwd?, project?, take?, label?, parent?, doing?} → {session, messages}
 *   POST /api/live-sessions/wait      {sessionId, timeoutSecs?}        → {ended, messages}
 *   POST /api/live-sessions/register  {sessionId, label?, parent?, doing?} → {session}
 *   POST /api/live-sessions/stopped   {sessionIds}                    → {stopped}  (the watch daemon reports them after a reboot)
 *   GET  /api/live-sessions?parent=&includeEnded=&limit=              → {sessions}
 *   GET  /api/live-sessions?stopped=true                              → {sessions}  (a reboot stopped them, and nobody opened them again)
 *   GET  /api/live-sessions/ended?project=&tool=&quiet=&limit=&offset= → {sessions, hasMore}  (each with `history`: title, summary, outcome)
 *   GET  /api/live-sessions/:address?messages=                        → {session, messages}
 *   POST /api/live-sessions/messages  {from?, to, body, replyTo?, kind?, topic?} → {messages}
 *   GET  /api/live-sessions/asks                                      → {asks}  (open ask and blocked messages)
 *   GET  /api/live-sessions/thread/:threadId                          → {messages}  (one conversation, oldest first)
 *   POST /api/live-sessions/inbox     {sessionId, limit?}              → {messages}
 *   POST /api/live-sessions/ack       {sessionId, ids}                 → {acked}
 *
 * `/event` with take, and `/inbox`, lease the messages they return for 60
 * seconds. The caller acknowledges them with `/ack` once it has shown them; an
 * unacknowledged message is offered again when its lease ends.
 *
 * `to` is a session id, a unique leading part of one, a label, an absolute
 * folder, or one of the words `parent`, `children` and `group`, which are read
 * relative to `from`. The group is the parent and all its running children.
 *
 * A session reports its `project` (the repository of its folder). A session that
 * starts without a name gets `<repository>-<start of id>`. Each message that
 * comes back carries `from` (label, project, folder of the sender) and
 * `toProject`. A send by name or by the start of an id to a session of another
 * project is a 409; the full id and a folder may cross projects.
 *
 * A folder names the running session in it: zero is a 404, more than one is a
 * 409 that lists them. A message to a folder must also pass `expectCwd` when
 * the sender knows it, so a recipient that moved to another folder is refused
 * instead of addressed by name.
 *
 * Every session row in a list or detail response carries `cards`: the board
 * cards in progress that name the session as the one doing the work.
 */
import express from 'express';
import { createStore } from '../imports.js';
import { actor } from '../util/actor.js';
import { searchWindow, windowMeta } from '../util/billing.js';
import { hydrateSessions, indexEntryOf } from '../services/sessions.js';
import {
  SessionOwnedElsewhereError, isFolderAddress, normalizeFolder,
  type LiveSession, type LiveSessionKind, type LiveSessionState, type LiveSessionUpdate, type SessionMessage, type StorageDriver,
} from '@chat-recall/engine/core/store/driver.js';
import {
  isPresenceSession, isSessionProcessKind, isMessageKind, MESSAGE_KINDS, type MessageKind, type MessageOrigin,
} from '@chat-recall/engine/core/session-messages.js';

const router = express.Router();

/** Claude session ids are UUIDs; other tools prefix theirs (`codex_…`). */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const LABEL = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BODY = 16_000;
const MAX_DOING = 280;

/** The state each hook event leaves a session in. */
const EVENT_STATE: Record<string, LiveSessionState> = {
  SessionStart: 'idle',
  UserPromptSubmit: 'working',
  Stop: 'idle',
  SessionEnd: 'ended',
};

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

function sessionIdOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !SESSION_ID.test(v)) {
    throw new HttpError(400, `${field} must be a session id (letters, digits, '.', '_', ':' or '-', at most 128)`);
  }
  return v;
}

/** A process kind, or undefined when the caller did not name one. */
function kindOf(v: unknown): LiveSessionKind | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (!isSessionProcessKind(v)) {
    throw new HttpError(400, 'kind must be one of tui, serve, run, claude-bg, claude');
  }
  return v;
}

/** A process id, or undefined. */
function pidOf(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new HttpError(400, 'pid must be a process id');
  return v;
}

/** A repository name as the hook reports it: `owner/repo`, or a folder name. */
const PROJECT = /^[A-Za-z0-9._/@:+-]{1,200}$/;

/** A project, or undefined when the caller did not name one. */
function projectOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !PROJECT.test(v)) {
    throw new HttpError(400, 'project must be a repository name such as owner/repo (at most 200 characters)');
  }
  return v;
}

/** Where a session runs, or undefined when the caller did not say. */
function paneOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 200) throw new HttpError(400, 'pane must be a line of at most 200 characters');
  return v;
}

/** `chat-recall revive` keeps a stopped session for this time (RECORD_TTL_MS of the CLI). */
const STOPPED_FOR_MS = 14 * 24 * 3600_000;

/** What a message is about: `owner/repo#42`, or a task name. */
const TOPIC = /^[A-Za-z0-9._/@:#+-]{1,200}$/;

/** A topic, or undefined when the caller did not name one. */
function topicOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !TOPIC.test(v)) {
    throw new HttpError(400, 'topic must name the task or issue the message is about, such as owner/repo#42 (at most 200 characters)');
  }
  return v;
}

/** A message kind, or undefined when the caller did not name one. */
function messageKindOf(v: unknown): MessageKind | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (!isMessageKind(v)) throw new HttpError(400, `kind must be one of ${MESSAGE_KINDS.join(', ')}`);
  return v;
}

/** An open `ask` or `blocked`, with the session on the other end named. */
type AskRef = { id: string; session: string; label: string | null; kind: MessageKind; topic: string | null; createdAt: number };

/**
 * Each session with the questions it waits for and the questions it owes an
 * answer to, so a list answers "who waits for whom" without reading messages.
 */
async function withAsks<T extends LiveSession>(
  store: StorageDriver, owner: string, sessions: readonly T[],
): Promise<Array<T & { waitingFor: AskRef[]; owes: AskRef[] }>> {
  const shown = new Set(sessions.map((s) => s.sessionId));
  const open = (await store.listOpenAsks(owner)).filter((m) => shown.has(m.toSession) || (m.fromSession !== null && shown.has(m.fromSession)));
  const named = await store.getLiveSessions(owner, open.flatMap((m) => [m.toSession, ...(m.fromSession ? [m.fromSession] : [])]));
  const ref = (m: SessionMessage, other: string): AskRef => ({
    id: m.id, session: other, label: named.get(other)?.label ?? null, kind: m.kind, topic: m.topic, createdAt: m.createdAt,
  });
  const asks = new Map(sessions.map((s) => [s.sessionId, { waitingFor: [] as AskRef[], owes: [] as AskRef[] }]));
  for (const m of open) {
    if (!m.fromSession) continue;
    asks.get(m.fromSession)?.waitingFor.push(ref(m, m.toSession));
    asks.get(m.toSession)?.owes.push(ref(m, m.fromSession));
  }
  return sessions.map((s) => ({ ...s, ...asks.get(s.sessionId)! }));
}

/**
 * The name a session gets when it has none: the repository (or the folder) and
 * the start of its id, so the name is unique because the id is.
 */
export function defaultLabel(project: string | undefined, cwd: string | undefined, sessionId: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const folder = cwd?.split(/[\\/]/).filter(Boolean).pop();
  const base = clean((project?.split('/').pop() ?? folder ?? '')).slice(0, 40) || 'session';
  const id = clean(sessionId.replace(/^[a-z]+_/, '')).slice(0, 8);
  return `${base}-${id}`;
}

/**
 * Each message with where its sender works and which project the recipient is
 * in, so the session that reads it can tell a message from its own work from
 * one from another project.
 */
async function withOrigin(
  store: StorageDriver, owner: string, messages: readonly SessionMessage[], recipient: string, toProject?: string | null,
): Promise<Array<SessionMessage & { from: MessageOrigin | null; toProject: string | null }>> {
  if (!messages.length) return [];
  const senders = messages.map((m) => m.fromSession).filter((f): f is string => !!f);
  const known = await store.getLiveSessions(owner, toProject === undefined ? [...senders, recipient] : senders);
  const to = toProject !== undefined ? toProject : known.get(recipient)?.project ?? null;
  const originOf = (id: string): MessageOrigin | null => {
    const s = known.get(id);
    return s ? { label: s.label, project: s.project, cwd: s.cwd } : null;
  };
  return messages.map((m) => ({ ...m, from: m.fromSession ? originOf(m.fromSession) : null, toProject: to }));
}

/** A session, as an error message names it, with what tells the reader which one it is. */
function describeSession(s: LiveSession): string {
  const parts = [s.sessionId];
  if (s.label) parts.push(`"${s.label}"`);
  if (isPresenceSession(s.sessionId)) parts.push('no session yet');
  else if (s.processKind) parts.push(s.processKind);
  if (s.cwd) parts.push(`in ${s.cwd}`);
  return parts.join(' ');
}

/** One session for an address, or a 404 / 409 that says why there is none. */
async function resolveOne(store: StorageDriver, owner: string, address: string): Promise<LiveSession> {
  const found = await store.resolveLiveSessions(owner, address);
  if (found.length === 1) return found[0];
  if (found.length === 0) {
    throw new HttpError(404, isFolderAddress(address)
      ? `No running session is in the folder "${normalizeFolder(address)}". A session appears there after its first `
        + 'prompt, an opencode TUI registers itself as soon as it opens, and a session can also call recall_session_register.'
      : `No session matches "${address}". A session appears after its first prompt with the message hook installed, `
        + 'or after it calls recall_session_register.');
  }
  const list = found.map(describeSession).join(', ');
  throw new HttpError(409, `"${address}" matches ${found.length} sessions: ${list}. Use a session id.`, {
    candidates: found.map((s) => ({
      sessionId: s.sessionId, label: s.label, cwd: s.cwd, state: s.state,
      processKind: s.processKind, lastSeen: s.lastSeen,
    })),
  });
}

/** How often a waiting long-poll checks for a message. */
const WAIT_STEP_MS = 1000;

/** The senders' names, so a hook can show "worker-a" in place of an id. */
async function senderLabels(store: StorageDriver, owner: string, messages: readonly SessionMessage[]): Promise<Record<string, string>> {
  const labels: Record<string, string> = {};
  const senders = messages.map((m) => m.fromSession).filter((f): f is string => !!f);
  for (const [id, session] of await store.getLiveSessions(owner, senders)) if (session.label) labels[id] = session.label;
  return labels;
}

type Card = { id: string; title: string; status: string };

/**
 * The board cards in progress for each session, keyed by session id.
 *
 * Cards are tenant-wide, so only the ids of this owner's sessions are looked
 * up: a teammate's card never appears beside these sessions.
 */
async function cardsBySession(store: StorageDriver, sessions: readonly LiveSession[]): Promise<Map<string, Card[]>> {
  const ids = new Set(sessions.map((s) => s.sessionId));
  const out = new Map<string, Card[]>();
  if (!ids.size) return out;
  for (const t of await store.listTeamTasks({ status: 'in_progress', linkedSessionIds: [...ids] })) {
    if (!t.linkedSessionId || !ids.has(t.linkedSessionId)) continue;
    const list = out.get(t.linkedSessionId) ?? [];
    list.push({ id: t.id, title: t.title, status: t.status });
    out.set(t.linkedSessionId, list);
  }
  return out;
}

async function withCards(store: StorageDriver, sessions: LiveSession[]): Promise<Array<LiveSession & { cards: Card[] }>> {
  const cards = await cardsBySession(store, sessions);
  return sessions.map((s) => ({ ...s, cards: cards.get(s.sessionId) ?? [] }));
}

/**
 * The sessions that `read` gives, each with its cards, its questions and its stored conversation: the title, the
 * summary and the outcome. A free plan reads its window only. The reads of the store share one transaction. The
 * conversations come after it, because their caches take connections of their own.
 */
async function withHistory<X extends { sessions: LiveSession[] }>(
  store: StorageDriver, owner: string, read: () => Promise<X>, floorMs = 0,
) {
  const { page, sessions, items } = await store.withTransaction(async () => {
    const page = await read();
    return {
      page,
      sessions: await withAsks(store, owner, await withCards(store, page.sessions)),
      items: await store.getItems(page.sessions.map((s) => s.sessionId), 'session'),
    };
  });
  const rows = [...items.values()].filter((r) => r.mtime >= floorMs);
  const history = new Map((await hydrateSessions(rows.map(indexEntryOf))).map((h) => [h.sessionId, h]));
  return { ...page, sessions: sessions.map((s) => ({ ...s, history: history.get(s.sessionId) ?? null })) };
}

const wordOf = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const countOf = (v: unknown, fallback: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, parseInt(String(v), 10) || fallback));

/** Run a handler with a store, and turn an HttpError into its response. */
function handle(fn: (req: express.Request, res: express.Response, store: StorageDriver) => Promise<void>) {
  return async (req: express.Request, res: express.Response) => {
    const store = await createStore();
    try {
      await fn(req, res, store);
    } catch (e) {
      // The status of an open poll is sent already, so only the connection can say that it failed.
      if (res.headersSent) res.destroy();
      else if (e instanceof HttpError) res.status(e.status).json({ error: e.message, ...e.extra });
      else if (e instanceof SessionOwnedElsewhereError) res.status(403).json({ error: e.message });
      else res.status(500).json({ error: e instanceof Error ? e.message : 'live session request failed' });
    } finally {
      await store.close();
    }
  };
}

router.post('/event', handle(async (req, res, store) => {
  const { event, cwd, take } = req.body ?? {};
  const sessionId = sessionIdOf(req.body?.sessionId, 'sessionId');
  const state = typeof event === 'string' ? EVENT_STATE[event] : undefined;
  if (!state) throw new HttpError(400, `event must be one of ${Object.keys(EVENT_STATE).join(', ')}`);
  const processKind = kindOf(req.body?.kind);
  const pid = pidOf(req.body?.pid);
  const project = projectOf(req.body?.project);
  const owner = actor(req);
  // A session that a parent started carries its name, parent and task in its
  // environment, and the hook sends them on SessionStart.
  // A name that is taken, or a parent that is gone, must not cost the
  // session its report: it starts unlinked and can register later.
  let reg: Awaited<ReturnType<typeof registration>> | Record<string, never> = {};
  if (event === 'SessionStart') {
    // A session with no name gets one from its repository, so a list of sessions
    // never shows a row that only an id names. A resumed session keeps its name.
    const existing = await store.getLiveSession(owner, sessionId);
    const folder = typeof cwd === 'string' && cwd ? cwd : undefined;
    const fields = {
      label: req.body?.label || (existing?.label ? undefined : defaultLabel(project ?? existing?.project ?? undefined, folder, sessionId)),
      parent: req.body?.parent || undefined, doing: req.body?.doing || undefined,
    };
    try {
      reg = await registration(store, owner, sessionId, fields);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      reg = await registration(store, owner, sessionId, { doing: fields.doing }).catch(() => ({}));
    }
  }
  const session = await store.upsertLiveSession({
    sessionId, ownerSub: owner, state, lastEvent: event,
    cwd: typeof cwd === 'string' && cwd ? cwd.slice(0, 1024) : undefined,
    processKind, pid, project, pane: paneOf(req.body?.pane),
    ...reg,
  });
  const taken = take === true && state !== 'ended' ? await store.takeSessionMessages(owner, sessionId) : [];
  const labels = await senderLabels(store, owner, taken);
  const messages = await withOrigin(store, owner, taken, sessionId, session.project);
  res.json({
    session: messages.length ? { ...session, unread: Math.max(0, session.unread - messages.length) } : session,
    messages, labels,
  });
}));

/**
 * Validate a name, a parent and a "doing" line, and turn them into an update.
 * `/register` takes them from a tool call, `/event` from the environment of a
 * session that a parent started.
 */
async function registration(
  store: StorageDriver, owner: string, sessionId: string,
  { label, parent, doing }: { label?: unknown; parent?: unknown; doing?: unknown },
): Promise<Pick<LiveSessionUpdate, 'label' | 'parentSession' | 'doing'>> {
  if (doing !== undefined && (typeof doing !== 'string' || doing.length > MAX_DOING)) {
    throw new HttpError(400, `doing must be a line of at most ${MAX_DOING} characters`);
  }
  if (label !== undefined && label !== '' && (typeof label !== 'string' || !LABEL.test(label))) {
    throw new HttpError(400, "label must be 1-64 letters, digits, '.', '_' or '-'");
  }
  if (typeof label === 'string' && label) {
    // A label is an address, so two running sessions with one label would
    // make every message to it fail as ambiguous.
    const holder = await store.liveSessionLabelHolder(owner, label, sessionId);
    if (holder) throw new HttpError(409, `The label "${label}" belongs to the running session ${holder}.`);
  }
  let parentSession: string | undefined;
  if (parent === '') parentSession = '';
  else if (parent !== undefined) {
    if (typeof parent !== 'string') throw new HttpError(400, 'parent must be a session id or a label');
    parentSession = (await resolveOne(store, owner, parent)).sessionId;
    if (parentSession === sessionId) throw new HttpError(400, 'a session cannot be its own parent');
  }
  return {
    label: label as string | undefined, parentSession,
    doing: typeof doing === 'string' ? doing.replace(/\s+/g, ' ').trim() : undefined,
  };
}

router.post('/register', handle(async (req, res, store) => {
  const sessionId = sessionIdOf(req.body?.sessionId, 'sessionId');
  const owner = actor(req);
  const reg = await registration(store, owner, sessionId, req.body ?? {});
  const cwd = typeof req.body?.cwd === 'string' && req.body.cwd ? req.body.cwd.slice(0, 1024) : undefined;
  res.json({
    session: await store.upsertLiveSession({
      sessionId, ownerSub: owner, cwd, processKind: kindOf(req.body?.kind), pid: pidOf(req.body?.pid),
      project: projectOf(req.body?.project), pane: paneOf(req.body?.pane), ...reg,
    }),
  });
}));

/** The sessions that a reboot or a crash stopped on one machine, and in `open` those of them that run again. */
router.post('/stopped', handle(async (req, res, store) => {
  const idsOf = (field: string, ids: unknown): string[] => {
    if (!Array.isArray(ids) || ids.length > 500) throw new HttpError(400, `${field} must be a list of at most 500 session ids`);
    return ids.filter((id): id is string => typeof id === 'string' && SESSION_ID.test(id));
  };
  const gone = idsOf('sessionIds', req.body?.sessionIds);
  const open = idsOf('open', req.body?.open ?? []);
  const owner = actor(req);
  res.json({ stopped: await store.stopLiveSessions(owner, gone), reopened: await store.reopenLiveSessions(owner, open) });
}));

/**
 * Long-poll for messages. The waiter hook holds this open; it returns as soon
 * as a message waits (leased, like a take), when the session has ended, or
 * after `timeoutSecs` (at most 25) with nothing. Each check also records the
 * poll, which is how the status view tells a live session from a gone one.
 */
router.post('/wait', handle(async (req, res, store) => {
  const sessionId = sessionIdOf(req.body?.sessionId, 'sessionId');
  const owner = actor(req);
  const timeoutMs = Math.max(1, Math.min(25, Number(req.body?.timeoutSecs) || 25)) * 1000;
  const deadline = Date.now() + timeoutMs;
  let closed = false;
  let wake = (): void => {};
  res.on('close', () => { closed = true; wake(); });
  const answer = (body: Record<string, unknown>) => (res.headersSent ? void res.end(JSON.stringify(body)) : void res.json(body));
  for (;;) {
    const state = await store.touchLiveSession(owner, sessionId);
    // A session that goes away while the poll is open has ended: the status is sent already.
    if (state === null && !res.headersSent) throw new HttpError(404, `No session ${sessionId} for this account.`);
    if (state === null || state === 'ended') return answer({ ended: true, messages: [] });
    const messages = await store.takeSessionMessages(owner, sessionId);
    if (messages.length) {
      return answer({
        ended: false, messages: await withOrigin(store, owner, messages, sessionId),
        labels: await senderLabels(store, owner, messages),
      });
    }
    if (closed || Date.now() + WAIT_STEP_MS > deadline) return answer({ ended: false, messages: [] });
    // The headers go out before the wait, so a proxy and the endpoint check
    // see at once that the server accepted the poll.
    if (!res.headersSent) {
      res.status(200).type('application/json');
      res.flushHeaders();
    }
    // The caller can go away during the wait. The poll then ends with no more reads.
    await new Promise<void>((done) => {
      const step = setTimeout(done, WAIT_STEP_MS);
      wake = () => { clearTimeout(step); done(); };
    });
    if (closed) return;
  }
}));

router.get('/', handle(async (req, res, store) => {
  const owner = actor(req);
  let parentSession: string | undefined;
  if (typeof req.query.parent === 'string' && req.query.parent) {
    parentSession = (await resolveOne(store, owner, req.query.parent)).sessionId;
  }
  const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : undefined;
  const sessions = await store.listLiveSessions(owner, {
    parentSession,
    includeEnded: req.query.includeEnded === 'true' || req.query.includeEnded === '1',
    stoppedSince: req.query.stopped === 'true' || req.query.stopped === '1' ? Date.now() - STOPPED_FOR_MS : undefined,
    limit: Number.isFinite(limit) ? limit : undefined,
  });
  res.json({ sessions: await withAsks(store, owner, await withCards(store, sessions)) });
}));

router.post('/messages', handle(async (req, res, store) => {
  const { from, to, body, replyTo, expectCwd } = req.body ?? {};
  const owner = actor(req);
  if (typeof body !== 'string' || !body.trim()) throw new HttpError(400, 'body is required');
  if (body.length > MAX_BODY) throw new HttpError(413, `body is ${body.length} characters; the limit is ${MAX_BODY}`);
  if (typeof to !== 'string' || !to) throw new HttpError(400, 'to is required');
  if (replyTo !== undefined && replyTo !== null && typeof replyTo !== 'string') throw new HttpError(400, 'replyTo must be a message id');
  if (expectCwd !== undefined && expectCwd !== null && typeof expectCwd !== 'string') {
    throw new HttpError(400, 'expectCwd must be a folder');
  }
  const kind = messageKindOf(req.body?.kind);
  const topic = topicOf(req.body?.topic);
  const expected = typeof expectCwd === 'string' && expectCwd ? normalizeFolder(expectCwd) : undefined;

  let fromSession: string | null = null;
  if (from !== undefined && from !== null && from !== '') {
    fromSession = sessionIdOf(from, 'from');
    // A sender without hooks (another AI tool) has no row yet. Its first
    // message creates one, so the recipient can reply to it.
    if (!(await store.getLiveSession(owner, fromSession))) {
      await store.upsertLiveSession({ sessionId: fromSession, ownerSub: owner, state: 'working', lastEvent: 'message' });
    }
  }

  const senderRow = fromSession ? await store.getLiveSession(owner, fromSession) : null;
  let recipients: LiveSession[];
  if (to === 'parent' || to === 'children' || to === 'group') {
    if (!fromSession) throw new HttpError(400, `to: "${to}" needs from, the id of the sending session`);
    const sender = (await store.getLiveSession(owner, fromSession))!;
    if (to === 'parent') {
      if (!sender.parentSession) throw new HttpError(404, 'This session has no parent. Link one with recall_session_register.');
      const parentRow = await store.getLiveSession(owner, sender.parentSession);
      if (!parentRow) throw new HttpError(404, `The parent session ${sender.parentSession} is gone.`);
      recipients = [parentRow];
    } else if (to === 'children') {
      recipients = await store.listLiveSessions(owner, { parentSession: fromSession });
      if (!recipients.length) throw new HttpError(404, 'This session has no running children.');
    } else {
      // The group is rooted at the parent, or at this session when it has none.
      const rootId = sender.parentSession ?? sender.sessionId;
      const root = await store.getLiveSession(owner, rootId);
      const members = [
        ...(root && root.state !== 'ended' ? [root] : []),
        ...(await store.listLiveSessions(owner, { parentSession: rootId })),
      ];
      recipients = members.filter((m) => m.sessionId !== fromSession);
      if (!recipients.length) throw new HttpError(404, 'No other running session is in this group.');
    }
  } else {
    const named = await resolveOne(store, owner, to);
    // A name or the start of an id is a guess, and a guess must stay in the
    // sender's own project. The full id and a folder are explicit, so they may
    // cross: the sender chose that recipient.
    if (senderRow?.project && named.project && senderRow.project !== named.project
        && to !== named.sessionId && !isFolderAddress(to)) {
      throw new HttpError(409,
        `"${to}" is ${describeSession(named)} in the project ${named.project}, and the sender works in ${senderRow.project}. `
        + 'Nothing was sent. To send across projects, address the recipient by its full session id or by its folder.', {
          recipient: { sessionId: named.sessionId, label: named.label, cwd: named.cwd, project: named.project, state: named.state },
        });
    }
    recipients = [named];
  }
  if (fromSession && recipients.some((r) => r.sessionId === fromSession)) {
    throw new HttpError(400, 'a session cannot send a message to itself');
  }
  // The sender names the folder it believes the recipient is in. A session
  // that moved (or that was picked by name) is refused before anything waits
  // in the wrong inbox.
  if (expected) {
    for (const r of recipients) {
      const actual = r.cwd ? normalizeFolder(r.cwd) : null;
      if (actual !== expected) {
        throw new HttpError(409,
          `${describeSession(r)} is ${actual ? `in the folder "${actual}"` : 'in no reported folder'}, `
          + `not in "${expected}". Nothing was sent. Send to the folder instead of a name, or check the recipient's folder `
          + 'with recall_session_status.', {
            recipient: { sessionId: r.sessionId, label: r.label, cwd: r.cwd, state: r.state, processKind: r.processKind },
          });
      }
    }
  }

  const messages = await store.sendSessionMessages(owner, {
    fromSession, toSessions: recipients.map((r) => r.sessionId), body, replyTo: replyTo || null, kind, topic,
  });
  res.json({
    messages,
    recipients: recipients.map((r) => ({
      sessionId: r.sessionId, label: r.label, state: r.state, cwd: r.cwd,
      lastSeen: r.lastSeen, processKind: r.processKind, project: r.project,
      // The message reached a session of another project: the sender sees that in its answer.
      crossProject: !!(senderRow?.project && r.project && senderRow.project !== r.project),
    })),
  });
}));

router.post('/inbox', handle(async (req, res, store) => {
  const sessionId = sessionIdOf(req.body?.sessionId, 'sessionId');
  const limit = typeof req.body?.limit === 'number' ? req.body.limit : undefined;
  const owner = actor(req);
  const taken = await store.takeSessionMessages(owner, sessionId, limit);
  res.json({ messages: await withOrigin(store, owner, taken, sessionId) });
}));

router.post('/ack', handle(async (req, res, store) => {
  const sessionId = sessionIdOf(req.body?.sessionId, 'sessionId');
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length > 200 || !ids.every((i) => typeof i === 'string' && /^m_[0-9a-f]{1,64}$/.test(i))) {
    throw new HttpError(400, 'ids must be a list of at most 200 message ids');
  }
  res.json({ acked: await store.ackSessionMessages(actor(req), sessionId, ids) });
}));

/** The questions nobody answered yet, across this owner's sessions. */
router.get('/asks', handle(async (req, res, store) => {
  res.json({ asks: await store.listOpenAsks(actor(req)) });
}));

/**
 * One conversation, oldest message first. The id may be the root message, any
 * message of the thread, or a session in it: a session names the conversation
 * it takes part in, which is what the dashboard has in hand.
 */
router.get('/thread/:threadId', handle(async (req, res, store) => {
  res.json({ messages: await store.listThread(actor(req), String(req.params.threadId)) });
}));

// Registered last: `/:address` would otherwise also match the fixed paths.
router.get('/ended', handle(async (req, res, store) => {
  const owner = actor(req);
  const win = await searchWindow(req.tenant || 'default');
  const { sessions, hasMore } = await withHistory(store, owner, () => store.listEndedSessions(owner, {
    project: wordOf(req.query.project), tool: wordOf(req.query.tool), sinceMs: win.floorMs, quiet: req.query.quiet === 'true',
    limit: countOf(req.query.limit, 50, 1, 100), offset: countOf(req.query.offset, 0, 0, 100_000),
  }), win.floorMs);
  res.json({ sessions, hasMore, ...windowMeta(win) });
}));

router.get('/:address', handle(async (req, res, store) => {
  const owner = actor(req);
  const session = await resolveOne(store, owner, String(req.params.address));
  const n = req.query.messages ? parseInt(String(req.query.messages), 10) : 20;
  const messages = await store.listSessionMessages(owner, session.sessionId, Number.isFinite(n) ? n : 20);
  if (session.state !== 'ended') {
    const [full] = await withAsks(store, owner, await withCards(store, [session]));
    res.json({ session: full, messages });
    return;
  }
  const win = await searchWindow(req.tenant || 'default');
  const { sessions: [full] } = await withHistory(store, owner, async () => ({ sessions: [session] }), win.floorMs);
  res.json({ session: full, messages });
}));

export default router;
