// `agentrun-serve migrate [--plan] [--json] [--data DIR]`: the Postgres store's migrations as a deploy step of their own, ahead of
// the server's start (which then runs with AGENTRUN_MIGRATE=off and applies none). The store is the one the server opens
// (store/open.ts: AGENTRUN_STORE_URL's Postgres, in AGENTRUN_STORE_SCHEMA), and its URL is never printed. It takes no
// owner lock: the server of the release before may keep serving while this applies, since every migration from here on
// works with the release before it.
//
// --plan uses a single read-only snapshot. It lists pending files and their SQL on a clean plan, refuses an applied file whose
// text is not this build's and a pending one the migration policy refuses (as migrate would), runs each pending file's check
// (NNNN_name.check.sql) and prints each refusal. Each check goes as one statement (the extended protocol, which refuses
// more), so none can end the transaction and write after it. A check that cannot run on the schema as it is now (it reads
// what an earlier pending file makes, or ran past its time) is printed as not checked, and fails the plan: the plan
// passes only when every check ran. On a store not set up yet no check runs (no table has a row), and the plan says so.
// It names the pending files written before the rule that a migration works with the release before it (0044 and
// before): the servers and runners of that release stop before migrate applies them.
// Without --plan it applies the pending files with the server's own migrate() (the migration lock,
// checksums, the lint and the checks), then validates the checks a migration added NOT VALID (validateChecks), as the
// server's open does, and prints the files it applied (none when another migrate applied them first).
//
// Exit 0 once planned with no refusal and every check run, or applied; 1 on a refusal or a check not run, or when the
// store could not be read or migrated; 2 for bad arguments, or a store that is not Postgres (the SQLite store's server
// upgrades it at its start: store/open.ts). With --json, exit 3 if final validation remains, even on a retry with no
// pending files. Unvalidated checks before a concurrent index stop that migration (exit 1).
// The server with AGENTRUN_MIGRATE=off never retries validation.
import { parseArgs } from "node:util";
import type pg from "pg";
import { concurrentIndex, indexState } from "./postgres/concurrent-index.js";
import { SCHEMA_NAME, STORE_CONNECT_TIMEOUT_MS } from "./postgres/connection.js";
import {
  fileOf, LAST_BEFORE_COMPATIBLE, ledgerColumns, ledgerOf, migrate, type Migration, migrationFindings,
  migrationsIn, newerSchemaWords, pendingValidations, pendingWords, placeOf, runnerFloorOf, VALIDATED_AT_OPEN, validateChecks,
} from "./postgres/migrate.js";
import { migrationLimits, type MigrationLimits } from "./postgres/migration-limits.js";
import { digest, verifyRollback, type Rollback } from "./postgres/migration-rollback.js";
import { storeTarget } from "./open.js";

/** What `migrate --plan` found: the schema's version beside this build's, what is pending, and what would refuse it. */
export interface MigrationPlan {
  /** The schema's version now; null when none is set up. */
  readonly version: number | null;
  /** The version this build knows. */
  readonly build: number;
  readonly runnerFloor: number | null;
  readonly ledgerSha256: string;
  readonly buildSha256: string;
  readonly rollback?: Rollback;
  readonly validationPending: readonly { readonly table: string; readonly name: string }[];
  /** SQL for a passing plan only, in application order. */
  readonly sql: readonly { readonly file: string; readonly sha256: string; readonly sql: string }[];
  /** This build's files not applied yet, in order. */
  readonly pending: readonly string[];
  /** Applied files this build does not know (a later release's). */
  readonly unknown: readonly string[];
  /** Each refusal by its file. */
  readonly refusals: readonly { readonly file: string; readonly refusal: string }[];
  /** Checks that could not run on the schema as it is now, and why: migrate runs each after the files before it. */
  readonly unchecked: readonly { readonly file: string; readonly why: string }[];
  /** Checks not run because the store is not set up yet: no table has a row for one to refuse. */
  readonly skipped: readonly string[];
  /** Pending files written before the rule that a migration works with the release before it (LAST_BEFORE_COMPATIBLE and
   *  before): that release's servers and runners stop before migrate applies them. */
  readonly beforeCompatible: readonly string[];
}

/** The plan for `schema` on `client`, in one READ ONLY transaction rolled back at its end: nothing is written, whatever a
 *  check's text says. Postgres refuses a write in it (25006); each check goes as one statement on the extended protocol,
 *  so a COMMIT and a write after it in one check are refused together (42601), and a check that is a COMMIT alone ends
 *  the transaction, whose savepoint is then gone, so the plan throws before any other statement. Each check runs under a
 *  savepoint, so one that fails leaves the next to run. An applied file whose text is not this build's is thrown
 *  (AppliedMigrationChanged), as migrate throws it. */
export async function planMigrations(client: pg.ClientBase, schema: string, migrations: readonly Migration[] = migrationsIn(), limits: MigrationLimits = migrationLimits()): Promise<MigrationPlan> {
  const build = migrations.at(-1)!.version;
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)", [String(limits.lock), String(limits.statement)]);
    const { top, pending, unknown, applied } = await ledgerOf(client, schema, migrations);
    const columns = top === null ? undefined : await ledgerColumns(client, schema);
    const runnerFloor = columns?.has("runners_breaking") ? (await runnerFloorOf(client, schema)).runnerFloor : top;
    const validationPending = await pendingValidations(client, schema);
    const rollback = unknown.length && columns?.has("rollback_evidence") && runnerFloor !== null && runnerFloor <= build && !validationPending.length
      ? await verifyRollback(client, schema, applied, migrations, VALIDATED_AT_OPEN) : undefined;
    const refusals: { file: string; refusal: string }[] = [];
    const unchecked: { file: string; why: string }[] = [];
    // The migration policy migrate applies before any pending SQL (migrationFindings): each finding a refusal of its file.
    for (const migration of pending) {
      for (const finding of migrationFindings([migration])) refusals.push({ file: fileOf(migration), refusal: `the migration policy refuses it: ${finding}` });
      const index = concurrentIndex(migration);
      if (index && await indexState(client, schema, index) === "different") {
        refusals.push({ file: fileOf(migration), refusal: `${schema}.${index.name} has a different definition` });
      }
    }
    // As migrate runs them: unqualified names are the store's. A store with no schema yet has no rows for a check to read.
    await client.query(`SET LOCAL search_path TO ${schema}`);
    const checkFile = (migration: Migration): string => fileOf(migration).replace(/\.sql$/, ".check.sql");
    const skipped = top === null ? pending.filter((migration) => migration.check !== undefined).map(checkFile) : [];
    for (const migration of top === null ? [] : pending) {
      if (migration.check === undefined) continue;
      const file = checkFile(migration);
      // Before 0020 there is no runners table. The only possible relay rows are
      // 0019's runner_relays, where both fields are NOT NULL. Apply always
      // runs the check after the rename, even when upgrading from those builds.
      if (top !== null && top < 20 && file === "0046_runner_relay_pair.check.sql") continue;
      await client.query("SAVEPOINT agentrun_plan_check");
      let rows: { refusal?: unknown }[];
      try {
        ({ rows } = await client.query<{ refusal?: unknown }>({ text: migration.check, queryMode: "extended" } as pg.QueryConfig));
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT agentrun_plan_check");
        unchecked.push({ file, why: (error as Error)?.message ?? String(error) });
        continue;
      }
      // Throws when the check ended the transaction (its savepoint gone with it): the plan stops there.
      await client.query("RELEASE SAVEPOINT agentrun_plan_check");
      for (const row of rows) refusals.push({ file: fileOf(migration), refusal: String(row.refusal) });
    }
    const beforeCompatible = top === null ? [] : pending.filter((migration) => migration.version <= LAST_BEFORE_COMPATIBLE).map(fileOf);
    const sql = refusals.length || unchecked.length ? [] : pending.map((m) => ({ file: fileOf(m), sha256: m.sha256, sql: m.sql }));
    return {
      version: top, build, runnerFloor, ledgerSha256: digest(applied), buildSha256: digest(migrations),
      pending: pending.map(fileOf), sql, unknown, refusals, unchecked, skipped, beforeCompatible, validationPending,
      ...(rollback && { rollback }),
    };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

// Only release metadata and shipped SQL. Check results, database errors and names from a later ledger can carry
// private data. Identify the checks by file and later versions by number.
function jsonPlan(plan: MigrationPlan) {
  return {
    formatVersion: 1, supportsNewerSchema: true, version: plan.version, runnerFloor: plan.runnerFloor, build: plan.build,
    ledgerSha256: plan.ledgerSha256, buildSha256: plan.buildSha256, pending: plan.pending, sql: plan.sql,
    unknown: plan.unknown.map((_, i) => plan.build + i + 1), beforeCompatible: plan.beforeCompatible,
    refusals: plan.refusals.map(({ file }) => file), unchecked: plan.unchecked.map(({ file }) => file),
    skipped: plan.skipped, validationPending: plan.validationPending,
    ...(plan.rollback && { rollback: plan.rollback }),
  };
}

/** The plan in words, a line each: what `migrate --plan` prints. */
export function planLines(schema: string, plan: MigrationPlan): string[] {
  const at = plan.version === null ? "is not set up yet" : `is at migration ${plan.version}`;
  const lines = [`${placeOf(schema)} ${at}; this build knows ${plan.build}.`];
  if (plan.version !== null && plan.version > plan.build) lines.push(`${newerSchemaWords(schema, plan.version, plan.build, plan.unknown)}.`);
  if (plan.pending.length === 0) lines.push("Nothing to apply.");
  else lines.push(`Pending (${plan.pending.length}):`, ...plan.pending.map((file) => `  ${file}`));
  if (plan.skipped.length > 0) lines.push(`Checks not run, the store not set up yet (no table has a row to refuse): ${plan.skipped.join(", ")}.`);
  if (plan.beforeCompatible.length > 0) lines.push(`Written before migrations worked with the release before them: ${plan.beforeCompatible.join(", ")}. Stop that release's servers and runners before agentrun-serve migrate applies them.`);
  for (const { file, why } of plan.unchecked) lines.push(`Not checked: ${file}: ${why}. migrate checks it after the preceding files.`);
  for (const { file, refusal } of plan.refusals) lines.push(`Refused: ${file}: ${refusal}`);
  for (const { table, name } of plan.validationPending) lines.push(`Awaiting validation: ${table}.${name}. Run agentrun-serve migrate to retry.`);
  for (const { file, sql } of plan.sql) lines.push(`SQL for ${file}:\n${sql}`);
  if (plan.pending.length > 0) {
    const refused = plan.refusals.length === 0 ? "" : `${plan.refusals.length} refusal${plan.refusals.length === 1 ? "" : "s"}: resolve before applying.`;
    const unrun = plan.unchecked.length === 0 ? "" : `${plan.unchecked.length} check${plan.unchecked.length === 1 ? "" : "s"} not run: this plan cannot say agentrun-serve migrate applies these.`;
    lines.push(refused || unrun ? [refused, unrun].filter(Boolean).join(" ") : "No refusal: agentrun-serve migrate applies these.");
  }
  return lines;
}

/** The longest wait a Node timer keeps (ms): a longer one fires at once. */
const TIMER_MAX_MS = 2_147_483_647;

/** How long the command waits for an answer other than a concurrent build (ms): past the ordinary statement and lock limits
 *  (migrationLimits), so it fires only for a database that took the connection and went silent, and fails the command
 *  instead of holding the deploy. At most a Node timer's longest wait, which a limit near its own maximum reaches. */
export const answerMs = (limits: MigrationLimits): number => Math.min(TIMER_MAX_MS, Math.max(limits.lock, limits.statement, limits.validation) + 10_000);

async function connect(url: string, plan: boolean, limits: MigrationLimits): Promise<pg.Client> {
  const { default: postgres } = await import("pg");
  const client = new postgres.Client({
    connectionString: url,
    connectionTimeoutMillis: STORE_CONNECT_TIMEOUT_MS,
    application_name: plan ? "agentrun-migrate-plan" : "agentrun-migrate",
    query_timeout: answerMs(limits),
  });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

/** `read` in a READ ONLY transaction of its own, under the migration's lock and statement limits, rolled back: a read of
 *  the ledger outside migrate's own transaction (its version before, the versions it does not know after) never waits
 *  on a lock past AGENTRUN_STORE_MIGRATION_LOCK_MS. */
async function boundedRead<T>(client: pg.ClientBase, limits: MigrationLimits, read: () => Promise<T>): Promise<T> {
  await client.query("BEGIN TRANSACTION READ ONLY");
  try {
    await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)", [String(limits.lock), String(limits.statement)]);
    return await read();
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

/** `agentrun-serve migrate [--plan] [--json] [--data DIR]`: the exit code (the file's head). `url`: the store's URL, for a test;
 *  by default this process's AGENTRUN_STORE_URL secret. */
export async function migrateMain(argv: readonly string[], defaultDataDir: string, usage: string, env: NodeJS.ProcessEnv = process.env, url?: string): Promise<number> {
  let data: string | undefined;
  let plan: boolean | undefined;
  let json: boolean | undefined;
  try {
    ({ data, plan, json } = parseArgs({ args: [...argv], options: {
      data: { type: "string" }, plan: { type: "boolean" }, json: { type: "boolean" },
    } }).values);
  } catch (error) {
    console.error(`agentrun-serve migrate: ${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  let target;
  let limits;
  try {
    target = url === undefined ? storeTarget(data ?? defaultDataDir, env) : storeTarget(data ?? defaultDataDir, env, url);
    if (target.kind === "postgres" && !SCHEMA_NAME.test(target.schema)) {
      throw new TypeError("AGENTRUN_STORE_SCHEMA must be 1 to 63 lowercase letters, digits or underscores and cannot start with a digit.");
    }
    limits = migrationLimits(env);
  } catch (error) {
    console.error(`agentrun-serve migrate: ${(error as Error).message}`);
    return 2;
  }
  if (target.kind !== "postgres") {
    console.error("agentrun-serve migrate: the store is SQLite (no AGENTRUN_STORE_URL), which has no migrate step: its server upgrades it at its start, after a snapshot of the file. Set AGENTRUN_STORE_URL to the Postgres store to migrate.");
    return 2;
  }
  const { schema } = target;
  const migrations = migrationsIn();
  const known = migrations.at(-1)!.version;
  let client: pg.Client | undefined;
  try {
    client = await connect(target.url, plan === true, limits);
    if (plan) {
      const found = await planMigrations(client, schema, migrations, limits);
      if (json) console.log(JSON.stringify(jsonPlan(found)));
      else for (const line of planLines(schema, found)) console.log(line);
      return found.refusals.length === 0 && found.unchecked.length === 0 ? 0 : 1;
    }
    const warn = (words: string) => {
      if (!json) console.error(`agentrun-serve migrate: ${words}`);
    };
    // What this process applied, read under the migration lock: none when another migrate applied them first.
    let applied: readonly Migration[] = [];
    const found = await migrate(client, schema, Date.now(), migrations, warn, limits, (files) => (applied = files));
    const left = await validateChecks(client, schema, undefined, limits);
    if (json) {
      // Report current catalog state, even if a concurrent migrate completed a check that this one could not.
      const validationPending = await boundedRead(client, limits, () => pendingValidations(client!, schema));
      console.log(JSON.stringify({ formatVersion: 1, version: found, build: known, applied: applied.map(fileOf), validationPending }));
      return validationPending.length ? 3 : 0;
    }
    for (const words of left) warn(words);
    if (found > known) warn(`${newerSchemaWords(schema, found, known, (await boundedRead(client, limits, () => ledgerOf(client!, schema, migrations))).unknown)}.`);
    console.log(applied.length === 0
      ? `${placeOf(schema)} is at migration ${found}; this build knows ${known}. Nothing to apply.`
      : `${placeOf(schema)} is at migration ${found}: applied ${pendingWords(applied)}.`);
    return 0;
  } catch (error) {
    // Never the URL: a connection error's own words name the host at most.
    // A prefix may already have committed before a concurrent index build.
    console.error(json ? "agentrun-serve migrate: could not verify the store. Inspect a fresh plan before retrying."
      : `agentrun-serve migrate: ${(error as Error)?.message ?? String(error)}`);
    return 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}
