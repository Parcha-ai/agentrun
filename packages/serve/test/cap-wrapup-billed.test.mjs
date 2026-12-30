// What a run keeps back to answer, after its first answer: priced on the tokens that answer's request was billed for.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
/** About 200,000 bytes, so about $0.20 of input by bytes at $1 a million. */
const LONG_TALK = "Read this line carefully, then write the file. ".repeat(4300);
const WRITE = { pi: "write", "claude-agent": "mcp__hands__write" };

/** Each harness's model, its long talk's figures and a cap the talk's bound does not leave room under once the first
 *  answer is booked. */
const AT = { pi: { model: "claude-sonnet-5-5", billed: 60_000, cap: 0.3 }, "claude-agent": { model: "claude-sonnet-5-5", billed: 60_000, cap: 0.3 } };
/** One run under `cap` of an agent with a long talk. Its first `calls` answers each call a tool; its request number `n`
 *  (from 1) is billed `billedAt(n)` input tokens. */
async function longRun(t, harness, { cap = AT[harness].cap, calls = 1, billedAt = () => AT[harness].billed, raiseTo } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent" }, ["AGENTRUN_SERVE_HARNESSES"]);
  let posts = () => [];
  const usage = { get input() { return billedAt(posts().length); }, output: 5 };
  const gw = await startFauxGateway({ text: "Answered.", usage, call: () => (posts().length <= calls ? { id: `toolu_${posts().length}`, name: WRITE[harness], input: { path: `made-${posts().length}.txt`, content: "made", file_path: `made-${posts().length}.txt` } } : undefined) });
  posts = () => gw.requests.filter((request) => request.method === "POST");
  t.after(() => gw.close());
  const { model } = AT[harness];
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2" }, NAMES);
  const server = await serve(t, { faux: undefined });
  assert.equal((await server.api("POST", "/agents", agent("long", { harness, tools: ["write"] }))).status, 201);
  const started = await server.api("POST", "/agents/long/runs", { input: { content: LONG_TALK }, max_cost_usd: cap, model_key: "not-a-secret" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000 });
  let run = (await server.api("GET", `/runs/${runId}`)).body;
  const waited = run.status;
  if (raiseTo !== undefined) {
    const raised = await server.api("PATCH", `/runs/${runId}`, { max_cost_usd: raiseTo });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    await follow(server.api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 150_000 });
    run = (await server.api("GET", `/runs/${runId}`)).body;
  }
  const rows = (await server.api("GET", `/runs/${runId}/timeline`)).body.rows;
  const written = rows.filter((row) => row.kind === "tool_use" && /^Wrote /.test(row.summary ?? "")).length;
  return { ...run, waited, written, asked: posts().length, shown: JSON.stringify([run.status, run.cost, run.pending ?? run.error, rows.map((row) => row.summary)]) };
}

for (const harness of ["pi", "claude-agent"]) {
  test(`${harness}: with nothing billed yet, the first answer's tool call is judged on the bound its bytes give`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const run = await longRun(t, harness);
    assert.deepEqual([run.status, run.written, run.budget_refused_calls], ["completed", 0, 1], run.shown);
    assert.ok(run.cost.usd <= AT[harness].cap, run.shown);
  });

  // The second request fits by the first one's bill and its call is refused too; the third does not fit, so the run waits.
  test(`${harness}: a run that waits at its cap and is raised counts from the earlier bill, and its next tool call runs`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const run = await longRun(t, harness, { cap: 0.26, calls: 3, raiseTo: 0.65, billedAt: () => 120_000 });
    assert.deepEqual([run.waited, run.status, run.written, run.budget_refused_calls], ["input_required", "completed", 1, 2], run.shown);
    assert.ok(run.cost.usd <= 0.65, run.shown);
  });
}

for (const harness of ["pi", "claude-agent"]) {
  test(`${harness}: a cap with no room for a step and an answer by the billed count still refuses the tool call`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const run = await longRun(t, harness, { cap: 0.35, billedAt: () => 120_000 });
    assert.deepEqual([run.status, run.written, run.budget_refused_calls], ["completed", 0, 1], run.shown);
    assert.ok(run.cost.usd <= 0.35, run.shown);
  });

  test(`${harness}: a first count far below what the next request is billed leaves the run under its cap, with its answer`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const run = await longRun(t, harness, { billedAt: (n) => (n === 1 ? 1_000 : 200_000) });
    assert.deepEqual([run.status, run.written, run.asked, run.result?.final_answer], ["completed", 1, 2, "Answered."], run.shown);
    assert.ok(run.cost.usd <= 0.3, run.shown);
  });
}
