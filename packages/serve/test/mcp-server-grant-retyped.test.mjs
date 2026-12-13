// A server's wildcard (`mcp:<server>/*`) on a harness whose own MCP client would drop or retype a shape of one of the
// server's tools (its facts' schemaProblems): the save leaves that tool out of the wildcard, as it leaves out a meta tool,
// and pins the rest; a run is never offered it. A grant of that tool by name is still refused at the save. A pin made
// before the harness refused it (an older build took it) refuses the run's start until a save pins again. The wildcard
// judges a meta tool at the server's saved address. Through the API with the fake MCP server, and blockersOf, mcpPinOf
// and expandMcpGrants directly. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, retried, serve, withEnv } from "./support.mjs";

const { mcpPinOf, expandMcpGrants } = await import("../dist/mcp-gateway.js");
const { blockersOf, harnessDrops } = await import("../dist/runnable.js");

const ALL = "mcp:fake/*";
const object = (properties) => ({ type: "object", properties, additionalProperties: false });
// Codex drops or retypes a `not` (mcp-run.test.mjs): a tool with one cannot be offered on codex; pi takes it whole.
const ODD = { type: "object", properties: { name: { type: "string", not: { const: "root" } } }, required: ["name"] };
const NOT_ON_CODEX = /The tool mcp:fake\/greet cannot be offered on codex: \/properties\/name\/not: not is not supported by Codex/;

test("a wildcard on codex leaves out the tool codex would retype: the save pins the rest, and a grant of it by name is still refused", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api } = await serve(t);
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  fake.tools.greet = { description: "Greets anyone but root.", input: ODD, run: ({ name }) => ({ content: [{ type: "text", text: `hello ${name}` }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" } })).status, 200);
  assert.equal((await api("GET", "/capabilities")).body.features.mcp_client.server_grant_leaves_out_retyped, true, "the server says its wildcard leaves such a tool out");

  const made = await retried(api)("POST", "/agents", agent("codex-all", { harness: "codex", tools: [ALL] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pin = (await api("GET", "/agents/codex-all")).body.mcp_pin;
  const pinned = (pin?.fake?.tools ?? []).map((tool) => tool.name);
  assert.ok(pinned.includes("add"), `the pin holds the server's other tools: ${JSON.stringify(pinned)}`);
  assert.ok(!pinned.includes("greet"), `the tool codex would retype is left out: ${JSON.stringify(pinned)}`);
  assert.ok(!expandMcpGrants([ALL], pin).includes("mcp:fake/greet"), "a run's grants never offer it");

  // On pi, which takes the schema whole, the wildcard pins it.
  assert.equal((await retried(api)("POST", "/agents", agent("pi-all", { tools: [ALL] }))).status, 201);
  assert.ok(((await api("GET", "/agents/pi-all")).body.mcp_pin?.fake?.tools ?? []).some((tool) => tool.name === "greet"), "pi's wildcard pins it");

  // By name it is refused as it always was.
  const named = await retried(api)("POST", "/agents", agent("codex-greet", { harness: "codex", tools: ["mcp:fake/greet"] }));
  assert.equal(named.status, 422, JSON.stringify(named.body));
  assert.match(JSON.stringify(named.body), NOT_ON_CODEX);
});

const ADD = { name: "add", description: "Add.", inputSchema: object({ a: { type: "number" } }) };
const GREET = { name: "greet", description: "Greets.", inputSchema: ODD };
const codex = (tools, options = {}) => blockersOf({}, { kind: "agentic", instructions: "Answer.", harness: "codex", tools, place: { mode: "runner" } }, {}, { offers: [{ id: "codex", available: true }], ...options });
const mcpOf = (server, listed) => (name) => (name === server ? listed : undefined);
const wildcardBlockers = (blockers) => blockers.filter((one) => one.tool === ALL);

test("blockersOf: a wildcard on codex is no blocker for a tool codex would retype when it lists another; one listing only such tools is refused, naming why", async () => {
  assert.deepEqual(wildcardBlockers(await codex([ALL], { mcp: mcpOf("fake", [ADD, GREET]) })), []);
  const only = wildcardBlockers(await codex([ALL], { mcp: mcpOf("fake", [GREET]) }));
  assert.equal(only.length, 1, JSON.stringify(only));
  assert.match(only[0].message, NOT_ON_CODEX);
  // By name: refused as before.
  assert.match(JSON.stringify(await codex(["mcp:fake/greet"], { mcp: mcpOf("fake", [ADD, GREET]) })), NOT_ON_CODEX);
});

test("blockersOf: a run's pin holding a tool its harness would now retype refuses the start, saying to save again", async () => {
  const refused = wildcardBlockers(await codex([ALL], { mcp: mcpOf("fake", [ADD, GREET]), mcpPinned: true }));
  assert.equal(refused.length, 1, JSON.stringify(refused));
  assert.match(refused[0].message, NOT_ON_CODEX);
  assert.match(refused[0].message, /save the agent again/i);
  assert.deepEqual(wildcardBlockers(await codex([ALL], { mcp: mcpOf("fake", [ADD]), mcpPinned: true })), [], "a pin without it starts");
});

test("blockersOf: a wildcard judges a meta tool at the server's saved address (a host-scoped one included)", async () => {
  // execute_action is a meta tool on klavis.ai alone (mcp-meta.ts): at that address no grant carries it.
  const exec = { name: "execute_action", description: "Run an action.", inputSchema: object({ action: { type: "string" } }) };
  const at = (url) => codex([ALL], { mcp: mcpOf("fake", [exec]), mcpUrl: (server) => (server === "fake" ? url : undefined) });
  assert.match(JSON.stringify(wildcardBlockers(await at("https://strata.klavis.ai/mcp"))), /lists no tool a grant can carry/);
  assert.deepEqual(wildcardBlockers(await at("https://mcp.example.test/mcp")), [], "elsewhere it is a tool like any other");
});

test("mcpPinOf: a wildcard leaves out what leaveOut names, pins the rest, and refuses when nothing is left; a tool by name is not its to leave out", () => {
  const source = (tools) => ({ server: (name) => (name === "s" ? { url: "https://mcp.example.test/mcp", tools } : undefined) });
  const retyped = harnessDrops({}, "codex");
  const leaveOut = (server, tool) => retyped(server, tool).length > 0;
  assert.deepEqual(mcpPinOf(["mcp:s/*"], source([ADD, GREET]), leaveOut).s.tools.map((tool) => tool.name), ["add"]);
  assert.deepEqual(mcpPinOf(["mcp:s/*"], source([ADD, GREET])).s.tools.map((tool) => tool.name), ["add", "greet"], "no leaveOut: every tool a grant carries");
  assert.throws(() => mcpPinOf(["mcp:s/*"], source([GREET]), leaveOut), /lists no tool a grant can carry/);
  assert.deepEqual(harnessDrops({}, "pi")("s", GREET), [], "pi takes it whole");
});
