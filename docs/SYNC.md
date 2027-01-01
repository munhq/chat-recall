# Sync architecture — READ THIS BEFORE TOUCHING SYNC

The client is a **thin collector**: it reads the AI tools' transcripts off disk,
redacts, and ships rows to the server over HTTP. The server stores/indexes
everything. There is **no local index** on the client.

## ONE writer. One mechanism. One lock.

There is exactly **one** background sync path and it must stay that way:

- **`syncIncremental()`** (`sync-client.ts`) is THE entrypoint. It acquires the
  cross-platform **index lock** (`acquireIndexLock`, an O_EXCL lockfile that
  works on Linux/macOS/Windows) for the whole run. If it can't get the lock,
  another writer is active → it **returns null and skips this tick**. This is
  what makes concurrent writers safe: only one process touches the sync ledger
  at a time, ever.
- It is driven by the **MCP background sync** (`mcp.ts startBackgroundSync`):
  every Claude-spawned MCP process ticks every 3 min. Claude Code spawns the MCP
  on every OS, so this is the cross-platform, **zero-install** writer — "the
  binary IS the daemon."

### DO NOT add a second UNLOCKED writer.
The standalone **`chat-recall-watch` systemd/launchd/schtasks service**
(`auto-indexer/indexer.ts`) still ships, and `chat-recall watch
--install-service` installs it for a headless box with no assistant running.
It is safe now for one reason only: it reaches the ledger through
`syncIncremental()`, under the same index lock. Before that lock existed the two
writers raced the lock-free ledger and clobbered each other — oscillating
coverage and a 100% CPU re-scan loop.

What changed is the DEFAULT, not the daemon: `chat-recall init` no longer
installs the service, because the MCP process already ticks every 3 minutes on
every OS. The daemon is opt-in.

If you add another file-watcher, it MUST go through `syncIncremental()`. Never
write the ledger from an unlocked path.

Any new caller that writes the sync ledger MUST hold the index lock.

## Incremental model — by mtime + version, NOT by hash

A session is re-synced only when **its file mtime advances** OR the
**`EXTRACTOR_VERSION`** bumps. The per-server ledger (`sync-ledger.json`) records
`{ m: mtime, v: extractorVersion }` per session; the gate is
`ack.m >= file.mtime && ack.v >= EXTRACTOR_VERSION`. There is **no content
hashing** in the sync path (the only `createHash` is `hashPath`, which privacy-
hashes project *paths*, unrelated).

## Adding a field (e.g. a session name) — sync ONLY the missing data

**Never** bump `EXTRACTOR_VERSION` to add a small derived field — that re-pushes
every whole conversation (chunks, envelope, derived compute, multi-MB uploads).
Instead use the **derived-field framework**:

1. Register the field in **`engine/core/sync-fields.ts`**:
   `{ name, version, mtimeSensitive, scan(ref) -> value | null }`.
2. Add its server-side setter to **`FIELD_SETTERS`** in `routes/sync.ts`.

Reconciliation (`reconcileFieldsForTarget`, runs inside every `syncIncremental`,
BEFORE the heavy conversation walk) then:
- scans **only** sessions whose per-`(session, field)` coverage is missing/stale,
- pushes **only** `{ session_id, field, value }` (never a conversation),
- records coverage in the ledger: **present** or **absent**. An **absent** field
  is never re-scanned (no retries) until the field's `version` bumps or a re-scan
  is forced (`forceFieldRescan`, the UI "re-scan" hook).

The ledger's per-`(session,field)` coverage map is `f`. **Any code that writes a
session's ledger entry (e.g. `markSynced`) MUST preserve `f`** — overwriting it
makes reconciliation re-scan everything. There are regression tests for this in
`sync-ledger.test.ts`; keep them green.

## The lock is the invariant
If you remember one thing: **all ledger writes happen under `acquireIndexLock`,
through `syncIncremental`. One writer. mtime+version for conversations,
per-field coverage for fields. No second daemon.**

## When the server is at its limit: 413 and 429
The append route holds memory while it parses one body. Two bounds protect the
API pod, so a slow client cannot take the pod down and turn every other sync
into a Cloudflare 502:

1. **Size.** A body larger than `CHAT_RECALL_INGEST_MAX_BODY_BYTES` (default
   16 MiB, decompressed) gets `413` with `{"code":"body_too_large"}`.
2. **Concurrency.** At most `CHAT_RECALL_INGEST_MAX_INFLIGHT` appends (default
   `2`) and at most `CHAT_RECALL_INGEST_MAX_INFLIGHT_BYTES` in total (default
   8 MiB) may run at the same time. Above the cap the route answers
   `429` with `{"code":"ingest_busy"}` and `Retry-After: 2`. One body larger
   than the byte budget runs alone, so two large bodies never overlap.

The collector treats both answers as a request to wait, not as a fault:

- it waits for `Retry-After` (or a short back-off), then sends the same batch
  again;
- it does NOT add the target to the failure cooldown, and it does NOT advance
  the consecutive-failure counter. A 429 or a 413 is the server asking for a
  pause; counting it would silence a healthy collector exactly while the server
  recovers.

## When a session is tombstoned
The server keeps a tombstone for a session and refuses the session afterwards.
On 2026-11-12 one walk sent 11,977 tombstones for sessions that were on disk,
because the walk did not list them, and the server stored 479 of 12,199 sessions
afterwards.

After a complete walk the collector takes each ledger session that the walk did
not visit and asks the backend that owns it (`getBackendForId`) for the source:

- the backend finds the source: nothing is sent;
- the backend is available and finds no source: the session is a candidate;
- no backend owns the id, the backend is not available (a folder that is not
  mounted, a database that cannot be read) or the lookup throws: nothing is sent.

A batch of more than 50 candidates that is also more than 5% of the ledger is not
sent. `CHAT_RECALL_TOMBSTONES` picks what happens to the rest: `report` (the
default) logs the count and the first five ids, `act` sends the tombstones and
`off` does nothing. The rule is in `packages/cli/src/tombstone-rule.ts`.

### What the server does with a tombstone
- **A large batch is refused.** A request whose tombstones are more than 50
  sessions and more than `CHAT_RECALL_TOMBSTONE_MAX_SHARE` (default 5%) of the
  sessions the tenant stores gets `409` with `{"code":"tombstone_batch_too_large"}`.
  The request writes nothing, and the server logs the tenant, the count and the
  share.
- **A newer file brings the session back.** The server keeps the tombstone with
  its time. A push of a tombstoned session whose mtime is newer than that time
  lifts the tombstone and stores the session. A push with the same or an older
  mtime is answered `200` and stored nowhere, as before.

The rule is in `packages/server/src/routes/tombstone-guard.ts`.

## The ledger against the server
For four days the ledger marked 4,000 sessions as synced while the server held
479, and nothing compared the two. Once a day for each server, the
collector asks `GET /api/status/sessions` for the id and mtime of every session
the server stores, plus the ids that carry a tombstone (the server refuses
those). The answer is about 1 MB for 12,000 sessions. The time of the next check
is in `~/.chat-recall/ledger-check.json`, so a restart, or an MCP daemon that
starts a process for each sync, does not ask again. A new login runs the check at
its first sync.

A ledger row whose session the server does not list is cleared, newest session
first and at most 2,000 rows per run. The walk that follows sends those sessions
inside its usual bounds (`CHAT_RECALL_SYNC_WALK_MAX`, the memory bound). A failed
request is logged, leaves the ledger as it was and does not stop the walk.
`CHAT_RECALL_LEDGER_RECONCILE` takes `act` (default), `report` (log the count and
the first five ids, change nothing) or `off`.

`chat-recall verify --deep` prints the sessions that the ledger marks as synced
and the server lacks. `--repair` clears their rows, and `chat-recall sync` sends
them. The rule is in `packages/cli/src/ledger-reconcile.ts`.

A walk is also bounded by count: `CHAT_RECALL_SYNC_WALK_MAX` (default `2000`)
sessions per walk, with unacked sessions first. A restart reads
`~/.chat-recall/walk-state.json`: when the last successful walk is younger than
24 hours, the startup walk covers only changed sessions.

## What a tick lists
The watch daemon lists every session once a day (`FULL_WALK_INTERVAL_MS`). Every
other tick (a file change, the 15-minute heartbeat, an applied intent, a restart)
lists the sessions that changed since the last walk, with 15 minutes of overlap.
For Claude the listing reads one directory entry and one file `mtime` for each
transcript, and builds a session ref only for a session with a file at or above
the cutoff. A tick for one changed file no longer builds 12,000 refs, which cost
about 100 MB. A session whose upload failed and whose file is older than the
window is sent again by the daily full listing. Only a full walk writes the stamp
of that listing (`<server>#full` in `walk-state.json`): a walk of the changed sessions
does not, so the full walk comes due once a day however much the daemon syncs. A
ledger check that clears rows asks for a full walk on the next tick.
