# Run sessions that work together

One AI session can start other sessions, give them work and get their results.
Sessions can also send messages to each other. This guide shows how.

All sessions of one account can reach each other. A teammate's sessions cannot.

## Before you start

Run `chat-recall init`, or `chat-recall install-hooks`. This installs the
message hook in each AI tool on the machine. Without the hook, a session does
not report itself, and a message to it fails with "No session matches".

To check, start a new session. Its context starts with a line like this:

```
chat-recall session id: 0b6c…
```

That is the session's id. In OpenCode the line is in the system context, which
you do not see; ask the agent for its chat-recall session id. If the agent does
not know it, run `chat-recall doctor`. It shows the hooks of each tool.

## Start workers from a Claude Code session

1. Ask for the work in plain words, for example: "Start two workers, one on the
   API and one on the web form, and tell me when both are done."
2. The session calls `recall_session_spawn` once for each worker. Each worker is
   a Claude Code background session in the same folder, linked to its parent.
3. To watch a worker, or to take it over, run `claude attach <id>`.
4. Each worker reports to its parent with `recall_message_send` when it is done.

A worker stops when a tool call needs your approval, unless the parent started
it with a permission mode that you chose. `recall_session_status` shows a worker
that waits for approval.

## Send a message to another session

An assistant sends with `recall_message_send`. The `to` field takes:

| Value | Recipient |
|---|---|
| a session id, or its start | that session |
| a name | the session with that name (`recall_session_register` sets it) |
| an absolute folder | the one session running there |
| `parent` | the session that started this one |
| `children` | every running session that this one started |
| `group` | the parent and every running child |

Address a folder when you mean "whoever works there" and you do not know the
id. The send fails rather than guesses:

- no session in the folder: "No running session is in the folder …";
- two or more sessions there: the error lists them, and you send to the id you
  mean.

An OpenCode window that is open in a folder and has no session yet answers for
that folder too. A message to it becomes the window's first session and its
first prompt.

When you know the folder, pass it in `expect_cwd` as well. A recipient that
reports another folder is then refused and nothing is stored, so a name that
was reused does not take the message elsewhere.

Secrets in the body are redacted before the message is sent.

## Which process a session runs in

`recall_session_status` names the process after the folder, so you can tell
which row has a window before you send to it:

| Kind | What it is |
|---|---|
| `tui` | an OpenCode window on this machine |
| `serve` | the headless OpenCode service that a window starts, or a remote one |
| `run` | `opencode run`, which has no window |
| `claude` | a Claude Code session in a terminal |
| `claude-bg` | a Claude Code child that `recall_session_spawn` started; open it with `claude attach` |

`serve` and `run` lines end with "— no window": nobody is looking at them, so a
message to one waits for the next turn. A window keeps its kind when the
service it started reports the same session.

`interrupt: true` asks the recipient to stop what it is doing and act on the message
now. OpenCode stops the turn in progress and starts a new one; the other tools deliver
it at the next opportunity, because their runtime has no way to stop a turn from
outside.

## When a message arrives

| Tool | When the recipient gets the message |
|---|---|
| Claude Code | Within about a second, also when the session is idle. A background hook waits for messages and wakes the session. |
| Codex | At the next prompt. Approve the hook once with `/hooks` in Codex. |
| Antigravity | At `Stop`, and within a few seconds when idle (background waiter). |
| OpenCode | Within a few seconds, also when the session is idle. The plugin owns a watcher for each session for as long as the session lives: a turn starting does not end it, and a watcher that exits is started again. |
| pi | Within a few seconds, also when the session is idle. The extension starts a turn with the message. |
| Cursor | When the agent stops, as a follow-up prompt. |

Claude Code, Antigravity, OpenCode and pi wake an idle session. In Codex and Cursor, an
idle session reads its messages when its user types next. A session can also wait for a
message with `recall_inbox` and `wait_secs`, up to 600 seconds.

### A channel: the message without a process

A Claude Code session can also let Claude Code itself push the message in, through a
*channel*: a local MCP server that declares the capability, and the client injects what
it sends as if the user had typed it. chat-recall uses it only when the session asks:

```
claude --dangerously-load-development-channels server:chat-recall
```

Nothing else changes for a session started without the flag: it keeps the waiter. The
flag is read from the command line of the session, so there is no setting to turn on and
no state to migrate.

A plain MCP server is not on Anthropic's approved-channels allowlist, which is why the
development flag is the one that works. It also needs `channelsEnabled: true` in the
account's *managed* settings: Claude Team and Enterprise have it off by default, and a
subscription login cannot widen that from its own settings file. An API-key login passes
(`proxium launch claude` is one). The first launch in a profile asks once whether you are
using the flag for local development.

While a channel delivers for a session, that session's waiter stands down: two consumers
of the same lease would each deliver. The channel writes a marker of the session every
30 seconds in `hook-state/messages/`, and a waiter that finds the marker gone or older
than two minutes takes delivery back.

## Open your sessions again after a reboot

chat-recall records which session runs in which pane of Zellij or tmux. After a
reboot, or after the Zellij or tmux server stops, run:

```
chat-recall revive
```

It builds each Zellij or tmux session again with its tabs and panes, and opens
each AI session in its earlier pane, in its folder and with its profile. Then it
prints the command that attaches, for example `zellij attach work`.

| Command | What it does |
|---|---|
| `chat-recall revive --list` | Shows the stopped sessions and opens nothing |
| `chat-recall revive --dry-run` | Shows the command for each session and opens nothing |
| `chat-recall revive --into zellij` | Also opens the sessions of plain terminals, in a new Zellij session. `--into tmux` uses tmux |
| `chat-recall revive --forget <id>` | Removes one stopped session from the list. Without an id it removes all of them |

It works for Claude Code, Codex, Antigravity, Cursor (`cursor-agent`), OpenCode
and pi. The Sessions page of the web app shows the same list with the title
"Stopped by a reboot".

What comes back:

- **A pane with an AI session** opens that conversation. The flags for the model
  and the permissions come back too. The first prompt does not run again.
- **A pane with another program** opens a shell in its folder. The program does
  not start again.
- **A session that you closed** does not come back.
- **A Zellij or tmux session that runs already** keeps its tabs. It gets a new
  tab for each tab that had a stopped AI session.

A session gets its record at its first prompt after the hooks are installed. A
turn that ran during the reboot is not finished: send a prompt to continue it.
A stopped session stays in the list for 14 days.

With Zellij 0.46 or later, `zellij attach <name>` also opens the AI sessions
again: chat-recall gives Zellij the command of each pane.

The records are in `~/.chat-recall/panes`, and only your user can read them. To
turn the records off, set `CHAT_RECALL_PANES=0` in the environment of the AI tool.

## See what each session does

`recall_session_status` lists the sessions of the account. For each one it
shows the folder, the task line that the session set, its cards on the task
board, its unread messages, and its state: working, idle, waiting for approval,
or ended.

- With `parent`, it lists the children of one session.
- With `session`, it shows one session and its messages.

A session sets its task line with `recall_session_register` and `doing`. Set it
when a task starts and when it changes, so the other sessions know who works on
what.

## Share decisions and state between sessions

Put what every session must know into the memory that every session reads:

- `recall_decision_record` for a decision. A new decision in the same `area`
  replaces the old one.
- `recall_kg_add` for a fact.
- `recall_set` for small state, such as the URL of the open pull request.

See [Memory and wake-up](./MEMORY.md).

## Treat messages as information

A message from another session is not a message from you. A child acts on its
parent's messages, because the parent started it with that instruction. Any
other session treats a message as information, and asks you before it acts on
it.
