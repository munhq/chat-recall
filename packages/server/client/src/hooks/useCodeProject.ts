/** Everything the server knows about the code of one project. */
import { useCallback, useEffect, useState } from 'react';
import {
  getCodeActions, getCodeFindings, getCodeHotspots, getCodeProject, getCodeProjects, getCodeRecommendations,
  type CodeAction, type CodeFinding, type CodeHotspot, type CodeProject, type CodeRecommendation, type DismissedRecommendation,
} from '../services/api';
import { matchProject } from '../utils/code-words';

export interface CodeIntel {
  project: CodeProject;
  recs: CodeRecommendation[];
  dismissed: DismissedRecommendation[];
  actions: CodeAction[];
  findings: CodeFinding[];
  hotspots: CodeHotspot[];
  behavior: { failedOrAbandoned: number; totalSessions: number } | null;
}
export interface UseCodeProject {
  /** `null` when the code of this project is not scanned. */
  code: CodeIntel | null;
  loading: boolean;
  failed: boolean;
  reload: () => void;
}

async function load(projectId: string, projectPath?: string): Promise<CodeIntel | null> {
  const listed = matchProject(await getCodeProjects(), projectId, projectPath);
  if (!listed) return null;
  const id = listed.projectId;
  const [project, advice, actions, findings, hotspots] = await Promise.all([
    getCodeProject(id), getCodeRecommendations(id), getCodeActions(id, { limit: 200 }), getCodeFindings(id, { limit: 1000 }), getCodeHotspots(id),
  ]);
  if (!project) throw new Error('The project did not load.');
  return { project, recs: advice.recommendations, dismissed: advice.dismissed, actions, findings, hotspots, behavior: advice.behavior };
}

export function useCodeProject(projectId: string, projectPath?: string): UseCodeProject {
  const [state, setState] = useState<{ id: string; code: CodeIntel | null; loading: boolean; failed: boolean }>({ id: projectId, code: null, loading: true, failed: false });
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let on = true;
    // A reload keeps the numbers on the screen. Another project starts empty.
    setState((s) => ({ id: projectId, code: s.id === projectId ? s.code : null, loading: true, failed: false }));
    load(projectId, projectPath)
      .then((code) => { if (on) setState({ id: projectId, code, loading: false, failed: false }); })
      .catch(() => { if (on) setState((s) => ({ ...s, loading: false, failed: true })); });
    return () => { on = false; };
  }, [projectId, projectPath, turn]);

  const reload = useCallback(() => setTurn((n) => n + 1), []);
  return { code: state.code, loading: state.loading, failed: state.failed, reload };
}
