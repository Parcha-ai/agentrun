// A store fault in the middle of a run's step (a journal commit the store did not take), on pi through the adapter loop
// in the runner's own process. A transient fault (the store's deadline, a busy or locked store, a lost connection, a
// statement left unanswered) hands the run back to be resumed from its journal, under the journal's recovery rule: the
// call already made is not made again. A turn the store fails every time ends in words naming the store once its budget
// (RUN_STORE_FAULT_RESUMES hand-backs) is spent. A fault no retry can mend (a row the store's constraints refuse) still
// ends the run at once, in the store's words, not pi's.
//
// The same holds on pi's other way out of a Session a storage error failed: the loop ends interrupted on its own (the
// Session's close won the race against the turn's end), which before was handed back for ever, fatal faults too. Those
// cases run a loop of the test's own that ends so, after its journal threw.
//
// Red before the fix: the transient fault failed the run for good, in pi's words ("Session failed after a storage
// error"), and the budgeted end never said the store failed it that many times. Runs on SQLite, and on Postgres with
// AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { queue, release, stores, until } from "./runner-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { RUN_STORE_FAULT_RESUMES } = await import("../dist/runner/run-death.js");
const { Fenced, StoreConstraint, StoreDeadline } = await import("../dist/store/index.js");
const { storeFault } = await import("../dist/store/fault.js");
const { viewOverStore } = await import("../dist/store-view.js");
after(closeOpenSessions);

const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
/** pi's words for a Session a storage error failed: a run the store failed never ends in them. */
const SESSION_FAILED = "Session failed after a storage error; close and reopen it";
/** The journal commit the fault lands on: the guarded call's result commit, after the call ran (pi through the adapter,
 *  the script below: 22 commits in all). */
const AT = 14;

/** `inner` (a runner's store) whose journals' commits throw `fault()` where `throwsAt(n)` says, n counting every commit of
 *  every claim's journal from 1; the names of what was thrown go to `thrown`. */
function faultyStore(inner, throwsAt, fault, thrown) {
  let commits = 0;
  const journal = (claim) => new Proxy(inner.journal(claim), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        commits += 1;
        if (throwsAt(commits)) {
          const error = fault();
          thrown.push(error.name);
          throw error;
        }
        return value.apply(target, args);
      };
    },
  });
  return new Proxy(inner, {
    get(target, key) {
      if (key === "journal") return journal;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** One run on `createLoop`, its store's journal commits throwing `fault()` where `throwsAt` says: its row once it ended or
 *  failed, what was thrown, how often it was handed back, and the runner's store-fault lines. */
async function runOn(t, createLoop, throwsAt, fault) {
  const s = await stores();
  const thrown = [];
  const store = faultyStore(s.runners[0], throwsAt, fault, thrown);
  const events = [];
  const runner = startRunner({ store, createLoop, name: "r1", pollMs: 20, commandPollMs: 30, leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, interruptBackoffMs: 20, onEvent: (event) => events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
  });
  await queue(s.server, "run-1");
  const row = await until(async () => {
    const now = await s.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run's end", 30_000);
  const ended = await until(async () => events.find((event) => event.type === "ended"), "the runner said the run's end", 5_000);
  const view = await viewOverStore(s.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  return {
    row,
    ended,
    error: view.error,
    thrown,
    handedBack: events.filter((event) => event.type === "handed-back").length,
    said: events.filter((event) => event.type === "error" && event.step === "store fault").map((event) => event.message),
    attempts: (await s.server.runAttempts.forRun("run-1")).sort((x, y) => x.epoch - y.epoch),
  };
}

/** pi through the adapter loop, its script a guarded call then an answer, at the store's journal throwing `fault()` at the
 *  AT-th commit (and every one after it, when `every`); `calls` counts the guarded tool's runs. */
async function faulted(t, fault, { every = false } = {}) {
  const calls = [];
  const guarded = { name: "guarded", replaySafe: false, run: async () => (calls.push(Date.now()), "ok") };
  const spec = piAdapterSpec({ script: [{ call: "guarded" }, { say: "done" }], tools: { guarded }, hooks: quiet });
  const out = await runOn(t, createAdapterLoop(spec), (n) => n === AT || (every && n > AT), fault);
  return { ...out, calls };
}

test("a transient store fault mid-step hands the run back: it resumes from its journal and completes, its call made once", { timeout: 60_000 }, async (t) => {
  const { row, calls, thrown, handedBack, said, attempts } = await faulted(t, () => new StoreDeadline(8_000));
  assert.deepEqual(thrown, ["StoreDeadline"], "one fault");
  assert.equal(row.state, "ended", `resumed and completed: ${row.summary}`);
  assert.equal(handedBack, 1, "handed back once, to resume");
  assert.equal(calls.length, 1, "the guarded call is not made again on the resume");
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0], new RegExp(`resume 1 of ${RUN_STORE_FAULT_RESUMES} this turn.*was still open after 8000 ms`));
  assert.deepEqual(attempts.map((row) => [row.turn, row.attempt, row.cut, row.cause]), [[1, 1, "retry", null], [1, 2, null, "retry"]], "the resume works the same turn again");
});

test("a fault in the store's own Postgres words (a connection the database shut down, on the error's cause) hands the run back too", { timeout: 60_000 }, async (t) => {
  const shutdown = () => new Error("the store's Postgres: terminating connection due to administrator command", { cause: Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }) });
  const { row, calls, handedBack } = await faulted(t, shutdown);
  assert.equal(row.state, "ended", `resumed and completed: ${row.summary}`);
  assert.equal(handedBack, 1);
  assert.equal(calls.length, 1);
});

test("a store that fails every step ends the run in words once its budget is spent", { timeout: 60_000 }, async (t) => {
  const { row, handedBack, said, ended, error } = await faulted(t, () => new StoreDeadline(8_000), { every: true });
  assert.equal(row.state, "failed");
  assert.equal(ended.cause, "platform", "the store's failure is the platform's, on the run's end line");
  // Its journal takes no write here (every commit throws), so no end entry keeps the class: the row's words say it
  // (run-failure.ts errorOfRow, runner/run-death.ts runnerEndClass), platform, as its end line does.
  assert.deepEqual(error.details, { reason: "platform" }, JSON.stringify(error));
  assert.equal(handedBack, RUN_STORE_FAULT_RESUMES, `handed back ${RUN_STORE_FAULT_RESUMES} times, to resume, before its budget was spent`);
  assert.match(row.summary, new RegExp(`^the store failed this run's step ${RUN_STORE_FAULT_RESUMES + 1} times in this turn, the last: the store's transaction was still open after 8000 ms`), "the end names the store's fault and how many times it was tried");
  assert.ok(!row.summary.includes(SESSION_FAILED), "in the store's words, not pi's");
  assert.equal(said.length, RUN_STORE_FAULT_RESUMES + 1, JSON.stringify(said));
});

test("a fault no retry can mend (a row the store's constraints refuse) ends the run at once, in the store's words", { timeout: 60_000 }, async (t) => {
  const { row, handedBack, ended, error } = await faulted(t, () => new StoreConstraint("a row the store refused"));
  assert.equal(row.state, "failed");
  assert.equal(ended.cause, "platform", "the store's failure is the platform's, on the run's end line");
  assert.deepEqual(error.details, { reason: "platform" }, JSON.stringify(error));
  assert.equal(handedBack, 0, "never handed back");
  assert.equal(row.summary, "the store failed this run's step with a fault no retry mends: a row the store refused");
});

/** A loop of the test's own that commits through its claim's journal, then ends as the adapter loop does when pi's
 *  Session closed itself (its close won the race against the turn's end): interrupted, with no stop asked of it. The
 *  claim the plan names (`endsAt`, 1 the first) commits the run's end instead. `starts` keeps its claims. */
function closingLoops({ endsAt = Infinity, firstKind = "message" } = {}) {
  const starts = [];
  return {
    starts,
    createLoop: (deps) => ({
      async start(claim) {
        starts.push(claim);
        const journal = deps.journal(claim);
        const id = await journal.mintId();
        if (starts.length === endsAt) journal.stage({ run: { state: "ended" }, effect: id });
        const kind = starts.length === 1 ? firstKind : "message";
        const committed = await commitWrites(journal, [{ type: "entry", value: { id, conversationId: 1, kind } }], BACKGROUND_CONTEXT).then(() => true, () => false);
        return committed && starts.length === endsAt ? { state: "ended" } : { state: "interrupted" };
      },
      async command() {
        return { taken: true };
      },
      async stop() {},
    }),
  };
}

test("a missed Archil count cannot turn a later interruption into a store fault", async (t) => {
  const loops = closingLoops({ endsAt: 2, firstKind: "agentrun.archil_call" });
  const { row, thrown, said } = await runOn(t, loops.createLoop, (n) => n === 1, () => new StoreConstraint("count unavailable"));
  assert.deepEqual(thrown, ["StoreConstraint"]);
  assert.equal(row.state, "ended", row.summary);
  assert.deepEqual(said, []);
  assert.deepEqual(loops.starts.map((claim) => claim.storeFaults), [0, 0]);
});

test("the same constraint fault on an ordinary entry is still remembered and ends the run in the store's words", async (t) => {
  const loops = closingLoops({ endsAt: 2 });
  const { row, thrown } = await runOn(t, loops.createLoop, (n) => n === 1, () => new StoreConstraint("row refused"));
  assert.deepEqual(thrown, ["StoreConstraint"]);
  assert.equal(row.state, "failed");
  assert.equal(row.summary, "the store failed this run's step with a fault no retry mends: row refused");
  assert.equal(loops.starts.length, 1, "never handed back");
});

test("a fence refusal of an Archil count is a lost claim: the loop is stopped and its next write never reaches the store", async (t) => {
  const s = await stores();
  const thrown = [];
  const store = faultyStore(s.runners[0], (n) => n === 1, () => new Fenced("run-1", 1), thrown);
  const events = [];
  const stops = [];
  const rejected = [];
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const createLoop = (deps) => ({
    async start(claim) {
      const journal = deps.journal(claim);
      const write = async (kind) => {
        const id = await journal.mintId();
        await commitWrites(journal, [{ type: "entry", value: { id, conversationId: 1, kind } }], BACKGROUND_CONTEXT).then(() => rejected.push("written"), (error) => rejected.push(error.name));
      };
      await write("agentrun.archil_call");
      await write("message");
      finish();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { state: "interrupted" };
    },
    async command() {
      return { taken: true };
    },
    async stop(reason) { stops.push(reason.kind); },
  });
  const runner = startRunner({ store, createLoop, name: "r1", pollMs: 20, commandPollMs: 30, leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, interruptBackoffMs: 20, onEvent: (event) => events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
  });
  await queue(s.server, "run-1");
  await done;
  assert.deepEqual(thrown, ["Fenced"], "the store saw the count's commit only");
  assert.deepEqual(rejected, ["Fenced", "ClaimLost"]);
  assert.deepEqual(events.filter((event) => event.type === "claim-lost").map((event) => event.why), ["fenced"]);
  assert.deepEqual(stops, ["claim-lost"]);
});

test("a Session the store closed (the loop ends interrupted on its own) is handed back for a fault a retry can mend, at most the turn's budget, then ends in the store's words", { timeout: 60_000 }, async (t) => {
  const loops = closingLoops();
  const { row, handedBack, attempts } = await runOn(t, loops.createLoop, () => true, () => new StoreDeadline(8_000));
  assert.equal(row.state, "failed", "never handed back for ever");
  assert.equal(handedBack, RUN_STORE_FAULT_RESUMES);
  assert.equal(loops.starts.length, RUN_STORE_FAULT_RESUMES + 1);
  assert.deepEqual(loops.starts.map((claim) => claim.storeFaults), [0, 1, 2, 3], "each claim counts the turn's store faults before it");
  assert.match(row.summary, new RegExp(`^the store failed this run's step ${RUN_STORE_FAULT_RESUMES + 1} times in this turn`));
  assert.deepEqual(attempts.map((row) => row.cut), ["retry", "retry", "retry", null]);
});

test("a Session the store closed with a fault no retry mends ends the run at once: never handed back", { timeout: 60_000 }, async (t) => {
  const loops = closingLoops();
  const { row, handedBack } = await runOn(t, loops.createLoop, () => true, () => new StoreConstraint("a row the store refused"));
  assert.equal(row.state, "failed");
  assert.equal(handedBack, 0);
  assert.equal(loops.starts.length, 1);
  assert.equal(row.summary, "the store failed this run's step with a fault no retry mends: a row the store refused");
});

test("a turn's store faults are counted per turn across claims: one fault, then a resume that ends the run, used one of the budget", { timeout: 60_000 }, async (t) => {
  const loops = closingLoops({ endsAt: 2 });
  const { row, handedBack, attempts } = await runOn(t, loops.createLoop, (n) => n === 1, () => new StoreDeadline(8_000));
  assert.equal(row.state, "ended", row.summary);
  assert.equal(handedBack, 1);
  assert.deepEqual(loops.starts.map((claim) => [claim.turn, claim.storeFaults]), [[1, 0], [1, 1]]);
  assert.deepEqual(attempts.map((row) => [row.cut, row.cause]), [["retry", null], [null, "retry"]]);
});

// A run in a process of its own sees the store's error only as it crossed the run's channel (run-channel.ts): its name,
// message and own fields, not its class or its cause, where a Postgres SQLSTATE is. The runner's journal fence marks the
// error with its judgment as it passes, so the run's own adapter loop (adapter-loop.ts, storeFault) judges it the same and
// throws it on, never writing a failed end in pi's words. Red before the mark: what crossed was judged unknown, so fatal.
test("the fence marks a store fault with its judgment, so what crosses a run's channel is judged the same in the run's process", { timeout: 60_000 }, async (t) => {
  const crossed = (error) => Object.assign(new Error(error.message), { name: error.name }, Object.fromEntries(Object.entries(error).filter(([key]) => key !== "cause")));
  const judged = [];
  const createLoop = (deps) => ({
    async start(claim) {
      const journal = deps.journal(claim);
      const id = await journal.mintId();
      await commitWrites(journal, [{ type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT).catch((error) => judged.push(storeFault(crossed(error))));
      return { state: "interrupted" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {},
  });
  const sqlstate = (code, message) => new Error(`the store's Postgres: ${message}`, { cause: Object.assign(new Error(message), { code }) });
  const faults = [() => sqlstate("57P01", "terminating connection due to administrator command"), () => sqlstate("23514", "new row violates check constraint")];
  const { row } = await runOn(t, createLoop, () => true, () => faults[Math.min(judged.length, 1)]());
  assert.equal(row.state, "failed", row.summary);
  assert.deepEqual(judged, ["transient", "fatal"], "a SQLSTATE on the cause, judged in the run's process as the runner judged it");
});
