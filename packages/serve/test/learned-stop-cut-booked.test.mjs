// What a learned workflow's stop leaves booked. A call node runs an MCP tool of the run (`mcp:`) or one of the host's
// built-in call tools, never anything else: so the only paid call a stop can cut inside a workflow is an MCP call, and a
// priced one is booked as it is sent, once, whatever the stop does to its answer. A run's monid endpoints are in its
// catalog beside its MCP tools, but a call node naming one throws before anything is sent: if a call node ever reaches a
// monid endpoint, the workflow's stop must first wait for that call's read-back (as a harness's end does,
// HOST_CALL_STOP_MS), and the second row here fails until it does.
import assert from "node:assert/strict";
import { promoteChecked } from "./learned-workflow-seed-support.mjs";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, retried, serve as serveOf, withEnv } from "./support.mjs";
import { LEARNED_WORKFLOW_TOOL, learnedWorkflowTool } from "../dist/learned-workflow.js";
import { putLearning } from "./learn-support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"learned-stop-bearer-0123"}`;
const serve = (t) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true }));
const calls = (fake, tool) => fake.log.filter((entry) => entry.method === "tools/call" && (tool === undefined || entry.tool === tool));

const WRITE_FLOW = {
  v: 2, name: "write-slowly",
  schemas: { In: { type: "object", properties: { line: { type: "string" } }, required: ["line"] }, Out: { type: "object" } },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" },
  root: { node: "call", label: "mcp", via: "tool", tool: "mcp:fake/slow_write", args: { line: "{line}", seconds: 20 }, out: "Out", as: "result", deadline_s: 60 },
};
const RUN_WRITE = `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name: "write-slowly", input: { line: "never" } })}`;

async function learnedRun(server, id, tools, flows, content) {
  const { api } = server;
  assert.equal((await retried(api)("POST", "/agents", agent(id, { learning: true, tools }))).status, 201);
  await putLearning(server.store, id, Object.fromEntries(flows.flatMap((flow) => [[`workflows/${flow.name}/workflow.json`, JSON.stringify(flow)], [`workflows/${flow.name}/README.md`, `---\nname: ${flow.name}\ndescription: Runs ${flow.name}\n---\n`]])));
  await promoteChecked(server.store, id, flows.map((workflow) => ({ name: workflow.name, workflow })));
  const started = await retried(api)("POST", `/agents/${id}/runs`, { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
}

test("a priced MCP write a stop cuts mid-call is booked once, as it was sent", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { slow_write: 0.05 } })).status, 200);
  fake.tools.slow_write = { ...fake.tools.slow_write, run: async ({ line, seconds }, extra) => {
    await new Promise((done) => {
      const timer = setTimeout(done, seconds * 1000);
      extra?.signal?.addEventListener("abort", () => (clearTimeout(timer), done()));
    });
    fake.log.push({ method: extra?.signal?.aborted ? "abandoned" : "finished", tool: "slow_write" });
    return { content: [{ type: "text", text: `wrote ${line}` }] };
  } };
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "writer", ["mcp:fake/slow_write"], [WRITE_FLOW], RUN_WRITE);
  for (let i = 0; calls(fake, "slow_write").length === 0; i++) {
    assert.ok(i < 900, "the MCP node's call reaches the server");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const stop = await api("POST", `/runs/${runId}/stop`, {});
  assert.deepEqual([stop.status, stop.body.stopped], [200, true], JSON.stringify(stop.body));
  for (let i = 0; !fake.log.some((entry) => entry.method === "closed" && entry.closed === "slow_write"); i++) {
    assert.ok(i < 300, `the server sees the call's request closed: ${JSON.stringify(fake.log.map((entry) => entry.method))}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await follow(api, runId, ["input_required", "completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(calls(fake, "slow_write").length, 1, "sent once");
  assert.ok(!fake.log.some((entry) => entry.method === "finished"), "the work never finished");
  // The timeline reads the stopped turn (input_required, idle) before the run's end is written: until then its usage
  // lines are null (`running`) and `cost.tools_usd` is null with them, so the booking is read once the run has ended.
  let usage = (await api("GET", `/runs/${runId}/usage`)).body;
  for (let i = 0; usage.lines === null; i++) {
    assert.ok(i < 300, `the run's end is written: ${usage.reason}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    usage = (await api("GET", `/runs/${runId}/usage`)).body;
  }
  const cost = (await api("GET", `/runs/${runId}`)).body.cost;
  assert.equal(cost?.tools_usd, 0.05, `the cut call's price is the run's tool cost: ${JSON.stringify(cost)}`);
  assert.equal(cost?.billable_usd, 0.05, JSON.stringify(cost));
  const tools = usage.lines.filter((line) => line.meter === "tools");
  assert.equal(tools.length, 1, JSON.stringify(usage.lines));
  assert.deepEqual([tools[0].usd, tools[0].billable], [0.05, true], JSON.stringify(tools[0]));
  assert.deepEqual(usage.total, { usd: 0.05 });
});

test("a call node naming a monid endpoint of the run throws before anything is sent", { timeout: 60_000 }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), "learned-monid-node-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const ENDPOINT = "monid:faux/person/enrich";
  const flow = {
    v: 2, name: "paid-look",
    schemas: { In: { type: "object", properties: {} }, Any: {} },
    input: { schemaId: "In" }, output: { schemaId: "Any", path: "found" },
    root: { node: "call", label: "look", via: "tool", tool: ENDPOINT, args: { name: "Ada" }, out: "Any", as: "found", deadline_s: 60 },
  };
  // The run's catalog as the loop hands it (monid-run.ts withMonid): its monid endpoints beside its MCP tools, each by
  // its catalog name to its wire name; every call the workflow nests (NestedCalls) is recorded here.
  const sent = [];
  const nested = {
    call: async (name, args, key) => (sent.push({ name, args, key }), { text: "{}", fresh: true }),
    memo: async (_key, value) => (typeof value === "function" ? value() : value),
  };
  const tool = learnedWorkflowTool({
    workflows: [{ name: "paid-look", description: "One paid look", workflow: JSON.stringify(flow) }],
    granted: [ENDPOINT], env: {}, work,
    models: { getModel: () => undefined, getModels: () => [] }, modelOf: () => ({ provider: "stand-in", modelId: "stand-in" }),
    policy: () => "allow", denyFrom: () => "default",
    mcpTools: new Map([[ENDPOINT, "monid__faux__person_enrich"]]), nestedOf: () => nested,
  });
  const api = { callId: "call-1", commit: async (change) => change({ appendEntry: async () => {} }) };
  const said = await tool.execute({ name: "paid-look", input: {} }, api, { abortSignal: new AbortController().signal });
  const text = said.output.map((part) => part.text).join("");
  assert.equal(said.isError, true, text);
  assert.match(text, /call node "look": this agent runs no tool monid:faux\/person\/enrich/);
  assert.deepEqual(sent, [], "nothing was sent");
});
