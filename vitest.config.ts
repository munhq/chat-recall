import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Tests run against engine SOURCE (not built dist) via these aliases, so the
// store parity suite etc. work without a prior build. The regex handles deep
// subpath imports (@chat-recall/engine/core/store/index.js); the exact match
// handles the barrel.
const engineSrc = fileURLToPath(new URL('./packages/engine/src/', import.meta.url));

// The Postgres-backed tests share one `public` schema when DATABASE_URL names a
// database; run in parallel they race on table creation / role grants, so only
// there do we serialize files. With no DATABASE_URL, each of these files gets a
// database of its own (test/pg-global-setup.ts), and the files run in parallel.
const pgMode = !!(process.env.DATABASE_URL || process.env.CHAT_RECALL_DATABASE_URL);

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@chat-recall\/engine\/(.*)\.js$/, replacement: engineSrc + '$1.ts' },
      { find: '@chat-recall/engine', replacement: engineSrc + 'index.ts' },
    ],
  },
  test: {
    // The second glob picks up the web client's own pure modules (services/*),
    // which the first misses — its sources live at packages/server/client/src.
    // Component files stay untested here; this is for the logic underneath them.
    include: ['packages/*/src/**/*.test.ts', 'packages/*/client/src/**/*.test.ts', 'test/*.test.ts'],
    // The e2e suites against the twins of @munhq/twins run in their own check, `e2e` (vitest.e2e.config.ts).
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
    // Postgres runs connect as a role that RLS applies to; see the file.
    globalSetup: ['./test/pg-global-setup.ts'],
    setupFiles: ['./vitest.setup.ts'],
    // The guard fails a run in which a Postgres test skipped.
    reporters: ['default', ...(process.env.GITHUB_ACTIONS ? ['github-actions'] : []), './test/pg-skip-guard.ts'],
    environment: 'node',
    isolate: true,
    pool: 'forks',
    // Serialize files only when the shared Postgres is in play (see above).
    fileParallelism: !pgMode,
    // The timeout catches a hang. The Windows runner is up to 7x slower from
    // one run to the next: POST /api/sync ingest took 8.7s in one green run and
    // over 15s in the next, and a 2.4s sync-intents test also crossed 15s, with
    // no code change between them (2026-10-02). The same timeouts failed CI on
    // 2026-09-24 and 2026-09-28.
    // The tests that start the CLI as a process take 2.6 s to 13.5 s on a macOS runner (the same test
    // timed out at 15 s in 5 of the last 8 runs of the fresh-install gate), so macOS has the limit of Windows.
    testTimeout: process.platform === 'linux' ? 15000 : 60000,
    // HOOKS GOT LESS TIME THAN THE TESTS THEY SET UP. `hookTimeout` was never
    // set, so it stayed at vitest's 10s default while tests had 15s — and these
    // hooks do real work: mkdtemp, create a SQLite database, open a driver, then
    // close and unlink it all. On Windows that is slower again (a newly created
    // .db is scanned before it can be reopened, and an unlink retries while the
    // OS releases the handle — see test-support/tmp-dir.ts), and one store.test
    // hook crossed the line: `Error: Hook timed out in 10000ms`, on Windows
    // only. Setup must not be given a smaller budget than the assertion.
    hookTimeout: process.platform === 'win32' ? 60000 : 30000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        '**/*.d.ts',
        '**/dist/**',
        'packages/engine/src/index.ts',
        'packages/cli/src/cli.ts',
        'packages/cli/src/mcp.ts',
        'packages/server/src/server.ts',
      ],
    },
  },
});
