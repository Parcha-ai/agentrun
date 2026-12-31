// A turn's figure beside the run's cap (TurnFigure): a step goes out only if it fits both, whichever leaves less room
// judges it, and it counts what the run spent from the message that gave it. Under a figure that leaves more room than the
// cap does, or with none, every answer is the cap's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";
import { SONNET } from "./kernel-cap-support.mjs";

/** A run under `capUsd` with `figure` (read at each check), its model session holding `spent` dollars already booked. */
async function runOn(capUsd, figure, { spent = 0, extra = {} } = {}) {
  const store = memorySessionStore();
  if (spent) {
    const writer = await store.open("earlier");
    await writer.append([{ kind: RUNNER_RECORDS.request, data: { turn: 1, model: SONNET.id, heldUsd: spent } }, { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: spent, bookedUsd: spent } }]);
  }
  const run = cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => SONNET, turnFigure: () => figure, ...extra });
  return { store, run };
}
/** The next model request: 10,000 input tokens ($0.0375 at the cache-write rate, the worst case) asking 32,000 output tokens ($0.48), 1,024 at the least ($0.01536). */
const request = (extra = {}) => ({ model: SONNET.id, inputTokensMax: 10_000, outputTokensAsked: 32_000, outputTokensLeast: 1_024, turn: 1, maxTurns: null, key: "step:turn", label: "turn", inFlight: [], ...extra });
const answerOf = async (capUsd, figure, options) => (await runOn(capUsd, figure, options)).run.before(request());
/** An admission or a refusal as a plain value (a stop's price is a function). */
const plain = (answer) => JSON.parse(JSON.stringify(answer));

test("a request past the turn's figure is not sent, far under the run's cap, in the turn's words", async () => {
  const answer = await answerOf(100, { usd: 0.04, fromUsd: 0 });
  assert.equal(answer.refuse, "spend_cap_reached (out of budget): Not sent: this turn may cost $0.04, and the next step needs at least $0.06. Send a message to go on; a figure for its turn of at least $0.06 sends this step.");
  assert.equal(answer.forGood, false);
  const park = cap.parkOf(new cap.CapRefused(answer.refuse, { forGood: false, spentUsd: 0, figures: answer.figures }), 100);
  assert.equal(park.outcome, "parked");
  assert.deepEqual([park.pending.limit, park.pending.cap_usd, park.pending.spent_usd, park.pending.needs_usd, park.pending.least_cap_usd, park.pending.suggested_cap_usd], ["turn", 0.04, 0, 0.05286, 0.06, 0.06]);
});

test("within the figure a request is sent with the output the turn has left, never the run's", async () => {
  const answer = await answerOf(100, { usd: 0.18, fromUsd: 0 });
  // $0.18 less $0.0375 of input buys 9,500 output tokens.
  assert.equal(answer.outputTokensMax, 9_500);
  assert.ok(answer.holdUsd <= 0.18 + 1e-9);
  assert.equal(answer.capCut.capUsd, 0.18, "a cut there is the turn's");
});

test("a turn counts what the run spent from its message, never what came before it", async () => {
  // $5 spent before the message: the turn's $1 is all there.
  const first = await answerOf(100, { usd: 1, fromUsd: 5 }, { spent: 5 });
  assert.equal(first.outputTokensMax, 32_000);
  // $0.90 of the turn's own spend on top: $0.10 left of it.
  const second = await answerOf(100, { usd: 1, fromUsd: 5 }, { spent: 5.9 });
  assert.equal(second.outputTokensMax, 4_166);
  const third = await answerOf(100, { usd: 1, fromUsd: 5 }, { spent: 5.97 });
  assert.match(third.refuse, /this turn has spent \$0\.97 of the \$1 it may cost, and the next step needs at least \$0\.06\./);
  assert.ok(Math.abs(third.figures.spentUsd - 0.97) < 1e-9);
});

test("the run's cap the smaller: every admission and refusal is the cap's own, to the byte", async () => {
  for (const [capUsd, spent] of [[1, 0], [1, 0.9], [1, 0.99], [0.04, 0]]) {
    const without = await answerOf(capUsd, undefined, { spent });
    const figured = await answerOf(capUsd, { usd: 50, fromUsd: spent }, { spent });
    if ("refuse" in without) {
      assert.equal(figured.refuse, without.refuse);
      assert.deepEqual(figured.figures, { ...without.figures, limit: "run" }, "the refusal says which limit it met");
      const park = cap.parkOf(new cap.CapRefused(figured.refuse, { forGood: false, spentUsd: spent, figures: figured.figures }), capUsd);
      assert.deepEqual([park.pending.limit, park.pending.cap_usd], ["run", capUsd]);
    } else assert.deepEqual(plain(figured), plain(without));
  }
});

test("with no figure nothing is told about a turn", async () => {
  const answer = await answerOf(0.04, undefined);
  assert.equal("limit" in answer.figures, false);
  assert.equal("limit" in cap.parkOf(new cap.CapRefused(answer.refuse, { forGood: false, spentUsd: 0, figures: answer.figures }), 0.04).pending, false);
});

test("equal room at both limits pauses the turn", async () => {
  const answer = await answerOf(0.8, { usd: 0.7, fromUsd: 0.1 }, { spent: 0.77 });
  assert.equal(answer.figures.limit, "turn");
  assert.match(answer.refuse, /this turn has spent \$0\.67 of the \$0\.70 it may cost/);
});

test("paid tools, computer time and decisions count on the turn", async () => {
  const { store, run } = await runOn(100, { usd: 0.2, fromUsd: 0 });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  const computer = await tools.admit({ id: "c1", name: "computer time", tool: "compute", holdUsd: 0.1, basis: "a minute" });
  await tools.settle(computer.id, 0.1);
  const decisions = await run.decisions(await store.open(cap.DECISION_SESSION));
  const decider = { id: "decider", api: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null };
  const decided = await decisions.admit({ kind: "decision", id: "d1", model: decider, inputTokens: 40_000 });
  await decisions.settle(decided.id, { usd: 0.04 });
  const refused = await tools.admit({ id: "c2", name: "web_fetch", holdUsd: 0.1, basis: "a fetch" }).catch((error) => error);
  assert.ok(refused instanceof cap.CapRefused && !refused.forGood, String(refused));
  assert.equal(refused.message, "spend_cap_reached: Not sent: this turn has spent $0.14 of the $0.20 it may cost, and the next step, web_fetch, could cost up to $0.10 (a fetch). Send a message to go on; a figure for its turn of at least $0.10 sends this step.");
  const answer = await run.before(request({ outputTokensAsked: 4_000 }));
  assert.equal(answer.outputTokensMax, 1_500, "$0.06 left of the turn: $0.0375 of input and 1,500 tokens");
});

test("a step the turn has no room for even once the steps in flight settle says the turn's spend and holds apart", async () => {
  const { store, run } = await runOn(100, { usd: 0.5, fromUsd: 2 }, { spent: 2.45 });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "out", name: "web_fetch", holdUsd: 0.03, basis: "a fetch" });
  const refused = await tools.admit({ id: "next", name: "web_fetch", holdUsd: 0.1, basis: "a fetch" }).catch((error) => error);
  assert.equal(refused.message, "spend_cap_reached: Not sent: this turn has spent $0.45 of the $0.50 it may cost and is holding $0.03 for steps still running, and the next step, web_fetch, could cost up to $0.10 (a fetch), more than it leaves even once the steps still running settle. Send a message to go on; a figure for its turn of at least $0.10 sends this step.");
});

test("a turn's figure never parks for a whole ask: no ceiling raises it", async () => {
  const asked = [];
  const answer = await answerOf(100, { usd: 0.18, fromUsd: 0 }, { extra: { keyGrows: (least) => (asked.push(least), true) } });
  assert.equal(answer.outputTokensMax, 9_500);
  assert.deepEqual(asked, []);
});

for (const [limit, capUsd] of [["turn", 2], ["run", 0.25], ["tie", 0.28]]) {
  test(`an output cut records the binding limit at admission: ${limit}`, async () => {
    const { capCut } = await answerOf(capUsd, { usd: 0.18, fromUsd: 0.1 }, { spent: 0.1 });
    assert.ok(capCut);
    if (limit === "run") {
      assert.ok(!("limit" in capCut));
      assert.deepEqual(plain(capCut), plain((await answerOf(capUsd, undefined, { spent: 0.1 })).capCut));
    } else assert.equal(capCut.limit, "turn");
  });
}

test("the next runner reads the turn marker on the model session's booked request", async () => {
  const { modelPortFor } = await import("@parcha/agentrun-kernel");
  const sessions = memorySessionStore();
  const capCut = { capUsd: 1, raiseToUsd: 2, limit: "turn" };
  const port = await modelPortFor(await sessions.open("root"), { key: "root", beforeRequest: () => ({ outputTokensMax: 7, capCut }) });
  const ticket = await port.models.beforeRequest({ model: "m" });
  await port.models.afterRequest({ input: 1, output: 7, usd: 0.01 }, ticket);
  const booked = (await sessions.read("root")).findLast((row) => row.kind === RUNNER_RECORDS.turn);
  assert.deepEqual(booked.data.capCut, capCut);
});
