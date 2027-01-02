// The part of the store (module A, store/store.ts) a runner calls: the runner names only this, so no SQL, pragma or
// file reaches runner/. A's SqliteStore is one.
import { Fenced, type Store } from "../store/store.js";

export type RunnerStore = Partial<Pick<Store, "modelReports" | "usageSnapshots" | "snapshot" | "closeToMessages" | "readJournal">> & Pick<Store, "leaseClock" | "claim" | "renew" | "renewMany" | "release" | "journal" | "flush" | "commands" | "commandsOf" | "take" | "retry" | "watchCommands"> & {
  /** `repairEnd`: what an end wrote unknown for want of an answer, written after it (end-repair.ts). A store without it (a
   *  test's) repairs none. */
  readonly runs: Pick<Store["runs"], "claimMany" | "claimable" | "claimsOf" | "update"> & Partial<Pick<Store["runs"], "launch" | "get" | "learningDeadlines" | "recensus" | "repairEnd" | "workspace" | "timeSources">>;
  /** The revision's kind, read for a run's start line (runner.ts). A store without it (a test's) says no start or end line. */
  readonly agents?: Pick<Store["agents"], "revision"> & Partial<Pick<Store["agents"], "get">>;
  /** A worker's start row, read at its first claim (team-stop.ts). A store without it (a test's) holds no team. */
  readonly triggers?: Pick<Store["triggers"], "get" | "firings">;
  /** Writes a command row: the cancel of a learning child at its deadline (runner.ts cancelOverdue). A store without
   *  it (a test's) cancels none. */
  readonly command?: Store["command"];
  /** The runs' live view (run_live): the runner's live ticker writes each run's held state there. A store without it (a
   *  test's) has no live view. */
  readonly live?: Store["live"];
  /** The server's settings, for the one the runner removes at a run's end (browser-wait-ended.ts). A store without it (a
   *  test's) keeps none. */
  readonly settings?: Store["settings"];
  /** Every runner's word that it is there (runner/presence.ts): the runner keeps its own for as long as it runs. A store
   *  without it (a test's) keeps none. */
  readonly runners?: Store["runners"];
  /** Each claim's turn and attempt: the runner says a claim it lost was cut by its lease's lapse, and reads a run's claims
   *  to count the runners its turn lost in a row (runner.ts lostInARow). A store without it (a test's) keeps none. */
  readonly runAttempts?: Pick<Store["runAttempts"], "lapsed"> & Partial<Pick<Store["runAttempts"], "forRun" | "forRuns" | "drained">>;
  /** What a run's computers are owed of their time, booked at an end written with no loop (book-cut.ts). A store without
   *  it (a test's) owes none. */
  readonly computerIntervals?: Pick<Store["computerIntervals"], "owedForRun" | "paidOwed">;
  /** The store's clock, which a kept computer's time is read on (runner.ts keptHere). A store without it (a test's) is
   *  read on this process's. */
  readonly sealedKeys?: Pick<Store["sealedKeys"], "clock">;
};

/** The store's fence: a write under an epoch that moved. */
export function isFenced(error: unknown): boolean {
  return error instanceof Fenced;
}
