import type { CataloguePlan, Entitlement } from '../services/api';

/** The name of the plan in force, as the page and the top bar show it. */
export function planName(e: Pick<Entitlement, 'entitled' | 'onTrial' | 'plan' | 'effectivePlan'>): string {
  if (e.entitled === false) return 'Free';
  if (e.onTrial) return 'Trial';
  const p = (e.effectivePlan || e.plan || '').toLowerCase();
  if (p.startsWith('enterprise')) return 'Enterprise';
  if (p.startsWith('team')) return 'Team';
  if (p.startsWith('selfhost')) return 'Self-hosted';
  return 'Solo';
}

export const daysLeft = (n: number | null | undefined): string => ((n ?? 0) <= 0 ? 'ends today' : n === 1 ? '1 day left' : `${n} days left`);

/** "solo-yearly" and "solo-monthly" are one plan with two prices. */
export const planFamily = (p: Pick<CataloguePlan, 'key'>): string => p.key.toLowerCase().replace(/[-_](month|monthly|year|yearly|annual)$/, '');

export const planLabel = (label: string): string => label.replace(/\s*\((yearly|annual|monthly)\)\s*$/i, '').trim() || label;

const isSelfHosted = (p: Pick<CataloguePlan, 'key'>) => p.key.toLowerCase().startsWith('selfhost');

/** The plans of one interval: ours first, then the ones for your own server. A plan with one interval always shows. */
export function plansToShow(plans: CataloguePlan[], interval: 'month' | 'year'): { hosted: CataloguePlan[]; selfHosted: CataloguePlan[] } {
  const has = (p: CataloguePlan) => plans.some((o) => o.selfServe && o.interval === interval && planFamily(o) === planFamily(p));
  const shown = plans.filter((p) => !p.selfServe || p.interval === interval || !has(p));
  return { hosted: shown.filter((p) => !isSelfHosted(p)), selfHosted: shown.filter(isSelfHosted) };
}
