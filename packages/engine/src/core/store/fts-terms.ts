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

/**
 * The sample of one viewer, kept for an hour. After the hour the old sample
 * answers while the new one loads, so one search in the life of a process waits.
 */
export function cachedSample(key: string, load: () => Promise<WordSample>, now = Date.now()): Promise<WordSample> {
  const hit = samples.get(key);
  if (hit && now - hit.at < SAMPLE_TTL_MS) return hit.value;
  const value = load();
  if (hit) {
    // Callers during the load read the old sample, and a failed load keeps it.
    hit.at = now;
    value.then(() => samples.set(key, { at: now, value }), () => {});
    return hit.value;
  }
  if (samples.size >= SAMPLE_CACHE_MAX) samples.delete(samples.keys().next().value!);
  samples.set(key, { at: now, value });
  value.catch(() => samples.delete(key));
  return value;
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
const START_MARGIN = 3;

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

/**
 * A start time for a search with many matches, or undefined when the search reads the matches of all times.
 *
 * The rank takes the newest `cap` matches, and the search index holds the time of each chunk, so with a start time the
 * search reads no older match from the table (#95). `all` is true when a match holds every word. An unknown word is a
 * stop word or a rare one, and it does not count. The estimate can be too high, so the caller reads all times when fewer
 * than `cap` matches come back.
 */
export function startTime(words: string[], all: boolean, sample: WordSample, cap = FTS_RANK_CAP): number | undefined {
  const rows = words.map((word) => wordRows(sample, word)).filter((n) => n > 0);
  if (!rows.length) return undefined;
  const matches = all ? Math.min(...rows) : Math.max(...rows);
  const percent = Math.ceil((100 * START_MARGIN * cap) / matches);
  return percent <= 50 ? sample.times[percent - 1] : undefined;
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
