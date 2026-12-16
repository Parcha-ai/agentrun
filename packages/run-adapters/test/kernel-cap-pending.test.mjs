// A paid step `pending` (one that settles after its call returns, by a later call that names it: a fal job its submit
// left running, settled by the wait that says how it ended): judged by the cap's rule like any paid step and HELD while
// open, never waited on (the call that settles it may be the one asking), and, left open by a lost claim, booked at the
// figure it was held at under its own rule (PENDING_AT_HOLD), a known cost, never an unknown cut.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";
import * as adapters from "../dist/index.js";

const MODEL_SESSION = "run:run-1";
/** A model at $1 a million input tokens, its output free. */
const MODEL = { id: "m", api: "anthropic", price: { input: 1, output: 0 }, outputCeiling: 100 };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const capOf = (store, capUsd) => cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined) });
const job = { id: "c1#1", name: "mcp:fal/submit_job", holdUsd: 0.3, basis: "fal's price for a job: $0.15 per image × 2", call: "c1", chargedBy: "fal", pending: true };
/** `promise`, or a failure after `ms`: a step left waiting on one that never settles fails the test, never hangs it. */
const within = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} still waiting after ${ms} ms`)), ms).unref())]);
const turnsOf = async (store) => (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);

test("a pending step is judged by the cap like any paid step: refused past the cap, refused for room beside a step that holds it, its record marked pending", async () => {
  const store = memorySessionStore();
  const tools = await capOf(store, 0.5).tools(await store.open(cap.TOOL_SESSION));
  const over = await tools.admit({ ...job, id: "c0#1", holdUsd: 0.6 }).then(() => undefined, (error) => error);
  assert.ok(over instanceof cap.CapRefused, `a pending step over the cap is refused: ${over ?? "admitted"}`);
  const plain = await tools.admit({ ...job, id: "c0#2", holdUsd: 0.6, pending: undefined }).then(() => undefined, (error) => error);
  assert.equal(String(over.message), String(plain.message).replace("c0#2", "c0#1"), "in the same words as a plain paid step");
  const held = await tools.admit(job);
  near(held.heldUsd, 0.3, "held at its figure");
  near(tools.heldUsd(), 0.3, "the run holds it while it is open");
  const beside = await within(tools.admit({ ...job, id: "c2#1", call: "c2" }).then(() => undefined, (error) => error), 20_000, "a step beside an open pending one");
  assert.ok(beside instanceof cap.CapRefused, `a step that does not fit beside it is refused, never left waiting: ${beside ?? "admitted"}`);
  const records = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
  assert.deepEqual(records.map(({ pending, heldUsd }) => ({ pending, heldUsd })), [{ pending: true, heldUsd: 0.3 }], "its record says it is pending");
  // A spend no one knows refuses it for good, as any refusable step: pending is no `owed`.
  const writer = await store.open(MODEL_SESSION);
  await writer.append([{ kind: RUNNER_RECORDS.request, data: { turn: 1, model: MODEL.id } }, { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: null } }]);
  const unknown = await tools.admit({ ...job, id: "c3#1", holdUsd: 0.01 }).then(() => undefined, (error) => error);
  assert.ok(unknown instanceof cap.CapRefused && unknown.forGood === true, `refused for good: ${unknown ?? "admitted"}`);
});

test("a model request that does not fit beside an open pending step is refused now, never left waiting for it", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 1);
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ ...job, holdUsd: 0.9 });
  // 200,000 input tokens at $1 a million: $0.20, which fits only once the pending step settles.
  const next = await within(run.before({ key: MODEL_SESSION, label: MODEL_SESSION, model: MODEL.id, turn: 1, maxTurns: null, spentUsd: 0, inputTokensMax: 200_000 }), 20_000, "a model request beside an open pending step");
  assert.ok(next && "refuse" in next, `refused: ${JSON.stringify(next)}`);
  assert.notEqual(next.waits, true, "refused now, not waiting on a step only a later call settles");
  // Settled by the later call, at what it charged: the room comes back.
  await tools.settle(job.id, 0.15);
  near(tools.spentUsd(), 0.15, "booked at its charge");
  const after = await within(run.before({ key: MODEL_SESSION, label: MODEL_SESSION, model: MODEL.id, turn: 1, maxTurns: null, spentUsd: 0, inputTokensMax: 200_000 }), 20_000, "a model request after it settled");
  assert.ok(after && !("refuse" in after), `fits once it settled: ${JSON.stringify(after)}`);
});

test("a lost claim before an estimated job's receipt keeps its hold without inventing a charge", async () => {
  const store = memorySessionStore();
  const open = async () => capOf(store, 5).tools(await store.open(cap.TOOL_SESSION));
  await (await open()).admit({ ...job, pendingEstimate: true, holdUsd: 3 });
  const next = await open();
  assert.equal(next.spentUsd(), 3);
  assert.equal(await next.amend("unrelated", () => 1), undefined);
  assert.deepEqual((await turnsOf(store)).map(({ usd, awaitingCharge }) => [usd, awaitingCharge]), [[null, undefined]]);
  assert.deepEqual(sessionSpendOf(await store.read(cap.TOOL_SESSION)).cost, { usd: null, soFarUsd: 0, unpriced: 1 });
});

test("a pending step a lost claim left open is booked at its hold by the next claim, under its own rule, a known cost, once", async () => {
  const store = memorySessionStore();
  const tools = await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION));
  await tools.admit(job);
  // The claim is lost before any call settled it. The next claim opens the session: its cut steps are booked first.
  const next = await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION));
  const turns = await turnsOf(store);
  assert.deepEqual(turns.map(({ usd, bookedUsd, rule, cut, atMost }) => ({ usd, bookedUsd, rule, cut, atMost })), [{ usd: 0.3, bookedUsd: 0.3, rule: adapters.PENDING_AT_HOLD, cut: undefined, atMost: undefined }], `at its hold under its own rule, never an unknown cut: ${JSON.stringify(turns)}`);
  near(next.spentUsd(), 0.3, "the run's paid spend");
  const cost = sessionSpendOf(await store.read(cap.TOOL_SESSION)).cost;
  assert.deepEqual(cost, { usd: 0.3, soFarUsd: 0.3, unpriced: 0 }, "its cost is known");
  await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION));
  assert.equal((await turnsOf(store)).length, 1, "a third claim books it no more");
  // One its claim settled is never booked again by the next.
  const settled = memorySessionStore();
  const first = await capOf(settled, 1).tools(await settled.open(cap.TOOL_SESSION));
  await first.admit(job);
  await first.settle(job.id, 0);
  await capOf(settled, 1).tools(await settled.open(cap.TOOL_SESSION));
  assert.deepEqual((await turnsOf(settled)).map(({ usd, rule }) => ({ usd, rule })), [{ usd: 0, rule: undefined }], "settled once, at its charge");
  assert.equal(adapters.PENDING_AT_HOLD, "pending", "the rule's name");
});

/** The receipt the MCP gateway keeps for a priced fal job a later claim may answer: its key, its source, the endpoint it was
 *  priced for, its hold as its ceiling, and the price read at its submit. */
const custody = { key: "receipt-1", source: "fal-mcp", endpoint: "fal-ai/nano-banana-pro", ceilingUsd: 0.3, listedUsd: 0.15, listedUnit: "images", quotedUnits: 2 };
const leftOpen = async (receipt) => {
  const store = memorySessionStore();
  const tools = await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION));
  await tools.admit(job);
  await tools.rememberCharge(job.id, receipt);
  return { store, next: await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION)) };
};

test("a priced fal MCP job a lost claim left open comes back at its hold beside its own receipt, and its report lowers it once, never raises it", async () => {
  const { store, next } = await leftOpen(custody);
  const [turn] = await turnsOf(store);
  assert.deepEqual(turn, { turn: 1, usd: 0.3, rule: adapters.PENDING_AT_HOLD, awaitingCharge: custody }, "at its hold, its receipt as written, no bookedUsd a reader would read first");
  near(next.spentUsd(), 0.3, "its hold until it is answered");
  const asked = [];
  assert.equal(await next.amend("receipt-1", (...args) => (asked.push(args), 0.4)), undefined, "a report above its hold changes nothing");
  near(next.spentUsd(), 0.3, "still its hold");
  near(await next.amend("receipt-1", (...args) => (asked.push(args), 0.15)), 0.15, "lowered");
  assert.deepEqual(asked.map(([, , ceiling, evidence]) => [ceiling, evidence]), Array(2).fill([0.3, { listedUsd: 0.15, listedUnit: "images", quotedUnits: 2, endpoint: "fal-ai/nano-banana-pro" }]), "judged by its ceiling and the evidence its receipt kept");
  near(next.spentUsd(), 0.15, "the run's spend moves once");
  assert.equal(await next.amend("receipt-1", () => assert.fail("asked again")), undefined, "a second report is not asked");
  const records = await store.read(cap.TOOL_SESSION);
  assert.deepEqual(sessionSpendOf(records).cost, { usd: 0.15, soFarUsd: 0.15, unpriced: 0 }, "its cost");
  const folded = adapters.reportedTurns(records);
  assert.deepEqual(adapters.reportedTurns(folded), folded, "folding twice is folding once");
  const turnOf = (rows) => rows.find((row) => row.kind === RUNNER_RECORDS.turn).data;
  assert.equal(turnOf(folded).awaitingCharge.ceilingUsd, undefined, "the fold drops its ceiling");
  near(turnOf(adapters.ratedRecords(records, () => 2)).usd, 0.3, "at a rate of 2, its lowered figure doubled");
  near(turnOf(adapters.ratedRecords(adapters.ratedRecords(records, () => 1), () => 2)).usd, 0.3, "and read again, the same");
  near((await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION))).spentUsd(), 0.15, "a third claim reads it lowered");
});

test("a recovered receipt's turn takes only its first report below its hold, however many are written", async () => {
  const { store, next } = await leftOpen(custody);
  near(await next.amend("receipt-1", () => 0.15), 0.15, "lowered");
  const writer = await store.open(cap.TOOL_SESSION);
  await writer.append([{ kind: "runner.charge", data: { turn: 1, key: "receipt-1", usd: 0.05 } }]);
  const records = await store.read(cap.TOOL_SESSION);
  assert.deepEqual(adapters.reportedTurns(records).filter((row) => row.kind === RUNNER_RECORDS.turn).map((row) => row.data.usd), [0.15], "the first report");
  near((await capOf(store, 1).tools(await store.open(cap.TOOL_SESSION))).spentUsd(), 0.15, "a later claim reads the first");
});

for (const [why, receipt] of [
  ["no source", (({ source: _s, ...rest }) => rest)(custody)],
  ["another source", { ...custody, source: "browser" }],
  ["no endpoint", (({ endpoint: _e, ...rest }) => rest)(custody)],
  ["an empty endpoint", { ...custody, endpoint: "" }],
  ["a ceiling other than its hold", { ...custody, ceilingUsd: 0.25 }],
]) test(`a receipt with a ceiling but ${why}, beside a pending step a lost claim left open, is not kept: the step is booked at its hold as before`, async () => {
  const { store, next } = await leftOpen(receipt);
  const turns = await turnsOf(store);
  assert.deepEqual(turns, [{ turn: 1, usd: 0.3, bookedUsd: 0.3, rule: adapters.PENDING_AT_HOLD }]);
  assert.equal(await next.amend("receipt-1", () => assert.fail("asked")), undefined);
  near(next.spentUsd(), 0.3, "its hold");
});
