// What code reads from a run's journal (going-on.ts), on journals written here by hand: after which failures the run's own
// wake may open it, and how often.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loginStopOf } from "../dist/end-evidence.js";
import { everWoke, goesOnAfter, mayOpenAgain, wokenInVain } from "../dist/going-on.js";

const T = Date.parse("2026-12-29T10:00:00Z");
let id = 0;
const row = (kind, data, model) => ({ id: ++id, kind, data, ...(model ? { model } : {}) });
const person = (text, at = T, more = {}) => row("agentrun.message", { role: "person", text, at, ...more });
const input = (origin, text) => row("agentrun.input", { origin }, [{ role: "user", content: text, timestamp: T }]);
const woken = (text = "The server woke you.", trigger_id = "trg_1") => input({ kind: "trigger", trigger_id, source: "schedule", owner: false }, text);
const call = (callId, tool, args, { status = "done", output = "ok" } = {}) => [row("agentrun.call.start", { callId, tool, input: args, replaySafe: false }), row("agentrun.call.end", { callId, status, output })];
const end = (data) => row("agentrun.end", data);
const over = () => end({ state: "ended" });

test("a run set a wake on itself only when the call that set it ran", () => {
  assert.equal(everWoke(call("w", "wake", { action: "set", reason: "r", in_s: 60 })), true);
  assert.equal(everWoke(call("w", "wake", { action: "set", reason: "r", in_s: 60 }, { status: "failed" })), false);
  assert.equal(everWoke(call("w", "wake", { action: "list" })), false);
});

test("a run goes on after the listed failures alone: never after a used-up budget, a refusal, a limit or a cause unknown here", () => {
  const goes = [{ cause: "no_answer" }, { cause: "broke_off" }, { cause: "model_not_answering" }, { cause: "model_error", status: 429, words: "429 rate limited, slow down" }, { cause: "model_error", status: 408 }, { cause: "model_error", status: 529, words: "Overloaded" }];
  const stays = [
    { cause: "model_error", status: 429, words: "429 budget exceeded" }, { cause: "model_error", status: 429, words: "x", type: "insufficient_quota" }, { cause: "model_error", status: 402 }, { cause: "model_error", status: 401 },
    { cause: "model_error", status: 400, words: "Your credit balance is too low" }, { cause: "model_error" }, { cause: "model_error", status: 500, words: "blocked by our safety system" }, { cause: "no_answer", declined: true }, { cause: "no_answer", words: "Provider finish_reason: content_filter" }, { cause: "broke_off", words: "the weekly budget is used up" },
    { cause: "platform" }, { cause: "limit" }, { cause: "refused" }, { cause: "harness_error" }, { cause: "something_new" }, {},
  ];
  for (const one of goes) assert.equal(goesOnAfter(one), true, JSON.stringify(one));
  for (const one of stays) assert.equal(goesOnAfter(one), false, JSON.stringify(one));
  // A dropped connection has no status: pi's own retry says whether its words are a passing failure.
  assert.equal(goesOnAfter({ cause: "model_error", words: "Connection error.", passing: true }), true);
  assert.equal(goesOnAfter({ cause: "model_error", words: "Connection error.", passing: false }), false);
  assert.equal(goesOnAfter({ cause: "model_error", words: "Connection error after the monthly budget was used up", passing: true }), false);
  assert.equal(goesOnAfter({ cause: "model_error", words: "terminated: the model refused the request", passing: true }), false);
  assert.equal(goesOnAfter({ cause: "harness_error", words: "Connection error.", passing: true }), false);
  for (const words of ["Invalid prompt: your prompt was flagged.", "The request may violate our usage policies.", `{"error":{"code":"invalid_prompt","message":"Try another prompt."}}`]) {
    for (const how of [{ cause: "model_error", status: 429 }, { cause: "model_error", status: 500 }, { cause: "model_error", passing: true }, { cause: "broke_off" }]) assert.equal(goesOnAfter({ ...how, words }), false, JSON.stringify([how, words]));
  }
  // Refused by the network, not by the model.
  assert.equal(goesOnAfter({ cause: "model_error", status: 503, words: "503 upstream connect error: Connection refused" }), true);
  assert.equal(goesOnAfter({ cause: "model_error", status: 503, words: "503 connection refused; the request was refused by the safety policy" }), false);
});

test("three openings in a row with no answer are the most: a turn that ended well or the person's word starts the count again", () => {
  const broke = () => end({ state: "stopped", outcome: "stopped", summary: "the turn was interrupted", brokeOff: true });
  const three = [person("Do it."), broke(), woken(), broke(), woken(), broke(), woken()];
  assert.equal(mayOpenAgain(three.slice(0, 5)), true);
  assert.equal(mayOpenAgain(three), false);
  assert.equal(mayOpenAgain([...three, person("Go on.")]), true);
  assert.equal(mayOpenAgain([...three, row("agentrun.message", { role: "steer", text: "Go on.", origin: { kind: "team" } })]), false, "another agent's word");
  assert.equal(mayOpenAgain([...three, row("agentrun.end-of-run.job", {}), row("pi.user", undefined, [{ role: "user", content: "What did you learn?", timestamp: T }])]), false, "what the run is asked as it looks back over itself");
  assert.equal(mayOpenAgain([...three, over(), woken()]), true);
  assert.equal(mayOpenAgain([...three, row("agentrun.turn.end", { status: "completed", stop: null })]), true);
  assert.equal(mayOpenAgain([...three, row("agentrun.turn.end", { status: "interrupted", stop: null })]), false);
  assert.equal(mayOpenAgain([woken(), broke(), woken(), broke(), woken(), broke(), woken()]), false, "a run no person began");
});

test("three turns a webhook opened that broke off before the run ever set a wake are no openings in vain: its first wake may open it", () => {
  const broke = (marks) => end({ state: "stopped", outcome: "stopped", summary: "the turn was interrupted", byItself: true, ...marks });
  const before = [woken(), broke(), woken(), broke(), woken(), broke(), woken()];
  assert.equal(mayOpenAgain(before), true);
  assert.equal(mayOpenAgain([...before, broke({ brokeOff: true }), woken(), broke({ brokeOff: true }), woken()]), true, "two of its own wakes' since");
  assert.equal(mayOpenAgain([...before, broke({ brokeOff: true }), woken(), broke({ brokeOff: true }), woken(), broke({ brokeOff: true }), woken()]), false);
});

test("the sentence on a run its wakes opened in vain follows one full stop, and leaves a login's code to be read", () => {
  const SAID = "It woke three times and gave no answer, so it waits for you.";
  assert.equal(wokenInVain("the turn was interrupted"), `the turn was interrupted. ${SAID}`);
  assert.equal(wokenInVain("model_login_plan_limit: a limit of its plan is reached."), `model_login_plan_limit: a limit of its plan is reached. ${SAID}`);
  const summary = wokenInVain("model_login_plan_limit: a limit of its plan is reached (five_hour)");
  const planLimit = { limit: "five_hour", status: "rejected" };
  assert.deepEqual(loginStopOf({ launch: { modelAccess: { kind: "host_login" } }, planLimit }, summary, summary), { reason: "model_login_plan_limit", message: summary, plan_limit: planLimit });
});
