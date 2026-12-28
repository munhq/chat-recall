/**
 * code-collector — the TS port of codeindex's dashboard.py.
 *
 * Drives the local `codeindex` Zig binary over MCP stdio (the binary has no CLI
 * analyze flag), runs the analyses, then enriches with git churn, AI-authorship,
 * and complexity — and synthesises a ranked, actionable plan. Emits the four
 * persisted shapes (project / findings / hotspots / actions) ready to sync.
 *
 * Runs LOCALLY (needs the repo's files + git history on disk), like the toolkit
 * sync executor. The server only stores + renders what this produces.
 */

import { spawn } from 'node:child_process';
import { execSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';

import { resolveProjectId } from '../project-resolver.js';
import { codeFindingIds } from '../../types/code-intel.js';
import { checkCodeindexStatus, installCodeindex } from '../companions.js';
import { redactSecrets } from '../secret-redactor.js';
import { scanDirForSecrets } from '../secret-scanner.js';
import {
  FINDING_WHY, secFix,
  securityPrompt, literalPrompt, clonePrompt, duplicationPrompt, deadCodePrompt, hotspotPrompt, couplingPrompt, cyclePrompt,
  unwrapPrompt, coveragePrompt, architecturePrompt,
  crossrefPrompt, typeDriftPrompt, schemaPrompt, migrationPrompt, manifestPrompt,
} from './prompts.js';
import type {
  CodeProjectInput, CodeFindingInput, CodeHotspotInput, CodeActionInput,
  CodeSeverity, CodeMapNode, CodeMapEdge, CodeBlastRadius,
} from '../../types/code-intel.js';

/**
 * Collector logic version — bump whenever finding/action synthesis changes in a
 * way that should re-derive stored data. The server stamps this on each project;
 * the watch daemon re-indexes any project stamped with an older version (see
 * collector-migrate.ts) so quality fixes propagate without a wipe.
 *   1 — original.
 *   2 — FP purge: heuristic-security rules dropped from actions, test/example
 *       secrets excluded, common-name reinvention skipped, dead-code batch
 *       removed, non-code hotspots excluded, junk-path guard.
 *   3 — identity + coverage. Finding ids gained the title and their ordinal now
 *       counts distinct LINES, so a repeated emission is one finding rather than
 *       four; roll-up actions stamp the findings they summarise, so the board
 *       files the summary or its members and never both. Both need stored data
 *       re-derived: the ids change, and `covers` is empty until a run writes it.
 */
export const COLLECTOR_VERSION = 3;

const ANALYSES = [
  'health', 'security', 'duplication', 'clones', 'literal_scan', 'coupling', 'cycles', 'dead_code',
  // deeper analyzers with per-item findings:
  'unwrap_audit', 'test_coverage', 'architecture',
  // count-only analyzers (folded into project stats, no per-item detail emitted):
  'crossref', 'type_drift', 'db_schema', 'migration_parity', 'manifest_compliance',
] as const;
// Code you did not write and cannot fix: generated output, vendored trees, and
// build artefacts. The list grew after a real board filled with cards about
// three.js bundles ("inflate copy-pasted 4× (899 lines each)") and Go ABI
// bindings (events.gen.go) — nobody refactors a minified bundle, and the fix for
// generated code is a change to its generator.
const GENERATED = [
  'generated/', '__generated__/', '.pb.go', '.gen.', '_pb2.py', '/gen/', '.g.dart',
  '/node_modules/', '/vendor/', '/third_party/', '/site-packages/',
  // Lockfiles. '.lock' alone catches yarn.lock, Cargo.lock, poetry.lock and
  // composer.lock, and MISSES the two biggest ones in a JS repo —
  // package-lock.json and pnpm-lock.yaml are named '-lock.<ext>'. Found by
  // replacing this file's mirror test with one that calls the real predicate.
  '.lock', '-lock.json', '-lock.yaml',
  '/dist/', '/build/', '/out/', '/target/', '/.next/', '/coverage/',
  '.min.js', '.min.css', '.bundle.js', '-bundle.js', '.map',
];
const CF_RE = /\b(if|for|while|switch|case|catch|elif|when|loop|&&|\|\||\?)\b|\?/g;
const DEPTH = 2;

export interface CollectResult {
  project: CodeProjectInput;
  findings: CodeFindingInput[];
  hotspots: CodeHotspotInput[];
  actions: CodeActionInput[];
}

export interface CollectOpts {
  workspace: string;
  /** Defaults to the codeindex binary resolved via companions.ts. */
  binPath?: string;
  /** Auto-install the binary if missing (default true). */
  autoInstall?: boolean;
  /** Device id recorded on the project row. */
  deviceId?: string | null;
  /** Progress logger. */
  log?: (msg: string) => void;
}

/** Resolve the codeindex binary, installing it if asked + possible. */
export async function resolveCodeindexBin(autoInstall = true): Promise<string> {
  let st = checkCodeindexStatus();
  if (!st.installed && autoInstall) st = await installCodeindex();
  if (!st.installed || !st.path) {
    throw new Error(
      st.unsupportedReason
        ? `codeindex not available: ${st.unsupportedReason}`
        : 'codeindex binary not found. Run `chat-recall companions install` or build it from source.',
    );
  }
  return st.path;
}

/** Hard cap on buffered codeindex MCP output. The replies the collector
 *  consumes are a few MB of JSON; an unbounded `out +=` buffer (plus the
 *  split('\n') copy at close) OOM-killed the watch daemon on big workspaces. */
const MCP_OUT_MAX_BYTES = 64 * 1024 * 1024;

/** Requests that wait for a reply at one time. */
const MCP_WINDOW = 64;

/**
 * Drive the codeindex MCP server and collect the replies by id.
 *
 * Each JSON-RPC line is parsed when it completes, so the buffer holds at most one
 * partial line. The next request goes out when a reply arrives, so at most
 * MCP_WINDOW replies wait in the pipes for any number of files. With `onReply`,
 * each text goes to the caller at once and the returned map stays empty.
 *
 * `timeoutMs` is the longest time without a reply: a repository with many files
 * needs more time in total, and a codeindex that stopped gives no reply at all.
 */
function runMcp(
  binPath: string, workspace: string, calls: any[],
  opts: { timeoutMs?: number; onReply?: (id: number, text: string) => void } = {},
): Promise<Map<number, string>> {
  const { timeoutMs = 180_000, onReply } = opts;
  return new Promise((resolve, reject) => {
    // CODEINDEX_NO_DAEMON keeps the index in this child. Since codeindex 0.5 the
    // default --mcp process is a relay onto a shared workspace daemon. The relay
    // exits when stdin closes, before the daemon has replied, so every collect
    // got zero replies ("returned no files"). Each daemon then stayed in the
    // watch unit's cgroup: 11 of them held about 1 GB and oomd killed the unit
    // every 4 to 5 minutes. The variable is ignored by codeindex before 0.5.
    const p = spawn(binPath, ['--mcp', '--workspace', workspace], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CODEINDEX_NO_DAEMON: '1' },
    });
    const res = new Map<number, string>();
    let pending = '';        // only ever the tail after the last newline
    let sent = 0;
    let answered = 0;
    let failed = false;
    let timer: NodeJS.Timeout;

    const fail = (e: Error): void => {
      if (failed) return;
      failed = true;
      pending = '';
      clearTimeout(timer);
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      reject(e);
    };
    const armTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`codeindex MCP timed out: no reply for ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    };
    const sendNext = (): void => {
      let batch = '';
      while (sent < calls.length && sent - answered < MCP_WINDOW) batch += JSON.stringify(calls[sent++]) + '\n';
      if (batch) p.stdin.write(batch);
      if (sent === calls.length && !p.stdin.writableEnded) p.stdin.end();
    };
    const takeLine = (line: string): void => {
      const t = line.trim();
      if (!t) return;
      let m: any;
      try { m = JSON.parse(t); } catch { return; }
      if (m?.id == null) return;
      answered++;            // an error reply also answers its request
      const text = m.result?.content?.[0]?.text;
      if (typeof text !== 'string') return;
      if (onReply) onReply(Number(m.id), text); else res.set(Number(m.id), text);
    };

    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      if (failed) return;
      armTimer();
      const lines = (pending + d).split('\n');
      pending = lines.pop() ?? '';
      try { for (const line of lines) takeLine(line); }
      catch (e) { fail(e instanceof Error ? e : new Error(String(e))); return; }
      // A single line larger than the whole budget cannot be parsed anyway, and
      // is the only way the buffer can still grow without bound.
      if (pending.length > MCP_OUT_MAX_BYTES) {
        fail(new Error(`codeindex MCP emitted a single line over ${MCP_OUT_MAX_BYTES / 1048576}MB`));
        return;
      }
      sendNext();
    });
    p.on('error', fail);
    // codeindex can exit before it reads every request; `close` settles the call.
    p.stdin.on('error', () => { /* EPIPE */ });
    p.on('close', (_code, signal) => {
      if (failed) return;              // already rejected
      if (signal) { fail(new Error(`codeindex ended with ${signal}`)); return; }
      clearTimeout(timer);
      if (pending) takeLine(pending);  // last line without a trailing newline
      resolve(res);
    });
    armTimer();
    sendNext();
  });
}

const AI_RE = /co-authored-by: claude|generated with.*claude|🤖|noreply@anthropic|codex|gpt-|cursor/i;

/** What the git history gives the collector. */
export interface GitHistory {
  /** File → the number of commits that changed it. A merge does not count. */
  churn: Map<string, number>;
  /** Files that a commit with an AI marker in its message changed. */
  aiFiles: Set<string>;
  aiCommits: number;
  totalCommits: number;
}

/**
 * Read the history in one `git log`, one commit at a time.
 *
 * The collector read all messages into one string of up to 256 MB and then ran
 * one `git show` for each AI commit, which held the event loop: a repository of
 * 20,000 commits, half of them with an AI marker, did not end in 55 s.
 *
 * A folder with no git history gives empty counts. When `timeoutMs` ends, the
 * counts hold the newest commits.
 */
export function readGitHistory(ws: string, timeoutMs = 180_000): Promise<GitHistory> {
  const out: GitHistory = { churn: new Map(), aiFiles: new Set(), aiCommits: 0, totalCommits: 0 };
  return new Promise((resolve) => {
    // Three NUL-terminated fields for each commit: the parents, the message, the files.
    // --cc lists the files of a merge as `git show` does.
    const p = spawn('git', ['-c', 'core.quotepath=off', '-C', ws, 'log', '--no-color', '--no-show-signature', '--cc', '--name-only', '--format=%x00%P%x00%B%x00'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    let field = -1;          // git writes a NUL before the first commit
    let merge = false;
    let ai = false;
    let tail = '';
    const take = (text: string): void => {
      if (field === 0) {
        merge = text.trim().includes(' ');
      } else if (field === 1) {
        out.totalCommits++;
        ai = AI_RE.test(text);
        if (ai) out.aiCommits++;
      } else if (field === 2) {
        for (const ln of text.split('\n')) {
          const f = ln.trim();
          if (!f) continue;
          if (!merge) out.churn.set(f, (out.churn.get(f) ?? 0) + 1);
          if (ai) out.aiFiles.add(f);
        }
      }
      field = (field + 1) % 3;
    };
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      const parts = (tail + d).split('\0');
      tail = parts.pop() ?? '';
      for (const part of parts) take(part);
    });
    p.on('error', () => { clearTimeout(timer); resolve(out); });
    p.on('close', () => {
      clearTimeout(timer);
      if (field === 2) take(tail);
      resolve(out);
    });
  });
}

const call = (id: number, name: string, args: Record<string, unknown> = {}) =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

function parseJson<T>(map: Map<number, string>, id: number, fallback: T): T {
  const t = map.get(id);
  if (!t) return fallback;
  try { return JSON.parse(t) as T; } catch { return fallback; }
}

// Prefix '/' so patterns like '/node_modules/' also match at the string
// start ('node_modules/zod/…' slipped through the bare includes()).
export function isGenerated(rel: string): boolean { const r = '/' + rel; return GENERATED.some((g) => r.includes(g)); }

/** The exclusion patterns, exported so a test asserts THIS list, not a copy. */
export const GENERATED_PATTERNS: readonly string[] = GENERATED;

/** Test/fixture files — flagged secrets there are fake by design, so the
 *  scanners' hits get downgraded to low instead of poisoning the score. */
function isTestFile(rel: string): boolean {
  return /\.(test|spec)\.[a-z]+$|__tests__\/|\/fixtures?\/|\/testdata\//i.test(rel);
}

/** Test OR example/sample files — secrets here (`.env.example`, `*.sample`,
 *  fixtures) are placeholders by design, so they must never become security
 *  TASKS. Broader than isTestFile (which only caps severity for the score). */
function isTestOrExampleFile(rel: string): boolean {
  return isTestFile(rel) || /(^|\/)\.env\.[a-z].*$|\.(example|sample|dist|template)($|\.)|[._-](example|sample|template)[._/]/i.test(rel);
}

/** Docs/config/data files — real source lives in code files. Structural
 *  analyses (hotspots, god-modules) on a README/AGENTS.md/yaml are noise. */
function isNonCodeFile(rel: string): boolean {
  return /\.(md|mdx|rst|txt|json|ya?ml|toml|lock|cfg|ini|conf|env|properties|xml|csv|svg|html?)$|(^|\/)(AGENTS|README|CHANGELOG|LICENSE|CONTRIBUTING|CODEOWNERS)(\.|$)/i.test(rel);
}

/** Generic symbol names that collide across unrelated files by coincidence, so
 *  "reimplemented in N files" is almost always a false positive for them. */
const COMMON_SYMBOL_NAMES = new Set([
  'error', 'err', 'collect', 'run', 'main', 'init', 'setup', 'handler', 'handle', 'index',
  'args', 'options', 'opts', 'config', 'context', 'ctx', 'get', 'set', 'list', 'create',
  'update', 'delete', 'remove', 'parse', 'format', 'validate', 'load', 'save', 'close',
  'open', 'start', 'stop', 'new', 'build', 'make', 'default', 'result', 'response', 'request',
  'data', 'item', 'value', 'name', 'id', 'test', 'query', 'render', 'process', 'execute',
  'call', 'send', 'read', 'write', 'find', 'add', 'toString', 'toJSON', 'equals', 'hash',
]);

/** Secret-shaped security rules — the raw analyzer matches on NAMES
 *  (measured 15/16 false positives, including a `stripe_live_key` critical
 *  that was a doc comment), so this entire domain is delegated to
 *  gitleaks/trufflehog. Broad on purpose: a dropped codeindex rule here is
 *  covered by the real scanners; a kept false critical poisons the score. */
export function isSecretRule(rule: string): boolean {
  return /secret|password|credential|key|token|auth/i.test(rule);
}

/**
 * Temp/scratchpad/cache workspace roots that must never be code-indexed —
 * indexing them produced phantom projects (a god-module with fan-out 1364 on a
 * /tmp/…/scratchpad/…/binaryblob.py). `tmp` is a BOUNDED path component so it
 * catches the bare root `/tmp` and `/var/tmp`, not just `/tmp/sub` (and not a
 * real repo like `.../mytmp`). Call on the trailing-slash-stripped path.
 */
export function isJunkWorkspacePath(ws: string): boolean {
  // Separator-agnostic: the boundary used to be '/' only, so on Windows
  // C:\Users\x\AppData\Local\Temp\scratchpad matched nothing and the daemon
  // code-indexed exactly the temp junk this exists to refuse.
  const norm = ws.replace(/\\/g, '/');
  return /(^|\/)(scratchpad|\.cache|node_modules|\.git|tmp)(\/|$)|claude-1000/i.test(norm);
}


export async function collectCode(opts: CollectOpts): Promise<CollectResult> {
  // Strip a trailing separator of EITHER kind: '/' only left 'C:\repo\' intact,
  // and every prefix comparison below then failed on Windows.
  const ws = opts.workspace.replace(/[/\\]+$/, '');
  const log = opts.log ?? (() => {});
  if (isJunkWorkspacePath(ws)) {
    throw new Error(`refusing to code-index a temp/scratchpad/cache path: ${ws}`);
  }
  const bin = opts.binPath ?? (await resolveCodeindexBin(opts.autoInstall ?? true));
  const projectId = resolveProjectId(ws).id || `path:${ws}`;
  // WORKSPACE-RELATIVE PATHS, ON EITHER SEPARATOR.
  //
  // This was `ws + '/'` compared with startsWith, so on Windows the prefix
  // 'C:\repo/' matched no real path and rel() silently became the identity
  // function. Three things broke at once, all silently:
  //   - readFileSync(join(ws, rel)) got an absolute path joined onto ws and
  //     threw, so complexity fell back to 1 for every file;
  //   - tracked.has(file) compared an absolute Windows path against `git
  //     ls-files` output, which is always forward-slash and relative, so EVERY
  //     secret finding was dropped;
  //   - the stored finding paths were absolute, leaking the developer's home
  //     directory to the server.
  //
  // Compare normalised, and emit forward-slash relatives so a path means the
  // same thing to the server whichever machine produced it.
  const wsNorm = ws.replace(/\\/g, '/');
  const wsPrefix = wsNorm + '/';
  const rel = (p: string) => {
    const n = p.replace(/\\/g, '/');
    let r = n.startsWith(wsPrefix) ? n.slice(wsPrefix.length) : n;
    if (r.startsWith('./')) r = r.slice(2);
    return r;
  };

  // ── Pass 1: index + status + tree + analyses ────────────────────────────
  log(`indexing ${ws} + analyses …`);
  const base = await runMcp(bin, ws, [
    call(1, 'index_workspace', { path: ws }),
    call(2, 'status'),
    call(3, 'get_tree'),
    ...ANALYSES.map((a, i) => call(10 + i, 'analyze', { analysis: a })),
  ]);
  const st = parseJson<any>(base, 2, {});
  const tree = parseJson<any[]>(base, 3, []);
  const A: Record<string, any> = {};
  ANALYSES.forEach((a, i) => { A[a] = parseJson<any>(base, 10 + i, {}); });
  const {
    health, security: sec, duplication: dup, clones, literal_scan: lit, coupling: coup, cycles: cyc, dead_code: dead,
    unwrap_audit: unwrap, test_coverage: coverage, architecture: arch,
    crossref, type_drift: typeDrift, db_schema: dbSchema, migration_parity: migParity, manifest_compliance: manifest,
  } = A as any;

  if (tree.length === 0) {
    throw new Error('codeindex returned no files — is this a code workspace? (it refuses $HOME and /)');
  }

  // ── Pass 2: git churn + AI-authorship + complexity ──────────────────────
  log('git churn + AI-authorship + complexity …');
  const { churn, aiFiles, aiCommits, totalCommits } = await readGitHistory(ws);

  const complexity = (r: string): number => {
    try {
      const txt = readFileSync(join(ws, r), 'utf8');
      if (txt.length > 2_000_000) return 1;       // skip pathological files
      const m = txt.match(CF_RE);
      return 1 + (m ? m.length : 0);
    } catch { return 1; }
  };

  // ── Dependency graph (package-level nodes + edges) ──────────────────────
  log('dependency graph …');
  const files: string[] = tree.map((n) => n.path);
  const pkg = (path: string): string => {
    const parts = rel(path).split('/');
    return parts.length > DEPTH ? parts.slice(0, DEPTH).join('/') : (rel(path).split('/').slice(0, -1).join('/') || rel(path));
  };
  const symByPkg = new Map<string, number>();
  const langFiles = new Map<string, number>();
  const langSymbols = new Map<string, number>();
  const pkgFiles: Record<string, string[]> = {};
  const fileMeta: Record<string, { symbols: number; lang: string }> = {};
  for (const n of tree) {
    const r = rel(n.path); const p = pkg(n.path); const lang = n.language ?? '?';
    symByPkg.set(p, (symByPkg.get(p) ?? 0) + (n.symbols ?? 0));
    langFiles.set(lang, (langFiles.get(lang) ?? 0) + 1);
    langSymbols.set(lang, (langSymbols.get(lang) ?? 0) + (n.symbols ?? 0));
    (pkgFiles[p] ??= []).push(r);
    fileMeta[r] = { symbols: n.symbols ?? 0, lang: n.language ?? '' };
  }
  const pkgEdges = new Map<string, number>();
  const fileEdges: CodeMapEdge[] = [];   // file-level edges for drill-down
  await runMcp(bin, ws, [
    call(1, 'index_workspace', { path: ws }),
    ...files.map((f, i) => call(1000 + i, 'get_imports', { path: f })),
  ], {
    onReply: (id, t) => {
      const file = files[id - 1000];
      if (file === undefined || t.includes('No imports')) return;
      const sr = rel(file); const sp = pkg(file);
      for (const ln of t.split('\n')) {
        const tgt = ln.trim(); if (!tgt) continue;
        if (fileEdges.length < 4000) fileEdges.push({ from: sr, to: rel(tgt) });
        const dp = pkg(tgt);
        if (dp !== sp) { const k = `${sp}\u0000${dp}`; pkgEdges.set(k, (pkgEdges.get(k) ?? 0) + 1); }
      }
    },
  });

  // ── Findings (the per-row drawer feed) ──────────────────────────────────
  const findings: CodeFindingInput[] = [];
  /**
   * Which findings each roll-up action will summarise.
   *
   * Keyed by the ANALYZER OBJECT (or its rule name) the finding came from,
   * because the action pass below iterates exactly the same objects — so the
   * parentage is recorded where it is known rather than reconstructed from
   * titles later, which cannot be done: the same problem is worded differently
   * on each side. Finding OBJECTS, not indexes: the vendored/generated filter
   * splices this array, and an index would silently point at another finding.
   */
  const coveredBySecurityRule = new Map<string, CodeFindingInput[]>();
  const coveredByCloneGroup = new Map<object, CodeFindingInput>();
  const coveredByDupCluster = new Map<object, CodeFindingInput>();
  const coveredByGodModule = new Map<string, CodeFindingInput>();
  const coveredByCycle = new Map<object, CodeFindingInput>();
  // Literal scan is heuristic (substring/regex), so it never outranks a real
  // security rule: secret_suspect is medium at most, the rest low/info.
  const sevFromLiteral = (cat: string): CodeSeverity =>
    cat === 'secret_suspect' ? 'medium' : cat === 'todo_marker' ? 'info' : 'low';

  // Secret detection comes from the REAL scanners — gitleaks/trufflehog,
  // the same engine behind the session security pipeline — never from
  // codeindex's name-matching regex (measured 15/16 false positives on
  // this repo: function names like maskSecret(), scanner regexes, docs.
  // 84 phantom criticals × −14 floored health to 0/100). codeindex's
  // secret-shaped rules are dropped wholesale; its non-secret rules
  // (injection etc.) pass through. `securityRows` (rel paths) is the ONLY
  // security list downstream — rows, per-file counts, actions, and the
  // health score all agree by construction.
  type SecurityRow = { file: string; rule: string; severity: CodeSeverity; line: number | null; snippet: string };
  // securityRows = REAL scanner secrets only (gitleaks/trufflehog). These drive
  // the security actions + the health score.
  const securityRows: SecurityRow[] = [];
  // heuristicSec = codeindex's remaining name/pattern security rules. Measured
  // heavily false-positive on real repos (62× `command_injection` in a React
  // view; `solidity_timestamp_dependence` in a TypeScript file; `xss_risk` in
  // e2e specs). Kept as LOW-confidence findings for browsing, but NEVER promoted
  // to tasks or the score — the security domain is delegated to the real
  // scanners, exactly like the secret-shaped rules already are.
  const heuristicSec: SecurityRow[] = [];
  const rawSec = (sec?.findings ?? []).slice(0, 300);
  for (const f of rawSec) {
    if (isSecretRule(f.rule ?? '')) continue; // secret domain delegated to gitleaks/trufflehog
    heuristicSec.push({
      file: rel(f.file), rule: f.rule ?? 'security', severity: 'low',
      line: f.line ?? null, snippet: f.line_text ?? '',
    });
  }
  try {
    // Only git-tracked files can leak via the repo. Untracked local junk
    // (.playwright-mcp snapshots, node_modules, scratch files) produced 60+
    // phantom findings on this repo. No git ⇒ empty set ⇒ keep everything.
    let tracked: Set<string> | null = null;
    try {
      const ls = execSync(`git -C "${ws}" ls-files -z`, { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      tracked = new Set(ls.split('\0').filter(Boolean));
    } catch { /* not a git repo — scan everything */ }

    const dirSecrets = scanDirForSecrets(ws).slice(0, 500);
    let kept = 0;
    for (const f of dirSecrets) {
      const file = rel(f.file);
      if (isGenerated(file)) continue;
      if (tracked && !tracked.has(file)) continue;
      kept++;
      securityRows.push({
        file,
        rule: `${f.detector}/${f.rule}`,
        // trufflehog's verified=true means the credential answered a live
        // probe — unambiguously critical. Other hits: high in product code,
        // low in test/fixture files (fake-by-design secrets).
        severity: f.verified === true ? 'critical' : isTestFile(file) ? 'low' : 'high',
        line: f.line || null,
        snippet: f.preview, // masked by the scanner — raw secrets never land in findings
      });
    }
    const droppedRegex = rawSec.filter((f: any) => isSecretRule(f.rule ?? '')).length;
    log(`security: ${kept} tracked-file secret finding(s) from gitleaks/trufflehog (${dirSecrets.length - kept} untracked/generated skipped); dropped ${droppedRegex} name-match regex finding(s)`);
  } catch (e) {
    log(`security: repo secret scan unavailable (${e instanceof Error ? e.message : e}) — install gitleaks/trufflehog for secret coverage`);
  }
  for (const f of [...securityRows, ...heuristicSec]) {
    const finding: CodeFindingInput = {
      category: 'security', severity: f.severity, file: f.file, line: f.line,
      rule: f.rule, title: f.rule, snippet: f.snippet,
      why: FINDING_WHY.security, agentPrompt: securityPrompt(f.rule, f.severity, f.file, f.line),
    };
    findings.push(finding);
    const byRuleList = coveredBySecurityRule.get(f.rule);
    if (byRuleList) byRuleList.push(finding); else coveredBySecurityRule.set(f.rule, [finding]);
  }
  for (const f of (lit?.findings ?? []).slice(0, 150)) {
    const file = rel(f.file); const cat = f.category ?? 'literal';
    findings.push({
      category: 'literal', severity: sevFromLiteral(cat), file, line: f.line ?? null,
      rule: cat, title: `${cat} literal`, snippet: (f.snippet ?? '').slice(0, 120),
      why: FINDING_WHY.literal, agentPrompt: literalPrompt(cat, file, f.line ?? null, (f.snippet ?? '').slice(0, 80)),
    });
  }
  for (const g of (clones?.groups ?? []).slice(0, 40)) {
    const fns = (g.functions ?? []).filter((x: any) => x && typeof x === 'object');
    const names = [...new Set(fns.map((x: any) => x.name))] as string[];
    const fileList = fns.map((x: any) => rel(x.file)).slice(0, 6);
    const heavy = (g.lines ?? 0) * (g.count ?? 0) >= 150;
    const finding: CodeFindingInput = {
      category: 'clone', severity: heavy ? 'high' : 'medium', file: fileList[0] ?? '', line: fns[0]?.line ?? null,
      rule: 'copy_paste', title: `${names.join(', ')} ×${g.count}`, snippet: `${g.lines} lines, ${g.count} copies`,
      why: FINDING_WHY.clone, agentPrompt: clonePrompt(names, g.lines ?? 0, g.count ?? 0, fileList),
    };
    findings.push(finding);
    coveredByCloneGroup.set(g as object, finding);
  }
  for (const c of (dup?.clusters ?? []).slice(0, 40)) {
    // file = the reinvented symbol name: a meaningful locator AND the
    // discriminator that keeps each cluster's deterministic id unique.
    const finding: CodeFindingInput = {
      category: 'duplication', severity: 'low', file: c.name ?? '', line: null, rule: 'reinvention',
      title: `${c.name} reimplemented ×${c.count}`, snippet: `${c.kind}, ${c.count} files`,
      why: FINDING_WHY.duplication, agentPrompt: duplicationPrompt(c.name, c.kind ?? '', c.count ?? 0),
    };
    findings.push(finding);
    coveredByDupCluster.set(c as object, finding);
  }
  for (const s of (dead?.symbols ?? []).slice(0, 120)) {
    const file = rel(s.file);
    findings.push({
      category: 'dead_code', severity: 'low', file, line: s.line ?? null, rule: 'dead_symbol',
      title: s.name, snippet: s.reason ? `${s.kind ?? 'symbol'} · ${s.reason}` : (s.kind ?? ''), why: FINDING_WHY.dead_code,
      agentPrompt: deadCodePrompt(s.name, s.kind ?? 'symbol', file, s.line ?? null),
    });
  }
  for (const m of (coup?.god_modules ?? []).slice(0, 15)) {
    const file = rel(m.file);
    const finding: CodeFindingInput = {
      category: 'coupling', severity: 'medium', file, line: null, rule: 'god_module',
      title: `God module ${basename(file)}`, snippet: `fan-in ${m.fan_in}, fan-out ${m.fan_out}`,
      why: FINDING_WHY.coupling, agentPrompt: couplingPrompt(file, m.fan_in ?? 0, m.fan_out ?? 0, Math.round((m.instability ?? 0) * 100) / 100),
    };
    findings.push(finding);
    coveredByGodModule.set(file, finding);
  }
  for (const c of (cyc?.cycles ?? []).slice(0, 25)) {
    const chain = (c.files ?? []).map(rel);
    const finding: CodeFindingInput = {
      category: 'cycle', severity: 'medium', file: chain[0] ?? '', line: null, rule: 'circular_dependency',
      title: `Circular dependency (${chain.length} files)`, snippet: chain.slice(0, 4).join(' → '),
      why: FINDING_WHY.cycle, agentPrompt: cyclePrompt(chain.slice(0, 6)),
    };
    findings.push(finding);
    coveredByCycle.set(c as object, finding);
  }

  for (const f of (unwrap?.findings ?? []).slice(0, 150)) {
    const file = rel(f.file);
    findings.push({
      category: 'unwrap', severity: (f.severity ?? 'low') as CodeSeverity, file, line: f.line ?? null,
      rule: f.kind ?? 'unwrap', title: f.scope ? `${f.kind ?? 'unwrap'} in ${f.scope} — possible panic` : `${f.kind ?? 'unwrap'} — possible panic`, snippet: f.line_text ?? '',
      why: FINDING_WHY.unwrap, agentPrompt: unwrapPrompt(f.kind ?? 'unwrap', file, f.line ?? null),
    });
  }
  // test_coverage: only flag real code modules with poor coverage. A file with
  // too few symbols (README, .gitignore, configs) has nothing to test — skip it.
  for (const m of (coverage?.modules ?? [])) {
    const lvl = String(m.coverage ?? '').toLowerCase();
    if (lvl !== 'none' && lvl !== 'low') continue;
    if ((m.total_symbols ?? 0) < 3) continue;
    const file = rel(m.file);
    findings.push({
      category: 'coverage', severity: lvl === 'none' ? 'low' : 'info', file, line: null,
      rule: `coverage_${lvl}`, title: `Low test coverage (${m.test_symbols ?? 0}/${m.total_symbols ?? 0})`,
      snippet: `${m.test_symbols ?? 0}/${m.total_symbols ?? 0} symbols tested`,
      why: FINDING_WHY.coverage, agentPrompt: coveragePrompt(file, m.total_symbols ?? 0, m.test_symbols ?? 0),
    });
  }
  for (const v of (arch?.details ?? []).slice(0, 60)) {
    const from = rel(v.from); const to = rel(v.to);
    findings.push({
      category: 'architecture', severity: 'medium', file: from, line: null, rule: 'layer_violation',
      title: `${v.from_layer}→${v.to_layer} layer violation`, snippet: v.description ? `${from} → ${to} — ${v.description}` : `${from} → ${to}`,
      why: FINDING_WHY.architecture, agentPrompt: architecturePrompt(from, to, v.from_layer ?? '?', v.to_layer ?? '?'),
    });
  }

  // ── Recovered analyzers (were count-only) → real per-item findings ───────
  // crossref: frontend calls with no route (broken) + routes with no caller (dead)
  for (const r of (crossref?.frontend_only_calls ?? []).slice(0, 80)) {
    const file = rel(r.file); const target = r.url ?? '';
    findings.push({
      category: 'crossref', severity: 'medium', file, line: r.line ?? null, rule: 'frontend_only',
      title: `${r.method ?? 'CALL'} ${target} — no backend route`, snippet: `${r.method ?? ''} ${target}`.trim(),
      why: FINDING_WHY.crossref, agentPrompt: crossrefPrompt('frontend_only', r.method ?? 'CALL', target, file, r.line ?? null),
    });
  }
  for (const r of (crossref?.backend_only_routes ?? []).slice(0, 80)) {
    const file = rel(r.file); const target = r.path ?? '';
    findings.push({
      category: 'crossref', severity: 'low', file, line: r.line ?? null, rule: 'backend_only',
      title: `${r.method ?? 'ROUTE'} ${target} — no caller`, snippet: `${r.method ?? ''} ${target}`.trim(),
      why: FINDING_WHY.crossref, agentPrompt: crossrefPrompt('backend_only', r.method ?? 'ROUTE', target, file, r.line ?? null),
    });
  }
  // type_drift: same type disagrees across languages
  for (const m of (typeDrift?.mismatch_details ?? []).slice(0, 80)) {
    const a = `${m.lang_a}:${m.type_a}`; const b = `${m.lang_b}:${m.type_b}`;
    findings.push({
      category: 'type_drift', severity: 'medium', file: m.type_name ?? '', line: null, rule: 'type_mismatch',
      title: `${m.type_name}.${m.field}: ${m.type_a} vs ${m.type_b}`, snippet: `${a}  ≠  ${b}`,
      why: FINDING_WHY.type_drift, agentPrompt: typeDriftPrompt(m.type_name ?? '', m.field ?? '', a, b),
    });
  }
  for (const m of (typeDrift?.missing_field_details ?? []).slice(0, 80)) {
    findings.push({
      category: 'type_drift', severity: 'low', file: m.type_name ?? '', line: null, rule: 'missing_field',
      title: `${m.type_name}.${m.field} missing in ${m.missing_from}`, snippet: `present in ${m.present_in}, missing from ${m.missing_from}`,
      why: FINDING_WHY.type_drift, agentPrompt: typeDriftPrompt(m.type_name ?? '', m.field ?? '', m.present_in ?? '', m.missing_from ?? ''),
    });
  }
  // db_schema: code ↔ migration parity
  const schemaSev = (t: string): CodeSeverity => t === 'missing_migration' ? 'high' : t === 'column_mismatch' ? 'medium' : 'low';
  for (const iss of (dbSchema?.issue_details ?? []).slice(0, 80)) {
    const file = rel(iss.file);
    findings.push({
      category: 'schema', severity: schemaSev(iss.issue_type ?? ''), file, line: iss.line ?? null, rule: iss.issue_type ?? 'schema_issue',
      title: `${iss.table}: ${iss.issue_type}`, snippet: iss.description ?? '',
      why: FINDING_WHY.schema, agentPrompt: schemaPrompt(iss.table ?? '', iss.issue_type ?? '', iss.description ?? '', file, iss.line ?? null),
    });
  }
  // migration_parity: broken migration sequence
  for (const iss of (migParity?.issue_details ?? []).slice(0, 80)) {
    const file = rel(iss.file);
    findings.push({
      category: 'migration', severity: 'medium', file, line: null, rule: iss.issue_type ?? 'migration_issue',
      title: `Migration ${iss.issue_type}`, snippet: iss.description ?? '',
      why: FINDING_WHY.migration, agentPrompt: migrationPrompt(iss.issue_type ?? '', iss.description ?? '', file),
    });
  }
  // manifest_compliance: leaked creds / suspicious deps / missing fields
  const manifestSev = (t: string): CodeSeverity => t === 'credential_in_manifest' ? 'critical' : t === 'suspicious_dependency' ? 'high' : t === 'version_mismatch' ? 'medium' : 'low';
  for (const v of (manifest?.violation_details ?? []).slice(0, 80)) {
    const file = rel(v.file);
    findings.push({
      category: 'manifest', severity: manifestSev(v.violation_type ?? ''), file, line: v.line ?? null, rule: v.violation_type ?? 'manifest_violation',
      title: `${v.violation_type} in ${basename(file)}`, snippet: v.description ?? '',
      why: FINDING_WHY.manifest, agentPrompt: manifestPrompt(v.violation_type ?? '', file, v.line ?? null, v.description ?? ''),
    });
  }

  // ── Vendored + generated code leaves the findings list ──────────────────
  // One choke point instead of a guard at eighteen push sites. It runs BEFORE
  // the health score, deliberately: a score dragged down by a checked-in
  // minified bundle measures the bundle, not the codebase.
  {
    const before = findings.length;
    const own = findings.filter((f) => !f.file || !isGenerated(f.file));
    if (own.length !== before) {
      findings.splice(0, before, ...own);
      log(`dropped ${before - own.length} finding(s) in vendored/generated files`);
    }
  }

  // ── Hotspots: churn × complexity, generated excluded ────────────────────
  const godSet = new Set((coup?.god_modules ?? []).map((m: any) => rel(m.file)));
  const cloneSet = new Set<string>();
  for (const g of clones?.groups ?? []) for (const x of g.functions ?? []) if (x && typeof x === 'object') cloneSet.add(rel(x.file));
  const secByFile = new Map<string, number>();
  for (const f of securityRows) { secByFile.set(f.file, (secByFile.get(f.file) ?? 0) + 1); }

  const suggest = (r: string, ch: number, cx: number): string => {
    if (isGenerated(r)) return 'Generated — exclude from review; fix the generator/template instead.';
    const s: string[] = [];
    if (godSet.has(r)) s.push('God module: high fan-in AND fan-out — split responsibilities into smaller units.');
    if (secByFile.get(r)) s.push(`${secByFile.get(r)} security finding(s) here — remediate (see Security).`);
    if (cloneSet.has(r)) s.push('Contains duplicated blocks — extract a shared helper.');
    if (ch >= 20 && cx >= 40) s.push('Churned + complex — add regression tests and refactor into smaller functions before the next change.');
    else if (ch >= 20) s.push('Frequently changed — ensure strong test coverage here.');
    if (aiFiles.has(r)) s.push('AI-authored & high-risk — review carefully.');
    return s.join(' ') || 'High churn × complexity — prioritise review/tests.';
  };

  const hotspotsAll: CodeHotspotInput[] = [];
  for (const n of tree) {
    const r = rel(n.path); const ch = churn.get(r) ?? 0;
    if (ch === 0 || isGenerated(r) || isNonCodeFile(r)) continue;
    const cx = complexity(r);
    if (cx <= 2) continue;
    hotspotsAll.push({ file: r, churn: ch, complexity: cx, score: ch * cx, aiAuthored: aiFiles.has(r), lines: n.lines ?? 0, suggestion: suggest(r, ch, cx) });
  }
  hotspotsAll.sort((a, b) => b.score - a.score);
  const hotspots: CodeHotspotInput[] = hotspotsAll.slice(0, 30);

  // ── Blast radius (plan_change) for the top hotspots — "what breaks if I touch this" ──
  log('blast radius (plan_change) for top hotspots …');
  const blast: Record<string, CodeBlastRadius> = {};
  const blastTargets = hotspots.slice(0, 12).map((h) => h.file);
  if (blastTargets.length) {
    try {
      const pc = await runMcp(bin, ws, [
        call(1, 'index_workspace', { path: ws }),
        ...blastTargets.map((f, i) => call(2000 + i, 'plan_change', { file: f, format: 'json' })),
      ]);
      blastTargets.forEach((f, i) => {
        const j = parseJson<any>(pc, 2000 + i, null);
        if (j && typeof j === 'object' && typeof j.fan_in === 'number') {
          blast[f] = {
            fileRole: j.file_role ?? 'regular', fanIn: j.fan_in ?? 0, fanOut: j.fan_out ?? 0,
            direct: j.direct ?? 0, transitive: j.transitive ?? 0, maxDepth: j.max_depth ?? 0,
            directFiles: Array.isArray(j.direct_files) ? j.direct_files.map(rel).slice(0, 20) : undefined,
          };
        }
      });
    } catch { /* blast radius is best-effort enrichment */ }
  }

  // ── Synthesis: the ranked, actionable plan ──────────────────────────────
  log('synthesising action plan …');
  const actions: CodeActionInput[] = [];
  // The id every finding will be stored under. Computed here, from the FINAL
  // findings list (after the vendored/generated splice), with the same pure
  // function the server uses — so a `covers` id names the same row on both sides.
  const findingIdOf = new Map<CodeFindingInput, string>();
  {
    const ids = codeFindingIds(projectId, findings);
    findings.forEach((f, i) => findingIdOf.set(f, ids[i]));
  }
  /** The ids of the findings an action rolls up; a dropped finding has none. */
  const coversOf = (fs: Array<CodeFindingInput | undefined>): string[] =>
    [...new Set(fs.map((f) => (f ? findingIdOf.get(f) : undefined)).filter((id): id is string => !!id))];
  const pushAction = (pri: number, category: string, title: string, fix: string, loc: Array<{ file: string; line?: number | null }>, agentPrompt: string, covers: string[] = []) =>
    actions.push({ pri, category, title, fix, loc, agentPrompt, covers });

  // 1. security grouped by rule — real scanner secrets only, and never
  //    test/example fixtures (fake-by-design placeholders aren't tasks).
  const byRule = new Map<string, Array<{ file: string; line: number | null; sev: string }>>();
  for (const f of securityRows) {
    if (isTestOrExampleFile(f.file)) continue;
    const arr = byRule.get(f.rule) ?? []; arr.push({ file: f.file, line: f.line, sev: f.severity }); byRule.set(f.rule, arr);
  }
  for (const [rule, hits] of byRule) {
    const sev = hits.some((h) => h.sev === 'critical') ? 'critical' : hits.some((h) => h.sev === 'high') ? 'high' : 'medium';
    const pri = sev === 'critical' ? 0 : sev === 'high' ? 1 : 2;
    pushAction(pri, 'security', `${rule} — ${hits.length} occurrence(s)`, secFix(rule),
      hits.slice(0, 4).map((h) => ({ file: h.file, line: h.line })),
      securityPrompt(rule, sev, hits[0].file, hits[0].line),
      // Every security finding on this rule. The card IS the roll-up, so the
      // members must not each file one of their own.
      coversOf(coveredBySecurityRule.get(rule) ?? []));
  }
  // 2. copy-paste clones. Vendored/generated copies are dropped BEFORE the group
  //    is judged: a bundle duplicated four times is not a refactor, and it used
  //    to be the loudest thing on the board.
  for (const g of clones?.groups ?? []) {
    if ((g.count ?? 0) >= 3 || (g.lines ?? 0) >= 12) {
      const fns = (g.functions ?? [])
        .filter((x: any) => x && typeof x === 'object')
        .filter((x: any) => !isGenerated(rel(x.file)));
      if (fns.length < 2) continue;          // nothing left that anyone can fix
      const names = [...new Set(fns.map((x: any) => x.name))] as string[];
      const locs = fns.map((x: any) => rel(x.file)).slice(0, 5);
      pushAction((g.lines ?? 0) * (g.count ?? 0) >= 150 ? 1 : 2, 'duplication',
        `${names.join(', ')} copy-pasted ${g.count}× (${g.lines} lines each)`,
        'Extract one shared implementation and replace the copies.',
        locs.map((f: string) => ({ file: f })), clonePrompt(names, g.lines ?? 0, g.count ?? 0, locs),
        coversOf([coveredByCloneGroup.get(g as object)]));
    }
  }
  // 3. reinvented utilities — but a symbol NAME colliding across files is not
  //    reinvention. Skip generic names (error/collect/Args…) and type-only kinds
  //    (type_alias/interface/enum), where same-name-different-thing is the norm.
  // (These carry no file paths from the analyzer, so they cannot be filtered by
  //  path here; the name/kind guards below are what keep them honest.)
  for (const c of (dup?.clusters ?? []).slice(0, 12)) {
    const nm = String(c.name ?? '');
    const kind = String(c.kind ?? '').toLowerCase();
    if ((c.count ?? 0) < 5) continue;
    if (nm.length <= 3 || COMMON_SYMBOL_NAMES.has(nm.toLowerCase())) continue;
    if (kind === 'type_alias' || kind === 'interface' || kind === 'enum' || kind === 'type') continue;
    pushAction(2, 'reuse', `${nm} (${c.kind}) reimplemented in ${c.count} files`,
      'Consolidate into a single shared utility/module.', [], duplicationPrompt(nm, c.kind ?? '', c.count),
      coversOf([coveredByDupCluster.get(c as object)]));
  }
  // 4. god modules
  for (const m of (coup?.god_modules ?? []).slice(0, 5)) {
    const file = rel(m.file);
    if (isGenerated(file)) continue;
    pushAction(2, 'modularity', `God module ${file} (fan-in ${m.fan_in}, fan-out ${m.fan_out})`,
      'Split into cohesive sub-modules; introduce interfaces to cut fan-out.', [{ file }],
      couplingPrompt(file, m.fan_in ?? 0, m.fan_out ?? 0, Math.round((m.instability ?? 0) * 100) / 100),
      coversOf([coveredByGodModule.get(file)]));
  }
  // 5. cycles
  for (const c of (cyc?.cycles ?? []).slice(0, 5)) {
    const chain = (c.files ?? []).map(rel).filter((f: string) => !isGenerated(f));
    if (chain.length < 2) continue;
    pushAction(2, 'architecture', `Circular dependency (${chain.length} files)`,
      'Break the cycle: extract the shared type/interface into a separate module.',
      chain.slice(0, 4).map((f: string) => ({ file: f })), cyclePrompt(chain.slice(0, 6)),
      coversOf([coveredByCycle.get(c as object)]));
  }
  // 6. hotspots — real churn×complexity on code files only.
  for (const h of hotspotsAll.slice(0, 5)) {
    pushAction(2, 'stability', `Hotspot ${h.file} (${h.churn}× changes, complexity ${h.complexity})`,
      'Add regression tests and refactor into smaller functions before the next change.',
      [{ file: h.file }], hotspotPrompt(h.file, h.churn, h.complexity, h.suggestion));
  }
  // NOTE: the "N unreferenced symbols" batch action was removed — on real repos
  // the dead-code analyzer can't see cross-package exports, dynamic dispatch,
  // reflection, or public-API usage (measured 2510 "unreferenced" on this repo),
  // so it is never a trustworthy task. Dead-code stays as a browsable finding/stat.
  actions.sort((a, b) => a.pri - b.pri);

  // ── Health + map blob + project row ─────────────────────────────────────
  // findings-by-severity (all categories) for the hero counts …
  const sevCount = { critical: 0, high: 0, medium: 0, low: 0 } as Record<string, number>;
  for (const f of findings) if (f.severity in sevCount) sevCount[f.severity]++;
  // … but the SCORE is driven by real security rules + structural debt, with
  // only a small, capped penalty for low-confidence quality noise (literals,
  // dead code, reinvention) so a repo full of TODOs doesn't read as "0 health".
  const secSev = { critical: 0, high: 0, medium: 0 } as Record<string, number>;
  for (const f of securityRows) if (f.severity in secSev) secSev[f.severity]++;
  const qualityNoise = findings.filter((f) => f.category === 'literal' || f.category === 'dead_code' || f.category === 'duplication').length;
  const aiAuthoredFiles = tree.filter((n) => aiFiles.has(rel(n.path))).length;
  // Capped buckets: no single category can floor the score, so it keeps
  // discrimination between repos (the old open-ended `critical×14` turned
  // any repo with a noisy category into 0/100 — every 0 reads as fake and
  // the user stops trusting the whole page). Verified-live criticals are
  // the only thing that can take a repo near zero:
  //   criticals ≤55 · highs ≤25 · mediums ≤8 · structure ≤8 · noise ≤4.
  const score = Math.round(Math.max(0, Math.min(100,
    100 - Math.min(55, secSev.critical * 18)
        - Math.min(25, secSev.high * 2.5)
        - Math.min(8, secSev.medium * 1)
        - Math.min(8, (cyc?.cycles?.length ?? 0) * 2 + (coup?.god_modules?.length ?? 0) * 1.5)
        - Math.min(4, qualityNoise * 0.1))));

  const nodes: CodeMapNode[] = [...symByPkg.entries()].map(([p, sym]) => ({ file: p, pkg: p, symbols: sym, lines: 0 }));
  const edges: CodeMapEdge[] = [...pkgEdges.entries()].filter(([, w]) => w >= 2).map(([k]) => { const [from, to] = k.split('\u0000'); return { from, to }; });

  const metric = (m: any) => ({ file: rel(m.file), fanIn: m.fan_in ?? 0, fanOut: m.fan_out ?? 0, instability: Math.round((m.instability ?? 0) * 100) / 100 });

  const project: CodeProjectInput = {
    projectId, rootPath: ws, fileCount: st.files ?? tree.length, symbolCount: st.symbols ?? 0,
    langs: Object.fromEntries(langFiles),
    health: {
      score, findings: findings.length, critical: sevCount.critical, high: sevCount.high,
      medium: sevCount.medium, low: sevCount.low, hotspots: hotspots.length,
      aiAuthoredPct: tree.length ? Math.round((aiAuthoredFiles / tree.length) * 1000) / 1000 : 0,
      aiCommits, totalCommits,
      savingsPct: Number(st.savings_pct ?? 0),
      totalLines: Number(st.total_lines ?? 0),
      totalBytes: Number(st.total_bytes ?? 0),
      naiveTokens: Number(st.naive_tokens ?? 0),
      outlineTokens: Number(st.outline_tokens ?? 0),
      latestSeq: Number(st.latest_seq ?? 0),
      watcher: st.watcher === true,
      // count-only analyzers — folded here so the data ships even without per-item detail.
      stats: {
        god_modules: health?.god_modules ?? (coup?.god_modules?.length ?? 0),
        circular_deps: health?.circular_deps ?? (cyc?.cycles?.length ?? 0),
        panic_sites: health?.panic_sites ?? (unwrap?.findings?.length ?? 0),
        dead_symbols: health?.dead_symbols ?? (dead?.symbols?.length ?? 0),
        duplicate_names: health?.duplicate_names ?? (dup?.clusters?.length ?? 0),
        clone_groups: health?.clone_groups ?? (clones?.groups?.length ?? 0),
        literal_urls: lit?.urls ?? 0, literal_ips: lit?.ips ?? 0, literal_localhosts: lit?.localhosts ?? 0,
        literal_secrets: lit?.secrets ?? 0, literal_magic_ports: lit?.magic_ports ?? 0,
        literal_todos: lit?.todos ?? 0, literal_abs_paths: lit?.abs_paths ?? 0,
        crossref_frontend_only: crossref?.frontend_only ?? 0,
        crossref_backend_only: crossref?.backend_only ?? 0,
        type_mismatches: typeDrift?.mismatches ?? 0,
        type_missing_fields: typeDrift?.missing_fields ?? 0,
        db_schema_issues: dbSchema?.issues ?? 0,
        migration_issues: migParity?.issues ?? 0,
        manifest_violations: manifest?.violations ?? 0,
      },
    },
    map: {
      nodes, edges,
      buckets: {
        god_modules: (coup?.god_modules ?? []).map((m: any) => rel(m.file)),
        stable_cores: (coup?.stable_cores ?? []).map((m: any) => rel(m.file)),
        unstable_drivers: (coup?.unstable_drivers ?? []).map((m: any) => rel(m.file)),
        islands: (coup?.islands_sample ?? coup?.islands ?? []).map((m: any) => rel(m.file)),
        cycles: (cyc?.cycles ?? []).slice(0, 25).map((c: any) => (c.files ?? []).map(rel)),
      },
      coupling: {
        god_modules: (coup?.god_modules ?? []).map(metric),
        stable_cores: (coup?.stable_cores ?? []).map(metric),
        unstable_drivers: (coup?.unstable_drivers ?? []).map(metric),
        islands: (coup?.islands_sample ?? coup?.islands ?? []).map((m: any) => ({ file: rel(m.file), fanIn: 0, fanOut: 0, instability: 0 })),
      },
      pkgFiles, fileEdges, fileMeta, langSymbols: Object.fromEntries(langSymbols), blast,
    },
    label: undefined,
    indexedBy: opts.deviceId ?? null,
    lastIndexedAt: Date.now(),
    collectorVersion: COLLECTOR_VERSION,
  };

  // Redact at the production boundary: a literal `secret_suspect` finding's
  // snippet (and the prompt that embeds it) can carry a real secret. Everything
  // shipped off this machine must be masked, exactly like the session sync path.
  for (const f of findings) {
    if (f.snippet) f.snippet = redactSecrets(f.snippet, { force: true });
    if (f.agentPrompt) f.agentPrompt = redactSecrets(f.agentPrompt, { force: true });
  }

  log(`done — ${findings.length} findings, ${hotspots.length} hotspots, ${actions.length} actions (health ${score})`);
  void health;  // codeindex's own health rollup is available but we compute our own score
  return { project, findings, hotspots, actions };
}
