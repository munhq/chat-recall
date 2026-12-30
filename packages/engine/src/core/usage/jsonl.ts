/** Reads the lines of transcript files that hold a given text. */
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FileCursor, ReadUsageOpts, UsageRecord } from './types.js';

export interface MatchedLine { line: string; offset: number }

/** The lines from `start` that hold one of `needles`, with the byte offset of each. */
export async function* matchingLines(path: string, needles: string[], start = 0): AsyncGenerator<MatchedLine> {
  const marks = needles.map((n) => Buffer.from(n));
  const wanted = (b: Buffer): boolean => marks.some((m) => b.includes(m));
  let held: Buffer[] = [];
  let heldBytes = 0;
  let lineStart = start;
  for await (const chunk of createReadStream(path, { start, highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(10, from); nl !== -1; nl = chunk.indexOf(10, from)) {
      const part = chunk.subarray(from, nl);
      const whole = heldBytes > 0 ? Buffer.concat([...held, part]) : part;
      if (wanted(whole)) yield { line: whole.toString('utf8'), offset: lineStart };
      lineStart += whole.length + 1;
      held = [];
      heldBytes = 0;
      from = nl + 1;
    }
    if (from < chunk.length) {
      held.push(chunk.subarray(from));
      heldBytes += chunk.length - from;
    }
  }
  // The last line has no newline while the tool still writes it. JSON.parse
  // refuses a half line, and the next read takes it.
  if (heldBytes > 0) {
    const last = Buffer.concat(held);
    if (wanted(last)) yield { line: last.toString('utf8'), offset: lineStart };
  }
}

/** Every `.jsonl` file under `root` that changed at or after `sinceMs`, oldest first. */
export function transcriptsSince(root: string, sinceMs: number, maxDepth = 6): Array<{ path: string; size: number }> {
  const found: Array<{ path: string; size: number; mtime: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) walk(path, depth + 1);
      } else if (e.name.endsWith('.jsonl')) {
        try {
          const st = statSync(path);
          if (st.mtimeMs >= sinceMs) found.push({ path, size: st.size, mtime: st.mtimeMs });
        } catch { /* the file went away during the walk */ }
      }
    }
  };
  walk(root, 0);
  return found.sort((a, b) => a.mtime - b.mtime || (a.path < b.path ? -1 : 1));
}

/** The place to continue in a file. A file that became shorter starts again. */
export function startOf(path: string, size: number, opts: ReadUsageOpts): FileCursor {
  const at = opts.cursors[path];
  return at && at.size <= size && at.offset <= size ? at : { offset: 0, size };
}

/**
 * The records of append-only files where one line holds one record.
 *
 * The cursor of a file is the first line whose record belongs to the next read.
 * A resumed session starts with copies of old replies, and their times are old
 * too, so the cursor passes them.
 */
export async function* recordsOfAppendOnlyFiles(
  root: string,
  needle: string,
  parse: (line: string, path: string) => UsageRecord | null,
  opts: ReadUsageOpts,
): AsyncGenerator<UsageRecord> {
  for (const { path, size } of transcriptsSince(root, opts.sinceMs)) {
    const start = startOf(path, size, opts).offset;
    let next = -1;
    try {
      for await (const { line, offset } of matchingLines(path, [needle], start)) {
        const rec = parse(line, path);
        if (!rec) continue;
        if (next === -1 && rec.ts >= opts.nextSinceMs) next = offset;
        if (rec.ts >= opts.sinceMs) yield rec;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (next !== -1) opts.nextCursors[path] = { offset: next, size };
  }
}
