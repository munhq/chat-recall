// Charts of the app: stacked columns over time, and the rows that name each
// colour with its value.
import React from 'react';

/** The category colours, in order. Everything after the sixth is `REST`. */
export const CATEGORY = [1, 2, 3, 4, 5, 6].map((n) => `var(--cr-cat-${n})`);
export const REST = 'var(--cr-cat-0)';

export interface BarColumn {
  key: string;
  /** Text under the column. An empty text keeps the space. */
  label: string;
  /** The full reading, for a pointer and for a screen reader. */
  title: string;
  /** Text above the column, when there is room for one. */
  value?: string;
  parts: Array<{ color: string; value: number }>;
}

interface BarsProps {
  label: string;
  columns: BarColumn[];
  height?: number;
  selected?: string | null;
  /** With this, each column is a button that selects it. */
  onSelect?: (key: string) => void;
  'data-testid'?: string;
}

export function Bars({ label, columns, height = 170, selected = null, onSelect, 'data-testid': testId }: BarsProps) {
  const total = (c: BarColumn) => c.parts.reduce((a, p) => a + p.value, 0);
  const max = Math.max(1, ...columns.map(total));
  return (
    <div className="cr-bars" role="group" aria-label={label} data-testid={testId} data-dense={columns.length > 14 ? '' : undefined}>
      {columns.map((c) => {
        const sum = total(c);
        const body = (
          <>
            {c.value !== undefined && <b>{c.value}</b>}
            <span className="cr-bars-s" style={{ height: sum > 0 ? Math.max(3, (sum / max) * height) : 2 }}>
              {c.parts.filter((p) => p.value > 0).map((p, i) => (
                <i key={i} style={{ flex: `${p.value} 0 0`, background: p.color }} />
              ))}
            </span>
            <span className="cr-bars-l">{c.label || '\u00a0'}</span>
          </>
        );
        const dim = selected !== null && selected !== c.key;
        return onSelect ? (
          <button key={c.key} type="button" title={c.title} aria-label={c.title} aria-pressed={selected === c.key} data-dim={dim ? '' : undefined} onClick={() => onSelect(c.key)}>
            {body}
          </button>
        ) : (
          <div key={c.key} title={c.title} role="img" aria-label={c.title}>{body}</div>
        );
      })}
    </div>
  );
}

export interface LegendRow {
  key: string;
  color: string;
  name: React.ReactNode;
  value: React.ReactNode;
  note?: React.ReactNode;
  side?: React.ReactNode;
  pressed?: boolean;
  onSelect?: () => void;
}

/** The colours of a chart, each with its name and its value. */
export function Legend({ rows }: { rows: LegendRow[] }) {
  return (
    <div className="cr-legend">
      {rows.map((r) => {
        const body = (
          <>
            <i style={{ background: r.color }} />
            <b>{r.name}</b>
            <em>{r.value}</em>
            {(r.note || r.side) && <small>{r.note}</small>}
            {(r.note || r.side) && <small>{r.side}</small>}
          </>
        );
        return r.onSelect
          ? <button key={r.key} type="button" aria-pressed={r.pressed} onClick={r.onSelect}>{body}</button>
          : <div key={r.key}>{body}</div>;
      })}
    </div>
  );
}
