# Contributing

Use Node 24.22.3 or newer (`.nvmrc` pins 24.22.3), pnpm 12.22.0 (package.json's `packageManager`) and npm 11.21.0, the
consumer the package checks install into. From the repository root:

```sh
corepack enable   # or: npm install --global pnpm@12.22.0 --ignore-scripts
npm install --global npm@11.21.0 --ignore-scripts
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:affected
```

That is enough for most changes. `pnpm run check` runs every check and suite and takes much longer; the merge queue does
that for you. A packaging change also needs `pnpm run verify:packages`.

pnpm lays `node_modules` out as npm did (`nodeLinker: hoisted`), each file a hard link into its one store, so another
checkout of the repository costs links rather than another copy of the tree. pnpm links a stored file only when its mode
is the one the install wants, so install under the same umask as the checks (022): a store filled under 077 holds files
only their owner can read, and every later install copies them instead.

`pnpm run verify:packages` needs the computer daemon built first: `pnpm --filter @parcha/agentrun-computer run build:daemon`
(after the build) writes `dist/computerd-linux-amd64` and `-arm64`, which `@parcha/agentrun-computer`'s archive must
hold, and verification stops without them. With Go on PATH (the version `packages/computer/daemon/go.mod` names or
newer) it builds them. Without Go it takes them from the same version of the package on npm, when that version was
built from the daemon source in your checkout; once you change the daemon, you need Go.

`pnpm run build` builds the console (`apps/console`, outside the workspaces, with its own lockfile) before the packages, so the server's build carries it. It installs the console's dependencies when pnpm's record of them differs from its lockfile, and skips the console's build when `apps/console/dist` was built from the same sources (a hash of them, written beside the build).

- `pnpm test` runs every workspace's tests, several workspaces at once, with at most one test file per core in all (`AGENTRUN_TEST_TOTAL=<n>` sets that total, `AGENTRUN_TEST_JOBS=<n>` how many workspaces, `1` one by one), and ends with each one's result and time.
- `pnpm run test:changed` runs only the workspaces changed since `origin/main` (`pnpm run test:changed --base <ref>` for another base), and every workspace that depends on them.
- `pnpm --filter @parcha/agentrun-dsl test` runs one workspace's tests.
- One file or one test of `packages/serve`, run from that folder. Keep the `--import`: it loads the guard the package's test script loads, and without it a test can pass by hand and fail in the checks.

  ```sh
  node --test --import=./test/fixtures/sqlite-guard-register.mjs test/http-list-params.test.mjs
  node --test --import=./test/fixtures/sqlite-guard-register.mjs --test-name-pattern="empty cursor" test/http-list-params.test.mjs
  ```
  The tests read `dist/`: after a change to `src/`, run `pnpm --filter @parcha/agentrun-serve run build` first. Leave out `--test-force-exit` with a name pattern: on Node 24 it can cancel or drop a test registered after a top-level await.
- `pnpm run test:affected` runs the test files near your change, the selection CI runs on the pull request. Run this one before you push.

`pnpm run test:affected` reads what changed since the merge base with `origin/untangle/cutover` (else `origin/main`; `--base <ref>` for another, or `<path>...` for given paths). It runs:

- a changed test file, however long it takes;
- a test that imports a changed file itself (read from the imports, with `dist/` mapped back to `src/` and workspace names resolved through `exports`);
- a test that names a changed file it reads by path;
- a smoke file per package, the repository-wide checks, and the quick tests that list the source tree.

It leaves a test that takes over 40 seconds, or that reaches the change only through other files, to the merge queue, and prints the slow ones by name. `--deep` follows the imports all the way, for a change whose reach you want to see first. `node scripts/test-affected.mjs` prints the command per suite without running it, `--list` the files, `--json` why each was picked; `--concurrency <n>` caps each command on a shared machine.

### What CI runs

A pull request runs what tells its author early that the change is wrong; the merge queue runs everything, on the commit that becomes `main`.

| | Pull request | Merge queue |
|---|---|---|
| Build, type checks, generated files | all | all |
| Tests | the files `test:affected` picks (`scripts/ci-affected.mjs`) | every file |
| Store tests on Postgres | the picked files that open the store; all of them when the Postgres store changed | every file |
| Lean, console, image, Docker, Chrome, package and platform jobs | those whose own files changed (`scripts/ci-changes.mjs`) | every job |

`verify` is the required check for all of them but `lean`: in the queue every job must have passed, and on a pull request it accepts a job that was left out, never one that failed. A test the selection misses fails in the queue, before `main` moves: the queue takes the pull request out, and it needs a fix and another entry.

Tests use scripted adapters and must not require model credentials. Package verification installs built tarballs into a separate application and needs network access to download dependencies. Live examples are opt-in.

To add a computer provider (a sandbox or desktop vendor), follow [How to contribute a provider](packages/computer/PROVIDERS.md#how-to-contribute-a-provider): one pull request, with your conformance report in it.

A test that fails twice on CI with no cause in the change is flaky. Its owner can quarantine it, which skips it on CI only, for at most 24 hours: `node scripts/quarantine.mjs --add <flake id> <file> <owner> "<test name>" "<why>"` lists it in `scripts/quarantine.json` and prints the `skip:` to put on the test. At most three tests are quarantined at once. Once an entry expires, `scripts/quarantine.test.mjs` fails every pull request until the test is fixed and its entry removed. Locally the test still runs, and `AGENTRUN_RUN_QUARANTINED=1` runs it on CI too.

Keep provider configuration and application policy outside the interpreter. Integrate through `runNode`, `runJudge`, or `runEffect`. For a behavior change, add a test that reproduces the failure and checks the result a caller depends on. Keep expected outcomes independent of the implementation. Mock external services at adapter boundaries.

Record a change in `changes/<slug>.md`, one file per pull request (front matter naming its packages and kind, then the text of one changelog bullet; see [changes/README.md](changes/README.md)). Never edit an `Unreleased` section: `node scripts/changes.mjs --check` fails a change that does, and the release folds the files into the changelogs. Document breaking changes and failure behavior there. After changing workflow types, regenerate the editor schema with `node scripts/generate-schema.mjs`. For installation or packaging changes, also run `pnpm run export:source` and `pnpm run verify:source`. The source verifier builds the exported archive in an empty directory and exercises the offline examples.

## Changing workflow behavior

The optional [Lean specification](spec/lean/README.md) is a contributor tool for checking selected execution rules. It is not a runtime dependency. Its proofs apply to the model under stated assumptions; shared tests check agreement with TypeScript on a finite set of cases, not equivalence for every workflow.

When changing validation, state paths, branch merges, loops, or desugaring:

1. Add a TypeScript regression test with an independently chosen expected result.
2. Check whether the change affects the model or its assumptions. Update the Lean definitions and proofs when it does, and add a shared conformance case where applicable.
3. Install [elan](https://github.com/leanprover/elan), then run these checks after `pnpm run build`:

```sh
node --test packages/dsl/test/lean-conformance.test.mjs packages/dsl/test/lean-findings.test.mjs
node spec/lean/sweep/collect.mjs spec/lean/.lake/validator-corpus.json
cd spec/lean
lake build
lake exe conformance
lake exe validator-sweep .lake/validator-corpus.json
```

The collector runs the DSL, Pi and example suites with a plain `node --test`, so at node's default concurrency (every core). On a shared machine pass `--test-concurrency <n>` (`node spec/lean/sweep/collect.mjs --test-concurrency 8 spec/lean/.lake/validator-corpus.json`) or set `TEST_CONCURRENCY=<n>`; the flag wins, and with neither node's default is unchanged.

`lake build` checks the proofs and their assumptions. Conformance cases compare execution results; the sweep checks that workflows accepted by TypeScript in the collected corpus are also accepted by the model. Review expected-result changes before accepting them. Do not update fixtures merely to make a changed implementation pass.

### Changing recovery behavior

`spec/receipts/Receipts.tla` and `spec/lean/AgentRunRecovery/Frozen.lean` model what a recovery driver does with effects across crashes, failed commits, the host's cancel and reads whose admission it takes back. A change to modeled behavior changes the model in the same pull request: the recovery hooks in `workflow.ts`, the `RecoveryStore` contract in `packages/dsl/src/recovery/`, or a driver over it. With Java 11+ and [`tla2tools.jar`](https://github.com/tlaplus/tlaplus/releases):

```sh
TLA2TOOLS=/path/to/tla2tools.jar scripts/spec/check-receipts.sh
TLA2TOOLS=/path/to/tla2tools.jar node scripts/spec/receipts-mutants.mjs
cd spec/lean && lake build
```

If the model does not need to change, say why in the pull request. Never delete a property to make a check pass: fix the code, or record the counterexample with a test that reproduces it. CI runs the TLA+ checks when a change touches `spec/receipts/` or `scripts/spec/`, and every night on `main`.

### Changing the store's Postgres schema

Follow the [migration policy](docs/postgres-migrations.md) to plan expand and contract releases and record each new file's step in the serve changelog. Check both the previous published release and the build being replaced.

Add a file in `packages/serve/src/store/postgres/migrations/` (`NNNN_name.sql`). Never edit an applied file. The server applies pending files at startup, or you can run `agentrun-serve migrate` before starting the server with `AGENTRUN_MIGRATE=off`.

From 0045 on, the previous release's server and runners must still read and write the schema a migration leaves. That lets you roll back the app without restoring the database. Add tables, nullable columns, NOT NULL columns with a default, or constraints as described below. A table or column drop or rename needs a [reviewed contract](docs/postgres-migrations.md#retire-one-object). Avoid schema moves, type changes, new required values without defaults and rewrites of existing data. CI, startup, `migrate` and `migrate --plan` refuse the `-- runners: breaking` header and flag breaking statements even if marked.

Follow these steps for a CHECK or foreign key on an existing table.

1. Check that the previous release's writes already satisfy it. `NOT VALID` skips the scan of old rows, but the constraint binds new writes as soon as the migration commits. Explain the check in the pull request so the reviewer can confirm it.
2. Use the unqualified table name and add a named constraint with `NOT VALID`. Guard the addition by checking both the table and the constraint name in `pg_constraint`, as in `0041_run_attempts_died.sql`. This makes replay safe if the ledger loses the file's entry. The policy checks constraint operations in a `DO` block's `ALTER TABLE` statements. Review the guards, other procedural statements and dynamically constructed SQL by hand.
3. Register the table and constraint name in `VALIDATED_AT_OPEN` in `migrate.ts`. The server or `agentrun-serve migrate` validates existing rows after commit. Keep `VALIDATE CONSTRAINT` out of migration files because adjacent ordinary files share a transaction.

For a new index, follow the [concurrent build rules](docs/postgres-migrations.md#build-an-index). Defer existing-table UNIQUE additions and attachments. Prefer nullable columns or literal defaults. The policy refuses defaults it cannot establish as safe, including volatile functions, and additions of identity, serial or stored generated columns. Declare scalar text columns as `TEXT COLLATE "C"`.

**Historical files.** Stop the previous release's servers and runners before applying pending files through 0044. In 0023–0044, a breaking migration carried `-- runners: breaking` in its leading comment. Applying one raises the store's runner floor to its version. An earlier runner notices the raised floor within 10 seconds, stops claiming, hands its runs back and exits 3. The SQLite store has no migration files and a SQLite runner opens only its own schema version.

For updates of `runs` or a journal table, use a resumable backfill at server open as in `backfillNativeCommandOwners`. The only SQL exception is one marked batch in the following form. Select the complete primary key in key order, use a literal limit from 1 to 1000, assign a single literal to one column and match every key column in order. Keep the aliases shown here.

```sql
-- backfill: batched
WITH batch AS (SELECT run_id, id FROM pi_entries ORDER BY run_id, id LIMIT 100)
UPDATE pi_entries AS target SET example_column = 1
FROM batch WHERE target.run_id = batch.run_id AND target.id = batch.id;
```

The [findings table](spec/lean/README.md#findings) distinguishes runtime fixes, validation gaps, and documented limits. Documentation-only changes do not require installing Lean. CI runs the Lean checks separately from `pnpm run check`.

The website is maintained separately in a private repository. Send website feedback through this repository's [issues](https://github.com/Parcha-ai/agentrun/issues). Documentation illustrations in this repository have their own [asset instructions](docs/assets/README.md).

Code and documentation use Apache-2.0. Unless you explicitly state otherwise, contributions submitted for inclusion use that license. Preserve third-party notices. This repository requires no separate contribution licensing agreement.
