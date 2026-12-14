# Postgres migrations

A rollback replaces the application and leaves the upgraded database in place. From 0045 on, keep both the
previous published release and the build being replaced able to read and write the upgraded store. Include
servers, busy runners finishing old claims and runners picking up new ones. If the two builds differ, the older
one can keep a column or data format in use longer. Check each build before removing anything it uses.

**Expand** adds a shape both builds can use. **Contract** removes an old shape or tightens a requirement after
all rollback targets have stopped depending on it. A release boundary alone proves nothing. For example, if
one build writes both columns during a rename, dropping either column still breaks its inserts. Release a build
that no longer mentions the old column and wait until every rollback target has reached it.

## Plan the releases

| Change | Expand | Transition | Contract |
| --- | --- | --- | --- |
| Rename or retype a column | Add a nullable column. Read the old column and write both. | Fill missing values, reconcile older writers, switch reads, then stop writing the old column. | Drop the old column after the last reader and writer have gone. |
| Require a value | Make every writer supply it. Repair existing nulls. | Add a named `CHECK (c IS NOT NULL) NOT VALID` and validate after commit. | Once validated, use the check to avoid a scan when setting `NOT NULL` on Postgres 12 or later. Retire the check separately. |
| Drop a table or column | Stop reading it. Ensure omitted writes are valid. | Stop writing it and remove references from queries, defaults, triggers and constraints. | Drop the object when no rollback target needs it. |
| Add an index | Build it with `CREATE INDEX CONCURRENTLY` on an existing table. | Verify the index is valid before relying on it. | No cleanup needed for a new index. |
| Add a unique key | First make every writer respect uniqueness. Check for duplicates. | Build a unique index concurrently. Verify it. Defer attaching a named constraint until the policy supports that step. | Retire any redundant key only when no writer names it in `ON CONFLICT`. |
| Add a CHECK or foreign key | Verify older writes, then add it named and `NOT VALID`. | Validate existing rows after commit. | No cleanup needed. |
| Rewrite data | Ship readers of both formats before writing the new one. | Change writers, backfill in bounded batches and verify completion. | Stop reading the old format after rollback can no longer produce it. |

The runner checks all pending files before applying any. It commits each ordinary file with its ledger row.
A file's preflight runs inside that transaction after all previous files have committed. Each prefix of the
upgrade must be safe to serve, including while a later file is waiting to retry. Leave transaction control
to the runner. If the policy refuses a contract step, leave the old object in place until the step is supported.
Never bypass the policy with a procedural block or a `-- runners: breaking` header.

## Retire one object

For a drop or rename, state the old table or `table.column` and the first release that stopped using it in
the leading line comments. For example, after both rollback targets have retired the column:

```sql
-- contract: jobs.old_key unused since v1.2.3
ALTER TABLE jobs DROP COLUMN IF EXISTS old_key;
```

Use unquoted lowercase names in the store schema and a published release number. Reviewers verify the release
and the last use. The declaration covers only a single-object `DROP TABLE`, `DROP COLUMN`, table rename or
`RENAME COLUMN` matching that name. Guard a rename against replay in a `DO` block. Do not combine actions or
use `CASCADE`. This declaration cannot waive any other rule or authorize a preflight. Review procedural guards
and assembled SQL by hand. The policy checks literal DDL in routine bodies and `EXECUTE` strings.

For added columns, choose a literal default or a known stable time expression such as `now()`. A default outside
the supported forms is refused, including a function call hidden inside a larger expression. Adding serial,
identity or stored generated columns can rewrite an existing table and is refused as well.

## Build an index

An ordinary index build blocks writers. For a concurrent build, use one numbered file with this leading
line comment and a single guarded statement.

```sql
-- transaction: none
CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_by_state ON jobs (state, id);
```

Use simple unquoted identifiers in the store schema. The runner accepts only a default B-tree on columns
in order, with no other options, expressions, predicates or statements. For a unique index, first check for
duplicates and show that both rollback targets already respect the key. Then use `CREATE UNIQUE INDEX
CONCURRENTLY IF NOT EXISTS`. A unique build can enforce uniqueness before it finishes.

The session lock spans the read-only preflight, standalone build and a transaction that verifies the index
and records both the store version and ledger row. Omit the usual update of `store_meta` in this file.
Postgres can finish the build even if the caller loses its reply. On retry the runner verifies the full
definition and validity of the existing index. See [recovery](../deploy/README.md#recover-a-concurrent-index-build).

## Review each file

1. Name the file `NNNN_name.sql`. Add it to [the migration directory](../packages/serve/src/store/postgres/migrations/).
   Leave applied files unchanged. Test both a fresh install and an upgrade that skips intermediate releases.
   Guard each step so replay on a store that already has the change is safe.
2. Identify earlier queries, including inserts that omit a column and reads of existing rows. For a contract,
   give the object and the first published release that no longer uses it. Review the release's code and verify
   that the build being replaced also no longer uses it. Keep deployment details out of the public review.
3. Check lock duration as well as compatibility. A table scan or rewrite under an exclusive lock holds up
   claims. Prefer nullable columns or constant defaults. A volatile default can rewrite the table. Follow the
   [constraint and batch rules](../CONTRIBUTING.md#changing-the-stores-postgres-schema).
   `NOT VALID` still checks new writes. Register each table and constraint in `VALIDATED_AT_OPEN` and verify
   that validation succeeds after commit.
4. Run [the read-only plan](../deploy/README.md) and inspect pending SQL and checks. For a store with pending
   files through 0044, stop the previous servers and runners before applying them. Preserve the historical
   runner floor. A clean plan alone cannot prove what older code reads or writes.
5. In a new [changelog fragment](../changes/README.md) for `@parcha/agentrun-serve`, explain the change
   and give each new migration from 0046 on a line of its own, as below. Use the actual filenames. Companion
   `.check.sql` files belong to their migration. The release folds these lines into the package changelog.
   A previous release may have shipped a fragment still on main. Reusing that filename loses the new note.
   When editing the release, keep each line in the entry with its fragment marker. CI counts entries in the
   new serve version together with fragments added after the fold.

```text
Migration `0046_extra.sql` (expand).
Migration `0047_cleanup.sql` (contract).
```

Run `node scripts/changes.mjs --check --base origin/main` after staging the files. Reviewers confirm that the
step matches the SQL and that any older writers still satisfy new constraints.

## Check the previous release

When a pull request changes this store's migrations directory or the SQLite schema source, the first Postgres CI
shard installs the published `@parcha/agentrun-serve@latest` in a clean directory. On an empty store and one seeded
by the release, it applies the proposed Postgres migrations and starts the published server and a separate published
runner with automatic migration off. A faux model completes a run. The test checks the run through the API and
verifies the claim and release in Postgres. On the disposable seeded store it then drops a column and checks that
the same read fails. The job summary reports the time for installation and the smoke.

To reproduce, build the checkout, set `AGENTRUN_TEST_PG_URL` to a disposable test Postgres service, then run:

```sh
previous=$(mktemp -d)
npm install --prefix "$previous" --no-audit --no-fund --ignore-scripts @parcha/agentrun-serve@latest
AGENTRUN_TEST_PREVIOUS_BIN="$previous/node_modules/.bin/agentrun-serve" node --test packages/serve/scripts/test-previous-release.mjs
```

The [nightly suite](../.github/workflows/previous-store.yml) runs all four Postgres test shards from the published
release tag. Its shared store, runner and journal fixtures use the current migrations before the release opens them.
Tests arranging a particular ledger keep control of their own schema. Neither check exercises the actual outgoing
deployment. Check that build separately when it differs from the published release.
