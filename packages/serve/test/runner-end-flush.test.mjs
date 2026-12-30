// A run's end is its release (the store's rule: a write that makes the run final clears its runner and moves its epoch on),
// and a confirmed final outcome is always made durable before the runner says it released the run: the end, then a flush,
// then the release (a no-op on a final run), in that order, whatever came between. Two ways that order could break: a
// resume that fails on a run with a stop waiting (the runner ends it stopped itself, and the end's own write refused the
// other rows: nothing is taken after it), and a renew answered Fenced right after the loop's own end commit (expected,
// never a lost claim). Both are driven by the store's recorded calls, never by timing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { UNANSWERED_AT_CANCEL, WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { commandRow, fauxLoops, observed, queue, recorder, stores, until } from "./runner-support.mjs";

const TIMING = { leaseMs: 2_000, renewEveryMs: 40, stopMarginMs: 500, pollMs: 20, commandPollMs: 30, resumeTries: 3, resumeBackoffMs: 300 };

test("a parked run with a raise and a stop waiting, whose resume fails, ends stopped by its own write: the raise refused in that write, then a flush, then the release", async (t) => {
  const faux = fauxLoops({ park: true, turns: 2, turnMs: 10 });
  let failing = false;
  const createLoop = (deps) => {
    const loop = faux.createLoop(deps);
    const start = loop.start;
    loop.start = async (claim) => {
      if (failing && claim.from === "parked") throw new Error("the harness could not start");
      return start(claim);
    };
    return loop;
  };
  const { server, runners: [store] } = await stores({ runners: 1 });
  const record = recorder();
  const events = [];
  const runner = startRunner({ store: observed(store, record), createLoop, name: "runner-a", ...TIMING, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(async () => {
    const run = await server.runs.get("run-1");
    return run.state === "parked" && run.runner === null;
  }, "the run parks and is released");
  failing = true;
  const raise = await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 5 } });
  await sendCommand(server, "run-1", { kind: "stop" });
  // Precondition: the runner finished with the run, said released or failed in words (bounded).
  await until(() => events.some((event) => event.type === "released" && event.end === "stopped") || events.some((event) => event.type === "error"), "precondition: the runner is done with the run (released, or an error)");
  // The property, first: the end write (the raise refused in it), then a flush, then the release.
  assert.match(record.ops.join(" | "), /stopped run-1 \| flush \| release run-1/, `the end, then a flush, then the release: ${record.ops.join(" | ")}; events ${JSON.stringify(events.filter((event) => event.type !== "claimed"))}`);
  const row = await commandRow(server, "run-1", raise.id);
  assert.equal(row.refused, "the run was stopped before this command was taken", "the raise refused by the end's own write");
  assert.ok(events.some((event) => event.type === "refused" && event.commandId === raise.id), "and said refused");
  assert.deepEqual(events.filter((event) => event.type === "error"), [], "no error on the way");
});

test("a person's message a stop withdrew before its turn began is said refused, with its own reason, by the end that refused it", async (t) => {
  const faux = fauxLoops({ turns: 1, turnMs: 10 });
  // The harness cannot start: the runner ends the run stopped itself, on the stop's row.
  const createLoop = (deps) => ({ ...faux.createLoop(deps), start: async () => { throw new Error("the harness could not start"); } });
  const { server, runners: [store] } = await stores({ runners: 1 });
  const events = [];
  await queue(server, "run-1");
  // No runner has the run yet, so the one that comes finds the message and the stop together, before any turn began.
  const message = await sendCommand(server, "run-1", { kind: "steer", body: { text: "Go on.", message_id: "m1" } });
  await sendCommand(server, "run-1", { kind: "stop" });
  const runner = startRunner({ store: observed(store, recorder()), createLoop, name: "runner-b", ...TIMING, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await until(() => events.some((event) => event.type === "released" && event.end === "stopped"), "the runner ends the run stopped and releases it");
  const row = await commandRow(server, "run-1", message.id);
  assert.equal(row.refused, WITHDRAWN_BY_STOP, "the message is withdrawn, never run");
  assert.deepEqual(events.filter((event) => event.type === "refused").map((event) => [event.commandId, event.reason]), [[message.id, WITHDRAWN_BY_STOP]], "and said refused, in its own words");
  assert.equal((await server.runs.get("run-1")).state, "stopped");
});

test("the loop's own end commit makes its run ending at once, its teardown included: no renew meets the end's epoch, no lost claim is said, and the end is flushed and released before the runner says released", async (t) => {
  const faux = fauxLoops({ turns: 1, turnMs: 10 });
  const { server, runners: [store] } = await stores({ runners: 1 });
  const record = recorder();
  const events = [];
  let freeOther = () => {};
  const otherHeld = new Promise((resolve) => (freeOther = resolve));
  t.after(() => freeOther());
  const createLoop = (deps) => {
    const loop = faux.createLoop(deps);
    const start = loop.start;
    loop.start = async (claim) => {
      // run-2 keeps the runner renewing all the while: held until the case is done, then given back.
      if (claim.runId === "run-2") {
        await otherHeld;
        return { state: "interrupted" };
      }
      const end = await start(claim);
      // The loop's teardown, held until two renews of the runner's other run came after run-1's end commit landed (the
      // second only once the first was answered): a renew of run-1 in that window would meet its end's epoch.
      const after = record.calls.length;
      await until(() => record.calls.slice(after).filter((call) => call.op === "renew" && call.runId === "run-2").length >= 2, "precondition: two renews after run-1's end commit");
      return end;
    };
    return loop;
  };
  const runner = startRunner({ store: observed(store, record), createLoop, name: "runner-a", ...TIMING, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await queue(server, "run-2");
  await until(() => events.some((event) => event.type === "released" && event.runId === "run-1"), "precondition: the runner says run-1 released");
  // The property: its own end is no lost claim, and it is made durable before it is said released.
  assert.deepEqual(events.filter((event) => event.type === "claim-lost" && event.runId === "run-1"), [], "run-1's own end is never said a lost claim");
  assert.match(record.ops.join(" | "), /ended run-1 \| flush \| release run-1/, `the end, then a flush, then the release: ${record.ops.join(" | ")}`);
  const run = await server.runs.get("run-1");
  assert.deepEqual([run.state, run.runner], ["ended", null]);
});

for (const kind of ["stop", "cancel"]) test(`a ${kind} finds a message and a raise waiting: the message is refused in the ${kind}'s words, the raise in the end's`, async (t) => {
  const faux = fauxLoops({ turns: 1, turnMs: 10 });
  const createLoop = (deps) => ({ ...faux.createLoop(deps), start: async () => { throw new Error("the harness could not start"); } });
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  // Sent for its turn alone, so the stop's end refuses it too: a person's message, told that it did not run and to send it again.
  const message = await sendCommand(server, "run-1", { kind: "steer", body: { text: "Go on.", message_id: "m1", reopens: false } });
  const raise = await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 5 } });
  const end = await sendCommand(server, "run-1", { kind });
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  await until(async () => (await server.runs.get("run-1")).endedAt !== null, "the end");
  const stopped = "the run was stopped before this command was taken";
  assert.deepEqual(await Promise.all([message, raise, end].map(async (one) => (await commandRow(server, "run-1", one.id)).refused)), [kind === "cancel" ? UNANSWERED_AT_CANCEL : WITHDRAWN_BY_STOP, stopped, null]);
});
