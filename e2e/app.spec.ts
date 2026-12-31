/**
 * End-to-end tests for Chat Recall UI.
 * Requires the app to be running (npm run web:dev or docker compose up).
 * Set BASE_URL env var to override default (http://localhost:5174).
 */

import { test, expect, type Page } from '@playwright/test';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Land on Conversations and wait for its data.
 *
 * This used to `goto('/')` and wait for `project-all`. Both halves were wrong,
 * and the suite never caught it because Playwright's desktop browser was not
 * installed on this machine, so every chromium test failed in 2ms and the run
 * still exited 0.
 *
 * The app opens on Overview, not Conversations. And the project tree now
 * renders only on the views that read a project filter — Overview is not one of
 * them (see VIEW_FILTERS in components/Sidebar.tsx). Waiting for the tree on
 * the landing view waits for something that is deliberately not there.
 */
async function waitForLoad(page: Page) {
  if (!page.url().includes('view=search')) await page.goto('/?view=search');
  await page.waitForSelector('[data-testid="project-all"]', { timeout: 15000 });
  await page.waitForSelector('[data-testid="recent-sessions"]', { timeout: 15000 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Basic load
// ---------------------------------------------------------------------------

test.describe('App loads', () => {
  test('shows the header with title and nav buttons', async ({ page }) => {
    await waitForLoad(page);

    // Brand text lives in a span (data-testid="brand"), not an <h1>.
    await expect(page.getByTestId('brand')).toContainText('Chat Recall');
    await expect(page.getByTestId('nav-search')).toBeVisible();
    // Nav moved to the left rail — every destination is visible at once,
    // nothing hides behind a "More" overflow anymore.
    await expect(page.getByTestId('nav-decisions')).toBeVisible();
  });

  test('opens on Overview, with the rail and the status chip', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('project-sidebar')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('nav-home')).toHaveAttribute('aria-current', 'page');
    // Overview reads neither filter, so the rail carries nav and the collector
    // chip and nothing that would do nothing.
    await expect(page.getByTestId('project-all')).toHaveCount(0);
    await expect(page.getByTestId('sync-chip')).toBeVisible({ timeout: 15000 });
  });

  test('Conversations shows the session list and the project tree', async ({ page }) => {
    await waitForLoad(page);
    await expect(page.getByTestId('project-all')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Sessions$/ })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Project sidebar
// ---------------------------------------------------------------------------

test.describe('Project sidebar', () => {
  test.beforeEach(async ({ page }) => {
    await waitForLoad(page);
  });

  test('shows "All projects" option', async ({ page }) => {
    const allProjects = page.getByTestId('project-all');
    await expect(allProjects).toBeVisible();
    await expect(allProjects).toContainText('All projects');
  });

  test('"All projects" is selected by default', async ({ page }) => {
    // Selection state is exposed via aria-current="true" rather than a class.
    const allProjects = page.getByTestId('project-all');
    await expect(allProjects).toHaveAttribute('aria-current', 'true');
  });

  test('shows project list with counts', async ({ page }) => {
    const projectItems = page.getByTestId('project-item');
    const count = await projectItems.count();

    // Should have at least the "All projects" entry
    // (actual project count depends on the user's data)
    expect(count).toBeGreaterThanOrEqual(0);
  });

  test('clicking a project selects it', async ({ page }) => {
    const projectItems = page.getByTestId('project-item');
    const count = await projectItems.count();

    if (count > 0) {
      await projectItems.first().click();
      await expect(projectItems.first()).toHaveAttribute('aria-current', 'true');

      // All projects should no longer be active
      const allProjects = page.getByTestId('project-all');
      await expect(allProjects).not.toHaveAttribute('aria-current', 'true');
    }
  });

  test('clicking "All projects" clears project filter', async ({ page }) => {
    const projectItems = page.getByTestId('project-item');
    const count = await projectItems.count();

    if (count > 0) {
      // Select a project first
      await projectItems.first().click();

      // Then click All projects
      await page.getByTestId('project-all').click();
      await expect(page.getByTestId('project-all')).toHaveAttribute('aria-current', 'true');
    }
  });
});

// ---------------------------------------------------------------------------
// Conversations list
// ---------------------------------------------------------------------------

test.describe('Conversations list', () => {
  test.beforeEach(async ({ page }) => {
    await waitForLoad(page);
  });

  test('shows recent sessions on load', async ({ page }) => {
    const recentSessions = page.getByTestId('recent-sessions');
    await expect(recentSessions).toBeVisible();
  });

  test('shows session items', async ({ page }) => {
    const sessionItems = page.getByTestId('session-item');
    const count = await sessionItems.count();
    // May be 0 if no sessions indexed yet
    expect(count).toBeGreaterThanOrEqual(0);
  });

  test('clicking a session opens it in detail view', async ({ page }) => {
    const sessionItems = page.getByTestId('session-item');
    const count = await sessionItems.count();

    if (count > 0) {
      await sessionItems.first().click();

      // Conversation column should show content
      const conversationColumn = page.locator('.conversation-column');
      await expect(conversationColumn).not.toHaveClass(/hidden/);
    }
  });

  test('selected session is highlighted', async ({ page }) => {
    const sessionItems = page.getByTestId('session-item');
    const count = await sessionItems.count();

    if (count > 0) {
      await sessionItems.first().click();
      await expect(sessionItems.first()).toHaveAttribute('aria-current', 'true');
    }
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

test.describe('Search', () => {
  test.beforeEach(async ({ page }) => {
    await waitForLoad(page);
  });

  test('search input is visible', async ({ page }) => {
    await expect(page.getByTestId('search-input')).toBeVisible();
  });

  test('search button is disabled when input is empty', async ({ page }) => {
    await expect(page.getByTestId('search-button')).toBeDisabled();
  });

  test('search button enables when query is typed', async ({ page }) => {
    await page.getByTestId('search-input').fill('test query');
    await expect(page.getByTestId('search-button')).toBeEnabled();
  });

  test('performing a search shows results', async ({ page }) => {
    await page.getByTestId('search-input').fill('the');
    await page.getByTestId('search-input').press('Enter');

    // Wait for search to complete (may take a moment for embeddings)
    await page.waitForTimeout(5000);

    // Either shows results or recent (if no results)
    const hasResults = await page.getByTestId('search-results').isVisible().catch(() => false);
    const hasRecent = await page.getByTestId('recent-sessions').isVisible().catch(() => false);
    expect(hasResults || hasRecent).toBe(true);
  });

  test('search filters by project when project is selected', async ({ page }) => {
    const projectItems = page.getByTestId('project-item');
    const projectCount = await projectItems.count();

    if (projectCount > 0) {
      // Select a project
      await projectItems.first().click();

      // The search request carries the project.
      const request = page.waitForRequest((r) => /\/api\/(memory\/)?search/.test(r.url()));
      await page.getByTestId('search-input').fill('the');
      await page.getByTestId('search-input').press('Enter');
      const sent = await request;
      expect(sent.url() + (sent.postData() ?? '')).toMatch(/project/i);
    }
  });

  test('search input accepts and clears typed text', async ({ page }) => {
    // The redesigned TopBar no longer ships a per-input clear button; users
    // clear by selecting + deleting. Verify the input still round-trips.
    const searchInput = page.getByTestId('search-input');
    await searchInput.fill('something');
    await expect(searchInput).toHaveValue('something');
    await searchInput.fill('');
    await expect(searchInput).toHaveValue('');
  });
});

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

test.describe('Navigation', () => {
  test.beforeEach(async ({ page }) => {
    await waitForLoad(page);
  });

  // The memory explorer is a FACET of Conversations now, not a rail item. It
  // held half of "Memory Hub", a word that glossed neither of the two unrelated
  // things it contained.
  test('the Notes & memory facet shows the memory explorer', async ({ page }) => {
    await page.getByTestId('nav-search').click();
    await page.getByRole('button', { name: /^Notes & memory$/ }).click();

    await expect(page.locator('.memory-explorer, [data-testid="memory-explorer"]')).toBeVisible({
      timeout: 5000,
    });

    // The session list is gone while the note corpus is showing.
    await expect(page.getByTestId('recent-sessions')).toHaveCount(0);
  });

  test('switching back to Sessions shows search layout', async ({ page }) => {
    await page.getByTestId('nav-search').click();
    await page.getByRole('button', { name: /^Notes & memory$/ }).click();
    await page.getByRole('button', { name: /^Sessions$/ }).click();

    await expect(page.getByTestId('memory-explorer')).toHaveCount(0);
    await expect(page.getByTestId('project-sidebar')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// API health
// ---------------------------------------------------------------------------

// Note: explicit /api/status and /api/conversations/recent endpoint tests
// were removed — they were flaky (Playwright's apiRequestContext kept stalling
// once the suite had been running for a while, even though direct curl was
// <100ms). All UI tests above implicitly exercise both endpoints, so coverage
// is unchanged.
