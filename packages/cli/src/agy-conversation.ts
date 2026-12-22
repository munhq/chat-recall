/**
 * What Antigravity records about a conversation. `agy` keeps one row for each
 * conversation in `conversation_summaries.db`, and the row of a subagent names
 * its parent. The hook payload names no parent, so the waiter reads it here.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDataDir } from '@chat-recall/engine/core/data-dir.js';
import { openSqliteReadonly } from '@chat-recall/engine/core/sqlite-reader.js';

/**
 * The agy home, in the order of `agyHomeDir()` in the engine. This module is part of the message hook bundle, which
 * starts on every turn. `tool-paths.js` loads the settings module and pino, so the one setting is read here.
 */
function agyHome(): string {
  if (process.env.CHAT_RECALL_AGY_HOME) return process.env.CHAT_RECALL_AGY_HOME;
  try {
    const file = join(getDataDir(), 'settings', 'settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf-8')) as { sources?: { agyHome?: unknown } };
    if (typeof settings.sources?.agyHome === 'string' && settings.sources.agyHome) return settings.sources.agyHome;
  } catch { /* no settings file */ }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

/**
 * True for a subagent, false for a conversation of the user, and undefined
 * when `agy` has written no row yet or the database cannot be read.
 */
export function isAgySubagent(sessionId: string): boolean | undefined {
  const db = openSqliteReadonly(join(agyHome(), 'conversation_summaries.db'));
  if (!db) return undefined;
  try {
    const rawId = sessionId.startsWith('agy_') ? sessionId.slice(4) : sessionId;
    const row = db.prepare('SELECT parent_conversation_id AS parent FROM conversation_summaries WHERE conversation_id = ?')
      .get(rawId) as { parent: string | null } | undefined;
    return row ? Boolean(row.parent) : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}
