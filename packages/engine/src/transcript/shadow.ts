/**
 * Local shadow archive — the collector's own copy of the fullest-known
 * transcript for every session, so no upstream tool can destroy history we
 * once saw.
 *
 * WHY THIS EXISTS
 * ---------------
 * Claude Code 2.1.20x rewrites a session's `.jsonl` in place on `claude
 * --resume`: it keeps only the resumed continuation and discards the earlier
 * history from disk (verified 2026-07-09 — the tool keeps NO backup anywhere).
 * chat-recall's sync then re-extracts the truncated file and the shrunken
 * content replaces the server-side conversation items every viewer tab reads.
 * The server's `raw_sessions` archive is shrink-protected, but that only covers
 * content already synced — anything created between the last sync and a resume,
 * or on an offline/watcher-down/excluded machine, has no other copy.
 *
 * The shadow closes that hole locally: on every scan we compare the on-disk
 * transcript to the shadow and keep the UNION. A resume-truncated file is
 * detected (records the shadow has that the disk no longer does) and the
 * fuller merged transcript is what sync ships — the server never even sees a
 * shrink. Recovery becomes local, not a server round-trip.
 *
 * STORAGE: `~/.chat-recall/shadow/<tool>/<rawId>.gz` — one gzipped RawContainer
 * per session (same container format the raw archive and secret scan use, so it
 * round-trips through `parseTranscriptFromContainer` for every tool).
 *
 * MONOTONICITY: the shadow only ever grows. Each update writes back the merged
 * (fullest) container, so the invariant "shadow ⊇ everything we ever saw" holds
 * across resumes. Retention/size caps are a separate concern (see the incident
 * follow-ups task); at ~765MB for 10k sessions the whole corpus is sub-GB.
 */

import { gzipSync } from 'zlib';
import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, writeFileSync, renameSync, statSync, openSync, readSync, closeSync } from 'fs';
import { dirname, join } from 'path';

import { getDataDir } from '../core/paths.js';
import { readRawContainer } from './raw-stream.js';
import type { AiTool, RawSessionExport } from '../core/tool-backend.js';
import {
  buildRawContainer,
  containerSrcHash,
  type RawContainer,
} from './raw.js';

// ── Paths ────────────────────────────────────────────────────────────

/** Root of the shadow archive. Honors $CHAT_RECALL_DATA_DIR via getDataDir(). */
export function shadowRoot(): string {
  return join(getDataDir(), 'shadow');
}

/** Per-session shadow file. rawId is the tool-native id (no prefix). */
export function shadowFileFor(tool: AiTool, rawId: string): string {
  // rawId is a uuid / opaque id — safe as a filename — but guard anyway so a
  // hostile id can't escape the shadow dir.
  const safe = rawId.replace(/[^A-Za-z0-9._-]/g, '_');
  return join(shadowRoot(), tool, `${safe}.gz`);
}

// ── Read / write ─────────────────────────────────────────────────────

/** The shadow as one object, or null when there is none or it cannot be read. `maxChars` is SHADOW_MAX_BYTES by default. */
export async function readShadowContainer(tool: AiTool, rawId: string, maxChars = SHADOW_MAX_BYTES): Promise<RawContainer | null> {
  const path = shadowFileFor(tool, rawId);
  if (!existsSync(path)) return null;
  // A corrupt shadow counts as absent, and the next write replaces it. A larger one is an error, so nothing replaces it.
  return readRawContainer(createReadStream(path), maxChars);
}

/** The last change of each shadow file. A read and its write belong together, so the changes of one file run in turn. */
const changes = new Map<string, Promise<unknown>>();
function inTurn<T>(path: string, change: () => Promise<T>): Promise<T> {
  const mine = (changes.get(path) ?? Promise.resolve()).then(change, change);
  changes.set(path, mine);
  const done = () => { if (changes.get(path) === mine) changes.delete(path); };
  mine.then(done, done);
  return mine;
}

/** Atomic write (tmp + rename) so a crash mid-write can't corrupt the shadow. */
export function writeShadowContainer(tool: AiTool, rawId: string, container: RawContainer): void {
  const path = shadowFileFor(tool, rawId);
  mkdirSync(dirname(path), { recursive: true });
  const gz = gzipSync(JSON.stringify(container), { level: 6 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, gz);
  renameSync(tmp, path);
}

// ── Merge ────────────────────────────────────────────────────────────

/** Tools whose transcript is a single opaque blob rewritten wholesale (no
 *  independent per-line records to union). Everything else is line-oriented
 *  (JSONL for claude/codex/agy, one-JSON-row-per-line dump for opencode).
 *
 *  Cursor belongs here for both of its surfaces. Its CLI REWRITES the whole
 *  transcript on every resume (measured: a 5-line file became a 9-line one
 *  with the original terminator gone), and its export is regenerated from
 *  SQLite each time. Line-unioning either would resurrect superseded turns. */
export const WHOLE_FILE_TOOLS = new Set<AiTool>(['cursor']);

/** Record types that describe the session's current state (title, mode, …).
 *  Claude Code appends a new one each time the value changes. One that only
 *  the shadow holds is not lost history, so it never makes a merge recover. */
const STATE_META = new Set(['mode', 'permission-mode', 'ai-title', 'last-prompt', 'pr-link', 'summary']);

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/**
 * Identity of one transcript line. Message records carry a stable `uuid`;
 * any other line is its exact content.
 */
export function lineKey(line: string): { key: string; meta: boolean; json: boolean } {
  try {
    const o = JSON.parse(line);
    if (typeof o?.uuid === 'string' && o.uuid) return { key: `u:${o.uuid}`, meta: false, json: true };
    return { key: `h:${sha1(line)}`, meta: typeof o?.type === 'string' && STATE_META.has(o.type), json: true };
  } catch { /* non-JSON line — hash it */ }
  return { key: `h:${sha1(line)}`, meta: false, json: false };
}

export interface LineMergeResult {
  text: string;
  /** records present in the shadow that the current text no longer has —
   *  the fingerprint of a rewrite/truncation (>0 ⇒ history was recovered). */
  recovered: number;
  totalRecords: number;
}

/** True when some current line starts with this non-JSON line: the shadow
 *  caught the line while the tool was still writing it. A later merge can
 *  leave such a line inside the text, so any line is checked. */
function isHalfWritten(line: string, currentLines: readonly string[]): boolean {
  return currentLines.some((c) => c.length > line.length && c.startsWith(line));
}

/**
 * Union two line-oriented transcripts. `recovered` counts records the shadow
 * has that the current text lost — the fingerprint of a rewrite.
 *
 * A line's number in the merged text is what every reader reports as its
 * `line`, and agents pass it back to `recall_show expand_line`. So the merge
 * keeps one side's lines whole and in order:
 * - Current holds every record of the shadow: the merge is the current text.
 * - Each side holds records the other lacks: the merge is every shadow line
 *   in its order, repeats included, then the current lines the shadow lacks.
 *   The shadow's numbering is the file's numbering before the rewrite.
 *
 * The merge used to drop the shadow's state lines and collapse repeated
 * lines. On one session that took 509 lines out before a prompt, which moved
 * from line 3047 to line 2538.
 */
export function mergeLineText(shadowText: string, currentText: string): LineMergeResult {
  const shadowLines = shadowText.split('\n').filter((l) => l.trim());
  const currentLines = currentText.split('\n').filter((l) => l.trim());

  const currentKeys = new Set<string>();
  for (const l of currentLines) currentKeys.add(lineKey(l).key);

  const kept: string[] = [];
  const keptKeys = new Set<string>();
  const counted = new Set<string>();
  for (const l of shadowLines) {
    const { key, meta, json } = lineKey(l);
    if (!json && isHalfWritten(l, currentLines)) continue;
    kept.push(l);
    keptKeys.add(key);
    if (!meta && !currentKeys.has(key)) counted.add(key);
  }
  const recovered = counted.size;

  // Current holds everything the shadow did (normal append, seed-from-fuller,
  // or identical) → current is authoritative; adopt it verbatim.
  if (recovered === 0) {
    return { text: currentText.endsWith('\n') ? currentText : currentText + '\n', recovered: 0, totalRecords: currentKeys.size };
  }

  // Divergence (incl. pure truncation): every shadow line in place, then the
  // current lines the shadow lacks.
  const out = [...kept];
  const emitted = keptKeys;
  for (const l of currentLines) {
    const { key } = lineKey(l);
    if (emitted.has(key)) continue;
    out.push(l);
    emitted.add(key);
  }
  return { text: out.join('\n') + '\n', recovered, totalRecords: out.length };
}

export type ShadowStatus =
  | 'created'          // no prior shadow — current stored as-is
  | 'unchanged'        // current identical to shadow
  | 'grew'             // normal append — current is a superset of shadow
  | 'rewrite-merged'   // current LOST records the shadow had — merged to recover
  | 'unavailable'      // couldn't export the current transcript
  | 'skipped';         // live file untouched since the last snapshot — NO container

export interface ShadowMerge {
  status: ShadowStatus;
  container: RawContainer;
  /** total records the shadow had that the current file no longer did */
  recovered: number;
}

/**
 * Merge a freshly-exported container against the stored shadow, file by file
 * (matched by name). Files only one side has pass through; files both have are
 * unioned per the tool's strategy. Returns the fullest-known container.
 */
export function mergeContainer(shadow: RawContainer, current: RawContainer): ShadowMerge {
  const wholeFile = WHOLE_FILE_TOOLS.has(current.tool);
  const byName = new Map<string, { s?: string; c?: string }>();
  for (const f of shadow.files) byName.set(f.name, { s: f.text });
  for (const f of current.files) byName.set(f.name, { ...(byName.get(f.name) ?? {}), c: f.text });

  const files: RawContainer['files'] = [];
  let recovered = 0;
  let anyGrew = false;

  for (const [name, { s, c }] of byName) {
    if (s === undefined && c !== undefined) { files.push({ name, text: c }); anyGrew = true; continue; }
    if (c === undefined && s !== undefined) { files.push({ name, text: s }); recovered++; continue; } // file the rewrite dropped
    // both present
    const sText = s!, cText = c!;
    if (sText === cText) { files.push({ name, text: cText }); continue; }
    if (wholeFile) {
      // No per-line records to union — keep the larger blob (shrink protection).
      if (cText.length >= sText.length) { files.push({ name, text: cText }); anyGrew = true; }
      else { files.push({ name, text: sText }); recovered++; }
      continue;
    }
    const m = mergeLineText(sText, cText);
    files.push({ name, text: m.text });
    if (m.recovered > 0) recovered += m.recovered;
    else if (m.text.length > sText.length) anyGrew = true;
  }

  // The merged container's mtime is the newest we've seen (current wins when it
  // moved forward; never regress below the shadow's).
  const mtime = Math.max(Math.floor(current.mtime) || 0, Math.floor(shadow.mtime) || 0);
  const container: RawContainer = { v: 1, tool: current.tool, mtime, files };

  let status: ShadowStatus;
  if (recovered > 0) status = 'rewrite-merged';
  else if (anyGrew) status = 'grew';
  else status = 'unchanged';
  return { status, container, recovered };
}

// ── Orchestration ────────────────────────────────────────────────────

/**
 * Version of mergeLineText's output. The srcHash fast path returns a stored
 * shadow without merging again, so a shadow that an older merge wrote stayed
 * as that merge left it while the file was unchanged. Version 1 dropped lines
 * (see mergeLineText): one shadow held 2594 lines of a 2942-line file, and
 * every sync shipped it. Raise this whenever the merge's output changes.
 */
export const SHADOW_MERGE_VERSION = 2;

/**
 * Maximum uncompressed bytes allowed in a shadow read/merge/snapshot.
 * Matches `FULL_BUILD_MAX_BYTES` in `packages/cli/src/sync-client.ts` (12 MB default).
 * Larger sessions use the streaming/chunked path in `sync-client.ts`; pulling them
 * through `snapshotShadow` or `updateShadow` decompresses and merges hundreds of MB
 * in anonymous memory (1.69 GB observed on a 114 MB session / 64 MB .gz shadow).
 */
export const SHADOW_MAX_BYTES =
  Math.max(8, parseInt(process.env.CHAT_RECALL_FULL_BUILD_MAX_MB || '12', 10)) * 1024 * 1024;

export interface ShadowUpdate {
  status: ShadowStatus;
  sessionId: string;
  tool: AiTool;
  /** The fullest-known container (post-merge) — what sync should ship. Absent
   *  only when status is 'unavailable' AND no prior shadow existed. */
  container: RawContainer | null;
  recovered: number;
  path: string;
}

/**
 * Bring the shadow for one session up to date and return the fullest-known
 * container. Detects (and repairs) resume-truncation as a side effect.
 *
 * Best-effort by contract: any failure returns 'unavailable' rather than
 * throwing — the caller falls back to the live disk file, exactly as before
 * the shadow existed. It must never make a sync worse than no shadow at all.
 */
export async function updateShadow(
  sessionId: string,
  exp: RawSessionExport | null,
  /**
   * Container already built from `exp` by the caller.
   *
   * The sync path must hash the container BEFORE deciding whether to touch the
   * shadow at all (a content match against the ledger short-circuits the whole
   * session), so it builds one — and this function then built a second, identical
   * one from the same export. On a 47 MB transcript that is a wasted copy of
   * every byte, per session, per walk. Passing it in removes the duplicate; the
   * parameter is optional so every other caller is unchanged.
   */
  prebuilt?: RawContainer,
): Promise<ShadowUpdate> {
  return inTurn(shadowFileFor(exp?.tool ?? 'claude', sessionId), () => mergeIntoShadow(sessionId, exp, prebuilt));
}

async function mergeIntoShadow(sessionId: string, exp: RawSessionExport | null, prebuilt?: RawContainer): Promise<ShadowUpdate> {
  // The backend was already resolved by the caller (it has the export); we only
  // need the tool + raw id, both on the export. Fall back to a claude-shaped id.
  const tool: AiTool = exp?.tool ?? 'claude';
  const rawId = sessionId; // callers pass the tool-native id
  const path = shadowFileFor(tool, rawId);

  // Never decompress or merge a shadow/export over the ceiling — a 64 MB .gz
  // shadow decompresses to hundreds of MB and stalls the collector in memory reclaim.
  const expBytes = exp ? exp.files.reduce((n, f) => n + f.bytes.length, 0) : 0;
  if (expBytes > SHADOW_MAX_BYTES || shadowUncompressedBytes(tool, rawId) > SHADOW_MAX_BYTES) {
    return { status: 'skipped', sessionId, tool, container: null, recovered: 0, path };
  }

  let prior: RawContainer | null;
  try { prior = await readShadowContainer(tool, rawId); }
  catch { return { status: 'unavailable', sessionId, tool, container: null, recovered: 0, path }; }

  if (!exp) {
    // Can't read the live file. If we have a shadow, that IS the fullest-known
    // state — surface it so the caller can still ship history.
    return { status: 'unavailable', sessionId, tool, container: prior, recovered: 0, path };
  }

  let current: RawContainer;
  try { current = prebuilt ?? buildRawContainer(exp); }
  catch { return { status: 'unavailable', sessionId, tool, container: prior, recovered: 0, path }; }

  const curHash = containerSrcHash(current);

  if (!prior) {
    current.srcHash = curHash;
    current.mergeVersion = SHADOW_MERGE_VERSION;
    try { writeShadowContainer(tool, rawId, current); } catch { /* disk full etc. — ship live anyway */ }
    return { status: 'created', sessionId, tool, container: current, recovered: 0, path };
  }

  // Fast path: the on-disk export is byte-identical (content, ignoring mtime) to
  // what last updated this shadow. The stored container IS the fullest-known
  // state, so return it WITHOUT the O(n) line-split + per-line SHA1 merge. This
  // is the hot path for a resume-truncated session re-evaluated repeatedly (the
  // disk stays truncated, the shadow stays full — every tick re-recovered the
  // same 1500 records before this gate) and for any mtime-only touch.
  if (prior.srcHash && prior.srcHash === curHash && prior.mergeVersion === SHADOW_MERGE_VERSION) {
    return { status: 'unchanged', sessionId, tool, container: prior, recovered: 0, path };
  }

  const merged = mergeContainer(prior, current);
  // Rewrite the shadow when its content advanced, OR when we merely need to
  // record the current srcHash (first time on a legacy shadow, or identical
  // content whose hash we hadn't stored yet) so the next tick can fast-path.
  // After that one write, an unchanged session never touches disk again.
  if (merged.status !== 'unchanged' || prior.srcHash !== curHash || prior.mergeVersion !== SHADOW_MERGE_VERSION) {
    merged.container.srcHash = curHash;
    merged.container.mergeVersion = SHADOW_MERGE_VERSION;
    try { writeShadowContainer(tool, rawId, merged.container); } catch { /* ship merged in-memory regardless */ }
  }
  return {
    status: merged.status,
    sessionId,
    tool,
    container: merged.container,
    recovered: merged.recovered,
    path,
  };
}

/**
 * Snapshot a session's CURRENT on-disk state into the shadow, resolving the
 * backend itself. This is the resume-guard entry point: the watch daemon calls
 * it the instant `~/.claude/current-resume` changes — ideally BEFORE the
 * `--resume` rewrite truncates the file — so the full pre-resume transcript is
 * preserved even if the next scan would otherwise see only the truncated file.
 *
 * Dynamic import of the backend registry keeps this module free of a static
 * cycle (tool-backend → live-scan → … → transcript), matching raw.ts.
 */
/**
 * Live-file fingerprints from the last snapshot, per raw session id.
 *
 * The resume-guard polls once a minute per active session, and 15,455 of 23,156
 * snapshots on this machine — 67% — concluded 'unchanged'. Each of those still
 * read the whole live transcript, gunzipped and JSON.parsed the whole shadow,
 * rebuilt the container and SHA-1'd every byte, only to discover nothing had
 * moved. The srcHash fast path exists but sits AFTER all of that work.
 *
 * mtime+size is the cheap version of the same question. Process-lifetime only:
 * a restart re-snapshots everything once, which is correct — we cannot know
 * what happened while we were not running.
 */
const lastLiveFingerprint = new Map<string, string>();

/** Test-only: forget the fingerprints so the next snapshot does real work. */
export function _resetShadowFingerprintsForTests(): void { lastLiveFingerprint.clear(); }

export async function snapshotShadow(
  sessionId: string,
  opts: { force?: boolean } = {},
): Promise<ShadowUpdate> {
  // Side-effect import registers the four backends before we resolve one —
  // snapshotShadow must work regardless of whether the caller already loaded
  // them (e.g. a test, or an entry point that only imports the barrel).
  await import('../core/backends/index.js');
  const { getBackendForId, getBackend } = await import('../core/tool-backend.js');
  const backend = getBackendForId(sessionId) ?? getBackend('claude');
  const rawId = backend.toRawId(sessionId);

  // Cheap pre-check: has the live file moved at all since we last looked?
  // A stat instead of a read+gunzip+parse+hash of up to tens of megabytes.
  // Only skips when a shadow already exists — a session we have never
  // snapshotted must go through, whatever its mtime says.
  const fp = liveFingerprint(backend, rawId);
  if (!opts.force && fp && lastLiveFingerprint.get(rawId) === fp) {
    return {
      status: 'skipped',
      sessionId,
      tool: backend.id,
      container: null,
      recovered: 0,
      path: shadowFileFor(backend.id, rawId),
    };
  }

  // Enforce the same ceiling as sync-client.ts BEFORE calling exportRawSession().
  // Without this, resume-guard exported 100 MB+ Claude sessions and decompressed
  // 64 MB .gz shadows straight into anonymous memory on every daemon start.
  const liveBytes = liveFileBytes(backend, rawId);
  const existingShadowBytes = shadowUncompressedBytes(backend.id, rawId);
  if (liveBytes > SHADOW_MAX_BYTES || existingShadowBytes > SHADOW_MAX_BYTES) {
    if (fp) lastLiveFingerprint.set(rawId, fp);
    return {
      status: 'skipped',
      sessionId,
      tool: backend.id,
      container: null,
      recovered: 0,
      path: shadowFileFor(backend.id, rawId),
    };
  }

  let exp: RawSessionExport | null = null;
  try { exp = backend.exportRawSession(rawId); } catch { exp = null; }
  const result = await updateShadow(rawId, exp);
  // Only remember the fingerprint once a shadow genuinely reflects this file.
  if (fp && result.status !== 'unavailable') lastLiveFingerprint.set(rawId, fp);
  return result;
}

/** `size` of a session's live file in bytes, or 0 when it cannot be determined. */
function liveFileBytes(backend: { findSession(id: string): { path: string } | null }, rawId: string): number {
  try {
    const loc = backend.findSession(rawId);
    if (!loc?.path) return 0;
    return statSync(loc.path).size;
  } catch {
    return 0;
  }
}

/** `mtime:size` of a session's live file, or '' when it cannot be determined. */
function liveFingerprint(backend: { findSession(id: string): { path: string } | null }, rawId: string): string {
  try {
    const loc = backend.findSession(rawId);
    if (!loc?.path) return '';
    const st = statSync(loc.path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/**
 * Seed the shadow from an externally-sourced container (e.g. the recovery
 * command decrypting an archived raw from the server). Merges with any existing
 * shadow so a partial server copy and a partial local copy combine. Returns the
 * merged container that is now the fullest-known state.
 */
export async function seedShadow(sessionId: string, container: RawContainer, maxChars?: number): Promise<RawContainer> {
  const tool = container.tool;
  return inTurn(shadowFileFor(tool, sessionId), async () => {
    const prior = await readShadowContainer(tool, sessionId, maxChars);
    const fullest = prior ? mergeContainer(prior, container).container : container;
    try { writeShadowContainer(tool, sessionId, fullest); } catch { /* best-effort */ }
    return fullest;
  });
}

/**
 * Uncompressed bytes of a session's shadow container, 0 if none.
 *
 * The shadow holds the fullest container known on this machine: the main
 * transcript, its subagent transcripts, and any history an upstream rewrite
 * dropped. That is what a FULL build loads, and it can be far larger than the
 * main file: a 19 MB transcript had a 42 MB shadow. The size is the gzip ISIZE
 * trailer (the last 4 bytes, the input length mod 2^32), so nothing is
 * decompressed to learn it.
 */
export function shadowUncompressedBytes(tool: AiTool, rawId: string): number {
  const path = shadowFileFor(tool, rawId);
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    if (size < 18) return 0;                     // smaller than a gzip header + trailer
    fd = openSync(path, 'r');
    const tail = Buffer.alloc(4);
    if (readSync(fd, tail, 0, 4, size - 4) !== 4) return 0;
    return tail.readUInt32LE(0);
  } catch {
    return 0;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* best-effort */ } }
  }
}

/** Bytes the shadow occupies on disk for a session (0 if none). Diagnostics. */
export function shadowSizeOnDisk(tool: AiTool, rawId: string): number {
  try { return statSync(shadowFileFor(tool, rawId)).size; } catch { return 0; }
}
