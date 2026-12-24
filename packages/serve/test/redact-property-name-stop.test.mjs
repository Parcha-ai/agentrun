// A held value can be split across two JSON property names with a long value between them. The
// read past a call's stop must read the property names alone as one of the join's views, so the
// second name is still reached when the intervening value, including whitespace, is long. An
// answer reads the same join.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedAnswer, redactedCall } from "../dist/key-refusal.js";

const HEAD = "Wc3MhT8qLz5NrB1v";
const REST = "Xe6KpJ4dYs9GfA2u";
const HELD = `${HEAD}${REST}`;
const prefix = `${"x".repeat(7800)} `;
const text = (size) => `${prefix}{"${HEAD}": ${"v".repeat(size)}, "${REST}": 1}`;

for (const [size, callShown] of [[400, 200], [1000, 200], [2000, 200], [9000, 100_000]]) {
  test(`a held value split across property names with ${size} characters between is withheld by an answer`, () => {
    assert.equal(redactedAnswer(text(size), [HELD]), "[redacted]");
  });

  test(`a held value split across property names with ${size} characters between is withheld by a call's result`, () => {
    assert.equal(redactedCall(text(size), [HELD], callShown), "[redacted]");
  });
}

test("a long whitespace run between property names is withheld by an answer", () => {
  const spaced = `${prefix}{"${HEAD}": ${" ".repeat(10_000)}${"v".repeat(1000)}, "${REST}": 1}`;
  assert.equal(redactedAnswer(spaced, [HELD]), "[redacted]");
});

test("a long whitespace run between property names is withheld by a call's result", () => {
  const spaced = `${prefix}{"${HEAD}": ${" ".repeat(10_000)}${"v".repeat(1000)}, "${REST}": 1}`;
  assert.equal(redactedCall(spaced, [HELD], 200), "[redacted]");
});

test("a long whitespace run without a secret keeps a call's preview readable", () => {
  const text = `${"word ".repeat(1560)}${" ".repeat(1_000_000)}${"word ".repeat(4000)}`;
  assert.equal(redactedCall(text, [], 200), text.slice(0, 8192));
});

test("a long JSON string without a secret keeps the call's filed-answer notice", () => {
  const answer = `{"status":"COMPLETED","output":{"results":[{"note":"${"w".repeat(60_000)}"}]}}\n[cut at 60000 of 60081 characters; the whole answer is in the run's files at evidence/monid/answer.json]`;
  const shown = redactedCall(answer, [], 100_000);
  assert.notEqual(shown, "[redacted]");
  assert.match(shown, /the whole answer is in the run's files at evidence\/monid\/answer\.json\]$/);
});

test("an empty property name before another long value does not expose a held value fragment in a call result", () => {
  const beyond = `${prefix}{"${HEAD}": ${"v".repeat(9_000)}, "": ${"v".repeat(9_000)}, "${REST}": 1}`;
  assert.equal(redactedCall(beyond, [HELD], 200), "[redacted]");
});

test("a JSON-escaped property-name head before another long value does not expose a held value fragment", () => {
  const escapedHead = `${String.raw`\u0057`}${HEAD.slice(1)}`;
  const beyond = `${prefix}{"${escapedHead}": ${"v".repeat(9_000)}, "${REST}": 1}`;
  assert.equal(redactedCall(beyond, [HELD], 200), "[redacted]");
});

test("a short property name in a wholly read safe JSON answer does not suppress the answer", () => {
  const answer = JSON.stringify({ s: "word ".repeat(2_000) });
  assert.equal(redactedAnswer(answer, ["sk-test-123456789012345678901234"]), answer);
});

test("short ordinary JSON keys past a call's stop do not suppress a long safe result", () => {
  const result = JSON.stringify({
    s: "word ".repeat(2_000),
    c: "word ".repeat(2_000),
    c2: "word ".repeat(2_000),
    sk: "word ".repeat(2_000),
  });
  const shown = redactedCall(result, ["sk-test-123456789012345678901234"], 200);
  assert.notEqual(shown, "[redacted]");
  assert.match(shown, /^\{"s":"word /);
});
