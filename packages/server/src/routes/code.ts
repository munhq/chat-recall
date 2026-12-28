/**
 * Code-intelligence routes — the server surface for the codeindex merge.
 *
 * The local CLI (`chat-recall code index`) runs the collector on the user's
 * machine (it needs the repo's files + git history) and POSTs the result here;
 * the dashboard reads it back. Tenant comes from tenantAuth (ct_ agent token →
 * tenant, runWithTenant), so every store call is RLS-scoped automatically.
 *
 * Ingest is replace-semantics per project (findings/hotspots wholesale; actions
 * upsert-preserving-user-state) — exactly what the store methods implement.
 */

import express from 'express';
import { gunzipSync } from 'zlib';
import { createStore, buildRecommendations, cachedRecentEdits, detectTool } from '../imports.js';
import type { BehaviorSignal } from '../imports.js';
import { runAutoTasks } from '../services/auto-tasks.js';
import { behaviorSignal, interruptedSessions } from '../util/behavior-signal.js';
import { enqueueTasksFile } from '../util/tasks-file-intent.js';
import type {
  CodeProjectInput, CodeFindingInput, CodeHotspotInput, CodeActionInput,
  CodeProjectLabel, CodeActionStatus, CodeSeverity, SourceType,
} from '@chat-recall/engine';
import { openPgPoolRo, tenantQuery } from '@chat-recall/engine/core/store/pg-pool.js';
import {
  isCodeTaskStatus, codeTaskToStatus, statusToCodeTask, type CodeTaskStatus,
} from '@chat-recall/engine/core/code-task-status.js';
import { hydrateSessions } from '../services/sessions.js';
import type { SessionIndexEntry } from '../services/sessions.js';
import { isServerMode } from '../util/mode.js';
import { TenantTtlCache } from '../util/tenant-cache.js';

const router = express.Router();

const LABELS = new Set(['poc', 'production', 'engineering']);
const ACTION_STATUS = new Set(['suggested', 'queued', 'done', 'dismissed']);

// POST /api/code/index — ingest a full collector run for one project.
// Body: { project, findings[], hotspots[], actions[] }
router.post('/index', async (req, res) => {
  const body = req.body ?? {};
  const project = body.project as CodeProjectInput | undefined;
  if (!project || !project.projectId) {
    return res.status(400).json({ error: 'project (with projectId) is required' });
  }
  const findings = Array.isArray(body.findings) ? (body.findings as CodeFindingInput[]) : [];
  const hotspots = Array.isArray(body.hotspots) ? (body.hotspots as CodeHotspotInput[]) : [];
  const actions = Array.isArray(body.actions) ? (body.actions as CodeActionInput[]) : [];
  const store = await createStore();
  try {
    await store.upsertCodeProject(project);
    const f = await store.replaceCodeFindings(project.projectId, findings);
    const h = await store.replaceCodeHotspots(project.projectId, hotspots);
    const a = await store.upsertCodeActions(project.projectId, actions);
    res.json({ ok: true, projectId: project.projectId, findings: f, hotspots: h, actions: a });
    // Fire-and-forget: with the tenant's policy on, urgent actions file their
    // own cards and resolved ones close theirs. Never blocks or fails ingest.
    if (req.tenant) void runAutoTasks(req.tenant);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'code index ingest failed' });
  } finally {
    await store.close();
  }
});

// GET /api/code/projects — all indexed projects (newest first).
router.get('/projects', async (_req, res) => {
  const store = await createStore();
  try { res.json({ projects: await store.listCodeProjects() }); }
  catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/projects/:id — one project (root, counts, health, map blob).
router.get('/projects/:id', async (req, res) => {
  const store = await createStore();
  try {
    const p = await store.getCodeProject(req.params.id);
    if (!p) return res.status(404).json({ error: 'project not indexed' });
    res.json(p);
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// DELETE /api/code/projects/:id — remove a project + its findings/hotspots/actions
// (clears it from the dashboard). Excluding it from future scans is a local
// concern handled by the CLI/daemon registry.
router.delete('/projects/:id', async (req, res) => {
  const store = await createStore();
  try {
    const ok = await store.deleteCodeProject(req.params.id);
    if (!ok) return res.status(404).json({ error: 'project not indexed' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/summary?project= — findings counts by severity + category.
router.get('/summary', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : undefined;
  const store = await createStore();
  try { res.json(await store.codeFindingsSummary(projectId)); }
  catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/findings?project=&severity=&category=&limit=
router.get('/findings', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : undefined;
  const severity = typeof req.query.severity === 'string' ? (req.query.severity as CodeSeverity) : undefined;
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : undefined;
  const store = await createStore();
  try { res.json({ findings: await store.listCodeFindings(projectId, { severity, category, limit }) }); }
  catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/hotspots?project=&limit=
router.get('/hotspots', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : undefined;
  const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 100;
  const store = await createStore();
  try { res.json({ hotspots: await store.listCodeHotspots(projectId, limit) }); }
  catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/file-sessions?project=<projectId>&file=<repo-relative path>
//
// The behaviour×code correlation: which sessions actually touched this file.
// Turns a hotspot/finding from a bare assertion into a navigable cause —
// each returned session carries its outcome + title, and the UI links
// through to the conversation.
//
// Matching: hotspots/findings store repo-relative paths; the synced diff
// rows (compute_cache[kind='diff']) store the session's absolute local
// paths. A session matches when any edited path ends with "/<file>" (or
// equals it). Scoped to the project's own sessions first, so the payload
// pass touches a few hundred rows, not the tenant's whole cache.
const fileSessionsCache = new TenantTtlCache<{ sessions: unknown[] }>(60_000, 128);

/** Does this diff payload (json or gz) contain an edit to `file`? */
function diffTouchesFile(payloadJson: string | null, payloadGz: Buffer | null, file: string): boolean {
  let raw = payloadJson;
  if (!raw && payloadGz) {
    try { raw = gunzipSync(payloadGz).toString('utf-8'); } catch { return false; }
  }
  if (!raw) return false;
  // Cheap reject before JSON.parse — the path must at least appear as a substring.
  if (!raw.includes(file)) return false;
  try {
    const diff = JSON.parse(raw) as { files?: Array<{ file?: string }> };
    return (diff.files ?? []).some((f) => typeof f.file === 'string' && (f.file === file || f.file.endsWith('/' + file)));
  } catch { return false; }
}

router.get('/file-sessions', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : '';
  const file = typeof req.query.file === 'string' ? req.query.file.trim() : '';
  if (!projectId || !file) return res.status(400).json({ error: 'project and file are required' });
  const limit = Math.max(1, Math.min(parseInt(String(req.query.limit)) || 8, 25));

  const cacheKey = `${projectId}|${file}|${limit}`;
  const hit = fileSessionsCache.get(cacheKey);
  if (hit) return res.json(hit);

  const store = await createStore();
  try {
    // The project's sessions, newest first — the candidate set.
    const rows = await store.listItemsByProjectId('session' as SourceType, projectId, 500);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const matched: string[] = [];

    if (isServerMode() && byId.size > 0) {
      // Synced diff rows, one batched read for the whole candidate set.
      const tenant = (req as { tenant?: string }).tenant || 'default';
      const pool = await openPgPoolRo();
      const cc = (await tenantQuery(
        pool, tenant,
        `SELECT session_id, payload_json, payload_gz FROM compute_cache
          WHERE tenant=$1 AND kind='diff' AND session_id = ANY($2)`,
        [tenant, [...byId.keys()]],
      )).rows as Array<{ session_id: string; payload_json: string | null; payload_gz: Buffer | null }>;
      for (const r of cc) {
        if (diffTouchesFile(r.payload_json, r.payload_gz, file)) matched.push(r.session_id);
      }
    } else {
      // Local mode: the cached timeline reads the same diff rows from the
      // local cache.db and live-scans the active session.
      const edits = await cachedRecentEdits({
        sinceMs: Date.now() - 180 * 86_400_000,
        pattern: file,
        liveFallback: true,
      });
      const seen = new Set<string>();
      for (const e of edits) {
        if (!(e.file === file || e.file.endsWith('/' + file))) continue;
        if (byId.size > 0 && !byId.has(e.sessionId)) continue;
        if (!seen.has(e.sessionId)) { seen.add(e.sessionId); matched.push(e.sessionId); }
      }
    }

    // Newest first, then hydrate the top slice (titles + outcomes).
    matched.sort((a, b) => (byId.get(b)?.mtime ?? 0) - (byId.get(a)?.mtime ?? 0));
    const entries: SessionIndexEntry[] = matched.slice(0, limit).map((id) => {
      const m = byId.get(id);
      let extra: Record<string, unknown> = {};
      try { extra = m?.extra_json ? JSON.parse(m.extra_json) : {}; } catch { /* tool falls back */ }
      return {
        sessionId: id,
        projectPath: m?.project_path || '',
        projectId: m?.project_id || projectId,
        mtime: m?.mtime || 0,
        tool: (extra.tool as SessionIndexEntry['tool']) || detectTool(id) as SessionIndexEntry['tool'],
        filePath: m?.file_path || undefined,
        preIndexedFirstPrompt: m?.content_preview || undefined,
      };
    });
    const sessions = await hydrateSessions(entries);
    const body = { file, project: projectId, total: matched.length, sessions };
    fileSessionsCache.set(cacheKey, body);
    res.json(body);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'failed' });
  } finally {
    await store.close();
  }
});

// GET /api/code/actions?project=&status=&queued=&limit=
router.get('/actions', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : undefined;
  const status = typeof req.query.status === 'string' ? (req.query.status as CodeActionStatus) : undefined;
  const queued = req.query.queued === undefined ? undefined : String(req.query.queued) === 'true';
  const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : undefined;
  const store = await createStore();
  try { res.json({ actions: await store.listCodeActions(projectId, { status, queued, limit }) }); }
  catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// PATCH /api/code/actions/:id — { status?, queued? } (the tasks-pill mutation).
router.patch('/actions/:id', async (req, res) => {
  const { status, queued } = req.body ?? {};
  if (status !== undefined && !ACTION_STATUS.has(status)) {
    return res.status(400).json({ error: `status must be one of ${[...ACTION_STATUS].join(', ')}` });
  }
  const store = await createStore();
  try {
    const ok = await store.setCodeActionStatus(req.params.id, (status ?? 'queued') as CodeActionStatus,
      typeof queued === 'boolean' ? queued : undefined);
    if (!ok) return res.status(404).json({ error: 'action not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

/**
 * Recommendation ids this product has already carried out, from the sync-intent
 * log. Only status='done' counts: a queued apply has not happened yet and a
 * failed one must keep offering itself.
 *
 * The intent's `name` is the JSON the apply route wrote, carrying recId and
 * projectId. Read rather than a new column because the record already exists —
 * nothing ever read it, which is why an applied rule kept being recommended.
 */
async function appliedRecIds(
  store: { listSyncIntents(limit?: number): Promise<Array<{ kind: string; status: string; name: string | null }>> },
): Promise<(projectId: string) => Set<string>> {
  const byProject = new Map<string, Set<string>>();
  try {
    for (const it of await store.listSyncIntents(500)) {
      if (it.kind !== 'code_apply' || it.status !== 'done' || !it.name) continue;
      try {
        const meta = JSON.parse(it.name) as { recId?: unknown; projectId?: unknown };
        // A global apply (no projectId) is not evidence about THIS project.
        if (typeof meta.recId !== 'string' || typeof meta.projectId !== 'string') continue;
        const ids = byProject.get(meta.projectId) ?? new Set<string>();
        byProject.set(meta.projectId, ids.add(meta.recId));
      } catch { /* a name that is not our JSON is not our intent */ }
    }
  } catch { /* the log being unreadable must not blank the panel */ }
  return (projectId) => byProject.get(projectId) ?? new Set();
}

/**
 * Recommendations the user (or their agent) has said no to.
 *
 * Kept in kv_store rather than a table of its own: a dismissal is one boolean per
 * recommendation id, the store is already tenant-scoped and RLS-walled, and a new
 * table would need a migration to carry a fact this small.
 *
 * Scope is per project, because the same recommendation kind can be right for one
 * repo and wrong for another — "label this project" dismissed on a scratch repo
 * must not silence it on a production one.
 */
const DISMISS_SCOPE = 'rec_dismissed';
const dismissKey = (projectId: string, recId: string): string => `${projectId}|${recId}`;

/** What a dismissal recorded, for the reader who has to review it later. */
export interface RecDismissal { reason: string; by: string; at: number }

/**
 * The dismissals of each project, keyed by recommendation id.
 *
 * A Map, not a Set: the listing shows the reason and who gave it, because a
 * dismissal that cannot be read back cannot be undone by anyone but the person
 * who remembers making it.
 */
async function dismissedRecs(
  store: { kvList(scope?: string, limit?: number): Promise<Array<{ key: string; value: string }>> },
): Promise<(projectId: string) => Map<string, RecDismissal>> {
  const byProject = new Map<string, Map<string, RecDismissal>>();
  try {
    for (const row of await store.kvList(DISMISS_SCOPE, 1000)) {
      const [proj, recId] = row.key.split('|');
      if (!recId) continue;
      let meta: RecDismissal = { reason: '', by: 'unknown', at: 0 };
      try {
        const o = JSON.parse(row.value) as Partial<RecDismissal>;
        meta = {
          reason: typeof o.reason === 'string' ? o.reason : '',
          by: typeof o.by === 'string' ? o.by : 'unknown',
          at: Number(o.at) || 0,
        };
      } catch { /* a value we cannot parse is still a dismissal — keep the id */ }
      const own = byProject.get(proj) ?? new Map<string, RecDismissal>();
      byProject.set(proj, own.set(recId, meta));
    }
  } catch { /* an unreadable store must not blank the panel */ }
  return (projectId) => byProject.get(projectId) ?? new Map();
}

type ProjectSignals = Omit<Awaited<ReturnType<Awaited<ReturnType<typeof createStore>>['codeProjectSignals']>>[number], 'sessionIds'>
  & { behavior: BehaviorSignal | undefined };

// The findings, hotspots and outcomes of every project of a tenant are about
// 10,000 rows. Two tools ask for them one after the other. The applied and the
// dismissed ids are read again on each request.
const projectSignals = new TenantTtlCache<ProjectSignals[]>(30_000);

async function allProjectSignals(store: Awaited<ReturnType<typeof createStore>>): Promise<ProjectSignals[]> {
  const cached = projectSignals.get();
  if (cached) return cached;
  const rows = await store.codeProjectSignals();
  const interrupted = await interruptedSessions(rows.flatMap((r) => r.sessionIds));
  const signals = rows.map(({ sessionIds, ...rest }) => ({
    ...rest,
    behavior: interrupted && sessionIds.length > 0
      ? { failedOrAbandoned: sessionIds.filter((id) => interrupted.has(id)).length, totalSessions: sessionIds.length }
      : undefined,
  }));
  projectSignals.set(signals);
  return signals;
}

// GET /api/code/recommendations?project= — behavior × code → actionable recommendations.
// project=* answers for every indexed project: { projects: [{ projectId, recommendations }] }.
router.get('/recommendations', async (req, res) => {
  const projectId = typeof req.query.project === 'string' ? req.query.project : '';
  if (!projectId) return res.status(400).json({ error: 'project is required' });
  const store = await createStore();
  try {
    if (projectId === '*') {
      const [signals, applied, dismissed] = await Promise.all([
        allProjectSignals(store), appliedRecIds(store as never), dismissedRecs(store as never),
      ]);
      const projects = signals.map((s) => {
        const id = s.project.projectId;
        const no = dismissed(id);
        return {
          projectId: id,
          recommendations: buildRecommendations({ ...s, appliedRecIds: applied(id) }).filter((r) => !no.has(r.id)),
        };
      });
      return res.json({ projects });
    }
    const project = await store.getCodeProject(projectId);
    if (!project) return res.status(404).json({ error: 'project not indexed' });
    const [summary, findings, hotspots] = await Promise.all([
      store.codeFindingsSummary(projectId),
      store.listCodeFindings(projectId, { limit: 500 }),
      store.listCodeHotspots(projectId, 50),
    ]);
    // Behavioral signal: outcomes of this project's own sessions (the other half
    // of the moat). Optional — empty when no sessions are synced for the project.
    // Project-scoped sessions; the tenant-wide variant lives in
    // routes/recommendations.ts. Shared helper — see util/behavior-signal.ts.
    const behavior = await behaviorSignal(async () =>
      (await store.listItemsByProjectId('session', projectId, 200)).map((s) => s.id));
    const [appliedOf, dismissedOf] = await Promise.all([appliedRecIds(store as never), dismissedRecs(store as never)]);
    const applied = appliedOf(projectId);
    const dismissed = dismissedOf(projectId);
    // Applied recommendations are suppressed at build time: the rule is in the
    // file, so the advice is no longer true. A dismissal is the opposite — the
    // advice still holds and a person said no to it — so those are BUILT and then
    // split out below. Suppressing them here too is what made the dismissal
    // one-way: the card vanished, and nothing could offer to undo it.
    const built = buildRecommendations({
      project, summary, findings, hotspots, behavior,
      appliedRecIds: applied,
    });
    const recommendations = built.filter((r) => !dismissed.has(r.id));
    const dismissedList = built
      .filter((r) => dismissed.has(r.id))
      .map((r) => ({ ...r, dismissal: dismissed.get(r.id) as RecDismissal }));
    res.json({ recommendations, dismissed: dismissedList, behavior: behavior ?? null });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// POST /api/code/tasks/write — { project }
// Materialise the queued tasks as CODE_TASKS.md in the repo (via the local
// agent), so the user can point Claude Code at it: "do the tasks in
// CODE_TASKS.md". Far more usable than copy/paste.
function buildTasksMd(projectId: string, actions: Array<{ id: string; pri: number; category: string; title: string; fix: string; agentPrompt: string; status: string }>): string {
  const head = `# CODE_TASKS.md — ${projectId}\n\n` +
    `> Generated by chat-recall. Investigate and complete the tasks below. Use the codeindex MCP tools ` +
    `(find_callers, get_change_impact, get_imported_by, find_symbol) to verify before editing. Tackle them in priority order; show diffs.\n>\n` +
    `> **To update a task:** change its \`status:\` from \`todo\` to \`done\` (or \`dismissed\`) and tick the box. Your edits sync to the ` +
    `dashboard on the next \`chat-recall sync\`. The \`<!-- cr-task … -->\` markers are machine anchors — **leave them intact.**\n\n`;
  const body = actions.map((a, i) => {
    const token = statusToCodeTask(a.status);
    const checked = token === 'done' || token === 'dismissed';
    return `## ${i + 1}. [P${a.pri} · ${a.category}] ${a.title}\n\n${a.fix}\n\n\`\`\`\n${a.agentPrompt}\n\`\`\`\n\n` +
      `- [${checked ? 'x' : ' '}] status: \`${token}\` — implement, then set \`done\` (or \`dismissed\`) <!-- cr-task kind=code id=${a.id} was=${token} -->\n`;
  }).join('\n');
  return head + body + '\n';
}
router.post('/tasks/write', async (req, res) => {
  const projectId = typeof req.body?.project === 'string' ? req.body.project : '';
  if (!projectId) return res.status(400).json({ error: 'project is required' });
  const store = await createStore();
  try {
    const project = await store.getCodeProject(projectId);
    if (!project) return res.status(404).json({ error: 'project not indexed' });
    // Include every actionable task (suggested + queued + done), not just queued
    // — the collector's suggestions are now trustworthy, so the file IS the
    // worklist. Only dismissed items are hidden.
    const actions = (await store.listCodeActions(projectId, { limit: 200 }))
      .filter((a) => a.status !== 'dismissed').sort((a, b) => a.pri - b.pri);
    if (!actions.length) return res.json({ ok: true, queued: false, message: 'No actionable code tasks. Run `chat-recall code index` in the repo to generate them.' });
    const content = buildTasksMd(project.projectId, actions);
    const intentId = await enqueueTasksFile(store, {
      rootPath: project.rootPath, filename: 'CODE_TASKS.md', content, createdBy: 'code-tasks',
    });
    res.json({ ok: true, queued: true, intentId, filename: 'CODE_TASKS.md', count: actions.length, message: 'Queued — your local agent writes CODE_TASKS.md to the repo (≤45s). Then tell your AI: "Read CODE_TASKS.md and complete the tasks."' });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// GET /api/code/tasks/tracked — filesystem rootPaths of code projects that have
// queued tasks. The CLI checks each for a CODE_TASKS.md to read back.
router.get('/tasks/tracked', async (_req, res) => {
  const store = await createStore();
  try {
    const projects = await store.listCodeProjects();
    // Which projects have an open action, in one query. Asking per project cost
    // a query each — and answered a boolean by fetching up to 100 whole action
    // rows and filtering them here.
    const open = await store.projectsWithOpenCodeActions();
    const out: string[] = [];
    for (const p of projects) {
      if (!p.rootPath) continue;
      if (open.has(p.projectId)) out.push(p.rootPath);
    }
    res.json({ projects: [...new Set(out)].sort() });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// POST /api/code/tasks/status — { project?, items: [{id, status}] }
// The file→server half of the two-way sync for code tasks. The CLI parses
// CODE_TASKS.md and posts each task's id + status token; we map the token to the
// action status/queued and persist. Idempotent; unknown/invalid ids are reported.
router.post('/tasks/status', express.json(), async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items) return res.status(400).json({ error: 'items[] is required' });
  const store = await createStore();
  try {
    const valid: Array<{ id: string } & ReturnType<typeof codeTaskToStatus>> = [];
    for (const it of items) {
      const id = typeof it?.id === 'string' ? it.id : '';
      if (id && isCodeTaskStatus(it?.status)) valid.push({ id, ...codeTaskToStatus(it.status as CodeTaskStatus) });
    }
    const invalid = items.length - valid.length;
    const known = await store.setCodeActionStatuses(valid);
    const unknown = valid.filter((v) => !known.has(v.id)).map((v) => v.id);
    const applied = valid.length - unknown.length;
    res.json({ ok: true, applied, unknown, unknownCount: unknown.length, invalid });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// POST /api/code/recommendations/:id/apply — { project }
// set_label applies immediately (server-side). Local actions (append an instruction-file
// rule, install a skill) enqueue a sync_intent the user's machine agent drains
// and executes — same rail as toolkit sync. reset_db is never auto-run.
router.post('/recommendations/:id/apply', async (req, res) => {
  const projectId = typeof req.body?.project === 'string' ? req.body.project : '';
  if (!projectId) return res.status(400).json({ error: 'project is required' });
  const store = await createStore();
  try {
    const project = await store.getCodeProject(projectId);
    if (!project) return res.status(404).json({ error: 'project not indexed' });
    const [summary, findings, hotspots] = await Promise.all([
      store.codeFindingsSummary(projectId),
      store.listCodeFindings(projectId, { limit: 500 }),
      store.listCodeHotspots(projectId, 50),
    ]);
    // Deliberately UNFILTERED by appliedRecIds: re-applying is idempotent, and
    // filtering here would 404 a retry of an apply whose intent already
    // succeeded — turning a harmless repeat into an error.
    const recs = buildRecommendations({ project, summary, findings, hotspots });
    const rec = recs.find((r) => r.id === req.params.id);
    if (!rec) return res.status(404).json({ error: 'recommendation not found (re-fetch; it may have changed)' });

    if (rec.action.type === 'set_label') {
      await store.setCodeProjectLabel(projectId, (rec.action.payload.label as any) ?? null);
      return res.json({ ok: true, applied: true, message: `Project labelled ${rec.action.payload.label}.` });
    }
    if (rec.action.type === 'reset_db') {
      // Destructive — never auto-run. Surface guidance instead.
      return res.json({ ok: true, applied: false, message: 'POC db reset is destructive — run it yourself (e.g. docker compose down -v && up).' });
    }
    if (rec.action.type === 'install_skill') {
      return res.json({ ok: true, applied: false, message: `Install the ${rec.action.payload.skill} skill, then re-sync.` });
    }
    if (rec.action.type === 'open_findings') {
      return res.json({ ok: true, applied: false, message: 'Open the Structure tab to review these.' });
    }
    // append_claude_md → hand to the local agent (it has the repo's CLAUDE.md).
    const id = await store.enqueueSyncIntent({
      kind: 'code_apply',
      artifactType: rec.action.type,
      name: JSON.stringify({ recId: rec.id, projectId, rootPath: project.rootPath, payload: rec.action.payload }),
      createdBy: 'code-recommendation',
    });
    res.json({ ok: true, queued: true, intentId: id, message: 'Queued for your machine — the local agent appends the rule to this project\'s instruction files on next drain (≤45s).' });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// POST /api/code/recommendations/:id/dismiss — { project, reason? }
//
// The counterpart to apply, and it did not exist: a recommendation could be taken
// or ignored, never answered. So advice that did not apply to a repo came back on
// every load, which is how a panel earns being skipped.
//
// A reason is required. A dismissal is a decision about how the AI should treat
// this codebase, and an unexplained one is indistinguishable from a misclick six
// weeks later — this is also what makes an AGENT dismissing something reviewable
// rather than silent.
router.post('/recommendations/:id/dismiss', async (req, res) => {
  const projectId = typeof req.body?.project === 'string' ? req.body.project : '';
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!projectId) return res.status(400).json({ error: 'project is required' });
  if (!reason) {
    return res.status(400).json({
      error: 'reason is required',
      detail: 'A dismissal changes how the AI treats this repo. Say why, so it can be reviewed later.',
    });
  }
  const store = await createStore();
  try {
    // Recorded, not verified against the current list. A recommendation is
    // DERIVED, so the one being dismissed may legitimately not be in this
    // moment's output (the findings shifted between the read and the click), and
    // refusing then would make the button fail at random.
    await store.kvSet(DISMISS_SCOPE, dismissKey(projectId, req.params.id), JSON.stringify({
      reason,
      by: (req.authorSub || req.userId || 'unknown') as string,
      at: Date.now(),
    }));
    res.json({ ok: true, dismissed: true, id: req.params.id });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// POST /api/code/recommendations/:id/undismiss — { project }
// Because a dismissal that cannot be undone is a trap, and an agent that
// dismissed something wrongly needs a way to say so.
router.post('/recommendations/:id/undismiss', async (req, res) => {
  const projectId = typeof req.body?.project === 'string' ? req.body.project : '';
  if (!projectId) return res.status(400).json({ error: 'project is required' });
  const store = await createStore();
  try {
    await store.kvDelete(DISMISS_SCOPE, dismissKey(projectId, req.params.id));
    res.json({ ok: true, dismissed: false, id: req.params.id });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

// PATCH /api/code/projects/:id/label — { label: poc|production|engineering|null }
router.patch('/projects/:id/label', async (req, res) => {
  const { label } = req.body ?? {};
  if (label !== null && !LABELS.has(label)) {
    return res.status(400).json({ error: `label must be null or one of ${[...LABELS].join(', ')}` });
  }
  const store = await createStore();
  try {
    const ok = await store.setCodeProjectLabel(req.params.id, (label ?? null) as CodeProjectLabel | null);
    if (!ok) return res.status(404).json({ error: 'project not indexed' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e instanceof Error ? e.message : 'failed' }); }
  finally { await store.close(); }
});

export default router;
