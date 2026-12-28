/**
 * Skills memory source.
 *
 * Discovers skill packs across the AI tools that support them. Each tool
 * uses the same on-disk shape — a directory containing `SKILL.md` with
 * yaml frontmatter (`name`, `description`) plus optional `references/`
 * and `scripts/` subdirectories.
 *
 * Roots scanned (every tool uses the same SKILL.md shape, so a skill is the
 * one artifact that needs NO format translation to move between tools):
 *   - Shared    — ~/.agents/skills/<name>/SKILL.md          (tool-neutral standard,
 *                 read by Claude, Gemini, OpenCode and Codex alike)
 *   - Claude    — ~/.claude/skills/<name>/SKILL.md
 *   - Gemini    — ~/.gemini/skills/<name>/SKILL.md
 *   - OpenCode  — ~/.config/opencode/{skills,skill}/<name>/SKILL.md
 *                 ~/.opencode/{skill,skills}/<name>/SKILL.md
 *   - Codex     — ~/.codex/skills/<name>/SKILL.md           (user-authored)
 *                 ~/.codex/skills/.system/<name>/SKILL.md   (OpenAI bundled, READ-ONLY)
 *                 ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/skills/<name>/SKILL.md
 *
 * Each skill yields one MemoryItem with extra.tool tagging the source. Skills
 * tagged `shared` already live in the tool-neutral location every tool reads,
 * so the sync layer treats them as present-everywhere. System/plugin skills
 * carry extra.readonly so the UI never offers to overwrite or promote them.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { join, basename, posix } from 'path';

import type {
  MemorySource,
  MemoryItem,
  MemoryChunk,
  MemoryLink,
  SourceType,
} from '../types/memory.js';
import { claudeBackend as CLAUDE } from '../core/backends/claude.js';
import { agyBackend as AGY } from '../core/backends/agy.js';
import { codexBackend as CODEX } from '../core/backends/codex.js';
import { cursorHomeDir } from '../core/tool-paths.js';
import { hermesBackend as HERMES } from '../core/backends/hermes.js';
import { piBackend as PI } from '../core/backends/pi.js';
import { isSourceEnabled } from '../core/settings.js';

import { redactInlineSecrets } from '../core/redact-inline.js';

const MAX_CHUNK_CHARS = 2000;

/**
 * The artifact's full text, for rebuilding it on another machine.
 *
 * WHY THIS IS SEPARATE FROM THE SEARCH CHUNK. The chunk is capped at 2000
 * characters because that is the right size for FTS and embeddings — and that
 * cap silently truncated 733 of 794 real skills, losing 5.5MB. Reconstructing
 * from a truncated body produces a CORRUPTED skill, which is worse than not
 * syncing it: it looks installed and quietly misbehaves. So the search chunk
 * keeps its cap and the rebuild body is stored whole, redacted.
 */
const MAX_BODY_CHARS = 512 * 1024;   // the largest real skill measured is 139KB
const MAX_AUX_TOTAL_CHARS = 256 * 1024;
const MAX_AUX_FILE_CHARS = 64 * 1024;
const MAX_AUX_FILES = 40;
const SKIP_AUX_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv']);

function rebuildBody(content: string): Record<string, unknown> {
  const { text, redacted } = redactInlineSecrets(content);
  const out: Record<string, unknown> = {};
  if (text.length > MAX_BODY_CHARS) {
    // Say so rather than shipping a body that cannot be trusted whole.
    out.body = text.slice(0, MAX_BODY_CHARS);
    out.bodyTruncated = true;
  } else {
    out.body = text;
  }
  if (redacted) out.bodySecretsRedacted = true;
  return out;
}

/**
 * Collect small UTF-8 text auxiliary files inside a skill directory (references/,
 * scripts/, templates/, etc.) so cross-device pull restores the complete skill
 * pack instead of only SKILL.md. Skips symlinks, binary files, and oversized
 * assets. Every file is redacted before leaving the machine.
 */
function collectAuxFiles(skillDir: string): {
  files: Record<string, string>;
  redacted: boolean;
  truncated: boolean;
} {
  const files: Record<string, string> = {};
  let totalChars = 0;
  let fileCount = 0;
  let redacted = false;
  let truncated = false;

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > 4) return;
    let entries: string[];
    try { entries = readdirSync(absDir).sort(); } catch { return; }
    for (const entry of entries) {
      if (relPrefix === '' && entry === 'SKILL.md') continue;
      if (SKIP_AUX_DIRS.has(entry) || entry.startsWith('.DS_Store')) continue;
      const absPath = join(absDir, entry);
      let lst;
      try { lst = lstatSync(absPath); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      const rel = relPrefix ? posix.join(relPrefix, entry) : entry;
      if (lst.isDirectory()) {
        walk(absPath, rel, depth + 1);
        continue;
      }
      if (!lst.isFile()) continue;
      if (fileCount >= MAX_AUX_FILES) { truncated = true; continue; }
      if (lst.size > MAX_AUX_FILE_CHARS) { truncated = true; continue; }
      let buf: Buffer;
      try { buf = readFileSync(absPath); } catch { continue; }
      // Binary guard: skip files with NUL bytes.
      if (buf.includes(0)) continue;
      const text = buf.toString('utf-8');
      const r = redactInlineSecrets(text);
      if (r.redacted) redacted = true;
      if (totalChars + r.text.length > MAX_AUX_TOTAL_CHARS) { truncated = true; continue; }
      files[rel] = r.text;
      totalChars += r.text.length;
      fileCount++;
    }
  };

  walk(skillDir, '', 0);
  return { files, redacted, truncated };
}

// TWO ANTIGRAVITY ROOTS, both read. ~/.gemini/antigravity-cli/skills is its
// own, and where every install writes. ~/.gemini/skills is the shared root
// Gemini CLI created and Antigravity still reads; it is attributed to
// Antigravity because no other tool is left there.
export type SkillTool = 'shared' | 'claude' | 'agy' | 'opencode' | 'codex' | 'cursor' | 'hermes' | 'pi';

interface SkillRoot {
  path: string;
  tool: SkillTool;
  /** Skip these immediate child dir names (e.g. Codex's `.system` container). */
  skipChildren?: string[];
  /** Mark every skill found here read-only (bundled/system — never sync target). */
  readonly?: boolean;
  /** Skills sit one folder down, in category folders (`<root>/<category>/<skill>/SKILL.md`). */
  nested?: boolean;
}

function resolveRoots(): SkillRoot[] {
  // Per-tool skill toggles — emit only the roots whose tool is enabled.
  const home = homedir();
  const all: SkillRoot[] = [];

  // Tool-neutral standard location, read by every tool.
  if (isSourceEnabled('shared', 'skills')) {
    all.push({ path: join(home, '.agents', 'skills'), tool: 'shared' });
  }
  if (isSourceEnabled('claude', 'skills')) {
    all.push({ path: CLAUDE.skillsDir(), tool: 'claude' });
  }
  if (isSourceEnabled('hermes', 'skills')) {
    all.push({ path: join(HERMES.homeDir(), 'skills'), tool: 'hermes', nested: true });
  }
  if (isSourceEnabled('pi', 'skills')) {
    all.push({ path: PI.skillsDir(), tool: 'pi' });
  }
  if (isSourceEnabled('agy', 'skills')) {
    all.push({ path: join(AGY.homeDir(), 'skills'), tool: 'agy' });
    all.push({ path: AGY.sharedSkillsDir(), tool: 'agy' });
  }
  if (isSourceEnabled('opencode', 'skills')) {
    all.push(
      { path: join(home, '.config', 'opencode', 'skills'), tool: 'opencode' },
      { path: join(home, '.config', 'opencode', 'skill'),  tool: 'opencode' },
      { path: join(home, '.opencode', 'skill'),            tool: 'opencode' },
      { path: join(home, '.opencode', 'skills'),           tool: 'opencode' },
    );
  }
  if (isSourceEnabled('codex', 'skills')) {
    // User skills sit directly under ~/.codex/skills; `.system` is OpenAI's
    // read-only bundle and is scanned separately as a distinct root.
    all.push({ path: CODEX.skillsDir(), tool: 'codex', skipChildren: ['.system'] });
    all.push({ path: CODEX.skillsSystemDir(), tool: 'codex', readonly: true });
  }
  if (isSourceEnabled('cursor', 'skills')) {
    // `skills-cursor` is Cursor's own bundle — read-only, never a sync target.
    all.push({ path: join(cursorHomeDir(), 'skills'), tool: 'cursor' });
    all.push({ path: join(cursorHomeDir(), 'skills-cursor'), tool: 'cursor', readonly: true });
  }
  return all.filter(r => existsSync(r.path));
}

/** Pull `name`/`description` out of a SKILL.md yaml frontmatter block. */
function parseFrontmatter(text: string): { name?: string; description?: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1].toLowerCase();
    const v = kv[2].trim().replace(/^["']|["']$/g, '');
    if (k === 'name') out.name = v;
    if (k === 'description') out.description = v;
  }
  return out;
}

export class SkillsSource implements MemorySource {
  readonly sourceType = 'skill' as SourceType;

  async *discover(): AsyncGenerator<MemoryItem> {
    for (const root of resolveRoots()) {
      yield* this.fromSkillRoot(root);
    }

    // Skills of the Codex plugins that are installed; see installedPluginDirs.
    if (!isSourceEnabled('codex', 'skills')) return;
    for (const { name: pluginName, dir } of CODEX.installedPluginDirs()) {
      const skillsDir = join(dir, 'skills');
      if (!existsSync(skillsDir)) continue;
      yield* this.fromSkillRoot({ path: skillsDir, tool: 'codex' as const }, pluginName);
    }
  }

  private async *fromSkillRoot(root: SkillRoot, pluginName?: string): AsyncGenerator<MemoryItem> {
    let entries: string[];
    try { entries = readdirSync(root.path); } catch { return; }

    for (const name of entries) {
      if (root.skipChildren?.includes(name)) continue;
      const skillDir = join(root.path, name);
      let st;
      try { st = statSync(skillDir); } catch { continue; }
      if (!st.isDirectory()) continue;

      const skillMd = join(skillDir, 'SKILL.md');
      if (!existsSync(skillMd)) {
        if (root.nested) yield* this.fromSkillRoot({ ...root, path: skillDir, nested: false });
        continue;
      }

      let content: string;
      try { content = readFileSync(skillMd, 'utf-8'); } catch { continue; }

      const fm = parseFrontmatter(content);
      const skillName = fm.name || name;
      let mtime = st.mtimeMs;
      try { mtime = statSync(skillMd).mtimeMs; } catch { /* keep dir mtime */ }

      // Inventory aux assets so the UI can show "scripts: 3 · references: 2".
      const subdirs: Record<string, number> = {};
      try {
        for (const sub of readdirSync(skillDir)) {
          const subPath = join(skillDir, sub);
          try {
            const ss = statSync(subPath);
            if (ss.isDirectory()) {
              let count = 0;
              try { count = readdirSync(subPath).length; } catch {}
              subdirs[sub] = count;
            }
          } catch {}
        }
      } catch {}

      const bodyExtra = rebuildBody(content);
      const aux = collectAuxFiles(skillDir);
      const extra: Record<string, unknown> = {
        tool: root.tool,
        skillName,
        description: fm.description || '',
        skillDir,
        subdirs,
        // The whole file, so another machine can rebuild this skill. The
        // search chunk below stays capped at 2000 chars; this does not.
        ...bodyExtra,
      };
      if (Object.keys(aux.files).length > 0) {
        extra.files = aux.files;
        if (aux.truncated) extra.filesTruncated = true;
        if (aux.redacted) extra.bodySecretsRedacted = true;
      }
      // Bundled/system/plugin skills are read-only: never a sync target and
      // never offered for promotion. Shared skills live in the tool-neutral
      // location every tool already reads.
      if (root.readonly || pluginName !== undefined) extra.readonly = true;
      if (root.tool === 'shared') extra.shared = true;
      if (pluginName !== undefined) {
        extra.plugin = pluginName;
      }

      yield {
        id: `${root.tool}_skill_${skillName}`,
        sourceType: 'skill',
        title: skillName,
        projectPath: '', // skills are global, not per-project
        filePath: skillMd,
        mtime,
        contentPreview: (fm.description || content.slice(0, 300)).slice(0, 300),
        extra,
      };
    }
  }

  async parse(item: MemoryItem): Promise<MemoryChunk[]> {
    if (!existsSync(item.filePath)) return [];
    const content = readFileSync(item.filePath, 'utf-8');
    if (!content.trim()) return [];

    return [{
      chunkId: `${item.id}_skill`,
      itemId: item.id,
      sourceType: 'skill',
      title: item.title,
      text: content.slice(0, MAX_CHUNK_CHARS),
      chunkType: 'skill',
      projectPath: item.projectPath,
      filePath: item.filePath,
      mtime: item.mtime,
    }];
  }

  async extractLinks(_item: MemoryItem): Promise<MemoryLink[]> {
    return [];
  }
}
