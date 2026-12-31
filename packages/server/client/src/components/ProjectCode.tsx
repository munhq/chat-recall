// The code of one project: what to fix, the files that carry the risk, and how
// the files depend on each other.
import React, { useMemo, useState } from 'react';
import type { CodeHotspot, CodeMap } from '../services/api';
import type { CodeIntel } from '../hooks/useCodeProject';
import { useUrlState } from '../services/url-state';
import { FILE_ROLES, hotspotPrompt, type FileRole } from '../utils/code-words';
import FindingList from './FindingList';
import ForceGraph from './ForceGraph';
import { Icon, Plate, SegmentedControl } from './primitives';
import { AddTask, CopyPrompt, FileHistory, PromptText, plural } from './WorkParts';

const FIRST = 12;
const ON_MAP = 60;

export default function ProjectCode({ code, onOpenSession }: { code: CodeIntel; onOpenSession: (id: string) => void }) {
  const files = useMemo(() => filesByRole(code.project.map), [code.project.map]);
  const placed = files.reduce((n, r) => n + r.files.length, 0);
  const views = [
    { value: 'fix', label: `To fix ${code.findings.length || ''}`.trim() },
    { value: 'risk', label: `Risky files ${code.hotspots.length || ''}`.trim() },
    { value: 'structure', label: 'Structure' },
  ];
  const [view, setView] = useUrlState('code', 'fix', { valid: (v) => views.some((o) => o.value === v), clearOnUnmount: true });
  return (
    <>
      <SegmentedControl label="Code" value={view} onChange={setView} options={views} />
      {view === 'fix' && <FindingList findings={code.findings} onOpenSession={onOpenSession} />}
      {view === 'risk' && <Hotspots code={code} onOpenSession={onOpenSession} />}
      {view === 'structure' && (placed === 0
        ? <Plate title="Structure"><p className="cr-cv-quiet">The scan found no file that stands out.</p></Plate>
        : <Structure roles={files} code={code} onOpenSession={onOpenSession} />)}
    </>
  );
}

function Hotspots({ code, onOpenSession }: { code: CodeIntel; onOpenSession: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const spots = [...code.hotspots].sort((a, b) => b.score - a.score);
  const max = Math.max(1, spots[0]?.score ?? 1);
  return (
    <Plate title="Files that change often and are complex" caption="Most new bugs come from these files. The bar is the number of changes multiplied by the complexity.">
      {spots.length === 0 ? <p className="cr-cv-quiet">No file changes often and is complex.</p> : (
        <ul className="cr-rows">
          {(all ? spots : spots.slice(0, FIRST)).map((h) => (
            <li key={h.id}>
              <FileRow file={h.file} open={open === h.id} onToggle={() => setOpen(open === h.id ? null : h.id)}
                value={plural(h.churn, 'change')} share={h.score / max}
                note={<>{plural(h.lines, 'line')}, complexity {h.complexity}{h.aiAuthored && ', mostly written by AI'}</>} />
              {open === h.id && <HotspotDetail spot={h} code={code} onOpenSession={onOpenSession} />}
            </li>
          ))}
        </ul>
      )}
      {spots.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${spots.length}`}</button>}
    </Plate>
  );
}

function HotspotDetail({ spot, code, onOpenSession }: { spot: CodeHotspot; code: CodeIntel; onOpenSession: (id: string) => void }) {
  const reach = code.project.map?.blast?.[spot.file];
  return (
    <FileDetail
      file={spot.file} projectId={code.project.projectId} onOpenSession={onOpenSession} title={`Simplify ${spot.file.split('/').pop()}`} prompt={hotspotPrompt(spot)}
      why={[
        spot.suggestion,
        reach && `${plural(reach.direct, 'file')} ${reach.direct === 1 ? 'uses' : 'use'} it directly, and a change can reach ${plural(reach.transitive, 'file')}.`,
      ].filter(Boolean).join(' ') || 'It changes often and it is complex.'}
    />
  );
}

export function FileRow({ file, open, onToggle, value, note, share }: { file: string; open: boolean; onToggle: () => void; value?: React.ReactNode; note?: React.ReactNode; share?: number }) {
  const cut = file.lastIndexOf('/') + 1;
  return (
    <button type="button" className="cr-row cr-cv-file" aria-expanded={open} title={file} onClick={onToggle}>
      <b><Icon name={open ? 'chevronDown' : 'chevronRight'} size={16} /> {file.slice(cut)}</b>
      <em>{value}</em>
      <small>{file.slice(0, cut)}</small>
      <small>{note}</small>
      {share !== undefined && <u aria-hidden="true"><i style={{ width: `${Math.max(1, share * 100)}%` }} /></u>}
    </button>
  );
}

function FileDetail({ file, projectId, title, why, prompt, plain, onOpenSession }: { /** The panel already shows the reason. */ plain?: boolean; file: string; projectId: string; title: string; why: string; prompt: string; onOpenSession: (id: string) => void }) {
  return (
    <div className="cr-work-body">
      {!plain && <p>{why}</p>}
      <div className="cr-cv-actions">
        <CopyPrompt text={prompt} />
        <AddTask title={title} description={`${why}\n\n${prompt}`} projectId={projectId} />
      </div>
      <PromptText text={prompt} />
      <FileHistory projectId={projectId} file={file} onOpen={onOpenSession} />
    </div>
  );
}

interface RoleFile { file: string; uses?: number; usedBy?: number; cycle?: string[] }
interface RoleFiles extends FileRole { files: RoleFile[] }

function filesByRole(map: CodeMap | undefined): RoleFiles[] {
  const c = map?.coupling;
  const b = map?.buckets;
  const from = (rows?: Array<{ file: string; fanIn: number; fanOut: number }>, plain?: string[]): RoleFile[] =>
    rows ? rows.map((m) => ({ file: m.file, uses: m.fanOut, usedBy: m.fanIn })) : (plain ?? []).map((file) => ({ file }));
  const lists: Record<string, RoleFile[]> = {
    god: from(c?.god_modules, b?.god_modules),
    cycle: (b?.cycles ?? []).filter((x) => x.length > 0).map((x) => ({ file: x[0], cycle: x })),
    driver: from(c?.unstable_drivers, b?.unstable_drivers),
    stable: from(c?.stable_cores, b?.stable_cores),
    island: from(c?.islands, b?.islands),
  };
  return FILE_ROLES.map((r) => ({ ...r, files: lists[r.id] })).filter((r) => r.files.length > 0);
}

function Structure({ roles, code, onOpenSession }: { roles: RoleFiles[]; code: CodeIntel; onOpenSession: (id: string) => void }) {
  const [role, setRole] = useState<string>(roles[0].id);
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const r = roles.find((x) => x.id === role) ?? roles[0];
  const pick = (id: string) => { setRole(id); setOpen(null); setAll(false); };
  const select = (file: string) => {
    const owner = roles.find((x) => x.files.some((f) => f.file === file || f.cycle?.includes(file)));
    if (!owner) return;
    pick(owner.id);
    setAll(true);
    setOpen(owner.files.find((f) => f.file === file || f.cycle?.includes(file))!.file);
  };
  return (
    <div className="cr-cols cr-code-structure">
      <div><ImportMap roles={roles} map={code.project.map} active={r.id} onRole={pick} onFile={select} /></div>
      <div>
        <Plate title={r.label} caption={r.why}>
          <ul className="cr-rows">
            {(all ? r.files : r.files.slice(0, FIRST)).map((f) => {
              const target = f.cycle ? f.cycle.join(' → ') : f.file;
              return (
                <li key={f.file}>
                  <FileRow file={f.file} open={open === f.file} onToggle={() => setOpen(open === f.file ? null : f.file)}
                    value={f.cycle ? plural(f.cycle.length, 'file') : undefined}
                    note={f.usedBy === undefined ? undefined : `used by ${f.usedBy}, uses ${f.uses}`} />
                  {open === f.file && (
                    <>
                      {f.cycle && <p className="cr-code-cycle">{target}</p>}
                      <FileDetail plain file={f.file} projectId={code.project.projectId} onOpenSession={onOpenSession}
                        title={f.cycle ? `Break the circular import of ${f.file.split('/').pop()}` : `Review ${f.file.split('/').pop()}: ${r.label.toLowerCase()}`} why={r.why} prompt={r.prompt(target)} />
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {r.files.length > FIRST && <button type="button" className="cr-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${r.files.length}`}</button>}
        </Plate>
      </div>
    </div>
  );
}

function ImportMap({ roles, map, active, onRole, onFile }: { roles: RoleFiles[]; map: CodeMap; active: string; onRole: (id: string) => void; onFile: (file: string) => void }) {
  const { nodes, edges, hidden } = useMemo(() => {
    const seen = new Map<string, { role: RoleFiles; links: number }>();
    for (const role of roles) {
      if (role.id === 'island') continue;
      for (const f of role.files) for (const file of f.cycle ?? [f.file]) if (!seen.has(file)) seen.set(file, { role, links: (f.uses ?? 0) + (f.usedBy ?? 0) });
    }
    const ranked = [...seen].sort((a, b) => b[1].links - a[1].links);
    const kept = ranked.slice(0, ON_MAP);
    const names = new Set(kept.map(([f]) => f));
    const size = (f: string, links: number) => map.fileMeta?.[f]?.symbols ?? links + 1;
    const max = Math.max(1, ...kept.map(([f, x]) => size(f, x.links)));
    return {
      hidden: ranked.length - kept.length,
      edges: (map.fileEdges ?? []).filter((e) => names.has(e.from) && names.has(e.to)),
      nodes: kept.map(([f, x], i) => ({
        id: f, label: i < 14 ? f.split('/').pop() ?? f : '', r: 6 + Math.round((size(f, x.links) / max) * 14), fill: x.role.color,
        opacity: 0.95, labelGap: 6, labelSize: 13, title: `${f}: ${x.role.label.toLowerCase()}`,
      })),
    };
  }, [roles, map]);
  return (
    <Plate title="How the files depend on each other" caption={nodes.length > 0 ? `Each line is an import. A larger dot holds more code. Select a dot to open its file.${hidden > 0 ? ` The map shows the ${ON_MAP} files with the most imports.` : ''}` : undefined}>
      <div className="cr-cv-moods" role="group" aria-label="Kind of file">
        {roles.map((r) => (
          <button key={r.id} type="button" className="cr-pill" aria-pressed={active === r.id} onClick={() => onRole(r.id)}>
            <i style={{ background: r.color }} />{r.label} <b>{r.files.length}</b>
          </button>
        ))}
      </div>
      {nodes.length > 0 ? <ForceGraph nodes={nodes} edges={edges} onNode={onFile} resetKey={nodes} /> : <p className="cr-cv-quiet">These files do not import each other.</p>}
    </Plate>
  );
}
