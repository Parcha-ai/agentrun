// A value a run holds is covered where a message says it over several of its text blocks (redact.ts coveredAcross): in the
// run's journal and on an attached terminal. Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { carriedRecordCut, coveredAcross, cutCarriedWrites, cutDeep, heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { claudeFrameOut } = await import("../dist/runner/claude-run-screen.js");
const { piFrameOut } = await import("../dist/runner/pi-run-screen.js");

const COVER = "[redacted]";
const madeKey = () => ["not-a-secret", "blocks", randomBytes(12).toString("hex")].join("-");
const held = (...keys) => {
  const redact = heldRedactor(secretRedactor([]));
  redact.hold(keys);
  return redact;
};
const text = (words) => ({ type: "text", text: words });
const call = { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi", description: "says hi" } };
const answer = (...content) => ({ role: "assistant", content });
/** `key` in pieces, cut at each of `at`. */
const split = (key, ...at) => [0, ...at].map((from, i) => key.slice(from, at[i] ?? key.length));
const textsOf = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text);

test("a held value over 2, 3 and 4 text blocks is covered in each, wherever it is split, and nothing else changes", () => {
  const key = madeKey();
  const redact = held(key);
  const n = key.length;
  for (const at of [[1], [n - 1], [n >> 1], [1, n - 1], [9, 20], [5, 12, 30]]) {
    const pieces = split(key, ...at);
    const said = answer(...pieces.map((piece, i) => text(`${i === 0 ? "It is " : ""}${piece}${i === pieces.length - 1 ? " as said." : ""}`)));
    const cut = cutDeep(said, redact, true);
    const want = pieces.map((_, i) => `${i === 0 ? "It is " : ""}${COVER}${i === pieces.length - 1 ? " as said." : ""}`);
    assert.deepEqual(cut, answer(...want.map(text)), `split at ${at}`);
    assert.deepEqual(cutDeep(cut, redact, true), cut, "cut twice is cut once");
  }
});

test("a tool call or thinking between the blocks hides no value, and both stay as their own cut leaves them", () => {
  const key = madeKey();
  const [head, tail] = split(key, 14);
  const redact = held(key);
  const thinking = { type: "thinking", thinking: `it begins ${head}, ends ${tail}`, signature: "s" };
  const own = cutDeep([call, thinking], redact, true);
  const cut = cutDeep(answer(text(`a ${head}`), call, thinking, text(`${tail} b`)), redact, true);
  assert.deepEqual(cut, answer(text(`a ${COVER}`), ...own, text(`${COVER} b`)));
});

test("two values in one message, one begun twice and whole once, and one that overlaps another are covered", () => {
  const [one, two] = [madeKey(), madeKey()];
  const redact = held(one, two);
  const both = cutDeep(answer(text(one.slice(0, 20)), text(`${one.slice(20)} and ${two.slice(0, 7)}`), text(two.slice(7))), redact, true);
  assert.deepEqual(textsOf(both), [COVER, `${COVER} and ${COVER}`, COVER]);
  const twice = cutDeep(answer(text(`${one.slice(0, 20)}${one.slice(0, 20)}`), text(one.slice(20))), redact, true);
  assert.deepEqual(textsOf(twice), [`${one.slice(0, 20)}${COVER}`, COVER]);
  // The second value begins inside the first, which stands whole in one block.
  const over = `${one.slice(-10)}${two}`;
  assert.deepEqual(textsOf(cutDeep(answer(text(`x ${one}${two.slice(0, 8)}`), text(`${two.slice(8)} y`)), held(one, over), true)), [`x ${COVER}`, `${COVER} y`]);
});

test("finds of one value that overlap over an edge are covered as one, and a long text of one letter takes no longer than another", () => {
  // Made of a repeated piece, so the value fits at every step of it.
  const step = randomBytes(4).toString("hex");
  const value = step.repeat(3);
  const redact = () => [value];
  assert.deepEqual(textsOf(coveredAcross(answer(text(`a ${step.repeat(3)}${step.slice(0, 5)}`), text(`${step.slice(5)}${step} b`)), redact)), [`a ${COVER}`, `${COVER} b`]);
  const letters = "a".repeat(100_000);
  const nearly = `${"a".repeat(9_000)}b${"a".repeat(8_999)}`;
  const began = performance.now();
  for (const value of ["a".repeat(8), "a".repeat(30_000)]) assert.deepEqual(textsOf(coveredAcross(answer(text(letters), text(letters)), () => [value])), [COVER, COVER]);
  const none = answer(text(letters), text(letters));
  assert.equal(coveredAcross(none, () => [nearly]), none);
  assert.ok(performance.now() - began < 2_000, "well under two seconds");
});

test("two messages are never read as one, and a message with nothing over its blocks is the very one given", () => {
  const key = madeKey();
  const [head, tail] = split(key, 16);
  const apart = [answer(text(head)), answer(text(tail))];
  assert.equal(coveredAcross(apart, () => [key]), apart);
  for (const same of [answer(text(`no key, ${head}`)), answer(text("one"), call, text("two")), { role: "user", content: "words" }, answer()]) {
    assert.equal(coveredAcross(same, () => [key]), same);
  }
  // Held values are read only for a message of two text blocks or more.
  coveredAcross([answer(text(key)), answer(text("one"), call)], () => assert.fail("read"));
});

test("a run's journal: the native record is cut before it is named, and the runner's cut of the commit finds nothing left", () => {
  const key = madeKey();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  const pieces = split(key, 3, 22);
  const record = { type: "assistant", message: { id: "m1", ...answer(...pieces.map(text)) }, rest: "kept" };
  const first = carriedRecordCut(redact, "run-1")(record);
  assert.deepEqual(first, { ...record, message: { ...record.message, content: pieces.map(() => text(COVER)) } });
  const body = JSON.stringify(first);
  const commit = [[0, 1].map((piece) => ({ type: "entry", value: { kind: "kernel.blob", data: { hash: "h", piece, count: 2, text: body.slice(piece * 60, piece ? undefined : 60) } } }))];
  assert.deepEqual(cutCarriedWrites(commit, redact.carried("run-1")), commit);
});

test("an attached terminal: a live message and a history, on Claude Code's screen and pi's", () => {
  const key = madeKey();
  const redact = held(key);
  const pieces = split(key, 12, 25);
  const claude = { type: "assistant", uuid: "u1", session_id: "s1", message: { id: "m1", ...answer(...pieces.map(text)) } };
  const pi = { type: "message_end", message: answer(...pieces.map(text)) };
  for (const [out, live, past] of [[claudeFrameOut, claude, claude], [piFrameOut, pi, answer(...pieces.map(text))]]) {
    for (const frame of [{ message: live }, { history: [past], open: true }]) {
      const sent = out(frame, redact, "withheld", redact.heldValues);
      assert.ok(sent, "sent");
      assert.equal(sent.split(COVER).length - 1, 3, "a cover in each block");
      assert.ok(pieces.every((piece) => !sent.includes(piece)), "no piece in view");
    }
  }
});
