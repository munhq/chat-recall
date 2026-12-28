/**
 * The parts for a test of the code index of the daemon: a git repository of any size, a
 * `codeindex` that answers from the file list, and a process that runs one pass as the
 * daemon does, with the node flags of the unit.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { isJunkWorkspacePath } from '@chat-recall/engine/core/code/collector.js';

const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

/** A new folder that the collector accepts: it refuses a path with a `tmp` or `.cache` part. */
export function makeWorkspaceDir(): string {
  for (const root of [tmpdir(), process.cwd(), homedir(), '/dev/shm', '/var/lib']) {
    if (isJunkWorkspacePath(root)) continue;
    try { return mkdtempSync(join(root, 'code-index-fixture-')); } catch { /* not writable */ }
  }
  throw new Error('no writable folder outside a temporary path');
}

async function git(dir: string, args: string[], input?: Iterable<string>): Promise<void> {
  const p = spawn('git', ['-C', dir, ...args], { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'inherit'] });
  const closed = once(p, 'close');
  if (input && p.stdin) {
    for (const s of input) if (!p.stdin.write(s)) await once(p.stdin, 'drain');
    p.stdin.end();
  }
  const [code] = await closed;
  if (code !== 0) throw new Error(`git ${args[0]} ended with ${code}`);
}

const data = (s: string): string => `data ${Buffer.byteLength(s)}\n${s}\n`;

/** Path of file `i` in the generated repository. */
export const fixtureFile = (i: number): string => `src/p${i % 100}/f${i}.ts`;

/** A repository where the first commit adds `files` files and each later commit changes one. Every second commit has an AI marker. */
export async function makeRepo(dir: string, commits: number, files: number): Promise<void> {
  await git(dir, ['init', '-q']);
  await git(dir, ['fast-import', '--quiet'], (function* () {
    const body = 'This line tells why the change exists. '.repeat(50);
    for (let c = 0; c < commits; c++) {
      const head = `commit refs/heads/fixture\ncommitter t <t@example.com> ${1_700_000_000 + c} +0000\n`
        + data(`change ${c}\n\n${body}\n${c % 2 ? 'Co-Authored-By: Claude <noreply@anthropic.com>\n' : ''}`);
      const changed = c === 0 ? Array.from({ length: files }, (_, i) => i) : [c % files];
      yield head + changed.map((f) => `M 100644 inline ${fixtureFile(f)}\n` + data(`export function f${f}(a: number) {\n  if (a > ${c}) return 1;\n  if (a < 0) return 2;\n  return a;\n}\n`)).join('');
    }
  })());
  await git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/fixture']);
  await git(dir, ['reset', '-q', '--hard']);
}

/**
 * A `codeindex` that lists `files` files. It adds one line to `startsFile` when it starts.
 * `mode` is `ok`, `empty` (it lists no file, as for a refused folder) or `hang` (no answer).
 */
export function makeCodeindex(dir: string, files: number, startsFile: string, mode: 'ok' | 'empty' | 'hang' = 'ok'): string {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'codeindex.cjs');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(startsFile)}, 'start\\n');
const N = ${files}, mode = ${JSON.stringify(mode)};
const file = (i) => 'src/p' + (i % 100) + '/f' + i + '.ts';
const finding = (i) => ({ file: file(i % N), line: 1, rule: 'rule_' + (i % 9), line_text: 'x'.repeat(200), category: 'todo_marker', snippet: 'x'.repeat(200) });
const answers = {
  index_workspace: () => 'ok',
  status: () => JSON.stringify({ files: N, symbols: N }),
  get_tree: () => JSON.stringify(mode === 'empty' ? [] : Array.from({ length: N }, (_, i) => ({ path: file(i), language: 'typescript', symbols: 1, lines: 5 }))),
  analyze: () => JSON.stringify({ findings: Array.from({ length: N }, (_, i) => finding(i)) }),
  get_imports: (a) => { const i = Number(/f(\\d+)\\.ts$/.exec(a.path)[1]); return Array.from({ length: 20 }, (_, k) => file((i + k + 1) % N)).join('\\n'); },
  plan_change: () => '{}',
};
if (mode === 'hang') setInterval(() => {}, 1000);
else require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: answers[m.params.name](m.params.arguments) }] } }) + '\\n');
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Bundle the daemon process and the index process, as scripts/bundle.mjs does. */
export async function buildDaemon(outdir: string): Promise<string> {
  await build({
    stdin: {
      contents: `
        import { runCodeIndexPass } from './code-index-pass.js';
        const o = JSON.parse(process.argv[2]);
        const result = await runCodeIndexPass(o.workspaces, {
          targets: [{ serverUrl: o.server }], binPath: o.bin, collectorVersion: 1, intervalMs: o.intervalMs,
          log: (m) => process.stderr.write(m + '\\n'),
        });
        process.stdout.write(JSON.stringify({ result, peakMb: Math.round(process.resourceUsage().maxRSS / 1024) }));
      `,
      resolveDir: src('../'),
      loader: 'ts',
    },
    outfile: join(outdir, 'daemon.mjs'),
    ...shared,
  });
  await build({ entryPoints: [src('../code-index-child.ts')], outfile: join(outdir, 'code-index-child.js'), ...shared });
  writeFileSync(join(outdir, 'package.json'), '{"type":"module"}');
  return join(outdir, 'daemon.mjs');
}

const shared = {
  bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error',
  alias: { '@chat-recall/engine': src('../../../engine/src') },
  external: ['pg', '@lancedb/lancedb', 'better-sqlite3', '@munhq/*'],
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
} as const;

export interface DaemonOptions { workspaces: string[]; server: string; bin: string; intervalMs: number }

/** Start one daemon process that runs one pass. */
export function startDaemon(script: string, dataDir: string, o: DaemonOptions) {
  const p = spawn(process.execPath, ['--max-old-space-size=640', '--max-semi-space-size=2', '--expose-gc', script, JSON.stringify(o)], {
    env: { ...process.env, CHAT_RECALL_DATA_DIR: dataDir, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let log = '';
  p.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
  p.stderr.setEncoding('utf8').on('data', (d: string) => { log += d; });
  const done = once(p, 'close').then(() => ({
    log,
    ...(stdout ? JSON.parse(stdout) : { result: null, peakMb: null }) as {
      result: import('../code-index-pass.js').CodeIndexPassResult | null; peakMb: number | null;
    },
  }));
  return { process: p, done };
}
