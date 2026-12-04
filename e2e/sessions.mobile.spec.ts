#!/bin/sh
// 2>/dev/null; exec npx playwright test "$0" "$@"
/**
 * The Sessions screen on a phone. The roster drops Project and Last seen at
 * this width, the message header wraps, and the page itself must not pan: a
 * page 156px wider than its screen is how this app shipped once before.
 */
import { test, expect } from '@playwright/test';
import { ANSWER, QUESTION, seedLiveSessions } from './live-session-seed';

test.use({ viewport: { width: 390, height: 844 } });

test('at 390 px the roster and the 2 messages fit without sideways scroll', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seedLiveSessions(page);

  await page.goto('/?view=sessions');
  await expect(page.getByTestId('sessions-view')).toBeVisible({ timeout: 10_000 });

  const rows = page.getByTestId('live-session-row');
  const claudeRow = rows.filter({ has: page.getByText('api-claude', { exact: true }) }).first();
  const codexRow = rows.filter({ has: page.getByText('api-codex', { exact: true }) }).first();
  await expect(claudeRow).toBeVisible({ timeout: 10_000 });
  await expect(codexRow).toBeVisible();

  await claudeRow.click();
  await expect(page.getByTestId('session-message')).toHaveCount(2, { timeout: 10_000 });
  await expect(page.getByTestId('session-message-body').first()).toHaveText(QUESTION);
  await expect(page.getByTestId('session-message-body').nth(1)).toHaveText(ANSWER);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page does not scroll sideways').toBeLessThanOrEqual(1);
});
