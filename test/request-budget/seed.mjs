// The records of the check `request-budget`. The names are invented.
//
// `items` is 1 or 10,000. The owner has `items` sessions with their messages, chunks, outcomes and findings, and `items`
// records of each other kind that grows with use. A session, a project and a team have a size that a person can reach:
// the first session has 1,000 messages, 100 projects share the sessions, and the team has 50 members.
// `SPARES` more records of some kinds are there for the requests that delete or change one record for each request.
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { deviceToken, sessionToken } from './caller.mjs';

/** One write gets at most 84 requests, and each one can take a spare record of its own. */
export const SPARES = 120;
const DAY = 86_400_000;
/** The time between two sessions: a team with 50 sessions a day. */
const STEP = Math.round(DAY / 50);
const MESSAGES = 1000;
const PROJECTS = 100;

export const TENANT = 'acme';
export const OWNER = 'user-00001';
export const OWNER_EMAIL = 'person-00001@example.com';
export const PROJECT = 'git:github.com/acme/example-app-1';
export const PROJECT_PATH = '/home/user/code/example-app-1';
export const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
export const pad = (n) => String(n).padStart(5, '0');
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
/** The tokens of invitations to the team. */
export const inviteToken = (n) => `inv_${pad(n)}`;

/** The transcript of a session as the CLI sends it: 20 records with an id. */
const ARCHIVE = gzipSync(JSON.stringify({ v: 1, files: [{ name: 'main.jsonl', text: Array.from({ length: 20 }, (_, i) => JSON.stringify({ uuid: `record-${i}`, type: 'user', message: { role: 'user', content: `Message ${i}` } })).join('\n') }] })).toString('hex');

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const json = (value) => quote(JSON.stringify(value));
/** The id of row `g` of a kind. */
const id = (kind, g = 'g') => `'${kind}-' || to_char(${g}, 'FM00000')`;
/** The code map of a project with 500 files. The collector keeps up to 4,000 imports between files, so a map is about 400 KB. */
const codeMap = () => {
  const file = (i) => `packages/package-${i % 25}/src/services/module-${i % 500}.ts`;
  const files = Array.from({ length: 500 }, (_, i) => file(i));
  const pkgFiles = {};
  for (const f of files) (pkgFiles[f.split('/').slice(0, 2).join('/')] ??= []).push(f);
  return {
    nodes: Object.keys(pkgFiles).map((name) => ({ file: name, symbols: 200, lines: 6000 })),
    edges: Array.from({ length: 100 }, (_, i) => ({ from: `packages/package-${i % 25}`, to: `packages/package-${(i * 7 + 1) % 25}` })),
    buckets: { god_modules: files.slice(0, 15), stable_cores: files.slice(15, 30), unstable_drivers: files.slice(30, 45), islands: files.slice(45, 60), cycles: Array.from({ length: 25 }, (_, i) => [file(i), file(i + 1), file(i)]) },
    pkgFiles,
    fileEdges: Array.from({ length: 4000 }, (_, i) => ({ from: file(i), to: file(i * 13 + (i >> 5) + 1) })),
    fileMeta: Object.fromEntries(files.map((f, i) => [f, { symbols: i % 40, lang: 'typescript' }])),
    langSymbols: { typescript: 5000 },
  };
};
const pick = (values, g = 'g') => `(ARRAY[${values.map(quote).join(', ')}])[1 + (${g}) % ${values.length}]`;

const VERBS = ['change', 'check', 'move', 'test', 'review', 'split', 'rename', 'measure', 'remove', 'restore', 'compare'];
const THINGS = ['database', 'login page', 'invoice', 'queue', 'report', 'calendar', 'parser', 'map', 'upload', 'mail', 'search box', 'menu', 'price list'];
const PLACES = ['migration', 'settings', 'archive', 'release', 'draft', 'pipeline', 'dashboard', 'worker', 'export', 'form', 'cache', 'gateway', 'catalog', 'schedule', 'profile', 'journal', 'template'];
/** A sentence whose words change with the row, so a search finds a part of the rows. */
const sentence = (g = 'g') => `'Please ' || ${pick(VERBS, g)} || ' the ' || ${pick(THINGS, g)} || ' of the ' || ${pick(PLACES, g)} || ' number ' || (${g})`;

export async function seed(sql, items, { now = Date.now(), home = '/home/user' } = {}) {
  const n = Number(items);
  const some = (most) => Math.min(n, most);
  /** Insert `count` rows; `g` is the number of the row. */
  const put = (table, columns, count, from = 1) => sql.query(`INSERT INTO ${table} (${Object.keys(columns).join(', ')}) SELECT ${Object.values(columns).join(', ')} FROM generate_series(${from}, ${from + count - 1}) g`);
  const at = (step = STEP, g = 'g') => `${now} - (${g}) * ${step}::bigint`;
  const tenant = { tenant: quote(TENANT) };
  const author = { author_sub: quote(OWNER), author_device: `'device-00001'` };
  const by = { author_sub: quote(OWNER) };
  const projectId = (g = 'g') => `'git:github.com/acme/example-app-' || (1 + (${g} - 1) % ${PROJECTS})`;
  const projectPath = (g = 'g') => `'/home/user/code/example-app-' || (1 + (${g} - 1) % ${PROJECTS})`;

  // The people. Person 1 is the owner. A helper owns a team of one person, and one request uses one helper.
  const person = async (kind, mail, count) => {
    await put('"user"', { id: id(kind), name: `'Person ' || g`, email: `'${mail}-' || to_char(g, 'FM00000') || '@example.com'`, '"emailVerified"': 'TRUE', '"createdAt"': 'now()', '"updatedAt"': 'now()' }, count);
    await put('"session"', { id: `'session-of-' || ${id(kind)}`, token: `'${sessionToken('')}' || ${id(kind)}`, '"userId"': id(kind), '"expiresAt"': `now() + interval '7 days'`, '"createdAt"': 'now()', '"updatedAt"': 'now()' }, count);
  };
  await person('user', 'person', n + 1);
  await person('helper', 'helper', SPARES);
  // A new person has no team yet.
  await person('guest', 'guest', SPARES);
  await put('tenants', { ...tenant, created_at: now, display_name: `'Acme'` }, 1);
  await put('teams', { slug: quote(TENANT), name: `'Acme'`, owner_sub: quote(OWNER), created_at: now }, 1);
  await put('memberships', { user_sub: quote(OWNER), team_slug: quote(TENANT), role: `'owner'`, email: quote(OWNER_EMAIL), created_at: now }, 1);
  if (n > 1) await put('memberships', { user_sub: id('user'), team_slug: quote(TENANT), role: `'member'`, email: `'person-' || to_char(g, 'FM00000') || '@example.com'`, created_at: now }, some(50) - 1, 2);
  await put('entitlements', { ...tenant, plan: `'enterprise'`, status: `'active'`, stripe_customer_id: `'cus_1'`, stripe_subscription_id: `'sub_1'`, seats: '1000', updated_at: now }, 1);
  await put('tenants', { tenant: id('helper-team'), created_at: now, display_name: `'Team ' || g` }, SPARES);
  await put('teams', { slug: id('helper-team'), name: `'Team ' || g`, owner_sub: id('helper'), created_at: now }, SPARES);
  await put('entitlements', { tenant: id('helper-team'), plan: `'solo'`, status: `'active'`, updated_at: now }, SPARES);
  await put('memberships', { user_sub: id('helper'), team_slug: id('helper-team'), role: `'owner'`, email: `'helper-' || to_char(g, 'FM00000') || '@example.com'`, created_at: now }, SPARES);
  await put('invites', { token_hash: `encode(sha256(convert_to('inv_' || to_char(g, 'FM00000'), 'UTF8')), 'hex')`, team_slug: quote(TENANT), created_by: quote(OWNER), expires_at: now + 7 * DAY }, n + SPARES);
  // The devices of the team, and the devices that a request removes.
  const device = (kind, hash) => ({ ...tenant, device_id: id(kind), token_hash: hash, user_sub: quote(OWNER), created_at: now, last_seen_at: at(60_000), cli_version: `'1.2.3'`, os: `'linux'` });
  await put('agent_tokens', device('device', `CASE WHEN g = 1 THEN '${sha256(deviceToken(1))}' ELSE 'hash-' || g END`), some(50));
  await put('agent_tokens', device('spare-device', `'spare-' || g`), SPARES);
  await put('tenant_settings', { ...tenant, key: `'auto_tasks'`, value: json({ enabled: true, maxPri: 1 }), updated_at: now }, 1);
  await put('tenant_settings', { ...tenant, key: `'alert_webhook_url'`, value: `'https://hooks.example.com/alert'`, updated_at: now }, 1);
  await put('tenant_settings', { ...tenant, key: `'alert_webhook_test'`, value: `'{"id":"alert-test-1","state":"done","ok":true,"status":204}'`, updated_at: now }, 1);
  await put('sync_usage', { ...tenant, month: `to_char(now() - g * interval '1 month', 'YYYY-MM')`, bytes: '1000000' }, some(24));

  // The sessions. Each one has a prompt, an answer that edits a file, and a decision.
  const session = (key, time) => ({ ...tenant, id: key, source_type: `'session'`, title: sentence(), project_path: projectPath(), project_id: projectId(), content_preview: sentence(), mtime: time, indexed_at: time, extra_json: `'{"tool":"' || ${pick(['claude', 'claude', 'codex', 'opencode'])} || '","synced":true,"syncedDeviceId":"device-00001","turnCount":2,"metadataVersion":99}'`, ...author });
  const iso = (time) => `to_char(to_timestamp((${time}) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const file = (g = 'g') => `${projectPath(g)} || '/src/file-' || (${g}) % 500 || '.ts'`;
  const message = (g, line, time) => `'{"line":' || (${line}) || ',"role":"user","content":"' || ${sentence(g)} || '","timestamp":"' || ${iso(time)} || '"},{"line":' || (${line} + 1) || ',"role":"assistant","content":"We decided to use one table because it is fast. ' || ${sentence(g)} || '","timestamp":"' || ${iso(time)} || '","toolCalls":[{"name":"Edit","input":"{\\"file_path\\":\\"' || ${file(g)} || '\\",\\"old_string\\":\\"a\\",\\"new_string\\":\\"b\\"}","result":"ok"}]}'`;
  const subagents = `'[{"id":"a1","kind":"explore","messages":[{"role":"user","content":"Look for the map"}]}]'`;
  const envelope = (messages) => `'{"v":6,"messages":[' || ${messages} || '],"subagents":' || ${subagents} || ',"o":500}'`;
  const sessions = async (kind, count, time) => {
    const key = id(kind);
    const both = { ...tenant, session_id: key, mtime: time };
    await put('memory_metadata', session(key, time), count);
    await put('session_metadata', { ...both, first_prompt: sentence(), summary: `'A summary: ' || ${sentence()}`, summary_source: `'generated'`, indexed_at: time, tool_title: `'Title ' || g`, ...author }, count);
    const pairs = some(MESSAGES / 2);
    const all = `(SELECT string_agg(${message('m', '2 * m - 1', `${now} - (${pairs} - m) * 1000::bigint`)}, ',' ORDER BY m) FROM generate_series(1, ${pairs}) m)`;
    const first = kind === 'session' ? 'g = 1' : 'FALSE';
    await put('content_cache', { ...tenant, id: key, source_type: `'session'`, content_json: envelope(`CASE WHEN ${first} THEN ${all} ELSE ${message('g', '1', time)} END`), mtime: time, msg_count: `CASE WHEN ${first} THEN ${2 * pairs} ELSE 2 END` }, count);
    const chunk = (k, type, text) => ({ ...tenant, chunk_id: `${key} || ':${k}'`, item_id: key, source_type: `'session'`, title: `${sentence()} || ' · example'`, text, chunk_type: type, project_path: projectPath(), project_id: projectId(), mtime: time, ...author });
    await put('memory_chunks', chunk('sync:0', `'first_prompt'`, sentence()), count);
    await put('memory_chunks', chunk('sync:1', `'assistant:decision:imp' || (1 + g % 4)`, `'We decided to use one table because it is fast. ' || ${sentence()}`), count);
    await put('memory_chunks', chunk('subagent:a1', `'subagent:explore'`, `'Look for the map. ' || ${sentence('g + 5')}`), count);
    const diff = `'{"sessionId":"' || ${key} || '","found":true,"projectPath":"' || ${projectPath()} || '","files":[{"file":"' || ${file()} || '","events":[],"initialContent":null,"initialKnown":false,"finalContent":null,"diff":"@@ -1 +1 @@\\n-a\\n+b","linesAdded":1,"linesRemoved":1,"reverted":false,"succeededEvents":1,"failedEvents":0}],"totalLinesAdded":1,"totalLinesRemoved":1}'`;
    const commits = `{"sessionId":"' || ${key} || '","startMs":' || (${time}) || ',"endMs":' || (${time}) || ',"repos":[{"repo":"' || ${projectPath()} || '","repoName":"example-app","commits":[{"repo":"' || ${projectPath()} || '","repoName":"example-app","sha":"${SHA}","shortSha":"${SHA.slice(0, 7)}","authorIso":"2026-01-01T00:00:00Z","authorName":"Person","subject":"A change","body":"","files":["src/a.ts"],"linesAdded":1,"linesRemoved":1,"matchedSessionFiles":["src/a.ts"]}]}],"totalCommits":1}`;
    const counts = '{"frustration":0,"correction":0,"praise":0,"interrupt":0,"question":0,"total":1}';
    const markers = `'{"sessionId":"' || ${key} || '","prompts":[{"line":1,"ts":' || (${time}) || ',"text":"' || ${sentence()} || '","markers":[],"intensity":0}],"summary":${counts}}'`;
    const outcome = `'{"sessionId":"' || ${key} || '","found":true,"status":"shipped","reason":"1 commit","startMs":' || (${time}) || ',"endMs":' || (${time}) || ',"decisions":[],"blockers":[],"claimReaction":{},"prompts":[],"promptMarkers":${counts},"commits":${commits},"fileCount":1,"filesChanged":["' || ${file()} || '"],"totalLinesAdded":1,"totalLinesRemoved":1}'`;
    for (const [kindOf, payload] of [['diff', diff], ['commits', `'${commits}'`], ['markers', markers], ['outcome', outcome]]) await put('compute_cache', { ...both, kind: quote(kindOf), payload_json: payload, computed_at: time }, count);
    await put('session_outcome_cache', { ...tenant, session_id: key, tool: `'claude'`, status: pick(['shipped', 'edited', 'explored', 'abandoned', 'interrupted']), reason: `'1 commit'`, file_mtime: time, file_size: '1000', file_count: '1', lines_added: '1', lines_removed: '1', commits: '1', is_full: '1', classified_at: time, ...by }, count);
    await put('raw_sessions', { ...both, tool: `'claude'`, size: '1000', gz: `'\\x${ARCHIVE}'::bytea`, captured_at: time, project_id: projectId(), project_path: projectPath() }, count);
    await put('secret_findings', { ...tenant, session_id: key, detector: `'gitleaks'`, rule: `'rule-' || g % 20`, line: '3', preview: `'preview-' || g % 1000`, scanned_at: time, verified: `CASE WHEN g % 10 = 0 THEN 1 END`, ...author }, count);
    await put('memory_links', { ...tenant, source_type: `'session'`, source_id: key, target_type: `'plan'`, target_id: id('plan', `1 + (g - 1) % ${some(1000)}`), link_type: `'created'`, created_at: time }, count);
  };
  await sessions('session', n, at());
  // The tokens of 200 sessions a day, on the devices, accounts and models that one person uses. A row is one device and
  // one day, in the form of packages/server/src/data/token-usage.ts.
  const usage = new Map();
  for (let g = 1; g <= n; g++) {
    const hour = Math.floor((now - (g * DAY) / 200) / 3_600_000);
    const day = Math.floor(hour / 24);
    const key = `${1 + (g % 3)} ${day}`;
    if (!usage.has(key)) usage.set(key, { names: [], rows: [] });
    const { names, rows } = usage.get(key);
    const ref = (name) => { const i = names.indexOf(name); return i < 0 ? names.push(name) - 1 : i; };
    rows.push([hour - day * 24, ref(`account-${g % 5}`), ref(`work ${g % 5}`), ref(['claude', 'claude', 'codex', 'opencode'][g % 4]), ref(`session-${pad(g)}`), ref(['person', 'subagent', 'script', ''][g % 4]), ref('anthropic'), ref(`model-${g % 8}`), 20, 1000, 5000, 900_000 + g, 40_000, 0, 1]);
  }
  // Each row has the project of its sessions, and each session has a link to its row. The rows stand in the order of their
  // days, as a device writes them.
  const found = await sql.query("SELECT id, coalesce(nullif(project_id, ''), project_path, '') AS project FROM memory_metadata WHERE tenant = $1 AND source_type = 'session'", [TENANT]);
  const projectOf = new Map(found.rows.map((s) => [s.id, s.project]));
  const days = [...usage].map(([key, packed]) => ({
    device: `device-${pad(key.split(' ')[0])}`, day: Number(key.split(' ')[1]) * DAY, buckets: JSON.stringify(packed),
    projects: Object.fromEntries(packed.names.filter((name) => name.startsWith('session-')).map((name) => [name, projectOf.get(name) ?? ''])),
  }));
  await sql.query('INSERT INTO token_usage (tenant, author_sub, device_id, day, buckets, projects) SELECT $1, $2, x.device, x.day, x.buckets, x.projects FROM jsonb_to_recordset($3::jsonb) AS x(device text, day bigint, buckets text, projects jsonb) ORDER BY x.day', [TENANT, OWNER, JSON.stringify(days)]);
  await sql.query(`INSERT INTO token_usage_sessions (tenant, author_sub, device_id, day, session_id)
    SELECT u.tenant, u.author_sub, u.device_id, u.day, p.id FROM token_usage u, jsonb_object_keys(u.projects) AS p(id) WHERE u.tenant = $1`, [TENANT]);
  // The sessions that a request deletes, and the ones of the past that a request brings back.
  await sessions('spare-session', SPARES, `${now - 400 * DAY} - g * 1000::bigint`);
  await put('session_tombstones', { ...tenant, session_id: id('deleted-session'), deleted_at: at() }, n);
  await put('summary_errors', { ...tenant, session_id: id('session'), error: `'The model gave no answer'`, first_failed_at: now, last_failed_at: now }, some(100));

  // The items of the memory and of the toolkit.
  const item = (type, extra, time = at()) => ({ ...tenant, id: id(type), source_type: quote(type), title: `'${type} ' || g || ': ' || ${sentence()}`, project_path: projectPath(), project_id: projectId(), content_preview: sentence(), mtime: time, indexed_at: time, extra_json: extra, ...author });
  const kinds = { plan: some(1000), task: some(1000), claude_md: some(PROJECTS), paste: some(1000), history: n, skill: some(500), mcp: some(100), command: some(200), agent: some(100), hook: some(100), plugin: some(50) };
  for (const [type, count] of Object.entries(kinds)) {
    await put('memory_metadata', item(type, `'{"tool":"' || ${pick(['claude', 'codex', 'opencode'])} || '","synced":true,"name":"${type}-' || g || '","sha256":"${'0'.repeat(63)}' || g % 7 || '","sessionId":"session-00001"}'`), count);
    await put('memory_chunks', { ...tenant, chunk_id: `${id(type)} || ':sync:0'`, item_id: id(type), source_type: quote(type), title: `'${type} ' || g`, text: sentence(), chunk_type: quote(type), project_path: projectPath(), project_id: projectId(), mtime: at(), ...author }, count);
    if (['skill', 'mcp', 'command', 'agent', 'plugin'].includes(type)) await put('toolkit_presence', { ...tenant, source_type: quote(type), id: id(type), device: `'device-00001'`, seen_at: now }, count);
  }
  const time = at(3_600_000);
  await put('memory_metadata', { ...item('diary', `'{"agent":"agent-' || g % 10 || '","topic":"work","content":"' || ${sentence()} || '","timestamp":"' || ${iso(time)} || '","sessionId":"session-00001"}'`, time), title: `'[agent-' || g % 10 || '] work: ' || ${sentence()}` }, n);
  await put('memory_chunks', { ...tenant, chunk_id: `${id('diary')} || ':0'`, item_id: id('diary'), source_type: `'diary'`, title: `'[agent-' || g % 10 || '] work'`, text: sentence(), chunk_type: `'diary'`, mtime: time, ...author }, n);
  await put('diary_entries', { ...tenant, id: id('diary'), agent: `'agent-' || g % 10`, topic: `'work'`, content: sentence(), ts: iso(time), session_id: `'session-00001'`, ...by }, n);

  // The knowledge: facts about one entity, and the decisions of the projects with their reasons.
  await put('kg_entities', { ...tenant, id: id('entity'), name: `'Entity ' || g`, type: `'concept'` }, n);
  await put('kg_entities', { ...tenant, id: `'example_app'`, name: `'Example App'`, type: `'project'` }, 1);
  const fact = { ...tenant, valid_from: `'2026-01-01'`, source_session: id('session'), extracted_at: iso(at()), ...by };
  await put('kg_triples', { ...fact, id: id('fact'), subject: `'example_app'`, predicate: `'uses'`, object: id('entity'), origin: `'extracted'` }, n);
  const area = `'git_github_com_acme_example-app-' || (1 + (g - 1) % ${PROJECTS}) || '_area' || g`;
  const decisions = some(1000);
  await put('kg_entities', { ...tenant, id: area, name: `${projectId()} || ':area' || g` }, decisions);
  await put('kg_triples', { ...fact, id: id('decided'), subject: area, predicate: `'decided'`, object: id('entity', `1 + (g - 1) % ${n}`), origin: `'asserted'` }, decisions);
  await put('kg_triples', { ...fact, id: id('because'), subject: area, predicate: `'because'`, object: id('entity', `1 + g % ${n}`), origin: `'asserted'` }, decisions);
  await put('kg_triples', { ...fact, id: id('chose'), subject: `'example_app'`, predicate: `'chose'`, object: id('entity', `1 + (g - 1) % ${n}`), origin: `'extracted'` }, decisions);
  // The server keeps the measured size of a team. Only the first request of a new team measures it.
  await put('kv_store', { ...tenant, scope: `'meter'`, key: `'stored_bytes'`, value: quote(JSON.stringify({ bytes: 20_000_000, at: now })), updated_at: now }, 1);
  await put('kv_store', { ...tenant, scope: `'notes'`, key: id('key'), value: json({ text: 'A value' }), updated_at: at() }, n);

  // The code of the projects. The first project has `items` findings, hotspots and actions.
  await put('code_projects', { ...tenant, project_id: projectId(), root_path: projectPath(), file_count: '500', symbol_count: '5000', langs_json: json({ typescript: 500 }), health_json: json({ score: 80, grade: 'B' }), map_json: json(codeMap()), last_indexed_at: now, created_at: now, updated_at: now, ...by }, some(PROJECTS));
  await put('code_projects', { ...tenant, project_id: `'git:github.com/acme/spare-' || g`, root_path: `'/home/user/code/spare-' || g`, last_indexed_at: now - 300 * DAY, created_at: now, updated_at: now, ...by }, SPARES);
  // A person sees the code of a project when a session of the project is theirs.
  await put('memory_metadata', { ...session(id('code-session'), `${now - 390 * DAY} - g * 1000::bigint`), project_id: `'git:github.com/acme/spare-' || g`, project_path: `'/home/user/code/spare-' || g` }, SPARES);
  const code = { ...tenant, project_id: quote(PROJECT), ...by };
  await put('code_findings', { ...code, id: id('finding'), category: pick(['security', 'quality', 'tests']), severity: pick(['critical', 'high', 'medium', 'low']), file: `'src/file-' || g % 500 || '.ts'`, line: 'g % 300', rule: `'rule-' || g % 30`, title: `'Finding ' || g`, first_seen_at: now, last_seen_at: now }, n);
  await put('code_hotspots', { ...code, id: id('hotspot'), file: `'src/file-' || g || '.ts'`, churn: 'g % 90', complexity: 'g % 70', score: '(g % 100) / 100.0', lines: '300', last_seen_at: now }, n);
  // Every other project has 500 findings and 30 hotspots with their texts. The collector keeps at most 40 clones, 40
  // duplications, 120 dead symbols and 150 unwraps of a project.
  const place = '((g - 1) / 99)';
  const others = { ...tenant, project_id: projectId('1 + g % 99 + 1'), ...by };
  const text = `repeat(md5(g::text) || ' ', 24)`;
  await put('code_findings', { ...others, id: id('other-finding'), category: `CASE WHEN ${place} < 60 THEN 'security' WHEN ${place} < 100 THEN 'duplication' WHEN ${place} < 140 THEN 'clone' WHEN ${place} < 260 THEN 'dead_code' WHEN ${place} < 410 THEN 'unwrap' ELSE 'literal' END`, severity: `CASE WHEN ${place} < 5 THEN 'critical' ELSE ${pick(['high', 'medium', 'low'], place)} END`, file: `'src/file-' || g || '.ts'`, line: 'g % 300', rule: `'rule-' || g % 30`, title: `'Finding ' || g`, why: `'Why ' || ${text}`, agent_prompt: `'Repair ' || ${text}`, first_seen_at: now, last_seen_at: now }, n > 1 ? 99 * 500 : 0);
  await put('code_hotspots', { ...others, id: id('other-hotspot'), file: `'src/file-' || g || '.ts'`, churn: 'g % 90', complexity: 'g % 70', score: '(g % 100) / 100.0', lines: '300', last_seen_at: now }, n > 1 ? 99 * 30 : 0);
  await put('code_actions', { ...code, id: id('action'), pri: '1 + g % 5', category: `'security'`, title: `'Action ' || g`, fix: `'Change it'`, created_at: now, updated_at: now }, n);

  // The tasks of the team. The first one has `items` comments.
  await put('team_tasks', { ...tenant, id: id('task-card'), project_id: projectId(), title: sentence(), description: `'A task'`, status: pick(['done', 'done', 'closed', 'done', 'todo', 'done', 'in_progress', 'closed', 'done', 'done']), created_by: quote(OWNER), linked_session_id: `'session-00001'`, linked_finding_id: `CASE WHEN g % 5 = 0 THEN ${id('action')} END`, created_at: at(), updated_at: at() }, n);
  await put('team_task_comments', { ...tenant, id: id('comment'), task_id: `'task-card-00001'`, author_sub: quote(OWNER), body: sentence(), created_at: at(60_000) }, n);
  await put('team_project_shares', { team_slug: quote(TENANT), owner_sub: quote(OWNER), project_id: projectId(), shared_at: now }, some(PROJECTS));
  await put('team_project_shares', { team_slug: quote(TENANT), owner_sub: quote(OWNER), project_id: `'spare-project-' || g`, shared_at: now }, SPARES);
  const artifact = (key, name) => ({ team_slug: quote(TENANT), id: key, type: `'skill'`, tool: `'claude'`, name, author_sub: quote(OWNER), sha256: quote(sha256('body')), body_b64: quote(Buffer.from('A skill. '.repeat(100)).toString('base64')), bytes: '900', updated_at: at() });
  await put('team_artifacts', artifact(id('artifact'), `'skill-' || g`), some(1000));
  await put('team_artifacts', artifact(id('spare-artifact'), `'spare-' || g`), SPARES);

  // The live sessions: 20 run, and the other ones ended. The messages of the first one, and its open questions.
  const live = (key, state) => ({ ...tenant, session_id: key, owner_sub: quote(OWNER), label: `'worker-' || ${key}`, cwd: projectPath(), doing: `'Work on it'`, state, last_event: `'Stop'`, last_seen: at(1000), started_at: at(), updated_at: at(1000), project: projectId() });
  await put('live_sessions', live(id('session'), `CASE WHEN g <= 20 THEN 'idle' ELSE 'ended' END`), n);
  // One ended session with a stored conversation is there for each size of the data.
  await put('live_sessions', live(id('spare-session'), `'ended'`), 1);
  await put('live_sessions', { ...live(id('child'), `'idle'`), parent_session: `'session-00001'` }, 5);
  const note = { ...tenant, owner_sub: quote(OWNER), from_session: `'child-00001'`, to_session: `'session-00001'`, body: sentence(), created_at: at() };
  await put('session_messages', { ...note, id: `'m_' || lpad(to_hex(g), 16, '0')`, kind: pick(['fyi', 'fyi', 'ask']), thread_id: `'m_' || lpad(to_hex(1 + (g - 1) / 10 * 10), 16, '0')`, delivered_at: now, answered_at: now }, n);
  await put('session_messages', { ...note, id: `'m_' || lpad(to_hex(1000000 + g), 16, '0')`, kind: `'ask'`, to_session: `'child-00002'`, thread_id: `'m_' || lpad(to_hex(1000000 + g), 16, '0')` }, SPARES);

  // The security of the team, the journals of the devices, and the work that waits for a device.
  await put('secret_rules', { ...tenant, name: `'rule ' || g`, regex: `'token_[a-z]{20}_' || g`, severity: `'high'`, created_at: now, updated_at: now }, some(50));
  await put('secret_rules', { ...tenant, name: `'spare ' || g`, regex: `'spare_[a-z]{20}_' || g`, severity: `'low'`, enabled: '0', created_at: now, updated_at: now }, SPARES);
  await put('secret_dismissals', { ...tenant, preview: `'preview-' || (500 + g)`, status: `'rotated'`, dismissed_at: now, dismissed_by: quote(OWNER) }, some(400));
  await put('alerted_secrets', { ...tenant, preview: `'preview-' || g % 1000`, alerted_at: now }, some(1000));
  await put('client_events', { ...tenant, ts: at(60_000), kind: pick(['sync_failed', 'scan_failed', 'index_failed']), tool: `'claude'`, cli_version: `'1.2.3'`, os: `'linux'`, device_id: `'device-00001'`, message: `'A step failed'` }, n);
  await put('wal_log', { ...tenant, ts: at(60_000), operation: pick(['kg_add', 'task_update', 'forget']), payload: `'{"id": "one"}'::jsonb` }, n);
  await put('vault_uploads', { ...tenant, device_id: `'device-00001'`, session_id: id('session'), tool: `'claude'`, source_sha256: quote(sha256('a')), cipher_sha256: quote(sha256('b')), uploaded_at: at() }, n);
  const install = (kind, name, count) => put('team_installs', { ...tenant, device_id: `'device-00001'`, artifact_id: id(kind), tool: `'claude'`, artifact_type: `'skill'`, artifact_name: `'${name}-' || g`, sha256: quote(sha256('body')), installed_at: now }, count);
  await install('artifact', 'skill', some(1000));
  await install('spare-artifact', 'spare', SPARES);
  const intent = { ...tenant, kind: `'install'`, artifact_type: `'skill'`, name: `'skill-' || g`, to_tool: `'codex'`, created_at: at(), updated_at: at(), created_by: quote(OWNER) };
  await put('sync_intents', { ...intent, id: id('intent'), status: `'done'` }, n);
  await put('sync_intents', { ...intent, id: id('spare-intent'), status: `'pending'` }, SPARES);

  // An upload of an archive that waits for its last call.
  await put('kv_store', { ...tenant, scope: `'raw_upload'`, key: id('upload'), value: `'{"sessionId":"upload-session-' || to_char(g, 'FM00000') || '","objectKey":"raw/acme/upload-' || g || '.gz","tool":"claude","mtime":${now},"size":20000,"gzSize":10000,"parts":1,"projectId":"","projectPath":""}'`, updated_at: now }, SPARES);

  // The licences of the servers of customers. Stripe knows the subscription of the first one.
  await put('licences', { serial: `'CRS-' || to_char(g, 'FM00000')`, email: quote(OWNER_EMAIL), holder: `'Acme'`, features: `'team'`, seats: '5', stripe_subscription_id: `'sub_licence_' || g`, created_at: now, updated_at: now }, n);
  // The server of one person has one tenant with no accounts.
  await put('tenants', { tenant: `'default'`, created_at: now }, 1);
  await put('memory_metadata', { ...session(id('session'), at()), tenant: `'default'`, author_sub: 'NULL' }, n);
  const skill = (g) => `'spare-skill-' || ${g}`;
  await put('memory_metadata', { ...item('skill', `'{"tool":"claude","skillName":"spare-skill-' || g || '"}'`), tenant: `'default'`, id: skill('g'), title: skill('g'), file_path: `${quote(home)} || '/.claude/skills/spare-skill-' || g || '/SKILL.md'`, author_sub: 'NULL' }, SPARES);
  await put('feedback', { ...tenant, created_at: at(), source: `'cli'`, message: `'It works'` }, n);
}

/** Update the statistics and the visibility map, so a query plan and its blocks are the ones of a database that is in use. */
export const settle = (sql, tables = '') => sql.query(`VACUUM ANALYZE ${tables}`);

/**
 * Keep a copy of the records, and return the call that brings the tables back to it. A write of the app changes a few
 * rows: the call removes each row that is newer than the copy, and inserts the rows of the copy that are missing.
 */
export async function snapshot(sql) {
  const tables = (await sql.query(`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((t) => t.name);
  // PostgreSQL computes a generated column, and an INSERT cannot name it.
  const columns = new Map((await sql.query(`SELECT table_name AS name, string_agg(quote_ident(column_name), ', ') AS list FROM information_schema.columns WHERE table_schema = 'public' AND is_generated = 'NEVER' GROUP BY 1`)).rows.map((t) => [t.name, t.list]));
  await sql.query(`CREATE SCHEMA seed; ${tables.map((t) => `CREATE UNLOGGED TABLE seed."${t}" AS SELECT ${columns.get(t)} FROM public."${t}";`).join('\n')}`);
  const mark = async () => (await sql.query('SELECT txid_current() AS id')).rows[0].id;
  const state = tables.map((t) => `SELECT '${t}' AS name, (SELECT count(*) FROM public."${t}") AS now, (SELECT count(*) FROM seed."${t}") AS before, EXISTS (SELECT 1 FROM public."${t}" WHERE xmin::text::bigint > $1) AS written`).join(' UNION ALL ');
  let last = await mark();
  return async () => {
    const changed = (await sql.query(state, [last])).rows.filter((t) => t.written || t.now !== t.before).map((t) => t.name);
    if (changed.length > 0) {
      await sql.query('BEGIN');
      // The rows go table by table, so no foreign key and no trigger runs.
      await sql.query('SET LOCAL session_replication_role = replica');
      for (const t of changed) await sql.query(`DELETE FROM public."${t}" WHERE xmin::text::bigint > ${last}; INSERT INTO public."${t}" (${columns.get(t)}) SELECT ${columns.get(t)} FROM seed."${t}" ON CONFLICT DO NOTHING`);
      await sql.query('COMMIT');
      await settle(sql, changed.map((t) => `"${t}"`).join(', '));
    }
    last = await mark();
  };
}
