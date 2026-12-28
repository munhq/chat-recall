// No production file reads a whole archive with `gunzipSync` or `arrayBuffer`.
//
//   node scripts/check-whole-archive-reads.mjs
//
// An archive holds the transcript of one chat, and it can be larger than the heap of the process. The code reads it as a
// stream (packages/engine/src/transcript/raw-stream.ts). This check reads each source file of the packages and fails on:
//
//   1. a call that gives all the bytes of a compressed text or of an answer at one time (`WHOLE`), in a file that is not
//      in `OTHER_DATA`. Each file of that list names the data that it reads, and none of them is an archive.
//   2. a call that gives an archive as one buffer (`BUFFERED`), in a file that is not in `SMALL_ARCHIVES`. Each file of
//      that list compares the size with a limit first.
//   3. an entry of a list that no file needs.
//
// Exit 0: no file reads a whole archive. Exit 1: a file does, or a list has an old entry.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WHOLE = /\b(?:gunzipSync|unzipSync|inflateSync|inflateRawSync|brotliDecompressSync|zstdDecompressSync)\b|\.(?:arrayBuffer|blob)\s*\(/g;
const BUFFERED = /\.(?:getRawSession|rawSessions)\s*\(/g;

const OTHER_DATA = {
  'packages/cli/src/auto-update.ts': 'the package of a new version',
  'packages/cli/src/conformant-server.ts': 'the body of a request to the test server that a person starts',
  'packages/engine/src/core/cached-timeline.ts': 'a row of compute_cache, which has a size limit',
  'packages/engine/src/core/detector-install.ts': 'the program of a secret detector',
  'packages/engine/src/core/metadata-cache.ts': 'a row of compute_cache, which has a size limit',
  'packages/engine/src/core/store/caches.ts': 'a row of compute_cache, which has a size limit',
  'packages/engine/src/core/store/object-store.ts': 'one stored body of a view',
  'packages/engine/src/core/vault-client.ts': 'one encrypted file of the vault',
  'packages/server/src/routes/analytics.ts': 'a row of compute_cache, which has a size limit',
  'packages/server/src/routes/code.ts': 'a row of compute_cache, which has a size limit',
  'packages/server/src/routes/mcp.ts': 'the answer of the MCP endpoint',
};
const SMALL_ARCHIVES = {
  'packages/engine/src/core/store/sqlite.ts': 'the driver itself: SQLite gives a row as one buffer',
  'packages/server/src/services/self-heal.ts': 'archives up to HEAL_STREAM_MIN_BYTES, and up to RAW_PARSE_MAX_BYTES for a tool with no line reader',
};

/** The source files of production: no tests, no build output, and no scripts of the build. */
function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', 'scripts', 'test', 'tests', 'test-support', '__tests__'].includes(entry.name) && !entry.name.startsWith('.')) yield* sources(path);
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(entry.name)) yield path;
  }
}

/** The code with each comment replaced by spaces, so a line keeps its number. */
const withoutComments = (code) => code.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, (c) => c.replace(/[^\n]/g, ' '));

const faults = [];
const used = new Set();
let files = 0;
for (const path of sources(join(ROOT, 'packages'))) {
  files++;
  const name = relative(ROOT, path);
  const code = withoutComments(readFileSync(path, 'utf8'));
  for (const [pattern, allowed, what] of [[WHOLE, OTHER_DATA, 'reads all the bytes at one time'], [BUFFERED, SMALL_ARCHIVES, 'reads an archive as one buffer']]) {
    for (const match of code.matchAll(pattern)) {
      if (allowed[name]) { used.add(`${what} ${name}`); continue; }
      faults.push(`${name}:${code.slice(0, match.index).split('\n').length}: \`${match[0].trim()}\` ${what}`);
    }
  }
}
for (const [allowed, what] of [[OTHER_DATA, 'reads all the bytes at one time'], [SMALL_ARCHIVES, 'reads an archive as one buffer']]) {
  for (const name of Object.keys(allowed)) if (!used.has(`${what} ${name}`)) faults.push(`${name}: the list names this file, and the file has no such call. Remove the entry`);
}
if (files === 0) faults.push('no source file was found');

for (const fault of faults) console.error(`whole-archive-reads: ${fault}`);
console.log(faults.length ? `whole-archive-reads: ${faults.length} failed` : `whole-archive-reads: ${files} files, and none reads a whole archive`);
process.exit(faults.length ? 1 : 0);
