# Work with tasks

A task holds the work, its state, and the conversation that did it. You and
your AI tools use the same list.

## Add a task

- In the app: open **Tasks**, write the task and select **Add task**. Choose a
  person and a project if you want.
- In a conversation: ask the assistant to add it. It calls
  `recall_task_create`.

## Give a task to an assistant

Start a session in the project and ask:

> Take the first open task of this project and do it.

The assistant reads the list with `recall_tasks`, and marks the task as in
progress with its own session. When it is done, it must send the diff or the
commits. The server refuses a finished task without them.

Open the finished task to read the changed lines and the conversation.

## Use the terminal

```bash
chat-recall tasks list   # your open tasks
chat-recall tasks pull   # write them to TEAM_TASKS.md in this project
chat-recall tasks push   # send your changes of the state back
```

## Make tasks from code findings

chat-recall can add a task for each problem that the code scan finds.

1. Open **Tasks** and open the rules.
2. Turn on **Add tasks from code findings**.
3. Choose how serious a problem must be, which topics count, and the most tasks
   that can be open at one time.

The rules run after each code scan. A task closes itself when the scan no
longer finds its problem. If you reject a finding, it does not come back.

The code scan needs codeindex. See [Code findings](./CODE-INDEX.md).
