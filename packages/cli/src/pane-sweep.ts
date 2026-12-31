/**
 * The upkeep of the pane records, for the message hook and the watch daemon:
 * close what the user closed, and tell the server what a reboot stopped, so
 * the Sessions screen can show it.
 */
import {
  agentWithId, allProcs, multiplexerOf, processChain, recordKey, removeRecord, sweepRecords, tokenOf, writeRecord,
  type PaneHost, type PaneRecord, type ProcInfo, type Sweep,
} from './pane-record.js';
import { paneOf, saveHostLayout, setResurrect } from './pane-layout.js';
import { paneCommand, rawIdOf } from './revive.js';
import { fetchWithTimeout } from './http.js';

export type ReportTarget = { base: string; token: string };

async function send(target: ReportTarget, path: string, body: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${target.base}/api/live-sessions/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(target.token ? { authorization: `Bearer ${target.token}` } : {}) },
      body: JSON.stringify(body),
    }, 4000);
    return res.ok;
  } catch { return false; }
}

/**
 * The agent of a stopped session runs again, so its record is a running one. It
 * moves to the new pane when the multiplexer names that pane, and keeps its old
 * place until then.
 */
async function moveRecord(old: PaneRecord, agent: ProcInfo, rawId: string): Promise<PaneRecord> {
  const { stoppedAt: _stopped, reportedAt: _reported, goneAt: _gone, ...runs } = old;
  writeRecord(runs);
  const chain = processChain(agent.pid);
  const server = multiplexerOf(chain);
  if (!server) return runs;
  const { session, socket } = runs.opened ?? runs.host;
  const host: PaneHost = { ...server, ...(server.kind === 'zellij' ? { session } : { socket }) };
  const pane = await paneOf(host, rawId, chain);
  if (!pane) return runs;
  const { opened: _opened, ...kept } = runs;
  const record: PaneRecord = { ...kept, agent: tokenOf(agent), host: { ...host, pane }, updatedAt: Date.now() };
  writeRecord(record);
  if (recordKey(record) !== recordKey(old)) removeRecord(old);
  await savePane(record);
  return record;
}

/**
 * The sessions of this machine now. A stopped session whose agent runs again is
 * a running one, also when `zellij attach` or the user started it.
 */
export async function reviewPanes(target: ReportTarget | null): Promise<Sweep> {
  const sweep = sweepRecords();
  const lost = [...sweep.stopped, ...sweep.opening];
  if (!lost.length) return sweep;
  const procs = allProcs();
  const back = new Map<PaneRecord, Promise<PaneRecord>>();
  for (const r of lost) {
    const rawId = rawIdOf(r);
    const agent = rawId ? agentWithId(r.tool, rawId, procs) : undefined;
    if (rawId && agent) back.set(r, moveRecord(r, agent, rawId));
  }
  // A multiplexer that gave no answer is asked again at the next sweep.
  const moved = await Promise.allSettled(back.values());
  const records = [...back.keys()];
  sweep.running.push(...moved.map((m, i) => (m.status === 'fulfilled' ? m.value : records[i])));
  const open = records.filter((r) => r.reportedAt).map((r) => r.sessionId);
  if (target && open.length) await send(target, 'stopped', { sessionIds: [], open });
  sweep.stopped = sweep.stopped.filter((r) => !back.has(r));
  sweep.opening = sweep.opening.filter((r) => !back.has(r));
  return sweep;
}

export async function sweepPanes(target: ReportTarget | null): Promise<void> {
  const { stopped, closed } = await reviewPanes(target);
  const untold = stopped.filter((r) => !r.reportedAt);
  // A failed report is sent again at the next sweep.
  if (target && untold.length && await send(target, 'stopped', { sessionIds: untold.map((r) => r.sessionId) })) {
    for (const r of untold) writeRecord({ ...r, reportedAt: Date.now() });
  }
  for (const r of closed) await setResurrect(r.host, []);
}

/** After a turn: save the layout around the pane, and the command that brings it back. */
export async function savePane(record: PaneRecord): Promise<void> {
  if (record.host.kind === 'terminal') return;
  await saveHostLayout(record.host);
  const command = paneCommand(record);
  if (command) await setResurrect(record.host, command, record.cwd);
}

/** Forget a stopped session: `revive` offers it no more, and the Sessions screen drops it. */
export async function forgetPane(record: PaneRecord, target: ReportTarget | null): Promise<void> {
  removeRecord(record);
  if (target) await send(target, 'event', { sessionId: record.sessionId, event: 'SessionEnd' });
}
