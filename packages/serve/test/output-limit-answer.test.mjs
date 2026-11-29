// A run whose answer was cut at the model's output limit ends failed (loop-contract's cutAtLimit words), and its read
// serves the text the model wrote before the cut as the run's answer, as a run its cap ended serves the answer it paid
// for: { output: null, final_answer: <the text as cut> }. The run still reads failed, run_failed in the cut's words, so a
// caller never takes the cut text for a finished answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const { cutAtLimit } = await import("../dist/runner/loop-contract.js");

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];

/** A server whose runs go to a Responses endpoint whose every answer stops at its length, saying `text`. No cap. */
async function cutGateway(t, text, tokens = 10) {
  const endpoint = await responsesEndpoint(t, text, tokens, { incomplete: true });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cut-model", AGENT_MODEL_PRICE: "1,1" }, GATEWAY_VARS);
  return serve(t, { faux: undefined });
}

/** Starts a run of a new agent `id`, with no cap, and reads it once it ends. */
async function ended(api, id) {
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Write the report." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["input_required", "completed", "failed", "cancelled"]);
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

test("a run cut at the model's output limit reads failed in the cut's words and serves the text it wrote as its answer", async (t) => {
  const { api } = await cutGateway(t, "The report so far: revenue rose 12%, and");
  const run = await ended(api, "cut");
  assert.deepEqual([run.status, run.error?.code, run.error?.message], ["failed", "run_failed", cutAtLimit(10)], JSON.stringify(run.error));
  assert.deepEqual(run.result, { output: null, final_answer: "The report so far: revenue rose 12%, and" }, "the cut answer is served, never thrown away");
});

test("a cut answer past the timeline's 2,000-character row is served whole, never the row's cut", async (t) => {
  const long = `The report begins here. ${"Revenue rose in every quarter. ".repeat(150)}And it was cut here`;
  assert.ok(long.length > 3_000);
  const { api } = await cutGateway(t, long);
  const run = await ended(api, "cut-long");
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
  assert.equal(run.result?.final_answer, long, `the whole cut answer: ${run.result?.final_answer?.length} of ${long.length} characters`);
});

test("the cut words' reader knows every cut the runner writes, and no other failure", async () => {
  const { cutAnswerEnd, cutByCap } = await import("../dist/runner/loop-contract.js");
  for (const words of [cutAtLimit(), cutAtLimit(32_000), cutByCap({ capUsd: 5, raiseToUsd: 7.1 }), cutByCap({ capUsd: 0.5, raiseToUsd: 1.83 }, 7), cutByCap({ capUsd: 0.005, raiseToUsd: 0.01 }, 1)]) {
    assert.equal(cutAnswerEnd(words), true, words);
  }
  for (const words of [null, "", "the run gave no answer", `subagent: its answer is unfinished: ${cutAtLimit(7)}`, `${cutAtLimit(7)}.`]) {
    assert.equal(cutAnswerEnd(words), false, String(words));
  }
});
