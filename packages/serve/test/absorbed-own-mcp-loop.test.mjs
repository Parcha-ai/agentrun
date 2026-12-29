// At the adapter loop: a server that absorbs `fal`, and an owner's MCP server saved as `fal` that the
// run's agent is granted. claimAbsorbed leaves `fal` out of the run cap's absorbed set, so a $0.50 job on a $0.01 cap is
// refused unsent (the run pauses for a raise). These rows run the job in a child runner and hold it even where the cap's
// absorbed set is wrong, so they show the end to end refusal only; the in-process rows (absorbed-prefix-charger.test.mjs,
// absorbed-providers.test.mjs) are what checks claimAbsorbed itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NO_WEB, agent, follow, serve, withEnv } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const FAUX_TOOLS = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const RUN_MODEL = "mcp:fal/run_model";

async function falRun(t, absorbed, childRuns) {
  // Saved before the server absorbs fal (a save under an absorbed provider's name is refused): the owner's server from
  // before a configuration that starts absorbing its name.
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
  const { api } = await serve(t, { faux: FAUX_TOOLS, ...(childRuns ? { childRuns: {} } : {}) });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: ({ endpoint_id }) => ({ content: [{ type: "text", text: JSON.stringify({ prices: [{ endpoint_id, unit_price: 0.5, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false }) }] }) };
  fake.tools.run_model = { description: "Run a fal model.", input: { type: "object", properties: {} }, run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ status: "completed", submission_replayed: false, endpoint_id: args.endpoint_id, request_id: "r1", result: { images: [{ url: "https://v3.fal.media/1.png", width: 1000, height: 1000 }] }, has_result: true }) }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fal", { url: fake.url, auth: { type: "none" }, toolkit: "fal" })).status, 200);
  process.env.AGENTRUN_ABSORBED_PROVIDERS = absorbed;
  const made = await api("POST", "/agents", agent("art", { tools: [RUN_MODEL], tool_settings: { ...NO_WEB, [RUN_MODEL]: { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const ask = { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a lighthouse", image_size: { width: 1000, height: 1000 }, num_images: 1 } };
  const run = await api("POST", "/agents/art/runs", { input: { content: `Call mcp__fal__run_model with ${JSON.stringify(ask)}` }, max_cost_usd: 0.01 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  const reached = fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "run_model").length;
  return { view, reached };
}

for (const childRuns of [false, true]) {
  const where = childRuns ? "each run in a process of its own" : "in the runner's own process";
  test(`a server absorbing fal: an owner's own fal server's $0.50 job stays under a $0.01 cap, never sent: ${where}`, { timeout: 120_000 }, async (t) => {
    const { view, reached } = await falRun(t, "fal,jev", childRuns);
    assert.equal(reached, 0, "the owner's job was held by the cap, never sent");
    assert.notEqual(view.status, "completed");
  });
  test(`nothing absorbed: the same job is never sent: ${where}`, { timeout: 120_000 }, async (t) => {
    const { view, reached } = await falRun(t, "", childRuns);
    assert.equal(reached, 0);
  });
}
