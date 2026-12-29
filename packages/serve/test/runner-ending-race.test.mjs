// A run that ends while the runner is still talking to its loop or the store about it: nothing of the claim is written
// after the release, and nothing in flight at the end reads as a lost claim.
// (a) a command whose loop.command() is still pending when start() resolves: finish waits for it, so no take of it is
//     written after the release, and no claim-lost is emitted. The row itself is settled by the end's commit, in the
//     end's words: no final run keeps an untaken row (the store refuses the leftovers in the write that makes it final),
//     and holding every loop's end for its in-flight commands would move endWaitMs into every loop;
// (b) a renew in flight when the run ends and answered before or after the release: no claim-lost is emitted;
// (c) a command() that answers only after finish's wait ran out and the release: no store call and no event follow it;
// (d) a person's message that reopens the run after its end commit (the store's release) and before the runner's own
//     release: the runner claims it once and holds that claim, starts its loop only once the first claim settled, and
//     its first claim's end still says released;
// (e) that reopened run's claim lost while it waits (its renews never land): its loop is never started, so no process
//     takes the run's folders back from under the runner that holds it now;
// (f) that reopened run's rows reach its loop only once its loop started, and its first delivery hands them on: no poll
//     or written-row delivery reaches the loop while the first claim settles (a run process's host answers { later }
//     then, which moved the cursor past the reopen's row, and the adapter loop holds a steer until it opens, which let
//     the first delivery answer at once with the row still on its way), so deps.delivered resolves with the row there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner } from "../dist/runner/runner.js";
import { endedReason, sendCommand } from "../dist/runner/commands.js";
import { commandRow, fakeClock, fauxLoops, nextOrder, observed, queue, recorder, sleep, stores, until, within } from "./runner-support.mjs";

const TIMING = { leaseMs: 2_000, renewEveryMs: 500, stopMarginMs: 500, pollMs: 20, commandPollMs: 20 };

/** A loop that runs until `control.end()` (which commits the run's end, so it is not claimed again), and whose command()
 *  answers only when `control.answer(outcome)` is called. */
function heldLoop() {
  const control = { started: false, commands: [] };
  const createLoop = (deps) => ({
    start: (claim) =>
      new Promise((resolve) => {
        control.started = true;
        control.end = async () => {
          const journal = deps.journal(claim);
          const end = await journal.mintId();
          journal.stage({ run: { state: "ended" }, effect: end });
          await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: end, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
          resolve({ state: "ended" });
        };
      }),
    command: (command) =>
      new Promise((resolve) => {
        control.commands.push(command);
        control.answer = (outcome) => resolve(outcome);
      }),
    stop: async () => {},
  });
  return { control, createLoop };
}

async function running(t, timing = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  const record = recorder();
  const events = [];
  const { control, createLoop } = heldLoop();
  const runner = startRunner({
    store: observed(store, record),
    createLoop,
    name: "runner-a",
    ...TIMING,
    ...timing,
    onEvent: (event) => events.push({ ...event, order: nextOrder() }),
  });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => control.started, "the loop runs");
  return { server, record, events, control };
}

/** When the run's release was asked of the store, in the order things happened. */
const releasedAt = (record) => record.calls.find((call) => call.op === "release")?.order;

test("(a) a command still with the loop when the run ends: settled by the end in the end's words, nothing taken after the release, and no claim is lost", async (t) => {
  const { server, record, events, control } = await running(t);
  // A raise as the command still with the loop: a person's message (a steer) waiting at a completed run's end opens the run
  // again instead of being settled by it (store-run-reopen.test.mjs, runner-message-while-working.test.mjs).
  const steer = await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 5 } });
  await until(() => control.commands.length === 1, "the raise reaches the loop");

  control.end();
  await sleep(150);
  control.answer({ refused: "the loop's own reason" });
  await until(() => releasedAt(record) !== undefined, "the release");
  await sleep(150);

  const release = releasedAt(record);
  const takes = record.calls.filter((call) => call.op === "take");
  assert.ok(takes.length > 0, "the refusal is written");
  assert.deepEqual(takes.filter((call) => call.order > release), [], `no take after the release: ${JSON.stringify(record.calls)}`);
  // The end's commit settled it (it was never taken): the loop's later answer writes nothing over it.
  assert.equal((await commandRow(server, "run-1", steer.id)).refused, endedReason("ended"), "settled by the end, in the end's words");
  assert.deepEqual(events.filter((event) => event.type === "claim-lost"), []);
});

// Send the renewal under a live claim, but let it reach the store only once the end has moved the epoch.
// In the first case the loop is still tearing down when the answer arrives. In the second the runner has
// already announced release. Neither answer is evidence that another runner took this claim.
for (const when of ["before", "after"]) {
  test(`(b) a renewal fenced by the end itself, answered ${when} release, leaves the attempt intact`, async (t) => {
    const clock = fakeClock(1_000_000);
    const { server, runners: [raw] } = await stores({ time: clock.now });
    await queue(server, "run-1");
    const record = recorder();
    const base = observed(raw, record);
    const trace = [];
    const started = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const landed = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const renew = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const released = Promise.withResolvers();
    const store = {
      ...base,
      runAttempts: {
        ...raw.runAttempts,
        async lapsed(...args) {
          trace.push("lapsed");
          return raw.runAttempts.lapsed(...args);
        },
      },
      async renewMany(claims, options) {
        trace.push("renew");
        await renew.promise;
        const result = await base.renewMany(claims, options);
        trace.push(result[0].kind);
        reply.resolve(result);
        return result;
      },
      async release(claim, options) {
        trace.push("release");
        return base.release(claim, options);
      },
    };
    const { createLoop, loops } = fauxLoops({ turns: 0 });
    t.mock.timers.enable({ apis: ["setInterval"] });
    const runner = startRunner({
      ...TIMING, clock, store, name: "runner-a",
      createLoop(deps) {
        const loop = createLoop(deps);
        return {
          ...loop,
          async start(claim) {
            started.resolve(claim);
            await commit.promise;
            const end = await loop.start(claim);
            trace.push("ended");
            landed.resolve();
            await finish.promise;
            return end;
          },
        };
      },
      onEvent(event) {
        if (event.type === "claim-lost" || event.type === "error") trace.push(event.type);
        if (event.type === "released") {
          trace.push("released");
          released.resolve(event);
        }
      },
    });
    try {
      const claim = await within(started.promise, "loop started");
      t.mock.timers.tick(TIMING.renewEveryMs);
      assert.deepEqual(trace, ["renew"]);
      commit.resolve();
      await within(landed.promise, "the loop committed its end");
      const row = await server.runs.get(claim.runId);
      assert.deepEqual([row.state, row.runner, row.epoch], ["ended", null, claim.epoch + 1]);

      if (when === "after") {
        finish.resolve();
        await within(released.promise, "release before the renewal reply");
      }
      renew.resolve();
      const results = await within(reply.promise, "the store answered the outstanding renewal");
      assert.deepEqual(results.map((result) => result.kind), ["fenced"]);
      await nextTurn(); // renewAll has consumed the reply and cleared its in-flight flag.
      t.mock.timers.tick(TIMING.renewEveryMs);
      finish.resolve();
      const event = await within(released.promise, "the runner reported release");
      assert.deepEqual([event.runId, event.epoch, event.end], [claim.runId, claim.epoch, "ended"]);
      assert.deepEqual(trace, when === "before"
        ? ["renew", "ended", "fenced", "release", "released"]
        : ["renew", "ended", "release", "released", "fenced"]);
      assert.deepEqual(record.ops, ["ended run-1", "flush", "release run-1"]);
      assert.deepEqual(loops[0].stopCalls, []);
      assert.equal(loops[0].deps.signal.aborted, false);
      const attempts = await server.runAttempts.forRun(claim.runId);
      assert.deepEqual(attempts.map(({ epoch, cause, cut }) => [epoch, cause, cut]), [[claim.epoch, null, null]]);
    } finally {
      commit.resolve();
      renew.resolve();
      finish.resolve();
      await runner.close();
    }
  });
}

test("(c) a command() that answers only after finish's wait ran out and the release: no store call and no event follow it", async (t) => {
  const { server, record, events, control } = await running(t, { endWaitMs: 200 });
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 5 } });
  await until(() => control.commands.length === 1, "the raise reaches the loop");

  // The store answers the release only once the test lets it (a loaded Postgres's slow release): the runner says
  // released after that answer, so the late answer below is let go only once the run's release is said.
  let letRelease;
  record.holdRelease = new Promise((resolve) => (letRelease = resolve));
  control.end();
  await until(() => releasedAt(record) !== undefined, "the release asked, once the wait ran out", 5_000);
  letRelease();
  await until(() => events.some((event) => event.type === "released"), "the release said", 5_000);
  const calls = record.calls.length;
  const said = events.length;
  control.answer({ refused: "an answer after the release" });
  await sleep(200);
  assert.deepEqual(record.calls.slice(calls), [], "no store call after the late answer");
  assert.deepEqual(events.slice(said), [], "no event after the late answer");
});

test("(d) a run reopened between its end commit and the runner's release is claimed once and held, its loop started only once the first claim settled, and the first claim's end still says released", async (t) => {
  const { server, record, events, control } = await running(t);
  let letRelease;
  record.holdRelease = new Promise((resolve) => (letRelease = resolve));
  t.after(() => letRelease());
  control.started = false;
  await control.end();
  await until(() => releasedAt(record) !== undefined, "the first claim's release asked");
  assert.equal((await server.runs.get("run-1")).state, "ended", "the end commit landed");

  await server.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  await until(() => record.claims.length === 2, "the reopened run claimed");
  const second = record.claims[1].epoch;
  await until(() => events.some((event) => (event.type === "claimed" && event.claim.epoch === second) || event.type === "error"), "the reopen's claim held or given back");
  assert.deepEqual(events.filter((event) => event.type === "error" || event.type === "handed-back"), [], "the reopen's claim is not given back");
  // Held and renewed, its loop not started while the first claim is still letting go: a run's process cleaning up its
  // folders (a slot's reap, its scratch swept) never runs under the next one's.
  await sleep(300);
  assert.equal(control.started, false, "the reopened run's loop waits for the first claim to settle");

  letRelease();
  const first = record.claims[0].epoch;
  await until(() => events.some((event) => (event.type === "released" && event.epoch === first) || event.type === "error"), "the first claim's end settles");
  assert.deepEqual(events.filter((event) => event.type === "error"), [], "the first claim's release is no fenced write");
  await until(() => control.started, "the reopened run's loop runs once the first claim settled");
  assert.equal(record.claims.length, 2, `one claim for the reopen: ${JSON.stringify(record.claims)}`);
});

test("(e) a reopened run whose claim is lost while it waits for the first claim to settle never starts its loop", async (t) => {
  const { server, record, events, control } = await running(t);
  let letRelease;
  record.holdRelease = new Promise((resolve) => (letRelease = resolve));
  t.after(() => letRelease());
  control.started = false;
  await control.end();
  await until(() => releasedAt(record) !== undefined, "the first claim's release asked");

  await server.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  await until(() => record.claims.length === 2, "the reopened run claimed");
  const second = record.claims[1].epoch;
  // The reopen's claim is never renewed again: it runs out while the first claim is still letting go.
  let letRenewGo;
  record.holdRenew = new Promise((resolve) => (letRenewGo = resolve));
  t.after(() => letRenewGo());
  await until(() => events.some((event) => event.type === "claim-lost" && event.epoch === second), "the reopen's claim lost", 5_000);

  letRelease();
  const first = record.claims[0].epoch;
  await until(() => events.some((event) => event.type === "released" && event.epoch === first), "the first claim's end settles");
  await sleep(300);
  assert.equal(control.started, false, "a claim lost while it waited starts no loop");
});

test("(f) a reopened run's rows reach its loop only once it started, and its first delivery hands them on before deps.delivered", async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  const record = recorder();
  const loops = [];
  // Claim 1 runs until `end()` commits the run's end. Claim 2 answers a row it gets before its start { later } (as a run
  // process's host does before its process is up) and takes one it gets after; its start waits for deps.delivered.
  const createLoop = (deps) => {
    const loop = { started: false, before: [], after: [] };
    loops.push(loop);
    return {
      start: (claim) => {
        loop.started = true;
        if (loops.length === 1) return new Promise((resolve) => (loop.end = async () => {
          const journal = deps.journal(claim);
          const end = await journal.mintId();
          journal.stage({ run: { state: "ended" }, effect: end });
          await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: end, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
          resolve({ state: "ended" });
        }));
        return deps.delivered.then(() => {
          loop.atDelivered = [...loop.after];
          return { state: "parked" };
        });
      },
      command: async (row) => {
        if (!loop.started) return (loop.before.push(row.id), { later: "the run's loop has not started" });
        loop.after.push(row.id);
        return { taken: true };
      },
      stop: async () => {},
    };
  };
  const runner = startRunner({ store: observed(store, record), createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => loops[0]?.started, "the loop runs");
  let letRelease;
  record.holdRelease = new Promise((resolve) => (letRelease = resolve));
  t.after(() => letRelease());
  await loops[0].end();
  await until(() => releasedAt(record) !== undefined, "the first claim's release asked");

  const reopened = await server.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  await until(() => record.claims.length === 2, "the reopened run claimed");
  // Polls (commandPollMs 20) and the reopen's written row both come due while the first claim is still letting go.
  await sleep(300);
  assert.equal(loops.length, 2, "the reopen's loop made");
  assert.deepEqual(loops[1].before, [], "no row reaches a loop before its start");

  letRelease();
  await until(() => loops[1].atDelivered !== undefined, "the reopened run's loop past deps.delivered");
  const rows = (await server.commands("run-1", 0)).filter((row) => row.kind === "steer").map((row) => row.id);
  assert.ok(rows.length === 1, `the reopen wrote its steer: ${JSON.stringify(rows)} (${JSON.stringify(reopened)})`);
  assert.deepEqual(loops[1].atDelivered, rows, "the reopen's steer had reached the loop when deps.delivered resolved");
});
