/**
 * The task board's controls, driven through the browser.
 *
 * Everything under these was unit-tested and none of it was covered here, so the
 * things a person actually touches — the reason a card needs before it leaves,
 * the rules that say which findings become tasks — were only ever verified by
 * reading the code.
 *
 * All API calls are mocked: what needs proving is what the UI SENDS and SHOWS,
 * not that Express works.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

const STATUS_FIXTURE = { totalChunks: 0, totalSessions: 0, indexPath: '/tmp/fake', projects: {} };

/** A board mid-life: work earned, work the machine closed, and one open card. */
const TASKS = [
  {
    id: 't_open', projectId: 'git:h/o/example-app', title: '[high] Unwrap in start — possible panic',
    description: '', status: 'todo', assigneeSub: null, createdBy: 'auto-tasks',
    blocks: [], blockedBy: [], linkedSessionId: null, linkedFindingId: 'cf_1',
    closedReason: null, doneEvidence: null, due: null, createdAt: 1, updatedAt: 1,
  },
  {
    id: 't_done', projectId: 'git:h/o/example-app', title: '[critical] Panic in list — possible panic',
    description: '', status: 'done', assigneeSub: null, createdBy: 'auto-tasks',
    blocks: [], blockedBy: [], linkedSessionId: 'sess_1', linkedFindingId: 'cf_2',
    closedReason: null, doneEvidence: { commits: ['a1b2c3d4', 'e5f6a7b8'], files: ['src/main.rs'] },
    due: null, createdAt: 1, updatedAt: 1,
  },
  {
    id: 't_closed', projectId: 'git:h/o/example-app', title: '[medium] slice copy-pasted 3×',
    description: '', status: 'closed', assigneeSub: null, createdBy: 'auto-tasks',
    blocks: [], blockedBy: [], linkedSessionId: null, linkedFindingId: null,
    closedReason: 'the collector stopped reporting its finding', doneEvidence: null,
    due: null, createdAt: 1, updatedAt: 1,
  },
];

const POLICY = {
  enabled: true, maxPri: 2, ceiling: 50, maxPerRun: 10, categories: null,
  excludedProjects: [] as string[],
  perProject: {} as Record<string, { maxPri?: number }>,
  lastRun: { at: Date.now() - 120_000, created: 3, closed: 0, repointed: 0, backfilled: 0, reopened: 0, deduped: 0 },
  eligible: 1763, filed: 4, openCards: 50,
  availableCategories: ['clone', 'security', 'stability'],
  byProject: [{ projectId: 'git:h/o/example-app', counts: { high: 2 }, eligible: 7 }],
};

async function mockBoard(page: Page, opts: {
  onPatch?: (id: string, body: any) => void;
  onPolicyPut?: (body: any) => void;
  policy?: Partial<typeof POLICY>;
  /** Override the done card's evidence — e.g. commits with no file list. */
  doneEvidence?: { commits: string[]; files?: string[]; summary?: string };
} = {}) {
  const tasks = opts.doneEvidence
    ? TASKS.map((t) => (t.id === 't_done' ? { ...t, doneEvidence: opts.doneEvidence! } : t))
    : TASKS;
  await page.route('**/api/status', (r: Route) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(STATUS_FIXTURE) }));
  await page.route('**/api/status/stream', (r) => r.abort());
  await page.route('**/api/conversations/recent**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"sessions":[],"count":0}' }));
  await page.route('**/api/conversations/*/outcome', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"found":false}' }));

  await page.route('**/api/tasks**', (r: Route) => {
    const url = r.request().url();
    const method = r.request().method();
    const m = /\/api\/tasks\/(t_[a-z_]+)$/.exec(url.split('?')[0]);
    if (method === 'PATCH' && m) {
      const body = JSON.parse(r.request().postData() || '{}');
      opts.onPatch?.(m[1], body);
      const task = { ...tasks.find((t) => t.id === m[1]), ...body };
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task }) });
    }
    if (method === 'GET' && m) {
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: tasks.find((t) => t.id === m[1]), comments: [] }) });
    }
    if (method === 'POST') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{"comment":{}}' });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks }) });
  });

  // AFTER the catch-all on purpose: Playwright tries the most recently added
  // route first, so registering this earlier lets `**/api/tasks**` answer the
  // policy request with a task list.
  await page.route('**/api/tasks/policy', (r: Route) => {
    if (r.request().method() === 'PUT') {
      const body = JSON.parse(r.request().postData() || '{}');
      opts.onPolicyPut?.(body);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...POLICY, ...body }) });
    }
    return r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...POLICY, ...(opts.policy ?? {}) }),
    });
  });
}

async function openBoard(page: Page) {
  await page.goto('/?view=tasks');
  await expect(page.getByTestId('auto-headline')).not.toHaveText('Reading the rules…');
}

async function openTask(page: Page, id: string) {
  await openBoard(page);
  await page.getByTestId(`task-${id}`).click();
  await expect(page.getByTestId('task-detail')).toBeVisible();
}

const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const DIFF_FILE = { reverted: false, succeededEvents: 1, failedEvents: 0, initialKnown: true, events: [] };

test.describe('tasks from findings', () => {
  test('a full board says that it is paused and what to do', async ({ page }) => {
    await mockBoard(page);
    await openBoard(page);
    await expect(page.getByTestId('auto-headline')).toContainText('Paused at your limit of 50 open tasks');
    await expect(page.getByTestId('auto-sub')).toContainText('raise the limit');
  });

  test('with room left it says what it adds and what the last run did', async ({ page }) => {
    await mockBoard(page, { policy: { openCards: 12 } });
    await openBoard(page);
    await expect(page.getByTestId('auto-headline')).toContainText('critical, high and medium');
    await expect(page.getByTestId('auto-sub')).toContainText('3 added');
  });

  test('"Never" sends the project to the excluded list', async ({ page }) => {
    let put: any = null;
    await mockBoard(page, { onPolicyPut: (b) => { put = b; } });
    await openBoard(page);
    await page.getByRole('button', { name: 'Rules', exact: true }).click();
    await page.getByTestId('floor-git:h/o/example-app').selectOption('never');
    await expect.poll(() => put).not.toBeNull();
    expect(put.excludedProjects).toEqual(['git:h/o/example-app']);
  });

  test('a project gets its own rule and the shared rule stays', async ({ page }) => {
    let put: any = null;
    await mockBoard(page, { onPolicyPut: (b) => { put = b; } });
    await openBoard(page);
    await page.getByRole('button', { name: 'Rules', exact: true }).click();
    await page.getByTestId('floor-git:h/o/example-app').selectOption('0');
    await expect.poll(() => put).not.toBeNull();
    expect(put.perProject).toEqual({ 'git:h/o/example-app': { maxPri: 0 } });
    expect(put.maxPri).toBe(2);
  });

  test('a project goes back to the shared rule', async ({ page }) => {
    let put: any = null;
    await mockBoard(page, { onPolicyPut: (b) => { put = b; }, policy: { perProject: { 'git:h/o/example-app': { maxPri: 0 } } } as any });
    await openBoard(page);
    await page.getByRole('button', { name: 'Rules', exact: true }).click();
    await expect(page.getByTestId('floor-git:h/o/example-app')).toHaveValue('0');
    await page.getByTestId('floor-git:h/o/example-app').selectOption('');
    await expect.poll(() => put).not.toBeNull();
    expect(put.perProject).toEqual({ 'git:h/o/example-app': null });
  });

  test('an excluded project comes back and the other one stays excluded', async ({ page }) => {
    let put: any = null;
    await mockBoard(page, { onPolicyPut: (b) => { put = b; }, policy: { excludedProjects: ['git:h/o/example-app', 'git:h/o/other'] } });
    await openBoard(page);
    await page.getByRole('button', { name: 'Rules', exact: true }).click();
    await expect(page.getByTestId('floor-git:h/o/other')).toHaveValue('never');
    await page.getByTestId('floor-git:h/o/example-app').selectOption('');
    await expect.poll(() => put).not.toBeNull();
    expect(put.excludedProjects).toEqual(['git:h/o/other']);
  });
});

test.describe('a task that leaves the board', () => {
  const STATUS = 'Status of [high] Unwrap in start — possible panic';

  test('a close asks for a reason and sends it', async ({ page }) => {
    const patches: Array<{ id: string; body: any }> = [];
    await mockBoard(page, { onPatch: (id, body) => patches.push({ id, body }) });
    await openTask(page, 't_open');
    await page.getByLabel(STATUS).selectOption('closed');
    await expect(page.getByTestId('reason-prompt')).toBeVisible();
    expect(patches).toHaveLength(0);
    await expect(page.getByTestId('reason-confirm')).toBeDisabled();
    await page.getByTestId('reason-input').fill('superseded by the roll-up card');
    await page.getByTestId('reason-confirm').click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0].id).toBe('t_open');
    expect(patches[0].body).toMatchObject({ status: 'closed', closedReason: 'superseded by the roll-up card' });
  });

  test('"Cancel" changes nothing', async ({ page }) => {
    const patches: unknown[] = [];
    await mockBoard(page, { onPatch: (id, body) => patches.push({ id, body }) });
    await openTask(page, 't_open');
    await page.getByLabel(STATUS).selectOption('rejected');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('reason-prompt')).toHaveCount(0);
    expect(patches).toHaveLength(0);
  });

  test('a rejection keeps its reason as a comment', async ({ page }) => {
    const patches: Array<{ id: string; body: any }> = [];
    let comments = 0;
    await mockBoard(page, { onPatch: (id, body) => patches.push({ id, body }) });
    page.on('request', (r) => { if (r.method() === 'POST' && /\/comments$/.test(r.url())) comments++; });
    await openTask(page, 't_open');
    await page.getByLabel(STATUS).selectOption('rejected');
    await page.getByTestId('reason-input').fill('versioned artifacts, duplication is deliberate');
    await page.getByTestId('reason-confirm').click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0].body.status).toBe('rejected');
    await expect.poll(() => comments).toBe(1);
  });

  test('a person cannot set "Done" or "In progress"', async ({ page }) => {
    await mockBoard(page);
    await openTask(page, 't_open');
    const options = await page.getByLabel(STATUS).locator('option').allTextContents();
    expect(options).toEqual(['To do', 'Closed', 'Rejected']);
  });
});

test.describe('what a task shows', () => {
  test('the board counts the proof of a finished task and says why a closed one stopped', async ({ page }) => {
    await mockBoard(page);
    await openBoard(page);
    await expect(page.getByTestId('column-done').getByTestId('proof-t_done')).toHaveText('2 commits, 1 file');
    await expect(page.getByTestId('column-cancelled').getByTestId('task-t_closed')).toContainText('the collector stopped reporting its finding');
  });

  test('a finished task shows the changed lines of its own files only', async ({ page }) => {
    await mockBoard(page);
    await page.route('**/api/conversations/*/diff**', (r) => r.fulfill(json({
      sessionId: 'sess_1', projectPath: '/x', totalLinesAdded: 4, totalLinesRemoved: 1,
      files: [
        { ...DIFF_FILE, file: 'src/main.rs', diff: '@@ -1 +1 @@\n-panic!()\n+return Err(e)', linesAdded: 4, linesRemoved: 1 },
        { ...DIFF_FILE, file: 'docs/other.md', diff: 'not this card', linesAdded: 9, linesRemoved: 0 },
      ],
    })));
    await openTask(page, 't_done');
    const change = page.getByTestId('evidence-t_done');
    await expect(change).toContainText('a1b2c3d4');
    await expect(change).not.toContainText('docs/other.md');
    await change.getByText('src/main.rs').click();
    await expect(change).toContainText('return Err(e)');
  });

  test('a task that names no file does not claim the changes of the conversation', async ({ page }) => {
    await mockBoard(page, { doneEvidence: { commits: [] } });
    let asked = 0;
    await page.route('**/api/conversations/*/diff**', (r) => { asked++; return r.fulfill(json({ files: [] })); });
    await openTask(page, 't_done');
    await expect(page.getByTestId('evidence-t_done')).toContainText('does not say which files it changed');
    expect(asked).toBe(0);
  });

  test('a named commit gets its title and its line counts from git', async ({ page }) => {
    await mockBoard(page, { doneEvidence: { commits: ['08da6d9'], files: ['src/base64.rs'] } });
    await page.route('**/api/conversations/*/commits**', (r) => r.fulfill(json({
      sessionId: 'sess_1', startMs: 0, endMs: 1, totalCommits: 1,
      repos: [{ repo: '/repo', repoName: 'example', commits: [{
        repo: '/repo', repoName: 'example', sha: '08da6d9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortSha: '08da6d9', authorIso: '', authorName: 'x',
        subject: 'core: one base64, not two copies', body: '', files: ['src/base64.rs'], linesAdded: 88, linesRemoved: 46, matchedSessionFiles: [],
      }] }],
    })));
    await page.route('**/api/conversations/*/diff**', (r) => r.fulfill(json({ files: [] })));
    await openTask(page, 't_done');
    const change = page.getByTestId('evidence-t_done');
    await expect(change).toContainText('core: one base64, not two copies');
    await expect(change).toContainText('+88');
    await expect(change).toContainText('src/base64.rs');
  });

  test('the recorded change shows with no other request', async ({ page }) => {
    await mockBoard(page, { doneEvidence: {
      diff: '--- a/src/base64.rs\n+++ b/src/base64.rs\n@@ -1 +1 @@\n-let mut result = String::new();\n+let mut result = String::with_capacity(n);',
      summary: 'extracted to one module',
    } as any });
    let asked = 0;
    await page.route('**/api/conversations/*/diff**', (r) => { asked++; return r.fulfill(json({ files: [] })); });
    await openTask(page, 't_done');
    const shown = page.getByTestId('recorded-diff-t_done');
    await expect(shown).toContainText('String::with_capacity(n)');
    await expect(shown).toContainText('src/base64.rs');
    expect(asked).toBe(0);
  });
});
