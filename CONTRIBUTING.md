# Contributing

Use Node 24.22.3 or newer (`.nvmrc` pins 24.22.3), pnpm 12.22.0 (package.json's `packageManager`) and npm 11.21.0, the
consumer the package checks install into. From the repository root:

```sh
corepack enable   # or: npm install --global pnpm@12.22.0 --ignore-scripts
npm install --global npm@11.21.0 --ignore-scripts
pnpm install --frozen-lockfile
pnpm run check
pnpm --filter @parcha/agentrun-computer run build:daemon
pnpm run verify:packages
```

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

Rounds run the affected tests, and so does CI on a pull request in its `any` shards; the `lean` shards, the merge queue and `main` run everything. `pnpm run test:affected` runs only the test files a change reaches since its merge base with `origin/untangle/cutover` (else `origin/main`; `--base <ref>` for another, or `<path>...` for given paths): a changed test file, every test that imports a changed source file directly or through other files (read from the imports, with `dist/` mapped back to `src/` and workspace names resolved through `exports`), every test of a package whose `package.json`, tsconfig or build script changed, and the tests that name a changed file where an import can't say (a fixture read by path). A change to the root manifests, `scripts/` or `.github/` adds only the tests that import it. A fast smoke file per package always runs. `node scripts/test-affected.mjs` prints the command per suite without running it, `--list` the files, `--json` why each was picked; `--concurrency <n>` caps each command on a shared machine. On a pull request CI runs the same selection (`scripts/ci-affected.mjs`), but every test when a shared root changed, and every test of a package whose changed file no test reaches (a Go source, a SQL migration). It is not the record: the merge queue runs every suite, so a test the selection misses fails there, not on `main`.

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

A schema change is a new file in `packages/serve/src/store/postgres/migrations/` (`NNNN_name.sql`, never an edit of an applied one). The server applies it at its start, or `agentrun-serve migrate` applies it as a deploy step before the server starts (`AGENTRUN_MIGRATE=off`). Runners of the earlier release keep running on the schema it leaves, and a server of the earlier release opens that schema too, so a rollback of the app needs no database restore. So every migration from 0045 on works with the release before it: add tables, nullable columns, NOT NULL columns with a default, or a CHECK or foreign key as below. No drop, rename, type change, NOT NULL without a default, or rewrite of existing data, and no `-- runners: breaking` header: the migration policy refuses each of them in a file after 0044, at startup, in `agentrun-serve migrate` and `migrate --plan`, and in CI (`test/store-migration-lint.test.mjs`). The pull request template's migration items say the same.

Before 0045, a migration that an earlier runner can't run beside carried `-- runners: breaking` on a line of its leading comment, and the rest of this paragraph describes how those files behave. That covers a migration that drops or renames anything, changes a column's type, makes a column NOT NULL, or adds a NOT NULL column with no default. Applying a breaking migration raises the store's runner floor to its version: every runner of an earlier build stops claiming, hands its runs back and exits 3, and its platform starts one of the new release. Split such a change across two releases: the additive half first, and the destructive cleanup, marked, one release later. `test/store-migration-lint.test.mjs` fails an unmarked migration with any of these statements. CI and startup check explicit statements. Review procedural bodies and dynamic SQL by hand, including the guards that make a constraint safe to add again. Mark breaking changes inside them too. A runner notices a raised floor at its next read, up to 10 s after the migration, and drains on the new schema: the two-release split is what makes that safe. The SQLite store has no migration files: a SQLite runner opens only its own schema version.

A CHECK or foreign key on an existing table is named, added `NOT VALID` on the unqualified table name, with no marker, and its table and name are registered in `VALIDATED_AT_OPEN` in `migrate.ts`. Add it in a `DO` body that finds it in `pg_constraint` first, as `0041_run_attempts_died.sql` does, so a store that lost its record of the file applies it again unharmed; the policy reads an `ALTER TABLE` in such a body too. The constraint binds every write from the commit on, the previous release's included, so the pull request says how its author checked that the previous release's writes already satisfy it, and the reviewer confirms it. The server, or `agentrun-serve migrate`, validates existing rows after commit. Even a later pending migration shares the transaction, so keep `VALIDATE CONSTRAINT` out of migration files. Up to 0044, such a constraint also carried the breaking marker. Defer existing-table UNIQUE additions and attachments, and indexes on `runs`, until concurrent index execution is supported. Declare scalar text columns as `TEXT COLLATE "C"`.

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
