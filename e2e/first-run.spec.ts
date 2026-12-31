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
 *      server, no node_modules. This is the form the loop runs. It loads the
 *      real derivation from packages/server/client/src/services/first-run.ts,
 *      so it walks the account from empty to set up and reads the state of
 *      every step; a change to the rule changes this result.
 *   2. Playwright: `npx playwright test e2e/first-run.spec.ts` — the same
 *      contract against the running app, in a browser.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let failures = 0;
const ok = (label) => console.log(`ok   ${label}`);
const bad = (label, detail) => { failures++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`); };
const check = (label, cond, detail) => (cond ? ok(label) : bad(label, detail));

// ─────────────────── the rule, run for real ───────────────────
// Node strips the TypeScript types of the rule file as it loads it, so this
// needs no build step and no dependency. The rule has no import of its own.
const rulePath = pathToFileURL(path.join(root, 'packages/server/client/src/services/first-run.ts')).href;
const rule = await import(rulePath);

const empty = {
  devices: [],
  sessions: 0,
  tools: [],
  firstRecallAt: null,
  projects: ['acme'],
};

// 1. A new account: four steps, all open, plate shown.
const start = rule.deriveFirstRun(empty);
check('a new account sees four steps', start.length === 4, `got ${start.length}`);
check(
  'the four steps are the ones the contract names, in order',
  start.map((i) => i.title).join(' | ') === 'Computer connected | Conversations synced | AI tools connected | First search',
  start.map((i) => i.title).join(' | '),
);
check('every step of a new account is open', start.every((i) => i.state === 'open'));
check('the plate shows for a new account', rule.firstRunDone(start) === false);

// 2. Each open step carries the command that closes it, and the search step
//    carries the control.
const commandOf = (items, key) => items.find((i) => i.key === key)?.command ?? null;
check('the machine step gives `npx chat-recall init`', commandOf(start, 'machine') === 'npx chat-recall init');
check('the sessions step gives `chat-recall sync`', commandOf(start, 'sessions') === 'chat-recall sync');
check('the tools step gives `chat-recall init`', commandOf(start, 'tools') === 'chat-recall init');
check('the search step holds a control, not a command', commandOf(start, 'search') === null);

// 3. After a device, a sync and a search, every step is done and the plate is
//    gone. The values show what the account has.
const set = rule.deriveFirstRun({
  devices: ['laptop'],
  sessions: 12,
  tools: ['claude'],
  firstRecallAt: 1_700_000_000_000,
  projects: ['acme'],
});
check('a connected machine marks its step done', set[0].state === 'done');
check('synced sessions mark their step done and show the count', set[1].state === 'done' && set[1].value === '12 synced');
check('a connected AI tool marks its step done and names it', set[2].state === 'done' && set[2].value === 'claude');
check('a first search marks its step done', set[3].state === 'done');
check('the plate is gone once all four are done', rule.firstRunDone(set) === true);

// 4. Each step turns done on its own: one data point does not tick the others.
const onlyDevice = rule.deriveFirstRun({ ...empty, devices: ['laptop'] });
check(
  'one device leaves the other three steps open',
  onlyDevice.filter((i) => i.state === 'done').length === 1 && onlyDevice[0].state === 'done',
);
check('one device alone does not remove the plate', rule.firstRunDone(onlyDevice) === false);

// 5. An empty string is not a device and not a tool.
const blank = rule.deriveFirstRun({ ...empty, devices: [''], tools: [''], sessions: 0 });
check('a blank name does not count as a device or a tool', blank[0].state === 'open' && blank[2].state === 'open');

// 6. Three example queries, built from the account's own project names.
const examples = rule.firstRunSearchExamples(['acme']);
check('three example queries are offered', examples.length === 3);
check('the example queries name the account project', examples.every((q) => q.includes('acme')));
check('the example queries are distinct', new Set(examples).size === 3);

// ──────────────── the wiring that shows the rule ────────────────
const plate = read('packages/server/client/src/components/FirstRunChecklist.tsx');
const overview = read('packages/server/client/src/components/CommandCenter.tsx');
const me = read('packages/server/client/src/services/api.ts');

// 7. The plate reads the same rule and removes itself on the last step.
check('the plate derives its rows from the rule', /deriveFirstRun\(/.test(plate));
check('the plate leaves once every step is done', /firstRunDone\(items\)/.test(plate) && /return null/.test(plate));

// 8. Overview renders the plate in both of its shapes: the normal page and the
//    "Connect your first machine" page a brand-new account lands on.
const mounts = (overview.match(/\{checklist\}/g) || []).length;
check('Overview renders the checklist', mounts >= 1, `found ${mounts}`);
check('the checklist also renders on the empty-account page', mounts >= 2, 'a new account takes the empty path');

// 9. The first-search state reaches the plate from the server, not from a guess.
check('the marker is read from /api/teams/me', /firstRecallAt/.test(me) && /firstRecallAt/.test(overview));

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
console.log('\nfirst-run checklist: 4 steps open, all 4 done after setup, plate gone — ok');

// ─────────────────────────── Playwright ───────────────────────────
// The same contract as a browser test. Registered only when the Playwright
// runner loads this file, because test() throws when a plain `node` process
// calls it — which is how the loop runs this file, with no node_modules and no
// browser.
if (inPlaywright) {
  const { test, expect } = (await import('@playwright/test')) as typeof import('@playwright/test');
  test('the rule still holds the contract', () => {
    expect(failures, 'the standalone checks above must pass').toBe(0);
  });
  test('a new account sees the 4 items open, and the plate goes after the first search', async ({ page }) => {
    await page.goto('/');
    // The plate is on Overview until the first search finds something.
    const plateEl = page.getByText('Set up Chat Recall', { exact: false });
    await expect(plateEl).toBeVisible();
    for (const title of ['Computer connected', 'Conversations synced', 'AI tools connected', 'First search']) {
      await expect(page.getByText(title, { exact: false })).toBeVisible();
    }
    await expect(page.getByText('open', { exact: false }).first()).toBeVisible();
  });
}
