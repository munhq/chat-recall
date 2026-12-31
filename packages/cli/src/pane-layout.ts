/**
 * The layout of a running Zellij or tmux server, and the text that builds it
 * again. The message hook saves the layout after a turn; `chat-recall revive`
 * reads it when the server is gone.
 */
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { hostKey, hostsDir, readJsonFile, writePrivateJson, type PaneHost, type ProcInfo } from './pane-record.js';

export interface LayoutPane {
  /** The pane id of the multiplexer; empty for a plugin. */
  id: string;
  cwd?: string;
  title?: string;
  x: number; y: number; w: number; h: number;
  /** The address of a Zellij plugin, such as `zellij:tab-bar`. */
  plugin?: string;
  floating?: boolean;
  focused?: boolean;
}
export interface LayoutTab {
  name?: string;
  active?: boolean;
  /** The layout string of a tmux window. */
  tmux?: string;
  panes: LayoutPane[];
}
export interface LayoutSession { name: string; tabs: LayoutTab[] }
export interface HostLayout {
  v: 1;
  host: PaneHost;
  sessions: LayoutSession[];
  takenAt: number;
  /** The resurrect command that each Zellij pane has now. */
  resurrect?: Record<string, string>;
  /** This Zellij has no `set-resurrect-command` (it needs 0.46). */
  noResurrect?: boolean;
}

/** A layout this new is not read again. A turn of each agent asks for one. */
const FRESH_MS = 15_000;

export function run(cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], {
      env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs ?? 10_000, maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.slice(0, 4).join(' ')}: ${String(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
      else resolve(String(stdout));
    }).stdin?.end();
  });
}

// ── Read ────────────────────────────────────────────────────────────────────

const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** `zellij action list-panes --json --all` as tabs. A pane that Zellij hides is left out. */
export function parseZellijPanes(json: string): LayoutTab[] {
  const rows = JSON.parse(json) as Array<Record<string, unknown>>;
  const tabs = new Map<number, LayoutTab>();
  for (const p of rows) {
    if (p.is_suppressed === true || (p.is_plugin === true && p.is_floating === true)) continue;
    const position = Number(p.tab_position ?? 0);
    const tab = tabs.get(position) ?? { name: text(p.tab_name), panes: [] };
    tabs.set(position, tab);
    tab.panes.push({
      id: p.is_plugin === true ? '' : String(p.id),
      cwd: text(p.pane_cwd), title: text(p.title),
      x: Number(p.pane_x), y: Number(p.pane_y), w: Number(p.pane_columns), h: Number(p.pane_rows),
      ...(p.is_plugin === true ? { plugin: text(p.plugin_url) } : {}),
      ...(p.is_floating === true ? { floating: true } : {}),
      ...(p.is_focused === true ? { focused: true } : {}),
    });
  }
  return [...tabs.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
}

const SEP = '<|>';
const TMUX_FIELDS = [
  'session_name', 'window_index', 'window_active', 'automatic-rename', 'window_layout', 'pane_id', 'pane_active',
  'pane_left', 'pane_top', 'pane_width', 'pane_height', 'pane_current_path', 'window_name',
];

export function parseTmuxPanes(out: string): LayoutSession[] {
  const sessions = new Map<string, Map<string, LayoutTab>>();
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [session, index, windowActive, auto, layout, id, active, x, y, w, h, cwd, ...name] = line.split(SEP);
    const tabs = sessions.get(session) ?? new Map<string, LayoutTab>();
    sessions.set(session, tabs);
    // tmux names a window after its command; only a name of the user is kept.
    const tab = tabs.get(index) ?? {
      name: auto === '1' ? undefined : text(name.join(SEP)), tmux: layout, active: windowActive === '1', panes: [],
    };
    tabs.set(index, tab);
    tab.panes.push({ id, cwd: text(cwd), x: Number(x), y: Number(y), w: Number(w), h: Number(h), ...(active === '1' ? { focused: true } : {}) });
  }
  return [...sessions.entries()].map(([name, tabs]) => ({ name, tabs: [...tabs.values()] }));
}

async function readSessions(host: PaneHost): Promise<LayoutSession[]> {
  if (host.kind === 'zellij') {
    // Without --all the list has no tab bar and no status bar.
    return [{ name: host.session!, tabs: parseZellijPanes(await run('zellij', ['--session', host.session!, 'action', 'list-panes', '--json', '--all'])) }];
  }
  return parseTmuxPanes(await run('tmux', ['-S', host.socket!, 'list-panes', '-a', '-F', TMUX_FIELDS.map((f) => `#{${f}}`).join(SEP)]));
}

export function readHostLayout(token: string): HostLayout | null {
  const l = readJsonFile<HostLayout>(join(hostsDir(), `${hostKey(token)}.json`));
  return l?.v === 1 && Array.isArray(l.sessions) ? l : null;
}

/** Save the layout of a server, unless the saved one is new and has the pane. */
export async function saveHostLayout(host: PaneHost, now = Date.now()): Promise<void> {
  if (host.kind === 'terminal') return;
  const old = readHostLayout(host.token);
  const has = old?.sessions.some((s) => s.tabs.some((t) => t.panes.some((p) => p.id === host.pane)));
  if (old && has && now - old.takenAt < FRESH_MS) return;
  const sessions = await readSessions(host);
  if (!sessions.some((s) => s.tabs.some((t) => t.panes.length))) return;
  const { pane: _pane, ...server } = host;
  writePrivateJson(hostsDir(), hostKey(host.token), { ...(old ?? {}), v: 1, host: server, sessions, takenAt: now } satisfies HostLayout);
}

/**
 * Tell Zellij which command brings a pane back, so a plain `zellij attach`
 * after a reboot opens the session. An empty command removes it.
 */
export async function setResurrect(host: PaneHost, command: readonly string[], cwd?: string): Promise<void> {
  if (host.kind !== 'zellij' || !host.pane) return;
  const saved = readHostLayout(host.token);
  if (!saved || saved.noResurrect) return;
  const wanted = JSON.stringify([cwd ?? '', ...command]);
  const current = saved.resurrect?.[host.pane];
  if (command.length ? current === wanted : current === undefined) return;
  let ok = true;
  try {
    await run('zellij', ['--session', host.session!, 'action', 'set-resurrect-command', '--pane-id', host.pane,
      ...(command.length ? [...(cwd ? ['--cwd', cwd] : []), '--', ...command] : ['--clear'])]);
  } catch { ok = false; }
  const next = readHostLayout(host.token) ?? saved;
  const resurrect = { ...(next.resurrect ?? {}) };
  if (ok && command.length) resurrect[host.pane] = wanted; else delete resurrect[host.pane];
  // A failed clear can mean that the pane is gone. Only a failed set says that the command is unknown.
  writePrivateJson(hostsDir(), hostKey(host.token), { ...next, resurrect, ...(ok || !command.length ? {} : { noResurrect: true }) } satisfies HostLayout);
}

/** The pane that runs the agent: tmux knows the first process of each pane, and Zellij knows its command. */
export async function paneOf(host: PaneHost, rawId: string, chain: readonly ProcInfo[]): Promise<string | undefined> {
  if (host.kind === 'tmux' && host.socket) {
    const above = new Set(chain.map((p) => String(p.pid)));
    const rows = (await run('tmux', ['-S', host.socket, 'list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'])).split('\n').map((l) => l.split(' '));
    return rows.find(([, pid]) => above.has(pid))?.[0];
  }
  if (host.kind === 'zellij' && host.session) {
    const rows = JSON.parse(await run('zellij', ['--session', host.session, 'action', 'list-panes', '--json', '--all'])) as Array<Record<string, unknown>>;
    const pane = rows.find((p) => p.is_plugin !== true && String(p.terminal_command ?? '').includes(rawId));
    return pane && String(pane.id);
  }
  return undefined;
}

// ── Write KDL ───────────────────────────────────────────────────────────────

const KDL_ESCAPES: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\t': '\\t' };

/** A KDL string. Control characters other than a new line and a tab are dropped. */
export function kdl(s: string): string {
  const out = [...s].map((c) => KDL_ESCAPES[c] ?? (c < ' ' || c === '\x7f' ? '' : c));
  return `"${out.join('')}"`;
}

/** The command of a pane, or null for a plain shell. */
export type CommandOf = (pane: LayoutPane) => { command: readonly string[]; cwd: string } | null;

const isFolder = (p: string | undefined): p is string => {
  try { return !!p && statSync(p).isDirectory(); } catch { return false; }
};

function leaf(p: LayoutPane, attrs: string, commandOf: CommandOf, pad: string): string[] {
  if (p.plugin) return [`${pad}pane${attrs} borderless=true {`, `${pad}    plugin location=${kdl(p.plugin)}`, `${pad}}`];
  const agent = commandOf(p);
  const cwd = agent?.cwd ?? (isFolder(p.cwd) ? p.cwd : undefined);
  const head = `${pad}pane${attrs}${p.focused ? ' focus=true' : ''}${cwd ? ` cwd=${kdl(cwd)}` : ''}`;
  if (!agent) return [head];
  const [command, ...args] = agent.command;
  return [`${head} command=${kdl(command)}${p.title ? ` name=${kdl(p.title)}` : ''} {`, `${pad}    args ${args.map(kdl).join(' ')}`, `${pad}}`];
}

/** Split panes at each line that no pane crosses. */
function cut(panes: readonly LayoutPane[], from: 'x' | 'y', size: 'w' | 'h'): LayoutPane[][] {
  const groups: LayoutPane[][] = [];
  let end = -Infinity;
  for (const p of [...panes].sort((a, b) => a[from] - b[from])) {
    if (p[from] >= end || !groups.length) groups.push([p]); else groups[groups.length - 1].push(p);
    end = Math.max(end, p[from] + p[size]);
  }
  return groups;
}

const extent = (g: readonly LayoutPane[], from: 'x' | 'y', size: 'w' | 'h'): number =>
  Math.max(...g.map((p) => p[from] + p[size])) - Math.min(...g.map((p) => p[from]));

/** Whole percents that add up to 100, each at least 1. */
export function percents(sizes: readonly number[]): number[] {
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  const out = sizes.map((s) => Math.max(1, Math.floor((s * 100) / total)));
  const largest = out.indexOf(Math.max(...out));
  out[largest] += 100 - out.reduce((a, b) => a + b, 0);
  return out;
}

function tiles(panes: readonly LayoutPane[], attrs: string, commandOf: CommandOf, pad: string): string[] {
  if (panes.length === 1) return leaf(panes[0], attrs, commandOf, pad);
  const columns = cut(panes, 'x', 'w');
  const vertical = columns.length > 1;
  const groups = vertical ? columns : cut(panes, 'y', 'h');
  const inner = `${pad}    `;
  const single = groups.every((g) => g.length === 1);
  // A closed pane of a stack is one line high.
  const stacked = !vertical && single && groups.some(([p]) => !p.plugin && p.h <= 2);
  if (groups.length === 1 || stacked) {
    const list = [...panes].sort((a, b) => a.y - b.y || a.x - b.x);
    const tallest = list.reduce((a, b) => (b.h > a.h ? b : a));
    return [`${pad}pane${attrs} stacked=true {`,
      ...list.flatMap((p) => leaf(p, p === tallest ? ' expanded=true' : '', commandOf, inner)), `${pad}}`];
  }
  const sizes = percents(groups.map((g) => extent(g, vertical ? 'x' : 'y', vertical ? 'w' : 'h')));
  return [`${pad}pane${attrs} split_direction="${vertical ? 'vertical' : 'horizontal'}" {`,
    ...groups.flatMap((g, i) => tiles(g, ` size="${sizes[i]}%"`, commandOf, inner)), `${pad}}`];
}

/** The bars of a tab: plugins of the full width above and below its panes. A plugin beside the panes is one of them. */
function bars(tab: LayoutTab): { top: LayoutPane[]; middle: LayoutPane[]; bottom: LayoutPane[] } {
  const tiled = tab.panes.filter((p) => !p.floating);
  const terminals = tiled.filter((p) => !p.plugin);
  const top: LayoutPane[] = []; const bottom: LayoutPane[] = []; const middle = [...terminals];
  const first = Math.min(...terminals.map((p) => p.y));
  const width = tiled.length ? extent(tiled, 'x', 'w') : 0;
  for (const p of tiled.filter((q) => q.plugin).sort((a, b) => a.y - b.y)) {
    if (p.w < width) middle.push(p); else (p.y < first ? top : bottom).push(p);
  }
  return { top, middle, bottom };
}

function tabBody(tab: LayoutTab, commandOf: CommandOf, pad: string): string[] {
  const { top, middle, bottom } = bars(tab);
  const bar = (p: LayoutPane): string[] => leaf(p, ` size=${Math.max(1, p.h)}`, commandOf, pad);
  const floating = tab.panes.filter((p) => p.floating && !p.plugin);
  return [
    ...top.flatMap(bar),
    ...(middle.length ? tiles(middle, '', commandOf, pad) : [`${pad}pane`]),
    ...bottom.flatMap(bar),
    ...(floating.length ? [`${pad}floating_panes {`,
      ...floating.flatMap((p) => leaf(p, ` x=${p.x} y=${p.y} width=${p.w} height=${p.h}`, commandOf, `${pad}    `)), `${pad}}`] : []),
  ];
}

/** The layout file of Zellij for these tabs. */
export function zellijLayout(tabs: readonly LayoutTab[], commandOf: CommandOf): string {
  const template = tabs[0] ? bars(tabs[0]) : null;
  const plain: CommandOf = () => null;
  const out = ['layout {'];
  for (const [i, tab] of tabs.entries()) {
    out.push(`    tab${tab.name ? ` name=${kdl(tab.name)}` : ''}${i === 0 ? ' focus=true' : ''} {`, ...tabBody(tab, commandOf, '        '), '    }');
  }
  // A tab that the user opens later gets the same bars.
  if (template && (template.top.length || template.bottom.length)) {
    const bar = (p: LayoutPane): string[] => leaf(p, ` size=${Math.max(1, p.h)}`, plain, '        ');
    out.push('    new_tab_template {', ...template.top.flatMap(bar), '        pane', ...template.bottom.flatMap(bar), '    }');
  }
  return `${out.join('\n')}\n}\n`;
}
