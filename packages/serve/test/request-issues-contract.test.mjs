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
const storedName = "synthetic-workspace-display-name";
const good = { name: "Unit", instructions: "Answer.", tools: [] };

function checkLogs(lines) {
  const text = lines.join("\n");
  assert.ok(!text.includes(privateText));
  assert.ok(!text.includes(storedName), "stored name in server logs or warnings");
}

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const warnings = [];
  const record = (...args) => warnings.push(args.join(" "));
  process.on("warning", record);
  t.mock.method(console, "warn", record);
  t.after(() => {
    process.off("warning", record);
    checkLogs(warnings);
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
  return { db, send, store: server.store, lines };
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

const badName = (name) => ({
  field: "definition.name", reason: "wrong_type",
  message: `definition.name is not a non-empty string, e.g. ${JSON.stringify(name)}`, example: name,
});
const badVersion = (version) => ({
  field: "definition.version", reason: "wrong_type",
  message: `definition.version is not a positive integer, e.g. ${version}`, example: version,
});

test("repairing the name on an unchanged edit also gives the version it keeps", async (t) => {
  const { send } = await fixture(t);
  assert.equal((await send("POST", "/agents", agent("original"))).status, 201);
  const etag = (await send("GET", "/agents/original")).headers.etag;
  assert.ok(etag);
  const path = "/agents/original/definition";
  const edit = { ...good, version: 2, name: 5 };
  const [name, version] = invalid(await send("PUT", path, { definition: edit }), [
    badName("original"),
    { field: "definition.version", reason: "not_an_option", message: "definition.version is 1 here: the number of the revision this definition leaves current",
      fix: "Send 1, or leave definition.version out.", example: 1 },
  ]);
  const replay = await send("PUT", path, { definition: { ...edit, name: name.example, version: version.example } });
  assert.deepEqual([replay.status, replay.headers.etag, replay.json.revisions], [200, etag, 1]);
  invalid(await send("PUT", path, { definition: good }), [{
    field: "definition.name", reason: "not_allowed",
    message: "An agent keeps the name it was created with; an edit does not change it.", fix: "Remove definition.name.",
  }]);
  assert.equal((await send("GET", "/agents/original")).headers.etag, etag);
});

test("wrapped and bare edits name the stored agent, even when its id differs", async (t) => {
  const { send } = await fixture(t);
  const created = await send("POST", "/agents", agent("label", { name: "Custom" }));
  const path = "/agents/label/definition";
  const headers = { "if-match": created.headers.etag };
  for (const bare of [false, true]) {
    const sent = { ...good, name: 5, ...(bare ? { version: 2 } : {}) };
    const put = (body) => send("PUT", path, bare ? body : { definition: body }, headers);
    const [field] = invalid(await put(sent), [badName("Custom")]);
    const replay = await put({ ...sent, name: field.example });
    assert.deepEqual([replay.status, replay.json.revisions], [200, bare ? 2 : 1]);
  }
});

test("only the agent's workspace gets its stored name in a definition repair", async (t) => {
  const options = { apiOnly: true, workspaceTokens: ["default"] };
  const seeded = await fixture(t, options);
  const empty = await fixture(t, options);
  // Check after both servers close so a failed assertion cannot skip either shutdown.
  t.after(() => checkLogs([...seeded.lines, ...empty.lines]));
  const owner = { "agentrun-workspace": "org:owner" };
  const outside = { "agentrun-workspace": "org:other" };
  const path = "/agents/sample";
  const created = await seeded.send("POST", "/agents", agent("sample", { name: storedName }), owner);
  assert.equal(created.status, 201, created.text);
  assert.ok(created.headers.etag);

  async function edit(server, headers) {
    const reply = await server.send("PUT", path + "/definition", { definition: { ...good, name: 5 } }, headers);
    assert.equal(reply.json.error.request_id, requestId);
    assert.equal(reply.headers["agentrun-workspace"], headers["agentrun-workspace"]);
    assert.ok(!JSON.stringify(reply.headers).includes(storedName), "stored name in response headers");
    return reply;
  }

  // Ask as the owner first so a suggestion left over from that request would be visible.
  invalid(await edit(seeded, owner), [badName(storedName)]);
  const hidden = await edit(seeded, outside);
  const missing = await edit(empty, outside);
  refusal(missing, 404, "not_found", "no agent sample");
  assert.equal(hidden.status, missing.status);
  assert.equal(hidden.text, missing.text, "another workspace must see the exact missing-agent response");
  assert.ok(!hidden.text.includes(storedName));

  const after = await seeded.send("GET", path, undefined, owner);
  assert.deepEqual([after.status, after.headers.etag, after.json.revisions], [200, created.headers.etag, 1]);
});

test("wrapped version follows the current revision for a no-op and the count after a restore", async (t) => {
  const { send } = await fixture(t);
  const first = await send("POST", "/agents", agent("edit"));
  const path = "/agents/edit/definition";
  const put = (definition) => send("PUT", path, { definition });
  for (const instructions of ["Second.", "Third."]) assert.equal((await put({ instructions, tools: [] })).status, 200);
  async function repair(edit, expected) {
    const before = await send("GET", "/agents/edit");
    const [version] = invalid(await put({ ...edit, version: "two" }), [badVersion(expected)]);
    assert.equal((await send("GET", "/agents/edit")).headers.etag, before.headers.etag);
    const replay = await put({ ...edit, version: version.example });
    assert.deepEqual([replay.status, replay.json.definition?.version, replay.json.revisions], [200, expected, expected]);
    assert.equal(replay.headers.etag === before.headers.etag, expected === 3);
  }
  await repair({ instructions: "Third.", tools: [] }, 3);
  assert.equal((await send("POST", "/agents/edit/current", { revision: first.json.revision })).status, 200);
  await repair({ instructions: "Fourth.", tools: [] }, 4);
  await repair({ instructions: "Fourth.", tools: [], description: "Changed." }, 5);
});

test("a bare edit suggests a version past the current one and still accepts a later number", async (t) => {
  const { send } = await fixture(t);
  const path = "/agents/bare/definition";
  const created = await send("POST", "/agents", agent("bare"));
  const put = (version, etag) => send("PUT", path, { instructions: "Again.", tools: [], version }, { "if-match": etag });
  const [field] = invalid(await put("two", created.headers.etag), [badVersion(2)]);
  const second = await put(field.example, created.headers.etag);
  assert.deepEqual([second.status, second.json.definition?.version], [200, 2]);
  const third = await put(20, second.headers.etag);
  assert.deepEqual([third.status, third.json.definition?.version], [200, 3]);
});

test("overlapping requests each use their authorized agent's version", async (t) => {
  const { send, db } = await fixture(t);
  for (const id of ["one", "two"]) assert.equal((await send("POST", "/agents", agent(id))).status, 201);
  const put = (id, instructions, version) => send("PUT", "/agents/" + id + "/definition", { definition: { instructions, tools: [], version } });
  assert.equal((await put("two", "Changed.", 2)).status, 200);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const workspace = db.agents.workspace;
  t.mock.method(db.agents, "workspace", async function (...args) {
    entered.resolve();
    await release.promise;
    return workspace.apply(this, args);
  }, { times: 1 });
  const first = put("one", privateText, "two");
  try {
    assert.equal(await Promise.race([entered.promise, first]), undefined);
    invalid(await put("two", privateText, "two"), [badVersion(3)]);
  } finally {
    release.resolve();
  }
  invalid(await first, [badVersion(2)]);
});

test("inline runs take the external version and still suggest a usable name", async (t) => {
  const { send, store } = await fixture(t);
  const post = (id, definition) => send("POST", "/runs", {
    external: { source: "acme", kind: "agent", id, version: 8 }, definition, input: { content: "Go." },
  });
  invalid(await post("one", { ...good, version: "two" }), [
    { field: "definition.version", reason: "wrong_type", message: "definition.version is not a positive integer" },
    { field: "definition.version", reason: "not_allowed", message: "An inline agent's version is its external reference's: the definition names none.", fix: "Remove definition.version." },
  ]);
  assert.deepEqual(await store.runs.list({ purged: true }), []);
  assert.equal((await post("one", good)).status, 202);
  assert.equal((await store.runs.list({ purged: true })).length, 1);
  const [field] = invalid(await post("two", { ...good, name: 5 }), [badName("Due diligence")]);
  assert.equal((await post("two", { ...good, name: field.example })).status, 202);
});

test("only a possible tool pin difference makes an otherwise equal edit's version uncertain", async (t) => {
  const { db, send } = await fixture(t);
  const { createAgent } = await import("../dist/agents-store.js");
  const path = "/agents/pinned/definition";
  const tools = ["mcp:fake/add"];
  await createAgent(db, agent("pinned", { tools }));
  const put = (changes) => send("PUT", path, { definition: { instructions: "Answer.", tools, version: "two", ...changes } });
  invalid(await put({}), [{
    field: "definition.version", reason: "wrong_type", message: "definition.version is not a positive integer",
    fix: "Leave definition.version out. The server determines it when saving the edit.",
  }]);
  invalid(await put({ instructions: "Different." }), [badVersion(2)]);
  invalid(await put({ description: "Updated." }), [badVersion(2)]);
});

test("previewing a version does not read the clock or allocate a revision id", async (t) => {
  const { db } = await fixture(t);
  const { createAgent } = await import("../dist/agents-store.js");
  const { requestIssues } = await import("../dist/request-issues.js");
  const entry = await createAgent(db, agent("preview"));
  const issues = requestIssues({ paths: {} }, []);
  const req = {};
  issues.bodies.set(req, { definition: { instructions: "Next.", tools: [], version: "two" } });
  issues.editing.set(req, entry);
  const issue = { field: "definition.version", reason: "wrong_type", message: "definition.version is not a positive integer" };
  const failure = new ApiError("input_invalid", issue.message, { fields: [issue] });
  const now = t.mock.method(Date, "now", () => assert.fail("preview read the clock"));
  try {
    assert.throws(() => issues.rethrow(req, "updateDefinition", failure), (error) => {
      assert.deepEqual(error.extra?.fields, [badVersion(2)]);
      return true;
    });
    assert.equal(now.mock.callCount(), 0);
  } finally {
    now.mock.restore();
  }
});

test("a bare edit refused for its version also hears about its name, and both repairs pass together", async (t) => {
  const { send } = await fixture(t);
  let etag = (await send("POST", "/agents", agent("bare"))).headers.etag;
  const put = (body) => send("PUT", "/agents/bare/definition", body, { "if-match": etag });
  const version = (current, sent) => ({
    field: "definition.version", reason: sent === undefined ? "missing" : "not_an_option",
    message: `definition.version must be greater than the current one, ${current}`,
    fix: `Send a version past ${current}, such as ${current + 1}.`, example: current + 1,
  });
  const name = (reason) => ({ field: "definition.name", reason, message: 'definition.name is not a non-empty string, e.g. "bare"', example: "bare" });
  // Without a version, and with one the agent is already past: the fast path's refusal now carries the name's too.
  for (const [sentName, reason, sentVersion] of [["", "too_short", undefined], [5, "wrong_type", undefined], [5, "wrong_type", 1]]) {
    const current = (await send("GET", "/agents/bare")).json.revisions;
    const body = { instructions: `Bare ${current}.`, tools: [], name: sentName, ...(sentVersion === undefined ? {} : { version: sentVersion }) };
    const [v, n] = invalid(await put(body), [version(current, sentVersion), name(reason)]);
    const replay = await put({ ...body, version: v.example, name: n.example });
    assert.deepEqual([replay.status, replay.json.definition?.version], [200, current + 1], replay.text);
    etag = replay.headers.etag;
  }
  // A rename is told in the same reply: the name cannot take another value here.
  const current = (await send("GET", "/agents/bare")).json.revisions;
  const [v] = invalid(await put({ instructions: "Renamed.", tools: [], name: "Renamed" }), [version(current), {
    field: "definition.name", reason: "not_allowed",
    message: "An agent keeps the name it was created with; an edit does not change it.", fix: "Remove definition.name.",
  }]);
  const replay = await put({ instructions: "Renamed.", tools: [], version: v.example });
  assert.deepEqual([replay.status, replay.json.definition?.version], [200, current + 1], replay.text);
  etag = replay.headers.etag;
  // A valid name, kept or left out, adds nothing to the version's refusal.
  for (const kept of [{ name: "bare" }, {}]) {
    invalid(await put({ instructions: "Kept.", tools: [], ...kept }), [version(current + 1)]);
  }
});

test("a version repair also reports an attempted rename, and a broken definition gets no guess", async (t) => {
  const { send } = await fixture(t);
  await send("POST", "/agents", agent("saved"));
  const put = (body) => send("PUT", "/agents/saved/definition", body);
  const [version] = invalid(await put({ definition: { ...good, version: "two" } }), [
    badVersion(1),
    { field: "definition.name", reason: "not_allowed",
      message: "An agent keeps the name it was created with; an edit does not change it.", fix: "Remove definition.name." },
  ]);
  const fixed = await put({ definition: { instructions: "Answer.", tools: [], version: version.example } });
  assert.deepEqual([fixed.status, fixed.json.revisions], [200, 1]);
  invalid(await put({ definition: { instructions: "Answer.", skills: ["missing"], version: "two" } }), [{
    field: "definition.version", reason: "wrong_type", message: "definition.version is not a positive integer",
    fix: "Leave definition.version out. The server determines it when saving the edit.",
  }]);
  invalid(await put({ definition: 3 }), [{ field: "definition", reason: "wrong_type", message: "definition is not an object" }]);
  invalid(await put({ definition: good, name: "Misplaced", version: 1 }), [
    { field: "name", reason: "not_allowed", message: "The body keeps no field name.", fix: "Remove name." },
    { field: "version", reason: "not_allowed", message: "The body keeps no field version.", fix: "Remove version." },
  ]);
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
