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
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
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

/* A NAME MATCHES A WHOLE WORD, NOT A PART OF ONE.
 *
 * The list holds an org and its client names, and one of them is also the
 * start of the word "incoming" in "Discord or Slack incoming-webhook URL" —
 * which sits in the copy of the Account screen's alert card. A plain
 * `includes` refused that figure for text that carries no private name at all.
 * A match must therefore not touch a letter or a digit on either side, so
 * `acme-corp` still hits inside "the acme-corp tenant" and "incoming" does not
 * hit on `acme`. */
function namePattern(word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}([^\\p{L}\\p{N}_]|$)`, 'iu');
}
const FORBIDDEN_PATTERNS = FORBIDDEN.map((word) => [word, namePattern(word)]);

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
  const target = await go();
  return write(name, target);
}

/* Write the file only when the page is the demo, holds no real data and shows
 * no panel that failed to load. `target` is a locator when the file is the
 * element and the page when the file is the window. */
async function write(name, target) {
  if (signedIn && !(await demoBar())) {
    log(`REFUSED ${name}: no demo bar on the page`);
    failed += 1;
    return;
  }
  const text = await p.evaluate(() => document.body.innerText || '');
  const hits = FORBIDDEN_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([w]) => w);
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
  const path = `${OUT}/${file}.png`;
  if (target) await p.locator(target).screenshot({ path });
  else await p.screenshot({ path, fullPage: false });
  captured += 1;
  log(`${file.padEnd(36)} captured, clean${overflow > 1 ? ` (horizontal overflow ${overflow}px)` : ''}`);
  return file;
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
 * under the question it answers — the screen the demo never had. The window
 * shot is the whole screen; the crop is the two plates only, and it is what
 * Fig. 1 on the site shows. */
async function openThread() {
  await p.goto(`${BASE}/?view=sessions`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2000);
  const row = p.locator('[data-testid="live-session-row"]').filter({ hasText: 'api-claude' }).first();
  if (await row.count()) {
    await row.click();
    await p.locator('[data-testid="session-message"]').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    await p.waitForTimeout(600);
  }
}
await shoot('sessions-thread', openThread);

/* THE TWO PLATES OF THE THREAD, EACH AT A READABLE SIZE.
 *
 * Fig. 1 of the site shows a plate of this screen, and a reader at 1440 px must
 * not zoom. The height of a glyph on the screen is `glyphPx * width / captureWidth`:
 * a 1150 CSS px plate shown at 1150 px keeps its 14 px text, and the same plate
 * shown at 575 px halves it. The site gate refuses a figure under 12 px, so each
 * capture writes the number the gate divides with, beside the file:
 * `<OUT>/<name>-<W><suffix>.json` holds `captureWidth` and `glyphPx`, and the
 * file itself is cropped to the plate, so a later reader can check the pair.
 *
 * Two plates, not one crop of both: the list of sessions and the thread pass
 * each other on a phone screen, and a reader who arrives from a search result
 * for "sessions" wants the first one at the top.
 */
async function capturePlate(name, selector, bodySelector) {
  const plate = p.locator(selector).first();
  /* A server older than this script has no plate of that name yet. That is a
   * missing figure, not a crash: say so and keep the other captures. */
  const box = await plate.boundingBox({ timeout: 10_000 }).catch(() => null);
  if (!box) {
    log(`REFUSED ${name}: the plate ${selector} is not on the page`);
    failed += 1;
    return;
  }
  const metrics = await p.evaluate((bodySel) => {
    const body = document.querySelector(bodySel);
    if (!body) return { glyphPx: 0, fontSize: 0 };
    const css = getComputedStyle(body);
    const canvas = document.createElement('canvas').getContext('2d');
    if (!canvas) return { glyphPx: 0, fontSize: 0 };
    canvas.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    /* The x-height is the shortest letter of the running text, so a heading in
     * capitals cannot stand in for text that a reader can read. */
    const t = canvas.measureText('x');
    return {
      glyphPx: Math.round((t.actualBoundingBoxAscent ?? 0) + (t.actualBoundingBoxDescent ?? 0)),
      fontSize: Math.round(Number.parseFloat(css.fontSize)),
    };
  }, bodySelector);
  const captureWidth = Math.round(box.width);
  const captureHeight = Math.round(box.height);
  if (!metrics.glyphPx) {
    log(`REFUSED ${name}: no ${bodySelector} on the page, so the glyph has no size`);
    failed += 1;
    return;
  }
  const file = await write(name, selector);
  if (!file) return;
  const record = { captureWidth, captureHeight, ...metrics };
  writeFileSync(`${OUT}/${file}.json`, `${JSON.stringify(record)}\n`);
  log(`${file}: capture ${captureWidth}x${captureHeight} CSS px, the shortest glyph is ${metrics.glyphPx} px of a ${metrics.fontSize} px font`);
}

async function captureThreadPlates() {
  await openThread();
  await capturePlate('sessions-thread-sessions', '[data-testid="sessions-plate"]', '[data-testid="live-session-row"]');
  await capturePlate('sessions-thread-messages', '[data-testid="messages-plate"]', '[data-testid="session-message-body"]');
}
await captureThreadPlates();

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

/* THE ACCOUNT SCREEN. The plan, the profile, the security cards and the
 * machines — the screens a person sees after the trial, and the ones the brief
 * had no picture of.
 *
 * The Settings screen has no figure, and it does not need one: its capabilities
 * flag is `settings: !server`, so the hosted service answers `?view=settings`
 * with the Account view, where the sync rules and the data controls live now.
 * A capture of Settings would show this same page under another name. */
await shoot('account', async () => {
  await p.goto(`${BASE}/?view=account`, { waitUntil: 'networkidle' });
  /* The page reads the shares, the sync rules and the project tree after the
   * first paint, and the machines table fills last. */
  await p.waitForTimeout(3000);
});

await b.close();
if (failed) {
  log(`\n${failed} capture(s) refused.`);
  process.exit(1);
}
log(`\nall ${captured} figures captured, clean (${WIDTH}x${HEIGHT}, ${THEME})`);
