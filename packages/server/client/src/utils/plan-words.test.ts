import { describe, expect, test } from 'vitest';
import type { CataloguePlan } from '../services/api';
import { planName, plansToShow } from './plan-words';

const plan = (key: string, interval: 'month' | 'year' | null, selfServe = true) => ({ key, label: key, interval, selfServe, seats: 'fixed' }) as CataloguePlan;

describe('plan words', () => {
  test('an ended plan is Free, whatever the record says', () => {
    expect(planName({ entitled: false, onTrial: true, plan: 'team-yearly' })).toBe('Free');
    expect(planName({ entitled: true, onTrial: false, plan: 'team-yearly' })).toBe('Team');
    expect(planName({ entitled: true, onTrial: false, plan: 'solo-monthly' })).toBe('Solo');
  });
  test('each interval shows each plan once, ours first', () => {
    const all = [plan('selfhost-team-yearly', 'year'), plan('solo-yearly', 'year'), plan('solo-monthly', 'month'), plan('enterprise', null, false)];
    const keys = (i: 'month' | 'year') => { const r = plansToShow(all, i); return [r.hosted.map((p) => p.key), r.selfHosted.map((p) => p.key)]; };
    expect(keys('year')).toEqual([['solo-yearly', 'enterprise'], ['selfhost-team-yearly']]);
    expect(keys('month')).toEqual([['solo-monthly', 'enterprise'], ['selfhost-team-yearly']]);
  });
});
