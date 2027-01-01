// Which request a pi answer stopped at its length was (runner/loop.ts cutOf): the root session's newest model request
// booked that is its own and was sent. A side request (a hosted search's) booked after it, and a request refused unsent
// after it, are not the answer's: the answer is the cap's cut when its own request was limited by the cap, and the
// model's own output limit when it was not, whatever those later records say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";

const { cutOf } = await import("../dist/runner/loop.js");
const { PI_STOP } = await import("../dist/runner/pi-stop.js");

/** The cap's cut of the answer's own request, and another a later request carries. */
const CUT = { capUsd: 0.016, raiseToUsd: 0.04 };
const OTHER = { capUsd: 0.016, raiseToUsd: 1.25 };
/** pi's answer, stopped at its length after 10 output tokens. */
const answer = [{ kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "The report so far" }], usage: { output: 10 }, stopReason: PI_STOP.length, timestamp: 0 }] }];
/** A request the runner admitted (runner.request) and booked (runner.turn), as runner.ts writes them. */
const requested = (turn, extra = {}) => ({ kind: RUNNER_RECORDS.request, data: { turn, model: "cap-model", at: "2026-12-04T00:00:00.000Z", ...extra } });
const booked = (turn, extra = {}) => ({ kind: RUNNER_RECORDS.turn, data: { turn, usd: 0.01, ...extra } });
/** A request refused before it was sent: booked unsent at $0, with no cut (runner.ts). */
const unsent = (turn) => ({ kind: RUNNER_RECORDS.turn, data: { turn, usd: 0, unsent: true } });

test("the answer's own request limited by the cap is the cap's cut, though a side request booked after it was not limited", () => {
  const records = [requested(1), booked(1, { capCut: CUT }), requested(2, { side: true }), booked(2)];
  assert.deepEqual(cutOf(answer, records), { by: "cap", capCut: CUT, outputTokens: 10 });
});

test("the answer's own request the cap did not limit is the model's own limit, though a side request booked after it was limited", () => {
  const records = [requested(1), booked(1), requested(2, { side: true }), booked(2, { capCut: OTHER })];
  assert.deepEqual(cutOf(answer, records), { by: "limit", outputTokens: 10 });
});

test("the answer's own request limited by the cap is the cap's cut, though a request after it was refused unsent", () => {
  const records = [requested(1), booked(1, { capCut: CUT }), unsent(2)];
  assert.deepEqual(cutOf(answer, records), { by: "cap", capCut: CUT, outputTokens: 10 });
});

test("the newest of the answer's own sent requests is read: an earlier one the cap limited does not make it the cap's cut", () => {
  const records = [requested(1), booked(1, { capCut: OTHER }), requested(2), booked(2)];
  assert.deepEqual(cutOf(answer, records), { by: "limit", outputTokens: 10 });
});

for (const turn of [false, true]) {
  test(`a new runner reads a journaled ${turn ? "turn" : "legacy run"} cut from Pi's session and a CLI's turn end`, async () => {
    const { cutBlank } = await import("../dist/runner/loop.js");
    const { KINDS } = await import("../dist/runner/journal-kinds.js");
    const capCut = turn ? { ...CUT, limit: "turn" } : CUT;
    const read = (value) => JSON.parse(JSON.stringify(value));
    const expected = { by: "cap", capCut, outputTokens: 10 };
    assert.deepEqual(cutOf(answer, read([requested(1), booked(1, { capCut })])), expected);
    assert.deepEqual(cutBlank(read([{ kind: KINDS.turnEnd, data: { cut: "length", outputTokens: 10, capCut } }]), true), expected);
    assert.deepEqual(cutOf(read([{ kind: KINDS.message, data: { role: "model", stopReason: "length", outputTokens: 10, capCut } }])), expected);
  });
}
