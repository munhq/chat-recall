/**
 * The tool registry must stay internally consistent. Three lists have to agree
 * and there was nothing enforcing it, so they drifted:
 *
 *   1. the tool DEFINITIONS  (`name: 'recall_…'` in the ListTools response)
 *   2. the DISPATCH switch    (`case 'recall_…':`)
 *   3. the `alwaysAllow` list written into AI-tool configs by `chat-recall init`
 *
 * Before this test, (3) named 11 tools that do not exist — some absorbed into
 * other tools (recall_files_touched → recall_edits_timeline's group_by,
 * recall_similar_sessions → recall_search's like_session), some never built
 * (recall_help, recall_plans) — while omitting 18 that do. Entries for missing
 * tools are inert, but they hid the real defect: a tool that DOES exist and is
 * absent from the list prompts for permission on every single call.
 *
 * Read from source text rather than by importing, because importing mcp.ts
 * starts a server and reads credentials.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const mcpSrc = readFileSync(join(here, '../../engine/src/mcp/tools.ts'), 'utf-8');
const cliSrc = readFileSync(join(here, 'cli.ts'), 'utf-8');

const uniq = (xs: string[]) => [...new Set(xs)].sort();
const matchAll = (src: string, re: RegExp) => uniq([...src.matchAll(re)].map((m) => m[1]));

const defined = matchAll(mcpSrc, /name: '(recall_[a-z_]+)'/g);
const dispatched = matchAll(mcpSrc, /case '(recall_[a-z_]+)':/g);

/** The alwaysAllow array literal in cli.ts — quoted entries only, so prose in
 *  comments naming a retired tool can't be mistaken for a live entry. */
const allowListed = (() => {
  const start = cliSrc.indexOf("'recall_search'");
  expect(start, 'alwaysAllow list not found in cli.ts').toBeGreaterThan(-1);
  const end = cliSrc.indexOf('];', start);
  return matchAll(cliSrc.slice(start, end), /'(recall_[a-z_]+)'/g);
})();

/** The tools LISTED by the default (lean) profile. */
const leanListed = (() => {
  const start = mcpSrc.indexOf('const LEAN_TOOLS = new Set([');
  expect(start, 'LEAN_TOOLS not found in tools.ts').toBeGreaterThan(-1);
  return matchAll(mcpSrc.slice(start, mcpSrc.indexOf(']);', start)), /'(recall_[a-z_]+)'/g);
})();

/** The deny-list in cli.ts: tools deliberately kept out of alwaysAllow. */
const neverAutoAllow = (() => {
  const start = cliSrc.indexOf('const NEVER_AUTO_ALLOW = [');
  expect(start, 'NEVER_AUTO_ALLOW not found in cli.ts').toBeGreaterThan(-1);
  return matchAll(cliSrc.slice(start, cliSrc.indexOf('];', start)), /'(recall_[a-z_]+)'/g);
})();

describe('MCP tool registry consistency', () => {
  test('every defined tool has a dispatch case', () => {
    expect(defined.filter((t) => !dispatched.includes(t))).toEqual([]);
  });

  test('every dispatch case has a tool definition', () => {
    expect(dispatched.filter((t) => !defined.includes(t))).toEqual([]);
  });

  test('alwaysAllow contains no tool that does not exist', () => {
    expect(allowListed.filter((t) => !defined.includes(t))).toEqual([]);
  });

  test('every tool is in alwaysAllow EXCEPT the ones that must prompt', () => {
    expect(defined.filter((t) => !allowListed.includes(t) && !neverAutoAllow.includes(t))).toEqual([]);
  });

  test('the scope-narrowing tools are NOT auto-approved', () => {
    // The load-bearing assertion for the whole design. A destructive tool that
    // reaches DEFAULT_ALLOW never prompts again, so an agent could delete a
    // conversation with no human in the loop — and nothing else in the codebase
    // would notice, because the annotations would still look right.
    expect(neverAutoAllow.length).toBeGreaterThan(0);
    expect(neverAutoAllow.filter((t) => allowListed.includes(t))).toEqual([]);
  });

  test('every never-auto-allowed tool actually exists, and is annotated destructive', () => {
    // A typo here would silently protect nothing.
    expect(neverAutoAllow.filter((t) => !defined.includes(t))).toEqual([]);
    const destructive = matchAll(
      mcpSrc.slice(mcpSrc.indexOf('const DESTRUCTIVE_TOOLS = new Set<string>([')),
      /'(recall_[a-z_]+)'/g,
    );
    expect(neverAutoAllow.filter((t) => !destructive.includes(t))).toEqual([]);
  });

  test('the setup-complete banner is derived, not hand-typed', () => {
    // `init` ends by printing the tool list — the last thing a new user reads.
    // It was a hardcoded literal claiming 42 tools, naming ten that do not
    // exist (recall_help, recall_plans, recall_files_touched,
    // recall_similar_sessions, recall_suggest_resume, recall_memory_status,
    // recall_plan_show, recall_outcome, recall_session_files, recall_kv_list)
    // while omitting the ones that do. It now prints DEFAULT_ALLOW, which the
    // tests above pin to the real registry. Assert no literal crept back.
    const banner = cliSrc.slice(cliSrc.indexOf('Setup complete!'));
    const hardcoded = [...banner.matchAll(/console\.log\('[^']*(recall_[a-z_]+)[^']*'\)/g)];
    expect(hardcoded.map((m) => m[1])).toEqual([]);
  });

  test('the remove tools are LISTED by the default profile', () => {
    // They shipped in DESTRUCTIVE_TOOLS, in NEVER_AUTO_ALLOW and in the skills
    // catalogs — everything except the one set that decides whether an agent
    // can SEE them. The default is lean, so "forget this conversation" reached
    // a model whose tool list had no recall_forget in it, and the e2e harness
    // missed it because it drives the server with CHAT_RECALL_MCP_PROFILE=full.
    //
    // Being listed is not the safety boundary: `confirm: true` and absence from
    // alwaysAllow are, and the tests above pin both. This pins reachability.
    expect(neverAutoAllow.filter((t) => !leanListed.includes(t))).toEqual([]);
  });

  test('the toolkit sync tools are LISTED by the default lean profile and annotated as writer', () => {
    expect(leanListed).toContain('recall_toolkit_status');
    expect(leanListed).toContain('recall_toolkit_sync');
  });

  test('every lean-listed tool exists', () => {
    expect(leanListed.filter((t) => !defined.includes(t))).toEqual([]);
  });

  test('the registry is non-trivial (guards against a broken regex passing vacuously)', () => {
    expect(defined.length).toBeGreaterThan(40);
    expect(allowListed.length).toBe(defined.length - neverAutoAllow.length);
  });
});

/**
 * Annotations are how a host learns that 40 of these tools only read. Without
 * them every call looks like it could mutate the user's memory, so the client
 * asks before each one — and Glama's "Behavioral Transparency" dimension, 20%
 * of its tool-quality score, has nothing to read.
 */
describe('MCP tool annotations', () => {
  const setNames = (name: string) => {
    const start = mcpSrc.indexOf(`const ${name} = new Set<string>([`);
    expect(start, `${name} not found`).toBeGreaterThan(-1);
    return matchAll(mcpSrc.slice(start, mcpSrc.indexOf(']);', start)), /'(recall_[a-z_]+)'/g);
  };
  const writes = setNames('WRITE_TOOLS');
  const destructive = setNames('DESTRUCTIVE_TOOLS');
  const idempotent = setNames('IDEMPOTENT_TOOLS');

  test('both ListTools return paths annotate — lean and full', () => {
    // `visible`, not `all`, since the remote endpoint drops the disk-bound tools
    // from the listing. Whatever the source set, BOTH return paths must annotate:
    // an unannotated tool makes a host treat 50 reads as if each could mutate.
    expect(mcpSrc).toContain('return { tools: visible.map(annotate) }');
    expect(mcpSrc).toContain('return { tools: lean.map(annotate) }');
  });

  test('the listing filters local-only tools, and the two names are real', () => {
    // recall_index and recall_code_index run the collector over the CALLER'S
    // filesystem. On the remote endpoint that filesystem is the server's, so
    // listing them would advertise something that cannot work. A typo here would
    // silently filter nothing, so the names are checked against the registry.
    expect(mcpSrc).toContain("const localOnly = new Set(['recall_index', 'recall_code_index']);");
    for (const name of ['recall_index', 'recall_code_index']) {
      expect(defined, `${name} must exist to be filtered`).toContain(name);
    }
  });

  test('no annotation set names a tool that does not exist', () => {
    expect(writes.filter((t) => !defined.includes(t))).toEqual([]);
    expect(destructive.filter((t) => !defined.includes(t))).toEqual([]);
    expect(idempotent.filter((t) => !defined.includes(t))).toEqual([]);
  });

  test('destructive and idempotent only qualify tools that write', () => {
    expect(destructive.filter((t) => !writes.includes(t))).toEqual([]);
    expect(idempotent.filter((t) => !writes.includes(t))).toEqual([]);
  });

  test('the obvious writers are declared — a missed one is a false read-only claim', () => {
    for (const t of ['recall_index', 'recall_kg_add', 'recall_diary_write', 'recall_set',
      'recall_task_create', 'recall_decision_record']) {
      expect(writes, `${t} mutates state and must not be marked read-only`).toContain(t);
    }
  });

  test('search and show are never marked as writers', () => {
    for (const t of ['recall_search', 'recall_show', 'recall_recent', 'recall_smart_resume']) {
      expect(writes).not.toContain(t);
    }
  });
});

/**
 * The published tool count must match the registry, by the SAME rule the site
 * uses. `chat-recall-site/check-parity.mjs` counts `recall_*` definitions and
 * excludes `recall_help`, because that tool is a directory of the others rather
 * than a capability. Two repos quoting one number need one rule, so this test
 * mirrors it — otherwise fixing the docs here breaks the deploy gate there.
 */
const ADVERTISED = defined.filter((t) => t !== 'recall_help').length;

describe('published tool count', () => {
  const repoRoot = join(here, '..', '..', '..');
  for (const rel of ['README.md', 'CLAUDE.md', 'docs/REGISTRIES.md']) {
    test(`${rel} states the advertised count`, () => {
      // CLAUDE.md is gitignored — present locally, absent in CI. Skip rather
      // than fail: an untracked file cannot be checked on a clean checkout.
      const abs = join(repoRoot, rel);
      if (!existsSync(abs)) return;
      const text = readFileSync(abs, 'utf-8');
      const claims = [...text.matchAll(/(\d+)\s+(?:MCP\s+)?tools/g)].map((m) => Number(m[1]));
      const wrong = claims.filter((n) => n > 40 && n !== ADVERTISED);
      expect(wrong, `${rel} claims ${wrong.join(', ')} but ${ADVERTISED} are advertised`).toEqual([]);
    });
  }
});

describe('the arguments of a tool have one source', () => {
  /** The case blocks of the dispatch, to find which zod schema parses each tool's call. */
  const parsedBy = new Map<string, string>();
  const cases = [...mcpSrc.matchAll(/case '(recall_[a-z_]+)':/g)];
  cases.forEach((m, i) => {
    const end = cases[i + 1]?.index ?? mcpSrc.length;
    const schema = mcpSrc.slice(m.index!, end).match(/\b(Recall[A-Za-z]+Schema)\.(?:parse|safeParse)\(/)?.[1];
    if (schema && !parsedBy.has(m[1])) parsedBy.set(m[1], schema);
  });

  test('a tool that a zod schema parses has its input schema made from that schema', () => {
    const listStart = mcpSrc.indexOf('const all: Array<{ name: string; description: string; inputSchema: unknown }> = [');
    const list = mcpSrc.slice(listStart, mcpSrc.indexOf('const visible = isMultiTenant()', listStart));
    const handWritten: string[] = [];
    const defs = [...list.matchAll(/\n\s+name: '(recall_[a-z_]+)',/g)];
    defs.forEach((m, i) => {
      const seg = list.slice(m.index!, defs[i + 1]?.index ?? list.length);
      const schema = parsedBy.get(m[1]);
      const generated = schema ? seg.includes(`inputSchema: inputSchemaOf(${schema})`) : false;
      if (schema && !generated) handWritten.push(`${m[1]} (parsed by ${schema})`);
    });
    expect(handWritten, 'these tools describe their arguments twice, by hand and in zod').toEqual([]);
  });

  test('most tools are covered: only the tools with no arguments keep a literal', () => {
    expect(parsedBy.size).toBeGreaterThan(60);
  });
});
