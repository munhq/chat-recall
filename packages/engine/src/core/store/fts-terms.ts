import { createHash } from 'node:crypto';
import { createLogger } from '../logger.js';

const log = createLogger('word-sample');

/**
 * Which words of a long query select the candidates of a full-text search (#60).
 *
 * A prompt of 5 words or more becomes an OR of up to 24 prefixes. One common
 * word in it matches a large part of the corpus, and `ts_rank` reads the whole
 * `tsv` of each match. The ranking query took 11,055 ms in a production trace
 * on 2026-12-27.
 *
 * A sample of the chunks gives the frequency of each word. The planner has the
 * same counts, but under row security Postgres 18.7 gave `deploy` (in 100% of
 * the chunks) and a word in 4 of 6,004 chunks the same estimate of 2%.
 */

/**
 * How many matches a search gives to `ts_rank`. The newest matches are taken
 * first: `mtime` is in the row itself, so the cut reads no `tsv`.
 */
export const FTS_RANK_CAP = 3000;

/** How many table blocks one sample reads. */
const SAMPLE_BLOCKS = 300;
const SAMPLE_TTL_MS = 60 * 60 * 1000;
const SAMPLE_CACHE_MAX = 500;

type Query = (sql: string, params: unknown[]) => Promise<any[]>;

export interface WordSample {
  /** The chunks of the viewer in the sample. */
  chunks: number;
  /** The estimate of the chunks that the viewer can search. */
  total: number;
  /** The words that 2 sampled chunks or more hold, sorted, with their counts. */
  words: string[];
  counts: number[];
  /** The time that the newest 1%, 2%, … 99% of the chunks have reached. */
  times: number[];
}

/** Read the word frequencies of the chunks that the caller can see. */
export async function sampleWords(query: Query, tenant: string): Promise<WordSample> {
  const [size] = await query(
    `SELECT LEAST(100, 100.0 * ${SAMPLE_BLOCKS} / GREATEST(1, pg_relation_size('memory_chunks') / current_setting('block_size')::int))::float8 AS percent`, []);
  const percent = Number(size.percent);
  // REPEATABLE gives the count and the words the same blocks.
  const from = `FROM memory_chunks TABLESAMPLE SYSTEM (${percent}) REPEATABLE (60) WHERE tenant = `;
  const [{ n, times }] = await query(
    `SELECT count(*)::int AS n,
            (percentile_disc(ARRAY(SELECT p / 100.0::float8 FROM generate_series(1, 99) p)) WITHIN GROUP (ORDER BY mtime DESC))::text[] AS times
       ${from}$1`, [tenant]);
  const rows = await query(
    `SELECT word, ndoc FROM ts_stat(format('SELECT tsv ${from}%L', $1::text)) WHERE ndoc > 1`, [tenant]);
  rows.sort((a, b) => (a.word < b.word ? -1 : 1));
  return {
    chunks: n,
    total: Math.round((n * 100) / percent),
    words: rows.map((r) => r.word),
    counts: rows.map((r) => Number(r.ndoc)),
    times: (times ?? []).map(Number),
  };
}

/**
 * True when a search can use the index of `tsv`.
 *
 * Under row security, Postgres puts only a LEAKPROOF operator into an index
 * condition. `@@` becomes one with `leakproof-search-operators.sql`, which a
 * superuser runs once for each database. A new database starts without it, and
 * each search then reads every chunk of the tenant.
 */
export async function searchUsesIndex(query: Query): Promise<boolean> {
  const [row] = await query(
    `SELECT p.proleakproof OR NOT row_security_active('memory_chunks') AS ok
       FROM pg_proc p WHERE p.oid = 'pg_catalog.ts_match_vq(tsvector,tsquery)'::regprocedure`, []);
  return row?.ok === true;
}

const samples = new Map<string, { at: number; value: Promise<WordSample> }>();

/** How long the shared copy of a sample lives. */
const SHARED_TTL_S = 24 * 60 * 60;

/** The Redis that the processes share (`clients.ts`). */
export interface SharedCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

const isSample = (v: any): v is { at: number; value: WordSample } =>
  Number.isFinite(v?.at) && Number.isFinite(v.value?.chunks) && Number.isFinite(v.value.total)
  && [v.value.words, v.value.counts, v.value.times].every(Array.isArray) && v.value.words.length === v.value.counts.length;

/** The shared copy, or null. A Redis that is down is a miss. */
async function readShared(shared: SharedCache, key: string): Promise<{ at: number; value: WordSample } | null> {
  try {
    const text = await shared.get(key);
    const copy = text ? JSON.parse(text) : null;
    return isSample(copy) ? copy : null;
  } catch (err) {
    log.warn({ err }, 'no word sample from Redis — this process reads its own');
    return null;
  }
}

/**
 * The sample of one viewer, kept for an hour. After the hour the old sample
 * answers while the new one loads.
 *
 * A new process takes the copy that another process put into Redis. On
 * 2027-01-01 the first search of each process read the sample from the table:
 * 513 and 614 ms of searches of 791 and 1,441 ms (#95). The name of a copy is a
 * hash, because `key` holds the address of the database.
 */
export async function cachedSample(key: string, load: () => Promise<WordSample>, now = Date.now(), shared: SharedCache | null = null): Promise<WordSample> {
  const name = `cr:words:1:${createHash('sha256').update(key).digest('hex')}`;
  const fresh = async (): Promise<WordSample> => {
    const value = await load();
    // The search does not wait for the copy, and a copy that fails is made again in an hour.
    void shared?.set(name, JSON.stringify({ at: now, value }), 'EX', SHARED_TTL_S).catch((err) => log.warn({ err }, 'the word sample is not in Redis — each new process reads its own'));
    return value;
  };
  let hit = samples.get(key);
  if (!hit) {
    if (samples.size >= SAMPLE_CACHE_MAX) samples.delete(samples.keys().next().value!);
    const first = { at: now, value: undefined as unknown as Promise<WordSample> };
    first.value = (async () => {
      const copy = shared && await readShared(shared, name);
      if (!copy) return fresh();
      first.at = copy.at;
      return copy.value;
    })();
    samples.set(key, first);
    first.value.catch(() => { if (samples.get(key) === first) samples.delete(key); });
    await first.value;
    hit = first;
  }
  if (now - hit.at >= SAMPLE_TTL_MS) {
    // Callers during the load read the old sample, and a failed load keeps it.
    hit.at = now;
    const value = fresh();
    value.then(() => samples.set(key, { at: now, value }), (err) => log.warn({ err }, 'the new word sample failed — the old one answers for an hour more'));
  }
  return hit.value;
}

/** The estimate of the chunks that hold a word with this prefix. */
function prefixRows(sample: WordSample, prefix: string): number {
  let lo = 0;
  let hi = sample.words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sample.words[mid] < prefix) lo = mid + 1; else hi = mid;
  }
  let count = 0;
  for (; lo < sample.words.length && sample.words[lo].startsWith(prefix); lo++) count += sample.counts[lo];
  return (Math.min(count, sample.chunks) * sample.total) / Math.max(1, sample.chunks);
}

/** The matches after the start time, by estimate, for each match that the rank takes. It covers a word that is rarer now. */
const START_MARGIN = 2;
/** A start time that leaves more than this share of the chunks saves too little, so the search reads all times. */
const START_MAX_PERCENT = 50;

/**
 * The estimate of the chunks that hold a word of a query, with no call to the database. The sample holds stems, and the
 * stem of an English word is most often its start ('issues' has 'issu') or has an i for its y. Zero is an unknown word.
 */
function wordRows(sample: WordSample, word: string): number {
  const own = prefixRows(sample, word) || prefixRows(sample, word.replace(/y$/, 'i'));
  if (own) return own;
  const known = new Set(sample.words);
  for (let end = word.length - 1; end >= 3; end--) {
    if (known.has(word.slice(0, end))) return prefixRows(sample, word.slice(0, end));
  }
  return 0;
}

/** The estimate of the matches of a search. `all` is true when a match holds every word. Undefined when the sample knows no word. */
export function estimatedMatches(words: string[], all: boolean, sample: WordSample): number | undefined {
  const rows = words.map((word) => wordRows(sample, word)).filter((n) => n > 0);
  if (!rows.length) return undefined;
  return all ? Math.min(...rows) : Math.max(...rows);
}

/**
 * The newest share of the chunks, in percent, that a search with many matches reads, or undefined for all times.
 * `times` of the sample holds the start time of each percent.
 *
 * The rank takes the newest `cap` matches, and the search index holds the time of each chunk, so with a start time the
 * search reads no older match from the table (#95). `all` is true when a match holds every word. An unknown word is a
 * stop word or a rare one, and it does not count. The estimate can be too high, so the caller asks `widerPercent` when
 * fewer than `cap` matches come back.
 */
export function startPercent(words: string[], all: boolean, sample: WordSample, cap = FTS_RANK_CAP): number | undefined {
  const matches = estimatedMatches(words, all, sample);
  if (matches === undefined) return undefined;
  const percent = Math.ceil((100 * START_MARGIN * cap) / matches);
  return percent <= START_MAX_PERCENT ? percent : undefined;
}

/**
 * The share to read after the newest `percent` held only `seen` matches, or undefined for all times. The count is real,
 * so it corrects the estimate. Before it, a search with a high estimate read the matches of all times: 304 ms for the
 * newest ones and then 437 ms, in a trace of 2027-01-01 (#95).
 */
export function widerPercent(percent: number, seen: number, cap = FTS_RANK_CAP): number | undefined {
  const next = Math.ceil((percent * START_MARGIN * cap) / seen);
  return next <= START_MAX_PERCENT ? next : undefined;
}

/**
 * The terms that select the candidates, in the order of the query.
 *
 * `parsed` holds each term with its text after `to_tsquery`, which has the
 * stems that the index holds. The terms enter from the rarest to the most
 * common until their matches reach the cap, so an old match of a rare word gets
 * its rank. The rarest term always stays. Terms with the same estimate stay or
 * leave together, because the sample gives them no order. A stop word has no
 * stem and matches nothing, so it leaves.
 */
export function selectiveTerms(
  parsed: Array<{ term: string; tsquery: string }>, sample: WordSample, cap = FTS_RANK_CAP,
): string[] {
  const terms = parsed.flatMap(({ term, tsquery }) => {
    const stems = [...tsquery.matchAll(/'((?:[^']|'')+)'/g)].map((m) => m[1].replace(/''/g, "'"));
    // A term with several stems needs all of them, so its rarest one bounds it.
    return stems.length ? [{ term, rows: Math.min(...stems.map((s) => prefixRows(sample, s))) }] : [];
  });
  if (sample.total <= cap) return terms.map(({ term }) => term);
  const kept = new Set<string>();
  let total = 0;
  let last = -1;
  for (const { term, rows } of [...terms].sort((a, b) => a.rows - b.rows)) {
    if (kept.size > 0 && rows !== last && total + rows > cap) break;
    kept.add(term);
    total += rows;
    last = rows;
  }
  return terms.filter(({ term }) => kept.has(term)).map(({ term }) => term);
}
