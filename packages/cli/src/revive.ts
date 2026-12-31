/**
 * `chat-recall revive`: open the sessions that a reboot stopped, each in its
 * earlier pane.
 *
 * The other panes of a layout come back as a shell in their folder. Their
 * commands do not run again, because a command such as a deploy must not
 * start by itself.
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { resumeCommandFor } from '@chat-recall/engine/core/resume-command.js';
import { panesDir, placeOf, readProc, writeRecord, type HostKind, type PaneRecord } from './pane-record.js';
import {
  readHostLayout, run, zellijLayout, type CommandOf, type LayoutPane, type LayoutSession, type LayoutTab,
} from './pane-layout.js';

// ── The command of one session ──────────────────────────────────────────────

export function quote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command that opens the session, or null when its tool has none. */
export function agentLine(r: Pick<PaneRecord, 'tool' | 'sessionId' | 'env' | 'flags'>): string | null {
  // The id becomes a part of a shell command.
  if (!/^[A-Za-z0-9._:~-]{1,128}$/.test(r.sessionId)) return null;
  const resume = resumeCommandFor(r.sessionId, r.tool);
  if (!resume) return null;
  const env = Object.entries(r.env).filter(([k]) => /^[A-Z_][A-Z0-9_]*$/.test(k)).map(([k, v]) => `${k}=${quote(v)}`);
  return [...env, resume, ...r.flags.map(quote)].join(' ');
}

/** The id as the resume command gives it to the tool. */
export function rawIdOf(r: Pick<PaneRecord, 'tool' | 'sessionId'>): string | null {
  return resumeCommandFor(r.sessionId, r.tool)?.split(' ').at(-1) ?? null;
}

const SHELLS = new Set(['zsh', 'bash', 'fish', 'ksh', 'dash', 'sh']);

/**
 * The command of the pane. An interactive shell runs it, so it has the PATH and
 * the functions of the user, and the pane keeps a shell when the agent ends.
 */
export function paneCommand(r: PaneRecord, shell = process.env.SHELL): string[] | null {
  const line = agentLine(r);
  if (!line) return null;
  const sh = shell && SHELLS.has(basename(shell)) ? shell : '/bin/sh';
  return [sh, '-i', '-c', `${line}; exec ${quote(sh)}`];
}

const isFolder = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

// ── The plan ────────────────────────────────────────────────────────────────

export interface RevivePlan {
  /** One multiplexer session to build. */
  groups: Array<{ kind: 'zellij' | 'tmux'; socket?: string; session: LayoutSession; records: PaneRecord[] }>;
  /** Sessions of a plain terminal: nothing can open that window again. */
  terminals: PaneRecord[];
  /** Sessions that cannot open, with the reason. */
  failed: Array<{ record: PaneRecord; reason: string }>;
}

/** Tabs for sessions with no saved layout: one tab for each. */
function plainTabs(records: readonly PaneRecord[]): LayoutTab[] {
  return records.map((r, i) => ({
    name: `${basename(r.cwd)} ${i + 1}`,
    panes: [{ id: r.host.pane || r.agent, cwd: r.cwd, x: 0, y: 0, w: 100, h: 40, focused: true }],
  }));
}

export function planRevive(
  stopped: readonly PaneRecord[],
  opts: { into?: 'zellij' | 'tmux'; layoutOf?: typeof readHostLayout; folderExists?: (p: string) => boolean } = {},
): RevivePlan {
  const layoutOf = opts.layoutOf ?? readHostLayout;
  const folderExists = opts.folderExists ?? isFolder;
  const plan: RevivePlan = { groups: [], terminals: [], failed: [] };
  const hosts = new Map<string, PaneRecord[]>();
  for (const r of stopped) {
    if (!agentLine(r)) plan.failed.push({ record: r, reason: `${r.tool} cannot open this session by its id` });
    else if (!folderExists(r.cwd)) plan.failed.push({ record: r, reason: `the folder ${r.cwd} does not exist` });
    else if (r.host.kind === 'terminal') plan.terminals.push(r);
    else hosts.set(r.host.token, [...(hosts.get(r.host.token) ?? []), r]);
  }
  for (const [token, records] of hosts) {
    const { kind, session, socket } = records[0].host as { kind: 'zellij' | 'tmux'; session?: string; socket?: string };
    const left = new Set(records);
    for (const s of layoutOf(token)?.sessions ?? []) {
      const ids = new Set(s.tabs.flatMap((t) => t.panes.map((p) => p.id)));
      const mine = records.filter((r) => ids.has(r.host.pane ?? ''));
      if (!mine.length) continue;
      for (const r of mine) left.delete(r);
      plan.groups.push({ kind, socket, session: s, records: mine });
    }
    // A pane that opened after the last save of the layout.
    if (left.size) {
      const rest = [...left];
      const name = session ?? 'revived';
      const same = plan.groups.find((g) => g.kind === kind && g.socket === socket && g.session.name === name);
      if (same) {
        same.session = { ...same.session, tabs: [...same.session.tabs, ...plainTabs(rest)] };
        same.records.push(...rest);
      } else plan.groups.push({ kind, socket, session: { name, tabs: plainTabs(rest) }, records: rest });
    }
  }
  if (opts.into && plan.terminals.length) {
    plan.groups.push({ kind: opts.into, session: { name: 'revived', tabs: plainTabs(plan.terminals) }, records: plan.terminals });
    plan.terminals = [];
  }
  return plan;
}

// ── Build ───────────────────────────────────────────────────────────────────

/** The environment for a new server. Its panes must not inherit the pane or the session that `revive` runs in. */
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(ZELLIJ(_PANE_ID|_SESSION_NAME)?|TMUX(_PANE)?|CLAUDE.*|CODEX_HOME|CHAT_RECALL_(PARENT_)?SESSION.*|ANTHROPIC_(PROFILE|MODEL))$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

const commandsFor = (records: readonly PaneRecord[]): CommandOf => {
  const byPane = new Map(records.map((r) => [r.host.pane || r.agent, r]));
  return (p: LayoutPane) => {
    const r = p.plugin ? undefined : byPane.get(p.id);
    const command = r && paneCommand(r);
    return r && command ? { command, cwd: r.cwd } : null;
  };
};

/** Whether a Zellij server runs for this name. A busy server can be missing from `list-sessions`, so its process counts too. */
async function zellijState(name: string): Promise<'running' | 'exited' | 'none'> {
  let list = '';
  try { list = await run('zellij', ['list-sessions', '--no-formatting'], { env: cleanEnv() }); } catch { /* no session at all */ }
  const line = list.split('\n').find((l) => l.startsWith(`${name} `));
  if (line && !line.includes('(EXITED')) return 'running';
  try {
    for (const pid of (await run('pgrep', ['-x', 'zellij'])).split('\n')) {
      const args = readProc(Number(pid))?.args ?? [];
      if (args.includes('--server') && basename(args[args.length - 1] ?? '') === name) return 'running';
    }
  } catch { /* no process */ }
  return line ? 'exited' : 'none';
}

/** Copy the layout that Zellij saved for a stopped session, before the new session takes its name. */
function backupZellij(name: string): void {
  const root = join(process.env.XDG_CACHE_HOME || join(homedir(), process.platform === 'darwin' ? 'Library/Caches/org.Zellij-Contributors.Zellij' : '.cache'),
    ...(process.env.XDG_CACHE_HOME || process.platform !== 'darwin' ? ['zellij'] : []));
  let versions: string[] = [];
  try { versions = readdirSync(root); } catch { return; }
  for (const v of versions) {
    const info = join(root, v, 'session_info');
    let dirs: string[] = [];
    try { dirs = readdirSync(info); } catch { continue; }
    for (const d of dirs) {
      let same = d === name;
      // From 0.46 the folder has a hash for its name, and the metadata has the session.
      if (!same) { try { same = readFileSync(join(info, d, 'session-metadata.kdl'), 'utf-8').includes(`name "${name}"`); } catch { /* no metadata */ } }
      if (same) cpSync(join(info, d), join(panesDir(), 'zellij-backup', `${name.replace(/[^\w.-]/g, '_')}-${Date.now()}`), { recursive: true });
    }
  }
}

async function buildZellij(session: LayoutSession, records: readonly PaneRecord[]): Promise<void> {
  const env = cleanEnv();
  const commandOf = commandsFor(records);
  const state = await zellijState(session.name);
  // A running session keeps its tabs, and gets only the tabs with a stopped session.
  const tabs = state === 'running' ? session.tabs.filter((t) => t.panes.some((p) => commandOf(p))) : session.tabs;
  const dir = join(panesDir(), 'layouts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = session.name.replace(/[^\w.-]/g, '_');
  if (state === 'running') {
    for (const [i, tab] of tabs.entries()) {
      const file = join(dir, `${base}-${i}.kdl`);
      writeFileSync(file, zellijLayout([tab], commandOf), { mode: 0o600 });
      await run('zellij', ['--session', session.name, 'action', 'new-tab', '--layout', file], { env });
    }
    return;
  }
  const file = join(dir, `${base}.kdl`);
  writeFileSync(file, zellijLayout(tabs, commandOf), { mode: 0o600 });
  // Zellij reads the layouts for Alt+[ and Alt+] from the file with this name.
  try { writeFileSync(join(dir, `${base}.swap.kdl`), await run('zellij', ['setup', '--dump-swap-layout', 'default'], { env }), { mode: 0o600 }); } catch { /* an older version */ }
  if (state === 'exited') {
    backupZellij(session.name);
    await run('zellij', ['delete-session', session.name], { env });
  }
  await run('zellij', ['attach', '--create-background', session.name, 'options', '--default-layout', file], { env, timeoutMs: 30_000 });
}

/** Panes in the order of the tmux layout, which numbers them left to right and top to bottom of each split. */
async function buildTmux(session: LayoutSession, records: readonly PaneRecord[], socket?: string): Promise<void> {
  const env = cleanEnv();
  const at = socket ? ['-S', socket] : [];
  const tmux = (...args: string[]): Promise<string> => run('tmux', [...at, ...args], { env });
  const commandOf = commandsFor(records);
  let exists = await tmux('has-session', '-t', `=${session.name}`).then(() => true, () => false);
  const tabs = exists ? session.tabs.filter((t) => t.panes.some((p) => commandOf(p))) : session.tabs;
  let active: string | undefined;
  for (const tab of tabs) {
    const w = Math.max(...tab.panes.map((p) => p.x + p.w)); const h = Math.max(...tab.panes.map((p) => p.y + p.h));
    let windowId = ''; let focus: string | undefined;
    for (const [i, p] of tab.panes.entries()) {
      const agent = commandOf(p);
      const cwd = agent?.cwd ?? (p.cwd && isFolder(p.cwd) ? p.cwd : homedir());
      const tail = ['-P', '-F', '#{window_id} #{pane_id}', '-c', cwd];
      const command = agent ? ['--', ...agent.command] : [];
      const name = tab.name ? ['-n', tab.name] : [];
      let out: string;
      if (i > 0) out = await tmux('split-window', '-d', '-t', windowId, ...tail, ...command);
      else if (exists) out = await tmux('new-window', '-d', '-t', `=${session.name}:`, ...name, ...tail, ...command);
      else out = await tmux('new-session', '-d', '-s', session.name, '-x', String(w), '-y', String(h), ...name, ...tail, ...command);
      exists = true;
      const [win, pane] = out.trim().split(' ');
      windowId = win;
      if (p.focused) focus = pane;
      if (i > 0) {
        // A split goes before the panes after the active one, so the new pane is made the active one.
        await tmux('select-pane', '-t', pane);
        // The space of one pane does not hold many splits.
        await tmux('select-layout', '-t', windowId, 'tiled');
      }
    }
    if (tab.tmux && tab.panes.length > 1) await tmux('select-layout', '-t', windowId, tab.tmux).catch(() => '');
    if (focus) await tmux('select-pane', '-t', focus);
    if (tab.active) active = windowId;
  }
  if (active) await tmux('select-window', '-t', active);
}

async function tmuxSocket(socket?: string): Promise<string> {
  return socket ?? (await run('tmux', ['display-message', '-p', '#{socket_path}'], { env: cleanEnv() })).trim();
}

export interface ReviveResult {
  kind: HostKind; name: string; socket?: string; records: PaneRecord[]; error?: string;
}

/**
 * Build each group. A record stays until its agent runs in the new pane: the hook of
 * the agent or the next sweep then moves it there.
 */
export async function runRevive(plan: RevivePlan): Promise<ReviveResult[]> {
  const out: ReviveResult[] = [];
  for (const g of plan.groups) {
    const result: ReviveResult = { kind: g.kind, name: g.session.name, socket: g.socket, records: g.records };
    try {
      if (g.kind === 'zellij') await buildZellij(g.session, g.records);
      else await buildTmux(g.session, g.records, g.socket);
      const socket = g.kind === 'tmux' ? await tmuxSocket(g.socket) : undefined;
      const opened = { at: Date.now(), kind: g.kind, session: g.session.name, ...(socket ? { socket } : {}) };
      for (const r of g.records) writeRecord({ ...r, opened });
    } catch (e) { result.error = e instanceof Error ? e.message : String(e); }
    out.push(result);
  }
  return out;
}

/** The command that opens a built session in this terminal. */
export function attachLine(r: Pick<ReviveResult, 'kind' | 'name' | 'socket'>): string {
  if (r.kind === 'zellij') return `zellij attach ${quote(r.name)}`;
  const standard = !r.socket || basename(r.socket) === 'default';
  return `tmux ${standard ? '' : `-S ${quote(r.socket!)} `}attach -t ${quote(r.name)}`;
}

export { placeOf };
