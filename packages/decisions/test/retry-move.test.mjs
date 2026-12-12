import assert from "node:assert/strict";
import { test } from "node:test";
import { retryMove } from "../dist/retry-move.js";

const limits = { attempt: 1, maxAttempts: 3, retryBaseMs: 10, retryMaxMs: 15 };
const retry = (delayMs) => ({ kind: "retry", delayMs });
const giveUp = { kind: "give-up" };
const finish = { kind: "finish" };
const neverSent = { kind: "never-sent" };
const refused = (delayMs) => ({ kind: "refused-with-delay", delayMs });

const rows = [
  {
    name: "a first unsent attempt retries at the base delay",
    evidence: neverSent,
    want: retry(10),
  },
  {
    name: "a second unsent attempt applies the backoff cap",
    evidence: neverSent,
    attempt: 2,
    want: retry(15),
  },
  {
    name: "the last unsent attempt gives up",
    evidence: neverSent,
    attempt: 3,
    want: giveUp,
  },
  {
    name: "a refused request retries at its named delay even below the backoff",
    evidence: refused(3),
    remaining: 4,
    want: retry(3),
  },
  {
    name: "a past date can retry with zero delay while the deadline is open",
    evidence: refused(0),
    remaining: 1,
    want: retry(0),
  },
  {
    name: "a named delay at deadline equality is refused",
    evidence: refused(3),
    remaining: 3,
    want: giveUp,
  },
  {
    name: "a named delay after the deadline is refused",
    evidence: refused(3),
    remaining: 2,
    want: giveUp,
  },
  {
    name: "the last refused attempt gives up before reading the clock",
    evidence: refused(3),
    attempt: 3,
    remaining: 100,
    clockReads: 0,
    want: giveUp,
  },
  {
    name: "a delayed refusal gives up with no clock reader",
    evidence: refused(3),
    want: giveUp,
  },
  {
    name: "a refusal with no delay gives up with attempts left",
    evidence: { kind: "refused-without-delay" },
    remaining: 100,
    clockReads: 0,
    want: giveUp,
  },
  {
    name: "a possibly charged request refuses a retry with time and attempts left",
    evidence: { kind: "possibly-charged" },
    remaining: 100,
    clockReads: 0,
    want: finish,
  },
  {
    name: "a completed request refuses a retry with time and attempts left",
    evidence: { kind: "completed" },
    remaining: 100,
    clockReads: 0,
    want: finish,
  },
];

for (const { name, evidence, attempt = 1, remaining, clockReads, want } of rows) {
  test(name, () => {
    let reads = 0;
    const clock = remaining === undefined ? undefined : () => {
      reads++;
      return remaining;
    };
    const got = retryMove(evidence, { ...limits, attempt }, clock);
    assert.deepEqual(got, want);
    assert.equal(reads, clockReads ?? (clock ? 1 : 0));
  });
}

test("the two existing attempt checks differ for a NaN limit", () => {
  const options = { ...limits, maxAttempts: NaN };
  assert.deepEqual(retryMove(neverSent, options), retry(10));
  assert.deepEqual(retryMove(refused(3), options, assert.fail), giveUp);
});
