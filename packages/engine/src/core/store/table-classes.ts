/**
 * The class of the data of each Postgres table, as the comment of the table.
 *
 * The check `data-policy` reads these comments and compares each class with the
 * stores that the class can use. The form of a comment is:
 *
 *   data-class: <class>; page: <path>; retention: <time>; reason: <why>; <what the rows are>
 *
 * `page` is for ready totals that a page of the app reads. `retention` is for a table that only grows. `reason` is for a record whose
 * name or shape looks like events, costs or a cache.
 */
export interface TableClass {
  class: 'record' | 'event';
  /** The page that reads the rows, for a table of ready totals. */
  page?: string;
  /** `90 days`, or `forever, <why>`. */
  retention?: string;
  /** Why the rows are records. */
  reason?: string;
  /** What the rows are. */
  text: string;
}

/** The comment of one table. A `;` separates the parts, so no part can hold one. */
export function tableComment(c: TableClass): string {
  const parts = [`data-class: ${c.class}`];
  if (c.page) parts.push(`page: ${c.page}`);
  if (c.retention) parts.push(`retention: ${c.retention}`);
  if (c.reason) parts.push(`reason: ${c.reason}`);
  parts.push(c.text);
  const bad = parts.find((p) => p.includes(';'));
  if (bad) throw new Error(`a part of a table comment holds a semicolon: ${bad}`);
  return parts.join('; ');
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** One COMMENT ON TABLE statement for each entry. */
export function tableCommentsSql(classes: Record<string, TableClass>): string {
  return Object.entries(classes)
    .map(([table, c]) => `COMMENT ON TABLE ${quoteIdent(table)} IS '${tableComment(c).replace(/'/g, "''")}';`)
    .join('\n');
}

/**
 * Write the comments that differ from the ones in the database. A table that
 * the database does not have is left out, and a start with no change writes
 * nothing, so it takes no lock.
 */
export async function applyTableClasses(
  pool: { query: (sql: string, params?: unknown[]) => Promise<any> },
  classes: Record<string, TableClass>,
): Promise<string[]> {
  const rows = (await pool.query(
    `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])`,
    [Object.keys(classes)],
  )).rows as Array<{ name: string; comment: string | null }>;
  const stale = rows.filter((r) => r.comment !== tableComment(classes[r.name])).map((r) => r.name);
  if (stale.length) await pool.query(tableCommentsSql(Object.fromEntries(stale.map((name) => [name, classes[name]]))));
  return stale;
}

const SESSION_LIFE = 'forever, a row goes when its session is deleted or passes the retention window of the workspace';

/** The tables of PG_SCHEMA. */
export const STORE_TABLE_CLASSES: Record<string, TableClass> = {
  memory_metadata: { class: 'record', retention: SESSION_LIFE, text: 'The sessions, plans, tasks and notes of a workspace' },
  memory_links: { class: 'record', text: 'The links between two items' },
  content_cache: {
    class: 'record',
    reason: 'the rows are the conversation that the device sent, and the server reads each conversation from them',
    text: 'The conversation of a session. The body is in object storage when a bucket is set',
  },
  kv_store: { class: 'record', text: 'Small settings and states of a workspace, by scope and key' },
  sync_intents: { class: 'record', text: 'The copies of tools that a person asked for, with their result' },
  team_installs: { class: 'record', retention: 'forever, a row goes when the device removes the artifact', text: 'The team artifacts that each device installed' },
  vault_uploads: { class: 'record', retention: 'forever, the row stops a second upload of the same session', text: 'The sessions that each device put in the vault' },
  memory_chunks: { class: 'record', text: 'The text of each item in parts, with the index of the full-text search' },
  secret_findings: { class: 'record', text: 'The secrets that a scan found in a session, as a preview' },
  secret_rules: { class: 'record', text: 'The secret rules of a workspace' },
  secret_dismissals: { class: 'record', retention: 'forever, the decision of a person stays until the person removes it', text: 'The findings that a person closed' },
  alerted_secrets: { class: 'record', retention: 'forever, the row stops a second alert for the same secret', text: 'The secrets that had an alert' },
  session_metadata: { class: 'record', retention: SESSION_LIFE, text: 'The title and the summary of each session' },
  tenants: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', text: 'The workspaces' },
  agent_tokens: { class: 'record', text: 'The hash of the token of each device' },
  teams: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', text: 'The teams' },
  memberships: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', text: 'The members of each team' },
  invites: { class: 'record', text: 'The hash of each invite to a team' },
  team_artifacts: { class: 'record', text: 'The skills, commands and settings that a team shares' },
  entitlements: { class: 'record', text: 'The plan of each workspace' },
  sync_usage: {
    class: 'record',
    reason: 'one row for each workspace and month holds the bytes that the plan permits, and a lost row gives a wrong bill',
    text: 'The bytes that a workspace sent in a month',
  },
  licences: { class: 'record', text: 'The self-host licences' },
  licence_instances: { class: 'record', text: 'The servers that use a licence' },
  tenant_settings: { class: 'record', text: 'The settings of a workspace' },
  summary_errors: { class: 'record', text: 'The number of failed summaries of a session, which stops more tries' },
  compute_cache: {
    class: 'record',
    retention: SESSION_LIFE,
    reason: 'the CLI makes the rows from the files and the git history of a device, which the server cannot read',
    text: 'The diff, the outcome, the commits and the markers of a session',
  },
  session_outcome_cache: {
    class: 'record',
    reason: 'the CLI makes the rows from the files and the git history of a device, which the server cannot read',
    text: 'The outcome of a session',
  },
  kg_entities: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', text: 'The names in the knowledge graph' },
  kg_triples: { class: 'record', text: 'The facts in the knowledge graph' },
  session_tombstones: { class: 'record', retention: 'forever, the row stops the return of a session that a person deleted', text: 'The deleted sessions' },
  raw_sessions: { class: 'record', retention: SESSION_LIFE, text: 'The archive of each session. The bytes are in object storage when a bucket is set' },
  wal_log: {
    class: 'record',
    retention: 'forever, a row goes when the workspace is deleted',
    reason: 'the rows are the audit trail that a customer reads, and each row must exist before the change it names',
    text: 'The changes that a person or an agent made in a workspace',
  },
  diary_entries: { class: 'record', text: 'The notes of the agents' },
  code_projects: { class: 'record', text: 'The code projects of a workspace' },
  code_findings: { class: 'record', text: 'The open findings in the code of a project' },
  code_hotspots: { class: 'record', text: 'The files of a project that change most' },
  code_actions: { class: 'record', text: 'The proposed actions for a project' },
  client_events: {
    class: 'event',
    retention: 'forever, the rows stay until the owner approves the removal of the table',
    text: 'The failures and the measurements that a CLI or an MCP server reports. ClickHouse has each row too',
  },
  device_state: { class: 'record', retention: 'forever, the table has one row for each device', text: 'The last report, the last heartbeat and the last failure of each device' },
  token_usage: { class: 'record', page: '/app?view=tokens', retention: 'forever, a device has one row for each day', reason: 'a report of a device replaces hours inside its row, and the row is the only copy after the tool deletes the transcript', text: 'The tokens that each session, account and model used in each hour of a day' },
  token_usage_sessions: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', reason: 'a session that moves or goes away changes the project in each day that holds its tokens', text: 'The days that hold the tokens of each session' },
  toolkit_items: { class: 'record', retention: 'forever, a row goes with its item', reason: 'the database writes a row in the transaction that writes its item, and the matrix must show that write', text: 'The name, the tool and the device of each skill, command and server' },
  item_chunks: { class: 'record', retention: 'forever, a row goes with the last chunk of its item', reason: 'the database writes a row in the transaction that writes the chunks, and the status page must show that write', text: 'The number of the search chunks of each item' },
  chunk_totals: { class: 'record', retention: 'forever, a worker folds the rows of a workspace into one for each source type, author and project', reason: 'the database writes a row in the transaction that writes the chunks, and the status page must show that write', text: 'The number of the items and the search chunks of a workspace' },
  item_totals: { class: 'record', retention: 'forever, a worker folds the rows of a workspace into one for each source type, author and project', reason: 'the database writes a row in the transaction that writes the items, and the status page must show that write', text: 'The number of the items of a workspace' },
  chunk_row_moves: { class: 'record', retention: 'forever, one row for each workspace', reason: 'the worker that moves the columns of the older chunks into their rows continues from this row', text: 'The last chunk of each workspace whose row the worker looked at' },
  chunk_totals_filled: { class: 'record', retention: 'forever, one row for each workspace', reason: 'the first start of the kept counts writes it one time, and a later start reads it', text: 'The workspaces whose stored chunks are in the kept counts' },
  toolkit_presence: { class: 'record', retention: 'forever, a row goes when the device no longer has the item', text: 'The devices that have a skill, a command or a server' },
  team_project_shares: { class: 'record', retention: 'forever, a row goes when the person stops the share', text: 'The projects that a member shares with a team' },
  team_tasks: { class: 'record', text: 'The cards of the task board' },
  team_task_comments: { class: 'record', retention: 'forever, a row goes when the workspace is deleted', text: 'The comments on the cards' },
  live_sessions: { class: 'record', text: 'The agent sessions that run now' },
  session_messages: { class: 'record', text: 'The messages between the agent sessions of one person, for 30 days' },
  feedback: { class: 'record', retention: 'forever, the message of a person is kept', text: 'The enquiries and the feedback' },
  schema_bootstrap: { class: 'record', retention: 'forever, the table has one row', text: 'The hash of the schema that this database has, and the last compare of the kept sums' },
};

/** The table that PgVectorStore makes. It needs the extension `vector`, which the database of the check does not have. */
export const VECTOR_TABLE_CLASSES: Record<string, TableClass> = {
  memory_vectors: { class: 'record', retention: 'forever, a row goes with the text it was made from', text: 'The vector of each part of the text, for the search by meaning' },
};
