#!/usr/bin/env node
/**
 * THE DESIGN AUDIT of the screens a nav sweep cannot reach.
 *
 * Ten screens sit behind auth, edition or billing state, so the sidebar sweep in
 * `design-audit.mjs` never renders one of them — and "32 combinations clean" was
 * only ever a claim about the screens it could reach.
 *
 * Two facts about this app decide how the sweep has to work:
 *
 *  1. `isCloud()` is a BUILD-TIME flag (VITE_CLOUD). With it unset, main.tsx
 *     always renders <App />, so AuthPage and DeviceApprovePage are unreachable
 *     at any URL. They need a SECOND build, made with the flag on.
 *  2. App.tsx has a snap-back: `if (!enabledViews.has(view)) setView('search')`.
 *     A deep link to a view that is not yet enabled paints one frame and bounces
 *     to Conversations. So every stub must be installed BEFORE first paint —
 *     route on the context before page.goto, never after.
 *
 * Everything here stubs RESPONSES, never the rendering. What gets audited is the
 * real component tree against real markup. It serves both builds itself through
 * `design-audit-shot.mjs`, so a check needs no dev server and no network.
 *
 * ENV
 *   APP_DIST    the build without VITE_CLOUD   (default packages/server/client/dist)
 *   CLOUD_DIST  the build with VITE_CLOUD=1    (default packages/server/client/dist-cloud)
 *   OUT         folder for the images          (default docs/media/design)
 *   THEMES      dark,light                     (default dark,light)
 *   DEVICES     desktop,mobile                 (default desktop,mobile)
 *   ONLY        comma list of screen slugs     (default all)
 *   CHROME      the browser binary             (default the Chromium of Playwright)
 *   DESIGN_AUDIT_CONCURRENCY  renders at once  (default 4)
 *
 * The exit code is 1 when any screen breaks a rule or does not mount.
 */
import { AUDIT } from './design-audit-lib.mjs';
import { PLANS, SETTINGS, installRoutes } from './design-audit-fixtures.mjs';
import { DEVICE_SPECS, ERROR_TEXT, OCCLUSION, contactSheet, failuresOf, launch, serve } from './design-audit-shot.mjs';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const APP_DIST = resolve(process.env.APP_DIST ?? 'packages/server/client/dist');
const CLOUD_DIST = resolve(process.env.CLOUD_DIST ?? 'packages/server/client/dist-cloud');
const OUT = resolve(process.env.OUT ?? 'docs/media/design');
const THEMES = (process.env.THEMES ?? 'dark,light').split(',').map((s) => s.trim()).filter(Boolean);
const DEVICES = (process.env.DEVICES ?? 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean);
const ONLY = (process.env.ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const WAIT_MS = Number(process.env.WAIT_MS ?? 20000);
const QUALITY = Number(process.env.QUALITY ?? 78);
/** Renders at once. Each has its own browser context. */
const CONCURRENCY = Math.max(1, Number(process.env.DESIGN_AUDIT_CONCURRENCY ?? 4));

const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

/** Capabilities with the account/team features on, so ?view= is not snapped back. */
const CAPS = {
  edition: 'cloud',
  serverMode: 'server',
  authProvider: 'none',
  socialProviders: ['google', 'github'],
  features: { account: true, teams: true, settings: true, security: true, code: true, tasks: true, toolkit: true, insights: true },
};

const ME = {
  user: { sub: 'demo', email: 'demo@example.com', name: 'Demo' },
  teams: [{ team_slug: 'demo', team_name: 'Demo team', role: 'owner' }],
  isOperator: true,
};

// The settings body comes from `design-audit-fixtures.mjs`, the one corpus the
// nav sweep uses, so this sweep cannot drift from the shape `services/api.ts`
// parses. A second copy here lacked the `hermes` and `pi` groups, and the
// Sources card read `enabled.hermes.sessions` and took the whole page down.

const BILLING = {
  billingEnabled: true, entitled: false, onTrial: false, trialDaysLeft: 0,
  status: 'trialing', tenant: 'demo', currentPeriodEnd: null,
  hasSubscription: false, plan: 'free', gate: 'subscribe', features: ['team', 'insights'], tenantFeatures: ['team', 'insights'], freePlan: { machines: 2, searchDays: 30 }, // from the shared shape
};

const LICENCE = {
  serial: 'CR-DEMO-0000-0000', seats: 5, email: 'demo@example.com',
  features: ['team', 'sso'], issuedAt: Date.now(),
};

/**
 * PROOF OF RENDER. Every screen carries `expect`: text that appears only when
 * THAT screen is on the page.
 *
 * Without it this sweep reported "clean" on screens it never rendered, which is
 * worse than reporting nothing. `settings` scored an error card reading "Failed
 * to load settings: Not Found" and passed, because an error card has good
 * contrast and square corners. `planpicker` produced a file byte-identical to
 * `account` and passed twice over.
 */
const APP_SCREENS = [
  { slug: 'settings', title: 'Settings', url: '/?view=settings', expect: 'Sources' },
  // This page shows the harness name only in its ERROR branch (`run chat-recall login …`),
  // and the error branch is not a pass. The token heading is what a minted token prints.
  { slug: 'connect', title: 'Connect a computer', url: '/?view=connect&device=my-laptop', expect: 'Paste this token in your terminal' },
  { slug: 'account', title: 'Account', url: '/?view=account', expect: 'Code at sign-in' },
  { slug: 'team', title: 'Team', url: '/?view=team', expect: 'Team' },
  { slug: 'tokens', title: 'Tokens', url: '/?view=tokens', expect: 'claude-work' },
  { slug: 'planpicker', title: 'Plan picker', url: '/?view=account&show=plans', expect: 'On your own server' },
  // LicenceDelivery mounts purely on the URL shape; the session id is validated
  // client-side against /^cs_[A-Za-z0-9_]{10,200}$/.
  { slug: 'licence', title: 'Licence delivery', url: '/?view=account&checkout=success&session_id=cs_test_aaaaaaaaaaaaaaaa', expect: 'CR-DEMO-0000-0000' },
  // AdminPage is absent from URL_VIEWS, so there is NO url that reaches it: the
  // only door is the launcher button. `click` therefore runs BEFORE `expect`,
  // and the marker proves the console opened rather than that home rendered.
  { slug: 'admin', title: 'Admin console', url: '/?view=home', click: '[data-testid="open-admin"]', inPhoneMenu: true, expect: 'All workspaces' },
];

/** Screens that only exist in a VITE_CLOUD build. */
const CLOUD_SCREENS = [
  { slug: 'auth', title: 'Sign in', url: '/', signedIn: false, expect: 'Sign in' },
  { slug: 'auth-signup', title: 'Create an account', url: '/', signedIn: false, click: '.cr-hall-foot button', expect: 'Create your account' },
  { slug: 'consent', title: 'Allow an assistant', url: '/consent?client_id=demo&sig=demo', signedIn: true, expect: 'Connect' },
  { slug: 'auth-reset', title: 'Set a password', url: '/?token=abc123', signedIn: false, expect: 'password' },
  { slug: 'device-approve', title: 'Approve a device', url: '/device?user_code=WDJB-MJHT', signedIn: true, expect: 'WDJB' },
];

async function stub(ctx, { signedIn = true } = {}) {
  // The whole response corpus comes from `design-audit-fixtures.mjs`, the same
  // one the nav sweep uses. It answers every /api/ path, and an unknown path
  // gets a 404 JSON that NAMES the path — never the static server, whose
  // index.html fallback gives the client HTML to parse as JSON. That fallback
  // was the bug behind `Could not check device health: Unexpected token '<'`.
  await installRoutes(ctx, { signedIn });

  // On top of it, the edition this sweep audits: cloud, one team, operator,
  // and a licence that is not yet active, so the billing gate is on screen.
  // `installRoutes` registers its handler first and Playwright runs the LATEST
  // matching handler, so every route below wins. Each one is a REGEX: the glob
  // `**/api/x` does not match `?query`, and the app adds one.
  const route = (path, body) => ctx.route(path, (r) => r.fulfill(json(body)));
  await route(/\/api\/capabilities(\?.*)?$/, CAPS);
  await route(/\/api\/me(\?.*)?$/, ME);
  await route(/\/api\/billing\/plans(\?.*)?$/, PLANS);
  await route(/\/api\/settings(\?.*)?$/, SETTINGS);
  await route(/\/api\/billing(\?.*)?$/, BILLING);
  await route(/\/api\/licence\/for-session(\?.*)?$/, LICENCE);
  await route(/\/api\/auth\/device(\/.*)?$/, { ok: true });
  await route(/\/api\/admin(\/.*)?$/, {
    totals: { tenants: 240, sessions: 180, chunks: 77, raw: 42, findings: 32, verified: 1 },
    tenants: [],
  });
  // ConnectTokenPage self-navigates to '/' once sync reports sessions > 0, which
  // would replace the page mid-screenshot. Report zero so it stays put, in the
  // REAL shape: an earlier stub omitted `rawArchived`, and TopBar's tooltip
  // called .toLocaleString() on it — one missing field took the whole page down.
  await route(/\/api\/status\/sync(\?.*)?$/, {
    sessions: 0, rawArchived: 0, rawBytes: 0,
    newestSessionAgeMs: null, sourceTypes: {}, progress: null, lastSyncAgeMs: null,
  });
}

/**
 * Wait until the page is still: its fonts are loaded, every animation that ends
 * has ended, and two frames are painted. It replaces a fixed pause of 1.2 s after
 * each load and each click (40 renders, 48 s of pause in each run). The marker
 * of a screen (`expect`) is still checked after this.
 */
async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => {})));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

/** One screen on one theme and one device. It returns the row it measured. */
async function shoot(browser, base, screen, { theme, device, sheetDir }) {
  const spec = DEVICE_SPECS[device];
  const ctx = await browser.newContext({ ...spec, colorScheme: theme === 'dark' ? 'dark' : 'light' });
  const row = { slug: screen.slug, title: screen.title, theme, device };
  try {
    await stub(ctx, { signedIn: screen.signedIn });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e).slice(0, 160)));
    if (process.env.DEBUG_TEXT) {
      page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') errs.push(`console: ${m.text().slice(0, 900)}`);
      });
      page.on('response', (r) => {
        if (r.url().includes('/api/') && r.status() >= 400) errs.push(`http ${r.status()} ${new URL(r.url()).pathname}`);
      });
    }
    await page.addInitScript((t) => {
      try {
        localStorage.setItem('cr-theme', t);
      } catch {
        /* a cross-origin frame has no storage; the top level has it */
      }
    }, theme);
    await page.goto(base + screen.url, { waitUntil: 'networkidle', timeout: WAIT_MS });
    await settle(page);
    // A screen with no url of its own opens from a click, so the click runs
    // first. The launcher button arrives with the session response, not with
    // the first paint, so wait for the target itself.
    if (screen.click) {
      const el = page.locator(screen.click).first();
      // An entry of the navigation is in the drawer behind More on a phone.
      if (screen.inPhoneMenu && device === 'mobile') await page.locator('[data-testid="open-mobile-menu"]').click({ timeout: WAIT_MS }).catch((e) => { row.notRendered = `the phone menu did not open: ${e.message}`; });
      const there = await el
        .waitFor({ state: 'visible', timeout: 6000 })
        .then(() => true)
        .catch(() => false);
      if (there) {
        await el.click().catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: WAIT_MS }).catch(() => {});
        await settle(page);
      } else {
        row.notRendered = `no click target ${screen.click}`;
      }
    }
    // WAIT FOR THE MARKER, do not hope for it. main.tsx picks the root from an
    // async session response, so a slow one renders a DIFFERENT screen under
    // this screen's name. A fixed timeout cannot fix that race.
    if (screen.expect && !row.notRendered) {
      const mounted = await page
        .waitForFunction(
          (needle) => (document.body.innerText || '').toLowerCase().includes(needle),
          screen.expect.toLowerCase(),
          { timeout: 6000 },
        )
        .then(() => true)
        .catch(() => false);
      if (!mounted) row.notRendered = `no "${screen.expect}" at ${screen.url}`;
    }
    const text = (await page.evaluate(() => document.body.innerText || '')).replace(/[ \t]+/g, ' ');
    row.text = text;
    const failed = text.match(ERROR_TEXT);
    if (failed) row.error = failed[0].replace(/\s+/g, ' ').trim();
    if (errs.length) row.pageErrors = [...new Set(errs)].slice(0, 3);
    row.audit = await page.evaluate(AUDIT);
    row.occluded = device === 'desktop' ? await page.evaluate(OCCLUSION) : [];
    row.viewport = spec.viewport.width;
    row.textLength = text.trim().length;
    const file = device === 'desktop'
      ? join(OUT, `${screen.slug}-${theme}-gated.jpg`)
      : join(sheetDir, `${screen.slug}-${theme}-mobile.jpg`);
    await page.screenshot({ path: file, fullPage: device === 'desktop', type: 'jpeg', quality: QUALITY });
    row.image = file;
  } catch (err) {
    row.notRendered = row.notRendered ?? `threw: ${String(err).split('\n')[0].slice(0, 160)}`;
  }
  await ctx.close();
  return row;
}

for (const [name, dist] of [['APP_DIST', APP_DIST], ['CLOUD_DIST', CLOUD_DIST]]) {
  if (!existsSync(join(dist, 'index.html'))) {
    console.error(`design-audit-gated: no index.html in ${dist} (${name}). Build the client first: cd packages/server/client && npm run build:cloud`);
    process.exit(2);
  }
}

const sheetDir = join(tmpdir(), `design-audit-gated-${process.pid}`);
mkdirSync(OUT, { recursive: true });
mkdirSync(sheetDir, { recursive: true });

const app = await serve(APP_DIST);
const cloud = await serve(CLOUD_DIST);
const browser = await launch();
let rows = [];
try {
  // WARM BOTH SERVERS FIRST. A throwaway load per base removes the race between
  // the first request and the app's own module graph.
  for (const base of [app.url, cloud.url]) {
    const warm = await browser.newContext();
    const wp = await warm.newPage();
    await wp.goto(base + '/', { waitUntil: 'networkidle', timeout: WAIT_MS }).catch(() => {});
    await warm.close();
  }

  const bases = [[app.url, APP_SCREENS], [cloud.url, CLOUD_SCREENS]];
  const all = bases.flatMap(([, screens]) => screens);
  if (ONLY.length) {
    for (const list of [APP_SCREENS, CLOUD_SCREENS]) {
      const keep = list.filter((s) => ONLY.includes(s.slug));
      list.splice(0, list.length, ...keep);
    }
    if (!APP_SCREENS.length && !CLOUD_SCREENS.length) {
      console.error(`design-audit-gated: ONLY matched no screen. The slugs are: ${all.map((s) => s.slug).join(', ')}`);
      process.exit(2);
    }
  }

  // Each render has its own browser context, so CONCURRENCY of them run at once.
  // One after the other, the 40 renders took about 100 s of the 201 s of this
  // check on 2026-12-07. The rows and the log keep the order of the loops.
  const jobs = [];
  for (const theme of THEMES) {
    for (const device of DEVICES) {
      for (const [base, screens] of bases) {
        for (const screen of screens) jobs.push({ base, screen, theme, device });
      }
    }
  }
  const results = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      const { base, screen, theme, device } = jobs[i];
      results[i] = await shoot(browser, base, screen, { theme, device, sheetDir });
    }
  }));
  for (let i = 0; i < jobs.length; i++) {
    const { screen, theme, device } = jobs[i];
    const row = results[i];
    rows.push(row);
    const bad = failuresOf(row);
    console.log(`${bad.length ? 'FAIL' : 'ok  '} ${theme}/${device}/${screen.slug}${bad.length ? `: ${bad.length} flag(s)` : ''}`);
    for (const line of bad.slice(0, 6)) console.log(`       ${line}`);
    if (bad.length > 6) console.log(`       ... ${bad.length - 6} more`);
    // The page errors and the console are the only record of WHY a screen
    // never mounted. Without them a failing run says "Something went
    // wrong" and stops there.
    for (const e of row.pageErrors ?? []) console.log(`       page error: ${e}`);
    if (process.env.DEBUG_TEXT && bad.length) console.log(`       text: ${(row.text ?? '').slice(0, 600)}`);
  }

  const order = all.map((s) => s.slug);
  const phones = new Map(rows.filter((r) => r.device === 'mobile').map((r) => [`${r.theme}/${r.slug}`, r.image]));
  const sheets = [];
  for (const theme of THEMES) {
    const cells = rows
      .filter((r) => r.theme === theme && r.device === 'desktop')
      .map((r) => ({ ...r, mobile: phones.get(`${r.theme}/${r.slug}`) }));
    if (!cells.length) continue;
    sheets.push(
      await contactSheet(browser, {
        theme,
        rows: cells,
        order,
        sheetDir,
        quality: QUALITY,
        file: join(OUT, `gated-screens-${theme}.jpg`),
        lede: 'The screens that sit behind auth, edition or billing state, on a 1440×900 desktop and a 390×844 phone. The audit that made these images also fails the build when a screen does not mount, overlaps, loses a control or drops text below 4.5:1.',
      }),
    );
  }

  // The paths go into a committed file: keep only the name of each folder and image, never a path of this machine.
  const report = {
    generatedAt: new Date().toISOString(),
    dist: { app: basename(APP_DIST), cloud: basename(CLOUD_DIST) },
    themes: THEMES,
    devices: DEVICES,
    screens: rows.map((r) => ({
      slug: r.slug, title: r.title, theme: r.theme, device: r.device,
      image: r.device === 'desktop' ? basename(r.image) : undefined,
      textLength: r.textLength,
      pageErrors: r.pageErrors,
      flags: failuresOf(r),
    })),
    sheets: sheets.map((s) => basename(s)),
    failures: rows.flatMap((r) => failuresOf(r).map((f) => `${r.theme}/${r.device}/${r.slug}: ${f}`)),
  };
  writeFileSync(join(OUT, 'audit-gated.json'), JSON.stringify(report, null, 2) + '\n');

  console.log(`\ndesign-audit-gated: ${rows.length} screen runs, ${report.failures.length} flags`);
  for (const f of report.failures) console.log(`  ${f}`);
  console.log(`images: ${OUT}`);
  console.log(`sheets: ${sheets.join(', ')}`);
  // A sweep that prints its failures and exits 0 is a sweep nobody notices
  // failing. Anything flagged — including a screen that never mounted — fails.
  process.exitCode = report.failures.length ? 1 : 0;
} finally {
  await browser.close();
  await new Promise((ok) => app.server.close(ok));
  await new Promise((ok) => cloud.server.close(ok));
  rmSync(sheetDir, { recursive: true, force: true });
}
