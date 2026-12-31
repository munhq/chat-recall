import { expect, test } from '@playwright/test';

test('a changed rule is sent with the rules that stay the same', async ({ page }) => {
  await page.goto('/?view=settings');
  await page.getByTestId('settings-kinds').getByRole('switch', { name: /^Prompt history/ }).click();
  await expect(page.getByText('Changes not saved')).toBeVisible();
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/sync-config'));
  await page.getByTestId('settings-save').click();
  const body = (await sent).postDataJSON();
  expect(body.excludeKinds.sort()).toEqual(['history', 'paste']);
  expect(body.excludeTools).toEqual(['hermes']);
  expect(body.excludeProjects).toEqual(['/home/user/code/client-work']);
});

test('a new folder waits until the person decides', async ({ page }) => {
  await page.goto('/?view=settings');
  const asked = page.getByTestId('settings-new-folders');
  await expect(asked).toContainText('/home/user/.claude-work');
  await asked.getByRole('button', { name: 'Sync it' }).click();
  await expect(asked).toHaveCount(0);
  await expect(page.getByTestId('settings-folders').getByRole('switch', { name: /\.claude-work/ })).toBeChecked();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(asked).toBeVisible();
});

test('a project is deleted only after a second click, and its sync stops', async ({ page }) => {
  await page.goto('/?view=settings&show=stored');
  const plate = page.getByTestId('settings-delete-project');
  await plate.getByLabel('Project to delete').selectOption({ index: 1 });
  const calls: string[] = [];
  page.on('request', (r) => { if (/\/api\/(data|sync-config)/.test(r.url()) && r.method() !== 'GET') calls.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await plate.getByRole('button', { name: 'Delete the project' }).click();
  expect(calls).toEqual([]);
  await plate.getByRole('button', { name: 'Yes, delete them' }).click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls[0]).toBe('POST /api/sync-config');
});

test('a time limit that deletes something needs a tick first', async ({ page }) => {
  await page.goto('/?view=settings&show=stored');
  const plate = page.getByTestId('settings-retention');
  await plate.getByLabel('Delete after').fill('30');
  await expect(plate).toContainText('87 conversations');
  const save = plate.getByRole('button', { name: 'Save' });
  await expect(save).toBeDisabled();
  await plate.getByLabel('Delete them').check();
  await expect(save).toBeEnabled();
});

test('the alert address is saved', async ({ page }) => {
  await page.goto('/?view=settings&show=alerts');
  await page.getByLabel('Webhook address').fill('https://discord.com/api/webhooks/example');
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/account/alerts'));
  await page.getByTestId('settings-alerts').getByRole('button', { name: 'Save' }).click();
  expect((await sent).postDataJSON()).toEqual({ webhookUrl: 'https://discord.com/api/webhooks/example' });
});
