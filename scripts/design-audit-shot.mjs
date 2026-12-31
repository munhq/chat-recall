/**
 * The parts that both design audits share: a local server for a build, a
 * browser, the rules of the audit, and the contact sheet.
 *
 * Both audits measure the same rules on the same two sizes of screen, so the
 * rules live here once. `design-audit.mjs` audits the screens that a nav sweep
 * reaches. `design-audit-gated.mjs` audits the screens that sit behind auth,
 * edition or billing state.
 *
 * ENV
 *   CHROME  the browser binary (default the Chromium of Playwright)
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

export const DEVICE_SPECS = {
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
 * Serve a built client. An unknown path falls back to index.html, which the app
 * needs for its views. It listens on the loopback interface only.
 */
export function serve(root, port = 0) {  const server = createServer((req, res) => {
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

/**
 * The browser of the audit. `CHROME` names a system Chromium, which is what the
 * desk runners have and a CI image does not; without it Playwright uses its own.
 * The sandbox flags let it run as root, where Chromium refuses its own sandbox.
 */
export function launch() {
  const executablePath = process.env.CHROME;
  return chromium.launch({
    executablePath: executablePath || undefined,
    args: executablePath ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
  });
}

/** Elements whose centre is covered by something else are controls the user cannot reach. */
export const OCCLUSION = () => {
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

export const ERROR_TEXT = /Failed to load[^\n]{0,60}|Could not [a-z ]{0,30}: [^\n]{0,40}|Something went wrong[^\n]{0,40}/i;

/**
 * Every rule that a screen run breaks, as one line each. A screen that did not
 * render is a finding: a page that never mounted has good contrast and square
 * corners, so it would otherwise pass.
 */
export function failuresOf(result) {
  const f = [];
  if (result.notRendered) f.push(`NOT RENDERED (${result.notRendered})`);
  if (result.error) f.push(`ERROR STATE: ${result.error}`);
  for (const c of result.audit?.contrast ?? []) f.push(`contrast ${c.ratio}:1 ${c.where} "${c.text}"`);
  for (const s of result.audit?.small ?? []) {
    const name = s.cls ? `${s.tag}.${String(s.cls).split(/\s+/)[0]}` : s.tag;
    f.push(`text ${s.fs}px ${name} "${s.txt}"`);
  }
  for (const r of result.audit?.radius ?? []) f.push(`radius ${r.r} ${r.tag}.${r.cls}`);
  for (const s of result.audit?.shadow ?? []) f.push(`shadow ${s.tag}.${s.cls}`);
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

const b64 = (file) => `data:image/jpeg;base64,${readFileSync(file).toString('base64')}`;

/**
 * One page per theme: every screen on a desktop and on a phone, with its name.
 *
 * `rows` hold `{slug, title, image}` for the desktop image and `mobile` for the
 * phone image. `order` is the list of slugs that decides the order of the rows.
 */
export async function contactSheet(browser, { theme, rows, order, sheetDir, file, quality = 78, lede }) {
  // A row of one device has no file for the other device. Ask whether the path
  // is a string first: `existsSync(undefined)` throws a deprecation warning on
  // node 24, and a desktop-only sweep of the gated screens hits it every row.
  const has = (p) => typeof p === 'string' && existsSync(p);
  const cells = [...rows].sort((a, b) => order.indexOf(a.slug) - order.indexOf(b.slug));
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
  <p class="lede">${lede}</p>
  <table>${cells
    .map(
      (r) => `<tr><td class="name"><b>${r.title}</b><span>${r.slug}</span></td>
      <td class="shot desktop">${has(r.image) ? `<img src="${b64(r.image)}" alt="${r.title} on a desktop">` : 'missing'}</td>
      <td class="shot mobile">${has(r.mobile) ? `<img src="${b64(r.mobile)}" alt="${r.title} on a phone">` : 'missing'}</td></tr>`,
    )
    .join('')}</table></body></html>`;
  const htmlFile = join(sheetDir, `sheet-${theme}.html`);
  writeFileSync(htmlFile, html);
  const page = await browser.newPage({ viewport: { width: 1180, height: 1000 }, deviceScaleFactor: 1 });
  await page.goto(`file://${htmlFile}`, { waitUntil: 'load' });
  // The sheet is a local file with its images inline: once the fonts are loaded,
  // two painted frames are enough, with no fixed pause.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => (i.complete ? null : new Promise((done) => { i.onload = i.onerror = done; }))));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await page.screenshot({ path: file, fullPage: true, type: 'jpeg', quality });
  await page.close();
  return file;
}
