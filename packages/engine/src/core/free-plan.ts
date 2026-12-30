/**
 * The hosted Free plan: its limits, and the one sentence that states them.
 *
 * The server gate, the dashboard, the MCP banners and the mail all read this
 * module. The limits changed on 2026-12-03 and eight texts kept the old rule for
 * four weeks: the dashboard told Free accounts that they were paused while the
 * server served them.
 *
 * The defaults apply when the deployment sets no FREE_* variable. The server
 * sends the limits in force as `freePlan` on GET /api/billing, so a reader
 * passes those and a config change reaches the text.
 *
 * No imports: the browser bundle loads this file.
 */

/** The limits that a person reads about. */
export interface FreePlanFacts {
  /** Machines that can sync at the same time. */
  machines: number;
  /** Days of history that search covers. */
  searchDays: number;
}

export const FREE_PLAN_DEFAULTS = {
  machines: 2,
  searchDays: 30,
  storageMb: 1024,
  syncMbPerMonth: 1024,
} as const;

/** `freePlan` from a server response, or the defaults when an older server omits it. */
export function freePlanFacts(value?: unknown): FreePlanFacts {
  const v = (value ?? {}) as Partial<FreePlanFacts>;
  const positive = (n: unknown, dflt: number) => (typeof n === 'number' && n > 0 ? n : dflt);
  return {
    machines: positive(v.machines, FREE_PLAN_DEFAULTS.machines),
    searchDays: positive(v.searchDays, FREE_PLAN_DEFAULTS.searchDays),
  };
}

/** "sync on 2 machines and search over the last 30 days" */
export function freePlanSummary(value?: unknown): string {
  const { machines, searchDays } = freePlanFacts(value);
  return `sync on ${machines} ${machines === 1 ? 'machine' : 'machines'} `
    + `and search over the last ${searchDays} ${searchDays === 1 ? 'day' : 'days'}`;
}

/** What happens to the history outside the window. */
export const FREE_PLAN_KEEPS = 'Nothing is deleted. Older sessions are kept, and Solo makes them searchable again.';
