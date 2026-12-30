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

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const at = (days, hours = 0) => new Date(NOW - days * DAY - hours * 3_600_000).toISOString();
const ms = (days, hours = 0) => NOW - days * DAY - hours * 3_600_000;

export const CAPS = {
  edition: 'selfhost',
  serverMode: 'server',
  authProvider: 'none',
  features: {
    account: true, teams: true, settings: true, security: true,
    code: true, tasks: true, toolkit: true, insights: true,
  },
};

export const ME = {
  user: { sub: 'u-demo', email: 'demo@example.com', name: 'demo' },
  teams: [{ team_slug: 'demo', name: 'Demo team', role: 'owner' }],
  isOperator: true,
};

export const PLANS = {
  plans: [
    { id: 'solo', name: 'Solo', seats: 1, priceMonthly: 0, features: ['Local index', 'One machine'] },
    { id: 'team', name: 'Team', seats: 5, priceMonthly: 12, features: ['Shared memory', 'Teams', 'SSO'] },
    { id: 'enterprise', name: 'Enterprise', seats: 25, priceMonthly: 29, features: ['Audit log', 'Priority support'] },
  ],
  current: null,
};

export const BILLING = {
  billingEnabled: true, entitled: true, onTrial: false, trialDaysLeft: 0,
  hasSubscription: true, plan: 'team', gate: null, tenantFeatures: ['team'],
};

/** Home's patterns panel: hot files, repeated topics, redundancy alerts. */
export const PATTERNS = {
  hotFiles: [
    { file: 'src/server/routes/sessions.ts', count: 9, projects: ['example-app'], lastTouch: ms(0, 5) },
    { file: 'src/client/components/Dashboard.tsx', count: 7, projects: ['example-app'], lastTouch: ms(1, 2) },
    { file: 'docs/self-hosting.md', count: 4, projects: ['example-docs'], lastTouch: ms(3, 1) },
  ],
  filesByProjectRecent: {
    'example-app': [{ file: 'src/server/routes/sessions.ts', count: 9, lastTouch: ms(0, 5) }],
    'example-api': [{ file: 'src/http/handler.go', count: 3, lastTouch: ms(2, 3) }],
  },
  redundancyPairs: [
    { a: 's-demo-1', b: 's-demo-2', similarity: 0.72, topic: 'Postgres pooler timeouts' },
  ],
  topics: [
    { topic: 'postgres pooler', sessions: 4, lastSeen: ms(0, 6) },
    { topic: 'vite chunk size', sessions: 3, lastSeen: ms(2, 1) },
  ],
  meta: { sessionsAnalyzed: 6, generatedAt: new Date().toISOString() },
};

/** `/api/client-events/` — what the collectors reported. */
export const CLIENT_EVENTS = {
  events: [
    { id: 4, tool: 'claude', kind: 'sync', at: ms(0, 4), sessions: 3, detail: 'indexed 3 sessions from example-app' },
    { id: 3, tool: 'codex', kind: 'sync', at: ms(1, 1), sessions: 1, detail: 'indexed 1 session from example-api' },
    { id: 2, tool: 'claude', kind: 'scan', at: ms(2, 2), sessions: 6, detail: 'scanned 6 sessions for secrets' },
    { id: 1, tool: 'pi', kind: 'sync', at: ms(3, 1), sessions: 2, detail: 'indexed 2 sessions from example-docs' },
  ],
  total: 4,
};

/** `/api/memory/browse/<sourceType>` — the notes behind the memory tab. */
export const MEMORY_BROWSE = {
  items: [
    { id: 'm-1', source_type: 'notes', title: 'Pooler failover ran on postgresql-2', body: 'The primary moved during the July window; resolve the primary pod on every write.', project: 'example-app', at: ms(0, 3) },
    { id: 'm-2', source_type: 'notes', title: 'Chunk size warning is cosmetic', body: 'The Vite warning about chunks over 500 kB does not block the build.', project: 'example-app', at: ms(1, 4) },
  ],
  total: 2,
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
  enabled: true,
  upload: { raw: false, findings: true, sessionMeta: true, dismissals: true, customRules: true },
  excludeTools: ['example-tool'],
  excludeProjects: ['/home/user/scratch'],
  excludePreviewPatterns: ['EXAMPLE_TOKEN_[A-Z0-9]+'],
};

export const SYNC_SOURCES = {
  sources: [
    { path: '/home/user/.claude/projects', tool: 'claude', sessions: 198, newestMtime: ms(0, 1), isPrimary: true, decision: 'approved', via: 'default' },
    { path: '/home/user/.codex/sessions', tool: 'codex', sessions: 41, newestMtime: ms(0, 5), isPrimary: true, decision: 'approved', via: 'default' },
    { path: '/home/user/.local/share/opencode', tool: 'opencode', sessions: 29, newestMtime: ms(1, 2), isPrimary: false, decision: 'pending', via: 'walk' },
    { path: '/home/user/.cursor', tool: 'cursor', sessions: 0, newestMtime: ms(9), isPrimary: false, decision: 'declined', via: 'walk' },
  ],
  excludeSources: ['/home/user/scratch'],
  approveSources: [],
};

export const RECOMMENDATIONS = {
  recommendations: [
    { id: 'r1', pri: 'high', title: 'Delete the unused retry helper', why: 'Two copies of the same loop sit in the sync client.', action: 'Remove the copy in the walker.' },
    { id: 'r2', pri: 'med', title: 'Summarise the longest sessions', why: 'Four sessions hold 60% of the index.', action: 'Run a summary pass on them.' },
    { id: 'r3', pri: 'low', title: 'Archive the docs repository', why: 'No session touched it in 90 days.', action: 'Untrack it in the collector.' },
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

const PROJECTS = [
  {
    projectId: 'example-app', rootPath: '/home/user/code/example-app', label: 'example-app',
    fileCount: 412, symbolCount: 3_180, langs: { ts: 320, tsx: 74, css: 18 },
    health: 'ok', map: 'ready', lastIndexedAt: ms(0, 2), collectorVersion: '1.9.0',
  },
  {
    projectId: 'example-api', rootPath: '/home/user/code/example-api', label: 'example-api',
    fileCount: 176, symbolCount: 1_240, langs: { go: 160, sql: 16 },
    health: 'stale', map: 'ready', lastIndexedAt: ms(4, 6), collectorVersion: '1.9.0',
  },
  {
    projectId: 'example-docs', rootPath: '/home/user/code/example-docs', label: 'example-docs',
    fileCount: 64, symbolCount: 210, langs: { md: 64 },
    health: 'ok', map: 'ready', lastIndexedAt: ms(9, 3), collectorVersion: '1.9.0',
  },
];

export const CODE_PROJECTS = { projects: PROJECTS };

export const CODE_SUMMARY = {
  total: 9,
  bySeverity: { high: 2, med: 4, low: 3 },
  byCategory: { complexity: 3, duplication: 2, 'dead-code': 2, naming: 2 },
};

export const CODE_FINDINGS = {
  findings: [
    { id: 'f1', projectId: 'example-app', category: 'complexity', severity: 'high', file: 'src/sync/walker.ts', line: 214, rule: 'max-branches', title: 'The walker has 14 branches', snippet: 'if (depth > MAX) { … }', why: 'Each branch needs a test of its own.', agentPrompt: 'Split the walker on source type.', status: 'open' },
    { id: 'f2', projectId: 'example-app', category: 'duplication', severity: 'high', file: 'src/sync/client.ts', line: 88, rule: 'duplicate-block', title: 'The retry loop appears twice', snippet: 'for (let i = 0; i < 3; i++) { … }', why: 'A fix in one copy misses the other.', agentPrompt: 'Keep one retry helper.', status: 'open' },
    { id: 'f3', projectId: 'example-api', category: 'dead-code', severity: 'med', file: 'internal/store/legacy.go', line: 12, rule: 'unreferenced-export', title: 'Nothing calls LegacyOpen', snippet: 'func LegacyOpen(path string) (*DB, error) {', why: 'Dead code hides the live path.', agentPrompt: 'Delete LegacyOpen.', status: 'open' },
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
    userTitle: 'Dashboard panels', toolTitle: 'Replace the card',
  },
  {
    sessionId: 's-demo-2', projectPath: '/home/user/code/example-app', projectId: 'example-app',
    created: at(1, 6), modified: at(1, 3), filePath: '/home/user/.claude/projects/example-app/s-demo-2.jsonl',
    firstPrompt: 'The walker is too slow on a large home folder', tool: 'claude',
    summary: 'Made the walker skip node_modules and sort by mtime.',
  },
  {
    sessionId: 's-demo-3', projectPath: '/home/user/code/example-api', projectId: 'example-api',
    created: at(1, 9), modified: at(1, 8), filePath: '/home/user/.codex/sessions/s-demo-3.jsonl',
    firstPrompt: 'Add a batch write for sync payloads', tool: 'codex',
    summary: 'Batched the sync writes; the run time fell from 40s to 9s.',
  },
  {
    sessionId: 's-demo-4', projectPath: '/home/user/code/example-api', projectId: 'example-api',
    created: at(2, 7), modified: at(2, 5), filePath: '/home/user/.codex/sessions/s-demo-4.jsonl',
    firstPrompt: 'Drop the legacy opener', tool: 'codex',
    summary: 'Deleted the legacy opener and its test.',
    summaryError: { error: 'the summary model returned an empty string', attemptCount: 2, lastFailedAt: ms(2, 4) },
  },
  {
    sessionId: 's-demo-5', projectPath: '/home/user/code/example-docs', projectId: 'example-docs',
    created: at(3, 5), modified: at(3, 1), filePath: '/home/user/.local/share/opencode/s-demo-5.jsonl',
    firstPrompt: 'Write the sync page of the docs', tool: 'opencode',
    summary: 'Wrote the sync page and linked it from the index.',
  },
  {
    sessionId: 's-demo-6', projectPath: '/home/user/code/example-app', projectId: 'example-app',
    created: at(4, 8), modified: at(4, 2), filePath: '/home/user/.claude/projects/example-app/s-demo-6.jsonl',
    firstPrompt: 'The secret scanner flags my test fixtures', tool: 'claude',
    summary: 'Added an exclusion pattern for the fixture folder.',
  },
];

export const RECENT = {
  sessions: SESSIONS,
  count: SESSIONS.length,
  total: SESSIONS.length,
  offset: 0,
  limit: 20,
  hasMore: false,
  window_days: 7,
  locked_older: 0,
};

export const CONVERSATION = {
  messages: [
    { kind: 'user', role: 'user', text: 'Replace the card on the dashboard with the new panel.', ts: at(0, 4), uuid: 'm1' },
    { kind: 'assistant', role: 'assistant', text: 'I will swap `Card` for `Plate` in `Dashboard.tsx` and keep every `data-testid`.', ts: at(0, 3.9), uuid: 'm2', model: 'demo-model' },
    { kind: 'tool', role: 'tool', text: 'Edit src/components/Dashboard.tsx', ts: at(0, 3.8), uuid: 'm3', toolName: 'Edit' },
    { kind: 'assistant', role: 'assistant', text: 'The panel is a `Plate` now. The three tests that name the card still pass.', ts: at(0, 3.7), uuid: 'm4', model: 'demo-model' },
  ],
  subagents: [],
  total: 4,
  offset: 0,
  hasMore: false,
};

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
    { detector: 'aws', rule: 'aws-access-key-id', occurrences: 3, distinctSecrets: 2, sessions: 2, sampleSessions: ['s-demo-1', 's-demo-3'], samplePreviews: ['AKIA…7Q2X', 'AKIA…8L0M'] },
    { detector: 'generic', rule: 'assignment', occurrences: 5, distinctSecrets: 4, sessions: 3, sampleSessions: ['s-demo-2', 's-demo-4', 's-demo-6'], samplePreviews: ['API_KEY=…9f2c', 'TOKEN=…4b81'] },
  ],
};

export const DISTINCT_SECRETS = {
  secrets: [
    {
      preview: 'AKIA…7Q2X', rules: [{ detector: 'aws', rule: 'aws-access-key-id' }], detectors: ['aws'],
      sessions: [{ sessionId: 's-demo-1', project: 'example-app', lines: 2 }], sessionCount: 1,
      occurrences: 2, verified: true, firstSeen: ms(6), lastSeen: ms(0, 4),
    },
    {
      preview: 'API_KEY=…9f2c', rules: [{ detector: 'generic', rule: 'assignment' }], detectors: ['generic'],
      sessions: [{ sessionId: 's-demo-2', project: 'example-app', lines: 1 }, { sessionId: 's-demo-4', project: 'example-api', lines: 1 }],
      sessionCount: 2, occurrences: 3, firstSeen: ms(12), lastSeen: ms(1, 3),
    },
    {
      preview: 'TOKEN=…4b81', rules: [{ detector: 'generic', rule: 'assignment' }], detectors: ['generic'],
      sessions: [{ sessionId: 's-demo-6', project: 'example-app', lines: 1 }], sessionCount: 1,
      occurrences: 1, firstSeen: ms(4, 2), lastSeen: ms(4, 2),
    },
  ],
  dismissedCount: 1,
};

export const FLAGGED = {
  sessions: [
    { sessionId: 's-demo-1', project: 'example-app', title: 'Dashboard panels', mtime: ms(0, 2), detectors: { aws: 2 }, total: 2, agreement: 2 },
    { sessionId: 's-demo-2', project: 'example-app', title: 'Walker speed', mtime: ms(1, 3), detectors: { generic: 2 }, total: 2, agreement: 1 },
    { sessionId: 's-demo-4', project: 'example-api', title: 'Legacy opener', mtime: ms(2, 5), detectors: { generic: 1 }, total: 1, agreement: 1 },
    { sessionId: 's-demo-6', project: 'example-app', title: 'Fixture exclusions', mtime: ms(4, 2), detectors: { generic: 1 }, total: 1, agreement: 1 },
  ],
  count: 4,
};

export const ACTIVITY = {
  tenant: 'demo',
  members: [
    { sub: 'u-demo', email: 'demo@example.com', role: 'owner' },
    { sub: 'u-second', email: 'second@example.com', role: 'member' },
  ],
  activity: [
    { member: 'demo@example.com', project: 'example-app', sessions: 12, files: 34, linesAdded: 980, linesRemoved: 210, commits: 6, lastActive: ms(0, 2) },
    { member: 'demo@example.com', project: 'example-api', sessions: 7, files: 19, linesAdded: 540, linesRemoved: 130, commits: 3, lastActive: ms(1, 5) },
    { member: 'second@example.com', project: 'example-docs', sessions: 4, files: 8, linesAdded: 260, linesRemoved: 40, commits: 2, lastActive: ms(2, 1) },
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
      warnings: ['last sync stopped halfway: 3 sessions refused by the server'],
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
  nodes: PROJECTS.map((p) => ({
    id: p.projectId, name: p.label, count: p.fileCount, totalCount: p.fileCount,
    children: [], source: 'git-remote', lastMtime: p.lastIndexedAt,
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

export const CONNECT_TOKEN = { token: 'cr_demo_000000000000000000000000', id: 'tok-demo' };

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

/** `/api/usage`: 30 days that end today, because the page asks for the days up to now. */
function usage() {
  const part = (share) => {
    const t = { replies: 41_200, input: 38_400_000, output: 21_700_000, cacheRead: 5_910_000_000, cacheWrite: 214_000_000, reasoning: 0, costUsd: 4_830, unpricedTokens: 0 };
    return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k === 'costUsd' ? v * share : Math.round(v * share)]));
  };
  const group = (id, name, share, tool) => ({ id, name, ...(tool ? { tool } : {}), ...part(share) });
  const today = new Date().setHours(0, 0, 0, 0);
  const days = [5, 7, 6, 2, 1, 8, 9, 7, 6, 8, 2, 0, 9, 11, 12, 8, 7, 3, 2, 10, 12, 14, 9, 8, 4, 3, 11, 13, 10, 6];
  const sum = days.reduce((a, b) => a + b, 0);
  return {
    by: 'day', from: today - 29 * DAY, to: Date.now(), timeZone: 'UTC',
    totals: { ...part(1), unpricedTokens: 61_000_000 },
    periods: days.map((n, i) => ({ at: today - (29 - i) * DAY, ...part(n / sum) })).filter((p) => p.replies > 0),
    breakdown: {
      account: [group('claude:a1', 'claude', 0.52, 'claude'), group('claude:a2', 'claude-work', 0.27, 'claude'), group('codex:b1', 'codex', 0.12, 'codex'), group('opencode:', 'opencode', 0.06, 'opencode'), group('claude:', '', 0.03, 'claude')],
      model: [group('claude-opus-4-8', 'claude-opus-4-8', 0.61), group('claude-sonnet-4-6', 'claude-sonnet-4-6', 0.2), group('gpt-5.3-codex', 'gpt-5.3-codex', 0.12), { ...group('example-model', 'example-model', 0.01), costUsd: 0, unpricedTokens: 61_000_000 }],
      tool: [group('claude', 'claude', 0.82), group('codex', 'codex', 0.12), group('opencode', 'opencode', 0.06)],
      device: [group('desktop', 'desktop', 0.7), group('laptop', 'laptop', 0.3)],
      origin: [group('subagent', 'subagent', 0.45), group('script', 'script', 0.36), group('person', 'person', 0.19)],
    },
    sessions: [
      { session: 's1', title: 'Move the billing worker to the new queue', project: 'git:github.com/acme/example-app', synced: true, tool: 'claude', account: 'claude', origin: 'subagent', ...part(0.41) },
      { session: 's2', title: 'Check the open pull requests', project: 'git:github.com/acme/example-docs', synced: true, tool: 'claude', account: 'claude', origin: 'script', ...part(0.08) },
      { session: 's1', title: 'Move the billing worker to the new queue', project: 'git:github.com/acme/example-app', synced: true, tool: 'claude', account: 'claude', origin: 'person', ...part(0.05) },
      { session: 's3', title: '', project: '', synced: false, tool: 'codex', account: 'codex', origin: '', ...part(0.01) },
    ],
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
  '/recommendations': RECOMMENDATIONS,
  '/conversations/outcome-summary': OUTCOMES,
  '/conversations/recent': RECENT,
  '/memory/status': MEMORY_STATUS,
  '/kg/stats': KG_STATS,
  '/code/projects': CODE_PROJECTS,
  '/code/summary': CODE_SUMMARY,
  '/code/findings': CODE_FINDINGS,
  '/code/hotspots': CODE_HOTSPOTS,
  '/code/actions': CODE_ACTIONS,
  '/secrets/summary': SECRETS_SUMMARY,
  '/secrets/by-rule': SECRETS_BY_RULE,
  '/secrets/distinct': DISTINCT_SECRETS,
  '/secrets/sessions': FLAGGED,
  '/activity': ACTIVITY,
  '/shares': SHARES,
  '/health/fleet': FLEET,
  '/teams/security-config': { verifySecrets: true, telemetry: true },
  '/projects/tree': PROJECT_TREE,
  '/admin/metrics': ADMIN,
  '/projects': PROJECTS_RESPONSE,
  '/analytics/patterns': PATTERNS,
  '/code/recommendations': { recommendations: [] },
  '/client-events': CLIENT_EVENTS,
};

/**
 * The body for one request path, or `undefined` when this file has no fixture.
 * Query strings are ignored.
 */
export function bodyFor(pathname) {
  const p = pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  if (p in EXACT) return EXACT[p];
  if (p === '/usage') return usage();
  if (p === '/auth/get-session' || p === '/auth/session') return { user: { id: 'u-demo', email: 'demo@example.com', twoFactorEnabled: false } };
  if (p.startsWith('/auth/device')) return { ok: true, user_code: 'WDJB-MJHT' };
  if (p.startsWith('/licence/')) return LICENCE;
  if (p.startsWith('/conversations/')) return CONVERSATION;
  if (p.startsWith('/secrets/session/')) return SESSION_SECRETS;
  if (p.startsWith('/code/projects/')) {
    const id = p.slice('/code/projects/'.length);
    return PROJECTS.find((x) => x.projectId === id) ?? PROJECTS[0];
  }
  if (p.startsWith('/memory/browse/')) return MEMORY_BROWSE;
  if (/^\/teams\/[^/]+\/tokens$/.test(p)) return CONNECT_TOKEN;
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
    const body = bodyFor(path);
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
