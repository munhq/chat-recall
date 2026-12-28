/**
 * The messages of one transcript file, from its lines in order, with a fixed
 * amount of text in memory.
 *
 * A tool result comes in a later line than its call, so a message with an open call
 * waits for the result. It waits for at most WINDOW_CHARS of lines, and then leaves
 * without it. A caller that takes the messages after each line holds that window.
 */
import type { CanonicalEvent } from '../core/tool-backend.js';
import { tryGetBackend } from '../core/tool-backend.js';
import type { TranscriptMessage } from './types.js';
import { MessageBuilder } from './claude.js';
import { codexLineHandler } from './codex.js';
import { openCodeLineHandler } from './raw.js';
import { EventMessageBuilder } from './from-events.js';

/** Characters of lines that a message waits for the results of its calls. */
export const WINDOW_CHARS = 8 * 1024 * 1024;

export interface LineCuts {
  /** The cut of each tool input, tool result and thinking body. */
  cut?: (v: unknown) => unknown;
  /** The cut of the text of each message. */
  cutText?: (v: unknown) => unknown;
}

interface Parser {
  messages: TranscriptMessage[];
  add(line: number, text: string, position: number): void;
  /** Whether a later line can still change this message. A message with an open call always waits. */
  open?(m: TranscriptMessage): boolean;
  release?(gone: readonly TranscriptMessage[], floor: number): void;
  /** Whether the results of calls come in later lines. */
  results: boolean;
}

function parserFor(tool: string, mtime: number, cuts: LineCuts): Parser | null {
  if (tool === 'claude') {
    const builder = new MessageBuilder(undefined, cuts.cut, cuts.cutText);
    return {
      messages: builder.messages, results: true,
      add(line, text, position) {
        if (!text.trim()) return;
        let obj: unknown;
        try { obj = JSON.parse(text); } catch { return; }
        builder.position = position;
        builder.add(line, obj);
      },
      release: (gone, floor) => builder.release(gone, floor),
    };
  }
  if (tool === 'codex') {
    const messages: TranscriptMessage[] = [];
    return { messages, results: false, add: codexLineHandler(messages, cuts) };
  }
  if (tool === 'opencode') {
    const messages: TranscriptMessage[] = [];
    const add = openCodeLineHandler(messages, cuts.cut, cuts.cutText);
    return { messages, results: false, add: (_line, text) => add(text) };
  }
  const reader = tryGetBackend(tool as Parameters<typeof tryGetBackend>[0])?.eventReader?.(mtime);
  if (!reader) return null;
  const builder = new EventMessageBuilder(cuts.cut, cuts.cutText);
  return {
    messages: builder.messages, results: true,
    add(_line, text) { for (const e of reader.read(text) as CanonicalEvent[]) builder.add(e); },
    open: (m) => builder.open(m),
    release: (gone) => builder.release(gone),
  };
}

/** Whether the messages of this tool can be read one line at a time. */
export function readsByLine(tool: string): boolean {
  return parserFor(tool, 0, {}) !== null;
}

export class LineMessages {
  private readonly parser: Parser;
  /** Where each held message started, in characters of lines. */
  private readonly starts: number[] = [];
  private position = 0;
  private line = 0;
  /** Messages that left with a call that had no result yet. */
  withoutResult = 0;

  constructor(tool: string, mtime: number, cuts: LineCuts = {}) {
    const parser = parserFor(tool, mtime, cuts);
    if (!parser) throw new Error(`the sessions of ${tool} are not read by line`);
    this.parser = parser;
  }

  /** Read the next line. `text` is null for a line that is too long to parse. */
  add(text: string | null): void {
    this.line++;
    if (text === null) { this.parser.add(this.line, '', this.position); return; }
    this.position += text.length;
    this.parser.add(this.line, text, this.position);
    while (this.starts.length < this.parser.messages.length) this.starts.push(this.position);
  }

  /** Take the messages that no later line changes. `all` takes the rest, at the end of the file. */
  take(all = false): TranscriptMessage[] {
    const { messages, results } = this.parser;
    const floor = this.position - WINDOW_CHARS;
    let n = 0;
    for (; n < messages.length; n++) {
      if (all) continue;
      const waits = (results && messages[n].toolCalls?.some((c) => c.result === undefined)) || this.parser.open?.(messages[n]);
      if (!waits) continue;
      if (this.starts[n] >= floor) break;
      this.withoutResult++;
    }
    if (n === 0) return [];
    this.starts.splice(0, n);
    const gone = messages.splice(0, n);
    this.parser.release?.(gone, floor);
    return gone;
  }
}
