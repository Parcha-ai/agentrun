// A pi run whose final answer stopped at the output its cap left it (its request sent with less output than it asked,
// and cut there) was cut by its cap, not by the model's output limit: the run fails in the cap's words, naming the cap
// that lets it finish, as a CLI run its cap cut does (adapter-cli-output-limit.test.mjs), with `details.reason`
// `cap_cut`, and its read says no result.cut. The same cut on an uncapped run, or on a capped one whose request the cap
// left at the output it asked, is the model's output limit: completed on its answer, with result.cut
// (output-limit-answer.test.mjs). pi through a gateway (a Responses endpoint on loopback whose every answer stops at its
// length), priced on output only, so the cap buys a known output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { CUT_BY_CAP } = await import("../dist/runner/loop-contract.js");

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
/** The gateway models' max output tokens (model.ts), which a request is sent with as max_output_tokens uncapped. */
const GATEWAY_MAX_OUTPUT = 32_000;

/** A server whose runs go to a Responses endpoint whose every answer stops at its length. Output only, $1 a million
 *  tokens: a $0.016 cap buys 16,000 of the 32,000 a request asks for. */
async function cutGateway(t) {
  const endpoint = await responsesEndpoint(t, "The report so far: revenue rose 12%, and", 10, { incomplete: true });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cap-model", AGENT_MODEL_PRICE: "0,1" }, GATEWAY_VARS);
  return { ...(await serve(t, { faux: undefined })), endpoint };
}

/** A run of agent `id` started with `extra`, read once it ended or paused. */
async function ended(api, id, extra = {}) {
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Write the report." }, ...extra });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["input_required", "completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

test("pi: an answer cut at the output its cap left it fails the run in the cap's words, never completed with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "cap-cut", { max_cost_usd: 0.016 });
  const sent = endpoint.bodies[0]?.max_output_tokens;
  assert.ok(sent < GATEWAY_MAX_OUTPUT, `the cap limited the request's output: max_output_tokens ${sent}`);
  assert.equal(run.result?.cut, undefined, `the cap cut it, not the model's output limit: ${JSON.stringify(run.result)}`);
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
  assert.match(run.error.message, CUT_BY_CAP);
  assert.deepEqual(run.error.details, { reason: "cap_cut" }, `the cap's cut, read from the answer's stop: ${JSON.stringify(run.error)}`);
});

test("pi: the same cut on an uncapped run is the model's output limit: completed on its answer, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  const run = await ended(api, "limit-cut");
  assert.equal(endpoint.bodies[0]?.max_output_tokens, GATEWAY_MAX_OUTPUT, "uncapped: the request asks for the ceiling");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.cut?.reason, "output_limit", JSON.stringify(run.result));
});

test("pi: a capped run whose request the cap left at the output it asked, cut there, is the model's output limit: completed, with result.cut", async (t) => {
  const { api, endpoint } = await cutGateway(t);
  // $1 buys 1,000,000 output tokens: the cap leaves the request at the ceiling it asks.
  const run = await ended(api, "roomy-cut", { max_cost_usd: 1 });
  assert.equal(endpoint.bodies[0]?.max_output_tokens, GATEWAY_MAX_OUTPUT, "the cap did not limit the request's output");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.cut?.reason, "output_limit", JSON.stringify(run.result));
});
