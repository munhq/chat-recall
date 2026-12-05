/**
 * The session table survives a 390px phone, and the demo never shows the
 * first-run plate.
 *
 * Both were silent regressions. The Sessions schedule kept six columns at every
 * width, so the Doing cell of a live session wrapped to one word per line
 * ("Add 1 / pagina / tion to / GET / /searc"). The first-run plate checked
 * `me.user.sub === 'demo'`, but the demo tenant answers `demo-ad0874`, so the
 * plate rendered on the public demo for every visitor.
 *
 * The client is built for the browser and this suite runs in node with no DOM,
 * so the check reads the sources: the opt-in flag on the component, the CSS
 * block that implements it, and the flag the demo gate tests.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(HERE, p), 'utf-8');
/* The repository root, so a check can read a script outside the client. */
const readRoot = (p: string) => readFileSync(resolve(HERE, '../../../../..', p), 'utf-8');

const PRIMITIVES = read('primitives.tsx');
const SESSIONS = read('SessionsView.tsx');
const FIRST_RUN = read('FirstRunChecklist.tsx');
const COMMAND_CENTER = read('CommandCenter.tsx');
const CSS = read('../index.css');
const API = read('../services/api.ts');
const CAPTURE = readRoot('scripts/capture-demo-figures.mjs');

/** The `@media (max-width: 640px) { … }` block, braces balanced. */
function phoneBlock(css: string): string {
  const start = css.indexOf('@media (max-width: 640px)');
  expect(start, 'no 640px media query').toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  throw new Error('the 640px media query is unterminated');
}

describe('a schedule on a phone', () => {
  const block = phoneBlock(CSS);

  test('the table leaves the column grid below 640px', () => {
    expect(block).toContain('.cr-schedule.cr-sched-stack');
    expect(block).toMatch(/\.cr-schedule\.cr-sched-stack\s*>\s*thead\s*\{\s*display:\s*none/);
  });

  test('a wrapped cell shows the header it lost', () => {
    // Without the label, a stacked row reads "12" with no unit.
    expect(block).toMatch(/content:\s*attr\(data-label\)/);
  });

  test('a long text cell takes a whole line', () => {
    // The Doing cell is the one that shrank to one word per line.
    expect(block).toMatch(/td\.wide\s*\{\s*flex:\s*1 1 100%/);
    expect(block).toMatch(/td\.pn\s*,/);
  });

  test('the caption of a stacked table takes the full width', () => {
    // A table caption shrinks to its longest word: at 390 px the intro sentence
    // of a session row wrapped one or two words per line.
    expect(block).toMatch(/\.cr-schedule\.cr-sched-stack\s*>\s*caption\s*\{[^}]*display:\s*block/s);
    expect(block).toMatch(/\.cr-schedule\.cr-sched-stack\s*>\s*caption\s*\{[^}]*width:\s*100%/s);
  });

  test('the primitive emits the label and the opt-in flag', () => {
    expect(PRIMITIVES).toContain("stack ? 'cr-sched-stack' : ''");
    expect(PRIMITIVES).toContain('data-label={typeof c.head');
    expect(PRIMITIVES).toContain('c.wide ? \'wide\' : \'\'');
  });

  test('the session table and the first-run table opt in', () => {
    expect(SESSIONS).toMatch(/<Schedule\s+scroll\s+stack/);
    expect(SESSIONS).toContain("{ key: 'doing', head: 'Doing', wide: true }");
    expect(FIRST_RUN).toMatch(/<Schedule\s+stack/);
  });
});

describe('a thread that did not load', () => {
  test('the plate says so instead of counting zero messages', () => {
    // The caption read "0 messages, oldest first." under a failure notice.
    expect(SESSIONS).toContain("? 'The messages did not load.'");
  });

  test('the reader can ask again', () => {
    expect(SESSIONS).toMatch(/loadDetail\(selected\.sessionId\)[^>]*>Try again</);
  });

  test('the message carries the server text, not an empty status text', () => {
    // HTTP/2 has no status text, so `${res.statusText}` ended in a bare colon:
    // the published figure read "getLiveSession failed:".
    expect(API).toContain("await throwForResponse(res, 'Could not load the messages of this session')");
    expect(API).toContain("await throwForResponse(res, 'Could not load the live sessions')");
    expect(API).not.toContain('getLiveSession failed: ${res.statusText}');
  });
});

describe('a figure of the demo', () => {
  test('waits for the demo bar before the screenshot', () => {
    // The bar mounts after `/api/capabilities`, so a fixed sleep published an
    // anonymous overview with a bare "U" avatar.
    expect(CAPTURE).toContain("bar.waitFor({ state: 'visible'");
    expect(CAPTURE).toMatch(/REFUSED \$\{name\}: no demo bar on the page/);
  });

  test('refuses to continue unsigned, and refuses an unloaded panel', () => {
    expect(CAPTURE).toContain('REFUSED: no /demo session on ${BASE}');
    expect(CAPTURE).toMatch(/did not load\|getLiveSession failed/);
  });

  test('crops each plate of the thread and publishes the size of its glyphs', () => {
    // Fig. 1 of the site shows this crop. The height of a glyph on the screen
    // is the glyph in the bitmap times the shown width over the captured
    // width, so the capture must hand over both numbers the gate divides.
    const crop = CAPTURE.slice(CAPTURE.indexOf('async function capturePlate'));
    expect(CAPTURE).toContain('[data-testid="sessions-plate"]');
    expect(CAPTURE).toContain('[data-testid="messages-plate"]');
    expect(crop).toContain('sessions-thread-sessions');
    expect(crop).toContain('sessions-thread-messages');
    expect(crop).toContain('session-message-body');
    expect(crop).toMatch(/capture \$\{captureWidth\}x\$\{captureHeight\} CSS px, the shortest glyph is/);
    expect(SESSIONS).toContain('data-testid="sessions-plate"');
    expect(SESSIONS).toContain('data-testid="messages-plate"');
  });
});

describe('the demo never shows the first-run plate', () => {
  test('the gate tests the demo flag, not the literal tenant id', () => {
    expect(COMMAND_CENTER).toContain('if (!on || me.demo) return;');
    expect(COMMAND_CENTER).not.toContain("me.user.sub === 'demo'");
  });
});
