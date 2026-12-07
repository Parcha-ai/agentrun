// What every kind of web call writes on its receipt's cost and books on the run's cap, held byte for byte to what it
// wrote when fee-lines.golden.json was written: a provider's search and fetch, booked, unmetered, at a reported cost, at
// a cost past the hold, answered a 4xx, a 408 or a 5xx, failed after it left, never sent, stopped at its hold, refused
// by the cap, held at less than its price, a hold that buys none, paid on the run owner's own key; a decider's sift, a
// fetch's step and its page guard, booked, unbilled, failed after it left, refused; each with its cap's settle written
// and failed. And a request with no price here, sent where its provider's charge is the host's and refused unsent
// where it is not. The cases are fixtures/fee-lines.mjs, on fakes alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CASES, feeLines, UNPRICED } from "./fixtures/fee-lines.mjs";

const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/fee-lines.golden.json", import.meta.url), "utf8"));

test("the golden names every case, and nothing else", () => {
  assert.deepEqual(Object.keys(GOLDEN), [...Object.keys(CASES), ...Object.keys(UNPRICED).map((name) => `unpriced, ${name}`)]);
});

test("every case writes the fee lines, books the charges and tells the model what it did when the golden was written", async () => {
  const got = await feeLines();
  for (const name of Object.keys(GOLDEN)) assert.equal(JSON.stringify(got[name], null, 2), JSON.stringify(GOLDEN[name], null, 2), name);
});
