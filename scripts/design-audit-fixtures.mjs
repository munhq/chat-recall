/**
 * DEMO DATA FOR THE DESIGN AUDIT.
 *
 * The audit screenshots the real client against these responses, so it needs a
 * corpus that fills every panel of every screen. An empty `{}` renders a page of
 * empty states, and an empty state has good contrast and square corners — it
 * would pass while showing nothing.
 *
 * The shapes here are the ones `services/api.ts` parses. Every name, path and
 * project in this file is invented: it becomes a committed screenshot.
 *
 * `installRoutes` answers every request the client makes. A path with no entry
 * is answered 404 with a JSON body that names the path, so a missing fixture
 * shows as an error on the screen instead of quietly rendering nothing.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const at = (days, hours = 0) => new Date(NOW - days * DAY - hours * 3_600_000).toISOString();
const ms = (days, hours = 0) => NOW - days * DAY - hours * 3_600_000;

export const CAPS = {
  edition: 'selfhost',
  serverMode: 'server',
  authProvider: 'none',
  features: {
    conversations: true, search: true, memory: true, analytics: true, security: true, activity: true, sessionDeepDive: true,
    toolkit: true, settings: true, projects: true, teams: true, account: true, codeIntel: true, tasks: true, insights: true, code: true,
  },
};

export const ME = {
  user: { sub: 'u-demo', email: 'demo@example.com', name: 'demo' },
  teams: [{ team_slug: 'demo', name: 'Demo team', role: 'owner' }],
  isOperator: true,
};

const plan = (key, label, interval, amount, more = {}) => ({ key, label, interval, amount, currency: 'usd', selfServe: true, seats: 'fixed', ...more });
export const PLANS = {
  configured: true, billingEnabled: true, trialDays: 7, freeTrialDays: 14,
  plans: [
    plan('solo-yearly', 'Solo (yearly)', 'year', 12_000), plan('solo-monthly', 'Solo', 'month', 1_500),
    plan('team-yearly', 'Team (yearly)', 'year', 18_000, { seats: 'per_seat', minSeats: 2, maxSeats: 50 }),
    plan('team-monthly', 'Team', 'month', 2_500, { seats: 'per_seat', minSeats: 2, maxSeats: 50 }),
    { key: 'enterprise', label: 'Enterprise', selfServe: false, seats: 'fixed', contact: 'contact@chatrecall.dev' },
    plan('selfhost-team-yearly', 'Team', 'year', 12_000, { seats: 'per_seat', minSeats: 2, maxSeats: 50 }),
  ],
};

export const BILLING = {
  billingEnabled: true, entitled: true, onTrial: true, trialDaysLeft: 5, status: 'trialing', tenant: 'demo', currentPeriodEnd: Date.now() + 5 * 86_400_000,
  hasSubscription: false, plan: 'trial', gate: null, features: ['toolkit', 'tasks', 'insights', 'team', 'code'], freePlan: { machines: 2, searchDays: 30 },
};

/** Home's patterns panel: hot files, repeated topics, redundancy alerts. */
export const PATTERNS = {
  hotFiles: [
    { file: 'src/server/routes/sessions.ts', touchedInSessions: 9, projects: ['example-app'], lastTouch: at(0, 5), sampleSessionIds: ['s-demo-1'] },
    { file: 'src/client/components/Dashboard.tsx', touchedInSessions: 7, projects: ['example-app'], lastTouch: at(1, 2), sampleSessionIds: ['s-demo-2'] },
  ],
  filesByProjectRecent: { 'example-app': [{ file: 'src/server/routes/sessions.ts', count: 9, lastTouch: at(0, 5) }] },
  redundancyPairs: [{ projectPath: '/home/user/code/example-app', a: { id: 's-demo-1', mtime: at(0, 2) }, b: { id: 's-demo-2', mtime: at(1, 3) }, sharedFiles: ['src/sync/walker.ts'], overlap: 0.72 }],
  topics: [{ topic: 'postgres pooler', sessionCount: 4, sampleSessions: [{ id: 's-demo-2', project: 'example-app', snippet: 'The pooler closes idle connections' }] }],
  meta: { sessionsAnalyzed: 6, generatedAt: new Date().toISOString() },
};

/** `/api/client-events/` — what the collectors reported. */
export const CLIENT_EVENTS = {
  events: [
    { ts: ms(0, 0.07), kind: 'sync', tool: 'claude', cli_version: '1.8.2', os: 'Ubuntu 24.04', device_id: 'demo-laptop', message: '3 sessions sent', data: { sessions: 3 } },
    { ts: ms(0, 6), kind: 'sync_failure', tool: 'claude', cli_version: '1.8.1', os: 'macOS 15.2', device_id: 'demo-studio', message: 'the server refused 3 sessions', data: { status: 413 } },
    { ts: ms(1, 2), kind: 'scan', tool: 'codex', cli_version: '1.8.2', os: 'Ubuntu 24.04', device_id: 'demo-laptop', message: '6 sessions read', data: { ms: 820 } },
  ],
  total: 3,
};

/** `/api/memory/browse/<sourceType>` — the notes behind the memory tab. */
export const MEMORY_BROWSE = {
  items: [
    { id: 'm-1', source_type: 'plan', title: 'Move the billing worker to the queue', content_preview: 'Three steps: write to both, read from the queue, delete the old worker.', project_path: '/home/user/code/example-app', file_path: '/home/user/.claude/plans/billing-worker.md', mtime: ms(0, 3), indexed_at: ms(0, 3), extra_json: '{}' },
    { id: 'm-2', source_type: 'claude_md', title: 'Build and test', content_preview: 'Run npm test before each commit. The type check runs first.', project_path: '/home/user/code/example-app', file_path: '/home/user/code/example-app/CLAUDE.md', mtime: ms(1, 4), indexed_at: ms(1, 4), extra_json: '{}' },
    { id: 'm-3', source_type: 'diary', title: 'Batched writes', content_preview: 'Batches of 200 rows cut the sync from 40 s to 9 s.', project_path: '/home/user/code/example-api', file_path: '/home/user/.chat-recall/index/diary/m-3.json', mtime: ms(2, 6), indexed_at: ms(2, 6), extra_json: '{}' },
  ],
  total: 3,
};

export const LICENCE = {
  serial: 'CR-DEMO-0000-0000', seats: 5, email: 'demo@example.com',
  features: ['team', 'sso'], issuedAt: NOW,
};

/** One `SourcesEnabled` entry per tool the client knows about. */
const SOURCES_ENABLED = {
  claude: {
    sessions: true, plans: true, todos: true, history: true, plugins: true,
    skills: true, agents: true, commands: true, pasteCache: false, shellSnapshots: false,
  },
  opencode: { sessions: true, plans: true, todos: true, skills: true },
  codex: { sessions: true, plugins: true, skills: true },
  agy: { sessions: true, plans: true, brain: true, extensions: true },
  cursor: { sessions: true, skills: true, agents: true, commands: true },
  hermes: { sessions: true },
  pi: { sessions: true, skills: true, commands: true },
  common: { mcps: true, agentMd: true },
};

const PRIVACY = {
  redactIndex: true,
  redactToolOutputs: true,
  redactPasteCache: true,
  redactFilePaths: false,
  excludeTools: [],
  excludeProjects: [],
  excludePreviewPatterns: [],
};

export const SETTINGS = {
  settings: {
    v: 3,
    embedding: { provider: 'none', model: '', dimensions: 0 },
    summary: { provider: 'none', model: '' },
    sources: { enabled: SOURCES_ENABLED, claudeHome: '/home/user/.claude' },
    privacy: PRIVACY,
    sync: {
      enabled: true,
      upload: { raw: false, findings: true, sessionMeta: true, dismissals: true, customRules: true },
      excludeTools: [],
      excludeProjects: [],
      excludePreviewPatterns: [],
    },
  },
  presets: {
    embeddingProviders: ['none', 'ollama', 'openai'],
    summaryProviders: ['none', 'cli', 'openai'],
    summaryCliPresets: ['claude', 'codex'],
    summaryCliPresetCommands: { claude: 'claude -p', codex: 'codex exec' },
    embeddingHints: {},
    summaryHints: {},
  },
  status: { cli: true, cliDetected: 'claude' },
};

export const STATUS = {
  totalChunks: 41_208,
  totalSessions: 268,
  projects: { 'example-app': 154, 'example-api': 71, 'example-docs': 43 },
  indexPath: '/home/user/.chat-recall/index',
  vectorOk: true,
  vectorError: null,
};

export const SYNC = {
  sessions: 268, rawArchived: 240, rawBytes: 486_113_280,
  newestSessionAgeMs: 3_600_000, sourceTypes: { claude: 198, codex: 41, opencode: 29 },
  progress: null, lastSyncAgeMs: 240_000,
};

export const SYNC_CONFIG = {
  excludeTools: ['hermes'], excludeProjects: ['/home/user/code/client-work'], excludeSources: [], approveSources: [], excludeKinds: ['paste'],
};

const source = (id, path, tool, sessions, device, more = {}) => ({ id: `src_${id.padStart(12, '0')}`, path, tool, sessions, device, newestMtime: ms(0, 1), isPrimary: false, decision: 'approved', via: 'signature', reportedAt: ms(0, 1), ...more });
export const SYNC_SOURCES = {
  sources: [
    source('1', '/home/user/.claude', 'claude', 198, 'demo-laptop', { isPrimary: true, decision: 'primary' }),
    source('2', '/home/user/.codex', 'codex', 41, 'demo-laptop', { isPrimary: true, decision: 'primary' }),
    source('3', '/home/user/.claude-work', 'claude', 29, 'demo-laptop', { decision: 'pending' }),
    source('4', '/Users/user/.claude', 'claude', 96, 'demo-studio', { isPrimary: true, decision: 'primary' }),
    source('5', '/Users/user/.cursor', 'cursor', 12, 'demo-studio', { decision: 'declined' }),
  ],
  excludeSources: [], approveSources: [],
};
const TOMBSTONES = { total: 14, tombstones: Array.from({ length: 14 }, (_, i) => ({ session_id: `gone-${i}`, deleted_at: i < 12 ? ms(2) + i * 10 : ms(20) })) };

export const RECOMMENDATIONS = {
  recommendations: [
    { id: 'r1', kind: 'behaviour', severity: 'high', title: 'Name the environment variable, never the key', rationale: 'You pasted a key in 3 conversations this month.', evidence: ['s-demo-1', 's-demo-3'], action: { type: 'append_claude_md', payload: {} } },
    { id: 'r2', kind: 'behaviour', severity: 'medium', title: 'Run the tests of one file first', rationale: 'The full suite ran 14 times in one session.', evidence: ['s-demo-2'], action: { type: 'append_claude_md', payload: {} } },
    { id: 'r3', kind: 'code', severity: 'low', title: 'Keep one retry helper', rationale: 'The same loop is in two files of example-app.', evidence: ['src/sync/client.ts'], action: { type: 'append_claude_md', payload: {} } },
  ],
  generatedAt: NOW,
};

export const OUTCOMES = {
  days: 7,
  rows: Array.from({ length: 7 }, (_, i) => ({
    day: new Date(NOW - (6 - i) * DAY).toISOString().slice(0, 10),
    status: ['shipped', 'shipped', 'interrupted', 'shipped', 'abandoned', 'in_progress', 'shipped'][i],
    sessions: [4, 6, 3, 7, 2, 3, 5][i],
    files: [11, 19, 6, 23, 4, 7, 14][i],
    linesAdded: [210, 340, 90, 412, 44, 120, 260][i],
    linesRemoved: [40, 90, 12, 130, 8, 30, 70][i],
    commits: [2, 3, 1, 4, 0, 1, 3][i],
  })),
};

export const MEMORY_STATUS = {
  totalChunks: 41_208,
  totalItems: 3_317,
  bySourceType: {
    session: { items: 268, chunks: 31_400 },
    plan: { items: 42, chunks: 1_880 },
    task: { items: 96, chunks: 2_140 },
    history: { items: 2_410, chunks: 4_120 },
    claude_md: { items: 18, chunks: 420 },
    diary: { items: 31, chunks: 380 },
    paste: { items: 92, chunks: 640 },
  },
  bySourceAndTool: { session: { claude: 198, codex: 41, opencode: 29 } },
  indexPath: '/home/user/.chat-recall/index',
  storeStats: { chunks: 41_208, vectors: 41_208, dims: 768 },
  linkCount: 1_284,
};

export const KG_STATS = {
  entities: 1_942, triples: 4_318, current_facts: 3_906,
  expired_facts: 412, relationship_types: 37,
};

const fact = (subject, predicate, object, days, more = {}) => ({ subject, predicate, object, valid_from: at(days), valid_to: null, current: true, confidence: 0.9, source_session: 's-demo-1', ...more });
export const FACTS = [
  fact('example-app', 'uses', 'postgres', 1), fact('example-app', 'uses', 'react', 2), fact('example-app', 'uses', 'express', 4),
  fact('example-api', 'depends_on', 'example-app', 5), fact('Sam', 'works_on', 'example-app', 6), fact('example-app', 'deployed_with', 'helm', 9),
  fact('example-api', 'uses', 'postgres', 11), fact('example-app', 'tested_with', 'playwright', 14),
  fact('example-app', 'uses', 'mongodb', 210, { valid_to: at(40), current: false }),
];

/** The health of one repository. */
const health = (score, critical, high, medium, low, hotspots) => ({
  score, critical, high, medium, low, hotspots, findings: critical + high + medium + low,
  aiAuthoredPct: 0.64, aiCommits: 210, totalCommits: 328, savingsPct: 87, totalLines: 48_200, totalBytes: 1_920_000,
  naiveTokens: 480_000, outlineTokens: 62_000, latestSeq: 412, watcher: true,
  stats: { god_modules: 2, circular_deps: 1, clone_groups: 4, dead_symbols: 12, literal_secrets: 0, literal_todos: 9 },
});

const PROJECTS = [
  {
    projectId: 'example-app', rootPath: '/home/user/code/example-app', label: 'production',
    fileCount: 412, symbolCount: 3_180, langs: { ts: 320, tsx: 74, css: 18 },
    health: health(82, 0, 2, 5, 2, 1), lastIndexedAt: ms(0, 2), collectorVersion: 9,
  },
  {
    projectId: 'example-api', rootPath: '/home/user/code/example-api', label: 'engineering',
    fileCount: 176, symbolCount: 1_240, langs: { go: 160, sql: 16 },
    health: health(46, 1, 4, 6, 3, 2), lastIndexedAt: ms(4, 6), collectorVersion: 9,
  },
  {
    projectId: 'example-docs', rootPath: '/home/user/code/example-docs', label: null,
    fileCount: 64, symbolCount: 210, langs: { md: 64 },
    health: health(94, 0, 0, 1, 2, 0), lastIndexedAt: ms(9, 3), collectorVersion: 9,
  },
];

export const CODE_PROJECTS = { projects: PROJECTS };

/** How the files of a repository import each other, with the part that each file plays. */
const CODE_MAP = (() => {
  const names = ['src/sync/client.ts', 'src/sync/walker.ts', 'src/components/Dashboard.tsx', 'src/server.ts', 'src/store/db.ts', 'src/types.ts', 'src/config.ts', 'src/routes/search.ts', 'src/routes/projects.ts', 'src/log.ts', 'src/legacy/import.ts'];
  const link = (from, to) => ({ from: names[from], to: names[to] });
  const m = (i, fanIn, fanOut) => ({ file: names[i], fanIn, fanOut, instability: fanOut / Math.max(1, fanIn + fanOut) });
  return {
    nodes: names.map((file, i) => ({ file, symbols: 12 + i * 5, lines: 80 + i * 40 })), edges: [],
    fileMeta: Object.fromEntries(names.map((f, i) => [f, { symbols: [64, 48, 90, 40, 52, 30, 14, 22, 20, 10, 6][i], lang: 'ts' }])),
    fileEdges: [link(0, 1), link(1, 0), link(0, 4), link(0, 5), link(0, 6), link(0, 9), link(1, 5), link(1, 9), link(2, 5), link(2, 0), link(3, 7), link(3, 8), link(3, 4), link(3, 6), link(3, 9), link(4, 5), link(4, 6), link(4, 9), link(7, 4), link(7, 5), link(8, 4), link(8, 5), link(7, 9)],
    buckets: { god_modules: [], stable_cores: [], unstable_drivers: [], islands: [], cycles: [[names[0], names[1]]] },
    coupling: { god_modules: [m(0, 14, 11), m(4, 12, 9)], stable_cores: [m(5, 38, 0), m(9, 26, 1), m(6, 17, 2)], unstable_drivers: [m(3, 1, 22), m(2, 2, 18)], islands: [m(10, 0, 0)] },
    blast: { 'src/sync/walker.ts': { fileRole: 'regular', fanIn: 6, fanOut: 9, direct: 6, transitive: 31, maxDepth: 4 } },
  };
})();

const CODE_ADVICE = {
  recommendations: [
    { id: 'rec1', kind: 'rule', severity: 'medium', title: 'Add a "search before you write" rule', rationale: 'The scan found the same helper in four places. The rule asks your AI to look for an existing helper first.', evidence: ['4 blocks of repeated code'], action: { type: 'append_claude_md', payload: { text: 'Before writing a new helper, search for an existing one. Consolidate duplicates into one shared module.' } } },
  ],
  dismissed: [], behavior: { failedOrAbandoned: 21, totalSessions: 186 },
};

/** Edits of the last week, and the same edits as a summary. */
const EDIT_PLAN = [
  ['s-demo-1', 'example-app', 'claude', 0, ['src/components/Dashboard.tsx', 'src/components/Dashboard.test.tsx']],
  ['s-demo-2', 'example-app', 'claude', 1, ['src/sync/walker.ts', 'src/sync/walker.test.ts', 'src/sync/client.ts', 'src/config.ts', 'src/log.ts']],
  ['s-demo-3', 'example-api', 'codex', 1, ['internal/store/db.go', 'internal/store/db_test.go']],
  ['s-demo-4', 'example-api', 'codex', 3, ['internal/store/legacy.go', 'cmd/server/main.go']],
  ['s-demo-5', 'example-docs', 'opencode', 4, ['docs/install.md']],
  ['s-demo-6', 'example-app', 'claude', 6, ['src/server.ts', 'src/routes/search.ts', 'src/types.ts']],
];
const EDIT_TITLES = { 's-demo-1': 'Replace the card on the dashboard', 's-demo-2': 'Make the walker faster', 's-demo-3': 'Reuse the database connection', 's-demo-4': 'Remove the legacy store', 's-demo-5': 'Rewrite the install page', 's-demo-6': 'Search inside one project' };
const editsFor = (q) => {
  const day = 86_400_000;
  const hours = Number(q.get('since_hours')) || 168;
  const project = q.get('project');
  const plan = EDIT_PLAN.filter((p) => (!project || p[1] === project) && p[3] * 24 < hours);
  const edits = plan.flatMap(([sessionId, projectId, tool, ago, files], n) => files.flatMap((file, i) => Array.from({ length: 1 + ((i + n) % 4) }, (_, k) => ({
    ts: ms(ago, 1) - (i * 7 + k) * 60_000, sessionId, projectId, projectPath: `/home/user/code/${projectId}`, repoName: projectId, file, op: 'edit', toolName: 'Edit', tool, line: 10 + k,
  })))).sort((a, b) => b.ts - a.ts);
  const step = hours <= 48 ? 3_600_000 : day;
  const last = Math.floor(Date.now() / step) * step;
  const pulse = Array.from({ length: Math.round((hours * 3_600_000) / step) + 1 }, (_, i, all = Math.round((hours * 3_600_000) / step)) => {
    const bucket = last - (all - i) * step;
    const inside = edits.filter((e) => e.ts >= bucket && e.ts < bucket + step);
    return { bucket, edits: inside.length, sessions: new Set(inside.map((e) => e.sessionId)).size };
  });
  const count = (rows, key) => Object.entries(rows.reduce((o, r) => ({ ...o, [r[key]]: (o[r[key]] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);
  const lines = (n) => ({ linesAdded: 42 + n * 38, linesRemoved: 18 + n * 11 });
  const sessions = plan.map(([id, p, tool, ago, files], n) => ({ id, title: EDIT_TITLES[id], tool, project: p, outcome: ['shipped', 'shipped', 'inProgress', 'interrupted', 'shipped', 'abandoned'][n % 6], files: files.length, ...lines(n), mtime: ms(ago, 1) }));
  const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
  const outcomes = (rows) => ({ shipped: 0, interrupted: 0, abandoned: 0, inProgress: 0, ...Object.fromEntries(count(rows, 'outcome')) });
  const total = (rows) => ({ sessions: rows.length, files: sum(rows, 'files'), linesAdded: sum(rows, 'linesAdded'), linesRemoved: sum(rows, 'linesRemoved') });
  const ofProject = new Map();
  for (const s of sessions) ofProject.set(s.project, [...(ofProject.get(s.project) ?? []), s]);
  const projectOf = new Map(edits.map((e) => [e.file, e.projectId]));
  return {
    timeline: { sinceHours: hours, total: edits.length, truncated: false, edits },
    summary: {
      window: { sinceHours: hours, from: Date.now() - hours * 3_600_000, to: Date.now() }, pulse, sessions,
      totals: { ...total(sessions), ...outcomes(sessions) },
      projects: [...ofProject].map(([id, rows]) => { return { id, name: id, ...total(rows), outcomes: outcomes(rows), sparkline: [], hotFiles: [] }; }),
      hotFiles: count(edits, 'file').slice(0, 8).map(([file, n]) => ({ file, edits: n, project: projectOf.get(file) })),
    },
  };
};

export const CODE_SUMMARY = {
  total: 9,
  bySeverity: { critical: 1, high: 2, medium: 3, low: 3 },
  byCategory: { complexity: 3, duplication: 2, 'dead-code': 2, naming: 2 },
};

export const CODE_FINDINGS = {
  findings: [
    { id: 'f1', projectId: 'example-app', category: 'complexity', severity: 'high', file: 'src/sync/walker.ts', line: 214, rule: 'max-branches', title: 'The walker has 14 branches', snippet: 'if (depth > MAX) { … }', why: 'Each branch needs a test of its own.', agentPrompt: 'Split the walker on source type.', status: 'open' },
    { id: 'f2', projectId: 'example-app', category: 'duplication', severity: 'critical', file: 'src/sync/client.ts', line: 88, rule: 'duplicate-block', title: 'The retry loop appears twice', snippet: 'for (let i = 0; i < 3; i++) { … }', why: 'A fix in one copy misses the other.', agentPrompt: 'Keep one retry helper.', status: 'open' },
    { id: 'f3', projectId: 'example-api', category: 'dead-code', severity: 'medium', file: 'internal/store/legacy.go', line: 12, rule: 'unreferenced-export', title: 'Nothing calls LegacyOpen', snippet: 'func LegacyOpen(path string) (*DB, error) {', why: 'Dead code hides the live path.', agentPrompt: 'Delete LegacyOpen.', status: 'open' },
    { id: 'f4', projectId: 'example-api', category: 'naming', severity: 'low', file: 'internal/store/db.go', line: 40, rule: 'single-letter-name', title: 'The name `q` holds a query builder', snippet: 'q := newBuilder()', why: 'A reader cannot tell the type.', agentPrompt: 'Rename q to builder.', status: 'open' },
  ],
};

export const CODE_HOTSPOTS = {
  hotspots: [
    { id: 'h1', file: 'src/sync/walker.ts', churn: 34, complexity: 61, score: 88, aiAuthored: true, lines: 412, suggestion: 'Split by source type.' },
    { id: 'h2', file: 'src/components/Dashboard.tsx', churn: 28, complexity: 44, score: 74, aiAuthored: true, lines: 1_180, suggestion: 'Move the panels out.' },
    { id: 'h3', file: 'internal/store/db.go', churn: 21, complexity: 39, score: 61, aiAuthored: false, lines: 640 },
    { id: 'h4', file: 'src/sync/client.ts', churn: 19, complexity: 22, score: 52, aiAuthored: true, lines: 380 },
  ],
};

export const CODE_ACTIONS = {
  actions: [
    { id: 'a1', pri: 1, category: 'complexity', title: 'Split the walker on source type', fix: 'One function per source, one test per function.', loc: [{ file: 'src/sync/walker.ts', line: 214 }], agentPrompt: 'Split walker.ts by source type.', status: 'open', queued: false },
    { id: 'a2', pri: 2, category: 'duplication', title: 'Keep one retry helper', fix: 'Delete the copy in the walker.', loc: [{ file: 'src/sync/client.ts', line: 88 }], agentPrompt: 'Delete the second retry loop.', status: 'open', queued: true },
    { id: 'a3', pri: 3, category: 'dead-code', title: 'Delete LegacyOpen', fix: 'Remove the function and its test.', loc: [{ file: 'internal/store/legacy.go', line: 12 }], agentPrompt: 'Delete LegacyOpen.', status: 'open', queued: false },
  ],
};

const SESSIONS = [
  {
    sessionId: 's-demo-1', projectPath: '/home/user/code/example-app', projectId: 'example-app',
    created: at(0, 4), modified: at(0, 2), filePath: '/home/user/.claude/projects/example-app/s-demo-1.jsonl',
    firstPrompt: 'Replace the card on the dashboard', tool: 'claude',
    summary: 'Replaced the dashboard card and fixed the empty state.',
    outcome: { status: 'shipped', files: 2, linesAdded: 42, linesRemoved: 18, commits: 1 },
    userTitle: 'Dashboard panels', toolTitle: 'Replace the card',
  },
  {
    sessionId: 's-demo-2', projectPath: '/home/user/code/example-app', projectId: 'example-app',
    created: at(1, 6), modified: at(1, 3), filePath: '/home/user/.claude/projects/example-app/s-demo-2.jsonl',
    firstPrompt: 'The walker is too slow on a large home folder', tool: 'claude',
    summary: 'Made the walker skip node_modules and sort by mtime.',
    outcome: { status: 'shipped', files: 4, linesAdded: 120, linesRemoved: 64, commits: 2 },
  },
  {
    sessionId: 's-demo-3', projectPath: '/home/user/code/example-api', projectId: 'example-api',
    created: at(1, 9), modified: at(1, 8), filePath: '/home/user/.codex/sessions/s-demo-3.jsonl',
    firstPrompt: 'Add a batch write for sync payloads', tool: 'codex',
    summary: 'Batched the sync writes; the run time fell from 40s to 9s.',
    outcome: { status: 'shipped', files: 3, linesAdded: 88, linesRemoved: 12, commits: 1 },
  },
  {
    sessionId: 's-demo-4', projectPath: '/home/user/code/example-api', projectId: 'example-api',
    created: at(2, 7), modified: at(2, 5), filePath: '/home/user/.codex/sessions/s-demo-4.jsonl',
    firstPrompt: 'Drop the legacy opener', tool: 'codex',
    summary: 'Deleted the legacy opener and its test.',
    outcome: { status: 'interrupted', files: 1, linesAdded: 4, linesRemoved: 52, commits: 0 },
    summaryError: { error: 'the summary model returned an empty string', attemptCount: 2, lastFailedAt: ms(2, 4) },
  },
  {
    sessionId: 's-demo-5', projectPath: '/home/user/code/example-docs', projectId: 'example-docs',
    created: at(3, 5), modified: at(3, 1), filePath: '/home/user/.local/share/opencode/s-demo-5.jsonl',
    firstPrompt: 'Write the sync page of the docs', tool: 'opencode',
    summary: 'Wrote the sync page and linked it from the index.',
    outcome: { status: 'discussion', files: 0, linesAdded: 0, linesRemoved: 0, commits: 0 },
  },
  {
    sessionId: 's-demo-6', projectPath: '/home/user/code/example-app', projectId: 'example-app',
    created: at(4, 8), modified: at(4, 2), filePath: '/home/user/.claude/projects/example-app/s-demo-6.jsonl',
    firstPrompt: 'The secret scanner flags my test fixtures', tool: 'claude',
    summary: 'Added an exclusion pattern for the fixture folder.',
    outcome: { status: 'in_progress', files: 2, linesAdded: 31, linesRemoved: 6, commits: 0 },
  },
];

export const RECENT = {
  sessions: SESSIONS,
  count: SESSIONS.length,
  total: SESSIONS.length,
  offset: 0,
  limit: 20,
  hasMore: false,
  windowDays: 7,
  lockedOlder: 0,
};

export const CONVERSATION = {
  messages: [
    { line: 1, role: 'user', content: 'Replace the card on the dashboard with the new panel. Keep the tests green.', timestamp: at(0, 4) },
    { line: 2, role: 'assistant', content: 'I replace `Card` with `Plate` in `Dashboard.tsx` and keep each `data-testid`.', thinking: 'Three tests name the card. The class changes, the test id stays.', timestamp: at(0, 3.9), toolCalls: [
      { name: 'Edit', input: { file_path: '/home/user/code/example-app/src/components/Dashboard.tsx', old_string: "import { Card } from './Card';", new_string: "import { Plate } from './Plate';" }, result: 'The file has been updated.' },
      { name: 'Bash', input: { command: 'npm test -- Dashboard' }, result: '3 passed (3)' },
    ] },
    { line: 5, role: 'assistant', content: 'The panel is a `Plate` now. The three tests pass.\n\n```tsx\n<Plate title="Last 7 days">\n  <Week />\n</Plate>\n```\n\nTwo things changed:\n\n1. The card is gone.\n2. The empty state says what to do next.', timestamp: at(0, 3.7) },
    { line: 8, role: 'user', content: 'Good. Commit it.', timestamp: at(0, 3.6) },
    { line: 9, role: 'assistant', content: 'Committed as `4f1c2ab`: `ui: panel on the dashboard`.', timestamp: at(0, 3.5), toolCalls: [
      { name: 'Bash', input: { command: 'npm test -- Plate' }, result: '1 failed, 7 passed (8)', isError: true },
      { name: 'Bash', input: { command: 'npm test -- Plate' }, result: '8 passed (8)' },
      { name: 'Read', input: { file_path: '/home/user/code/example-app/src/components/Plate.tsx' }, result: 'x'.repeat(5200) },
      { name: 'Grep', input: { pattern: 'data-testid="week"' }, result: 'src/components/Dashboard.tsx:14' },
      { name: 'mcp__chat-recall__recall_search', input: { query: 'dashboard panel' }, result: 'y'.repeat(2400) },
    ] },
  ],
  subagents: [],
  total: 5, offset: 0, nextOffset: 5, hasMore: false,
};

/** `/api/conversations/:id/metadata` */
const SESSION_METADATA = {
  tool: 'claude', contentPreview: 'Replace the card on the dashboard', toolsUsed: ['Edit', 'Bash', 'Read', 'Grep'], gitBranch: 'main',
  slug: 'dashboard-panels', durationMs: 5_520_000, lastStopReason: 'end_turn', filesModified: ['src/components/Dashboard.tsx', 'src/components/Plate.tsx'],
  modelsUsed: ['claude-opus-4-8'], messageCount: 5, inputTokens: 41_200, outputTokens: 18_400, cacheReadTokens: 2_140_000, cacheCreationTokens: 96_000,
  peakContextTokens: 148_000, estimatedCostUsd: 3.42, cacheSavingsUsd: 9.63, userTitle: 'Dashboard panels', toolTitle: 'Replace the card',
};
const SESSION_COMMITS = {
  sessionId: 's-demo-1', startMs: ms(0, 4), endMs: ms(0, 2), totalCommits: 1,
  repos: [{ repo: '/home/user/code/example-app', repoName: 'example-app', commits: [
    { repo: '/home/user/code/example-app', repoName: 'example-app', sha: '4f1c2ab90d', shortSha: '4f1c2ab', authorIso: at(0, 3.5), authorName: 'demo', subject: 'ui: panel on the dashboard', body: '', files: ['src/components/Dashboard.tsx'], linesAdded: 42, linesRemoved: 18, matchedSessionFiles: ['src/components/Dashboard.tsx'] },
  ] }],
};
const SESSION_OUTCOME = {
  sessionId: 's-demo-1', found: true, status: 'shipped', reason: '1 commit holds the files of this session', startMs: ms(0, 4), endMs: ms(0, 2),
  decisions: [{ text: 'Use one panel component on every page.', ts: ms(0, 3.8), line: 2 }], blockers: [{ kind: 'tool_error', text: 'npm test -- Plate: 1 failed, 7 passed (8)', ts: ms(0, 3.5), line: 9 }], claimReaction: {
    claim: { text: 'The three tests pass.', ts: ms(0, 3.7), line: 5 }, reaction: { text: 'Good. Commit it.', ts: ms(0, 3.6), line: 8, markers: ['approval'], intensity: 1 } },
  prompts: [
    { text: 'Replace the card on the dashboard with the new panel. Keep the tests green.', markers: ['directive'], intensity: 0, line: 1, ts: ms(0, 4) },
    { text: 'What does the empty state say?', markers: ['question'], intensity: 0, line: 2, ts: ms(0, 3.9) },
    { text: 'Also do the weekly panel.', markers: ['directive'], intensity: 0, line: 2, ts: ms(0, 3.85) },
    { text: 'No, keep the old test id. The capture script reads it.', markers: ['correction'], intensity: 2, line: 5, ts: ms(0, 3.8) },
    { text: 'Yes, like that.', markers: ['approval'], intensity: 1, line: 5, ts: ms(0, 3.75) },
    { text: 'The phone view is broken again. I asked for this twice.', markers: ['frustrated'], intensity: 4, line: 5, ts: ms(0, 3.7) },
    { text: 'Show me the page at 390 px.', markers: ['directive'], intensity: 0, line: 5, ts: ms(0, 3.65) },
    { text: 'Good. Commit it.', markers: ['approval'], intensity: 1, line: 8, ts: ms(0, 3.6) },
  ],
  promptMarkers: { total: 8, interrupt: 0, frustrated: 1, correction: 1, approval: 2, question: 1, directive: 3, clarification_request: 0, peakIntensity: 4 },
  commits: SESSION_COMMITS, fileCount: 2, filesChanged: ['src/components/Dashboard.tsx', 'src/components/Plate.tsx'], totalLinesAdded: 42, totalLinesRemoved: 18,
};
const SESSION_DIFF = {
  sessionId: 's-demo-1', projectPath: '/home/user/code/example-app', totalLinesAdded: 1, totalLinesRemoved: 1,
  files: [{ file: '/home/user/code/example-app/src/components/Dashboard.tsx', linesAdded: 1, linesRemoved: 1, reverted: false, succeededEvents: 1, failedEvents: 0, initialKnown: true,
    diff: "--- a/src/components/Dashboard.tsx\n+++ b/src/components/Dashboard.tsx\n@@ -1,3 +1,3 @@\n import React from 'react';\n-import { Card } from './Card';\n+import { Plate } from './Plate';\n",
    events: [{ ts: ms(0, 3.9), line: 2, toolName: 'Edit', toolUseId: 'e1', succeeded: true, editsCount: 1 }] }],
};
const SESSION_RELATED = { links: [], siblingSessionsInProject: [{ sessionId: 's-demo-2', firstPrompt: 'The walker is too slow', summary: 'Made the walker skip node_modules.', modified: at(1, 3) }], projectClaudeMd: null, sessionPlans: [], projectPlans: [] };

export const SECRETS_SUMMARY = {
  totals: [{ detector: 'aws', findings: 3, sessions: 2 }, { detector: 'generic', findings: 5, sessions: 3 }],
  topRules: [{ detector: 'aws', rule: 'aws-access-key-id', n: 3 }, { detector: 'generic', rule: 'assignment', n: 5 }],
  sessionsWithFindings: 4,
  total: 8,
  verified: 2,
  actionRequired: 1,
  distinct: 6,
};

export const SECRETS_BY_RULE = {
  rules: [
    ['builtin', 'env-secret', 11, 4, 5], ['builtin', 'aws-access-token', 3, 2, 2], ['builtin', 'secret-context', 6, 2, 3],
    ['builtin', 'generic-api-key', 9, 2, 4], ['builtin', 'stripe', 1, 1, 1], ['builtin', 'github', 2, 1, 1], ['builtin', 'url-password', 1, 1, 1],
  ].map(([detector, rule, occurrences, distinctSecrets, sessions]) => ({ detector, rule, occurrences, distinctSecrets, sessions, sampleSessions: ['s-demo-1'], samplePreviews: [] })),
};

const demoSecret = (preview, rule, places, more = {}) => ({
  preview, rules: [{ detector: 'builtin', rule }], detectors: ['builtin'],
  sessions: places.map(([sessionId, project, lines]) => ({ sessionId, project: `/home/user/code/${project}`, lines })), sessionCount: places.length,
  occurrences: places.reduce((n, [, , lines]) => n + lines.length, 0), verified: null, firstSeen: ms(12), lastSeen: ms(0, 4), dismissal: null, ...more,
});
export const DISTINCT_SECRETS = {
  secrets: [
    demoSecret('AKIA…7Q2X', 'aws-access-token', [['s-demo-1', 'example-app', [40, 41]]], { verified: true }),
    demoSecret('sk_…t9Wd', 'stripe', [['s-demo-4', 'example-api', [118]]], { verified: true }),
    demoSecret('ghp_…c1Vn', 'github', [['s-demo-3', 'example-api', [12, 77]]]),
    demoSecret('API_KEY=…9f2c', 'env-secret', [['s-demo-2', 'example-app', [40]], ['s-demo-4', 'example-api', [40]]]),
    demoSecret('TOKEN=…4b81', 'env-secret', [['s-demo-6', 'example-app', [40]]]),
    demoSecret('postgres…5432', 'postgres', [['s-demo-5', 'example-docs', [203]]]),
    demoSecret('pass…d0c5', 'secret-context', [['s-demo-3', 'example-api', [61]], ['s-demo-6', 'example-app', [19, 22]]]),
    demoSecret('9f86…0a08', 'generic-api-key', [['s-demo-2', 'example-app', [310]]]),
    demoSecret('3c6e…1b2a', 'generic-api-key', [['s-demo-5', 'example-docs', [14]]]),
    demoSecret('AKIA…8L0M', 'aws-access-token', [['s-demo-3', 'example-api', [9]]], { dismissal: { status: 'rotated', reason: null, dismissed_at: ms(3) } }),
    demoSecret('SMTP_PASSWORD=…e7aa', 'env-secret', [['s-demo-6', 'example-app', [55]]], { dismissal: { status: 'false_positive', reason: null, dismissed_at: ms(8) } }),
  ],
  dismissedCount: 2,
};

export const FLAGGED = {
  sessions: [
    ['s-demo-1', 'example-app', 'Dashboard panels', 2], ['s-demo-2', 'example-app', 'Walker speed', 9], ['s-demo-3', 'example-api', 'Upload retries', 23],
    ['s-demo-4', 'example-api', 'Legacy opener', 31], ['s-demo-5', 'example-docs', 'Install guide', 58], ['s-demo-6', 'example-app', 'Fixture exclusions', 44],
  ].map(([sessionId, project, title, ago]) => ({ sessionId, project: `/home/user/code/${project}`, title, mtime: ms(ago), detectors: { builtin: 2 }, total: 2, agreement: 1 })),
  count: 6,
};

export const SECRET_RULES = {
  rules: [
    { id: 1, name: 'Acme internal token', regex: 'acme_(live|test)_[a-zA-Z0-9]{32}', severity: 'high', description: 'Opens the billing service', enabled: 1, redact: 1, updated_at: ms(20) },
    { id: 2, name: 'Staging host name', regex: '[a-z]+\\.staging\\.example\\.com', severity: 'low', description: null, enabled: 0, redact: 0, updated_at: ms(41) },
  ],
  version: 'demo',
  pack: {
    version: 'demo',
    rules: ['aws-access-token', 'aws-session-token', 'private-key', 'github-pat', 'gitlab-pat', 'slack-token', 'stripe', 'npm-token', 'jwt', 'gcp', 'telegram-bot-token', 'url-password', 'env-secret', 'postgres', 'atlassian-api-token', 'nvapi']
      .map((name) => ({ name, regex: '', redact: true, source: 'pack' })),
  },
};

export const ACTIVITY = {
  tenant: 'demo',
  members: [
    { sub: 'u-demo', email: 'demo@example.com', role: 'owner' },
    { sub: 'u-second', email: 'second@example.com', role: 'member' },
  ],
  activity: [
    { authorSub: 'u-demo', memberEmail: 'demo@example.com', projectId: 'example-app', sessions: 12, lastMtime: ms(0, 2) },
    { authorSub: 'u-demo', memberEmail: 'demo@example.com', projectId: 'example-api', sessions: 7, lastMtime: ms(1, 5) },
    { authorSub: 'u-second', memberEmail: 'second@example.com', projectId: 'example-docs', sessions: 4, lastMtime: ms(2, 1) },
  ],
};

export const SHARES = [
  { teamSlug: 'demo', ownerSub: 'u-demo', projectId: 'example-app', scope: 'project', sharedAt: ms(3) },
  { teamSlug: 'demo', ownerSub: 'u-second', projectId: 'example-docs', scope: 'project', sharedAt: ms(8) },
];

export const FLEET = {
  devices: [
    {
      deviceId: 'demo-laptop', os: 'Ubuntu 24.04', cliVersion: '1.8.2',
      lastSeenAt: ms(0, 1), lastSyncAt: ms(0, 4), sessions: 268,
      folders: { syncing: 0, pending: 1, declined: 0 },
      warnings: [],
      telemetry: { lastScanMs: 820, rssPeakMb: 240, failuresByClass: {} },
    },
    {
      deviceId: 'demo-studio', os: 'macOS 15.2', cliVersion: '1.8.1',
      lastSeenAt: ms(0, 3), lastSyncAt: ms(0, 6), sessions: 96,
      folders: { syncing: 0, pending: 0, declined: 2 },
      warnings: ['3 uploads slowed down by the server, so a first sync takes much longer', 'runs version 1.8.1. The current version is 1.8.2'],
      telemetry: { lastScanMs: 940, rssPeakMb: 268, failuresByClass: { rate_limited: 2 } },
    },
  ],
  summary: { devices: 2, healthy: 1, needsAttention: 1, pendingFolders: 1, unattributedSessions: 0 },
  fleetTelemetry: {
    walks: 12, scanMsP50: 780, scanMsP95: 1120, rssPeakMbMax: 268,
    versions: [{ version: '1.8.2', devices: 1 }, { version: '1.8.1', devices: 1 }],
  },
};

export const PROJECT_TREE = {
  totalCount: 3,
  nodes: PROJECTS.map((p, i) => ({
    id: p.projectId, name: p.projectId, fullPath: p.projectId, count: [186, 64, 18][i], totalCount: [186, 64, 18][i],
    children: [], source: 'git-remote', lastMtime: p.lastIndexedAt, projectPath: `/home/user/code/${p.projectId.split('/').pop()}`,
  })),
};

export const ADMIN = {
  totals: { tenants: 240, sessions: 18_420, chunks: 2_100_000, raw: 41_000, findings: 3_820, verified: 1_204 },
  tenants: [
    { tenant: 'demo', sessions: 268, chunks: 41_208, raw: 240, findings: 9, verified: 2 },
    { tenant: 'acme', sessions: 1_204, chunks: 88_400, raw: 1_020, findings: 41, verified: 12 },
    { tenant: 'example-org', sessions: 96, chunks: 9_120, raw: 60, findings: 3, verified: 0 },
  ],
};

export const CONNECT_TOKEN = { token: 'cr_demo_000000000000000000000000', id: 'tok-demo', device_id: 'laptop' };

/** `/api/projects` — the workspace list the Projects card reads. */
export const PROJECTS_RESPONSE = {
  config_path: '/home/user/.chat-recall/projects.json',
  config: { projects: [], ignore: [], autoWorkspaceMinRepos: 3 },
  workspaces: [],
  standalone: PROJECTS.map((p) => ({
    project_id: p.projectId,
    display_name: p.label,
    source: 'git-remote',
    items: p.fileCount,
    last_mtime: Date.parse(p.lastIndexedAt),
  })),
  all: PROJECTS.map((p) => ({
    project_id: p.projectId,
    display_name: p.label,
    source: 'git-remote',
    items: p.fileCount,
    last_mtime: Date.parse(p.lastIndexedAt),
  })),
};

/** `/api/secrets/session/:id` — one session's findings, grouped by detector. */
export const SESSION_SECRETS = {
  sessionId: 's-demo-1',
  total: 2,
  byDetector: {
    aws: [
      { detector: 'aws', rule: 'aws-access-key-id', line: 42, preview: 'AKIA…7Q2X', scanned_at: ms(0, 4), crossSessionCount: 1 },
      { detector: 'aws', rule: 'aws-secret-key', line: 43, preview: 'wJal…K7MD', scanned_at: ms(0, 4) },
    ],
  },
};

/** `/api/tasks` and its filing rules. */
const task = (id, title, status, more = {}) => ({
  id, projectId: 'git:github.com/acme/example-app', title, description: '', status, assigneeSub: null, createdBy: 'auto-tasks', blocks: [], blockedBy: [],
  linkedSessionId: null, linkedFindingId: null, closedReason: null, doneEvidence: null, due: null, createdAt: ms(3), updatedAt: ms(0, 5), ...more,
});
const TASKS = { tasks: [
  task('t_1', '[critical] The retry loop appears twice', 'todo', { description: 'A fix in one copy misses the other.\n\nWhere:\n- src/sync/client.ts:88\n- src/sync/worker.ts:41\n\nMove the loop into one function and call it from both files.', linkedFindingId: 'f2', createdAt: ms(1) }),
  task('t_3', '[high] The walker has 14 branches', 'todo', { linkedFindingId: 'f1', description: 'walk() in src/index/walker.ts is hard to test. Split it by file type.', createdAt: ms(2) }),
  task('t_6', 'Rotate the key that leaked in the deploy chat', 'todo', { createdBy: 'u-demo', assigneeSub: 'u-demo', projectId: 'git:github.com/acme/web', description: 'The key ends in 4f2a. Rotate it, then mark the finding as rotated.', createdAt: ms(4) }),
  task('t_2', 'Write the sync page of the docs', 'in_progress', { createdBy: 'u-demo', assigneeSub: 'u-demo', linkedSessionId: 's-demo-5', description: 'Explain what syncs, when, and how to exclude a folder.' }),
  task('t_4', 'Batch the sync writes', 'done', { linkedSessionId: 's-demo-3', updatedAt: ms(1), description: 'Each row is one request. Send up to 200 rows in one.', doneEvidence: { summary: 'Rows now go out 200 at a time. A first sync of 4,000 rows went from 95 s to 6 s.', commits: ['a1b2c3d4'], files: ['src/sync/client.ts'], diff: '--- a/src/sync/client.ts\n+++ b/src/sync/client.ts\n@@ -84,5 +84,7 @@\n export async function push(rows: Row[]) {\n-  for (const row of rows) await send([row]);\n+  for (let i = 0; i < rows.length; i += BATCH) {\n+    await send(rows.slice(i, i + BATCH));\n+  }\n }' } }),
  task('t_7', '[high] Unwrap in start can crash the agent', 'done', { linkedSessionId: 's-demo-2', linkedFindingId: 'f7', updatedAt: ms(3), projectId: 'git:github.com/acme/web', doneEvidence: { summary: 'start() returns the error and the caller logs it.', commits: ['e5f60718', '99aa11bb'], files: ['src/start.rs'] } }),
  task('t_5', '[medium] Nothing calls LegacyOpen', 'closed', { linkedFindingId: 'f5', updatedAt: ms(2), closedReason: 'The code scan no longer finds this problem.' }),
  task('t_8', '[low] The two config files look alike', 'rejected', { linkedFindingId: 'f8', updatedAt: ms(6) }),
] };
const TASK_COMMENTS = {
  t_1: [{ id: 'c1', taskId: 't_1', authorSub: 'u-demo', body: 'Keep the version of client.ts. It has the right wait times.', createdAt: ms(0, 3) }],
  t_8: [{ id: 'c2', taskId: 't_8', authorSub: 'u-demo', body: 'Rejected: one is for the server and one is for the client', createdAt: ms(6) }],
};
const TASK_POLICY = {
  enabled: true, maxPri: 2, ceiling: 50, maxPerRun: 10, categories: null, excludedProjects: [], perProject: {},
  lastRun: { at: ms(0, 1), created: 3, closed: 1, repointed: 0, backfilled: 0, reopened: 0, deduped: 0 },
  eligible: 9, filed: 4, openCards: 12, availableCategories: ['clone', 'security', 'stability'],
  byProject: [{ projectId: 'git:github.com/acme/example-app', counts: { high: 2, medium: 3 }, eligible: 5 }],
};

const AREAS = ['auth', 'database', 'payments', 'api', 'frontend', 'deploy', 'testing', 'observability', 'security', 'pricing', 'licensing', 'positioning'];
const decision = (area, value, why, days, more = {}) => ({
  area, value, why, known: true, since: at(days), source_session: 's-demo-2', by: 'demo@example.com', scope: 'account', scope_key: '*',
  inherited: false, override: false, advisory: false, history: [{ value, from: at(days), to: null, current: true, by: 'demo@example.com' }], ...more,
});
/** The answer for every project, for one folder or for one project. */
function decisionsFor(query) {
  const project = query.get('project');
  const narrow = project ? { scope: 'project', scope_key: project } : {};
  const wide = project ? { inherited: true } : {};
  const decisions = [
    decision('api', 'REST with JSON', 'Each client that we support can call it.', 60, wide),
    decision('auth', project ? 'Sign-in through the company account' : 'Sign-in by email code', project ? 'The customers of this project already have an account.' : 'There is no password to leak.', 29, { ...narrow, override: !!project }),
    decision('database', 'Postgres for every service', 'One engine to back up and to know.', 20, {
      ...wide, history: [
        { value: 'Postgres for every service', from: at(20), to: null, current: true, by: 'demo@example.com' },
        { value: 'SQLite for the small services', from: at(200), to: at(20), current: false, by: 'second@example.com' },
      ],
    }),
    decision('frontend', 'React with TypeScript', null, 90, wide),
    decision('language', 'TypeScript for services, Go for agents', null, 38, { known: false, ...wide }),
  ];
  const has = new Set(decisions.map((d) => d.area));
  return {
    scope: project ? 'project' : 'account', project, workspace: query.get('workspace'), chain: ['*'], decisions, areas: AREAS,
    gaps: AREAS.filter((a) => !has.has(a)).map((area) => ({ area })),
    candidates: [
      { area: 'deploy', value: 'One pipeline for all services', mentions: 6, last_seen: at(3) },
      { area: null, value: 'No default exports', mentions: 4, last_seen: at(8) },
      { area: 'testing', value: 'Playwright for the browser tests', mentions: 3, last_seen: at(12) },
    ],
  };
}
const live = (sessionId, label, state, doing, more = {}) => ({
  sessionId, label, state, doing, parentSession: null, cwd: '/home/user/code/example-app', lastEvent: 'turn', project: 'example-app', processKind: 'claude', pid: 4210,
  startedAt: ms(0, 3), updatedAt: ms(0, 0.05), lastSeen: ms(0, 0.05), unread: 0, waitingFor: [], owes: [], cards: [], ...more,
});
const LIVE_IDS = ['5b0e1c52-0000-4000-8000-000000000001', 'opencode_ses_demo2', 'codex_5b0e1c52-0000-4000-8000-000000000003'];
const ask = (id, session, label, topic, at) => ({ id, session, label, kind: 'ask', topic, createdAt: at });
const LIVE_SESSIONS = { sessions: [
  live(LIVE_IDS[0], 'billing-worker', 'working', 'Moves the billing worker to the queue', {
    project: 'example/example-app', unread: 1, owes: [ask('m3', LIVE_IDS[1], 'docs', 'example/example-docs#12', ms(0, 0.4))],
    cards: [{ id: '1', title: 'Move the billing worker to the queue', status: 'in_progress' }],
  }),
  live(LIVE_IDS[1], 'docs', 'idle', 'Writes the page about sync', { project: 'example/example-docs', cwd: '/home/user/code/example-docs', processKind: 'tui', waitingFor: [ask('m3', LIVE_IDS[0], 'billing-worker', 'example/example-docs#12', ms(0, 0.4))] }),
  live(LIVE_IDS[2], 'search-pages', 'working', 'Adds pagination to GET /search', { project: 'example/example-app', parentSession: LIVE_IDS[0], processKind: null }),
  live('5b0e1c52-0000-4000-8000-000000000004', 'release-notes', 'ended', 'Wrote the notes of version 1.8', { project: 'example/example-app', lastSeen: ms(1, 2) }),
] };
const history = (sessionId, toolTitle, remaining, done, outcome) => ({
  sessionId, projectPath: '/home/user/code/example-app', projectId: 'git:github.com/example/example-app', created: at(0), modified: at(0), filePath: '', firstPrompt: toolTitle, toolTitle,
  summary: `**Request:**\n- ${toolTitle}\n\n**What was done:**\n${done.map((l) => `- ${l}`).join('\n')}\n\n**Remaining/Not done:**\n${remaining.map((l) => `- ${l}`).join('\n')}`,
  outcome: { status: 'shipped', files: 0, linesAdded: 0, linesRemoved: 0, commits: 0, ...outcome },
});
const endedSession = (n, title, h, remaining, done, outcome, prefix = '') => {
  const id = `${prefix}5b0e1c52-0000-4000-8000-0000000000${n}`;
  return live(id, `example-app-${n}`, 'ended', null, { project: 'example/example-app', startedAt: ms(0, h + 2), updatedAt: ms(0, h), lastSeen: ms(0, h), history: history(id, title, remaining, done, outcome) });
};
const ENDED_SESSIONS = { hasMore: true, sessions: [
  endedSession(21, 'Retry failed imports with a growing wait', 3, ['The test of the third retry fails on CI with a timeout of 5 seconds', 'The README does not name the new setting'], ['Added the retries to src/import/worker.ts', 'Added 6 tests'], { status: 'interrupted', files: 4, linesAdded: 212, linesRemoved: 38 }),
  endedSession(22, 'Write the release notes of version 1.8', 26, ['None'], ['Wrote docs/releases/1.8.md', 'Linked it from the changelog'], { files: 2, linesAdded: 96, linesRemoved: 4, commits: 2 }),
  endedSession(23, 'Find out why the search page is slow on Monday mornings', 30, ['Add an index on orders.created_at, then measure again'], ['The query reads 1.2 million rows', 'The slow requests start at 08:00 with the weekly report'], { status: 'discussion' }, 'codex_'),
  endedSession(24, 'Check the nightly backup', 72, [], ['The backup ran at 02:00'], { files: 1, linesAdded: 1 }, 'opencode_'),
  endedSession(25, 'Check the nightly backup', 72.1, [], ['The backup ran at 01:00'], { files: 1, linesAdded: 1 }, 'opencode_'),
] };
const STOPPED_SESSIONS = { sessions: [
  live('5b0e1c52-0000-4000-8000-000000000005', 'import-worker', 'ended', 'Adds retries to the import worker', { project: 'example/example-app', pane: 'zellij work', stoppedAt: ms(0, 3) }),
] };
const mail = (id, from, to, kind, body, h, more = {}) => ({ id, fromSession: from, toSession: to, kind, body, replyTo: null, createdAt: ms(0, h), deliveredAt: ms(0, h), topic: null, threadId: id, answeredAt: null, answeredBy: null, ...more });
const LIVE_MESSAGES = [
  mail('m3', LIVE_IDS[1], LIVE_IDS[0], 'ask', 'Does the queue keep a job after a restart? The sync page needs one sentence about it.', 0.4, { topic: 'example/example-docs#12', deliveredAt: null }),
  mail('m2', LIVE_IDS[2], LIVE_IDS[0], 'report', 'GET /search takes a cursor now. 14 tests pass.', 1.2),
  mail('m1', LIVE_IDS[0], LIVE_IDS[2], 'handoff', 'Take the search pagination. The route is in src/routes/search.ts.', 2.5),
];
const liveDetail = (id) => ({ session: [...LIVE_SESSIONS.sessions, ...ENDED_SESSIONS.sessions].find((s) => s.sessionId === id) ?? LIVE_SESSIONS.sessions[0], messages: LIVE_MESSAGES.filter((m) => m.fromSession === id || m.toSession === id) });

const TOOLS = ['claude', 'opencode', 'codex', 'agy', 'cursor', 'hermes', 'pi'];
const cells = (rows) => Object.fromEntries(rows.map(([name, on, second = '']) => [name, Object.fromEntries([
  ...on.split(' ').filter(Boolean).map((t) => [`demo-laptop:${t}`, 'h1']), ...second.split(' ').filter(Boolean).map((t) => [`demo-studio:${t}`, 'h1']),
])]));
const KIT = {
  skill: [['release-notes', 'claude codex', 'claude'], ['code-review', 'claude', ''], ['write-docs', 'claude opencode codex cursor', 'claude'], ['test-first', 'claude opencode', 'claude'], ['design-check', 'codex', '']],
  mcp: [['chat-recall', 'claude opencode codex cursor', 'claude'], ['postgres', 'claude', ''], ['browser', 'claude codex', '']],
  command: [['deploy', 'claude', '']], agent: [['reviewer', 'claude opencode', '']], instructions: [['CLAUDE.md', 'claude', 'claude']],
};
const KIT_TOOLS = ['claude', 'agy', 'opencode', 'codex', 'cursor', 'hermes', 'pi'];
const TOOLKIT_MATRIX = {
  ...Object.fromEntries(Object.entries(KIT).map(([k, rows]) => [k, cells(rows)])),
  devices: ['demo-laptop', 'demo-studio'],
  deviceMeta: { 'demo-laptop': { lastSeenAt: ms(0, 1), cliVersion: '1.8.2', os: 'Ubuntu 24.04' }, 'demo-studio': { lastSeenAt: ms(3), cliVersion: '1.8.1', os: 'macOS 15.2' } },
  supportedTargets: { skill: KIT_TOOLS, mcp: KIT_TOOLS, command: KIT_TOOLS.filter((t) => t !== 'hermes'), agent: KIT_TOOLS.slice(0, 5), instructions: KIT_TOOLS.filter((t) => t !== 'hermes') },
  pendingIntents: [],
};
const intent = (id, kind, artifact_type, name, to_tool, status, ago, result = null, device_id = 'demo-laptop') => ({ id, kind, artifact_type, name, from_tool: 'claude', to_tool, status, result, device_id, created_at: ms(0, ago), updated_at: ms(0, ago) });
const SYNC_INTENTS = { intents: [
  intent('i1', 'copy', 'skill', 'code-review', 'codex', 'pending', 0),
  intent('i2', 'copy', 'skill', 'test-first', 'cursor', 'error', 2, JSON.stringify({ ok: false, error: 'The folder of Cursor is read-only.' })),
  intent('i3', 'copy', 'mcp', 'browser', 'codex', 'done', 5, JSON.stringify({ ok: true })),
  { ...intent('i4', 'pull', null, null, null, 'done', 70, JSON.stringify({ installed: 4, present: 3, skipped: [], failed: [], needsEnv: [] }), 'demo-studio'), from_tool: null },
] };
const KIT_TEXT = {
  'release-notes': 'Turns the commits since the last tag into notes that a user can read.', 'code-review': 'Reads a change and lists the bugs, the worst first.',
  'write-docs': 'Writes a how-to or a reference page from the code.', 'test-first': 'Writes the failing test before the fix.', 'design-check': 'Compares a page with the design rules.',
  deploy: 'Deploys the branch and reads the logs.', reviewer: 'Reviews a change without the history of the chat.',
};
const KIT_NAME = { skill: 'skillName', mcp: 'mcpName', command: 'commandName', agent: 'agentName', instructions: 'filename' };
const kitBrowse = (type) => {
  const row = (name, tool, device, more) => ({ id: `${type}-${name}-${tool}-${device}`, source_type: type, title: name, project_path: '', content_preview: KIT_TEXT[name] ?? '', mtime: ms(3), indexed_at: ms(3), ...more(name, tool, device) });
  if (type === 'hook' || type === 'plugin') {
    const list = type === 'hook' ? [['SessionStart', 'Adds the last session to a new one.'], ['Stop', 'Saves what was learned.'], ['PreToolUse', 'Stops a command that deletes files.']] : [['chat-recall', 'Skills and a server for your history.'], ['docs-kit', 'Three skills that write documentation.']];
    return { items: list.map(([name, description]) => row(name, 'claude', 'demo-laptop', () => ({ content_preview: description, file_path: `/home/user/.claude/${type === 'hook' ? 'settings.json' : `plugins/${name}`}`, extra_json: JSON.stringify({ tool: 'claude', description }) }))) };
  }
  return { items: (KIT[type] ?? []).flatMap(([name, on, second = '']) => [[on, 'demo-laptop'], [second, 'demo-studio']].flatMap(([tools, device]) => tools.split(' ').filter(Boolean).map((tool) => row(name, tool, device, () => ({
    file_path: type === 'mcp' ? `/home/user/.${tool}/config` : `/home/user/.${tool}/${type}s/${name}`,
    extra_json: JSON.stringify({ tool, [KIT_NAME[type]]: name, description: KIT_TEXT[name], syncedDeviceId: device, ...(type === 'mcp' ? { command: name === 'chat-recall' ? 'chat-recall-mcp' : `npx -y @example/${name}-mcp`, alwaysAllow: name === 'chat-recall' ? ['recall_search', 'recall_show'] : [] } : {}) }),
  }))))) };
};
const count = (n) => Object.fromEntries(TOOLS.map((t, i) => [t, n[i] ?? 0]));
const TOOLKIT_STATUS = { counts: { skill: count([3, 1, 2]), mcp: count([2, 1, 1, 0, 1]), command: count([1]), agent: count([1, 1]), hook: count([4]), plugin: count([2]) } };

/** The tokens of a share of the demo week, with the same proportions in each part. */
function usagePart(share, sessions = Math.max(1, Math.round(142 * share)), activeHours = Math.max(1, Math.round(96 * share))) {
  const t = { replies: 41_200, input: 38_400_000, output: 21_700_000, cacheRead: 5_910_000_000, cacheWrite: 214_000_000, reasoning: 0, costUsd: 4_830, unpricedTokens: 0 };
  return { ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k === 'costUsd' ? v * share : Math.round(v * share)])), sessions, activeHours };
}
const usageSize = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;
/** Each row: id, name, share now, share before, tool. */
const USAGE_GROUPS = {
  account: [['claude:a1', 'claude', 0.52, 0.41, 'claude'], ['claude:a2', 'claude-work', 0.27, 0.3, 'claude'], ['codex:b1', 'codex', 0.12, 0.05, 'codex'], ['opencode:', 'opencode', 0.06, 0, 'opencode'], ['claude:', '', 0.03, 0.02, 'claude']],
  project: [['git:github.com/acme/example-app', '', 0.55, 0.4], ['git:github.com/acme/example-api', '', 0.24, 0.27], ['git:github.com/acme/example-docs', '', 0.15, 0.04], ['', '', 0.06, 0.07]],
  model: [['claude-opus-4-8', 'claude-opus-4-8', 0.61, 0.5], ['claude-sonnet-4-6', 'claude-sonnet-4-6', 0.26, 0.2], ['gpt-5.3-codex', 'gpt-5.3-codex', 0.12, 0.06], ['example-model', 'example-model', 0.01, 0.02]],
  origin: [['subagent', 'subagent', 0.45, 0.3], ['script', 'script', 0.36, 0.3], ['person', 'person', 0.19, 0.18]],
  tool: [['claude', 'claude', 0.82, 0.71], ['codex', 'codex', 0.12, 0.05], ['opencode', 'opencode', 0.06, 0.02]],
  device: [['desktop', 'desktop', 0.7, 0.6], ['laptop', 'laptop', 0.3, 0.18]],
};

/** `/api/usage`: the periods that the page asks for. */
function usage(q) {
  const by = q.get('by') ?? 'day';
  const from = Number(q.get('from') ?? new Date().setHours(0, 0, 0, 0) - 6 * DAY);
  const to = Number(q.get('to') ?? Date.now());
  const split = q.get('split') ?? 'account';
  const starts = [];
  for (const d = new Date(from); d.getTime() <= to;) {
    starts.push(d.getTime());
    if (by === 'hour') d.setTime(d.getTime() + HOUR);
    else if (by === 'month') d.setMonth(d.getMonth() + 1);
    else d.setDate(d.getDate() + (by === 'week' ? 7 : 1));
  }
  const shape = [5, 7, 6, 2, 3, 8, 9, 7, 6, 8, 2, 1, 9, 11, 12, 8, 7, 3, 2, 10, 12, 14, 9, 8, 4, 3, 11, 13, 10, 6];
  const heights = starts.map((_, i) => shape[(i + 5) % shape.length]);
  const sum = heights.reduce((a, b) => a + b, 0);
  const focus = q.has('focus') ? starts.indexOf(Number(q.get('focus'))) : -1;
  const time = focus < 0 ? 1 : heights[focus] / sum;
  const dims = Object.keys(USAGE_GROUPS);
  const shareOf = new Map(dims.flatMap((d) => USAGE_GROUPS[d].map((r) => [`${d}:${r[0]}`, r[2]])));
  const filterShare = (skip) => dims.filter((d) => d !== skip && q.has(d))
    .reduce((n, d) => n * (shareOf.get(`${d}:${q.get(d)}`) ?? 1), 1);
  const all = filterShare(null);
  const weekHours = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 7; hour < 24; hour++) {
      const n = Math.sin((hour - 6) / 5.5) + 0.35 + ((day * 7 + hour * 5) % 9) / 12 - (day > 4 ? 0.7 : 0);
      if (n > 0.2) weekHours.push({ day, hour, tokens: Math.round(n * 6e7 * time * all), sessions: Math.ceil(n * 4) });
    }
  }
  return {
    by, from, to, timeZone: 'UTC', split, focus: focus < 0 ? null : starts[focus],
    totals: { ...usagePart(time * all), unpricedTokens: Math.round(61_000_000 * time * all) },
    before: focus < 0 ? usagePart(0.78 * all) : null,
    periods: starts.map((at, i) => ({ at, ...usagePart((heights[i] / sum) * all) })),
    series: Object.fromEntries(USAGE_GROUPS[split].filter((r) => !q.has(split) || q.get(split) === r[0]).map(([id, , share]) => [
      id, starts.map((at, i) => ({ at, tokens: usageSize(usagePart((heights[i] / sum) * share * filterShare(split))) })),
    ])),
    breakdown: Object.fromEntries(dims.map((d) => [d, USAGE_GROUPS[d].map(([id, name, share, before, tool]) => ({
      id, name: d === 'project' ? id : name, ...(tool ? { tool } : {}), ...usagePart(share * time * filterShare(d)),
      ...(id === 'example-model' ? { costUsd: 0, unpricedTokens: 61_000_000 } : {}),
      before: focus < 0 ? usageSize(usagePart(before * filterShare(d))) : null,
    }))])),
    readSizes: [[50_000, 0.42, 0.08], [150_000, 0.31, 0.24], [300_000, 0.18, 0.31], [null, 0.09, 0.37]]
      .map(([upTo, r, t]) => ({ upTo, replies: Math.round(41_200 * r), tokens: Math.round(6.18e9 * t) })),
    weekHours,
    busiestHour: { at: Math.floor(ms(1, 3) / HOUR) * HOUR, sessions: 11 },
  };
}

/** `/api/usage/tasks` */
function usageTasks(q) {
  const words = (q.get('q') ?? '').toLowerCase().split(/\s+/);
  const all = [
    ['s-demo-1', 'Move the billing worker to the new queue', 'example-app', 0.31],
    ['s-demo-2', 'Replace the card on the dashboard with the new panel', 'example-app', 0.14],
    ['s-demo-3', 'Add pagination to GET /search', 'example-api', 0.12],
    ['s-demo-4', 'Find why the walker reads node_modules', 'example-app', 0.07],
    ['s-demo-5', 'Write the sync page', 'example-docs', 0.05],
    ['s-demo-6', '', '', 0.02],
  ].map(([session, title, name, share]) => ({ session, title, project: name && `git:github.com/acme/${name}`, share }))
    .filter((t) => (!q.has('project') || t.project === q.get('project')) && words.every((w) => `${t.title} ${t.project}`.toLowerCase().includes(w)));
  return {
    total: all.length,
    tasks: all.slice(0, Number(q.get('limit') ?? 20)).map(({ share, ...t }, i) => {
      const part = usagePart(share, 1);
      const of = (name, n) => ({ name, tokens: usageSize(part) * n });
      return {
        ...t, synced: t.title !== '', ...part, first: ms(i + 1, 5), last: ms(i, 3),
        accounts: [of('claude', 1)], models: [of('claude-opus-4-8', 0.8), of('claude-sonnet-4-6', 0.2)], origins: [of('subagent', 0.7), of('person', 0.3)],
      };
    }),
  };
}

const EXACT = {
  '/capabilities': CAPS,
  '/me': ME,
  '/billing': BILLING,
  '/billing/plans': PLANS,
  '/settings': SETTINGS,
  '/licence/for-session': LICENCE,
  '/status': STATUS,
  '/status/sync': SYNC,
  '/sync-config': SYNC_CONFIG,
  '/sync-config/sources': SYNC_SOURCES,
  '/data/tombstones': TOMBSTONES,
  '/recommendations': RECOMMENDATIONS,
  '/conversations/outcome-summary': OUTCOMES,
  '/conversations/recent': RECENT,
  '/memory/status': MEMORY_STATUS,
  '/kg/stats': KG_STATS,
  '/kg/timeline': { entity: null, entries: FACTS },
  '/kg/query': { entity: 'example-app', facts: FACTS.filter((f) => f.subject === 'example-app' || f.object === 'example-app').map((f) => ({ ...f, direction: f.object === 'example-app' ? 'incoming' : 'outgoing' })) },
  '/code/projects': CODE_PROJECTS,
  '/code/summary': CODE_SUMMARY,
  '/code/findings': CODE_FINDINGS,
  '/code/hotspots': CODE_HOTSPOTS,
  '/code/actions': CODE_ACTIONS,
  '/secrets/summary': SECRETS_SUMMARY,
  '/secrets/by-rule': SECRETS_BY_RULE,
  '/secrets/distinct': DISTINCT_SECRETS,
  '/secrets/sessions': FLAGGED,
  '/secrets/rules': SECRET_RULES,
  '/activity': ACTIVITY,
  '/shares': { shares: SHARES.filter((s) => s.ownerSub === 'u-demo') },
  '/shares/all': { shares: SHARES },
  '/health/fleet': FLEET,
  '/teams/security-config': { verifySecrets: true, telemetry: true },
  '/projects/tree': PROJECT_TREE,
  '/admin/metrics': ADMIN,
  '/projects': PROJECTS_RESPONSE,
  '/analytics/patterns': PATTERNS,
  '/code/recommendations': CODE_ADVICE,
  '/code/file-sessions': { total: 2, sessions: SESSIONS.slice(0, 2) },
  '/client-events': CLIENT_EVENTS,
  '/tasks': TASKS,
  '/tasks/policy': TASK_POLICY,
  '/live-sessions': LIVE_SESSIONS,
  '/toolkit/matrix': TOOLKIT_MATRIX,
  '/toolkit/status': TOOLKIT_STATUS,
  '/sync-intents': SYNC_INTENTS,
};

/**
 * The body for one request path, or `undefined` when this file has no fixture.
 * Query strings are ignored.
 */
export function bodyFor(pathname, query = new URLSearchParams()) {
  const p = pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  if (p === '/live-sessions' && query.get('stopped')) return STOPPED_SESSIONS;
  if (p === '/live-sessions/ended') {
    const shows = (row) => (!query.get('project') || query.get('project').endsWith(`/${row.project}`)) && (!query.get('tool') || (/^(codex|opencode)_/.exec(row.sessionId)?.[1] ?? 'claude') === query.get('tool'));
    return { ...ENDED_SESSIONS, sessions: query.get('offset') ? [] : ENDED_SESSIONS.sessions.filter(shows), hasMore: !query.get('offset') && !query.get('tool') };
  }
  if (p in EXACT) return EXACT[p];
  const taskId = /^\/tasks\/(t_\w+)$/.exec(p)?.[1];
  if (taskId) return { task: TASKS.tasks.find((t) => t.id === taskId) ?? null, comments: TASK_COMMENTS[taskId] ?? [] };
  if (p === '/decisions') return decisionsFor(query);
  if (p === '/usage') return usage(query);
  if (p === '/edits/summary') return editsFor(query).summary;
  if (p === '/edits/timeline') return editsFor(query).timeline;
  if (p === '/usage/tasks') return usageTasks(query);
  if (p === '/auth/get-session' || p === '/auth/session') return { user: { id: 'u-demo', email: 'demo@example.com', name: 'Alice Example', emailVerified: true, createdAt: '2026-03-02T09:00:00Z', twoFactorEnabled: false } };
  if (p === '/auth/list-accounts') return [{ providerId: 'credential' }, { providerId: 'github' }];
  if (p.startsWith('/auth/device')) return { ok: true, user_code: 'WDJB-MJHT' };
  if (p.startsWith('/licence/')) return LICENCE;
  if (p.startsWith('/toolkit/browse/')) return kitBrowse(p.split('/').pop());
  if (p.startsWith('/live-sessions/')) return liveDetail(decodeURIComponent(p.slice('/live-sessions/'.length)));
  const part = p.match(/^\/conversations\/[^/]+\/(metadata|commits|outcome|diff|related|markers)$/)?.[1];
  if (part) return { metadata: SESSION_METADATA, commits: SESSION_COMMITS, outcome: SESSION_OUTCOME, diff: SESSION_DIFF, related: SESSION_RELATED, markers: { sessionId: 's-demo-1', prompts: SESSION_OUTCOME.prompts, summary: SESSION_OUTCOME.promptMarkers } }[part];
  if (/^\/teams\/[^/]+\/devices$/.test(p)) return { devices: [{ deviceId: 'demo-laptop', createdAt: ms(40), revoked: false, lastSeenAt: ms(0, 1), cliVersion: '1.8.2', os: 'Ubuntu 24.04' }, { deviceId: 'demo-studio', createdAt: ms(22), revoked: false, lastSeenAt: ms(0, 3), cliVersion: '1.8.1', os: 'macOS 15.2' }] };
  if (p === '/data/retention') { const days = Number(query.get('days') || 0); return { days: 0, previewDays: days, wouldDelete: days && days < 365 ? 87 : 0, min: 7, max: 3650, warning: '' }; }
  if (p === '/account/alerts') return { webhookUrl: '' };
  if (p.startsWith('/conversations/')) return CONVERSATION;
  if (p.startsWith('/secrets/session/')) return SESSION_SECRETS;
  if (p.startsWith('/code/projects/')) {
    const id = p.slice('/code/projects/'.length);
    return { ...(PROJECTS.find((x) => x.projectId === decodeURIComponent(id)) ?? PROJECTS[0]), map: CODE_MAP };
  }
  if (p.startsWith('/memory/browse/')) return MEMORY_BROWSE;
  if (/^\/teams\/[^/]+\/tokens$/.test(p)) return CONNECT_TOKEN;
  if (p.endsWith('/invite')) return { inviteToken: 'demo-invitation', expiresAt: new Date(ms(-7)).toISOString() };
  if (p === '/team/join') return { team: { id: 'demo', name: 'Demo team' } };
  if (p.startsWith('/teams/')) return { ok: true, team: { team_slug: 'demo', name: 'Demo team' } };
  return undefined;
}

/**
 * Answer every request the client makes. `signedIn: false` gives the empty
 * session body the cloud sign-in screens need.
 *
 * One catch-all, so no request can reach the static server and come back as
 * index.html — a JSON parse of HTML reads as "Unexpected token '<'", which says
 * nothing about which fixture is missing.
 */
export async function installRoutes(ctx, { signedIn = true, log = () => {} } = {}) {
  await ctx.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!signedIn && (path === '/api/auth/get-session' || path === '/api/auth/session')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    const body = bodyFor(path, new URL(route.request().url()).searchParams);
    if (body === undefined) {
      log(`no fixture for ${path}`);
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: `design-audit: no fixture for ${path}` }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}
