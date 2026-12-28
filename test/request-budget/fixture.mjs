// The fixture of the check `request-budget`: a PostgreSQL with the records of seed.mjs, and the requests of calls.mjs
// (README, "Request budgets"). The app is the server of the self-host image, and edge.mjs starts it. Stripe, the object
// storage and the webhook of an alert are a test server (services.mjs), and no mail server is set, so a run sends no mail
// and pays for nothing.
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { countedServer } from '../../.desk/workflows/request-budget/meter.mjs';
import { argsOf, bodyOf, pathOf } from './calls.mjs';
import { sessionCookie } from './caller.mjs';
import { connect, startPostgres } from './postgres.mjs';
import { OWNER, OWNER_EMAIL, SPARES, seed, settle, snapshot } from './seed.mjs';
import { PRICE, services } from './services.mjs';

const ORIGIN = 'https://app.example.com';
const SECRET = 'a-secret-of-the-request-budget-check';
/** The work that the server repeats has its next turn after the check. */
const NEVER_MS = String(24 * 3_600_000);

// A variable of the machine must not lead the app to a real service.
const REAL = /^(DATABASE_URL|CHAT_RECALL|REDIS|SMTP|SES|MAIL|RAW_ARCHIVE|AWS|S3|TURNSTILE|OTEL|FARO|STRIPE|BILLING|SUMMARY|EMBEDDING|ANTHROPIC|OPENAI|POSTHOG|GLITCHTIP|SENTRY|METRICS|OIDC|GITHUB|GOOGLE)/;
for (const name of Object.keys(process.env)) if (REAL.test(name)) delete process.env[name];

const put = (dir, file, text) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
};

/** The files that the image holds and a checkout does not: the pages of the client and the package of the CLI. */
function files() {
  const dir = mkdtempSync(join(tmpdir(), 'request-budget-files-'));
  for (const name of ['index', 'landing', '404', 'docs/index']) put(dir, `client/${name}.html`, `<!doctype html><title>${name}</title><p>${name}</p>`);
  put(dir, 'client/moved-pages.json', JSON.stringify({ '/old-page/': '/docs' }));
  put(dir, 'chat-recall.tgz', gzipSync(Buffer.alloc(100_000, 'package')));
  put(dir, 'cli-version.txt', '1.2.3\n');
  // The tools for code show only when this program is there. No request of the check runs it.
  put(dir, 'bin/codeindex', '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, 'bin/codeindex'), 0o755);
  return dir;
}

/** The home folder of a person who runs the server on a machine: one session and the skills of Claude Code. */
function home(dir) {
  const at = join(dir, 'home');
  rmSync(at, { recursive: true, force: true });
  const line = (type, content) => JSON.stringify({ type, sessionId: 'local-session', cwd: '/home/user/code/example', timestamp: '2026-01-01T00:00:00Z', message: { role: type, content } });
  put(at, '.claude/projects/-home-user-code-example/local-session.jsonl', `${line('user', 'Check the map')}\n${line('assistant', 'Done')}\n`);
  // A request copies or removes one skill.
  for (let n = 1; n <= SPARES; n++) put(at, `.claude/skills/spare-skill-${n}/SKILL.md`, `---\nname: spare-skill-${n}\ndescription: A skill\n---\nCheck the map.\n`);
  put(at, '.codex/config.toml', '');
  return at;
}

export async function open(items, counts) {
  const pg = await startPostgres();
  const others = await countedServer(services, counts);
  const dir = files();
  const app = pg.url('app');
  const env = {
    HOME: home(dir),
    CHAT_RECALL_DATA_DIR: join(dir, 'home/.chat-recall'),
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    STATIC_DIR: join(dir, 'client'),
    INSTALL_TGZ_PATH: join(dir, 'chat-recall.tgz'),
    INSTALL_VERSION_PATH: join(dir, 'cli-version.txt'),
    CHAT_RECALL_STORAGE: 'postgres',
    // The workers run in a process of their own in production.
    CHAT_RECALL_ROLE: 'api',
    AUTH_PROVIDER: 'better-auth',
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: SECRET,
    PUBLIC_URL: ORIGIN,
    ADMIN_EMAILS: OWNER_EMAIL,
    DEMO_EMAIL: 'helper-00001@example.com',
    CHAT_RECALL_ACTIVATION_KEY: generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    STRIPE_API_BASE: others.url,
    STRIPE_SECRET_KEY: 'sk_test_of_the_check',
    STRIPE_WEBHOOK_SECRET: 'whsec_of_the_check',
    STRIPE_PRICE_ID: PRICE,
    SUMMARY_PROVIDER: 'openai-compat',
    SUMMARY_BASE_URL: `${others.url}/v1`,
    SUMMARY_MODEL: 'model-1',
    RAW_ARCHIVE_S3_ENDPOINT: others.url,
    RAW_ARCHIVE_S3_BUCKET: 'archives',
    RAW_ARCHIVE_S3_ACCESS_KEY_ID: 'a-key-of-the-check',
    RAW_ARCHIVE_S3_SECRET_ACCESS_KEY: 'a-secret-of-the-check',
    REQUEST_BUDGET_WEBHOOK: `${others.url}/webhook`,
    // The check sends more requests than a person does in 5 minutes.
    RATE_LIMIT_API_MAX: '1000000',
    RATE_LIMIT_AUTH_MAX: '1000000',
    RATE_LIMIT_SYNC_MAX: '1000000',
    BACKLOG_REFRESH_MS: NEVER_MS,
    DASHBOARD_REFRESH_MS: NEVER_MS,
    // The server keeps an answer for a tenant for 10 s to 10 minutes, reads a device token again after 30 s and notes the
    // device each minute. The count of a request would then depend on the time of the request before it.
    CHAT_RECALL_TENANT_CACHE_MS: NEVER_MS,
    CHAT_RECALL_AGENT_TOKEN_TTL_MS: NEVER_MS,
    CHAT_RECALL_DEVICE_TOUCH_MS: NEVER_MS,
  };
  /** Run a step of schema.mjs with the settings of the app. */
  const schema = async (step) => (await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'schema.mjs'), step], { env: { ...process.env, ...env, DATABASE_URL: app, REQUEST_BUDGET_OWNER: OWNER } })).stdout;
  const sql = await connect(pg.url('postgres'));
  // The policies of the rows hold for a role that is no superuser, so the app has a role of its own, as in production.
  await sql.query('CREATE EXTENSION btree_gin; CREATE EXTENSION pg_trgm; CREATE ROLE app LOGIN NOSUPERUSER NOBYPASSRLS; GRANT USAGE, CREATE ON SCHEMA public TO app');
  // A person runs this file one time for each database, so production has it. Without it, no search uses its index.
  await sql.query(readFileSync('packages/server/cloud/migrations/operator/leakproof-search-operators.sql', 'utf8'));
  const token = (await schema('tables')).match(/^token=(.+)$/m)[1];
  await seed(sql, items, { home: env.HOME });
  await schema('indexes');
  await settle(sql);
  const restore = await snapshot(sql);
  return {
    database: app,
    env,
    headers: { cookie: sessionCookie(OWNER, SECRET), authorization: `Bearer ${token}`, origin: ORIGIN, accept: 'application/json, text/event-stream' },
    path: pathOf,
    body: (route) => bodyOf(route, items),
    args: argsOf,
    reset: async () => {
      home(dir);
      await restore();
    },
    close: async () => {
      await sql.end();
      await others.close();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
