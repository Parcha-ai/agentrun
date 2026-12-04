// A workflow run whose decision escalates reads as an escalated run on /v2, as a gate's does (workflow.test.mjs): `completed`
// with no error and no output, and a `review` naming the decision. A decision escalates two ways: its provider refuses
// to answer, so there is nothing to act on (decision_refused); or it answers 503 after the request was sent, so the
// outcome is lost and the decision is never asked again (decision_interrupted). Either way a person decides it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { flowAgent, follow, serve, storeRun, withEnv } from "./support.mjs";
import { CANARY } from "./fixtures/faux-jev.mjs";

const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;
const KEYS = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "AGENTRUN_TEST_FAUX_JEV_STATUS", "AGENTRUN_TEST_FAUX_JEV_REFUSE", "AGENTRUN_TEST_FAUX_JEV_CALLS"];

const workflow = {
  v: 2, name: "coi-check",
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Coi", path: "coi" },
  root: { node: "chain", steps: [{ node: "judge", label: "check", state: { doc: "{doc}" }, out: "Coi", as: "coi" }] },
};

/** A run of the workflow on a server whose fake Jev is set by `vars`, read once it ended: the run, its row and its graph. */
async function escalated(t, vars) {
  withEnv(t, { TYPESAFE_API_KEY: CANARY, ...vars }, KEYS);
  const { api, data } = await serve(t, { fauxJev: FAUX_JEV });
  assert.equal((await api("POST", "/agents", flowAgent("coi", workflow))).status, 201);
  const started = await api("POST", "/agents/coi/runs", { input: { doc: "State of Delaware. Certificate of Incorporation of Example Widgets, Inc." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  await follow(api, id, ["completed", "failed"], { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.equal(storeRun(data, id).state, "escalated", JSON.stringify(storeRun(data, id)));
  assert.deepEqual([run.status, run.error, run.result?.output ?? null], ["completed", null, null], JSON.stringify({ status: run.status, error: run.error, result: run.result }));
  const listed = (await api("GET", "/runs?status=completed")).body.runs.map((r) => [r.run_id, r.review]);
  assert.deepEqual(listed, [[id, run.review]], "the list serves the same review");
  assert.deepEqual((await api("GET", "/runs?status=failed")).body.runs, [], "an escalated run is not a failed one");
  return { run, graph: (await api("GET", `/runs/${id}/graph`)).body };
}

test("a decision its provider refuses escalates its run: completed with no error and no output, its review naming the decision", async (t) => {
  const { run, graph } = await escalated(t, { AGENTRUN_TEST_FAUX_JEV_REFUSE: "1" });
  assert.deepEqual([run.review?.kind, run.review?.node], ["decision_refused", "check"], JSON.stringify(run.review));
  assert.match(run.review?.reason ?? "", /^The decision "check" was refused by its provider \("is_coi"\)/, JSON.stringify(run.review));
  assert.equal(graph.nodes["/root/steps/0"]?.status, "escalated", JSON.stringify(graph.nodes));
});

test("a decision whose outcome was lost escalates its run: completed with no error and no output, its review naming the decision, and the graph's node needs review", async (t) => {
  const { run, graph } = await escalated(t, { AGENTRUN_TEST_FAUX_JEV_STATUS: "503" });
  assert.deepEqual([run.review?.kind, run.review?.node], ["decision_interrupted", "check"], JSON.stringify(run.review));
  assert.match(run.review?.reason ?? "", /^The decision "check" was sent and its outcome was lost/, JSON.stringify(run.review));
  assert.equal(graph.nodes["/root/steps/0"]?.status, "needs_review", JSON.stringify(graph.nodes));
});
