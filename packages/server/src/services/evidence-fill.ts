/**
 * The stored evidence of the code projects from before its column (issue #86).
 *
 * The recommendations of all projects read `code_projects.evidence` only. Each
 * write of an index keeps it current, and a project from before the column has
 * none. This job of the worker computes it from the rows of the project, one
 * project at a time, so its memory is the rows of one project.
 */
import { createStore, createControlPlane, runWithTenant } from '../imports.js';
import { createLogger } from '@chat-recall/engine/core/logger.js';
import type { Leases } from '../data/shared-counters.js';
import { holdPass } from './sweep-lease.js';

const log = createLogger('evidence-fill');

type Store = Pick<Awaited<ReturnType<typeof createStore>>, 'codeProjectsWithoutEvidence' | 'fillCodeEvidence'>;

export interface EvidenceFillResult { filled: number; failed: number }

/** Fill the projects of the tenant of `store`. A project that fails stays without evidence, and the next pass takes it again. */
export async function fillEvidenceOfTenant(store: Store, signal?: AbortSignal): Promise<EvidenceFillResult> {
  const out: EvidenceFillResult = { filled: 0, failed: 0 };
  for (const projectId of await store.codeProjectsWithoutEvidence()) {
    if (signal?.aborted) break;
    try {
      if (await store.fillCodeEvidence(projectId)) out.filled++;
    } catch (err) {
      out.failed++;
      log.error({ err, project: projectId }, 'evidence fill failed');
    }
  }
  return out;
}

export async function fillEvidenceAllTenants(opts: { signal?: AbortSignal; leases?: Leases } = {}): Promise<EvidenceFillResult & { heldElsewhere?: boolean }> {
  const done = await holdPass('evidence-fill', async (stillHeld) => {
    const cp = await createControlPlane();
    let tenants: string[] = [];
    try { tenants = await cp.listTenants(); } finally { await cp.close?.(); }
    if (tenants.length === 0) tenants = [process.env.CHAT_RECALL_TENANT || 'default'];
    const total: EvidenceFillResult = { filled: 0, failed: 0 };
    for (const tenant of tenants) {
      if (opts.signal?.aborted || !await stillHeld()) break;
      await runWithTenant(tenant, async () => {
        const store = await createStore();
        try {
          const r = await fillEvidenceOfTenant(store, opts.signal); // desk: allow Q-PERF-5 the loop is over tenants, and the row rules of the database let one store read one tenant
          total.filled += r.filled;
          total.failed += r.failed;
        } finally {
          await store.close();
        }
      });
    }
    return total;
  }, opts.leases);
  return done ?? { filled: 0, failed: 0, heldElsewhere: true };
}
