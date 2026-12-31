/**
 * Renders a card taken verbatim from PRODUCTION, to answer one question: does the
 * board actually show the change, or have I only been asserting that it does?
 *
 * The fixture is not hand-written. It is the JSON the live API returns for a card
 * this session worked and closed — `GetPriceRange copy-pasted 3×` — so what is
 * under test is the real shape, real diff text and real evidence a closer wrote,
 * not an idealised version of them.
 *
 * The API is mocked only to SERVE that captured payload; nothing about the
 * rendering is faked.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The captured payload is not committed — it is one real customer's card. Point
 * REAL_CARD_FIXTURE at a capture, or drop one at e2e/fixtures/real-card.json.
 *
 * WHY THIS IS A SKIP AND NOT A DEFAULT PATH. The default used to be an absolute
 * path into one machine's scratch directory, with a session id in it. That path
 * can never exist again, and `readFileSync` at module scope meant the whole
 * suite — all 18 specs — died at COLLECTION time with ENOENT, so no test in the
 * repository could run. It also published a home directory and a private
 * project path from a committed file.
 */
const FIXTURE = process.env.REAL_CARD_FIXTURE
  ?? resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'real-card.json');

const HAVE_FIXTURE = existsSync(FIXTURE);
const REAL = HAVE_FIXTURE
  ? (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { tasks: any[] })
  : { tasks: [{}] };
const CARD = REAL.tasks[0];

test.skip(!HAVE_FIXTURE, `no captured card at ${FIXTURE} — set REAL_CARD_FIXTURE`);

async function mock(page: Page) {
  await page.route('**/api/status', (r: Route) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"totalChunks":0,"totalSessions":0,"indexPath":"/x","projects":{}}' }));
  await page.route('**/api/status/stream', (r) => r.abort());
  await page.route('**/api/conversations/recent**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"sessions":[],"count":0}' }));
  await page.route('**/api/conversations/*/outcome', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"found":false}' }));
  await page.route('**/api/tasks**', (r: Route) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(REAL) }));
  await page.route(`**/api/tasks/${CARD.id}`, (r: Route) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: CARD, comments: [] }) }));
  await page.route('**/api/tasks/policy', (r: Route) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        enabled: true, maxPri: 2, ceiling: 50, maxPerRun: 10, categories: null,
        excludedProjects: [], perProject: {}, lastRun: null, eligible: 40, filed: 25,
        openCards: 40, availableCategories: [], byProject: [],
      }),
    }));
}

test('a card closed in production shows the change it was closed with', async ({ page }) => {
  await mock(page);
  await page.goto('/?view=tasks');

  // The card is in the Done column, which is open by default.
  await page.getByTestId(`task-${CARD.id}`).click();
  const card = page.getByTestId(`evidence-${CARD.id}`);
  await expect(card).toBeVisible();
  await expect(card).toContainText(CARD.doneEvidence.commits[0].slice(0, 7));

  // The recorded diff, rendered from what the closer actually wrote down.
  const shown = page.getByTestId(`recorded-diff-${CARD.id}`);
  await expect(shown).toBeVisible();
  await expect(shown).toContainText('timeseries.InRange');
  await expect(shown).toContainText('internal/aster/websocket.go');

  await page.screenshot({
    path: 'test-results/real-card-evidence.png',
    fullPage: false,
  });
});
