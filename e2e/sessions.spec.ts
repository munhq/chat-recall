#!/bin/sh
// 2>/dev/null; exec npx playwright test "$0" "$@"
/**
 * The Sessions screen: the live roster, and the mail a session sends another.
 *
 * The roster and the thread are seeded through the same API a session uses, so
 * the test proves the screen reads real rows rather than a fixture. The test
 * can also be run directly (the first two lines make this file a shell script
 * that hands itself to Playwright), which is how the issue verifier runs it.
 */
import { test, expect } from '@playwright/test';
import { ANSWER, QUESTION, seedLiveSessions } from './live-session-seed';

test('lists api-claude and api-codex and opens their 2 messages in order', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seedLiveSessions(page);

  await page.goto('/?view=sessions');
  await expect(page.getByTestId('sessions-view')).toBeVisible({ timeout: 10_000 });

  // `getByText(..., {exact:true})` needs the label to be its own text node, so
  // the row carries the label in its own span (see SessionsView).
  const rows = page.getByTestId('live-session-row');
  const claudeRow = rows.filter({ has: page.getByText('api-claude', { exact: true }) }).first();
  const codexRow = rows.filter({ has: page.getByText('api-codex', { exact: true }) }).first();
  await expect(claudeRow).toBeVisible({ timeout: 10_000 });
  await expect(codexRow).toBeVisible();

  await claudeRow.click();

  await expect(page.getByTestId('session-message')).toHaveCount(2, { timeout: 10_000 });
  // The screen renders oldest first, and each body is its own element, so this
  // compares the order the person reads, not just the presence of both.
  expect(await page.getByTestId('session-message-body').allInnerTexts()).toEqual([QUESTION, ANSWER]);
});
