// The front of the app in the check `request-budget`. It starts the app and forwards each request to it, as the proxy of
// production does, and it plays the callers:
//
//   node test/request-budget/edge.mjs cloud   the server that chatrecall.dev runs: accounts, plans and the MCP endpoint
//   node test/request-budget/edge.mjs local   the server of one person, with no accounts and with the settings routes
//
// 1. Each request has a client address of its own in `x-forwarded-for`. The limits for one address then see many people,
//    and the check sends up to 84 requests to one endpoint.
// 2. A request has the session cookie of the owner. The query `as` names another caller: `as=device` is the CLI on a
//    machine of the owner, `as=visitor` is a person with no session, and `as=<id>` is the person with this id.
// 3. The MCP endpoint and its tools get the access token of the owner.
// 4. Stripe signs its webhook, so the front puts the signature on it.
// 5. Some correct answers have an error status, and `CORRECT` names them. The front gives 200 to the check for such an
//    answer, and 500 for each other one.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { join } from 'node:path';
import { deviceToken, sessionCookie } from './caller.mjs';

const { REQUEST_BUDGET_APP: app, REQUEST_BUDGET_LOG: log, BETTER_AUTH_SECRET: secret, STRIPE_WEBHOOK_SECRET: webhookSecret, BETTER_AUTH_URL: origin } = process.env;
if (!app || !log) throw new Error('REQUEST_BUDGET_APP or REQUEST_BUDGET_LOG is not set: run sh scripts/request-budget.sh');

const MODES = {
  cloud: { CHAT_RECALL_SERVER_MODE: 'server', CHAT_RECALL_EDITION: 'cloud', AUTH_PROVIDER: 'better-auth' },
  local: { CHAT_RECALL_SERVER_MODE: 'local', CHAT_RECALL_EDITION: 'selfhost', AUTH_PROVIDER: 'none', DEMO_EMAIL: '', STRIPE_SECRET_KEY: '' },
};
const mode = MODES[process.argv[2]];
if (!mode) throw new Error('use: node test/request-budget/edge.mjs cloud|local');

/** The correct answers with an error status. The MCP endpoint takes POST only, and the page of an unknown address is a 404. */
const CORRECT = {
  'GET /mcp': (answer) => answer.statusCode === 405 && answer.headers.allow === 'POST',
  'DELETE /mcp': (answer) => answer.statusCode === 405 && answer.headers.allow === 'POST',
  'GET /404.html': (answer) => answer.statusCode === 404,
};

const probe = createSocketServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
probe.close();
await once(probe, 'close');

const child = spawn(process.execPath, ['--import', new URL('webhook.mjs', import.meta.url).href, join(app, 'packages/server/dist/server.js')], {
  cwd: app,
  env: { ...process.env, ...mode, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const output = createWriteStream(log, { flags: 'a' });
for (const stream of [child.stdout, child.stderr]) {
  stream.pipe(output, { end: false });
  // The check shows the end of this output when the app does not start.
  stream.pipe(process.stderr, { end: false });
}
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => child.kill(name));
child.once('exit', (code) => process.exit(code ?? 1));

const agent = new Agent({ keepAlive: true });
let sent = 0;
const address = () => {
  sent += 1;
  return `10.${(sent >> 16) & 255}.${(sent >> 8) & 255}.${sent & 255}`;
};

const stripeSignature = (body) => {
  const at = Math.floor(Date.now() / 1000);
  return `t=${at},v1=${createHmac('sha256', webhookSecret).update(`${at}.${body}`).digest('hex')}`;
};

/** The headers of the caller. The fixture gives the cookie and the access token of the owner. */
function credentials(headers, path, caller) {
  const { cookie, authorization, ...others } = headers;
  if (path === '/mcp') {
    // A client of MCP is no browser, so it names no origin.
    const { origin: _, ...client } = others;
    return { ...client, ...(authorization && { authorization }) };
  }
  if (caller === 'visitor') return others;
  if (caller === 'device') return { ...others, authorization: `Bearer ${deviceToken(1)}` };
  // The request for the health route has no headers of the fixture.
  const session = caller ? sessionCookie(caller, secret) : cookie;
  return { ...others, ...(session && { cookie: session }) };
}

createServer(async (req, res) => {
  const body = Buffer.concat(await req.toArray());
  const url = new URL(req.url, 'http://front');
  const caller = url.searchParams.get('as');
  url.searchParams.delete('as');
  const headers = { ...credentials(req.headers, url.pathname, caller), 'x-forwarded-for': address(), 'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(origin).host };
  if (url.pathname === '/api/billing/webhook') headers['stripe-signature'] = stripeSignature(body);

  const forwarded = request({ host: '127.0.0.1', port, path: url.pathname + url.search, method: req.method, headers, agent }, (answer) => {
    const correct = CORRECT[`${req.method} ${url.pathname}`];
    res.writeHead(correct ? (correct(answer) ? 200 : 500) : answer.statusCode, answer.headers);
    // A long poll sends its headers at once and its body later. The server of Node keeps the headers until the body.
    res.flushHeaders();
    answer.pipe(res);
  });
  // The app is not up yet, or it closed the connection: the check reads 502 as an error.
  forwarded.on('error', (error) => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end(String(error));
  });
  // The check closes a stream that stays open, and the app must see that.
  res.on('close', () => forwarded.destroy());
  forwarded.end(body);
}).listen(Number(process.env.PORT), '127.0.0.1');
