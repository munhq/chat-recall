/** Which test files use PostgreSQL and ClickHouse, and whether this machine has them. */
import { readFileSync } from 'node:fs';

/** The programs that test/postgres-tools.mjs and test/clickhouse-tools.mjs install are for this platform only. */
export const canEmbedPostgres = process.platform === 'linux' && process.arch === 'x64';

/** The database that the environment names, for example the service container of a CI job. */
export const givenDatabaseUrl = (): string => process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL || '';

/** A file uses PostgreSQL when its name says so, or when it reads the URL of the test database. */
export function usesPostgres(file: string): boolean {
  return /\.pg\.test\.ts$/.test(file)
    || /\bpgTestUrl\(|\bprocess\.env\.(CHAT_RECALL_)?DATABASE_URL\b/.test(readFileSync(file, 'utf8'));
}

/** A file uses ClickHouse when it reads TEST_CLICKHOUSE_URL. */
export function usesClickhouse(file: string): boolean {
  return /\bprocess\.env\.TEST_CLICKHOUSE_URL\b/.test(readFileSync(file, 'utf8'));
}
