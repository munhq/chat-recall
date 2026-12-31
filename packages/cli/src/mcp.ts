#!/usr/bin/env node
/**
 * `chat-recall-mcp` — the STDIO entry point.
 *
 * The 55 tools themselves live in @chat-recall/engine/mcp/tools.js, because two
 * hosts now serve them: this process (one user, their own machine, spawned by
 * their AI tool) and the server's remote /mcp endpoint (many users at once, over
 * OAuth). Keeping the surface in one place is what stops those two drifting into
 * different products.
 *
 * What stays HERE is everything that is true only of a local process:
 *
 *   - the stdio transport,
 *   - the crash guards, because this process also runs background sync in the
 *     same event loop and a stray rejection there must not drop the tools,
 *   - the background sync loop itself, which reads this machine's transcripts,
 *   - skills delivery into this machine's AI tools,
 *   - the indexer child, which shells out to this package's own cli.js.
 *
 * The last two are handed to the tool surface through setIndexRunner() and
 * setEventReporter() rather than imported by it, so the engine never reaches
 * back into the CLI package.
 */
import { adoptSealkeepSecrets } from '@chat-recall/engine/core/stored-token.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'child_process';
import { onInputFinished, watchParent } from './session-exit.js';
import { createSyncSupervisor } from './sync-supervisor.js';
import { fileURLToPath } from 'node:url';
import {
  createMcpServer, setIndexRunner, setToolkitRunner, setEventReporter, setUpdateNotice, setServerVersion,
  type ToolkitSyncRequest,
} from '@chat-recall/engine/mcp/tools.js';
import type { RemoteArtifactRow } from '@chat-recall/engine/core/toolkit-pull.js';
import { setLoginStarter, type LoginPrompt } from '@chat-recall/engine/mcp/login-prompt.js';
import { openBrowser } from './open-browser.js';
import { readFileSync } from 'node:fs';
import { reportClientEvent } from './client-events.js';
import { updateNotice } from './update-notice.js';
import { beginChannel } from './channel.js';
import { answerWithin, sharedRun, INDEX_REPLY_MS, INDEX_RUNNING_REPLY } from './index-reply.js';

// Wire the host hooks BEFORE the transport accepts a call, so no early request
// can see a half-configured surface.
// The version a caller sees is THIS package's, read from the manifest that
// ships beside dist/. The engine cannot resolve it — its own manifest carries a
// different version — so the host that knows states it.
/** The version of the running server: the sync delegate compares the copy on disk with this one. */
const CLI_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string }).version ?? '0.0.0';
setServerVersion(CLI_VERSION);
setEventReporter(reportClientEvent);
setIndexRunner(runIndexChild);
setToolkitRunner(runLocalToolkitSync);
setUpdateNotice(updateNotice);
setLoginStarter(startLoginChild);

/**
 * Background freshness loop — the architecture's writer. The binary IS the
 * MCP + indexer + sync; there is no separate daemon to install on any OS.
 * Claude Code spawns this process for every session (Windows/macOS/Linux
 * alike, via mcp.json), so it runs exactly while the user works — which is
 * exactly when transcripts change. Each tick pushes the incremental delta
 * via syncIncremental(); the index-lock elects ONE writer among concurrent
 * sessions' MCP processes; the settings watermark makes ticks idempotent.
 * Not logged in → no-op. The 15s startup tick flushes whatever the
 * previous session left behind.
 */
/**
 * Run `chat-recall index` in a CHILD process so a large collect can never OOM
 * the MCP tool server. The child (dist/cli.js) has its own heap; if it dies
 * (OOM/kill), we report it and the MCP stays up serving tools. Strips ANSI,
 * returns the child's summary line(s).
 */
/**
 * Start a device-code sign-in and return the prompt as soon as the server issues
 * it, leaving the child to poll for approval.
 *
 * IN A CHILD PROCESS, and that is not incidental: runLogin() calls
 * process.exit(1) on around seven different failures. In-process, any one of
 * them would take THIS server down mid-session — the stdio connection drops, the
 * client sees -32000, and every recall tool is deregistered. Same reasoning as
 * runIndexChild below.
 *
 * Spawned as `node <this package>/dist/cli.js`, not `chat-recall`, because the
 * published install is `npx -y -p chat-recall chat-recall-mcp` and puts nothing
 * on PATH — the whole reason a new user could not log in at all.
 *
 * The child writes ~/.chat-recall/credentials.json when the user approves, which
 * is how the next tool call picks the login up: nothing needs to be handed back
 * through this promise.
 */
/** Mark a device URL as coming from the MCP, leaving a malformed one alone. */
function withVia(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set('via', 'mcp');
    return u.toString();
  } catch { return url; }
}

function startLoginChild(server: string): Promise<LoginPrompt> {
  return new Promise((resolve, reject) => {
    let cliPath: string;
    try { cliPath = fileURLToPath(new URL('./cli.js', import.meta.url)); }
    catch { reject(new Error('could not locate the CLI entry point')); return; }

    // `init`, NOT `login`. Logging in alone leaves the user with working tools
    // and an empty account: nothing installs the skills, registers the MCP with
    // their other AI tools, or starts the background service that ships new
    // conversations — so every tool would answer "no sessions yet" forever.
    // init does all of it and then syncs, which is the difference between
    // "connected" and "useful".
    //
    // --yes because there is no terminal here to pause for confirmation. init
    // still prints its scope summary, and the message we return names the
    // controls (recall_exclude_path, `chat-recall exclude`) so narrowing is one
    // sentence away rather than buried in a console nobody read.
    const child = spawn(process.execPath, [cliPath, 'init', '--server', server, '--prompt-json', '--yes'], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Outlives this call by design: it polls until the user approves. Detached
      // so a client that restarts the MCP does not abort a sign-in the user is
      // halfway through in their browser.
      detached: true,
    });
    child.unref();

    let out = '';
    let settled = false;
    const fail = (msg: string) => { if (!settled) { settled = true; reject(new Error(msg)); } };

    child.stdout?.on('data', (d) => {
      if (settled) return;
      out += d;
      // The prompt arrives as one JSON line; anything else on stdout is noise.
      for (const line of out.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(t) as { prompt?: LoginPrompt };
          if (parsed.prompt?.url) {
            settled = true;
            // Tell the approval page who is asking, so it stops instructing an
            // editor user to "go back to your terminal" — there isn't one, and
            // the thing finishing the login is this background child.
            const tagged = { ...parsed.prompt, url: withVia(parsed.prompt.url) };
            // Convenience only — the URL is also in the message the agent shows,
            // because an MCP can be running where no browser exists.
            openBrowser(tagged.url);
            resolve(tagged);
            return;
          }
        } catch { /* partial line — wait for more */ }
      }
    });
    child.on('error', (e) => fail(e.message));
    child.on('exit', (code) => fail(`login helper exited (${code ?? 'signal'}) before issuing a code`));
    // The device code itself is valid for ten minutes; if the server has not
    // even issued one in thirty seconds, something is wrong with the server.
    const timer = setTimeout(() => fail('the server did not issue a device code in time'), 30_000);
    timer.unref?.();
  });
}

function spawnIndexChild(force: boolean): Promise<string> {
  return new Promise((resolve) => {
    let cliPath: string;
    try { cliPath = fileURLToPath(new URL('./cli.js', import.meta.url)); }
    catch { resolve('Index unavailable: could not locate the CLI entry point.'); return; }

    const args = [cliPath, 'index'];
    if (force) args.push('--force');
    let out = '', err = '', done = false;
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').trim();
    const finish = (msg: string) => { if (!done) { done = true; resolve(msg); } };

    const child = spawn(process.execPath, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { err += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish('Indexing a large history is still running in the background — it finishes on its own, and the watch daemon syncs continuously regardless.');
    }, 10 * 60_000);
    timer.unref?.();
    child.on('error', (e) => { clearTimeout(timer); finish(`Could not start indexer: ${e.message}`); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        finish(strip(out).split('\n').filter(Boolean).slice(-3).join('\n') || 'Collected + shipped to your chat-recall server.');
      } else {
        // A child killed by a signal reports code === null, so `code` alone
        // yields the useless "exited with code null". Name the signal instead —
        // that string was seen in the field and told us nothing about the cause
        // (it is NOT the OOM path below, which says so explicitly).
        const reason = signal === 'SIGKILL' || code === 134
          ? 'ran out of memory (very large history)'
          : signal
            ? `was killed by ${signal}`
            : `exited with code ${code}`;
        const last = strip(err).split('\n').filter(Boolean).pop() || '';
        finish(`Indexer ${reason}. The watch daemon keeps syncing in the background, so your history still ships incrementally. ${last}`.trim());
      }
    });
  });
}

const sharedIndexRun = sharedRun((force: boolean) => spawnIndexChild(force));

/** The `recall_index` runner: it answers within INDEX_REPLY_MS and the index continues after that. */
function runIndexChild(force: boolean): Promise<string> {
  return answerWithin(sharedIndexRun(force), INDEX_REPLY_MS, INDEX_RUNNING_REPLY);
}

/**
 * Execute `recall_toolkit_sync` immediately on THIS machine when running via
 * local stdio MCP. Returns null when the caller explicitly named a DIFFERENT
 * device, so `tools.ts` falls through to queuing a server-side sync intent for
 * that remote machine.
 */
async function runLocalToolkitSync(req: ToolkitSyncRequest): Promise<string | null> {
  const { hostname } = await import('node:os');
  const localHost = hostname();
  // If the caller targeted another machine, let the server queue handle it.
  if (req.device && req.device !== localHost && req.device !== 'local') {
    // Also tolerate short-hostname vs `.local` macOS Bonjour suffix differences
    // (e.g. `Adrians-MacBook-Air.local` vs `MacBook-Air.local`) only on exact
    // match or base match; anything else (e.g. `desktop`) queues remotely.
    const stripLocal = (s: string) => s.replace(/\.local$/i, '').toLowerCase();
    if (stripLocal(req.device) !== stripLocal(localHost)) {
      return null;
    }
  }

  if (req.scope === 'fan_out') {
    if (req.dryRun) {
      const { discoverLocalArtifacts, planSync } = await import('@chat-recall/engine/core/toolkit-sync.js');
      const rows = await discoverLocalArtifacts();
      const plan = planSync(rows, req.types);
      const lines = [`# Toolkit fan-out preview (${localHost})`, '', `Planned copies: ${plan.reduce((n, p) => n + p.copyTo.length, 0)}`];
      for (const p of plan.slice(0, 40)) {
        lines.push(`- ${p.type} \`${p.name}\`: ${p.source} → ${p.copyTo.join(', ')}`);
      }
      if (plan.length > 40) lines.push(`- …and ${plan.length - 40} more`);
      return lines.join('\n');
    }
    const { executeSyncAll } = await import('@chat-recall/engine/core/toolkit-sync.js');
    const report = await executeSyncAll(req.types);
    if (report.copied.length > 0) {
      try {
        const { syncIncremental } = await import('./sync-client.js');
        await syncIncremental({ scope: 'changed' });
      } catch { /* best-effort */ }
    }
    const lines = [
      `# Toolkit fan-out complete (${localHost})`,
      '',
      `Copied: ${report.copied.length} · already present: ${report.skipped.length} · failed: ${report.failed.length}`,
    ];
    for (const c of report.copied.slice(0, 40)) lines.push(`- + ${c.type} \`${c.name}\` → ${c.toTool}${c.path ? ` (${c.path})` : ''}`);
    if (report.copied.length > 40) lines.push(`- …and ${report.copied.length - 40} more`);
    for (const f of report.failed.slice(0, 20)) lines.push(`- ✗ ${f.type} \`${f.name}\` → ${f.toTool}: ${f.error}`);
    return lines.join('\n');
  }

  // scope === 'pull'
  const { loadAllCredentials, syncIncremental } = await import('./sync-client.js');
  const { fetchWithTimeout } = await import('./http.js');
  const { matchesArtifactName } = await import('./intent-drain.js');
  const { executePull, installedTargetTools } = await import('@chat-recall/engine/core/toolkit-pull.js');

  const targets = loadAllCredentials();
  if (targets.length === 0) {
    return 'Not logged in on this machine — run `chat-recall login` first.';
  }

  const wanted = req.types?.length ? req.types : (['mcp', 'skill', 'command', 'agent', 'instructions'] as const);
  const rows: RemoteArtifactRow[] = [];
  for (const t of targets) {
    const base = t.serverUrl.replace(/\/+$/, '');
    const headers = t.token ? { authorization: `Bearer ${t.token}` } : {};
    for (const type of wanted) {
      try {
        const res = await fetchWithTimeout(`${base}/api/toolkit/browse/${type}?limit=1000`, { headers });
        if (!res.ok) continue;
        const body = (await res.json()) as { items?: RemoteArtifactRow[] };
        for (const it of body.items || []) rows.push(it);
      } catch { /* tolerate single-type failure */ }
    }
  }
  if (rows.length === 0) {
    return 'Nothing on the server to pull. Run `chat-recall index` on the device that has your setup.';
  }

  const filtered = req.name ? rows.filter((r) => matchesArtifactName(r, req.name!)) : rows;
  const explicit = [
    ...(req.explicitMcps ?? []),
    ...(req.name ? [req.name] : []),
  ];
  const installedOnly = !req.allTools && !req.tools?.length;
  const targetTools = req.tools?.length ? req.tools : (installedOnly ? installedTargetTools() : undefined);

  const report = executePull(filtered, {
    thisDeviceId: localHost,
    fromDevice: req.fromDevice,
    types: [...wanted],
    tools: req.tools,
    installedOnly,
    dryRun: req.dryRun,
    explicit: explicit.length ? explicit : undefined,
  });

  const written = report.outcomes.filter((o) => o.status === 'written');
  const present = report.outcomes.filter((o) => o.status === 'present');
  const skipped = report.outcomes.filter((o) => o.status === 'skipped');
  const failed = report.outcomes.filter((o) => o.status === 'failed');

  if (!req.dryRun && written.length > 0) {
    try { await syncIncremental({ scope: 'changed' }); } catch { /* best-effort */ }
  }

  const lines: string[] = [
    `# Toolkit pull ${req.dryRun ? '(dry run) ' : ''}on ${localHost}`,
    '',
    `${req.dryRun ? 'Would install' : 'Installed'}: ${written.length} · already present: ${present.length} · skipped: ${skipped.length} · failed: ${failed.length}`,
  ];
  if (req.fromDevice) lines.push(`Source device: \`${req.fromDevice}\``);
  if (targetTools?.length) lines.push(`Target tools: ${targetTools.join(', ')}`);

  // Group counts by type for quick readability
  const byType = new Map<string, number>();
  for (const o of written) byType.set(o.type, (byType.get(o.type) || 0) + 1);
  if (byType.size > 0) {
    lines.push(`By type: ${[...byType.entries()].map(([t, n]) => `${t} ${n}`).join(' · ')}`);
  }

  if (written.length > 0) {
    lines.push('', `## ${req.dryRun ? 'Would install' : 'Installed'}`);
    for (const o of written.slice(0, 40)) {
      const note = o.rewrittenCommand ? ` [using ${o.rewrittenCommand}]` : '';
      lines.push(`- ${o.type} \`${o.name}\` → ${o.tool}${o.path ? ` (${o.path})` : ''}${note}`);
    }
    if (written.length > 40) lines.push(`- …and ${written.length - 40} more`);
  }

  // Deduplicate skips by (type, name, reason) so cross-tool repeats don't flood output.
  if (skipped.length > 0) {
    const uniqSkips = new Map<string, { type: string; name: string; reason: string; tools: string[] }>();
    for (const o of skipped) {
      const k = `${o.type}:${o.name}:${o.reason || ''}`;
      const existing = uniqSkips.get(k);
      if (existing) existing.tools.push(o.tool);
      else uniqSkips.set(k, { type: o.type, name: o.name, reason: o.reason || 'skipped', tools: [o.tool] });
    }
    lines.push('', '## Skipped');
    for (const s of [...uniqSkips.values()].slice(0, 20)) {
      lines.push(`- ${s.type} \`${s.name}\` (${s.tools.join(', ')}): ${s.reason}`);
    }
  }

  if (failed.length > 0) {
    lines.push('', '## Failed');
    for (const f of failed.slice(0, 20)) lines.push(`- ${f.type} \`${f.name}\` → ${f.tool}: ${f.reason}`);
  }

  const envVars = [...new Set(written.flatMap((o) => o.needsEnv || []))];
  if (envVars.length > 0) {
    lines.push('', `## Env vars to set locally`, `Set these in your shell profile and restart your AI tool: ${envVars.join(', ')}`);
  }

  if (report.unsupported.length > 0) {
    lines.push('', '## Not pulled');
    for (const u of report.unsupported) lines.push(`- ${u.type} (${u.rows} rows): ${u.reason}`);
  }

  return lines.join('\n');
}

const SYNC_TICK_MS = 3 * 60_000;
/**
 * Background sync, whenever the watch service is not the one doing it.
 * `createSyncSupervisor` asks that question on every interval, so this process
 * takes over when the service stops and stands by again when it returns.
 */
function startBackgroundSync(): void {
  const tick = async (scope: 'full' | 'changed') => {
    try {
      // A newer CLI on disk syncs in its place; see sync-delegate.ts.
      const { installedVersion } = await import('./auto-update.js');
      const { installedIsNewer, runInstalledSync } = await import('./sync-delegate.js');
      const installed = installedVersion();
      if (installedIsNewer(CLI_VERSION, installed)) {
        const code = await runInstalledSync(fileURLToPath(new URL('./cli.js', import.meta.url)));
        if (code !== 0) console.error(`[mcp] sync by the installed CLI ${installed} ended with ${code ?? 'no exit code'}`);
        return;
      }
      // syncIncremental() takes the single sync lock itself (see docs/SYNC.md)
      // and no-ops if another writer holds it — so concurrent sessions' MCP
      // ticks (and any other caller) serialize on ONE writer. No outer lock
      // here: double-acquiring would make the inner call always skip.
      const { syncIncremental } = await import('./sync-client.js');
      await syncIncremental({ scope });
    } catch (err) {
      console.error('[mcp] background sync tick failed:', err instanceof Error ? err.message : err);
    }
  };

  // Keep the update probe warm and SAY it once per process. updateNotice()
  // reads a cached file, so without something refreshing it an MCP-only user's
  // cache is written by nobody and the warning never fires. The refresh itself
  // is throttled to 6h inside refreshUpdateCheck().
  const updateTick = async (): Promise<void> => {
    try {
      const { refreshUpdateCheck, updateNotice } = await import('./update-notice.js');
      await refreshUpdateCheck();
      const notice = updateNotice();
      if (notice) console.error(`[mcp] ${notice}`);
    } catch { /* never block or fail the server over a version check */ }
  };
  const startUpdateProbe = () => {
    setTimeout(() => { void updateTick(); }, 5_000).unref();
    setInterval(() => { void updateTick(); }, 6 * 60 * 60 * 1000).unref();
  };

  let isServiceRunning: (() => boolean) | null = null;
  // The first pass after taking over is a FULL ledger walk: it flushes whatever
  // piled up while nobody synced, including sessions whose earlier sync failed.
  // Later passes are 'changed' — a bounded recent-mtime walk. A full walk lists
  // ALL ~30k+ sessions; doing that every 3 minutes in every MCP process was a
  // main driver of multi-hundred-MB MCP RSS.
  createSyncSupervisor({
    serviceRunning: () => isServiceRunning?.() ?? false,
    tick,
    intervalMs: SYNC_TICK_MS,
    firstCheckMs: 15_000,
    onFirstTakeover: startUpdateProbe,
    log: (msg) => console.error(`[mcp] ${msg}`),
  });
  // Loaded after the supervisor exists so a failed import leaves detection at
  // "not running", which makes this process sync.
  void import('./service-installer.js')
    .then((m) => { isServiceRunning = m.isServiceRunning; })
    .catch(() => { /* detection best-effort; the supervisor then syncs */ });
}

// ── Crash guards ────────────────────────────────────────────────────────
// This process serves the recall tools AND runs the background sync/indexer
// in the same event loop. Without these, a single stray rejection or throw in
// the sync path (a bad transcript, a dropped socket, a batcher error) takes
// down the WHOLE process — and the client loses EVERY recall tool mid-session
// ("tools no longer load"). The tool handlers already have per-call try/catch,
// so nothing a caller awaits is swallowed here; this only stops background
// faults from killing tool-serving. Log loudly to stderr and stay up.
function installCrashGuards(): void {
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    console.error('[mcp] unhandledRejection (server stays up):', msg);
    reportClientEvent('mcp_unhandled', { message: msg }); // so the operator sees it
  });
  process.on('uncaughtException', (err) => {
    console.error('[mcp] uncaughtException (server stays up):', err.stack || err.message);
    reportClientEvent('mcp_crash', { message: err.stack || err.message });
  });
}

async function main() {
  installCrashGuards();
  // A login that the kit keeps in sealkeep is readable only in a process that `sealkeep run` starts.
  await adoptSealkeepSecrets();
  // NOTE on heap bounding: v8.setFlagsFromString('--max-old-space-size=…')
  // does NOT take effect after startup (verified empirically on Node 23) —
  // the cap must come from the spawner. `chat-recall init` gives the server its
  // NODE_OPTIONS for exactly that reason; the in-process defense is the bounded
  // 'changed' sync ticks above.
  // The host of the machine starts this process once and keeps it. A client
  // that starts it directly, on a machine with no host, speaks over stdio.
  const transport = new StdioServerTransport();
  const server = createMcpServer();
  // A session that named chat-recall as a channel server gets the capability
  // declared before the transport answers initialize, and delivery started
  // after. Null for every other session, which is almost all of them.
  const beginChannelDelivery = beginChannel(server);
  await server.connect(transport);
  beginChannelDelivery?.();
  // The transport never ends the process on its own. The host closes the pipe
  // when it stops, and the parent watch covers a host that died uncleanly.
  const leave = () => process.exit(0);
  onInputFinished(process.stdin, leave);
  watchParent(leave);

  // Deliver the chat-recall skills to this machine's AI tools. This is THE
  // delivery hook that works no matter how the MCP was configured — `chat-recall
  // init`, CLI auto-update, the Claude plugin, or an MCP-store / hand-written
  // .mcp.json entry: whenever the MCP process runs, it refreshes the skills.
  // Version-gated (only writes when the bundled version differs from what's
  // installed) + marker-guarded (only ever touches chat-recall-* skills) +
  // best-effort (skills are a nicety; never break or block the tool server).
  void (async () => {
    try {
      const m = await import('./install-skills.js');
      if (m.skillsNeedRefresh()) {
        const r = m.installSkills();
        const n = r.perTarget.reduce((s, t) => s + t.installed.length, 0);
        if (n > 0) console.error(`[mcp] chat-recall skills refreshed into local AI tools (${n} file group(s), v${r.version})`);
      }
    } catch { /* best-effort — never break the tool server over skills */ }
  })();

  // The hooks, the same way: an MCP server added from a marketplace button or
  // a hand-written config is the only thing such a user ever installed, and
  // the hooks are what deliver messages and save context. ensureHooks() does
  // nothing when this version already installed them in every profile, or
  // when the user ran `install-hooks --uninstall`.
  void (async () => {
    try {
      const { ensureHooks } = await import('./install-hooks.js');
      const { fileURLToPath } = await import('node:url');
      const r = await ensureHooks(fileURLToPath(new URL('.', import.meta.url)));
      if (r?.written.length) console.error(`[mcp] chat-recall hooks installed in ${r.written.length} Claude profile(s)`);
    } catch { /* best-effort — never break the tool server over hooks */ }
  })();

  // A machine with NO credentials at all is a fresh install, and its first tool
  // call is going to need a sign-in link. Fetching the device code takes a few
  // hundred ms against the server, and requireRemote() is synchronous (51 call
  // sites), so asking for it lazily means the first call can only say "starting,
  // ask again". Start it here instead: by the time a human has typed a prompt,
  // the link is ready and the FIRST answer carries it.
  //
  // Only when nothing is configured — a self-host or offline user who has
  // deliberately not logged in must not have a sign-in started for them on
  // every boot, and someone already logged in obviously needs none of this.
  try {
    const { loadAllCredentials } = await import('./sync-client.js');
    if (loadAllCredentials().length === 0 && !process.env.CHAT_RECALL_TOKEN) {
      const { loginInstruction } = await import('@chat-recall/engine/mcp/login-prompt.js');
      loginInstruction();   // fire-and-forget: primes the prompt, never throws
    }
  } catch { /* best-effort — the lazy path still works */ }

  // The watch daemon owns continuous sync. While it runs, the MCP must NOT
  // also run the heavy sync in its tool-serving event loop: a full-ledger walk
  // over a large history (30k+ sessions — transcript parse + base64 + KG
  // extraction) spikes memory and can OOM/kill THIS process, which drops the
  // JSON-RPC stdio connection (client sees -32000) and deregisters every recall
  // tool mid-session. Decoupling keeps the tool server lightweight and alive.
  // When it is not running, this process syncs; the supervisor re-checks on
  // every interval.
  startBackgroundSync();
}

main().catch(console.error);
