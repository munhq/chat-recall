# The pages of the app

The app is the web page of your server: `https://chatrecall.dev/app`, or the
address of your own server. This page lists what each page of the app holds.
Every page has its own address, so you can bookmark a view or send it to a
teammate.

| Page | What it holds |
|---|---|
| Home | The last seven days, what needs attention, recommended rules, and the state of your code |
| History | Every conversation from every AI tool, with plans, instruction files, commands and diary notes under "Notes & memory" |
| Projects | One page for each repository: its conversations, its code findings, its activity and what is known about it |
| Tasks | What is open, who works on it, and the conversation that did the work |
| Tokens | Tokens and cost by account, project, model, tool and device |
| Decisions | What you decided, and the facts found in your conversations |
| Security | Passwords and keys found in your conversations, and the rules that find them |
| Skills & tools | Skills, commands, agents and MCP servers on each AI tool and computer |
| Live sessions | The AI sessions that run now, the messages between them, and the sessions that a reboot stopped |
| Team | Members, shared projects and invitations |
| Computers | Each computer that syncs, its last sync and its problems |
| Settings | What syncs, what is stored, and who gets an alert |
| Account | Your name, password, two-factor sign-in, plan, export and account deletion |

## A conversation

A conversation opens beside the list. Its tabs are:

- **Overview**: the result, the time, the files changed, the commits and the cost.
- **Summary**: what was asked and what was done.
- **Transcript**: each message, with filters for your prompts, the answers, the tool calls and the edits.
- **Changes**: the changed lines of each file.
- **Security**: the secrets found in it. The tab shows only if there are any.
- **Related**: plans, tasks and other conversations of the same work.

**Resume** gives you the command that continues the conversation in its AI tool.

## The results of a conversation

| Result | Meaning |
|---|---|
| Shipped | A commit landed, during the conversation, in a repository that it edited |
| Still open | The last activity was less than two hours ago |
| Interrupted | You stopped the assistant, and wrote nothing after that |
| Abandoned | Files changed, and no commit followed |

## Search

The field at the top searches conversations and notes. Press
<kbd>Ctrl</kbd> <kbd>K</kbd>, or <kbd>⌘</kbd> <kbd>K</kbd> on a Mac, to go to it.

## See also

- [See where your tokens go](./TOKENS.md)
- [Record a decision](./DECISIONS.md)
- [Work with tasks](./TASKS.md)
