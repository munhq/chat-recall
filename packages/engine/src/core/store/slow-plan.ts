/**
 * Where the time of a slow statement goes, in numbers only (#95).
 *
 * A trace shows that one statement took 1,574 ms, and not which step of it. The plan of the same statement does. It also
 * holds the words that the user typed, so a log line takes the kind of each step, its index and its counts, and no
 * condition.
 */

/** A statement over this time gets a plan. */
export const SLOW_MS = 500;
/** One process reads one plan in this time, because the plan runs the statement again. */
const PAUSE_MS = 60_000;

interface PlanNode {
  'Node Type'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Actual Total Time'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Lossy Heap Blocks'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  'I/O Read Time'?: number;
  'Shared I/O Read Time'?: number;
  Plans?: PlanNode[];
}

/** One line for each step: its depth, its kind and its numbers. The time and the blocks hold those of the steps under it. */
export function planSteps(node: PlanNode, depth = 0): string[] {
  const loops = node['Actual Loops'] ?? 0;
  const numbers: Array<[string, number | undefined]> = [
    ['ms', (node['Actual Total Time'] ?? 0) * loops],
    ['rows', (node['Actual Rows'] ?? 0) * loops],
    ['loops', loops > 1 ? loops : undefined],
    ['filtered', node['Rows Removed by Filter']],
    ['rechecked', node['Rows Removed by Index Recheck']],
    ['lossy', node['Lossy Heap Blocks']],
    ['hit', node['Shared Hit Blocks']],
    ['read', node['Shared Read Blocks']],
    ['read_ms', node['Shared I/O Read Time'] ?? node['I/O Read Time']],
    ['temp', node['Temp Written Blocks']],
  ];
  const text = numbers.filter(([name, n]) => n !== undefined && (n > 0 || name === 'ms' || name === 'rows')).map(([name, n]) => `${name}=${Math.round(n!)}`).join(' ');
  const name = [node['Node Type'] ?? '?', node['Index Name']].filter(Boolean).join(' ');
  return [`${depth} ${name}: ${text}`, ...(node.Plans ?? []).flatMap((child) => planSteps(child, depth + 1))];
}

let last = -Infinity;

/** Read the plan of a statement that took `ms`, when it is slow and the last plan is a minute old. Undefined is no plan. */
export async function slowPlan(ms: number, explain: (prefix: string) => Promise<any[]>, now = Date.now()): Promise<string[] | undefined> {
  if (ms < SLOW_MS || now - last < PAUSE_MS) return undefined;
  last = now;
  const [row] = await explain('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ');
  return planSteps(row['QUERY PLAN'][0].Plan);
}
