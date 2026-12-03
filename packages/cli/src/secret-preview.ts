/**
 * Before the sign-in, `init` reads the newest transcripts on the disk with the
 * same redactor the sync applies, and says how many of them hold a password or
 * a key. The person learns what the upload removes before anything leaves the
 * machine.
 *
 * ── A time budget ───────────────────────────────────────────────────────────
 *
 * The redactor reads about 23 MB/s of transcript (measured on 214 MB of Claude
 * Code sessions: 9.3 s). A history of several GB would hold `init` for minutes,
 * so the read stops at a time budget, newest session first, and the result
 * names how many sessions it read. The line on the screen never claims more
 * than that.
 *
 * Only transcripts that are one file per session (`.jsonl`) are read. A tool
 * that keeps all sessions in one database is counted by the sync, not here.
 */
import { readFileSync, statSync } from 'node:fs';

export interface SecretPreview {
  /** Sessions read. */
  checked: number;
  /** Of those, sessions with at least one password or key. */
  withSecrets: number;
  /** Passwords and keys found in all. */
  found: number;
  /** Every eligible session was read inside the budget. */
  complete: boolean;
}

export interface SecretPreviewOptions {
  /** Stop starting new files after this many milliseconds. Default 2000. */
  budgetMs?: number;
  /** Skip a file larger than this. Default 16 MB: one such file alone is most of the budget. */
  maxFileBytes?: number;
  /** Counts the secrets of one text. Default: the sync redactor. */
  count?: (text: string) => number;
  now?: () => number;
}

/** Reads the newest session files until the budget ends. Never throws. */
export async function previewSecrets(
  sessions: Array<{ fullPath?: string; mtime?: number }>,
  o: SecretPreviewOptions = {},
): Promise<SecretPreview> {
  const budget = o.budgetMs ?? 2000;
  const maxBytes = o.maxFileBytes ?? 16_000_000;
  const now = o.now ?? (() => performance.now());
  const count = o.count ?? (await defaultCounter());
  const seen = new Set<string>();
  const files = sessions
    .filter((s): s is { fullPath: string; mtime?: number } => typeof s.fullPath === 'string' && s.fullPath.endsWith('.jsonl'))
    .filter((s) => (seen.has(s.fullPath) ? false : (seen.add(s.fullPath), true)))
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
  const out: SecretPreview = { checked: 0, withSecrets: 0, found: 0, complete: true };
  const start = now();
  for (const f of files) {
    if (now() - start >= budget) { out.complete = false; break; }
    try {
      if (statSync(f.fullPath).size > maxBytes) { out.complete = false; continue; }
      const n = count(readFileSync(f.fullPath, 'utf8'));
      out.checked++;
      if (n > 0) { out.withSecrets++; out.found += n; }
    } catch { /* an unreadable file is not counted */ }
  }
  return out;
}

async function defaultCounter(): Promise<(text: string) => number> {
  const { redactSecrets } = await import('@chat-recall/engine/core/secret-redactor.js');
  return (text) => {
    const c = { redactions: 0 };
    redactSecrets(text, { force: true, count: c });
    return c.redactions;
  };
}

/** The line `init` prints, or null when nothing was read. */
export function secretPreviewLine(p: SecretPreview): string | null {
  if (p.checked === 0) return null;
  const scope = p.complete ? `${p.checked} session${p.checked === 1 ? '' : 's'}` : `your ${p.checked} newest sessions`;
  if (p.withSecrets === 0) return `No passwords or keys found in ${scope}.`;
  const keys = `${p.found} password${p.found === 1 ? '' : 's'} or key${p.found === 1 ? '' : 's'}`;
  return `${p.withSecrets} of ${scope} ${p.withSecrets === 1 ? 'holds' : 'hold'} ${keys}. They are removed before upload.`;
}
