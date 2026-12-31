/**
 * The kinds of data that a person can keep off the server from the settings
 * page. A conversation is not one of them: a tool, a folder or a project turns
 * those off. `code` is the scan of the source code; the others are source types
 * of the sync.
 *
 * The collector does not send an excluded kind, and the server drops it. The
 * second check covers a computer with an older CLI.
 */
export const SYNC_KINDS = ['plan', 'task', 'claude_md', 'history', 'paste', 'diary', 'code'] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];

export function isSyncKind(v: unknown): v is SyncKind {
  return typeof v === 'string' && (SYNC_KINDS as readonly string[]).includes(v);
}

/** The known kinds of a list, once each. An older or a newer client can name others. */
export function syncKindsOf(v: unknown): SyncKind[] {
  return Array.isArray(v) ? [...new Set(v.filter(isSyncKind))] : [];
}
