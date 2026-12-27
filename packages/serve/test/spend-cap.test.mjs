// A run's max_cost_usd, checked in the run's own process before each model request: what the run has spent plus the
// request's worst case (its input at the model's input price, its max output tokens at the output price) must stay
// within the cap, or the request is not sent. The server's check after each response stays as a backstop, and keeps
// the answer it stopped. A run's cost and /usage are never null for a run that made no request.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { until } from "./runner-support.mjs";
import { NO_WEB, agent, follow, journalOf, responsesEndpoint, scratch, serve, storeRun, withEnv } from "./support.mjs";

const GATEWAY_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
/** The gateway models' max output tokens (model.ts), which the requests below send as max_output_tokens. */
const GATEWAY_MAX_OUTPUT = 32_000;
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;

/** A server whose runs go to a fresh Responses endpoint answering `text` with `tokens` each way, at `price`. */
async function gateway(t, { price, text = "42", tokens = 10, incomplete = false }) {
  const endpoint = await responsesEndpoint(t, text, tokens, { incomplete });
  // The gateway takes the server's key (a server with none needs each run's: run-model-key.ts).
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cap-model", AGENT_MODEL_PRICE: price }, GATEWAY_VARS);
  const server = await serve(t, { faux: undefined });
  const posts = () => endpoint.asked.filter((line) => line.startsWith("POST ")).length;
  return { ...server, endpoint, posts };
}

/** Start a run of a new agent `id` with `content` and `extra` run fields; the started run's view. */
async function start(api, id, content, extra = {}, definition = {}) {
  assert.equal((await api("POST", "/agents", agent(id, { tool_settings: NO_WEB, ...definition }))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content }, ...extra });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body;
}

/** The run's end, or its pause at its cap. */
const ended = async (api, runId, until = ["input_required", "completed", "failed", "cancelled"]) => {
  await follow(api, runId, until);
  return (await api("GET", `/runs/${runId}`)).body;
};

test("the worst case is the output the request is sent with at the model's output price: its own max output tokens, or what is left of the cap buys", async (t) => {
  // Output only, $1 per million: the worst case is exactly the max output tokens' price.
  const { api, endpoint, posts } = await gateway(t, { price: "0,1" });
  const worst = GATEWAY_MAX_OUTPUT / 1e6;
  const above = await ended(api, (await start(api, "above", "What is six times seven?", { max_cost_usd: worst * 1.01 })).run_id);
  assert.deepEqual([above.status, posts()], ["completed", 1], JSON.stringify(above));
  assert.deepEqual([above.stopped_for, above.budget_refused_calls], [null, 0], "a capped run that answered at once did not wind down");
  assert.equal(endpoint.bodies[0].max_output_tokens, GATEWAY_MAX_OUTPUT, "the request's own max output tokens are the ones priced");
  // Under its worst case the request still goes, with the output what is left buys: 31,680 tokens of $0.03168.
  const below = await ended(api, (await start(api, "below", "What is six times seven?", { max_cost_usd: worst * 0.99 })).run_id);
  assert.deepEqual([below.status, posts()], ["completed", 2], JSON.stringify(below));
  assert.ok(endpoint.bodies[1].max_output_tokens <= GATEWAY_MAX_OUTPUT * 0.99 && endpoint.bodies[1].max_output_tokens >= GATEWAY_MAX_OUTPUT * 0.99 - 1, String(endpoint.bodies[1].max_output_tokens));
});

test("the worst case prices the request's input: at $0 output, an input that passes the cap is not sent, and the run pauses at its cap", async (t) => {
  const { api, posts } = await gateway(t, { price: "1,0" });
  const run = await ended(api, (await start(api, "input", "What is six times seven?", { max_cost_usd: 1e-9 })).run_id);
  assert.deepEqual([run.status, run.state, run.error, run.pending?.kind, posts()], ["input_required", "waiting", null, "budget", 0], JSON.stringify(run));
  // Paused at its cap, it says so in pending alone (stoppedfor/1 is a completed run's).
  assert.deepEqual([run.stopped_for, run.budget_refused_calls], [null, 0]);
});

test("a request the cap refuses never reaches the model: the run's second request, its input alone over the cap, is not made, and the run pauses at its cap", async (t) => {
  const calls = join(await scratch(t), "calls.jsonl");
  withEnv(t, { AGENTRUN_TEST_FAUX_CALLS: calls });
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-recorded.mjs", import.meta.url).pathname });
  // The ask is small and cheap; the answer's 20,000 characters (read by their bytes, about $2 at $100 per million) pass the
  // cap alone. The cap is above the wrap-up line at step 0 (twice a request's least, its input read by its bytes with the
  // host's tools_search, tools_call and codemode among its tools: near $1.05): under it the run is told to finish and never
  // asks.
  const run = await start(api, "region", "Pick a region.", { max_cost_usd: 1.2 }, { tools: ["ask_person"] });
  await follow(api, run.run_id, ["input_required"]);
  assert.equal((await api("POST", `/runs/${run.run_id}/messages`, { content: "eu ".repeat(6_666) })).body.mode, "answer");
  const view = await ended(api, run.run_id);
  assert.deepEqual([view.status, view.state, view.error, view.pending?.kind], ["input_required", "waiting", null, "budget"], JSON.stringify(view));
  const made = (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(made, [{ users: 1 }], "the model was called for the ask and never for the answer");
});

test("a response that costs more than its worst case is stopped by the server after it, and the answer it paid for is kept", async (t) => {
  // A gateway that reports a million tokens each way, far past the 32k it was asked for: $2, over the $0.05 cap.
  const { api, posts } = await gateway(t, { price: "1,1", text: "The answer is 42.", tokens: 1_000_000 });
  const run = await ended(api, (await start(api, "over", "What is six times seven?", { max_cost_usd: 0.05 })).run_id);
  assert.deepEqual([run.status, run.error?.code, posts()], ["failed", "spend_cap_reached", 1], JSON.stringify(run));
  assert.equal(run.cost.usd, 2);
  assert.deepEqual(run.result, { output: null, final_answer: "The answer is 42." }, "the answer the cap stopped is kept");
  // Ended by its cap, it says so in error alone (stoppedfor/1 is a completed run's).
  assert.deepEqual([run.stopped_for, run.budget_refused_calls], [null, 0]);
});

test("a response that stops at its length and costs past the cap is stopped after it, and its text is the answer kept", async (t) => {
  // The same $2 response as above, cut at its max output tokens (pi's stopReason "length": text, no tool call). The
  // timeline shows it as the run's newest answer row (a text_block); the answer the cap keeps is that text.
  const { api, posts } = await gateway(t, { price: "1,1", text: "The answer, cut at its length.", tokens: 1_000_000, incomplete: true });
  const run = await ended(api, (await start(api, "over-cut", "What is six times seven?", { max_cost_usd: 0.05 })).run_id);
  assert.deepEqual([run.status, run.error?.code, posts()], ["failed", "spend_cap_reached", 1], JSON.stringify(run));
  assert.equal(run.cost.usd, 2);
  assert.deepEqual(run.result, { output: null, final_answer: "The answer, cut at its length." }, "the answer the cap stopped is kept, cut as it was");
});

test("a paid answer cut at its length and past the timeline's 2,000-character row is kept whole as the answer, never the row's cut", async (t) => {
  const long = `The answer begins here. ${"Forty-two is the figure. ".repeat(150)}And it ends here.`;
  assert.ok(long.length > 3_000);
  const { api } = await gateway(t, { price: "1,1", text: long, tokens: 1_000_000, incomplete: true });
  const run = await ended(api, (await start(api, "over-long", "What is six times seven?", { max_cost_usd: 0.05 })).run_id);
  assert.deepEqual([run.status, run.error?.code], ["failed", "spend_cap_reached"], JSON.stringify(run.error));
  assert.equal(run.result?.final_answer, long, `the whole paid answer: ${run.result?.final_answer?.length} of ${long.length} characters`);
});

const GROUPS = ["meter", "agent", "key", "day", "region"];
/** /usage for every grouping: its total and each line's usd. */
const usages = async (api) => Promise.all(GROUPS.map(async (group) => (await api("GET", `/usage?group_by=${group}`)).body));

test("a run cancelled while its request answers costs unknown (the request may have been billed), and /usage stays priced with the runs it knows", async (t) => {
  const { api, data } = await serve(t, { faux: OUTPUT_PRICED });
  const paid = await ended(api, (await start(api, "paid", "What is six times seven?")).run_id);
  assert.ok(paid.cost.usd > 0);
  // Cancelled while its first request is still answering: the request is cut, and may have been billed. The model's mark
  // says the request is out: a run reads working before that, and one cancelled so early has sent nothing and costs $0.
  const asked = join(await scratch(t), "asked");
  const slow = await start(api, "slow", `Take your time, and mark ${asked} as you start.`);
  await until(() => existsSync(asked), "the run's first request is out", 30_000);
  assert.equal((await api("GET", `/runs/${slow.run_id}`)).body.cost.usd, 0, "$0 until its first response, not null");
  await api("POST", `/runs/${slow.run_id}/cancel`);
  const run = await ended(api, slow.run_id, ["cancelled"]);
  assert.equal(run.cost.usd, null, JSON.stringify(run.cost));
  assert.equal(storeRun(data, slow.run_id).costUsd ?? null, run.cost.usd, "the store records the cost it carried back");
  const listed = (await api("GET", `/runs?agent=${run.agent_id}`)).body.runs[0];
  assert.equal(listed.cost.usd, run.cost.usd, JSON.stringify(listed.cost));
  for (const usage of await usages(api)) {
    assert.ok(Math.abs(usage.total_usd - paid.cost.usd) < 1e-9, JSON.stringify(usage));
    assert.ok(usage.lines.every((line) => typeof line.usd === "number"), JSON.stringify(usage));
  }
});

/** `runId`'s model requests as its journal books them: each admitted (`runner.request`), and each booked (`runner.turn`). */
const bookingsOf = (data, runId) => {
  const entries = journalOf(data, runId);
  return { requests: entries.filter((e) => e.kind === "runner.request"), turns: entries.filter((e) => e.kind === "runner.turn").map((e) => e.data) };
};

test("a response of unknown price leaves the run's cost unknown (null), not $0, and /usage counts it as unpriced; a cancelled run costs what its records show it sent", async (t) => {
  const { api, data } = await serve(t, { faux: new URL("./fixtures/faux-unpriced.mjs", import.meta.url).pathname });
  const run = await ended(api, (await start(api, "unpriced", "What is six times seven?")).run_id);
  assert.deepEqual([run.status, run.cost.usd], ["completed", null], JSON.stringify(run.cost));
  assert.equal((await api("GET", "/runs?agent=unpriced")).body.runs[0].cost.usd, null);
  // Cancelled at once: the cancel may land before its first request, while it is admitted (never sent: $0), or once the
  // model has it (this model has no price, and the request is cut: unknown). Every request it admitted is booked by its
  // end, never left open; what its records say was sent decides its cost, never the race.
  const none = await start(api, "none", "Take your time.");
  await api("POST", `/runs/${none.run_id}/cancel`);
  const cancelled = await ended(api, none.run_id, ["cancelled"]);
  const { requests, turns } = bookingsOf(data, none.run_id);
  assert.equal(turns.length, requests.length, `every request it admitted is booked by its end: ${JSON.stringify(turns)}`);
  const reached = turns.filter((turn) => turn.usd !== 0);
  assert.equal(cancelled.cost.usd, reached.length ? null : 0, `${reached.length ? "a request reached a model with no price: unknown" : "no request reached the model: $0"}: ${JSON.stringify({ cost: cancelled.cost, turns })}`);
  const unpricedRuns = reached.length ? 2 : 1;
  for (const usage of await usages(api)) {
    assert.deepEqual([usage.total_usd, usage.unpriced_runs], [0, unpricedRuns], JSON.stringify(usage));
    assert.ok(usage.lines.every((line) => typeof line.usd === "number"), JSON.stringify(usage));
    assert.equal(usage.lines.reduce((n, line) => n + line.unpriced_runs, 0), unpricedRuns, JSON.stringify(usage));
  }
});

test("a run cancelled before any request costs $0, and /usage counts it priced", async (t) => {
  // No runner: the run is never claimed, so nothing can send a request before the cancel.
  const { api, data } = await serve(t, { faux: new URL("./fixtures/faux-unpriced.mjs", import.meta.url).pathname, runner: false });
  const none = await start(api, "none", "Take your time.");
  assert.equal((await api("POST", `/runs/${none.run_id}/cancel`)).status < 300, true);
  // A queued run's cancel is the server's own: its row says it at once (no runner writes its timeline's end).
  const cancelled = (await api("GET", `/runs/${none.run_id}`)).body;
  assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
  assert.deepEqual(bookingsOf(data, none.run_id).requests, [], "nothing was sent");
  assert.equal(cancelled.cost.usd, 0, `no request: $0: ${JSON.stringify(cancelled.cost)}`);
  for (const usage of await usages(api)) assert.deepEqual([usage.total_usd, usage.unpriced_runs], [0, 0], JSON.stringify(usage));
});

test("a refused request is final: one refusal, never retried, the model is never called for it, and the run pauses at its cap", async (t) => {
  // $0.015625 per million output tokens: one request's least (its answer and the medium thinking level's allowance, 9,216
  // tokens) is $0.000144, over the $0.0001 cap. The refusal's code says the run is out of budget, which pi-ai's retry takes
  // as final whatever digits its words hold (cap-final.test.mjs puts retry digits in them).
  // The agent names medium thinking: one that names none is sent at effort none, its least the answer's 1,024 tokens alone.
  const { api, posts } = await gateway(t, { price: "0,0.015625" });
  const from = Date.now();
  const { run_id } = await start(api, "final", "What is six times seven?", { max_cost_usd: 0.0001 }, { thinking: "medium" });
  const { rows } = await follow(api, run_id, ["input_required", "failed", "completed"]);
  const run = (await api("GET", `/runs/${run_id}`)).body;
  assert.deepEqual([run.status, run.state, run.error, run.pending?.kind], ["input_required", "waiting", null, "budget"], JSON.stringify(run));
  assert.match(run.pending.said, /^Not sent: the next step needs at least \$0\.01, and this run's cap is \$0\.0001\. Raise the cap to at least \$0\.01 to continue\.$/);
  assert.deepEqual(rows.filter((r) => r.kind === "error" || r.paused === true).map((r) => r.kind), ["phase"], "one refusal, its pause row: the request was not tried again");
  assert.equal(posts(), 0);
  assert.equal(run.cost.usd, 0, "never sent: $0");
  assert.equal(run.result, null, "no answer was paid for");
  assert.ok(Date.now() - from < 10_000, "no retry backoff");
});

test("a cap in the server's own environment never reaches a run that names none", async (t) => {
  withEnv(t, { AGENTRUN_SERVE_MAX_COST_USD: "0.000001" });
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  const run = await ended(api, (await start(api, "uncapped", "What is six times seven?")).run_id);
  assert.deepEqual([run.status, run.error, run.cost.cap_usd], ["completed", null, null], JSON.stringify(run));
});
