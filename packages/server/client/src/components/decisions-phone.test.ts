/**
 * A decision on a phone. A fixed area column and a date column once left 74 px
 * of a 362 px row for the decision, so its text became six short lines.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const css = read('../index.css');

describe('a decision row on a phone', () => {
  it('takes its columns from the stylesheet', () => {
    expect(read('./Decisions.tsx')).toContain('className="cr-dec-row"');
    expect(css).toMatch(/\.cr-dec-row\s*\{[^}]*grid-template-columns: 120px 1fr auto/);
  });

  it('gives the decision text the full width below 640px', () => {
    const block = css.slice(css.indexOf('@media (max-width: 640px) {\n  .cr-dec-row'));
    expect(block).toContain('grid-template-columns: 1fr auto');
    expect(block).toContain('.cr-dec-row > :nth-child(2) { grid-area: 2 / 1 / 3 / 3; }');
  });
});
