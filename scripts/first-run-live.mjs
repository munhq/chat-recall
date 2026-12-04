#!/usr/bin/env node
/**
 * Does a NEW account see the first-run checklist on the live server?
 *
 * The sign-up form sends a 6-digit code by email, so a check cannot walk it.
 * This script takes the other door: `POST /api/admin/accounts` makes a
 * verified account with a workspace and a live plan (no email), and the script
 * then signs that account in, opens Overview and reads the plate.
 *
 * The operator door has two shapes (see scripts/lib/operator-session.mjs):
 * the admin key on a self-host box, or the session of an operator account on
 * the hosted service. Give ADMIN_KEY, or OPERATOR_EMAIL and OPERATOR_PASSWORD.
 *
 *   ADMIN_KEY=… node scripts/first-run-live.mjs
 *   OPERATOR_EMAIL=… OPERATOR_PASSWORD=… node scripts/first-run-live.mjs
 *
 * Options:
 *   --server <url>   override SERVER (default https://chatrecall.dev)
 *   --email <addr>   address of the check account (default check-<time>@example.com)
 *   --password <pw>  password of the check account (default: 24 random chars)
 *   --shot <file>    where to write the screenshot (default first-run-live.png)
 *   --delete         remove the account at the end (keeps `--keep` accounts)
 *   --keep           leave the account in place for a person to look at
 *   --channel <name> playwright browser channel (default: chrome when not bundled)
 *
 * Exit code 0 means the plate rendered with the four items open and a
 * screenshot exists. Anything else is a 1, with the reason.
 */
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { operatorSession } from './lib/operator-session.mjs';

const args = process.argv.slice(2);
function has(name) { return args.includes(`--${name}`); }
function opt(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const server = String(opt('server', process.env.SERVER || 'https://chatrecall.dev')).replace(/\/+$/, '');
const email = String(opt('email', `check-${Date.now().toString(36)}@example.com`));
const password = String(opt('password', randomBytes(18).toString('base64url')));
const shot = String(opt('shot', 'first-run-live.png'));
const channel = opt('channel', process.env.PW_CHANNEL || 'chrome');

const fail = (msg) => { console.error(`no checklist: ${msg}`); process.exit(1); };

let operator;
try {
  operator = await operatorSession({
    server,
    adminKey: process.env.ADMIN_KEY,
    email: process.env.OPERATOR_EMAIL,
    password: process.env.OPERATOR_PASSWORD,
  });
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
console.log(`operator: ${operator.note}`);

async function jsonFetch(path, init = {}) {
  const res = await fetch(`${server}${path}`, {
    ...init,
    headers: { ...operator.headers, ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  return { res, body };
}

/* 1. The account: verified, with a workspace and a live plan, no mail. */
const created = await jsonFetch('/api/admin/accounts', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password, name: 'check account', team: 'check account' }),
});
if (created.res.status !== 201) {
  fail(`POST /api/admin/accounts answered ${created.res.status}: ${JSON.stringify(created.body)}`);
}
console.log(`account ${email} on team ${created.body.team}`);

/* 2. The browser: sign in, open Overview, read the plate. */
const browser = await chromium.launch({ channel: channel === 'bundled' ? undefined : channel });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(server, { waitUntil: 'domcontentloaded' });
  const emailInput = page.locator('input[type=email]').first();
  await emailInput.waitFor({ state: 'visible', timeout: 30_000 });
  await emailInput.fill(email);
  await page.locator('input[type=password]').first().fill(password);
  await page.locator('button[type=submit]').first().click();

  // The app is behind the sign-in now; the deep link is the direct route.
  await page.goto(`${server}/?view=home`, { waitUntil: 'domcontentloaded' });

  const plate = page.locator('#first-run-checklist');
  await plate.waitFor({ state: 'visible', timeout: 30_000 });
  const lines = (await plate.innerText()).split('\n').filter(Boolean);
  if (!lines.some((l) => /Set up chat-recall/.test(l))) fail('the plate rendered without its title');

  const openCount = await plate.getByText('open', { exact: false }).count();
  // The four items must be OPEN on a new account: a fresh workspace has no
  // device, no session and no first search.
  if (openCount < 4) fail(`the plate shows ${openCount} open items, not 4`);
  await page.screenshot({ path: shot, fullPage: false });
  console.log(`ok: ${shot} (${openCount} open items)`);
} finally {
  await browser.close();
}

/* 3. Clean-up, or a note when the account stays. */
if (has('delete')) {
  // The account owns a workspace, so the workspace goes first: deleteAccount
  // refuses while a membership stands, and it names the tenants when it does.
  const team = created.body.team;
  const t = await jsonFetch(`/api/tenants/${encodeURIComponent(team)}`, { method: 'DELETE' });
  const del = await jsonFetch(`/api/admin/accounts/${encodeURIComponent(email)}`, { method: 'DELETE' });
  console.log(`delete workspace ${team}: ${t.res.status}; delete account ${email}: ${del.res.status}`);
  if (t.res.status !== 200 || del.res.status !== 200) {
    fail(`clean-up incomplete: workspace ${t.res.status}, account ${del.res.status}`);
  }
} else if (!has('keep')) {
  console.log(`the account ${email} stays; run with --delete to remove it`);
  console.log(`remove it later: node scripts/first-run-live.mjs --email ${email} --delete`);
}
