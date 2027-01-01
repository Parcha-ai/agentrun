// The Store on Postgres: the same domain code as SQLite's (`storeOver` in packages/serve/src/store/sqlite/store.ts) over a Postgres connection
// (connection.ts) in the store's own schema (default "agentrun"). The server sets the schema up (migrate.ts) and holds the
// owner lock, one server per schema; runners are many, set nothing up, wait for the server on a schema behind them, and
// run on one ahead of them while its runner floor is at most what they know (migrate.ts runnerFloorOf).
import { SchemaVersionUnknown, StoreAwaitsServer, type Store, type StoreOwned, type StoreRole } from "../store.js";
import { backfillNativeCommandOwners } from '../native-command-owner.js';
import { sweepModelReports } from "../model-reports.js";
import { ledgerPasses } from "../sqlite/run-patch.js";
import { storeOver } from "../sqlite/store.js";
import { migrationLimits } from "./migration-limits.js";
import { type OwnerHandoff, PgConnection, SCHEMA_NAME } from "./connection.js";
import type pg from "pg";
import { AppliedMigrationChanged, ledgerOf, migrate, migrateMode, type Migration, migrationsIn, newerSchemaWords, placeOf, refuseBelowFloor, runnerFloorOf, StoreAwaitsMigration, validateChecks, versionOf } from "./migrate.js";

/** How long Store.schemaState waits for the database before it is Unanswered and its connection is dropped (ms): under
 *  the runner's 10 s floor read, so a read that hangs never outlasts the next one. */
export const SCHEMA_STATE_MS = 5_000;

/** The schema a store is in when none is named. */
export const DEFAULT_SCHEMA = "agentrun";

/** How far a runner's clock may be from the database's before it says so at its start (ms). Leases are 30 s, so a gap this
 *  size changes nothing; one far past it would make a runner's claims run out early or late. */
export const CLOCK_WARN_MS = 2_000;

export { postgresWhere } from "./connection.js";

export interface PostgresStoreOptions {
  /** Server migration settings. Defaults to the process environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** postgres:// or postgresql:// URL. Never printed: it may carry a password. */
  readonly url: string;
  /** The store's own schema (a lower-case name), "agentrun" by default. */
  readonly schema?: string;
  /** Who opens it (StoreRole): the server sets the schema up and holds the owner lock; a runner only checks the version. */
  readonly role?: StoreRole;
  /** This process's clock, in ms (Date.now): the times rows are stamped with (a run's start and end, a command's). Every
   *  deadline (a claim's lease, a refresh lease, a run's wake and backoff, the sign-in settle window) is stamped and judged
   *  on the database's clock instead, one clock for every store process sharing the database. */
  readonly now?: () => number;
  /** For tests: a clock moved by hand, which then also runs the deadlines in place of the database's (bound as SQLite binds
   *  its store clock), so a test can jump past a lease. Never set outside a test. */
  readonly testClock?: () => number;
  /** How long a statement waits for another writer's lock before StoreBusy. */
  readonly busyTimeoutMs?: number;
  /** Most connections the store holds at once (10 by default). */
  readonly poolSize?: number;
  /** How long a new connection's connect and startup may take, in ms (STORE_CONNECT_TIMEOUT_MS, 4 s, by default). Past it
   *  the call, or the open, is refused (StoreDeadline, naming the database's host, database and schema, never the URL:
   *  it does not answer), never left hanging. */
  readonly connectTimeoutMs?: number;
  /** How long a call may wait for one of the pool's connections to come free while every one is in use, in ms
   *  (STORE_WRITE_DEADLINE_MS, 10 s, by default; never less than connectTimeoutMs). Past it the call is refused
   *  (StoreDeadline: every connection stayed in use), nothing of it sent. */
  readonly poolWaitMs?: number;
  /** Told, at a runner's open, when its clock is more than CLOCK_WARN_MS from the database's; at a server's, when it waits
   *  for another server to let the schema go. */
  readonly warn?: (message: string) => void;
  /** A server's: how long it waits for the owner lock another server holds, at its open and to take its own back after its
   *  lock's connection is lost (OWNER_WAIT_MS, 2 min, by default; 0 refuses at once with StoreOwned). */
  readonly ownerWaitMs?: number;
  /** A server's: told when its owner lock is lost for good (another server took the schema, or it could not be taken back
   *  within ownerWaitMs). Every call is refused from then: the process should exit non-zero, so its platform restarts it. */
  readonly onOwnerLost?: (error: StoreOwned) => void;
  /** A server's that hands over (AGENTRUN_HANDOFF): it waits for another server's owner lock as a standby
   *  (connection.ts waitAsStandby), and its store can say it drains and whether a standby waits (Store.handoff). */
  readonly handoff?: OwnerHandoff;
  /** A server's that serves beside others (AGENTRUN_SHARED_STORE): PgConnectionOptions.shared. */
  readonly shared?: boolean;
}

/** Opens the store in `schema` on the Postgres at `url`. As the server (the default): takes the owner lock (StoreOwned when
 *  another server holds the schema) and applies the pending migrations, or with AGENTRUN_MIGRATE=off refuses a schema
 *  that has any (StoreAwaitsMigration); it opens a schema a later build migrated while its runner floor is at most this
 *  build's version (SchemaVersionUnknown past it), saying which versions it does not know. Either refuses an applied file
 *  that is not this build's text (AppliedMigrationChanged). As a runner: sets nothing up, and warns when its clock is far from the database's. It refuses a
 *  schema not set up yet (SchemaVersionUnknown) and one this build's server has yet to migrate (StoreAwaitsServer), and
 *  opens one a later build migrated while that schema's runner floor is at most this build's version (RunnerBelowFloor
 *  past it). The store it answers reads the version and the floor again (Store.schemaState). */
/** Throws as an open with AGENTRUN_MIGRATE=off would for this schema: StoreAwaitsMigration when it is behind this build
 *  or not set up, SchemaVersionUnknown when it is ahead past its runner floor. Reads only. */
async function servable(client: Pick<pg.ClientBase, "query">, schema: string, migrations: readonly Migration[], known: number): Promise<void> {
  const { top, pending } = await ledgerOf(client, schema, migrations);
  if (top === null || pending.length > 0) throw new StoreAwaitsMigration(schema, top, known, pending);
  if (top <= known) return;
  const state = await runnerFloorOf(client, schema);
  if ((state.runnerFloor ?? top) > known) throw new SchemaVersionUnknown(placeOf(schema), state.version ?? top, known);
}

export async function openPostgresStore(options: PostgresStoreOptions): Promise<Store> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_NAME.test(schema)) throw new TypeError(`the store's schema is a lower-case name of letters, digits and underscores, not ${JSON.stringify(schema)}`);
  const role = options.role ?? "server";
  const limits = role === "server" ? migrationLimits(options.env) : undefined;
  const now = options.testClock ?? options.now ?? Date.now;
  const migrations = migrationsIn();
  const known = migrations.at(-1)!.version;
  const connection = await PgConnection.open({
    url: options.url, schema, owner: role === "server", shared: options.shared === true, testClock: options.testClock !== undefined,
    ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    ...(options.poolSize === undefined ? {} : { poolSize: options.poolSize }),
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.poolWaitMs === undefined ? {} : { poolWaitMs: options.poolWaitMs }),
    ...(options.ownerWaitMs === undefined ? {} : { ownerWaitMs: options.ownerWaitMs }),
    ...(options.warn ? { onOwnerWait: options.warn } : {}),
    ...(options.onOwnerLost ? { onOwnerLost: options.onOwnerLost } : {}),
    // A standby checks the schema as the open below will, read-only, before it says it is ready: with AGENTRUN_MIGRATE=off,
    // a schema behind this build, or past its runner floor, fails the start while the owner still serves.
    ...(options.handoff && role === "server" ? { handoff: { ...options.handoff, readyCheck: (client: Pick<pg.ClientBase, "query">) => (migrateMode(options.env) === "off" ? servable(client, schema, migrations, known) : Promise.resolve()) } } : {}),
    // Taken back after a loss: the schema must still be one this build's open would take. At least the version this
    // build opened (a later release's migrate may have moved it ahead meanwhile, which this build runs on, as at its
    // open), every applied file this build has still its text (AppliedMigrationChanged), and the runner floor at most
    // this build's version.
    ownerCheck: async (client) => {
      let found: number | null;
      try {
        found = (await ledgerOf(client, schema, migrations)).top;
      } catch (error) {
        if (error instanceof AppliedMigrationChanged) return error.message;
        throw error;
      }
      if (found === null || found < known) return `the schema is at version ${found ?? "none"} now, and this build knows ${known}`;
      if (found === known) return undefined;
      const floor = (await runnerFloorOf(client, schema)).runnerFloor ?? found;
      return floor <= known ? undefined : `the schema is at version ${found} now, its runner floor ${floor} past this build's ${known}`;
    },
  });
  // The schema's runner floor now (its version where none is marked), against which a runner's row is of an earlier build.
  const floor = async (): Promise<number> => {
    const state = await connection.withClient((client) => runnerFloorOf(client, schema));
    return state.runnerFloor ?? state.version ?? known;
  };
  // The server's pass over the ledger, from its open (run-patch.ts ledgerPasses): set by the open's, a server's alone.
  let rerecord: (() => Promise<boolean>) | undefined;
  try {
    if (limits) {
      // AGENTRUN_MIGRATE=off: the server reads the ledger and writes nothing (no schema, no ledger, no validation); a
      // schema behind this build, or none, is refused naming the pending files. auto: it applies them itself (migrate).
      // A check a migration added NOT VALID (so its transaction read no rows) is validated once that transaction has
      // committed, where its scan holds no lock a claim or release waits on: on the same connection that migrated, the
      // server's own (its role the schema's owner, which VALIDATE needs), never a runner's. One it could not validate is a
      // warning, never a refused open.
      const off = migrateMode(options.env) === "off";
      const { found, left } = await connection.withClient(async (client) => {
        if (off) {
          const { top, pending } = await ledgerOf(client, schema, migrations);
          if (top === null || pending.length > 0) throw new StoreAwaitsMigration(schema, top, known, pending);
          return { found: top, left: [] };
        }
        const found = await migrate(client, schema, now(), migrations, options.warn, limits);
        return { found, left: await validateChecks(client, schema, undefined, limits) };
      });
      // Ahead of this build (its rollback): it runs on the later release's migrations while the runner floor is at most
      // its own version, as a runner does (the server runs the same statements as its runners), saying which it does not
      // know; past the floor it is refused.
      if (found > known) {
        const { state, unknown } = await connection.withClient(async (client) => ({ state: await runnerFloorOf(client, schema), unknown: (await ledgerOf(client, schema, migrations)).unknown }));
        if ((state.runnerFloor ?? found) > known) throw new SchemaVersionUnknown(placeOf(schema), state.version ?? found, known);
        try {
          options.warn?.(`${newerSchemaWords(schema, state.version ?? found, known, unknown)}. This server runs on them: every migration from 0045 on works with the release before it.`);
        } catch {
          // The notice is advisory.
        }
      }
      for (const words of left) options.warn?.(words);
    } else {
      const { state, unknown } = await connection.withClient(async (client) => {
        // Every applied file this build has must be this build's text (AppliedMigrationChanged), as the server checks.
        const { unknown } = await ledgerOf(client, schema, migrations);
        return { state: await runnerFloorOf(client, schema), unknown };
      });
      const found = state.version;
      if (found !== null && found < known) throw new StoreAwaitsServer(`bring this store from version ${found} to ${known}`);
      if (found === null) throw new SchemaVersionUnknown(placeOf(schema), found, known);
      // Ahead of this build: additive migrations leave the floor where it was, and this runner runs on them, saying which
      // it does not know.
      refuseBelowFloor(schema, state, known);
      if (found > known) {
        try {
          options.warn?.(`${newerSchemaWords(schema, found, known, unknown)}. Its runner floor is ${state.runnerFloor ?? found}, so this runner runs on them until a later migration raises the floor`);
        } catch {
          // The notice is advisory.
        }
      }
    }
    if(role==="server")await backfillNativeCommandOwners(connection);
    // Every run an earlier build ended gets its ledger row once, here, and every run a follow-up opened again its row
    // recorded again under this build's split, as on SQLite (run-patch.ts backfillLedger): marked done only when no
    // runner below the floor was there at its start and no run was held by a claim taken before this open and
    // RUNNER_STALE_MS, else tried again on the server's timer (Store.rerecordReopened).
    if (role === "server") {
      await sweepModelReports(connection);
      rerecord = await ledgerPasses(connection, now, floor);
      await rerecord();
    }
    if (role === "runner" && options.warn) {
      const gap = now() - (await connection.clock());
      if (Math.abs(gap) > CLOCK_WARN_MS) {
        options.warn(`this runner's clock is ${Math.round(gap / 100) / 10} s ${gap > 0 ? "ahead of" : "behind"} the store's database: claims run on the database's clock, but the times this runner stamps (a run's start and end) are off by as much, so keep the clocks in sync (NTP)`);
      }
    }
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
  const store = storeOver(connection, now, known);
  // Bounded: a runner reads it on a timer, and a database that stops answering must neither hold that timer's read for good
  // nor the store's close, which waits for every call in flight.
  const schemaState = async () => ({ ...(await connection.withClient((client) => runnerFloorOf(client, schema), SCHEMA_STATE_MS)), known });
  if (role !== "server") return Object.assign(store, { schemaState });
  // The server's readiness reads (GET /v2/health) on the connection's readiness connection, never behind its pool.
  const ready = storeOver(connection.readiness, now, known);
  const handoff = { markServing: () => connection.markServing(), markDraining: () => connection.markDraining(), standbyWaiting: () => connection.standbyWaiting() };
  return Object.assign(store, { schemaState, rerecordReopened: rerecord!, readiness: { agents: ready.agents, runners: ready.runners }, handoff });
}
