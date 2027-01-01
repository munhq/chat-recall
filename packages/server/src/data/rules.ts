/**
 * The data rules of `@munhq/data-kit` for this server.
 *
 * `setupExpress(app, DATA_RULES)` in server.ts opens a budget for each request.
 * The pools of clients.ts count each query in the budget that is open.
 */
import { withJob, withMigration, type RequestBudgetOptions } from '@munhq/data-kit/budget';
import { createLogger } from '@chat-recall/engine/core/logger.js';

const log = createLogger('data-rules');
const SERVICE = 'chat-recall';

/** Why a route is over a default: 10 queries, 2 times the same statement, 5,000 rows and 100 ms of the database. */
const READS = 'each read opens its own transaction and sets its tenant again (#80)';
const ROWS = 'the route reads every row of the tenant (#79)';
const ROWS_AND_READS = 'the route reads every row of the tenant (#79), and each read opens its own transaction (#80)';
const ONE_PLAN = 'the gate and the route each read the plan of the tenant, in transactions of their own (#80)';

/** The limits of the routes over a default. The check `request-budget` measured them with 10,000 records. */
const ROUTES: RequestBudgetOptions['routes'] = {
  '/api/accounts/:email': { limit: 14, reason: READS },
  '/api/activity': { limit: 13, reason: READS },
  '/api/admin/accounts': { limit: 17, reason: READS },
  '/api/admin/accounts/:email': { limit: 14, reason: READS },
  '/api/analytics': { limit: 14, repeats: 4, rows: 13000, reason: ROWS_AND_READS },
  '/api/analytics/patterns': { limit: 18, repeats: 6, rows: 7000, reason: ROWS_AND_READS },
  '/api/billing': { limit: 14, repeats: 4, reason: ONE_PLAN },
  '/api/code/file-sessions': { limit: 16, repeats: 6, reason: READS },
  '/api/code/index': { limit: 25, repeats: 5, reason: READS },
  '/api/code/projects/:id': { limit: 15, reason: READS },
  '/api/code/recommendations': { limit: 22, repeats: 9, rows: 26000, reason: ROWS_AND_READS },
  '/api/code/recommendations/:id/apply': { limit: 19, repeats: 6, reason: READS },
  '/api/code/tasks/write': { limit: 15, repeats: 4, reason: READS },
  '/api/conversations/:id': { limit: 28, repeats: 6, reason: READS },
  '/api/conversations/:id/commits': { repeats: 4, reason: READS },
  '/api/conversations/:id/diff': { repeats: 4, reason: READS },
  '/api/conversations/:id/markers': { limit: 18, repeats: 7, reason: READS },
  '/api/conversations/:id/metadata': { repeats: 4, reason: READS },
  '/api/conversations/:id/outcome': { repeats: 5, reason: READS },
  '/api/conversations/:id/raw': { repeats: 4, reason: READS },
  '/api/conversations/:id/regenerate-summary': { limit: 19, repeats: 6, reason: READS },
  '/api/conversations/:id/related': { limit: 22, repeats: 9, reason: READS },
  '/api/conversations/heal-audit': { limit: 24, repeats: 10, reason: READS },
  '/api/conversations/recent': { limit: 16, repeats: 6, reason: READS },
  '/api/data/delete-all': { limit: 28, repeats: 4, rows: 37000, reason: ROWS_AND_READS },
  '/api/data/export': { limit: 15, reason: READS },
  '/api/decisions': { limit: 29, repeats: 11, reason: READS },
  '/api/decisions/candidates/resolve': { limit: 13, reason: READS },
  '/api/decisions/check': { limit: 17, repeats: 5, reason: READS },
  '/api/diary/write': { limit: 15, reason: READS },
  '/api/edits/summary': { repeats: 4, rows: 14000, reason: ROWS_AND_READS },
  '/api/edits/timeline': { repeats: 4, rows: 14000, reason: ROWS_AND_READS },
  '/api/health/fleet': { limit: 18, repeats: 6, reason: READS },
  '/api/kg/add': { limit: 19, repeats: 6, reason: READS },
  '/api/ledgers/vault-uploads': { rows: 13000, reason: ROWS },
  '/api/live-sessions': { limit: 14, repeats: 5, reason: READS },
  '/api/live-sessions/:address': { limit: 14, repeats: 5, reason: READS },
  '/api/live-sessions/ended': { limit: 15, repeats: 5, reason: READS },
  '/api/live-sessions/event': { limit: 17, repeats: 5, reason: READS },
  '/api/live-sessions/inbox': { limit: 13, reason: READS },
  '/api/live-sessions/messages': { limit: 20, repeats: 5, reason: READS },
  '/api/live-sessions/register': { limit: 17, repeats: 5, reason: READS },
  '/api/live-sessions/wait': { limit: Infinity, repeats: Infinity, rows: Infinity, databaseMs: Infinity, reason: 'the long poll reads the inbox until a message arrives, up to 25 s' },
  '/api/me': { limit: 22, reason: 'the deletion of an account opens the workspace that it deletes, and each read opens its own transaction (#80)' },
  '/api/memory/item/:sourceType/:id/content': { limit: 16, repeats: 5, reason: READS },
  '/api/memory/search': { limit: 24, repeats: 9, reason: READS },
  '/api/memory/status': { limit: 15, repeats: 5, reason: READS },
  '/api/memory/wake-up': { limit: 14, repeats: 5, reason: READS },
  '/api/projects/:id/dossier': { limit: 18, repeats: 8, reason: READS },
  '/api/recommendations': { limit: 17, repeats: 6, reason: READS },
  '/api/recommendations/:id/apply': { limit: 23, repeats: 7, reason: READS },
  '/api/search': { limit: 34, repeats: 14, reason: READS },
  '/api/secrets/distinct': { repeats: 4, reason: READS },
  '/api/secrets/rescan': { limit: 17, repeats: 5, reason: READS },
  '/api/secrets/summary': { limit: 16, repeats: 6, reason: READS },
  '/api/secrets/tasks/write': { limit: 15, repeats: 4, reason: READS },
  '/api/status/sessions': { limit: 14, repeats: 5, reason: READS },
  '/api/status/stream': { limit: Infinity, repeats: Infinity, rows: Infinity, databaseMs: Infinity, reason: 'the stream reads the state of the server for as long as the page is open' },
  '/api/status/sync': { limit: 16, repeats: 6, reason: READS },
  '/api/subagents/search': { limit: 20, repeats: 8, reason: READS },
  '/api/sync': { limit: 39, repeats: 7, reason: READS },
  '/api/sync/raw-upload/complete': { repeats: 5, reason: READS },
  '/api/sync/raw-upload/keys': { limit: 14, repeats: 5, reason: READS },
  '/api/sync/raw-upload/start': { limit: 16, repeats: 6, reason: READS },
  '/api/tasks/:id': { limit: 13, reason: READS },
  '/api/tasks/:id/comments': { limit: 13, reason: READS },
  '/api/tasks/policy': { limit: 14, repeats: 4, reason: READS },
  '/api/tasks/policy/run': { limit: 48, repeats: 18, reason: READS },
  '/api/team/:teamId/invite': { limit: 14, repeats: 4, reason: ONE_PLAN },
  '/api/team/join': { limit: 13, reason: READS },
  '/api/tenants/:slug': { limit: 61, repeats: 22, reason: READS },
  '/api/toolkit/matrix': { limit: 19, repeats: 7, reason: READS },
  '/api/toolkit/status': { limit: 20, repeats: 8, reason: READS },
};

export const DATA_RULES: RequestBudgetOptions = {
  service: SERVICE,
  routes: ROUTES,
  log: (_line, report) => { log.warn({ ...report }, 'data rule broken'); },
};

/** Run the work of a timer or of the boot. It has no request, so it opens the budget of a job. */
export function job<T>(name: string, work: () => Promise<T>): Promise<T> {
  return withJob({ service: SERVICE, name }, work);
}

/** The values of a generator whose queries belong to a job. Each step opens the budget of the job. */
export async function* jobSteps<T>(name: string, steps: AsyncGenerator<T>): AsyncGenerator<T> {
  try {
    for (;;) {
      const step = await job(name, () => steps.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await job(name, () => steps.return(undefined));
  }
}

export { withMigration };
