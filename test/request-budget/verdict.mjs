// How the parts of the check `request-budget` become one result (shards.mjs).

/** A line that names a fault. The other lines are the table and the notes of a run. */
export const FAULT = /^(FAIL|request-budget:|\s+at )/;
/** The fault of a route that is over its time, with the name of the route. */
export const SLOW = /^FAIL (.+?) is over its budget: \d+ ms at the 95th percentile/;
/** The note of a route that other work on the machine left with no result, with the name of the route. */
export const OPEN = /^NO VERDICT (.+?): \d+ rounds?, /;

/** The exit code that desk records as an error of the runner. desk queues such a run again, and it is never a pass. */
export const EXIT_INFRA = 75;

/** The routes that run again with no other part: over their time, or with no verdict. The parts are "other work" for each other. */
export const routesToRepeat = (lines) => new Set(lines.map((line) => (SLOW.exec(line) ?? OPEN.exec(line))?.[1]).filter(Boolean));

/** True when a run stopped before its end: it failed and named no fault, or it has an open route that it did not name. */
export const isBroken = ({ code, text }) => (code === 1 && !/^FAIL /m.test(text)) || (code === EXIT_INFRA && !/^NO VERDICT /m.test(text)) || (code > 1 && code !== EXIT_INFRA);

/** The exit code of the check: 2 when a run stopped before its end, 1 for a fault, 75 when a route still has no verdict, and 0 for a pass. */
export function exitCodeOf({ results, faults, open }) {
  if (results.some(isBroken)) return 2;
  if (faults.length > 0) return 1;
  return open.length > 0 ? EXIT_INFRA : 0;
}
