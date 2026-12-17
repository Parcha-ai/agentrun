// The store's Postgres schema, owned by AgentRun: versioned SQL files (migrations/NNNN_name.sql), applied in order by
// `agentrun-serve migrate` or by the server at its start (AGENTRUN_MIGRATE=auto, the default; off, the server applies
// nothing and refuses a schema behind its build, naming the pending files and that command), in batches separated only by concurrent
// index builds, under one advisory lock (two processes at once apply each file once), each recorded in
// <schema>.schema_migrations with its file's SHA-256. An applied file is never edited: a server or a runner that finds one
// changed refuses to start, naming it (AppliedMigrationChanged). A server opens a schema ahead of its build (a later
// release migrated it, and this one is its rollback): it says which versions it does not know, and runs while the runner
// floor is at most its own version, as a runner does. A runner applies nothing: it reads the version and the runner floor
// (runnerFloorOf), waits for a server on a schema behind its build (StoreAwaitsServer), and runs on one ahead of it while
// the floor is at most the version its build knows; past the floor it is refused (RunnerBelowFloor).
//
// From 0045 on the previous release keeps serving and writing. The migration policy refuses both a breaking statement
// and the RUNNERS_BREAKING header. For 0023 through 0044 that header was required on a breaking migration. The server
// records it in schema_migrations.runners_breaking, raising the runner floor to that version.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type pg from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { RunnerBelowFloor } from "../store.js";
import { buildIndex, concurrentIndex, indexState } from "./concurrent-index.js";
import { answered, ROLLBACK_ANSWER_MS, SCHEMA_NAME, SetupTransactionUncertain } from "./connection.js";
import { rollbackEvidence } from "./migration-rollback.js";
import { findings } from "./migration-policy.js";
import { cleanupFailure, exhausted, MigrationLimitError, migrationLimits, migrationTransaction, sqlstate, type MigrationLimits } from "./migration-limits.js";
import { serveFile } from "../../serve-file.js";

/** `schema` as SQL takes it here, unquoted: refused (TypeError) unless it is a store schema name (SCHEMA_NAME), before any
 *  statement is sent. Every entry point checks it too; this is the last line, for a caller that comes here directly. */
function schemaName(schema: string): string {
  if (typeof schema !== "string" || !SCHEMA_NAME.test(schema)) throw new TypeError(`not a store schema name: ${JSON.stringify(schema)}`);
  return schema;
}

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly sha256: string;
  /** The migration's check (NNNN_name.check.sql beside it), run just before it: a query whose rows are the reasons the
   *  schema cannot take the migration yet, each in a `refusal` column, in words that name what holds it back and what to do.
   *  Not part of the file's hash: it runs only before the migration applies. */
  readonly check?: string;
  /** The file says RUNNERS_BREAKING in its leading comment: a runner of a build that does not know this version cannot run
   *  on the schema it leaves, so applying it raises the runner floor to its version. Absent: read from its header
   *  (marksBreaking). */
  readonly breaking?: boolean;
}

/** The line of a migration's leading comment that marks it breaking for runners of earlier builds (Migration.breaking). */
export const RUNNERS_BREAKING = "-- runners: breaking";

/** The newest migration the lint never checked: 0001-0022 were written before migrations said whether they break runners,
 *  and a runner of a build before the floor opened only the exact version it knew. Each one up to it counts as breaking,
 *  so the floor is never below it on a schema that has it. 0023 (computer_intervals' disk_gb and booked_ms, released
 *  without the header) is the first the lint reads: additive, a nullable column and a NOT NULL one with a default. */
export const LAST_UNMARKED = 22;

/** The newest migration written before the rule that every migration works with the release before it (CONTRIBUTING.md):
 *  one up to it may break that release's server or runners, which stop before it is applied (the server did, its owner
 *  lock held by the new one). From the next on, the release before keeps serving while one is applied, and neither
 *  RUNNERS_BREAKING nor a breaking statement is allowed. */
export const LAST_BEFORE_COMPATIBLE = 44;

/** Whether `sql`'s leading comment (its first lines, each a `--` comment or blank) holds RUNNERS_BREAKING. */
export function marksBreaking(sql: string): boolean {
  for (const line of sql.split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    if (!text.startsWith("--")) return false;
    if (text === RUNNERS_BREAKING) return true;
  }
  return false;
}

/** A migration's file name, NNNN_name.sql. */
export const fileOf = ({ version, name }: Pick<Migration, "version" | "name">): string => `${String(version).padStart(4, "0")}_${name}.sql`;

/** CI checks every shipped file. A server checks only files still pending after verifying the ledger. */
export function migrationFindings(migrations: readonly Migration[]) {
  return migrations.flatMap((m) => {
    const file = fileOf(m);
    const policy = m.version > LAST_BEFORE_COMPATIBLE ? "compatible" : m.version > LAST_UNMARKED ? "require-marker" : "legacy";
    // Where a marker is required, both the file and its ledger flag must say so. Where forbidden, refuse either.
    const header = marksBreaking(m.sql);
    const marked = policy === "compatible" ? header || m.breaking === true : header && m.breaking !== false;
    return [
      ...m.check ? findings(file.replace(/\.sql$/, ".check.sql"), m.check, 0, false, "compatible", VALIDATED_AT_OPEN) : [],
      ...findings(file, m.sql, m.version, marked, policy, VALIDATED_AT_OPEN),
    ];
  });
}

class MigrationLintError extends Error {
  readonly name = "MigrationLintError";
}

const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** The migrations shipped beside this module (dist/store/postgres/migrations), in version order, numbered 1, 2, 3 … with
 *  no gap. */
export function migrationsIn(dir: URL = serveFile("dist/store/postgres/migrations/")): Migration[] {
  const found = readdirSync(dir)
    .map((file) => FILE.exec(file))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => {
      const sql = readFileSync(new URL(match[0], dir), "utf8");
      const checkFile = new URL(`${match[1]}_${match[2]}.check.sql`, dir);
      const check = existsSync(checkFile) ? readFileSync(checkFile, "utf8") : undefined;
      return { version: Number(match[1]), name: match[2]!, sql, sha256: createHash("sha256").update(sql).digest("hex"), breaking: marksBreaking(sql), ...(check === undefined ? {} : { check }) };
    })
    .sort((a, b) => a.version - b.version);
  found.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error(`the store's Postgres migrations skip or repeat a version at ${String(migration.version).padStart(4, "0")}_${migration.name}.sql`);
  });
  if (found.length === 0) throw new Error("the store's Postgres migrations are missing from this build");
  return found;
}

/** Where a store in `schema` is, in words for an error: the schema, never the URL (it may carry a password). */
export const placeOf = (schema: string): string => `the Postgres schema ${schema}`;

const isMissing = (error: unknown): boolean => {
  const code = (error as { code?: string })?.code;
  // 42P01: no schema_migrations table; 3F000: no such schema.
  return code === "42P01" || code === "3F000";
};

/** The schema's version: the highest migration applied, or null when none is (no schema, or not set up yet). */
export async function versionOf(client: Pick<pg.ClientBase, "query">, schema: string): Promise<number | null> {
  schemaName(schema);
  try {
    const result = await client.query(`SELECT max(version) AS version FROM ${schema}.schema_migrations`);
    const version = result.rows[0]?.version;
    return version === null || version === undefined ? null : Number(version);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** A schema's version and its runner floor, as a runner and `agentrun-serve store-schema` read them. */
export interface SchemaState {
  /** The highest migration applied; null when none is (no schema, or not set up yet). */
  readonly version: number | null;
  /** The oldest schema version a runner's build must know to run on this schema: the highest migration applied that is
   *  breaking for runners (Migration.breaking), or LAST_UNMARKED and before; null when none is applied. */
  readonly runnerFloor: number | null;
}

/** `schema`'s version and runner floor (SchemaState), read without a lock or a write. A ledger an earlier server kept,
 *  with no runners_breaking column, has every version up to it unmarked: its floor is its version. */
export async function runnerFloorOf(client: Pick<pg.ClientBase, "query">, schema: string): Promise<SchemaState> {
  schemaName(schema);
  const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  try {
    const result = await client.query(`SELECT max(version) AS version, max(version) FILTER (WHERE runners_breaking OR version <= ${LAST_UNMARKED}) AS floor FROM ${schema}.schema_migrations`);
    return { version: number(result.rows[0]?.version), runnerFloor: number(result.rows[0]?.floor) };
  } catch (error) {
    if (isMissing(error)) return { version: null, runnerFloor: null };
    // 42703: undefined_column, a ledger from before the floor.
    if ((error as { code?: string })?.code !== "42703") throw error;
    const version = await versionOf(client, schema);
    return { version, runnerFloor: version };
  }
}

/** What a runner of a build that knows version `known` does on a schema at `state`: opens it, waits for its server to
 *  migrate it (behind), or is refused (none set up yet, or past the floor). */
export function runnerOn(state: SchemaState, known: number): "opens" | "waits" | "refused" {
  if (state.version === null) return "refused";
  if (state.version < known) return "waits";
  return (state.runnerFloor ?? state.version) <= known ? "opens" : "refused";
}

/** Refuses a runner of a build that knows `known` on `schema` at `state`, the way its open does: SchemaVersionUnknown when
 *  none is set up, StoreAwaitsServer's words left to the caller (behind), RunnerBelowFloor past the floor. */
export function refuseBelowFloor(schema: string, state: SchemaState, known: number): void {
  if (state.version !== null && state.version > known && (state.runnerFloor ?? state.version) > known) {
    throw new RunnerBelowFloor(placeOf(schema), state.version, known, state.runnerFloor ?? state.version);
  }
}

/** Removes the store in `schema` and everything in it, on its own connection: for a scratch store's cleanup (the conformance
 *  harness's world, the tests'), never a server's path. */
export async function dropPostgresSchema(url: string, schema: string): Promise<void> {
  schemaName(schema);
  const { default: postgres } = await import("pg");
  const client = new postgres.Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Makes `schema` (absent, under the migration lock). A role with no CREATE on the database is refused in words that say
 *  what to do: the schema made ahead of time, owned by this role, or CREATE granted. */
async function createSchema(client: pg.ClientBase, schema: string): Promise<void> {
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    // 42501: insufficient_privilege.
    if ((error as { code?: string })?.code !== "42501") throw error;
    throw new Error(`${placeOf(schema)} does not exist, and this role may not create it (no CREATE on the database): create the schema ahead of time, owned by this role, or grant this role CREATE on the database`, { cause: error });
  }
}

/** An applied migration whose recorded text is not this build's file of that version (edited, renumbered or renamed since
 *  it was applied): every open refuses the schema, the server's and a runner's, and so does `agentrun-serve migrate`. */
export class AppliedMigrationChanged extends Error {
  readonly name = "AppliedMigrationChanged";
}

/** A row of `<schema>.schema_migrations`, as read. */
export interface AppliedRow {
  readonly version: string | number;
  readonly name: string;
  readonly sha256: string;
}

/** What `schema`'s ledger says beside this build's migrations: read only, never a lock or a write (ledgerOf). */
export interface Ledger {
  /** The schema exists. */
  readonly exists: boolean;
  /** Its schema_migrations table exists. */
  readonly ledger: boolean;
  /** Every applied file in version order, including versions newer than this build. */
  readonly applied: readonly AppliedRow[];
  /** The highest version applied; null when none is. */
  readonly top: number | null;
  /** This build's files not applied yet, in order: none when the schema is at this build's version or ahead of it. */
  readonly pending: readonly Migration[];
  /** The applied files this build does not know (a later release's), each NNNN_name.sql, in order. */
  readonly unknown: readonly string[];
}

/** Refuses (AppliedMigrationChanged) the first of `applied` whose sha256 is not this build's file of that version. A
 *  version this build does not have is no refusal: it is a later release's (Ledger.unknown). */
export function refuseChanged(schema: string, applied: readonly AppliedRow[], migrations: readonly Migration[]): void {
  for (const [index, row] of applied.entries()) {
    // Pending files are a suffix. A hole below the highest version would silently skip a migration.
    if (Number(row.version) !== index + 1) throw new AppliedMigrationChanged(`${placeOf(schema)} has a gap or repeated version in schema_migrations at migration ${index + 1}`);
    const mine = migrations[index];
    // Both files named, the schema's and this build's, so a migration renamed or renumbered on one side is plain.
    if (mine && mine.sha256 !== row.sha256) {
      const file = (version: string | number, name: string, sha256: string) => `${String(version).padStart(4, "0")}_${name}.sql (sha256 ${sha256.slice(0, 12)})`;
      throw new AppliedMigrationChanged(`${placeOf(schema)} applied ${file(row.version, row.name, row.sha256)} where this build has ${file(mine.version, mine.name, mine.sha256)}: an applied migration is never edited, renumbered or renamed, a change is a new file`);
    }
  }
}

/** `schema`'s ledger beside `migrations` (Ledger), its applied files checked against this build's (refuseChanged). Reads
 *  only: the server's open with AGENTRUN_MIGRATE=off, a runner's open, `migrate --plan`, and migrate itself under its lock. */
export async function ledgerOf(client: Pick<pg.ClientBase, "query">, schema: string, migrations: readonly Migration[]): Promise<Ledger> {
  schemaName(schema);
  const known = migrations.at(-1)!.version;
  const { exists, ledger } = (await client.query<{ exists: boolean; ledger: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS exists, pg_catalog.to_regclass($1 || '.schema_migrations') IS NOT NULL AS ledger",
    [schema],
  )).rows[0]!;
  const applied = ledger ? (await client.query<AppliedRow>(`SELECT version, name, sha256 FROM ${schema}.schema_migrations ORDER BY version`)).rows : [];
  refuseChanged(schema, applied, migrations);
  const top = applied.length === 0 ? null : Number(applied.at(-1)!.version);
  return {
    exists, ledger, applied, top,
    pending: top !== null && top >= known ? [] : migrations.slice(top ?? 0),
    unknown: applied.filter((row) => Number(row.version) > known).map((row) => fileOf({ version: Number(row.version), name: row.name })),
  };
}

/** Check the ledger before reading optional columns. A missing-column error aborts a plan's transaction. */
export async function ledgerColumns(client: pg.ClientBase, schema: string): Promise<Set<string>> {
  const { rows } = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'schema_migrations'", [schema]);
  return new Set(rows.map(row => row.column_name));
}

/** Pending files in words: each named, or the first and the last and how many when there are more than PENDING_NAMED. */
const PENDING_NAMED = 8;
export function pendingWords(pending: readonly Migration[]): string {
  if (pending.length <= PENDING_NAMED) return pending.map(fileOf).join(", ");
  return `${pending.length} files, ${fileOf(pending[0]!)} to ${fileOf(pending.at(-1)!)}`;
}

/** A schema ahead of this build, in words: the versions this build does not know. */
export function newerSchemaWords(schema: string, top: number, known: number, unknown: readonly string[]): string {
  return `${placeOf(schema)} is at migration ${top}, ahead of this build's ${known}: a later release applied ${unknown.join(", ")}, which this build does not know`;
}

/** The setting that says whether the server applies pending migrations at its start: `auto` (the default) or `off`. */
export const MIGRATE_ENV = "AGENTRUN_MIGRATE";

/** Whether the server migrates the Postgres store at its start, from `env`'s AGENTRUN_MIGRATE: "auto" when unset or empty,
 *  else exactly "auto" or "off". Any other value is refused in words (a TypeError), so a typo never starts a server that
 *  migrates, or one that does not, against what was asked. */
export function migrateMode(env: NodeJS.ProcessEnv = process.env): "auto" | "off" {
  const given = env[MIGRATE_ENV]?.trim();
  if (!given) return "auto";
  if (given === "auto" || given === "off") return given;
  throw new TypeError(`${MIGRATE_ENV} is auto (the server applies pending migrations at its start, the default) or off (it applies none: run agentrun-serve migrate first), not ${JSON.stringify(given)}`);
}

/** A server with AGENTRUN_MIGRATE=off on a schema behind its build, or with none yet: it applies nothing and writes
 *  nothing. The words name the pending files and the command that applies them. */
export class StoreAwaitsMigration extends Error {
  readonly name = "StoreAwaitsMigration";
  readonly found: number | null;
  readonly known: number;
  readonly pending: readonly string[];
  constructor(schema: string, found: number | null, known: number, pending: readonly Migration[]) {
    super(`${placeOf(schema)} is ${found === null ? "not set up yet" : `at migration ${found}`}, and this build knows ${known}. ${MIGRATE_ENV}=off, so this server applies no migration: ${pending.length === 1 ? "pending is" : `pending are ${pending.length} files,`} ${pending.map(fileOf).join(", ")}. Apply them with this build's agentrun-serve migrate, given the server's AGENTRUN_STORE_URL and AGENTRUN_STORE_SCHEMA (agentrun-serve migrate --plan lists them and runs their checks first, writing nothing), then start the server again.`);
    this.found = found;
    this.known = known;
    this.pending = pending.map(fileOf);
  }
}

/** Applies every pending migration to `schema`, under the schema's migration lock, at `at` (ms). An
 *  applied file whose text changed since is refused (AppliedMigrationChanged); a schema ahead of this build has nothing
 *  pending, and nothing is written to it. Answers the version it leaves: this build's, or the schema's when it is ahead.
 *  `applied` is told the files this call applied, read under the lock (none when another process applied them first). */
export async function migrate(client: pg.ClientBase, schema: string, at: number, migrations: readonly Migration[] = migrationsIn(), warn?: (message: string) => void, limits = migrationLimits(), applied?: (files: readonly Migration[]) => void): Promise<number> {
  schemaName(schema);
  let warned = false;
  const warnOnce = warn ? (words: string): void => {
    if (warned) return;
    warned = true;
    warn(words);
  } : undefined;
  const committed: Migration[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      const version = await migrateOnce(client, schema, at, migrations, warnOnce, limits, committed);
      applied?.(committed);
      return version;
    } catch (error) {
      if (!(error instanceof MigrationLimitError && error.transient)) throw error;
      if (attempt >= limits.attempts) throw exhausted(error, limits);
      await sleep(limits.backoff);
    }
  }
}

async function migrateOnce(client: pg.ClientBase, schema: string, at: number, migrations: readonly Migration[], warn: ((message: string) => void) | undefined, limits: MigrationLimits, committed: Migration[]): Promise<number> {
  const known = migrations.at(-1)!.version;
  let step = "migration lock";
  const transaction = <T>(work: () => Promise<T>) => migrationTransaction(client, limits, "statement", () => `${placeOf(schema)}: ${step}`, work);
  async function prepare() {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext('migrate'))", [schema]);
    step = "migration ledger";
    const { exists, ledger, top, pending } = await ledgerOf(client, schema, migrations);
    // Ahead of this build (a later release migrated it; this is its rollback): nothing to apply, and nothing written. The
    // caller says so, once it knows whether it runs on it.
    if (top !== null && top > known) {
      return { pending, version: top };
    }
    const issues = migrationFindings(pending);
    if (issues.length > 0) {
      throw new MigrationLintError(`${placeOf(schema)} refuses pending migrations ${issues.join(" ")} No migration was applied.`);
    }
    // Postgres checks database CREATE privilege even with IF NOT EXISTS. A schema made ahead of time needs no CREATE.
    if (!exists) await createSchema(client, schema);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    if (!ledger) await client.query("CREATE TABLE schema_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, sha256 TEXT NOT NULL, applied_at BIGINT NOT NULL)");
    // Only take the ledger's ALTER lock if the column is missing. Runners read their floor from this ledger.
    const columns = ledger ? await ledgerColumns(client, schema) : undefined;
    if (!columns?.has("runners_breaking")) await client.query("ALTER TABLE schema_migrations ADD COLUMN runners_breaking BOOLEAN NOT NULL DEFAULT false");
    if (pending.length && !columns?.has("rollback_evidence")) await client.query("ALTER TABLE schema_migrations ADD COLUMN rollback_evidence TEXT");
    if (warn && top !== null && pending.length > 0) {
      const breaking = pending.filter((migration) => migration.version <= LAST_UNMARKED || (migration.breaking ?? marksBreaking(migration.sql)));
      if (breaking.length > 0) {
        const files = breaking.map(fileOf).join(", ");
        try {
          warn(`${placeOf(schema)} is at migration ${top} and is applying runner-breaking migrations ${files}: a runner from an earlier release can't use the store after this. To go back, restore a backup taken before this upgrade.`);
        } catch {
          // The notice is advisory.
        }
      }
    }
    return { pending, version: known };
  }

  const record = (m: Migration) => client.query(
    `INSERT INTO ${schema}.schema_migrations (version, name, sha256, applied_at, runners_breaking, rollback_evidence) VALUES ($1, $2, $3, $4, $5, $6)`,
    [m.version, m.name, m.sha256, at, m.breaking ?? marksBreaking(m.sql),
      m.version > LAST_BEFORE_COMPATIBLE ? rollbackEvidence(m, migrations, VALIDATED_AT_OPEN) : null]);

  // Keep ordinary files together. Before committing the first prefix, take the same lock at
  // session scope too. Even a migrator using only the old transaction lock must wait throughout.
  let sessionLock = false;
  let failure: unknown;
  let remaining: readonly Migration[] | undefined;
  try {
    for (;;) {
      const batch = await transaction(async () => {
        if (remaining) await client.query(`SET LOCAL search_path TO ${schema}`);
        const { pending, version } = remaining ? { pending: remaining, version: known } : await prepare();
        for (const [i, migration] of pending.entries()) {
          if (migration.check !== undefined) {
            step = fileOf(migration).replace(/\.sql$/, ".check.sql");
            const refusals = (await client.query(migration.check)).rows.map((row: { refusal?: unknown }) => String(row.refusal));
            if (refusals.length > 0) throw new Error(`${placeOf(schema)} cannot take migration ${fileOf(migration)}: ${refusals.join("; ")}`);
          }
          step = fileOf(migration);
          const index = concurrentIndex(migration);
          if (index) {
            if (!sessionLock) {
              sessionLock = true;
              await client.query("SELECT pg_advisory_lock(hashtext($1), hashtext('migrate'))", [schema]);
            }
            return { files: pending.slice(0, i), build: { index, migration, rest: pending.slice(i + 1) }, version };
          }
          await client.query(migration.sql);
          await record(migration);
        }
        return { files: pending, version };
      });
      committed.push(...batch.files);
      if (!batch.build) return batch.version;
      const { index, migration, rest } = batch.build;
      // Validate without the prefix's table locks, still under the migration lock. A retry after
      // a crash between COMMIT and validation can have an empty prefix and outstanding checks.
      const left = await validateChecks(client, schema, VALIDATED_AT_OPEN, limits);
      if (left.length) throw new Error(`${step} cannot proceed until validation succeeds. ${left.join(" ")}`);
      await buildIndex(client, schema, index, limits, step);
      await transaction(async () => {
        if (await indexState(client, schema, index) !== "valid") throw new Error(`${step}: expected a valid matching index in ${schema}`);
        await client.query(`UPDATE ${schema}.store_meta SET schema_version = $1 WHERE singleton = 1`, [migration.version]);
        await record(migration);
      });
      committed.push(migration);
      if (!rest.length) return known;
      remaining = rest;
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (sessionLock) {
      try {
        const result = await answered(client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext('migrate')) AS released", [schema]),
          ROLLBACK_ANSWER_MS, "releasing the migration lock");
        if (!result.rows[0]?.released) throw new Error("migration lock was not held");
      } catch (error) {
        throw cleanupFailure(`${placeOf(schema)}: migration lock release unconfirmed`, failure, error);
      }
    }
  }
}

/** The constraints a migration adds NOT VALID for the server to validate once its transaction has committed
 *  (validateChecks), each by its table and name. Only these: a constraint any other migration, or a person, leaves NOT
 *  VALID on purpose is never validated or warned on. */
export const VALIDATED_AT_OPEN: readonly { readonly table: string; readonly name: string }[] = [
  // 0041_run_attempts_died.sql
  { table: "run_attempts", name: "run_attempts_died_check" },
  // 0042_run_attempts_fault.sql
  { table: "run_attempts", name: "run_attempts_fault_check" },
  // 0046_runner_relay_pair.sql
  { table: "runners", name: "runners_relay_pair" },
];

/** SQLSTATE of a lock not granted within lock_timeout, and of a statement its role may not run (VALIDATE CONSTRAINT
 *  needs the table's owner). */
const LOCK_NOT_AVAILABLE = "55P03";
const INSUFFICIENT_PRIVILEGE = "42501";

/** Read only the registered constraints still awaiting validation, in the caller's transaction. */
export async function pendingValidations(client: pg.ClientBase, schema: string, checks: readonly { readonly table: string; readonly name: string }[] = VALIDATED_AT_OPEN) {
  const { rows } = await client.query<{ table: string; name: string }>(
    "SELECT t.relname AS table, c.conname AS name FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND NOT c.convalidated AND c.conname = ANY($2::text[]) ORDER BY t.relname, c.conname",
    [schema, checks.map(({ name }) => name)],
  );
  return rows.filter(({ table, name }) => checks.some((check) => check.table === table && check.name === name));
}

/** Validates each constraint of `checks` (VALIDATED_AT_OPEN) still NOT VALID in `schema`, each in its own statement, on
 *  `client`: the server's own migrating connection, after migrate's transaction committed (store.ts openPostgresStore),
 *  never a runner's. VALIDATE CONSTRAINT reads the table's rows under SHARE UPDATE EXCLUSIVE, which no
 *  claim, release or other row write waits on, where inside migrate's transaction the ALTER that added it would still hold
 *  ACCESS EXCLUSIVE over the scan. A constraint NOT VALID still binds every write, so one left so is no fault of the open:
 *  its lock not granted within lock_timeout (55P03), its role not the table's owner (42501), or any other refusal, is one
 *  warning naming it, and the open goes on; the next open tries again. Answers those warnings' words. */
export async function validateChecks(client: pg.ClientBase, schema: string, checks: readonly { readonly table: string; readonly name: string }[] = VALIDATED_AT_OPEN, limits = migrationLimits()): Promise<string[]> {
  schemaName(schema);
  if (checks.length === 0) return [];
  const pending = await migrationTransaction(client, limits, "validation", () => `${placeOf(schema)}: finding checks to validate`,
    () => pendingValidations(client, schema, checks));
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const left: string[] = [];
  for (const { table, name } of pending) {
    const statement = `ALTER TABLE ${schema}.${quoted(table)} VALIDATE CONSTRAINT ${quoted(name)}`;
    try {
      await migrationTransaction(client, limits, "validation", () => `${table}.${name}`, () => client.query(statement));
    } catch (error) {
      if (error instanceof SetupTransactionUncertain) throw error;
      const code = sqlstate(error instanceof MigrationLimitError ? error.cause : error);
      const why = code === LOCK_NOT_AVAILABLE
        ? `its lock was not granted within lock_timeout (${(error as Error).message})`
        : code === INSUFFICIENT_PRIVILEGE
        ? `the server's role does not own ${table}, and only its owner may validate it (${(error as Error).message}); the owner can run: ${statement}`
        : (error as Error).message;
      left.push(`${placeOf(schema)}: ${table}.${name} stays NOT VALID until the server's next open (it binds every write still): ${why}`);
    }
  }
  return left;
}
