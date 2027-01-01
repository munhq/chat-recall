// The PostgreSQL of the tests: the public package @embedded-postgres/linux-x64 (test/request-budget/tools) with pgvector.
//
//   node test/postgres-tools.mjs <folder>
//
// It writes <folder>/node_modules/@embedded-postgres/linux-x64/native. The npm package has btree_gin and pg_trgm and no
// pgvector, so pgvector comes from conda-forge: a public file, with its hash below, that needs libc only.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { zstdDecompressSync } from 'node:zlib';
import { download } from './tools-folder.mjs';

const run = promisify(execFile);
const MANIFESTS = fileURLToPath(new URL('./request-budget/tools/', import.meta.url));
const FILES = ['package.json', 'package-lock.json'];

/** A build for PostgreSQL 18, the version of the npm package. */
const PGVECTOR = {
  url: 'https://conda.anaconda.org/conda-forge/linux-64/pgvector-0.8.6-h1b92c21_0.conda',
  sha256: 'c822d543da828d00f48fd67973a8661edcc67342ea7bda8aa51d7d05ee6f4395',
};

/** The key of the result: this script and the manifests. */
export function toolsKey() {
  const hash = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url)));
  for (const file of FILES) hash.update(readFileSync(join(MANIFESTS, file)));
  return hash.digest('hex').slice(0, 16);
}

/** One file of a zip that stores its files with no compression, as the format .conda does. */
function storedFile(zip, wanted) {
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const size = zip.readUInt32LE(at + 18);
    const nameEnd = at + 30 + zip.readUInt16LE(at + 26);
    const start = nameEnd + zip.readUInt16LE(at + 28);
    if (wanted.test(zip.toString('utf8', at + 30, nameEnd))) return zip.subarray(start, start + size);
    at = start + size;
  }
  throw new Error(`the package of pgvector has no file ${wanted}`);
}

export async function installPostgresTools(folder) {
  mkdirSync(folder, { recursive: true });
  for (const file of FILES) copyFileSync(join(MANIFESTS, file), join(folder, file));
  const [conda] = await Promise.all([
    download(PGVECTOR),
    run('npm', ['ci', '--prefix', folder, '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error']),
  ]);
  rmSync(join(folder, 'node_modules/typescript'), { recursive: true, force: true });
  const pkg = join(folder, 'node_modules/@embedded-postgres/linux-x64');
  // A package holds no links, so this script of the PostgreSQL package makes the links of its libraries.
  await run(process.execPath, [join(pkg, 'scripts/hydrate-symlinks.js')]);

  const vector = join(folder, 'pgvector');
  mkdirSync(vector);
  writeFileSync(join(vector, 'pkg.tar'), zstdDecompressSync(storedFile(conda, /^pkg-.*\.tar\.zst$/)));
  await run('tar', ['-xf', join(vector, 'pkg.tar'), '-C', vector, 'lib', 'share']);
  copyFileSync(join(vector, 'lib/vector.so'), join(pkg, 'native/lib/postgresql/vector.so'));
  cpSync(join(vector, 'share/extension'), join(pkg, 'native/share/postgresql/extension'), { recursive: true });
  rmSync(vector, { recursive: true, force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error(`usage: node test/postgres-tools.mjs <folder>, for example ${join(tmpdir(), 'postgres-tools')}`);
  await installPostgresTools(process.argv[2]);
}
