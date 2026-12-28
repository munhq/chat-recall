// Run the check `request-budget` in parts at the same time, so that it ends in about the time of one part.
//
//   node test/request-budget/shards.mjs [arguments of run.mjs]
//
// Each part is one run of .desk/workflows/request-budget/run.mjs with its own PostgreSQL and its own servers. Its config
// is the section `routes` of .desk/config.json with a part of the routes. One more run compares the routes with the code
// (`--list`), because a part does not know the routes of the others. With an argument, such as `--only "GET /health"`,
// there is one run with the whole config.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUN = '.desk/workflows/request-budget/run.mjs';
/**
 * A part keeps about two processors busy: its database and its server. The number is the same on each machine, because a
 * route reads less when a route before it in the same part filled a cache of the server.
 * The position of a route in the config gives its part. Add a new route at the end of its lists, so that each other
 * route keeps its part and its caches.
 */
const PARTS = 4;
/** A line that names a fault. The other lines are the table and the notes of a run. */
const FAULT = /^(FAIL|request-budget:|\s+at )/;
/** The fault of a route that is over its time, with the name of the route. */
const SLOW = /^FAIL (.+?) is over its budget: \d+ ms at the 95th percentile/;

/** Run the check, and give its exit code and its output. */
function run(args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [RUN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => out.push(chunk));
    child.once('close', (code) => done({ code: code ?? 2, text: Buffer.concat(out).toString() }));
  });
}

/** The config of a part: each source and each budget with the routes `mine`. */
function part(routes, mine) {
  const pick = (map = {}) => Object.fromEntries(Object.entries(map).filter(([route]) => mine.has(route)));
  const sources = routes.sources
    .map((source) => ({ ...source, routes: source.routes.filter((route) => mine.has(route)) }))
    .filter((source) => source.routes.length > 0);
  // The coverage of the code is the work of the run with `--list`.
  const { code: _, ...others } = routes;
  return { routes: { ...others, sources, budgets: pick(routes.budgets), waits: pick(routes.waits) } };
}

const args = process.argv.slice(2);
if (args.length > 0) {
  const { code, text } = await run(args);
  process.stdout.write(text);
  process.exit(code);
}

const { routes } = JSON.parse(readFileSync('.desk/config.json', 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'request-budget-parts-'));
try {
  const config = (name, mine) => {
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(part(routes, new Set(mine))));
    return file;
  };
  const configs = Array.from({ length: PARTS }, (_, i) => config(i, Object.keys(routes.budgets).filter((_, at) => at % PARTS === i)));
  const start = performance.now();
  const results = await Promise.all([run(['--list']), ...configs.map((file) => run(['--config', file]))]);
  const lines = results.flatMap(({ text }) => text.split('\n').filter((line) => line !== ''));
  let faults = lines.filter((line) => FAULT.test(line));
  // The parts take processors from each other. A route that is over its time next to them runs again with no other part,
  // and this measurement decides. Its limit stays the same.
  const slow = new Set(faults.map((line) => SLOW.exec(line)?.[1]).filter(Boolean));
  if (slow.size > 0) {
    const alone = await run(['--config', config('alone', slow)]);
    const again = alone.text.split('\n').filter((line) => line !== '');
    faults = [...faults.filter((line) => !SLOW.test(line)), ...again.filter((line) => SLOW.test(line) || / was not measured: /.test(line))];
    lines.push(`${slow.size} routes were over their time next to the other parts, and they ran again alone:`, ...again.filter((line) => !FAULT.test(line)));
    results.push(alone);
  }
  // Each part prints its own header and its own notes.
  const table = [...new Set(lines.filter((line) => !FAULT.test(line)))];
  console.log([...table, '', ...faults].join('\n'));
  console.log(`request-budget: ${Object.keys(routes.budgets).length} routes in ${PARTS} parts, ${faults.length} lines of faults, ${((performance.now() - start) / 1000).toFixed(0)} s`);
  // A part that failed and named no fault did not run to its end.
  const broken = results.some(({ code, text }) => code > 1 || (code === 1 && !/^FAIL /m.test(text)));
  process.exitCode = broken ? 2 : Number(faults.length > 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
