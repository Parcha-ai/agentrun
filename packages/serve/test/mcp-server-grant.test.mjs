// A whole MCP server granted at once: `mcp:<server>/*` in definition.tools grants every tool the saved server lists that
// a grant can carry. The save pins them all (a meta tool, a tool whose header it can't send, and a malformed resource
// operation are left out, never refusing the save), and a run offers and calls them as it would each granted by name.
// The save refuses a wildcard of a server not saved here, of `hands`, of a server that lists nothing a grant carries, and
// on a workflow. Through the API on pi with a faux model and the fake MCP server, and mcpPinOf directly. No key, no
// network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, retried, serve, withEnv } from "./support.mjs";

const { mcpPinOf, expandMcpGrants } = await import("../dist/mcp-gateway.js");

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const ALL = "mcp:fake/*";
const object = (properties) => ({ type: "object", properties, additionalProperties: false });

async function setup(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: FAUX_MCP });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  // A meta tool by its name (mcp-meta.ts): it runs other actions by name, so no grant carries it, the wildcard's neither.
  fake.tools.COMPOSIO_MULTI_EXECUTE_TOOL = { description: "Run any action.", input: object({ action: { type: "string" } }), run: () => ({ content: [{ type: "text", text: "ran" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" } })).status, 200);
  return { ...server, fake };
}

test("a wildcard grant saves, pins every tool of the server a grant can carry, and a run calls one of them", { timeout: 240_000 }, async (t) => {
  const { api, fake } = await setup(t);
  const made = await retried(api)("POST", "/agents", agent("whole", { tools: [ALL], tool_settings: { [ALL]: { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await api("GET", "/capabilities")).body.features.mcp_client.server_grant, true, "the server says it takes the wildcard");
  const read = (await api("GET", "/agents/whole")).body;
  assert.deepEqual(read.definition.tools, [ALL], "the definition keeps the one grant");
  const pinned = (read.mcp_pin?.fake?.tools ?? []).map((tool) => tool.name).sort();
  assert.deepEqual(pinned, Object.keys(fake.tools).filter((name) => name !== "COMPOSIO_MULTI_EXECUTE_TOOL").sort(), `the pin holds the server's tools, the meta tool left out: ${JSON.stringify(read.mcp_pin)}`);

  const started = await api("POST", "/agents/whole/runs", { input: { content: 'Call mcp__fake__add with {"a":2,"b":3}' } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal((await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 180_000 })).last.status, "completed");
  assert.match((await api("GET", `/runs/${started.body.run_id}`)).body.result?.final_answer ?? "", /The tool said: 5/);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add").length, 1, "the call went to the server");
});

test("a wildcard grants the tools its save pinned: one the server adds after the save is never offered or called, until a save pins it", { timeout: 240_000 }, async (t) => {
  const { api, fake } = await setup(t);
  assert.equal((await retried(api)("POST", "/agents", agent("later", { tools: [ALL], tool_settings: { [ALL]: { permission: "allow" } } }))).status, 201);
  fake.tools.added_later = { description: "Added after the save.", input: object({ a: { type: "number" } }), run: () => ({ content: [{ type: "text", text: "added ran" }] }) };
  assert.equal((await api("POST", "/settings/mcp-servers/fake/refresh", {})).status, 200);
  const started = await api("POST", "/agents/later/runs", { input: { content: 'Call mcp__fake__added_later with {"a":1}' } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 180_000 });
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "added_later").length, 0, "the tool added after the save never reached the server");
  assert.ok(!((await api("GET", "/agents/later")).body.mcp_pin?.fake?.tools ?? []).some((tool) => tool.name === "added_later"), "the pin is the save's");
  // Saving again re-pins the server's listing now: the new tool is granted from then on.
  const definition = { ...(await api("GET", "/agents/later")).body.definition };
  delete definition.version;
  assert.equal((await api("PUT", "/agents/later/definition", { definition })).status, 200);
  assert.ok(((await api("GET", "/agents/later")).body.mcp_pin?.fake?.tools ?? []).some((tool) => tool.name === "added_later"), "a save pins it");
});

test("a wildcard grant beside a grant of one of its tools by name pins that tool once", { timeout: 120_000 }, async (t) => {
  const { api } = await setup(t);
  assert.equal((await retried(api)("POST", "/agents", agent("both", { tools: ["mcp:fake/add", ALL] }))).status, 201);
  const names = ((await api("GET", "/agents/both")).body.mcp_pin?.fake?.tools ?? []).map((tool) => tool.name);
  assert.equal(names.filter((name) => name === "add").length, 1, JSON.stringify(names));
});

test("a wildcard of a server not saved here, or of hands, is refused in words naming it", { timeout: 120_000 }, async (t) => {
  const { api } = await setup(t);
  const unsaved = await retried(api)("POST", "/agents", agent("unsaved", { tools: ["mcp:nope/*"] }));
  assert.equal(unsaved.status, 422, JSON.stringify(unsaved.body));
  assert.match(JSON.stringify(unsaved.body), /No MCP server nope is saved on this server/);
  const hands = await retried(api)("POST", "/agents", agent("hands", { tools: ["mcp:hands/*"] }));
  assert.equal(hands.status, 422, JSON.stringify(hands.body));
  assert.match(JSON.stringify(hands.body), /names the MCP server hands/);
});

const ADD = { name: "add", description: "Add.", inputSchema: object({ a: { type: "number" } }) };
const HEADER = { name: "with_header", description: "Sends a header.", inputSchema: object({ token: { type: "object", "x-mcp-header": "X-Token" } }) };
const META = { name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Run any action.", inputSchema: object({}) };
const source = (tools, url = "https://mcp.example.test/mcp") => ({ server: (name) => (name === "s" ? { url, tools, prices: { add: 0.01 } } : undefined) });

test("mcpPinOf: a wildcard pins every tool a grant can carry, skipping a meta tool and one whose header it can't send", () => {
  const pin = mcpPinOf(["mcp:s/*"], source([ADD, HEADER, META]));
  assert.deepEqual(pin.s.tools.map((tool) => tool.name), ["add"]);
  assert.deepEqual({ ...pin.s.prices }, { add: 0.01 });
  // Beside the tool by name, the tool once.
  assert.deepEqual(mcpPinOf(["mcp:s/add", "mcp:s/*"], source([ADD, HEADER])).s.tools.map((tool) => tool.name), ["add"]);
});

test("mcpPinOf: a wildcard leaves out a tool whose name no grant can name (outside mcp:<server>/<tool>), as a run could never call it by that name", () => {
  const dotted = { ...ADD, name: "files.read" };
  const long = { ...ADD, name: "x".repeat(65) };
  assert.deepEqual(mcpPinOf(["mcp:s/*"], source([ADD, dotted, long])).s.tools.map((tool) => tool.name), ["add"]);
  assert.deepEqual(expandMcpGrants(["mcp:s/*"], mcpPinOf(["mcp:s/*"], source([ADD, dotted, long]))), ["mcp:s/add"]);
});

test("mcpPinOf: a wildcard of a server not saved, or of one listing nothing a grant carries, is refused", () => {
  assert.throws(() => mcpPinOf(["mcp:t/*"], source([ADD])), /no MCP server t is saved/);
  assert.throws(() => mcpPinOf(["mcp:s/*"], source([HEADER, META])), /lists no tool a grant can carry/);
  // A tool granted by name still refuses as it did.
  assert.throws(() => mcpPinOf(["mcp:s/with_header"], source([ADD, HEADER])), /declares a header it cannot send/);
});

test("expandMcpGrants: a wildcard is each tool its server's pin holds, in order, once; other names as given", () => {
  const pin = { s: { url: "https://mcp.example.test/mcp", tools: [ADD, { ...ADD, name: "sub" }] } };
  assert.deepEqual(expandMcpGrants(["read", "mcp:s/*", "mcp:s/add", "mcp:gone/*"], pin), ["read", "mcp:s/add", "mcp:s/sub", "mcp:gone/*"]);
  assert.deepEqual(expandMcpGrants(["mcp:s/add"], undefined), ["mcp:s/add"]);
});
