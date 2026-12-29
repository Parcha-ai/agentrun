// A web_receipt line says what a search's `after` left out: each provider's turn whose results the filter dropped reads
// provider:outcome(after_dropped:N), after any failure code, and a turn it dropped none from reads as before.
import assert from "node:assert/strict";
import { test } from "node:test";

const { receiptLine } = await import("../dist/web-run.js");
const triesOf = (line) => /\btries=(\S+)/.exec(line)?.[1];

test("a turn the date filter dropped results from carries its count; one it dropped none from reads as before", () => {
  const tries = [
    { provider: "exa-keyless", outcome: "empty", dropped: 3, ms: 4 },
    { provider: "parallel", outcome: "ok", dropped: 1, ms: 9 },
  ];
  const line = receiptLine({ op: "search", asked: "o", provider: "parallel", tries, classifier: "off", out: { chars: 0 }, cost: { usd: 0, lines: [] } });
  assert.equal(triesOf(line), "exa-keyless:empty(after_dropped:3),parallel:ok(after_dropped:1)", line);
  const plain = receiptLine({ op: "search", asked: "o", provider: "native", tries: [{ provider: "native", outcome: "empty", ms: 1 }, { provider: "parallel", outcome: "error", failure: { class: "rate", code: "HTTP_429", message: "m" }, ms: 1 }], classifier: "off", out: { chars: 0 }, cost: { usd: 0, lines: [] } });
  assert.equal(triesOf(plain), "native:empty,parallel:error/HTTP_429", plain);
});
