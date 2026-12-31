---
name: chat-recall
description: >-
  Recall past AI-coding work — prior sessions, decisions, and project history —
  through the chat-recall MCP tools (mcp__chat-recall__recall_*). Use when the
  user says "continue" / "pick up where we left off", "did we decide X",
  "remember when we…", "what was I doing", "what do you know about this
  project/me", or otherwise references earlier work that is not in the current
  context. Also the entry point for the surfaces no focused skill owns: team
  activity ("what is my team working on"), the ranked findings views ("what
  should I fix next", "what should I tell Claude about this repo"), and index
  health ("is chat-recall working", "re-index my sessions"). Leaked secrets go
  to chat-recall-security and the task board to chat-recall-tasks. This is the hub: it routes
  to the focused chat-recall skills and lists every recall_* tool. Reach for it
  whenever the answer lives in PAST work rather than the files in front of you.
---

# chat-recall — cross-session memory for AI coding

chat-recall indexes your Claude Code, Gemini, OpenCode, Codex and Antigravity
sessions — plus plans, tasks, CLAUDE.md files, shell history and agent diaries —
into a searchable server with a temporal knowledge graph. When a request depends
on something that happened in an *earlier* session (a decision, a past fix, "what
were we doing"), don't guess or ask the user to re-explain — recall it.

All tools are MCP tools on the `chat-recall` server, named
`mcp__chat-recall__<tool>`.

**Reads are safe to call proactively. Writes are not.** Everything below is a
read except these, which change stored memory or state — treat each as an edit
and apply the test in `chat-recall-memory` before calling one:
`recall_kg_add`, `recall_kg_invalidate`, `recall_decision_record`, `recall_decisions`,
`recall_decision_scan` (only with `record: true`),
`recall_diary_write`, `recall_set`, `recall_task_create`, `recall_task_update`,
`recall_task_comment`,
`recall_task_policy`,
`recall_security_dismiss`, `recall_rename_session`, `recall_regenerate_summary`,
`recall_reclassify`, `recall_index`, `recall_code_index`,
`recall_message_send`, `recall_inbox` (marks the messages it returns as received),
`recall_session_register`, `recall_session_spawn` (starts a Claude session on this machine).

Two of those are in a class of their own — they REMOVE what the user has stored,
and the host will ask before each call because they are deliberately not on the
auto-approve list. `recall_forget` deletes one conversation from the server
permanently (their own transcript file is untouched — say so). `recall_exclude_path`
stops a path syncing, here and on their other devices. Both take `confirm: true`,
and you pass it only when the user actually asked: "forget this conversation",
"stop syncing this repo". Never infer it from frustration about a conversation.
There is no tool that undoes either — an agent may narrow what is stored, never
widen it. Widening is `chat-recall exclude remove` or the dashboard.

`recall_improvements` is a read UNLESS you pass `create_tasks: true`, which opens
one task per returned item on the shared team board. Pass it only when the user
asked for the work to be tracked — the board is visible to teammates and the API
has no delete. `recall_claude_suggestions` never writes.

## Route to the right skill

Match the intent, then read that skill and follow its workflow:

| The user wants… | Read skill |
| --- | --- |
| Continue / resume / pick up prior work; cold start on an ongoing task | `chat-recall-resume` |
| Find past conversations — "remember when", "have we done X", "find my notes on…" | `chat-recall-find` |
| Store or recall a decision / fact; "what do you know about…", "did we decide…" | `chat-recall-memory` |
| The state of a project — "what's been happening in X", cost, findings | `chat-recall-project` |
| What changed — edits, diffs, commits; "what was I doing 2h ago" | `chat-recall-changes` |
| Leaked secrets — "did I paste an API key", "what should I rotate" | `chat-recall-security` |
| The shared task board — open tasks, claiming, closing, what auto-files | `chat-recall-tasks` |
| Messages between running sessions; a parent session that directs child sessions | `chat-recall-sessions` |

Team activity and index health have no focused skill — use the catalog below
directly.

## Tool catalog

Every `recall_*` tool. `packages/cli/src/skills-catalog.test.ts` fails when a
tool is registered and never named here, so adding a tool means placing it.

**Resume / cold start** — `recall_smart_resume` (structured resume bundle; needs a session id), `recall_recent` (list recent sessions), `recall_wake_up` (identity + high-signal facts), `recall_context` (structured dump of one session), `recall_show` (raw slice — `query` finds a message and its line, `around_line` reads around it; returns 10 messages unless you raise `max_messages`), `recall_summary` (AI summary + outcome).
**Search** — `recall_search` (sessions; `include_outcome`, `like_session`), `recall_memory_search` (every memory type), `recall_memory_item` (read ONE item found by search, or browse a source type), `recall_user_prompts` (what the user actually typed), `recall_subagent_search` (inside subagent transcripts, whose work never reaches the main conversation), `recall_redundant_files` (before writing a new file, check you have not written one like it already).
**Project** — `recall_project_context` (rich dump), `recall_weekly_digest`, `recall_analytics_summary`, `recall_outcome_summary` (how many recent sessions actually shipped), `recall_code_findings` / `recall_code_actions` / `recall_code_projects` / `recall_code_index` / `recall_recommendations`.

**Acting on advice, not just reading it** — `recall_recommendation_apply` adds a
recommendation's rule to the repo's CLAUDE.md or sets the label it asks for;
`recall_recommendation_dismiss` says no to one for this project, with a reason;
`recall_project_label` marks a repo poc / production / engineering, which is the
guardrail every later session reads. Reach for these when `recall_recommendations`
returns something — advice nobody acts on is why that panel gets ignored. A
CLAUDE.md rule is additive and reversible, so take it; ask first before setting
`production`, clearing a label, or dismissing something the user may want.
**Findings, ranked** — `recall_claude_suggestions` (every finding that becomes an agent-instruction change — the CLAUDE.md rules and skill installs — merged across account scope and every indexed project) and `recall_improvements` (everything else, most urgent first; `create_tasks: true` opens one team task per item). They split the same engines, so an item never appears in both. Neither needs the codeindex binary: without it you still get the account-level half.
**What changed** — `recall_edits_timeline` (cross-tool edits), `recall_diff` (per-session diffs), `recall_commits` (did it actually land), `recall_markers` (where a session went sideways).
**Durable memory / KG** — `recall_kg_query` / `recall_kg_add` / `recall_kg_invalidate` / `recall_kg_timeline` / `recall_kg_stats`, `recall_decision_record`, `recall_diary_write` / `recall_diary_read`, `recall_set` / `recall_get`.
**Decisions** — `recall_decisions` (what is already settled per area, cascade resolved; call it before choosing a library or a datastore) and `recall_decision_scan` (what THIS repository's manifests say it uses, beside what the register answers — the register never reads a repo, so a project that never had the conversation inherits someone else's stack; `record: true` writes the areas the manifests answer, at project scope, citing the file and line).
**Team** — `recall_tasks` (the shared task board), `recall_task_create`, `recall_task_update` (status, assignee, linked session; task ids look like `t_…`; when you start work on a task, set it `in_progress` and pass your session id as `linked_session_id` so the board can verify the work shipped), `recall_task_comment` (leave a progress note on a card), `recall_task_policy` (read or change WHAT the board files — severity floor, open-card ceiling, cards per run, categories, and the projects that never file at all via `exclude_project` — reach for that one when the user says "do not put work on my board for this repo", e.g. a client's codebase they keep separate; call it with no arguments to read, and reach for it when the user says "only security", "high and critical for now", or asks why a full board has stopped filing), `recall_team_activity` (per-teammate × per-project rollup), `recall_shares` (which projects are shared — private by default, nothing is visible to teammates until shared).
**Toolkit sync across tools and devices** — `recall_toolkit_status` (which MCP servers, skills, commands, agents, and global `CLAUDE.md`/`GEMINI.md`/`AGENTS.md` instruction files exist, on which tool, and on which device), `recall_toolkit_sync` (sync everything or one type onto this machine immediately from your account or a specific `from_device` like `desktop`, preview with `dry_run: true`, queue a pull on another device, or fan a machine's own artifacts across its tools). Reach for these on "set up my laptop from my PC", "sync my skills/MCPs/CLAUDE.md/GEMINI.md", "get my MCPs everywhere", "why does this tool not have my skill".

**Sessions talking to each other** — `recall_message_send` (send to a session id, a name, `parent`, `children` or `group`), `recall_inbox` (receive; `wait_secs` waits for an answer), `recall_session_status` (which sessions run, what each works on, its board cards and its state; `parent` lists one session's children), `recall_session_register` (name a session, link it to its parent, set the `doing` line), `recall_session_spawn` (start a child session in the background that works on a task and reports back).

**Security** — `recall_security_summary` (leaked secrets that still need action — start here for "did I paste a key somewhere"), `recall_security_session` (findings for one session), `recall_security_dismiss` (mark rotated / false positive — do this only when the user confirms which), `recall_security_rules` (tenant detection rules; also tests a regex).
**Health / maintenance** — `recall_status` (is the index alive, what is synced), `recall_index` (sync now), `recall_help` (names the tools the lean profile leaves unlisted — they all still work by name), `recall_heal_audit` (sessions whose rendered text is thinner than the raw archive, i.e. truncated upstream), `recall_regenerate_summary` (stored summary is stale or wrong), `recall_reclassify` (re-run the classifier over old chunks), `recall_rename_session`.

**Removing things** — `recall_forget` (delete one conversation from the server, permanently, tombstoned so no later sync restores it), `recall_exclude_path` (stop syncing a path, on this machine and on the account). Both need `confirm: true` and an explicit request from the user.

## If you're unsure where to start

- Free-text "is there past work relevant to this?" → `recall_search` with `include_outcome: true`.
- Broader ("plans, tasks, CLAUDE.md, diaries too") → `recall_memory_search`.
- "What do you know about me / this project right now?" → `recall_wake_up` (add a project filter) or `recall_project_context`.
- "Continue where we left off" → you need a session id first. `recall_smart_resume`
  takes one and REQUIRES it, so get the id from `recall_recent` (most recent work)
  or `recall_search` (`include_outcome: true`, when the user described the task),
  then resume. See `chat-recall-resume`.

Prefer one targeted recall over asking the user to recap. Cite what you found
(session id / decision) so the user can verify.
