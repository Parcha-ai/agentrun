// A learned workflow's call node that names an MCP tool (`via: "tool"`, `tool: "mcp:<server>/<tool>"`) runs it as a call
// nested in the learned_workflow call (NestedCalls), as the harness's own call of it runs, under the same gate and booked
// on the run's one ledger: allowed, it runs once and its price is the run's tool cost; denied, the workflow is refused
// before any node runs and the server sees nothing; set to ask, the learned_workflow call itself asks once, the run parks,
// and the owner's allow runs it once; a stop while it runs cuts the call at the server. pi, on the faux model (and one
// CLI, codex on the faux harness, for a call a crash cut and the gate denied when it was issued again).
import assert from "node:assert/strict";
import { promoteChecked } from "./learned-workflow-seed-support.mjs";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, follow, retried, runRecordOf, scratch, serve as serveOf, withEnv } from "./support.mjs";
import { NODE_REQUESTS_ENV } from "./fixtures/faux-learned-node.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { learnedAskShown, learnedCardCovers, learnedCardTools, learnedMcpCalls, learnedStepApproved, LEARNED_WORKFLOW_TOOL } from "../dist/learned-workflow.js";
import { approvalCardDigest } from "../dist/approval-card.js";
import { workflowDigest } from "../dist/runner/workflow-first.js";
import { ARGS_PREVIEW_BYTES, previewOf } from "../dist/tool-gate.js";
import { putLearning } from "./learn-support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const FAUX_CALLS = new URL("./fixtures/faux-calls.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"learned-mcp-bearer-0123"}`;
const json = { "content-type": "application/json" };
const serve = (t) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true }));
const calls = (fake, tool) => fake.log.filter((entry) => entry.method === "tools/call" && (tool === undefined || entry.tool === tool));

/** A learned workflow of one call node on MCP tool `tool` with `args`, its result `as` the output. */
const mcpFlow = (name, tool, args, input, out = { type: "number" }) => ({
  v: 2, name,
  schemas: { In: { type: "object", properties: Object.fromEntries(Object.entries(input).map(([key, type]) => [key, { type }])), required: Object.keys(input) }, Out: out },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" },
  root: { node: "call", label: "mcp", via: "tool", tool, args, out: "Out", as: "result", deadline_s: 60 },
});
const ADD_FLOW = mcpFlow("add-two", "mcp:fake/add", { a: "{a}", b: "{b}" }, { a: "number", b: "number" });
const WRITE_FLOW = mcpFlow("write-slowly", "mcp:fake/slow_write", { line: "{line}", seconds: 20 }, { line: "string" }, { type: "object" });
const RUN_ADD = `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name: "add-two", input: { a: 2, b: 3 } })}`;
const RUN_WRITE = `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name: "write-slowly", input: { line: "never" } })}`;

/** The fake MCP server saved as `fake`, with `prices`. */
async function addFake(t, api, prices) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, ...(prices ? { prices } : {}) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return fake;
}

/** The owner's answer to approval `approvalId` of run `runId`, as the console sends it: its status. */
async function owner(server) {
  const { cookie, origin } = await clientOwnerSession(server);
  return async (runId, approvalId, body) => (await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(approvalId)}`, headers: { ...json, cookie, origin }, body })).status;
}

/** Agent `id`, learning, granted `tools`, with `flows` learned (and `definition`'s fields: its harness); one run of it
 *  asking `content`. */
async function learnedRun(server, id, tools, flows, content, run = {}, definition = {}) {
  const { api } = server;
  assert.equal((await retried(api)("POST", "/agents",agent(id, { learning: true, tools, ...definition }))).status, 201);
  await putLearning(server.store, id, Object.fromEntries(flows.flatMap((flow) => [[`workflows/${flow.name}/workflow.json`, JSON.stringify(flow)], [`workflows/${flow.name}/README.md`, `---\nname: ${flow.name}\ndescription: Runs ${flow.name}\n---\n`]])));
  // Execution permissions and recovery are rechecked even for a previously promoted revision.
  await promoteChecked(server.store, id, flows.map((workflow) => ({ name: workflow.name, workflow })));
  const started = await retried(api)("POST", `/agents/${id}/runs`,{ input: { content }, ...run });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
}

const learnedResult = (rows) => rows.find((row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL);
const answerOf = async (api, runId) => (await api("GET", `/runs/${runId}`)).body.result?.final_answer;

test("an MCP node allowed runs once through the run's MCP, and its price is booked as the run's tool cost", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api, { add: 0.05 });
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "adder", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD, { max_cost_usd: 1 });
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(await answerOf(api, runId), "The tool said: 5", JSON.stringify(learnedResult(rows)));
  assert.equal(calls(fake, "add").length, 1, "sent once");
  assert.equal((await api("GET", `/runs/${runId}`)).body.cost?.usd, 0.05, "the faux model is free: the run's cost is the MCP node's");
  const tools = (await api("GET", "/usage?group_by=meter")).body.lines.find((line) => line.meter === "tools");
  assert.equal(tools?.usd, 0.05, JSON.stringify(tools));
});

test("an MCP node set to deny refuses the whole learned_workflow call at the gate, in the gate's words, before any node runs; the server sees nothing", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/add": { permission: "deny" } })).status, 200);
  const runId = await learnedRun(server, "denied", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const result = learnedResult(rows);
  const said = `${result?.text ?? ""} ${result?.tool_result_preview ?? ""}`;
  assert.match(said, /The learned workflow add-two was not run: .*mcp:fake\/add.*deny/s, JSON.stringify(result));
  assert.equal(calls(fake).length, 0, "the server saw nothing");
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending ?? null, null, "never asked: a deny is never put to a person");
});

test("an MCP node is held to the tool's argument pins with the arguments the workflow resolved: one outside the pin is refused in the pin's words, nothing sent", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  // add allowed only with a = 9; the workflow sends a = 2.
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/add": { permission: "allow", pin: { a: 9 } } })).status, 200);
  const runId = await learnedRun(server, "pinned", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const result = learnedResult(rows);
  assert.match(`${result?.text ?? ""} ${result?.tool_result_preview ?? ""}`, /add-two failed: .*\ba\b/s, JSON.stringify(result));
  assert.equal(calls(fake).length, 0, "the server saw nothing");
});

test("on a server with accounts off no one can approve: a workflow whose MCP node is set to ask is refused at once in the gate's words, never parked, nothing sent", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_MCP, accounts: false, openSetup: false });
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "unattended", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const { last, rows } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", `refused at once, never parked on an approval no one can give: ${last.status}`);
  const result = learnedResult(rows);
  assert.match(`${result?.text ?? ""} ${result?.tool_result_preview ?? ""}`, /The learned workflow add-two was not run: .*no owner sign-in/s, JSON.stringify(result));
  assert.equal(calls(fake).length, 0, "nothing was sent");
});

test("a workflow with an MCP node set to deny is refused without asking, even when learned_workflow itself is set to ask", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "ask" }, "mcp:fake/add": { permission: "deny" } })).status, 200);
  const runId = await learnedRun(server, "denied-ask", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const { last, rows } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", `refused, never put to a person: ${last.status}`);
  assert.match(`${learnedResult(rows)?.text ?? ""} ${learnedResult(rows)?.tool_result_preview ?? ""}`, /was not run: .*mcp:fake\/add.*deny/s);
  assert.equal(calls(fake).length, 0, "nothing was sent");
});

test("a learned call's card leads with its MCP fields and names each ask-gated action with its arguments' shape; past the card's bound it names only those shown whole, so an approval never covers one unseen", () => {
  const few = [{ tool: "mcp:fake/add", args: { a: "{a}", b: "{b}" } }, { tool: "mcp:fake/paid", args: { query: "{q}" } }];
  assert.deepEqual(Object.keys(learnedAskShown(few)), ["mcp_arguments", "mcp_calls"], "the arguments' note first, then the actions");
  assert.deepEqual(learnedAskShown(few).mcp_calls, few);
  assert.deepEqual([...learnedCardTools(learnedAskShown(few))], ["mcp:fake/add", "mcp:fake/paid"], "the tools it names");
  // Enough actions that their names alone pass the card's preview bound: the card names a whole first part of them, within
  // the bound, and its allow covers those and no other (each other one asks on its own as it runs).
  const many = Array.from({ length: 120 }, (_, i) => ({ tool: `mcp:server-${i}/tool-with-a-long-name-${i}`, args: { id: "{id}" } }));
  const shown = learnedAskShown(many);
  assert.ok(Buffer.byteLength(JSON.stringify(shown)) <= ARGS_PREVIEW_BYTES - 128, "within the card's preview bound");
  assert.ok(shown.mcp_calls.length > 0 && shown.mcp_calls.length < many.length, `a first part: ${shown.mcp_calls.length}`);
  assert.deepEqual(shown.mcp_calls, many.slice(0, shown.mcp_calls.length));
  assert.ok(!learnedCardCovers(shown, many.at(-1).tool, { id: "x" }), "one past the bound is never covered");
  assert.ok(learnedCardCovers(shown, many[0].tool, { id: "x" }), "one shown is");
  // A model-written card field reads as no tool: only `{ tool }` entries count.
  assert.equal(learnedCardTools({ mcp_calls: ["mcp:fake/add"] }).size, 0);
  assert.ok(!learnedCardCovers({ mcp_calls: ["mcp:fake/add"] }, "mcp:fake/add", {}));
});

test("a tool the card cannot show every action of is not on the card at all: an action shown could match one of the same tool that is not", () => {
  const first = { tool: "mcp:fake/add", args: { a: "{a}", b: 1 } };
  const later = { tool: "mcp:fake/add", args: { a: "{a}", b: "{b}" } };
  const filler = Array.from({ length: 120 }, (_, i) => ({ tool: `mcp:server-${i}/tool-with-a-long-name-${i}`, args: { id: "{id}" } }));
  const shown = learnedAskShown([first, ...filler, later]);
  assert.ok(shown.mcp_calls.length > 0, "the card shows a first part of the filler");
  assert.ok(!learnedCardTools(shown).has("mcp:fake/add"), `add's later action is past the cut, so add is not named: ${JSON.stringify(shown.mcp_calls.slice(0, 2))}`);
  assert.ok(shown.mcp_calls.every((action) => action.tool !== "mcp:fake/add"), "nor any action of it");
  // A tool whose every action is shown stays named.
  assert.ok(learnedCardTools(learnedAskShown([first, later])).has("mcp:fake/add"));
});

test("an approved card covers a call only as it shows the action: the fixed words of its arguments as written, its {name}s any value", () => {
  const covers = (args, sent, tool = "mcp:fake/send") => learnedCardCovers({ mcp_calls: [{ tool: "mcp:fake/send", args }] }, tool, sent);
  // A whole {name} is any value, of any type; one marked optional may be null.
  for (const value of ["x", 3, null, ["a"], { deep: true }]) assert.ok(covers({ v: "{v}" }, { v: value }), JSON.stringify(value));
  assert.ok(covers({ v: "{draft?}" }, { v: null }));
  // What is written is fixed: another value, type, key, or list length is another action.
  const fixed = { to: "team@example.com", copies: 1, loud: false, tags: ["a", "{t}"], body: { text: "{text}" } };
  const sent = { body: { text: "hello" }, tags: ["a", "b"], loud: false, copies: 1, to: "team@example.com" };
  assert.ok(covers(fixed, sent), "its keys in any order");
  for (const [what, other] of [
    ["another recipient", { ...sent, to: "all@example.com" }], ["another type", { ...sent, copies: "1" }], ["a key more", { ...sent, bcc: "x@example.com" }],
    ["a key less", (({ loud, ...rest }) => rest)(sent)], ["a longer list", { ...sent, tags: ["a", "b", "c"] }], ["a nested key more", { ...sent, body: { text: "hello", html: "x" } }],
    ["a list for an object", { ...sent, body: ["hello"] }], ["nothing", undefined],
  ]) assert.ok(!covers(fixed, other), what);
  assert.ok(!covers(fixed, sent, "mcp:fake/other"), "another tool");
  // {name}s among words: the words stay, in order.
  const url = { url: "https://api.example.com/{team}/items/{id}?full=1" };
  assert.ok(covers(url, { url: "https://api.example.com/red/items/7?full=1" }));
  for (const other of ["https://evil.example.com/red/items/7?full=1", "https://api.example.com/red/7?full=1", "https://api.example.com/red/items/7", "https://api.example.com/items/7?full=1", 7]) assert.ok(!covers(url, { url: other }), String(other));
  // The words before and after a {name} never share characters, and a `{x?}` among words is literal, as the engine fills them.
  assert.ok(!covers({ s: "aba{x}aba" }, { s: "aba" }));
  assert.ok(covers({ s: "aba{x}aba" }, { s: "abaaba" }));
  assert.ok(covers({ s: "{a}{b}" }, { s: "" }));
  assert.ok(covers({ s: "say {x?} {y}" }, { s: "say {x?} hi" }));
  assert.ok(!covers({ s: "say {x?} {y}" }, { s: "say yes hi" }));
  // A key only an object's prototype has is no key of it, and an action with no arguments recorded covers nothing.
  assert.ok(!covers({ toString: "{v}" }, { other: 1 }));
  assert.ok(covers({}, undefined) && !covers({}, { a: 1 }) && !covers(undefined, {}));
});

/** Run `runId`'s pending approval of `tool`, once it waits on one: a call other than `after`'s (an earlier card the run
 *  read before its answer was taken). */
async function pendingOf(api, runId, tool, after) {
  for (let i = 0; ; i++) {
    const view = (await api("GET", `/runs/${runId}`)).body;
    const pending = view.pending;
    if (view.status === "input_required" && pending?.kind === "approval" && pending.call_id !== after?.call_id) {
      assert.equal(pending.tool, tool, JSON.stringify(pending));
      return pending;
    }
    assert.ok(i < 900 && !["completed", "failed", "cancelled"].includes(view.status), `the run waits on an approval of ${tool}: ${JSON.stringify({ status: view.status, pending })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("an MCP node set to ask asks once for the learned_workflow call, its card naming every MCP tool it may call and that their arguments are filled in as it runs; the owner's allow runs it once", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "asker", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  // The person sees what they approve: the workflow's input, the MCP tool it may call, and that its arguments are filled
  // in by the workflow as it runs.
  const card = JSON.stringify(pending.args_preview ?? pending);
  assert.match(card, /add-two/, card);
  assert.match(card, /mcp:fake\/add/, card);
  assert.match(card, /filled in while the workflow runs/, card);
  assert.equal(calls(fake).length, 0, "nothing sent while it waits");
  assert.equal(await answer(runId, pending.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.match(await answerOf(api, runId) ?? "", /5/);
  assert.equal(calls(fake, "add").length, 1, "run once, after the allow");
});

test("the up-front card names every MCP tool set to ask that the workflow can call, never one it may call without asking, and says their arguments are filled in while it runs", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "allow" } })).status, 200);
  // Three MCP nodes in turn: add and paid are set to ask (no setting), slow_write is allowed.
  const node = (label, tool, args, as) => ({ node: "call", label, via: "tool", tool, args, out: "Any", as, deadline_s: 60 });
  const THREE = {
    v: 2, name: "three-calls",
    schemas: { In: { type: "object", properties: { a: { type: "number" }, b: { type: "number" }, note: { type: "string" } }, required: ["a", "b"] }, Any: {} },
    input: { schemaId: "In" }, output: { schemaId: "Any", path: "sum" },
    root: { node: "chain", steps: [node("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), node("look", "mcp:fake/paid", { query: "ada" }, "found"), node("write", "mcp:fake/slow_write", { line: "x", seconds: 0 }, "wrote")] },
  };
  // An input past the card's preview bound: the card still names the tools, ahead of it.
  const runId = await learnedRun(server, "three", ["mcp:fake/add", "mcp:fake/paid", "mcp:fake/slow_write"], [THREE], `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name: "three-calls", input: { a: 2, b: 3, note: "n".repeat(3000) } })}`);
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  const card = pending.args_preview ?? "";
  assert.equal(typeof card, "string", JSON.stringify(pending));
  for (const asked of ["mcp:fake/add", "mcp:fake/paid"]) assert.ok(card.includes(asked), `the card names ${asked}: ${card}`);
  assert.ok(!card.includes("mcp:fake/slow_write"), `the card names no tool the workflow may call without asking: ${card}`);
  assert.ok(card.includes("filled in while the workflow runs"), `the card says the arguments are filled in while it runs: ${card}`);
  assert.equal(calls(fake).length, 0, "nothing sent while it waits");
  assert.equal(await answer(runId, pending.id, { decision: "deny" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(calls(fake).length, 0, "denied: nothing sent");
});

test("a learned_workflow call whose card covers a destructive MCP tool is marked destructive: an allow without confirm_destructive is 422 and nothing is sent; with it, the node runs once. A card of no destructive tool is not marked", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  // Two MCP nodes in turn, both set to ask (no setting): add, which the server marks read-only, and delete_thing, which it
  // marks destructive. The one allow of the learned_workflow call lets both run, so it takes the second confirm.
  const node = (label, tool, args, as) => ({ node: "call", label, via: "tool", tool, args, out: "Any", as, deadline_s: 60 });
  const WIPE = {
    v: 2, name: "add-then-delete",
    schemas: { In: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, Any: {} },
    input: { schemaId: "In" }, output: { schemaId: "Any", path: "sum" },
    root: { node: "chain", steps: [node("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), node("delete", "mcp:fake/delete_thing", { id: "x" }, "gone")] },
  };
  const runId = await learnedRun(server, "wiper", ["mcp:fake/add", "mcp:fake/delete_thing"], [WIPE], `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name: "add-then-delete", input: { a: 2, b: 3 } })}`);
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.ok((pending.args_preview ?? "").includes("mcp:fake/delete_thing"), JSON.stringify(pending));
  assert.equal(pending.destructive, true, `the card covers a destructive tool, so the call is marked: ${JSON.stringify(pending)}`);
  assert.equal(await answer(runId, pending.id, { decision: "allow" }), 422, "one click is not enough");
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.id, pending.id, "the call keeps waiting");
  assert.equal(calls(fake).length, 0, "nothing sent");
  assert.equal(await answer(runId, pending.id, { decision: "allow", confirm_destructive: true }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.deepEqual([calls(fake, "add").length, calls(fake, "delete_thing").length], [1, 1], "confirmed: each node ran once");
  // A card that covers no destructive tool takes one click, as before.
  const plain = await learnedRun(server, "adder", ["mcp:fake/add"], [ADD_FLOW], RUN_ADD);
  const one = await pendingOf(api, plain, LEARNED_WORKFLOW_TOOL);
  assert.equal(one.destructive, undefined, JSON.stringify(one));
});

test("an allow of a learned_workflow call covers that call only: the same workflow called again in the run asks again, and so does the harness's own call of the same MCP tool", { timeout: 240_000 }, async (t) => {
  // One run, three calls in turn (faux-calls.mjs): the workflow, the workflow again, then the MCP tool itself.
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_CALLS, accounts: true, openSetup: true });
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const learned = [LEARNED_WORKFLOW_TOOL, { name: "add-two", input: { a: 2, b: 3 } }];
  const runId = await learnedRun(server, "scoped", ["mcp:fake/add"], [ADD_FLOW], `Calls ${JSON.stringify([learned, learned, ["mcp__fake__add", { a: 2, b: 3 }]])}`);
  const first = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.equal(await answer(runId, first.id, { decision: "allow" }), 204);
  // The second call asks on a card of its own.
  const second = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL, first);
  assert.equal(calls(fake, "add").length, 1, "only the approved call ran; the earlier allow sent nothing for the second");
  assert.equal(await answer(runId, second.id, { decision: "deny" }), 204);
  await pendingOf(api, runId, "mcp:fake/add", second);
  assert.equal(calls(fake, "add").length, 1, "the harness's own call of the tool waits for its own approval");
});

test("a stop while an MCP node's call runs cuts it at the server: the work never finishes and nothing of it reaches the run", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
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
  // The event the stop waits on: the server has the call's request.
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
  const { rows } = await follow(api, runId, ["input_required", "completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.ok(!rows.some((row) => `${row.text ?? ""} ${row.tool_result_preview ?? ""}`.includes("wrote never")), "no result of the work reached the run");
  assert.equal(calls(fake, "slow_write").length, 1, "sent once");
  assert.ok(!fake.log.some((entry) => entry.method === "finished"), "the work never finished");
});

// One card per learned_workflow call, its MCP nodes the call's nested calls (NestedCalls): the card names every MCP action
// set to ask with the shape of its arguments; the one allow lets those run with no second ask; an action the card did not
// name parks the run as a call of its own; a deny refuses before any node runs; each node is booked on the run's one
// ledger and held to its cap.
const step = (label, tool, args, as) => ({ node: "call", label, via: "tool", tool, args, out: "Any", as, deadline_s: 60 });
const chain = (name, steps, output) => ({
  v: 2, name,
  schemas: { In: { type: "object", properties: { a: { type: "number" }, b: { type: "number" }, q: { type: "string" } }, required: ["a", "b"] }, Any: {} },
  input: { schemaId: "In" }, output: { schemaId: "Any", path: output },
  root: { node: "chain", steps },
});
const runOf = (name, input) => `Call ${LEARNED_WORKFLOW_TOOL} with ${JSON.stringify({ name, input })}`;
const ADD_THEN_PAID = chain("add-then-look", [step("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), step("look", "mcp:fake/paid", { query: "{q}" }, "found")], "sum");

test("the card names every MCP action set to ask with the shape of its arguments, and none the workflow may run without asking", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "allow" } })).status, 200);
  const flow = chain("three-actions", [...ADD_THEN_PAID.root.steps, step("write", "mcp:fake/slow_write", { line: "{q}", seconds: 0 }, "wrote")], "sum");
  const runId = await learnedRun(server, "shapes", ["mcp:fake/add", "mcp:fake/paid", "mcp:fake/slow_write"], [flow], runOf("three-actions", { a: 2, b: 3, q: "ada" }));
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  const card = pending.args_preview ?? "";
  for (const action of [{ tool: "mcp:fake/add", args: { a: "{a}", b: "{b}" } }, { tool: "mcp:fake/paid", args: { query: "{q}" } }]) {
    assert.ok(card.includes(JSON.stringify(action)), `the card names ${action.tool} with its arguments' shape: ${card}`);
  }
  assert.ok(!card.includes("mcp:fake/slow_write"), `allowed, slow_write is not on the card: ${card}`);
  assert.equal(calls(fake).length, 0, "nothing sent while it waits");
});

test("one allow of the card runs every MCP action it named, each once, with no second ask", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "both", ["mcp:fake/add", "mcp:fake/paid"], [ADD_THEN_PAID], runOf("add-then-look", { a: 2, b: 3, q: "ada" }));
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.equal(await answer(runId, pending.id, { decision: "allow" }), 204);
  // A second ask would leave the run waiting: it completes on the one allow.
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.match(await answerOf(api, runId) ?? "", /5/);
  assert.deepEqual([calls(fake, "add").length, calls(fake, "paid").length], [1, 1], "each named action ran once");
});

test("only a root map with a known input list can name its item calls on the approval card", async () => {
  const body = step("add", "mcp:fake/add", { a: "{a}", b: 1 }, "sum");
  const flow = chain("totals", [{ node: "map", label: "each", itemsPath: "items", as: "sums", body }], "sums");
  const input = { items: [2, 3] };
  assert.deepEqual(await learnedMcpCalls(JSON.stringify(flow), input), [{ tool: body.tool, args: body.args }]);
  const rootMap = JSON.stringify({ ...flow, root: flow.root.steps[0] });
  assert.deepEqual(await learnedMcpCalls(rootMap), [{ tool: body.tool, args: body.args }]);
  const actions = await learnedMcpCalls(rootMap, input);
  assert.deepEqual(actions.map((action) => action.item_index), [0, 1]);
  assert.equal(new Set(actions.map((action) => action.key)).size, 2);
  const card = { mcp_calls: [{ tool: body.tool, args: body.args, item_index: 0 }] };
  assert.ok(learnedCardCovers(card, body.tool, { a: 2, b: 1 }, actions[0]));
  assert.ok(!learnedCardCovers(card, body.tool, { a: 3, b: 1 }, actions[1]));
  assert.deepEqual(await learnedMcpCalls(rootMap, { items: Array(1000).fill(1) }), [{ tool: body.tool, args: body.args }]);
});

const mapSums = (composed) => ({
  v: 2, name: "map-sums",
  schemas: { In: { type: "object", properties: { items: { type: "array", items: { type: "number" } } }, required: ["items"] }, Any: {} },
  input: { schemaId: "In" }, output: { schemaId: "Any", path: "sums" },
  root: {
    node: "map", label: "each", itemsPath: "items", as: "sums", maxConcurrency: 1,
    body: composed
      ? { node: "workflow", label: "pair", workflow: ADD_FLOW, input: { a: "{item}", b: 1 }, out: "Any", as: "sum" }
      : step("add", "mcp:fake/add", { a: "{item}", b: 1 }, "sum"),
  },
});

test("a root map shortened by the displayed preview after redaction asks per item", { timeout: 90_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  const flow = mapSums(false);
  flow.schemas.In.properties.note = { type: "string" };
  const value = "sample42";
  const input = { note: (value + " ").repeat(180), items: [2, 3] };
  const runId = await learnedRun(server, "map-preview", ["mcp:fake/add"], [flow], runOf(flow.name, input));
  const first = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.ok(first.args_preview.includes('"items"'));
  // The server's held values can change after the runner prepares the card.
  withEnv(t, { MAP_FIXTURE_SECRET: value });
  const card = (await api("GET", `/runs/${runId}`)).body.pending;
  assert.ok(card.args_preview.includes("[redacted]") && card.args_preview.endsWith("…"));
  assert.ok(!card.args_preview.includes('"items"'));
  assert.equal(await answer(runId, card.id, { decision: "allow" }), 204);
  const next = await pendingOf(api, runId, "mcp:fake/add", first);
  assert.equal(calls(fake).length, 0);
  assert.deepEqual(JSON.parse(next.args_preview), { a: 2, b: 1 });
});

test("a recorded root map approval covers indexed calls only while the complete card fits the preview", async () => {
  const flow = mapSums(false);
  flow.schemas.In.properties.note = { type: "string" };
  const record = { name: flow.name, workflow: JSON.stringify(flow) };
  const input = { note: "雪".repeat(400), items: [2, 3] };
  const actions = await learnedMcpCalls(record.workflow, input);
  const card = { workflow_digest: workflowDigest(record), ...learnedAskShown(actions.map(({ key, ...action }) => action)), name: flow.name, input };
  const approved = (visibleCard) => learnedStepApproved([record], card, `call/${actions[0].key}`, "mcp:fake/add", { a: 2, b: 1 }, visibleCard);
  input.note += "a".repeat(ARGS_PREVIEW_BYTES - Buffer.byteLength(JSON.stringify(card)));
  assert.equal(previewOf(JSON.stringify(card)), JSON.stringify(card));
  assert.equal(await approved(), false, "an earlier approval has no display confirmation");
  assert.equal(await approved(approvalCardDigest(LEARNED_WORKFLOW_TOOL, {})), false, "another card");
  assert.equal(await approved(approvalCardDigest(LEARNED_WORKFLOW_TOOL, card)), true);
  input.note += "a";
  assert.equal(await approved(approvalCardDigest(LEARNED_WORKFLOW_TOOL, card)), false);
  input.note += "a".repeat(32);
  assert.ok(!previewOf(JSON.stringify(card)).includes('"items"'));
  assert.equal(await approved(), false);
});

for (const [reason, input] of [
  ["cannot show its 30 indexed calls", { items: Array.from({ length: 30 }, (_, i) => i + 2) }],
  ["cannot show its items after a long note", { note: "雪".repeat(610), items: [2, 3] }],
]) {
  test(`a root map that ${reason} asks for each call directly`, { timeout: 150_000 }, async (t) => {
    const server = await serve(t);
    const { api } = server;
    const answer = await owner(server);
    const fake = await addFake(t, api);
    assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
    const flow = mapSums(false);
    flow.schemas.In.properties.note = { type: "string" };
    const runId = await learnedRun(server, "large-map", ["mcp:fake/add"], [flow], runOf(flow.name, input));
    const first = await pendingOf(api, runId, "mcp:fake/add");
    assert.deepEqual(JSON.parse(first.args_preview), { a: 2, b: 1 });
    assert.equal(calls(fake).length, 0);
    assert.equal(await answer(runId, first.id, { decision: "allow" }), 204);
    const second = await pendingOf(api, runId, "mcp:fake/add", first);
    assert.deepEqual(JSON.parse(second.args_preview), { a: 3, b: 1 });
    assert.equal(calls(fake, "add").length, 1, "only the approved item ran");
  });
}

for (const composed of [false, true]) {
  test(`a short root map lists both ${composed ? "composed" : "direct"} calls and runs them on one approval`, { timeout: 150_000 }, async (t) => {
    const server = await serve(t);
    const { api } = server;
    const answer = await owner(server);
    const fake = await addFake(t, api);
    const flow = mapSums(composed);
    const runId = await learnedRun(server, "small-map", ["mcp:fake/add"], [flow], runOf(flow.name, { items: [2, 3] }));
    const card = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
    const args = composed ? ADD_FLOW.root.args : flow.root.body.args;
    assert.deepEqual(JSON.parse(card.args_preview).mcp_calls, [0, 1].map((item_index) => ({ tool: "mcp:fake/add", args, item_index })));
    assert.equal(calls(fake).length, 0);
    assert.equal(await answer(runId, card.id, { decision: "allow" }), 204);
    await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
    assert.equal(calls(fake, "add").length, 2);
    assert.equal(await answerOf(api, runId), "The tool said: [3,4]");
  });
}

test("a composed MCP step inside a loop stays visible to the deny check without an approval key", async () => {
  const body = { node: "workflow", label: "pair", workflow: ADD_FLOW, input: { a: "{a}", b: "{b}" }, out: "Any", as: "sum" };
  const flow = chain("repeat", [
    { node: "loop", label: "again", maxIters: 2, until: { predicate: "field_equals", path: "sum", value: 5 }, body },
  ], "sum");
  assert.deepEqual(await learnedMcpCalls(JSON.stringify(flow), { a: 2, b: 3 }), [{ tool: ADD_FLOW.root.tool, args: ADD_FLOW.root.args }]);
});

test("one workflow approval runs a composed MCP step under its full invocation label in a child run", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: {} });
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  const wrap = (label, workflow) => chain(label, [
    { node: "workflow", label, workflow, input: { a: "{a}", b: "{b}" }, out: "Any", as: "sum" },
  ], "sum");
  const flow = wrap("total", wrap("pair", ADD_FLOW));
  const runId = await learnedRun(server, "composed", ["mcp:fake/add"], [flow], runOf(flow.name, { a: 2, b: 3 }));
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.match(pending.args_preview, /mcp:fake\/add/);
  assert.equal(await answer(runId, pending.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const { body } = await api("GET", `/runs/${runId}`);
  assert.equal(body.status, "completed", JSON.stringify(body.pending ?? body.error));
  assert.equal(body.result.final_answer, "The tool said: 5");
  assert.equal(calls(fake, "add").length, 1);
});

test("the runner accepts two distinct steps of the same tool on one workflow card in a child run", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: {} });
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  const flow = chain("two-sums", [
    step("first", "mcp:fake/add", { a: "{a}", b: 1 }, "firstSum"),
    step("second", "mcp:fake/add", { a: "{b}", b: 2 }, "secondSum"),
  ], "secondSum");
  const runId = await learnedRun(server, "sums", ["mcp:fake/add"], [flow], runOf(flow.name, { a: 2, b: 3 }));
  const pending = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.match(pending.args_preview, /workflow_digest/);
  assert.equal(await answer(runId, pending.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.match(await answerOf(api, runId) ?? "", /5/);
  assert.equal(calls(fake, "add").length, 2);
});

test("each check of a polled MCP node is a call of its own: the server is asked again at every check, never answered the first check's record", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/paid": { permission: "allow" } })).status, 200);
  const polled = { ...step("look", "mcp:fake/paid", { query: "{q}" }, "found"), out: "Paid", deadline_s: 1, poll: { until: { predicate: "field_equals", path: "text", value: "never" }, interval_s: 0.2, deadline_s: 2 } };
  const base = chain("poll-look", [polled], "found");
  const flow = { ...base, schemas: { ...base.schemas, Paid: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } };
  const runId = await learnedRun(server, "poller", ["mcp:fake/paid"], [flow], runOf("poll-look", { a: 0, b: 0, q: "ada" }));
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.match(`${learnedResult(rows)?.text ?? ""} ${learnedResult(rows)?.tool_result_preview ?? ""}`, /poll/i, "the poll ran out, never met");
  assert.ok(calls(fake, "paid").length >= 2, `every check reached the server: ${calls(fake, "paid").length}`);
});

test("an MCP action the approved card did not name asks on its own: the run parks on it as a call nested in the workflow's, and its allow runs it once while the actions already run are never sent again", { timeout: 200_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "allow" } })).status, 200);
  const flow = chain("add-then-write", [step("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), step("write", "mcp:fake/slow_write", { line: "x", seconds: 0 }, "wrote")], "sum");
  const runId = await learnedRun(server, "off-card", ["mcp:fake/add", "mcp:fake/slow_write"], [flow], runOf("add-then-write", { a: 2, b: 3 }));
  const card = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.ok(!(card.args_preview ?? "").includes("mcp:fake/slow_write"), card.args_preview);
  // slow_write is set to ask after the card was shown: the allow never covers it.
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "ask" } })).status, 200);
  assert.equal(await answer(runId, card.id, { decision: "allow" }), 204);
  const nested = await pendingOf(api, runId, "mcp:fake/slow_write", card);
  assert.match(nested.args_preview ?? "", /"line":"x"/, `the nested card shows the call's own arguments: ${JSON.stringify(nested)}`);
  assert.deepEqual([calls(fake, "add").length, calls(fake, "slow_write").length], [1, 0], "the named action ran; the unnamed one waits unsent");
  assert.equal(await answer(runId, nested.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.deepEqual([calls(fake, "add").length, calls(fake, "slow_write").length], [1, 1], "each sent once: the earlier one answered from its record");
});

// A run's tool quota with `ask` puts each call of its tools to a person, with its reason on the card. The workflow's
// card names an action set to ask but never shows the quota's reason, so its allow does not answer the quota's ask.
test("an MCP action a run's tool quota asks about asks on its own card, in the quota's words, even when the approved workflow card named it; its allow runs it once", { timeout: 200_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const quota = { tools: ["mcp:fake/paid"], ask: true, reason: "a person reads every lookup first" };
  const runId = await learnedRun(server, "quota-asks", ["mcp:fake/add", "mcp:fake/paid"], [ADD_THEN_PAID], runOf("add-then-look", { a: 2, b: 3, q: "ada" }), { tool_quotas: [quota] });
  const card = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.ok((card.args_preview ?? "").includes("mcp:fake/paid"), `the workflow's card names the action: ${card.args_preview}`);
  assert.ok(!(card.asks_because ?? "").includes(quota.reason), `the workflow's card never says the quota's reason: ${JSON.stringify(card)}`);
  assert.equal(await answer(runId, card.id, { decision: "allow" }), 204);
  const own = await pendingOf(api, runId, "mcp:fake/paid", card);
  assert.equal(own.asks_because, quota.reason, `the action's own card says the quota's reason: ${JSON.stringify(own)}`);
  assert.deepEqual([calls(fake, "add").length, calls(fake, "paid").length], [1, 0], "the quota's action waits unsent");
  assert.equal(await answer(runId, own.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.deepEqual([calls(fake, "add").length, calls(fake, "paid").length], [1, 1], "each sent once");
});

test("a deny of any of its MCP actions refuses the workflow before any node runs, an allowed node before it included", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/add": { permission: "allow" }, "mcp:fake/delete_thing": { permission: "deny" } })).status, 200);
  const flow = chain("add-then-delete", [step("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), step("delete", "mcp:fake/delete_thing", { id: "x" }, "gone")], "sum");
  const runId = await learnedRun(server, "deny-later", ["mcp:fake/add", "mcp:fake/delete_thing"], [flow], runOf("add-then-delete", { a: 2, b: 3 }));
  const { rows } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed", "refused, never put to a person");
  assert.match(`${learnedResult(rows)?.text ?? ""} ${learnedResult(rows)?.tool_result_preview ?? ""}`, /add-then-delete was not run: .*mcp:fake\/delete_thing.*deny/s);
  assert.equal(calls(fake).length, 0, "nothing sent, the allowed add included");
});

test("each MCP node is booked on the run's one ledger and held to its cap: the first runs and is charged, the next the cap has no room for is refused unsent and the run waits on a raise", { timeout: 150_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  const fake = await addFake(t, api, { add: 0.05, paid: 0.05 });
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/*": { permission: "allow" } })).status, 200);
  const runId = await learnedRun(server, "capped", ["mcp:fake/add", "mcp:fake/paid"], [ADD_THEN_PAID], runOf("add-then-look", { a: 2, b: 3, q: "ada" }), { max_cost_usd: 0.08 });
  await follow(api, runId, ["input_required"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([view.pending?.kind, view.pending?.cap_usd, view.pending?.needs_usd], ["budget", 0.08, 0.05], JSON.stringify(view.pending));
  assert.deepEqual([calls(fake, "add").length, calls(fake, "paid").length], [1, 0], "the second is refused unsent");
  assert.equal(view.cost?.usd, 0.05, "the first node's price is the run's cost");
});

// A learned_workflow call runs again from its start after a park or a crash (it nests calls). Its model node's answer
// is the first run's (NestedCalls.memo), taken from the record: the rerun never asks the node's model again, so the
// node is asked and booked on the run's ledger once. The node's model is a priced faux (faux-learned-node.mjs).
const FAUX_NODE = new URL("./fixtures/faux-learned-node.mjs", import.meta.url).pathname;
const CRASHABLE = { leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };
const titleStep = { node: "extract", label: "title", instructions: "Name the note.", out: "Title", as: "title" };
/** A learned workflow of a model node (the note's title), then `steps`: its output the title. */
const titled = (name, steps) => ({ ...chain(name, [titleStep, ...steps], "title"), schemas: { ...chain(name, []).schemas, Title: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } } });

/** The server on the priced faux, each request of a learned workflow's model node noted (`asked`: how many so far). */
async function nodeServe(t, options = {}) {
  const file = join(await scratch(t), "node-requests.jsonl");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), [NODE_REQUESTS_ENV]: file });
  const server = await serveOf(t, { faux: FAUX_NODE, accounts: true, openSetup: true, ...options });
  return { server, asked: () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0) };
}

/** The run's ledger rows of the learned_workflow call's model requests: each runner.request booked under its label, and
 *  the runner.turn that settled it, across every session of the run. */
async function nodeBookings(server, runId) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await server.store.runs.get(runId);
  const harness = await Harness.open(server.store.journal({ runId, runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, server.store);
    const requests = [];
    const turns = [];
    for (const key of await sessions.keys()) {
      const records = await sessions.read(key);
      for (const record of records) {
        if (record.kind !== "runner.request" || record.data?.host !== LEARNED_WORKFLOW_TOOL) continue;
        requests.push(record.data);
        turns.push(...records.filter((other) => other.kind === "runner.turn" && other.data?.turn === record.data.turn).map((other) => other.data));
      }
    }
    return { requests, turns };
  } finally {
    await harness.close(ctx);
  }
}

test("a model node that ran before an action off the card parked the run is asked and booked once: the call's rerun after the allow takes its first answer", { timeout: 200_000 }, async (t) => {
  const { server, asked } = await nodeServe(t);
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "allow" } })).status, 200);
  const flow = titled("title-add-write", [step("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum"), step("write", "mcp:fake/slow_write", { line: "x", seconds: 0 }, "wrote")]);
  const runId = await learnedRun(server, "node-once", ["mcp:fake/add", "mcp:fake/slow_write"], [flow], runOf("title-add-write", { a: 2, b: 3 }));
  const card = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.equal(asked(), 0, "no node runs before the card is answered");
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: "ask" } })).status, 200);
  assert.equal(await answer(runId, card.id, { decision: "allow" }), 204);
  const nested = await pendingOf(api, runId, "mcp:fake/slow_write", card);
  const first = asked();
  assert.ok(first > 0, "the model node ran before the off-card action parked the run");
  assert.equal(await answer(runId, nested.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.equal(asked(), first, "the rerun never asked the node's model again");
  const after = await nodeBookings(server, runId);
  assert.equal(after.requests.length, first, `the node's requests are booked once: ${JSON.stringify(after.requests)}`);
  assert.equal(after.turns.length, first, `and settled once: ${JSON.stringify(after.turns)}`);
  assert.deepEqual([calls(fake, "add").length, calls(fake, "slow_write").length], [1, 1], "each MCP action sent once");
});

test("a model node that ran before a crash cut the call is asked and booked once: the call's rerun on the next runner takes its first answer", { timeout: 240_000 }, async (t) => {
  const { server, asked } = await nodeServe(t, { runnerTiming: CRASHABLE });
  const { api, data } = server;
  const fake = await addFake(t, api);
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/*": { permission: "allow" } })).status, 200);
  const flow = titled("title-then-wait", [step("write", "mcp:fake/slow_write", { line: "x", seconds: 30 }, "wrote")]);
  const runId = await learnedRun(server, "node-crash", ["mcp:fake/slow_write"], [flow], runOf("title-then-wait", { a: 2, b: 3 }));
  for (let i = 0; calls(fake, "slow_write").length === 0; i++) {
    assert.ok(i < 900, "the workflow reaches its MCP node, after its model node");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const first = asked();
  assert.ok(first > 0, "the model node ran before the crash");
  const held = runRecordOf(data, runId);
  await server.crashRunner();
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.ok(runRecordOf(data, runId).epoch > held.epoch, "another runner took the run up");
  const { rows } = await follow(api, runId, ["completed", "failed"]);
  assert.ok(rows.filter((row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL).length >= 1, "the call answered on the next runner");
  assert.equal(asked(), first, "the rerun never asked the node's model again");
  const booked = await nodeBookings(server, runId);
  assert.equal(booked.requests.length, first, `the node's requests are booked once: ${JSON.stringify(booked.requests)}`);
  assert.equal(calls(fake, "slow_write").length, 1, "the cut MCP call is never sent again");
});

// A CLI's learned_workflow call a crash cut mid-call, its first model node already booked, issued again on the next
// runner (faux-harness.mjs `again`: through the bridge, asked as `replayed`) and denied there: the deny says the attempt
// may have run (RAN_UNKNOWN), so it is no proof that nothing ran. Its call is the workflow's, never `refused` at $0, and
// the run stays charged to the workflow: never the agent's path, whose by-hand line would take the workflow's spend.
// The CLI's model and the workflow's model nodes go to a faux gateway on loopback, priced, through the session's proxy;
// the second node's request is held there, unanswered, until the crash cuts it.
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
test("a CLI's learned_workflow call a crash cut after its model node booked, denied when it is issued again on the next runner, is the workflow's failed call, never refused at $0, and the run is never the agent's path", { timeout: 240_000 }, async (t) => {
  const HELD = "Hold this node.";
  const submits = ({ body }) => {
    const offers = (body?.tools ?? []).some((tool) => tool?.name === "submit");
    const answered = (body?.input ?? []).some((item) => item?.type === "function_call_output");
    return offers && !answered ? { name: "submit", input: { value: { title: "a note" } } } : undefined;
  };
  const heldNode = (request) => JSON.stringify(request.body ?? "").includes(HELD);
  const gw = await startFauxGateway({ call: submits, hang: heldNode });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  const server = await serveOf(t, { faux: undefined, harnessTable: fauxTable(FAUX_HARNESS), accounts: true, openSetup: true, runnerTiming: CRASHABLE });
  const { api, data } = server;
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const flow = titled("title-then-hold", [{ node: "extract", label: "held", instructions: HELD, out: "Title", as: "held" }]);
  // The faux harness takes its script from the agent's instructions.
  const ask = `${runOf("title-then-hold", { a: 2, b: 3 })}, again after a crash.`;
  const runId = await learnedRun(server, "cli-replay-deny", [], [flow], ask, {}, { harness: "codex", instructions: ask });
  for (let i = 0; !gw.requests.some(heldNode); i++) {
    // A run that ends before its held node says why, in its rows.
    const run = (await api("GET", `/runs/${runId}`)).body;
    if (i >= 900 || ["completed", "failed", "cancelled"].includes(run.status)) {
      const { rows } = await follow(api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 5_000 }).catch(() => ({ rows: [] }));
      assert.fail(`the workflow never reached its held node (run ${run.status}): ${JSON.stringify(rows.filter((row) => row.tool_name === LEARNED_WORKFLOW_TOOL))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const held = runRecordOf(data, runId);
  await server.crashRunner();
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "deny" } })).status, 200);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.ok(runRecordOf(data, runId).epoch > held.epoch, "another runner took the run up");
  const view = (await api("GET", `/runs/${runId}`)).body;
  const booked = (await nodeBookings(server, runId)).turns.reduce((sum, turn) => sum + (turn.usd ?? 0), 0);
  assert.ok(booked > 0, "the first model node's request is booked under the call");
  assert.equal(view.workflow_calls?.length, 1, JSON.stringify(view.workflow_calls));
  const [called] = view.workflow_calls;
  assert.deepEqual({ workflow: called.workflow, caller: called.caller, outcome: called.outcome }, { workflow: "title-then-hold", caller: "agent", outcome: "failed" }, "the workflow's call, failed: never refused");
  assert.ok(called.usd === null || Math.abs(called.usd - booked) < 1e-9, `its $ is what its call booked, or unknown, never 0: ${called.usd} vs ${booked}`);
  assert.deepEqual([view.path, view.workflow?.name], ["handed_back", "title-then-hold"], "charged to the workflow, never the agent's path");
});

// A CLI's learned_workflow call the gate refused, its refusal kept, and a crash before the CLI wrote anything of it
// (faux-harness.mjs `dies`): the recovered turn issues it again and the gate denies it again. Its only earlier attempt
// was refused and ran nothing, so it is still the workflow's refused call at $0, and a run whose every call is so is
// the agent's path.
test("a CLI's learned_workflow call the gate refused, a crash cutting it before the CLI kept its answer, denied again when it is issued again on the next runner, stays refused at $0, and the run is the agent's path", { timeout: 240_000 }, async (t) => {
  const gw = await startFauxGateway({});
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  const server = await serveOf(t, { faux: undefined, harnessTable: fauxTable(FAUX_HARNESS), accounts: true, openSetup: true, runnerTiming: CRASHABLE });
  const { api, data } = server;
  assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "deny" } })).status, 200);
  const flow = titled("title-only", [{ node: "extract", label: "title", instructions: "Title it.", out: "Title", as: "title" }]);
  // The faux harness takes its script from the agent's instructions.
  const ask = `${runOf("title-only", { a: 2, b: 3 })}, the process dying once its gate answers.`;
  const runId = await learnedRun(server, "cli-refused-crash", [], [flow], ask, {}, { harness: "codex", instructions: ask });
  // The refusal is kept once its call's result row carries the record's nodes (none): the run's workflow_calls are its
  // metrics, written only at its end.
  const refusedRow = (row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL && Array.isArray(row.learned_nodes);
  await follow(api, runId, ["working"], { deadlineMs: 120_000, done: (rows) => rows.some(refusedRow) });
  const held = runRecordOf(data, runId);
  await server.crashRunner();
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.ok(runRecordOf(data, runId).epoch > held.epoch, "another runner took the run up");
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.workflow_calls?.length, 1, JSON.stringify(view.workflow_calls));
  const [called] = view.workflow_calls;
  assert.deepEqual({ workflow: called.workflow, caller: called.caller, outcome: called.outcome, usd: called.usd }, { workflow: "title-only", caller: "agent", outcome: "refused", usd: 0 }, "refused at $0: no attempt of it ran");
  assert.equal(view.path, "agent", "every call refused: the agent's path");
});

// The same call refused, its refusal kept, a crash before the CLI wrote anything of it; the setting changes and the call
// issued again on the next runner is allowed: its first model node books, and a crash cuts it before it keeps a record
// (the second node held at the gateway). Issued again once more and denied, its newest record is still the first
// refusal, yet an attempt after it ran and spent: the workflow's failed call at what it booked, never refused at $0.
test("a CLI's learned_workflow call refused, then allowed after a crash and cut by another after its model node booked, denied on the next runner, is the workflow's failed call at what it booked, never refused at $0", { timeout: 300_000 }, async (t) => {
  const HELD = "Hold this node.";
  const submits = ({ body }) => {
    const offers = (body?.tools ?? []).some((tool) => tool?.name === "submit");
    const answered = (body?.input ?? []).some((item) => item?.type === "function_call_output");
    return offers && !answered ? { name: "submit", input: { value: { title: "a note" } } } : undefined;
  };
  const heldNode = (request) => JSON.stringify(request.body ?? "").includes(HELD);
  const gw = await startFauxGateway({ call: submits, hang: heldNode });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  const server = await serveOf(t, { faux: undefined, harnessTable: fauxTable(FAUX_HARNESS), accounts: true, openSetup: true, runnerTiming: CRASHABLE });
  const { api, data } = server;
  const permission = async (to) => assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: to } })).status, 200);
  await permission("deny");
  const flow = titled("title-then-hold", [{ node: "extract", label: "held", instructions: HELD, out: "Title", as: "held" }]);
  // The faux harness takes its script from the agent's instructions.
  const ask = `${runOf("title-then-hold", { a: 2, b: 3 })}, the process dying once its gate answers, and again after a crash.`;
  const runId = await learnedRun(server, "cli-refused-allowed", [], [flow], ask, {}, { harness: "codex", instructions: ask });
  const refusedRow = (row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL && Array.isArray(row.learned_nodes);
  await follow(api, runId, ["working"], { deadlineMs: 120_000, done: (rows) => rows.some(refusedRow) });
  const refused = runRecordOf(data, runId);
  await server.crashRunner();
  await permission("allow");
  for (let i = 0; !gw.requests.some(heldNode); i++) {
    const run = (await api("GET", `/runs/${runId}`)).body;
    if (i >= 1200 || ["completed", "failed", "cancelled"].includes(run.status)) assert.fail(`the allowed attempt never reached its held node (run ${run.status})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const held = runRecordOf(data, runId);
  assert.ok(held.epoch > refused.epoch, "the allowed attempt ran on another runner");
  await server.crashRunner();
  await permission("deny");
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.ok(runRecordOf(data, runId).epoch > held.epoch, "a third runner took the run up");
  const view = (await api("GET", `/runs/${runId}`)).body;
  const { turns } = await nodeBookings(server, runId);
  const booked = turns.reduce((sum, turn) => sum + (turn.usd ?? 0), 0);
  assert.ok(booked > 0, "the allowed attempt's first model node is booked under the call");
  assert.equal(view.workflow_calls?.length, 1, JSON.stringify(view.workflow_calls));
  const [called] = view.workflow_calls;
  assert.deepEqual({ workflow: called.workflow, caller: called.caller, outcome: called.outcome }, { workflow: "title-then-hold", caller: "agent", outcome: "failed" }, "the workflow's call, failed: never refused");
  // Its $ is what its call booked; unknown (null) only when the held node's request, cut by the crash, is booked with no
  // figure (`cut`, usd null: no one knows what it cost), as callCostOf reads such a request. Never 0.
  const cutUnpriced = turns.some((turn) => turn.cut === true && turn.usd === null);
  assert.ok(typeof called.usd === "number" ? Math.abs(called.usd - booked) < 1e-9 : called.usd === null && cutUnpriced, `its $ is what its call booked, never 0: ${called.usd} vs ${booked}, turns ${JSON.stringify(turns)}`);
  assert.deepEqual([view.path, view.workflow?.name], ["handed_back", "title-then-hold"], "charged to the workflow, never the agent's path");
});

// The same CLI call let go at its gate on both attempts: a crash cuts the first after its model node booked, and before
// the call is issued again the owner sets a tool one of its call nodes runs to deny. The rerun refuses it before any
// node runs (learned-workflow.ts runLearned) and keeps that refusal as its record; its call id still booked the first
// attempt's node: the workflow's failed call at what it booked, never refused at $0.
test("a CLI's learned_workflow call a crash cut after its model node booked, refused by its own rerun when a call node's tool is set to deny, is the workflow's failed call at what it booked, never refused at $0", { timeout: 300_000 }, async (t) => {
  const HELD = "Hold this node.";
  const submits = ({ body }) => {
    const offers = (body?.tools ?? []).some((tool) => tool?.name === "submit");
    const answered = (body?.input ?? []).some((item) => item?.type === "function_call_output");
    return offers && !answered ? { name: "submit", input: { value: { title: "a note" } } } : undefined;
  };
  const heldNode = (request) => JSON.stringify(request.body ?? "").includes(HELD);
  const gw = await startFauxGateway({ call: submits, hang: heldNode });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  const server = await serveOf(t, { faux: undefined, harnessTable: fauxTable(FAUX_HARNESS), accounts: true, openSetup: true, runnerTiming: CRASHABLE });
  const { api, data } = server;
  const settings = async (to) => assert.equal((await api("PUT", "/settings/tools", to)).status, 200);
  await settings({ [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, web_fetch: { permission: "allow" } });
  const flow = titled("title-hold-fetch", [{ node: "extract", label: "held", instructions: HELD, out: "Title", as: "held" }, { node: "call", label: "fetch", via: "tool", tool: "web_fetch", args: { url: "http://refused.test/" }, out: "Any", as: "page", deadline_s: 60 }]);
  // The faux harness takes its script from the agent's instructions.
  const ask = `${runOf("title-hold-fetch", { a: 2, b: 3 })}, again after a crash.`;
  const runId = await learnedRun(server, "cli-rerun-refused", ["web_fetch"], [flow], ask, {}, { harness: "codex", instructions: ask });
  for (let i = 0; !gw.requests.some(heldNode); i++) {
    const run = (await api("GET", `/runs/${runId}`)).body;
    if (i >= 1200 || ["completed", "failed", "cancelled"].includes(run.status)) {
      const { rows } = await follow(api, runId, ["completed", "failed", "cancelled"], { deadlineMs: 5_000 }).catch(() => ({ rows: [] }));
      assert.fail(`the workflow never reached its held node (run ${run.status}): ${JSON.stringify(rows.filter((row) => row.tool_name === LEARNED_WORKFLOW_TOOL))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const held = runRecordOf(data, runId);
  await server.crashRunner();
  await settings({ web_fetch: { permission: "deny" } });
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.ok(runRecordOf(data, runId).epoch > held.epoch, "another runner took the run up");
  const result = rows.findLast((row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL);
  assert.match(String(result?.summary ?? JSON.stringify(result)), /was not run/, `its rerun refused it before any node ran: ${JSON.stringify(result)}`);
  const view = (await api("GET", `/runs/${runId}`)).body;
  const { turns } = await nodeBookings(server, runId);
  const booked = turns.reduce((sum, turn) => sum + (turn.usd ?? 0), 0);
  assert.ok(booked > 0, "the first attempt's model node is booked under the call");
  assert.equal(view.workflow_calls?.length, 1, JSON.stringify(view.workflow_calls));
  const [called] = view.workflow_calls;
  assert.deepEqual({ workflow: called.workflow, caller: called.caller, outcome: called.outcome }, { workflow: "title-hold-fetch", caller: "agent", outcome: "failed" }, "the workflow's call, failed: never refused");
  // Unknown (null) only while the held node's request, cut by the crash, is booked with no figure. Never 0.
  const cutUnpriced = turns.some((turn) => turn.cut === true && turn.usd === null);
  assert.ok(typeof called.usd === "number" ? Math.abs(called.usd - booked) < 1e-9 : called.usd === null && cutUnpriced, `its $ is what its call booked, never 0: ${called.usd} vs ${booked}, turns ${JSON.stringify(turns)}`);
  assert.deepEqual([view.path, view.workflow?.name], ["handed_back", "title-hold-fetch"], "charged to the workflow, never the agent's path");
});

test("an approved card covers its own call only: an action an earlier call's card named, asked in a later call of the same workflow whose card did not name it, parks on a card of its own", { timeout: 240_000 }, async (t) => {
  // One run, three calls in turn (faux-calls.mjs): the workflow, the harness's own call of `paid`, the workflow again.
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_CALLS, accounts: true, openSetup: true });
  const { api } = server;
  const answer = await owner(server);
  const fake = await addFake(t, api);
  const settings = async (write, add) => assert.equal((await api("PUT", "/settings/tools", { [LEARNED_WORKFLOW_TOOL]: { permission: "allow" }, "mcp:fake/slow_write": { permission: write }, "mcp:fake/add": { permission: add } })).status, 200);
  await settings("allow", "ask");
  const flow = chain("write-then-add", [step("write", "mcp:fake/slow_write", { line: "x", seconds: 0 }, "wrote"), step("add", "mcp:fake/add", { a: "{a}", b: "{b}" }, "sum")], "sum");
  const learned = [LEARNED_WORKFLOW_TOOL, { name: "write-then-add", input: { a: 2, b: 3 } }];
  const runId = await learnedRun(server, "earlier-card", ["mcp:fake/add", "mcp:fake/slow_write", "mcp:fake/paid"], [flow], `Calls ${JSON.stringify([learned, ["mcp__fake__paid", { query: "x" }], learned])}`);
  const first = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL);
  assert.ok(first.args_preview.includes('"tool":"mcp:fake/add"') && !first.args_preview.includes("slow_write"), first.args_preview);
  assert.equal(await answer(runId, first.id, { decision: "allow" }), 204);
  const own = await pendingOf(api, runId, "mcp:fake/paid", first);
  assert.deepEqual([calls(fake, "slow_write").length, calls(fake, "add").length], [1, 1], "the first call ran whole on its card");
  // The second call's card is shown with add allowed and slow_write set to ask; add is set to ask again while it waits.
  await settings("ask", "allow");
  assert.equal(await answer(runId, own.id, { decision: "allow" }), 204);
  const second = await pendingOf(api, runId, LEARNED_WORKFLOW_TOOL, own);
  assert.ok(second.args_preview.includes('"tool":"mcp:fake/slow_write"') && !second.args_preview.includes("mcp:fake/add"), second.args_preview);
  await settings("ask", "ask");
  assert.equal(await answer(runId, second.id, { decision: "allow" }), 204);
  const nested = await pendingOf(api, runId, "mcp:fake/add", second);
  assert.ok(nested.call_id.startsWith(`${second.call_id}/`), `asked as a call nested in the second: ${JSON.stringify(nested)}`);
  assert.deepEqual([calls(fake, "slow_write").length, calls(fake, "add").length], [2, 1], "the earlier card passed nothing of the later call");
  assert.equal(await answer(runId, nested.id, { decision: "allow" }), 204);
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(calls(fake, "add").length, 2, "its own allow runs it once");
});
