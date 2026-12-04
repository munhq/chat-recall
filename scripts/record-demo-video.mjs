/**
 * Record a product walkthrough from the DEMO account.
 *
 * The video this replaces was a screen capture of a real browser: it showed the
 * operator's ChatGPT sidebar with their own conversation titles, a private
 * conversation URL, their menu bar and their account chip. The product data in
 * it was already the demo tenant — the leak was everything AROUND the product.
 *
 * A headless recording has no chrome to leak. Same guard as the still captures:
 * it refuses to keep the file if forbidden text appears on any screen it visits.
 *
 * The script signs in through `${BASE}/demo` first, so it works against the
 * live demo with no credentials:
 *
 *   BASE=https://chatrecall.dev OUT=./shots LOOP=sessions \
 *     node scripts/record-demo-video.mjs
 *
 * LOOP=sessions records only the Sessions thread: open the screen, click the
 * api-claude session, and hold two seconds on each message. It ends under 12
 * seconds and writes a 1440-wide MP4 and a WebM, each under 1.5 MB.
 *
 * Without LOOP it records the walkthrough it always did.
 */
import { chromium } from 'playwright';
import { homedir } from 'node:os';
import { readFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const BASE = process.env.BASE || 'http://127.0.0.1:5174';
const OUT = process.env.OUT || 'out';
const THEME = process.env.THEME === 'light' ? 'light' : 'dark';
const SUFFIX = THEME === 'light' ? '-light' : '';
const LOOP = process.env.LOOP || '';
const WIDTH = Number(process.env.WIDTH || 1440);
const HEIGHT = WIDTH <= 500 ? 844 : 1000;
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const LIMIT_BYTES = 1.5 * 1024 * 1024;
mkdirSync(OUT, { recursive: true });

const LOG = process.env.LOG || join(OUT, `video-${LOOP || 'walkthrough'}-${WIDTH}${SUFFIX}.log`);
function log(line) {
  console.log(line);
  appendFileSync(LOG, `${line}\n`);
}

const namesFile = process.env.CHAT_RECALL_PRIVATE_NAMES ||
  join(homedir(), '.config', 'chat-recall', 'private-names.txt');
const FORBIDDEN = [
  homedir(), 'packages/engine/src',
  ...(existsSync(namesFile)
    ? readFileSync(namesFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : []),
];

log(`record ${LOOP || 'walkthrough'} ${WIDTH}x${HEIGHT} ${THEME} from ${BASE}`);
log(`log ${LOG}`);

const b = await chromium.launch();
const ctx = await b.newContext({
  viewport: { width: WIDTH, height: HEIGHT },
  recordVideo: { dir: OUT, size: { width: WIDTH, height: HEIGHT } },
});
await ctx.addInitScript(`try{localStorage.setItem('cr-theme','${THEME}')}catch{}`);
const p = await ctx.newPage();
/* The video file starts when the page opens, before the /demo sign-in. Trim
 * that lead-in so the clip opens on the product, and so the loop stays short. */
const recorderStart = Date.now();
let dirty = [];

/* SIGN IN ONCE. `/demo` starts a two-hour read-only session and lands on the
 * Overview. A local server without DEMO_EMAIL answers 404 there; in that case
 * continue unsigned, so the script still works against a seeded dev server. */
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
} else {
  log('no /demo session on this BASE; continuing without sign-in');
  await p.goto(`${BASE}/?view=home`, { waitUntil: 'networkidle' });
}
await p.waitForTimeout(1500);

async function check(label) {
  const t = await p.evaluate(() => document.body.innerText || '');
  const hits = FORBIDDEN.filter((w) => t.includes(w));
  if (hits.length) {
    dirty.push(`${label}: ${hits.join(', ')}`);
    log(`${label.padEnd(28)} DIRTY — ${hits.join(', ')}`);
    return false;
  }
  log(`${label.padEnd(28)} captured, clean`);
  return true;
}

async function beat(label, go, hold = 2600) {
  await go();
  await p.waitForTimeout(hold);
  await check(label);
}

const started = Date.now();
const trimStart = Math.max(0, (started - recorderStart) / 1000 - 0.3);
log(`trim ${trimStart.toFixed(1)}s of sign-in from the clip`);

if (LOOP === 'sessions') {
  await p.goto(`${BASE}/?view=sessions`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2000);
  await check('sessions');
  const row = p.locator('[data-testid="live-session-row"]').filter({ hasText: 'api-claude' }).first();
  const target = (await row.count()) ? row : p.locator('[data-testid="live-session-row"]').first();
  if (await target.count()) {
    await target.click();
    await p.waitForTimeout(2000);
    await check('thread');
    const messages = p.locator('[data-testid="session-message"]');
    const count = await messages.count();
    for (let i = 0; i < count; i += 1) {
      await messages.nth(i).scrollIntoViewIfNeeded();
      await p.waitForTimeout(2000);
      await check(`message-${i + 1}`);
      if (Date.now() - started > 10_000) break;
    }
  }
} else {
  await beat('overview',     () => p.goto(`${BASE}/?view=home`,     { waitUntil: 'networkidle' }), 3200);
  await beat('conversations',() => p.goto(`${BASE}/?view=search`,   { waitUntil: 'networkidle' }));
  await beat('one session',  async () => {
    const i = p.locator('[data-testid="session-item"]').filter({ hasText: 'timing out' }).first();
    const target = (await i.count()) ? i : p.locator('[data-testid="session-item"]').first();
    if (await target.count()) await target.click();
  }, 3600);
  await beat('projects',     () => p.goto(`${BASE}/?view=projects`, { waitUntil: 'networkidle' }));
  await beat('one project',  async () => {
    const r = p.locator('text=example-app').first();
    if (await r.count()) await r.click();
  }, 3600);
  await beat('security',     () => p.goto(`${BASE}/?view=security`, { waitUntil: 'networkidle' }), 3600);
  await beat('toolkit',      () => p.goto(`${BASE}/?view=toolkit`,  { waitUntil: 'networkidle' }), 3200);
}

const video = p.video();
await ctx.close();
await b.close();
const raw = await video.path();

if (dirty.length) {
  rmSync(raw, { force: true });
  log(`\nREFUSED — real data on screen:\n  ${dirty.join('\n  ')}`);
  process.exit(1);
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);
log(`\nrecorded ${seconds}s of clean frames`);

function ffmpeg(args) {
  const r = spawnSync(FFMPEG, args, { encoding: 'utf8' });
  if (r.status !== 0) {
    log(`ffmpeg failed: ${r.stderr || r.error || 'unknown error'}`);
    process.exit(1);
  }
}

function encode(name, extra) {
  const out = join(OUT, name);
  ffmpeg(['-y', '-ss', trimStart.toFixed(2), '-i', raw, '-an', '-vf', 'scale=1440:-2', ...extra, out]);
  const bytes = statSync(out).size;
  log(`${name.padEnd(36)} ${(bytes / 1024 / 1024).toFixed(2)} MB`);
  return { name, out, bytes };
}

/* Under 1.5 MB each. If a clip is larger, raise the CRF and try again. */
function encodeUnderLimit(make) {
  for (const crf of [30, 36, 42, 48]) {
    const result = make(crf);
    if (result.bytes <= LIMIT_BYTES) return result;
    log(`${result.name} is over 1.5 MB; re-encoding at CRF ${crf + 6}`);
  }
  return null;
}

if (LOOP === 'sessions') {
  const base = `sessions-loop-${WIDTH}${SUFFIX}`;
  const mp4 = encodeUnderLimit((crf) =>
    encode(`${base}.mp4`, ['-c:v', 'libx264', '-preset', 'veryslow', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart']),
  );
  const webm = encodeUnderLimit((crf) =>
    encode(`${base}.webm`, ['-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1']),
  );
  if (!mp4 || !webm) {
    log('one of the loop files is over 1.5 MB.');
    process.exit(1);
  }
  rmSync(raw, { force: true });
  log(`\n${base}.mp4 and ${base}.webm captured, clean`);
} else {
  renameSync(raw, join(OUT, 'walkthrough.webm'));
  log(`\nrecorded ${join(OUT, 'walkthrough.webm')}`);
}
