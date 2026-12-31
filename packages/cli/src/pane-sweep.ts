/**
 * The upkeep of the pane records, for the message hook and the watch daemon:
 * close what the user closed, and tell the server what a reboot stopped, so
 * the Sessions screen can show it.
 */
import { removeRecord, sweepRecords, writeRecord, type PaneRecord } from './pane-record.js';
import { saveHostLayout, setResurrect } from './pane-layout.js';
import { paneCommand } from './revive.js';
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

export async function sweepPanes(target: ReportTarget | null): Promise<void> {
  const { stopped, closed } = sweepRecords();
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
