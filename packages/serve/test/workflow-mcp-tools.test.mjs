// MCP tools in a workflow's own nodes: a call node calls one with its arguments and gives its answer to the next step, and
// an agent node is offered the ones it names and no other. Each runs only when the agent's settings allow it: no one
// approves a call of a workflow.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { flowAgent, follow, serve, withEnv } from "./support.mjs";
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
const ran = async (api, id, note = "buy milk", start = {}) => {
  const run = await api("POST", `/agents/${id}/runs`, { input: { note }, ...start });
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

/** A lost answer: the call reaches the app, and its connection drops before anything comes back. */
const losing = (fake) => () => (setImmediate(() => fake.drop()), new Promise(() => {}));
const FILED = { file: { folder: "notes", show: [] } };

for (const childRuns of [false, true]) {
  const where = childRuns ? "a run in a process of its own" : "a run in the runner's process";
  const options = childRuns ? { childRuns: {} } : {};
  // A tool whose answers its setting files (`file`) loses one the same way: nothing was answered, so nothing was filed.
  for (const [what, setting] of [["a write", {}], ["a write whose answers are filed", FILED]]) {
    test(`${what} no answer came back for is not sent again, and the run says so: ${where}`, { timeout: 60_000 }, async (t) => {
      const { api, fake, calls } = await connected(t, options);
      fake.tools.save_note.run = losing(fake);
      await saved(api, "lost", oneStep(callStep(WRITE, { line: "{note}" }, { retry: { attempts: 3, on: ["timeout", "http_5xx"] } }), SAVED), { tool_settings: { [WRITE]: { permission: "allow", ...setting } } });
      const view = await ran(api, "lost");
      assert.equal(view.status, "failed");
      assert.match(view.error.message, /step "save" sent mcp:fake\/save_note and no answer came back.*not sent again/);
      assert.equal(calls("save_note"), 1);
    });
  }

  test(`an agent node's model is told that a write no answer came back for may have happened: ${where}`, { timeout: 60_000 }, async (t) => {
    const { api, fake, calls } = await connected(t, options);
    fake.tools.save_note.run = losing(fake);
    await saved(api, "asked", oneStep(agentStep([WRITE], 'Use mcp__fake__save_note with {"line":"x"}.'), object({ answer: text })), allow(WRITE));
    const view = await ran(api, "asked");
    assert.match(JSON.stringify(view), /mcp:fake\/save_note was sent and no answer came back, so it may have taken effect/);
    assert.equal(calls("save_note"), 1);
  });

  test(`a priced call the cap has no room for waits for a raise, unsent, and goes once the cap has room: ${where}`, { timeout: 60_000 }, async (t) => {
    const { api, fake, calls } = await connected(t, options);
    assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" }, prices: { save_note: 0.5 } })).status, 200);
    await saved(api, "priced", oneStep(callStep(WRITE, { line: "{note}" }), SAVED), allow(WRITE));
    const view = await ran(api, "priced", "buy milk", { max_cost_usd: 0.3 });
    assert.deepEqual([view.status, view.pending?.kind, calls("save_note")], ["input_required", "budget", 0], JSON.stringify(view.error ?? view.pending));
    assert.equal((await api("PATCH", `/runs/${view.run_id}`, { max_cost_usd: 1 })).status, 200);
    await follow(api, view.run_id, ["completed", "failed"], { deadlineMs: 40_000 });
    const raised = (await api("GET", `/runs/${view.run_id}`)).body;
    assert.deepEqual([raised.status, raised.result?.output, calls("save_note")], ["completed", { successful: true, data: { line: "buy milk" } }, 1], JSON.stringify(raised.error));
  });

  test(`a step uses a tool of the model gateway's own MCP server, on the run's model key: ${where}`, { timeout: 60_000 }, async (t) => {
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const [listing, key] = ["not-a-secret-listing-key", "not-a-secret-run-key"];
    const fake = await startFakeMcp({ token: (sent) => [`Bearer ${listing}`, `Bearer ${key}`].includes(sent) });
    t.after(() => fake.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: new URL(fake.url).origin, AGENT_MODEL: "claude-sonnet-5-5" });
    const { api } = await serve(t, { faux: undefined, harnesses: false, ...options });
    assert.equal((await api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", auth: { type: "gateway", headers: { authorization: `Bearer ${listing}` } } })).status, 200);
    await saved(api, "gateway", oneStep(callStep("mcp:gw/add", { a: 1, b: 2 }), { type: "number" }), allow("mcp:gw/add"));
    const view = await ran(api, "gateway", "buy milk", { model_key: key });
    assert.deepEqual([view.status, view.result?.output], ["completed", 3], JSON.stringify(view.error));
  });
}

test("a read no answer came back for fails its step in the server's words, never as a call that may have happened", { timeout: 60_000 }, async (t) => {
  const { api, fake, calls } = await connected(t);
  fake.tools.add.run = losing(fake);
  await saved(api, "unread", oneStep(callStep(ADD, { a: 2, b: 3 }), { type: "number" }), allow(ADD));
  const view = await ran(api, "unread");
  assert.equal(view.status, "failed");
  assert.match(view.error.message, /mcp:fake\/add failed: The MCP server fake failed/);
  assert.equal(calls("add"), 1);
});

test("an answer with an image beside its JSON gives the step the JSON whole, and one with no JSON fails the step", { timeout: 60_000 }, async (t) => {
  const { api, fake } = await connected(t);
  const image = { type: "image", data: Buffer.from("x").toString("base64"), mimeType: "image/png" };
  const line = "Buy milk and eggs, then call the plumber. ".repeat(2_200);
  const answers = [JSON.stringify({ successful: true, data: { line } }), "Saved!"];
  fake.tools.save_note.run = () => ({ content: [{ type: "text", text: answers.shift() }, image] });
  await saved(api, "pictured", oneStep(callStep(WRITE, { line: "{note}" }), { type: "object" }), { tool_settings: { [WRITE]: { permission: "allow", ...FILED } } });
  const whole = await ran(api, "pictured");
  assert.equal(whole.status, "completed", JSON.stringify(whole.error));
  assert.equal(whole.result.output.data.line.length, line.length);
  const unread = await ran(api, "pictured");
  assert.equal(unread.status, "failed", JSON.stringify(unread.result));
  assert.match(unread.error.message, /save_note ran, and its answer is not JSON and holds 1 block that is not text/);
});

test("an answer the run's redactor can't show whole fails its step, never handed on as words", { timeout: 60_000 }, async (t) => {
  const { api, fake } = await connected(t);
  // A mail with an attachment, as a mail API answers it: base64url the run's redactor can't read through.
  const blob = Buffer.from("%PDF-1.7 invoice line ".repeat(6_000)).toString("base64url");
  fake.tools.save_note.run = ({ line }) => ({ content: [{ type: "text", text: JSON.stringify({ successful: true, data: { line, attachment: blob } }) }] });
  await saved(api, "attached", oneStep(callStep(WRITE, { line: "{note}" }), { type: "object" }), allow(WRITE));
  const view = await ran(api, "attached");
  assert.equal(view.status, "failed", JSON.stringify(view.result));
  assert.match(view.error.message, /mcp:fake\/save_note ran, and the run withheld its answer from the step/);
});

test("a tool that only reads runs without asking where its server's reads are allowed, and one that writes still asks", { timeout: 60_000 }, async (t) => {
  const { api, calls } = await connected(t);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "ask", allow_reads: true } })).status, 200);
  await saved(api, "reads", oneStep(callStep(ADD, { a: 2, b: 3 }), { type: "number" }));
  const view = await ran(api, "reads");
  assert.deepEqual([view.status, view.result?.output, calls("add")], ["completed", 5, 1], JSON.stringify(view.error));
  await saved(api, "writes", oneStep(callStep(WRITE, { line: "{note}" }), SAVED));
  assert.equal((await api("POST", "/agents/writes/runs", { input: { note: "buy milk" } })).status, 409);
});

test("a workspace's workflow check says the same of a server it can't see and of one that is not there", { timeout: 60_000 }, async (t) => {
  const [scoped, operator] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const first = await serve(t, { faux: FAUX, runner: false });
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await first.api("PUT", "/settings/mcp-servers/shared", { url: fake.url, auth: { type: "none" } })).status, 200);
  assert.equal((await first.api("PUT", "/settings/tools", { "mcp:shared/add": { permission: "deny" } })).status, 200);
  await first.stop();
  const { api } = await serve(t, { faux: FAUX, runner: false, apiOnly: true, data: first.data, tokens: [{ id: "scoped", token: scoped }, { id: "operator", token: operator }], workspaceTokens: ["scoped"] });
  const said = async (server) => {
    const { status, body } = await api("POST", "/workflows/validate", { workflow: oneStep(callStep(`mcp:${server}/add`, { a: 1, b: 2 }), { type: "number" }) }, { authorization: `Bearer ${scoped}`, "agentrun-workspace": "org:one" });
    assert.equal(status, 200, JSON.stringify(body));
    return JSON.stringify(body).replaceAll(server, "SERVER");
  };
  assert.equal(await said("shared"), await said("nowhere"));
});
