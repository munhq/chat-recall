import { describe, expect, it } from 'vitest';
import type { FlaggedSession } from '../services/api';
import { filterSecrets, listSecrets, projectCounts, secretName, secretPrompt, secretWeeks, type FoundSecret } from './secret-words';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const found = (preview: string, rule: string, sessions: FoundSecret['sessions'], more: Partial<FoundSecret> = {}): FoundSecret => ({
  preview, rules: [{ detector: 'builtin', rule }], detectors: ['builtin'], sessions, sessionCount: sessions.length,
  occurrences: sessions.length, firstSeen: NOW, lastSeen: NOW, verified: null, dismissal: null, ...more,
});
const at = (sessionId: string, mtime: number): FlaggedSession => ({ sessionId, project: '', title: '', mtime, detectors: {}, total: 1, agreement: 1 });
const place = (sessionId: string, project = '/home/user/code/example', lines = [4]) => ({ sessionId, project, lines });

const rows = listSecrets([
  found('abcd…1111', 'generic-api-key', [place('s1')]),
  found('abcd…2222', 'env-secret', [place('s2')], { verified: true }),
  found('abcd…3333', 'aws-access-token', [place('s1'), place('s3', '/home/user/code/other', [7, 9])]),
], [at('s1', NOW - 2 * DAY), at('s2', NOW - 20 * DAY), at('s3', NOW - 9 * DAY)]);

describe('secrets of the conversations', () => {
  it('puts a secret that still works first, and a weak match last', () => {
    expect(rows.map((s) => s.preview.slice(-4))).toEqual(['2222', '3333', '1111']);
  });
  it('dates a secret by the oldest conversation that holds it', () => {
    expect(rows[1].at).toBe(NOW - 9 * DAY);
    const weeks = secretWeeks(rows, NOW, 4);
    expect(weeks.map((w) => w.counts.critical)).toEqual([0, 0, 1, 0]);
    expect(weeks.map((w) => w.counts.high)).toEqual([0, 1, 0, 0]);
  });
  it('filters by project, conversation and text', () => {
    const none = { project: '', text: '', session: '' };
    expect(filterSecrets(rows, { ...none, project: '/home/user/code/other' })).toHaveLength(1);
    expect(filterSecrets(rows, { ...none, session: 's2' })).toHaveLength(1);
    expect(filterSecrets(rows, { ...none, text: 'AWS' })).toHaveLength(1);
  });
  it('counts a secret in each project that holds it', () => {
    expect(projectCounts(rows).map((p) => [p.count, p.live])).toEqual([[3, 1], [1, 0]]);
  });
  it('writes only the last characters of a secret into the prompt', () => {
    const text = secretPrompt([rows[1]]);
    expect(text).toContain('ends in 3333');
    expect(text).toContain('lines 7, 9');
    expect(text).not.toContain('abcd');
  });
  it('reads the id of a rule as words', () => {
    expect(secretName('github-pat')).toBe('GitHub token');
    expect(secretName('aws-access-token')).toBe('AWS access token');
  });
});
