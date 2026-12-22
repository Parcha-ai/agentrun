// MCP tools in a workflow's own nodes: a call node calls one with its arguments and gives its answer to the next step, and
// an agent node is offered the ones it names and no other. Each runs only when the agent's settings allow it: no one
// approves a call of a workflow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { flowAgent, follow, serve } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const FAUX = new URL("./fixtures/faux-workflow-app.mjs", import.meta.url).pathname;
const ADD = "mcp:fake/add";
const WRITE = "mcp:fake/save_note";
const allow = (...tools) => ({ tool_settings: Object.fromEntries(tools.map((tool) => [tool, { permission: "allow" }])) });
const text = { type: "string" };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });

/** A workflow of one step, its value the run's output. */
const oneStep = (step, out, schemas = {}) => ({
  v: 2, name: "steps",
  schemas: { In: object({ note: text }), Out: out, ...schemas },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "said" },
  root: { node: "chain", steps: [{ ...step, out: "Out", as: "said" }] },
});
const callStep = (tool, args, extra = {}) => ({ node: "call", label: "save", via: "tool", tool, args, deadline_s: 30, ...extra });
const agentStep = (tools, instructions) => ({ node: "agent", label: "look", instructions, tools });
const SAVED = object({ successful: { type: "boolean" }, data: object({ line: text }) });

/** A server with the fake app `fake` connected: `add` reads, `save_note` writes and answers as an app does, in JSON. */
async function connected(t, options = {}, fakeOptions = {}) {
  const fake = await startFakeMcp(fakeOptions);
  t.after(() => fake.close());
  fake.tools.save_note = { description: "Save a note.", input: object({ line: text }), run: ({ line }) => ({ content: [{ type: "text", text: JSON.stringify({ successful: true, data: { line } }) }] }) };
  const server = await serve(t, { faux: FAUX, ...options });
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" } })).status, 200);
  return { ...server, fake, calls: (tool) => fake.log.filter((one) => one.method === "tools/call" && one.tool === tool).length };
}
const saved = async (api, id, workflow, extra) => {
  const made = await api("POST", "/agents", flowAgent(id, workflow, extra));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body;
};
const ran = async (api, id, note = "buy milk") => {
  const run = await api("POST", `/agents/${id}/runs`, { input: { note } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
  return (await api("GET", `/runs/${run.body.run_id}`)).body;
};

for (const childRuns of [false, true]) {
  const where = childRuns ? "a run in a process of its own" : "a run in the runner's process";
  test(`a call node calls an allowed MCP tool once, and the next step reads its answer: ${where}`, { timeout: 120_000 }, async (t) => {
    const { api, calls } = await connected(t, childRuns ? { childRuns: {} } : {});
    await saved(api, "notes", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), allow(WRITE));
    const view = await ran(api, "notes");
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.deepEqual(view.result.output, { successful: true, data: { line: "buy milk" } });
    assert.equal(calls("save_note"), 1);
  });

  test(`an agent node is offered only the MCP tool it names, and uses it: ${where}`, { timeout: 120_000 }, async (t) => {
    const { api, calls } = await connected(t, childRuns ? { childRuns: {} } : {});
    const workflow = oneStep(agentStep([ADD], "Use mcp__fake__add with {\"a\":2,\"b\":3}."), object({ answer: text }));
    // A second node names another tool: the first is not offered it.
    workflow.root.steps.push({ ...callStep(WRITE, { line: "{said.answer}" }), out: "Saved", as: "kept" });
    workflow.schemas.Saved = SAVED;
    await saved(api, "looks", workflow, allow(ADD, WRITE));
    const view = await ran(api, "looks");
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.deepEqual(view.result.output, { answer: "mcp__fake__add | 5" });
    assert.equal(calls("add"), 1);
  });
}

test("a workflow whose MCP tool asks for approval is saved, and its run is refused naming the tool", { timeout: 60_000 }, async (t) => {
  const { api, calls } = await connected(t);
  for (const [id, workflow] of [["asks", oneStep(callStep(WRITE, { line: "{note}" }), SAVED)], ["asks-agent", oneStep(agentStep([WRITE], "Look."), object({ answer: text }))]]) {
    await saved(api, id, workflow);
    const run = await api("POST", `/agents/${id}/runs`, { input: { note: "buy milk" } });
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error.code, "agent_not_runnable");
    assert.match(JSON.stringify(run.body.error), /mcp:fake\/save_note/);
  }
  assert.equal(calls("save_note"), 0);
});

test("the workflow check reads the agent's own settings: a tool they allow, or an agent that never asks, is no warning", { timeout: 60_000 }, async (t) => {
  const { api } = await connected(t);
  const workflow = oneStep(callStep(WRITE, { line: "{note}" }), SAVED);
  const warned = async (extra) => {
    const { status, body } = await api("POST", "/workflows/validate", { workflow, ...extra });
    assert.deepEqual([status, body.ok], [200, true], JSON.stringify(body));
    return body.warnings.some((words) => /mcp:fake\/save_note, which is set to ask/.test(words));
  };
  assert.deepEqual([await warned({}), await warned(allow(WRITE)), await warned({ approvals: "never" })], [true, false, false]);
  for (const wrong of [{ tool_settings: { [WRITE]: { permission: "maybe" } } }, { approvals: "sometimes" }]) assert.equal((await api("POST", "/workflows/validate", { workflow, ...wrong })).status, 422);
});

test("a denied MCP tool is never called", { timeout: 60_000 }, async (t) => {
  const { api, calls } = await connected(t);
  await saved(api, "denied", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), { tool_settings: { [WRITE]: { permission: "deny" } } });
  const run = await api("POST", "/agents/denied/runs", { input: { note: "buy milk" } });
  assert.equal(run.status, 409, JSON.stringify(run.body));
  assert.equal(calls("save_note"), 0);
});

test("a tool its server does not list, and a whole server, are refused at the save", { timeout: 60_000 }, async (t) => {
  const { api } = await connected(t);
  for (const [tool, words] of [["mcp:fake/no_such_tool", /no_such_tool/], ["mcp:fake/*", /never a whole server/], ["mcp:nowhere/add", /nowhere/]]) {
    const made = await api("POST", "/agents", flowAgent("refused", oneStep(callStep(tool, {}), SAVED), allow(tool)));
    assert.equal(made.status, 422, `${tool}: ${JSON.stringify(made.body)}`);
    assert.match(JSON.stringify(made.body), words);
  }
});

test("an app's own refusal fails the step in the app's words", { timeout: 60_000 }, async (t) => {
  const { api, calls } = await connected(t, {}, { gate: (_url, message) => (message?.method === "tools/call" ? { toolError: "The channel was not found." } : undefined) });
  await saved(api, "wrong", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), allow(WRITE));
  const view = await ran(api, "wrong");
  assert.equal(view.status, "failed");
  assert.match(view.error.message, /The channel was not found/);
  assert.equal(calls("save_note"), 1);
});

test("an answer that is not what the step declares fails the run, naming the step", { timeout: 60_000 }, async (t) => {
  const { api, fake } = await connected(t);
  fake.tools.save_note.run = () => ({ content: [{ type: "text", text: "Saved!" }] });
  await saved(api, "shape", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), allow(WRITE));
  const view = await ran(api, "shape");
  assert.equal(view.status, "failed");
  assert.match(view.error.message, /save/);
});

test("an answer longer than a model reads reaches the next step whole", { timeout: 60_000 }, async (t) => {
  const { api } = await connected(t);
  await saved(api, "long", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), allow(WRITE));
  const long = "Buy milk and eggs, then call the plumber. ".repeat(2_200);
  const view = await ran(api, "long", long);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(view.result.output.data.line.length, long.length);
});

test("a write no answer came back for is not sent again, and the run says so", { timeout: 60_000 }, async (t) => {
  let dropped = 0;
  const { api, fake, calls } = await connected(t);
  fake.tools.save_note.run = () => { dropped += 1; setImmediate(() => fake.drop()); return new Promise(() => {}); };
  await saved(api, "lost", oneStep(callStep(WRITE, { line: "{note}" }, { retry: { attempts: 3, on: ["timeout", "http_5xx"] } }), SAVED), allow(WRITE));
  const view = await ran(api, "lost");
  assert.equal(view.status, "failed");
  assert.match(view.error.message, /step "save" sent mcp:fake\/save_note and no answer came back.*not sent again/);
  assert.equal(calls("save_note"), 1);
  assert.equal(dropped, 1);
});

test("a read no answer came back for is a failure a retry asks again", { timeout: 60_000 }, async (t) => {
  let sent = 0;
  const { api, fake, calls } = await connected(t);
  const add = fake.tools.add.run;
  fake.tools.add.run = (args) => { sent += 1; if (sent > 1) return add(args); setImmediate(() => fake.drop()); return new Promise(() => {}); };
  await saved(api, "again", oneStep(callStep(ADD, { a: 2, b: 3 }), { type: "number" }), allow(ADD));
  const view = await ran(api, "again");
  assert.doesNotMatch(JSON.stringify(view.error ?? null), /not sent again/);
  assert.ok(calls("add") >= 1);
});
