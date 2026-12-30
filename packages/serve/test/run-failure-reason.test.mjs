// A failed run's served error says why as data (`details.reason`) from the runner's own end words, whatever its row kept:
// a row whose journal refused its end keeps only them (runner.ts endRun).
import assert from "node:assert/strict";
import { test } from "node:test";
import { closedForGood, diedForGood, storeFailedForGood, storeRefused } from "../dist/runner/run-death.js";

const { errorOfRow } = await import("../dist/run-failure.js");
const { NO_SCREEN_LEFT_WORDS, NO_SCREEN_WORDS, startRefusedEnd } = await import("../dist/computer-capacity.js");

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

test("a class the run's end kept is served before the runner's end words: with one, the words decide no class, and withFailureReason serves the kept one", async () => {
  const { keptFailureCause, withFailureReason } = await import("../dist/end-evidence.js");
  const run = { failureCause: "harness_error", launch: { model: { provider: "faux", modelId: "faux-1" } } };
  for (const words of [lostTooOftenWords(3), storeRefused("x"), storeFailedForGood("x", 4, 3), diedForGood({ kind: "signal", signal: "SIGKILL" }, 4, 3), closedForGood(4, 3)]) {
    const kept = keptFailureCause(false, undefined, run);
    assert.equal(kept, "harness_error");
    assert.deepEqual(errorOfRow(words, undefined, kept), { code: "run_failed", message: words, retryable: false }, words);
    assert.deepEqual(withFailureReason(errorOfRow(words, undefined, kept), false, undefined, run, words).details, { reason: "harness_error", model: "faux/faux-1" }, words);
  }
  // A workflow with no error row of its own serves its own reason, so it keeps none here and the words still decide.
  assert.equal(keptFailureCause(true, undefined, run), undefined);
  assert.equal(errorOfRow(storeRefused("x"), undefined, keptFailureCause(true, undefined, run)).details.reason, "platform");
  // No class kept: the words decide, as before.
  assert.equal(keptFailureCause(false, undefined, {}), undefined);
});

test("a start refused for a phone that gave no picture is retryable, since another start gets another phone; any other refused start is not", () => {
  const served = (words) => errorOfRow(startRefusedEnd("Phone harness", "phone", words));
  const black = served(NO_SCREEN_WORDS);
  assert.deepEqual([black.code, black.retryable, black.details], ["computer_unavailable", true, { reason: "start_refused" }]);
  assert.match(black.message, /Start again for another one$/);
  assert.equal(served(NO_SCREEN_LEFT_WORDS).retryable, false, "one its vendor did not end may still be up");
  assert.equal(served("its key was refused").retryable, false);
});

test("only the end a lost runner got says runner_lost, on an agent's run and on a workflow's, whatever its words", async () => {
  const { keptFailureCause, withFailureReason } = await import("../dist/end-evidence.js");
  const words = lostTooOftenWords(3);
  const served = (workflow, run, said = words) => withFailureReason(errorOfRow(said, undefined, keptFailureCause(workflow, undefined, run)), workflow, undefined, run, said).details;
  for (const workflow of [false, true]) {
    assert.deepEqual(served(workflow, { failureCause: "platform", runnerLost: true }), { reason: "platform", runner_lost: true });
    assert.deepEqual(served(workflow, { failureCause: "platform" }), { reason: "platform" });
    assert.deepEqual(served(workflow, { failureCause: "platform" }, storeRefused("x")), { reason: "platform" });
  }
  // An end of another class never carries it.
  assert.equal(served(false, { failureCause: "harness_error", runnerLost: true }).runner_lost, undefined);
});
