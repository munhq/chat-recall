// Read the log of the server after the check `request-budget`, and fail on each request that broke a data rule of
// packages/server/src/data/rules.ts, and on each query that ran outside a request, a job or a migration.
//
//   node test/request-budget/rules.mjs <log>
//
// The rule `database-time` is not in this check: the parts of the check share the processors, and `p95Ms` of
// .desk/config.json measures the time of each route again alone.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** One line for each route and rule that the log names, with the largest values. */
export function ruleFaults(log) {
  const routes = new Map();
  const faults = new Set();
  for (const line of log.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.msg === 'query outside a request') faults.add(`FAIL a query ran outside a request, a job or a migration: ${entry.statement}`);
    if (entry?.msg !== 'data rule broken') continue;
    for (const rule of entry.broken.filter((name) => name !== 'database-time')) {
      const key = `${entry.route} ${rule}`;
      const worst = routes.get(key) ?? { route: entry.route, rule, queries: 0, rows: 0, times: 0 };
      worst.queries = Math.max(worst.queries, entry.queries);
      worst.rows = Math.max(worst.rows, entry.rows);
      if ((entry.repeated?.times ?? 0) > worst.times) Object.assign(worst, entry.repeated);
      routes.set(key, worst);
    }
  }
  for (const { route, rule, queries, rows, times, statement } of routes.values()) {
    const repeated = statement ? `, and one statement ran ${times} times: ${statement}` : '';
    faults.add(`FAIL ${route} broke the data rule ${rule}: ${queries} queries, ${rows} rows${repeated}`);
  }
  return [...faults].sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const faults = ruleFaults(readFileSync(process.argv[2], 'utf8'));
  for (const fault of faults) console.log(fault);
  console.log(`request-budget: ${faults.length} faults of the data rules`);
  process.exitCode = Number(faults.length > 0);
}
