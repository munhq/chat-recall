# Record a decision

A decision that you record reaches every AI tool. Each one reads it before it
writes code, so you do not explain the choice again.

## Record it in a conversation

Tell the assistant, in your own words:

> We use Postgres for every service. Record this decision.

The assistant calls `recall_decision_record` with an area, such as `database`.
A new decision in the same area ends the earlier one. The history keeps both.

## Record it in the app

1. Open **Decisions**.
2. Choose the project, or keep **Every project**.
3. Select **Add**, or select **Decide** beside an area under **Not decided**.
4. Choose the area, write the decision and save it.

A decision for one project counts before a decision for every project.

## Confirm what your conversations already decided

**Seen in your conversations** lists choices that you made in a conversation
and did not record. Your AI tools do not follow them yet. Select **Confirm** to
record one, or **Not a decision** to remove it.

## Find what the code already uses

Ask the assistant to run `recall_decision_scan` in the repository. It reads the
package files, and shows what they say beside what is recorded. It writes
nothing until you agree.

## End a decision

Open the decision and select **End the decision**. Your AI tools stop reading
it.

## Stop a change that breaks a decision

The guard checks a change against your decisions before the AI tool makes it.
See [The guard](./GUARD.md).
