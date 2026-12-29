/**
 * The ClickHouse of a test run, on a machine that sets no TEST_CLICKHOUSE_URL. It has no password, listens on 127.0.0.1 only,
 * and keeps its data in a folder that ends with the run.
 *
 * CHAT_RECALL_TEST_CLICKHOUSE_TOOLS names a folder that test/clickhouse-tools.mjs made. Without it, the first run installs
 * the program into the npm cache of the machine.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore: a script with no types.
import { CLICKHOUSE_VERSION, installClickhouse } from './clickhouse-tools.mjs';
// @ts-ignore: a script with no types.
import { freePort } from './request-budget/free-port.mjs';
// @ts-ignore: a script with no types.
import { toolsFolder } from './tools-folder.mjs';

const START_MS = 60_000;

/**
 * ClickHouse corrects its own memory with the number of the cgroup. On a worker of the build that number holds each other
 * action too: it was 6.9 GiB, and ClickHouse refused every query. So `memory_worker_use_cgroup` is off.
 */
const config = (dir: string, port: number) => `<clickhouse>
  <logger><level>warning</level><console>1</console></logger>
  <listen_host>127.0.0.1</listen_host>
  <http_port>${port}</http_port>
  <path>${dir}/data/</path>
  <tmp_path>${dir}/tmp/</tmp_path>
  <user_files_path>${dir}/files/</user_files_path>
  <max_server_memory_usage>2000000000</max_server_memory_usage>
  <memory_worker_use_cgroup>0</memory_worker_use_cgroup>
  <mark_cache_size>16777216</mark_cache_size>
  <users><default><password></password><networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota></default></users>
  <profiles><default><max_threads>2</max_threads></default></profiles>
  <quotas><default></default></quotas>
</clickhouse>
`;

export interface EmbeddedClickhouse {
  /** Make a database and give its URL. */
  database: (name: string) => Promise<string>;
  stop: () => Promise<void>;
}

export async function embeddedClickhouse(): Promise<EmbeddedClickhouse> {
  const tools: string = await toolsFolder(process.env.CHAT_RECALL_TEST_CLICKHOUSE_TOOLS, 'clickhouse', CLICKHOUSE_VERSION, installClickhouse);
  const dir = mkdtempSync(join(tmpdir(), 'cr-test-ch-'));
  const port: number = await freePort();
  writeFileSync(join(dir, 'config.xml'), config(dir, port));
  const server = spawn(join(tools, 'clickhouse'), ['server', `--config-file=${join(dir, 'config.xml')}`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (d) => { output = (output + d).slice(-4000); });
  let failure = '';
  server.once('error', (error) => { failure = error.message; });
  const ended = new Promise<void>((done) => server.once('close', () => done()));
  const kill = () => { server.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); };
  process.once('exit', kill);
  const stop = async () => {
    process.off('exit', kill);
    server.kill('SIGKILL');
    if (!failure) await ended;
    rmSync(dir, { recursive: true, force: true });
  };

  const base = `http://127.0.0.1:${port}/`;
  for (const start = Date.now(); ; await new Promise((done) => setTimeout(done, 100))) {
    if (await fetch(`${base}ping`).then((r) => r.ok, () => false)) break;
    if (failure || server.exitCode !== null || Date.now() - start > START_MS) {
      await stop();
      throw new Error(`ClickHouse did not start: ${failure}\n${output}`);
    }
  }
  return {
    database: async (name) => {
      const res = await fetch(base, { method: 'POST', body: `CREATE DATABASE ${name}` });
      if (!res.ok) throw new Error(`ClickHouse answered ${res.status}: ${await res.text()}`);
      return `${base}?database=${name}`;
    },
    stop,
  };
}
