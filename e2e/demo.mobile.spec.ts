/**
 * The same demo journey on a handset.
 *
 * The demo is the one page a stranger opens from a phone more often than from a
 * laptop, and the bar is the part of it that is new chrome: a flex row of text,
 * a command and two controls. A row like that is where horizontal overflow
 * comes from — a `white-space: nowrap` command holds a min-content width wider
 * than the screen, and no breakpoint rescues a track whose minimum is wider than
 * the viewport (this is the bug that put a 531px page inside a 375px handset).
 *
 * So the assertions are the journey once, then that same page at 390px: no
 * sideways scroll, the bar visible, and the message readable without a zoom.
 *
 * Runs under the mobile-safari and mobile-chrome projects.
 */

import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5000';
const WIDTHS = [320, 360, 375, 390, 414, 430];

async function openDemo(page: Page) {
  await page.goto(`${BASE}/demo`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForURL(/\/\?view=home|\/app\b/, { timeout: 30_000 });
  // The brand is a Desktop-Chrome landmark: at handset widths both its logo and
  // its text are hidden, so the wrapper has no box and a wait on it times out.
  // Wait on the global search, which every layout keeps visible.
  await page.waitForSelector('[data-testid="search-input"]', { timeout: 30_000 });
}

/** Measure against clientWidth: under emulation the layout viewport GROWS. */
async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** Name what overflowed, so the failure is not just a number. */
async function culprits(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const limit = document.documentElement.clientWidth;
    document.querySelectorAll('*').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.right > limit + 0.5 && r.width > 0) {
        const cls = String((el as HTMLElement).className || '').trim().split(/\s+/).filter(Boolean).join('.');
        out.push(`${el.tagName.toLowerCase()}${cls ? '.' + cls : ''} right=${Math.round(r.right)}`);
      }
    });
    return out.slice(0, 5);
  });
}

test.describe('the demo session on a phone', () => {
  test('the bar is visible and the demo opens at 390px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openDemo(page);

    const bar = page.locator('[data-testid="demo-bar"]');
    await expect(bar).toBeVisible();
    // The whole sentence, not a clipped fragment: the bar must explain itself
    // without the visitor scrolling sideways to finish the line.
    await expect(bar).toContainText('Install to see your own history');
    await expect(page.locator('[data-testid="demo-start"]')).toBeVisible();
  });

  test('the bar does not push the page sideways at any handset width', async ({ page }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await openDemo(page);

      const html = await page.locator('body').innerHTML();
      expect(html.length, `the demo rendered nothing at ${width}px`).toBeGreaterThan(500);

      const overflow = await horizontalOverflow(page);
      if (overflow > 0) {
        throw new Error(
          `the demo overflows by ${overflow}px at ${width}px. ` +
          `Offending elements: ${(await culprits(page)).join(', ')}`);
      }
      expect(overflow).toBeLessThanOrEqual(0);
    }
  });

  test('a write one tap from the Overview shows the demo message at 390px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openDemo(page);

    // The nav rail is a drawer on a phone, so it is opened the way a visitor
    // opens it rather than called directly.
    await page.click('[data-testid="open-mobile-menu"]');
    await page.click('[data-testid="nav-tasks"]');

    const field = page.getByLabel('New task');
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.fill('A task the demo must refuse');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();

    const err = page.locator('.cr-task-new [role="alert"]');
    await expect(err).toBeVisible({ timeout: 15_000 });
    await expect(err).toContainText('This is the demo');

    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });
});
