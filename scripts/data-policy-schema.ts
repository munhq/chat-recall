/**
 * Make the tables of the server in the empty database of DATABASE_URL, for the check `data-policy`.
 *
 * The script runs the code that makes the tables at the start of the server, so a table that a change adds is in the
 * check with no second list. Run it through `sh scripts/data-policy.sh`. The table `memory_vectors` is not here: it needs
 * the extension `vector`, which the database of the check does not have.
 */
process.env.CHAT_RECALL_STORAGE = 'postgres';
process.env.AUTH_PROVIDER = 'better-auth';
process.env.BETTER_AUTH_SECRET = 'a-value-for-the-check-of-the-tables-only';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:5000';

await import('../packages/server/src/data/register.js');
const { ensurePgSchema, closePgPools } = await import('../packages/engine/src/core/store/pg-pool.js');
const { job, withMigration } = await import('../packages/server/src/data/rules.js');
await withMigration(() => ensurePgSchema(process.env.DATABASE_URL));

const { loadAuthKit } = await import('../packages/server/src/util/auth-kit.js');
await loadAuthKit();
const { runAuthMigrations } = await import('../packages/server/src/auth/better-auth.js');
await runAuthMigrations();

const { trialReminders } = await import('../packages/server/src/services/trial-reminders.js');
if (!(await job('trial-reminders', () => trialReminders()))) throw new Error('the mail scheduler of @munhq/product-kit did not start, so its table is not in the check');

await closePgPools();
process.exit(0);
