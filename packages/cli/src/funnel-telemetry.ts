/**
 * The setup steps of `init`, reported to the server before any login.
 *
 * ── Why it is separate from telemetry.ts ────────────────────────────────────
 *
 * telemetry.ts reports how the collector runs, for a signed-in tenant whose plan
 * includes it. These steps happen BEFORE there is a tenant: a person ran `init`,
 * the CLI found their sessions, the login prompt appeared. Without them the only
 * record of somebody who stopped at the login is a server row with no subject,
 * and the setup cannot be measured at all.
 *
 * ── What is sent ────────────────────────────────────────────────────────────
 *
 * A random install id, the step name, and counts: sessions per tool, the CLI
 * version and the OS. No path, project, session id or content. The install id
 * is made on the first run and kept in `install-id` in the data folder; it is not
 * derived from the machine, the user or the network.
 *
 * ── Opt out ─────────────────────────────────────────────────────────────────
 *
 * The same switches as every other report: `CHAT_RECALL_TELEMETRY=0`, the
 * `telemetry` setting, or `DO_NOT_TRACK=1`. With any of them, no id is made and
 * nothing is sent.
 *
 * ── Never in the way ────────────────────────────────────────────────────────
 *
 * Each send returns at once, has a 2 s timeout and ignores every failure. The
 * promise it returns ends when the send ends, so a command that exits next can
 * wait for it. The
 * server answers 404 when it runs without the metrics kit, which is the normal
 * case for a self-hosted server.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userConsents } from './telemetry-consent.js';
import { getDataDir } from '@chat-recall/engine/core/data-dir.js';

/** The header that carries the install id on the login steps. */
export const INSTALL_ID_HEADER = 'x-install-id';

const INSTALL_ID = /^[A-Za-z0-9_-]{16,64}$/;

export type FunnelStep = 'cli_init_started' | 'cli_sources_found' | 'cli_init_finished' | 'cli_init_failed' | 'cli_scan_finished';


export function funnelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const dnt = (env.DO_NOT_TRACK || '').trim().toLowerCase();
  if (dnt && dnt !== '0' && dnt !== 'false') return false;
  return userConsents();
}

/** The install id of this machine's CLI, made on the first call. Null when telemetry is off or the file cannot be written. */
export function installId(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!funnelEnabled(env)) return null;
  const file = join(getDataDir(), 'install-id');
  try {
    const v = readFileSync(file, 'utf8').trim();
    if (INSTALL_ID.test(v)) return v;
  } catch { /* first run */ }
  const id = randomBytes(16).toString('base64url');
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, id + '\n', { mode: 0o600 });
    return id;
  } catch {
    return null;
  }
}

/** Send one setup step. Returns at once and never throws; the promise ends when the send ends, within 2 s. */
export function sendFunnelStep(
  server: string, step: FunnelStep, fields: Record<string, unknown> = {},
  o: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<void> {
  try {
    const id = installId(o.env ?? process.env);
    if (!id) return Promise.resolve();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2000);
    timer.unref?.();
    return (o.fetch ?? fetch)(`${server.replace(/\/+$/, '')}/api/telemetry/funnel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ install_id: id, step, fields }),
      signal: ctl.signal,
    }).then(() => undefined, () => undefined).finally(() => clearTimeout(timer));
  } catch { return Promise.resolve(); /* never in the way */ }
}

/** Sessions on this machine per tool, and the oldest start date. Read from disk; nothing is sent. */
export interface LocalSessions {
  total: number;
  byTool: Record<string, number>;
  oldest: string | null;
  /** The folder name of the project with the most sessions. Printed on this machine only, never sent. */
  topProject: string | null;
}

export function countLocalSessions(
  backends: Array<{ id: string; listSessions?: () => Array<{ created: string; projectPath?: string }> }>,
): LocalSessions {
  const byTool: Record<string, number> = {};
  const byProject = new Map<string, number>();
  let total = 0;
  let oldest: string | null = null;
  for (const b of backends) {
    let list: Array<{ created: string; projectPath?: string }> = [];
    try { list = b.listSessions?.() ?? []; } catch { list = []; }
    if (!list.length) continue;
    byTool[b.id] = list.length;
    total += list.length;
    for (const s of list) {
      if (s.created && (!oldest || s.created < oldest)) oldest = s.created;
      const name = (s.projectPath ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
      if (name) byProject.set(name, (byProject.get(name) ?? 0) + 1);
    }
  }
  let topProject: string | null = null;
  let most = 0;
  for (const [name, n] of byProject) if (n > most) { most = n; topProject = name; }
  return { total, byTool, oldest, topProject };
}
