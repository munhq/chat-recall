// What comes back in the conversations: topics, files, and work done two times.
import { useEffect, useState } from 'react';
import { getPatterns, type PatternsResponse } from '../services/api';
import { Plate, SegmentedControl } from './primitives';
import { plural, since } from './WorkParts';

type Kind = 'topics' | 'files' | 'twice';
const last = (path: string) => path.split('/').pop() || path;

export default function HomePatterns({ onSearch, onOpenSession }: { onSearch: (q: string) => void; onOpenSession: (id: string) => void }) {
  const [data, setData] = useState<PatternsResponse | null>(null);
  const [kind, setKind] = useState<Kind>('topics');
  useEffect(() => { getPatterns().then(setData).catch(() => { /* Home works without it */ }); }, []);
  if (!data) return null;
  const options = [
    { value: 'topics', label: 'Topics', n: data.topics.length },
    { value: 'files', label: 'Files', n: data.hotFiles.length },
    { value: 'twice', label: 'Done twice', n: data.redundancyPairs.length },
  ].filter((o) => o.n > 0);
  if (options.length === 0) return null;
  const now = options.some((o) => o.value === kind) ? kind : options[0].value;
  return (
    <Plate title="What you come back to" data-testid="home-patterns">
      {options.length > 1 && <SegmentedControl label="What to show" size="sm" value={now} onChange={(v) => setKind(v as Kind)} options={options} />}
      <div className="cr-rows">
        {now === 'topics' && data.topics.slice(0, 5).map((t) => (
          <button key={t.topic} type="button" className="cr-row" onClick={() => onSearch(t.topic)}>
            <b>{t.topic}</b><em>{plural(t.sessionCount, 'conversation')}</em>{t.sampleSessions[0] && <small>{t.sampleSessions[0].snippet}</small>}
          </button>
        ))}
        {now === 'files' && data.hotFiles.slice(0, 5).map((f) => (
          <button key={f.file} type="button" className="cr-row" onClick={() => onSearch(last(f.file))}>
            <b>{last(f.file)}</b><em>{plural(f.touchedInSessions, 'conversation')}</em><small>{f.file}</small>
          </button>
        ))}
        {now === 'twice' && data.redundancyPairs.slice(0, 5).map((r) => {
          const old = Date.parse(r.a.mtime) < Date.parse(r.b.mtime) ? r.a : r.b;
          return (
            <button key={`${r.a.id} ${r.b.id}`} type="button" className="cr-row" onClick={() => onOpenSession(old.id)}>
              <b>{last(r.projectPath)}</b><em>{plural(r.sharedFiles.length, 'same file')}</em>
              <small>Two conversations changed {r.sharedFiles.slice(0, 2).map(last).join(' and ')}{r.sharedFiles.length > 2 ? ' and more' : ''}. Open the first one, from {since(Date.parse(old.mtime))}.</small>
            </button>
          );
        })}
      </div>
    </Plate>
  );
}
