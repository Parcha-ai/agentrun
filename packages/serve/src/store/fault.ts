// Whether an error a run's journal threw is a store fault a retry can mend (`transient`: the run is handed back and
// resumed from its journal, budgeted per turn, runner.ts), one no retry mends (`fatal`: the run ends at once, in the
// store's words), or no fault of the store's to judge here (undefined: the claim is gone, or the runner's own refusal,
// each of which already has its own end). Decided on the store's own error, walking `cause` (pi's SessionFailed wraps it),
// by its class or its name (an error that crossed a run's channel keeps its name and own fields, not its class or cause:
// run-channel.ts), and by a database's or Node's error code. Never by message, but node-postgres's lost connection, which
// carries no code (connection.ts sessionEnded). Anything not known to be transient is fatal: a wrong "transient" retries a
// doomed run, a wrong "fatal" costs only what every fault cost before.
import { Unanswered, sessionEnded } from "./postgres/connection.js";
import { CommandTaken, Fenced, RunFinal, RunnerBelowFloor, SchemaVersionUnknown, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreFromEarlierVersion, StoreWorkerLost } from "./store.js";

export type StoreFaultKind = "transient" | "fatal";

/** A deadline (a transaction past it, a statement timeout, a session the database ended, a connection not made or not
 *  free in time), a lock or conflict (busy, deadlock, serialization), or a statement or commit left unanswered (its
 *  outcome unknown: the resume reads what landed). */
const TRANSIENT: ReadonlySet<string> = new Set([StoreDeadline.name, StoreBusy.name, Unanswered.name]);

/** The claim is gone (nothing is written: the lost claim's own path ends it), the run's process is gone (a death, counted
 *  as one), the runner's own bounds on what crosses to a run's process (each with its code and budget), or an abort. */
const NOT_THE_STORES: ReadonlySet<string> = new Set([Fenced.name, "ClaimLost", "RunProcessGone", "RunProcessDied", "PlatformEnded", "TurnTooLarge", "FrameTooLarge", "ReadsBusy", "AbortError"]);

/** A refused row, a taken command, a final run, a schema this build does not know, or a store this process can no longer
 *  reach at all (closed, its worker lost: nothing can be written, not even a hand-back). */
const FATAL: ReadonlySet<string> = new Set([StoreConstraint.name, CommandTaken.name, RunFinal.name, SchemaVersionUnknown.name, RunnerBelowFloor.name, StoreFromEarlierVersion.name, StoreClosed.name, StoreWorkerLost.name]);

/** Node's codes for a connection refused, reset, timed out or unreachable. */
const NETWORK: ReadonlySet<string> = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

/** A Postgres SQLSTATE a retry can mend: 08 a connection exception, 53 insufficient resources (53300 too many
 *  connections), 57014 a statement its statement_timeout cancelled (a single statement's path keeps it on the cause,
 *  where a transaction's makes it StoreDeadline), 57P01-57P03 an admin or crash shutdown or a database that cannot take
 *  connections now. */
const pgTransient = (code: string): boolean => code.startsWith("08") || code.startsWith("53") || code === "57014" || code === "57P01" || code === "57P02" || code === "57P03";

/** How deep `cause` is walked: a store's error is at most a few wrappers down. */
const CAUSES = 8;

/** The own field a runner's journal fence sets on a store fault it saw (markStoreFault): it crosses a run's channel with
 *  the error, where the error's class and `cause` do not, so a run's process judges the fault as its runner did. */
const MARK = "storeFault";

/** Marks `error` (a store's, as the runner's journal fence saw it) with `kind`, an own enumerable field, so it crosses a
 *  run's channel (run-channel.ts keeps an error's own fields). An error that takes no field is left as it is. */
export function markStoreFault(error: unknown, kind: StoreFaultKind): void {
  if (error === null || typeof error !== "object") return;
  try {
    Object.defineProperty(error, MARK, { value: kind, enumerable: true, configurable: true, writable: true });
  } catch {
    // Frozen, or a proxy that refuses it: judged by its class, name and code alone.
  }
}

/** What `error` says of the store (above), or undefined when it is none of the store's to judge. */
export function storeFault(error: unknown): StoreFaultKind | undefined {
  let at: unknown = error;
  for (let depth = 0; depth < CAUSES && at !== null && typeof at === "object"; depth++) {
    const marked = (at as Record<string, unknown>)[MARK];
    if (marked === "transient" || marked === "fatal") return marked;
    const name = (at as { name?: unknown }).name;
    if (typeof name === "string") {
      if (TRANSIENT.has(name)) return "transient";
      if (NOT_THE_STORES.has(name)) return undefined;
      if (FATAL.has(name) || at instanceof StoreConstraint) return "fatal";
    }
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string") {
      if (NETWORK.has(code) || pgTransient(code)) return "transient";
      // 23 integrity, 22 data, 42 a table or column this build names that the database does not have.
      if (/^(2[23]|42)[0-9A-Z]{3}$/.test(code)) return "fatal";
    }
    if (sessionEnded(at)) return "transient";
    at = (at as { cause?: unknown }).cause;
  }
  return "fatal";
}
