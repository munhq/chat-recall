// The programs that the tests start: a download with a known hash, and one folder for each version in the npm cache.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TRIES = 3;

/** The bytes of a public file. It fails when the hash is another one. */
export async function download({ url, sha256, timeoutMs = 20_000 }) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      const got = createHash('sha256').update(body).digest('hex');
      if (got !== sha256) throw new Error(`the sha256 is ${got}, and ${sha256} was expected`);
      return body;
    } catch (error) {
      if (attempt === TRIES) throw new Error(`no file from ${url}: ${error.message}`);
      await new Promise((done) => setTimeout(done, attempt * 1000));
    }
  }
}

/**
 * The folder of a program. `given` is a folder that the build made; without it, the first run calls `install` and the next
 * runs read its result. The install goes to a folder of its own and is renamed, so another run never reads a part of it.
 */
export async function toolsFolder(given, name, key, install) {
  if (given) return given;
  const store = join(process.env.npm_config_cache || join(homedir(), '.npm'), `chat-recall-test-${name}`);
  const folder = join(store, key);
  if (existsSync(folder)) return folder;
  mkdirSync(store, { recursive: true });
  const part = mkdtempSync(join(store, 'part-'));
  try {
    await install(part);
    try { renameSync(part, folder); } catch (error) { if (!existsSync(folder)) throw error; }
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
  return folder;
}
