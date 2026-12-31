// The memory test of the ingest: a chat that is larger than the heap goes through the real path, and the peak of the
// memory stays under one fixed number for each size.
//
//   node scripts/ingest-memory-test.mjs --heap 128 --sizes 50,500 [--limit 400] [--tools <folder>] [--built]
//
//   --heap    the heap of the collector and of the server, in MB (`--max-old-space-size`)
//   --sizes   the sizes of the chat, in MB of JSONL
//   --limit   the peak of the resident memory that each process stays under, in MB. It is one number for all the sizes.
//   --tools   a folder that test/postgres-tools.mjs made. Without it, the test installs PostgreSQL itself.
//   --built   the `dist` folders of the engine, the server and the CLI are there. Without it, the test compiles them.
//
// For each size, a new collector process and a new server process start with this heap:
//
//   1. The collector redacts the chat, writes its archive, and uploads the parts (packages/cli/src/raw-archive-parts.ts).
//   2. The server takes the upload through the routes of `packages/server/src/routes/sync.ts`.
//   3. The server parses and repairs the chat with `selfHealTenant`: the view, the search chunks, the diff, the prompt
//      row, and the lines of the archive that an old redactor broke.
//   4. The server scans the chat for secrets with `rescanTenant`, with a rule that the collector does not have.
//   5. The test reads the view and the rows, and compares them with the numbers of the chat that it wrote.
//   6. A small archive goes to the object storage by key (packages/server/src/services/raw-key.ts), and two requests name
//      the key at the same time.
//
// PostgreSQL is the package @embedded-postgres/linux-x64 (test/request-budget/tools), and the object storage is a server
// of this file that keeps each object on the disk.
//
// Exit 0: each size is inside the limit, and its data is complete. Exit 1: a size is not. Exit 2: the test did not run.
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, copyFileSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MB = 1024 * 1024;
const TENANT = 'memory_test';
const SESSION = '44444444-5555-6666-7777-888888888888';
const MTIME = Date.UTC(2026, 0, 1);
const BY_KEY = '44444444-5555-6666-7777-999999999999';
/** A key in the form of a rule that only the server has. It is no real key. */
const RULE = { name: 'example-key', regex: 'exk_[a-z0-9]{20}' };
const PLANTED = `exk_${'a1b2c3d4e5'.repeat(2)}`;
/** The text of the last message, so a view that ends too early fails. */
const LAST = 'this is the last answer of the chat';
const dist = (path) => import(pathToFileURL(join(ROOT, 'packages', path)).href);

const role = process.env.INGEST_MEMORY_ROLE;
if (role) {
  const calls = role === 'collector' ? await collector() : await server();
  process.on('message', async ({ call, args }) => {
    try {
      const value = await calls[call](args);
      process.send({ value, peak: process.resourceUsage().maxRSS / 1024 });
    } catch (error) {
      process.send({ error: error.stack ?? String(error) });
    }
  });
  process.send({ value: 'ready' });
} else {
  await main();
}

// ── The two processes that the test measures ───────────────────────

async function collector() {
  const { writeArchiveFile, uploadArchiveFile } = await dist('cli/dist/raw-archive-parts.js');
  const { redactSecrets } = await dist('engine/dist/core/secret-redactor.js');
  return {
    upload: async ({ path, url, token }) => {
      const file = await writeArchiveFile(
        { kind: 'disk', files: [{ name: `${SESSION}.jsonl`, path }] }, { tool: 'claude', mtime: MTIME }, (text) => redactSecrets(text, { force: true }));
      return { ...file, result: await uploadArchiveFile(url, token, { sessionId: SESSION, tool: 'claude', mtime: MTIME, projectId: 'git:github.com/owner/repo', projectPath: '/home/user/code/example', file }) };
    },
  };
}

async function server() {
  const { default: express } = await import('express');
  await dist('server/dist/data/register.js');
  const { job, withMigration } = await dist('server/dist/data/rules.js');
  const { ensurePgSchema } = await dist('engine/dist/core/store/pg-pool.js');
  const { createStore, createControlPlane, runWithTenant, TRANSCRIPT_VERSION } = await dist('server/dist/imports.js');
  const { default: syncRouter } = await dist('server/dist/routes/sync.js');
  const { selfHealTenant, healSessionFromArchive } = await dist('server/dist/services/self-heal.js');
  const { rescanTenant } = await dist('server/dist/services/secret-rescan.js');
  const { envelopeMessages } = await dist('engine/dist/transcript/envelope-stream.js');
  const { installServerRulePack } = await dist('engine/dist/core/secret-redactor.js');
  const inStore = (name, work) => job(name, () => runWithTenant(TENANT, async () => {
    const store = await createStore();
    try { return await work(store); } finally { await store.close(); }
  }));
  return {
    listen: async () => {
      await withMigration(() => ensurePgSchema(process.env.DATABASE_URL));
      const app = express();
      app.use(express.json({ limit: '32mb' }));
      app.use('/api/sync', syncRouter);
      const http = app.listen(0, '127.0.0.1');
      await once(http, 'listening');
      const token = await job('token', async () => {
        const plane = await createControlPlane();
        try { return await plane.mintAgentToken(TENANT, 'laptop', 'author'); } finally { await plane.close(); }
      });
      return { url: `http://127.0.0.1:${http.address().port}`, token, version: TRANSCRIPT_VERSION };
    },
    repair: () => inStore('self-heal', (store) => selfHealTenant(store, { changedOnly: true })),
    scan: () => {
      installServerRulePack({ version: 'v1', rules: [RULE] });
      return inStore('secret-rescan', (store) => rescanTenant(store, TENANT, { changedOnly: true }));
    },
    // Each number of the view, one message at a time.
    view: () => inStore('view', async (store) => {
      const seen = { messages: 0, results: 0, ordered: true, last: '' };
      let line = 0;
      for await (const body of store.sessionBodyPieces(SESSION)) {
        for await (const message of envelopeMessages(body)) {
          seen.messages++;
          seen.results += (message.toolCalls ?? []).filter((c) => c.result !== undefined).length;
          if (message.line <= line) seen.ordered = false;
          line = message.line;
          seen.last = message.content.slice(0, 200);
        }
      }
      return seen;
    }),
    again: () => inStore('self-heal', (store) => healSessionFromArchive(store, SESSION, { dryRun: true })),
  };
}

// ── The chat ───────────────────────────────────────────────────────

/** Write a chat of about `bytes` bytes, and give the numbers that its view must have. */
async function writeChat(path, bytes) {
  // 4,000 words, so gzip makes the archive about 4 times smaller, as it does for a real chat.
  const words = randomBytes(12 * 1024).toString('hex').match(/.{6}/g).map((w, i) => w.slice(0, 2 + (i % 5)));
  let at = 0;
  const text = (length) => Array.from({ length: Math.ceil(length / 4.7) }, () => {
    const word = words[(at * 7919 + (at >> 5) * 31) % words.length];
    return `${word}${++at % 13 ? ' ' : '\n'}`;
  }).join('');
  // Text of the same few outputs: a random one for each line takes longer to write than the test takes to run.
  const outputs = [400, 3000, 12_000, 40_000, 100_000].map(text);
  const want = { messages: 0, results: 0, broken: 0 };
  const file = createWriteStream(path);
  let size = 0;
  const line = async (value) => {
    const s = `${typeof value === 'string' ? value : JSON.stringify(value)}\n`;
    size += s.length;
    if (!file.write(s)) await once(file, 'drain');
  };
  for (let turn = 0; size < bytes; turn++) {
    const timestamp = new Date(MTIME + turn * 1000).toISOString();
    const user = (content) => line({ type: 'user', timestamp, uuid: `u${turn}`, message: { role: 'user', content } });
    const assistant = (content) => line({ type: 'assistant', timestamp, uuid: `a${turn}`, message: { role: 'assistant', content: [content] } });
    await user(`question ${turn}: ${turn === 3 ? `the key is ${PLANTED}. ` : ''}${text(120)}`);
    await assistant({ type: 'text', text: `answer ${turn}: ${text(600)}` });
    await assistant({ type: 'tool_use', id: `t${turn}`, ...(turn % 4
      ? { name: 'Bash', input: { command: `make part-${turn}` } }
      : { name: 'Edit', input: { file_path: `/home/user/code/example/src/file-${turn % 200}.ts`, old_string: `const a = ${turn};`, new_string: `const b = ${turn};\n${text(300)}` } }) });
    await user([{ type: 'tool_result', tool_use_id: `t${turn}`, content: `${turn} ${outputs[turn % outputs.length]}` }]);
    want.messages += 3;
    want.results++;
    if (turn % 50 === 7) {
      // An old redactor cut the end of a string: the quote after the tag has no escape.
      await line(String.raw`{"type":"user","timestamp":"${timestamp}","message":{"role":"user","content":"why does curl -H \"Authorization: Bearer [REDACTED:auth-header]" fail"}}`);
      want.messages++;
      want.broken++;
    }
  }
  await line({ type: 'assistant', timestamp: new Date(MTIME + 9e8).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: LAST }] } });
  want.messages++;
  file.end();
  await once(file, 'finish');
  return want;
}

// ── The object storage ─────────────────────────────────────────────

/** The calls of S3 that the app makes. Each object is a file, so the storage uses no memory of the app or of the test. */
async function startStorage(dir) {
  const fileOf = (name) => join(dir, createHash('sha256').update(name).digest('hex'));
  // After the last byte of an answer, Node closes a connection that is quiet for 5 s. On a busy machine the app reads the end
  // of an archive later than that, and its download failed with "other side closed" (run 96043). 0 keeps the connection.
  const http = createServer({ keepAliveTimeout: 0 }, async (req, res) => {
    try {
      const url = new URL(req.url, 'http://storage');
      const upload = url.searchParams.get('uploadId');
      const part = url.searchParams.get('partNumber');
      const object = fileOf(url.pathname);
      const xml = (body) => res.writeHead(200, { 'content-type': 'application/xml' }).end(body);
      if (req.method === 'POST' && url.searchParams.has('uploads')) return xml(`<R><UploadId>${randomBytes(8).toString('hex')}</UploadId></R>`);
      if (req.method === 'PUT') {
        const path = part ? fileOf(`${upload}/${part}`) : object;
        const hash = createHash('md5');
        await pipeline(req, async function* (body) { for await (const b of body) { hash.update(b); yield b; } }, createWriteStream(path));
        return res.writeHead(200, { etag: `"${hash.digest('hex')}"` }).end();
      }
      if (req.method === 'POST') {
        const numbers = [...Buffer.concat(await req.toArray()).toString().matchAll(/<PartNumber>(\d+)</g)].map((m) => m[1]);
        for (const [i, n] of numbers.entries()) {
          await pipeline(createReadStream(fileOf(`${upload}/${n}`)), createWriteStream(object, { flags: i ? 'a' : 'w' }));
          rmSync(fileOf(`${upload}/${n}`));
        }
        return xml('<R></R>');
      }
      if (req.method === 'DELETE') { rmSync(object, { force: true }); return res.writeHead(204).end(); }
      const size = statSync(object, { throwIfNoEntry: false })?.size;
      if (size === undefined) return res.writeHead(404).end();
      res.writeHead(200, { 'content-length': size });
      if (req.method === 'HEAD') return res.end();
      await pipeline(createReadStream(object), res);
    } catch (error) {
      // The app can close a download before its end.
      if (res.headersSent) res.destroy(); else res.writeHead(500).end(String(error));
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  return { url: `http://127.0.0.1:${http.address().port}`, stop: () => { http.closeAllConnections(); http.close(); } };
}

// ── The test ───────────────────────────────────────────────────────

/** A process of the app with a heap of `heap` MB. `call` gives the answer of one of its functions. */
async function start(name, heap, env) {
  const child = fork(fileURLToPath(import.meta.url), [], {
    cwd: ROOT, execArgv: [`--max-old-space-size=${heap}`], env: { ...process.env, ...env, INGEST_MEMORY_ROLE: name }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { output = (output + d).slice(-6000); });
  const answer = () => new Promise((resolve, reject) => {
    const ended = (code, signal) => reject(new Error(`the ${name} ended (${signal ?? `exit ${code}`})\n${output}`));
    child.once('exit', ended);
    child.once('message', (m) => {
      child.off('exit', ended);
      if (m.error) reject(new Error(`the ${name} failed: ${m.error}\n${output}`)); else resolve(m);
    });
  });
  await answer();
  const it = {
    peak: 0,
    seconds: {},
    get output() { return output; },
    call: async (call, args) => {
      const from = performance.now();
      const reply = answer();
      child.send({ call, args });
      const { value, peak } = await reply;
      it.peak = peak;
      it.seconds[call] = (performance.now() - from) / 1000;
      return value;
    },
    stop: async () => {
      if (child.exitCode !== null || child.signalCode) return;
      child.kill('SIGKILL');
      await once(child, 'exit');
    },
  };
  return it;
}

/** The engine, the server and the CLI without their types, and their data files. `tsc` checks the types in other checks. */
async function compile() {
  const { build } = await import('esbuild');
  await Promise.all(['engine', 'server', 'cli'].map((name) => {
    const [src, out] = ['src', 'dist'].map((folder) => join(ROOT, 'packages', name, folder));
    const files = readdirSync(src, { recursive: true });
    for (const file of files.filter((f) => f.endsWith('.json'))) {
      mkdirSync(dirname(join(out, file)), { recursive: true });
      copyFileSync(join(src, file), join(out, file));
    }
    const entryPoints = files.filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts')).map((f) => join(src, f));
    return build({ entryPoints, outbase: src, outdir: out, format: 'esm', platform: 'node', target: 'es2022', supported: { 'import-attributes': true }, logLevel: 'warning' });
  }));
}

async function main() {
  const { values } = parseArgs({ options: { heap: { type: 'string', default: '128' }, sizes: { type: 'string', default: '50,500' }, limit: { type: 'string', default: '400' }, tools: { type: 'string' }, built: { type: 'boolean', default: false } } });
  const [heap, limit] = [Number(values.heap), Number(values.limit)];
  const sizes = values.sizes.split(',').map(Number);
  if (!(heap > 0) || !(limit > 0) || !sizes.length || !sizes.every((s) => s > 0)) {
    console.error('use: node scripts/ingest-memory-test.mjs --heap <MB> --sizes <MB>,<MB> [--limit <MB>] [--tools <folder>] [--built]');
    process.exit(2);
  }

  const work = mkdtempSync(join(tmpdir(), 'ingest-memory-'));
  // PostgreSQL refuses to run as root. As another user, it reads its programs below this folder.
  chmodSync(work, 0o755);
  const stops = [() => rmSync(work, { recursive: true, force: true })];
  let status = 2;
  try {
    const run = (command, args) => execFileSync(command, args, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
    if (!values.built) await compile();
    if (!values.tools) {
      for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(ROOT, 'test/request-budget/tools', name), join(work, name));
      run('npm', ['ci', '--prefix', work, '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error']);
      run(process.execPath, [join(work, 'node_modules/@embedded-postgres/linux-x64/scripts/hydrate-symlinks.js')]);
    }
    Object.assign(process.env, { REQUEST_BUDGET_TOOLS: values.tools ?? work, REQUEST_BUDGET_APP: ROOT });
    const { connect, startPostgres } = await import('../test/request-budget/postgres.mjs');
    const pg = await startPostgres();
    stops.push(() => pg.stop());
    const missed = [];
    for (const size of sizes) missed.push(...await measure({ size, heap, limit, work, pg, connect, stops })); // desk: allow Q-PERF-5 each size runs alone, so its peak and its time belong to it
    for (const m of missed) console.error(`ingest-memory: ${m}`);
    console.log(missed.length ? `ingest-memory: ${missed.length} failed` : `ingest-memory: each size stays under ${limit} MB with a heap of ${heap} MB`);
    status = missed.length ? 1 : 0;
  } catch (error) {
    console.error(error);
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
  process.exit(status);
}

/** Send one archive to the object storage, and name its key in two requests at the same time. */
async function sendByKey({ url, token, check }) {
  const post = (path, body) => fetch(`${url}/api/sync${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const text = `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'sent by key' } })}\n`;
  const json = JSON.stringify({ v: 1, tool: 'claude', mtime: MTIME, files: [{ name: `${BY_KEY}.jsonl`, text }] });
  const gz = gzipSync(json);
  const [{ raw_key, url: target }] = (await (await post('/raw-upload/keys', { archives: [{ session_id: BY_KEY, gz_size: gz.length }] })).json()).uploads;
  check('the answer of the object storage', (await fetch(target, { method: 'PUT', body: gz })).status, 200);
  const body = { conversations: [{ session_id: BY_KEY, tool: 'claude', project_path: '/home/user/code/example', mtime: MTIME, raw_key, raw_size: json.length }] };
  const answers = await Promise.all([post('', body), post('', body)]);
  check('the answers to two requests with one key', answers.map((a) => a.status), [200, 200]);
}

/** Take one chat of `size` MB through the path. Gives a text for each thing that is wrong. */
async function measure({ size, heap, limit, work, pg, connect, stops }) {
  const missed = [];
  const check = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) missed.push(`${size} MB: ${what} is ${JSON.stringify(got)}, and ${JSON.stringify(want)} is correct`); };
  const dir = join(work, `chat-${size}`);
  mkdirSync(join(dir, 'objects'), { recursive: true });
  const chat = join(dir, 'chat.jsonl');
  const want = await writeChat(chat, size * MB);

  // Each size has a database of its own, with a role that the policies of the rows apply to, as in production.
  const name = `chat_${size}`.replace('.', '_');
  const admin = await connect(pg.url('postgres'));
  await admin.query(`CREATE DATABASE ${name}`);
  if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'app'")).rowCount) await admin.query('CREATE ROLE app LOGIN NOSUPERUSER NOBYPASSRLS');
  await admin.end();
  const database = (user) => pg.url(user).replace(/\/postgres$/, `/${name}`);
  const sql = await connect(database('postgres'));
  // After an error, PostgreSQL stops first and ends this connection.
  sql.on('error', () => {});
  await sql.query('CREATE EXTENSION btree_gin; CREATE EXTENSION pg_trgm; GRANT USAGE, CREATE ON SCHEMA public TO app');
  const storage = await startStorage(join(dir, 'objects'));

  const env = {
    HOME: dir, CHAT_RECALL_DATA_DIR: join(dir, 'data'), CHAT_RECALL_STORAGE: 'postgres', DATABASE_URL: database('app'), LOG_LEVEL: 'warn',
    RAW_ARCHIVE_S3_ENDPOINT: storage.url, RAW_ARCHIVE_S3_BUCKET: 'archives', RAW_ARCHIVE_S3_ACCESS_KEY_ID: 'test', RAW_ARCHIVE_S3_SECRET_ACCESS_KEY: 'test',
  };
  const app = await start('server', heap, env);
  stops.push(() => app.stop());
  const { url, token, version } = await app.call('listen');
  const idle = app.peak;
  // The row of the chat comes before its archive: the collector sends the first messages, and then the archive.
  const first = await fetch(`${url}/api/sync`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversations: [{ session_id: SESSION, tool: 'claude', project_path: '/home/user/code/example', mtime: 1000, envelope: { v: version, messages: [{ line: 1, role: 'user', content: 'hello' }], subagents: [] }, redacted_text: 'hello' }] }),
  });
  check('the answer to the first messages', first.status, 200);

  const device = await start('collector', heap, env);
  stops.push(() => device.stop());
  const sent = await device.call('upload', { path: chat, url, token });
  await device.stop();
  check('the result of the upload', sent.result, 'stored');

  const repair = await app.call('repair');
  check('the repair', { healed: repair.healed, tooLarge: repair.tooLarge }, { healed: 1, tooLarge: 0 });
  const scan = await app.call('scan');
  check('the scan', { scanned: scan.scanned, sessionsWithMisses: scan.sessionsWithMisses }, { scanned: 1, sessionsWithMisses: 1 });
  const peaks = { collector: device.peak, server: app.peak };
  check('the view', await app.call('view'), { messages: want.messages, results: want.results, ordered: true, last: LAST });
  const again = await app.call('again');
  check('the second repair', { damaged: again.damaged, reason: again.reason }, { damaged: false, reason: 'healthy' });
  await sendByKey({ url, token, check });
  await app.stop();
  const named = (await sql.query('SELECT object_key FROM raw_sessions WHERE session_id = $1', [BY_KEY])).rows;
  check('the number of archives by key in the object storage', named.filter((r) => r.object_key).length, 1);
  check('the key', (await sql.query("SELECT value FROM kv_store WHERE scope = 'raw_key'")).rows, [{ value: '{"taken":true}' }]);

  const count = async (query) => Number((await sql.query(query)).rows[0].n);
  check('the number of findings of the new rule', await count(`SELECT count(*) AS n FROM secret_findings WHERE session_id = '${SESSION}' AND rule = 'tenant:${RULE.name}'`), 1);
  const chunks = await count(`SELECT count(*) AS n FROM memory_chunks WHERE item_id = '${SESSION}'`);
  if (chunks < want.messages / 3) missed.push(`${size} MB: the search has ${chunks} chunks for ${want.messages} messages`);
  check('the number of diffs and prompt rows', await count(`SELECT count(*) AS n FROM compute_cache WHERE session_id = '${SESSION}' AND kind IN ('diff', 'markers')`), 2);
  await sql.end();
  storage.stop();
  rmSync(dir, { recursive: true, force: true });

  for (const [process, peak] of Object.entries(peaks)) {
    if (peak > limit) missed.push(`${size} MB: the peak of the ${process} is ${peak.toFixed(0)} MB, and the limit is ${limit} MB`);
  }
  const seconds = Object.entries({ ...device.seconds, ...app.seconds }).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ');
  console.log(`ingest-memory: ${size} MB, ${want.messages} messages, ${want.broken} broken lines, archive ${(sent.gzSize / MB).toFixed(1)} MB: `
    + `peak of the collector ${peaks.collector.toFixed(0)} MB, of the server ${peaks.server.toFixed(0)} MB (${idle.toFixed(0)} MB at the start); seconds: ${seconds}`);
  // The services catch an error of one session and write it to their log.
  if (missed.length && app.output) console.log(`ingest-memory: the log of the server\n${app.output}`);
  return missed;
}
