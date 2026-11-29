/**
 * The CPU-bound work on a session too large to hold in memory: the secret scan
 * and the redacted raw archive, both read from disk a piece at a time.
 *
 * The worker thread (scan-worker.ts) and the main thread (the fallback when the
 * pool is off) run these same functions, so the result does not depend on which
 * thread ran them. Each of them reads the session itself, so a task carries an
 * id and small options, and only findings or the path of a temp file come back.
 * A session of any size then costs the main thread one message in and one out.
 */
import '@chat-recall/engine/core/backends/index.js'; // register the tool backends
import { getBackendForId } from '@chat-recall/engine/core/tool-backend.js';
import { resolveSessionContentGroups } from '@chat-recall/engine/core/live-session-scan.js';
import { scanTextForFindings } from '@chat-recall/engine/core/secret-redactor.js';
import { scanTenantRules } from '@chat-recall/engine/core/secret-scanner.js';
import { dropFuzzyFindings } from '@chat-recall/engine/core/secret-precision.js';
import type { SessionRef } from '@chat-recall/engine/core/tool-backend.js';
import { writeArchiveFile, type ArchiveFile, type ArchiveSource } from './raw-archive-parts.js';
import { yieldToEventLoop } from './yield-loop.js';

/** The part of a session reference these functions read. */
export type SessionHandle = Pick<SessionRef, 'prefixedId' | 'rawId' | 'toolId'> & { mtime?: number };

export interface SessionFinding {
  session_id: string;
  detector: string;
  rule: string;
  line: number;
  preview: string;
}

/** Bytes of transcript one chunk of a chunked sync carries: the head of an
 *  oversized FULL sync, each append, and each piece of the secret scan. */
export const SYNC_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Secret findings for a whole transcript, read one chunk at a time.
 *
 * A chunked session never holds its full text, so it cannot use the one-pass
 * scan of the in-memory build. Line numbers are absolute: each chunk's
 * findings are shifted by the lines of the chunks before it. A line longer
 * than a chunk is skipped by the reader, and it counts as one line.
 */
export async function scanTranscriptFindingsChunked(
  ref: SessionHandle,
  tenantRules?: Array<{ name: string; regex: string }>,
): Promise<SessionFinding[]> {
  const backend = getBackendForId(ref.prefixedId);
  const findings: SessionFinding[] = [];
  if (!backend?.readFromOffset) return findings;
  let offset = 0;
  let lineBase = 0;
  for (;;) {
    // Each chunk is a scan of 8 MB of text, and readFromOffset settles without a wait for I/O,
    // so without this turn the chunks of a 150 MB session ran as one block of 7 s.
    await yieldToEventLoop();
    const chunk = await backend.readFromOffset(ref.prefixedId, offset, SYNC_CHUNK_BYTES);
    if (chunk.newOffset <= offset) break;
    offset = chunk.newOffset;
    if (chunk.skippedBytes) { lineBase += 1; continue; }
    try {
      for (const f of scanTextForFindings(chunk.text)) {
        findings.push({ session_id: ref.prefixedId, detector: 'builtin', rule: f.rule, line: lineBase + f.line, preview: f.preview });
      }
      if (tenantRules && tenantRules.length > 0) {
        for (const f of scanTenantRules(chunk.text, tenantRules)) {
          findings.push({ session_id: ref.prefixedId, detector: f.detector, rule: f.rule, line: lineBase + f.line, preview: f.preview });
        }
      }
    } catch { /* best-effort */ }
    for (let i = chunk.text.indexOf('\n'); i >= 0; i = chunk.text.indexOf('\n', i + 1)) lineBase++;
  }
  return dropFuzzyFindings(findings, (f) => ({ detector: f.detector, rule: f.rule }));
}

/** The files of a Claude session on disk, one file per transcript, or null when a copy lives in several homes. */
export function diskArchiveSource(ref: SessionHandle): ArchiveSource | null {
  if (ref.toolId !== 'claude') return null;
  const groups = resolveSessionContentGroups(ref.rawId);
  if (groups.length === 0 || groups.some((g) => g.paths.length !== 1)) return null;
  return {
    kind: 'disk',
    files: groups.map((g) => ({ name: g.name === 'main' ? `${ref.rawId}.jsonl` : g.name, path: g.paths[0] })),
  };
}

/** The archive source of a session that is streamed from disk, or from the rows of a database. */
export function streamedArchiveSource(ref: SessionHandle): ArchiveSource | null {
  const disk = diskArchiveSource(ref);
  if (disk) return disk;
  // A tool with a database gives its dump one row at a time, in the order and with the name of the export.
  const backend = getBackendForId(ref.prefixedId);
  if (ref.toolId === 'claude' || !backend?.iterateRawSessionLines) return null;
  return { kind: 'lines', files: [{ name: `${ref.rawId}.dump.jsonl`, lines: () => backend.iterateRawSessionLines!(ref.prefixedId) }] };
}

/**
 * Write the redacted raw archive of a streamed session to a temp file.
 * Null when the session has no source to stream from.
 */
export async function writeStreamedArchive(
  ref: SessionHandle,
  redact: (text: string) => string,
): Promise<ArchiveFile | null> {
  const source = streamedArchiveSource(ref);
  if (!source) return null;
  return writeArchiveFile(source, { tool: ref.toolId, mtime: Math.floor(ref.mtime ?? 0) || 0 }, redact);
}
