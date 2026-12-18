// A cost the timeline cannot know (a request cut or stopped, a cost still pending, a model with no price, a paid tool
// charge no one knows or a call a crash cut) is said as what is known: the usage row keeps `usd: null` and adds
// `so_far_usd`, the sum of every charge whose cost is known, and `unpriced`, how many charges have none (costsofar/1). No
// ceiling is claimed. A known cost has neither.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST_COST, REQUEST_COST_LATE, REQUEST_COST_PENDING, REQUEST_ENDED, REQUEST_STARTED, timelineOf, timelineReducer, TOOL_COST, TOOL_STARTED } from "../dist/timeline/index.js";
import { assistant, custom, user } from "./timeline-lib-support.mjs";

const rowOf = (entries, settled = true) => timelineOf(entries, { settled }).find((row) => row.kind === "usage");
const usageOf = (entries, settled = true) => rowOf(entries, settled)?.usage;
// Each a fresh entry (its own id), as a store writes one per mark.
const started = () => custom(REQUEST_STARTED, {});
const ended = () => custom(REQUEST_ENDED, {});
const priced = (text, usd = 0.01) => assistant([{ type: "text", text }], 0, { usage: { input: 10, output: 5, cost: { total: usd } } });
const aborted = () => assistant([{ type: "text", text: "half" }], 0, { stopReason: "aborted", usage: { input: 10, output: 0, cost: {} } });
const noPrice = (text = "no price") => assistant([{ type: "text", text }], 0, { usage: { input: 10, output: 5, cost: {} } });

test("a request stopped mid-answer: so far the finished requests' sum, 1 not priced; the summary says both", () => {
  const entries = [user("go"), started(), priced("one", 0.01), started(), aborted(), ended()];
  assert.deepEqual(usageOf(entries), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.equal(rowOf(entries).summary, "Cost so far: $0.0100 known, 1 not priced, over 2 model requests");
});

test("an ended run's usage row says its cost, never \"so far\": every cost known, or what is known and how many are not priced; one not ended keeps \"so far\"", () => {
  const known = [user("go"), started(), priced("one", 0.01), started(), priced("two", 0.02)];
  const cut = [user("go"), started(), priced("one", 0.01), started(), aborted(), ended()];
  const summaryOf = (entries, options) => timelineOf(entries, options).find((row) => row.kind === "usage")?.summary;
  assert.equal(summaryOf(known, { settled: true, ended: true }), "Cost: $0.0300 over 2 model requests");
  assert.equal(summaryOf(cut, { settled: true, ended: true }), "Cost: $0.0100 known, 1 not priced, over 2 model requests");
  // Settled but not ended (a run paused, its process let go): still what it has cost so far.
  assert.equal(summaryOf(cut, { settled: true }), "Cost so far: $0.0100 known, 1 not priced, over 2 model requests");
});

test("a request the provider refused with no price (0 tokens, cost null) says on its row that its cost is unknown and the provider may bill it; one priced, even at $0, does not", () => {
  const refused = (total) => assistant([], 0, { stopReason: "error", errorMessage: "This request was blocked.", usage: { input: 0, output: 0, cost: { total } } });
  const errorOf = (entries) => timelineOf(entries, { settled: true, ended: true }).find((row) => row.kind === "error");
  const unpriced = [user("go"), started(), priced("one", 0.01), started(), refused(null), ended()];
  assert.equal(errorOf(unpriced).summary, "Model request failed: This request was blocked. (its cost is unknown: the provider sent no price and may still bill it)");
  assert.equal(errorOf(unpriced).text, "This request was blocked.", "the provider's words as it sent them");
  assert.equal(rowOf(unpriced).summary, "Cost so far: $0.0100 known, 1 not priced, over 2 model requests");
  assert.equal(errorOf([user("go"), started(), refused(0), ended()]).summary, "Model request failed: This request was blocked.", "priced at $0: no note");
});

test("an unpriced refusal whose first line is longer than the summary cap keeps its note whole: only the provider's words are cut", () => {
  const long = `blocked ${"x".repeat(600)}`;
  const row = timelineOf([user("go"), started(), assistant([], 0, { stopReason: "error", errorMessage: long, usage: { input: 0, output: 0, cost: { total: null } } }), ended()], { settled: true, ended: true }).find((r) => r.kind === "error");
  const note = " (its cost is unknown: the provider sent no price and may still bill it)";
  assert.ok(row.summary.endsWith(note), row.summary);
  assert.ok(row.summary.length <= 500);
  assert.ok(row.summary.startsWith("Model request failed: blocked xxx"));
  assert.ok(row.summary.includes(`...${note}`), "the provider's words end in an ellipsis before the note");
  assert.equal(row.text, long, "text is the provider's words whole");
});

test("a request a crash cut (marked, no answer) is 1 not priced once the run is settled; live, it is in flight and the cost is the sum so far", () => {
  const entries = [user("go"), started(), priced("one", 0.01), started()];
  assert.deepEqual(usageOf(entries), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.deepEqual(usageOf(entries, false), { usd: 0.01, requests: 2 }, "in flight: not unknown yet, so neither field");
});

test("an older request's answer leaves the newest request in flight until the turn is cut", () => {
  const entries = [user("go"), started(), started(), priced("the older answer", 0.01)];
  assert.deepEqual(usageOf(entries, false), { usd: 0.01, requests: 2 }, "live: the newest request is still in flight");
  assert.deepEqual(usageOf(entries), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "settled: the newest request was cut");
});

test("a side request between generation starts and an answer does not close the newest generation request", () => {
  const side = { request: "compaction" };
  const entries = [user("go"), started(), custom(REQUEST_STARTED, side), custom(REQUEST_COST, { ...side, usd: 0.02 }), started(), priced("the older answer", 0.01)];
  assert.deepEqual(usageOf(entries, false), { usd: 0.03, requests: 3 }, "live: the generation request is still in flight");
  assert.deepEqual(usageOf(entries), { usd: null, requests: 3, so_far_usd: 0.03, unpriced: 1 }, "settled: the generation request was cut");
});

test("a cost still pending is not priced until its late cost comes; then the cost is known", () => {
  const pending = [user("go"), started(), priced("one", 0.01), started(), noPrice("early"), custom(REQUEST_COST_PENDING, { request: 2 })];
  assert.deepEqual(usageOf(pending), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.deepEqual(usageOf([...pending, custom(REQUEST_COST_LATE, { request: 2, usd: 0.03 })]), { usd: 0.04, requests: 2 });
});

test("a model with no price: every answer is a charge with no price, and so far is $0", () => {
  const entries = [user("go"), started(), noPrice(), started(), noPrice(), started(), noPrice()];
  assert.deepEqual(usageOf(entries), { usd: null, requests: 3, so_far_usd: 0, unpriced: 3 });
  assert.equal(rowOf(entries).summary, "Cost so far: $0 known, 3 not priced, over 3 model requests");
});

test("a summary cut or of unknown price is a charge with no price, beside the generation's", () => {
  const compaction = { request: "compaction" };
  assert.deepEqual(usageOf([user("go"), started(), priced("one", 0.01), custom(REQUEST_STARTED, compaction), custom(REQUEST_COST, { ...compaction, usd: null })]), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.deepEqual(usageOf([user("go"), started(), priced("one", 0.01), custom(REQUEST_STARTED, compaction)]), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "cut, the run settled");
});

test("a paid tool charge no one knows, or a call a crash cut, is a charge with no price: never left out, never a fallback to plain unknown", () => {
  const marked = (call = "c1") => custom(TOOL_STARTED, { tool: "monid.run", charged_by: "monid", call, heldUsd: 1 });
  const charged = (usd, call = "c1") => custom(TOOL_COST, { tool: "monid.run", charged_by: "monid", call, usd });
  const unknownCharge = [user("go"), started(), priced("one", 0.01), marked(), charged(null)];
  assert.deepEqual(usageOf(unknownCharge), { usd: null, requests: 1, so_far_usd: 0.01, unpriced: 1 });
  assert.equal(rowOf(unknownCharge).summary, "Cost so far: $0.0100 known, 1 not priced, over 1 model request and 1 metered tool call");
  assert.deepEqual(usageOf([user("go"), started(), priced("one", 0.01), marked()]), { usd: null, requests: 1, so_far_usd: 0.01, unpriced: 1 }, "a call the crash cut");
  assert.deepEqual(usageOf([user("go"), started(), priced("one", 0.01), marked(), charged(0.2)]), { usd: 0.21, requests: 1 }, "a known charge is in the cost");
});

test("a batch counts one metered call and each unknown job, alongside its known costs", () => {
  const charge = (usd) => custom(TOOL_COST, { tool: "fal.submit_jobs", charged_by: "fal", call: "c1", usd });
  const entries = [user("go"), started(), priced("one", 0.01), charge(null), charge(0.03), charge(null)];
  assert.deepEqual(usageOf(entries), { usd: null, requests: 1, so_far_usd: 0.04, unpriced: 2 });
  assert.match(rowOf(entries).summary, /2 not priced, over 1 model request and 1 metered tool call/);
});

test("a run whose every cost is known has neither field", () => {
  const entries = [user("go"), started(), priced("one", 0.01), started(), priced("two", 0.02)];
  assert.deepEqual(usageOf(entries), { usd: 0.03, requests: 2 });
  assert.equal(rowOf(entries).summary, "Cost so far: $0.0300 over 2 model requests");
});

test("the live reducer, told its stopped turn is over (idle), reads the request that turn cut as a charge with no price, as the settled read does", () => {
  const entries = [user("go"), started(), priced("one", 0.01), started()];
  const reducer = timelineReducer();
  reducer.apply([{ type: "snapshot", entries }]);
  assert.deepEqual(reducer.rows().findLast((r) => r.kind === "usage")?.usage, { usd: 0.01, requests: 2 }, "live: the last request is in flight");
  // An older reducer has no idle(): its live row stands, the known sum with nothing unpriced.
  const idle = reducer.idle?.() ?? reducer.rows().findLast((r) => r.kind === "usage");
  assert.deepEqual(idle?.usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.deepEqual(reducer.rows().findLast((r) => r.kind === "usage")?.usage, usageOf(entries), "the same as the settled read");
});
