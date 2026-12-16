// A paid step or decision whose settle the run's ledger fails to write (its runner.turn refused by the store) stays
// open on its claim: settled again, it is booked once, at the figure given, and the run counts it once. The settle that
// fails says so (it rejects); it never leaves the step gone, so the caller's second ask lands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const capOf = (store, capUsd) => cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined });
const job = { id: "c1#1", name: "mcp:fal/submit_job", holdUsd: 0.3, basis: "fal's price for a job: $0.15 per image × 2", call: "c1", chargedBy: "fal", pending: true };
/** `inner` whose first `failures` writes of a runner.turn the store refuses: by default one settle's, refused on its
 *  first try and on the two retries the runner makes of it (runner.ts TURN_WRITE_RETRY_MS). */
const turnFails = (inner, failures = 3) => {
  let left = failures;
  return { key: inner.key, ...(inner.scope === undefined ? {} : { scope: inner.scope }), sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (left > 0 && records.some((r) => r.kind === RUNNER_RECORDS.turn)) {
      left -= 1;
      throw new Error("the disk is full");
    }
    await inner.append(records);
  } };
};
const turnsOf = async (store, key) => (await store.read(key)).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);

for (const [where, scope] of [["", undefined], [", its claim's scope known in this process,", "run-1"]]) {
  test(`a paid step whose settle fails to write stays open${where} and, settled again, is booked once at the figure given`, async () => {
    const store = memorySessionStore(scope === undefined ? {} : { scope });
    const tools = await capOf(store, 1).tools(turnFails(await store.open(cap.TOOL_SESSION)));
    await tools.admit(job);
    await assert.rejects(tools.settle(job.id, 0.15), /the disk is full/, "the failed write is told");
    assert.deepEqual(await turnsOf(store, cap.TOOL_SESSION), [], "nothing written");
    near(tools.spentUsd() + tools.heldUsd(), 0.15, "the run counts it once while its settle is unwritten");
    near(await tools.settle(job.id, 0.15), 0.15, "settled again, at the figure given");
    assert.deepEqual((await turnsOf(store, cap.TOOL_SESSION)).map(({ usd }) => usd), [0.15], "booked once");
    near(tools.spentUsd(), 0.15, "the run's paid spend counts it once");
    near(tools.heldUsd(), 0, "nothing held");
    assert.deepEqual(sessionSpendOf(await store.read(cap.TOOL_SESSION)).cost, { usd: 0.15, soFarUsd: 0.15, unpriced: 0 }, "its cost is known");
    await assert.rejects(tools.settle(job.id, 0.15), /no paid call c1#1 is under way/, "a step settled is gone");
    // The run's next claim books nothing more: the step is answered.
    await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION));
    assert.deepEqual((await turnsOf(store, cap.TOOL_SESSION)).map(({ usd }) => usd), [0.15], "the next claim books it no more");
  });
}

test("a paid step never answered whose settle at its hold fails to write once is booked at its hold, once", async () => {
  const store = memorySessionStore();
  const tools = await capOf(store, 1).tools(turnFails(await store.open(cap.TOOL_SESSION)));
  await tools.admit(job);
  await assert.rejects(tools.settle(job.id, 0.3), /the disk is full/);
  near(await tools.settle(job.id, 0.3), 0.3, "settled again");
  assert.deepEqual((await turnsOf(store, cap.TOOL_SESSION)).map(({ usd }) => usd), [0.3], "booked once at its hold");
  near(tools.spentUsd(), 0.3, "counted once");
});

test("a decision whose settle fails to write stays open and, settled again, is booked once", async () => {
  const store = memorySessionStore();
  const key = cap.DECISION_SESSION;
  const decisions = await capOf(store, undefined).decisions(turnFails(await store.open(key)));
  await decisions.admit({ kind: "decision", id: "d1", model: "unreadable", inputTokens: 10 });
  await assert.rejects(decisions.settle("d1", { usd: 0.01 }), /the disk is full/);
  await decisions.settle("d1", { usd: 0.01 });
  assert.deepEqual((await turnsOf(store, key)).map(({ usd }) => usd), [0.01], "booked once");
  near(decisions.spentUsd(), 0.01, "counted once");
});

test("two settles of one step asked at once book it once", async () => {
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  // Each write takes a moment, so the second settle is asked while the first one's write is under way.
  const slow = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => { await new Promise((resolve) => setTimeout(resolve, 20)); await inner.append(records); } };
  const tools = await capOf(store, 1).tools(slow);
  await tools.admit(job);
  await Promise.allSettled([tools.settle(job.id, 0.15), tools.settle(job.id, 0.15)]);
  assert.deepEqual((await turnsOf(store, cap.TOOL_SESSION)).map(({ usd }) => usd), [0.15], "booked once");
  near(tools.spentUsd(), 0.15, "counted once");
});
