import type { TeamActivityResponse, TeamTask } from '../services/api';

export interface MemberWork {
  sub: string | null;
  name: string;
  me: boolean;
  owner: boolean;
  conversations: number;
  projects: Array<{ id: string; conversations: number; at: number }>;
  tasks: TeamTask[];
}

/** Each member with their work: you first, then the most active. A member without work is in the list too. */
export function membersOf(work: TeamActivityResponse, tasks: TeamTask[], mySub: string | null): MemberWork[] {
  const out = new Map<string | null, MemberWork>();
  const add = (sub: string | null, name: string, owner = false) => {
    const m: MemberWork = { sub, name, me: sub !== null && sub === mySub, owner, conversations: 0, projects: [], tasks: tasks.filter((t) => sub !== null && t.assigneeSub === sub && t.status === 'in_progress') };
    out.set(sub, m);
    return m;
  };
  for (const m of work.members) add(m.sub, m.email ?? 'Member without an address', m.role === 'owner');
  // The projects of a member follow the order of the activity: the most conversations first, then the newest.
  const activity = [...work.activity].sort((a, b) => b.sessions - a.sessions || b.lastMtime - a.lastMtime);
  for (const r of activity) {
    const m = out.get(r.authorSub) ?? add(r.authorSub, r.memberEmail ?? (r.authorSub ? 'Former member' : 'Not linked to a person'));
    m.conversations += r.sessions;
    m.projects.push({ id: r.projectId, conversations: r.sessions, at: r.lastMtime });
  }
  return [...out.values()].sort((a, b) => Number(b.me) - Number(a.me) || Number(a.sub === null) - Number(b.sub === null) || b.conversations - a.conversations || a.name.localeCompare(b.name));
}
