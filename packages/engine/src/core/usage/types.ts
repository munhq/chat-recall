/**
 * Token usage read from the files of each AI tool.
 *
 * A usage record is one reply of a model. A bucket is the sum of the replies of
 * one hour for one session, origin, account, tool, provider and model. The
 * collector sends buckets, so no message id and no text leaves the machine.
 */
import type { AiTool } from '../tool-backend.js';

/** One reply of a model. The four token counts do not overlap. */
export interface UsageRecord {
  /** Identifies the reply inside its tool. A copy of the reply has the same key. */
  key: string;
  /** Time of the reply in epoch ms. */
  ts: number;
  /** The service that ran the model, when the tool records it. */
  provider: string;
  model: string;
  /** Input tokens that came from no cache. */
  input: number;
  /** Output tokens, with the reasoning tokens. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `output` that was reasoning. */
  reasoning: number;
  /** The account of the reply, when the file names it. The source gives it otherwise. */
  account?: UsageAccount;
  /** The id that chat-recall gives the session. A subagent of Claude has the id of its session. */
  session?: string;
  origin?: UsageOrigin;
  /** The project path of the session, when the read asked for it. It stays on this machine: a bucket has no such field. */
  project?: string;
}

/** Who started the work: a person, a session for its subagent, or a script. '' when the files do not say. */
export type UsageOrigin = '' | 'person' | 'subagent' | 'script';

/** An account of a tool. The id has the form of `sourceId()`, or is '' when no file names the account. */
export interface UsageAccount { id: string; name: string }

/** Where to continue in an append-only file. */
export interface FileCursor {
  offset: number;
  size: number;
  /** The account that the lines before `offset` name. */
  owner?: string;
}
export type FileCursors = Record<string, FileCursor>;

export interface ReadUsageOpts {
  /** Read the replies from this time on (epoch ms). */
  sinceMs: number;
  /** The next read starts at this time. A reader can store the place in `cursors`. */
  nextSinceMs: number;
  /** The cursors of the last read, by path. The reader writes the new ones to `nextCursors`. */
  cursors: FileCursors;
  nextCursors: FileCursors;
  /** Give each record its project path. */
  projects?: boolean;
}

/** The usage of one tool. A source is one home of the tool, which is one account. */
export interface UsageReader {
  readonly tool: AiTool;
  /** The paths of the sources, equal to the paths of `discoverSessionSources()`. */
  sources(): string[];
  read(source: string, opts: ReadUsageOpts): AsyncIterable<UsageRecord>;
  /** The tool keeps one total for each session, so each read covers all time. */
  readonly wholeSessions?: boolean;
}

export interface UsageBucket {
  /** Start of the hour, epoch ms, UTC. */
  hour: number;
  /** Id of the account, '' when the files do not name it. */
  accountId: string;
  /** Name of the account, for example `claude-work`. */
  account: string;
  tool: AiTool;
  session: string;
  origin: UsageOrigin;
  provider: string;
  model: string;
  replies: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** A token count from a file: a finite number of zero or more. */
export function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

export function text(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export type Json = Record<string, any>;

/** The object of one line, or null for a half line. */
export function parseJson(line: string): Json | null {
  try {
    const v = JSON.parse(line);
    return v && typeof v === 'object' ? v as Json : null;
  } catch { return null; }
}
