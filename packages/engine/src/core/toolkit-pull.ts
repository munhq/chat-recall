/**
 * Cross-device toolkit pull: materialise artifacts this machine is missing.
 *
 * WHAT THIS SOLVES. `toolkit sync` fans artifacts out between the tools on ONE
 * machine. It reads the local disk and writes the local disk, so a second
 * device gets nothing — the toolkit was upload-only, and the web matrix showing
 * "device A has 45 MCPs" was a report, not a sync. Setting up a new machine
 * meant registering every MCP in every tool by hand.
 *
 * WHAT CAN AND CANNOT BE REBUILT REMOTELY. The server stores an inventory row
 * per artifact, not the artifact's bytes:
 *
 *   mcp          → REBUILDABLE. A registration is a config entry, and
 *                  `extra.spec` carries the whole entry (command, args, url,
 *                  full allow-list, env variable NAMES).
 *   skill        → not rebuildable. A skill is a directory of files, and no
 *                  file content is uploaded.
 *   agent        → not rebuildable. Only a 200-char body preview is uploaded.
 *   command      → not rebuildable, and not inventoried at all today.
 *   instructions → not rebuildable (project-scoped, and no content uploaded).
 *
 * So this pulls MCPs, and reports every other type as a NAMED skip rather than
 * pretending the device is in sync. A silent partial sync is worse than none:
 * the user stops checking.
 *
 * ENV VALUES NEVER TRAVEL. `spec.envKeys` holds variable names only, so a
 * rebuilt entry names the variables and the caller tells the user which ones
 * to set. A registration that silently lost its API key would fail at first
 * use, far from the cause.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, basename, isAbsolute, resolve, relative } from 'node:path';

// ONE PATH LOOKUP FOR THE WHOLE PRODUCT. This file had its own, and it was the
// wrong one — see the comment above `onPath` below.
import { resolveOnPath } from './which.js';

import { SOURCE_PRECEDENCE, SUPPORTED_TARGETS, readMcpEntry, writeMcpEntry, skillsDirFor, type TargetTool, type SyncType } from './toolkit-sync.js';
// The codec is what makes an agent or a command portable: the stored body is
// in ITS SOURCE TOOL's encoding (markdown+frontmatter or TOML), and writing it
// verbatim into a tool expecting the other one produces a file that tool
// silently ignores. Normalise, then emit what the target actually wants.
import { emit, instructionsFilename, instructionsPath, parseAgentText, parseCommandText, type CodecType, type Encoding, type ToolId } from './artifact-codec.js';
import { claudeBackend as CLAUDE } from './backends/claude.js';
import { agyBackend as AGY } from './backends/agy.js';
import { codexBackend as CODEX } from './backends/codex.js';
import { hermesBackend as HERMES } from './backends/hermes.js';
import { piBackend as PI } from './backends/pi.js';
import { cursorHomeDir } from './tool-paths.js';

const ALL_TOOLS: TargetTool[] = ['claude', 'agy', 'opencode', 'codex', 'cursor', 'hermes', 'pi'];

/**
 * Tools actually present on THIS machine, so a cross-device pull does not
 * create ~/.hermes or ~/.pi directories on a laptop that never installed them.
 * Falls back to ['claude'] when no tool directory exists yet.
 */
export function installedTargetTools(candidates: TargetTool[] = ALL_TOOLS): TargetTool[] {
  const home = homedir();
  const present = (tool: TargetTool): boolean => {
    switch (tool) {
      case 'claude':   return existsSync(CLAUDE.homeDir()) || existsSync(join(home, '.mcp.json'));
      case 'agy':      return existsSync(AGY.homeDir()) || existsSync(AGY.sharedRootDir());
      case 'codex':    return existsSync(CODEX.homeDir());
      case 'opencode': return existsSync(join(home, '.config', 'opencode')) || existsSync(join(home, '.opencode'));
      case 'cursor':   return existsSync(cursorHomeDir());
      case 'hermes':   return existsSync(HERMES.homeDir());
      case 'pi':       return existsSync(PI.homeDir());
    }
  };
  const found = candidates.filter(present);
  if (found.length > 0) return found;
  return candidates.includes('claude') ? ['claude'] : candidates.slice(0, 1);
}

/** Resolve a relative path strictly inside `rootDir`, refusing traversal or absolute paths. */
function safeChildPath(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return null;
  const segments = relPath.split(/[\\/]+/);
  if (segments.some(s => s === '..' || s === '.')) return null;
  const root = resolve(rootDir);
  const full = resolve(root, ...segments);
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return full;
}

/** Is `p` an executable file that exists here? */
function isExecutableFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

/**
 * First match for a bare command name on this machine's PATH.
 *
 * A PRIVATE COPY THAT WAS BROKEN ON WINDOWS. This walked PATH looking for a file
 * named exactly `name` — and on Windows executability IS the extension, so there
 * is no file called `node`, only `node.exe`. Every bare-name MCP command
 * (`node`, `npx`, `uvx`, `python`) therefore resolved to nothing and
 * `portableCommand` refused the registration as `{ missing: 'node' }`: a Windows
 * user pulling their toolkit was told the tools they have installed are not
 * installed, for every MCP server they own.
 *
 * `which.ts` had solved this before this function was written — PATHEXT, quoted
 * PATH entries, the X_OK check on POSIX that `statSync().isFile()` skips — and
 * its own docblock names this exact failure. It just was not used here. This is
 * now a one-line delegation, so there is one implementation to be right.
 */
function onPath(name: string): string | null {
  return resolveOnPath(name);
}

/**
 * Make one command portable to THIS machine, or refuse.
 *
 * WHY THIS IS NOT OPTIONAL. 40 of 183 registrations on the machine that
 * uploaded them name an ABSOLUTE path — `/home/<user>/.local/bin/some-mcp`,
 * a release binary inside a checkout, a dev `dist/mcp.js`. None of those paths
 * exist on a second machine, and its home directory is not even the same shape
 * (`/Users/...` vs `/home/...`). Installing them verbatim would register 40
 * servers that fail to spawn, in five tools each, and the AI tool reports that
 * as a broken MCP rather than as a bad path.
 *
 * So: keep the path when it resolves here; otherwise fall back to the bare
 * name if this machine has its own copy on PATH (the common case — the same
 * tool installed to a different prefix); otherwise refuse and say which
 * command is missing. A named refusal is the useful outcome: it tells the user
 * what to install.
 */
export function portableCommand(cmd: string): { command: string; rewritten: boolean } | { missing: string } {
  if (!isAbsolute(cmd)) {
    // A bare name must still be resolvable, or the entry cannot work.
    return onPath(cmd) ? { command: cmd, rewritten: false } : { missing: cmd };
  }
  if (isExecutableFile(cmd)) return { command: cmd, rewritten: false };
  const base = basename(cmd);
  if (onPath(base)) return { command: base, rewritten: true };
  return { missing: cmd };
}

/** One inventory row as the server returns it. */
export interface RemoteArtifactRow {
  id: string;
  title: string;
  source_type: string;
  extra_json?: string | null;
  content_preview?: string | null;
}

export interface PullOutcome {
  type: SyncType;
  name: string;
  tool: TargetTool;
  status: 'written' | 'present' | 'skipped' | 'failed';
  reason?: string;
  path?: string;
  /** Env variables the rebuilt entry needs, whose values never left the source machine. */
  needsEnv?: string[];
  /** Set when the source machine's absolute path was replaced by this machine's copy. */
  rewrittenCommand?: string;
  /** Set when a credential was stripped from the body before upload, so the file needs an edit. */
  redactedContent?: boolean;
}

export interface PullReport {
  outcomes: PullOutcome[];
  /** Types the server cannot reconstruct, with the count of rows seen. */
  unsupported: Array<{ type: string; rows: number; reason: string }>;
}

interface McpSpec {
  command?: string | string[];
  args?: string[];
  url?: string;
  type?: string;
  enabled?: boolean;
  alwaysAllow?: string[];
  envKeys?: string[];
  /** Set when an inline credential was stripped before upload; see mcps-source.ts. */
  secretsRedacted?: boolean;
}

/** Rows the server holds for types whose bytes it never received. */
const NOT_REBUILDABLE: Record<string, string> = {
  // Instructions are the one type that SHOULD not travel by device: a CLAUDE.md
  // belongs to a repository, so installing one per machine would put a
  // project's rules somewhere they do not apply.
  instructions: 'project-scoped — it belongs to a repo, not to a machine',
};

/**
 * Build the config entry `writeMcpEntry` expects from a stored spec.
 *
 * Returns null when the row predates `spec` — an older client uploaded only the
 * flattened `command` preview, and splitting that back into command + args
 * means guessing at quoting. Refusing is correct: a wrong entry looks
 * installed and never works.
 */
export function entryFromSpec(spec: McpSpec | null | undefined): { entry: Record<string, unknown>; needsEnv: string[] } | null {
  if (!spec) return null;
  const entry: Record<string, unknown> = {};
  if (spec.url) entry.url = spec.url;
  else if (Array.isArray(spec.command) && spec.command.length) entry.command = spec.command;
  else if (typeof spec.command === 'string' && spec.command) {
    entry.command = spec.command;
    if (spec.args?.length) entry.args = spec.args;
  } else return null;   // neither a url nor a command: nothing to register

  if (spec.alwaysAllow?.length) entry.alwaysAllow = spec.alwaysAllow;
  const needsEnv = spec.envKeys?.slice() || [];
  // Name the variables so the tool config is shaped correctly; the VALUES are
  // the user's to supply, and an empty string is honest about that.
  if (needsEnv.length) entry.env = Object.fromEntries(needsEnv.map(k => [k, '']));
  return { entry, needsEnv };
}

function parseExtra(row: RemoteArtifactRow): Record<string, unknown> {
  try { return JSON.parse(row.extra_json || '{}') as Record<string, unknown>; }
  catch { return {}; }
}

export interface PlanPullOptions {
  thisDeviceId?: string;
  /** Restrict rows to those uploaded by one source device (e.g. 'desktop'). */
  fromDevice?: string;
  types?: SyncType[];
  /** Explicit target tool subset. Overrides `installedOnly`. */
  tools?: TargetTool[];
  /** When true (and `tools` is omitted), target only tools present on this machine. */
  installedOnly?: boolean;
}

export interface PlannedInstruction {
  name: string;
  tool: TargetTool;
  path: string;
  body: string;
  redacted: boolean;
}

function parseAuxFiles(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Materialise every artifact the server knows about into every tool that lacks it.
 *
 * `thisDeviceId` skips rows this machine itself uploaded — not for correctness
 * (an existing entry is detected anyway) but so the report reads as "nothing to
 * do" instead of listing the user's own registrations back at them.
 */
export function planPull(
  rows: RemoteArtifactRow[],
  opts: PlanPullOptions = {},
): {
  /** `platforms`: every platform a row of this name was uploaded from; empty
   *  when no row recorded one (a client before the platform field). */
  mcps: Array<{ name: string; spec: McpSpec; tools: TargetTool[]; platforms: string[] }>;
  skills: Array<{ name: string; body: string; files?: Record<string, string>; truncated: boolean; redacted: boolean; tools: TargetTool[] }>;
  codecs: Array<{ type: 'agent' | 'command'; name: string; body: string; format: Encoding; redacted: boolean; tools: TargetTool[] }>;
  instructions: PlannedInstruction[];
  unsupported: PullReport['unsupported'];
} {
  const wanted = opts.types;
  const allowedTools = opts.tools?.length
    ? new Set<TargetTool>(opts.tools)
    : (opts.installedOnly ? new Set<TargetTool>(installedTargetTools()) : null);
  const targetsFor = (t: SyncType): TargetTool[] =>
    allowedTools ? SUPPORTED_TARGETS[t].filter((x) => allowedTools.has(x)) : SUPPORTED_TARGETS[t];

  const seenUnsupported = new Map<string, number>();
  // One entry per MCP NAME. The same server is registered in several tools, so
  // the rows collide by name — the richest spec wins, because an older client
  // may have uploaded a row without one.
  const byName = new Map<string, McpSpec>();
  const platformsByName = new Map<string, Set<string>>();
  const skillsByName = new Map<string, { body: string; files?: Record<string, string>; rank: number; truncated: boolean; redacted: boolean }>();
  type CodecEntry = { body: string; rank: number; format: Encoding; redacted: boolean };
  const agentsByName = new Map<string, CodecEntry>();
  const commandsByName = new Map<string, CodecEntry>();
  type InstructionEntry = { filename: string; body: string; rank: number; redacted: boolean };
  const userInstrByTool = new Map<string, InstructionEntry>();
  const instrRankByTool = new Map<string, number>(
    SOURCE_PRECEDENCE.instructions.map((t, idx) => [t, idx]),
  );
  let userGeminiMd: { body: string; redacted: boolean } | null = null;
  let bestFallbackInstr: InstructionEntry | null = null;

  for (const row of rows) {
    const type = row.source_type;
    const extra = parseExtra(row);
    if (opts.fromDevice && String(extra.syncedDeviceId || '') !== opts.fromDevice) {
      continue;
    }

    if (type === 'skill') {
      if (wanted && !wanted.includes('skill')) continue;
      if (extra.readonly === true) continue;
      const name = (extra.skillName as string) || row.title;
      const body = extra.body;
      // A row without a body predates the full-body upload. Refusing is
      // correct: rebuilding a skill from its 2000-char search chunk would
      // write a TRUNCATED skill that looks installed and quietly misbehaves.
      if (!name || typeof body !== 'string' || !body.trim()) {
        seenUnsupported.set('skill', (seenUnsupported.get('skill') || 0) + 1);
        continue;
      }
      // The SAME skill name exists in several tools with different content, so
      // the rows collide and one has to win. Picking the longest body was
      // arbitrary and non-deterministic across machines — it installed a
      // 19KB copy where the source of truth was the 16KB one. Use the
      // precedence order the local fan-out already uses, so both paths agree
      // on which tool owns a name.
      const tool = String(extra.tool || '');
      const rank = SOURCE_PRECEDENCE.skill.indexOf(tool as TargetTool);
      const prev = skillsByName.get(name);
      const files = parseAuxFiles(extra.files);
      if (!prev || (rank >= 0 && (prev.rank < 0 || rank < prev.rank)) || (rank === prev.rank && files && !prev.files)) {
        skillsByName.set(name, {
          body,
          files,
          rank,
          truncated: extra.bodyTruncated === true,
          redacted: extra.bodySecretsRedacted === true,
        });
      }
      continue;
    }
    if (type === 'agent' || type === 'command') {
      if (wanted && !wanted.includes(type)) continue;
      if (extra.readonly === true) continue;
      const name = (extra[type === 'agent' ? 'agentName' : 'commandName'] as string) || row.title;
      const body = extra.body;
      if (!name || typeof body !== 'string' || !body.trim() || extra.bodyTruncated === true) {
        seenUnsupported.set(type, (seenUnsupported.get(type) || 0) + 1);
        continue;
      }
      const tool = String(extra.tool || '');
      const rank = SOURCE_PRECEDENCE[type].indexOf(tool as TargetTool);
      const bucket = type === 'agent' ? agentsByName : commandsByName;
      const prev = bucket.get(name);
      if (!prev || (rank >= 0 && (prev.rank < 0 || rank < prev.rank))) {
        bucket.set(name, {
          body, rank,
          format: (extra.format === 'toml' ? 'toml' : 'md') as Encoding,
          redacted: extra.bodySecretsRedacted === true,
        });
      }
      continue;
    }
    if (type === 'instructions' || type === 'claude_md') {
      if (wanted && !wanted.includes('instructions')) continue;
      const body = extra.body;
      const isUser = extra.scope === 'user';
      if (!isUser || typeof body !== 'string' || !body.trim() || extra.bodyTruncated === true) {
        seenUnsupported.set('instructions', (seenUnsupported.get('instructions') || 0) + 1);
        continue;
      }
      const tool = String(extra.tool || 'claude');
      const filename = String(extra.filename || row.title || 'CLAUDE.md');
      const redacted = extra.bodySecretsRedacted === true;
      const rank = instrRankByTool.get(tool) ?? -1;
      const entry: InstructionEntry = { filename, body, rank, redacted };

      if (filename === 'GEMINI.md' && !userGeminiMd) {
        userGeminiMd = { body, redacted };
      } else if (!userInstrByTool.has(tool)) {
        userInstrByTool.set(tool, entry);
      }
      if (!bestFallbackInstr || (rank >= 0 && (bestFallbackInstr.rank < 0 || rank < bestFallbackInstr.rank))) {
        bestFallbackInstr = entry;
      }
      continue;
    }
    if (type !== 'mcp') {
      if (NOT_REBUILDABLE[type]) seenUnsupported.set(type, (seenUnsupported.get(type) || 0) + 1);
      continue;
    }
    if (wanted && !wanted.includes('mcp')) continue;
    const name = (extra.mcpName as string) || row.title;
    if (!name) continue;
    if (typeof extra.platform === 'string' && extra.platform) {
      (platformsByName.get(name) ?? platformsByName.set(name, new Set()).get(name)!).add(extra.platform);
    }
    const spec = (extra.spec as McpSpec) || null;
    if (!spec) continue;
    const prev = byName.get(name);
    // Prefer the spec that can actually be rebuilt, then the more complete one.
    const score = (s: McpSpec | undefined) =>
      !s ? -1 : (entryFromSpec(s) ? 10 : 0) + (s.alwaysAllow?.length || 0) + (s.envKeys?.length || 0);
    if (!prev || score(spec) > score(prev)) byName.set(name, spec);
  }

  const mcpTargets = targetsFor('mcp');
  const skillTargets = targetsFor('skill');
  const agentTargets = targetsFor('agent');
  const commandTargets = targetsFor('command');
  const instrTargets = targetsFor('instructions');

  const mcps = [...byName.entries()].map(([name, spec]) => ({
    name, spec, tools: mcpTargets, platforms: [...(platformsByName.get(name) ?? [])].sort(),
  }));
  const skills = [...skillsByName.entries()].map(([name, v]) => ({
    name, body: v.body, files: v.files, truncated: v.truncated, redacted: v.redacted, tools: skillTargets,
  }));
  const instructions: PlannedInstruction[] = [];
  if (userGeminiMd || userInstrByTool.size > 0 || bestFallbackInstr) {
    for (const tool of instrTargets) {
      if (tool === 'agy') {
        if (userGeminiMd) {
          instructions.push({
            name: 'GEMINI.md',
            tool: 'agy',
            path: join(AGY.sharedRootDir(), 'GEMINI.md'),
            body: userGeminiMd.body,
            redacted: userGeminiMd.redacted,
          });
        }
        const agyAgents = userInstrByTool.get('agy') ?? (!userGeminiMd ? bestFallbackInstr : null);
        if (agyAgents) {
          instructions.push({
            name: instructionsFilename('agy'),
            tool: 'agy',
            path: instructionsPath('agy'),
            body: agyAgents.body,
            redacted: agyAgents.redacted,
          });
        }
        continue;
      }
      const chosen = userInstrByTool.get(tool) ?? bestFallbackInstr;
      if (!chosen) continue;
      instructions.push({
        name: instructionsFilename(tool),
        tool,
        path: instructionsPath(tool),
        body: chosen.body,
        redacted: chosen.redacted,
      });
    }
  }
  const unsupported = [...seenUnsupported.entries()].map(([type, count]) => ({
    type,
    rows: count,
    reason: NOT_REBUILDABLE[type]
      ?? 'the stored rows carry no full body — re-index on the device that has them',
  }));
  const codecs = [
    ...[...agentsByName.entries()].map(([name, v]) => ({ type: 'agent' as const, name, body: v.body, format: v.format, redacted: v.redacted, tools: agentTargets })),
    ...[...commandsByName.entries()].map(([name, v]) => ({ type: 'command' as const, name, body: v.body, format: v.format, redacted: v.redacted, tools: commandTargets })),
  ];
  return { mcps, skills, codecs, instructions, unsupported };
}

/**
 * Why an MCP server may not be installed on this platform, or null when it may.
 *
 * The command check (portableCommand) cannot answer this: a server started
 * through npx, uvx or docker resolves on every machine. xcodebuildmcp, an Xcode
 * tool registered on a Mac, was installed into five tools on a Linux PC this
 * way, and 58 copies of it held 2.3 GB of swap there. So a server installs by
 * itself only where a device of the same platform registered it. A name the
 * user asked for explicitly installs anyway.
 */
export function platformRefusal(
  name: string,
  platforms: string[],
  here: string,
  explicit: ReadonlySet<string>,
): string | null {
  if (explicit.has(name) || platforms.includes(here)) return null;
  const hint = `install it by name if it works on ${here}: chat-recall toolkit pull --mcp ${name}`;
  if (platforms.length === 0) {
    return `no device recorded its platform — re-sync from the device that has it, or ${hint}`;
  }
  return `registered only on ${platforms.join(', ')} — ${hint}`;
}

/** Execute a pull. `dryRun` reports what would change and writes nothing.
 *  `explicit` names MCP servers the user chose, which install whatever the
 *  platform of the device that registered them. */
export function executePull(
  rows: RemoteArtifactRow[],
  opts: PlanPullOptions & { dryRun?: boolean; explicit?: string[]; platform?: string } = {},
): PullReport {
  const here = opts.platform ?? process.platform;
  const explicit = new Set(opts.explicit ?? []);
  const { mcps, skills, codecs, instructions, unsupported } = planPull(rows, opts);
  const outcomes: PullOutcome[] = [];
  const sharedSkillsRoot = join(homedir(), '.agents', 'skills');

  for (const { name, body, files, truncated, redacted, tools } of skills) {
    const sharedExists = existsSync(join(sharedSkillsRoot, name, 'SKILL.md'));
    for (const tool of tools) {
      const dir = join(skillsDirFor(tool), name);
      const file = join(dir, 'SKILL.md');
      const agySharedExists = tool === 'agy' && existsSync(join(AGY.sharedSkillsDir(), name, 'SKILL.md'));
      // NEVER overwrite. The local copy may be edited, and a skill the user
      // changed here is more valuable than the account's version of it.
      if (existsSync(file) || agySharedExists || sharedExists) {
        outcomes.push({ type: 'skill', name, tool, status: 'present' });
        continue;
      }
      if (truncated) {
        outcomes.push({ type: 'skill', name, tool, status: 'skipped', reason: 'the stored body was truncated — installing it would write a corrupted skill' });
        continue;
      }
      if (opts.dryRun) { outcomes.push({ type: 'skill', name, tool, status: 'written', reason: 'dry run', path: file, redactedContent: redacted }); continue; }
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, body);
        if (files) {
          for (const [relPath, fileContent] of Object.entries(files)) {
            const dest = safeChildPath(dir, relPath);
            if (!dest) continue;
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, fileContent);
          }
        }
        // Flagged, not hidden: a placeholder sits where the credential was, so
        // the skill needs an edit before its example commands will run.
        outcomes.push({ type: 'skill', name, tool, status: 'written', path: file, redactedContent: redacted });
      } catch (e) {
        outcomes.push({ type: 'skill', name, tool, status: 'failed', reason: e instanceof Error ? e.message : 'write failed' });
      }
    }
  }

  // User-global instruction files (CLAUDE.md, GEMINI.md, AGENTS.md).
  // Never overwrite a non-empty local file; an empty/whitespace placeholder
  // (like an untouched 0-byte ~/.gemini/GEMINI.md) is treated as absent.
  for (const { name, tool, path, body, redacted } of instructions) {
    let existingNonEmpty = false;
    if (existsSync(path)) {
      try { existingNonEmpty = readFileSync(path, 'utf-8').trim().length > 0; } catch { existingNonEmpty = true; }
    }
    if (existingNonEmpty) {
      outcomes.push({ type: 'instructions', name, tool, status: 'present', path });
      continue;
    }
    if (opts.dryRun) {
      outcomes.push({ type: 'instructions', name, tool, status: 'written', reason: 'dry run', path, redactedContent: redacted });
      continue;
    }
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body.endsWith('\n') ? body : body + '\n');
      outcomes.push({ type: 'instructions', name, tool, status: 'written', path, redactedContent: redacted });
    } catch (e) {
      outcomes.push({ type: 'instructions', name, tool, status: 'failed', reason: e instanceof Error ? e.message : 'write failed' });
    }
  }

  // Agents and commands, THROUGH THE CODEC. The body arrived in its source
  // tool's encoding; each target gets the encoding it actually reads, and the
  // filename it expects.
  for (const { type, name, body, format, redacted, tools } of codecs) {
    let art;
    try {
      art = type === 'agent' ? parseAgentText(body, format, name) : parseCommandText(body, format, name);
    } catch (e) {
      for (const tool of tools) {
        outcomes.push({ type, name, tool, status: 'failed', reason: `could not parse the stored body: ${e instanceof Error ? e.message : 'failed'}` });
      }
      continue;
    }
    if (!art.body.trim()) {
      // A parse that yields an empty body means the stored text was not in the
      // format the row claimed. Writing it would create an inert file.
      for (const tool of tools) {
        outcomes.push({ type, name, tool, status: 'skipped', reason: `the stored body did not parse as ${format}` });
      }
      continue;
    }
    for (const tool of tools) {
      let out;
      try {
        out = emit(type as CodecType, art, tool as ToolId);
      } catch (e) {
        outcomes.push({ type, name, tool, status: 'failed', reason: e instanceof Error ? e.message : 'emit failed' });
        continue;
      }
      // Never overwrite: a local edit outranks the account's copy.
      if (existsSync(out.path)) { outcomes.push({ type, name, tool, status: 'present' }); continue; }
      if (opts.dryRun) { outcomes.push({ type, name, tool, status: 'written', reason: 'dry run', redactedContent: redacted }); continue; }
      try {
        mkdirSync(dirname(out.path), { recursive: true });
        writeFileSync(out.path, out.content);
        outcomes.push({ type, name, tool, status: 'written', path: out.path, redactedContent: redacted });
      } catch (e) {
        outcomes.push({ type, name, tool, status: 'failed', reason: e instanceof Error ? e.message : 'write failed' });
      }
    }
  }

  for (const { name, spec, tools, platforms } of mcps) {
    const built = entryFromSpec(spec);
    const refusal = platformRefusal(name, platforms, here, explicit);
    for (const tool of tools) {
      if (!built) {
        outcomes.push({ type: 'mcp', name, tool, status: 'skipped', reason: 'stored row has no rebuildable spec (re-index on the source device)' });
        continue;
      }
      // Already registered here? Leave it alone — the local entry may carry
      // real env values that this rebuild cannot supply.
      if (readMcpEntry(tool, name)) {
        outcomes.push({ type: 'mcp', name, tool, status: 'present' });
        continue;
      }
      if (refusal) {
        outcomes.push({ type: 'mcp', name, tool, status: 'skipped', reason: refusal });
        continue;
      }

      // An entry whose secret was stripped on upload cannot work as written.
      // Installing it would produce a server that fails to connect on a fresh
      // machine, which reads as "chat-recall installed a broken MCP".
      if (spec.secretsRedacted) {
        outcomes.push({
          type: 'mcp', name, tool, status: 'skipped',
          reason: 'its command contains a secret, which is never uploaded — register this one by hand',
        });
        continue;
      }

      // The source machine's paths are not this machine's paths.
      const entry = { ...built.entry };
      let rewrittenCommand: string | undefined;
      if (!entry.url) {
        const raw = Array.isArray(entry.command) ? (entry.command as string[])[0] : entry.command as string;
        const port = portableCommand(raw);
        if ('missing' in port) {
          outcomes.push({ type: 'mcp', name, tool, status: 'skipped', reason: `not installed here: ${port.missing}` });
          continue;
        }
        if (port.rewritten) {
          rewrittenCommand = port.command;
          if (Array.isArray(entry.command)) entry.command = [port.command, ...(entry.command as string[]).slice(1)];
          else entry.command = port.command;
        }
      }

      if (opts.dryRun) {
        outcomes.push({ type: 'mcp', name, tool, status: 'written', reason: 'dry run', needsEnv: built.needsEnv, rewrittenCommand });
        continue;
      }
      const r = writeMcpEntry(tool, name, entry);
      if (r.ok) outcomes.push({ type: 'mcp', name, tool, status: 'written', path: r.targetPath, needsEnv: built.needsEnv, rewrittenCommand });
      else if (r.status === 409) outcomes.push({ type: 'mcp', name, tool, status: 'present' });
      else outcomes.push({ type: 'mcp', name, tool, status: 'failed', reason: r.error });
    }
  }
  return { outcomes, unsupported };
}
