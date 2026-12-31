// A learned workflow served first (runner/workflow-first.ts) whose call node names an MCP tool of the run: the step runs
// the run's own learned_workflow tool as the loop wrapped it (adapter-loop.ts serveFirst, through `hosted`), so the MCP
// node reaches the run's MCP (adapter-loop.ts servedNested: a call nested in the workflow's) exactly as the agent's own
// call of the tool would, gate first: it runs
// once, its price is booked on the run, and the workflow answers alone with no agent turn. pi, on the faux model.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, follow, retried, serve as serveOf, withEnv } from "./support.mjs";
import { putLearning } from "./learn-support.mjs";
import { promoteChecked } from "./learned-workflow-seed-support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"learned-first-mcp-0123"}`;
const serve = (t) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true }));

/** One call node on the fake server's `add`, its sum the output: fits an input with numbers `a` and `b`. */
const ADD_FLOW = {
  v: 2, name: "add-two",
  schemas: { In: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, Out: { type: "number" } },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" },
  root: { node: "call", label: "mcp", via: "tool", tool: "mcp:fake/add", args: { a: "{a}", b: "{b}" }, out: "Out", as: "result", deadline_s: 60 },
};

test("served first, a learned workflow's MCP node runs once through the run's MCP: the workflow answers alone, its price on the run", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { add: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { learning: true, tools: ["mcp:fake/add"] }))).status, 201);
  await putLearning(server.store, "adder", { "workflows/add-two/workflow.json": JSON.stringify(ADD_FLOW), "workflows/add-two/README.md": "---\nname: add-two\ndescription: Adds two numbers\n---\n" });
  // Served first only once its check promoted it: the agent has no run to check it on here.
  await promoteChecked(server.store, "adder", [{ name: "add-two", workflow: ADD_FLOW }]);
  const started = await retried(api)("POST", "/agents/adder/runs", { input: { content: "Add two and three", a: 2, b: 3 }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  // A served run its id draws for an audit (1 in audit_every; add is read-only) has a shadow, started at its end, and
  // its all-in cost is null until the shadow ended (runner/audit.ts): followed to its end when there is one.
  const { shadowRunId } = await import("../dist/learn/audit.js");
  if ((await api("GET", `/runs/${shadowRunId(runId)}`)).status === 200) await follow(api, shadowRunId(runId), ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view));
  assert.equal(String(view.result?.final_answer).trim(), "5", `the workflow answered alone: ${JSON.stringify(rows.map(({ kind, text, tool_name }) => [kind, tool_name, text?.slice(0, 160)]))}`);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add").length, 1, "the MCP tool ran once");
  assert.equal(view.cost?.usd, 0.05, "the faux model is free: the run's cost is the MCP node's");
  assert.equal(rows.some((row) => /handed it back/.test(row.text ?? "")), false, "never handed back");
});

// A run's tool quota with `ask` puts each covered call to a person on its own card; a workflow served first never parks
// part way, so the approved card of its learned_workflow call never answers that ask: the node is refused, its reason
// said, and the run is handed back unsent.
test("served first, an MCP node a run's tool quota asks about is refused in words naming the quota's reason after the workflow's card is allowed, never sent", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  // add is set to ask, so the learned_workflow call's card names it.
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" }, "mcp:fake/add": { permission: "ask" }, learned_workflow: { permission: "allow" } })).status, 200);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { learning: true, tools: ["mcp:fake/add"] }))).status, 201);
  await putLearning(server.store, "adder", { "workflows/add-two/workflow.json": JSON.stringify(ADD_FLOW), "workflows/add-two/README.md": "---\nname: add-two\ndescription: Adds two numbers\n---\n" });
  const quota = { tools: ["mcp:fake/add"], ask: true, reason: "a person reads every sum first" };
  await promoteChecked(server.store, "adder", [{ name: "add-two", workflow: ADD_FLOW }], { toolQuotas: [quota] });
  const started = await retried(api)("POST", "/agents/adder/runs", { input: { content: "Add two and three", a: 2, b: 3 }, tool_quotas: [quota] });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  let view;
  for (let i = 0; i < 300 && !(view?.status === "input_required" && view.pending?.kind === "approval"); i++) {
    if (i) await new Promise((done) => setTimeout(done, 200));
    view = (await api("GET", `/runs/${runId}`)).body;
  }
  assert.equal(view.pending?.tool, "learned_workflow", JSON.stringify(view.pending));
  const { cookie, origin } = await clientOwnerSession(server);
  const allowed = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { "content-type": "application/json", cookie, origin }, body: { decision: "allow" } });
  assert.equal(allowed.status, 204, JSON.stringify(allowed.json));
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add").length, 0, "the quota's call was never sent on the card's allow");
  const said = rows.map((row) => `${row.text ?? ""} ${row.tool_result_preview ?? ""}`).join("\n");
  assert.match(said, /mcp:fake\/add call needs a person's approval \(a person reads every sum first\), which a learned workflow run first cannot wait for/, said);
});

// Review on #2644 (follow-up cost): only the workflow's own answer, the model message written with its WORKFLOW_FIRST
// entry, is passed over. A follow-up's model message after it is the model at work: with nothing booked, the run's cost
// is unknown, never its booking's.
test("a CLI record served alone reads no model work; a follow-up's model answer after it does", async () => {
  const { cliModelWorked } = await import("../dist/runner/metrics.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const { WORKFLOW_FIRST, WORKFLOW_FIRST_CALL } = await import("../dist/runner/workflow-first.js");
  const served = [
    { kind: KINDS.callStart, data: { callId: WORKFLOW_FIRST_CALL, tool: "learned_workflow" } },
    // The workflow's own MCP call, on the step's record (pi's as a CLI's): no model request either.
    { kind: KINDS.callStart, data: { callId: `${WORKFLOW_FIRST_CALL}/mcp`, tool: "mcp__fake__add" } },
    { kind: KINDS.callEnd, data: { callId: `${WORKFLOW_FIRST_CALL}/mcp`, outcome: "done" } },
    { kind: KINDS.callEnd, data: { callId: WORKFLOW_FIRST_CALL, outcome: "done" } },
    { kind: KINDS.message, data: { role: "model", text: "5" } },
    { kind: WORKFLOW_FIRST, data: { workflow: "add-two", digest: "d", revision: null, call: WORKFLOW_FIRST_CALL, outcome: "answered" } },
  ];
  assert.equal(cliModelWorked(served), false, "the workflow's call and answer: no model request of the agent's");
  const followUp = [...served, { kind: KINDS.message, data: { role: "user", text: "Is that right?" } }, { kind: KINDS.message, data: { role: "model", text: "Yes, 5." } }];
  assert.equal(cliModelWorked(followUp), true, "a follow-up's answer is the model at work");
  const ownCall = [...served, { kind: KINDS.callStart, data: { callId: "toolu_1", tool: "mcp__fake__add" } }];
  assert.equal(cliModelWorked(ownCall), true, "a call of the model's own after it is the model at work");
});
