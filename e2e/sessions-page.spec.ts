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

test('the task of a session opens on the board', async ({ page }) => {
  await page.goto('/?view=sessions&live=5b0e1c52-0000-4000-8000-000000000001');
  await page.getByTestId('live-session-detail').getByRole('button', { name: 'Move the billing worker to the queue' }).click();
  await expect(page).toHaveURL(/view=tasks/);
  await expect(page).toHaveURL(/task=1/);
});

test('an ended session says what it left open and how to continue it', async ({ page }) => {
  await page.goto('/?view=sessions&state=ended');
  const rows = page.getByTestId('live-session-row');
  await expect(rows).toHaveCount(4); // two equal runs are one row
  await expect(rows.first()).toContainText('Retry failed imports with a growing wait');
  await expect(rows.first()).toContainText('Left open: The test of the third retry fails');
  await expect(rows.filter({ hasText: 'Check the nightly backup' })).toContainText('2 times');
  await rows.first().click();
  const detail = page.getByTestId('live-session-detail');
  await expect(detail.getByRole('button', { name: 'Copy command to continue' })).toHaveAttribute('title', /^cd '.*' && claude --resume 5b0e1c52/);
  await expect(detail).toContainText('Added 6 tests');
});

test('the ended list follows the project and the tool of the address', async ({ page }) => {
  await page.goto('/?view=sessions&state=ended&project=git%3Agithub.com%2Fexample%2Fexample-app&tool=codex');
  await expect(page.getByTestId('live-session-row')).toHaveCount(1);
  await expect(page.getByTestId('sessions-view').getByLabel('Project', { exact: true })).toHaveValue('git:github.com/example/example-app');
  await page.goto('/?view=sessions&state=ended&tool=pi');
  await page.getByRole('button', { name: 'Show all projects and tools' }).click();
  await expect(page.getByTestId('live-session-row')).toHaveCount(4);
});

test('the running list follows the same filters', async ({ page }) => {
  await page.goto('/?view=sessions&project=git%3Agithub.com%2Fexample%2Fexample-docs');
  await expect(page.getByTestId('live-session-row')).toHaveCount(1);
});
