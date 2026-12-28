/**
 * Read a raw archive one line at a time.
 *
 * An archive is one JSON object, `{v, tool, mtime, files: [{name, text}]}`, and the
 * text of a file is JSONL. A parse of the whole object needs about six bytes of heap
 * for each byte of the archive. This reader takes the gzipped bytes as a stream and
 * gives one line of one file at a time, so its memory is one line.
 */
import { createGzip } from 'node:zlib';
import { gunzipPieces, isZlibError, type GzipBytes } from '../core/gunzip-pieces.js';
import type { RawContainer } from './raw.js';
import { repairLine } from './raw.js';

/** The gzipped bytes of an archive, from its start. */
export type ArchiveBytes = GzipBytes;

/** Characters that one line can have, as the archive escapes it. A longer line is not parsed. */
export const ARCHIVE_LINE_MAX_CHARS = 16 * 1024 * 1024;

export interface ArchiveHeader { tool: string; mtime: number }

export type ArchiveToken =
  /** The text of the archive outside the file texts, as it is stored. */
  | { kind: 'raw'; text: string }
  | { kind: 'file'; name: string }
  /** One line, still escaped. `last` is the text after the last newline of the file. */
  | { kind: 'line'; escaped: string; last: boolean }
  /** A piece of a line above ARCHIVE_LINE_MAX_CHARS. The piece with `end` closes the line. */
  | { kind: 'long'; escaped: string; end: boolean; last: boolean }
  | { kind: 'end' };

const BACKSLASH = 92, QUOTE = 34, LETTER_N = 110;
/** A name or a header value is short. More than this is not an archive. */
const VALUE_MAX_CHARS = 1024 * 1024;

/** The value of an escaped line. */
export function unescapeLine(escaped: string): string {
  return escaped.includes('\\') ? JSON.parse(`"${escaped}"`) as string : escaped;
}

class ArchiveScanner {
  readonly header: Record<string, unknown> = {};
  private stack: string[] = [];
  private keys: Array<string | null> = [];
  private awaitKey = false;
  private mode: 'structure' | 'string' | 'text' = 'structure';
  private value = '';
  private literal = '';
  private carry = '';
  private line: string[] = [];
  private lineChars = 0;
  private long = false;
  private name: string | null = null;
  private files = false;
  private closed = false;

  constructor(private readonly lineMax: number) {}

  /** Whether the text that was read is one complete archive. */
  get complete(): boolean {
    return this.closed && this.mode === 'structure' && this.files && this.header.v === 1;
  }

  *push(chunk: string): Generator<ArchiveToken> {
    const s = this.carry ? this.carry + chunk : chunk;
    this.carry = '';
    let end = s.length;
    // An escape that the chunk cuts waits for the next chunk.
    if (this.mode !== 'structure' || s.includes('"')) {
      let slashes = 0;
      while (slashes < end && s.charCodeAt(end - 1 - slashes) === BACKSLASH) slashes++;
      if (slashes % 2 === 1) { this.carry = '\\'; end--; }
    }
    let i = 0;
    let rawFrom = 0;
    while (i < end) {
      if (this.mode === 'text') {
        let from = i;
        for (; i < end; i++) {
          const c = s.charCodeAt(i);
          if (c === BACKSLASH) {
            if (s.charCodeAt(i + 1) === LETTER_N) {
              yield* this.closeLine(s.slice(from, i), false);
              from = i + 2;
            }
            i++;
          } else if (c === QUOTE) {
            yield* this.closeLine(s.slice(from, i), true);
            yield { kind: 'end' };
            this.mode = 'structure';
            from = i;
            break;
          }
        }
        if (this.mode === 'text') { yield* this.extendLine(s.slice(from, end)); rawFrom = end; break; }
        rawFrom = i;
        i++;                                        // the quote that closes the text
      } else if (this.mode === 'string') {
        const from = i;
        while (i < end && s.charCodeAt(i) !== QUOTE) i += s.charCodeAt(i) === BACKSLASH ? 2 : 1;
        this.value += s.slice(from, i);
        if (this.value.length > VALUE_MAX_CHARS) throw new ArchiveFormatError('a value is too long');
        if (i >= end) break;
        i++;
        this.mode = 'structure';
        this.closeValue(unescapeLine(this.value));
      } else {
        const c = s[i++];
        if (c === '"') {
          const depth = this.stack.length;
          if (!this.awaitKey && depth === 3 && this.keys[0] === 'files' && this.stack[1] === '[' && this.keys[2] === 'text') {
            if (this.name === null) throw new ArchiveFormatError('a file has its text before its name');
            yield { kind: 'raw', text: s.slice(rawFrom, i) };
            yield { kind: 'file', name: this.name };
            this.mode = 'text';
          } else {
            this.mode = 'string';
            this.value = '';
          }
        } else if (c === '{' || c === '[') {
          if (this.closed) throw new ArchiveFormatError('text after the object');
          if (this.stack.length === 1 && c === '[' && this.keys[0] === 'files') this.files = true;
          this.stack.push(c);
          this.keys.push(null);
          this.awaitKey = c === '{';
          if (this.stack.length === 3) this.name = null;
        } else if (c === '}' || c === ']') {
          this.closeLiteral();
          if (this.stack.pop() !== (c === '}' ? '{' : '[')) throw new ArchiveFormatError('a bracket does not match');
          this.keys.pop();
          this.awaitKey = false;
          if (this.stack.length === 0) this.closed = true;
        } else if (c === ',') {
          this.closeLiteral();
          this.awaitKey = this.stack[this.stack.length - 1] === '{';
        } else if (c === ':') {
          this.awaitKey = false;
        } else if (c > ' ') {
          this.literal += c;
          if (this.literal.length > 64) throw new ArchiveFormatError('a literal is too long');
        }
      }
    }
    if (this.mode !== 'text' && rawFrom < end) yield { kind: 'raw', text: s.slice(rawFrom, end) };
  }

  private closeValue(value: unknown): void {
    const depth = this.stack.length;
    if (depth === 0) throw new ArchiveFormatError('not an object');
    if (this.awaitKey) { this.keys[depth - 1] = value as string; return; }
    if (depth === 1 && this.keys[0]) this.header[this.keys[0]] = value;
    else if (depth === 3 && this.keys[0] === 'files' && this.keys[2] === 'name') this.name = String(value);
  }

  private closeLiteral(): void {
    if (!this.literal) return;
    const text = this.literal;
    this.literal = '';
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new ArchiveFormatError('a value cannot be read'); }
    this.closeValue(value);
  }

  private *extendLine(piece: string): Generator<ArchiveToken> {
    if (!piece) return;
    this.line.push(piece);
    this.lineChars += piece.length;
    if (!this.long && this.lineChars <= this.lineMax) return;
    this.long = true;
    yield { kind: 'long', escaped: this.takeLine(), end: false, last: false };
  }

  private *closeLine(piece: string, last: boolean): Generator<ArchiveToken> {
    if (this.long || this.lineChars + piece.length > this.lineMax) {
      yield { kind: 'long', escaped: this.takeLine() + piece, end: true, last };
    } else {
      yield { kind: 'line', escaped: this.line.length ? this.takeLine() + piece : piece, last };
    }
    this.long = false;
    this.lineChars = 0;
  }

  private takeLine(): string {
    const text = this.line.length === 1 ? this.line[0] : this.line.join('');
    this.line = [];
    return text;
  }
}

class ArchiveFormatError extends Error {}

/**
 * Give each token of an archive to `on`, in order. Returns the header, or null when
 * the bytes are not one complete archive: `on` can get tokens before that is known,
 * so a caller writes nothing that it cannot take back before the first read ends.
 */
export async function scanArchive(
  gz: ArchiveBytes,
  on: (token: ArchiveToken) => void | Promise<void>,
  opts: { lineMaxChars?: number } = {},
): Promise<ArchiveHeader | null> {
  const scanner = new ArchiveScanner(opts.lineMaxChars ?? ARCHIVE_LINE_MAX_CHARS);
  try {
    for await (const piece of gunzipPieces(gz)) {
      for (const token of scanner.push(piece)) {
        const wait = on(token);
        if (wait) await wait;
      }
    }
  } catch (e) {
    if (e instanceof ArchiveFormatError || isZlibError(e)) return null;
    throw e;
  }
  if (!scanner.complete) return null;
  return { tool: String(scanner.header.tool ?? ''), mtime: Number(scanner.header.mtime) || 0 };
}

/** The largest archive, in characters of its JSON, that is read as one object. */
export const WHOLE_ARCHIVE_MAX_CHARS = 8 * 1024 * 1024;

/** The archive is larger than the caller reads as one object. */
export class ArchiveTooLargeError extends Error {
  constructor(readonly maxChars: number) { super(`the archive has more than ${maxChars} characters`); }
}

/**
 * A small archive as one object. Its memory is about six times the size of the archive,
 * so the unzip stops with ArchiveTooLargeError at `maxChars`.
 */
export async function readRawContainer(gz: ArchiveBytes, maxChars = WHOLE_ARCHIVE_MAX_CHARS): Promise<RawContainer | null> {
  const pieces: string[] = [];
  let chars = 0;
  try {
    for await (const piece of gunzipPieces(gz)) {
      chars += piece.length;
      if (chars > maxChars) throw new ArchiveTooLargeError(maxChars);
      pieces.push(piece);
    }
    const c = JSON.parse(pieces.join('')) as RawContainer;
    return c?.v === 1 && Array.isArray(c.files) ? c : null;
  } catch (e) {
    if (e instanceof SyntaxError || isZlibError(e)) return null;
    throw e;
  }
}

/** The line that a redactor before 0.7.12 broke, repaired, or null when the line needs no repair. */
export function repairedLine(fileName: string, text: string): string | null {
  return fileName.endsWith('.jsonl') && text.includes('[REDACTED:') ? repairLine(text) : null;
}

/** Gzipped JSON that is written piece by piece. `size` is the size of the JSON after the last byte. */
export interface ArchiveOutput { bytes: AsyncIterable<Buffer>; size: () => number }

/** Gzip what `produce` writes, with one piece of 256 KB in memory. */
export function gzipWritten(produce: (write: (text: string) => void | Promise<void>) => Promise<void>): ArchiveOutput {
  let size = 0;
  async function* bytes(): AsyncGenerator<Buffer> {
    const gzip = createGzip({ level: 6 });
    let held: string[] = [];
    let heldChars = 0;
    const flush = async () => {
      const text = held.join('');
      held = [];
      heldChars = 0;
      size += Buffer.byteLength(text);
      if (gzip.write(text) || gzip.destroyed) return;
      await new Promise<void>((resolve) => {
        const go = () => { gzip.off('drain', go); gzip.off('close', go); resolve(); };
        gzip.once('drain', go);
        gzip.once('close', go);
      });
    };
    const done = (async () => {
      await produce((text) => {
        if (gzip.destroyed) throw new Error('the reader of the new archive stopped');
        held.push(text);
        heldChars += text.length;
        if (heldChars >= 256 * 1024) return flush();
      });
      await flush();
      gzip.end();
    })();
    done.catch((e: Error) => gzip.destroy(e));
    try {
      for await (const chunk of gzip) yield chunk as Buffer;
      await done;
    } finally {
      gzip.destroy();
    }
  }
  return { bytes: bytes(), size: () => size };
}

/**
 * The archive with its broken lines repaired, as gzipped bytes. Every other byte of
 * the JSON stays as it is.
 */
export function repairedArchive(gz: ArchiveBytes): ArchiveOutput {
  return gzipWritten(async (write) => {
    let name = '';
    const header = await scanArchive(gz, (t) => {
      if (t.kind === 'raw') return write(t.text);
      if (t.kind === 'file') { name = t.name; return; }
      if (t.kind === 'end') return;
      let escaped = t.escaped;
      if (t.kind === 'line' && escaped.includes('[REDACTED:')) {
        const fixed = repairedLine(name, unescapeLine(escaped));
        if (fixed !== null) escaped = JSON.stringify(fixed).slice(1, -1);
      }
      const ends = t.kind === 'line' || t.end;
      return write(ends && !t.last ? `${escaped}\\n` : escaped);
    });
    if (!header) throw new Error('the archive cannot be read to its end');
  });
}
