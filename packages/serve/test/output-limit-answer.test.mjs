// A run whose answer was cut at the model's output limit ends completed on it: its read serves the text the model wrote
// before the cut as the run's answer, and says it was cut beside it (result.cut), its request booked once. A provider's
// other incomplete answer (content_filter) still fails the run.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { ANSWER_IS_REPORT } from "./store-helpers.mjs";
import { until } from "./runner-support.mjs";

const { cutAtLimit } = await import("../dist/runner/loop-contract.js");
/** What a run's read says of an answer the model's output limit cut, `tokens` its output. */
const CUT = (tokens) => ({ reason: "output_limit", output_tokens: tokens, message: `The answer was cut at the model's output limit (${tokens} tokens).` });

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];

/** A server whose runs go to a Responses endpoint whose every answer stops at its length (or for `incomplete`, the
 *  provider's reason), saying `text`. No cap. Each request is priced at $1 a million tokens in and out. */
async function cutGateway(t, text, tokens = 10, replies = [], incomplete = true) {
  const endpoint = await responsesEndpoint(t, text, tokens, { incomplete, replies });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cut-model", AGENT_MODEL_PRICE: "1,1" }, GATEWAY_VARS);
  return { ...(await serve(t, { faux: undefined })), endpoint };
}

/** Starts a run of a new agent `id` (`extra`: its definition's), with no cap, and reads it once it ends. */
async function ended(api, id, extra = {}) {
  assert.equal((await api("POST", "/agents", agent(id, extra))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Write the report." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["input_required", "completed", "failed", "cancelled"]);
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

test("a run still cut after two continuations serves one answer and books three requests", async (t) => {
  const { api, endpoint } = await cutGateway(t, " and", 10, [{ text: "The report so far: " }, { text: "revenue rose 12%," }]);
  const run = await ended(api, "cut");
  assert.deepEqual([run.status, run.error], ["completed", null], JSON.stringify(run.error));
  assert.deepEqual(run.result, { output: null, final_answer: "The report so far: revenue rose 12%, and", cut: CUT(10), artifact: ANSWER_IS_REPORT }, "the cut answer as it came, and the cut beside it");
  assert.equal(endpoint.bodies.length, 3, "no third continuation");
  // 10 tokens in and 10 out at $1 a million each: booked once, never failed and never again for the cut.
  assert.ok(Math.abs(run.cost.usd - 60 / 1e6) < 1e-9);
  // Its timeline shows the cut text as the run's answer (what audits, learning and the console read), with no error row.
  const { rows } = (await api("GET", `/runs/${run.run_id}/timeline`)).body;
  assert.deepEqual(rows.filter((row) => ["final_answer", "text_block", "error"].includes(row.kind)).map((row) => [row.kind, row.text]), [["final_answer", "The report so far: revenue rose 12%, and"]]);
});

test("a run that was not cut reads completed with no cut key at all, never cut: null", async (t) => {
  const { api } = await cutGateway(t, "The report: revenue rose 12%.", 10, [], false);
  const run = await ended(api, "whole");
  assert.deepEqual([run.status, run.error], ["completed", null], JSON.stringify(run.error));
  assert.deepEqual(run.result, { output: null, final_answer: "The report: revenue rose 12%.", artifact: ANSWER_IS_REPORT });
  assert.ok(!("cut" in run.result), JSON.stringify(run.result));
});

test("a cut answer that misses the agent's output schema reads completed with why beside its cut after two continuations", async (t) => {
  const { api, endpoint } = await cutGateway(t, "```json\n{\"verdict\": \"cle");
  const run = await ended(api, "cut-schema", { output_schema: { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } } });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result?.output, null);
  assert.equal(typeof run.result?.output_error, "string", JSON.stringify(run.result));
  assert.deepEqual(run.result?.cut, CUT(10));
  assert.equal(endpoint.bodies.length, 3, "no schema retry on an exhausted cut");
});

test("a cut answer whose json block was finished before the cut serves that block as its output, with its cut", async (t) => {
  const { api, endpoint } = await cutGateway(t, "```json\n{\"verdict\": \"clear\"}\n```\nThe reasons, in order: first");
  const run = await ended(api, "cut-schema-done", { output_schema: { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } } });
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.deepEqual(run.result?.output, { verdict: "clear" }, JSON.stringify(run.result));
  assert.ok(!("output_error" in run.result), JSON.stringify(run.result));
  assert.deepEqual(run.result?.cut, CUT(10));
  assert.equal(endpoint.bodies.length, 3);
});

test("an answer the provider stopped for its content filter still fails the run, with no cut said", async (t) => {
  const { api } = await cutGateway(t, "The report so far", 10, [], "content_filter");
  const run = await ended(api, "filtered");
  assert.equal(run.status, "failed", JSON.stringify(run.result));
  assert.ok(!run.result?.cut, JSON.stringify(run.result));
});

test("a cut answer past the timeline's 2,000-character row is served whole, never the row's cut", async (t) => {
  const long = `The report begins here. ${"Revenue rose in every quarter. ".repeat(150)}And it was cut here`;
  assert.ok(long.length > 3_000);
  const { api } = await cutGateway(t, long);
  const run = await ended(api, "cut-long");
  assert.deepEqual([run.status, run.error], ["completed", null], JSON.stringify(run.error));
  assert.equal(run.result?.final_answer, long.repeat(3), `the whole cut answer: ${run.result?.final_answer?.length} of ${long.length} characters`);
});

test("a finished run opened again whose follow-up is cut serves the follow-up's text with its cut, never the earlier turn's answer", async (t) => {
  const { api } = await cutGateway(t, "Q4 so far: margins fell 3% because", 10, [{ text: "Revenue rose 12% in Q3.", incomplete: false }]);
  assert.equal((await api("POST", "/agents", agent("again"))).status, 201);
  const started = await api("POST", "/agents/again/runs", { input: { content: "Write the Q3 report." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed"]);
  assert.equal((await api("GET", `/runs/${started.body.run_id}`)).body.result?.final_answer, "Revenue rose 12% in Q3.");
  const asked = await api("POST", `/runs/${started.body.run_id}/messages`, { content: "Now the Q4 report." });
  assert.ok(asked.status < 300, JSON.stringify(asked.body));
  await until(async () => (await api("GET", `/runs/${started.body.run_id}`)).body.result?.cut, "the follow-up ended on its cut answer", 30_000);
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.deepEqual([run.status, run.error], ["completed", null], JSON.stringify(run.error));
  assert.deepEqual(run.result, { output: null, final_answer: "Q4 so far: margins fell 3% because".repeat(3), cut: CUT(10), artifact: ANSWER_IS_REPORT }, "the cut turn's own text");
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

test("the run's result names a cut answer in an optional field (cutanswer/1): the contract's result reads as before without it", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const result = doc.components.schemas.RunResult;
  const cut = result.properties.cut;
  assert.equal(cut["x-agentrun-serve"], "cutanswer/1");
  assert.ok(!(result.required ?? []).includes("cut"), "optional: a result without it reads as before");
  assert.deepEqual(cut.required, ["reason", "output_tokens", "message"]);
  assert.deepEqual([cut.properties.reason.type, cut.properties.reason.enum], ["string", ["output_limit"]], "reason is a closed set: output_limit alone");
  assert.equal(cut.additionalProperties, false);
});

test("schema validation reads the joined answer without a repair request", async (t) => {
  const { api, endpoint } = await cutGateway(t, "", 10, [
    { text: "```json\n{\"verdict\":\"cle", incomplete: true },
    { text: "ar\"}\n```", incomplete: false },
  ]);
  const run = await ended(api, "joined-schema", { output_schema: { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } } });
  assert.equal(endpoint.bodies.length, 2);
  assert.deepEqual(run.result?.output, { verdict: "clear" });
});

/** A server whose runs go to a Responses endpoint whose every answer says `text` (none when "") and then stops at its
 *  length inside a call of a tool the request offered: its arguments never finished, its item never done. */
async function cutInCall(t, text) {
  const bodies = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const n = bodies.length;
      const events = [{ type: "response.created", response: { id: `resp_${n}`, status: "in_progress", output: [] } }];
      const message = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      if (text) {
        events.push(
          { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
          { type: "response.output_item.done", output_index: 0, item: message },
        );
      }
      const call = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: bodies.at(-1).tools?.[0]?.name, arguments: "", status: "in_progress" };
      const index = text ? 1 : 0;
      events.push(
        { type: "response.output_item.added", output_index: index, item: call },
        { type: "response.function_call_arguments.delta", output_index: index, delta: '{"url":"https://example.com/rep' },
        { type: "response.incomplete", response: { id: `resp_${n}`, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } },
      );
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  withEnv(t, { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}`, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cut-model", AGENT_MODEL_PRICE: "1,1" }, GATEWAY_VARS);
  return { ...(await serve(t, { faux: undefined })), bodies };
}

test("an answer cut inside a tool call with no text is asked for again, then fails the run in the cut's words, never completed empty", async (t) => {
  const { api, bodies } = await cutInCall(t, "");
  const run = await ended(api, "cut-call");
  assert.ok(bodies[0].tools?.[0]?.name, "the cut call is of a tool the request offered");
  assert.deepEqual([run.status, run.error?.code, run.error?.message], ["failed", "run_failed", cutAtLimit(10)], JSON.stringify(run));
  assert.ok(!run.result?.final_answer, JSON.stringify(run.result));
  assert.equal(bodies.length, 3, "the first request and two continuations");
});

test("an answer cut inside a tool call after some text is asked for again and completes on the last answer's text, saying it was cut", async (t) => {
  const { api, bodies } = await cutInCall(t, "Saving the report. ");
  const run = await ended(api, "cut-call-text");
  assert.deepEqual([run.status, run.error], ["completed", null], JSON.stringify(run.error));
  // Text beside a call is not joined across continuations (output-continuation.ts joinedAnswers): the last one's alone.
  assert.equal(run.result?.final_answer, "Saving the report.", JSON.stringify(run.result));
  assert.deepEqual(run.result?.cut, CUT(10));
  assert.equal(bodies.length, 3);
});
