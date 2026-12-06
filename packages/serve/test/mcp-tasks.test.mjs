// The MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28) on the MCP endpoint, with runs as its tasks, on
// the faux model: advertised in server/discover alone; runs_start answers a task to a 2026-07-28 caller that declares
// the extension and the queued run to any other; tasks/get follows the run to its answer, its question (a form the
// caller answers with tasks/update) and its end; tasks/cancel cancels it; an unknown task, an undeclared extension and an
// Mcp-Name that is not the task id are refused as the extension says. Every tasks/* result is checked against the
// extension's JSON schema, vendored at test/fixtures/ext-tasks-2026-07-28.schema.json from
// https://github.com/modelcontextprotocol/ext-tasks (commit 0d0a6bd4c258b35caa3c810a1dd506cf105b1501,
// schema/2026-07-28/schema.json, Apache-2.0), byte for byte.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { serve } from "./support.mjs";

const TASKS = "io.modelcontextprotocol/tasks";
const SCHEMA_FILE = new URL("./fixtures/ext-tasks-2026-07-28.schema.json", import.meta.url);
const SCHEMA_SHA256 = "bf30afb7ac251e3e22c037b7a685f60ef6603031b5484c0d08b1fa0bbe86d460";
const schema = JSON.parse(await readFile(SCHEMA_FILE, "utf8"));
const ajv = new Ajv2020({ strict: false, validateFormats: false });
ajv.addSchema(schema);
/** `value` is the extension's `name` ($defs), or the test fails naming why. */
function holds(name, value) {
  const valid = ajv.getSchema(`${schema.$id}#/$defs/${name}`);
  assert.ok(valid(value), `${name}: ${JSON.stringify(valid.errors)} for ${JSON.stringify(value)}`);
}

/** A 2026-07-28 caller of the endpoint, with these client capabilities (the extension declared by default). */
function caller(server, { capabilities = { extensions: { [TASKS]: {} } }, token = server.token } = {}) {
  let id = 0;
  const post = async (method, params = {}, headers = {}) => {
    const sent = ++id;
    const named = method === "tools/call" ? params.name : method.startsWith("tasks/") ? params.taskId : undefined;
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(typeof named === "string" ? { "mcp-name": named } : {}), ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: sent, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": capabilities } } }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
  /** A method's result, which must be one; `schema` names the extension's shape it holds. */
  const result = async (method, params, shape) => {
    const res = await post(method, params);
    assert.equal(res.status, 200, `${method}: ${res.text}`);
    assert.equal(res.body.error, undefined, `${method}: ${res.text}`);
    if (shape) holds(shape, res.body.result);
    return res.body.result;
  };
  const tool = (name, args) => result("tools/call", { name, arguments: args });
  /** tasks/get until its status is one of `wanted`, each answer a GetTaskResult. */
  const until = async (taskId, wanted) => {
    for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
      const task = await result("tasks/get", { taskId }, "GetTaskResult");
      if (wanted.includes(task.status)) return task;
    }
    assert.fail(`task ${taskId} never reached ${wanted}`);
  };
  return { post, result, tool, until };
}

/** An agent made through the API. */
const agent = async (server, id, tools = []) => assert.equal((await server.api("POST", "/agents", { definition: { id, name: id, instructions: "Answer.", tools } })).status, 201);

test("the vendored schema is the extension's, byte for byte", async () => {
  assert.equal(createHash("sha256").update(await readFile(SCHEMA_FILE)).digest("hex"), SCHEMA_SHA256);
});

test("server/discover advertises the extension; an older client's initialize does not", async (t) => {
  const server = await serve(t);
  const discovered = await caller(server).result("server/discover");
  assert.deepEqual(discovered.capabilities.extensions, { [TASKS]: {} });
  holds("TasksExtensionCapability", discovered.capabilities.extensions[TASKS]);
  const init = await server.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { extensions: { [TASKS]: {} } }, clientInfo: { name: "t", version: "1" } } }, { accept: "application/json, text/event-stream" });
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
});

test("runs_start answers a task only to a caller that declares the extension; tasks/get follows the run to its answer, which is runs_get's", async (t) => {
  const server = await serve(t);
  await agent(server, "writer", ["write"]);
  const start = { agent_id: "writer", input: { content: "Write the report." } };

  // Without the extension, at 2026-07-28 or before: the queued run, as today.
  const plain = await caller(server, { capabilities: {} }).tool("runs_start", start);
  assert.deepEqual([plain.resultType, plain.structuredContent.status], ["complete", "queued"]);
  const older = await server.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "runs_start", arguments: start } }, { accept: "application/json, text/event-stream" });
  assert.deepEqual([older.body.result.resultType, older.body.result.structuredContent.status], [undefined, "queued"]);

  const mcp = caller(server);
  const created = await mcp.tool("runs_start", start);
  holds("CreateTaskResult", created);
  assert.match(created.taskId, /^run:/);
  const runId = created.taskId.slice("run:".length);
  assert.deepEqual([created.resultType, created.status, created.ttlMs, Number.isInteger(created.pollIntervalMs)], ["task", "working", null, true]);
  assert.equal(created.content, undefined, "a task, not a tool result");
  // Found at once: the run is in the store before the task is answered.
  const first = await mcp.result("tasks/get", { taskId: created.taskId }, "GetTaskResult");
  assert.ok(["working", "completed"].includes(first.status), first.status);
  assert.equal(first.createdAt, created.createdAt);

  const done = await mcp.until(created.taskId, ["completed"]);
  assert.equal(done.result.structuredContent.result.final_answer, "I wrote report.md.");
  assert.equal(done.result.isError, undefined);
  // The task's result is runs_get's answer, the run as its route gives it.
  const read = await mcp.tool("runs_get", { run_id: runId });
  assert.deepEqual(done.result.structuredContent, read.structuredContent);
  assert.deepEqual(done.result.content, read.content);
  assert.equal(done.lastUpdatedAt, read.structuredContent.updated_at);
});

test("a run's question: input_required with a form for its answer to a caller that can show one, answered with tasks/update; a caller that can't show a form sees it working, with the question in its statusMessage", async (t) => {
  const server = await serve(t);
  await agent(server, "asker", ["ask_person"]);
  const mcp = caller(server, { capabilities: { extensions: { [TASKS]: {} }, elicitation: {} } });
  const { taskId } = await mcp.tool("runs_start", { agent_id: "asker", input: { content: "Pick a region." } });
  const waiting = await mcp.until(taskId, ["input_required"]);
  const [key, ...more] = Object.keys(waiting.inputRequests);
  assert.deepEqual(more, []);
  assert.match(key, /^question:/);
  assert.deepEqual(waiting.inputRequests[key], { method: "elicitation/create", params: { mode: "form", message: "Which region should I use?", requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Answer" } }, required: ["answer"] } } });
  assert.match(waiting.statusMessage, /Which region should I use\?/);
  // The same key on the next poll: the same question, still outstanding.
  assert.deepEqual(Object.keys((await mcp.result("tasks/get", { taskId }, "GetTaskResult")).inputRequests), [key]);

  // No elicitation declared: nothing it could answer, so working, saying what the run waits on.
  const blind = await caller(server).result("tasks/get", { taskId }, "GetTaskResult");
  assert.deepEqual([blind.status, blind.inputRequests], ["working", undefined]);
  assert.match(blind.statusMessage, /The run asks: Which region should I use\?/);

  // An accept with no answer is refused; a key never asked, and a decline, are ignored and the question stays.
  const empty = await mcp.post("tasks/update", { taskId, inputResponses: { [key]: { action: "accept", content: {} } } });
  assert.deepEqual([empty.status, empty.body.error.code], [200, -32602]);
  holds("UpdateTaskResult", await mcp.result("tasks/update", { taskId, inputResponses: { "question:never": { action: "accept", content: { answer: "us" } }, [key]: { action: "decline" } } }));
  assert.equal((await mcp.result("tasks/get", { taskId })).status, "input_required");

  holds("UpdateTaskResult", await mcp.result("tasks/update", { taskId, inputResponses: { [key]: { action: "accept", content: { answer: "eu" } } } }));
  const done = await mcp.until(taskId, ["completed"]);
  assert.deepEqual(JSON.parse(done.result.structuredContent.result.final_answer), { region: "eu" });
});

test("tasks/cancel cancels the run and is acknowledged again once it ended; a failed run is a completed task whose result is an error", async (t) => {
  const server = await serve(t);
  await agent(server, "slow");
  const mcp = caller(server);
  const { taskId } = await mcp.tool("runs_start", { agent_id: "slow", input: { content: "Take your time." } });
  await mcp.until(taskId, ["working"]);
  holds("CancelTaskResult", await mcp.result("tasks/cancel", { taskId }));
  const cancelled = await mcp.until(taskId, ["cancelled"]);
  assert.equal(cancelled.statusMessage, "The run was cancelled.");
  assert.equal((await server.api("GET", `/runs/${taskId.slice(4)}`)).body.status, "cancelled");
  holds("CancelTaskResult", await mcp.result("tasks/cancel", { taskId }));

  await agent(server, "failing");
  const failing = await mcp.tool("runs_start", { agent_id: "failing", input: { content: "Fail across the cut." } });
  const failed = await mcp.until(failing.taskId, ["completed", "failed", "cancelled"]);
  assert.deepEqual([failed.status, failed.result.isError, failed.result.structuredContent.status], ["completed", true, "failed"]);
  assert.match(failed.statusMessage, /^The run failed: /);
});

test("a run paused at its spend cap: a link to its page for a caller that can show a URL, else working, saying so", async (t) => {
  const server = await serve(t, { faux: new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname });
  await agent(server, "capped");
  const mcp = caller(server, { capabilities: { extensions: { [TASKS]: {} }, elicitation: { form: {}, url: {} } } });
  const { taskId } = await mcp.tool("runs_start", { agent_id: "capped", input: { content: "hi" }, max_cost_usd: 0.05 });
  const paused = await mcp.until(taskId, ["input_required", "completed"]);
  assert.equal(paused.status, "input_required", JSON.stringify(paused));
  const [key] = Object.keys(paused.inputRequests);
  assert.match(key, /^budget:/);
  const { params } = paused.inputRequests[key];
  assert.deepEqual([params.mode, params.url], ["url", `${server.url}/#/runs/${taskId.slice(4)}`]);
  assert.match(params.message, /spend cap of \$0\.05/);
  // The person raises it on the page: the client's accept sends nothing.
  holds("UpdateTaskResult", await mcp.result("tasks/update", { taskId, inputResponses: { [key]: { action: "accept" } } }));
  const formOnly = await caller(server, { capabilities: { extensions: { [TASKS]: {} }, elicitation: {} } }).result("tasks/get", { taskId }, "GetTaskResult");
  assert.deepEqual([formOnly.status, formOnly.inputRequests], ["working", undefined]);
  assert.match(formOnly.statusMessage, /paused at its spend cap/);
});

test("refusals: an unknown task is Invalid params, a caller that does not declare the extension is Missing Required Client Capability, an older client has no tasks/*, and Mcp-Name must be the task id", async (t) => {
  const server = await serve(t);
  await agent(server, "calc");
  const mcp = caller(server);
  for (const taskId of ["run:no-such-run", "nope", "computer:box-1", "run:", ":run", ""]) {
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const res = await mcp.post(method, { taskId, inputResponses: {} });
      assert.deepEqual([res.status, res.body.error?.code], [200, -32602], `${method} ${JSON.stringify(taskId)}: ${res.text}`);
    }
  }
  const missing = await mcp.post("tasks/get", {}, { "mcp-name": "x" });
  assert.equal(missing.status, 400, "no taskId to mirror: the header disagrees with the body");
  const { taskId } = await mcp.tool("runs_start", { agent_id: "calc", input: { content: "What is six times seven?" } });

  const undeclared = await caller(server, { capabilities: {} }).post("tasks/get", { taskId });
  assert.deepEqual([undeclared.status, undeclared.body.error.code, undeclared.body.error.data], [400, -32021, { requiredCapabilities: { extensions: { [TASKS]: {} } } }]);
  const older = await server.api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId } }, { accept: "application/json, text/event-stream" });
  assert.deepEqual([older.status, older.body.error.code], [200, -32601]);
  const another = await mcp.post("tasks/get", { taskId }, { "mcp-name": "run:another" });
  assert.deepEqual([another.status, another.body.error.code], [400, -32020]);
  const encoded = await mcp.post("tasks/get", { taskId }, { "mcp-name": `=?base64?${Buffer.from(taskId).toString("base64")}?=` });
  assert.equal(encoded.status, 200, encoded.text);
  const updateBody = await mcp.post("tasks/update", { taskId, inputResponses: [] });
  assert.equal(updateBody.body.error.code, -32602, "inputResponses is an object");
});

test("a task is the run's, behind the route's own checks: a token this server never made reads nothing, and another server's token finds no such task there", async (t) => {
  const server = await serve(t);
  const other = await serve(t);
  await agent(server, "calc");
  const { taskId } = await caller(server).tool("runs_start", { agent_id: "calc", input: { content: "What is six times seven?" } });
  for (const token of [other.token, "ar_local_not-this-servers-token-at-all"]) {
    const res = await caller(server, { token }).post("tasks/get", { taskId });
    assert.deepEqual([res.status, res.body.error.code], [401, -32001]);
    assert.equal((await caller(server, { token }).post("tasks/cancel", { taskId })).status, 401);
  }
  const elsewhere = await caller(other).post("tasks/get", { taskId });
  assert.deepEqual([elsewhere.status, elsewhere.body.error.code], [200, -32602]);
  assert.notEqual((await caller(server).result("tasks/get", { taskId })).status, "cancelled", "nothing reached the run");
});
