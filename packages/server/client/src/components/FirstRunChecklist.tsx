/**
 * The four steps of a new account, with their live state. Home shows it until
 * the first search finds something. An open step carries the command that
 * closes it, and the last one carries example searches from the projects of
 * this account.
 *
 * The rules are in services/first-run.ts, which has its own tests.
 */

import { useState } from 'react';
import { Button, Icon, Plate } from './primitives';
import { deriveFirstRun, firstRunDone, firstRunSearchExamples, type FirstRunInput } from '../services/first-run';

export interface FirstRunChecklistProps extends FirstRunInput {
  /** Jump to the search view with this query. */
  onSearch?: (query: string) => void;
}

export default function FirstRunChecklist({ devices, sessions, tools, firstRecallAt, projects, onSearch }: FirstRunChecklistProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const items = deriveFirstRun({ devices, sessions, tools, firstRecallAt, projects });
  if (firstRunDone(items)) return null;

  // An example search needs something to find.
  const examples = sessions > 0 ? firstRunSearchExamples(projects) : [];

  const copyCommand = async (key: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedKey(key);
      setStatusMsg(`Copied ${cmd} to clipboard`);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
    } catch {
      setStatusMsg('Could not copy automatically. Select the command and press Ctrl+C.');
    }
  };

  const open = items.filter((i) => i.state !== 'done').length;
  return (
    <Plate id="first-run-checklist" className="cr-firstrun" title="Set up Chat Recall" tools={<span className="cr-annot">{items.length - open} of {items.length} done</span>}>
      <div className="cr-sr-only" role="status" aria-live="polite">{statusMsg}</div>
      <ol className="cr-rows">
        {items.map((item) => {
          const done = item.state === 'done';
          return (
            <li key={item.key} className="cr-step" data-done={done ? '' : undefined}>
              <span className="cr-step-mark" aria-label={done ? 'Done' : 'Open'} role="img">{done && <Icon name="check" size={15} strokeWidth={3} />}</span>
              <span style={{ minWidth: 0 }}>
                <b>{item.title}</b>
                <small>{item.value}</small>
              </span>
              {!done && (item.command !== null ? (
                <span className="cr-step-cmd">
                  <code>{item.command}</code>
                  <Button size="sm" onClick={() => void copyCommand(item.key, item.command!)} aria-label={`Copy ${item.command}`}>
                    {copiedKey === item.key ? 'Copied' : 'Copy'}
                  </Button>
                </span>
              ) : (
                <span className="cr-step-cmd">
                  {examples.length === 0 ? <small>First sync your conversations.</small> : examples.map((q) => (
                    <Button key={q} size="sm" icon="search" onClick={onSearch ? () => onSearch(q) : undefined} disabled={!onSearch} style={{ whiteSpace: 'normal', textAlign: 'left' }}>
                      {q}
                    </Button>
                  ))}
                </span>
              ))}
            </li>
          );
        })}
      </ol>
    </Plate>
  );
}
