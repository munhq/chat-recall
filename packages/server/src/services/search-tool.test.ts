/**
 * A search answer must name the tool that produced each session.
 *
 * The demo account is seeded from three tools (Claude Code, Codex, Cursor) and
 * the review asks one question of it: does a single search show all three? The
 * session id is the only place that fact is stored for every session, its tool
 * prefix, so `SearchService.search()` maps it through `toolOfSession()` into the
 * result. Without that field the frontend has nothing to label a row with and
 * the three answers collapse into one undifferentiated list.
 */
import { describe, it, expect, vi } from 'vitest';

const ROWS = [
  { itemId: 'codex_019a-abc', score: 0.9, projectPath: 'path:/home/user/code/acme-api' },
  { itemId: 'cursor_4f21-def', score: 0.8, projectPath: 'path:/home/user/code/dashboard' },
  { itemId: 'aa11bb22-cc33-4d44-8e55-f66600000003', score: 0.7, projectPath: 'path:/home/user/code/acme-api' },
];

vi.mock('../imports.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createMetadataCache: vi.fn(async () => ({ get: vi.fn(async () => null), getMany: vi.fn(async () => new Map()), close: vi.fn(async () => {}) })),
  };
});

const { SearchService } = await import('./search.js');

describe('SearchService.search tool field', () => {
  it('names the tool of every result from its session id', async () => {
    const svc = new SearchService();
    // The index and the semantic probe are the only collaborators this test
    // needs; everything else in search() goes through the mocked cache.
    (svc as any).index = vi.fn(async () => ({
      search: vi.fn(async () => ROWS.map((r) => ({
        ...r,
        sourceType: 'session',
        title: r.itemId,
        text: 'pagination',
        chunkType: 'summary',
        mtime: 1_700_000_000_000,
        matchedChunks: [{ chunkType: 'summary', text: 'pagination', score: r.score }],
      }))),
    }));
    (svc as any).useSemantic = vi.fn(async () => false);
    (svc as any).expandIfKeyword = vi.fn(async (q: string) => q);

    const results = await svc.search('pagination');
    expect(results.map((r) => r.tool)).toEqual(['Codex', 'Cursor', 'Claude Code']);
  });
});
