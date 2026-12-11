// `agentrun-serve store-schema [--data DIR]`: the live store's schema version and runner floor, beside the version this
// build knows, as one line of JSON, for a deploy pipeline's skew guard. It reads, and nothing else: no owner lock, no
// migration, no schema made, no runner presence. The store is the one the server and a runner open (store/open.ts:
// Postgres when AGENTRUN_STORE_URL names one, in AGENTRUN_STORE_SCHEMA; else SQLite in --data), and its URL is never
// printed. Exit 0 once read (whatever it says), 1 when the store could not be read, 2 for bad arguments. `--build` reads no
// store: it prints the versions this build knows, `{"build":{"postgres":N,"sqlite":M}}`, for a label an image build stamps.
//
// What the line says, run with the build about to be deployed:
//   schema       the store's version now (null: none set up yet)
//   runnerFloor  the oldest version a runner's build must know to run on it (null: none set up yet)
//   build        the version this build knows
//   server       what this build's server does at its start: "sets up", "opens", "migrates", or "refuses". On Postgres it
//                opens a store ahead of this build (a rollback across additive migrations) while the runner floor is at
//                most this build's version, and refuses one past it; with AGENTRUN_MIGRATE=off it refuses a store behind
//                this build, or none, which `agentrun-serve migrate` brings to it. On SQLite it refuses a store ahead of it,
//                and any store with AGENTRUN_MIGRATE=off. An AGENTRUN_MIGRATE that is neither auto nor off fails the read
//                (exit 1), as it stops the server's start.
//   runner       what this build's runner does: "opens", "waits" (for the server to migrate), or "refused" (none set up,
//                or the floor is above this build)
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { migrateMode, migrationsIn, runnerFloorOf, runnerOn, type SchemaState } from "./postgres/migrate.js";
import { STORE_CONNECT_TIMEOUT_MS } from "./postgres/connection.js";
import { storePlace, storeTarget, type StoreTarget } from "./open.js";
import { SCHEMA_VERSION } from "./schema.js";
import { earlierVersionIn, runnerWaitsFor, SQLITE_UPGRADES, STORE_FILE } from "./sqlite/store.js";

/** The line `agentrun-serve store-schema` prints. */
export interface StoreSchemaReport {
  readonly store: StoreTarget["kind"];
  /** Where the store is, in words: the SQLite file, or the Postgres schema (never its URL). */
  readonly where: string;
  readonly schema: number | null;
  readonly runnerFloor: number | null;
  readonly build: number;
  readonly server: "sets up" | "opens" | "migrates" | "refuses";
  readonly runner: "opens" | "waits" | "refused";
}

/** What a build that knows `build` does with a store at `state`, on `kind`. `earlier`: the data directory holds an earlier
 *  version's files (SQLite only), which this build's server refuses to start beside (StoreFromEarlierVersion). `awaits`:
 *  on SQLite at this build's version, a column this build's runner needs that the file lacks (SQLITE_RUNNER_NEEDS), which
 *  its server adds at its start: the runner waits for it, as openSqliteStore makes it. `migrating`: the server's
 *  AGENTRUN_MIGRATE (migrateMode): off makes it refuse a Postgres store behind it, or none, and any SQLite store. */
export function storeSchemaReport(target: StoreTarget, state: SchemaState, build: number, earlier = false, awaits = false, migrating: "auto" | "off" = "auto"): StoreSchemaReport {
  const { version } = state;
  const postgres = target.kind === "postgres";
  const off = postgres && migrating === "off";
  // A SQLite server refuses AGENTRUN_MIGRATE=off whatever its store holds (store/open.ts openStore).
  const server: StoreSchemaReport["server"] = earlier || (!postgres && migrating === "off")
    ? "refuses"
    : version === null ? (off ? "refuses" : "sets up")
    : version === build ? "opens"
    : version > build ? (postgres && (state.runnerFloor ?? version) <= build ? "opens" : "refuses")
    : off ? "refuses" : postgres || SQLITE_UPGRADES.has(version) ? "migrates" : "refuses";
  // A SQLite runner opens only its own version: its floor is the version (sqlite/store.ts schemaState).
  // On SQLite a runner waits only for a version its server upgrades in place (SQLITE_UPGRADES), and refuses any other
  // earlier one.
  const runner = target.kind === "sqlite" && version !== null && version < build && !SQLITE_UPGRADES.has(version)
    ? "refused"
    : awaits && version === build ? "waits" : runnerOn(target.kind === "sqlite" ? { version, runnerFloor: version } : state, build);
  return { store: target.kind, where: storePlace(target), schema: version, runnerFloor: state.runnerFloor, build, server, runner };
}

/** The SQLite store's version in `dataDir`, read-only: null when there is no file, or no schema in it; and whether a
 *  runner of this build would wait for its server to add a column (SQLITE_RUNNER_NEEDS). */
async function sqliteState(dataDir: string): Promise<SchemaState & { readonly awaits: boolean }> {
  const file = join(dataDir, STORE_FILE);
  if (!existsSync(file)) return { version: null, runnerFloor: null, awaits: false };
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  try {
    const table = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'store_meta'").get();
    const row = table ? (db.prepare("SELECT schema_version FROM store_meta WHERE singleton = 1").get() as { schema_version?: number } | undefined) : undefined;
    const version = row?.schema_version ?? null;
    const columnsOf = (name: string) => new Set((db.prepare("SELECT name FROM pragma_table_info(?)").all(name) as { name: string }[]).map((column) => column.name));
    const awaits = version !== null && (await runnerWaitsFor(columnsOf)) !== undefined;
    return { version, runnerFloor: version, awaits };
  } finally {
    db.close();
  }
}

/** How long the read waits on Postgres (ms): for a lock (a server migrating holds the ledger's), for its one statement, and
 *  for any answer at all (a database that took the connection and went silent). Past one, the read fails: exit 1. */
export const STORE_SCHEMA_LOCK_MS = 2_000;
export const STORE_SCHEMA_STATEMENT_MS = 5_000;
export const STORE_SCHEMA_ANSWER_MS = 6_000;

/** The Postgres schema's version and floor, on a connection of its own that writes nothing and is ended at once. Its
 *  session's timeouts bound it: a deploy check never waits on a server's migration or on a silent database. */
async function postgresState(url: string, schema: string): Promise<SchemaState> {
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: STORE_CONNECT_TIMEOUT_MS,
    lock_timeout: STORE_SCHEMA_LOCK_MS,
    statement_timeout: STORE_SCHEMA_STATEMENT_MS,
    query_timeout: STORE_SCHEMA_ANSWER_MS,
    application_name: "agentrun-store-schema",
  });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await runnerFloorOf(client, schema);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Reads the store `dataDir` and `env` name (and the URL, this process's AGENTRUN_STORE_URL secret unless given). */
export async function readStoreSchema(dataDir: string, env: NodeJS.ProcessEnv = process.env, url?: string): Promise<StoreSchemaReport> {
  const target = url === undefined ? storeTarget(dataDir, env) : storeTarget(dataDir, env, url);
  if (target.kind === "sqlite") {
    const { awaits, ...state } = await sqliteState(dataDir);
    return storeSchemaReport(target, state, SCHEMA_VERSION, earlierVersionIn(dataDir, 5_000).length > 0, awaits, migrateMode(env));
  }
  return storeSchemaReport(target, await postgresState(target.url, target.schema), migrationsIn().at(-1)!.version, false, false, migrateMode(env));
}

/** The versions this build knows, read from its own files, with no store: `postgres`, its newest migration; `sqlite`,
 *  SCHEMA_VERSION. */
export const buildSchema = (): { readonly postgres: number; readonly sqlite: number } => ({ postgres: migrationsIn().at(-1)!.version, sqlite: SCHEMA_VERSION });

/** `agentrun-serve store-schema [--data DIR]`, or `--build` (this build's versions, no store read): the exit code (the
 *  file's head). */
export async function storeSchemaMain(argv: readonly string[], defaultDataDir: string, usage: string): Promise<number> {
  let data: string | undefined;
  let build: boolean | undefined;
  try {
    ({ data, build } = parseArgs({ args: [...argv], options: { data: { type: "string" }, build: { type: "boolean" } } }).values);
  } catch (error) {
    console.error(`agentrun-serve store-schema: ${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  if (build) {
    console.log(JSON.stringify({ build: buildSchema() }));
    return 0;
  }
  try {
    console.log(JSON.stringify(await readStoreSchema(data ?? defaultDataDir)));
    return 0;
  } catch (error) {
    // Never the URL: a connection error's own words name the host at most.
    console.error(`agentrun-serve store-schema: the store could not be read: ${(error as Error)?.message ?? String(error)}`);
    return 1;
  }
}
