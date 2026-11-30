// A fal job sent with submit_job is booked on the run by how it ended: fal answers the submit before the job runs, and a
// later wait_for_jobs says how it ended. The real server and runner, a faux model at a fixed price a request, and a fake
// MCP server saved with the toolkit `fal` that answers fal's get_pricing, submit_job and wait_for_jobs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST_USD } from "./fixtures/faux-tools-cost.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, serve } from "./support.mjs";

const FAUX = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const SUBMIT = "mcp:fal/submit_job";
const WAIT = "mcp:fal/wait_for_jobs";
const REQUEST_ID = "00000000-0000-4000-8000-0000000000a1";
const micro = (usd) => (usd === null || usd === undefined ? usd : Math.round(usd * 1e6));
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

/** A run under a $1 cap that submits a nano-banana-pro job of 2 images ($0.15 an image: held at $0.30), then, with
 *  `waits`, waits for it: fal's answer says it completed with 1 image. `childRuns`: the run in a process of its own, its
 *  MCP the runner's (run-child-host.ts), as the CLI's start runs it. */
async function submitted(t, { waits, childRuns } = {}) {
  const { api } = await serve(t, { faux: FAUX, ...(childRuns ? { childRuns } : {}) });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: ({ endpoint_id }) => asText({ prices: [{ endpoint_id, unit_price: 0.15, unit: "images", currency: "USD" }], next_cursor: null, has_more: false }) };
  fake.tools.submit_job = { description: "Submit a fal job.", input: { type: "object", properties: {} }, run: (args) => asText({ status: "submitted", endpoint_id: args.endpoint_id, request_id: REQUEST_ID, has_result: false, submission_replayed: false, next_action: "call wait_for_jobs with this request_id" }) };
  fake.tools.wait_for_jobs = { description: "Wait for fal jobs.", input: { type: "object", properties: {} }, run: () => asText({ status: "resolved", all_terminal: true, jobs: [{ index: 0, endpoint_id: "fal-ai/nano-banana-pro", request_id: REQUEST_ID, status: "completed", terminal: true, job_outcome: "completed", has_result: true, result: { images: [{ url: "https://v3.fal.media/1.png" }] } }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fal", { url: fake.url, auth: { type: "none" }, toolkit: "fal" })).status, 200);
  const made = await api("POST", "/agents", agent("poster", { tools: [SUBMIT, WAIT], tool_settings: { [SUBMIT]: { permission: "allow" }, [WAIT]: { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const lines = [`Call mcp__fal__submit_job with ${JSON.stringify({ endpoint_id: "fal-ai/nano-banana-pro", input: { prompt: "a poster", num_images: 2 } })}`, ...(waits ? [`Call mcp__fal__wait_for_jobs with ${JSON.stringify({ request_ids: [REQUEST_ID] })}`] : [])];
  const run = await api("POST", "/agents/poster/runs", { input: { content: lines.join("\n") }, max_cost_usd: 1 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "submit_job").length, 1, "the job was submitted once");
  const costs = rows.filter((row) => row.kind === "phase" && /^Tool cost:/.test(row.summary ?? "")).map((row) => micro(row.usage?.usd));
  return { view, costs, requests: view.cost.tokens.requests };
}

for (const [where, childRuns] of [["in the runner's process", undefined], ["in a process of its own", {}]]) {
  test(`${where}, a run that submits a fal job and waits for it is charged the units fal's wait states, not the job's hold`, { timeout: 180_000 }, async (t) => {
    const { view, costs, requests } = await submitted(t, { waits: true, childRuns });
    assert.deepEqual(costs, [micro(0.15)], "one charge: the 1 image it made");
    assert.equal(view.cost.tools_usd, 0.15, "tools_usd: the 1 image, never the $0.30 hold");
    assert.equal(micro(view.cost.usd), micro(requests * REQUEST_USD + 0.15), "usd: the model's requests and the job");
  });

  test(`${where}, a run that submits a fal job and ends without waiting is charged its hold, a known cost`, { timeout: 180_000 }, async (t) => {
    const { view, costs, requests } = await submitted(t, { childRuns });
    assert.deepEqual(costs, [micro(0.3)], "one charge: its hold, booked before the run's end was written");
    assert.equal(view.cost.tools_usd, 0.3, "tools_usd: its hold, never unknown");
    assert.equal(micro(view.cost.usd), micro(requests * REQUEST_USD + 0.3), "usd: the model's requests and the job's hold");
  });
}
