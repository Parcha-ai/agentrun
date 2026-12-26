// A long unread run can end a piece inside a joined string expression. The pass over the pieces
// must not make that piece boundary act like a line break inside a Python or JSON string literal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedAnswer, redactedCall, withheldWhole } from "../dist/key-refusal.js";

const HEAD = "HEAD";
const REST = "REST";
const HELD = `${HEAD}${REST}`;
const LONG = "a".repeat(9000);
const FORMS = [
  ["Python's joined literals", (long) => `x = (${long},'HEAD'+' '+'REST more')`],
  [
    "Python's joined literals in a JSON string with a line-ending backslash",
    (long) => JSON.stringify({ code: `x = (${long},'HEAD'\\
' '\\
'REST more')` }),
  ],
  [
    "Python's joined literals in a JSON string with + and a line-ending backslash",
    (long) => JSON.stringify({ code: `x = (${long},'HEAD'+\\
' '\\
'REST more')` }),
  ],
];

for (const [what, textOf] of FORMS) {
  test(`${what}: a long run before a spaces-only literal does not expose a held value in an answer`, () => {
    const text = textOf(LONG);
    assert.equal(withheldWhole(text, [HELD]), true);
    assert.equal(redactedAnswer(text, [HELD]), "[redacted]");
  });

  test(`${what}: a long run before a spaces-only literal does not expose a held value in a call result`, () => {
    const text = textOf(LONG);
    assert.equal(withheldWhole(text, [HELD]), true);
    assert.equal(redactedCall(text, [HELD], 100_000), "[redacted]");
  });
}

test("a piece boundary between a property name and its colon does not expose the rest of a longer held value in an answer", () => {
  const text = `{"pad":"${"a".repeat(8169)}","abcdefgh":0,"ijklmnop":0}`;
  assert.equal(redactedAnswer(text, ["abcdefghijklmnop", "abcdefgh"]), "[redacted]");
});

test("a piece boundary between a property name and its colon does not expose the rest of a longer held value in a call result", () => {
  const text = `{"pad":"${"a".repeat(8169)}","abcdefgh":0,"ijklmnop":0}`;
  assert.equal(redactedCall(text, ["abcdefghijklmnop", "abcdefgh"], 100_000), "[redacted]");
});

test("a non-BMP character before a piece boundary does not shift the newline fallback's UTF-16 indexes", () => {
  let body = "";
  while (body.length < 8092) body += "word ";
  const padding = String.raw`\u001b]\x07'`.repeat(300) + " ";
  const text = `😀{'a': '${body}see ${HEAD} ${padding}${REST} more'}`;
  assert.equal(redactedAnswer(text, [HELD]), "[redacted]");
  assert.equal(redactedCall(text, [HELD], 100_000), "[redacted]");
});

const CONTROL_JOINS = [
  ["a raw NUL", `x\u0000'HEAD' + 'REST'`],
  ["U+FFFF", `x\uffff'HEAD' + 'REST'`],
  ["JSON's escaped NUL", JSON.stringify({ code: `x\u0000'HEAD' + 'REST'` })],
];

for (const [what, text] of CONTROL_JOINS) {
  test(`${what} does not make a piece boundary of text that joins a held value`, () => {
    assert.equal(withheldWhole(text, [HELD]), true);
    assert.equal(redactedAnswer(text, [HELD]), "[redacted]");
    assert.equal(redactedCall(text, [HELD], 100_000), "[redacted]");
  });
}
