import { expect, test } from '@playwright/test';

test('a question leads to the session that owes the answer', async ({ page }) => {
  await page.goto('/?view=sessions');
  await page.getByTestId('sessions-questions').getByRole('button', { name: /docs asked billing-worker/ }).click();
  await expect(page).toHaveURL(/live=/);
  await expect(page.getByTestId('session-message')).toHaveCount(3);
  await expect(page.getByTestId('session-message-body').last()).toContainText('Does the queue keep a job');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByTestId('sessions-questions')).toBeVisible();
});

test('a message goes to the open session', async ({ page }) => {
  await page.goto('/?view=sessions&live=5b0e1c52-0000-4000-8000-000000000001');
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/live-sessions/messages'));
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await page.getByLabel('Write to billing-worker').fill('Stop after the tests.');
  await page.getByRole('button', { name: 'Send message' }).click();
  expect((await sent).postDataJSON()).toEqual({ to: '5b0e1c52-0000-4000-8000-000000000001', body: 'Stop after the tests.' });
  await expect(page.getByLabel('Write to billing-worker')).toHaveValue('');
});

test('the task of a session opens on the board, and ended sessions have their own list', async ({ page }) => {
  await page.goto('/?view=sessions&state=ended');
  await expect(page.getByTestId('live-session-row')).toHaveCount(1);
  await page.goto('/?view=sessions&live=5b0e1c52-0000-4000-8000-000000000001');
  await page.getByTestId('live-session-detail').getByRole('button', { name: 'Move the billing worker to the queue' }).click();
  await expect(page).toHaveURL(/view=tasks/);
  await expect(page).toHaveURL(/task=1/);
});
