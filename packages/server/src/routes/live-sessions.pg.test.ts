/**
 * /api/live-sessions over HTTP against Postgres: hook events, labels, parent
 * links, messages between sessions, and the wall between two users of one
 * tenant. Gated on DATABASE_URL.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { pgAdminUrl, pgTestUrl } from '@chat-recall/engine/test-support/pg-urls.js';
import { runWithTenant } from '@chat-recall/engine/core/store/tenant-context.js';
import { createStore } from '@chat-recall/engine/core/store/index.js';
import router from './live-sessions.js';

const PG_URL = pgTestUrl();
const TENANT = `live_sessions_${process.pid}`;
const PARENT = '11111111-0000-4000-8000-000000000001';
const CHILD_A = '11111111-0000-4000-8000-0000000000a1';
const CHILD_B = '11111111-0000-4000-8000-0000000000b1';
const OTHER_USER_SESSION = '22222222-0000-4000-8000-000000000001';

(PG_URL ? describe : describe.skip)('/api/live-sessions (postgres)', () => {
  const saved = process.env.CHAT_RECALL_STORAGE;
  let admin: pg.Pool;
  let app: express.Express;

  /** A request as one user of the test tenant. */
  const as = (sub: string) => ({
    get: (path: string) => request(app).get(path).set('x-test-sub', sub),
    post: (path: string, body: unknown) => request(app).post(path).set('x-test-sub', sub).send(body as object),
  });
  const alice = as('alice');
  const bob = as('bob');

  async function clean(): Promise<void> {
    for (const t of ['session_messages', 'live_sessions', 'team_task_comments', 'team_tasks', 'session_outcome_cache', 'memory_metadata']) {
      await admin.query(`DELETE FROM ${t} WHERE tenant = $1`, [TENANT]);
    }
  }

  beforeAll(async () => {
    process.env.CHAT_RECALL_STORAGE = 'postgres';
    admin = new pg.Pool({ connectionString: pgAdminUrl() });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.authorSub = req.header('x-test-sub') || null;
      runWithTenant(TENANT, () => next());
    });
    app.use('/api/live-sessions', router);
    // The first request creates the schema; clean after it.
    await alice.get('/api/live-sessions');
    await clean();
  });

  afterAll(async () => {
    await clean();
    await admin.end();
    process.env.CHAT_RECALL_STORAGE = saved;
  });

  test('a hook event records the session and its state', async () => {
    const r = await alice.post('/api/live-sessions/event', { sessionId: PARENT, event: 'SessionStart', cwd: '/home/user/code/example' });
    expect(r.status).toBe(200);
    expect(r.body.session).toMatchObject({ sessionId: PARENT, state: 'idle', cwd: '/home/user/code/example', unread: 0 });
    const w = await alice.post('/api/live-sessions/event', { sessionId: PARENT, event: 'UserPromptSubmit' });
    expect(w.body.session.state).toBe('working');
    expect(w.body.session.cwd).toBe('/home/user/code/example');
  });

  test('an unknown event is refused', async () => {
    for (const event of ['Notification', 'PostToolUse']) {
      expect((await alice.post('/api/live-sessions/event', { sessionId: PARENT, event })).status).toBe(400);
    }
  });

  test('children register with a label and a parent', async () => {
    await alice.post('/api/live-sessions/event', { sessionId: CHILD_A, event: 'SessionStart' });
    await alice.post('/api/live-sessions/register', { sessionId: PARENT, label: 'lead' });
    const a = await alice.post('/api/live-sessions/register', { sessionId: CHILD_A, label: 'worker-a', parent: 'lead' });
    expect(a.status).toBe(200);
    expect(a.body.session).toMatchObject({ label: 'worker-a', parentSession: PARENT });
    const b = await alice.post('/api/live-sessions/register', { sessionId: CHILD_B, label: 'worker-b', parent: PARENT });
    expect(b.body.session.parentSession).toBe(PARENT);

    const kids = await alice.get(`/api/live-sessions?parent=lead`);
    expect(kids.body.sessions.map((s: { sessionId: string }) => s.sessionId).sort()).toEqual([CHILD_A, CHILD_B]);
  });

  test('a label held by another running session is refused', async () => {
    const r = await alice.post('/api/live-sessions/register', { sessionId: CHILD_B, label: 'worker-a' });
    expect(r.status).toBe(409);
  });

  test('a session cannot be its own parent', async () => {
    const r = await alice.post('/api/live-sessions/register', { sessionId: PARENT, parent: PARENT });
    expect(r.status).toBe(400);
  });

  test('the parent sends to every child, and each child receives it once', async () => {
    const sent = await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'children', body: 'Run the tests.' });
    expect(sent.status).toBe(200);
    expect(sent.body.messages).toHaveLength(2);

    const status = await alice.get('/api/live-sessions?parent=lead');
    for (const s of status.body.sessions) expect(s.unread).toBe(1);

    const got = await alice.post('/api/live-sessions/event', { sessionId: CHILD_A, event: 'UserPromptSubmit', take: true });
    expect(got.body.messages).toHaveLength(1);
    expect(got.body.messages[0]).toMatchObject({ fromSession: PARENT, toSession: CHILD_A, body: 'Run the tests.' });
    expect(got.body.session.unread).toBe(0);
    expect(got.body.labels).toEqual({ [PARENT]: 'lead' });

    // The hook acknowledges what it has shown.
    await alice.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: [got.body.messages[0].id] });

    const again = await alice.post('/api/live-sessions/inbox', { sessionId: CHILD_A });
    expect(again.body.messages).toHaveLength(0);
  });

  test('a taken message stays unread until it is acknowledged, and comes back when the lease ends', async () => {
    const sent = await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'worker-a', body: 'lease me' });
    const id = sent.body.messages[0].id;

    const store = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant: TENANT } as never);
    try {
      // A hook that stops before it acknowledges: the lease ends, the message is offered again.
      const first = await store.takeSessionMessages('alice', CHILD_A, 50, 1);
      expect(first.map((m) => m.id)).toEqual([id]);
      await new Promise((r) => setTimeout(r, 5));
      const again = await store.takeSessionMessages('alice', CHILD_A, 50, 60_000);
      expect(again.map((m) => m.id)).toEqual([id]);
      // Inside the lease nobody else receives it.
      expect(await store.takeSessionMessages('alice', CHILD_A)).toEqual([]);
    } finally { await store.close(); }

    expect((await alice.get('/api/live-sessions/worker-a')).body.session.unread).toBe(1);
    const ack = await alice.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: [id] });
    expect(ack.body.acked).toBe(1);
    expect((await alice.get('/api/live-sessions/worker-a')).body.session.unread).toBe(0);
    // A second acknowledgement, or one for another user, changes nothing.
    expect((await alice.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: [id] })).body.acked).toBe(0);
    expect((await bob.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: [id] })).body.acked).toBe(0);
    expect((await alice.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: ['DROP'] })).status).toBe(400);
  });

  test('an event without take leaves the messages waiting', async () => {
    const r = await alice.post('/api/live-sessions/event', { sessionId: CHILD_B, event: 'UserPromptSubmit' });
    expect(r.body.messages).toHaveLength(0);
    expect(r.body.session.unread).toBe(1);
    const inbox = await alice.post('/api/live-sessions/inbox', { sessionId: CHILD_B });
    expect(inbox.body.messages).toHaveLength(1);
  });

  test('a child replies to its parent', async () => {
    const r = await alice.post('/api/live-sessions/messages', { from: CHILD_A, to: 'parent', body: 'Tests pass.', replyTo: 'm_x' });
    expect(r.status).toBe(200);
    expect(r.body.recipients).toMatchObject([{ sessionId: PARENT, label: 'lead', state: 'working', cwd: '/home/user/code/example' }]);
    const inbox = await alice.post('/api/live-sessions/inbox', { sessionId: PARENT });
    expect(inbox.body.messages).toHaveLength(1);
    expect(inbox.body.messages[0]).toMatchObject({ fromSession: CHILD_A, body: 'Tests pass.', replyTo: 'm_x' });
  });

  test('a unique leading part of a session id is an address', async () => {
    const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: CHILD_B.slice(0, 35), body: 'ping' });
    expect(r.status).toBe(200);
    expect(r.body.recipients[0].sessionId).toBe(CHILD_B);
  });

  test('an ambiguous leading part is refused with the candidates', async () => {
    const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: '11111111-0000', body: 'ping' });
    expect(r.status).toBe(409);
    expect(r.body.candidates.length).toBeGreaterThan(1);
  });

  test('a session cannot message itself', async () => {
    const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'lead', body: 'hi' });
    expect(r.status).toBe(400);
  });

  test('the detail view shows the thread of one session', async () => {
    const r = await alice.get('/api/live-sessions/worker-a');
    expect(r.status).toBe(200);
    expect(r.body.session.sessionId).toBe(CHILD_A);
    const bodies = r.body.messages.map((m: { body: string }) => m.body);
    expect(bodies).toEqual(['Tests pass.', 'lease me', 'Run the tests.']);
  });

  test('a session says what it works on, and the list shows it', async () => {
    const r = await alice.post('/api/live-sessions/register', { sessionId: CHILD_A, doing: '  Fix the  login\nredirect  ' });
    expect(r.status).toBe(200);
    expect(r.body.session.doing).toBe('Fix the login redirect');
    const kids = await alice.get('/api/live-sessions?parent=lead');
    expect(kids.body.sessions.find((s: { sessionId: string }) => s.sessionId === CHILD_A).doing).toBe('Fix the login redirect');
    // Registering again without `doing` keeps it; an empty string clears it.
    await alice.post('/api/live-sessions/register', { sessionId: CHILD_A, label: 'worker-a' });
    expect((await alice.get('/api/live-sessions/worker-a')).body.session.doing).toBe('Fix the login redirect');
    expect((await alice.post('/api/live-sessions/register', { sessionId: CHILD_A, doing: 'x'.repeat(281) })).status).toBe(400);
  });

  test('a board card in progress shows beside the session that works on it', async () => {
    const store = await createStore({ backend: 'postgres', databaseUrl: PG_URL, tenant: TENANT } as never);
    try {
      const mine = await store.createTeamTask({ title: 'Fix the login redirect', createdBy: 'alice', linkedSessionId: CHILD_A });
      await store.updateTeamTask(mine.id, { status: 'in_progress' });
      const open = await store.createTeamTask({ title: 'Not started', createdBy: 'alice', linkedSessionId: CHILD_A });
      const theirs = await store.createTeamTask({ title: 'Bob card', createdBy: 'bob', linkedSessionId: OTHER_USER_SESSION });
      await store.updateTeamTask(theirs.id, { status: 'in_progress' });
      const detail = await alice.get('/api/live-sessions/worker-a');
      expect(detail.body.session.cards).toEqual([{ id: mine.id, title: 'Fix the login redirect', status: 'in_progress' }]);
      const list = await alice.get('/api/live-sessions');
      const cards = list.body.sessions.flatMap((s: { cards: Array<{ id: string }> }) => s.cards.map((c) => c.id));
      expect(cards).toEqual([mine.id]);
      expect(cards).not.toContain(open.id);
    } finally { await store.close(); }
  });

  test('a group message reaches the parent and every sibling, never the sender', async () => {
    const r = await alice.post('/api/live-sessions/messages', { from: CHILD_A, to: 'group', body: 'We use Postgres for this.' });
    expect(r.status).toBe(200);
    expect(r.body.recipients.map((x: { sessionId: string }) => x.sessionId).sort()).toEqual([PARENT, CHILD_B].sort());
    // From the parent, the group is its children.
    const p = await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'group', body: 'Agreed.' });
    expect(p.body.recipients.map((x: { sessionId: string }) => x.sessionId).sort()).toEqual([CHILD_A, CHILD_B].sort());
    for (const id of [PARENT, CHILD_A, CHILD_B]) await alice.post('/api/live-sessions/inbox', { sessionId: id });
  });

  test('a session alone has no group to send to', async () => {
    const r = await bob.post('/api/live-sessions/messages', { from: OTHER_USER_SESSION, to: 'group', body: 'anyone?' });
    expect(r.status).toBe(404);
  });

  test('the long-poll returns a message as soon as one is sent, and records the poll', async () => {
    const started = Date.now();
    const pending = alice.post('/api/live-sessions/wait', { sessionId: CHILD_A, timeoutSecs: 10 });
    await new Promise((r) => setTimeout(r, 1500));
    await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'worker-a', body: 'wake up' });
    const r = await pending;
    const took = Date.now() - started;
    expect(r.status).toBe(200);
    expect(r.body.messages.map((m: { body: string }) => m.body)).toEqual(['wake up']);
    expect(r.body.labels).toEqual({ [PARENT]: 'lead' });
    expect(took).toBeLessThan(4000);
    await alice.post('/api/live-sessions/ack', { sessionId: CHILD_A, ids: [r.body.messages[0].id] });
    expect((await alice.get('/api/live-sessions/worker-a')).body.session.lastSeen).toBeGreaterThanOrEqual(started);
  });

  test('the long-poll returns empty at its timeout, and 404 for a session that is not this owner\'s', async () => {
    const r = await alice.post('/api/live-sessions/wait', { sessionId: CHILD_A, timeoutSecs: 1 });
    expect(r.body).toEqual({ ended: false, messages: [] });
    expect((await bob.post('/api/live-sessions/wait', { sessionId: CHILD_A, timeoutSecs: 1 })).status).toBe(404);
  });

  test('a session that a parent started links itself at SessionStart', async () => {
    const KID = '11111111-0000-4000-8000-0000000000c1';
    const r = await alice.post('/api/live-sessions/event', {
      sessionId: KID, event: 'SessionStart', label: 'worker-c', parent: 'lead', doing: 'docs',
    });
    expect(r.status).toBe(200);
    expect(r.body.session).toMatchObject({ label: 'worker-c', parentSession: PARENT, doing: 'docs' });
    // A name that is taken does not cost the session its report.
    const KID2 = '11111111-0000-4000-8000-0000000000c2';
    const r2 = await alice.post('/api/live-sessions/event', { sessionId: KID2, event: 'SessionStart', label: 'worker-c', parent: 'lead', doing: 'more docs' });
    expect(r2.status).toBe(200);
    expect(r2.body.session).toMatchObject({ label: null, doing: 'more docs' });
    for (const id of [KID, KID2]) await alice.post('/api/live-sessions/event', { sessionId: id, event: 'SessionEnd' });
  });

  test('an ended session leaves the running list and takes no messages', async () => {
    const r = await alice.post('/api/live-sessions/event', { sessionId: CHILD_B, event: 'SessionEnd', take: true });
    expect(r.body.session.state).toBe('ended');
    expect(r.body.messages).toHaveLength(0);
    // Its waiter learns of the end at its next poll and stops.
    expect((await alice.post('/api/live-sessions/wait', { sessionId: CHILD_B, timeoutSecs: 5 })).body).toEqual({ ended: true, messages: [] });
    const kids = await alice.get('/api/live-sessions?parent=lead');
    expect(kids.body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual([CHILD_A]);
    const all = await alice.get('/api/live-sessions?parent=lead&includeEnded=true');
    const ids = all.body.sessions.map((s: { sessionId: string }) => s.sessionId);
    expect(ids).toContain(CHILD_A);
    expect(ids).toContain(CHILD_B);
  });

  test('a session that a reboot stopped is listed until it starts again', async () => {
    const id = '11111111-0000-4000-8000-0000000000d1';
    const event = (name: string, extra: object = {}) =>
      alice.post('/api/live-sessions/event', { sessionId: id, event: name, cwd: '/home/user/code/example-app', ...extra });
    const stopped = async (who = alice) =>
      (await who.get('/api/live-sessions?stopped=true')).body.sessions.map((s: { sessionId: string }) => s.sessionId);

    expect((await event('UserPromptSubmit', { pane: 'zellij work' })).body.session).toMatchObject({ pane: 'zellij work', stoppedAt: null });
    expect(await stopped()).toEqual([]);

    const before = Date.now();
    const stop = (who = alice) => who.post('/api/live-sessions/stopped', { sessionIds: [id, 'unknown-session', 'not an id'] });
    expect((await stop(bob)).body).toEqual({ stopped: 0, reopened: 0 });
    expect((await stop()).body).toEqual({ stopped: 1, reopened: 0 });
    const { session } = (await alice.get(`/api/live-sessions/${id}`)).body;
    expect(session).toMatchObject({ state: 'ended', pane: 'zellij work' });
    expect(session.stoppedAt).toBeGreaterThanOrEqual(before);
    expect((await alice.post('/api/live-sessions/stopped', { sessionIds: id })).status).toBe(400);
    expect(await stopped()).toEqual([id]);
    expect(await stopped(bob)).toEqual([]);

    expect((await event('SessionStart')).body.session).toMatchObject({ state: 'idle', stoppedAt: null });
    expect(await stopped()).toEqual([]);

    // The machine sees the agent run again before its first turn.
    await stop();
    const reopen = async (who = alice) => (await who.post('/api/live-sessions/stopped', { sessionIds: [], open: [id] })).body;
    expect(await reopen(bob)).toEqual({ stopped: 0, reopened: 0 });
    expect(await reopen()).toEqual({ stopped: 0, reopened: 1 });
    expect((await alice.get(`/api/live-sessions/${id}`)).body.session).toMatchObject({ state: 'idle', stoppedAt: null });
    expect(await stopped()).toEqual([]);

    // A session that the user closed is no session to revive.
    await stop();
    await event('SessionEnd');
    expect(await stopped()).toEqual([]);
  });

  describe('a folder is an address', () => {
    const FOLDER = '/home/user/code/axon';
    const IN_AXON = '22222222-0000-4000-8000-0000000000a1';
    const IN_AXON_TOO = '22222222-0000-4000-8000-0000000000a2';
    const ELSEWHERE = '22222222-0000-4000-8000-0000000000b1';
    const PRESENCE = 'tui_0123456789abcdef';
    const OLD_PRESENCE = 'tui_fedcba9876543210';

    test('no session in the folder is a 404 that names it', async () => {
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: FOLDER, body: 'hello axon' });
      expect(r.status).toBe(404);
      expect(r.body.error).toContain(`No running session is in the folder "${FOLDER}"`);
    });

    test('one session in the folder is the recipient, with its folder and kind', async () => {
      await alice.post('/api/live-sessions/event', { sessionId: IN_AXON, event: 'SessionStart', cwd: FOLDER, kind: 'tui', pid: 4242 });
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: FOLDER, body: 'hello axon' });
      expect(r.status).toBe(200);
      expect(r.body.recipients).toMatchObject([{ sessionId: IN_AXON, cwd: FOLDER, processKind: 'tui' }]);
      expect((await alice.get('/api/live-sessions')).body.sessions.find((s: { sessionId: string }) => s.sessionId === IN_AXON))
        .toMatchObject({ processKind: 'tui', pid: 4242 });
    });

    test('the kind tui sticks when the headless service reports the same session', async () => {
      await alice.post('/api/live-sessions/event', { sessionId: IN_AXON, event: 'UserPromptSubmit', kind: 'serve' });
      expect((await alice.get(`/api/live-sessions/${IN_AXON}`)).body.session.processKind).toBe('tui');
    });

    test('two sessions in one folder are refused with the candidates', async () => {
      await alice.post('/api/live-sessions/event', { sessionId: IN_AXON_TOO, event: 'SessionStart', cwd: FOLDER });
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: FOLDER, body: 'hello axon' });
      expect(r.status).toBe(409);
      expect(r.body.error).toContain('matches 2 sessions');
      expect(r.body.candidates.map((c: { sessionId: string }) => c.sessionId).sort()).toEqual([IN_AXON, IN_AXON_TOO].sort());
      // No folder ambiguity once one of them ends.
      await alice.post('/api/live-sessions/event', { sessionId: IN_AXON_TOO, event: 'SessionEnd' });
      const again = await alice.post('/api/live-sessions/messages', { from: PARENT, to: FOLDER, body: 'hello axon' });
      expect(again.status).toBe(200);
      expect(again.body.recipients[0].sessionId).toBe(IN_AXON);
    });

    test('a TUI presence answers for a folder that holds no session', async () => {
      const folder = '/home/user/code/idle-tui';
      const reg = await alice.post('/api/live-sessions/register', { sessionId: PRESENCE, kind: 'tui', cwd: folder, pid: 5151 });
      expect(reg.status).toBe(200);
      expect(reg.body.session).toMatchObject({ cwd: folder, processKind: 'tui', pid: 5151 });
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: folder, body: 'start here' });
      expect(r.status).toBe(200);
      expect(r.body.recipients[0].sessionId).toBe(PRESENCE);
      expect((await alice.post('/api/live-sessions/inbox', { sessionId: PRESENCE })).body.messages).toHaveLength(1);
    });

    test('a real session wins over the presence in its folder', async () => {
      const folder = '/home/user/code/idle-tui';
      const REAL = '22222222-0000-4000-8000-0000000000c1';
      await alice.post('/api/live-sessions/event', { sessionId: REAL, event: 'SessionStart', cwd: folder });
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: folder, body: 'start here' });
      expect(r.status).toBe(200);
      expect(r.body.recipients[0].sessionId).toBe(REAL);
      await alice.post('/api/live-sessions/event', { sessionId: REAL, event: 'SessionEnd' });
    });

    test('a TUI that registered twice in one process is one recipient', async () => {
      // opencode loads the package's tui entry more than once in one process,
      // and each load used to open its own presence loop.
      const folder = '/home/user/code/twice-tui';
      const first = 'tui_1111111111111111';
      const second = 'tui_2222222222222222';
      await alice.post('/api/live-sessions/register', { sessionId: first, kind: 'tui', cwd: folder, pid: 7171 });
      await alice.post('/api/live-sessions/register', { sessionId: second, kind: 'tui', cwd: folder, pid: 7171 });
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: folder, body: 'start here' });
      expect(r.status).toBe(200);
      expect(r.body.recipients).toHaveLength(1);
      expect(r.body.recipients[0].sessionId).toBe(second);
      // Another window in the same folder is still its own recipient.
      await alice.post('/api/live-sessions/register', { sessionId: 'tui_3333333333333333', kind: 'tui', cwd: folder, pid: 7272 });
      const two = await alice.post('/api/live-sessions/messages', { from: PARENT, to: folder, body: 'start here' });
      expect(two.status).toBe(409);
      expect(two.body.candidates).toHaveLength(2);
    });

    test('a presence that stopped polling no longer answers', async () => {
      const folder = '/home/user/code/closed-tui';
      await alice.post('/api/live-sessions/register', { sessionId: OLD_PRESENCE, kind: 'tui', cwd: folder, pid: 6161 });
      await admin.query(`UPDATE live_sessions SET last_seen = $1 WHERE tenant = $2 AND session_id = $3`,
        [Date.now() - 5 * 60_000, TENANT, OLD_PRESENCE]);
      const r = await alice.post('/api/live-sessions/messages', { from: PARENT, to: folder, body: 'anyone there?' });
      expect(r.status).toBe(404);
    });

    test('expectCwd refuses a recipient elsewhere and stores nothing', async () => {
      await alice.post('/api/live-sessions/event', { sessionId: ELSEWHERE, event: 'SessionStart', cwd: '/home/user/code/other' });
      const before = (await alice.post('/api/live-sessions/inbox', { sessionId: ELSEWHERE })).body.messages.length;
      const r = await alice.post('/api/live-sessions/messages', {
        from: PARENT, to: ELSEWHERE, body: 'wrong folder', expectCwd: '/home/user/code/axon',
      });
      expect(r.status).toBe(409);
      expect(r.body.error).toContain('Nothing was sent');
      expect(r.body.recipient).toMatchObject({ sessionId: ELSEWHERE, cwd: '/home/user/code/other' });
      const after = (await alice.post('/api/live-sessions/inbox', { sessionId: ELSEWHERE })).body.messages.length;
      expect(after).toBe(before);
      // The same send with the right folder goes through.
      const ok = await alice.post('/api/live-sessions/messages', {
        from: PARENT, to: ELSEWHERE, body: 'right folder', expectCwd: '/home/user/code/other/',
      });
      expect(ok.status).toBe(200);
      // A session that reports no folder cannot be confirmed.
      expect((await alice.post('/api/live-sessions/messages', {
        from: PARENT, to: 'worker-a', body: 'x', expectCwd: '/home/user/code/example',
      })).status).toBe(409);
    });

    test('a kind that is not one of the five is refused', async () => {
      expect((await alice.post('/api/live-sessions/register', { sessionId: ELSEWHERE, kind: 'sideways' })).status).toBe(400);
      expect((await alice.post('/api/live-sessions/event', { sessionId: ELSEWHERE, event: 'Stop', pid: -1 })).status).toBe(400);
    });
  });

  describe('the project of a session', () => {
    const APP = 'aaaa1111-0000-4000-8000-000000000001';
    const OTHER = 'bbbb2222-0000-4000-8000-000000000001';
    const APP_TOO = 'cccc3333-0000-4000-8000-000000000001';
    const NO_PROJECT = 'dddd4444-0000-4000-8000-000000000001';
    const start = (sessionId: string, project: string | undefined, cwd: string, extra: object = {}) =>
      alice.post('/api/live-sessions/event', { sessionId, event: 'SessionStart', cwd, project, ...extra });

    test('a session reports its project, and a session without a name gets one from it', async () => {
      const r = await start(APP, 'acme/example-app', '/home/user/code/example-app');
      expect(r.status).toBe(200);
      expect(r.body.session).toMatchObject({ project: 'acme/example-app', label: 'example-app-aaaa1111' });

      // A resumed session keeps its name; a name the session chose is not replaced.
      await alice.post('/api/live-sessions/register', { sessionId: APP, label: 'lead-app' });
      const again = await start(APP, 'acme/example-app', '/home/user/code/example-app');
      expect(again.body.session.label).toBe('lead-app');
      const named = await start(APP_TOO, 'acme/example-app', '/home/user/code/example-app-2', { label: 'custom-name' });
      expect(named.body.session.label).toBe('custom-name');
      await alice.post('/api/live-sessions/register', { sessionId: APP_TOO, label: '' });
      await alice.post('/api/live-sessions/register', { sessionId: APP_TOO, label: 'example-app-cccc3333' });
    });

    test('a session with no project is named by its folder', async () => {
      const r = await start(NO_PROJECT, undefined, '/home/user/code/scratch');
      expect(r.body.session).toMatchObject({ project: null, label: 'scratch-dddd4444' });
    });

    test('a bad project is refused', async () => {
      expect((await start(NO_PROJECT, 'has spaces', '/home/user/code/scratch')).status).toBe(400);
      expect((await alice.post('/api/live-sessions/register', { sessionId: APP, project: 'x'.repeat(201) })).status).toBe(400);
    });

    test('a message carries where its sender works, and the project of the recipient', async () => {
      await start(OTHER, 'acme/other-app', '/home/user/code/other-app');
      const sent = await alice.post('/api/live-sessions/messages', { from: APP, to: OTHER, body: 'about issue 7' });
      expect(sent.status).toBe(200);
      expect(sent.body.recipients[0]).toMatchObject({ project: 'acme/other-app', crossProject: true });

      const got = await alice.post('/api/live-sessions/inbox', { sessionId: OTHER });
      expect(got.body.messages[0]).toMatchObject({
        body: 'about issue 7', toProject: 'acme/other-app',
        from: { label: 'lead-app', project: 'acme/example-app', cwd: '/home/user/code/example-app' },
      });
    });

    test('a name or the start of an id does not cross projects; the full id and the folder do', async () => {
      const byName = await alice.post('/api/live-sessions/messages', { from: APP, to: 'other-app-bbbb2222', body: 'x' });
      expect(byName.status).toBe(409);
      expect(byName.body.error).toContain('in the project acme/other-app, and the sender works in acme/example-app');
      expect(byName.body.error).toContain('Nothing was sent');
      expect(byName.body.recipient).toMatchObject({ sessionId: OTHER, project: 'acme/other-app' });

      const byPrefix = await alice.post('/api/live-sessions/messages', { from: APP, to: 'bbbb2222', body: 'x' });
      expect(byPrefix.status).toBe(409);

      const byFolder = await alice.post('/api/live-sessions/messages', { from: APP, to: '/home/user/code/other-app', body: 'x' });
      expect(byFolder.status).toBe(200);
      expect(byFolder.body.recipients[0].crossProject).toBe(true);
    });

    test('a name inside one project, and a sender with no project, are not refused', async () => {
      const same = await alice.post('/api/live-sessions/messages', { from: APP, to: 'example-app-cccc3333', body: 'same project' });
      expect(same.status).toBe(200);
      expect(same.body.recipients[0].crossProject).toBe(false);

      const unknown = await alice.post('/api/live-sessions/messages', { from: NO_PROJECT, to: 'other-app-bbbb2222', body: 'no project known' });
      expect(unknown.status).toBe(200);
      expect(unknown.body.recipients[0].crossProject).toBe(false);
    });

    test('the wait and event answers carry the same origin', async () => {
      await alice.post('/api/live-sessions/messages', { from: APP, to: OTHER, body: 'wake up' });
      const w = await alice.post('/api/live-sessions/wait', { sessionId: OTHER, timeoutSecs: 1 });
      expect(w.body.messages.some((m: { from?: { project?: string } }) => m.from?.project === 'acme/example-app')).toBe(true);
      await alice.post('/api/live-sessions/messages', { from: APP, to: OTHER, body: 'once more' });
      const e = await alice.post('/api/live-sessions/event', { sessionId: OTHER, event: 'UserPromptSubmit', take: true });
      expect(e.body.messages[0]).toMatchObject({ toProject: 'acme/other-app', from: { project: 'acme/example-app' } });
    });
  });

  describe('typed messages, threads and open asks', () => {
    const ASKER = 'eeee5555-0000-4000-8000-000000000001';
    const ANSWERER = 'ffff6666-0000-4000-8000-000000000001';
    const THIRD = 'abab7777-0000-4000-8000-000000000001';
    const TOPIC_REF = 'acme/example-app#42';
    let askId = '';

    const send = (from: string, to: string, body: string, extra: object = {}) =>
      alice.post('/api/live-sessions/messages', { from, to, body, ...extra });
    const row = async (id: string) =>
      (await alice.get('/api/live-sessions')).body.sessions.find((s: { sessionId: string }) => s.sessionId === id);

    beforeAll(async () => {
      for (const id of [ASKER, ANSWERER, THIRD]) {
        await alice.post('/api/live-sessions/event', { sessionId: id, event: 'SessionStart', cwd: '/home/user/code/example-app', project: 'acme/example-app' });
      }
    });

    test('the new columns exist on the table', async () => {
      const r = await admin.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'session_messages'`);
      const names = r.rows.map((c: { column_name: string }) => c.column_name);
      for (const c of ['kind', 'topic', 'thread_id', 'answered_at', 'answered_by']) expect(names).toContain(c);
    });

    test('an ask comes back with its kind, topic and thread, in each answer a session reads', async () => {
      const r = await send(ASKER, ANSWERER, 'which cookie name?', { kind: 'ask', topic: TOPIC_REF });
      expect(r.status).toBe(200);
      const m = r.body.messages[0];
      askId = m.id;
      expect(m).toMatchObject({ kind: 'ask', topic: TOPIC_REF, threadId: m.id, answeredAt: null, answeredBy: null });

      const w = await alice.post('/api/live-sessions/wait', { sessionId: ANSWERER, timeoutSecs: 1 });
      expect(w.body.messages[0]).toMatchObject({ id: askId, kind: 'ask', topic: TOPIC_REF });
    });

    test('the list shows who waits for whom', async () => {
      const asker = await row(ASKER);
      const answerer = await row(ANSWERER);
      expect(asker.waitingFor).toEqual([expect.objectContaining({
        id: askId, session: ANSWERER, kind: 'ask', topic: TOPIC_REF, label: 'example-app-ffff6666',
      })]);
      expect(asker.owes).toEqual([]);
      expect(answerer.owes).toEqual([expect.objectContaining({ id: askId, session: ASKER, label: 'example-app-eeee5555' })]);
      expect(answerer.waitingFor).toEqual([]);
      const open = await alice.get('/api/live-sessions/asks');
      expect(open.body.asks.map((a: { id: string }) => a.id)).toContain(askId);
    });

    test('a reply from someone who was not asked does not close the ask', async () => {
      const r = await send(THIRD, ASKER, 'I think it is sid', { replyTo: askId });
      expect(r.status).toBe(200);
      expect(r.body.messages[0].threadId).toBe(askId);
      const open = await alice.get('/api/live-sessions/asks');
      expect(open.body.asks.map((a: { id: string }) => a.id)).toContain(askId);
    });

    test('the answer joins the thread, keeps the topic, and closes the ask', async () => {
      const r = await send(ANSWERER, ASKER, 'it is called sid', { replyTo: askId, kind: 'report' });
      expect(r.status).toBe(200);
      const reply = r.body.messages[0];
      expect(reply).toMatchObject({ kind: 'report', topic: TOPIC_REF, threadId: askId, replyTo: askId });

      const thread = await alice.get(`/api/live-sessions/thread/${askId}`);
      expect(thread.body.messages.map((m: { id: string }) => m.id)).toEqual(
        expect.arrayContaining([askId, reply.id]));
      const original = thread.body.messages.find((m: { id: string }) => m.id === askId);
      expect(original).toMatchObject({ answeredBy: reply.id });
      expect(original.answeredAt).toBeGreaterThan(0);

      const open = await alice.get('/api/live-sessions/asks');
      expect(open.body.asks.map((a: { id: string }) => a.id)).not.toContain(askId);
      expect((await row(ASKER)).waitingFor).toEqual([]);
      expect((await row(ANSWERER)).owes).toEqual([]);
    });

    test('a blocked waits for an answer like an ask', async () => {
      const r = await send(ANSWERER, ASKER, 'cannot go on without the schema', { kind: 'blocked' });
      const id = r.body.messages[0].id;
      expect((await alice.get('/api/live-sessions/asks')).body.asks.map((a: { id: string }) => a.id)).toContain(id);
      await send(ASKER, ANSWERER, 'here it is', { replyTo: id });
      expect((await alice.get('/api/live-sessions/asks')).body.asks.map((a: { id: string }) => a.id)).not.toContain(id);
    });

    test('a message with no kind is an fyi, and no one waits for it', async () => {
      const r = await send(ASKER, ANSWERER, 'just so you know');
      expect(r.body.messages[0]).toMatchObject({ kind: 'fyi', topic: null });
      expect((await alice.get('/api/live-sessions/asks')).body.asks.map((a: { id: string }) => a.id))
        .not.toContain(r.body.messages[0].id);
    });

    test('a bad kind or topic is refused', async () => {
      expect((await send(ASKER, ANSWERER, 'x', { kind: 'shout' })).status).toBe(400);
      expect((await send(ASKER, ANSWERER, 'x', { topic: 'has spaces' })).status).toBe(400);
      expect((await send(ASKER, ANSWERER, 'x', { topic: 'x'.repeat(201) })).status).toBe(400);
    });

    test('another user sees none of it', async () => {
      expect((await bob.get('/api/live-sessions/asks')).body.asks).toEqual([]);
      expect((await bob.get(`/api/live-sessions/thread/${askId}`)).body.messages).toEqual([]);
    });
  });

  test('another user of the same tenant cannot see or reach these sessions', async () => {
    await bob.post('/api/live-sessions/event', { sessionId: OTHER_USER_SESSION, event: 'SessionStart' });
    const list = await bob.get('/api/live-sessions');
    expect(list.body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual([OTHER_USER_SESSION]);

    const send = await bob.post('/api/live-sessions/messages', { from: OTHER_USER_SESSION, to: PARENT, body: 'hello' });
    expect(send.status).toBe(404);
    const byLabel = await bob.post('/api/live-sessions/messages', { from: OTHER_USER_SESSION, to: 'lead', body: 'hello' });
    expect(byLabel.status).toBe(404);

    // Writing to a session id that belongs to alice does not take it over.
    const steal = await bob.post('/api/live-sessions/event', { sessionId: PARENT, event: 'Stop' });
    expect(steal.status).toBe(403);
    expect(steal.body.error).toContain('belongs to another user');
    const parent = await alice.get(`/api/live-sessions/${PARENT}`);
    expect(parent.body.session.state).toBe('working');

    const inbox = await bob.post('/api/live-sessions/inbox', { sessionId: PARENT });
    expect(inbox.body.messages).toHaveLength(0);
  });

  test('bad input is refused', async () => {
    expect((await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'worker-a', body: '' })).status).toBe(400);
    expect((await alice.post('/api/live-sessions/messages', { from: PARENT, to: 'worker-a', body: 'x'.repeat(16_001) })).status).toBe(413);
    expect((await alice.post('/api/live-sessions/event', { sessionId: 'has space', event: 'Stop' })).status).toBe(400);
    expect((await alice.post('/api/live-sessions/register', { sessionId: PARENT, label: 'no spaces' })).status).toBe(400);
    expect((await alice.post('/api/live-sessions/messages', { to: 'children', body: 'x' })).status).toBe(400);
  });

  test('the ended list holds the conversations, and leaves out quiet runs and other people', async () => {
    const id = (n: number) => `33333333-0000-4000-8000-00000000000${n}`;
    const end = async (who: typeof alice, sessionId: string, project: string) => {
      await who.post('/api/live-sessions/event', { sessionId, event: 'SessionStart', project, cwd: '/home/user/code/app' });
      await who.post('/api/live-sessions/event', { sessionId, event: 'SessionEnd' });
      await new Promise((done) => setTimeout(done, 3)); // each end has its own millisecond
    };
    const store = (sessionId: string, sub: string, extra: object, files: number) => Promise.all([
      admin.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, project_path, content_preview, mtime, indexed_at, author_sub, extra_json)
         VALUES ($1,$2,'session','t','git:example.com/acme/app','/home/user/code/app','Add retries',$3,1,$4,$5)`, [TENANT, sessionId, Date.now(), sub, JSON.stringify(extra)]),
      admin.query(
        `INSERT INTO session_outcome_cache (tenant, session_id, tool, status, reason, file_mtime, file_size, file_count, lines_added, classified_at)
         VALUES ($1,$2,'claude','shipped','',1,1,$3,$3,1)`, [TENANT, sessionId, files]),
    ]);
    await end(alice, id(1), 'acme/app'); await store(id(1), 'alice', { tool: 'claude' }, 3);
    await end(alice, id(2), 'acme/app'); await store(id(2), 'alice', { tool: 'claude', oneShot: true }, 0);
    await end(alice, id(3), 'acme/app'); await store(id(3), 'alice', { tool: 'pi', oneShot: true }, 2);
    await end(alice, id(4), 'acme/other'); await store(id(4), 'alice', {}, 1);
    await end(alice, id(5), 'acme/app'); // no conversation synced
    await end(bob, id(6), 'acme/app'); await store(id(6), 'bob', {}, 1);
    const list = async (q = '') => (await alice.get(`/api/live-sessions/ended${q}`)).body;
    const ids = async (q = '') => (await list(q)).sessions.map((x: { sessionId: string }) => x.sessionId);

    expect(await ids()).toEqual([id(4), id(3), id(1)]);
    expect(await ids('?project=git:example.com/acme/app')).toEqual([id(3), id(1)]);
    expect(await ids('?project=acme/app&tool=claude')).toEqual([id(1)]);
    expect(await ids('?project=acme/app&quiet=true')).toEqual([id(3), id(2), id(1)]);
    expect(await list('?limit=1')).toMatchObject({ hasMore: true, sessions: [{ sessionId: id(4) }] });
    expect(await ids('?limit=1&offset=2')).toEqual([id(1)]);
    const [first] = (await list('?project=acme/app&tool=claude')).sessions;
    expect(first.history).toMatchObject({ firstPrompt: 'Add retries', outcome: { files: 3, linesAdded: 3 } });
    expect((await alice.get(`/api/live-sessions/${id(1)}`)).body.session.history.outcome.files).toBe(3);
  });
});
