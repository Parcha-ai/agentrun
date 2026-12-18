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
| Add a unique key | First make every writer respect uniqueness. Check for duplicates. | Build a unique index concurrently. Check the index and attach it with `UNIQUE USING INDEX` if a constraint is needed. | Retire any redundant key only when no writer names it in `ON CONFLICT`. |
| Add a CHECK or foreign key | Verify older writes, then add it named and `NOT VALID`. | Validate existing rows after commit. | No cleanup needed. |
| Rewrite data | Ship readers of both formats before writing the new one. | Change writers, backfill in bounded batches and verify completion. | Stop reading the old format after rollback can no longer produce it. |

These are release sequences. Defer unique keys on existing tables. If the policy refuses a contract step, leave the old object in place until the
step is supported. Never bypass the policy with a procedural block or a `-- runners: breaking` header.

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

Ordinary upgrades end with `UPDATE store_meta SET schema_version = N WHERE singleton = 1`, using
the file's version for `N`. A concurrent index is the only exception. Use a numbered SQL file with
this first line and exactly one statement, for example

```sql
-- index: concurrent
CREATE INDEX CONCURRENTLY IF NOT EXISTS jobs_by_slot ON jobs (slot, id);
```

Use unqualified, unquoted names and plain columns in key order. Only non-unique default btree indexes
are supported. Leave out predicates, expressions and the usual `store_meta` update.
The runner updates that version together with the ledger after it verifies the index. A companion
`.check.sql` still runs in the preceding transaction. Ordinary index builds block writers and are refused.
The release upgrade tests compare the full catalog. If the index is specific to Postgres, record it in
[the expected schema differences](../packages/serve/test/store-schema-known-differences.mjs).

Use a direct connection or session pooling. The migration lock spans the whole run. Before each index,
the runner commits the preceding batch and validates outstanding registered checks after releasing the
table locks. If any check remains unvalidated, migration stops before the index, even on a retry.

A concurrent build waits for older transactions. Only `CREATE INDEX CONCURRENTLY` runs with
`lock_timeout`, `statement_timeout` and, on Postgres 17 or newer, `transaction_timeout` disabled.
The client uses its longest timer for this statement. The runner restores the session settings before
recording the index. Inspection, removal of an invalid index and ledger writes retain their usual bounds.

**Recovery.** Earlier batches stay committed. A crash between commit and validation can leave both
pending SQL and outstanding checks. Run `agentrun-serve migrate --plan` to inspect both. Resolve any
validation error and run `agentrun-serve migrate` again. It retries the checks even if the index is now
first. If deployment requires all checks validated before applying pending SQL, have the table owner
validate the named constraints separately with `ALTER TABLE ... VALIDATE CONSTRAINT ...`, then plan again.
Do not edit the ledger.

The runner reuses a matching valid index and drops a matching invalid index concurrently before rebuilding it.
A different definition under the same name stops the migration. Resolve the conflict before retrying.
Keep other schema changes under the migration lock so they cannot replace an index during repair.

## Check an application rollback

Run the target build's `migrate --plan --json` against the newer store. A successful exit alone says nothing
about rollback compatibility. On a proven path the version 1 plan keeps the later version numbers in `unknown`
and adds `rollback` with `formatVersion: 1`, `compatible: true` and two [ordered digests](../deploy/README.md).
Require `prefixSha256` to equal `buildSha256` and `verifiedLedgerSha256` to equal `ledgerSha256`. Treat a missing
or unrecognized proof as unknown. Planning reads one snapshot and leaves the database in place.

The applying build records its file digest through each eligible version and its registered validation targets
in the same ledger insert. No older row is backfilled. The planner checks the exact prefix, every intervening
record against the live ledger, the runner floor and the presence and validation of all required constraints,
including ones the target build has never seen. The checksum detects accidental changes. As with migration
hashes, this assumes a trusted ledger writer.

Plain table and column additions need no declaration. The exact `store_meta` version update can accompany
them. A [concurrent non-unique index](#build-an-index) without a preflight also qualifies after the runner
verifies it and records the file. A companion preflight leaves rollback unproven for an index file because
the index header must come first.

A registered `CHECK` or foreign key added `NOT VALID` with the replay guard from 0046 needs explicit
review, as does a companion preflight. Only a literal refusal like `SELECT 'missing id' AS refusal FROM runs
WHERE id IS NULL LIMIT 1` or the paired NULL comparison in 0046 qualifies. Other queries, including function
calls, leave rollback unproven. Put `-- rollback: compatible` on the first nonblank line of the migration
only after reviewing the preflight and every older writer allowed by the runner floor.
Leave it out when that guarantee is unavailable. No declaration can authorize a contract, data rewrite,
arbitrary procedural code or other unrecognized statement. Such a file interrupts the proof even if later changes
are additive. The usual forward migration policy still applies.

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
