// `agentrun-serve migrate [--plan] [--data DIR]`: the Postgres store's migrations as a deploy step of their own, ahead of
// the server's start (which then runs with AGENTRUN_MIGRATE=off and applies none). The store is the one the server opens
// (store/open.ts: AGENTRUN_STORE_URL's Postgres, in AGENTRUN_STORE_SCHEMA), and its URL is never printed. It takes no
// owner lock: the server of the release before may keep serving while this applies, since every migration from here on
// works with the release before it.
//
// --plan reads and writes nothing, in one READ ONLY transaction: it lists the pending files, refuses an applied file whose
// text is not this build's and a pending one the migration policy refuses (as migrate would), runs each pending file's check
// (NNNN_name.check.sql) and prints each refusal. A check that cannot run on the schema as it is now (it reads what an
// earlier pending file makes) is printed as not run: migrate runs it after that file, and refuses then, applying nothing.
// Without --plan it applies the pending files with the server's own migrate() (one transaction, the migration lock,
// checksums, the lint and the checks), then validates the checks a migration added NOT VALID (validateChecks), as the
// server's open does.
//
// Exit 0 once planned with no refusal, or applied; 1 on a refusal, or when the store could not be read or migrated; 2 for
// bad arguments, or a store that is not Postgres (the SQLite store's server upgrades it at its start: store/open.ts).
import { parseArgs } from "node:util";
import type pg from "pg";
import { STORE_CONNECT_TIMEOUT_MS } from "./postgres/connection.js";
import { fileOf, ledgerOf, migrate, type Migration, migrationFindings, migrationsIn, newerSchemaWords, pendingWords, placeOf, validateChecks, versionOf } from "./postgres/migrate.js";
import { migrationLimits, type MigrationLimits } from "./postgres/migration-limits.js";
import { storeTarget } from "./open.js";

/** What `migrate --plan` found: the schema's version beside this build's, what is pending, and what would refuse it. */
export interface MigrationPlan {
  /** The schema's version now; null when none is set up. */
  readonly version: number | null;
  /** The version this build knows. */
  readonly build: number;
  /** This build's files not applied yet, in order. */
  readonly pending: readonly string[];
  /** Applied files this build does not know (a later release's). */
  readonly unknown: readonly string[];
  /** Why migrate would apply nothing: each refusal, by its file. */
  readonly refusals: readonly { readonly file: string; readonly refusal: string }[];
  /** Checks that could not run on the schema as it is now, and why: migrate runs each after the files before it. */
  readonly unchecked: readonly { readonly file: string; readonly why: string }[];
}

/** The plan for `schema` on `client`, in one READ ONLY transaction rolled back at its end: nothing is written, whatever a
 *  check's text says (Postgres refuses a write in it, 25006, and that check is reported as not run). Each check runs under
 *  a savepoint, so one that fails leaves the next to run. An applied file whose text is not this build's is thrown
 *  (AppliedMigrationChanged), as migrate throws it. */
export async function planMigrations(client: pg.ClientBase, schema: string, migrations: readonly Migration[] = migrationsIn(), limits: MigrationLimits = migrationLimits()): Promise<MigrationPlan> {
  const build = migrations.at(-1)!.version;
  await client.query("BEGIN TRANSACTION READ ONLY");
  try {
    await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)", [String(limits.lock), String(limits.statement)]);
    const { top, pending, unknown } = await ledgerOf(client, schema, migrations);
    const refusals: { file: string; refusal: string }[] = [];
    const unchecked: { file: string; why: string }[] = [];
    // The migration policy migrate applies before any pending SQL (migrationFindings): each finding a refusal of its file.
    for (const migration of pending) {
      for (const finding of migrationFindings([migration])) refusals.push({ file: fileOf(migration), refusal: `the migration policy refuses it: ${finding}` });
    }
    // As migrate runs them: unqualified names are the store's. A store with no schema yet has no rows for a check to read.
    await client.query(`SET LOCAL search_path TO ${schema}`);
    for (const migration of top === null ? [] : pending) {
      if (migration.check === undefined) continue;
      const file = fileOf(migration).replace(/\.sql$/, ".check.sql");
      await client.query("SAVEPOINT agentrun_plan_check");
      try {
        const { rows } = await client.query<{ refusal?: unknown }>(migration.check);
        for (const row of rows) refusals.push({ file: fileOf(migration), refusal: String(row.refusal) });
        await client.query("RELEASE SAVEPOINT agentrun_plan_check");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT agentrun_plan_check");
        unchecked.push({ file, why: (error as Error)?.message ?? String(error) });
      }
    }
    return { version: top, build, pending: pending.map(fileOf), unknown, refusals, unchecked };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

/** The plan in words, a line each: what `migrate --plan` prints. */
export function planLines(schema: string, plan: MigrationPlan): string[] {
  const at = plan.version === null ? "is not set up yet" : `is at migration ${plan.version}`;
  const lines = [`${placeOf(schema)} ${at}; this build knows ${plan.build}.`];
  if (plan.version !== null && plan.version > plan.build) lines.push(`${newerSchemaWords(schema, plan.version, plan.build, plan.unknown)}.`);
  if (plan.pending.length === 0) lines.push("Nothing to apply.");
  else lines.push(`Pending (${plan.pending.length}):`, ...plan.pending.map((file) => `  ${file}`));
  for (const { file, why } of plan.unchecked) lines.push(`Not checked: ${file}: ${why}. migrate runs it after the files before it, and refuses then, applying nothing.`);
  for (const { file, refusal } of plan.refusals) lines.push(`Refused: ${file}: ${refusal}`);
  if (plan.pending.length > 0) lines.push(plan.refusals.length === 0 ? "No refusal: agentrun-serve migrate applies these." : `${plan.refusals.length} refusal${plan.refusals.length === 1 ? "" : "s"}: agentrun-serve migrate would apply nothing.`);
  return lines;
}

/** How long the command waits for any one answer from the database (ms): past every limit a statement or a lock has
 *  (migrationLimits), so it fires only for a database that took the connection and went silent, and fails the command
 *  instead of holding the deploy. */
export const answerMs = (limits: MigrationLimits): number => Math.max(limits.lock, limits.statement, limits.validation) + 10_000;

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

/** `agentrun-serve migrate [--plan] [--data DIR]`: the exit code (the file's head). `url`: the store's URL, for a test;
 *  by default this process's AGENTRUN_STORE_URL secret. */
export async function migrateMain(argv: readonly string[], defaultDataDir: string, usage: string, env: NodeJS.ProcessEnv = process.env, url?: string): Promise<number> {
  let data: string | undefined;
  let plan: boolean | undefined;
  try {
    ({ data, plan } = parseArgs({ args: [...argv], options: { data: { type: "string" }, plan: { type: "boolean" } } }).values);
  } catch (error) {
    console.error(`agentrun-serve migrate: ${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  let target;
  let limits;
  try {
    target = url === undefined ? storeTarget(data ?? defaultDataDir, env) : storeTarget(data ?? defaultDataDir, env, url);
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
      for (const line of planLines(schema, found)) console.log(line);
      return found.refusals.length === 0 ? 0 : 1;
    }
    const before = await boundedRead(client, limits, () => versionOf(client!, schema));
    const warn = (words: string) => console.error(`agentrun-serve migrate: ${words}`);
    const found = await migrate(client, schema, Date.now(), migrations, warn, limits);
    const left = await validateChecks(client, schema, undefined, limits);
    for (const words of left) warn(words);
    if (found > known) warn(`${newerSchemaWords(schema, found, known, (await boundedRead(client, limits, () => ledgerOf(client!, schema, migrations))).unknown)}.`);
    const applied = found > known ? [] : migrations.slice(before ?? 0, found);
    console.log(applied.length === 0
      ? `${placeOf(schema)} is at migration ${found}; this build knows ${known}. Nothing to apply.`
      : `${placeOf(schema)} is at migration ${found}: applied ${pendingWords(applied)}.`);
    return 0;
  } catch (error) {
    // Never the URL: a connection error's own words name the host at most.
    // migrate's own words say whether anything was applied (one transaction: nothing, unless its commit is uncertain).
    console.error(`agentrun-serve migrate: ${(error as Error)?.message ?? String(error)}`);
    return 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}
