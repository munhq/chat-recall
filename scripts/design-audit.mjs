#!/usr/bin/env node
/**
 * THE DESIGN AUDIT (app edition).
 *
 * It opens the screens that the app edition renders, in light and in dark, on a
 * desktop and on a phone. For each screen it measures the design rules in
 * `design-audit-lib.mjs` (no overlap, no lost control, no unreadable text) and
 * it writes one full-size image per screen, plus one contact sheet per theme.
 *
 * It serves the built client itself, so a check needs no server and no network.
 * The demo corpus in `design-audit-fixtures.mjs` answers every API route, so the
 * screens show their real layout and not an error state.
 *
 * ENV
 *   DIST    folder of the built client   (default packages/server/client/dist)
 *   OUT     folder for the images        (default docs/media/design)
 *   THEMES  light,dark                   (default light,dark)
 *   DEVICES desktop,mobile               (default desktop,mobile)
 *   ONLY    comma list of screen slugs   (default all)
 *   PORT    port of the local server     (default 0 = an ephemeral port)
 *
 * The exit code is 1 when any screen breaks a rule. The failing screen and the
 * broken rule are printed, so a reader of the log knows what to fix.
 */
import { AUDIT } from './design-audit-lib.mjs';
import { installRoutes } from './design-audit-fixtures.mjs';
import { launch } from './design-audit-shot.mjs';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, normalize, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const DIST = resolve(process.env.DIST ?? 'packages/server/client/dist');
const OUT = resolve(process.env.OUT ?? 'docs/media/design');
const THEMES = (process.env.THEMES ?? 'light,dark').split(',').map((s) => s.trim()).filter(Boolean);
const DEVICES = (process.env.DEVICES ?? 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean);
const ONLY = (process.env.ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 900);
const WAIT_MS = Number(process.env.WAIT_MS ?? 20000);
const QUALITY = Number(process.env.QUALITY ?? 78);

/** A screen is a URL, a marker that proves the screen is up, and optional clicks. */
const SCREENS = [
  { slug: 'home', title: 'Home', path: '/?view=home', wait: '[data-testid="week-strip"]' },
  { slug: 'security', title: 'Security', path: '/?view=security', wait: '[data-testid="account-recs"]' },
  { slug: 'conversations', title: 'Conversations', path: '/?view=search', wait: '[data-testid="session-item"]' },
  {
    slug: 'conversation', title: 'Conversation', path: '/?view=search',
    wait: '[data-testid="session-item"]', click: '[data-testid="session-item"]',
    then: '[data-testid="conversation-viewer"]',
  },
  {
    slug: 'notes', title: 'Notes and memory', path: '/?view=search',
    wait: 'text=Notes & memory', clickText: 'Notes & memory',
    then: '[data-testid="memory-explorer"]',
  },
  { slug: 'projects', title: 'Projects', path: '/?view=projects', wait: 'text=Active repositories' },
  {
    slug: 'project', title: 'Project workspace', path: '/?view=projects',
    wait: '[data-testid="project-item"]', click: '[data-testid="project-item"]',
    then: '[title="Back to overview"]', desktopOnly: true,
  },
  { slug: 'team', title: 'Team', path: '/?view=team', wait: 'h1:has-text("Team")' },
  { slug: 'connect', title: 'Connect a machine', path: '/?view=connect', wait: 'text=Paste this token in your terminal' },
  { slug: 'settings', title: 'Settings', path: '/?view=settings', wait: '[data-testid="settings-dialog"]' },
  {
    slug: 'admin', title: 'Admin console', path: '/?view=home',
    wait: '[data-testid="open-admin"]', click: '[data-testid="open-admin"]',
    then: 'h2:has-text("Admin Console")',
  },
  { slug: 'health', title: 'System health', path: '/?view=home', wait: '[data-testid="sync-chip"]', click: '[data-testid="sync-chip"]', then: 'h1:has-text("System health")', desktopOnly: true },
];

const DEVICE_SPECS = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Serve the built client. An unknown path falls back to index.html, which is
 * what the app needs for its views. It listens on the loopback interface only.
 */
function serve(root, port) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let file = normalize(join(root, decodeURIComponent(url.pathname)));
    if (!file.startsWith(root)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) file = join(root, 'index.html');
    if (!existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, fail) => {
    server.on('error', fail);
    server.listen(port, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

/** Elements whose centre is covered by something else are controls the user cannot reach. */
const OCCLUSION = () => {
  const sel = 'button, a[href], input, select, textarea, [role="button"], [data-testid="session-item"]';
  const overlay = (el) => el.closest('[role="dialog"], [aria-modal="true"], [data-testid="settings-dialog"], .cr-modal, aside, nav');
  const name = (el) => {
    const id = el.getAttribute('data-testid');
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 28);
    return id ? `${el.tagName.toLowerCase()}[${id}]` : `${el.tagName.toLowerCase()}${text ? `(${text})` : ''}`;
  };
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    if (overlay(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) continue;
    if (r.bottom < 0 || r.top > window.innerHeight) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0' || cs.pointerEvents === 'none') continue;
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit === el || el.contains(hit) || hit.contains(el)) continue;
    if (overlay(hit)) continue;
    out.push({ control: name(el), coveredBy: name(hit) });
    if (out.length >= 12) break;
  }
  return out;
};

const ERROR_TEXT = /Failed to load[^\n]{0,60}|Could not [a-z ]{0,30}: [^\n]{0,40}|Something went wrong[^\n]{0,40}/i;

function failuresOf(result) {
  const f = [];
  if (result.notRendered) f.push(`NOT RENDERED (${result.notRendered})`);
  if (result.error) f.push(`ERROR STATE: ${result.error}`);
  for (const c of result.audit?.contrast ?? []) f.push(`contrast ${c.ratio}:1 ${c.where} "${c.text}"`);
  for (const s of result.audit?.small ?? []) {
    const name = s.cls ? `${s.tag}.${String(s.cls).split(/\s+/)[0]}` : s.tag;
    f.push(`text ${s.fs}px ${name} "${s.txt}"`);
  }
  for (const r of result.audit?.radius ?? []) f.push(`radius ${r.radius}px ${r.where}`);
  for (const s of result.audit?.shadow ?? []) f.push(`shadow ${s.where}`);
  for (const p of result.audit?.panning ?? []) {
    const name = p.cls ? `${p.tag}.${String(p.cls).split(/\s+/)[0]}` : p.tag;
    f.push(`lost control: pans ${p.over}px ${name}`);
  }
  if (result.audit?.scrollWidth > result.viewport) {
    f.push(`overflow: the document is ${result.audit.scrollWidth}px wide in a ${result.viewport}px viewport`);
  }
  for (const o of result.occluded ?? []) f.push(`covered: ${o.control} by ${o.coveredBy}`);
  return f;
}

const jpeg = (name) => join(OUT, `${name}.jpg`);

async function shoot(browser, base, device, theme) {
  const spec = DEVICE_SPECS[device];
  const rows = [];
  for (const screen of SCREENS) {
    if (screen.desktopOnly && device === 'mobile') continue;
    const missing = [];
    const ctx = await browser.newContext({ ...spec, colorScheme: theme === 'dark' ? 'dark' : 'light' });
    await installRoutes(ctx, { log: (m) => missing.push(m) });
    const page = await ctx.newPage();
    await page.addInitScript((t) => {
      try {
        localStorage.setItem('cr-theme', t);
      } catch {
        /* a cross-origin frame has no storage; the top level has it */
      }
    }, theme);
    const row = { slug: screen.slug, title: screen.title, theme, device };
    try {
      await page.goto(base + screen.path, { waitUntil: 'networkidle', timeout: WAIT_MS });
      try {
        await page.waitForSelector(screen.wait, { timeout: WAIT_MS, state: 'visible' });
      } catch {
        row.notRendered = `no ${screen.wait} at ${screen.path}`;
      }
      if (screen.click) {
        const el = await page.$(screen.click);
        if (!el) row.notRendered = row.notRendered ?? `no click target ${screen.click}`;
        else {
          await el.click();
          if (screen.then) {
            try {
              await page.waitForSelector(screen.then, { timeout: WAIT_MS, state: 'visible' });
            } catch {
              row.notRendered = `no ${screen.then} after ${screen.click}`;
            }
          }
        }
      }
      if (screen.clickText) {
        const el = page.getByText(screen.clickText, { exact: true }).first();
        if (await el.count()) {
          await el.click();
          if (screen.then) {
            try {
              await page.waitForSelector(screen.then, { timeout: WAIT_MS, state: 'visible' });
            } catch {
              row.notRendered = `no ${screen.then} after "${screen.clickText}"`;
            }
          }
        } else row.notRendered = row.notRendered ?? `no text "${screen.clickText}"`;
      }
      await page.waitForTimeout(SETTLE_MS);
      const text = (await page.evaluate(() => document.body.innerText)).replace(/[ \t]+/g, ' ');
      const hit = text.match(ERROR_TEXT);
      if (hit) row.error = hit[0].replace(/\s+/g, ' ').trim();
      row.audit = await page.evaluate(AUDIT);
      row.occluded = device === 'desktop' ? await page.evaluate(OCCLUSION) : [];
      row.viewport = spec.viewport.width;
      row.textLength = text.trim().length;
      if (process.env.DEBUG_TEXT && failuresOf(row).length) {
        console.log(`       text: ${text.trim().slice(0, 1500).replace(/\n+/g, ' | ')}`);
      }
      row.missingRoutes = [...new Set(missing)];
      const file = device === 'desktop' ? jpeg(`${screen.slug}-${theme}`) : join(sheetDir, `${screen.slug}-${theme}-mobile.jpg`);
      await page.screenshot({ path: file, fullPage: true, type: 'jpeg', quality: QUALITY });
      row.image = file;
    } catch (err) {
      row.notRendered = row.notRendered ?? `threw: ${String(err).split('\n')[0].slice(0, 160)}`;
    }
    await ctx.close();
    rows.push(row);
    const bad = failuresOf(row);
    console.log(`${bad.length ? 'FAIL' : 'ok  '} ${theme}/${device}/${screen.slug}${bad.length ? `: ${bad.length} flag(s)` : ''}`);
    for (const line of bad.slice(0, 6)) console.log(`       ${line}`);
    if (bad.length > 6) console.log(`       ... ${bad.length - 6} more`);
    if (row.missingRoutes?.length) console.log(`       no fixture: ${row.missingRoutes.join(', ')}`);
  }
  return rows;
}

const b64 = (file) => `data:image/jpeg;base64,${readFileSync(file).toString('base64')}`;

/** One page per theme: every screen on a desktop and on a phone, with its name. */
async function contactSheet(browser, theme, rows) {
  const cells = rows
    .sort((a, b) => SCREENS.findIndex((s) => s.slug === a.slug) - SCREENS.findIndex((s) => s.slug === b.slug));
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    :root { color-scheme: ${theme === 'dark' ? 'dark' : 'light'}; }
    body { margin: 0; padding: 28px; background: ${theme === 'dark' ? '#0d0f12' : '#f4f4f2'}; color: ${theme === 'dark' ? '#e8e8e6' : '#1b1d21'};
      font: 14px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    h1 { font-size: 20px; margin: 0 0 4px; letter-spacing: .01em; }
    p.lede { margin: 0 0 20px; color: ${theme === 'dark' ? '#9aa0a8' : '#5c6270'}; font-size: 13px; }
    table { border-collapse: collapse; width: 100%; }
    tr + tr td { border-top: 1px solid ${theme === 'dark' ? '#242830' : '#dcdcd8'}; }
    td { padding: 14px 12px 14px 0; vertical-align: top; }
    td.name { width: 110px; }
    td.name b { display: block; font-size: 13px; }
    td.name span { display: block; font-size: 11px; color: ${theme === 'dark' ? '#7f8792' : '#787e8a'}; margin-top: 3px; }
    td.shot img { display: block; width: 100%; border: 1px solid ${theme === 'dark' ? '#2a2f38' : '#d3d3ce'}; }
    td.desktop { width: 760px; }
    td.mobile { width: 210px; }
    td.mobile img { max-width: 190px; }
  </style></head><body>
  <h1>Design audit — ${theme} theme</h1>
  <p class="lede">Every screen the Card to Plate and Schedule change touches, on a 1440×900 desktop and on a 390×844 phone. The audit that made these images also fails the build when a screen overlaps, loses a control or drops text below 4.5:1.</p>
  <table>${cells
    .map(
      (r) => `<tr><td class="name"><b>${r.title}</b><span>${r.slug}</span></td>
      <td class="shot desktop">${existsSync(r.image) ? `<img src="${b64(r.image)}" alt="${r.title} on a desktop">` : 'missing'}</td>
      <td class="shot mobile">${existsSync(r.mobile) ? `<img src="${b64(r.mobile)}" alt="${r.title} on a phone">` : 'missing'}</td></tr>`,
    )
    .join('')}</table></body></html>`;
  const htmlFile = join(sheetDir, `sheet-${theme}.html`);
  writeFileSync(htmlFile, html);
  const page = await browser.newPage({ viewport: { width: 1180, height: 1000 }, deviceScaleFactor: 1 });
  await page.goto(`file://${htmlFile}`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const file = jpeg(`screens-${theme}`);
  await page.screenshot({ path: file, fullPage: true, type: 'jpeg', quality: QUALITY });
  await page.close();
  return file;
}

const sheetDir = join(tmpdir(), `design-audit-${process.pid}`);

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`design-audit: no index.html in ${DIST}. Build the client first: cd packages/server/client && npm run build`);
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
mkdirSync(sheetDir, { recursive: true });

const { server, url } = await serve(DIST, Number(process.env.PORT ?? 0));
const browser = await launch();
let rows = [];
try {
  // Warm the server once: the first request compiles nothing, but it does prime
  // the app's module graph, so the first real screen is not the slow one.
  const warm = await browser.newContext();
  await installRoutes(warm, {});
  const wpage = await warm.newPage();
  await wpage.goto(url + '/?view=home', { waitUntil: 'networkidle', timeout: WAIT_MS }).catch(() => {});
  await warm.close();

  const screens = ONLY.length ? SCREENS.filter((s) => ONLY.includes(s.slug)) : SCREENS;
  if (!screens.length) {
    console.error(`design-audit: ONLY matched no screen. The slugs are: ${SCREENS.map((s) => s.slug).join(', ')}`);
    process.exit(2);
  }
  const previous = SCREENS;
  SCREENS.splice(0, SCREENS.length, ...screens);

  for (const theme of THEMES) {
    for (const device of DEVICES) {
      const part = await shoot(browser, url, device, theme);
      rows = rows.concat(part);
    }
  }
  SCREENS.splice(0, SCREENS.length, ...previous);

  const sheets = [];
  const phones = new Map(rows.filter((r) => r.device === 'mobile').map((r) => [r.slug, r.image]));
  for (const theme of THEMES) {
    const cells = rows
      .filter((r) => r.theme === theme && r.device === 'desktop')
      .map((r) => ({ ...r, mobile: phones.get(r.slug) }));
    if (cells.length) sheets.push(await contactSheet(browser, theme, cells));
  }

  // The report is committed, so it holds the NAME of each folder and image and
  // never a path of the machine that made it.
  const report = {
    generatedAt: new Date().toISOString(),
    dist: basename(DIST),
    themes: THEMES,
    devices: DEVICES,
    screens: rows.map((r) => ({
      slug: r.slug, title: r.title, theme: r.theme, device: r.device,
      image: r.device === 'desktop' ? basename(r.image) : undefined,
      textLength: r.textLength,
      missingRoutes: r.missingRoutes,
      flags: failuresOf(r),
    })),
    sheets: sheets.map((s) => basename(s)),
    failures: rows.flatMap((r) => failuresOf(r).map((f) => `${r.theme}/${r.device}/${r.slug}: ${f}`)),
  };
  writeFileSync(join(OUT, 'audit.json'), JSON.stringify(report, null, 2) + '\n');

  console.log(`\ndesign-audit: ${rows.length} screen runs, ${report.failures.length} flags`);
  for (const f of report.failures) console.log(`  ${f}`);
  console.log(`images: ${OUT}`);
  console.log(`sheets: ${sheets.join(', ')}`);
  process.exitCode = report.failures.length ? 1 : 0;
} finally {
  await browser.close();
  await new Promise((ok) => server.close(ok));
  rmSync(sheetDir, { recursive: true, force: true });
}
