// A failed workflow run's run_failed error says its words are the workflow's own (details.reason workflow_failed), so a
// host can tell them from a model's or a provider's; an agentic run's run_failed carries no such mark
// (store-view.test.mjs's failed agentic run pins its error whole). A real server and runner, the faux model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerFlow, flowAgent, follow, serve } from "./support.mjs";

test("a workflow run that fails at a node is marked workflow_failed in its run_failed error", { timeout: 60_000 }, async (t) => {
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
  assert.deepEqual(run.error?.details, { reason: "workflow_failed" }, JSON.stringify(run.error));
  assert.match(run.error?.message ?? "", /^failed at complete/, "the workflow's own words");
});
