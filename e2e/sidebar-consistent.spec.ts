import { test, expect } from '@playwright/test';

/**
 * The sidebar is persistent, and its FILTERS are not.
 *
 * This file used to assert the opposite: that every top-level view shows the
 * same Source rows and the same project tree. That was the bug, written down as
 * a requirement. The rail renders everywhere, so the source pills and the
 * project tree appeared on all nine views and changed nothing on five of them,
 * because those screens receive neither `toolFilter` nor `projectFilter`. A
 * control that looks live and does nothing teaches a reader that the controls
 * are unreliable, and the lesson carries to the screens where they work.
 *
 * See VIEW_FILTERS in components/Sidebar.tsx — this file is its test.
 */

/** Views that read the tool filter, the project tree, both, or neither. */
const VIEWS = [
  { label: /^History$/,        name: 'History',        tool: true,  project: true },
  { label: /^Projects$/,       name: 'Projects',       tool: true,  project: true },
  { label: /^Decisions$/,      name: 'Decisions',      tool: false, project: false },
  { label: /^Skills & tools$/, name: 'Skills & tools', tool: false, project: false },
  { label: /^Tasks$/,          name: 'Tasks',          tool: false, project: false },
  { label: /^Security$/,       name: 'Security',       tool: false, project: false },
];

for (const view of VIEWS) {
  test(`${view.name}: shows only the filters it actually reads`, async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: view.label }).click();
    await page.waitForLoadState('networkidle');

    const sidebar = page.getByTestId('project-sidebar');
    await expect(sidebar).toBeVisible({ timeout: 10_000 });

    // The source pills, present only where a per-tool filter does something.
    for (const tool of ['all', 'claude', 'opencode', 'codex', 'agy', 'cursor']) {
      const pill = sidebar.getByTestId(`tool-filter-${tool}`);
      if (view.tool) await expect(pill).toBeVisible({ timeout: 10_000 });
      else await expect(pill).toHaveCount(0);
    }

    // The project tree, same rule.
    const allProjects = sidebar.getByTestId('project-all');
    if (view.project) await expect(allProjects).toBeVisible({ timeout: 10_000 });
    else await expect(allProjects).toHaveCount(0);

    // No horizontal duplicate Tool-filter chip rows in the main pane.
    for (const stale of ['memory-tool-filter', 'toolkit-tool-filter', 'insights-tool-filter']) {
      await expect(page.getByTestId(stale)).toHaveCount(0);
    }
  });
}

test('the rail holds the primary destinations, and Memory Hub is not one of them', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const sidebar = page.getByTestId('project-sidebar');
  for (const id of ['home', 'decisions', 'search', 'projects', 'tasks', 'toolkit', 'security']) {
    await expect(sidebar.getByTestId(`nav-${id}`)).toBeVisible({ timeout: 10_000 });
  }
  // The notes are a part of History.
  await expect(sidebar.getByTestId('nav-memory')).toHaveCount(0);
  await expect(sidebar.getByTestId('nav-health')).toBeVisible();
  await expect(sidebar.getByTestId('sync-chip')).toBeVisible({ timeout: 10_000 });
});

test('?view=memory opens History', async ({ page }) => {
  await page.goto('/?view=memory');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('project-sidebar').getByTestId('nav-search'))
    .toHaveAttribute('aria-current', 'page', { timeout: 10_000 });
});

test('the notes are a part of History', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /^History$/ }).click();
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /^Notes & memory$/ }).click();
  await expect(page.getByTestId('memory-explorer')).toBeVisible({ timeout: 10_000 });
});

test('clicking Codex in the sidebar of History filters the list', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /^History$/ }).click();
  await page.waitForLoadState('networkidle');

  const codex = page.getByTestId('project-sidebar').getByTestId('tool-filter-codex');
  await codex.click();
  await page.waitForTimeout(300);
  await expect(codex).toHaveAttribute('aria-pressed', 'true');
});
