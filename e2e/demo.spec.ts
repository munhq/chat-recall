/**
 * The demo journey, end to end.
 *
 * `/demo` is the first thing a visitor sees of this product, and every piece of
 * it can fail in a way that looks like success: the redirect lands on the app
 * without a session and the visitor sees an empty Overview, the bar does not
 * render so the sample data reads as their own history, a search returns
 * nothing because the demo account has no data, or a write control fails with a
 * raw 403 instead of the sentence that explains it. This spec walks the journey
 * in that order and asserts each step, because a green run of an earlier step
 * proves nothing about the next one.
 *
 * Point BASE_URL at a server that has DEMO_EMAIL set and its demo account
 * seeded (scripts/seed-demo-account.mjs). Without that the route answers 404 by
 * design — the first assertion says which of the two states the server is in.
 */

import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5000';

/** Open the demo session and wait for the app shell it redirects to. */
async function openDemo(page: Page) {
  await page.goto(`${BASE}/demo`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // The redirect may complete before or after domcontentloaded depending on how
  // fast the auth call answers, so wait for the landing state, not for an event.
  await page.waitForURL(/\/\?view=home|\/app\b/, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="brand"]', { timeout: 30_000 });
}

test.describe('the demo session', () => {
  test('/demo starts a session and lands on the Overview', async ({ page }) => {
    await openDemo(page);

    // The landing view is the Overview, not a search: the demo's first job is to
    // show what the product looks like filled in.
    expect(new URL(page.url()).searchParams.get('view')).toBe('home');

    // A session was created, or every read below would answer 401.
    const cookies = await page.context().cookies();
    const session = cookies.find((c) => /^(__Secure-)?better-auth\.session_token$/.test(c.name));
    expect(session, 'the demo redirect set no session cookie').toBeTruthy();
    expect(session!.httpOnly).toBe(true);
  });

  test('the bar says the data is a sample and offers the way out', async ({ page }) => {
    await openDemo(page);

    const bar = page.locator('[data-testid="demo-bar"]');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('This is the demo');
    await expect(bar.locator('code')).toHaveText('npx chat-recall init');
    await expect(page.locator('[data-testid="demo-copy"]')).toBeVisible();
    await expect(page.locator('[data-testid="demo-start"]')).toHaveAttribute('href', '/app');
  });

  test('a search for "pagination" returns a result that opens', async ({ page }) => {
    await openDemo(page);

    await page.fill('[data-testid="search-input"]', 'pagination');
    await page.getByTestId('search-input').press('Enter');

    const results = page.locator('[data-testid="search-results"]');
    await expect(results).toBeVisible({ timeout: 30_000 });

    const first = page.locator('[data-testid="session-item"]').first();
    await expect(first, 'the demo account has no result for "pagination"; seed it with scripts/seed-demo-account.mjs')
      .toBeVisible({ timeout: 30_000 });

    await first.click();
    await expect(page.locator('[data-testid="conversation-viewer"]')).toBeVisible({ timeout: 30_000 });
  });

  test('a write control answers with the demo message, not a bare refusal', async ({ page }) => {
    await openDemo(page);

    await page.click('[data-testid="nav-tasks"]');
    const field = page.getByLabel('New task');
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.fill('A task the demo must refuse');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();

    const err = page.locator('.cr-task-new [role="alert"]');
    await expect(err).toBeVisible({ timeout: 15_000 });
    await expect(err).toContainText('This is the demo');
    // The sentence starts a new word with a capital, so match the command case-
    // insensitively: the assertion is that the refusal names the way out.
    await expect(err).toContainText(/install chat-recall/i);
  });

  test('the demo bar survives a reload of the app shell', async ({ page }) => {
    await openDemo(page);
    await page.goto(`${BASE}/?view=home`, { waitUntil: 'domcontentloaded' });
    // The bar is not a first-load artefact: it follows the session, which the
    // cookie keeps, so a visitor who reloads cannot mistake the data for theirs.
    await expect(page.locator('[data-testid="demo-bar"]')).toBeVisible({ timeout: 30_000 });
  });
});
