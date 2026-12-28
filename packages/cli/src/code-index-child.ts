/**
 * One code index in a process of its own. The daemon starts it (code-index-process.ts).
 *
 *   node code-index-child.js <workspace> <codeindex binary> <result file>
 *
 * It writes the result as JSON to the result file and exits 0. On a failure it writes
 * the reason to stderr and exits 1. Its stdin is open for as long as the daemon runs,
 * so the end of stdin means that nobody waits for the result.
 */
import { writeFileSync } from 'node:fs';
import { collectCode } from '@chat-recall/engine/core/code/collector.js';
import { REASON_PREFIX } from './code-index-process.js';

const [workspace, binPath, resultFile] = process.argv.slice(2);

process.stdin.on('error', () => process.exit(1));
process.stdin.on('end', () => process.exit(1));
process.stdin.resume();

try {
  const result = await collectCode({ workspace, binPath });
  writeFileSync(resultFile, JSON.stringify(result), { mode: 0o600 });
  process.exit(0);
} catch (e) {
  const reason = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ');
  process.stderr.write(`${REASON_PREFIX}${reason}\n`, () => process.exit(1));
}
