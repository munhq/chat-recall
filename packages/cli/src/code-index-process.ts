/**
 * Run the code index of one workspace in a child process.
 *
 * The guard of the daemon reads `memory.current` of its cgroup, and the `codeindex`
 * process of an index counts there. On 2026-12-28 the daemon ended itself at 727 to
 * 829 MB while its own resident size was 266 to 303 MB: the rest was the index of one
 * large repository, which started again after each restart and never ended.
 *
 * Under systemd the child runs in a scope, which is a cgroup of its own with a bound
 * of its own. Elsewhere the child shares the cgroup, and `indexSharesCgroup()` tells
 * the guard to read the resident size of the daemon while the index runs.
 *
 * The daemon gets the result as the bytes of a file and sends them. It never parses them.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownCgroupDir } from './memory-guard.js';

/** Starts the line of stderr that holds the reason of a failure. */
export const REASON_PREFIX = 'code-index: ';

/** Heap ceiling of the child, in MiB. */
export const DEFAULT_INDEX_HEAP_MB = 512;

/** `MemoryMax` of the scope: the child, `codeindex`, git and the secret scanners together. */
const SCOPE_MEMORY_MAX = '2G';

/** An index that runs longer than this is stopped. */
const INDEX_TIMEOUT_MS = 30 * 60_000;

/** The server refuses a body above 16 MB, so a larger result is never read into the daemon. */
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;

const STDERR_TAIL = 8 * 1024;

export type IndexOutcome = { ok: true; body: Buffer } | { ok: false; reason: string };

export interface IndexProcessOpts {
  workspace: string;
  binPath: string;
  /** The child script. The default is the bundled one. */
  script?: string;
  timeoutMs?: number;
}

export function indexHeapMb(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.CHAT_RECALL_CODE_INDEX_HEAP_MB);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_INDEX_HEAP_MB;
}

/** The child script and the node arguments that load it, or null when none exists. */
function childScript(): { path: string; args: string[] } | null {
  // dist/code-index-child.js sits beside dist/watch.js. A daemon that tsx runs from
  // source has the loader of tsx in its own arguments, and the child needs it too.
  const fromTsx = process.execArgv.some((a) => a.includes('tsx'));
  const candidates = ['./code-index-child.js', ...(fromTsx ? ['./code-index-child.ts', '../src/code-index-child.ts'] : []), '../dist/code-index-child.js'];
  for (const rel of candidates) {
    const path = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(path)) return { path, args: rel.endsWith('.ts') ? process.execArgv : [] };
  }
  return null;
}

let scopeProbe: Promise<boolean> | null = null;

/** True when this process is a systemd unit with a memory limit, and systemd gives a scope to a child. */
function canUseScope(): Promise<boolean> {
  scopeProbe ??= new Promise((resolve) => {
    if (process.platform !== 'linux' || !ownCgroupDir()) { resolve(false); return; }
    const p = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true'], { stdio: 'ignore', timeout: 10_000 });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
  return scopeProbe;
}

let sharing = 0;

/** True while an index runs in the cgroup of this process. */
export function indexSharesCgroup(): boolean { return sharing > 0; }

function failureReason(stderr: string, code: number | null, signal: NodeJS.Signals | null): string {
  const line = stderr.split('\n').reverse().find((l) => l.startsWith(REASON_PREFIX));
  if (line) return line.slice(REASON_PREFIX.length).trim();
  if (stderr.includes('heap out of memory')) return `the index process reached its heap limit of ${indexHeapMb()} MB`;
  if (signal === 'SIGKILL') return `the index process was killed (SIGKILL), which the kernel does at the memory limit`;
  return `the index process ended with ${signal ?? `exit code ${code}`}`;
}

/** Index one workspace. It does not throw: a failure is an outcome with its reason. */
export async function indexInProcess(opts: IndexProcessOpts): Promise<IndexOutcome> {
  const script = opts.script ? { path: opts.script, args: [] } : childScript();
  if (!script) return { ok: false, reason: 'the script of the index process is missing (run the build of packages/cli)' };
  const scope = await canUseScope();
  let dir: string;
  try { dir = mkdtempSync(join(tmpdir(), 'chat-recall-index-')); }
  catch (e) { return { ok: false, reason: `no folder for the result: ${e instanceof Error ? e.message : e}` }; }
  const resultFile = join(dir, 'result.json');
  const node = [process.execPath, `--max-old-space-size=${indexHeapMb()}`, ...script.args, script.path, opts.workspace, opts.binPath, resultFile];
  // `systemd-run --scope` replaces itself with the command, so the pid, stdin and stderr are those of the child.
  const [cmd, ...args] = scope
    ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', '-p', `MemoryMax=${SCOPE_MEMORY_MAX}`, '--', ...node]
    : node;
  if (!scope) sharing++;
  try {
    const failure = await new Promise<string | null>((resolve) => {
      const timeoutMs = opts.timeoutMs ?? INDEX_TIMEOUT_MS;
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
      child.stdin.on('error', () => { /* the child ended first */ });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => { stderr = (stderr + d).slice(-STDERR_TAIL); });
      child.on('error', (e) => { clearTimeout(timer); resolve(`the index process did not start: ${e.message}`); });
      const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
        clearTimeout(timer);
        child.stdin.destroy();
        child.stderr.destroy();
        if (timedOut) resolve(`no result after ${Math.round(timeoutMs / 1000)}s`);
        else resolve(code === 0 ? null : failureReason(stderr, code, signal));
      };
      child.on('close', settle);
      // A scanner that the child started can hold stderr open after the child ends.
      child.on('exit', (code, signal) => { setTimeout(() => settle(code, signal), 2_000).unref(); });
    });
    if (failure) return { ok: false, reason: failure };
    const size = statSync(resultFile).size;
    if (size > MAX_RESULT_BYTES) return { ok: false, reason: `the result has ${Math.round(size / 1048576)} MB, above the ${MAX_RESULT_BYTES / 1048576} MB that the server accepts` };
    return { ok: true, body: readFileSync(resultFile) };
  } catch (e) {
    return { ok: false, reason: `the result was not read: ${e instanceof Error ? e.message : e}` };
  } finally {
    if (!scope) sharing--;
    rmSync(dir, { recursive: true, force: true });
  }
}
