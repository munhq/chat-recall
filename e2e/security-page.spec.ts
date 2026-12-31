import { expect, test, type Page } from '@playwright/test';

const secret = (preview: string, rule: string, more = {}) => ({
  preview, rules: [{ detector: 'builtin', rule }], detectors: ['builtin'],
  sessions: [{ sessionId: 's-demo-1', project: '/home/user/code/example-app', lines: [40, 41] }],
  sessionCount: 1, occurrences: 2, firstSeen: 1, lastSeen: 1, verified: null, dismissal: null, ...more,
});

async function open(page: Page, query = '') {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  await page.route('**/api/secrets/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/api/secrets', '');
    if (req.method() === 'POST') {
      sent.push({ path, body: req.postDataJSON() });
      return route.fulfill({ json: { ok: true, id: 1, queued: true, open: 2 } });
    }
    if (path === '/distinct') return route.fulfill({ json: { secrets: [secret('demo…aaaa', 'env-secret'), secret('demo…bbbb', 'aws-access-token', { verified: true }), secret('demo…cccc', 'generic-api-key')], dismissedCount: 0 } });
    if (path === '/rules') return route.fulfill({ json: { rules: [{ id: 1, name: 'Example rule', regex: 'ex_[a-z]+', severity: 'high', description: null, enabled: 1, redact: 0, updated_at: 1 }] } });
    if (path === '/by-rule') return route.fulfill({ json: { rules: [] } });
    return route.fallback();
  });
  await page.goto(`/?view=security${query}`);
  await expect(page.getByTestId('security-page')).toBeVisible();
  return sent;
}

test('the secret that still works is first, and a weak match waits behind its filter', async ({ page }) => {
  await open(page);
  const rows = page.locator('.cr-find-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Still works');
  await page.getByRole('button', { name: /Probably not a secret/ }).click();
  await expect(rows).toHaveCount(1);
  expect(page.url()).toContain('severity=noise');
});

test('a replaced secret leaves the list, and Undo brings it back', async ({ page }) => {
  const sent = await open(page);
  await page.locator('.cr-find-row').first().click();
  await page.getByRole('button', { name: 'I replaced it' }).click();
  await expect(page.locator('.cr-find-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.cr-find-row')).toHaveCount(2);
  expect(sent.map((s) => [s.path, s.body.preview, s.body.status])).toEqual([['/dismiss', 'demo…bbbb', 'rotated'], ['/undismiss', 'demo…bbbb', undefined]]);
});

test('a line opens the transcript of its conversation', async ({ page }) => {
  await open(page);
  await page.locator('.cr-find-row').first().click();
  await page.getByRole('button', { name: 'Line 40' }).click();
  await expect(page.getByTestId('conversation-full')).toBeVisible();
  expect(page.url()).toContain('tab=full');
});

test('a rule is saved with real booleans, because the server reads only those', async ({ page }) => {
  const sent = await open(page, '&show=rules');
  await page.getByRole('button', { name: 'Edit Example rule' }).click();
  await page.getByText('Use this rule').click();
  await page.getByText('Hide what it matches before a computer syncs').click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('rule-form')).toHaveCount(0);
  expect(sent.at(-1)?.body).toMatchObject({ id: 1, enabled: false, redact: true });
});
