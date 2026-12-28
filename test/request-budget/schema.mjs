// The tables of the app for the check `request-budget`, made by the code of the app itself. The fixture runs this module
// as a process of its own, because the code of the app reads its settings from the environment at its start.
//
//   node schema.mjs tables    make the tables of the app and of better-auth, and print an access token for the MCP endpoint
//   node schema.mjs indexes   make the indexes that the app makes in the background after its start, and store the evidence
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect } from './postgres.mjs';

const load = (path) => import(pathToFileURL(join(process.env.REQUEST_BUDGET_APP, 'packages', path)).href);
const url = process.env.DATABASE_URL;
const DAY = 86_400;

const pool = await load('engine/dist/core/store/pg-pool.js');
if (process.argv[2] === 'indexes') {
  const client = await connect(url);
  await pool.buildConcurrentIndexes(client);
  await client.end();
  // The seed writes rows and no evidence, as in a database from before the column. The job of the worker stores it.
  await load('server/dist/data/register.js');
  const { job } = await load('server/dist/data/rules.js');
  const { fillEvidenceAllTenants } = await load('server/dist/services/evidence-fill.js');
  const { failed } = await job('evidence-fill', () => fillEvidenceAllTenants());
  if (failed > 0) throw new Error(`the evidence of ${failed} projects was not stored`);
} else {
  await load('server/dist/data/register.js');
  const { job, withMigration } = await load('server/dist/data/rules.js');
  await withMigration(() => pool.ensurePgSchema(url));
  await (await load('server/dist/util/auth-kit.js')).loadAuthKit();
  const auth = await load('server/dist/auth/better-auth.js');
  await auth.runAuthMigrations();
  const now = Math.floor(Date.now() / 1000);
  // The first signature also writes the key pair of the instance.
  const { token } = await job('access-token', () => auth.mcpAuthInstance().api.signJWT({
    body: { payload: { sub: process.env.REQUEST_BUDGET_OWNER, iss: auth.authIssuer(), aud: auth.mcpResourceUrl(), scope: auth.MCP_SCOPES.join(' '), azp: 'request-budget', iat: now, exp: now + DAY } },
  }));
  process.stdout.write(`\ntoken=${token}\n`);
}
// The background build of the indexes ends with this process, and the second call makes them on the full tables.
process.exit(0);
