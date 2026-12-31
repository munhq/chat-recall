import { expect, test, type Page } from '@playwright/test';

const MATRIX = {
  skill: { 'code-review': { 'laptop:claude': 'a' }, notes: { 'laptop:claude': 'b', 'laptop:codex': 'c' } },
  mcp: {}, command: {}, agent: {}, instructions: {}, devices: ['laptop'], deviceMeta: { laptop: { lastSeenAt: Date.now(), cliVersion: null, os: null } },
  supportedTargets: Object.fromEntries(['skill', 'mcp', 'command', 'agent', 'instructions'].map((k) => [k, ['claude', 'codex']])),
};

async function open(page: Page, { query = '', gated = false } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  await page.route('**/api/toolkit/matrix', (r) => (gated ? r.fulfill({ status: 402, json: { error: 'x', feature: 'toolkit', requires: 'solo' } }) : r.fulfill({ json: MATRIX })));
  await page.route('**/api/toolkit/browse/**', (r) => r.fulfill({ json: { items: [{ id: 'a', title: 'code-review', file_path: '/home/user/.claude/skills/code-review', extra_json: JSON.stringify({ tool: 'claude', skillName: 'code-review', description: 'Lists the bugs.', syncedDeviceId: 'laptop' }) }] } }));
  await page.route('**/api/sync-intents**', (r) => {
    if (r.request().method() !== 'POST') {
      return r.fulfill({ json: { intents: sent.map((b, i) => ({ id: `i${i}`, device_id: b.deviceId, kind: b.kind, artifact_type: b.artifactType, name: b.name, from_tool: b.fromTool, to_tool: b.toTool, status: 'pending', result: null, created_at: Date.now(), updated_at: Date.now() })).reverse() } });
    }
    sent.push(r.request().postDataJSON());
    return r.fulfill({ json: { ok: true, id: `i${sent.length}` } });
  });
  await page.goto(`/?view=toolkit${query}`);
  await expect(page.getByTestId('toolkit-list')).toBeVisible();
  return sent;
}

test('one press gives a skill to a tool, and the cell shows that it waits', async ({ page }) => {
  const sent = await open(page);
  await page.getByRole('button', { name: 'Add code-review to Codex' }).click();
  await expect(page.getByRole('img', { name: 'Codex waits for it' })).toBeVisible();
  await expect(page.getByTestId('toolkit-changes')).toContainText('Add code-review to Codex on laptop');
  expect(sent).toEqual([{ kind: 'copy', artifactType: 'skill', name: 'code-review', fromTool: 'claude', toTool: 'codex', deviceId: 'laptop' }]);
});

test('a removal asks first', async ({ page }) => {
  const sent = await open(page, { query: '&item=notes' });
  await page.getByRole('button', { name: 'Remove from Codex' }).click();
  await expect(page.getByText('Remove notes from Codex?')).toBeVisible();
  expect(sent).toHaveLength(0);
  await page.getByRole('button', { name: 'Keep it' }).click();
  await expect(page.getByText('Remove notes from Codex?')).toHaveCount(0);
});

test('a plan without copies still shows the list, and no press that fails', async ({ page }) => {
  await open(page, { gated: true });
  await expect(page.getByTestId('toolkit-offer')).toContainText('Solo');
  await expect(page.getByText('code-review')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Add code-review/ })).toHaveCount(0);
});
