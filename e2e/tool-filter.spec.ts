import { expect, test } from '@playwright/test';

const pill = (id: string) => `tool-filter-${id}`;

test('one press shows only the sessions of that tool, and one tool is on at a time', async ({ page }) => {
  await page.goto('/?view=search');
  const bar = page.getByTestId('project-sidebar');
  await expect(bar.getByTestId(pill('all'))).toHaveAttribute('aria-pressed', 'true');

  const asked = page.waitForRequest((r) => r.url().includes('/api/conversations/recent') && new URL(r.url()).searchParams.get('tool') === 'codex');
  await bar.getByTestId(pill('codex')).click();
  await asked;
  await expect(bar.locator('[data-testid^="tool-filter-"][aria-pressed="true"]')).toHaveCount(1);
  await expect(bar.getByTestId(pill('codex'))).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/tool=codex/);
});

test('the tool of the address is on after a reload, and "All tools" removes it', async ({ page }) => {
  await page.goto('/?view=search&tool=codex');
  await page.reload();
  const bar = page.getByTestId('project-sidebar');
  await expect(bar.getByTestId(pill('codex'))).toHaveAttribute('aria-pressed', 'true');
  await bar.getByTestId(pill('all')).click();
  await expect(page).not.toHaveURL(/tool=/);
});
