# Incremental tail-only conversation sync

> ✅ **ENABLED (default on; `CHAT_RECALL_TAIL_APPEND=0` is the emergency off).**
> The first cut corrupted actively-growing sessions: it merged the tail into the
> server's stored base but couldn't detect a *truncated* base (the
> `full_resync_needed` handshake only fired on an EMPTY envelope), so a 1079-msg
> session was stored as 65. **Fixed by an OFFSET-CONTINUITY GUARD:** the server
> records the byte offset its envelope is synced *through* (`o` in the content_cache
> envelope), and an append merges ONLY when its `base_offset` equals that `o` —
> otherwise it returns `full_resync_needed` and the client falls back to FULL. A
> truncated/stale/re-ordered base no longer matches, so it can never be silently
> extended. The full-sync ledger offset and the server's stored `o` use the SAME
> value (`conv.from_offset` = build-time file size) so an active session's appends
> match exactly. Tested: `sync.test.ts` CONTINUITY GUARD (mismatch → full, match →
> merge) + `sync-ledger.test.ts` syncMode branches.


## The path from the collector to the segments

This is the path of one session at this version.

```
transcript file
   |  1. the collector picks FULL, APPEND or skip from its ledger
   v
redacted payload
   |-- 2. APPEND: only the new lines --------------> POST /api/sync --> segment rows
   |-- 3. FULL, archive up to 8 MB gzipped --------> S3, then POST /api/sync (raw_key)
   |                                                    |--> raw_sessions row that names the object
   |                                                    '--> base row, then segments
   '-- 4. FULL, larger archive: head and appends --> POST /api/sync --> base row, then segments
          and the archive in parts ----------------> S3 --> raw_sessions row
```

1. **Collector.** It compares the size and the mtime of the file with the ledger. It
   removes the secrets before a byte leaves the device.
2. **Append.** The request holds the new messages, `base_offset` and `from_offset`. It
   holds no archive. The server adds them to the newest segment, or starts a new one
   when that segment has 32 KB (`TAIL_INLINE_MAX_BYTES`).
3. **Full sync.** The archive goes to S3 before the request, and the request holds its
   key in `raw_key` ("An archive goes to S3 first"). The server reads the object as a
   stream, parses it and writes the base row of the session.
4. **Large session.** The base row comes from a head of 8 MB, and the rest arrives as
   appends ("Chunked FULL sync for large sessions"). The archive goes from the collector
   straight to S3 in parts of 8 MB (`services/raw-upload.ts`). The server checks the size
   of the object and stores its key in `raw_sessions`.
5. **Segments.** A segment is a row of `content_cache` with the source type
   `session_tail`. A body under 32 KB stays in the row, and a larger one is an object
   ("Tail segments"). The compaction job merges the segments of a quiet session.
6. **After the answer.** The request commits a body or an archive up to 4 MB in its row
   (`ROW_FIRST_MAX_BYTES`), and the answer goes out. The server then puts it into S3 and
   leaves the key in the row (`moveBodiesToObjects`). A body that did not move, for example
   after a restart, stays readable in its row, and the compaction job moves it. The
   objects that no row names are deleted after the answer also.

With no object storage, the request holds the gzipped archive in `raw_b64`. The archives
and the bodies stay in Postgres, and the collector keeps no archive above 8 MB on the
server.

## An archive goes to S3 first

1. **Keys.** The collector asks `POST /api/sync/raw-upload/keys` one time for each batch,
   with the session and the gzipped size of each archive (100 archives at most, 8 MB
   each). The answer holds one `raw_key` and one presigned URL for each archive. A URL is
   valid for one hour.
2. **Upload.** The collector sends the bytes to S3, four archives at a time
   (`packages/cli/src/raw-archive-first.ts`).
3. **Request.** `POST /api/sync` holds `raw_key` and `raw_size`. The server locks the key
   in the transaction of the ingest, reads the object, and names that object in the row
   (`packages/server/src/services/raw-key.ts`). It does not send the bytes to S3 again.
   The reads of the archives of one request start together, up to 4 MB in total.
4. **End.** The last write of the transaction marks the key as read. After the commit, the
   server deletes each object that no row names: an archive that lost against a larger
   stored one, or one that the server repaired or merged.

| Case | Result |
|---|---|
| The server has no object storage, or its version has no keys | It answers 501 or 404. The archive goes in `raw_b64`, and the collector asks that server again after 30 minutes. |
| The device cannot write to S3 | The archive goes in `raw_b64`, for 30 minutes also. |
| S3 does not answer the server | The request fails with 500 and writes nothing. The key stays valid, and the collector sends the request again. |
| The collector sends a request again after a timeout | The key is marked as read, so the session counts as done and nothing changes. |
| The key belongs to a different session, or the object has a different size | The server does not store the archive. It uses the text of the request. |
| No request reads the object | The next request for keys after one day deletes the key and the object. |

## Which sessions a background job reads

The repair pass (`services/self-heal.ts`) and the secret scan (`services/secret-rescan.ts`)
start after the boot of a worker. The repair pass then runs each hour, and the scan each
day. Each one asks Postgres which sessions differ, and reads only those.

| Job | Stored in `raw_sessions` | A session is read when |
|---|---|---|
| Repair | `msg_count`, `has_text`, `check_version`, `checked_at` | its archive changed, the version of the check changed, or its view holds fewer messages, has no metadata row, has no search chunk, or got a newer diff or prompt row |
| Secret scan | `scan_version`, `scan_mark` | its stored text changed (the newest mtime and the bytes of the base and its segments), or a rule changed |

- A new archive clears `check_version`. An append leaves the archive as it is, so it opens none.
- The first pass of a new version reads each session one time. It stores its numbers as it
  goes, so a worker that restarts continues with the rest.
- One worker holds a pass, with a lock of Postgres (`services/sweep-lease.ts`). A second
  worker logs "another worker holds this pass" and reads nothing. The lock ends with the
  connection of its worker.

## How a job reads a large archive

An archive of up to 8 MB of JSON is one object in memory. For a larger one, the repair
(`services/self-heal-stream.ts`) and the scan hold one line or one message at a time, so
the memory of a worker does not depend on the size of the chat.

1. **Count.** The repair reads the archive as a stream from S3: unzip, find each line, and
   repair a line that an old redactor broke. It counts the messages. It writes nothing for
   a healthy session.
2. **View.** It reads the lines again and writes the messages as staged segments of 256 KB,
   and the search chunks in groups of 200. One transaction makes the staged rows the view.
   The messages have the cuts of a full sync (`SYNC_*` in `transcript/trim.ts`).
3. **Diff and prompt row.** It reads the lines again as events.
4. **Archive.** If a line was broken, it writes the repaired archive in parts of 8 MB. This
   write is the last one.

A repair that stops between two steps starts again at the next pass. A key in `kv_store`
(scope `heal_chunks`) names a session whose search chunks are not complete.

The scan reads the stored view one message at a time and gives the rules windows of
4 million characters. Two windows share 16,384 characters, so a secret at an edge is found.

Each other reader of an archive works in the same way. The routes `raw-archive` and
`archives/:id/records` read one line at a time and send the bytes as they arrive. The
ingest reads an inline archive of up to 8 MB of JSON (`WHOLE_ARCHIVE_MAX_CHARS`) as one
object, and a larger one by line. When a second device sends a part that the stored
archive does not have, `transcript/merge-stream.ts` writes the union of both.
`scripts/check-whole-archive-reads.mjs` fails a landing that reads an archive whole.

| Limit | Result |
|---|---|
| A line of more than 16 million characters | It is not in the view. The archive keeps it. |
| A tool result that comes more than 8 million characters after its call | The view has the call without the result. |
| A Hermes session above `RAW_PARSE_MAX_BYTES` | The repair skips it and counts it in `tooLarge`: its format has no reader for one line. |
| A repair that a person waits for (`limit` is set) | It skips an archive above `RAW_PARSE_MAX_BYTES`. The pass of the worker repairs it. |

`scripts/ingest-memory-test.mjs` proves the bound. It starts a collector and a server with a
heap of 128 MB, sends a chat through the upload, the repair and the scan, and compares the
peak of each process with one limit for all the sizes:

```
node scripts/ingest-memory-test.mjs --heap 128 --sizes 50,500
```

The check `ingest-memory` runs it with 20 MB for each landing that changes this path. A server
that reads this archive whole runs out of its heap.

## The code index runs in a child process

The daemon also indexes the repositories of the sessions with `codeindex`, one pass every
180 minutes (`CHAT_RECALL_CODE_INDEX_MINUTES`). It starts a child process for each
repository, so the memory of an index goes back to the system when the index ends.

```
daemon (chat-recall-watch)
   |  1. writes "started" for the repository in code-index-cursor.json
   v
child process (dist/code-index-child.js), in a systemd scope of its own
   |-- 2. codeindex: at most 64 requests wait for a reply
   |-- 3. git log: one stream, one commit at a time
   '-- 4. the result ----> a file ----> daemon ----> POST /api/code/index
```

1. **Memory.** The daemon reads the result as bytes and sends them. The child has a heap
   limit of 512 MB (`CHAT_RECALL_CODE_INDEX_HEAP_MB`). When the daemon is a systemd unit
   with a memory limit, the child runs in a scope with `MemoryMax=2G`, so its memory does
   not count in the unit. On other systems the hard bound of the daemon reads the size of
   the daemon alone while an index runs.
2. **End.** An index that runs for more than 30 minutes is stopped. If the daemon ends, the
   child ends too.
3. **The interval after a failure.** If an index fails, the daemon logs the reason and
   writes it with the time in `code-index-cursor.json`. The daemon does not try that
   repository again before the interval of 180 minutes ends, also after a restart. The
   other repositories continue.
4. **What counts as a failure.** The child ends with an error, reaches a limit or runs too
   long. The daemon ends during the index. A server gives no answer or a 5xx status.

`packages/cli/src/code-index-memory.test.ts` proves the bound with a repository of 20,000
commits and 10,000 files: the daemon stays under 300 MB.
`packages/cli/src/code-index-retry.test.ts` proves the wait.

## Problem
A growing active session re-processes its WHOLE transcript every sync tick:
parse whole file → redact whole envelope → gzip whole raw_b64 → replay whole
session for diff/outcome/markers → re-scan whole raw text for secrets. As a
session grows to N messages this is O(N) per tick → O(N²) total. The ledger
correctly skips UNCHANGED sessions; the cost is concentrated in the ONE active
session whose mtime advances every tick.

## Goal
On an append-only transcript that grew since last sync, ship ONLY the new tail.
O(new bytes) per tick, not O(whole file).

---

## Design

### 1. Ledger — track byte offset

`SyncedRow` gains two fields (sync-ledger.ts):
- `o: number` — last byte offset shipped (0 = none / full needed)
- `s: number` — file size at ship time

Freshness gate (willBuild):
- unchanged: `ack.m >= mtime && ack.v >= EXTRACTOR_VERSION && ack.o >= fileSize`
  → skip
- append-eligible: `ack.v >= EXTRACTOR_VERSION && fileSize > ack.s && ack.o > 0`
  → APPEND sync from offset `ack.o`
- everything else (version bump, file shrank, first sync, OpenCode, Cursor) → FULL sync

### 2. ToolBackend — append-only capability

New optional methods on the backend interface (tool-backend.ts):
- `isAppendOnly(): boolean` — true for Claude/Gemini/Codex/Antigravity (JSONL
  files); false for OpenCode and Cursor (see below).
- `readFromOffset(prefixedId, offset): Promise<{ text: string; newOffset: number }>`
  — reads file bytes from `offset` to EOF and returns the tail text + new offset.
  **`newOffset` is the byte position of the LAST newline in the read window, NOT
  EOF.** A sync tick can fire mid-write while the AI tool has flushed only part
  of a trailing JSONL line; advancing to EOF would resume next tick inside that
  torn line → permanent misalignment + parse failures forever. Snapping to the
  last `\n` means the partial trailing line is simply re-read (and completed) on
  the next tick. If the window contains no newline (offset already past the last
  complete line), return `text: ''` and `newOffset: offset` — nothing to ship
  this tick. Only implemented by append-only backends.

### 3. Client — tail builder

New `buildConversationTail(ref, fromOffset)` (sync-client.ts):
- `backend.readFromOffset()` → tail text (raw JSONL lines) + new offset
- Parse tail lines through the SAME per-tool line parser
  (`parseClaudeTranscriptText` / `parseGeminiTranscriptText` / etc.) — reuse the
  existing text parser, no new parsing logic
- `trimTranscriptForSync` + `redactDeep` on the tail envelope only
- Ship with `append: true` + `from_offset` (the new offset to persist on ack).
  **No `chunk_index_start`** — the client does NOT number chunks. Sessions ship
  `redacted_text` + `envelope`; the SERVER builds chunks (`chunksFromTurns`,
  sync.ts) and owns their numbering. The client cannot predict the server's
  chunk count: chunking filters to text-only turns and splits on `MAX_CHARS`,
  so a client-side counter would drift and collide. The server assigns the
  starting index on append (see §4).
- **Skip raw_b64** — server already has the prior archive; only re-ship on FULL
- **Skip whole-session telemetry meta** (tokens/cost/peakContext/duration/
  models/tools). It comes from `parseSessionFile` over the ENTIRE file
  (buildConversationSync, sync-client.ts) — itself O(N), so re-running it on
  every tick would defeat the goal. Append ships only `messageCount` (cheap,
  derivable from the tail count + prior count) and the `oneShot` flag stays
  whatever the head set. Consequence: the active session's token/cost/context
  numbers are STALE between append ticks; they refresh on the FULL re-sync that
  fires when the session goes quiet. This is an explicit, accepted tradeoff —
  see §5. (Future: make telemetry incrementally accumulable — tokens additive,
  peak = max, models/tools = union — and ship a telemetry delta on append. Out
  of scope here.)
- **Preserve head-derived metadata.** `title` / `first_prompt` / `contentPreview`
  derive from the FIRST user message, which lives in the head, not the tail. The
  append payload MUST NOT carry these — the server keeps the values it already
  stored (see §4). The tail has no first user message; recomputing would clobber
  the title with an empty/wrong value.
- **Skip derived (diff/outcome/commits/markers)** on append ticks — these are
  whole-session computations; defer to the FULL re-sync that fires when the
  session goes quiet (mtime stops advancing) or on extractor version bump.
  Markers for new prompts can ship as a cheap append if wanted (TBD).
- Secret scan: scan only the tail text (builtin regex + tenant rules — cheap,
  in-memory). External detectors (gitleaks/trufflehog) skip append ticks —
  they already scanned the head; a full re-sync covers the whole file when the
  session closes.

### 4. Server — append path

`POST /api/sync` honors `append: true` on a conversation (sync.ts):
- Read existing envelope from `content_cache` (`getCachedContent`).
- If missing (data loss, first sync, server rotation) → respond
  `{ full_resync_needed: true }`; client falls back to FULL for this session.
- Build envelope messages from the tail (`envelopeFromTurns` over the tail
  turns), continuing `line` numbers from the stored envelope's last line, and
  append to the stored `messages[]`; write back via `setCachedContent`.
- **Server owns chunk numbering.** Chunk the tail's text turns with the SAME
  `chunksFromTurns`, but start `i` at `(MAX existing :sync: index for this
  session) + 1` — a single query, not a client-supplied counter. Insert via a
  NEW append-only store method (`appendChunksFTS`) that does the bulk INSERT
  WITHOUT the per-item DELETE that `addChunksFTS` performs (`pg.ts` deletes all
  of an item's chunks first — fine for FULL replace, fatal for append). ON
  CONFLICT (tenant,chunk_id) DO UPDATE keeps it idempotent on retry.
- **Update only mtime** on the metadata row. Do NOT overwrite `title` /
  `content_preview` (head-derived; the append payload omits them) and do NOT
  overwrite the telemetry `extra` keys (the append payload omits them; the head
  values stand until the next FULL re-sync). A targeted `touchSessionMtime` /
  partial update — not the full `setItem` upsert, which clobbers.
- `metaCache.set` (first-prompt cache) is also head-derived — skip on append.
- No raw_b64 expected on append; if present, ignore (server keeps prior).

FULL sync (append:false or absent) = current behavior (delete + insert, raw_b64,
derived, telemetry, title, the works).

### 5. Correctness guarantees

- **File rotated/truncated** (size < offset) → fall back to FULL. Detected by
  `fileSize < ack.o` in the freshness gate.
- **Extractor version bump** → FULL (existing ledger behavior; `ack.v <
  EXTRACTOR_VERSION` overrides append-eligibility).
- **Server lost prior envelope** → server requests full; client complies.
- **Compaction stitching** (Claude): a compact moves prior history into
  sidecars and the main JSONL keeps only the tail. The main file SHRINKS →
  `fileSize < ack.o` → FULL re-sync, which re-runs compaction stitching. Safe.
- **Cross-tick tool_result**: a `tool_use` in the prior tick whose
  `tool_result` lands in the new tail folds into the tail's preceding assistant
  message (the parser handles this per-message-pair). The prior tick's
  assistant message already shipped without the result — a FULL re-sync on
  session close fixes the seam. Acceptable: tool results are view-only, not
  search-indexed.
- **OpenCode** (SQLite): never append-eligible; always FULL. No regression.
- **Cursor**: never append-eligible; always FULL. Two independent reasons. Its
  primary store is SQLite (a content-addressed blob store for the CLI,
  `state.vscdb` for the IDE), so there is no byte offset to resume from. And its
  fallback JSONL is REWRITTEN on every resume, not appended — measured: a 5-line
  transcript became a 9-line one with the original terminator gone. Treating it
  as append-only would re-ship the whole conversation as duplicate tail chunks.
- **Torn trailing line**: a tick firing mid-write reads a partial last JSONL
  line. `readFromOffset` returns `newOffset` at the last `\n`, so the partial
  line is excluded this tick and re-read whole next tick. No misalignment.
- **Stale telemetry on the active session**: tokens/cost/peakContext/duration
  lag between append ticks (telemetry is whole-file, deliberately skipped). They
  refresh on the FULL re-sync when the session goes quiet. Accepted tradeoff —
  the search/envelope content is current every tick; only the numeric badges lag
  for the one live session.
- **Chunk-id collision**: impossible — the server, not the client, assigns the
  starting index from `MAX(existing :sync: index)+1`, and inserts are
  ON CONFLICT idempotent. A retried append re-inserts the same ids harmlessly.

---

## Implementation order

1. **Ledger**: add `o`, `s` to `SyncedRow` + freshness gate logic. `markSynced`
   must persist `o`/`s` (preserving `f`, as it already preserves it today).
   Unit test the three branches (skip / append / full) in sync-ledger.test.ts.
2. **Backend**: `isAppendOnly()` + `readFromOffset()` on Claude/Gemini/Codex
   backends, with the last-newline snap. OpenCode returns `isAppendOnly: false`.
   Unit test: torn trailing line re-reads whole; no-newline window ships nothing.
3. **Store**: `appendChunksFTS()` (bulk insert, no per-item delete) + a
   `maxSyncChunkIndex(sessionId)` query + a partial mtime-only metadata update
   (`touchSessionMtime`). On both pg and sqlite drivers.
4. **Client**: `buildConversationTail()` (tail-only envelope, no telemetry, no
   title, no raw_b64) + wire the append branch into `syncToTarget`
   (append-eligible sessions use it; everything else unchanged). Persist the
   returned `o`/`s` only after the server acks (mirror `markSynced` timing).
5. **Server**: `append: true` handling in `/api/sync` — read+merge envelope,
   server-assigned chunk index, append-only insert, mtime-only metadata update,
   skip first-prompt cache + the `full_resync_needed` handshake when the prior
   envelope is gone.
6. **Tests**: end-to-end append sync (seed full → grow → append → verify chunk
   ids continue without collision, envelope messages merged, title + telemetry
   preserved from the head) in sync-client.test.ts + sync.test.ts. Plus the
   shrink→FULL and missing-envelope→full_resync_needed paths.

## Chunked FULL sync for large sessions

A FULL build holds the session's container many times over in memory. The
gate is `sessionBuildBytes`: the larger of the main transcript and the shadow
container (main file, subagent transcripts, recovered history), read from the
shadow's gzip ISIZE trailer. Over `FULL_BUILD_MAX_BYTES` (24 MB,
`CHAT_RECALL_FULL_BUILD_MAX_MB`), the session ships in chunks on the append
protocol above:

1. **Head.** The FULL sync carries the first `SYNC_CHUNK_BYTES` (8 MB) cut at a
   line end, with `from_offset` at the end of that chunk and `chunked: true`.
   Telemetry ships (parseSessionFile reads line by line). The raw archive does
   not. Secret findings cover the whole file, scanned one chunk at a time with
   absolute line numbers.
2. **Rest.** The ledger records the head's end as `o` and `s`, so `syncMode`
   sees the file as larger and each tick APPENDs the next chunk.
3. **A window with no messages** (tool noise, or a single line longer than a
   chunk, which `readTailFromOffset` steps past) ships as an append with an
   empty envelope, so the server's `o` still moves.
4. **A secret in a chunked tail** ships the append, then the whole file's
   findings as the replacement set. It never falls through to FULL: that
   would send the head again and loop.
5. **Shrink guard.** A head is smaller than a stored full copy, so the guard
   keeps the stored copy. The response lists the session in `shrink_guarded`
   with the stored `o`, and the client appends from that offset. When the
   stored `o` is past the end of the local file, the file was truncated in
   place: the client records the mtime and the server keeps the fuller copy.

Measured on a 42 MB container: 840 MB peak RSS in full, 218 MB in chunks, the
same 2,392 messages.

## Tail segments
An append used to read the stored envelope of its session, add the tail and write
the whole envelope back. For a session of 39 MB on disk the envelope is 13 MB, and
the collector appended to it every few seconds. The work grew with the session, and
one request held the envelope of every session it named. On 2026-11-16 a request
of 291 KB that named 36 appended sessions took a server pod above its 512Mi limit.

The server now keeps a tail as a segment:

- **Storage.** A segment is a row of `content_cache` with `source_type =
  'session_tail'` and the id `<session id>#<seq>` (seq has 10 digits). Its body is
  `{ v, base, o, lastLine, messages }`. A body under 32 KB stays in the row. A
  larger one goes to the object store like an envelope.
- **State.** The newest segment records where the tail ends: the byte offset `o`
  and the last line. Seq 0 is a marker with no messages. A full sync of an
  append-only session writes it with the base. A session stored before that gets
  one from the end of its envelope text (`peekEnvelopeTail`), which reads the text
  and does not parse it.
- **Append.** The tail must start where the state ends (`base_offset` equals `o`),
  otherwise the server asks for a full sync. A newest segment under 32 KB takes the
  tail, so a session adds about one row for each 32 KB. A tail that makes a segment
  of 32 KB or more gets a marker after it, and the next append reads its state from
  that row. An append reads no object and no stored envelope.
- **Read.** `getCachedContent`, `getCachedContentStale` and `getSessionPage` return
  base plus segments in order. `getSessionPage` returns one page of messages and
  does not build the merged envelope.
- **Replace and purge.** A full sync, a rebuild and a purge delete the segments of
  the session and their objects.
- **Rebuild (issue #53).** A chunked head that holds fewer messages than the stored
  copy is staged as the segment rows of the id `<session id>~r`: seq 0 is the head,
  seq 1 a marker. An append that starts at the offset of the rebuild adds a segment
  there and reads no envelope. The final append promotes the rebuild when it holds
  at least as many messages as the stored copy (`msg_count`, or a scan of the text
  when a row has no count): the head row becomes the base and the rebuild segments
  become the segments of the session, by row moves in one transaction. A row
  written before this, with the rebuild in a `rebuild` field, loses the field at
  its next append, and the collector stages the rebuild again.
- **Parse limit.** The ingest does not parse a stored session row above
  `INGEST_PARSE_MAX_BYTES` (16 MiB, the request body limit). An append to such a
  row that has no tail state gets `full_resync_needed`. The shrink guard of a full
  sync reads the stored count without a parse.
- **Compaction.** The worker tier merges the base and the segments of a session
  into a new base when it has more than 16 segments or 2 MB of them and no append
  came in the last five minutes. It works on one session at a time, under the lock
  that the appends take.
- **Pages.** A compaction of a session of more than about 512 KB of messages writes
  it as pages: the base keeps no messages, and each page is a segment of up to 512 KB
  with its own message count (`content_cache.msg_count`; -1 means not counted, for a
  row written before the column). A base of more than 2 MB that still holds its
  messages is paged the same way. `getSessionPage` adds up the counts, chooses the rows
  that cover the window and reads only those: for the first five messages of a session
  of 3,000 it reads the base and one page. A session with an uncounted row is read
  whole. A segment of 256 KB or more is closed, so the pages of a compaction are not
  counted when the worker decides whether a session needs a compaction.
- **Limits.** A request names at most `CHAT_RECALL_INGEST_MAX_CONVERSATIONS` (100)
  sessions, and the collector names at most `CHAT_RECALL_APPEND_BATCH_MAX` (10).

## What this does NOT change
- Non-session sources (plan/task/claude_md/…) — unchanged.
- Derived-field reconciliation (titles) — unchanged (already cheap, head-only).
- The lock, the single-writer model, the watch service — unchanged.

## Follow-up (not in this change)
- Incremental derived: resume replay from last offset instead of full replay.
  Deeper engine change; defer until the conversation-sync win lands and the
  backlog clears.
- Incremental telemetry: accumulate tokens (additive), peakContext (max), and
  models/tools (union) across append ticks and ship a telemetry delta, so the
  active session's badges stay live without re-parsing the whole file. Removes
  the only user-visible staleness this change introduces.
- Incremental KG: the append path does not extract knowledge-graph triples
  from the tail (the FULL path's `accumulateKg` is skipped on append ticks).
  Triples from new turns land on the FULL re-sync when the session goes quiet
  — eventually consistent, but the KG lags for active sessions like telemetry.