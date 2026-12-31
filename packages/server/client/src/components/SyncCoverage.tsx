/**
 * What this server holds: the conversations of each AI tool, and the other
 * kinds of record. A person who synced checks here that everything arrived.
 */
import { useEffect, useState } from 'react';
import { TOOL_MAP } from '../services/tools';
import { getMemoryStatus, type MemoryStatus } from '../services/api';

/** The kinds of record, in the order of the list. */
const TYPE_LABELS: Array<[string, string]> = [
  ['plan', 'Plans'], ['task', 'Tasks'], ['claude_md', 'Instruction files'], ['history', 'Commands'],
  ['paste', 'Pasted texts'], ['diary', 'Diary notes'], ['skill', 'Skills'], ['mcp', 'MCP servers'],
  ['command', 'Slash commands'], ['agent', 'Agents'], ['hook', 'Hooks'], ['plugin', 'Plugins'],
];

export default function SyncCoverage({ sessions, arriving }: {
  /** The newest session count. */
  sessions: number;
  /** True while a computer sends its history. */
  arriving?: boolean;
}) {
  const [memory, setMemory] = useState<MemoryStatus | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let on = true;
    getMemoryStatus().then((m) => { if (on) setMemory(m); }).catch(() => { if (on) setFailed(true); });
    return () => { on = false; };
  }, []);

  if (failed) return <p className="cr-note-p">The server did not answer. Reload the page to try again.</p>;
  if (!memory) return <p className="cr-note-p">Loading…</p>;

  const byTool = Object.entries(memory.bySourceAndTool?.session || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const most = byTool[0]?.[1] ?? 1;
  const kinds = TYPE_LABELS.map(([key, label]) => ({ key, label, n: memory.bySourceType[key]?.items || 0 })).filter((t) => t.n > 0);
  const tools = TOOL_MAP as Record<string, { color: string; label: string } | undefined>;

  return (
    <>
      <p className="cr-note-p">
        <strong>{sessions.toLocaleString()} conversations</strong>{arriving ? ', and more arrive now' : ''}
      </p>
      <div className="cr-rows" style={{ marginTop: 6 }}>
        {byTool.map(([tool, n]) => (
          <div key={tool} className="cr-row" style={{ minHeight: 0 }}>
            <b>{tools[tool]?.label ?? tool}</b><em>{n.toLocaleString()}</em>
            <u><i style={{ width: `${(n / most) * 100}%` }} /></u>
          </div>
        ))}
      </div>
      {kinds.length > 0 && (
        <dl className="cr-figs" style={{ marginTop: 6 }}>
          {kinds.map((t) => <div key={t.key}><dt>{t.label}</dt><dd>{t.n.toLocaleString()}</dd></div>)}
        </dl>
      )}
    </>
  );
}
