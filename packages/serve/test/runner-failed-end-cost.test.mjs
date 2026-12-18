// The runner ends a reopened run itself when its loop throws. All sums must see the cost of this end,
// even if the previous end left a price on the row and the journal cannot be read this time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { recordPromotion } from "../dist/learn/promote.js";
import { keyedBesideOf, noteLearningChild } from "../dist/learning-work.js";
import { usageRoute } from "../dist/routes/usage.js";
import { sendCommand } from "../dist/runner/commands.js";
import { replayView } from "../dist/runner/promotion.js";
import { startRunner } from "../dist/runner/runner.js";
import { agentCostOverStore } from "../dist/store-reads/learning.js";
import { listRuns } from "../dist/store-reads/runs.js";
import { queue, stores, until } from "./runner-support.mjs";

async function book(journal, turn, usd) {
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  await commitWrites(journal, [
    ...(turn === 1 ? [{ type: "conversation", value: { id: 1 } }] : []),
    await entry("runner.request", { turn, model: "m", heldUsd: usd }),
    await entry("runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, rule: "answered" }),
  ], ctx);
}

async function followUp(t, { unread = false, fallback = false, stop = false } = {}) {
  const { server, runners: [store] } = await stores();
  await queue(server, "child");
  const first = await store.claim("child", "first", { leaseMs: 30_000 });
  await book(store.journal(first), 1, 0.25);
  await store.runs.update(first, { state: "ended", costUsd: 0.25, costUpperBound: fallback });
  const steer = await server.runs.reopen("child", { kind: "steer", body: { text: "Continue." } });
  if (stop === "parked") {
    const claim = await store.claim("child", "parking", { leaseMs: 30_000 });
    await store.take(claim, steer.id);
    await book(store.journal(claim), 2, 0.125);
    await store.release(claim, { state: "parked" });
    await sendCommand(server, "child", { kind: "stop" });
  }
  let failedEpoch;
  const events = [];
  const open = store.journal.bind(store);
  store.journal = (claim) => {
    const journal = open(claim);
    if (failedEpoch === undefined || (stop === "retry" && claim.epoch !== failedEpoch)) return journal;
    return new Proxy(journal, {
      get(target, key) {
        if ((unread && key === "scanEntries") || (fallback && key === "commit")) {
          return async () => { throw new Error("journal unavailable"); };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const runner = startRunner({
    store, name: "second", pollMs: 20, endRetryBackoffMs: 1, endRetryCapMs: 1, endRetryAtCap: 1,
    onEvent: (event) => events.push(event),
    createLoop: ({ journal }) => ({
      async start(claim) {
        if (stop !== "parked") {
          await store.take(claim, steer.id);
          await book(journal(claim), 2, 0.125);
          if (stop) await sendCommand(server, "child", { kind: "stop" });
        }
        failedEpoch = claim.epoch;
        throw new DOMException("request record refused", "AbortError");
      },
      async stop() {},
      async deliver() { return { taken: false }; },
    }),
  });
  t.after(() => runner.close());
  await until(async () => (await server.runs.get("child")).state === (stop ? "stopped" : "failed"), "the failed follow-up ends");
  assert.notEqual(failedEpoch, undefined, "the follow-up booked its request before the failure");
  if (stop && unread) assert.ok(events.some((event) => event.type === "handed-back" && event.cause === "end_retry"));
  return server;
}

async function usage(store) {
  const read = usageRoute({ store, ctx, agents: { request: (fn) => fn(), store: { listRuns: () => listRuns(store, {}, ctx) } } });
  return read(new URL("http://agentrun.invalid/usage?group_by=meter&from=2000-01-01T00:00:00Z&to=2100-01-01T00:00:00Z"));
}

async function keyedLearning(store) {
  await noteLearningChild(store.settings, "parent", { run: "child", kind: "replay", keyed: true, at: Date.now() });
  return keyedBesideOf(store, "parent");
}

async function promotion(store) {
  const record = { workflow: "answer", digest: "draft", at: new Date().toISOString(), decided: "replaying", reason: "checking", runs: ["child"], replay_id: "check" };
  assert.ok((await recordPromotion(store.learning, "agent-1", record, () => true, { anyDigest: true })).won);
  return (await replayView({ store, agentId: "agent-1" }, "answer", "draft", "check")).cost_usd;
}

test("a failed follow-up with a readable journal counts both turns in usage, learning and promotion", async (t) => {
  const server = await followUp(t);
  const report = await usage(server);
  assert.deepEqual([report.total_usd, report.unpriced_runs], [0.375, 0]);
  assert.equal(await keyedLearning(server), 0.375);
  assert.equal(await promotion(server), 0.375);
});

test("usage counts a failed follow-up with an unread booking as unpriced", async (t) => {
  const server = await followUp(t, { unread: true });
  const report = await usage(server);
  assert.equal(report.unpriced_runs, 1);
  assert.equal((await server.runs.get("child")).costUsd, null);
});

for (const sum of [keyedLearning, promotion]) {
  test(`${sum.name} reports an unknown replay cost when the failed follow-up's booking cannot be read`, async (t) => {
    const server = await followUp(t, { unread: true });
    assert.equal(await sum(server), null);
  });
}

test("the row-only fallback also clears the earlier price when the journal refuses the end", async (t) => {
  const server = await followUp(t, { unread: true, fallback: true });
  const row = await server.runs.get("child");
  assert.deepEqual([row.costUsd, row.costAtMostUsd], [null, null]);
});

test("the learning cost series counts the failed run as unknown after an unread booking", async (t) => {
  const server = await followUp(t, { unread: true });
  const series = await agentCostOverStore(server, "agent-1");
  assert.equal(series.unknown_cost_runs, 1);
  assert.equal(series.runs[0].total_usd, null);
});

test("a stop waiting when the loop throws still closes at the whole booking", async (t) => {
  const server = await followUp(t, { stop: true });
  assert.equal((await server.runs.get("child")).costUsd, 0.375);
});

// The journal refused the stop's withdrawal scan. The next claim only retries the end.
// There is no learning deadline, paid session or loop to supply the missing cost.
for (const stop of ["retry", "unread"]) {
  test(`an ordinary stop retried without a loop replaces the previous price when the journal ${stop === "retry" ? "recovers" : "stays unreadable"}`, async (t) => {
    const server = await followUp(t, { stop, unread: true });
    assert.equal((await server.runs.get("child")).costUsd, stop === "retry" ? 0.375 : null);
  });
}

test("a parked follow-up whose resume throws with a stop waiting closes at the whole booking", async (t) => {
  const server = await followUp(t, { stop: "parked" });
  assert.equal((await server.runs.get("child")).costUsd, 0.375);
});
