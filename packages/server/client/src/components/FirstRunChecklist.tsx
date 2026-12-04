/**
 * First-run checklist — the four steps of a new account, with live state.
 *
 * Shown at the top of Overview until the first search finds something, then
 * gone. Each open item carries the command that closes it, so the checklist
 * answers "what do I do now" without a trip to the docs. The last item holds
 * the control that finishes it: three example queries built from the account's
 * own projects, wired to the search view.
 *
 * The rules live in services/first-run.ts, not here: the same derivation is
 * tested without a browser, and e2e/first-run.spec.ts checks it end to end.
 */

import React from 'react';
import { Button, Chip, Plate, Schedule } from './primitives';
import { deriveFirstRun, firstRunDone, firstRunSearchExamples, type FirstRunInput } from '../services/first-run';

export interface FirstRunChecklistProps extends FirstRunInput {
  /** Jump to the search view with this query. */
  onSearch?: (query: string) => void;
}

export default function FirstRunChecklist({ devices, sessions, tools, firstRecallAt, projects, onSearch }: FirstRunChecklistProps) {
  const items = deriveFirstRun({ devices, sessions, tools, firstRecallAt, projects });
  // The first search is the last step, and it removes the plate. Do not render
  // a plate of four ticks: the checklist has done its job by then.
  if (firstRunDone(items)) return null;

  const examples = firstRunSearchExamples(projects);

  return (
    <Plate
      id="first-run-checklist"
      title="Set up chat-recall"
      caption="Live state of the first four steps. This plate leaves after the first search finds something."
      style={{ marginBottom: 24 }}
    >
      <Schedule
        cols={[
          { key: 'state', kind: 'rt' },
          { key: 'item', kind: 'pn', head: 'Step' },
          { key: 'value', kind: 'val', head: 'Now' },
          { key: 'cmd', kind: 'cmd', head: 'Close it with' },
        ]}
        rows={items.map((item) => ({
          id: item.key,
          cells: {
            state: <Chip kind={item.state === 'done' ? 'ok' : 'warn'} size="sm">{item.state}</Chip>,
            item: <span style={{ fontSize: 14 }}>{item.title}</span>,
            value: <span style={{ color: 'var(--cr-fg-2)', fontSize: 13 }}>{item.value}</span>,
            cmd: item.command !== null ? (
              <code style={{ fontSize: 12.5 }}>{item.command}</code>
            ) : (
              <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {examples.map((q) => (
                  <Button key={q} variant="secondary" size="sm" onClick={onSearch ? () => onSearch(q) : undefined} disabled={!onSearch}>
                    {q}
                  </Button>
                ))}
              </span>
            ),
          },
        }))}
      />
    </Plate>
  );
}
