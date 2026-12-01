// The runner's own checks of a run in a process of its own (held-mcp-gate.ts, runner-ledger.ts), on the paths an honest
// run takes: a call set to ask runs once a person approves it, and a priced call under a cap books what it booked before,
// the same as a run in the runner's own process. The real server and runner, faux models, a fake MCP server. No key, no
// network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, follow, serve as serveOf, whenFree, withEnv } from "./support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const FAUX_COST = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"runner-checks-e2e-01"}`;
const json = { "content-type": "application/json" };

async function fakeOn(t, api, prices) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.note = { description: "Write a note.", input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text }) => ({ content: [{ type: "text", text: `noted ${text}` }] }) };
  const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, ...(prices ? { prices } : {}) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return fake;
}
const notes = (fake) => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "note");

test("a run in a process of its own: a call set to ask parks, runs once the owner approves it, and the run completes with its answer", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: {} });
  const { api } = server;
  const fake = await fakeOn(t, api);
  const made = await whenFree(() => api("POST", "/agents", agent("asks", { tools: ["mcp:fake/note"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", "/agents/asks/runs", { input: { content: 'Call mcp__fake__note with {"text":"hello"}' } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  await follow(api, runId, ["input_required"], { deadlineMs: 60_000 });
  const pending = (await api("GET", `/runs/${runId}`)).body.pending;
  assert.equal(pending?.kind, "approval", JSON.stringify(pending));
  assert.equal(notes(fake).length, 0, "nothing sent before the approval");
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
  assert.equal(answered.status, 204, JSON.stringify(answered.json));
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(last.status, "completed", JSON.stringify(view.error));
  assert.equal(notes(fake).length, 1, "the approved call ran once");
  assert.match(view.result?.final_answer ?? "", /noted hello/);
});

/** One run of a script that calls a $0.40 tool `calls` times under a cap of `cap`, in the runner's own process or in a
 *  process of its own: its status, its costs and the calls sent. */
async function pricedRun(t, { childRuns, cap, calls }) {
  const { api } = await serveOf(t, { faux: FAUX_COST, ...(childRuns ? { childRuns: {} } : {}) });
  const fake = await fakeOn(t, api, { note: 0.4 });
  const made = await whenFree(() => api("POST", "/agents", agent("priced", { tools: ["mcp:fake/note"], tool_settings: { "mcp:fake/note": { permission: "allow" } } })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const script = Array.from({ length: calls }, (_, i) => `await tools.mcp__fake__note({ text: 'n${i}' });`).join(" ") + " return 'done';";
  const run = await whenFree(() => api("POST", "/agents/priced/runs", { input: { content: `Call codemode with ${JSON.stringify({ script })}` }, max_cost_usd: cap }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  const usage = (await api("GET", `/runs/${run.body.run_id}/usage`)).body;
  return {
    status: view.status,
    error: view.error?.code ?? null,
    sent: notes(fake).length,
    toolsUsd: view.cost?.tools_usd ?? null,
    costRows: rows.filter((row) => row.kind === "phase" && /^Tool cost:/.test(row.summary ?? "")).map((row) => [row.summary, row.usage?.usd]),
    toolLines: (usage?.lines ?? []).filter((line) => line.meter === "tools").map((line) => [line.charged_by, line.quantity, line.usd]),
  };
}

test("a priced call under a cap books the same in a process of its own as in the runner's own process: the calls the cap holds run and are charged, the next pauses the run for a raise", { timeout: 300_000 }, async (t) => {
  const inProcess = await pricedRun(t, { childRuns: false, cap: 1, calls: 2 });
  const own = await pricedRun(t, { childRuns: true, cap: 1, calls: 2 });
  assert.equal(inProcess.sent, 2, JSON.stringify(inProcess));
  assert.deepEqual(own, inProcess, "the same status, calls, charges and usage lines");
  const overIn = await pricedRun(t, { childRuns: false, cap: 1, calls: 3 });
  const overOwn = await pricedRun(t, { childRuns: true, cap: 1, calls: 3 });
  assert.deepEqual([overIn.status, overIn.sent], ["input_required", 2], JSON.stringify(overIn));
  assert.deepEqual(overOwn, overIn, "the third call is refused by the run's own cap first, which pauses the run for a raise, in a process of its own too");
});
