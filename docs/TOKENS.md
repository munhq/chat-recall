# See where your tokens go

The Tokens page shows what each account, model, tool and computer used. Use it
to find out why a subscription reached its limit.

## Find what used an account

1. Open **Tokens**.
2. Choose the period: 24 hours, 7 days, 30 days or 12 months.
3. Under the chart, choose **Account**. Each account shows its tokens, its
   share, and the change against the period before.
4. Select the account. The whole page now shows only that account.
5. Read **What you used it for**. It lists the projects and the tasks, the
   largest first. Open a task to read its conversation.

Split the chart by **Project**, **Model**, **Started by**, **Tool** or
**Device** to look at the same tokens in another way. To go back, select
**Remove all**.

If you have more than one Claude account, each account has its own folder on
your computer, such as `~/.claude` and `~/.claude-work`. The folder is the
account name on this page.

## Read the numbers

- **Type of token** separates new text from text that the model read again from
  its cache. In a long conversation, most tokens are text read again.
- **Length of the conversation** shows how much of the use came from long
  conversations. Each reply in a long conversation reads all of it again.
- **Not started by you** counts subagents, scripts and other agents.
- **At API prices** is what the same tokens cost at the public API price. A
  subscription does not bill this amount. The sign `≥` means that at least one
  model has no known price, so the real amount is higher.
- **Hours** shows on which days and hours you used the most.

## If the numbers are lower than you expect

The page does not count the projects that you excluded from the sync. To count
their tokens, run this command on the computer:

```bash
chat-recall exclude count-tokens on
```

Their conversations still stay on your computer.

## If an account or a computer is missing

Open **Computers** and look at its last sync. Then, on that computer, run:

```bash
chat-recall doctor
```

If the account has its own folder, check that the folder syncs. See
[Control what syncs](./SYNC-CONTROL.md).
