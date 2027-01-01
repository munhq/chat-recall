# The tests of chat-recall as Buck2 targets (munhq/desk#244): each shard of vitest is an action on declared inputs, so
# NativeLink serves the result of a shard whose inputs did not change, and the shards run in parallel on the workers. The
# rules are the workflow buck-node, mounted by `checkouts` of .desk/config.json. The check is //:check.
load("@desk_node//:defs.bzl", "action", "node_action", "node_modules", "vitest_groups")

WORKSPACES = ["packages/engine", "packages/cli", "packages/server"]

# The manifests of the install, with the version of each package set to 0.0.0. A release changes the version in
# packages/cli/package.json and nothing that npm ci reads, so the install actions below take their key from these copies and
# a release leaves the installed packages in the cache (issue #35).
MANIFESTS = ["package.json"] + [w + "/package.json" for w in WORKSPACES]
action(
    name = "manifests",
    srcs = MANIFESTS,
    out = "manifests",
    directory = True,
    priority = 6,
    cmd = "O=`realpath -m $OUT` && mkdir -p $O && cd $SRCDIR && for f in " + " ".join(MANIFESTS) + "; do mkdir -p $O/`dirname $f` && sed -E '0,/\"version\": *\"[^\"]*\"/s//\"version\": \"0.0.0\"/' $f > $O/$f; done",
)

# The install of the three workspaces from the lock file only (node_modules), and the install without the dev dependencies
# that the server runs with (prod_modules). Each runs as the macro node_modules of the workflow runs it, on the normalized
# manifests. desk puts the private @munhq packages into the npm cache of the machine of the
# build, so the install runs on that machine and needs no token.
INSTALLS = {
    "node_modules": "npm ci --no-audit --no-fund --loglevel=error",
    "prod_modules": "npm ci --no-audit --no-fund --loglevel=error && npm prune --omit=dev --no-audit --no-fund --loglevel=error",
}

[
    action(
        name = name,
        srcs = ["package-lock.json", ".npmrc"],
        deps = {"manifests": ":manifests"},
        out = "install",
        directory = True,
        priority = 5,
        env = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")},
        local_only = True,
        cmd = "O=`realpath -m $OUT` && M=`realpath $DEP_manifests` && B=`mktemp -d -p ${DESK_ACTION_TMP:-/tmp}` && trap 'rm -rf \"$B\"' EXIT && (cd $SRCDIR && cp -L --parents package-lock.json .npmrc $B/) && (cd $M && cp -R --parents " + " ".join(MANIFESTS) + " $B/) && cd $B && " + install + " && mkdir -p $O && mv node_modules $O/ && for w in " + " ".join(WORKSPACES) + "; do if [ -d $w/node_modules ]; then mkdir -p $O/$w && mv $w/node_modules $O/$w/; fi; done",
    )
    for name, install in INSTALLS.items()
]

# The packages of the engine and the server, for the check `data-policy` (scripts/data-policy-packages.sh), as one archive. The
# check runs outside an action, because it reads the state of the issues of its exceptions from desk, so it unpacks this file.
# Next.js is about 300 MB, and the code that makes the tables does not load it.
action(
    name = "data_policy_modules",
    srcs = ["package-lock.json", ".npmrc"],
    deps = {"manifests": ":manifests"},
    out = "data_policy_modules.tar.gz",
    priority = 5,
    env = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")},
    local_only = True,
    cmd = "O=`realpath -m $OUT` && M=`realpath $DEP_manifests` && B=`mktemp -d -p ${DESK_ACTION_TMP:-/tmp}` && trap 'rm -rf \"$B\"' EXIT && (cd $SRCDIR && cp -L --parents package-lock.json .npmrc $B/) && (cd $M && cp -R --parents " + " ".join(MANIFESTS) + " $B/) && cd $B && npm ci --no-audit --no-fund --loglevel=error --ignore-scripts --include-workspace-root -w packages/engine -w packages/server && rm -rf node_modules/next node_modules/@next && tar -cf - `ls -d node_modules packages/*/node_modules 2>/dev/null` | gzip -1 > $O",
)

SOURCES = glob(["**", "**/.*", "**/.*/**"], exclude = ["**/.git/**", "**/.desk-work/**", ".desk/**", "node_modules/**", "packages/node_modules/**", "packages/*/node_modules/**", "packages/server/client/node_modules/**", "buck-out/**", ".buckconfig*", "BUCK", "coverage/**"])

# The files of the packages and of the root, for the tests and the checks below.
# The tsconfig and the package.json of every package: the root tsconfig references them all, and vitest reads them.
ROOT_FILES = glob(["*.json", "*.ts", "*.md", ".npmrc", "packages/*/tsconfig*.json", "packages/*/package.json", "packages/server/client/tsconfig*.json"], exclude = ["package-lock.json"]) + ["package-lock.json"]
SHARED_DIR_NAMES = ["test", "plugin", "skills", "hooks", "scripts", ".claude-plugin", ".cursor-plugin", "chatgpt-plugin", "docs", "docker"]
SHARED_DIRS = glob([d + "/**" for d in SHARED_DIR_NAMES] + [d + "/**/.*" for d in SHARED_DIR_NAMES] + [d + "/.*/**" for d in SHARED_DIR_NAMES] + [d + "/.*" for d in SHARED_DIR_NAMES])
PACKAGE_EXCLUDE = ["**/node_modules/**", "**/dist/**", "**/*.tsbuildinfo"]
NON_TEST_EXCLUDE = ["**/*.test.ts"]

ENGINE_FILES = glob(["packages/engine/**", "packages/engine/.*", "packages/engine/**/.*"], exclude = PACKAGE_EXCLUDE)
CLI_FILES = glob(["packages/cli/**", "packages/cli/.*", "packages/cli/**/.*"], exclude = PACKAGE_EXCLUDE)
SERVER_FILES = glob(["packages/server/**", "packages/server/.*", "packages/server/**/.*"], exclude = PACKAGE_EXCLUDE)

# Non-test sources per package so editing one test file only invalidates that file's target, not the whole package.
ENGINE_SRC = glob(["packages/engine/**", "packages/engine/.*", "packages/engine/**/.*"], exclude = PACKAGE_EXCLUDE + NON_TEST_EXCLUDE)
CLI_SRC = glob(["packages/cli/**", "packages/cli/.*", "packages/cli/**/.*"], exclude = PACKAGE_EXCLUDE + NON_TEST_EXCLUDE)
SERVER_SRC = glob(["packages/server/**", "packages/server/.*", "packages/server/**/.*"], exclude = PACKAGE_EXCLUDE + NON_TEST_EXCLUDE)
SERVER_SRC_ONLY = glob(["packages/server/src/**", "packages/server/package.json"], exclude = PACKAGE_EXCLUDE + NON_TEST_EXCLUDE)

# The PostgreSQL of the tests with pgvector (issue #90). The Postgres test targets share this one install, and the cache keeps it.
action(
    name = "postgres_tools",
    srcs = ["test/postgres-tools.mjs", "test/tools-folder.mjs", "test/request-budget/tools/package.json", "test/request-budget/tools/package-lock.json"],
    out = "postgres_tools",
    directory = True,
    priority = 5,
    env = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")},
    cmd = "O=`realpath -m $OUT` && B=`mktemp -d -p ${DESK_ACTION_TMP:-/tmp}` && trap 'rm -rf \"$B\"' EXIT && cp -RL $SRCDIR/. $B/ && node $B/test/postgres-tools.mjs $O",
)

# ClickHouse, for the one test file that needs it. The program has 800 MB, so that file has an action of its own, and the
# workers of the other tests do not fetch it.
CLICKHOUSE_TEST = "packages/server/src/services/client-events-copy.pg.test.ts"
action(
    name = "clickhouse_tools",
    srcs = ["test/clickhouse-tools.mjs", "test/tools-folder.mjs"],
    out = "clickhouse_tools",
    directory = True,
    priority = 5,
    env = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")},
    cmd = "O=`realpath -m $OUT` && B=`mktemp -d -p ${DESK_ACTION_TMP:-/tmp}` && trap 'rm -rf \"$B\"' EXIT && cp -RL $SRCDIR/. $B/ && node $B/test/clickhouse-tools.mjs $O",
)

# Test files that do not end in `.pg.test.ts` but still match usesPostgres() in test/postgres-files.ts.
PG_TESTS_EXTRA = [
    "packages/engine/src/core/store/attribution.test.ts",
    "packages/engine/src/core/store/author-write-guard.test.ts",
    "packages/engine/src/core/store/chunk-cursor-parity.test.ts",
    "packages/engine/src/core/store/chunk-upsert.test.ts",
    "packages/engine/src/core/store/code-finding-remap.test.ts",
    "packages/engine/src/core/store/code-shared-writes.test.ts",
    "packages/engine/src/core/store/code-store.test.ts",
    "packages/engine/src/core/store/compute-batch.test.ts",
    "packages/engine/src/core/store/decision-visibility.test.ts",
    "packages/engine/src/core/store/ingest-batch-statements.test.ts",
    "packages/engine/src/core/store/ingest-transaction.test.ts",
    "packages/engine/src/core/store/isolation.test.ts",
    "packages/engine/src/core/store/kg-batch-import.test.ts",
    "packages/engine/src/core/store/kg-live-key.test.ts",
    "packages/engine/src/core/store/pg-pool.test.ts",
    "packages/engine/src/core/store/raw-archive-object.test.ts",
    "packages/engine/src/core/store/rls-child-writes.test.ts",
    "packages/engine/src/core/store/sharing-visibility.test.ts",
    "packages/engine/src/core/store/store.test.ts",
    "packages/engine/src/core/store/sync-usage.test.ts",
    "packages/engine/src/core/store/tombstone-batch-statements.test.ts",
    "packages/engine/src/core/store/toolkit-presence-seed.test.ts",
]

# vitest of the three packages: one step for each group of 8 test files. A group gets the files that its tests import or name,
# so a change runs the groups that use the changed file (munhq/desk#443). A test that starts the CLI, or that reads a built
# file or the repository, runs in `<name>-whole-<n>` after the build of the CLI.
# - The groups of `test-unit` do not fetch :postgres_tools and start no PostgreSQL.
# - The result of a group of `test-pg` is the number of its Postgres tests, and //:postgres_tests adds them up
#   (scripts/check-root.sh).
PG_TESTS = glob(["packages/*/src/**/*.pg.test.ts", "packages/*/client/src/**/*.pg.test.ts"], exclude = [CLICKHOUSE_TEST]) + PG_TESTS_EXTRA
UNIT_TESTS = glob(["packages/*/src/**/*.test.ts", "packages/*/client/src/**/*.test.ts"], exclude = ["**/*.e2e.test.ts", "**/*.pg.test.ts"] + PG_TESTS_EXTRA) + ["test/pg-skip-guard.test.ts"]
TEST_SRCS = ROOT_FILES + SHARED_DIRS + SERVER_FILES + ENGINE_FILES + CLI_FILES
TEST_SHARED = glob(["*.json", "packages/*/tsconfig*.json", "packages/*/package.json", "packages/server/client/tsconfig*.json", "test/**"])
TEST_ALWAYS = ["vitest.config.ts", "vitest.setup.ts", "test/pg-global-setup.ts", "test/pg-skip-guard.ts"]
TEST_ALIAS = {"@chat-recall/engine": "packages/engine/src"}

UNIT_STEPS = vitest_groups(
    name = "test-unit",
    tests = UNIT_TESTS,
    srcs = TEST_SRCS,
    shared = TEST_SHARED,
    always = TEST_ALWAYS,
    alias = TEST_ALIAS,
    # These make the path of a file from parts: the hooks and the skills of the CLI, and the pages of the account.
    whole = [
        "packages/cli/src/install-hooks.test.ts",
        "packages/cli/src/install-skills.test.ts",
        "packages/server/src/auth/account-copy.test.ts",
    ],
    whole_before = "npm run build:public && ",
    whole_shards = 2,
)

PG_SUMMARY = "$B/postgres-tests.json"
PG_STEPS = vitest_groups(
    name = "test-pg",
    tests = PG_TESTS,
    srcs = TEST_SRCS,
    shared = TEST_SHARED,
    always = TEST_ALWAYS,
    alias = TEST_ALIAS,
    vars = "CHAT_RECALL_TEST_POSTGRES_TOOLS=$D_postgres CHAT_RECALL_PG_SUMMARY=" + PG_SUMMARY + " ",
    deps = {"postgres": ":postgres_tools"},
    result = "if [ ! -f " + PG_SUMMARY + " ]; then echo '{\"files\":0,\"ran\":0,\"skipped\":0}' > " + PG_SUMMARY + "; fi && cp " + PG_SUMMARY + " $O",
    whole_before = "npm run build:public && ",
)

node_action(
    name = "test-clickhouse",
    srcs = ROOT_FILES + SHARED_DIRS + SERVER_SRC + ENGINE_SRC + CLI_SRC + [CLICKHOUSE_TEST],
    deps = {"postgres": ":postgres_tools", "clickhouse": ":clickhouse_tools"},
    priority = 3,
    cmd = "CHAT_RECALL_TEST_POSTGRES_TOOLS=$D_postgres CHAT_RECALL_TEST_CLICKHOUSE_TOOLS=$D_clickhouse CHAT_RECALL_PG_SUMMARY=$B/postgres-tests.json npx vitest run " + CLICKHOUSE_TEST + " --maxWorkers=1 --testTimeout=60000",
    result = "cp $B/postgres-tests.json $O",
)

PG_TEST_TARGETS = [step.removeprefix(":") for step in PG_STEPS] + ["test-clickhouse"]
ALL_TEST_TARGETS = [step.removeprefix(":") for step in UNIT_STEPS] + PG_TEST_TARGETS

action(
    name = "postgres_tests",
    srcs = ["test/pg-summary.mjs"],
    deps = {s.replace("-", "_"): ":" + s for s in PG_TEST_TARGETS},
    out = "postgres_tests.txt",
    # It reads one small file for each Postgres test target. On the workers it waited 5 minutes in the queue (run 77860).
    local_only = True,
    cmd = "node $SRCDIR/test/pg-summary.mjs " + " ".join(["$DEP_" + s.replace("-", "_") for s in PG_TEST_TARGETS]) + " > $OUT",
)
CHECKS = [":" + s for s in ALL_TEST_TARGETS] + [":postgres_tests"]

# The headless e2e suites against the twins of @munhq/twins (munhq/desk#264): the check `e2e`, which the images need.
node_action(
    name = "e2e",
    srcs = ROOT_FILES + SHARED_DIRS + SERVER_FILES + ENGINE_FILES + CLI_FILES,
    cmd = "npx vitest run --config vitest.e2e.config.ts --maxWorkers=2 --testTimeout=60000",
    node_modules_target = ":node_modules",
    priority = 3,
)

# The memory test of the ingest (scripts/ingest-memory-test.mjs): the check `ingest-memory`. The script removes the types of
# the engine, the server and the CLI with esbuild, so the test waits for no other target; the checks `root` and the images
# check the types. The check prints the peaks from the result, so a result of the cache shows them too.
node_action(
    name = "ingest_memory",
    srcs = ENGINE_SRC + SERVER_SRC_ONLY + CLI_SRC + ["package.json", "scripts/ingest-memory-test.mjs"] + glob(["test/request-budget/*.mjs"]),
    deps = {"postgres": ":postgres_tools"},
    priority = 4,
    cmd = "node scripts/ingest-memory-test.mjs --heap 128 --sizes 20 --tools $D_postgres > $B/ingest-memory.txt 2>&1 || { cat $B/ingest-memory.txt >&2; exit 1; }",
    result = "cp $B/ingest-memory.txt $O",
)

# node --check of every script of the packages, as the checks `packages/<name>:syntax` ran.
node_action(
    name = "syntax",
    srcs = SOURCES,
    cmd = "find packages -name node_modules -prune -o \\( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \\) -print0 | xargs -0 -r -n1 node --check",
)
CHECKS.append(":syntax")


# ── The self-host image (docker/Dockerfile.server, stage `runtime`) ───────────────────────────────────────────────────────────
# Each stage of the Dockerfile is a cached target. The root of the image layer is //:selfhost-image: /app with the production
# packages, the built engine, server and client, the migrations and the CLI package. The build stamp is written by the image
# script, because it changes with every landing.
TSCONFIGS = ["tsconfig.base.json", "tsconfig.json"]
ENGINE = glob(["packages/engine/**", "packages/engine/.*", "packages/engine/**/.*"], exclude = ["**/*.tsbuildinfo", "packages/engine/node_modules/**", "packages/engine/dist/**"])
SERVER = glob(["packages/server/**", "packages/server/.*", "packages/server/**/.*"], exclude = ["**/*.tsbuildinfo", "packages/server/node_modules/**", "packages/server/dist/**", "packages/server/client/**"])
CLI = glob(["packages/cli/**", "packages/cli/.*", "packages/cli/**/.*"], exclude = ["**/*.tsbuildinfo", "packages/cli/node_modules/**", "packages/cli/dist/**"])
CLIENT = glob(["packages/server/client/**", "packages/server/client/.*", "packages/server/client/**/.*"], exclude = ["**/*.tsbuildinfo", "packages/server/client/node_modules/**", "packages/server/client/dist/**"])

# The packages of the web client, which has an install of its own.
node_modules(
    name = "client_modules",
    srcs = ["packages/server/client/package.json", "packages/server/client/package-lock.json", "packages/server/client/.npmrc"],
    root = "packages/server/client",
    private_packages = True,
    toolchain = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")},
)

# The shared engine, compiled: the client imports its secret classifier, and the server and the CLI run on it.
node_action(
    name = "engine_dist",
    srcs = ENGINE + TSCONFIGS + ["package.json"],
    cmd = "npx tsc -b packages/engine",
    directory = True,
    result = "mkdir -p $O && cp -R packages/engine/dist/. $O/",
    priority = 4,
)

# The engine modules that the web client imports (the secret classifier, the resume command, the plan facts and the summary
# sections), compiled alone. They
# import nothing, so a change elsewhere in the engine leaves this output, both clients and the design audit in the cache.
CLIENT_ENGINE = ["packages/engine/src/core/secret-classify.ts", "packages/engine/src/core/resume-command.ts", "packages/engine/src/core/free-plan.ts", "packages/engine/src/mcp/resume-digest.ts"]
node_action(
    name = "client_engine",
    srcs = CLIENT_ENGINE + ["tsconfig.base.json", "package.json"],
    cmd = "npx tsc --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --declaration --rootDir packages/engine/src --outDir client-engine " + " ".join(CLIENT_ENGINE),
    directory = True,
    result = "mkdir -p $O && cp -R client-engine/. $O/",
    priority = 4,
)

# The web client: Vite with the engine in its node_modules, as the stage `client` did. VITE_CLOUD is empty for the self-host image.
node_action(
    name = "client_dist",
    srcs = CLIENT + ["packages/engine/package.json"],
    deps = {"engine": ":client_engine"},
    node_modules_target = ":client_modules",
    root = "packages/server/client",
    copy_modules = True,
    directory = True,
    cmd = "mkdir -p node_modules/@chat-recall/engine && cp $B/packages/engine/package.json node_modules/@chat-recall/engine/package.json && cp -R $D_engine node_modules/@chat-recall/engine/dist && npm run build",
    result = "mkdir -p $O && cp -R dist/. $O/",
    priority = 4,
)

# The server, compiled (tsc -b builds the engine it refers to).
node_action(
    name = "server_dist",
    srcs = ENGINE + SERVER + TSCONFIGS + ["package.json"],
    cmd = "npx tsc -b packages/server",
    directory = True,
    result = "mkdir -p $O/server $O/engine && cp -R packages/server/dist/. $O/server/ && cp -R packages/engine/dist/. $O/engine/",
    priority = 4,
)

# The CLI package that the server serves for download (install/chat-recall.tgz) and its version.
node_action(
    name = "cli_pack",
    srcs = ENGINE + CLI + TSCONFIGS + ["package.json", "README.md"] + glob(["hooks/*.sh"]),
    cmd = "npx tsc -b packages/engine && npm run build --workspace=chat-recall && mkdir -p $B/pack && npm pack --workspace=chat-recall --pack-destination $B/pack",
    directory = True,
    result = "mkdir -p $O/install $O/packages/cli && mv $B/pack/chat-recall-*.tgz $O/install/chat-recall.tgz && node -p \"require('./packages/cli/package.json').version\" > $O/install/cli-version.txt && cp -R packages/cli/dist/. $O/packages/cli/dist/ && cp packages/cli/package.json $O/packages/cli/package.json",
    priority = 4,
)

# The production packages, as the root of the image chat-recall-deps. The self-host and the cloud image name it in `baseFrom`,
# so a landing that keeps the lock file builds, fetches and pushes only the files of the app: with the packages in the same
# layer, the runner fetched 590 MiB and pushed 193 MB for each cloud image (run 74420, munhq/desk#413).
action(
    name = "image-deps",
    srcs = [],
    deps = {"prod": ":prod_modules"},
    out = "image-deps",
    directory = True,
    cmd = "O=`realpath -m $OUT` && P=`realpath $DEP_prod` && mkdir -p $O/app/packages/server && cp -R $P/node_modules $O/app/node_modules && if [ -d $P/packages/server/node_modules ]; then cp -R $P/packages/server/node_modules $O/app/packages/server/node_modules; fi",
)

# The root of the image layer over chat-recall-deps. The sources are links into the project tree, so the folder of the
# migrations is copied with -L. A link with no target in the root fails the build.
action(
    name = "selfhost-image",
    srcs = ["package.json", "package-lock.json", "packages/engine/package.json", "packages/server/package.json", "packages/server/cloud/migrate.mjs", "scripts/seed-demo-account.mjs"] + glob(["packages/server/cloud/migrations/**", "packages/server/scripts/import-*-users.mjs"]),
    deps = {"engine": ":engine_dist", "server": ":server_dist", "client": ":client_dist", "cli": ":cli_pack"},
    out = "selfhost-image",
    directory = True,
    cmd = "O=`realpath -m $OUT` && E=`realpath $DEP_engine` && S=`realpath $DEP_server` && C=`realpath $DEP_client` && L=`realpath $DEP_cli` && cd $SRCDIR && A=$O/app && mkdir -p $A/packages/engine $A/packages/server/scripts $A/migrate $A/install $A/packages/cli $A/scripts && cp package.json package-lock.json $A/ && cp packages/engine/package.json $A/packages/engine/ && cp packages/server/package.json $A/packages/server/ && cp -R $E $A/packages/engine/dist && cp -R $S/server $A/packages/server/dist && cp -R $C $A/client && cp packages/server/cloud/migrate.mjs $A/migrate/migrate.mjs && cp -RL packages/server/cloud/migrations $A/migrate/migrations && cp packages/server/scripts/import-*-users.mjs $A/packages/server/scripts/ && cp -R $L/install/. $A/install/ && cp -R $L/packages/cli/. $A/packages/cli/ && cp scripts/seed-demo-account.mjs $A/scripts/seed-demo-account.mjs && L=`find $A -xtype l` && if [ -n \"$L\" ]; then echo \"dead links in the image: $L\" >&2; exit 1; fi",
)

# ── The cloud image (docker/Dockerfile.server, target `cloud`) ─────────────────────────────────────────────────────────────────
# The self-host image, with the web client built for the cloud and the site and the docs of chatrecall.dev on top (the stage `site`).
# The private repository munhq/chat-recall-site is mounted at site-src/ and munhq/web-standards at web-standards/ (`checkouts` of
# .desk/config.json). Each has a BUCK file of its own, so each is a package of its own and a rule of this package cannot name its
# files: the site action reads the two folders from the project tree, and scripts/mounts-hash.sh gives their content hash as
# `-c desk.site_hash` and `-c desk.ws_hash`, which are in the key of the action. The site actions run on the machine of the build, which has the secrets of the run in its environment: the list
# of the private names (CHAT_RECALL_PRIVATE_NAMES, which only makes the generator refuse a page, so the output does not depend on its
# value). It is no part of an action or of its key. Chromium is in the base of the runner.
TOOLCHAIN = {"DESK_TOOLCHAIN": read_root_config("desk", "toolchain", "")}

# The MCP tool and CLI references of the docs come from the built engine and CLI. The self-host image builds both, so this
# step compiles nothing: a second compile and 101 starts of the CLI in a row took 120 to 198 s of the check `cloud`.
node_action(
    name = "reference_json",
    srcs = ["package.json", "packages/engine/package.json", "packages/cli/package.json", "scripts/dump-reference.mjs"],
    deps = {"engine": ":engine_dist", "cli": ":cli_pack"},
    cmd = "rm -rf packages/engine/dist packages/cli/dist && cp -RL $D_engine packages/engine/dist && cp -RL $D_cli/packages/cli/dist packages/cli/dist && mkdir -p $B/out && node scripts/dump-reference.mjs $B/out/reference.json",
    directory = True,
    result = "mkdir -p $O && cp $B/out/reference.json $O/reference.json",
    priority = 4,
)

# The web client built for the cloud: VITE_CLOUD is on. It reads nothing of the machine, so the build workers run it and
# the cache keeps it.
node_action(
    name = "client_dist_cloud",
    srcs = CLIENT + ["packages/engine/package.json"],
    deps = {"engine": ":client_engine"},
    node_modules_target = ":client_modules",
    root = "packages/server/client",
    copy_modules = True,
    directory = True,
    env = {"VITE_CLOUD": "1"},
    cmd = "mkdir -p node_modules/@chat-recall/engine && cp $B/packages/engine/package.json node_modules/@chat-recall/engine/package.json && cp -R $D_engine node_modules/@chat-recall/engine/dist && npm run build",
    result = "mkdir -p $O && cp -R dist/. $O/",
    priority = 4,
)

PRODUCT_FILES = [
    "README.md",
    "packages/server/client/src/index.css",
    "packages/server/client/src/fonts.css",
    "packages/cli/package.json",
    "packages/cli/src/mcp.ts",
    "packages/engine/src/mcp/tools.ts",
    "packages/engine/src/core/live-session-scan.ts",
    "packages/engine/src/core/free-plan.ts",
    "packages/server/src/util/entitlements.ts",
    "packages/server/src/util/billing.ts",
    "packages/server/src/routes/licence.ts",
]

# The site and the docs: the generator, the gates of the site workflow (SEO audit, pricing parity, external links, the social cards
# against their template, a docs build that stops on a broken link), and the overlay that goes on the client.
action(
    name = "site_overlay",
    srcs = glob(["docs/**", "packages/server/client/public/fonts/**"]) + PRODUCT_FILES,
    deps = {"reference": ":reference_json"},
    out = "site_overlay",
    directory = True,
    local_only = True,
    env = dict(
        TOOLCHAIN,
        OPENAI_APPS_CHALLENGE = "hC6GpWiSrnfYr34L0vC8otCzbMzCJXoX7ZgXHlEbbbw",
        SITE_HASH = read_root_config("desk", "site_hash", ""),
        WS_HASH = read_root_config("desk", "ws_hash", ""),
    ),
    priority = 4,
    cmd = "P=$PWD && O=`realpath -m $OUT` && R=`realpath $DEP_reference` && B=`mktemp -d -p ${DESK_ACTION_TMP:-/tmp}` && trap 'rm -rf \"$B\"' EXIT && cp -RL $SRCDIR/. $B/ && chmod -R u+w $B && W=$B/w && mkdir -p $W/product/packages/server/client/public $W/product/packages/server/client/src $W/product/packages/cli/src $W/product/packages/engine/src/mcp $W/product/packages/engine/src/core $W/product/packages/server/src/util $W/product/packages/server/src/routes && cd $B && cp README.md $W/product/README.md && cp -R docs $W/product/docs && cp -R packages/server/client/public/fonts $W/product/packages/server/client/public/fonts && cp packages/server/client/src/index.css packages/server/client/src/fonts.css $W/product/packages/server/client/src/ && cp packages/cli/package.json $W/product/packages/cli/ && cp packages/cli/src/mcp.ts $W/product/packages/cli/src/ && cp packages/engine/src/mcp/tools.ts $W/product/packages/engine/src/mcp/ && cp packages/engine/src/core/live-session-scan.ts packages/engine/src/core/free-plan.ts $W/product/packages/engine/src/core/ && cp packages/server/src/util/entitlements.ts packages/server/src/util/billing.ts $W/product/packages/server/src/util/ && cp packages/server/src/routes/licence.ts $W/product/packages/server/src/routes/ && mkdir -p $W/web-standards && cp -R $P/site-src $W/site-src && cp -R $P/web-standards/bin $W/web-standards/bin && rm -rf $W/site-src/node_modules $W/site-src/docs-site/node_modules && chmod -R u+w $W && mkdir -p $B/home && printf '#!/bin/sh\\nexport TMPDIR=/tmp\\nexec chromium --no-sandbox \"$@\"\\n' > $B/chrome && chmod 755 $B/chrome && cd $W && (cd site-src && npm ci --no-audit --no-fund --loglevel=error) && (cd site-src/docs-site && npm ci --no-audit --no-fund --loglevel=error) && CLIENT_DIR=$W/product/packages/server/client DIST_DIR=$W/overlay/site REQUIRE_LEGAL=1 node site-src/build-marketing.mjs && test -s overlay/site/terms/index.html && test -s overlay/site/privacy/index.html && node web-standards/bin/seo-audit.mjs --dist overlay/site --config site-src/seo.config.json && node site-src/check-parity.mjs product && node site-src/check-links.mjs --dist overlay/site && (cd site-src && HOME=$B/home CHROME=$B/chrome CLIENT_DIR=$W/product/packages/server/client node render-cards.mjs --check) && cp $R/reference.json product/reference.json && (cd site-src/docs-site && PRODUCT_DIR=$W/product npm run build && cp -r build $W/overlay/site/docs) && test -s overlay/site/docs/index.html && mkdir -p $O && cp -R overlay/site/. $O/",
)

# The root of the cloud image layer: the self-host root, with the cloud client and the overlay of the site in /app/client.
action(
    name = "cloud-image",
    srcs = [],
    deps = {"base": ":selfhost-image", "client": ":client_dist_cloud", "site": ":site_overlay"},
    out = "cloud-image",
    directory = True,
    cmd = "O=`realpath -m $OUT` && B=`realpath $DEP_base` && C=`realpath $DEP_client` && S=`realpath $DEP_site` && mkdir -p $O && cp -R $B/. $O/ && chmod -R u+w $O && rm -rf $O/app/client && mkdir -p $O/app/client && cp -R $C/. $O/app/client/ && chmod -R u+w $O/app/client && cp -R $S/. $O/app/client/ && chmod -R u+w $O/app/client",
)

# The design audit of the screens behind auth, edition or billing state (issue #44). It builds both clients — the self-host
# build and the VITE_CLOUD build, because three of the ten screens exist only in the second — and renders the ten screens on a
# 1440×900 desktop and a 390×844 phone, in the dark theme and in the light theme. A screen that does not mount, a covered
# control, an overlapping control, text below 4.5:1 or text below 11 px fails the action. Chromium is in the base of the runner
# (the `site_overlay` action above starts it), so this runs as an action and not only in GitHub Actions. The images of a passing
# run are committed under docs/media/design; the run in this action writes its own copy and keeps nothing. The two dists are the
# cached results of `client_dist` and `client_dist_cloud`, so the audit does not build them again.
node_action(
    name = "design_audit",
    srcs = ["package.json", "scripts/design-audit-gated.mjs", "scripts/design-audit-fixtures.mjs", "scripts/design-audit-lib.mjs", "scripts/design-audit-shot.mjs"],
    deps = {"app": ":client_dist", "cloud": ":client_dist_cloud"},
    root = ".",
    directory = True,
    local_only = True,
    priority = 2,
    cmd = "C=$D_cloud && T=$B/tmp && mkdir -p $T && TMPDIR=$T APP_DIST=$D_app CLOUD_DIST=$C CHROME=`command -v chromium || command -v chromium-browser` OUT=$O node scripts/design-audit-gated.mjs",
    result = "mkdir -p $O && test -s $O/audit-gated.json && echo ok > $O/ok",
)
CHECKS.append(":design_audit")

filegroup(name = "check", srcs = CHECKS)
# `marketing-kit modules` runs on the installed packages, as a cached action (munhq/desk#244): the check `modules` builds it.
node_action(name = "modules", srcs = SOURCES, cmd = "npx marketing-kit modules .", priority = 1)

# The checks of this repository as cached Buck2 steps (workflows/buck-node/README.md of munhq/desk, "script_checks"). Each step names
# every file that it reads: it runs again only when one of them changes.
load("@desk_node//:defs.bzl", "script_checks")

script_checks(
    name = "steps",
    srcs = [],
    tree = glob([
        "**",
        ".assetguard-allow",
        ".buckconfig",
        ".desk/config.json",
        ".dockerignore",
        ".env.example",
        ".gitattributes",
        ".github/CODE_OF_CONDUCT.md",
        ".github/CONTRIBUTING.md",
        ".github/ISSUE_TEMPLATE/bug_report.yml",
        ".github/ISSUE_TEMPLATE/config.yml",
        ".github/ISSUE_TEMPLATE/feature_request.yml",
        ".github/PULL_REQUEST_TEMPLATE.md",
        ".github/SECURITY.md",
        ".github/scripts/mcp-boot-check.cjs",
        ".github/workflows/ci.yml",
        ".github/workflows/compose-integration.yml",
        ".github/workflows/fresh-install.yml",
        ".github/workflows/mcp-registry.yml",
        ".github/workflows/mcpb-bundle.yml",
        ".github/workflows/notify-deploy.yml",
        ".github/workflows/release-npm.yml",
        ".gitignore",
        ".npmrc",
        "packages/cli/.gitignore",
        "packages/server/client/.gitignore",
        "packages/server/client/.npmrc",
        "plugin/.mcp.json",
    ], exclude = ["**/node_modules/**", "buck-out/**"]),
    checks = {
        "version": {
            "cmd": "node scripts/sync-server-json.mjs --check",
            "srcs": glob([
                ".cursor-plugin/marketplace.json",
                "packages/cli/package.json",
                "plugin/.claude-plugin/plugin.json",
                "scripts/sync-server-json.mjs",
                "server.json",
            ]),
        },
        "whole-archive-reads": {
            "cmd": "node scripts/check-whole-archive-reads.mjs",
            "srcs": glob([
                "packages/**",
                "packages/cli/.gitignore",
                "packages/server/client/.gitignore",
                "packages/server/client/.npmrc",
                "scripts/check-whole-archive-reads.mjs",
            ]),
        },
    },
)
