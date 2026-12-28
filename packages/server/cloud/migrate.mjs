// Migration runner — applied by the k8s migrate initContainer (and locally).
// Connects as a role with createrole (the CNPG `chat_recall` owner in the
// cluster, or a superuser locally).
//
// THE SCHEMA IS NOT OWNED HERE. engine/src/core/store/pg-schema.ts creates every
// table, enables and FORCEs RLS, and installs every policy — idempotently, on
// every server boot. A fresh database gets its whole structure from there, which
// is why this directory needs only two files: a legacy-v1 upgrade and the one-off
// data repairs.
//
// Both are IDEMPOTENT, so the `schema_migrations` ledger is a courtesy (it skips
// work already done) rather than a correctness requirement. That matters: the
// ledger being the only guard is precisely what made two earlier no-op
// migrations permanent — see 0002's header.
//
// Databases migrated before the consolidation carry the old 0001–0008 filenames
// in the ledger. Those rows are left alone: the new files are idempotent, so
// re-running them there is a no-op, and rewriting history to match a renamed file
// would be worse than a stale row.
import { connectPool } from '@munhq/data-kit/pg';
import { readFileSync } from 'fs';

const url = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL;
if (!url) { console.error('MIGRATE_DATABASE_URL required'); process.exit(1); }
// One connection for the whole run: the files set session state, and the notices come on it.
const pool = connectPool(url, 1, 0, {}, 'chat-recall-migrate', { migration: true });
const c = await pool.connect();
// Surface RAISE NOTICE. A repair written as a DO block reports no rowCount, so
// the "N row(s) affected" line below prints 0 however much it changed — and this
// runner's whole warning is that a silent no-op is indistinguishable from
// success. node-postgres drops notices unless something listens.
c.on('notice', (n) => { if (n?.message) console.log(`  notice: ${n.message}`); });

await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);

// EMPTY on purpose — see migrations/README.md. The bootstrap owns the schema, and
// the one-off repairs that used to live here have all been applied and removed.
// Add a file here only for something the bootstrap cannot express, and delete it
// again once it has run everywhere.
const FILES = [
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere —
  // see migrations/README.md. It removes auto-filed cards that closed themselves
  // because a finding's id shifted, not because anything was fixed.
  // The './migrations/' prefix is REQUIRED. Entries resolve against
  // import.meta.url, which is this file — not the migrations directory — so a
  // bare filename resolves to /app/0009_….sql and the initContainer dies with
  // ENOENT. It did: the rollout sat in Init:CrashLoopBackOff (no outage, because
  // Kubernetes kept the previous pods serving) until this prefix was restored.
  './migrations/0009_drop_phantom_autoclosed_tasks.sql',
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Moves cards the machine closed out of 'done', which they were never entitled
  // to: 'done' requires the session that did the work, and these had none.
  //
  // NUMBERED 0012 because 0010 was this file and was lost: it guarded on a column
  // the SERVER adds, migrations run before the server boots, so it skipped — and
  // the ledger recorded the skip as success. A renamed file is the only way past
  // a ledger entry, and the SQL no longer has a path where it does nothing.
  './migrations/0012_machine_closures_are_not_done.sql',
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Fills done_evidence_json from the sha a card's own closing comment already
  // names, for cards closed before naming it was required.
  './migrations/0013_recover_commits_from_comments.sql',
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Stamps an owner on rows written before attribution existed. A NULL author is
  // read as "legacy, visible to the whole tenant", which is the one thing a new
  // member can see on the day they join.
  './migrations/0011_backfill_author_sub.sql',
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Ends the validity window on decisions that reached the account sentinel
  // because the writer had nothing to key them on — every project with no
  // opinion of its own was inheriting one repository's stack. Retires by
  // `valid_to`, so the history still shows they were asserted.
  // RENUMBERED FROM 0014, which ran and retired nothing: it set app.tenant and
  // not app.viewer, so the RESTRICTIVE policy on kg_triples hid every row from
  // its own UPDATE, and the ledger then recorded the no-op as applied. A new
  // filename is the only way past a ledger entry — see 0012.
  './migrations/0016_retire_unkeyed_account_decisions.sql',
  // One-off repair. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Removes the children a purge left behind (a deleted session kept its chunks,
  // its envelope and its embeddings, so it could resurface) and copies
  // author/project from parent to chunk where they disagree. MUST RUN AFTER
  // 0011: it takes the author from the parent row, and 0011 is what puts one
  // there for rows that predate attribution.
  './migrations/0015_chunk_author_from_parent.sql',
  // One-off. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Copies each `trial_reminder_<stage>` tenant flag into `lifecycle_mail` as a
  // sent claim, so the lifecycle scheduler does not send a stage that the flag
  // sweep sent. It must run before the first server with the scheduler boots,
  // which the initContainer order gives.
  './migrations/0017_trial_reminder_claims.sql',
  // One-off backfill. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Marks memory_chunks.has_vector for chunks that already have a vector, so the
  // pending-vectors gauge does not count the whole corpus as pending after the
  // #10 rollout. It adds the column itself: migrations run before the server's
  // schema bootstrap, so an unguarded reference would fail (see 0012's warning).
  './migrations/0018_chunk_has_vector.sql',
  // One-off backfill. DELETE THIS FILE AND THIS ENTRY once it has run everywhere.
  // Marks memory_chunks.trivial for chunks whose parent session is trivial, so
  // the pending-vectors index (idx_chunks_pending_vector_v2) holds only the
  // chunks that will actually be embedded. It adds the column itself: migrations
  // run before the server's schema bootstrap (see 0012's warning).
  './migrations/0019_chunk_trivial.sql',
  // Non-breaking COMMENT ON TABLE classification for legacy and migration-ledger
  // tables that exist in chat_recall.public outside PG_SCHEMA (issue #76).
  './migrations/0020_classify_legacy_tables.sql',
];

// REPORT ROWS AFFECTED. A data migration against a tenant-scoped table is
// silently a NO-OP unless it handles RLS: `tenant_isolation` compares tenant to
// current_setting('app.tenant', true), a migration sets no tenant context, and
// `tenant = NULL` is NULL — so every row fails the check, zero rows match, and
// nothing errors. 0006 and 0007 were both lost this way and marked applied,
// which the ledger then makes permanent. Printing the counts is what turns that
// from invisible into obvious in the initContainer log. See 0008's header.
for (const f of FILES) {
  const done = await c.query('SELECT 1 FROM schema_migrations WHERE name = $1', [f]);
  if (done.rowCount > 0) { console.log(`skipped ${f} (already applied)`); continue; }
  const raw = readFileSync(new URL(f, import.meta.url), 'utf8');
  // A migration whose first line is `-- migrate:split` is run one `-- @@` part
  // at a time. A single multi-statement query is one implicit transaction, so a
  // procedure's COMMIT inside it fails with "invalid transaction termination".
  // One statement per call gives the batching backfill its commit.
  const parts = raw.startsWith('-- migrate:split')
    ? raw.split('\n-- @@\n').map((s) => s.trim()).filter(Boolean)
    : [raw];
  const results = [];
  for (const part of parts) {
    const res = await c.query(part);
    // A multi-statement query returns one Result per statement.
    results.push(...(Array.isArray(res) ? res : [res]));
  }
  const touched = results.reduce((n, r) => n + (r?.rowCount ?? 0), 0);
  const changed = results
    .filter((r) => r?.rowCount)
    .map((r) => `${r.command ?? '?'} ${r.rowCount}`)
    .join(', ');
  await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
  console.log(`applied ${f} — ${touched} row(s) affected${changed ? ` [${changed}]` : ''}`);
}

// NOTE: the server connects as the table-owning role (chat_recall in the
// cluster), which is NOBYPASSRLS and subject to FORCE RLS — so RLS is enforced
// without a separate app_user. We deliberately do NOT ALTER app_user's password
// here: in PG16 that needs ADMIN OPTION on the role, which a CREATEROLE migrator
// doesn't reliably hold, and it's unnecessary.
c.release();
await pool.end();
console.log('migration complete');
