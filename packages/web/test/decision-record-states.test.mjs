// The classifier step's record in each state it is written in: skipped (nothing to sift), failed (the decider gave no
// verdicts) and ran (with and without trimmed snippets). Each is pinned as the JSON a receipt stores, key order
// included, so stored receipts read the same after the record's states are typed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { failed, ran, skipped } from "../dist/decide/record.js";

const DECIDER = { id: "fake" };
const GOT = {
  verdicts: [{ id: "r1", p: 0.9 }, { id: "r2", p: 0.05 }],
  model: "fake-model",
  tokens: { in: 120, out: 4, basis: "reported" },
  cost: { usd: 0.0001, basis: "reported" },
  questions_sha256: ["ab"],
  temperature_sent: 0,
  temperature_applied: true,
};
const SCORED = [{ id: "r1", score: 0.9 }, { id: "r2", score: 0.05, at: [0, 10] }];
const DROPPED = [{ id: "r2", score: 0.05, reason: "needed p=0.05 <= 0.2", at: [0, 10] }];

test("skipped: the items pass unsifted, nothing asked, nothing billed, and why", () => {
  assert.equal(
    JSON.stringify(skipped(DECIDER, "search", "no results")),
    '{"provider":"fake","op":"search","ran":false,"items":{"in":0,"kept":0},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":false,"tokens":null,"latency_ms":0,"cost":{"usd":0,"basis":"none"},"requests":0,"questions_sha256":[],"skipped":"no results","scored":[]}',
  );
  assert.equal(
    JSON.stringify(skipped(DECIDER, "fetch", "no task", 3)),
    '{"provider":"fake","op":"fetch","ran":false,"items":{"in":3,"kept":3},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":false,"tokens":null,"latency_ms":0,"cost":{"usd":0,"basis":"none"},"requests":0,"questions_sha256":[],"skipped":"no task","scored":[]}',
  );
  assert.equal(JSON.stringify(skipped(DECIDER, "fetch", "no page")).includes('"skipped":"no page"'), true);
});

test("failed: the items pass unsifted, with the time and requests spent, the cost, and the error; temperature unknown", () => {
  assert.equal(
    JSON.stringify(failed(DECIDER, "search", 4, 812, 1, { code: "timeout", message: "the decider took too long", cost: { usd: null, basis: "unknown" } })),
    '{"provider":"fake","op":"search","ran":false,"items":{"in":4,"kept":4},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":"unknown","tokens":null,"latency_ms":812,"cost":{"usd":null,"basis":"unknown"},"requests":1,"questions_sha256":[],"error":{"code":"timeout","message":"the decider took too long"},"scored":[]}',
  );
  assert.equal(
    JSON.stringify(failed(DECIDER, "fetch", 2, 0, 0, { code: "held", message: "fake is held", cost: { usd: 0, basis: "none" } })),
    '{"provider":"fake","op":"fetch","ran":false,"items":{"in":2,"kept":2},"dropped":[],"model":null,"temperature_sent":null,"temperature_applied":"unknown","tokens":null,"latency_ms":0,"cost":{"usd":0,"basis":"none"},"requests":0,"questions_sha256":[],"error":{"code":"held","message":"fake is held"},"scored":[]}',
  );
});

test("ran: what the decider said, the items kept and dropped, every item scored; trimmed only where snippets were cut", () => {
  assert.equal(
    JSON.stringify(ran(DECIDER, "search", GOT, 640, 1, SCORED, DROPPED)),
    '{"provider":"fake","op":"search","ran":true,"items":{"in":2,"kept":1},"dropped":[{"id":"r2","score":0.05,"reason":"needed p=0.05 <= 0.2","at":[0,10]}],"model":"fake-model","temperature_sent":0,"temperature_applied":true,"tokens":{"in":120,"out":4,"basis":"reported"},"latency_ms":640,"cost":{"usd":0.0001,"basis":"reported"},"requests":1,"questions_sha256":["ab"],"scored":[{"id":"r1","score":0.9},{"id":"r2","score":0.05,"at":[0,10]}]}',
  );
  assert.equal(
    JSON.stringify(ran(DECIDER, "search", { ...GOT, trimmed: { snippets: 2, to_chars: 400 } }, 640, 2, SCORED, [])),
    '{"provider":"fake","op":"search","ran":true,"items":{"in":2,"kept":2},"dropped":[],"model":"fake-model","temperature_sent":0,"temperature_applied":true,"tokens":{"in":120,"out":4,"basis":"reported"},"latency_ms":640,"cost":{"usd":0.0001,"basis":"reported"},"requests":2,"questions_sha256":["ab"],"trimmed":{"snippets":2,"to_chars":400},"scored":[{"id":"r1","score":0.9},{"id":"r2","score":0.05,"at":[0,10]}]}',
  );
  // A fetch's found chunks: kept is how many it shows, not the verdicts less the dropped.
  assert.equal(JSON.stringify(ran(DECIDER, "fetch", GOT, 5, 1, SCORED, [], 1).items), '{"in":2,"kept":1}');
});
