// Team: what each member works on in the shared projects, which projects are
// shared, and the link that brings somebody in.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FeatureGateError, addShare, getActiveTeam, getMe, getTeamActivity, inviteToTeam, joinTeam, listTasks, listTeamShares, removeShare, setActiveTeam,
  type MeInfo, type ProjectShare, type TeamActivityResponse, type TeamTask,
} from '../services/api';
import { useUrlState } from '../services/url-state';
import { projectAddress, shortProject } from '../utils/code-words';
import { copyText } from '../utils/copy';
import { placesOf } from '../utils/decision-words';
import { membersOf, type MemberWork } from '../utils/team-words';
import { Avatar, Button, Chip, Page, Plate, SegmentedControl } from './primitives';
import { plural, since } from './WorkParts';

const PERIODS = [{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }];
const FIRST_PROJECTS = 5;

interface PageProps {
  tree: Parameters<typeof placesOf>[0];
  onOpenProject: (id: string) => void;
  onOpenTask: (id: string) => void;
}

const failure = (e: unknown, words: string) => (e instanceof Error && e.message ? e.message : words);
const teamUrl = (query = '') => `${window.location.origin}${window.location.pathname}?view=team${query}`;

export default function TeamView({ tree, onOpenProject, onOpenTask }: PageProps) {
  const [invite] = useUrlState('invite', '', { clearOnUnmount: true });
  const [days, setDays] = useUrlState('period', '30', { valid: (v) => PERIODS.some((p) => p.value === v), clearOnUnmount: true });
  const [me, setMe] = useState<MeInfo | null>(null);
  const [work, setWork] = useState<TeamActivityResponse | null>(null);
  const [tasks, setTasks] = useState<TeamTask[]>([]);
  const [shares, setShares] = useState<ProjectShare[] | null>(null);
  const [gate, setGate] = useState<FeatureGateError | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getMe().then((m) => {
      const kept = getActiveTeam();
      if (m.teams[0] && !m.teams.some((t) => t.team_slug === kept)) setActiveTeam(m.teams[0].team_slug);
      setMe(m);
    }).catch((e) => setError(failure(e, 'Your team did not load.')));
  }, []);
  const team = me?.teams.find((t) => t.team_slug === getActiveTeam()) ?? me?.teams[0] ?? null;

  const load = useCallback(async () => {
    setError('');
    try {
      setWork(await getTeamActivity({ sinceDays: Number(days) }));
    } catch (e) {
      if (e instanceof FeatureGateError) setGate(e);
      else setError(failure(e, 'The work of the team did not load.'));
    }
  }, [days]);
  const loadShares = useCallback(async () => { setShares(await listTeamShares()); }, []);
  useEffect(() => { if (team && !invite) void load(); }, [team, invite, load]);
  useEffect(() => {
    if (!team || invite) return;
    void loadShares().catch(() => setShares([]));
    listTasks({ status: 'in_progress' }).then(setTasks).catch(() => setTasks([]));
  }, [team, invite, loadShares]);

  const members = useMemo(() => (work ? membersOf(work, tasks, me?.user.sub ?? null) : null), [work, tasks, me]);
  const emails = useMemo(() => new Map((work?.members ?? []).map((m) => [m.sub, m.email])), [work]);

  if (invite) return <Page title="Join a team" narrow data-testid="team-page"><Join token={invite} email={me?.user.email ?? null} /></Page>;
  if (gate) return <Page title="Team" narrow data-testid="team-page"><Offer gate={gate} /></Page>;

  return (
    <Page
      title={team?.name || 'Team'}
      lead="You see your own work and the projects that the others share."
      data-testid="team-page"
      tools={<SegmentedControl label="Period" options={PERIODS} value={days} onChange={setDays} />}
    >
      {me && me.teams.length > 1 && (
        <div className="cr-find-filters">
          <select className="cr-select" aria-label="Team" value={team?.team_slug} onChange={(e) => { setActiveTeam(e.target.value); window.location.reload(); }}>
            {me.teams.map((t) => <option key={t.team_slug} value={t.team_slug}>{t.name || t.team_slug}</option>)}
          </select>
        </div>
      )}
      {error && <p role="alert" className="cr-work-error">{error} <button type="button" className="cr-link" onClick={() => void load()}>Try again</button></p>}
      <div className="cr-cols cr-team">
        <div>
          {!members && !error && <Plate title="People"><p role="status" className="cr-cv-quiet">Loading…</p></Plate>}
          {members?.map((m) => <Member key={m.sub ?? ''} m={m} days={days} onOpenProject={onOpenProject} onOpenTask={onOpenTask} />)}
        </div>
        <div>
          <Shared shares={shares} emails={emails} mySub={me?.user.sub ?? null} tree={tree} onOpenProject={onOpenProject} onChanged={loadShares} />
          {team?.role === 'owner' && <Invite slug={team.team_slug} />}
        </div>
      </div>
    </Page>
  );
}

function Member({ m, days, onOpenProject, onOpenTask }: { m: MemberWork; days: string } & Pick<PageProps, 'onOpenProject' | 'onOpenTask'>) {
  const [all, setAll] = useState(false);
  return (
    <Plate data-testid="team-member">
      <div className="cr-team-who">
        <Avatar name={m.name} size={36} />
        <h2>{m.name}</h2>
        {m.me && <Chip size="sm" kind="brand">You</Chip>}
        {m.owner && <Chip size="sm">Owner</Chip>}
        <span>{m.conversations > 0 ? plural(m.conversations, 'conversation') : ''}</span>
      </div>
      {m.tasks.length > 0 && (
        <ul className="cr-team-now">
          {m.tasks.map((t) => <li key={t.id}><span>Works on</span> <button type="button" className="cr-link" onClick={() => onOpenTask(t.id)}>{t.title}</button></li>)}
        </ul>
      )}
      {m.projects.length === 0 ? <p className="cr-cv-quiet">{m.me ? `You have no conversations in the last ${days} days.` : `No work in a shared project in the last ${days} days.`}</p> : (
        <ul className="cr-rows">
          {(all ? m.projects : m.projects.slice(0, FIRST_PROJECTS)).map((p) => (
            <li key={p.id}>
              <button type="button" className="cr-row" onClick={() => onOpenProject(p.id)}>
                <b>{shortProject(p.id)}</b><em>{p.conversations}</em>
                <small>{projectAddress(p.id) === shortProject(p.id) ? '' : projectAddress(p.id)}</small><small>{since(p.at)}</small>
                <u><i style={{ width: `${Math.max(2, (100 * p.conversations) / m.projects[0].conversations)}%` }} /></u>
              </button>
            </li>
          ))}
        </ul>
      )}
      {m.projects.length > FIRST_PROJECTS && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${m.projects.length} projects`}</button>}
    </Plate>
  );
}

function Shared({ shares, emails, mySub, tree, onOpenProject, onChanged }: {
  shares: ProjectShare[] | null; emails: Map<string, string | null>; mySub: string | null; tree: PageProps['tree']; onOpenProject: (id: string) => void; onChanged: () => Promise<void>;
}) {
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const mine = new Set((shares ?? []).filter((s) => s.ownerSub === mySub).map((s) => s.projectId));
  const free = placesOf(tree).filter((p) => p.kind === 'project' && !mine.has(p.id));
  const change = async (id: string, work: (id: string) => Promise<void>) => {
    setBusy(id);
    setError('');
    try {
      await work(id);
      await onChanged();
      setPick('');
    } catch (e) {
      setError(failure(e, 'The change was not saved.'));
    } finally {
      setBusy('');
    }
  };
  return (
    <Plate title="Shared projects" data-testid="team-shares">
      <p className="cr-dec-note">A project is private until you share it. Then the team can read and search your conversations in it.</p>
      {!shares ? <p role="status" className="cr-cv-quiet">Loading…</p> : shares.length === 0 ? <p className="cr-cv-quiet">Nobody shares a project yet.</p> : (
        <ul className="cr-rows">
          {shares.map((s) => (
            <li key={`${s.ownerSub} ${s.projectId}`} className="cr-row">
              <b><button type="button" className="cr-link" onClick={() => onOpenProject(s.projectId)}>{shortProject(s.projectId)}</button></b>
              {s.ownerSub === mySub ? <button type="button" className="cr-link" disabled={busy !== ''} aria-label={`Stop sharing ${shortProject(s.projectId)}`} onClick={() => void change(s.projectId, removeShare)}>Stop sharing</button> : <span />}
              <small>{s.ownerSub === mySub ? 'Your conversations' : `Conversations of ${emails.get(s.ownerSub) ?? 'a former member'}`}</small>
              <small>{since(s.sharedAt)}</small>
            </li>
          ))}
        </ul>
      )}
      {free.length > 0 && (
        <form className="cr-team-form" onSubmit={(e) => { e.preventDefault(); void change(pick, addShare); }}>
          <select className="cr-select" aria-label="Project to share" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Choose a project</option>
            {free.map((p) => <option key={p.id} value={p.id}>{projectAddress(p.id)}</option>)}
          </select>
          <Button type="submit" variant="primary" disabled={!pick || busy !== ''}>{busy && busy === pick ? 'Sharing…' : 'Share'}</Button>
        </form>
      )}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Invite({ slug }: { slug: string }) {
  const [link, setLink] = useState<{ url: string; until: string } | null>(null);
  const [state, setState] = useState<'busy' | 'copied' | null>(null);
  const [error, setError] = useState('');
  const [full, setFull] = useState(false);
  const make = async () => {
    setState('busy');
    setError('');
    setFull(false);
    try {
      const r = await inviteToTeam(slug);
      setLink({ url: teamUrl(`&invite=${encodeURIComponent(r.inviteToken)}`), until: r.expiresAt });
    } catch (e) {
      setFull(e instanceof FeatureGateError);
      setError(failure(e, 'The link was not made.'));
    }
    setState(null);
  };
  const copy = async () => {
    if (link && await copyText(link.url)) setState('copied');
    else setError('The browser refused the copy. Select the link and copy it.');
  };
  return (
    <Plate title="Invite somebody" data-testid="team-invite">
      {!link ? (
        <>
          <p className="cr-dec-note">Make a link and send it to one person. That person takes one seat of your plan.</p>
          <Button onClick={() => void make()} disabled={state === 'busy'}>{state === 'busy' ? 'Making the link…' : 'Make an invitation link'}</Button>
        </>
      ) : (
        <>
          <p className="cr-team-link"><code>{link.url}</code></p>
          <div className="cr-cv-actions">
            <Button variant="primary" onClick={() => void copy()}>{state === 'copied' ? 'Copied' : 'Copy the link'}</Button>
            <Button onClick={() => { setLink(null); void make(); }}>Make another</Button>
          </div>
          <p className="cr-team-until">It works for one person, until {new Date(link.until).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}.</p>
        </>
      )}
      {error && <p role="alert" className="cr-work-error">{error} {full && <a href="/?view=account">Change the plan</a>}</p>}
    </Plate>
  );
}

function Join({ token, email }: { token: string; email: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const join = async () => {
    setBusy(true);
    setError('');
    try {
      const t = await joinTeam(token);
      setActiveTeam(t.id);
      window.location.replace(teamUrl());
    } catch (e) {
      setBusy(false);
      setError(failure(e, 'You did not join the team.'));
    }
  };
  return (
    <Plate title="Somebody invited you to their team" data-testid="team-join">
      <p className="cr-dec-note">You will see the projects that the team shares. Your own projects stay private until you share them.</p>
      <div className="cr-cv-actions">
        <Button variant="primary" onClick={() => void join()} disabled={busy}>{busy ? 'Joining…' : 'Join the team'}</Button>
        <Button onClick={() => { window.location.href = '/?view=home'; }}>Not now</Button>
      </div>
      {email && <p className="cr-team-until">You are signed in as {email}.</p>}
      {error && <p role="alert" className="cr-work-error">{error}</p>}
    </Plate>
  );
}

function Offer({ gate }: { gate: FeatureGateError }) {
  return (
    <Plate title="Share a project with other people" data-testid="team-offer">
      <p className="cr-dec-note">With the Team plan, people read each other's conversations in the projects they share, and assign tasks to each other. Your other projects stay private.</p>
      <Button variant="primary" onClick={() => { window.location.href = gate.upgradeUrl || '/?view=account'; }}>See the plans</Button>
    </Plate>
  );
}
