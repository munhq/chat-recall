/** The words, the order and the filters of the secrets that were found in conversations. */
import { classifySecret, secretSeverityRank, type SecretSeverity, type SecretType } from '@chat-recall/engine/core/secret-classify.js';
import type { DistinctSecretsResponse, FlaggedSession } from '../services/api';

export type FoundSecret = DistinctSecretsResponse['secrets'][number] & {
  dismissal?: { status: string; reason: string | null; dismissed_at: number } | null;
};
export interface Secret extends FoundSecret {
  /** A short stable name for the address of the page. */
  key: string;
  type: SecretType;
  name: string;
  /** The oldest conversation that holds it. 0 when no date is known. */
  at: number;
}

export const LEVELS: Array<{ id: SecretSeverity; label: string; color: string; kind: 'err' | 'warn' | 'info' | 'neutral' }> = [
  { id: 'critical', label: 'Critical', color: 'var(--cr-err-500)', kind: 'err' },
  { id: 'high', label: 'High', color: 'var(--cr-cat-1)', kind: 'neutral' },
  { id: 'medium', label: 'Check it', color: 'var(--cr-cat-5)', kind: 'neutral' },
  { id: 'noise', label: 'Probably not a secret', color: 'var(--cr-cat-0)', kind: 'neutral' },
];
export const levelOf = (id: SecretSeverity) => LEVELS.find((l) => l.id === id) ?? LEVELS[2];

export const DONE_WORD: Record<string, string> = { rotated: 'Replaced', false_positive: 'Not a secret', dismissed: 'Ignored' };

const ACRONYMS = /\b(aws|api|gcp|ssh|jwt|url|uri|id|npm|pem|rsa|http|db)\b/g;
const PROPER: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', nvapi: 'NVIDIA API key', pat: 'token', env: 'env file' };
/** The id of a detection rule, in words. */
export function secretName(rule: string): string {
  const s = rule.replace(/^@secretlint\/secretlint-rule-/, '').replace(/[-_]+/g, ' ').toLowerCase().replace(ACRONYMS, (w) => w.toUpperCase());
  const named = s.replace(/\b(github|gitlab|nvapi|pat|env)\b/g, (w) => PROPER[w]);
  return named.charAt(0).toUpperCase() + named.slice(1);
}
export const tail = (preview: string): string => preview.replace(/[*…]/g, '').slice(-4);

function keyOf(preview: string): string {
  let h = 5381;
  for (let i = 0; i < preview.length; i++) h = ((h * 33) ^ preview.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function typeOf(rules: FoundSecret['rules']): SecretType {
  const types = rules.map((r) => classifySecret(r.detector, r.rule));
  return types.reduce((a, b) => (secretSeverityRank(b.severity) < secretSeverityRank(a.severity) ? b : a), types[0] ?? classifySecret('', ''));
}

/** Each secret once. Those that still work are first, then the worst kind, then the ones in most conversations. */
export function listSecrets(found: FoundSecret[], sessions: FlaggedSession[]): Secret[] {
  const times = new Map(sessions.map((s) => [s.sessionId, s.mtime]));
  return found.map((s) => {
    const type = typeOf(s.rules);
    const dates = s.sessions.map((x) => times.get(x.sessionId) ?? 0).filter((t) => t > 0);
    return {
      ...s, type, key: keyOf(s.preview), at: dates.length ? Math.min(...dates) : 0,
      name: s.rules.some((r) => r.rule === type.label) ? secretName(type.label) : type.label,
    };
  }).sort((a, b) => Number(b.verified === true) - Number(a.verified === true)
    || secretSeverityRank(a.type.severity) - secretSeverityRank(b.type.severity)
    || b.detectors.length - a.detectors.length
    || b.sessionCount - a.sessionCount
    || b.occurrences - a.occurrences);
}

export interface SecretFilter { project: string; text: string; session: string }
export function filterSecrets(rows: Secret[], { project, text, session }: SecretFilter): Secret[] {
  const q = text.trim().toLowerCase();
  return rows.filter((s) => (!session || s.sessions.some((x) => x.sessionId === session))
    && (!project || s.sessions.some((x) => x.project === project))
    && (!q || [s.name, s.preview, ...s.rules.map((r) => r.rule), ...s.sessions.map((x) => x.project)].join(' ').toLowerCase().includes(q)));
}

const WEEK = 7 * 86_400_000;
export interface SecretWeek { start: number; counts: Record<SecretSeverity, number> }
/** The secrets of each of the last weeks, by the date of the first conversation that holds them. */
export function secretWeeks(rows: Secret[], now: number, weeks = 12): SecretWeek[] {
  const out: SecretWeek[] = Array.from({ length: weeks }, (_, i) => ({ start: now - (weeks - i) * WEEK, counts: { critical: 0, high: 0, medium: 0, noise: 0 } }));
  for (const s of rows) {
    const i = weeks - 1 - Math.floor((now - s.at) / WEEK);
    if (s.at > 0 && i >= 0 && i < weeks) out[i].counts[s.type.severity] += 1;
  }
  return out;
}

export function projectCounts(rows: Secret[]): Array<{ project: string; count: number; live: number }> {
  const out = new Map<string, { project: string; count: number; live: number }>();
  for (const s of rows) {
    for (const project of new Set(s.sessions.map((x) => x.project).filter(Boolean))) {
      const e = out.get(project) ?? { project, count: 0, live: 0 };
      e.count += 1;
      if (s.verified === true) e.live += 1;
      out.set(project, e);
    }
  }
  return [...out.values()].sort((a, b) => b.live - a.live || b.count - a.count || a.project.localeCompare(b.project));
}

/** The request that an AI tool gets. It names each secret by its kind and its last characters. */
export function secretPrompt(rows: Secret[]): string {
  const list = rows.map((s, i) => {
    const places = s.sessions.slice(0, 5).map((x) => `${x.project || 'unknown project'}, conversation ${x.sessionId}, ${x.lines.length === 1 ? 'line' : 'lines'} ${x.lines.slice(0, 5).join(', ')}`);
    return `${i + 1}. ${s.name}, ends in ${tail(s.preview)}${s.verified === true ? ' (it still works)' : ''}\n${places.map((p) => `   - ${p}`).join('\n')}`;
  }).join('\n');
  return `${rows.length === 1 ? 'This secret was' : 'These secrets were'} found in my AI conversations. For each one:
1. Find where it is used: env files, config, the secret manager, CI variables.
2. Tell me where to make a new one, and wait until it is in place.
3. Update every reference.
4. Turn the old one off and check that it no longer works.
Never print a secret in the chat.

${list}`;
}
