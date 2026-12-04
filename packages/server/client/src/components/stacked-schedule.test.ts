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

const PRIMITIVES = read('primitives.tsx');
const SESSIONS = read('SessionsView.tsx');
const FIRST_RUN = read('FirstRunChecklist.tsx');
const COMMAND_CENTER = read('CommandCenter.tsx');
const CSS = read('../index.css');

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

describe('the demo never shows the first-run plate', () => {
  test('the gate tests the demo flag, not the literal tenant id', () => {
    expect(COMMAND_CENTER).toContain('if (!on || me.demo) return;');
    expect(COMMAND_CENTER).not.toContain("me.user.sub === 'demo'");
  });
});
