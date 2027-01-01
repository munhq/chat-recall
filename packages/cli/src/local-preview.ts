/**
 * What `init` shows from the history on this machine, before the sign-in: the
 * sessions that Claude Code deletes next, and one search.
 *
 * Nothing here calls a server. The titles and the matches stay on the screen.
 *
 * ── When Claude Code deletes ────────────────────────────────────────────────
 *
 * At its start, Claude Code removes each transcript that had no activity for
 * `cleanupPeriodDays` (30 when the setting is absent). The setting is read from
 * `settings.json` of the profile that holds the transcript. Sessions of Claude
 * Desktop are exempt and look the same on disk, so the text says "can delete".
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DAY_MS = 24 * 3600_000;
export const DEFAULT_CLEANUP_DAYS = 30;

export interface LocalSession {
  toolId: string;
  rawId: string;
  projectPath?: string;
  fullPath?: string;
  mtime?: number;
}

export interface ExpiringSession { rawId: string; project: string; lastUsed: number; daysLeft: number }

/** The days that the Claude profile of this transcript keeps one, or null when its settings cannot be read. */
export function cleanupDays(transcript: string): number | null {
  // <profile>/projects/<project>/<session>.jsonl
  const settings = join(dirname(dirname(dirname(transcript))), 'settings.json');
  let raw: string;
  try { raw = readFileSync(settings, 'utf8'); } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? DEFAULT_CLEANUP_DAYS : null;
  }
  try {
    const v = (JSON.parse(raw) as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
    if (v === undefined) return DEFAULT_CLEANUP_DAYS;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

function projectName(path: string | undefined): string {
  return (path ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}

/** Claude Code sessions that reach their deletion date inside `withinDays`, the nearest date first. */
export function expiringSessions(sessions: readonly LocalSession[], now = Date.now(), withinDays = 7): ExpiringSession[] {
  const periods = new Map<string, number | null>();
  const out: ExpiringSession[] = [];
  for (const s of sessions) {
    if (s.toolId !== 'claude' || !s.fullPath || !s.mtime || s.rawId.startsWith('agent-')) continue;
    const profile = dirname(dirname(dirname(s.fullPath)));
    if (!periods.has(profile)) periods.set(profile, cleanupDays(s.fullPath));
    const days = periods.get(profile);
    if (!days) continue;
    const daysLeft = Math.max(0, Math.ceil((s.mtime + days * DAY_MS - now) / DAY_MS));
    if (daysLeft <= withinDays) out.push({ rawId: s.rawId, project: projectName(s.projectPath), lastUsed: s.mtime, daysLeft });
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.lastUsed - b.lastUsed);
}

const day = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** One line of text without control characters, cut to the width. */
function oneLine(text: string, max: number): string {
  const t = text.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The lines that `init` prints, or none when no session is near its date. */
export function expiringLines(list: readonly ExpiringSession[], titleOf: (rawId: string) => string, show = 5): string[] {
  if (!list.length) return [];
  const n = list.length;
  const lines = [`Claude Code can delete ${n === 1 ? '1 session' : `${n} sessions`} from this machine in the next 7 days:`];
  for (const s of list.slice(0, show)) {
    const when = s.daysLeft === 0 ? 'next start' : s.daysLeft === 1 ? '1 day' : `${s.daysLeft} days`;
    const title = oneLine(titleOf(s.rawId), 60) || 'Untitled session';
    lines.push(`  ${when.padEnd(10)}  ${title}  (${[oneLine(s.project, 30), day(s.lastUsed)].filter(Boolean).join(', ')})`);
  }
  if (n > show) lines.push(`  and ${n - show} more`);
  return lines;
}

export interface LocalMatch { project: string; lastUsed: number; snippet: string }
export interface LocalSearch { matches: LocalMatch[]; read: number; complete: boolean }

interface TextEvent { kind: string; text?: string }

/**
 * The lines of a transcript that hold every word, as text. A transcript holds
 * one message per line, so the search parses these lines alone. Returns null
 * for a word that JSON or latin1 can write in another way: then every line counts.
 */
function linesWithWords(file: string, words: readonly string[]): string | null {
  if (words.some((w) => !/^[\w.:/@#+-]+$/.test(w))) return null;
  const bytes = readFileSync(file);
  // latin1 keeps one character per byte, so a position here is a position in the file.
  const low = bytes.toString('latin1').toLowerCase();
  if (!words.every((w) => low.includes(w))) return '';
  const found: string[] = [];
  let begin = 0;
  for (const line of low.split('\n')) {
    if (words.every((w) => line.includes(w))) found.push(bytes.toString('utf8', begin, begin + line.length));
    begin += line.length + 1;
  }
  return found.join('\n');
}

/** The largest transcript that the search opens. */
const MAX_SCAN_BYTES = 64_000_000;

/**
 * Search the newest sessions for one message that holds every word. Stops at
 * `limit` matches or at the time budget, and says how many sessions it read.
 */
export function searchLocal(
  query: string,
  sessions: readonly LocalSession[],
  o: {
    readEvents: (s: LocalSession) => readonly TextEvent[];
    /** The messages in some lines of this transcript, or null when the tool needs the whole file. */
    readText?: (s: LocalSession, lines: string) => readonly TextEvent[] | null;
    redact: (text: string) => string;
    limit?: number; budgetMs?: number; maxFileBytes?: number; now?: () => number;
  },
): LocalSearch {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const out: LocalSearch = { matches: [], read: 0, complete: true };
  if (!words.length) return out;
  const now = o.now ?? (() => performance.now());
  const limit = o.limit ?? 3;
  const budget = o.budgetMs ?? 4000;
  const maxBytes = o.maxFileBytes ?? 16_000_000;
  const start = now();
  // Transcript files first. One session of a database took 3.3 s to read on a
  // history of 17,000 sessions, and that left time for 23 sessions in all.
  const inDatabase = (x: LocalSession) => Number(!x.fullPath?.endsWith('.jsonl'));
  for (const s of [...sessions].sort((a, b) => inDatabase(a) - inDatabase(b) || (b.mtime ?? 0) - (a.mtime ?? 0))) {
    if (out.matches.length >= limit) break;
    if (now() - start >= budget) { out.complete = false; break; }
    try {
      let events: readonly TextEvent[] | null = null;
      if (s.fullPath?.endsWith('.jsonl')) {
        const size = statSync(s.fullPath).size;
        if (size > MAX_SCAN_BYTES) { out.complete = false; continue; }
        const lines = linesWithWords(s.fullPath, words);
        if (lines === '') { out.read++; continue; }
        if (lines !== null) events = o.readText?.(s, lines) ?? null;
        if (!events && size > maxBytes) { out.complete = false; continue; }
      }
      events ??= o.readEvents(s);
      out.read++;
      for (const e of events) {
        if ((e.kind !== 'user' && e.kind !== 'assistant_text') || !e.text) continue;
        const low = e.text.toLowerCase();
        if (!words.every((w) => low.includes(w))) continue;
        // Redact the whole message first: a cut through a key leaves a part that no rule knows.
        const safe = o.redact(e.text);
        const at = Math.max(0, safe.toLowerCase().indexOf(words[0]));
        const from = Math.max(0, at - 50);
        out.matches.push({
          project: projectName(s.projectPath), lastUsed: s.mtime ?? 0,
          snippet: oneLine(`${from > 0 ? '…' : ''}${safe.slice(from, from + 400)}`, 140),
        });
        break;
      }
    } catch { /* a session that cannot be read has no match */ }
  }
  return out;
}

export function searchLines(query: string, r: LocalSearch): string[] {
  const scope = `${r.read} session${r.read === 1 ? '' : 's'}`;
  if (!r.matches.length) return [`No match for "${oneLine(query, 60)}" in ${r.complete ? '' : 'the first '}${scope}${r.complete ? '' : ' searched'}.`];
  return r.matches.map((m) => `  ${[oneLine(m.project, 30), m.lastUsed ? day(m.lastUsed) : ''].filter(Boolean).join(', ')}: ${m.snippet}`);
}
