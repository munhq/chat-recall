// How the parts of the check `request-budget` become one result (shards.mjs).

/** A line that names a fault. The other lines are the table and the notes of a run. */
export const FAULT = /^(FAIL|request-budget:|\s+at )/;
/** The fault of a route that is over its time, with the name of the route. */
export const SLOW = /^FAIL (.+?) is over its budget: \d+ ms at the 95th percentile/;
/** The note of a route that other work on the machine left with no result, with the name of the route. */
export const OPEN = /^NO VERDICT (.+?): \d+ rounds?, /;

/** A fault that the pass alone can decide: the time of a route, or a route that gave no answer. */
const DECIDED_ALONE = /^FAIL (.+? is over its budget: \d+ ms |.+? was not measured: )/;

/**
 * The faults after the repeat. The first pass counts the queries and the blocks of each route, and other work does not change
 * a count, so its counts stay. The pass alone decides the time. Its counts are of another state: a route that ran before in
 * the part had filled a cache of the server. `TOOL recall_claude_suggestions` reads 2006 blocks in its part and 5888 alone,
 * and the runs 78764 and 78781 failed for that. `notes` holds such a count, so the log still shows it.
 */
export function faultsAfterRepeat(faults, again) {
  const failed = again.filter((line) => /^FAIL /.test(line));
  return {
    faults: [...new Set([...faults.filter((line) => !SLOW.test(line)), ...failed.filter((line) => DECIDED_ALONE.test(line))])],
    notes: failed.filter((line) => !DECIDED_ALONE.test(line)).map((line) => line.replace(/^FAIL /, 'note, alone on a new server: ')),
  };
}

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
