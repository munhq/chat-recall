/**
 * The merge of two archives of one session, with one line of them in memory.
 *
 * mergeContainer (shadow.ts) makes the same merge from two objects. This file gives
 * the same JSON for archives of any size: it keeps a hash for each line, and it reads
 * an archive again for each file that both sides changed.
 */
import { createHash, type Hash } from 'node:crypto';
import { gzipWritten, scanArchive, unescapeLine, type ArchiveBytes, type ArchiveHeader, type ArchiveOutput, type ArchiveToken } from './raw-stream.js';
import { lineKey, WHOLE_FILE_TOOLS } from './shadow.js';

/** Characters of lines that are not JSON, which the merge compares with each line of the other side. */
const TORN_MAX_CHARS = 4 * 1024 * 1024;

interface FileFacts {
  chars: number;
  hash: string;
  /** Each key, and whether its record describes only the state of the session. */
  keys: Map<string, boolean>;
  /** Lines that are not JSON: the tool was perhaps still writing them. */
  torn: Set<string>;
  /** The keys of the lines that are too long to parse, in order. */
  long: string[];
}

/** The side that gives the text of a file: `same` copies the new side byte for byte. */
type Plan = 'stored' | 'current' | 'same' | 'both';

type Lines = { header: ArchiveHeader; files: Map<string, FileFacts> };

/** One line, whole or in pieces. `text` is null for a line that is too long to parse. */
interface Line { key: string; meta: boolean; json: boolean; blank: boolean; text: string | null }

/** Gives each line that ends to `on`. A long line has the hash of its escaped text as its key. */
function lineReader(on: (line: Line) => void | Promise<void>): (t: Extract<ArchiveToken, { kind: 'line' | 'long' }>) => void | Promise<void> {
  let long: Hash | null = null;
  return (t) => {
    if (t.kind === 'long') {
      long ??= createHash('sha1');
      long.update(t.escaped);
      if (!t.end) return;
      const key = `l:${long.digest('hex')}`;
      long = null;
      return on({ key, meta: false, json: true, blank: false, text: null });
    }
    const text = unescapeLine(t.escaped);
    if (!text.trim()) return on({ key: '', meta: false, json: false, blank: true, text });
    return on({ ...lineKey(text), blank: false, text });
  };
}

async function readLines(gz: ArchiveBytes, on?: (name: string, line: Line) => void): Promise<Lines | null> {
  const files: Lines['files'] = new Map();
  let name = '';
  let file!: FileFacts;
  let hash!: Hash;
  let tornChars = 0;
  const line = lineReader((l) => {
    file.chars += l.text?.length ?? 0;
    if (l.blank) return;
    file.keys.set(l.key, l.meta);
    if (l.text === null) file.long.push(l.key);
    if (!l.json && l.text !== null && (tornChars += l.text.length) <= TORN_MAX_CHARS) file.torn.add(l.text);
    on?.(name, l);
  });
  const header = await scanArchive(gz, (t) => {
    if (t.kind === 'raw') return;
    if (t.kind === 'file') {
      name = t.name;
      hash = createHash('sha1');
      file = { chars: 0, hash: '', keys: new Map(), torn: new Set(), long: [] };
      files.set(name, file);
      return;
    }
    if (t.kind === 'end') { file.hash = hash.digest('hex'); return; }
    hash.update(t.escaped);
    if (t.kind === 'long') file.chars += t.escaped.length;
    if ((t.kind === 'line' || t.end) && !t.last) { hash.update('\n'); file.chars++; }
    return line(t);
  });
  return header && { header, files };
}

/**
 * The union of the stored archive and a new one, or null when the new one holds each
 * record of the stored one, or when one of them cannot be read. `open` gives the bytes
 * of a side from their start, for each read.
 */
export async function mergedArchive(open: { stored: () => Promise<ArchiveBytes>; current: () => Promise<ArchiveBytes> }): Promise<ArchiveOutput | null> {
  const stored = await readLines(await open.stored());
  if (!stored) return null;
  // A line of the stored side that starts a line of the new side was not complete yet.
  const half = new Map<string, Set<string>>();
  const current = await readLines(await open.current(), (name, l) => {
    const torn = stored.files.get(name)?.torn;
    if (!torn?.size || l.text === null) return;
    for (const t of torn) {
      if (l.text.length <= t.length || !l.text.startsWith(t)) continue;
      (half.get(name) ?? half.set(name, new Set()).get(name)!).add(t);
    }
  });
  if (!current) return null;

  const plan = new Map<string, Plan>();
  let recovered = 0;
  for (const [name, s] of stored.files) {
    const c = current.files.get(name);
    if (!c) { plan.set(name, 'stored'); recovered++; continue; }
    if (c.hash === s.hash) { plan.set(name, 'stored'); continue; }
    if (WHOLE_FILE_TOOLS.has(current.header.tool as never)) {
      plan.set(name, c.chars >= s.chars ? 'same' : 'stored');
      if (c.chars < s.chars) recovered++;
      continue;
    }
    for (const t of half.get(name) ?? []) s.keys.delete(lineKey(t).key);
    let lost = 0;
    for (const [key, meta] of s.keys) if (!meta && !c.keys.has(key)) lost++;
    recovered += lost;
    plan.set(name, lost > 0 ? 'both' : 'current');
  }
  if (recovered === 0) return null;
  const added = [...current.files.keys()].filter((name) => !stored.files.has(name));

  return gzipWritten(async (write) => {
    const mtime = Math.max(Math.floor(current.header.mtime) || 0, Math.floor(stored.header.mtime) || 0);
    await write(`{"v":1,"tool":${JSON.stringify(current.header.tool)},"mtime":${mtime},"files":[`);
    let first = true;
    const start = (name: string) => {
      const comma = first ? '' : ',';
      first = false;
      return write(`${comma}{"name":${JSON.stringify(name)},"text":"`);
    };

    /** Write the text of the files that `wants` names: each as a `file`, or into the file that is open. */
    const copy = async (wants: (name: string) => boolean, as: 'file' | 'same' | 'current'): Promise<void> => {
      let on = false;
      let endsWithNewline = true;
      const header = await scanArchive(await open.current(), async (t) => {
        if (t.kind === 'raw') return;
        if (t.kind === 'file') { on = wants(t.name); if (on && as === 'file') await start(t.name); return; }
        if (!on) return;
        if (t.kind === 'end') {
          // mergeContainer ends the text of a merged file with a newline.
          if (as === 'file') await write('"}'); else if (as === 'current' && !endsWithNewline) await write('\\n');
          return;
        }
        const ends = t.kind === 'line' || t.end;
        if (ends && t.last) endsWithNewline = t.escaped === '';
        await write(ends && !t.last ? `${t.escaped}\\n` : t.escaped);
      });
      if (!header) throw new Error('the archive cannot be read to its end');
    };

    /** Write the lines of one file that `keep` wants, each with its newline. A long line is written in its pieces. */
    const lines = (keys: FileFacts, keep: (l: Line) => boolean) => {
      let nth = 0;
      let longKept: boolean | null = null;
      return async (t: Extract<ArchiveToken, { kind: 'line' | 'long' }>): Promise<void> => {
        if (t.kind === 'long') {
          longKept ??= keep({ key: keys.long[nth++], meta: false, json: true, blank: false, text: null });
          if (longKept) await write(t.end ? `${t.escaped}\\n` : t.escaped);
          if (t.end) longKept = null;
          return;
        }
        const text = unescapeLine(t.escaped);
        if (text.trim() && keep({ ...lineKey(text), blank: false, text })) await write(`${t.escaped}\\n`);
      };
    };

    let name = '';
    let mode: Plan = 'stored';
    let storedLines!: ReturnType<typeof lines>;
    const header = await scanArchive(await open.stored(), async (t) => {
      if (t.kind === 'raw') return;
      if (t.kind === 'file') {
        name = t.name;
        mode = plan.get(name)!;
        await start(name);
        const torn = half.get(name);
        storedLines = lines(stored.files.get(name)!, (l) => l.json || !torn?.has(l.text!));
        return;
      }
      if (t.kind === 'end') {
        if (mode === 'current' || mode === 'same') await copy((n) => n === name, mode);
        if (mode === 'both') await newLines(name);
        await write('"}');
        return;
      }
      if (mode === 'current' || mode === 'same') return;
      if (mode === 'both') return storedLines(t);
      const ends = t.kind === 'line' || t.end;
      return write(ends && !t.last ? `${t.escaped}\\n` : t.escaped);
    });
    if (!header) throw new Error('the archive cannot be read to its end');
    if (added.length > 0) await copy((n) => added.includes(n), 'file');
    await write(']}');

    /** The lines of the new side that the stored side does not have, one time each. */
    async function newLines(file: string): Promise<void> {
      const seen = new Set(stored!.files.get(file)!.keys.keys());
      const keep = lines(current!.files.get(file)!, (l) => { if (seen.has(l.key)) return false; seen.add(l.key); return true; });
      let on = false;
      const complete = await scanArchive(await open.current(), async (t) => {
        if (t.kind === 'raw' || t.kind === 'end') return;
        if (t.kind === 'file') { on = t.name === file; return; }
        if (on) await keep(t);
      });
      if (!complete) throw new Error('the archive cannot be read to its end');
    }
  });
}
