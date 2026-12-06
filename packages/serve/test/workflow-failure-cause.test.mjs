// A workflow run that fails at a node says why on GET /runs/{id}: the node it failed at, then the failure's own words
// (what refused its output), never the node's label alone. A real server and runner, the faux model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerFlow, flowAgent, follow, serve } from "./support.mjs";

test("a workflow whose node's output misses its schema fails with the field that missed it in its error", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  // The faux model answers 42; the node asks for a string, so every submission is refused until its attempts are spent.
  const flow = answerFlow();
  flow.schemas.Answer.properties.answer = { type: "string" };
  flow.root.steps[0].label = "complete";
  assert.equal((await api("POST", "/agents", flowAgent("bad-output", flow))).status, 201);
  const started = await api("POST", "/agents/bad-output/runs", { input: { question: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["failed"], { deadlineMs: 50_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.equal(run.error?.code, "run_failed", JSON.stringify(run.error));
  assert.notEqual(run.error?.message, "failed at complete", "never the node's label alone");
  assert.match(run.error?.message ?? "", /^failed at complete: .*the last was refused: submission does not satisfy the schema: \/answer: must be string\)$/, JSON.stringify(run.error));
});
