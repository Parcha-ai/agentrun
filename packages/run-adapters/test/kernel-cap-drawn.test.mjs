// What one provider's charges have spent and hold (RunCap.drawn), read in turn with the run's admissions: the figure a move
// out of that provider's allowance is judged by. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "../dist/testing.js";
import * as cap from "../dist/kernel/cap/index.js";

const PRICED = { id: "m", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000, chargedBy: "anthropic" };
const step = (id, chargedBy, holdUsd, more = {}) => ({ id, name: "search", holdUsd, basis: "one search", chargedBy, ...more });
const drawnOf = async (runCap, provider) => {
  let seen;
  await runCap.drawn(provider, (usd) => void (seen = usd));
  return seen;
};
async function capOn(options = {}, earlier = []) {
  const store = memorySessionStore();
  if (earlier.length) await (await store.open("earlier")).append(earlier);
  const state = { allowances: [{ provider: "parallel", usd: 1 }, { provider: "anthropic", usd: 1 }] };
  const runCap = cap.runCap({ sessions: store, capUsd: () => 2, modelOf: () => PRICED, allowances: () => state.allowances, ...options });
  return { runCap, state, tools: await runCap.tools(await store.open(cap.TOOL_SESSION)) };
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

test("a provider has drawn what it spent, what it holds now, and what an earlier claim left held; no other's charge is in it", async () => {
  const { runCap, tools } = await capOn({}, [
    { kind: "runner.request", data: { turn: 1, model: "m", heldUsd: 0.1, charged_by: "parallel" } },
    { kind: "runner.turn", data: { turn: 1, usd: 0.05, bookedUsd: 0.05 } },
    { kind: "runner.request", data: { turn: 2, tool: "computer", heldUsd: 0.2, hold: true, charged_by: "parallel" } },
  ]);
  near(await drawnOf(runCap, "parallel"), 0.25);
  await tools.admit(step("held", "parallel", 0.3));
  await tools.admit(step("other", "exa", 0));
  near(await drawnOf(runCap, "parallel"), 0.55);
  await tools.settle("held", 0.125);
  near(await drawnOf(runCap, "parallel"), 0.375);
  assert.equal(await drawnOf(runCap, "anthropic"), 0);
});

test("on a run with rates it is the host's dollars; a provider the host absorbs has drawn nothing; a charge with no figure is not known", async () => {
  const rated = await capOn({ rateOf: (by) => (by === "parallel" ? 2 : 1) });
  await rated.tools.admit(step("a", "parallel", 0.1));
  await rated.tools.settle("a", 0.1);
  await rated.tools.admit(step("b", "parallel", 0.15));
  near(await drawnOf(rated.runCap, "parallel"), 0.5);
  const absorbed = await capOn({ absorbs: (by) => by === "parallel" });
  await absorbed.tools.admit(step("a", "parallel", 0.4));
  assert.equal(await drawnOf(absorbed.runCap, "parallel"), 0);
  const unknown = await capOn({}, [{ kind: "runner.request", data: { turn: 1, model: "m", charged_by: "parallel" } }]);
  assert.equal(await drawnOf(unknown.runCap, "parallel"), null);
});

test("no step is admitted between the read and what it sets aside: one asked after it sees the room that is left", async () => {
  const { runCap, state, tools } = await capOn();
  await tools.admit(step("before", "parallel", 0.6, { hold: true }));
  const moved = runCap.drawn("parallel", (usd) => {
    near(usd, 0.6);
    state.allowances = [{ provider: "parallel", usd: 0.6 }, { provider: "anthropic", usd: 1 }, { provider: "aside", usd: 0.4 }];
  });
  const after = tools.admit(step("after", "parallel", 0.1));
  await moved;
  await assert.rejects(after, /parallel's allowance has \$0 left/);
});
