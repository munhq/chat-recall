// The ClickHouse of the tests: the public build of the version that .github/workflows/ci.yml runs.
//
//   node test/clickhouse-tools.mjs <folder>
//
// It writes <folder>/clickhouse, a program of 800 MB that needs no other file.
import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { download } from './tools-folder.mjs';

export const CLICKHOUSE_VERSION = '26.8.27.9';
const NAME = `clickhouse-common-static-${CLICKHOUSE_VERSION}`;
const PROGRAM = `${NAME}/usr/bin/clickhouse`;

export async function installClickhouse(folder) {
  mkdirSync(folder, { recursive: true });
  const archive = join(folder, 'clickhouse.tgz');
  writeFileSync(archive, await download({
    url: `https://packages.clickhouse.com/tgz/lts/${NAME}-amd64.tgz`,
    sha256: '9d059237d9f9487cc38f65d51592aab6e495025da9722b6ed65673997d6fa26e',
    timeoutMs: 120_000,
  }));
  await promisify(execFile)('tar', ['-xzf', archive, '-C', folder, PROGRAM]);
  renameSync(join(folder, PROGRAM), join(folder, 'clickhouse'));
  for (const rest of [archive, join(folder, NAME)]) rmSync(rest, { recursive: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('usage: node test/clickhouse-tools.mjs <folder>');
  await installClickhouse(process.argv[2]);
}
