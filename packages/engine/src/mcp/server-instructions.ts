/**
 * The instructions the MCP handshake gives every client.
 *
 * A client shows this text to its model whether or not the chat-recall skills
 * are installed or loaded. Agents that did not load the skill called the tools
 * from their one-line descriptions: they guessed line numbers for recall_show,
 * missed, and then read the raw transcript file.
 *
 * The first paragraph tells the model when to search. The text held only the
 * how, and an agent with a memory tool does not look on its own: in a public
 * test of 80 runs, 0 of 20 looked when only the tool description asked for it,
 * and 20 of 20 looked when the server instructions did.
 */
export const SERVER_INSTRUCTIONS = [
  'Before you start a task, call recall_search once with the subject of the task. Do this before you read or change a file. Past sessions hold the decisions, conventions and failed attempts of this project, and the repository does not show them. Follow what you find, and say so if it conflicts with the request. Skip the search for a question that needs no project knowledge.',
  '',
  'How to read past work with these tools:',
  '1. If your client has the chat-recall skill, load it before the first recall_* call.',
  '2. To find a past session, use recall_search or recall_memory_search.',
  '3. To find a message inside one session, call recall_show with query. It gives the line of each match.',
  '4. To read around a line, call recall_show with around_line. Use from_end for the newest messages, and expand_line for one message whole.',
  '5. If recall_show says that sync is behind, run recall_index and call recall_show again. Read the raw transcript file only if that fails.',
].join('\n');
