import { describe, expect, test } from 'vitest';
import type { TeamActivityResponse, TeamTask } from '../services/api';
import { membersOf } from './team-words';

const work = (activity: Array<[string | null, string, number]>): TeamActivityResponse => ({
  tenant: 't', members: [{ sub: 'a', email: 'a@example.com', role: 'owner' }, { sub: 'b', email: 'b@example.com', role: 'member' }, { sub: 'c', email: null, role: 'member' }],
  activity: activity.map(([authorSub, projectId, sessions]) => ({ authorSub, memberEmail: null, projectId, sessions, lastMtime: 1 })),
});

describe('members of a team', () => {
  test('you come first, then the most active, and a member without work stays', () => {
    expect(membersOf(work([['a', 'p', 9], ['b', 'p', 1]]), [], 'b').map((m) => [m.name, m.conversations])).toEqual([['b@example.com', 1], ['a@example.com', 9], ['Member without an address', 0]]);
  });
  test('the busiest project is first', () => {
    expect(membersOf(work([['a', 'small', 1], ['a', 'big', 5]]), [], 'a')[0].projects.map((p) => p.id)).toEqual(['big', 'small']);
  });
  test('work without a member is named and comes last', () => {
    expect(membersOf(work([[null, 'p', 50], ['gone', 'p', 2]]), [], 'a').map((m) => m.name)).toEqual(['a@example.com', 'Former member', 'b@example.com', 'Member without an address', 'Not linked to a person']);
  });
  test('a task shows with the person who has it, only while it is in progress', () => {
    const task = (id: string, assigneeSub: string | null, status: string) => ({ id, assigneeSub, status }) as TeamTask;
    expect(membersOf(work([]), [task('1', 'a', 'in_progress'), task('2', 'a', 'done'), task('3', null, 'in_progress')], null)[0].tasks.map((t) => t.id)).toEqual(['1']);
  });
});
