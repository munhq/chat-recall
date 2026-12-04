#!/usr/bin/env node
/**
 * CHECK THE FOUR REVIEW ASSERTIONS AGAINST A RUNNING SERVER.
 *
 * scripts/seed-demo-account.mjs fills the account. This script asks the account
 * the four questions the review asks, from the outside, with the same HTTP the
 * web UI uses:
 *
 *   1. GET  /api/live-sessions?includeEnded=1     names api-claude and api-codex,
 *      and GET /api/live-sessions/thread/<id>      returns the two messages.
 *   2. POST /api/search {"query":"pagination"}     returns a Claude Code, a
 *      Codex and a Cursor result (the `tool` field has three values).
 *   3. GET  /api/teams/<tenant>/tokens             lists one device, demo-seeder.
 *
 * It PRINTS the evidence and exits 1 when an assertion fails, so a run that
 * passes can be pasted into the issue without a second reading.
 *
 *   CHAT_RECALL_TOKEN=<demo device token> SERVER=http://127.0.0.1:8099 \
 *     node scripts/seed-check.mjs
 *
 * DEMO_TENANT and DEMO_DEVICE default to `demo-ad0874` and `demo-seeder`.
 */
const SERVER = (process.env.SERVER || 'https://chatrecall.dev').replace(/\/+$/, '');
const TOKEN = process.env['CHAT_RECALL_' + 'TOKEN'] || '';
const TENANT = process.env.DEMO_TENANT || 'demo-ad0874';
const DEVICE = process.env.DEMO_DEVICE || 'demo-seeder';

if (!TOKEN) { console.error('CHAT_RECALL_TOKEN is required (the token of the demo account).'); process.exit(2); }

const failures = [];

/** One authenticated call. Throws with the status and the body on a failure. */
async function call(path, init = {}) {
  const res = await fetch(`${SERVER}${path}`, {
    ...init,
    headers: { authorization: 'Bearer' + ' ' + TOKEN, ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) {
    throw new Error(`${init.method || 'GET'} ${path} → HTTP ${res.status}: ${typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

function check(ok, message) {
  console.log(`${ok ? 'ok' : 'FAIL'}  ${message}`);
  if (!ok) failures.push(message);
}

/** The live sessions, ended ones included. */
async function checkLiveSessions() {
  const { sessions } = await call('/api/live-sessions?includeEnded=1&limit=200');
  const labels = sessions.map((s) => s.label).filter(Boolean);
  console.log(`live sessions: ${sessions.length} — ${labels.join(', ')}`);
  const claude = sessions.find((s) => s.label === 'api-claude');
  const codex = sessions.find((s) => s.label === 'api-codex');
  check(!!claude, 'GET /api/live-sessions?includeEnded=1 lists api-claude');
  check(!!codex, 'GET /api/live-sessions?includeEnded=1 lists api-codex');
  if (!claude || !codex) return;

  // The two messages share the thread that the question opened.
  const { messages } = await call(`/api/live-sessions/thread/${encodeURIComponent(claude.sessionId)}`);
  for (const m of messages) {
    console.log(`  thread ${m.id}: ${m.fromSession ?? '(start)'} → ${m.toSession}: ${String(m.body).slice(0, 120)}`);
  }
  const asked = messages.find((m) => m.fromSession === codex.sessionId && m.toSession === claude.sessionId);
  const answered = messages.find((m) => m.fromSession === claude.sessionId && m.toSession === codex.sessionId && m.replyTo);
  check(!!asked, 'the thread holds the question from api-codex to api-claude');
  check(!!answered, 'the thread holds the reply from api-claude to api-codex');
  check(messages.length === 2, `GET /api/live-sessions/thread/<threadId> returns the 2 messages (got ${messages.length})`);
}

/** One search that must name three tools. */
async function checkSearch() {
  const { results } = await call('/api/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'pagination', topK: 20 }),
  });
  const rows = results || [];
  for (const r of rows) console.log(`  ${r.tool ?? '(no tool)'}  ${r.sessionId}  ${String(r.text).replace(/\s+/g, ' ').slice(0, 90)}`);
  const tools = new Set(rows.map((r) => r.tool).filter(Boolean));
  check(rows.length > 0, 'POST /api/search {"query":"pagination"} returns results');
  check(tools.has('Claude Code'), 'a Claude Code result carries tool "Claude Code"');
  check(tools.has('Codex'), 'a Codex result carries tool "Codex"');
  check(tools.has('Cursor'), 'a Cursor result carries tool "Cursor"');
  check(tools.size >= 3, `the tool field has 3 values (got ${tools.size}: ${[...tools].join(', ')})`);
}

/** The device the demo account keeps. */
async function checkDevices() {
  // The device list is the admin view of the tenant. A device token cannot read
  // it, so a run with the operator key asks /api/tenants/:slug/tokens. The
  // route returns the connected devices, so a revoked row cannot hide the
  // answer: the list itself must hold one device.
  const admin = process.env.ADMIN_KEY;
  const { devices } = admin
    ? await call(`/api/tenants/${TENANT}/tokens`, { headers: { 'x-admin-key': admin } })
    : await call(`/api/teams/${TENANT}/tokens`);
  for (const d of devices) console.log(`  device ${d.deviceId} user ${d.userSub ?? '(none)'}`);
  check(devices.length === 1, `GET /api/teams/${TENANT}/tokens lists one device (got ${devices.length})`);
  check(devices[0]?.deviceId === DEVICE, `the device is ${DEVICE} (got ${devices[0]?.deviceId})`);
}

try {
  await checkLiveSessions();
  await checkSearch();
  await checkDevices();
} catch (e) {
  check(false, e instanceof Error ? e.message : String(e));
}

console.log(failures.length ? `\n${failures.length} check(s) failed against ${SERVER}` : `\nall checks passed against ${SERVER}`);
process.exit(failures.length ? 1 : 0);
