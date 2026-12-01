// The cut of a run's model requests (runner/redact.ts requestCut): each form of a held value the held rule finds in place
// is put as "[redacted]" and the rest of the text is kept. A text that still holds a held value after that, in a form no
// in-place cut covers (a value with some of its letters percent-encoded, which a URL may carry), is put as "[redacted]"
// whole, as the answer redactor does: a request never carries a value the runner holds. The values are fake canaries.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heldRedactor, requestCut, secretRedactor } = await import("../dist/runner/redact.js");

const CANARY = "not-a-secret-canary-scrub-1";

test("each in-place form is cut where it stands and the rest of the text is kept", () => {
  const cut = requestCut(heldRedactor(secretRedactor([CANARY])));
  const base64 = Buffer.from(CANARY).toString("base64");
  assert.equal(cut(`raw ${CANARY} and base64 ${base64} here.`), "raw [redacted] and base64 [redacted] here.");
  assert.equal(cut("nothing held here."), "nothing held here.");
});

test("a text that still holds a held value no in-place cut covers (some of its letters percent-encoded) is put as [redacted] whole", () => {
  // MUTATION: requestCut without the whole-text check sends the URL as it is, and the value reads back from it.
  const cut = requestCut(heldRedactor(secretRedactor([CANARY])));
  const partly = `%6E${CANARY.slice(1)}`;
  assert.equal(decodeURIComponent(partly), CANARY);
  for (const text of [`https://example.invalid/?key=${partly}`, `fetch https://example.invalid/?key=${partly} and keep the rest`, `${"context ".repeat(20)}key=${partly.replace("-a-", "%2Da%2D")}`]) {
    const out = cut(text);
    assert.ok(!decodeURIComponent(out.replace(/%(?![0-9A-Fa-f]{2})/g, "%25")).includes(CANARY), `the value reads back from ${JSON.stringify(out)}`);
    assert.equal(out, "[redacted]");
    assert.equal(cut(text), "[redacted]", "and again, from what it kept");
  }
});
