/**
 * Search service — uses unified MemoryIndex for all searches.
 */

// getAllSessions deliberately NOT imported here: the only FS walk this service
// needs runs via getSessionProjectCounts (sessions.ts), which is server-mode-guarded.
import { createMetadataCache, currentTenant } from '../imports.js';
import type { SourceType, MemorySearchResult, VectorStore } from '../imports.js';
import { toolOfSession } from '@chat-recall/engine/core/session-messages.js';
import { SearchCore } from './search-core.js';
import { TenantTtlCache } from '../util/tenant-cache.js';

// See sessions.ts for why we strip client-injected banners here.
const INJECTED_BANNERS: RegExp[] = [
  /MCP issues detected\. ?Run \/mcp list for status\.?/g,
  /Context low[^\n]*Run \/compact[^\n]*/g,
  /API Error:[^\n]{0,120}/g,
];
function cleanBanner(text: string | undefined): string | undefined {
  if (!text) return text;
  let out = text;
  for (const re of INJECTED_BANNERS) out = out.replace(re, ' ');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/** Session search result shape (consumed by the frontend) */
export interface SearchResult {
  sessionId: string;
  /**
   * The tool that produced the session: 'Claude Code', 'Codex', 'Cursor',
   * 'opencode', 'Antigravity' or 'pi'. A reviewer sees one search answer come
   * from three tools only if the answer names its tool per result, and the id
   * prefix is the only place that fact is recorded for every session.
   */
  tool: string;
  score: number;
  chunkType: string;
  text: string;
  projectPath: string;
  created: string;
  modified: string;
  firstPrompt: string;
  summary?: string;
  matchedChunks: Array<{
    chunkType: string;
    text: string;
    score: number;
  }>;
}

export class SearchService extends SearchCore {
  // Cache project counts for 30 seconds to avoid scanning filesystem on every
  // SSE tick. Tenant-scoped for the same reason `indexes` in SearchCore is
  // per-tenant: this service is a process-wide singleton, and an unscoped cache
  // here served one tenant's project names + session counts to every other
  // tenant via /api/status.
  private projectCountsCache = new TenantTtlCache<{ projects: Record<string, number>; totalSessions: number }>(30_000);

  // embedder / per-tenant index map / query expansion / vectorOk cache all live
  // in SearchCore, shared with MemoryService — see search-core.ts for why.

  /**
   * Search sessions only — returns results in the legacy SearchResult format
   * for backward compatibility with the frontend.
   */
  async search(
    query: string,
    topK = 10,
    projectIdFilter?: string,
    // Only an explicit search (Enter / Search button) asks for the semantic
    // tier; the debounced type-ahead leaves this false → FTS only, no embed.
    wantSemantic = false,
    // Recency floor (epoch ms) — the free tier's search window. undefined =
    // unwindowed; the route resolves it from tenantLimits().
    sinceMs?: number
  ): Promise<SearchResult[]> {
    const idx = await this.index();
    const semantic = await this.useSemantic(wantSemantic);
    const results = await idx.search(await this.expandIfKeyword(query), {
      topK,
      sourceTypes: ['session'],
      projectIdFilter,
      semantic,
      sinceMs,
    });

    // Enrich with metadata from cache (summaries, dates). Pre-fetch all cached
    // rows in parallel — the driver is async, so we can't call get() inside map().
    const cache = await createMetadataCache();
    const cachedList = await Promise.all(results.map((r: MemorySearchResult) => cache.get(r.itemId)));
    const searchResults: SearchResult[] = results.map((r: MemorySearchResult, i: number) => {
      const cached = cachedList[i];
      // Use the indexed item's mtime as both created/modified — we don't track
      // created separately, and an empty string here breaks client-side date
      // grouping ("Invalid Date") and Recent-sort (NaN comparisons).
      const iso = r.mtime ? new Date(r.mtime).toISOString() : '';
      return {
        sessionId: r.itemId,
        tool: toolOfSession(r.itemId),
        score: r.score,
        chunkType: r.matchedChunks[0]?.chunkType || 'unknown',
        text: r.matchedChunks[0]?.text || r.title,
        projectPath: r.projectPath,
        created: iso,
        modified: iso,
        firstPrompt: cleanBanner(cached?.firstPrompt || r.title) ?? '',
        summary: cleanBanner(cached?.summary),
        matchedChunks: r.matchedChunks,
      };
    });
    await cache.close();
    return searchResults;
  }

  async searchUnified(
    query: string,
    topK = 10,
    sourceTypes?: SourceType[],
    projectIdFilter?: string,
    wantSemantic = false,
    sinceMs?: number
  ): Promise<MemorySearchResult[]> {
    const idx = await this.index();
    const semantic = await this.useSemantic(wantSemantic);
    return await idx.search(await this.expandIfKeyword(query), { topK, sourceTypes, projectIdFilter, semantic, sinceMs });
  }

  async getStatus() {
    let stats: Awaited<ReturnType<VectorStore['getStats']>>;
    try {
      // This route is on the dashboard boot path, and these counts change only
      // on a sync. See SearchCore.statsCache.
      stats = await this.cachedStats();
    } catch (err) {
      stats = {
        totalChunks: 0,
        totalItems: 0,
        bySourceType: {},
        indexPath: '',
        vectorOk: false,
        vectorError: err instanceof Error ? err.message : String(err),
      };
    }

    // Build project counts from all sources (Claude + Codex + Gemini + OpenCode).
    // Uses the lean `getSessionProjectCounts` which skips firstPrompt/summary
    // extraction — `getStatus` only needs aggregate counts, and pulling
    // firstPrompts for 500+ sessions was the cause of the multi-second
    // cold status responses.
    let counts = this.projectCountsCache.get();
    if (!counts) {
      const { getSessionProjectCounts } = await import('./sessions.js');
      const { normalizeProjectPath } = await import('../util/paths.js');
      const { projects: rawCounts, total } = await getSessionProjectCounts();
      const projectCounts: Record<string, number> = {};
      for (const [path, count] of Object.entries(rawCounts)) {
        const norm = normalizeProjectPath(path);
        if (norm) projectCounts[norm] = (projectCounts[norm] || 0) + count;
      }
      counts = { projects: projectCounts, totalSessions: total };
      this.projectCountsCache.set(counts);
    }
    const { projects: projectCounts, totalSessions } = counts;

    return {
      totalChunks: stats.totalChunks,
      totalSessions,
      projects: projectCounts,
      indexPath: stats.indexPath,
      vectorOk: stats.vectorOk,
      vectorError: stats.vectorError,
    };
  }
}
