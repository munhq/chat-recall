/**
 * Every `cr-*` class that the task pages render has a rule in index.css.
 *
 * TypeScript does not read CSS. A removed rule once sent the status and the
 * assignee pickers to production as unstyled browser controls with no focus ring.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(resolve(here, f), 'utf-8');
const css = read('../index.css');
const PAGES = ['TeamTasks.tsx', 'TaskDetail.tsx', 'TaskRules.tsx'];

/** The class names in each `className` attribute, with both branches of a condition. */
function renderedClasses(src: string): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/className=(?:"([^"]*)"|\{([^}]*)\})/g)) {
    for (const name of (m[1] ?? m[2] ?? '').match(/\bcr-[a-z0-9-]+/g) ?? []) out.add(name);
  }
  return out;
}

describe('the styles of the task pages', () => {
  const used = new Set(PAGES.flatMap((p) => [...renderedClasses(read(p))]));

  test('the test finds the classes', () => {
    expect(used.size).toBeGreaterThan(20);
    expect(used.has('cr-task')).toBe(true);
    expect(used.has('cr-board-list')).toBe(true);
  });

  test('every class has a rule', () => {
    const missing = [...used].filter((c) => !new RegExp(`\\.${c}(?![a-z0-9-])`).test(css)).sort();
    expect(missing, `no CSS rule for: ${missing.join(', ')}`).toEqual([]);
  });

  test('the switch shows keyboard focus', () => {
    expect(css).toMatch(/\.cr-switch input:focus-visible \+ i \{[^}]*outline/);
  });

  test('no task style has a colour outside the tokens', () => {
    const block = css.slice(css.indexOf(' Tasks ───'), css.indexOf('/* end: Tasks */'));
    expect(block.length).toBeGreaterThan(2000);
    expect(block.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
  });
});
