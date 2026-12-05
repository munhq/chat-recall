/**
 * Capture the marketing figures from the DEMO account.
 *
 * The figures on chatrecall.dev were once taken from the maintainer's own
 * machine. One of them published 8392 real findings and the last four
 * characters of three live keys; another published 147 real session titles,
 * real internal file paths and a real knowledge graph. This script exists so
 * that never has to happen again: it drives the demo tenant only, and it
 * REFUSES to write a file if anything on the page looks like real data.
 *
 * It signs in through `${BASE}/demo` first, so the same command works against
 * the live demo with no credentials:
 *
 *   BASE=https://chatrecall.dev OUT=./shots WIDTH=1440 THEME=dark \
 *     node scripts/capture-demo-figures.mjs
 *
 * Capture every screen at 1440 px and at 390 px, in both themes:
 *
 *   for w in 1440 390; do for t in dark light; do
 *     BASE=https://chatrecall.dev OUT=./shots WIDTH=$w THEME=$t \
 *       node scripts/capture-demo-figures.mjs
 *   done; done
 *
 * The script writes one log per width and theme next to the shots. A shot that
 * holds real data is not written, and the script exits 1.
 */
import { chromium } from 'playwright';
import { mkdirSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:5174';
const OUT = process.env.OUT || 'shots';
/* The app ignores prefers-color-scheme and reads its own key, so a context
 * colorScheme alone yields two identical captures and a false pass. Set the
 * key the app actually reads. */
const THEME = process.env.THEME === 'light' ? 'light' : 'dark';
const SUFFIX = THEME === 'light' ? '-light' : '';
/* WIDTH is the CSS width. The files keep the 2x pixel density of the earlier
 * figures, so a 1440 shot is 2880 px wide on disk and the site can derive its
 * 1600w and 800w copies by downscale. */
const WIDTH = Number(process.env.WIDTH || 1440);
const HEIGHT = WIDTH <= 500 ? 844 : 1000;
const LOG = process.env.LOG || join(OUT, `capture-${WIDTH}${SUFFIX}.log`);
mkdirSync(OUT, { recursive: true });

function log(line) {
  console.log(line);
  appendFileSync(LOG, `${line}\n`);
}

/* WHAT COUNTS AS REAL DATA ON THE PAGE.
 *
 * Derived at run time, never written down. An earlier version of this file
 * listed the operator's org and client names literally so it could refuse them
 * — which published exactly the strings it existed to keep out, and the
 * pre-commit hook refused the commit. A guard that leaks what it guards is
 * worse than no guard, because it looks careful.
 *
 * So: the home directory comes from the environment, and any extra names come
 * from a file outside the repository. A machine without that file still gets
 * the structural checks, which are the ones that catch a capture taken from a
 * real account by mistake. */
const extraNamesFile =
  process.env.CHAT_RECALL_PRIVATE_NAMES ||
  join(homedir(), '.config', 'chat-recall', 'private-names.txt');

const FORBIDDEN = [
  homedir(),                       // the capture ran against a real machine
  'packages/engine/src',           // this product's own source tree
  ...(existsSync(extraNamesFile)
    ? readFileSync(extraNamesFile, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : []),
];

log(`capture ${WIDTH}x${HEIGHT} ${THEME} from ${BASE}`);
log(`log ${LOG}`);

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 2 });
await ctx.addInitScript(`try{localStorage.setItem('cr-theme','${THEME}')}catch{}`);
const p = await ctx.newPage();

/* SIGN IN ONCE. `/demo` starts a two-hour read-only session and lands on the
 * Overview. Every published figure is of the demo, and the demo bar is what
 * tells a reader that — so a run that cannot sign in stops here. A local server
 * without DEMO_EMAIL answers 404 there; set ALLOW_ANONYMOUS=1 to capture from a
 * seeded dev server without the bar (an unpublished check, never a figure). */
const ALLOW_ANONYMOUS = process.env.ALLOW_ANONYMOUS === '1';
let signedIn = false;
try {
  await p.goto(`${BASE}/demo`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await p.waitForLoadState('networkidle').catch(() => {});
  await p.waitForTimeout(2000);
  /* The cookie is the reliable signal; a redirect can still be in flight when
   * the body is read, which threw the old check into its catch. */
  signedIn = (await ctx.cookies()).some((c) => /session_token/i.test(c.name));
  if (!signedIn) {
    const seen = await p.evaluate(() => document.body.innerText || '').catch(() => '');
    signedIn =
      /This is the demo/i.test(seen) ||
      (await p.locator('[data-testid="demo-bar"]').count().catch(() => 0)) > 0;
  }
} catch {
  signedIn = false;
}
if (signedIn) {
  log('signed in through /demo');
} else if (ALLOW_ANONYMOUS) {
  log('no /demo session on this BASE; continuing without sign-in (ALLOW_ANONYMOUS=1)');
  await p.goto(`${BASE}/?view=home`, { waitUntil: 'networkidle' });
} else {
  log(`REFUSED: no /demo session on ${BASE}, so no capture carries the demo bar`);
  await b.close();
  process.exit(1);
}
await p.waitForTimeout(1500);

let failed = 0;
let captured = 0;

/* The bar mounts after `/api/capabilities` answers, so a screenshot taken on a
 * fixed sleep can catch the page before it — which published an anonymous
 * overview with a bare "U" avatar. Wait for the bar itself. */
async function demoBar() {
  const bar = p.locator('[data-testid="demo-bar"]').first();
  await bar.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
  return (await p.locator('[data-testid="demo-bar"]').count()) > 0;
}

async function shoot(name, go) {
  await go();
  if (signedIn && !(await demoBar())) {
    log(`REFUSED ${name}: no demo bar on the page`);
    failed += 1;
    return;
  }
  const text = await p.evaluate(() => document.body.innerText || '');
  const hits = FORBIDDEN.filter((w) => text.includes(w));
  if (hits.length) {
    log(`REFUSED ${name}: real data on the page — ${hits.join(', ')}`);
    failed += 1;
    return;
  }
  /* A thread that did not load is a defect, not a figure. The plate says so in
   * its caption and in its body, and an earlier capture published both. */
  const unloaded = /did not load|getLiveSession failed/i.test(text);
  if (unloaded) {
    log(`REFUSED ${name}: a panel on the page reports that it did not load`);
    failed += 1;
    return;
  }
  /* A horizontal scrollbar means the shot cuts text at the right edge. Keep the
   * capture and say so, so the review sees the defect. */
  const overflow = await p.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const file = `${name}-${WIDTH}${SUFFIX}`;
  await p.screenshot({ path: `${OUT}/${file}.png`, fullPage: false });
  captured += 1;
  log(`${file.padEnd(36)} captured, clean${overflow > 1 ? ` (horizontal overflow ${overflow}px)` : ''}`);
}

await shoot('overview', async () => {
  await p.goto(`${BASE}/?view=home`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2500);
});

await shoot('decisions', async () => {
  await p.goto(`${BASE}/?view=decisions`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2500);
});

await shoot('tasks', async () => {
  await p.goto(`${BASE}/?view=tasks`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2500);
});

/* THE SESSIONS THREAD. Two sessions addressing each other, and the answer
 * under the question it answers — the screen the demo never had. */
await shoot('sessions-thread', async () => {
  await p.goto(`${BASE}/?view=sessions`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2000);
  const row = p.locator('[data-testid="live-session-row"]').filter({ hasText: 'api-claude' }).first();
  if (await row.count()) {
    await row.click();
    await p.locator('[data-testid="session-message"]').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    await p.waitForTimeout(600);
  }
});

await shoot('project-overview', async () => {
  await p.goto(`${BASE}/?view=projects`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1500);
  const row = p.locator('text=example-app').first();
  if (await row.count()) {
    await row.click();
    await p.waitForTimeout(2500);
  }
});

/* THE TOOLKIT MATRIX. Skills, MCPs and commands against every tool on every
 * machine, which is the one capability the storefront never showed. The
 * Coverage tab is the default, so no click is needed — but the matrix loads its
 * devices after the page settles, hence the longer wait. */
await shoot('toolkit-coverage', async () => {
  await p.goto(`${BASE}/?view=toolkit`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(3000);
});

await shoot('security-scans', async () => {
  await p.goto(`${BASE}/?view=security`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2500);
});

await shoot('conversation-overview', async () => {
  await p.goto(`${BASE}/?view=search`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2000);
  const item = p.locator('[data-testid="session-item"]').filter({ hasText: 'timing out' }).first();
  const target = (await item.count()) ? item : p.locator('[data-testid="session-item"]').first();
  if (await target.count()) {
    await target.click();
    await p.waitForTimeout(3000);
  }
});

await b.close();
if (failed) {
  log(`\n${failed} capture(s) refused.`);
  process.exit(1);
}
log(`\nall ${captured} figures captured, clean (${WIDTH}x${HEIGHT}, ${THEME})`);
