// One correct request for each endpoint, method, page and MCP tool of the app, for the check `request-budget`.
//
// A new endpoint needs two things: its name in `routes` of `.desk/config.json`, and here each value that it cannot do
// without. `PATHS` has the path of a route with a parameter or a query, `BODIES` the body of a write, and `ARGS` the
// arguments of an MCP tool. The number `n` of the request lets a write take another record each time.
import { createHash } from 'node:crypto';
import { PROJECT, PROJECT_PATH, SHA, TENANT, inviteToken, pad } from './seed.mjs';
import { subscription } from './services.mjs';

/** The spare record that request `n` of a write uses. The first request has the number 0. */
const spare = (kind) => (n) => `${kind}-${pad(n + 1)}`;
const [helper, guest, session, device, artifact, intent] = ['helper', 'guest', 'spare-session', 'spare-device', 'spare-artifact', 'spare-intent'].map(spare);
/** The first session has 1,000 messages. */
const SESSION = 'session-00001';
const project = encodeURIComponent(PROJECT);
const spareId = (n) => `git:github.com/acme/spare-${n + 1}`;
const spareProject = (n) => encodeURIComponent(spareId(n));
/** A message to the session `child-00002`. The first 100 ids of the spares are free of the first `items`. */
const message = (n) => `m_${(1_000_001 + n).toString(16).padStart(16, '0')}`;
/** The app makes the id of a recommendation from the words that name it (core/code/recommendations.ts). */
const recommendation = (prefix, ...words) => prefix + createHash('sha256').update(words.join('|')).digest('hex').slice(0, 16);
/** The advice to name the kind of a project, and the advice about the secrets in the sessions. */
const codeRec = (n) => recommendation('rec_', spareId(n), 'label', 'classify-project');
const accountRec = recommendation('rec_acct_', 'rule', 'secrets-in-sessions');
const QUERY = 'database migration';
const CHECKOUT = 'cs_test_of_the_check';

const PATHS = {
  'GET /api/auth/*': () => '/api/auth/get-session',
  'GET /demo': () => '/demo?as=visitor',
  'GET /^\\/(%3F!api|health).*/': () => '/app',
  'GET /^\\/install\\/chat-recall-(\\d+\\.\\d+\\.\\d+(%3F:-[0-9A-Za-z.]+)%3F)\\.tgz$/': () => '/install/chat-recall-1.2.3.tgz',

  'GET /api/account/alerts/test/:id': () => '/api/account/alerts/test/alert-test-1',
  'GET /api/activity': () => '/api/activity',
  'GET /api/code/projects/:id': () => `/api/code/projects/${project}`,
  'DELETE /api/code/projects/:id': (n) => `/api/code/projects/${spareProject(n)}`,
  'PATCH /api/code/projects/:id/label': () => `/api/code/projects/${project}/label`,
  'PATCH /api/code/actions/:id': (n) => `/api/code/actions/action-${pad(1)}?n=${n}`,
  'GET /api/code/findings': () => `/api/code/findings?project=${project}`,
  'GET /api/code/hotspots': () => `/api/code/hotspots?project=${project}`,
  'GET /api/code/actions': () => `/api/code/actions?project=${project}`,
  'GET /api/code/summary': () => `/api/code/summary?project=${project}`,
  // All projects: the request that reads the most. The reads for one project have routes of their own.
  'GET /api/code/recommendations': () => '/api/code/recommendations?project=*',
  'GET /api/code/file-sessions': () => `/api/code/file-sessions?project=${project}&file=src/file-1.ts`,
  'POST /api/code/recommendations/:id/apply': (n) => `/api/code/recommendations/${codeRec(n)}/apply`,
  'POST /api/code/recommendations/:id/dismiss': (n) => `/api/code/recommendations/rec-${n}/dismiss`,
  'POST /api/code/recommendations/:id/undismiss': (n) => `/api/code/recommendations/rec-${n}/undismiss`,

  'GET /api/conversations/recent': () => '/api/conversations/recent?limit=50',
  'DELETE /api/conversations/:id': (n) => `/api/conversations/${session(n)}`,
  'PATCH /api/conversations/:id': () => `/api/conversations/${SESSION}`,
  'POST /api/conversations/:id/regenerate-summary': (n) => `/api/conversations/${session(n)}/regenerate-summary`,
  'GET /api/conversations/:id': () => `/api/conversations/${SESSION}?limit=200`,

  'GET /api/diary/read': () => '/api/diary/read?agent=agent-1',
  'GET /api/edits/timeline': () => '/api/edits/timeline?since_hours=168',
  'GET /api/edits/summary': () => '/api/edits/summary?since_hours=168',
  'GET /api/files/redundant': () => '/api/files/redundant?filename=file-1.ts',
  'GET /api/kg/timeline': () => '/api/kg/timeline?entity=Example%20App',
  'GET /api/kv/get': () => '/api/kv/get?scope=notes&key=key-00001',
  'GET /api/kv/list': () => '/api/kv/list?scope=notes',
  'GET /api/ledgers/vault-uploads': () => '/api/ledgers/vault-uploads?as=device',
  'POST /api/ledgers/vault-uploads': () => '/api/ledgers/vault-uploads?as=device',
  'GET /api/ledgers/team-installs': () => '/api/ledgers/team-installs?as=device',
  'POST /api/ledgers/team-installs': () => '/api/ledgers/team-installs?as=device',
  'DELETE /api/ledgers/team-installs': () => '/api/ledgers/team-installs?as=device',
  'GET /api/licence/for-session': () => `/api/licence/for-session?session_id=${CHECKOUT}`,
  'GET /api/live-sessions/:address': () => `/api/live-sessions/${SESSION}`,
  'GET /api/live-sessions/thread/:threadId': () => `/api/live-sessions/thread/m_${'1'.padStart(16, '0')}`,
  'GET /api/memory/browse/:sourceType': () => '/api/memory/browse/history',
  'GET /api/memory/item/:sourceType/:id': () => '/api/memory/item/plan/plan-00001',
  'GET /api/memory/item/:sourceType/:id/content': () => '/api/memory/item/plan/plan-00001/content',
  'PATCH /api/memory/item/:sourceType/:id': () => '/api/memory/item/plan/plan-00001',
  'GET /api/memory/links/:sourceType/:id': () => `/api/memory/links/session/${SESSION}`,
  'GET /api/projects/:id/dossier': () => `/api/projects/${project}/dossier`,
  'POST /api/recommendations/:id/apply': () => `/api/recommendations/${accountRec}/apply`,
  'DELETE /api/secrets/rules/:id': (n) => `/api/secrets/rules/${n + 51}`,
  'GET /api/secrets/session/:id': () => `/api/secrets/session/${SESSION}`,
  'GET /api/status/archives/:id/records': () => `/api/status/archives/${SESSION}/records`,
  'GET /api/subagents/search': () => '/api/subagents/search?query=map',
  'POST /api/sync': () => '/api/sync?as=device',
  'POST /api/sync/raw-upload/keys': () => '/api/sync/raw-upload/keys?as=device',
  'POST /api/sync/raw-upload/start': () => '/api/sync/raw-upload/start?as=device',
  'POST /api/sync/raw-upload/complete': () => '/api/sync/raw-upload/complete?as=device',
  'POST /api/sync/usage': () => '/api/sync/usage?as=device',
  'GET /api/sync-config': () => '/api/sync-config?as=device',
  'POST /api/sync-config/sources': () => '/api/sync-config/sources?as=device',
  'GET /api/sync-intents/pending': () => '/api/sync-intents/pending?as=device',
  'POST /api/sync-intents/:id/ack': (n) => `/api/sync-intents/${intent(n)}/ack?as=device`,
  'GET /api/tasks/:id': () => '/api/tasks/task-card-00001',
  'PATCH /api/tasks/:id': () => '/api/tasks/task-card-00001',
  'POST /api/tasks/:id/comments': () => '/api/tasks/task-card-00001/comments',

  'POST /api/team': (n) => `/api/team?as=${guest(n)}`,
  'POST /api/team/join': (n) => `/api/team/join?as=${guest(n)}`,
  'POST /api/team/:teamId/invite': () => `/api/team/${TENANT}/invite`,
  'GET /api/team/:teamId/list': () => `/api/team/${TENANT}/list`,
  'GET /api/team/:teamId/pull': () => `/api/team/${TENANT}/pull`,
  'POST /api/team/:teamId/publish': () => `/api/team/${TENANT}/publish`,
  'DELETE /api/team/:teamId/artifacts/:artifactId': (n) => `/api/team/${TENANT}/artifacts/${artifact(n)}`,
  'POST /api/teams': (n) => `/api/teams?as=${guest(n)}`,
  'POST /api/teams/:slug/tokens': () => `/api/teams/${TENANT}/tokens`,
  'GET /api/teams/:slug/tokens': () => `/api/teams/${TENANT}/tokens`,
  'DELETE /api/teams/:slug/tokens/:deviceId': (n) => `/api/teams/${TENANT}/tokens/${device(n)}`,
  'POST /api/tenants/:slug/tokens': () => `/api/tenants/${TENANT}/tokens`,
  'GET /api/tenants/:slug/tokens': () => `/api/tenants/${TENANT}/tokens`,
  'DELETE /api/tenants/:slug/tokens/:deviceId': (n) => `/api/tenants/${TENANT}/tokens/${device(n)}`,
  'DELETE /api/tenants/:slug': (n) => `/api/tenants/${helper(n).replace('helper', 'helper-team')}`,
  'PUT /api/tenants/:slug/entitlement': () => `/api/tenants/${TENANT}/entitlement`,
  'DELETE /api/accounts/:email': (n) => `/api/accounts/${guest(n)}@example.com`,
  'DELETE /api/admin/accounts/:email': (n) => `/api/admin/accounts/${guest(n)}@example.com`,
  // The first helper is the demo account, which nobody can delete.
  'DELETE /api/me': (n) => `/api/me?as=${helper(n + 1)}`,
  'DELETE /api/client-events': () => '/api/client-events?kind=sync_failed',
  'GET /api/toolkit/browse/:type': () => '/api/toolkit/browse/skill',
  'GET /api/toolkit/item/:type/:id': () => '/api/toolkit/item/skill/skill-00001',

  'POST /api/contact': () => '/api/contact?as=visitor',
  'POST /api/billing/webhook': () => '/api/billing/webhook?as=visitor',
  'POST /api/telemetry/funnel': () => '/api/telemetry/funnel?as=visitor',
  'GET /api/conversations/:id/raw': () => '/api/conversations/local-session/raw',
};

/** The rows that one batch of the CLI has. */
const BATCH = 20;
const batch = (items, row) => Array.from({ length: Math.min(items, BATCH) }, (_, i) => row(i + 1));

/** A session of 40 messages, as the CLI sends it. */
const conversation = (key, now) => ({
  session_id: key, tool: 'claude', project_path: PROJECT_PATH, project_id: PROJECT, mtime: now, from_offset: 9000,
  envelope: { v: 6, subagents: [], messages: Array.from({ length: 40 }, (_, i) => ({ line: i + 1, role: i % 2 ? 'assistant' : 'user', content: `Message ${i} about the ${QUERY}. ${'A sentence of the answer. '.repeat(20)}`, timestamp: new Date(now).toISOString() })) },
});

const BODIES = {
  'POST /api/account/alerts': (n) => ({ webhookUrl: `https://hooks.example.com/alert-${n}` }),
  'POST /api/account/alerts/test': () => ({}),
  'POST /api/admin/accounts': (n) => ({ email: `new-${n}@example.com`, password: 'a-password-of-the-check', name: 'New' }),
  'POST /api/billing/checkout': () => ({}),
  'POST /api/billing/portal': () => ({}),
  'POST /api/billing/webhook': (n) => ({ id: `evt_${n}`, object: 'event', type: 'customer.subscription.updated', data: { object: subscription(TENANT) } }),
  'POST /api/client-events': (n, items) => ({ events: batch(items, (i) => ({ kind: 'sync_failed', message: `Event ${n} ${i}`, ts: Date.now() })) }),
  'POST /api/code/index': (n, items) => ({
    project: { projectId: `git:github.com/acme/spare-${n + 1}`, rootPath: `/home/user/code/spare-${n + 1}`, fileCount: 10, symbolCount: 20 },
    findings: batch(items, (i) => ({ id: `new-finding-${n}-${i}`, category: 'security', severity: 'high', rule: 'rule-1', file: 'src/a.ts', line: i, title: `Finding ${i}` })),
    hotspots: batch(items, (i) => ({ id: `new-hotspot-${n}-${i}`, file: `src/${i}.ts`, churn: 1, complexity: 2, score: 0.5 })),
    actions: batch(items, (i) => ({ id: `new-action-${n}-${i}`, pri: 3, category: 'security', title: `Action ${i}`, fix: 'Change it', agentPrompt: 'Change it' })),
  }),
  'PATCH /api/code/actions/:id': (n) => ({ status: n % 2 ? 'queued' : 'suggested' }),
  'PATCH /api/code/projects/:id/label': (n) => ({ label: n % 2 ? 'poc' : 'production' }),
  'POST /api/code/recommendations/:id/apply': (n) => ({ project: spareId(n) }),
  'POST /api/code/recommendations/:id/dismiss': () => ({ project: PROJECT, reason: 'The project does not need it' }),
  'POST /api/code/recommendations/:id/undismiss': () => ({ project: PROJECT }),
  'POST /api/code/tasks/status': (_, items) => ({ items: batch(items, (i) => ({ id: `action-${pad(i)}`, status: 'done' })) }),
  'POST /api/code/tasks/write': () => ({ project: PROJECT }),
  // A robot fills the hidden field, so the app stores nothing and sends no mail.
  'POST /api/contact': () => ({ website: 'https://robot.example.com' }),
  'POST /api/contact/feedback': (n) => ({ message: `A message ${n}` }),
  'PATCH /api/conversations/:id': (n) => ({ title: `Renamed ${n}`, userTitle: `Renamed ${n}`, name: `Renamed ${n}` }),
  'POST /api/conversations/:id/regenerate-summary': () => ({}),
  'POST /api/conversations/outcome/badges': (_, items) => ({ ids: Array.from({ length: Math.min(items, 50) }, (_, i) => `session-${pad(i + 1)}`) }),
  'POST /api/csp-report': () => ({ 'csp-report': { 'document-uri': 'https://app.example.com/', 'violated-directive': 'script-src' } }),
  'POST /api/data/delete': (n) => ({ project: `/home/user/code/example-app-${n + 1}`, confirm: true }),
  'POST /api/data/delete-all': () => ({ confirm: 'delete everything' }),
  'POST /api/data/restore': (n, items) => ({ session_ids: batch(items, (i) => `deleted-session-${pad((n * BATCH + i - 1) % items + 1)}`) }),
  'POST /api/data/retention': () => ({ days: 0 }),
  'POST /api/decisions': (n) => ({ area: `store-${n}`, value: 'Postgres', reason: 'One store for all', project: PROJECT }),
  'POST /api/decisions/candidates/resolve': () => ({ value: 'Entity 1', action: 'discard' }),
  'POST /api/decisions/check': () => ({ names: ['Entity 1', 'Entity 2'], project: PROJECT }),
  'POST /api/demo/event': () => ({ event: 'install_copy' }),
  'POST /api/diary/write': (n) => ({ agent_name: 'agent-1', topic: 'work', entry: `An entry ${n}`, session_id: SESSION }),
  'POST /api/kg/add': (n) => ({ subject: 'Example App', predicate: 'uses', object: `New entity ${n}` }),
  'POST /api/kg/invalidate': (n) => ({ subject: 'Example App', predicate: 'uses', object: `Entity ${n + 1}` }),
  'POST /api/kg/query': () => ({ entity: 'Example App' }),
  'POST /api/kv/set': (n) => ({ scope: 'notes', key: `new-${n}`, value: 'A value' }),
  'POST /api/ledgers/team-installs': (n, items) => ({ installs: batch(items, (i) => ({ artifactId: `new-${n}-${i}`, tool: 'claude', artifactType: 'skill', artifactName: `new-${i}`, sha256: 'a'.repeat(64), installedAt: Date.now() })) }),
  'DELETE /api/ledgers/team-installs': (n) => ({ artifactId: artifact(n), tool: 'claude' }),
  'POST /api/ledgers/vault-uploads': (n, items) => ({ uploads: batch(items, (i) => ({ sessionId: `new-${n}-${i}`, tool: 'claude', sourceSha256: 'a'.repeat(64), cipherSha256: 'b'.repeat(64), uploadedAt: Date.now() })) }),
  'POST /api/licence/activate': () => ({ serial: 'CRS-00001', instanceId: 'server-1' }),
  // Stripe names a subscription with no licence for this checkout, so the app sends no mail.
  'POST /api/licence/resend': () => ({ session_id: `${CHECKOUT}_pending` }),
  'POST /api/live-sessions/ack': (n) => ({ sessionId: 'child-00002', ids: [message(n)] }),
  'POST /api/live-sessions/event': (n) => ({ event: n % 2 ? 'UserPromptSubmit' : 'SessionStart', sessionId: SESSION, cwd: PROJECT_PATH, take: true }),
  'POST /api/live-sessions/inbox': () => ({ sessionId: 'child-00002', limit: 1 }),
  'POST /api/live-sessions/messages': (n) => ({ from: SESSION, to: 'child-00003', body: `A message ${n}` }),
  'POST /api/live-sessions/register': (n) => ({ sessionId: `new-session-${n}`, label: `new-${n}`, cwd: PROJECT_PATH }),
  'POST /api/live-sessions/stopped': () => ({ sessionIds: [SESSION, 'child-00002'], open: [SESSION] }),
  'POST /api/live-sessions/wait': () => ({ sessionId: 'child-00003', timeoutSecs: 25 }),
  'PATCH /api/memory/item/:sourceType/:id': (n) => ({ project_path: `/home/user/code/example-app-${n % 2 + 1}` }),
  'POST /api/memory/reclassify': () => ({}),
  'POST /api/memory/reindex': () => ({ sourceTypes: ['plan'] }),
  'POST /api/memory/search': () => ({ query: QUERY, topK: 10 }),
  'POST /api/recommendations/:id/apply': () => ({}),
  'POST /api/search': () => ({ query: QUERY, topK: 10, includeMemory: true }),
  'POST /api/secrets/dismiss': (n) => ({ preview: `preview-${n % 400 + 1}`, status: 'rotated' }),
  'POST /api/secrets/undismiss': (n) => ({ preview: `preview-${501 + n}` }),
  'POST /api/secrets/rescan': () => ({ since_hours: 24, limit: 50 }),
  'POST /api/secrets/rules': (n) => ({ name: `new rule ${n}`, regex: 'abc_[a-z]{20}', severity: 'low' }),
  'POST /api/secrets/rules/test': () => ({ sample: 'a text with abc', regex: 'abc' }),
  'POST /api/secrets/tasks/status': () => ({ project: PROJECT_PATH, items: [{ id: 'sec_000000000000', status: 'done' }] }),
  'POST /api/secrets/tasks/write': () => ({ project: PROJECT_PATH }),
  'POST /api/shares': (n) => ({ project_id: `new-project-${n}` }),
  'DELETE /api/shares': (n) => ({ project_id: `spare-project-${n + 1}` }),
  'POST /api/sync': (n, items) => ({
    conversations: [conversation(`new-session-${n}`, Date.now())],
    items: batch(items, (i) => ({ id: `new-plan-${n}-${i}`, source_type: 'plan', title: `Plan ${i}`, content_preview: 'A plan', mtime: Date.now(), chunks: [{ text: `A plan about the ${QUERY}` }] })),
    findings: [{ session_id: `new-session-${n}`, detector: 'gitleaks', rule: 'rule-1', line: 1, preview: 'preview-1' }],
  }),
  'POST /api/sync-config': () => ({ include: ['*'], exclude: [] }),
  'POST /api/sync-config/sources': () => ({ device: 'device-00001', sources: [{ tool: 'claude', path: '/home/user/.claude', sessions: 10 }] }),
  'POST /api/sync-intents': (n) => ({ kind: 'copy', artifactType: 'skill', name: `skill-${n}`, fromTool: 'claude', toTool: 'codex' }),
  'POST /api/sync-intents/:id/ack': () => ({ status: 'done', result: 'ok' }),
  'POST /api/sync/raw-upload/keys': (n) => ({ archives: Array.from({ length: 25 }, (_, i) => ({ session_id: `new-archive-${n}-${i}`, gz_size: 10_000 })) }),
  'POST /api/sync/raw-upload/start': (n) => ({ session_id: `new-upload-${n}`, tool: 'claude', mtime: Date.now(), size: 20_000, gz_size: 10_000 }),
  'POST /api/sync/raw-upload/complete': (n) => ({ session_id: `upload-session-${pad(n + 1)}`, upload_id: `upload-${pad(n + 1)}`, parts: [{ part_number: 1, etag: 'tag' }] }),
  'POST /api/sync/usage': (n, items) => ({
    version: 1,
    buckets: batch(items, (i) => ({
      hour: Math.floor(Date.now() / 3_600_000 - i % 24) * 3_600_000, accountId: 'account-1', account: 'work', tool: 'claude', session: `new-session-${n}-${i}`, origin: 'person', provider: 'anthropic', model: 'model-1',
      replies: 20, input: 1000, output: 5000, cacheRead: 900_000, cacheWrite: 40_000, reasoning: 0,
    })),
  }),
  'POST /api/tasks': (n) => ({ title: `New task ${n}`, projectId: PROJECT }),
  'PATCH /api/tasks/:id': (n) => (n % 2 ? { status: 'done', linkedSessionId: SESSION, doneEvidence: { commits: [SHA] } } : { status: 'in_progress', linkedSessionId: SESSION }),
  'POST /api/tasks/:id/comments': (n) => ({ body: `A comment ${n}` }),
  'PUT /api/tasks/policy': () => ({ enabled: true, maxPri: 1 }),
  'POST /api/tasks/policy/run': () => ({}),
  'POST /api/team': (n) => ({ name: `New team ${n}` }),
  'POST /api/team/join': (n) => ({ inviteToken: inviteToken(n + 1) }),
  'POST /api/team/:teamId/invite': () => ({ emailHint: 'new-person@example.com' }),
  'POST /api/team/:teamId/publish': (n) => ({ type: 'skill', tool: 'claude', name: `new-skill-${n}`, bodyB64: Buffer.from('A skill').toString('base64') }),
  'POST /api/teams': (n) => ({ name: `New team ${n}` }),
  'POST /api/teams/:slug/tokens': (n) => ({ device_id: `new-device-${n}` }),
  'POST /api/teams/security-config': () => ({ verifySecrets: false, collectTelemetry: true }),
  'POST /api/telemetry/funnel': () => ({ install_id: 'a'.repeat(32), step: 'cli_init_started', fields: { os: 'linux', version: '1.2.3' } }),
  'POST /api/tenants': (n) => ({ slug: `new-tenant-${n}`, display_name: 'New' }),
  'POST /api/tenants/:slug/tokens': (n) => ({ device_id: `new-device-${n}` }),
  'PUT /api/tenants/:slug/entitlement': () => ({ plan: 'enterprise', status: 'active', seats: 1000 }),
  'POST /api/vault/salt': () => ({ saltHex: 'ab'.repeat(32), keyId: 'cd'.repeat(8) }),
  'POST /install/report': () => ({ step: 'cli_login_probe', node: 'v24.0.0', os: 'linux' }),
  'POST /mcp': (n) => ({ jsonrpc: '2.0', id: n, method: 'tools/list', params: {} }),

  // The server of one person.
  'POST /api/toolkit/promote': (n) => ({ type: 'skill', sourceId: `spare-skill-${n + 1}`, toTool: 'codex' }),
  'POST /api/toolkit/sync-all': () => ({ types: ['skill'], dryRun: true }),
  'DELETE /api/me': () => ({ confirm: 'delete my account' }),
  'DELETE /api/toolkit/item': (n) => ({ type: 'skill', name: `spare-skill-${n + 1}`, tool: 'claude' }),
  'PUT /api/projects': () => ({ config: { projects: [] } }),
  'PUT /api/settings': () => ({ embedding: { provider: 'none' } }),
  'POST /api/settings/test': () => ({ kind: 'embedding', config: { provider: 'none' } }),
};

/** The arguments of each MCP tool that has some. */
const ARGS = {
  recall_code_actions: () => ({ project: PROJECT }),
  recall_code_findings: () => ({ project: PROJECT }),
  recall_commits: () => ({ session_id: SESSION }),
  recall_context: () => ({ topic: QUERY, query: QUERY }),
  recall_decision_record: (n) => ({ subject: `store-${n}`, decision: 'Postgres', reason: 'One store for all' }),
  recall_diary_read: () => ({ agent_name: 'agent-1' }),
  recall_diary_write: (n) => ({ agent_name: 'agent-1', entry: `An entry ${n}` }),
  recall_diff: () => ({ session_id: SESSION }),
  recall_exclude_path: (n) => ({ path: `/home/user/code/example-app-${n + 1}`, confirm: true }),
  recall_forget: (n) => ({ session_id: session(n), confirm: true }),
  recall_get: () => ({ key: 'key-00001', scope: 'notes' }),
  recall_inbox: () => ({ session: 'child-00002' }),
  recall_kg_add: (n) => ({ subject: 'Example App', predicate: 'uses', object: `New entity ${n}` }),
  recall_kg_invalidate: (n) => ({ subject: 'Example App', predicate: 'uses', object: `Entity ${n + 1}` }),
  recall_kg_query: () => ({ entity: 'Example App' }),
  recall_kg_timeline: () => ({ entity: 'Example App' }),
  recall_markers: () => ({ session_id: SESSION }),
  recall_memory_item: () => ({ source_type: 'plan', id: 'plan-00001' }),
  recall_memory_search: () => ({ query: QUERY }),
  recall_message_send: (n) => ({ to: 'child-00003', from: SESSION, body: `A message ${n}` }),
  recall_project_context: () => ({ project_path: PROJECT_PATH }),
  recall_project_label: (n) => ({ project: PROJECT, label: n % 2 ? 'poc' : 'production' }),
  recall_recommendation_apply: (n) => ({ id: codeRec(n), project: spareId(n) }),
  recall_recommendation_dismiss: (n) => ({ id: `rec-${n}`, project: PROJECT, reason: 'The project does not need it' }),
  recall_recommendations: () => ({ project: PROJECT }),
  recall_redundant_files: () => ({ filename: 'file-1.ts' }),
  recall_regenerate_summary: (n) => ({ session_id: session(n) }),
  recall_rename_session: (n) => ({ session_id: SESSION, name: `Renamed ${n}` }),
  recall_search: () => ({ query: QUERY }),
  recall_security_dismiss: (n) => ({ preview: `preview-${n % 400 + 1}`, status: 'rotated' }),
  recall_security_session: () => ({ session_id: SESSION }),
  recall_session_register: (n) => ({ session: `new-session-${n}`, name: `new-${n}` }),
  recall_session_spawn: () => ({ from: SESSION, prompt: 'Check the map' }),
  recall_set: (n) => ({ key: `new-${n}`, value: 'A value', scope: 'notes' }),
  recall_show: () => ({ session_id: SESSION }),
  recall_smart_resume: () => ({ query: QUERY, project: PROJECT_PATH }),
  recall_subagent_search: () => ({ query: 'map' }),
  recall_task_comment: (n) => ({ task_id: 'task-card-00001', body: `A comment ${n}` }),
  recall_task_create: (n) => ({ title: `New task ${n}`, project: PROJECT }),
  recall_task_update: () => ({ id: 'task-card-00001', status: 'in_progress', linked_session_id: SESSION, session_id: SESSION }),
  recall_user_prompts: () => ({ session_id: SESSION }),
};

const key = (route) => `${route.method} ${route.path}`;
export const pathOf = (route) => PATHS[key(route)]?.(route.n ?? 0) ?? route.path.replace(':id', SESSION);
export const bodyOf = (route, items) => BODIES[key(route)]?.(route.n ?? 0, items);
export const argsOf = (route) => ARGS[route.path]?.(route.n ?? 0) ?? {};
