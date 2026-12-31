/**
 * Which AI session runs in which terminal pane, kept on this machine.
 *
 * After a reboot the transcripts are intact and the panes are gone. Every AI
 * tool can open a session by its id, so a record of the pane, the id, the
 * folder and the profile is what `chat-recall revive` needs to start each
 * session in its earlier place.
 *
 *   <data dir>/panes/<key>.json          one record for each pane
 *   <data dir>/panes/hosts/<key>.json    the layout of one multiplexer server
 *
 * A record names two processes: the agent, and its host (the multiplexer
 * server, or the boot of the machine for a plain terminal). They give the
 * three states:
 *
 *   agent alive                 the session runs
 *   agent gone, host alive      the user closed the agent: the record goes
 *   agent gone, host gone       a reboot or a crash stopped it: revive it
 *
 * The message hook bundles this module and starts on every turn, so it
 * imports only node modules and the data directory.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { getDataDir } from '@chat-recall/engine/core/data-dir.js';
import type { HookTool } from './message-hook-core.js';

/** A record that nobody revived is removed after this time. */
export const RECORD_TTL_MS = 14 * 24 * 3600_000;
/**
 * How long an agent is gone before its record goes. At a shutdown the agent can
 * stop some seconds before its multiplexer.
 */
export const GONE_GRACE_MS = 20_000;
/** How long `revive` waits for the agent of a pane that it built, before it offers the session again. */
export const OPEN_GRACE_MS = 120_000;

export type HostKind = 'zellij' | 'tmux' | 'terminal';

export interface PaneHost {
  kind: HostKind;
  /** The server process, or the boot for a plain terminal. */
  token: string;
  /** The session name of Zellij. A tmux server holds many sessions, and the layout names them. */
  session?: string;
  /** `5` for Zellij, `%5` for tmux. */
  pane?: string;
  /** The socket of the tmux server. */
  socket?: string;
}

export interface PaneRecord {
  v: 1;
  tool: HookTool;
  /** The id with the prefix of chat-recall. */
  sessionId: string;
  cwd: string;
  /** Variables that select the profile of the tool. */
  env: Record<string, string>;
  /** Launch flags to use again, such as `--model x`. */
  flags: string[];
  /** The agent process. */
  agent: string;
  host: PaneHost;
  updatedAt: number;
  /** When a sweep first saw the agent gone while its host was alive. */
  goneAt?: number;
  /** When a sweep first saw the agent and its host gone. */
  stoppedAt?: number;
  /** When the server was told that this session stopped. */
  reportedAt?: number;
  /**
   * The multiplexer session that `revive` built for it. Antigravity runs no hook
   * before its next turn, so this record stays until a sweep sees the agent.
   */
  opened?: { at: number } & Pick<PaneHost, 'kind' | 'session' | 'socket'>;
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgrp: number;
  /** 0 or '' for a process with no terminal. */
  tty: string;
  /** The process group in the foreground of the terminal. */
  tpgid: number;
  started: string;
  comm: string;
  args: string[];
}

export type ProcReader = (pid: number) => ProcInfo | null;

// ── Processes ───────────────────────────────────────────────────────────────

function linuxProc(pid: number): ProcInfo | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const close = stat.lastIndexOf(')');
    const f = stat.slice(close + 2).split(' ');
    // A zombie keeps its entry until its parent reads the exit code.
    if (f[0] === 'Z' || f[0] === 'X') return null;
    return {
      pid, ppid: Number(f[1]), pgrp: Number(f[2]), tty: f[4] === '0' ? '' : f[4], tpgid: Number(f[5]), started: f[19],
      comm: stat.slice(stat.indexOf('(') + 1, close),
      args: readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter((a, i, all) => a !== '' || i < all.length - 1),
    };
  } catch { return null; }
}

/** macOS and the BSDs have no /proc. `ps` splits no arguments, so a path with a space gives two. */
function psProc(pid: number): ProcInfo | null {
  try {
    const out = execFileSync('ps', ['-ww', '-o', 'ppid=,pgid=,tpgid=,tty=,lstart=,command=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    const m = out.match(/^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/s);
    if (!m) return null;
    const args = m[6].split(/\s+/);
    return {
      pid, ppid: Number(m[1]), pgrp: Number(m[2]), tpgid: Number(m[3]), tty: /^\?+$/.test(m[4]) ? '' : m[4],
      started: String(Date.parse(m[5])), comm: basename(args[0] ?? ''), args,
    };
  } catch { return null; }
}

export const readProc: ProcReader = (pid) => (process.platform === 'linux' ? linuxProc(pid) : process.platform === 'win32' ? null : psProc(pid));

let boot: string | undefined;
/** An id that changes at each boot. */
export function bootId(): string {
  if (boot !== undefined) return boot;
  try {
    boot = process.platform === 'linux'
      ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim()
      : execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { boot = 'unknown'; }
  return boot;
}

/** Every process of the machine. */
export function allProcs(read: ProcReader = readProc): ProcInfo[] {
  if (process.platform === 'win32') return [];
  const pids = process.platform === 'linux'
    ? readdirSync('/proc').filter((n) => /^\d+$/.test(n))
    : execFileSync('ps', ['-axo', 'pid='], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/);
  return pids.map((p) => read(Number(p))).filter((p): p is ProcInfo => p !== null);
}

/** One process across pid reuse and reboots. */
export function tokenOf(p: ProcInfo): string {
  return `${p.pid}:${p.started}:${bootId()}`;
}

export function tokenAlive(token: string, read: ProcReader = readProc): boolean {
  if (token.startsWith('boot:')) return token === `boot:${bootId()}`;
  const [pid] = token.split(':');
  const p = read(Number(pid));
  return p !== null && tokenOf(p) === token;
}

/** The process `pid` and those above it, nearest first. */
export function processChain(pid: number, read: ProcReader = readProc): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (let cur = pid; cur > 1 && out.length < 40;) {
    const p = read(cur);
    if (!p || out.some((o) => o.pid === p.pid)) break;
    out.push(p);
    cur = p.ppid;
  }
  return out;
}

// ── The agent and its host ──────────────────────────────────────────────────

const BINARIES: Record<HookTool, readonly string[]> = {
  claude: ['claude'], codex: ['codex'], agy: ['agy', 'antigravity'], cursor: ['cursor-agent'], opencode: ['opencode'], pi: ['pi'],
};

/** Arguments of a run that has no window to return to. */
const HEADLESS: Record<HookTool, readonly string[]> = {
  claude: ['-p', '--print', '--bg', '--background', '--bg-spare', '--bg-pty-host'],
  codex: ['exec', 'e', 'mcp-server', 'app-server'],
  agy: ['-p', '--print', '--prompt', 'acp'],
  cursor: ['-p', '--print', 'worker'],
  opencode: ['serve', 'run', 'acp', 'web'],
  pi: ['-p', '--print'],
};

function isTool(p: ProcInfo, tool: HookTool): boolean {
  const names = BINARIES[tool];
  // A tool that runs on node has its script as the second argument.
  const seen = [p.comm, basename(p.args[0] ?? ''), basename(p.args[1] ?? '').replace(/\.[cm]?js$/, '')];
  return seen.some((n) => names.includes(n));
}

/** Whether the agent is what its terminal shows. One that another agent runs has no terminal, or runs behind it. */
function hasWindow(agent: ProcInfo, tool: HookTool): boolean {
  return agent.tty !== '' && agent.pgrp === agent.tpgid && !agent.args.slice(1).some((a) => HEADLESS[tool].includes(a));
}

/** The agent that runs with this session id on its command line, as a resume command starts it. */
export function agentWithId(tool: HookTool, rawId: string, procs: readonly ProcInfo[]): ProcInfo | undefined {
  return procs.find((p) => isTool(p, tool) && p.args.slice(1).includes(rawId) && hasWindow(p, tool));
}

/** The server of Zellij or tmux that a process runs in. */
export function multiplexerOf(chain: readonly ProcInfo[]): { kind: 'zellij' | 'tmux'; token: string } | null {
  for (const p of chain) {
    if (p.comm === 'zellij' && p.args.includes('--server')) return { kind: 'zellij', token: tokenOf(p) };
    if (p.comm.startsWith('tmux')) return { kind: 'tmux', token: tokenOf(p) };
  }
  return null;
}

/**
 * Flags that change how a session runs, with the number of values each takes.
 * Every other argument stays behind: a prompt must not run a second time, and
 * an inline setting can hold a secret.
 */
const KEEP_FLAGS: Record<HookTool, Record<string, 0 | 1>> = {
  claude: { '--model': 1, '--permission-mode': 1, '--effort': 1, '--agent': 1, '--dangerously-skip-permissions': 0 },
  codex: { '-m': 1, '--model': 1, '-s': 1, '--sandbox': 1, '-a': 1, '--ask-for-approval': 1, '-p': 1, '--profile': 1, '--full-auto': 0, '--dangerously-bypass-approvals-and-sandbox': 0 },
  agy: { '--model': 1, '--mode': 1, '--effort': 1, '--agent': 1 },
  cursor: { '--model': 1, '-f': 0, '--force': 0 },
  opencode: { '-m': 1, '--model': 1, '--agent': 1 },
  pi: { '--model': 1, '--provider': 1, '--thinking': 1 },
};

export function keptFlags(tool: HookTool, args: readonly string[]): string[] {
  const keep = KEEP_FLAGS[tool];
  const out: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--') break;
    const [name] = args[i].split('=', 1);
    if (!Object.hasOwn(keep, name)) continue;
    if (args[i].includes('=')) out.push(args[i]);
    else if (keep[name] === 0) out.push(args[i]);
    else if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) out.push(args[i], args[i += 1]);
  }
  return out;
}

/** Variables that select a profile. None of them holds a secret. */
const PROFILE_ENV: Record<HookTool, readonly string[]> = {
  claude: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_PROFILE', 'ANTHROPIC_MODEL'],
  codex: ['CODEX_HOME'],
  agy: [],
  cursor: ['CURSOR_CONFIG_DIR'],
  opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'],
  pi: ['PI_CODING_AGENT_DIR'],
};

function hostOf(above: readonly ProcInfo[], env: NodeJS.ProcessEnv): PaneHost {
  for (const p of above) {
    if (p.comm === 'zellij' && p.args.includes('--server') && env.ZELLIJ_SESSION_NAME && env.ZELLIJ_PANE_ID) {
      return { kind: 'zellij', token: tokenOf(p), session: env.ZELLIJ_SESSION_NAME, pane: env.ZELLIJ_PANE_ID };
    }
    if (p.comm.startsWith('tmux') && env.TMUX && env.TMUX_PANE) {
      return { kind: 'tmux', token: tokenOf(p), pane: env.TMUX_PANE, socket: env.TMUX.split(',')[0] };
    }
  }
  return { kind: 'terminal', token: `boot:${bootId()}` };
}

/**
 * The record of the session that a hook run belongs to, or null when the
 * session has no window: a background session, a headless run, or an agent
 * that another agent started.
 */
export function describePane(
  input: { tool: HookTool; sessionId: string; cwd?: string; pid: number },
  env: NodeJS.ProcessEnv = process.env, read: ProcReader = readProc, now = Date.now(),
): PaneRecord | null {
  const { tool, sessionId, cwd } = input;
  if (!cwd) return null;
  const chain = processChain(input.pid, read);
  const at = chain.findIndex((p) => isTool(p, tool));
  if (at < 0) return null;
  const agent = chain[at];
  if (!hasWindow(agent, tool)) return null;
  // Claude Code runs a background session on a terminal of its own, below the
  // pane that started its daemon, so the pane variables name another session.
  if (chain.slice(at + 1).some((p) => p.args.includes('--bg-pty-host'))) return null;
  const profile: Record<string, string> = {};
  for (const name of PROFILE_ENV[tool]) if (env[name]) profile[name] = env[name];
  return {
    v: 1, tool, sessionId, cwd, env: profile, flags: keptFlags(tool, agent.args),
    agent: tokenOf(agent), host: hostOf(chain.slice(at + 1), env), updatedAt: now,
  };
}

// ── Files ───────────────────────────────────────────────────────────────────

export function panesDir(): string { return join(getDataDir(), 'panes'); }
export function hostsDir(): string { return join(panesDir(), 'hosts'); }

const short = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** A pane keeps its file while its server runs. A plain terminal has one for each agent process. */
export function recordKey(r: Pick<PaneRecord, 'host' | 'agent'>): string {
  return short(r.host.pane ? `${r.host.token} ${r.host.pane}` : r.agent);
}
export function hostKey(token: string): string { return short(token); }

/** Write through a rename, so a reader never sees half a file. The files name folders and sessions, so only the user reads them. */
export function writePrivateJson(dir: string, name: string, value: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

export function readJsonFile<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf-8')) as T; } catch { return null; }
}

export function writeRecord(r: PaneRecord): void { writePrivateJson(panesDir(), recordKey(r), r); }

export function removeRecord(r: PaneRecord): void {
  try { unlinkSync(join(panesDir(), `${recordKey(r)}.json`)); } catch { /* another run removed it */ }
}

const TOOLS = Object.keys(BINARIES);

export function readRecords(): PaneRecord[] {
  let names: string[];
  try { names = readdirSync(panesDir()); } catch { return []; }
  const out: PaneRecord[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const r = readJsonFile<PaneRecord>(join(panesDir(), n));
    if (r?.v === 1 && TOOLS.includes(r.tool) && typeof r.sessionId === 'string' && typeof r.cwd === 'string' && r.host && typeof r.agent === 'string') out.push(r);
  }
  return out;
}

// ── The conversation of a Claude pane ───────────────────────────────────────

interface ClaudeProcess { sessionId?: string; kind?: string; jobId?: string; parkedJobId?: string }

/**
 * The conversation that a Claude pane shows.
 *
 * A pane that shows a background session is a second process with a session id
 * of its own, which has no conversation. Claude Code writes the job that the
 * pane shows as `parkedJobId` in `<profile>/sessions/<pid>.json`.
 */
export function claudeConversation(configDir: string, pid: number): string | null {
  const dir = join(configDir, 'sessions');
  const own = readJsonFile<ClaudeProcess>(join(dir, `${pid}.json`));
  if (!own) return null;
  if (!own.parkedJobId) return own.sessionId ?? null;
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* the job file below */ }
  for (const f of files) {
    const p = readJsonFile<ClaudeProcess>(join(dir, f));
    if (p?.jobId === own.parkedJobId && p.sessionId) return p.sessionId;
  }
  const job = /^[\w-]+$/.test(own.parkedJobId)
    ? readJsonFile<{ resumeSessionId?: string; sessionId?: string }>(join(configDir, 'jobs', own.parkedJobId, 'state.json')) : null;
  return job?.resumeSessionId ?? job?.sessionId ?? own.sessionId ?? null;
}

// ── The sweep ───────────────────────────────────────────────────────────────

/** Whether the machine shuts down now. systemd stops an agent and its multiplexer in any order. */
function systemStopping(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    execFileSync('systemctl', ['is-system-running'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    return false;
  } catch (e) {
    // The command exits 1 for each state other than `running`, such as `degraded`.
    return String((e as { stdout?: unknown }).stdout ?? '').trim() === 'stopping';
  }
}

export interface Sweep {
  running: PaneRecord[];
  /** A reboot or a crash stopped these. */
  stopped: PaneRecord[];
  /** `revive` built the pane of these a moment ago, and no sweep has seen the agent yet. */
  opening: PaneRecord[];
  /** The user closed these; their records are removed. */
  closed: PaneRecord[];
}

/** Bring each record in line with the processes of this machine. */
export function sweepRecords(
  deps: { read?: ProcReader; now?: number; stopping?: () => boolean; home?: string } = {},
): Sweep {
  const read = deps.read ?? readProc;
  const now = deps.now ?? Date.now();
  const out: Sweep = { running: [], stopped: [], opening: [], closed: [] };
  const lost: PaneRecord[] = [];
  let stopping: boolean | undefined;
  for (const r of readRecords()) {
    if (tokenAlive(r.agent, read)) {
      const id = r.tool === 'claude'
        ? claudeConversation(r.env.CLAUDE_CONFIG_DIR ?? join(deps.home ?? homedir(), '.claude'), Number(r.agent.split(':')[0])) : null;
      if ((id && id !== r.sessionId) || r.goneAt) {
        if (id) r.sessionId = id;
        delete r.goneAt;
        writeRecord(r);
      }
      out.running.push(r);
    } else if (tokenAlive(r.host.token, read)) {
      stopping ??= (deps.stopping ?? systemStopping)();
      if (stopping) continue;
      if (!r.goneAt) writeRecord({ ...r, goneAt: now });
      else if (now - r.goneAt >= GONE_GRACE_MS) { removeRecord(r); out.closed.push(r); }
    } else lost.push(r);
  }
  // The newest record of a session wins, and a session that runs again needs no revive.
  const seen = new Set(out.running.map((r) => r.sessionId));
  for (const r of lost.sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (seen.has(r.sessionId) || (r.stoppedAt && now - r.stoppedAt > RECORD_TTL_MS)) { removeRecord(r); continue; }
    seen.add(r.sessionId);
    if (!r.stoppedAt) { r.stoppedAt = now; writeRecord(r); }
    (r.opened && now - r.opened.at < OPEN_GRACE_MS ? out.opening : out.stopped).push(r);
  }
  pruneHosts();
  return out;
}

/** Remove the layout of each server that no record names. */
function pruneHosts(): void {
  const used = new Set(readRecords().map((r) => `${hostKey(r.host.token)}.json`));
  let names: string[];
  try { names = readdirSync(hostsDir()); } catch { return; }
  for (const n of names) {
    if (!n.endsWith('.json') || used.has(n)) continue;
    try { unlinkSync(join(hostsDir(), n)); } catch { /* another run removed it */ }
  }
}

/** Where a session ran, in the words of its multiplexer. */
export function placeOf(r: PaneRecord): string {
  if (r.host.kind === 'zellij') return `zellij ${r.host.session}`;
  return r.host.kind;
}
