// A fal job sent with submit_job at a duration left to the model (LTX 2.5 fast, held at its longest, 20 s at 1080p: $2.60)
// is charged that hold, its estimate, on a run: waited for and answered with no cost, or never waited for at all, the run
// bills its estimate (in its cost, never absorbed); a cost fal states at most its estimate lowers it to that cost. The real
// server and runner, a faux model at a fixed price a request, and a fake MCP server saved with the toolkit `fal`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST_USD } from "./fixtures/faux-tools-cost.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, serve } from "./support.mjs";

const FAUX = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const SUBMIT = "mcp:fal/submit_job";
const WAIT = "mcp:fal/wait_for_jobs";
const LTX = "lightricks/ltx-2.5/text-to-video/fast";
const REQUEST_ID = "00000000-0000-4000-8000-0000000000b2";
const HOLD = 2.6;
const micro = (usd) => (usd === null || usd === undefined ? usd : Math.round(usd * 1e6));
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

/** A run under a $5 cap that submits one LTX job, its duration left out, then, with `result`, waits for it: fal's answer
 *  says it completed with `result`. */
async function submitted(t, { result } = {}) {
  const { api } = await serve(t, { faux: FAUX });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: ({ endpoint_id }) => asText({ prices: [{ endpoint_id, unit_price: 0.01, unit: "units", currency: "USD" }], next_cursor: null, has_more: false }) };
  fake.tools.submit_job = { description: "Submit a fal job.", input: { type: "object", properties: {} }, run: (args) => asText({ status: "submitted", endpoint_id: args.endpoint_id, request_id: REQUEST_ID, has_result: false, submission_replayed: false, next_action: "call wait_for_jobs with this request_id" }) };
  fake.tools.wait_for_jobs = { description: "Wait for fal jobs.", input: { type: "object", properties: {} }, run: () => asText({ status: "resolved", all_terminal: true, jobs: [{ index: 0, endpoint_id: LTX, request_id: REQUEST_ID, status: "completed", terminal: true, job_outcome: "completed", has_result: true, result }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fal", { url: fake.url, auth: { type: "none" }, toolkit: "fal" })).status, 200);
  const made = await api("POST", "/agents", agent("clip", { tools: [SUBMIT, WAIT], tool_settings: { [SUBMIT]: { permission: "allow" }, [WAIT]: { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const lines = [`Call mcp__fal__submit_job with ${JSON.stringify({ endpoint_id: LTX, input: { prompt: "a fox" } })}`, ...(result ? [`Call mcp__fal__wait_for_jobs with ${JSON.stringify({ request_ids: [REQUEST_ID] })}`] : [])];
  const run = await api("POST", "/agents/clip/runs", { input: { content: lines.join("\n") }, max_cost_usd: 5 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "submit_job").length, 1, "the job was submitted once");
  const costs = rows.filter((row) => row.kind === "phase" && /^Tool cost:/.test(row.summary ?? "")).map((row) => micro(row.usage?.usd));
  const usage = (await api("GET", `/runs/${run.body.run_id}/usage`)).body;
  return { view, costs, requests: view.cost.tokens.requests, usage };
}

const toolLines = (usage) => (usage?.lines ?? []).filter((line) => line.meter === "tools");

test("a run that submits an LTX job left to the model and waits, answered with no cost or length, is charged its estimate, billed, never absorbed", { timeout: 180_000 }, async (t) => {
  const { view, costs, usage } = await submitted(t, { result: { video: { url: "https://v3b.fal.media/files/b/x/out.mp4" } } });
  assert.deepEqual(costs, [micro(HOLD)], `its estimate, once: ${JSON.stringify(costs)}`);
  assert.equal(micro(view.cost.tools_usd), micro(HOLD), "tools_usd: the $2.60 estimate");
  const [line] = toolLines(usage);
  assert.ok(line, JSON.stringify(usage));
  assert.deepEqual({ usd: micro(line.usd), billable: line.billable, absorbed: line.absorbed }, { usd: micro(HOLD), billable: true, absorbed: undefined }, JSON.stringify(line));
});

test("a run that submits an LTX job left to the model and ends without waiting is charged its estimate, billed, never absorbed", { timeout: 180_000 }, async (t) => {
  const { view, costs, usage } = await submitted(t);
  assert.deepEqual(costs, [micro(HOLD)], `its estimate, once: ${JSON.stringify(costs)}`);
  assert.equal(micro(view.cost.tools_usd), micro(HOLD), "tools_usd: the $2.60 estimate");
  const [line] = toolLines(usage);
  assert.ok(line, JSON.stringify(usage));
  assert.deepEqual({ usd: micro(line.usd), billable: line.billable, absorbed: line.absorbed }, { usd: micro(HOLD), billable: true, absorbed: undefined }, JSON.stringify(line));
});

test("a run that submits an LTX job left to the model and waits, answered with a cost under its estimate, is charged that cost", { timeout: 180_000 }, async (t) => {
  const { view, costs, requests } = await submitted(t, { result: { video: { url: "https://v3b.fal.media/files/b/x/out.mp4" }, usage: { cost: 0.4 } } });
  assert.deepEqual(costs, [micro(0.4)], "one charge: the cost fal states");
  assert.equal(view.cost.tools_usd, 0.4);
  assert.equal(micro(view.cost.usd), micro(requests * REQUEST_USD + 0.4));
});
