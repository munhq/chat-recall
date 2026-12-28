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
    'code_findings', 'code_hotspots', 'code_actions', 'code_projects', 'session_tombstones'];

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
    expect(signals.get('a')?.findings.map((f) => f.title)).toEqual(['critical', 'low']);
    expect(signals.get('a')?.summary).toEqual(await store.codeFindingsSummary('a'));
    expect(signals.get('a')?.sessionIds).toEqual(['s2', 's1']);
    expect(signals.get('a')?.hotspots).toEqual([]);
    expect(signals.get('b')?.hotspots.map((h) => h.file)).toEqual(['z.ts']);
    expect(signals.get('b')?.sessionIds).toEqual([]);
  });

  test('a lifted tombstone is named, and an id with no tombstone is not', async () => {
    await store.addTombstonesMany(['gone-1', 'gone-2']);
    expect((await store.removeTombstonesMany(['gone-1', 'never'])).sort()).toEqual(['gone-1']);
    expect([...(await store.tombstonedAmong(['gone-1', 'gone-2']))]).toEqual(['gone-2']);
  });
});
