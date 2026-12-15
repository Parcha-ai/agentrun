import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createClaimTurn, firstWorkflowIn, workflowAnswer } from "../dist/runner/loop/claim-turn.js";

const result = (text, isError = false) => ({ text, isError });
const field = type => ({
  type: "object",
  required: ["answer"],
  properties: { answer: { type } },
});

test("the first workflow entry wins, including a revision request before a later answer", () => {
  const first = { outcome: "needs_revision", workflow: "one" };
  const later = { outcome: "answered", workflow: "two" };
  const row = data => ({ kind: "agentrun.workflow_first", data });
  const unrelated = { kind: "agentrun.learned_nodes", data: later };
  assert.equal(firstWorkflowIn([]), undefined);
  assert.equal(firstWorkflowIn([unrelated]), undefined);
  assert.equal(firstWorkflowIn([unrelated, row(first), row(later)]), first);
  assert.equal(firstWorkflowIn([row(later), row(first)]), later);
  assert.equal(firstWorkflowIn([row(undefined), row(first)]), undefined);
});

test("the lookup stops at the first match without asking a later row for its kind", () => {
  const data = { outcome: "handed_back" };
  const rows = [
    { kind: "agentrun.message" },
    { kind: "agentrun.workflow_first", data },
    { get kind() { assert.fail("read past the workflow"); } },
  ];
  assert.equal(firstWorkflowIn(rows), data);
});

test("the answer reads the schema only after a successful call within the text limit", () => {
  let reads = 0;
  const first = { get outputSchema() { reads++; return undefined; } };
  const { taken } = workflowAnswer(first, {});
  const failed = result("a refusal", true);
  assert.equal(taken(failed), failed);
  const clipped = result("x".repeat(60_001));
  const back = taken(clipped);
  assert.notEqual(back, clipped);
  assert.equal(back.text, clipped.text);
  assert.equal(back.isError, true);
  assert.equal(clipped.isError, false);
  assert.equal(reads, 0);

  const full = result("x".repeat(60_000));
  const answer = taken(full);
  assert.notEqual(answer, full);
  assert.equal(answer.isError, false);
  assert.equal(answer.text, full.text);
  assert.equal(reads, 1);
});

test("a numeric code is shaped as the requested string and a shape error retains the original words", () => {
  const first = { outputSchema: field("string") };
  const { taken } = workflowAnswer(first, {});
  assert.deepEqual(taken(result("5462")), result('```json\n{\n  "answer": "5462"\n}\n```'));
  first.outputSchema = field("number");
  assert.deepEqual(taken(result("forty-two")), result(
    "forty-two\n\n[its answer does not meet the agent's output schema: /answer must be number]",
    true,
  ));
  first.outputSchema = undefined;
  assert.deepEqual(taken(result("  forty-two  ")), result("  forty-two  "));
});

test("a hand-back reads the workflow name then the input of its own pass at the time it is built", () => {
  const reads = [];
  let name = "draft";
  let input = "old";
  const first = { get name() { reads.push("name"); return name; } };
  const original = { get input() { reads.push("input"); return input; } };
  const pass = workflowAnswer(first, original);
  const replacement = workflowAnswer({ name: "later" }, { input: "another job" });
  assert.deepEqual(reads, []);
  name = "classify";
  input = "  classify this\nnext line";
  const back = pass.job("  missing facts  ");
  assert.deepEqual(reads, ["name", "input"]);
  assert.deepEqual(back, {
    outcome: "handed_back",
    text: [
      "Your learned workflow `classify` ran first on this job and handed it back to you. What it said:",
      "",
      "missing facts",
      "",
      "Finish the job yourself, using what it found where it helps. The job:",
      "",
      input,
    ].join("\n"),
  });
  assert.match(replacement.job(" ").text, /\(it said nothing\)[\s\S]+another job$/);
  assert.deepEqual(reads, ["name", "input"]);
});

test("only an interrupted call without output supplies the kernel's interruption text", () => {
  const { recorded } = workflowAnswer({}, {});
  const interrupted = "interrupted: the process running it stopped before it reported an outcome; it may or may not have taken effect";
  for (const [status, output, text, failed] of [
    ["done", "42", "42", false],
    ["done", undefined, "", false],
    ["failed", "why", "why", true],
    ["refused", undefined, "", true],
    ["interrupted", "partial", "partial", true],
    ["interrupted", "", "", true],
    ["interrupted", undefined, interrupted, true],
  ]) {
    assert.deepEqual(recorded({ status, output }), result(text, failed));
  }
});

test("recovering a hand-back after a claim loss keeps the same reason and job", () => {
  const first = { name: "answer", outputSchema: field("number") };
  const spec = { input: "What is six times seven?" };
  const live = workflowAnswer(first, spec);
  const next = workflowAnswer({ ...first }, { ...spec });
  for (const [status, output] of [["done", "forty-two"], ["refused", "declined"], ["failed", "blocked"]]) {
    const initial = live.taken(result(output, status !== "done"));
    const recovered = next.taken(next.recorded({ status, output }));
    assert.equal(initial.isError, true);
    assert.deepEqual(recovered, initial);
    assert.deepEqual(next.job(recovered.text), live.job(initial.text));
  }
});

test("clearing the workflow wait does not wake it, and an old release cannot settle the next attempt", async () => {
  const claim = createClaimTurn(String);
  const other = createClaimTurn(String);
  assert.equal(claim.servingFirst, undefined);
  const release = claim.beginWorkflow();
  const waiting = claim.servingFirst;
  const seen = [];
  waiting.then(() => seen.push("first"));
  assert.equal(claim.servingFirst, waiting);
  assert.equal(other.servingFirst, undefined);
  claim.clearWorkflow();
  assert.equal(claim.servingFirst, undefined);
  await drain();
  assert.deepEqual(seen, []);
  release();
  queueMicrotask(() => seen.push("after release"));
  await drain();
  assert.deepEqual(seen, ["first", "after release"]);

  const finish = claim.beginWorkflow();
  assert.notEqual(claim.servingFirst, waiting);
  claim.servingFirst.then(() => seen.push("second"));
  release();
  await drain();
  assert.deepEqual(seen, ["first", "after release"]);
  claim.clearWorkflow();
  finish();
  await drain();
  assert.deepEqual(seen, ["first", "after release", "second"]);
});

test("a message already waiting on the workflow holds the next placement in order through hand-back", async () => {
  const claim = createClaimTurn(String);
  const release = claim.beginWorkflow();
  const seen = [];
  const place = async command => {
    seen.push(["placing", command.id]);
    if (claim.servingFirst) await claim.servingFirst;
    seen.push(["placed", command.id]);
    return { taken: true };
  };
  claim.enqueue({ id: 1 }, place);
  await drain();
  claim.enqueue({ id: 2 }, place);
  await drain();
  assert.deepEqual(seen, [["placing", 1]]);
  assert.equal(claim.waitingFirst, 2);
  claim.clearWorkflow();
  release();
  await drain();
  assert.deepEqual(seen, [
    ["placing", 1], ["placed", 1],
    ["placing", 2], ["placed", 2],
  ]);
  assert.equal(claim.waitingFirst, 0);
});

test("overlapping claims release only their own workflow waiters", async () => {
  const left = createClaimTurn(String);
  const right = createClaimTurn(String);
  const finishLeft = left.beginWorkflow();
  const finishRight = right.beginWorkflow();
  assert.notEqual(left.servingFirst, right.servingFirst);
  const seen = [];
  const waiting = left.servingFirst;
  waiting.then(() => seen.push("left"));
  right.servingFirst.then(() => seen.push("right"));
  right.clearWorkflow();
  finishRight();
  await drain();
  assert.deepEqual(seen, ["right"]);
  assert.equal(left.servingFirst, waiting);
  left.clearWorkflow();
  finishLeft();
  await drain();
  assert.deepEqual(seen, ["right", "left"]);
});

test("a clipped success recovered from a done call sends the entire original trace back with the job", () => {
  const first = {
    name: "extract",
    get outputSchema() { assert.fail("a clipped result cannot be shaped into an answer"); },
  };
  const pass = workflowAnswer(first, { input: "Check the source." });
  const output = "x".repeat(60_000) + "!";
  const recorded = pass.recorded({ status: "done", output });
  assert.equal(recorded.isError, false);
  const checked = pass.taken(recorded);
  assert.equal(checked.isError, true);
  const back = pass.job(checked.text);
  assert.equal(back.outcome, "handed_back");
  assert.ok(back.text.includes("\n\n" + output + "\n\n"));
  assert.ok(back.text.endsWith("\n\nCheck the source."));
});
