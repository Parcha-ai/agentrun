// A failed run's served error always says why as data (`details.reason`), whatever its row kept. Here, a computer start
// its provider refused, as a run's row keeps it in either form: with the code a server writes now
// (`computer_unavailable: <label> could not start a <kind> computer: <words>`) and without it, as an earlier server wrote
// the same end. Both serve computer_unavailable, `details.reason` start_refused, in the same words after any code.
import assert from "node:assert/strict";
import { test } from "node:test";

const { errorOfRow } = await import("../dist/run-failure.js");

// The machine class's sentence (workspace/provider-error-words.ts) after the start's lead (computer-capacity.ts).
const WORDS = "Groundbox could not start a desktop computer: Groundbox refused the desktop, or no longer has it. Try again, and a new one starts.";

test("a computer start its provider refused serves computer_unavailable, reason start_refused, with or without the code before its words", () => {
  for (const summary of [`computer_unavailable: ${WORDS}`, WORDS]) {
    assert.deepEqual(errorOfRow(summary), { code: "computer_unavailable", message: WORDS, retryable: false, details: { reason: "start_refused" } }, summary);
  }
  // A sandbox and other kinds read the same; a summary that only mentions a start is still the run's own failure.
  assert.equal(errorOfRow("Daytona could not start a sandbox computer: Daytona refused its key. Check the Daytona key in Settings.").details?.reason, "start_refused");
  for (const own of ["The run failed.", "The agent said: it could not start a desktop computer: no idea why.", "npm could not start a build computer: see log"]) {
    const served = errorOfRow(own);
    assert.notEqual(served.details?.reason, "start_refused", own);
  }
});

const { lostTooOftenWords } = await import("../dist/runner/runner.js");

test("a run whose turn lost its runner too many times serves reason platform from its words alone, as a row whose journal refused its end keeps them", () => {
  for (const lost of [3, 12]) {
    const words = lostTooOftenWords(lost);
    assert.deepEqual(errorOfRow(words), { code: "run_failed", message: words, retryable: false, details: { reason: "platform" } }, words);
  }
  // Not the words with another count shape, cut short, or with more after them.
  const words = lostTooOftenWords(3);
  for (const other of [words.replace(" 3 ", " three "), words.slice(0, -10), `${words} More.`]) assert.equal(errorOfRow(other).details, undefined, other);
  // A failed run's own words name no class from here: the end it kept does (end-evidence.ts withFailureReason).
  assert.equal(errorOfRow("The model said no.").details, undefined);
});

const { closedForGood, diedForGood, storeFailedForGood, storeRefused } = await import("../dist/runner/run-death.js");

test("a run the runner ended past a turn's budget, in its own words, serves the class it gave that end: a store fault platform, a process death child_exit, a Session that closed itself internal", () => {
  const cases = [
    [storeRefused("the store's constraint failed"), "platform"],
    [storeFailedForGood("the store's transaction was still open after 8000 ms", 4, 3), "platform"],
    [storeFailedForGood("x", 1, 0), "platform"],
    [diedForGood({ kind: "signal", signal: "SIGKILL" }, 4, 3), "child_exit"],
    [closedForGood(4, 3), "internal"],
    [closedForGood(1, 0), "internal"],
  ];
  for (const [words, reason] of cases) assert.deepEqual(errorOfRow(words), { code: "run_failed", message: words, retryable: false, details: { reason } }, words);
  // Their openings alone, or their endings alone, are a run's own words.
  for (const words of ["the store failed this run's step 4 times in this turn, the last: x.", "the run's process died twice in this turn, the last by y, so the runner ends it here rather than start it again on any runner."]) {
    assert.equal(errorOfRow(words).details, undefined, words);
  }
});
