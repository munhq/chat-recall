// Add up the counts that test/pg-skip-guard.ts wrote for each shard, and fail when no Postgres test ran.
//
//   node test/pg-summary.mjs <file>...
import { readFileSync } from 'node:fs';

const total = { files: 0, ran: 0, skipped: 0 };
for (const file of process.argv.slice(2)) {
  const counts = JSON.parse(readFileSync(file, 'utf8'));
  for (const key of Object.keys(total)) total[key] += counts[key];
}
console.log(`Postgres tests: ${total.ran} ran in ${total.files} files, ${total.skipped} skipped`);
if (!total.ran || total.skipped) process.exit(1);
