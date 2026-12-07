// store/fault.ts: which errors a run's journal throws are store faults a retry can mend (the run is handed back to resume,
// budgeted per turn), which no retry mends (the run ends at once), and which are no fault of the store's to judge (the
// claim is gone, or the runner's own bound). Decided on the store's own error, walking `cause`, by class or name (an error
// that crossed a run's channel keeps only its name and own fields) and by error code; anything unknown is fatal.
import assert from "node:assert/strict";
import { test } from "node:test";

const { markStoreFault, storeFault } = await import("../dist/store/fault.js");
const { AnswerTaken, CommandTaken, Fenced, RunFinal, RunnerBelowFloor, SchemaVersionUnknown, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreFromEarlierVersion, StoreWorkerLost } = await import("../dist/store/store.js");
const { Unanswered } = await import("../dist/store/postgres/connection.js");
const { ClaimLost } = await import("../dist/runner/runner.js");

/** pi's wrapper of a storage error: its Session failed, the store's error its cause. */
const sessionFailed = (cause) => Object.assign(new Error("Session failed after a storage error; close and reopen it", { cause }), { name: "SessionFailed" });
/** `error` as it reaches the other side of a run's channel (run-channel.ts): its name, message and own fields, no class, no cause. */
const crossed = (error) => Object.assign(new Error(error.message), { name: error.name }, Object.fromEntries(Object.entries(error).filter(([key]) => key !== "cause")));
const pg = (code, message = `pg ${code}`) => new Error(`the store's Postgres: ${message}`, { cause: Object.assign(new Error(message), { code }) });
const errno = (code) => Object.assign(new Error(`connect ${code} 127.0.0.1:5432`), { code });

test("transient: a deadline, a lock or conflict, a statement unanswered, a lost or refused connection, a database that cannot take connections now", () => {
  const transient = [
    new StoreDeadline(8_000),
    new StoreDeadline(4_000, "no connection to the store's Postgres at db within 4000 ms: it does not answer"),
    new StoreBusy("the store stayed locked past its busy wait: deadlock detected"),
    new Unanswered("its commit", 9_000),
    pg("08006", "connection failure"),
    pg("53300", "sorry, too many clients already"),
    pg("53200", "out of memory"),
    pg("57014", "canceling statement due to statement timeout"),
    pg("57P01", "terminating connection due to administrator command"),
    pg("57P02"),
    pg("57P03", "the database system is starting up"),
    errno("ECONNRESET"),
    errno("ECONNREFUSED"),
    errno("EPIPE"),
    errno("ETIMEDOUT"),
    errno("EHOSTUNREACH"),
    errno("ENETUNREACH"),
    errno("EAI_AGAIN"),
    new Error("the store's Postgres: Connection terminated unexpectedly", { cause: new Error("Connection terminated unexpectedly") }),
    pg("25P03", "terminating connection due to idle-in-transaction timeout"),
  ];
  for (const error of transient) assert.equal(storeFault(error), "transient", `${error.name}: ${error.message}`);
  for (const error of transient) assert.equal(storeFault(sessionFailed(error)), "transient", `wrapped by pi: ${error.message}`);
  for (const error of [new StoreDeadline(8_000), new StoreBusy("busy"), new Unanswered("its commit", 9_000)]) {
    assert.equal(storeFault(crossed(error)), "transient", `${error.name}, across a run's channel`);
    assert.equal(storeFault(sessionFailed(crossed(error))), "transient", `${error.name}, across a run's channel, wrapped by pi there`);
  }
});

test("fatal: a refused row, a taken command, a final run, a schema this build does not know, a store this process lost, and anything unknown", () => {
  const fatal = [
    new StoreConstraint("UNIQUE constraint failed"),
    new AnswerTaken("taken", "commands_one_answer"),
    new CommandTaken("run-1", 3),
    new RunFinal("run-1"),
    new SchemaVersionUnknown("store.sqlite", 99, 42),
    new RunnerBelowFloor("store", 50, 42, 50),
    new StoreFromEarlierVersion("/data", ["store.sqlite"]),
    new StoreClosed(),
    new StoreWorkerLost("exited"),
    pg("42P01", 'relation "run_attempts" does not exist'),
    pg("42703", 'column "fault" does not exist'),
    pg("22003", "integer out of range"),
    new TypeError("Cannot read properties of undefined"),
    new Error("something no one named"),
    "a thrown string",
    undefined,
  ];
  for (const error of fatal) assert.equal(storeFault(error), "fatal", String(error?.message ?? error));
  assert.equal(storeFault(sessionFailed(new StoreConstraint("refused"))), "fatal", "wrapped by pi");
  assert.equal(storeFault(crossed(new StoreConstraint("refused"))), "fatal", "across a run's channel");
  assert.equal(storeFault(sessionFailed(undefined)), "fatal", "pi's words with no cause: unknown");
});

test("a runner's mark crosses a run's channel: an error judged by its code or cause on the runner's side is judged the same past it", () => {
  // A pg code on the cause, a network errno on the cause, node-postgres's lost connection: none survives the crossing alone.
  for (const [error, kind] of [[pg("57014", "canceling statement due to statement timeout"), "transient"], [pg("57P01"), "transient"], [pg("42P01"), "fatal"]]) {
    assert.equal(storeFault(crossed(error)), "fatal", `${error.message}, unmarked: its cause is lost, so unknown`);
    markStoreFault(error, kind);
    assert.equal(storeFault(crossed(error)), kind, `${error.message}, marked ${kind}`);
    assert.equal(storeFault(sessionFailed(crossed(error))), kind, `${error.message}, marked, wrapped by pi past the channel`);
  }
  const frozen = Object.freeze(pg("57P01"));
  markStoreFault(frozen, "fatal");
  assert.equal(storeFault(frozen), "transient", "a frozen error takes no mark and is judged by its cause");
  markStoreFault(undefined, "transient");
});

test("none of the store's to judge: a fenced claim, a claim this runner lost, an abort", () => {
  assert.equal(storeFault(new Fenced("run-1", 3)), undefined);
  assert.equal(storeFault(sessionFailed(new Fenced("run-1", 3))), undefined);
  assert.equal(storeFault(new ClaimLost("run run-1: this runner lost its claim")), undefined);
  assert.equal(storeFault(new DOMException("aborted", "AbortError")), undefined);
});
