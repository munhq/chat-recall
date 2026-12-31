/** What the AI tools can use, where each thing is, and what the computers did with a request. */
import type { MemoryMetadataRow, SyncIntentRow, SyncTool, SyncType, ToolkitMatrix, ToolkitType } from '../services/api';
import { TOOL_MAP, TOOLKIT_TOOL_IDS } from '../services/tools';
import { sourceToolOnDevice } from '../services/toolkit-sync-plan';

export type Kind = SyncType | 'hook' | 'plugin';
export const KINDS: Array<{ id: Kind; label: string; one: string; shared: boolean }> = [
  { id: 'skill', label: 'Skills', one: 'skill', shared: true },
  { id: 'mcp', label: 'MCP servers', one: 'MCP server', shared: true },
  { id: 'command', label: 'Commands', one: 'command', shared: true },
  { id: 'agent', label: 'Subagents', one: 'subagent', shared: true },
  { id: 'instructions', label: 'Instruction files', one: 'instruction file', shared: true },
  { id: 'hook', label: 'Hooks', one: 'hook', shared: false },
  { id: 'plugin', label: 'Plugins', one: 'plugin', shared: false },
];
export const aKind = (one: string): string => `${/^(MCP|instr)/.test(one) ? 'an' : 'a'} ${one}`;
export const kindOf = (id: string) => KINDS.find((k) => k.id === id) ?? KINDS[0];
export const toolName = (id: string): string => TOOL_MAP[id as SyncTool]?.label ?? id;
export const computerName = (id: string): string => (id === 'local' ? 'This computer' : id);

const NAME_FIELD: Record<Kind, string> = { skill: 'skillName', mcp: 'mcpName', command: 'commandName', agent: 'agentName', instructions: 'filename', hook: 'hookName', plugin: 'pluginName' };
export interface About { tool: string; name: string; description: string; path: string; command: string; allowed: string[]; device: string }
export function aboutOf(kind: Kind, row: MemoryMetadataRow): About {
  let x: Record<string, unknown> = {};
  try { x = JSON.parse(row.extra_json || '{}'); } catch { /* a row without details still has a title */ }
  const text = (k: string) => (typeof x[k] === 'string' ? x[k] as string : '');
  return {
    tool: text('tool') || 'claude', name: text(NAME_FIELD[kind]) || row.title,
    description: text('description') || (kind === 'mcp' ? '' : (row.content_preview || '').slice(0, 240)),
    path: row.file_path || '', command: text('command'), device: text('syncedDeviceId') || 'local',
    allowed: Array.isArray(x.alwaysAllow) ? x.alwaysAllow.map(String) : [],
  };
}

/** The same table as the server's, built from the rows, for a plan that has no copy between tools. */
export function matrixFromRows(kind: SyncType, rows: About[]): ToolkitMatrix {
  const cells: Record<string, Record<string, string>> = {};
  for (const r of rows) (cells[r.name] ??= {})[`${r.device}:${r.tool}`] = r.path || r.name;
  const none = { skill: {}, mcp: {}, command: {}, agent: {}, instructions: {} };
  const tools = [...TOOLKIT_TOOL_IDS];
  return {
    ...none, [kind]: cells, devices: [...new Set(rows.map((r) => r.device))],
    supportedTargets: { skill: tools, mcp: tools, command: tools, agent: tools, instructions: tools },
  } as ToolkitMatrix;
}

const SHARED: SyncType[] = ['skill', 'mcp', 'command', 'agent', 'instructions'];
/** The tools that hold at least one thing on a computer. A tool that is not in use gets no column. */
export function toolsInUse(m: ToolkitMatrix, device?: string): SyncTool[] {
  const on = new Set<string>();
  for (const t of SHARED) for (const cells of Object.values(m[t] ?? {})) for (const key of Object.keys(cells)) {
    const i = key.lastIndexOf(':');
    if (cells[key] && (!device || key.slice(0, i) === device)) on.add(key.slice(i + 1));
  }
  return TOOLKIT_TOOL_IDS.filter((t) => on.has(t));
}

export interface Item { name: string; cells: Partial<Record<string, string>>; missing: number }
/** The things of one kind on one computer. `missing` counts the tools in use that do not have it. */
export function itemsOf(m: ToolkitMatrix, kind: SyncType, device: string, tools: SyncTool[]): Item[] {
  const keys = tools.map((t) => `${device}:${t}`);
  return Object.entries(m[kind] ?? {}).map(([name, cells]) => ({
    name, cells, missing: keys.reduce((n, key) => n + (cells[key] ? 0 : 1), 0),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/** How many things of the account a computer does not have in any tool. */
export function missingOn(m: ToolkitMatrix, device: string): number {
  return SHARED.reduce((n, t) => n + Object.values(m[t] ?? {}).filter((c) => !Object.keys(c).some((k) => c[k] && k.slice(0, k.lastIndexOf(':')) === device)).length, 0);
}

export type CellState = { is: 'here' | 'absent' | 'adding' | 'removing' } | { is: 'failed'; why: string };
const FRESH_MS = 24 * 3_600_000;
const SETTLE_MS = 3_600_000;
const covers = (i: SyncIntentRow, kind: Kind, name: string, device: string, tool: string): boolean => {
  if (i.device_id && i.device_id !== device) return false;
  if (i.kind === 'sync_all') return kindOf(kind).shared;
  if (i.artifact_type && !i.artifact_type.split(',').includes(kind)) return false;
  if (i.name && i.name !== name) return false;
  return i.kind === 'pull' ? (pullTools(i)?.includes(tool) ?? true) : i.to_tool === tool;
};
function pullTools(i: SyncIntentRow): string[] | null {
  try { const t = JSON.parse(i.from_tool || '{}').tools; return Array.isArray(t) ? t : null; } catch { return null; }
}
/** What one tool on one computer has, with the newest request that names it. */
export function cellState(cells: Item['cells'], intents: SyncIntentRow[], kind: Kind, name: string, device: string, tool: string, now: number): CellState {
  const here = !!cells[`${device}:${tool}`];
  const last = intents.find((i) => covers(i, kind, name, device, tool));
  if (last?.status === 'pending') {
    if (last.kind === 'remove') return here ? { is: 'removing' } : { is: 'absent' };
    return here ? { is: 'here' } : { is: 'adding' };
  }
  const own = last && last.name === name;
  if (own && last.status === 'error' && now - last.updated_at < FRESH_MS && here === (last.kind === 'remove')) return { is: 'failed', why: whyFailed(last) };
  // The computer did it. The table changes with the next sync of that computer.
  if (own && last.status === 'done' && now - last.updated_at < SETTLE_MS && here === (last.kind === 'remove')) return { is: here ? 'removing' : 'adding' };
  return { is: here ? 'here' : 'absent' };
}

/** The request that gives a thing to one tool. Another tool on the same computer is the first source, then the account. */
export function addRequest(m: ToolkitMatrix, kind: SyncType, name: string, device: string, tool: SyncTool) {
  const deviceId = device === 'local' ? null : device;
  const from = sourceToolOnDevice(m, kind, name, device, tool);
  return from
    ? { kind: 'copy' as const, artifactType: kind, name, fromTool: from, toTool: tool, deviceId }
    : { kind: 'pull' as const, types: [kind], name, tools: [tool], deviceId };
}

const parse = (i: SyncIntentRow): Record<string, unknown> => { try { return JSON.parse(i.result || '{}') ?? {}; } catch { return {}; } };
export function whyFailed(i: SyncIntentRow): string {
  const r = parse(i);
  const first = Array.isArray(r.failed) ? r.failed[0] : undefined;
  const text = typeof r.error === 'string' ? r.error : typeof first === 'string' ? first : typeof (first as { error?: string })?.error === 'string' ? (first as { error: string }).error : i.result && !i.result.startsWith('{') ? i.result : '';
  return text || 'The computer gave no reason.';
}
const count = (v: unknown): number => (Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0);

export interface Change { title: string; state: 'waiting' | 'done' | 'failed'; note: string; at: number }
/** One request in words. */
export function describeChange(i: SyncIntentRow): Change {
  const kind = i.artifact_type ? kindOf(i.artifact_type.split(',')[0]) : null;
  const what = i.name || (kind && !i.artifact_type?.includes(',') ? `every ${kind.one}` : 'everything');
  const title = i.kind === 'remove' ? `Remove ${what} from ${toolName(i.to_tool ?? '')}`
    : i.kind === 'copy' ? `Add ${what} to ${toolName(i.to_tool ?? '')}`
      : i.kind === 'sync_all' ? 'Share everything between the tools'
        : `Install ${what} from your account`;
  const where = i.device_id ? ` on ${i.device_id}` : '';
  const state = i.status === 'pending' ? 'waiting' : i.status === 'error' ? 'failed' : 'done';
  const r = parse(i);
  const done = i.kind === 'pull' ? count(r.installed) : count(r.copied);
  const parts = i.kind === 'pull' || i.kind === 'sync_all' ? [`${done} added`, count(r.failed) > 0 && `${count(r.failed)} failed`, i.kind === 'pull' && count(r.skipped) > 0 && `${count(r.skipped)} left out`] : [];
  const env = Array.isArray(r.needsEnv) && r.needsEnv.length ? ` Set ${r.needsEnv.join(', ')} on that computer.` : '';
  return {
    title: title + where, state, at: i.updated_at || i.created_at,
    note: state === 'waiting' ? '' : state === 'failed' ? whyFailed(i) : (parts.filter(Boolean).join(', ') + (env ? `.${env}` : '')),
  };
}

export const NEW_PROMPT: Partial<Record<Kind, (what: string) => string>> = {
  skill: (w) => `Make a skill for me. It must do this: ${w}\nWrite it as ~/.claude/skills/<short-name>/SKILL.md with a name and a description in the front matter. The description says when to use it. Show me the file, then test it once.`,
  mcp: (w) => `Set up this MCP server for me: ${w}\nFind its official install instructions, add it to my user-level MCP config, and check that it starts and lists its tools. Read a key from an environment variable. Never write a key into the config.`,
  command: (w) => `Make a slash command for me. It must do this: ${w}\nWrite it as ~/.claude/commands/<short-name>.md. Show me the file, then tell me how to run it.`,
  agent: (w) => `Make a subagent for me. It must do this: ${w}\nWrite it as ~/.claude/agents/<short-name>.md with a name, a description that says when to use it, and only the tools that it needs. Show me the file.`,
};

export type { ToolkitType };
