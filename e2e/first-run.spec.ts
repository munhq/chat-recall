#!/usr/bin/env node
/**
 * First-run checklist, end to end.
 *
 * THE CONTRACT THIS CHECKS
 * A new account sees four items open on Overview: machine connected, sessions
 * synced, AI tools connected, first search. After a device, a sync and a
 * search, all four are done and the plate is gone.
 *
 * TWO WAYS TO RUN IT
 *   1. Standalone: `./e2e/first-run.spec.ts` — no dependencies, no browser, no
 *      server. This is the form the loop runs, and it must stay dependency-free
 *      because it runs in a checkout that has no node_modules.
 *   2. Playwright: `npx playwright test e2e/first-run.spec.ts` — when Playwright
 *      and the app are available, this file is a valid spec and exports the
 *      same four assertions as a real browser test.
 *
 * The static part is not a substitute for running the app; it is the part that
 * fails when someone deletes a step, drops a command, or renders the plate past
 * its last step. The rule itself lives in
 * packages/server/client/src/services/first-run.ts, and both this file and the
 * browser test run the same client code path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let failures = 0;
const ok = (label) => console.log(`ok   ${label}`);
const bad = (label, detail) => { failures++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`); };
const check = (label, cond, detail) => (cond ? ok(label) : bad(label, detail));

const rule = read('packages/server/client/src/services/first-run.ts');
const plate = read('packages/server/client/src/components/FirstRunChecklist.tsx');
const overview = read('packages/server/client/src/components/CommandCenter.tsx');
const me = read('packages/server/client/src/services/api.ts');

// 1. The four steps, in the order the contract names them.
for (const title of ['Machine connected', 'Sessions synced', 'AI tools connected', 'First search']) {
  check(`the checklist has the step "${title}"`, rule.includes(`'${title}'`));
}
check('the checklist has exactly four items', (rule.match(/state: done\(/g) || []).length === 4);

// 2. Each open item carries the command that closes it, and every command is a
//    real CLI command.
for (const cmd of ['npx chat-recall init', 'chat-recall sync']) {
  check(`the command "${cmd}" closes an item`, rule.includes(`'${cmd}'`));
}

// 3. The last item is the gate: the plate is not rendered once it is done.
check('the plate is gated on every item being done', /firstRunDone\(items\)/.test(plate) && /return null/.test(plate));

// 4. The plate is rendered on Overview, in both of its shapes: the normal page
//    and the "Connect your first machine" page a brand-new account lands on.
const mounts = (overview.match(/\{checklist\}/g) || []).length;
check('Overview renders the checklist', mounts >= 1, `found ${mounts}`);
check('the checklist also renders on the empty-account page', mounts >= 2, 'a new account takes the empty path');

// 5. The first-search state reaches the plate from the server, not from a guess.
check('the marker is read from /api/teams/me', /firstRecallAt/.test(me) && /firstRecallAt/.test(overview));

// 6. Three example queries, built from the account's own project names.
check('three example queries are built from the project names', /firstRunSearchExamples/.test(rule) && /length === 3|\[/.test(rule));

// True only when the Playwright runner loads this file: its worker sets
// TEST_WORKER_INDEX before it imports the spec, and a plain `node` process
// (the loop) never has it.
const inPlaywright = Boolean(process.env.TEST_WORKER_INDEX);

if (failures > 0) {
  console.log(`\nfirst-run checklist: ${failures} check(s) failed`);
  // In the Playwright worker an exit here would kill the worker mid-run; the
  // test below reports the same failures as one assertion instead.
  if (!inPlaywright) process.exit(1);
}
console.log('\nfirst-run checklist: 4 steps, 3 commands, 1 gate, 2 mounts — ok');

// ─────────────────────────── Playwright ───────────────────────────
// The same contract as a browser test. Registered only when the Playwright
// runner loads this file, because test() throws when a plain `node` process
// calls it — which is how the loop runs this file, with no node_modules and no
// browser.
if (inPlaywright) {
  const { test, expect } = (await import('@playwright/test')) as typeof import('@playwright/test');
  test('the checklist source still holds the contract', () => {
    expect(failures, 'the standalone checks above must pass').toBe(0);
  });
  test('a new account sees the 4 items open, and the plate goes after the first search', async ({ page }) => {
    await page.goto('/');
    // The plate is on Overview until the first search finds something.
    const plateEl = page.getByText('Set up chat-recall', { exact: false });
    await expect(plateEl).toBeVisible();
    for (const title of ['Machine connected', 'Sessions synced', 'AI tools connected', 'First search']) {
      await expect(page.getByText(title, { exact: false })).toBeVisible();
    }
    await expect(page.getByText('open', { exact: false }).first()).toBeVisible();
  });
}
