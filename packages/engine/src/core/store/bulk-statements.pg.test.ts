/**
 * The store methods that read or write many records with one statement.
 * Gated on DATABASE_URL.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { pgAdminUrl, pgTestUrl } from '../../test-support/pg-urls.js';
import { createStore } from './index.js';
import { createKnowledgeGraph } from './knowledge-graph.js';

const PG_URL = pgTestUrl();
const T = `bulk_statements_${process.pid}`;
const opts = { backend: 'postgres', databaseUrl: PG_URL, tenant: T } as never;

(PG_URL ? describe : describe.skip)('bulk statements (postgres)', () => {
  let store: Awaited<ReturnType<typeof createStore>>;
  let admin: pg.Pool;
  const TABLES = ['kg_triples', 'kg_entities', 'team_tasks', 'memory_chunks', 'memory_metadata',
    'code_findings', 'code_hotspots', 'code_actions', 'code_projects', 'session_tombstones', 'secret_findings'];

  const session = (id: string, projectId: string, mtime: number) => store.setItem({
    id, sourceType: 'session', title: id, projectPath: '/home/user/code/example', projectId,
    contentPreview: '', filePath: '', mtime, extra: {},
  } as never);

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: pgAdminUrl() });
    store = await createStore(opts);
  });
  afterAll(async () => {
    for (const t of TABLES) await admin.query(`DELETE FROM ${t} WHERE tenant=$1`, [T]).catch(() => {});
    await store.close();
    await admin.end();
  });

  test('the graph counts its entities, its facts and its predicates', async () => {
    const graph = await createKnowledgeGraph(opts);
    try {
      expect(await graph.stats()).toEqual({ entities: 0, triples: 0, current_facts: 0, expired_facts: 0, relationship_types: [] });
      await graph.addTriple('api', 'uses', 'postgres');
      await graph.addTriple('api', 'uses', 'redis');
      await graph.addTriple('api', 'owned_by', 'platform', { validTo: '2020-01-01' });
      expect(await graph.stats()).toEqual({ entities: 4, triples: 3, current_facts: 2, expired_facts: 1, relationship_types: ['owned_by', 'uses'] });
    } finally { await graph.close(); }
  });

  test('a limited board keeps the open cards, and a project name matches a part of the id', async () => {
    const card = async (title: string, projectId: string, status?: 'done') => {
      const t = await store.createTeamTask({ title, projectId, createdBy: 'alice' });
      if (status) await store.updateTeamTask(t.id, { status });
      return t.id;
    };
    const open = await card('open', 'git:example.com/acme/Example-App');
    const none = await card('no project', '');
    await card('other', 'git:example.com/acme/other');
    const done = await card('done', 'git:example.com/acme/example-app', 'done');
    const ids = async (o: object) => (await store.listTeamTasks(o)).map((t) => t.id).sort();
    expect(await ids({ project: 'example-app' })).toEqual([open, none, done].sort());
    expect(await ids({ project: 'example-app', limit: 2 })).toEqual([open, none].sort());

    await store.setTeamTaskIdentities([{ id: open, identity: 'one' }, { id: none, identity: 'two' }]);
    expect((await store.getTeamTask(open))?.task.linkedFindingIdentity).toBe('one');
    expect((await store.getTeamTask(none))?.task.linkedFindingIdentity).toBe('two');
    expect((await store.getTeamTask(done))?.task.linkedFindingIdentity).toBeNull();
  });

  test('each project has the path of its newest row that has one', async () => {
    const item = (id: string, projectId: string, projectPath: string, mtime: number) => store.setItem({
      id, sourceType: 'session', title: id, projectPath, projectId, contentPreview: '', filePath: '', mtime, extra: {},
    } as never);
    await item('paths-1', 'path-a', '/home/user/code/old', 1);
    await item('paths-2', 'path-a', '/home/user/code/new', 20);
    await item('paths-3', 'path-a', '', 300);
    await item('paths-4', 'path-b', '/home/user/code/b', 4);
    await item('paths-5', 'path-c', '', 5);
    const paths = (await store.listAllProjectIdPaths()).filter((p) => p.project_id.startsWith('path-'));
    expect(paths).toEqual([
      { project_id: 'path-a', project_path: '/home/user/code/new' },
      { project_id: 'path-b', project_path: '/home/user/code/b' },
    ]);
  });

  test('a card gives its newest comments in the order in which they came', async () => {
    const card = await store.createTeamTask({ title: 'commented', projectId: '', createdBy: 'alice' });
    for (const body of ['one', 'two', 'three']) {
      await store.addTeamTaskComment(card.id, 'alice', body);
      await new Promise((r) => setTimeout(r, 2));
    }
    const bodies = async (o?: { comments?: number }) => (await store.getTeamTask(card.id, o))?.comments.map((c) => c.body);
    expect(await bodies()).toEqual(['one', 'two', 'three']);
    expect(await bodies({ comments: 2 })).toEqual(['two', 'three']);
  });

  test('an index writes only the rows that it changes', async () => {
    const projectId = 'delta';
    const finding = (title: string, line: number) => ({ category: 'complexity', severity: 'high', rule: 'r', file: 'a.ts', line, title, why: 'w' });
    const action = (title: string) => ({ pri: 1, category: 'complexity', title, fix: 'f', loc: ['a.ts:1'], agentPrompt: 'p', covers: [] });
    const index = async (findings: object[], churn: number, actions: object[]) => {
      await store.replaceCodeFindings(projectId, findings as never);
      await store.replaceCodeHotspots(projectId, [{ file: 'a.ts', churn, complexity: 4, score: 0.123456789 }, { file: 'b.ts', churn: 1, complexity: 1, score: 1 }] as never);
      await store.upsertCodeActions(projectId, actions as never);
    };
    /** The transaction that wrote each row. */
    const writers = async (table: string, name: string): Promise<Record<string, string>> => Object.fromEntries(
      (await admin.query(`SELECT ${name} AS name, xmin::text || ':' || ctid::text AS writer FROM ${table} WHERE tenant=$1 AND project_id=$2`, [T, projectId])).rows.map((r) => [r.name, r.writer]));
    const all = async () => ({ findings: await writers('code_findings', 'title'), hotspots: await writers('code_hotspots', 'file'), actions: await writers('code_actions', 'title') });

    await store.upsertCodeProject({ projectId, rootPath: '/home/user/code/delta', fileCount: 1, symbolCount: 1 } as never);
    await index([finding('one', 1), finding('two', 2)], 3, [action('x'), action('y')]);
    const first = await all();
    expect(Object.keys(first.findings).sort()).toEqual(['one', 'two']);
    await index([finding('one', 1), finding('two', 2)], 3, [action('x'), action('y')]);
    expect(await all()).toEqual(first);

    // One finding goes away, one comes, one hotspot changes and one action goes away.
    await index([finding('one', 1), finding('three', 3)], 9, [action('x')]);
    const second = await all();
    expect(Object.keys(second.findings).sort()).toEqual(['one', 'three']);
    expect(second.findings.one).toBe(first.findings.one);
    expect(second.hotspots['b.ts']).toBe(first.hotspots['b.ts']);
    expect(second.hotspots['a.ts']).not.toBe(first.hotspots['a.ts']);
    expect(second.actions).toEqual({ x: first.actions.x });

    // After a day an unchanged row gets a new time.
    await admin.query(`UPDATE code_findings SET last_seen_at = last_seen_at - 90000000 WHERE tenant=$1 AND project_id=$2 AND title='one'`, [T, projectId]);
    await index([finding('one', 1), finding('three', 3)], 9, [action('x')]);
    const seen = (await store.listCodeFindings(projectId)).find((f) => f.title === 'one');
    expect(Date.now() - (seen?.lastSeenAt ?? 0)).toBeLessThan(60_000);
  });

  test('the signals of a project hold only its own rows', async () => {
    for (const projectId of ['a', 'b']) {
      await store.upsertCodeProject({ projectId, rootPath: `/home/user/code/${projectId}`, fileCount: 1, symbolCount: 1 } as never);
    }
    await store.replaceCodeFindings('a', [
      { category: 'cycle', severity: 'low', rule: 'r', file: 'x.ts', line: 1, title: 'low' },
      { category: 'security', severity: 'critical', rule: 'r', file: 'y.ts', line: 2, title: 'critical' },
    ] as never);
    await store.replaceCodeHotspots('b', [{ file: 'z.ts', churn: 3, complexity: 4, score: 1 }] as never);
    await session('s1', 'a', 1000);
    await session('s2', 'a', 2000);
    const signals = new Map((await store.codeProjectSignals()).map((s) => [s.project.projectId, s]));
    expect(signals.get('a')?.findings.map((f) => f.title)).toEqual(['critical']);
    expect(signals.get('a')?.criticalSecurity).toBe(1);
    expect(signals.get('a')?.summary).toEqual(await store.codeFindingsSummary('a'));
    expect(signals.get('a')?.sessionIds).toEqual(['s2', 's1']);
    expect(signals.get('a')?.hotspots).toEqual([]);
    expect(signals.get('b')?.hotspots.map((h) => h.file)).toEqual(['z.ts']);
    expect(signals.get('b')?.sessionIds).toEqual([]);
  });

  describe('a read of more than 500 rows', () => {
    const N = 1_203;
    const PLAIN = { id: 'wide-7', preview: 'a, "quoted"\n{line}\\' };
    beforeAll(async () => {
      await admin.query(
        `INSERT INTO memory_metadata (tenant, id, source_type, title, project_id, content_preview, mtime, indexed_at, extra_json)
         SELECT $1, 'wide-'||g, 'plan', 'title '||g, 'git:example.com/acme/wide', CASE WHEN g=7 THEN $2 ELSE '' END, g, g, '{"n":'||g||'}'
           FROM generate_series(1, ${N}) g`, [T, PLAIN.preview]);
    });

    test('gives each row, its values and the order of the rows', async () => {
      const rows = await store.listItems('plan', 10_000);
      expect(rows.map((r) => r.mtime)).toEqual(Array.from({ length: N }, (_, i) => N - i));
      expect(rows.find((r) => r.id === PLAIN.id)).toEqual((await store.listItems('plan', 10, N - 10)).find((r) => r.id === PLAIN.id));
      expect(rows.find((r) => r.id === PLAIN.id)!.content_preview).toBe(PLAIN.preview);
    });

    test('is correct when a value holds the separator', async () => {
      await admin.query(`UPDATE memory_metadata SET title=E'a\\x1fb' WHERE tenant=$1 AND id='wide-9'`, [T]);
      const rows = await store.listItems('plan', 10_000);
      expect(rows).toHaveLength(N);
      expect(rows.find((r) => r.id === 'wide-9')!.title).toBe('a\x1fb');
    });

    test('keeps null, numbers and booleans', async () => {
      const id = await store.createTeamTask({ title: 'linked', createdBy: 'alice', linkedFindingId: 'cf_1' });
      const [card] = (await store.teamTasksByFindingIds()).filter((t) => t.id === id.id);
      expect(card).toEqual((await store.getTeamTask(id.id))!.task);
      expect(card.due).toBeNull();
    });

    test('ends a page at the limit of bytes and tells whether rows follow', async () => {
      const lines = (parts: string[]) => parts.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const first = await store.exportPage('plan', null, 0, 1);
      expect(lines(first.parts).map((r) => r.mtime)).toEqual([N]);
      expect(first.more).toBe(true);
      const seen: number[] = [];
      for (let more = true; more;) {
        const page = await store.exportPage('plan', null, seen.length, 100_000);
        seen.push(...lines(page.parts).map((r) => r.mtime));
        more = page.more;
      }
      expect(seen).toEqual(Array.from({ length: N }, (_, i) => N - i));
      // Each line holds the columns and the values of `listItems`, in the same order.
      const whole = await store.exportPage('plan', null, 0, 100_000_000);
      expect(whole).toMatchObject({ written: N, rows: N, more: false });
      const text = (await store.listItems('plan', N)).map((r) => JSON.stringify(r) + '\n').join('');
      expect(whole.parts.join('')).toBe(text);
    });
  });

  test('the board counts its cards by project, state and link', async () => {
    const projectId = 'git:example.com/acme/counts';
    await store.createTeamTask({ title: 'one', projectId, createdBy: 'alice' });
    await store.createTeamTask({ title: 'two', projectId, createdBy: 'alice' });
    await store.createTeamTask({ title: 'three', projectId, createdBy: 'alice', linkedFindingId: 'cf_2' });
    const rows = (await store.teamTaskCounts()).filter((r) => r.projectId === projectId);
    expect(rows.sort((a, b) => b.count - a.count)).toEqual([
      { projectId, status: 'todo', linked: false, count: 2 },
      { projectId, status: 'todo', linked: true, count: 1 },
    ]);
  });

  test('the findings of two secrets are the findings of these two', async () => {
    await session('leak', 'git:example.com/acme/example-app', 5);
    await admin.query(
      `INSERT INTO secret_findings (tenant, session_id, detector, rule, line, preview, scanned_at)
       SELECT $1, 'leak', 'regex', 'rule', g, 'preview-'||g, g FROM generate_series(1, 5) g`, [T]);
    const all = await store.secretFindingsByDistinctSecret();
    const two = await store.secretFindingsByDistinctSecret(undefined, ['preview-2', 'preview-4']);
    expect(two.map((s) => s.preview).sort()).toEqual(['preview-2', 'preview-4']);
    for (const secret of two) expect(secret).toEqual(all.find((s) => s.preview === secret.preview));
    await admin.query(`DELETE FROM secret_findings WHERE tenant=$1`, [T]);
  });

  test('a lifted tombstone is named, and an id with no tombstone is not', async () => {
    await store.addTombstonesMany(['gone-1', 'gone-2']);
    expect((await store.removeTombstonesMany(['gone-1', 'never'])).sort()).toEqual(['gone-1']);
    expect([...(await store.tombstonedAmong(['gone-1', 'gone-2']))]).toEqual(['gone-2']);
  });
});
