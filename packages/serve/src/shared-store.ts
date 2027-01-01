// Several servers serving one Postgres store at once (AGENTRUN_SHARED_STORE=1). Each takes the store's owner lock shared
// (store/postgres/connection.ts), so they all serve, and a server that takes it alone (the switch off, or a build from
// before it) never serves beside them: it waits for them all to let go, as they wait for it. The lock is what makes a
// deploy that turns the switch on, or a rollback that turns it off, safe with both kinds running.
//
// The store holds everything the servers share. What a server keeps on its own disk or in its own process is refused
// here instead, since a caller's next request may reach another server: runs of a runner beside it (their files are on
// its disk), the console's sign-ins and the token it makes for itself (its own secrets), and uploads kept in its
// data directory (refuseLocalUploads). A paired computer's socket is one server's, and the store says whose
// (workspace/paired-presence.ts). Migrations are applied before the start (AGENTRUN_MIGRATE=off): a server that applied its
// own would change the schema under the others.
import { SHARED_STORE_ENV } from "./env-switch.js";
import { unsupported } from "./errors.js";

/** What a start says of itself, for sharedStoreProblem. */
export type SharedStart = {
  readonly postgres: boolean;
  readonly migratesItself: boolean;
  readonly apiOnly: boolean;
  readonly runnerApart: boolean;
  readonly tokenGiven: boolean;
  /** Whether AGENTRUN_SEAL_KEY was handed to it. */
  readonly sealKeyGiven: boolean;
};

/** Why a server started as `start` may not share its store, in words; undefined when it may. */
export function sharedStoreProblem(start: SharedStart): string | undefined {
  const needs = [
    ...(start.postgres ? [] : ["a Postgres store (AGENTRUN_STORE_URL): a SQLite store is one file, which one server opens"]),
    ...(start.postgres && start.migratesItself ? ["AGENTRUN_MIGRATE=off, with the migrations applied before the start: a server that applies its own changes the schema under the others"] : []),
    ...(start.apiOnly ? [] : ["AGENTRUN_API_ONLY=1: the console's sign-ins are kept by the server that made them"]),
    ...(start.runnerApart ? [] : ["--no-runner, with the runners started apart: a run beside a server keeps its files on that server's disk"]),
    ...(start.tokenGiven ? [] : ["AGENTRUN_TOKEN or AGENTRUN_TOKENS, the same on each: a token a server makes is its own"]),
    ...(start.sealKeyGiven ? [] : ["AGENTRUN_SEAL_KEY, the same on each: a key a server makes is in its own data directory, and the others cannot open the store's secrets"]),
  ];
  return needs.length === 0 ? undefined : `${SHARED_STORE_ENV}=1 (several servers on one store) needs ${needs.join("; and ")}.`;
}

/** Refuses a start with no Archil settings, in the environment or the store (read once it is open): runs' folders would be
 *  on one server's disk, where a runner started on it alone can claim and the other servers read nothing. */
export const SHARED_NEEDS_ARCHIL = `${SHARED_STORE_ENV}=1 (several servers on one store) needs the runs' folders on Archil, which every server and runner reaches (AGENTRUN_ARCHIL_REGION and ARCHIL_API_KEY, or the settings saved in the store).`;

/** Refuses an upload that would be kept in this server's data directory, where the store's other servers do not find it.
 *  Reads need no refusal: none was kept there. */
export function refuseLocalUploads(): never {
  throw unsupported("uploads", `This server shares its store with others (${SHARED_STORE_ENV}=1) and has no uploads disk they all reach, so it keeps no uploads: connect Archil (ARCHIL_API_KEY).`);
}

/** Refuses named local projects when the server shares its store with other servers (`AGENTRUN_SHARED_STORE=1`) or
 *  keeps run folders on Archil disks (Mode 2), since `<data>/projects/<slug>` lives on one host's local disk and
 *  separate-disk servers or runners would not share its files. Single-host `--no-runner` (`server-and-runner`) in
 *  Mode 1 shares `--data` across both processes and stays served. */
export function refuseLocalProjects(reason: "shared_store" | "archil_mode"): never {
  throw unsupported(
    "projects",
    reason === "shared_store"
      ? `This server shares its store with others (${SHARED_STORE_ENV}=1), so local project folders under the data directory are not shared across servers or separate-disk runners.`
      : "This server keeps run folders on Archil disks (Mode 2), where local project folders under the data directory are not shared with separate-disk runners.",
  );
}
