// A store fault in the middle of a run's step (a journal commit the store did not take), on pi through the adapter loop
// in the runner's own process. A transient fault (the store's deadline, a busy or locked store, a lost connection, a
// statement left unanswered) hands the run back to be resumed from its journal, under the journal's recovery rule: the
// call already made is not made again. A run whose store fails it every time ends in words naming the store once its
// budget is spent. A fault no retry can mend (a row the store's constraints refuse) still ends the run at once.
//
// Red on main: the transient fault fails the run for good, in pi's words ("Session failed after a storage error"), and
// the budgeted end never says the store failed it that many times. Runs on SQLite, and on Postgres with
// AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { queue, release, stores, until } from "./runner-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { StoreConstraint, StoreDeadline } = await import("../dist/store/index.js");
after(closeOpenSessions);

const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
/** The journal commit the fault lands on: the guarded call's result commit, after the call ran (pi through the adapter,
 *  the script below: 22 commits in all). */
const AT = 14;

/** A runner on the test's store whose journal commits throw `fault()` at the AT-th commit (and every one after it, when
 *  `every`), and the guarded tool's calls. */
async function faulted(t, fault, { every = false } = {}) {
  const s = await stores();
  const calls = [];
  const guarded = { name: "guarded", replaySafe: false, run: async () => (calls.push(Date.now()), "ok") };
  const spec = piAdapterSpec({ script: [{ call: "guarded" }, { say: "done" }], tools: { guarded }, hooks: quiet });
  let commits = 0;
  const thrown = [];
  const inner = s.runners[0];
  const journal = (claim) => new Proxy(inner.journal(claim), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        commits += 1;
        if (commits === AT || (every && commits > AT)) {
          const error = fault();
          thrown.push(error.name);
          throw error;
        }
        return value.apply(target, args);
      };
    },
  });
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === "journal") return journal;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const events = [];
  const runner = startRunner({ store, createLoop: createAdapterLoop(spec), name: "r1", pollMs: 20, commandPollMs: 30, leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, interruptBackoffMs: 20, onEvent: (event) => events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
  });
  await queue(s.server, "run-1");
  const row = await until(async () => {
    const now = await s.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now;
  }, "the run's end", 30_000);
  return { row, calls, thrown, handedBack: events.filter((event) => event.type === "handed-back").length };
}

test("a transient store fault mid-step hands the run back: it resumes from its journal and completes, its call made once", { timeout: 60_000 }, async (t) => {
  const { row, calls, thrown, handedBack } = await faulted(t, () => new StoreDeadline(8_000));
  assert.deepEqual(thrown, ["StoreDeadline"], "one fault");
  assert.equal(row.state, "ended", `resumed and completed: ${row.summary}`);
  assert.equal(handedBack, 1, "handed back once, to resume");
  assert.equal(calls.length, 1, "the guarded call is not made again on the resume");
});

test("a store that fails every step ends the run in words once its budget is spent", { timeout: 60_000 }, async (t) => {
  const { row, handedBack } = await faulted(t, () => new StoreDeadline(8_000), { every: true });
  assert.equal(row.state, "failed");
  assert.match(row.summary, /store/i, "the end names the store's fault");
  assert.match(row.summary, /\d+ times/, "and how many times it was tried");
  assert.ok(handedBack >= 1, "it was handed back before its budget was spent");
});

test("a fault no retry can mend (a row the store's constraints refuse) ends the run at once", { timeout: 60_000 }, async (t) => {
  const { row, handedBack } = await faulted(t, () => new StoreConstraint("a row the store refused"));
  assert.equal(row.state, "failed");
  assert.equal(handedBack, 0, "never handed back");
});
