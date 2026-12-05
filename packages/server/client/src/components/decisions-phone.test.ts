/**
 * The settled decision rows on a phone.
 *
 * Measured on the demo tenant at 390px: the settled row was a grid of
 * "150px 1fr auto" at a gap of 16px, so of a 362px row the area took 150px,
 * the date 82px, and the decision text 74px. A two-sentence decision then
 * wrapped to six short lines, and the screenshot read as a column of single
 * phrases. These tests hold the fix in place: the columns live in a class, and
 * below 640px the row gives the text the whole width.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const decisions = read('./Decisions.tsx');
const css = read('../index.css');

describe('a decision row on a phone', () => {
  it('takes its columns from the stylesheet, not from an inline grid', () => {
    expect(decisions).toContain('className="cr-dec-row"');
    expect(decisions).not.toContain("gridTemplateColumns: '150px 1fr auto'");
    expect(css).toMatch(/\.cr-dec-row\s*\{[^}]*grid-template-columns: 150px 1fr auto/);
  });

  it('gives the decision text the full width below 640px', () => {
    const block = css.slice(css.indexOf('@media (max-width: 640px) {\n  .cr-dec-row'));
    expect(block).toContain('grid-template-columns: 1fr auto');
    expect(block).toContain('.cr-dec-row > :nth-child(2) { grid-area: 2 / 1 / 3 / 3; }');
  });

  it('draws the gap rows with the same row, on the warn ground', () => {
    expect(decisions).toContain('className="cr-dec-row cr-dec-gap"');
    expect(css).toMatch(/\.cr-dec-row\.cr-dec-gap\s*\{[^}]*background: var\(--cr-warn-surf\)/);
  });
});
