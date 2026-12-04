/**
 * The Decisions register puts the recorded rows before the gaps.
 *
 * The demo captured the Decisions screen as an empty register: the band of 10
 * undecided areas came first and pushed "Settled" to y = 1057 px at a
 * 1440x1000 viewport, below the fold of the figure. The two seeded decisions
 * were in the DOM and invisible in the shot.
 *
 * The ordering is a property of the source, and this suite runs in node with no
 * DOM, so the check reads the component and asserts the position of each band.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(resolve(HERE, 'Decisions.tsx'), 'utf-8');

const at = (marker: string) => {
  const i = SOURCE.indexOf(marker);
  expect(i, `Decisions.tsx has no band "${marker}"`).toBeGreaterThan(-1);
  return i;
};

describe('Decisions band order', () => {
  const settled = at('title="Settled"');
  const gaps = at('title="Needs a decision"');
  const history = at('title="Found in your history"');

  test('the settled rows come before the undecided areas', () => {
    expect(settled).toBeLessThan(gaps);
  });

  test('the candidates come last', () => {
    expect(history).toBeGreaterThan(gaps);
    expect(history).toBeGreaterThan(settled);
  });

  test('the empty settled text points at the bands below it', () => {
    expect(SOURCE).toContain('Decide one of the areas below');
    expect(SOURCE).not.toContain('Decide one of the areas above');
  });
});
