// A model request that ended with no figure (its provider broke the answer off, or answered and reported no usage) counts
// for the run's cap at a figure of the host's while its cost stays unknown. Its `tokens` line says that figure apart
// (`held_usd`), so a caller can weigh what is left of the cap; it is in no cost. The expected figures are worked out by
// hand from the entries; `sessionSpendOf` is the cap's own count of the same records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns, sessionSpendOf } from "@parcha/agentrun-kernel";
import { usageLinesOf } from "../dist/run-usage.js";
import { knownLinesOverStore } from "../dist/store-view.js";
import { keys, KINDS, storeOf } from "./fixtures/paid-no-figure.mjs";

let id = 1000;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const M = "claude-sonnet-5-5";
const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
const ask = (turn, heldUsd, extra = {}, conv = 7) => e(conv, "runner.request", { turn, model: M, ...(heldUsd === undefined ? {} : { heldUsd }), ...extra });
const end = (turn, data, conv = 7) => e(conv, "runner.turn", { turn, ...data });
const answered = (turn, usd, conv = 7) => [ask(turn, 0.05, {}, conv), end(turn, { usd, bookedUsd: usd, tableUsd: usd, usage, rule: "answered" }, conv)];
/** A try its provider broke off: booked at its hold, its cost unknown. */
const broken = (turn, held, conv = 7) => [ask(turn, held, {}, conv), end(turn, { usd: null, estimated: true, bookedUsd: held ?? null, rule: "lost:error_after" }, conv)];
const tokens = (entries) => usageLinesOf(entries).lines.filter((line) => line.meter === "tokens");
const only = (entries) => {
  const lines = tokens(entries);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  return lines[0];
};
const near = (actual, expected, said) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${said ?? ""} ${actual} is not ${expected}`);

test("broken-off tries of one step, then an answer: each hold once, the cost still unknown", () => {
  const entries = [...keys(), ...broken(1, 0.05), ...broken(2, 0.05), ...broken(3, 0.04), ...answered(4, 0.01)];
  const line = only(entries);
  near(line.held_usd, 0.14);
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced, line.requests, line.billable], [null, 0.01, 3, 4, true], "no old field changes");
  assert.equal(line.absorbed, undefined);
  assert.deepEqual(usageLinesOf(entries).total, { usd: null, so_far_usd: 0.01, unpriced: 3 }, "the held figure is in no total");
  near(line.so_far_usd + line.held_usd, sessionSpendOf(entries.filter((one) => one.conversationId === 7)).spentUsd, "known and held are what the cap counts");
});

test("no try answered: nothing known, all of it held", () => {
  const line = only([...keys(), ...broken(1, 0.05), ...broken(2, 0.05)]);
  near(line.held_usd, 0.1);
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced], [null, 0, 2]);
});

test("an answer that reported no usage, and one booked below its hold: the figure the cap counts, not the hold", () => {
  const line = only([...keys(), ask(1, 0.2, { noUsageUsd: 0.06 }), end(1, { usd: null, estimated: true, bookedUsd: 0.06, rule: "answered" })]);
  near(line.held_usd, 0.06);
});

test("a request with no hold: null, never $0, also beside one that has a hold", () => {
  assert.equal(only([...keys(), ...broken(1, undefined), ...answered(2, 0.01)]).held_usd, null);
  assert.equal(only([...keys(), ...broken(1, 0.05), ...broken(2, undefined)]).held_usd, null);
});

test("a request still out counts at its hold", () => {
  near(only([...keys(), ...answered(1, 0.01), ask(2, 0.05)]).held_usd, 0.05);
});

test("one cut at its hold beside a broken-off one: `unpriced` counts both and the known part neither, so both are held", () => {
  const line = only([...keys(), ...answered(1, 0.01), ...broken(2, 0.05), ask(3, 0.03), end(3, { usd: null, cut: true, bookedUsd: 0.03, rule: "cut", atMost: true })]);
  assert.deepEqual([line.usd, line.so_far_usd, line.unpriced], [null, 0.01, 2]);
  near(line.held_usd, 0.08);
});

test("a sub-agent's session numbers its own turns: its hold counts beside the main one's, each once", () => {
  near(only([...keys(), ...broken(1, 0.05), ...broken(1, 0.02, 12), ...answered(2, 0.01, 12)]).held_usd, 0.07);
});

test("a turn booked twice (a restart that read it open) holds once; a try given back holds nothing", () => {
  near(only([...keys(), ...broken(1, 0.05), end(1, { usd: null, cut: true, bookedUsd: 0.05, rule: "cut", atMost: true })]).held_usd, 0.05);
  near(only([...keys(), ...broken(1, 0.05), ask(2, 0.05), end(2, { usd: 0, givenBack: true })]).held_usd, 0.05);
});

test("a line whose every request has a figure, or only a bound, says no held figure", () => {
  assert.equal("held_usd" in only([...keys(), ...answered(1, 0.01)]), false);
  const bound = only([...keys(), ask(1, 0.03), end(1, { usd: null, cut: true, bookedUsd: 0.03, rule: "cut", atMost: true })]);
  assert.deepEqual([bound.usd, bound.upper_bound, "held_usd" in bound], [0.03, true, false], "the bound is in `usd` already");
});

test("a plan's request beside a broken-off paid one holds nothing", () => {
  const lines = tokens([...keys(), ...broken(1, 0.05), ask(2, undefined, { plan: true }), end(2, { usd: null, billing: "plan", bookedUsd: 0, usage, rule: "answered" })]);
  near(lines.find((line) => line.usd === null).held_usd, 0.05);
  assert.equal(lines.filter((line) => "held_usd" in line).length, 1);
});

test("a price stated later moves the request from held to known, also when the journal is read again", () => {
  const key = "gateway:resp_1";
  const entries = [...keys(), ...answered(1, 0.01), ask(2, 0.05), end(2, { usd: null, bookedUsd: 0.05, rule: "answered", awaitingCharge: { key } })];
  near(only(entries).held_usd, 0.05);
  const priced = [...entries, e(7, "runner.charge", { turn: 2, key, usd: 0.004 })];
  for (const read of [1, 2]) {
    const line = only(reportedTurns(structuredClone(priced)));
    assert.deepEqual([line.usd, line.unpriced, "held_usd" in line], [0.014, undefined, false], `read ${read}`);
  }
});

test("a broken-off answer beside a cut paid call: each held on its own line, and the run still has no billable figure", async () => {
  const entries = [...KINDS["lost-claim-cut"](), ...broken(2, 0.05)];
  const { lines } = usageLinesOf(entries, undefined, undefined, undefined, undefined, undefined, { ended: true });
  near(lines.find((line) => line.meter === "tokens").held_usd, 0.05);
  near(lines.find((line) => line.absorbed === "cut_unpriced").held_usd, 0.003);
  assert.equal(await knownLinesOverStore(storeOf(entries), "run_1"), undefined, "billable_usd stays null");
});
