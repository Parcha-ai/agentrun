// Pin the wire response and then send back the suggested value. The harness
// doesn't start a runner, so each refusal can also be checked against the store.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { openStore } from "../dist/store/index.js";
import { messagesModule, MESSAGES_MODULE } from "./fixtures/messages-module.mjs";
import { agent, call, flowAgent, scratch, serve } from "./support.mjs";

const requestId = "issues";
const privateText = "synthetic-unpublished-instruction";
const good = { name: "Unit", instructions: "Answer.", tools: [] };

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const warnings = [];
  const record = (...args) => warnings.push(args.join(" "));
  process.on("warning", record);
  t.mock.method(console, "warn", record);
  t.after(() => {
    process.off("warning", record);
    assert.ok(!warnings.join("\n").includes(privateText));
  });
});

async function fixture(t, options = {}) {
  const lines = [];
  let db;
  const server = await serve(t, {
    runner: false, ...options,
    openStore: async (opts) => (db = await openStore(opts)),
    log: (line) => lines.push(line),
  });
  t.after(() => assert.ok(!lines.join("\n").includes(privateText)));

  async function send(method, path, body, headers) {
    const reply = await call(server.port, {
      method, path: "/v2" + path, body,
      headers: { authorization: "Bearer " + server.token, "x-request-id": requestId, "content-type": "application/json", ...headers },
    });
    assert.equal(reply.headers["x-request-id"], requestId);
    assert.ok(!JSON.stringify([reply.headers, reply.text]).includes(privateText));
    return reply;
  }
  return { db, send, store: server.store };
}

function refusal(reply, status, code, message, extra = {}) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.text, JSON.stringify({ error: { code, message, retryable: false, request_id: requestId, ...extra } }));
}

function invalid(reply, fields) {
  refusal(reply, 422, "input_invalid", fields[0].message, { fields });
  return reply.json.error.fields;
}

test("creation keeps example order and accepts both documented repairs", async (t) => {
  const { send, store } = await fixture(t);
  const instructions = "Research the company you are given on the web and write a short brief: what it does, who runs it, red flags, and the sources you read.";
  const [name, task] = invalid(await send("POST", "/agents", { definition: {} }), [
    { field: "definition.name", reason: "missing", message: 'definition.name is required, e.g. "Due diligence"', example: "Due diligence" },
    { field: "definition.instructions", reason: "missing",
      message: `definition needs instructions (an agentic revision) or a workflow (a workflow revision), e.g. "${instructions}"`, example: instructions },
  ]);
  assert.deepEqual(await store.agents.list({}), []);
  const repaired = { name: name.example, instructions: task.example, tools: [] };
  assert.equal((await send("POST", "/agents", { definition: repaired })).status, 201);
});

test("a misplaced name gets the nested fix, and the agent check admits a derived description", async (t) => {
  const { send, store } = await fixture(t);
  const body = { name: "Misplaced", definition: { ...good, instructions: privateText, description: 3 } };
  const [name, description] = invalid(await send("POST", "/agents", body), [
    { field: "name", reason: "not_allowed", message: "The body keeps no field name: name belongs under definition.",
      fix: 'name belongs under definition: {"definition":{"name":"Due diligence"}}', example: { definition: { name: "Due diligence" } } },
    { field: "definition.description", reason: "wrong_type", message: 'definition.description is not a string, e.g. "…"', example: "…" },
  ]);
  assert.deepEqual(await store.agents.list({}), []);
  const repaired = { ...good, ...name.example.definition, description: description.example };
  assert.equal((await send("POST", "/agents", { definition: repaired })).status, 201);
});

test("wrapped and bare edits use their own bodies even when one edit waits for another", async (t) => {
  const { send, db } = await fixture(t);
  assert.equal((await send("POST", "/agents", agent("sample"))).status, 201);
  const path = "/agents/sample/definition";
  const headers = { "if-match": (await send("GET", "/agents/sample")).headers.etag };
  const edit = { instructions: "Updated.", tools: [], version: 2, description: 5 };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const workspace = db.agents.workspace;
  // The workspace read in reviseAgentOf follows the body read but precedes validation.
  t.mock.method(db.agents, "workspace", async function (...args) {
    entered.resolve();
    await release.promise;
    return workspace.apply(this, args);
  }, { times: 1 });

  const wrapped = send("PUT", path, { definition: edit }, headers);
  const issue = { field: "definition.description", reason: "wrong_type", message: "definition.description is not a string" };
  try {
    assert.equal(await Promise.race([entered.promise, wrapped]), undefined);
    invalid(await send("PUT", path, edit, headers), [issue]);
  } finally {
    release.resolve();
  }
  const [field] = invalid(await wrapped, [{ ...issue, message: issue.message + ', e.g. "…"', example: "…" }]);
  assert.equal((await send("GET", "/agents/sample")).headers.etag, headers["if-match"]);
  const fixed = await send("PUT", path, { definition: { ...edit, description: field.example } }, headers);
  assert.equal(fixed.status, 200, fixed.text);
});

test("current behaviour: the suggested name on an edit is refused as immutable", async (t) => {
  const { send } = await fixture(t);
  assert.equal((await send("POST", "/agents", agent("original"))).status, 201);
  const etag = (await send("GET", "/agents/original")).headers.etag;
  assert.ok(etag);
  const path = "/agents/original/definition";
  const edit = { ...good, version: 2, name: 5 };
  const [field] = invalid(await send("PUT", path, { definition: edit }), [{
    field: "definition.name", reason: "wrong_type", message: 'definition.name is not a non-empty string, e.g. "…"', example: "…",
  }]);
  // The suggested string passes the field check. Saving the edit still refuses a change of name.
  const replay = await send("PUT", path, { definition: { ...edit, name: field.example } });
  invalid(replay, [{
    field: "definition.name", reason: "not_allowed",
    message: "An agent keeps the name it was created with; an edit does not change it.", fix: "Remove definition.name.",
  }]);
  assert.equal((await send("GET", "/agents/original")).headers.etag, etag);
});

test("an inline definition is checked apart from its run fields", async (t) => {
  const { send, store } = await fixture(t);
  const body = { definition: { ...good, description: 3 }, input: { content: "Go." }, skills: {}, note: "A note." };
  const external = { source: "acme", kind: "agent", id: "due-diligence", version: 3 };
  const [reference, description] = invalid(await send("POST", "/runs", body), [
    { field: "external", reason: "missing",
      message: `external is the agent's reference in the system that owns it: {source, kind, id, version}, e.g. ${JSON.stringify(external)}`, example: external },
    { field: "definition.description", reason: "wrong_type", message: 'definition.description is not a string, e.g. "…"', example: "…" },
  ]);
  assert.deepEqual(await store.runs.list({ purged: true }), []);
  const fixed = { ...body, external: reference.example, definition: { ...body.definition, description: description.example } };
  assert.equal((await send("POST", "/runs", fixed)).status, 202);
});

test("named runs keep the examples selected by their own input checks", async (t) => {
  const { send, store } = await fixture(t);
  for (const body of [agent("plain"), flowAgent("flow"), agent("strict", {
    input_schema: { type: "object", required: ["content"], properties: { content: { type: "string", pattern: "^unit-" } } },
  })]) assert.equal((await send("POST", "/agents", body)).status, 201);

  const request = (id) => send("POST", `/agents/${id}/runs`, { input: "Hello" });
  const issue = { field: "input", reason: "wrong_type", message: "input is an object" };
  const content = "Research https://stripe.com and write the brief.";
  invalid(await request("plain"), [{ ...issue, message: issue.message + `, e.g. {"content":"${content}"}`, example: { content } }]);
  invalid(await request("flow"), [{ ...issue, message: issue.message + ', e.g. {"question":"…"}', example: { question: "…" } }]);
  invalid(await request("strict"), [issue]);
  assert.deepEqual(await store.runs.list({ purged: true }), []);
});

test("each server checks definitions with its own installed harnesses", async (t) => {
  const plain = await fixture(t);
  const extended = await fixture(t, { harnessModules: [messagesModule(await scratch(t))] });
  const body = { definition: { ...good, harness: MESSAGES_MODULE, description: 2 } };
  const fields = async ({ send }) => {
    const reply = await send("POST", "/agents", body);
    assert.equal(reply.status, 422);
    return reply.json.error.fields.map((f) => f.field);
  };
  assert.deepEqual(await fields(extended), ["definition.description"]);
  assert.deepEqual(await fields(plain), ["definition.description", "definition.harness"]);
});

test("a bodyless operation keeps a distinct outer message, details and response headers", async (t) => {
  const { db, send } = await fixture(t);
  const fields = [{ field: "definition.id", reason: "bad_format", message: "Check the id." }];
  const extra = { fields, details: { scope: "row" } };
  const failure = new ApiError("input_invalid", "Choose a different row.", extra, { "x-fixture": "kept" });
  t.mock.method(db.agents, "get", async () => { throw failure; });
  const reply = await send("GET", "/agents/sample");
  refusal(reply, 422, "input_invalid", "Choose a different row.", extra);
  assert.equal(reply.headers["x-fixture"], "kept");
});

test("errors without field suggestions keep their original responses", async (t) => {
  const { send } = await fixture(t);
  refusal(await send("POST", "/agents", "{"), 400, "bad_request", "the body is not JSON");
  refusal(await send("POST", "/agents", {}, { "content-type": "text/plain" }), 415, "unsupported_media_type", "the body must be application/json");
  refusal(await send("GET", "/agents/none"), 404, "not_found", "no agent none");
});

test("a bodyless first match and an unknown operation both leave the issue without an example", async () => {
  const { requestIssues } = await import("../dist/request-issues.js");
  const operationId = "lookup";
  const media = {
    schema: { type: "object", properties: { name: { type: "string" } } },
    examples: { one: { value: { name: "Later" } } },
  };
  const paths = {
    "/first": { get: { operationId } },
    "/later": { post: { operationId, requestBody: { content: { "application/json": media } } } },
  };
  const { examplesOf, rethrow } = requestIssues({ paths }, []);
  const issue = { field: "name", reason: "missing", message: "Supply a name." };
  for (const name of [operationId, "missing"]) {
    assert.deepEqual(examplesOf(name), []);
    const failure = new ApiError("input_invalid", issue.message, { fields: [issue] });
    assert.throws(() => rethrow({}, name, failure), (error) => {
      assert.notEqual(error, failure);
      assert.deepEqual(error.extra.fields, [issue]);
      return true;
    });
  }
});

function harnessDocument(harness) {
  const media = {
    schema: { type: "object", properties: { definition: { type: "object", properties: { harness: { type: "string" } } } } },
    examples: { one: { value: { definition: { harness } } } },
  };
  const post = { operationId: "createAgent", requestBody: { content: { "application/json": media } } };
  return { paths: { "/agents": { post } } };
}

function checkSuggestion(issues, expected) {
  const req = {};
  issues.bodies.set(req, { definition: { ...good, harness: 7 } });
  const issue = { field: "definition.harness", reason: "wrong_type", message: "definition.harness is not a string" };
  const failure = new ApiError("input_invalid", issue.message, { fields: [issue] });
  assert.throws(() => issues.rethrow(req, "createAgent", failure), (error) => {
    assert.ok(error instanceof ApiError);
    assert.notEqual(error, failure);
    assert.equal(error.extra.fields[0].example, expected);
    return true;
  });
}

test("each server checks a suggested harness against its own harness list", async () => {
  const { requestIssues } = await import("../dist/request-issues.js");
  const doc = harnessDocument(MESSAGES_MODULE);
  const plain = requestIssues(doc, ["pi"]);
  const extended = requestIssues(doc, ["pi", MESSAGES_MODULE]);
  checkSuggestion(plain, undefined);
  checkSuggestion(extended, MESSAGES_MODULE);
  checkSuggestion(plain, undefined);
});

test("each server suggests the example from its own OpenAPI document", async () => {
  const { requestIssues } = await import("../dist/request-issues.js");
  const harnesses = ["pi", MESSAGES_MODULE];
  const first = requestIssues(harnessDocument("pi"), harnesses);
  const second = requestIssues(harnessDocument(MESSAGES_MODULE), harnesses);
  checkSuggestion(first, "pi");
  checkSuggestion(second, MESSAGES_MODULE);
  checkSuggestion(first, "pi");
});

async function failedEdit(t, failure) {
  const { send, db } = await fixture(t);
  assert.equal((await send("POST", "/agents", agent("sample"))).status, 201);
  const headers = { "if-match": (await send("GET", "/agents/sample")).headers.etag };
  const definition = { instructions: "Updated.", tools: [], version: 2, description: 5 };
  // Fail after the body is available, when a description issue would get an example.
  t.mock.method(db.agents, "workspace", async () => { throw failure; }, { times: 1 });
  return send("PUT", "/agents/sample/definition", { definition }, headers);
}

test("home_check_failed keeps its exact response even with a field that could get an example", async (t) => {
  const issue = { field: "definition.description", reason: "wrong_type", message: "definition.description is not a string" };
  const failure = new ApiError("home_check_failed", issue.message, { fields: [{ ...issue }] });
  refusal(await failedEdit(t, failure), 422, "home_check_failed", issue.message, { fields: [issue] });
});

test("input_invalid with an empty fields array keeps its message and exact response", async (t) => {
  const message = "Choose another definition.";
  const failure = new ApiError("input_invalid", message, { fields: [] });
  refusal(await failedEdit(t, failure), 422, "input_invalid", message, { fields: [] });
});
