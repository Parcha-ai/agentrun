// Save and first start through HTTP. Only the remote listing is scripted. The registry,
// agent store, revision checks and conditional pin write are the server's own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { ApiError } from "../dist/errors.js";
import { LISTING_CHECK_MS, listingCheck } from "../dist/mcp-listing-pool.js";
import { unechoedOff } from "../dist/mcp-probe.js";
import { McpServersOverStore } from "../dist/mcp-servers-store.js";
import { openStore } from "../dist/store/index.js";
import { workspaceNow } from "../dist/workspace-scope.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, serve, serverLog, withEnv } from "./support.mjs";

const schema = { type: "object", properties: {} };
const odd = { type: "object", properties: { name: { type: "string", if: { const: "root" } } }, required: ["name"] };
const tool = (name, input_schema = schema) => ({ name, description: name, input_schema });
const bound = (name, inputSchema = schema) => ({ name, description: name, inputSchema });
const url = "https://listing.example.test/mcp";
const add = "mcp:math/add";
const listing = () => ({
  url, tools: [tool("add"), tool("zero"), tool("other")],
  prices: { add: 0.012345, zero: 0 }, toolkit: "fal",
});
const paid = {
  url, tools: [bound("add"), bound("zero"), bound("other")],
  meter: "fal", prices: { add: 0.012345, zero: 0 },
};
const down = (name) => { throw new ApiError("agent_not_runnable", name + " offline"); };

async function fixture(t, { scoped = false } = {}) {
  const log = serverLog(t);
  const lines = [];
  const bearer = randomBytes(24).toString("hex");
  const seal = randomBytes(32).toString("base64");
  withEnv(t, { AGENTRUN_SEAL_KEY: seal });
  const fake = await startFakeMcp({ token: () => true });
  t.after(() => fake.close());
  let host;
  const server = await serve(t, {
    runner: false, shed: false, log: (line) => lines.push(line),
    openStore: async (options) => (host = await openStore(options)),
    ...(scoped ? { apiOnly: true, tokens: [{ id: "operator", token: bearer }], apiOnlyMcpOrigins: [new URL(fake.url).origin] } : {}),
  });
  const owner = scoped ? { authorization: "Bearer " + bearer } : await clientOwnerSession(server);
  const secrets = [seal, bearer, server.token, owner.cookie].filter(Boolean);
  const clean = (text) => assert.ok(!secrets.some((value) => text.includes(value)), "private value escaped");
  t.after(() => clean(log.text() + lines.join("\n")));
  const message = ApiError.prototype.body;
  t.mock.method(ApiError.prototype, "body", function (id) {
    clean(this.message);
    return message.call(this, id);
  });
  async function request(method, path, status, body, workspace) {
    const reply = await call(server.port, {
      method, path: "/v2" + path, body,
      headers: { ...owner, "content-type": "application/json", "x-request-id": "pins", "agentrun-workspace": workspace },
    });
    clean(reply.text + JSON.stringify(reply.headers));
    if (status !== undefined) assert.equal(reply.status, status, method + " " + path + " " + (reply.json?.error?.message ?? ""));
    return reply;
  }
  const register = (name, workspace) => request("PUT", "/settings/mcp-servers/" + name, 200, {
    url: fake.url, auth: scoped ? { type: "per_run", headers: { authorization: "Bearer " + bearer } } : { type: "none" },
  }, workspace);
  const trace = [];
  const source = { list: listing };
  t.mock.method(McpServersOverStore.prototype, "pinListing", async function (name, grants, signal) {
    assert.ok(this instanceof McpServersOverStore);
    assert.ok(Array.isArray(grants));
    assert.equal(signal.aborted, false);
    trace.push([name, workspaceNow() ?? null]);
    return source.list(name);
  });
  const pin = async (revision) => {
    const saved = (await server.store.agents.revision(revision)).mcpPin;
    clean(JSON.stringify(saved ?? null));
    return saved;
  };
  const read = async (name) => (await request("GET", "/agents/" + name, 200)).json;
  const start = (id, status) => request("POST", "/agents/" + id + "/runs", status, { input: { content: "Answer." } });
  return { host, store: server.store, trace, source, request, register, pin, read, start };
}

test("the same price bytes, meter and bound tools on save and first start, with one listing per server", async (t) => {
  const { store, host, request, register, trace, read, pin, start } = await fixture(t);
  await register("math");
  const tools = [add, "mcp:math/zero", "mcp:math/other"];
  await request("POST", "/agents", 201, agent("current", { tools }));
  const saved = await pin((await read("current")).revision);
  assert.deepEqual(saved, { math: paid });
  assert.deepEqual(trace, [["math", null]]);
  const writes = [];
  const once = host.agents.pinOnce;
  t.mock.method(host.agents, "pinOnce", function (id, made) {
    assert.equal(this, host.agents);
    writes.push([id, JSON.stringify(made)]);
    return once.call(this, id, made);
  });
  const workspace = t.mock.method(host.agents, "workspace");
  await start("current", 202);
  // Launch and runnable still read the workspace. An existing pin needs no lookup of its own.
  assert.deepEqual(workspace.mock.calls.map(({ arguments: [id] }) => id), ["current", "current"]);
  assert.equal(trace.length, 1);
  assert.deepEqual(writes, []);

  // A revision from before pins were written at save.
  const older = await createAgent(store, agent("older", { tools }));
  await start("older", 202);
  assert.deepEqual(writes, [[older.revision.id, JSON.stringify({ math: paid })]]);
  assert.equal(JSON.stringify(await pin(older.revision.id)), JSON.stringify(saved));
  assert.deepEqual(trace, [["math", null], ["math", null]]);
});

test("first start checks the other writer's winning pin, even when the local listing would pass", async (t) => {
  const { store, host, register, start, pin, trace } = await fixture(t);
  await register("math");
  const older = await createAgent(store, agent("winner", { harness: "codex", tools: [add] }));
  const winner = { math: { url, tools: [bound("add", odd)] } };
  const once = host.agents.pinOnce;
  let offered;
  t.mock.method(host.agents, "pinOnce", async function (id, made) {
    offered = made.math.tools;
    await store.agents.pinOnce(id, winner);
    return once.call(this, id, made);
  });
  const refusal = await start("winner", 409);
  assert.deepEqual(offered, [bound("add")]);
  assert.deepEqual(await pin(older.revision.id), winner);
  assert.match(refusal.json.error.message, /cannot be offered on codex.*if\/then\/else is not supported/);
  assert.deepEqual(trace, [["math", null]]);
});

test("a failed first listing leaves no partial pin", async (t) => {
  const { store, host, register, source, start, pin } = await fixture(t);
  await register("math");
  await register("extra");
  const older = await createAgent(store, agent("partial", { tools: [add, "mcp:extra/add"] }));
  source.list = (name) => name === "math" ? listing() : down(name);
  const once = t.mock.method(host.agents, "pinOnce");
  const refused = await start("partial", 409);
  assert.equal(refused.json.error.code, "agent_not_runnable");
  assert.equal(once.mock.callCount(), 0);
  assert.equal(await pin(older.revision.id), null);
});

test("listings start together and refusal fields follow grant order even on reverse completion", async (t) => {
  const { register, request, trace, source } = await fixture(t);
  await register("math");
  await register("extra");
  const held = Promise.withResolvers();
  const done = [];
  source.list = async (name) => {
    if (name === "math") {
      // Both tasks must already have started by the next microtask.
      await Promise.resolve();
      assert.equal(trace.length, 2);
      await held.promise;
    }
    done.push(name);
    held.resolve();
    down(name);
  };
  const reply = await request("POST", "/agents", 422, agent("refused", { tools: [add, "mcp:extra/add"] }));
  assert.deepEqual(done, ["extra", "math"]);
  const fields = ["math", "extra"].map((name, i) => ({
    field: "definition.tools[" + i + "]", reason: "unavailable",
    message: "The MCP server " + name + " could not be listed to pin its tools: " + name + " offline. Nothing was saved: save again once it answers.",
  }));
  assert.equal(reply.text, JSON.stringify({ error: {
    code: "input_invalid", message: fields[0].message, retryable: false, request_id: "pins", fields,
  } }));
  await request("GET", "/agents/refused", 404);
});

test("a wildcard excludes retyped inputs, a named grant is refused and no missing tool is silently pinned", async (t) => {
  const { register, request, read, pin, source } = await fixture(t);
  await register("math");
  source.list = () => ({ ...listing(), tools: [tool("add"), tool("greet", odd)] });
  const definition = (id, grant) => agent(id, { harness: "codex", tools: [grant] });
  await request("POST", "/agents", 201, definition("wild", "mcp:math/*"));
  assert.deepEqual((await pin((await read("wild")).revision)).math.tools, [bound("add")]);
  const named = await request("POST", "/agents", 422, definition("named", "mcp:math/greet"));
  assert.match(named.json.error.message, /if\/then\/else is not supported/);
  const missing = await request("POST", "/agents", 422, definition("missing", "mcp:math/absent"));
  assert.match(missing.json.error.message, /absent/);
});

test("a failed listing carries only the existing grants and rechecks the current address", async (t) => {
  const { register, request, read, pin, host, source } = await fixture(t);
  await register("math");
  source.list = () => ({ ...listing(), tools: [tool("add"), tool("execute_action")] });
  await request("POST", "/agents", 201, agent("carry", { tools: ["mcp:math/*"] }));
  const first = await read("carry");
  const before = (await pin(first.revision)).math;
  assert.deepEqual(before.tools.map((tool) => tool.name), ["add", "execute_action"]);
  const definition = { ...first.definition, instructions: "Explain." };
  delete definition.version;
  const edit = (status, change) => request("PUT", "/agents/carry/definition", status, { definition: { ...definition, ...change } });
  source.list = down;
  await edit(200);
  const second = await read("carry");
  assert.deepEqual((await pin(second.revision)).math, before);
  const refused = await edit(422, { tools: [add, "mcp:math/other"] });
  assert.equal(refused.json.error.fields[0].reason, "unavailable");
  assert.equal((await read("carry")).revision, second.revision);

  // Change only the catalog's view during refresh. No request goes to the new address.
  const rows = host.mcp.servers;
  t.mock.method(host.mcp, "servers", async function () {
    return (await rows.call(this)).map((row) => ({ ...row, url: "https://strata.klavis.ai/mcp" }));
  });
  await register("extra");
  await edit(200, { instructions: "Explain again." });
  const after = (await pin((await read("carry")).revision)).math;
  assert.deepEqual(after, { ...before, tools: [bound("add")] });
});

test("the agent's own listing shadows a shared one only within its workspace", async (t) => {
  const { register, request, trace, source, pin } = await fixture(t, { scoped: true });
  await register("math");
  await register("math", "team");
  source.list = () => ({ ...listing(), prices: workspaceNow() ? { add: 0 } : {} });
  for (const workspace of ["team", "other"]) {
    const made = await request("POST", "/agents", 201, { definition: {
      version: 1, name: "Expert", instructions: "Answer.", tools: [add], harness: "pi",
    } }, workspace);
    const read = await request("GET", "/agents/" + made.json.agent_id, 200, undefined, workspace);
    const saved = (await pin(read.json.revision)).math;
    assert.deepEqual(saved.prices, workspace === "team" ? { add: 0 } : undefined);
  }
  assert.deepEqual(trace, [["math", "team"], ["math", null]]);
});

/** A listing whose check against eight long header values runs many times past a ceiling of 100 ms on any host, and the
 *  values: checked for real in the listing worker, so its refusal is the one a slow check gets. */
function pastTheCeiling() {
  const strings = [];
  for (let i = 0, size = 0; size < 2 ** 20; i++) {
    const text = `{"k":"%41+\\x41\\u0041&#65;${i}"} 'a' "b"`;
    strings.push(text);
    size += JSON.stringify(text).length + 1;
  }
  const per = Math.ceil(strings.length / 8);
  const big = {
    protocol: "2026-07-28", server_info: { name: "slow", version: "1" },
    tools: Array.from({ length: 8 }, (_, at) => ({ name: "t" + at, description: "Add.", input_schema: { type: "object", properties: { q: { type: "string", enum: strings.slice(at * per, (at + 1) * per) } } } })),
  };
  const long = Array.from({ length: 8 }, (_, at) => "Bearer " + randomBytes(16).toString("hex") + "Q".repeat(7_960) + at);
  return () => unechoedOff(big, long, undefined, 30_000);
}

/** The ceiling of a listing's check at `ms` for this row. */
function ceilingAt(t, ms) {
  listingCheck.ms = ms;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
}

const INLINE = (tools) => ({ external: { source: "acme", kind: "expert", id: "7", version: 1 }, definition: { name: "Expert 7", instructions: "Answer.", skills: [], tools }, input: { content: "Answer." } });

test("a start whose listing's check runs past its ceiling twice is refused as one to send again (503 unavailable, retryable), not as the caller's input (422)", async (t) => {
  const { register, request, trace, source } = await fixture(t);
  await register("math");
  ceilingAt(t, 100);
  const slow = pastTheCeiling();
  source.list = async () => (await slow(), listing());
  const reply = await request("POST", "/runs", undefined, INLINE([add]));
  assert.equal(reply.status, 503, reply.text);
  const { error } = reply.json;
  assert.equal(error.code, "unavailable");
  assert.equal(error.retryable, true);
  assert.equal(error.retry_after_ms, 1_000);
  assert.equal(reply.headers["retry-after"], "1");
  assert.deepEqual(error.details, { servers: ["math"] });
  assert.equal(error.message, "The MCP server math could not be listed to pin its tools, tried twice: The MCP server's listing could not be checked: the check of the listing did not finish within 100 ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again. Nothing was saved: send it again.");
  assert.equal(error.fields, undefined);
  assert.deepEqual(trace, [["math", null], ["math", null]], "listed twice");
  // A save of an agent is the same check: refused the same way, nothing made.
  const saved = await request("POST", "/agents", 503, agent("slow", { tools: [add] }));
  assert.equal(saved.json.error.code, "unavailable");
  await request("GET", "/agents/slow", 404);
});

test("a start whose listing's check runs past its ceiling once is listed again, pinned and started", async (t) => {
  const { register, request, trace, source, pin } = await fixture(t);
  await register("math");
  ceilingAt(t, 100);
  const slow = pastTheCeiling();
  source.list = async () => (trace.length === 1 ? await slow() : undefined, listing());
  const reply = await request("POST", "/runs", 202, INLINE([add]));
  assert.equal(trace.length, 2, "listed again after the first check ran out");
  const started = await request("GET", "/runs/" + reply.json.run_id, 200);
  const made = await request("GET", "/agents/" + started.json.agent_id, 200);
  assert.deepEqual((await pin(made.json.revision)).math.tools, [bound("add")]);
});

test("a listing the request is wrong about stays 422 input_invalid, listed once, beside one whose check ran out of time", async (t) => {
  const { register, request, trace, source } = await fixture(t);
  await register("math");
  await register("extra");
  ceilingAt(t, 100);
  const slow = pastTheCeiling();
  // math's check runs out of time each time; extra refuses its listing.
  source.list = async (name) => name === "math" ? (await slow(), listing()) : down(name);
  const mixed = await request("POST", "/runs", 422, INLINE([add, "mcp:extra/add"]));
  assert.equal(mixed.json.error.code, "input_invalid");
  assert.equal(mixed.json.error.retryable, false);
  assert.deepEqual(mixed.json.error.fields, [{ field: "definition.tools[1]", reason: "unavailable", message: "The MCP server extra could not be listed to pin its tools: extra offline. Nothing was saved: save again once it answers." }]);
  assert.equal(trace.filter(([name]) => name === "extra").length, 1, "a refusal not for time is not listed again");
  // A listing that answers without the tool the start grants.
  trace.length = 0;
  source.list = () => ({ ...listing(), tools: [tool("zero")] });
  const missing = await request("POST", "/runs", 422, INLINE(["mcp:extra/add"]));
  assert.equal(missing.json.error.code, "input_invalid");
  assert.match(missing.json.error.message, /add/);
  assert.deepEqual(trace, [["extra", null]]);
  // A server not saved here: no row to list (pinListing's undefined), asked once.
  trace.length = 0;
  source.list = () => undefined;
  const unsaved = await request("POST", "/runs", 422, INLINE(["mcp:nosuch/add"]));
  assert.equal(unsaved.json.error.code, "input_invalid");
  assert.deepEqual(trace, [["nosuch", null]]);
});

/** The fixture with math and extra saved, math's check running out of time each time. */
async function mathLate(t) {
  const fixed = await fixture(t);
  await fixed.register("math");
  await fixed.register("extra");
  ceilingAt(t, 100);
  const slow = pastTheCeiling();
  return { ...fixed, math: async () => (await slow(), listing()) };
}

test("a start granting a server not saved here beside one whose check ran out of time twice is 422 naming the unsaved server, not a 503 to send it again unchanged", async (t) => {
  const { request, trace, source, math } = await mathLate(t);
  // nosuch has no row: pinListing's undefined.
  source.list = (name) => name === "math" ? math() : undefined;
  const unsaved = await request("POST", "/runs", undefined, INLINE([add, "mcp:nosuch/add"]));
  assert.equal(unsaved.status, 422, unsaved.text);
  assert.equal(unsaved.json.error.code, "input_invalid");
  assert.equal(unsaved.json.error.retryable, false);
  assert.deepEqual(unsaved.json.error.fields.map(({ field }) => field), ["definition.tools[1]"]);
  assert.match(unsaved.json.error.message, /No MCP server nosuch is saved/);
  assert.equal(trace.filter(([name]) => name === "math").length, 2, "math was listed again");
});

test("a start granting a tool a listed server lacks beside one whose check ran out of time twice is 422 naming the tool, not a 503 to send it again unchanged", async (t) => {
  const { request, trace, source, math } = await mathLate(t);
  source.list = (name) => name === "math" ? math() : { ...listing(), tools: [tool("zero")] };
  const missing = await request("POST", "/runs", undefined, INLINE([add, "mcp:extra/add"]));
  assert.equal(missing.status, 422, missing.text);
  assert.equal(missing.json.error.code, "input_invalid");
  assert.equal(missing.json.error.retryable, false);
  assert.deepEqual(missing.json.error.fields.map(({ field }) => field), ["definition.tools[1]"]);
  assert.match(missing.json.error.message, /The MCP server extra has no tool add/);
  assert.deepEqual(trace.filter(([name]) => name === "extra"), [["extra", null]], "extra answered: listed once");
});
