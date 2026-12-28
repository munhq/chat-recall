/**
 * The recommendations of the indexed projects come from one request. A client
 * that asked for each project by its id sent one request for each of them.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { withCredentials } from './credential-context.js';
import { projectRecommendations } from './tools.js';

afterEach(() => vi.unstubAllGlobals());

/** Read the recommendations from a server that gives this answer, and list the requests. */
async function read(status: number, body: unknown, project?: string) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  const answer = await withCredentials({ base: 'https://recall.example', token: 'tok-a' }, () => projectRecommendations(project));
  return { answer, paths: urls.map((u) => u.replace('https://recall.example', '')) };
}

describe('projectRecommendations', () => {
  test('one request reads every indexed project', async () => {
    const projects = [{ projectId: 'a', recommendations: [] }, { projectId: 'b', recommendations: [] }];
    const { answer, paths } = await read(200, { projects });
    expect(answer).toEqual({ projects });
    expect(paths).toEqual(['/api/code/recommendations?project=*']);
  });

  test('a named project is read by its id', async () => {
    const { answer, paths } = await read(200, { recommendations: [] }, 'owner/repo');
    expect(answer).toEqual({ projects: [{ projectId: 'owner/repo', recommendations: [] }] });
    expect(paths).toEqual(['/api/code/recommendations?project=owner%2Frepo']);
  });

  test('a server that refuses the read gives a note and no project', async () => {
    const { answer, paths } = await read(404, { error: 'project not indexed' });
    expect(answer.projects).toEqual([]);
    expect(answer.note).toContain('update the server');
    expect(paths).toHaveLength(1);
  });
});
