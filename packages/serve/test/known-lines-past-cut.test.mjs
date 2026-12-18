// The known lines of an ended run whose only unknown parts are paid calls it absorbs with no figure (`cut_unpriced`):
// its job's booking less those calls (store-view.ts knownLinesOverStore), what the run read's `billable_usd` reports for
// it while `usd` and `unpriced` stay as they are. Any other unknown part, or a bound, and it reports none, so
// `billable_usd` stays null; a run with no such call never reads it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KINDS, keys, storeOf } from "./fixtures/paid-no-figure.mjs";
import { runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { call } from "./tool-admission-support.mjs";

const { billableOfRead, knownLinesOverStore, paidPartsOverStore } = await import("../dist/store-view.js");
const { KEY_METERED_RULE } = await import("../dist/runner/metrics.js");

let id = 10_000;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const known = (entries, state) => knownLinesOverStore(storeOf(entries, state), "run_1");

test("only absorbed calls unknown: its known lines are the model's request and the call with a figure, for each way a call ends with none", async () => {
  for (const kind of ["lost-claim-cut", "never-booked", "settled-unknown"]) {
    assert.deepEqual(await known(KINDS[kind]()), { usd: 0.023, billable_usd: 0.023 }, kind);
    // The parts the run read already reads are unchanged beside it.
    assert.deepEqual(await paidPartsOverStore(storeOf(KINDS[kind]()), "run_1"), { tools_usd: 0.003, absorbed_usd: null }, kind);
  }
});

test("without a checked receipt or a run epoch the known lines still read the ledger", async (t) => {
  const store = storeOf(KINDS["settled-unknown"]());
  const read = t.mock.method(store.settings, "get");
  assert.deepEqual(await knownLinesOverStore(store, "run_1"), { usd: 0.023, billable_usd: 0.023 });
  assert.ok(read.mock.calls.some(({ arguments: [key] }) => key === runnerLedgerKey("run_1")));
  assert.equal((await runUsageOverStore(store, "run_1")).total.usd, null, "the subtotal cannot price the missing call");
});

test("two absorbed calls and a second model request: every known line, never a call's hold", async () => {
  const entries = [...KINDS["lost-claim-cut"](),
    e(9, "runner.request", { turn: 3, model: "paid:monid:faux/person/enrich", paid: true, charged_by: "monid", reported: true, heldUsd: 0.5 }), e(9, "runner.turn", { turn: 3, usd: null, cut: true }),
    e(7, "runner.request", { turn: 2, model: "claude-sonnet-5-5" }), e(7, "runner.turn", { turn: 2, usd: 0.04, bookedUsd: 0.04, tableUsd: 0.04, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, rule: "answered" })];
  assert.deepEqual(await known(entries), { usd: 0.063, billable_usd: 0.063 });
});

test("an absorbed call beside a browser's absorbed time with a figure: billable_usd leaves both out, usd keeps the browser's time", async () => {
  const entries = [...KINDS["lost-claim-cut"](),
    e(9, "runner.request", { turn: 5, model: "paid:browser", paid: true, charged_by: "steel", tool: "browser", tag: "unheld:s1", owed: true, heldUsd: 0.01 }), e(9, "runner.turn", { turn: 5, usd: 0.01, bookedUsd: 0.01, rule: "owed" })];
  assert.deepEqual(await known(entries), { usd: 0.033, billable_usd: 0.023 });
});

test("mixed: an absorbed call beside another unknown or a bound reports no known lines", async () => {
  const cut = KINDS["lost-claim-cut"]();
  const mixed = {
    "a model request answered with no price": [...cut, e(7, "runner.request", { turn: 2, model: "claude-sonnet-5-5" }), e(7, "runner.turn", { turn: 2, usd: null, rule: "answered" })],
    "a model request cut at its hold (upper bound)": [...cut, e(7, "runner.request", { turn: 2, model: "claude-sonnet-5-5", heldUsd: 0.05 }), e(7, "runner.turn", { turn: 2, usd: null, cut: true, bookedUsd: 0.05, rule: "cut", atMost: true })],
    "a model request still out": [...cut, e(7, "runner.request", { turn: 2, model: "claude-sonnet-5-5" })],
    "a charge on the run's model key with no figure": [...cut, e(9, "runner.request", { turn: 4, model: "paid:fal", paid: true, charged_by: "fal", on_model_key: true, heldUsd: 0.04 }), e(9, "runner.turn", { turn: 4, usd: null })],
    "a browser's absorbed time with no figure": [...cut, e(9, "runner.request", { turn: 5, model: "paid:browser", paid: true, charged_by: "steel", tool: "browser", tag: "unheld:s1", owed: true, heldUsd: 0.01 }), e(9, "runner.turn", { turn: 5, usd: null })],
  };
  for (const [name, entries] of Object.entries(mixed)) assert.equal(await known(entries), undefined, name);
});

test("a fal job on the model gateway its final end marked (the key-metered switch on at its close) beside an absorbed call: $0 to the run's debit, so the known lines read and learning's room is known; unmarked (switch off), none", async () => {
  const fal = [
    e(9, "runner.request", { turn: 4, model: "paid:fal x", paid: true, charged_by: "fal", tool: "fal", on_model_key: true, heldUsd: 0.04 }),
    e(9, "runner.turn", { turn: 4, usd: null }),
  ];
  const marked = [...KINDS["lost-claim-cut"](), ...fal, e(1, "agentrun.end", { state: "ended", keyMetered: { rule: KEY_METERED_RULE, turns: ["9:4"] } })];
  const lines = await known(marked);
  assert.deepEqual(lines, { usd: 0.023, billable_usd: 0.023 }, "the model's request and the call with a figure; the marked job $0");
  assert.deepEqual(billableOfRead(null, null, null, lines), { billable_usd: 0.023, usd: 0.023 }, "billable, and the job learning's room is read against");
  const unmarked = [...KINDS["lost-claim-cut"](), ...fal, e(1, "agentrun.end", { state: "ended" })];
  assert.equal(await known(unmarked), undefined, "switch off at its close: the job unknown, no known lines");
  const reopened = [...marked, e(7, "runner.request", { turn: 9, model: "claude-sonnet-5-5" })];
  assert.equal(await known(reopened), undefined, "a request after that end: not its final end, no mark read");
});

test("a CLI run whose model worked with no request booked (past its proxy): no known lines, its model cost unknown", async () => {
  const paidOnly = KINDS["lost-claim-cut"]().filter((one) => one.conversationId !== 7);
  const said = e(1, "agentrun.message", { role: "model", content: "Done." });
  assert.equal(await known([...paidOnly, said]), undefined, "the model worked and nothing booked it");
  assert.deepEqual(await known(paidOnly), { usd: 0.003, billable_usd: 0.003 }, "control: no model work, the paid call's figure alone");
});

test("no absorbed call, or a run at work: no known lines read", async () => {
  for (const kind of ["all-known", "receipt-amended", "not-calls"]) assert.equal(await known(KINDS[kind]()), undefined, kind);
  assert.equal(await known(KINDS["lost-claim-cut"](), "running"), undefined, "at work: a call out absorbs nothing yet");
  assert.equal(await known([...keys()]), undefined, "an empty journal");
});

test("the run read: billable_usd and the job its learning's room is read against, from the known lines only where the figures are unknown", () => {
  const lines = { usd: 0.033, billable_usd: 0.023 };
  assert.deepEqual(billableOfRead(null, null, null, lines), { billable_usd: 0.023, usd: 0.033 }, "known lines: billable its billable part, the room against their whole");
  assert.deepEqual(billableOfRead(null, null, null), { billable_usd: null, usd: null }, "no known lines: unknown, never $0");
  assert.deepEqual(billableOfRead(0.05, 0.05, 0.01), { billable_usd: 0.04, usd: 0.05 }, "known figures: usd less absorbed, as ever");
  assert.deepEqual(billableOfRead(0.05, 0.05, 0), { billable_usd: 0.05, usd: 0.05 }, "nothing absorbed: usd itself");
  assert.deepEqual(billableOfRead(0.05, 0.05, 0.01, lines), { billable_usd: 0.04, usd: 0.05 }, "known figures win over any known lines");
});

test("an absorbed keyed cut beside a live pending report cannot expose a partial bill", async () => {
  const entries = [...KINDS["lost-claim-cut"](),
    e(9, "runner.request", { turn: 3, model: "paid:search", paid: true, heldUsd: 0.5 }),
    e(9, "runner.pending", { turn: 3, awaitingCharge: { key: "tool-booking:search:1" } }),
    e(9, "runner.turn", { turn: 3, usd: null, cut: true })];
  const store = storeOf(entries);
  assert.deepEqual(await knownLinesOverStore(store, "run_1"), { usd: 0.023, billable_usd: 0.023 });
  const { body } = await store.runs.launch();
  store.runs.launch = async () => ({ body: { ...body, host_scope: call.host_scope, features: { live_usage_v1: true } } });
  assert.deepEqual(await paidPartsOverStore(store, "run_1"), { tools_usd: null, absorbed_usd: null });
  assert.equal(await knownLinesOverStore(store, "run_1"), undefined);
});
