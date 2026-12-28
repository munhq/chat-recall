/**
 * One code-intelligence pass of the daemon: index each workspace in a child process,
 * send the result to every server, and record what happened in the cursor.
 */
import { fetchWithTimeout } from './http.js';
import {
  orderByStaleness, noteIndexed, noteStarted, noteFailed, pruneCursor, readCursor,
  retryWaitMs, workspaceFingerprint, isUnchangedSinceIndexed,
} from './code-index-cursor.js';
import { indexInProcess, type IndexOutcome } from './code-index-process.js';
import { reclaimCgroup, releaseMemory, shouldPause, startBudget, usedMb } from './memory-guard.js';

export interface CodeIndexTarget { serverUrl: string; token?: string | null }

export interface CodeIndexDeps {
  targets: CodeIndexTarget[];
  binPath: string;
  collectorVersion: number;
  /** The time between two passes, and the wait of a workspace whose index failed. */
  intervalMs: number;
  log: (msg: string) => void;
  /** Index one workspace. The default starts the child process. */
  index?: (workspace: string) => Promise<IndexOutcome>;
}

export interface CodeIndexPassResult {
  indexed: number;
  unchanged: number;
  failed: number;
  /** Workspaces whose index failed less than one interval ago. */
  waiting: number;
  /** When the first failed workspace can run again, in ms from now, or null. */
  retryInMs: number | null;
}

/** Send one result. The return value is the reason to try again later, or null. */
async function send(target: CodeIndexTarget, body: Buffer, log: (msg: string) => void): Promise<string | null> {
  const base = target.serverUrl.replace(/\/+$/, '');
  try {
    const res = await fetchWithTimeout(`${base}/api/code/index`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(target.token ? { authorization: `Bearer ${target.token}` } : {}) },
      body: new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength),
    }, 60_000);
    await res.body?.cancel().catch(() => undefined);   // gives the connection back
    if (res.ok) return null;
    if (res.status >= 500) return `${base} answered ${res.status}`;
    // The same result gets the same refusal, so the workspace counts as done.
    log(`code intelligence: ${base} refused the result with ${res.status}`);
    return null;
  } catch (e) {
    return `${base} gave no answer: ${e instanceof Error ? e.message : e}`;
  }
}

/**
 * Index one workspace and send the result. A failure is recorded with its reason, and
 * the workspace waits for one interval. The record is on disk before the index starts,
 * so an index that ends the daemon also waits.
 */
export async function indexWorkspace(workspace: string, deps: CodeIndexDeps, fp?: string | null): Promise<boolean> {
  const t0 = Date.now();
  noteStarted(workspace, t0);
  deps.log(`code intelligence: indexing ${workspace} …`);
  const outcome = await (deps.index ?? ((w) => indexInProcess({ workspace: w, binPath: deps.binPath })))(workspace);
  let reason: string | null = null;
  if (!outcome.ok) reason = outcome.reason;
  else {
    const { body } = outcome;
    const answers = await Promise.all(deps.targets.map((target) => send(target, body, deps.log))); // desk: allow Q-PERF-5 each request goes to a different server
    reason = answers.find((a) => a !== null) ?? null;
  }
  if (reason !== null) {
    noteFailed(workspace, Date.now(), reason);
    deps.log(`code intelligence: the index of ${workspace} failed after ${Math.round((Date.now() - t0) / 1000)}s (${reason}) — next try in ${Math.round(deps.intervalMs / 60_000)} minutes`);
    return false;
  }
  noteIndexed(workspace, Date.now(), fp);
  return true;
}

export async function runCodeIndexPass(discovered: string[], deps: CodeIndexDeps): Promise<CodeIndexPassResult> {
  const { log, intervalMs } = deps;
  pruneCursor(discovered, intervalMs);
  // Least-recently-indexed first. discoverWorkspaces() sorts by recency, so during a
  // crash loop the same one or two were indexed on every restart and the tail of the
  // list was never reached: 8,919 `indexing` lines against 382 completions.
  const workspaces = orderByStaleness(discovered);
  const cursor = readCursor();
  const budget = startBudget(usedMb());
  const out: CodeIndexPassResult = { indexed: 0, unchanged: 0, failed: 0, waiting: 0, retryInMs: null };
  const retryIn = (ms: number): void => { out.retryInMs = Math.min(out.retryInMs ?? ms, ms); };
  for (const [i, ws] of workspaces.entries()) {
    // The pass stops at the memory bound (issue #16). The next pass continues with the
    // workspaces that wait, because the cursor records the completed ones.
    const used = usedMb();
    if (shouldPause(used, budget, out.indexed)) {
      releaseMemory();
      reclaimCgroup();
      log(`code intelligence: paused at the memory bound (used=${used}MB, started at ${budget.baselineMb}MB) — ${workspaces.length - i} workspace(s) wait for the next pass`);
      break;
    }
    const wait = retryWaitMs(ws, cursor, intervalMs);
    if (wait > 0) { out.waiting++; retryIn(wait); continue; }
    // A workspace whose code did not change since its last completed scan gives the
    // same result again. Every restart used to start a pass that rescanned all of them.
    const fp = workspaceFingerprint(ws, deps.collectorVersion);
    if (isUnchangedSinceIndexed(ws, fp, cursor)) { out.unchanged++; continue; }
    if (await indexWorkspace(ws, deps, fp)) out.indexed++; // desk: allow Q-PERF-5 one index at a time bounds the memory, and each result is one request
    else { out.failed++; retryIn(intervalMs); }
    releaseMemory();
    reclaimCgroup();   // take back the file pages that the index read
  }
  if (out.indexed + out.unchanged + out.waiting + out.failed > 0) {
    log(`code intelligence: indexed ${out.indexed}/${workspaces.length} workspace(s), ${out.unchanged} unchanged, ${out.failed} failed, ${out.waiting} wait after a failure`);
  }
  return out;
}
