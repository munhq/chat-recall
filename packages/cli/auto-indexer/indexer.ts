#!/usr/bin/env node
/**
 * Ship daemon for chat-recall (`chat-recall-watch`).
 *
 * THIN COLLECTOR MODEL: this daemon keeps NO local index. It watches the
 * AI-tool session directories and, on change (debounced), calls the
 * collector's `syncIncremental()` to ship new/changed sessions to the
 * configured server. The server stores + indexes + (later) summarizes.
 *
 * What it does:
 *  - Watches ~/.claude/projects (sessions), plans, tasks, history, diary,
 *    plus Codex / Antigravity / OpenCode session stores.
 *  - Debounces a burst of file events into one flush.
 *  - On each flush: call `syncIncremental()`. If it skips (not logged in,
 *    paused, or another writer holds the sync lock) we log the actionable
 *    reasons and stay quiet on routine lock contention (no crash).
 *
 * What it deliberately does NOT do anymore (all moved server-side):
 *  - No local indexing (LanceDB / FTS / metadata store).
 *  - No summary generation (Ollama / Gemini API / Claude). Summaries are now
 *    produced by the server during ingest (see Step F). The intent isn't
 *    lost — it's just relocated to where the data lives.
 *  - No knowledge-graph population, no classifier, no compaction, no
 *    per-session precompute. None of that runs on the client.
 *
 * Removing the store/embedder dependencies also drops the last native
 * modules (the LanceDB vector store and the SQLite driver) from the
 * watch.js bundle — the ship daemon is pure JS over chokidar + the HTTP
 * sync client.
 *
 * Systemd-ready: all output goes to stdout/stderr with ISO timestamps.
 */

import chokidar from 'chokidar';
import { dirname, join, resolve, sep } from 'path';
import { homedir } from 'os';

import {
  claudeBackend, codexBackend, opencodeBackend, hermesBackend, piBackend, listAvailableBackends,
} from '@chat-recall/engine/core/backends/index.js';
import { getDiaryDir, getDataDir } from '@chat-recall/engine/core/paths.js';
import { claudeProjectDirs } from '@chat-recall/engine/core/tool-paths.js';
import { applySyncOutcome } from '@chat-recall/engine/core/collector-health.js';
import { loadSettings, isPersonalPath } from '@chat-recall/engine/core/settings.js';

// The only "work" import: the HTTP collector that ships sessions to the
// server. Everything else this daemon used to import (stores, embedder,
// summary generator, knowledge graph, source parsers) is gone — those
// responsibilities live on the server now.
import { spawn } from 'node:child_process';
import { syncIncremental, isSyncSkip, lastFullWalkAt } from '../src/sync-client.js';
import { shouldWalkFull } from '../src/walk-budget.js';
import { reclaimCgroup, releaseMemory, rssMb, shouldPause, startBudget, usedMb, shouldReclaim, hardMaxMb, shouldRestartForMemory, shouldPingWatchdog, DEFAULT_RECLAIM_FILE_MB, cgroupDir, memoryStatMb } from '../src/memory-guard.js';
import { fetchWithTimeout } from '../src/http.js';
import { drainSyncIntents } from '../src/intent-drain.js';
import { loadAllCredentials } from '../src/sync-client.js';
import { runAutoUpdate, stopAutoUpdates } from '../src/auto-update.js';
import { orderByStaleness, noteIndexed, pruneCursor, readCursor, workspaceFingerprint, isUnchangedSinceIndexed } from '../src/code-index-cursor.js';
import { TickQueue, TICK_PRIORITY } from '../src/tick-queue.js';
import { daemonLog } from '../src/daemon-log.js';
import { sessionWatchIgnored } from '../src/session-watch-ignore.js';
import { record, flush } from '../src/telemetry.js';
import { codeFingerprint, checkSelfRestart, EXIT_CODE_CODE_CHANGED } from '../src/self-restart.js';
import { rotateLogIfLarge } from '../src/log-rotate.js';
import { runCollectorMigration } from '../src/collector-migrate.js';

// Injected by the bundler (scripts/bundle.mjs). Falls back for tsx/dev runs.
declare const __CLI_VERSION__: string;
const CLI_VERSION = typeof __CLI_VERSION__ === 'string' ? __CLI_VERSION__ : '0.0.0';
import { existsSync, readFileSync, type Stats } from 'fs';
import { flushLedger } from '../src/sync-ledger.js';
import { readCollectorHealth, writeCollectorHealth, updateCollectorHealth, collectorHealthPath, crashesAtBoot, recentCrashes, markCleanExit, CRASHLOOP_RESTARTS, type TargetHealth } from '@chat-recall/engine/core/collector-health.js';

const DEBOUNCE_MS = 5000;  // coalesce a burst of file events into one flush

function ts(): string {
  return new Date().toISOString();
}

// ── Watched paths ───────────────────────────────────────────────────
// All paths come from the backend registry — env-overridable via
// CHAT_RECALL_*_HOME. Adding a fifth tool means: register the backend in
// `backends/index.ts` and add its watcher pair below.
const PLANS_DIR = claudeBackend.plansDir();
const TASKS_DIR = claudeBackend.tasksDir();
const HISTORY_PATH = claudeBackend.historyFile();
const DIARY_DIR = getDiaryDir();

// Per-tool session sources.
const CODEX_SESSIONS_DIR = codexBackend.sessionsDir();
const PI_SESSION_DIRS = piBackend.sessionDirs();
const OPENCODE_DB_PATH = opencodeBackend.dbPath();
// OpenCode SQLite uses WAL mode — incremental row writes hit the .db-wal
// file, not the main db. Watching all three (db, db-wal, db-shm) catches
// every kind of write activity.
const OPENCODE_DB_DIR = dirname(OPENCODE_DB_PATH);

// Resume-guard signal. Claude Code 2.1.20x writes `~/.claude/current-resume`
// (contents: `claude --resume <id>`) when a resume STARTS, and then rewrites
// that session's transcript in place — keeping only the continuation, dropping
// the earlier history from disk. We race that rewrite: the instant this file
// changes we snapshot the target session into the shadow archive, capturing the
// still-full transcript before it's truncated. Even if the rewrite wins the
// race, the snapshot merges with any prior shadow, so history is never lost.
const CURRENT_RESUME_PATH = join(claudeBackend.homeDir(), 'current-resume');
// A cleanup pass (trims/deletes transcripts) touches this; a change means the
// on-disk set shifted and a reconcile ship is worth scheduling.
const LAST_CLEANUP_PATH = join(claudeBackend.homeDir(), '.last-cleanup');

// ── Debounced ship ──────────────────────────────────────────────────
// File events accumulate; after DEBOUNCE_MS of quiet we ship once. The
// sync client is watermark/ledger-based internally, so it figures out
// exactly which sessions changed — we don't track per-file deltas here.
let debounceTimer: NodeJS.Timeout | null = null;
// ── One background task at a time ───────────────────────────────────────
//
// Three independent in-flight flags (sync, intent drain, code intelligence) each
// stopped their own tick overlapping ITSELF and knew nothing about the others,
// so a code-intelligence sweep could run alongside a full sync walk. All three
// are heavy, and measured with a sweep and a walk overlapping the main thread
// sat at 80–95% with RSS more than doubled. They also could not express the
// obvious priority: shipping to the server matters more than refreshing code
// intelligence, so if both are due the sweep should wait.
const ticks = new TickQueue({
  onError: (kind, err) => daemonLog.error(`${kind} tick failed: ${err instanceof Error ? err.message : err}`),
});

let syncInFlight = false;
/** A sync lock held longer than this by another process is logged. */
const LOCK_HELD_WARN_MS = 2 * 60_000;
let lastLockWarnAt = 0;
let pendingFileCount = 0;

/**
 * Ship to the server. Serialized via `syncInFlight` so overlapping
 * flushes (debounce + heartbeat) never run concurrently. Failures log
 * and are retried on the next flush — the sync client only advances its
 * ledger on success, so nothing is silently dropped.
 */
async function shipToServer(trigger: string): Promise<void> {
  if (syncInFlight) return;
  syncInFlight = true;
  try {
    // File-change ticks fire on every debounced keystroke burst — walk only
    // the recent-mtime window (cheap). Heartbeat/intent ticks still do the full
    // ledger walk so old failed sessions retry forever. A RESTART walks
    // 'changed' while the last successful walk is recent: re-listing every
    // session at every start is what walked 12,224 sessions again and again and
    // reached the 2 GiB memory cap that killed this unit (issue #16).
    // The full listing runs once a day (FULL_WALK_INTERVAL_MS). Every other tick
    // lists the sessions that changed, so the heartbeat and an applied intent no
    // longer build 12,000 refs each time (issue #22).
    const fullDue = shouldWalkFull({ lastSuccessAt: lastFullWalkAt(), now: Date.now() });
    const scope = trigger === 'file-change' || !fullDue ? 'changed' : 'full';
    const result = await syncIncremental({ scope });
    // A full walk that stopped early (the memory bound, or the cap on one walk) leaves
    // the full walk due. The next one starts shortly, after the memory of this one is
    // returned, and not at the next heartbeat a quarter of an hour away.
    if (!isSyncSkip(result) && scope === 'full' && result.walkComplete === false) {
      setTimeout(() => { ticks.request('sync', TICK_PRIORITY.sync, () => shipToServer('continue')); }, 20_000).unref();
    }
    if (isSyncSkip(result)) {
      // 'lock-held' is routine writer election (an MCP session's sync tick
      // won the lock) — nothing to say. Only the user-actionable reasons
      // warrant a log line.
      if (result.skipped === 'lock-held' && result.holder) {
        // Routine while it is short. A holder that keeps the lock for minutes stops
        // every sync of this daemon, so name it, at most once in 5 minutes.
        const heldMs = Date.now() - result.holder.startedAt;
        if (heldMs > LOCK_HELD_WARN_MS && Date.now() - lastLockWarnAt > 5 * 60_000) {
          lastLockWarnAt = Date.now();
          daemonLog.warn(`Sync skipped (${trigger}): pid ${result.holder.pid} (${result.holder.kind}${result.holder.alive ? '' : ', not running'}) has held the sync lock for ${Math.round(heldMs / 60_000)} min`);
        }
      } else if (result.skipped === 'no-credentials') {
        daemonLog.warn(`Sync skipped (${trigger}): not logged in — run \`chat-recall login\` to ship sessions to a server.`);
      } else if (result.skipped === 'paused') {
        daemonLog.warn(`Sync skipped (${trigger}): sync is paused in settings — re-run \`chat-recall login <server-url>\` to resume.`);
      }
      return;
    }
    if (result.uploaded > 0 || result.derived > 0) {
      daemonLog.info(
        `Sync (${trigger}): ${result.uploaded} session(s) pushed, `
          + `${result.redactions} secret(s) redacted, ${result.skipped} skipped, `
          + `${result.items} items, ${result.links} links, ${result.derived} derived, `
          + `${result.kgEntities} KG entities, ${result.kgTriples} KG triples`,
      );
    }
    // PER TARGET, from the walk's own verdicts — never one verdict applied to
    // all of them. A walk "succeeds" when ANY target accepted data, so marking
    // every configured target ok from that wrote `lastOkAt = now, failures = 0`
    // for a LAN box that had refused the connection. `chat-recall doctor` then
    // reported it as "Synced 0m ago" for days. An absent map means the walk did
    // not report per-target outcomes; mark nothing rather than guess.
    for (const [server, outcome] of Object.entries(result.perTarget ?? {})) {
      noteSyncOutcome(server, outcome.ok, outcome.error, outcome.accepted ?? 0);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    daemonLog.error(`Sync failed (${trigger}, will retry next flush): ${msg.slice(0, 200)}`);
    // The walk threw, so NO target got data — marking them all failed is the
    // honest reading, and the only case where one verdict fits every target.
    for (const server of syncTargetUrls()) noteSyncOutcome(server, false, msg);
  } finally {
    syncInFlight = false;
    // A walk of 12,219 refs churns about 400 MB of buffers that V8 keeps
    // committed. Return the pages when the tick ends, so the next tick starts
    // from the live set and not from the last tick's high-water mark.
    releaseMemory();
    // The page cache of the walk counts in the cgroup peak too.
    reclaimCgroup();
  }
}

/**
 * Record a file change and (re)arm the debounce timer. The actual unit
 * of work is a single `syncIncremental()` — we don't care WHICH file
 * changed, only that something did, because the sync client rescans all
 * sessions and ships the ones its ledger hasn't acked yet.
 */
function scheduleSync(): void {
  pendingFileCount++;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    pendingFileCount = 0;
    ticks.request('sync', TICK_PRIORITY.sync, () => shipToServer('file-change'));
  }, DEBOUNCE_MS);
}

/**
 * Resume-guard: `~/.claude/current-resume` changed → a resume is starting for
 * the session id it names. Snapshot that session into the shadow IMMEDIATELY
 * (no debounce — we're racing the in-place rewrite) to preserve the full
 * pre-resume transcript. Best-effort: never throws into the watcher.
 *
 * Deduped by id + a re-arm window: Claude Code re-touches current-resume every
 * few seconds during an active session, so without this the daemon would
 * re-export and merge a multi-MB transcript on every touch. We snapshot when
 * the id CHANGES (a genuinely new resume), and at most once per re-arm window
 * for the same id (the sync path's own shadow update covers the rest).
 */
// Per-id re-arm window. A single global lastResumeId thrashed when two sessions
// were resumed close together (each id reset the other's guard → repeated
// re-snapshots + log spam); keying by id dedups each session independently.
const lastResumeAt = new Map<string, number>();
const RESUME_REARM_MS = 60_000;
async function onResumeSignal(path: string): Promise<void> {
  try {
    const txt = readFileSync(path, 'utf-8');
    const m = /--resume\s+([0-9a-fA-F-]{36})/.exec(txt);
    if (!m) return;
    const id = m[1];
    const now = Date.now();
    const prev = lastResumeAt.get(id);
    if (prev !== undefined && now - prev < RESUME_REARM_MS) return; // same resume, still armed
    lastResumeAt.set(id, now);
    const { snapshotShadow } = await import('@chat-recall/engine/transcript/index.js');
    const r = await snapshotShadow(id);
    // 'skipped' means the live file has not moved since the last snapshot, so
    // nothing was read. Not worth a log line every minute per active session —
    // it was two thirds of this log's resume-guard noise.
    if (r.status === 'skipped') return;
    daemonLog.info(`[resume-guard] shadow ${r.status} for ${id.slice(0, 8)}…` + (r.recovered > 0 ? ` (recovered ${r.recovered} record(s))` : ''));
  } catch (e) {
    daemonLog.error(`[resume-guard] ${e instanceof Error ? e.message : e}`);
  }
}

// ── File watchers ───────────────────────────────────────────────────

/**
 * Watch strategy: native events by default, polling only where it is needed.
 *
 * Every watcher below used to hard-code `usePolling: true`. chokidar implements
 * polling as one `fs.watchFile` per path, i.e. a `stat()` per file per interval
 * on the libuv threadpool. Measured on this developer's machine: ~2,900 stat()
 * per second, forever, with nobody typing — 251 million a day. On macOS it is
 * worse than wasteful: chokidar ships fsevents as an optional native dep and
 * installs it on every Mac, and `usePolling` explicitly disables it, so we paid
 * thousands of syscalls a second to avoid a kernel event stream that was already
 * there. Thousands of timer wakeups per second also keep the CPU out of deep
 * C-states, which is battery on a laptop.
 *
 * Native watching (inotify / FSEvents / ReadDirectoryChangesW) costs nothing at
 * idle on all three platforms. The one real reason to poll is a filesystem that
 * does not deliver events — a network mount (NFS, SMB), a VM shared folder, or
 * a container bind mount. That is a property of the user's setup, not of the
 * platform, so it is a setting rather than a guess.
 *
 * CHAT_RECALL_WATCH_POLL=1 forces polling back on. We also fall back to it
 * automatically when inotify runs out of watches, which is the one failure mode
 * Linux has here: the default fs.inotify.max_user_watches is 8192 and this
 * machine has 13,774 session files, so a large corpus CAN legitimately exhaust
 * it. That surfaces as ENOSPC on the watcher's error event, and the answer is
 * to reopen that watcher in polling mode rather than to poll everything always.
 */
const FORCE_POLL = process.env.CHAT_RECALL_WATCH_POLL === '1';

interface WatchTuning {
  /** Poll interval when polling is in force. Ignored for native watching. */
  interval: number;
  ignored?: (p: string, stats?: Stats) => boolean;
  ignoreInitial?: boolean;
}

/**
 * Poll options for one watcher, or nothing at all when native watching is on.
 * Spread into a chokidar option object: `...POLL(5000),`.
 */
const POLL = (interval: number): { usePolling?: true; interval?: number } =>
  (FORCE_POLL ? { usePolling: true, interval } : {});

const watchOpts = (t: WatchTuning, poll = FORCE_POLL): chokidar.WatchOptions => ({
  persistent: true,
  ignoreInitial: t.ignoreInitial ?? true,
  ...(t.ignored ? { ignored: t.ignored } : {}),
  ...(poll ? { usePolling: true, interval: t.interval } : {}),
});

/**
 * Open a watcher, and reopen it in polling mode if the OS cannot watch natively.
 *
 * ENOSPC from inotify means "no watch descriptors left", not "disk full". It is
 * the one case where polling is genuinely the right answer, and it is also the
 * case a user cannot diagnose from the outside — so say it in the log.
 */
function watchWithFallback(name: string, pattern: string | string[], t: WatchTuning): chokidar.FSWatcher {
  let w = chokidar.watch(pattern, watchOpts(t));
  let swapped = false;
  w.on('error', (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (swapped || FORCE_POLL || (code !== 'ENOSPC' && code !== 'EMFILE')) {
      daemonLog.error(`${name} watcher error: ${String(err)}`);
      return;
    }
    swapped = true;
    daemonLog.info(`${name} watcher: native watching hit ${code} — falling back to polling every ${t.interval}ms.`
      + ` Raise fs.inotify.max_user_watches to get native events back.`);
    void w.close().catch(() => {});
    w = chokidar.watch(pattern, watchOpts(t, true));
  });
  return w;
}


// 1. Session files.
// NO awaitWriteFinish: Claude Code appends to a session JSONL every few
// seconds while the user is chatting. With stabilityThreshold > 0, the
// file never settles, chokidar never fires, and the live session is
// invisible until Claude Code closes. We rely on the outer DEBOUNCE_MS
// batch + the polling interval to coalesce rapid writes into one ship.
//
// `ignored` is a function (not a /\/\./ regex) so it ignores ONLY true
// dotfiles (basename starting with `.`), not the entire ~/.claude tree.
/**
 * How recently a transcript must have been written to get its own watcher.
 *
 * chokidar watches every file a glob matches, one inotify watch each. This
 * developer's machine has 13,929 session transcripts, so the sessions watcher
 * alone held about 14,000 watch descriptors and the daemon carried 17,046
 * FSWatcher handles in total. Measured over CDP on the running process: 900 MB
 * of heapUsed against 120 MB external -- the growth is the watcher objects
 * themselves, not the payloads. It reached 2.1 GB RSS and systemd-oomd killed
 * it 23 times in 48 hours.
 *
 * A finished transcript never changes again, so a watch on it can never fire.
 * The count that matters is "sessions touched lately", which is tens, not
 * thousands, and it does not grow with how long someone has used the product.
 *
 * A session resumed after the window is not watched, and the 15-minute
 * heartbeat sync below picks it up: files are selected by mtime there, not by
 * watcher. So the window trades instant detection on a long-dormant session
 * for a daemon whose memory does not scale with history.
 */
const WATCH_WINDOW_MS = Math.max(1, Number(process.env.CHAT_RECALL_WATCH_WINDOW_DAYS) || 14) * 24 * 60 * 60 * 1000;

// Every Claude home, not only the primary. A session resumed under a second
// profile (CLAUDE_CONFIG_DIR pointing at another ~/.claude-* home) is written
// there, and with the primary alone watched those writes fired no event:
// session 8da8d72b grew in a second home for ten hours and the daemon journal
// holds no event for it.
const CLAUDE_SESSION_ROOTS = claudeProjectDirs();
const sessionWatcher = watchWithFallback('sessions', CLAUDE_SESSION_ROOTS.map((root) => `${root}/**/*.jsonl`), {
  ignored: sessionWatchIgnored(CLAUDE_SESSION_ROOTS, WATCH_WINDOW_MS),
  interval: 5000,
});

// 2. Plans.
const plansWatcher = chokidar.watch(`${PLANS_DIR}/*.md`, {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
  ...POLL(10000),
});

// 3. Tasks.
const tasksWatcher = chokidar.watch(`${TASKS_DIR}/**/*.json`, {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
  ...POLL(10000),
});

// 4. History.
const historyWatcher = chokidar.watch(HISTORY_PATH, {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 500 },
  ...POLL(30000),  // check less frequently
});

// 5. Diary entries.
const diaryWatcher = chokidar.watch(`${DIARY_DIR}/**/*.json`, {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
});

// 6. Codex sessions — JSONL rollouts under YYYY/MM/DD/.
const codexWatcher = chokidar.watch(`${CODEX_SESSIONS_DIR}/**/rollout-*.jsonl`, {
  persistent: true,
  ignoreInitial: true,
  // Codex rolls every event into its own JSONL line — wait for ~2s of
  // write quiescence so we don't ship mid-write.
  awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 200 },
  ...POLL(5000),
});

// 8. OpenCode SQLite — watch the db + WAL only. SQLite in WAL mode writes new
// rows to the .db-wal file; the main .db is touched on checkpoint. Together
// those two catch every real write.
//
// We deliberately do NOT watch the .db-shm sidecar. The -shm is the WAL index
// in shared memory; SQLite touches it on *every* connection open — including
// our own read-only opens during a sync (listSessions/exportRawSession). With
// -shm watched, each sync's own DB reads bumped -shm's mtime, the poller saw a
// "change", and armed another sync — a self-sustaining ~10s loop that ran even
// when OpenCode wasn't running (verified 2026-07-13: -shm mtime advancing with
// no OpenCode process alive, ~830 spurious ticks per 2k log lines). Watching
// only .db + .db-wal breaks the loop: our reads don't append to -wal, so a
// genuine OpenCode write is still the only thing that fires an event.
const opencodeWatcher = chokidar.watch(
  [`${OPENCODE_DB_PATH}`, `${OPENCODE_DB_PATH}-wal`],
  {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 2500, pollInterval: 500 },
    ...POLL(10000),
  },
);

// 8b. Hermes SQLite — the same rule as OpenCode: the db and its WAL, never the
// -shm that our own read-only opens touch. One db per Hermes profile.
const HERMES_DB_PATHS = hermesBackend.dbPaths();
const hermesWatcher = chokidar.watch(
  HERMES_DB_PATHS.flatMap((p) => [p, `${p}-wal`]),
  {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 2500, pollInterval: 500 },
    ...POLL(10000),
  },
);

// 8c. Pi sessions — one JSONL per session under <agent dir>/sessions/<enc-cwd>/.
// Same quiescence rule as Codex: Pi appends a line per entry.
const piWatcher = chokidar.watch(
  PI_SESSION_DIRS.map((dir) => `${dir}/**/*.jsonl`),
  {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 200 },
    ...POLL(5000),
  },
);

// 9. Per-project agent memory files (Claude Code ~/.claude/projects/<hash>/memory/*.md).
// Agents write reference/feedback/project-state notes here between sessions —
// the richest cross-session knowledge surface, now indexed + synced.
const agentMemoryWatcher = chokidar.watch(CLAUDE_SESSION_ROOTS.map((root) => `${root}/*/memory/*.md`), {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
  ...POLL(10000),
});

// 10. Cleanup marker — a change means Claude Code trimmed/deleted transcripts;
// schedule a reconcile ship so the server converges to the new on-disk set.
const cleanupWatcher = chokidar.watch(LAST_CLEANUP_PATH, {
  persistent: true,
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 200 },
  ...POLL(30000),
});

// Wire up all watchers. Every add/change just arms the debounced ship —
// the daemon no longer cares which source/type changed, because the sync
// client rescans and ledgers everything itself.
const watchers: Record<string, chokidar.FSWatcher> = {
  sessions: sessionWatcher,
  plans: plansWatcher,
  tasks: tasksWatcher,
  history: historyWatcher,
  diary: diaryWatcher,
  codex: codexWatcher,
  opencode: opencodeWatcher,
  hermes: hermesWatcher,
  pi: piWatcher,
  agentMemory: agentMemoryWatcher,
  cleanup: cleanupWatcher,
};

// 11. Resume-guard — watched separately because its handler is NOT the
// debounced ship: it must snapshot the shadow immediately, before the resume
// rewrite lands. Fast poll for the same reason. `ignoreInitial: false` also
// snapshots whatever resume was last recorded when the daemon starts.
const resumeWatcher = chokidar.watch(CURRENT_RESUME_PATH, watchOpts({
  interval: 1000,
  ignoreInitial: false,
}));
resumeWatcher
  .on('add', (p) => { void onResumeSignal(p); })
  .on('change', (p) => { void onResumeSignal(p); })
  .on('error', (error) => { daemonLog.error('[resume-guard] watcher error', { err: String(error) }); });

for (const [name, watcher] of Object.entries(watchers)) {
  watcher
    .on('ready', () => {
      daemonLog.info(`${name} watcher ready`);
    })
    .on('add', (path) => {
      daemonLog.info(`[${name}] New: ${path}`);
      scheduleSync();
    })
    .on('change', (path) => {
      daemonLog.info(`[${name}] Modified: ${path}`);
      scheduleSync();
    })
    .on('error', (error) => {
      daemonLog.error(`[${name}] watcher error`, { err: String(error) });
    });
}

// ── Startup banner ──────────────────────────────────────────────────
daemonLog.info(`chat-recall ship daemon started (thin collector — no local index)`);
daemonLog.info(`  Watching sessions: ${CLAUDE_SESSION_ROOTS.join(', ')}`);
daemonLog.info(`  Watching plans:    ${PLANS_DIR}`);
daemonLog.info(`  Watching tasks:    ${TASKS_DIR}`);
daemonLog.info(`  Watching history:  ${HISTORY_PATH}`);
daemonLog.info(`  Watching diary:    ${DIARY_DIR}`);
daemonLog.info(`  Watching codex:    ${CODEX_SESSIONS_DIR}`);
daemonLog.info(`  Watching opencode: ${OPENCODE_DB_DIR}`);
daemonLog.info(`  Watching hermes:   ${HERMES_DB_PATHS.join(', ')}`);
daemonLog.info(`  Watching pi:       ${PI_SESSION_DIRS.join(', ')}`);
daemonLog.info(`  Watching agent memory: ${CLAUDE_SESSION_ROOTS.map((root) => `${root}/*/memory/`).join(', ')}`);
daemonLog.info(`  Resume-guard:      ${CURRENT_RESUME_PATH}`);
daemonLog.info(`  Debounce: ${DEBOUNCE_MS}ms · ships via syncIncremental() to the configured server`);
daemonLog.info(`  Ready for changes...`);

// Slow heartbeat: a quiet machine still converges even when no file
// events fire (e.g. sessions written while the daemon was down). Also
// kick one initial ship shortly after startup to drain any backlog.
setInterval(() => { ticks.request('sync', TICK_PRIORITY.sync, () => shipToServer('heartbeat')); }, 15 * 60 * 1000).unref();

/**
 * A liveness beat, independent of whether there was anything to sync.
 *
 * Staleness used to be inferred from the ABSENCE of sync_walk events, which has
 * two holes. A machine that never completed a walk has nothing to go quiet, so
 * a collector broken from its first run reads as no machine rather than a
 * broken one. And a walk only reports when a sync happens, so the quiet window
 * before the server can call a collector dead has to be wide enough to cover a
 * closed laptop -- six hours, during which a customer's history has stopped and
 * nothing says so.
 *
 * This beats on a fixed interval whether or not work happened, so the server
 * can alert on a gap measured in minutes.
 *
 * It carries the two numbers that diagnosed the OOM: rss, and how many file
 * watchers are open. 17,046 watchers and 2.1 GB was the shape of that failure,
 * and it was only visible by attaching a debugger to one machine.
 *
 * Numbers only, and the same consent gate as every other event -- record()
 * rejects a payload carrying a path, project or session id structurally.
 */
/**
 * How many handles the process holds — the number that identified the watcher
 * leak (17,046 of them, against 4,255 after the fix).
 *
 * _getActiveHandles is undocumented and absent from @types/node, so it is
 * reached through a narrow cast rather than `any`: the daemon's tsconfig is the
 * strict one, and this file is what runs on every user's machine all day.
 * Absent on a runtime that does not expose it, which reports 0 rather than
 * failing a heartbeat over a diagnostic.
 */
function activeHandleCount(): number {
  const get = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles;
  try { return typeof get === 'function' ? get.call(process).length : 0; } catch { return 0; }
}

const HEARTBEAT_MS = Math.max(60, Number(process.env.CHAT_RECALL_HEARTBEAT_SECS) || 300) * 1000;
function beat(): void {
  try {
    record({
      kind: 'collector_heartbeat',
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      watchers: activeHandleCount(),
      uptimeMin: Math.round(process.uptime() / 60),
    });
    void flush().catch(() => {});
  } catch { /* a measurement must never break what it measures */ }
}
// First beat early, so a collector that dies in its first minutes is still a
// machine the server has heard from rather than one it never knew about.
setTimeout(beat, 60_000);
setInterval(beat, HEARTBEAT_MS).unref();
setTimeout(() => { ticks.request('sync', TICK_PRIORITY.sync, () => shipToServer('startup')); }, 20_000);

// The bundle we booted with. A daemon keeps whatever code Node already parsed,
// so replacing dist/watch.js changes nothing until the process restarts — which
// silently kept THREE separate fixes out of effect for a day each (see
// self-restart.ts). Checked on the liveness tick: cheap (one stat) and frequent
// enough that a build is picked up within a minute.
const BOOT_CODE = codeFingerprint();
if (BOOT_CODE) {
  daemonLog.info(`running bundle ${BOOT_CODE.path} (${BOOT_CODE.size} bytes)`);
}

// ── Log rotation ─────────────────────────────────────────────────────
//
// Only for the service managers whose redirection WE write: launchd's
// StandardOutPath and the Windows Scheduled Task's `>>`. A systemd unit we
// render sends output to the journal, which rotates itself — but units written
// before that change still carry `StandardOutput=append:…/watch.log`, so this
// runs there too.
//
// The rule (copy + truncate, never rename) and the incident that proved it live
// in log-rotate.ts, with the test that pins them.
{
  const r = rotateLogIfLarge(join(getDataDir(), 'watch.log'));
  if (r.rotated) {
    daemonLog.info(`rotated watch.log at ${(r.sizeBefore / 1048576).toFixed(0)}MB → watch.log.1 (copy+truncate; the path is preserved)`);
  }
}

// ── Collector health ─────────────────────────────────────────────────
//
// The daemon crash-looped for eight days without telling anyone: systemd
// restarted it silently, the aborts went to a log nobody tails, and the only
// symptom a user could see was a lag number in the web app they happened to
// notice. This file is how the CLI, `doctor` and the MCP find out — a collector
// that cannot ship has to say so where the user already looks.
const PROC_START = Date.now();
const targetHealth: Record<string, TargetHealth> = {};

// Decided once: after the first publish the file describes THIS process, so a
// later read cannot tell whether the one before it crashed.
const BOOT_CRASHES = crashesAtBoot(readCollectorHealth(), PROC_START);

function publishHealth(): void {
  const crashes = recentCrashes(BOOT_CRASHES);
  // MERGE, do not overwrite. The sync walk writes `progress` into this same
  // file; a plain write from the heartbeat would erase it every 60 seconds.
  // `starts` held every start, clean ones included, and is dropped here.
  updateCollectorHealth(Object.assign({
    v: 1 as const,
    updatedAt: Date.now(),
    startedAt: PROC_START,
    restartsLastHour: crashes.length,
    targets: targetHealth,
  }, { crashes, cleanExitAt: undefined, starts: undefined }));
}

// ── Shadow retention ────────────────────────────────────────────────────
//
// The shadow archive had no retention policy and grew forever on the user's own
// disk: 1.3 GB across 15,720 files on this machine. A background agent silently
// consuming a gigabyte-plus of someone else's laptop is how you get uninstalled.
//
// Only fully-acked shadows are eligible. A shadow exists so a resume that
// truncates the live file cannot destroy unshipped records — so until every
// configured target has acked the session, it may be the last copy in existence
// and is untouchable at any age or size.
//
// Runs on a slow timer, never from the 1-second resume guard: this walks the
// whole archive and stats every file, which is exactly the work that must not
// sit on a hot path.
const SHADOW_PRUNE_MS = Number(process.env.CHAT_RECALL_SHADOW_PRUNE_MS) || 6 * 60 * 60 * 1000;

async function shadowPruneTick(): Promise<void> {
  try {
    const { pruneShadow } = await import('@chat-recall/engine/transcript/shadow-prune.js');
    const { getSyncedRows } = await import('../src/sync-ledger.js');
    const { getBackend } = await import('@chat-recall/engine/core/tool-backend.js');
    const servers = syncTargetUrls();
    if (servers.length === 0) return;   // nothing has been shipped anywhere yet

    // One ledger read per target, then a pure membership test per shadow —
    // rather than a ledger lookup per file.
    const acked = servers.map((s) => getSyncedRows(s));

    const result = pruneShadow({
      isFullyAcked: (tool, rawId) => {
        // The ledger is keyed by PREFIXED id; the shadow filename is the raw id.
        let prefixed = rawId;
        try { prefixed = getBackend(tool).toPrefixedId(rawId); } catch { /* unknown tool → raw id */ }
        // EVERY target, not any: a session shipped to one server and not the
        // other still needs its shadow for the one that is behind.
        return acked.every((m) => {
          const row = m.get(prefixed);
          if (!row) return false;
          // A DELIVERY RECEIPT, not merely "the walk looked at this".
          //
          // The ledger writes a bare {m} row in several places that ship
          // NOTHING — a null build, an unchanged-content skip, an empty append
          // tail — so the row's existence proves only that the walk reached the
          // session. Two fields are written exclusively after the server acked a
          // batch containing it:
          //   o > 0  the byte cursor the server confirmed (append-only path)
          //   h      the content hash stamped by the convBatch ack (FULL path)
          // Anything else counts as not-yet-shipped, which keeps the shadow.
          return (row.o ?? 0) > 0 || typeof row.h === 'string';
        });
      },
    });
    if (result.deleted > 0) {
      daemonLog.info(`shadow prune: removed ${result.deleted} of ${result.scanned} archive(s), `
        + `freed ${(result.freedBytes / 1048576).toFixed(0)}MB, `
        + `${(result.remainingBytes / 1048576).toFixed(0)}MB remaining `
        + `(${result.keptUnacked} kept — not yet acked everywhere)`);
    }
  } catch (err) {
    daemonLog.error(`shadow prune failed (harmless, retries next tick): ${err instanceof Error ? err.message : err}`);
  }
}
// First pass a few minutes in, so startup work finishes first.
setTimeout(() => { ticks.request('housekeeping', TICK_PRIORITY.housekeeping, shadowPruneTick); }, 5 * 60_000);
setInterval(() => { ticks.request('housekeeping', TICK_PRIORITY.housekeeping, shadowPruneTick); }, SHADOW_PRUNE_MS).unref();

/** The servers this machine syncs to, for health reporting. Best-effort. */
/** The health record this module maintains, for tests. */
export function _targetHealth(): Record<string, { lastOkAt: number | null; failures: number; lastError?: string }> {
  return targetHealth;
}

function syncTargetUrls(): string[] {
  try { return loadAllCredentials().map((c) => c.serverUrl); } catch { return []; }
}

/** Record one target's sync outcome for the health file. The rule itself lives
 *  in the engine (applySyncOutcome) so it can be tested without booting this
 *  daemon's watchers and timers. */
export function noteSyncOutcome(server: string, ok: boolean, err?: string, accepted = 0): void {
  targetHealth[server] = applySyncOutcome(targetHealth[server], { ok, accepted, error: err });
  publishHealth();
}

publishHealth();
{
  const n = recentCrashes(BOOT_CRASHES).length;
  if (n >= CRASHLOOP_RESTARTS) {
    daemonLog.error(`WARNING: this collector crashed ${n} times in the last hour.`
      + ` Sync is probably falling behind. Health: ${collectorHealthPath()}`);
  }
}

// Liveness heartbeat for the journal.
setInterval(() => {
  // Before reporting liveness, make sure we are still the current code. Restarts
  // mid-sync are safe: the ledger only advances on server-acked writes, so an
  // interrupted pass re-ships rather than skipping.
  if (checkSelfRestart({ boot: BOOT_CODE, log: (m) => daemonLog.info(`${m}`) })) return;
  daemonLog.info(`Heartbeat - ${pendingFileCount} pending file event(s), sync ${syncInFlight ? 'in-flight' : 'idle'}`);
  // Refresh updatedAt, so "has not reported in 30 minutes" means the daemon is
  // gone or wedged, rather than merely idle.
  publishHealth();
}, 60000);

// Cross-tool sync intents (Model B): poll the server(s) for queued intents the
// UI created and execute them locally. 45s cadence keeps "click in UI → files
// copied on disk" feeling prompt without hammering the server. Best-effort —
// errors are swallowed inside the drainer and retried next tick.
//
// The in-flight flag is a single point of failure: it is only cleared in the
// `finally`, so ONE await that never settles means the daemon stops draining
// forever, silently — no error, no log, just a queue that never empties (seen
// on desktop: 18 intents pending for days while the daemon logged healthy
// heartbeats the whole time). Every request in the drain path is now bounded,
// and this watchdog is the backstop for whatever comes next: if a tick has
// been running longer than any legitimate drain, say so and start a new one.
let intentDrainInFlight = false;
let intentDrainStartedAt = 0;
let intentDrainGeneration = 0;
const DRAIN_STALL_MS = 5 * 60_000;

/** @returns true when this tick actually applied something. */
async function drainIntentsTick(): Promise<boolean> {
  if (intentDrainInFlight) {
    const stuckMs = Date.now() - intentDrainStartedAt;
    if (stuckMs < DRAIN_STALL_MS) return false;
    daemonLog.error(`sync-intents: previous drain has been running ${Math.round(stuckMs / 1000)}s — abandoning it and starting a fresh tick`);
  }
  intentDrainInFlight = true;
  intentDrainStartedAt = Date.now();
  // Generation guard: if an abandoned tick finally settles, its `finally` must
  // not clear the flag out from under the tick that replaced it.
  const gen = ++intentDrainGeneration;
  try {
    const r = await drainSyncIntents();
    if (r.processed > 0) {
      daemonLog.info(`sync-intents: ${r.done} done, ${r.errored} errored`);
      // Applying an intent wrote files into toolkit dirs the chokidar watcher
      // does NOT watch — push them up now so the UI reflects the change in
      // seconds, instead of waiting for the 15-min heartbeat.
      // Inline, NOT ticks.request(): we are already inside a queued task, and
      // asking the serial queue to run another task from within one would wait
      // for a slot this task is itself holding.
      if (r.done > 0) await shipToServer('intent-applied');
    }
    return r.processed > 0;
  } catch (err) {
    daemonLog.error(`sync-intents drain failed: ${err instanceof Error ? err.message : err}`);
    return false;
  } finally {
    if (gen === intentDrainGeneration) intentDrainInFlight = false;
  }
}
// ADAPTIVE POLL. A fixed 15s tick is 5,760 requests a day PER TARGET for a
// queue that is almost always empty — and undici's idle keep-alive is 4s, so at
// that cadence nearly every one is a fresh TCP + TLS handshake. On a laptop
// that is a radio wake and a negotiation, thousands of times a day, to learn
// "nothing pending".
//
// Back off while idle, snap back the instant there is work: a user who clicks
// something in the UI still sees it applied within seconds, because any tick
// that finds work resets the interval to the floor.
const INTENT_POLL_MIN_MS = 15_000;
const INTENT_POLL_MAX_MS = 5 * 60_000;
let intentPollMs = INTENT_POLL_MIN_MS;
let intentTimer: NodeJS.Timeout | null = null;

function scheduleIntentPoll(ms: number): void {
  if (intentTimer) clearTimeout(intentTimer);
  intentTimer = setTimeout(() => {
    // Through the queue like everything else, so a drain never overlaps a sync
    // walk or a code sweep. The adaptive backoff is preserved: the poll is
    // rescheduled from inside the task, once it has actually run.
    ticks.request('intents', TICK_PRIORITY.intents, async () => {
      const found = await drainIntentsTick();
      // Found work → poll eagerly again. Found nothing → double, up to the cap.
      intentPollMs = found ? INTENT_POLL_MIN_MS : Math.min(intentPollMs * 2, INTENT_POLL_MAX_MS);
      scheduleIntentPoll(intentPollMs);
    });
  }, ms);
  intentTimer.unref?.();
}
scheduleIntentPoll(5_000);

// Automatic code intelligence (codeindex merge). The daemon DISCOVERS the
// workspaces you actually work in — distinct project paths across ALL tool
// sessions in the recent window — and indexes each with codeindex, then syncs
// the findings/hotspots/actions to every logged-in server. No manual
// `chat-recall code index`. codeindex itself decides what's a scannable
// workspace (it walks up for markers and refuses $HOME and /), so the daemon
// applies no homemade path filters beyond "still exists on disk".
// On by default; CHAT_RECALL_CODE_INDEX=0 disables, *_MINUTES/_MAX/_DAYS tune it.
const CODE_INDEX_ON = process.env.CHAT_RECALL_CODE_INDEX !== '0';
const CODE_INDEX_MS = Math.max(15, parseInt(process.env.CHAT_RECALL_CODE_INDEX_MINUTES || '180', 10)) * 60 * 1000;
const CODE_INDEX_MAX = Math.max(1, parseInt(process.env.CHAT_RECALL_CODE_INDEX_MAX || '50', 10));
const CODE_INDEX_WINDOW_DAYS = Math.max(1, parseInt(process.env.CHAT_RECALL_CODE_INDEX_DAYS || '120', 10));
let codeIndexInFlight = false;

/** Workspaces to index = distinct project paths from recent sessions across all
 *  tools, that still exist on disk, newest-active first. No .git/marker check —
 *  codeindex is the authority on what's scannable. */
function discoverWorkspaces(): string[] {
  const sinceMs = Date.now() - CODE_INDEX_WINDOW_DAYS * 86_400_000;
  const newest = new Map<string, number>();
  // Registry-driven, not a hardcoded array: the old list had silently gone
  // stale and omitted Antigravity, so its workspaces were never code-indexed.
  for (const b of listAvailableBackends()) {
    let refs: Array<{ projectPath: string; mtime: number }> = [];
    try { refs = b.listSessions({ sinceMs, previews: false }); } catch { /* unreadable */ }
    for (const r of refs) {
      if (!r.projectPath) continue;
      const prev = newest.get(r.projectPath);
      if (prev === undefined || r.mtime > prev) newest.set(r.projectPath, r.mtime);
    }
  }
  // Honor the SAME exclusions the sync path uses (local settings — the daemon
  // has no server tenant config here). Without this, code-intelligence walked
  // every session's project tree regardless of exclude rules — which on macOS
  // trips Photos/Music/Documents permission prompts when a path sits near a
  // protected folder, and indexes repos the user explicitly excluded. Excluded
  // = never handed to codeindex, so its filesystem walk never starts there.
  let excluded: string[] = [];
  let includeProjects: string[] = [];
  try {
    const s = loadSettings();
    excluded = [...(s.sync?.excludeProjects ?? []), ...(s.privacy?.projectDenylist ?? [])].filter(Boolean);
    includeProjects = (s.sync?.includeProjects ?? []).filter(Boolean);
  } catch { /* settings unreadable — no extra exclusions, personal-dir default still applies */ }
  const isExcluded = (p: string) => excluded.some((x) => p.includes(x));

  const candidates = [...newest.entries()]
    .filter(([p]) => !isExcluded(p))
    // Personal folders (Pictures/Music/Documents/…) are skipped by default —
    // opt a specific path back in via sync.includeProjects.
    .filter(([p]) => !isPersonalPath(p, includeProjects))
    .filter(([p]) => { try { return existsSync(p); } catch { return false; } })
    .filter(([p]) => isCodeWorkspace(p))
    .sort((a, b) => b[1] - a[1]);

  // Drop a directory that merely CONTAINS another candidate. A session whose
  // cwd was ~/code/personal made that whole tree a candidate, so codeindex was
  // handed the parent of twenty repos and spent 78 seconds on it before giving
  // up — every 180 minutes, forever.
  const roots = candidates.map(([p]) => p);
  const notAnAncestor = ([p]: [string, number]) =>
    !roots.some((other) => other !== p && other.startsWith(p.endsWith(sep) ? p : p + sep));

  return candidates.filter(notAnAncestor).slice(0, CODE_INDEX_MAX).map(([p]) => p);
}

/**
 * Is this directory actually a repository we can index?
 *
 * The log was full of `code intelligence: indexing /` and `indexing /tmp` and
 * `indexing /home/user/code/personal`, each costing a process spawn and up to
 * 78 seconds before codeindex refused it — and each retried on the next sweep,
 * forever, because nothing here filtered on anything but existsSync.
 *
 * A marker file at the path itself is the test. Not a walk upward: the point is
 * to reject the PARENT of a repo, and a parent inherits nothing.
 */
const WORKSPACE_MARKERS = [
  '.git', 'package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'setup.py',
  'pom.xml', 'build.gradle', 'composer.json', 'Gemfile', 'mix.exs', 'deno.json',
];

function isCodeWorkspace(p: string): boolean {
  // Filesystem roots and home directories are never a workspace; codeindex
  // refuses them anyway, but only after we have paid for the spawn.
  try {
    const resolved = resolve(p);
    if (resolved === sep || resolved === homedir() || dirname(resolved) === resolved) return false;
  } catch { return false; }
  return WORKSPACE_MARKERS.some((m) => {
    try { return existsSync(join(p, m)); } catch { return false; }
  });
}

async function codeIndexTick(): Promise<void> {
  if (codeIndexInFlight) return;
  codeIndexInFlight = true;
  try {
    const creds = loadAllCredentials();
    if (creds.length === 0) return;
    const discovered = discoverWorkspaces();
    if (discovered.length === 0) return;
    // LEAST-RECENTLY-INDEXED FIRST. discoverWorkspaces() sorts by recency, which
    // is right for a first run and wrong for every run after it: the busiest repo
    // is always first, so during the crash-loop (median uptime ~105s) the same
    // one or two were re-indexed on every restart and the tail of the list was
    // never reached — 8,919 `indexing` lines against 382 completions. The cursor
    // records COMPLETIONS only, so a workspace that fails is retried rather than
    // silently marked done.
    pruneCursor(discovered);
    const workspaces = orderByStaleness(discovered);
    const { collectCode, resolveCodeindexBin, COLLECTOR_VERSION } = await import('@chat-recall/engine/core/code/collector.js');
    let bin: string;
    try { bin = await resolveCodeindexBin(true); }   // resolve/install codeindex once per pass
    catch (e) { daemonLog.error(`code intelligence skipped — codeindex unavailable: ${e instanceof Error ? e.message : e}`); return; }
    let ok = 0, unchanged = 0;
    const cursor = readCursor();
    const memBudget = startBudget(usedMb(rssMb()));
    for (const ws of workspaces) {
      // The pass stops at the memory bound (issue #16). It used to add a
      // workspace on top of a heap that was already full — the cgroup peak
      // reached 1.5 GiB and this pass was the largest single source of it. The
      // work is not lost: the cursor records completions, so the next pass
      // continues with the workspaces that wait.
      const used = usedMb(rssMb());
      if (shouldPause(used, memBudget, ok)) {
        // Return the pages before the pass pauses. Without this the daemon sat at
        // the bound for the rest of the run, because V8 keeps committed pages it
        // got back from a full heap.
        releaseMemory();
        reclaimCgroup();
        daemonLog.info(`code intelligence: paused at the memory bound (used=${used}MB, started at ${memBudget.baselineMb}MB) — ${workspaces.length - ok - unchanged} workspace(s) wait for the next pass`);
        break;
      }
      // A workspace whose code did not change since its last completed scan
      // gives the same result again. Every restart used to start a pass that
      // rescanned all of them.
      const fp = workspaceFingerprint(ws, COLLECTOR_VERSION);
      if (isUnchangedSinceIndexed(ws, fp, cursor)) { unchanged++; continue; }
      // Per-workspace log line — when this tick OOMs or hangs, the log names
      // WHERE. (The 2026-07-03 crash hunt had to reconstruct this from GC
      // timestamps; never again.)
      const t0 = Date.now();
      daemonLog.info(`code intelligence: indexing ${ws} …`);
      let result;
      try { result = await collectCode({ workspace: ws, binPath: bin }); }
      catch (e) {
        daemonLog.info(`code intelligence: skipped ${ws} after ${Math.round((Date.now() - t0) / 1000)}s (${e instanceof Error ? e.message : e})`);
        continue;   // not a scannable workspace (codeindex refused) or transient — skip
      }
      for (const cred of creds) {
        const base = cred.serverUrl.replace(/\/+$/, '');
        const headers: Record<string, string> = { 'content-type': 'application/json', ...(cred.token ? { authorization: `Bearer ${cred.token}` } : {}) };
        try { await fetchWithTimeout(`${base}/api/code/index`, { method: 'POST', headers, body: JSON.stringify(result) }, 60_000); } catch { /* retry next tick */ }
      }
      // Completed: this workspace goes to the back of the queue so the next
      // sweep — or the next restart — moves on to one that has waited longer.
      noteIndexed(ws, Date.now(), fp);
      ok++;
      releaseMemory();   // return this workspace's pages before the next one starts
      reclaimCgroup();   // and take back the file pages the workspace read
    }
    if (ok > 0 || unchanged > 0) daemonLog.info(`code intelligence: indexed ${ok}/${workspaces.length} workspace(s), ${unchanged} unchanged`);
    // The file pages of the pass are most of its cgroup peak.
    releaseMemory();
    reclaimCgroup();
  } finally {
    codeIndexInFlight = false;
  }
}
if (CODE_INDEX_ON) {
  setInterval(() => { ticks.request('codeIndex', TICK_PRIORITY.codeIndex, codeIndexTick); }, CODE_INDEX_MS).unref();
  setTimeout(() => { ticks.request('codeIndex', TICK_PRIORITY.codeIndex, codeIndexTick); }, 90_000);   // first pass shortly after startup
  daemonLog.info(`  Code intelligence: AUTO — discovers your repos & indexes them (every ${CODE_INDEX_MS / 60000}m · ${CODE_INDEX_WINDOW_DAYS}d window · max ${CODE_INDEX_MAX})`);
}

// ── Resident guard: keep the cgroup small between passes ──────────────────
// The pass reclaims at its own boundaries, but the file pages keep growing
// between them: the transcripts are read, the watcher records inotify events,
// and every page stays in `memory.current` and in the unit peak. A tick every
// 30 s returns whatever sits above DEFAULT_RECLAIM_FILE_MB, so the peak tracks
// the live heap. Report 14:57:24 showed 50 MB of heap and 537 MB of rss while
// `memory.current` held 1.66 GB.
const STARTED_AT = Date.now();
let overBoundTicks = 0;

let lastWatchdogPingAt = 0;
function residentTick(): void {
  // A ping from this tick means the main thread still runs. If it stops, systemd
  // restarts the daemon (WatchdogSec in the unit).
  if (shouldPingWatchdog(process.env, Date.now(), lastWatchdogPingAt)) {
    lastWatchdogPingAt = Date.now();
    try { spawn('systemd-notify', ['WATCHDOG=1'], { stdio: 'ignore' }).on('error', () => { /* no systemd-notify: nothing to ping */ }).unref(); } catch { /* the unit's watchdog decides */ }
  }
  const dir = cgroupDir();
  const fileMb = dir ? memoryStatMb(dir, 'file') : null;
  if (shouldReclaim(fileMb)) {
    reclaimCgroup(DEFAULT_RECLAIM_FILE_MB);
    const mem = process.memoryUsage();
    const mb = (n: number): number => Math.round(n / 1048576);
    daemonLog.info(`resident: returned the page cache above ${DEFAULT_RECLAIM_FILE_MB}MB (file=${fileMb}MB; rss=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}MB external=${mb(mem.external)}MB arrayBuffers=${mb(mem.arrayBuffers)}MB)`);
  }
  releaseMemory();
  // The hard bound (issue #16). `memory.reclaim` returns file pages only; the
  // anonymous memory of a long-lived isolate stays, so two ticks above the bound
  // in a row end this process and the unit starts a clean one.
  const used = usedMb(rssMb());
  const maxMb = hardMaxMb();
  overBoundTicks = used > maxMb ? overBoundTicks + 1 : 0;
  if (shouldRestartForMemory(used, maxMb, overBoundTicks, Date.now() - STARTED_AT)) {
    daemonLog.info(`resident: memory at ${used}MB stays above the ${maxMb}MB hard bound — exiting for a clean start`);
    process.exit(0);
  }
}
setInterval(residentTick, 10_000).unref();
setTimeout(residentTick, 45_000);

// ── CLI self-update: keep the daemon current with the logged-in server ──────
// Checksum-pinned, same-origin, default-on for self-host (CHAT_RECALL_AUTO_UPDATE
// overrides). On success the watch service restarts onto the new binary.
async function autoUpdateTick(): Promise<void> {
  for (const cred of loadAllCredentials()) {
    const base = cred.serverUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = cred.token ? { authorization: `Bearer ${cred.token}` } : {};
    try {
      const r = await runAutoUpdate(base, headers, CLI_VERSION);
      if (r.updated) daemonLog.info(`auto-update: ${r.reason} (${base}) — restarting service`);
      else if (!/already current|disabled|no CLI release/.test(r.reason)) daemonLog.info(`auto-update: ${r.reason} (${base})`);
    } catch { /* best effort — never crash the daemon */ }
  }
}
// The service definition this version wants, applied to the one on disk.
//
// An upgrade never rewrote the unit -- installService() runs only when someone
// types `chat-recall watch --install-service` -- so every supervision fix
// shipped to nobody. Machines kept whatever unit they were installed with,
// including systemd's default start limiter, which abandons a crash-looping
// collector permanently and silently. A daemon start is what an upgrade
// produces, so the refresh belongs here.
//
// Immediate, not on a timer: the window this closes is a daemon that is about
// to die again. daemon-reload only, so this does not restart itself.
try {
  const { refreshServiceDefinition } = await import('../src/service-installer.js');
  if (refreshServiceDefinition()) daemonLog.info('service definition refreshed to this version');
} catch { /* never block collection on supervision housekeeping */ }

setTimeout(() => { void autoUpdateTick(); }, 30_000);
setInterval(() => { void autoUpdateTick(); }, 6 * 60 * 60 * 1000).unref();

// ── Collector-version migration: re-derive projects indexed by an older
//    collector once on startup (after any self-update settles). Reuses the
//    same collect+push path as codeIndexTick; the store prune cleans old FPs.
async function collectorMigrationOnce(): Promise<void> {
  const creds = loadAllCredentials();
  if (creds.length === 0) return;
  const { collectCode, resolveCodeindexBin, COLLECTOR_VERSION } = await import('@chat-recall/engine/core/code/collector.js');
  let bin: string;
  try { bin = await resolveCodeindexBin(true); } catch { return; }
  for (const cred of creds) {
    const base = cred.serverUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(cred.token ? { authorization: `Bearer ${cred.token}` } : {}) };
    const reindex = async (rootPath: string): Promise<boolean> => {
      try {
        const result = await collectCode({ workspace: rootPath, binPath: bin });
        const res = await fetchWithTimeout(`${base}/api/code/index`, { method: 'POST', headers, body: JSON.stringify(result) }, 60_000);
        return res.ok;
      } catch { return false; }
    };
    try {
      const r = await runCollectorMigration({ base, authHeaders: headers, current: COLLECTOR_VERSION, reindex, log: (m) => daemonLog.info(`${m}`) });
      if (r.reindexed || r.failed || r.missing) daemonLog.info(`collector migration (${base}): re-derived ${r.reindexed}, failed ${r.failed}, skipped-missing ${r.missing}`);
    } catch { /* best effort */ }
  }
}
if (CODE_INDEX_ON) setTimeout(() => { void collectorMigrationOnce(); }, 150_000);

// ── Graceful shutdown ───────────────────────────────────────────────
// No child processes to reap anymore (summary generation moved
// server-side), so shutdown is just: close watchers, flush, exit.
function shutdown(signal: string): void {
  daemonLog.info(`Received ${signal}, shutting down...`);
  // An in-flight sync that finishes now must not install or restart anything:
  // the service manager is already stopping this process.
  stopAutoUpdates();
  // Coalesced ledger acks must reach disk before we go, or the next start
  // re-ships everything acked since the last flush.
  try { flushLedger(); } catch (e) { daemonLog.error(`ledger flush on shutdown failed: ${String(e)}`); }
  for (const watcher of Object.values(watchers)) {
    void watcher.close();
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  // Give in-flight logging a beat to flush, then exit.
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// WINDOWS HAS NO SIGTERM. `process.kill(pid,'SIGTERM')` and `schtasks /End`
// both map to TerminateProcess, so the handler above never ran: watchers stayed
// open, the debounce timer was never cleared, and an in-flight sync died
// mid-HTTP with its coalesced ledger acks still only in memory — which on the
// next start re-ships everything since the last flush.
//
// Ctrl+Break and console close DO raise events Node surfaces, and 'beforeExit'
// covers an ordinary run-to-completion. None of these fire on a hard kill;
// nothing can. What they do cover is every shutdown Windows lets us observe.
if (process.platform === 'win32') {
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
}
// Last line of defence on every platform: flush the ledger even if we are
// leaving for a reason nobody handled.
// Exit 0 is a stop and EXIT_CODE_CODE_CHANGED is the restart onto a new bundle;
// the next start counts anything else as a crash. A heap abort or a SIGKILL
// never reaches this handler, which is what makes it the right place.
process.on('exit', (code) => {
  try { flushLedger(); } catch { /* leaving anyway */ }
  if (code === 0 || code === EXIT_CODE_CODE_CHANGED) markCleanExit();
});
