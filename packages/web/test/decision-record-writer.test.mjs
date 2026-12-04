// The classifier step's record as a status union (decide/record.ts Decision) and its one writer, recordOf: each status
// carries only its own facts, and recordOf writes the receipt's JSON as it was when the status lived in flags (ran,
// skipped, error, and dropped and scored empty unless it ran).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as record from "../dist/decide/record.js";

// Read at each call, so each test fails on its own until the writer exists.
const recordOf = (...args) => record.recordOf(...args);

const RAN = {
  status: "ran",
  provider: "fake",
  op: "search",
  items: { in: 2, kept: 1 },
  dropped: [{ id: "r2", score: 0.05, reason: "needed p=0.05 <= 0.2" }],
  model: "fake-model",
  temperature_sent: 0,
  temperature_applied: true,
  tokens: { in: 120, out: 4, basis: "reported" },
  latency_ms: 640,
  cost: { usd: 0.0001, basis: "reported" },
  requests: 1,
  questions_sha256: ["ab"],
  scored: [{ id: "r1", score: 0.9 }, { id: "r2", score: 0.05 }],
};

test("skipped: why alone; the writer says it did not run, kept everything, asked and billed nothing", () => {
  assert.equal(
    JSON.stringify(recordOf({ status: "skipped", provider: "fake", op: "fetch", items: { in: 3, kept: 3 }, why: "no task" })),
    '{"provider":"fake","op":"fetch","ran":false,"items":{"in":3,"kept":3},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":false,"tokens":null,"latency_ms":0,"cost":{"usd":0,"basis":"none"},"requests":0,"questions_sha256":[],"skipped":"no task","scored":[]}',
  );
});

test("failed: the error and what it spent; the writer says it did not run, kept everything, temperature unknown", () => {
  const failed = { status: "failed", provider: "fake", op: "search", items: { in: 4, kept: 4 }, latency_ms: 812, cost: { usd: null, basis: "unknown" }, requests: 1, error: { code: "timeout", message: "slow" } };
  assert.equal(
    JSON.stringify(recordOf(failed)),
    '{"provider":"fake","op":"search","ran":false,"items":{"in":4,"kept":4},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":"unknown","tokens":null,"latency_ms":812,"cost":{"usd":null,"basis":"unknown"},"requests":1,"questions_sha256":[],"error":{"code":"timeout","message":"slow"},"scored":[]}',
  );
});

test("ran: the decider's facts in the record's order, trimmed before scored and only where given", () => {
  assert.equal(
    JSON.stringify(recordOf(RAN)),
    '{"provider":"fake","op":"search","ran":true,"items":{"in":2,"kept":1},"dropped":[{"id":"r2","score":0.05,"reason":"needed p=0.05 <= 0.2"}],"model":"fake-model","temperature_sent":0,"temperature_applied":true,"tokens":{"in":120,"out":4,"basis":"reported"},"latency_ms":640,"cost":{"usd":0.0001,"basis":"reported"},"requests":1,"questions_sha256":["ab"],"scored":[{"id":"r1","score":0.9},{"id":"r2","score":0.05}]}',
  );
  const trimmed = recordOf({ ...RAN, trimmed: { snippets: 1, to_chars: 400 } });
  assert.deepEqual(Object.keys(trimmed).slice(-3), ["questions_sha256", "trimmed", "scored"]);
  assert.deepEqual(trimmed.trimmed, { snippets: 1, to_chars: 400 });
});

test("the step's builders write through it: skipped, failed and ran each equal recordOf of their status", () => {
  const decider = { id: "fake" };
  assert.deepEqual(record.skipped(decider, "search", "no results"), recordOf({ status: "skipped", provider: "fake", op: "search", items: { in: 0, kept: 0 }, why: "no results" }));
  assert.deepEqual(
    record.failed(decider, "fetch", 2, 5, 0, { code: "held", message: "m", cost: { usd: 0, basis: "none" } }),
    recordOf({ status: "failed", provider: "fake", op: "fetch", items: { in: 2, kept: 2 }, latency_ms: 5, cost: { usd: 0, basis: "none" }, requests: 0, error: { code: "held", message: "m" } }),
  );
  const got = { verdicts: [{}, {}], model: RAN.model, temperature_sent: 0, temperature_applied: true, tokens: RAN.tokens, cost: RAN.cost, questions_sha256: ["ab"] };
  assert.deepEqual(record.ran(decider, "search", got, 640, 1, RAN.scored, RAN.dropped), recordOf(RAN));
});
