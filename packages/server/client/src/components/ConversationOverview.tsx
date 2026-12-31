// The first view of a conversation: how it ended, what it left behind, how the
// prompts went, and what it used. Each part opens the place that holds its detail.
import React, { useMemo, useState } from 'react';
import type {
  MarkedPrompt,
  Message,
  PromptMarker,
  SessionMetadataResponse,
  SessionOutcomeResponse,
} from '../services/api';
import { formatTokens } from '../utils/usage-periods';
import { Bars, CATEGORY, Legend } from './charts';
import { Button, Plate, SegmentedControl } from './primitives';
import { stripInjectedBanners } from '../utils/clean';
import { countOf } from '../utils/group';

export const STATUS_WORD: Record<SessionOutcomeResponse['status'], { label: string; tone: string }> = {
  shipped: { label: 'Shipped', tone: 'ok' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
  abandoned: { label: 'Abandoned', tone: 'err' },
  in_progress: { label: 'In progress', tone: 'info' },
  unknown: { label: 'Result not known', tone: '' },
};

/** Each prompt counts once, under the strongest thing it says. */
type Mood = 'back' | 'correct' | 'stop' | 'approve' | 'ask' | 'instruct';
const MOODS: Array<{ key: Mood; label: string; color: string; has: PromptMarker[] }> = [
  { key: 'back', label: 'You were not happy', color: 'var(--cr-err-500)', has: ['frustrated'] },
  { key: 'correct', label: 'You corrected it', color: 'var(--cr-cat-1)', has: ['correction'] },
  { key: 'stop', label: 'You stopped it', color: 'var(--cr-warn-500)', has: ['interrupt'] },
  { key: 'approve', label: 'You approved', color: 'var(--cr-cat-2)', has: ['approval'] },
  { key: 'ask', label: 'You asked a question', color: 'var(--cr-cat-3)', has: ['question', 'clarification_request'] },
  { key: 'instruct', label: 'Instructions', color: 'var(--cr-cat-0)', has: [] },
];
const RANK = new Map(MOODS.map((m, i) => [m, i]));
const moodOf = (p: MarkedPrompt) => MOODS.find((m) => m.has.some((k) => p.markers.includes(k))) ?? MOODS[MOODS.length - 1];

const BLOCKER_WORD: Record<string, string> = { tool_error: 'A tool failed', interrupt: 'Stopped', unknown_error: 'Error' };

/** An MCP id such as `mcp__server__do_thing` reads as `do thing`. */
export function toolLabel(raw: string): string {
  if (!raw.startsWith('mcp__')) return raw;
  const parts = raw.slice(5).split('__');
  return (parts[1] || parts[0] || raw).replace(/^recall_/, '').replace(/_/g, ' ') || raw;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The first words of a prompt, without the notices that an AI tool puts before them. */
const startOf = (s: string) => squash(stripInjectedBanners(s)).slice(0, 30);
const money = (n: number) => (n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function duration(msec: number): string {
  const min = Math.round(msec / 60000);
  if (min < 1) return 'under 1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

export function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="cr-lines">
      <ins>+{added.toLocaleString()}</ins> <del>−{removed.toLocaleString()}</del>
    </span>
  );
}

interface OverviewProps {
  meta: SessionMetadataResponse | null;
  metaLoading: boolean;
  outcome: SessionOutcomeResponse | null;
  outcomeLoading: boolean;
  outcomeError: string | null;
  summary: string;
  messages: Message[];
  windowed: boolean;
  sessionTotal: number;
  onLoadAll?: () => void;
  loadingMore: boolean;
  onOpenSummary: () => void;
  onOpenChanges: () => void;
  onOpenTools: (name?: string) => void;
  onOpenLine: (line: number) => void;
}

export default function ConversationOverview(props: OverviewProps) {
  const { meta, outcome, messages } = props;
  if (!meta && !outcome) {
    const wait = props.metaLoading || props.outcomeLoading;
    return <p className="cr-cv-quiet">{wait ? 'Loading…' : 'There is no overview for this conversation. The transcript has the messages.'}</p>;
  }
  // While the server prepares an outcome, its answer has a status and no lists.
  const full = outcome && !outcome._computing && outcome.commits && outcome.promptMarkers ? outcome : null;

  return (
    <div data-testid="conversation-metrics" className="cr-cv-stack">
      <Result {...props} full={full} />
      {full && full.prompts.length > 1 && <Prompts prompts={full.prompts} messages={messages} onOpenLine={props.onOpenLine} />}
      {full && (
        <div className="cr-cv-grid" data-testid="conversation-outcome">
          <Delivered data={full} onOpenChanges={props.onOpenChanges} onOpenLine={props.onOpenLine} />
          <NotDone data={full} onOpenLine={props.onOpenLine} />
        </div>
      )}
      <div className="cr-cv-grid">
        <Tools {...props} />
        {meta && <Tokens meta={meta} />}
      </div>
    </div>
  );
}

function Result({ meta, outcome, full, outcomeLoading, outcomeError, summary, onOpenSummary, onOpenChanges }: OverviewProps & { full: SessionOutcomeResponse | null }) {
  const status = STATUS_WORD[outcome?.status ?? 'unknown'] ?? STATUS_WORD.unknown;
  const files = full?.fileCount ?? meta?.filesModified?.length ?? 0;
  const commits = full?.commits.totalCommits ?? 0;
  const waiting = !full && !outcomeError && (outcomeLoading || outcome?._computing);
  return (
    <Plate>
      <p className="cr-cv-status" data-tone={status.tone}>{waiting ? 'Reading the result…' : status.label}</p>
      {!waiting && outcome?.reason && <p className="cr-cv-reason">{outcome.reason}</p>}
      {outcomeError && <p className="cr-cv-reason">The result did not load: {outcomeError}</p>}
      {summary && (
        <div className="cr-cv-summary">
          <p>{squash(summary.replace(/[#*`]/g, ''))}</p>
          <button type="button" className="cr-link" onClick={onOpenSummary}>Read the summary</button>
        </div>
      )}
      <div className="cr-cv-facts">
        {meta && meta.durationMs > 0 && <div><span>Time</span><b>{duration(meta.durationMs)}</b></div>}
        {meta && <div><span>Messages</span><b>{(meta.messageCount || 0).toLocaleString()}</b></div>}
        <button type="button" onClick={onOpenChanges}>
          <span>Files changed</span><b>{files}</b>
          {full && (full.totalLinesAdded > 0 || full.totalLinesRemoved > 0) && <small><Lines added={full.totalLinesAdded} removed={full.totalLinesRemoved} /></small>}
        </button>
        {full && <button type="button" onClick={onOpenChanges}><span>Commits</span><b>{commits}</b></button>}
        {meta?.estimatedCostUsd != null && meta.estimatedCostUsd > 0 && <div><span>Cost at API prices</span><b>{money(meta.estimatedCostUsd)}</b></div>}
      </div>
    </Plate>
  );
}

const MAX_COLUMNS = 60;

function Prompts({ prompts, messages, onOpenLine }: { prompts: MarkedPrompt[]; messages: Message[]; onOpenLine: (line: number) => void }) {
  const [mood, setMood] = useState<Mood | null>(() => (['back', 'correct', 'stop'] as Mood[]).find((k) => prompts.some((p) => moodOf(p).key === k)) ?? null);
  const [all, setAll] = useState(false);

  // An older outcome has no line for a prompt; the message with the same text has it.
  const lines = useMemo(() => {
    const lineOf = new Map(messages.filter((m) => m.role === 'user' && m.content).map((m) => [startOf(m.content), m.line]));
    return prompts.map((p) => {
      if (typeof p.line === 'number') return p.line;
      const key = startOf(p.text);
      return key.length < 6 ? undefined : lineOf.get(key);
    });
  }, [prompts, messages]);

  const step = Math.ceil(prompts.length / MAX_COLUMNS);
  const columns = [];
  for (let i = 0; i < prompts.length; i += step) {
    const end = Math.min(i + step, prompts.length);
    const weight = new Map<Mood, number>();
    // The strongest prompt names the column and is the one that opens.
    let at = i;
    for (let n = i; n < end; n++) {
      const m = moodOf(prompts[n]);
      weight.set(m.key, (weight.get(m.key) ?? 0) + 1 + Math.min(prompts[n].intensity || 0, 5));
      if (RANK.get(m)! < RANK.get(moodOf(prompts[at]))!) at = n;
    }
    const lead = prompts[at];
    const first = i === 0;
    const last = i + step >= prompts.length;
    columns.push({
      key: String(at),
      label: first ? '1' : last ? String(prompts.length) : '',
      title: `Prompt ${at + 1}, ${moodOf(lead).label.toLowerCase()}: ${clip(squash(lead.text), 160)}`,
      parts: MOODS.map((m) => ({ color: m.color, value: weight.get(m.key) ?? 0 })),
    });
  }

  const moods = countOf(prompts, (p) => moodOf(p).key);
  const shown = mood ? prompts.map((p, i) => ({ p, i })).filter(({ p }) => moodOf(p).key === mood) : [];
  const visible = all ? shown : shown.slice(0, 5);
  return (
    <Plate title={`Your ${prompts.length} prompts`}>
      <div className="cr-cv-prompts">
        <Bars label="Your prompts, first to last" columns={columns} height={84} onSelect={(k) => { const l = lines[Number(k)]; if (l !== undefined) onOpenLine(l); }} />
      </div>
      <div className="cr-cv-moods">
        {MOODS.map((m) => {
          const n = moods.get(m.key) ?? 0;
          return n > 0 && (
            <button key={m.key} type="button" className="cr-pill" aria-pressed={mood === m.key} onClick={() => { setMood(mood === m.key ? null : m.key); setAll(false); }}>
              <i style={{ background: m.color }} />{m.label} <b>{n}</b>
            </button>
          );
        })}
      </div>
      {visible.length > 0 && (
        <ul className="cr-rows">
          {visible.map(({ p, i }) => (
            <li key={i}><LineRow line={lines[i]} onOpenLine={onOpenLine} text={clip(squash(p.text), 280)} note={`Prompt ${i + 1}`} /></li>
          ))}
        </ul>
      )}
      {shown.length > 5 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${shown.length}`}</button>}
    </Plate>
  );
}

/** A sentence from the transcript. With a line, it opens that line. */
function LineRow({ line, text, note, onOpenLine }: { line?: number; text: string; note: React.ReactNode; onOpenLine: (line: number) => void }) {
  const body = <><span>{text}</span><small>{note}</small></>;
  return typeof line === 'number' && line > 0
    ? <button type="button" className="cr-cv-line" onClick={() => onOpenLine(line)}>{body}</button>
    : <div className="cr-cv-line">{body}</div>;
}

function Delivered({ data, onOpenChanges, onOpenLine }: { data: SessionOutcomeResponse; onOpenChanges: () => void; onOpenLine: (line: number) => void }) {
  const commits = data.commits.repos.flatMap((r) => r.commits.map((c) => ({ ...c, repoName: r.repoName })));
  const nothing = commits.length === 0 && data.fileCount === 0 && data.decisions.length === 0;
  return (
    <Plate title="Delivered">
      {nothing && <p className="cr-cv-quiet">No commit, no changed file and no decision.</p>}
      <ul className="cr-rows">
        {commits.length === 0 && data.fileCount > 0 && (
          <li>
            <button type="button" className="cr-cv-line" onClick={onOpenChanges}>
              <span>{plural(data.fileCount, 'file')} changed, not committed</span>
              <small><Lines added={data.totalLinesAdded} removed={data.totalLinesRemoved} /></small>
            </button>
          </li>
        )}
        {commits.slice(0, 6).map((c) => (
          <li key={c.sha}>
            <button type="button" className="cr-cv-line" onClick={onOpenChanges}>
              <span>{c.subject}</span>
              <small>Commit {c.shortSha} in {c.repoName} <Lines added={c.linesAdded} removed={c.linesRemoved} /></small>
            </button>
          </li>
        ))}
        {data.decisions.slice(0, 6).map((d, i) => (
          <li key={`d${i}`}><LineRow line={d.line} onOpenLine={onOpenLine} text={clip(squash(d.text), 240)} note="Decision" /></li>
        ))}
      </ul>
      {commits.length > 6 && <button type="button" className="cr-more" onClick={onOpenChanges}>Show all {commits.length} commits</button>}
    </Plate>
  );
}

function NotDone({ data, onOpenLine }: { data: SessionOutcomeResponse; onOpenLine: (line: number) => void }) {
  const [all, setAll] = useState(false);
  const { claim, reaction } = data.claimReaction;
  const refused = claim && reaction?.markers.some((m) => m === 'frustrated' || m === 'correction');
  const rows = all ? data.blockers : data.blockers.slice(0, 5);
  const nothing = data.blockers.length === 0 && !(claim && (!reaction || refused));
  return (
    <Plate title="Not done">
      {nothing && <p className="cr-cv-quiet">No error and no open claim.</p>}
      <ul className="cr-rows">
        {claim && refused && reaction && (
          <li><LineRow line={reaction.line} onOpenLine={onOpenLine} text={`“${clip(squash(reaction.text), 200)}”`} note={`Your answer to “${clip(squash(claim.text), 90)}”`} /></li>
        )}
        {claim && !reaction && (
          <li><LineRow line={claim.line} onOpenLine={onOpenLine} text={`“${clip(squash(claim.text), 200)}”`} note="Last claim. You did not answer it." /></li>
        )}
        {rows.map((b, i) => (
          <li key={i}><LineRow line={b.line} onOpenLine={onOpenLine} text={clip(squash(b.text), 200)} note={BLOCKER_WORD[b.kind] ?? 'Error'} /></li>
        ))}
      </ul>
      {data.blockers.length > 5 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${data.blockers.length}`}</button>}
    </Plate>
  );
}

function Tools({ messages, windowed, sessionTotal, onLoadAll, loadingMore, onOpenTools }: OverviewProps) {
  const [by, setBy] = useState<'calls' | 'tokens'>('calls');
  const [all, setAll] = useState(false);
  const tools = useMemo(() => {
    const m = new Map<string, { name: string; calls: number; tokens: number; failed: number }>();
    for (const msg of messages) {
      for (const tc of msg.toolCalls || []) {
        const t = m.get(tc.name) ?? { name: tc.name, calls: 0, tokens: 0, failed: 0 };
        t.calls += 1;
        if (tc.isError) t.failed += 1;
        // About four characters make one token.
        t.tokens += Math.round((JSON.stringify(tc.input ?? '').length + JSON.stringify(tc.result ?? '').length) / 4);
        m.set(tc.name, t);
      }
    }
    return [...m.values()];
  }, [messages]);
  const sorted = [...tools].sort((a, b) => b[by] - a[by]);
  const max = Math.max(1, sorted[0]?.[by] ?? 1);
  const calls = tools.reduce((a, t) => a + t.calls, 0);
  return (
    <Plate
      title={calls > 0 ? plural(calls, 'tool call') : 'Tool calls'}
      tools={calls > 0 && <SegmentedControl size="sm" label="Order the tools by" value={by} onChange={(v) => setBy(v as 'calls' | 'tokens')} options={[{ value: 'calls', label: 'Calls' }, { value: 'tokens', label: 'Tokens' }]} />}
      caption={by === 'tokens' && calls > 0 ? 'Estimated from the size of each call and its answer.' : undefined}
    >
      {windowed && (
        <div className="cr-cv-partial" data-testid="metrics-window-notice">
          <span>Counted in {messages.length.toLocaleString()} of {sessionTotal.toLocaleString()} messages.</span>
          {onLoadAll && <Button size="sm" disabled={loadingMore} onClick={onLoadAll}>{loadingMore ? 'Loading…' : 'Load the rest'}</Button>}
        </div>
      )}
      {calls === 0 && <p className="cr-cv-quiet">No tool ran.</p>}
      <ul className="cr-rows">
        {(all ? sorted : sorted.slice(0, 7)).map((t) => (
          <li key={t.name}>
            <button type="button" className="cr-row" title={t.name} onClick={() => onOpenTools(t.name)}>
              <b>{toolLabel(t.name)}</b>
              <em>{by === 'calls' ? t.calls.toLocaleString() : formatTokens(t.tokens)}</em>
              {t.failed > 0 && <small className="cr-cv-failed">{t.failed} failed</small>}
              <u><i style={{ width: `${(t[by] / max) * 100}%` }} /></u>
            </button>
          </li>
        ))}
      </ul>
      {sorted.length > 7 && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${sorted.length} tools`}</button>}
    </Plate>
  );
}

function Tokens({ meta }: { meta: SessionMetadataResponse }) {
  // The names and the order are the ones of the Tokens page.
  const kinds = [
    { key: 'read', name: 'Conversation read again', n: meta.cacheReadTokens || 0 },
    { key: 'write', name: 'New to the conversation', n: meta.cacheCreationTokens || 0 },
    { key: 'in', name: 'Sent without the cache', n: meta.inputTokens || 0 },
    { key: 'out', name: 'Written by the AI', n: meta.outputTokens || 0 },
  ].map((k, i) => ({ ...k, color: CATEGORY[i] }));
  const total = kinds.reduce((a, k) => a + k.n, 0);
  const share = (n: number) => { const p = (n / total) * 100; return p > 0 && p < 1 ? 'under 1%' : `${Math.round(p)}%`; };
  return (
    <Plate title={total > 0 ? `${formatTokens(total)} tokens` : 'Tokens'}>
      {total === 0 ? <p className="cr-cv-quiet">This tool does not record its tokens.</p> : (
        <>
          <div className="cr-cv-kinds" aria-hidden="true">
            {kinds.map((k) => k.n > 0 && <i key={k.key} style={{ flex: `${k.n} 0 0`, background: k.color }} />)}
          </div>
          <Legend rows={kinds.filter((k) => k.n > 0).map((k) => ({ key: k.key, color: k.color, name: k.name, value: formatTokens(k.n), side: share(k.n) }))} />
        </>
      )}
      <dl className="cr-cv-pairs">
        {meta.peakContextTokens > 0 && <div><dt>Longest single request</dt><dd>{formatTokens(meta.peakContextTokens)}</dd></div>}
        {meta.cacheSavingsUsd != null && meta.cacheSavingsUsd > 0.01 && <div><dt>Saved by the cache</dt><dd>{money(meta.cacheSavingsUsd)}</dd></div>}
        {meta.modelsUsed?.length > 0 && <div><dt>{meta.modelsUsed.length === 1 ? 'Model' : 'Models'}</dt><dd>{meta.modelsUsed.join(', ')}</dd></div>}
      </dl>
    </Plate>
  );
}
