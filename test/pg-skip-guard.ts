/**
 * A reporter that counts the tests of the files that use PostgreSQL, and fails the run when one of them skipped.
 *
 * Each of these files skips its tests when it has no database, and a run of skipped tests exits 0. The checks of a landing
 * passed that way with no Postgres test run. An install with the server always has a database (test/memory-postgres.ts), so
 * a skip there is a fault. An install with no database and no DATABASE_URL may skip, and so may a run with a name filter (`-t`).
 *
 * CHAT_RECALL_PG_SUMMARY names a file for the counts, which the check `root` adds up (test/pg-summary.mjs).
 */
import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Reporter, TestModule, Vitest } from 'vitest/node';
import { canOpenPostgres } from './memory-postgres.js';
import { givenDatabaseUrl, usesPostgres } from './postgres-files.js';

export default class PgSkipGuard implements Reporter {
  private vitest?: Vitest;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    let files = 0;
    let ran = 0;
    const skipped: string[] = [];
    for (const module of modules) {
      if (!usesPostgres(module.moduleId)) continue;
      files++;
      for (const test of module.children.allTests()) {
        if (test.result().state === 'skipped') skipped.push(`${relative(process.cwd(), module.moduleId)} > ${test.fullName}`);
        else ran++;
      }
    }
    if (process.env.CHAT_RECALL_PG_SUMMARY) {
      writeFileSync(process.env.CHAT_RECALL_PG_SUMMARY, JSON.stringify({ files, ran, skipped: skipped.length }) + '\n');
    }
    if (!files) return;
    console.log(`Postgres tests: ${ran} ran in ${files} files, ${skipped.length} skipped`);
    const required = canOpenPostgres || !!givenDatabaseUrl();
    if (!skipped.length || !required || this.vitest?.config.testNamePattern) return;
    console.error(`A Postgres test must run, and these skipped:\n${skipped.map((name) => `  ${name}`).join('\n')}`);
    process.exitCode = 1;
  }
}
