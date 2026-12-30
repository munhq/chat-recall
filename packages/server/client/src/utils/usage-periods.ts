/** Hours, days and weeks of the reader's own time zone, and the short form of a token count. */
export type UsagePeriod = 'hour' | 'day' | 'week';

const HOUR_MS = 3_600_000;

/** The start of the period that holds `at`. A week starts on Monday, as in the server. */
export function periodStart(by: UsagePeriod, at: number): number {
  const d = new Date(at);
  if (by === 'hour') return d.setMinutes(0, 0, 0);
  d.setHours(0, 0, 0, 0);
  if (by === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** The starts of the last `count` periods, oldest first. Days follow the calendar, so a clock change adds no gap. */
export function periodStarts(by: UsagePeriod, count: number, now: number): number[] {
  const last = periodStart(by, now);
  return Array.from({ length: count }, (_, i) => {
    const back = count - 1 - i;
    if (by === 'hour') return last - back * HOUR_MS;
    const d = new Date(last);
    d.setDate(d.getDate() - back * (by === 'week' ? 7 : 1));
    return d.getTime();
  });
}

/** Puts each value into the last period that starts at or before it. */
export function fillPeriods<T extends { at: number }>(starts: number[], values: T[]): Array<{ at: number; value: T | null }> {
  const out = starts.map((at) => ({ at, value: null as T | null }));
  let i = 0;
  for (const v of [...values].sort((a, b) => a.at - b.at)) {
    if (starts.length === 0 || v.at < starts[0]) continue;
    while (i + 1 < starts.length && starts[i + 1] <= v.at) i++;
    out[i].value = v;
  }
  return out;
}

export function periodLabel(by: UsagePeriod, at: number, long = false): string {
  const d = new Date(at);
  const day = d.toLocaleDateString(undefined, { ...(long ? { weekday: 'short' } : {}), day: 'numeric', month: 'short' });
  if (by === 'hour') return `${day}, ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  return by === 'week' && long ? `Week of ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : day;
}

/** 999, 1.5K, 2.3M, 207B. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  let v = n;
  let unit = '';
  for (const u of ['K', 'M', 'B', 'T']) {
    v /= 1000;
    unit = u;
    if (Number(v.toPrecision(3)) < 1000) break;
  }
  return `${v < 100 ? Number(v.toFixed(1)) : Math.round(v)}${unit}`;
}

/** The top of the axis: 1, 2, 2.5 or 5 times a power of ten, at or above the largest value. */
export function axisTop(max: number): number {
  if (!(max > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return (([1, 2, 2.5, 5].find((m) => m * p >= max)) ?? 10) * p;
}
