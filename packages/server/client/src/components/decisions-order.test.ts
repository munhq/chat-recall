/**
 * The decisions page starts with what is decided. The open areas and the guesses
 * follow, so they never push a decision off the first screen.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'Decisions.tsx'), 'utf-8');
const at = (marker: string) => {
  const i = SOURCE.indexOf(marker);
  expect(i, `Decisions.tsx has no ${marker}`).toBeGreaterThan(-1);
  return i;
};

describe('the order of the decisions page', () => {
  test('what is decided comes before the open areas and the guesses', () => {
    const decided = at('title="Decided"');
    const open = at('title="Not decided"');
    const found = at('<Found rows');
    expect(decided).toBeLessThan(open);
    expect(decided).toBeLessThan(found);
  });
});
