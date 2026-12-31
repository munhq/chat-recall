import { expect, test } from '@playwright/test';

test('each member shows with their projects, and a project opens', async ({ page }) => {
  await page.goto('/?view=team');
  const members = page.getByTestId('team-member');
  await expect(members).toHaveCount(2);
  await expect(members.first()).toContainText('You');
  await members.first().getByRole('button', { name: /example-app/ }).first().click();
  await expect(page).toHaveURL(/view=projects/);
});

test('the period is in the URL and goes to the server', async ({ page }) => {
  await page.goto('/?view=team');
  const asked = page.waitForRequest((r) => {
    const since = Number(new URL(r.url()).searchParams.get('since'));
    return r.url().includes('/api/activity') && Math.round((Date.now() - since) / 86_400_000) === 7;
  });
  await page.getByRole('button', { name: '7 days' }).click();
  await asked;
  await expect(page).toHaveURL(/period=7/);
});

test('you can stop only your own sharing', async ({ page }) => {
  await page.goto('/?view=team');
  const shares = page.getByTestId('team-shares');
  await expect(shares.getByRole('button', { name: /^Stop sharing/ })).toHaveCount(1);
  const sent = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().endsWith('/api/shares'));
  await shares.getByRole('button', { name: 'Stop sharing example-app' }).click();
  expect((await sent).postDataJSON()).toEqual({ project_id: 'example-app' });
});

test('an invitation link opens the page to join', async ({ page }) => {
  await page.goto('/?view=team');
  await page.getByRole('button', { name: 'Make an invitation link' }).click();
  const link = await page.getByTestId('team-invite').locator('code').innerText();
  await page.goto(link);
  await expect(page.getByTestId('team-join')).toBeVisible();
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/team/join'));
  await page.getByRole('button', { name: 'Join the team' }).click();
  expect((await sent).postDataJSON()).toEqual({ inviteToken: 'demo-invitation' });
  await expect(page.getByTestId('team-member')).toHaveCount(2);
});
