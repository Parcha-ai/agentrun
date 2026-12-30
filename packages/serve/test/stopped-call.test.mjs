// Which of pi's calls belong to a turn that a stop of the run ended (runner/loop/approval-reads.ts stoppedCall), read
// from the run's journal: a stand-in journal of the entries that say it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApprovalReads } from "../dist/runner/loop/approval-reads.js";

const made = (id, callId, conversationId = 1) => ({ id, conversationId, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "On it." }, { type: "toolCall", id: callId, name: "write", arguments: {} }] }] });
const end = (id, data) => ({ id, conversationId: 1, kind: "agentrun.end", data });
const STOP = { state: "stopped", outcome: "stopped" };
const reads = (entries) => {
  let scans = 0;
  let read = 0;
  const scanEntries = async ({ conversationId, order }, limit, cursor = 0) => {
    const all = entries.filter((one) => Number(one.conversationId) === Number(conversationId));
    if (order === "descending") all.reverse();
    const items = all.slice(cursor, cursor + limit);
    scans++;
    read += items.length;
    return { items, ...(cursor + limit < all.length ? { next: cursor + limit } : {}) };
  };
  const gate = { journal: { scanEntries } };
  const live = createApprovalReads({ inbox: [], readyOrOver: async () => {}, gate, harness: { root: async () => ({ id: 1 }) }, context: undefined, delivery: Promise.resolve(), reason: undefined, parkPending: false });
  return { stopped: (callId, more = {}) => live.stoppedCall({ callId, ...more }), scans: () => scans, read: () => read };
};

test("a call made before the stop's end is of the stopped turn, one made after it is not", async () => {
  const { stopped } = reads([made(2, "a"), end(3, STOP), made(5, "b")]);
  assert.deepEqual([await stopped("a"), await stopped("b"), await stopped("unknown")], [true, false, false]);
});
test("a call id used again after the stop is the new turn's", async () => {
  assert.equal(await reads([made(2, "call_0"), end(3, STOP), made(5, "call_0")]).stopped("call_0"), false);
});
test("a nested call is of the turn of the call it is nested in", async () => {
  const { stopped } = reads([made(2, "a"), end(3, STOP), made(5, "ab")]);
  assert.deepEqual([await stopped("a/1"), await stopped("a/1/2"), await stopped("ab/1")], [true, true, false]);
});
test("a sub-agent's call is read in its own conversation", async () => {
  const { stopped } = reads([made(2, "a"), made(3, "s", 7), end(4, STOP), made(6, "s2", 7)]);
  assert.deepEqual([await stopped("s", { conversation: "7" }), await stopped("s2", { conversation: "7" })], [true, false]);
});
test("of two stops, a call made between them is the later one's", async () => {
  assert.equal(await reads([made(2, "a"), end(3, STOP), made(5, "b"), end(6, STOP)]).stopped("b"), true);
});
for (const [name, data] of [["an end that completed", { state: "ended" }], ["an end that failed", { state: "failed" }], ["the gateway's refusal of the run's key", { ...STOP, modelKeySpent: { said: "spent", at: "2026-01-01T00:00:00Z" } }]]) test(`${name} is no stop`, async () => {
  assert.equal(await reads([made(2, "a"), end(3, data)]).stopped("a"), false);
});
test("a run never stopped is read once, however many calls ask", async () => {
  const { stopped, scans } = reads([made(2, "a")]);
  assert.deepEqual([await stopped("a"), await stopped("b"), scans()], [false, false, 1]);
});
test("the login of the run's model at its limit: a call of the turn it ended is not run, the next turn's is", async () => {
  const { stopped } = reads([made(2, "a"), end(3, { state: "stopped", outcome: "stopped", summary: "model_login_limit: used up" }), made(5, "b")]);
  assert.deepEqual([await stopped("a"), await stopped("b")], [true, false]);
});
test("after a stop in a long run, a call of the new turn and the 200 nested in it read nothing more; a sub-agent's, a page once", async () => {
  const filler = (from, count, conversationId = 1) => Array.from({ length: count }, (_, at) => ({ id: from + at, conversationId, kind: "agentrun.call.start", data: {} }));
  const long = reads([...filler(10, 5_000), made(6_000, "old"), end(6_001, STOP), made(6_002, "new"), ...filler(7_000, 3_000), made(20_000, "s", 7), ...filler(20_001, 20, 7)]);
  assert.equal(await long.stopped("new"), false);
  const first = [long.scans(), long.read()];
  for (let at = 0; at < 200; at++) assert.equal(await long.stopped(`new/${at}`), false);
  assert.deepEqual([long.scans(), long.read()], first, "the claim's one read, and no other");
  for (let at = 0; at < 200; at++) assert.equal(await long.stopped(`s/${at}`, { conversation: "7" }), false);
  assert.equal(long.scans(), first[0] + 1);
  assert.equal(await long.stopped("old"), true);
  assert.ok(long.read() <= first[1] + 21 + 3_050, `read back to the stop, no further: ${long.read() - first[1]}`);
});
for (const [where, conversation] of [["the root", undefined], ["a sub-agent", "7"]]) test(`ids that hold a slash are each a call of its own (${where})`, async () => {
  const on = Number(conversation ?? 1);
  const { stopped } = reads([made(2, "x/2", on), made(3, "x/1", on), end(4, STOP), made(5, "x/1", on)]);
  assert.deepEqual([await stopped("x/1", { conversation }), await stopped("x/2", { conversation }), await stopped("x/2/k", { conversation }), await stopped("x/1/k", { conversation })], [false, true, true, false]);
});
