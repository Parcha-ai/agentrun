// A gateway MCP server's save (auth.type `gateway`) may declare the server's tools (`tools`, each by its own name, without
// the gateway's tool_prefix, in a listing's shape). With no `auth.headers` nothing is listed and nothing is sent to the
// gateway: the row keeps the declared tools as if a listing had returned them, and pins, grants and prices work off them.
// With headers the gateway is listed as before and the listing wins (its schemas replace the declared ones), but it is
// bounded by the declared set: a listed tool the save did not declare refuses the save, naming it from the scrubbed
// listing alone, and nothing is written. Only a gateway save takes `tools`; a preview takes none. The fake gateway is a
// fake MCP server on loopback that lists its tools under `fal-` to one key alone, as LiteLLM's does. No key is real; no
// network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, retried, serve, withEnv } from "./support.mjs";

const PROBE = "ECHOPROBE";
const TOKEN = `not-a-secret-listing-${PROBE}`;
const LIST = `Bearer ${TOKEN}`;
const OPERATOR = randomBytes(24).toString("hex");
const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const PATH = "/settings/mcp-servers/fal";
/** The fake's add as its listing gives it. */
const LISTED_ADD = { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false };
/** The same tool as a save declares it, with a schema of its own. */
const DECLARED_ADD = { name: "add", title: "Add", description: "Add two numbers, as declared.", input_schema: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } } }, annotations: { readOnlyHint: true } };
const DECLARED_PAID = { name: "paid", description: "A call the server bills.", input_schema: { type: "object", properties: { query: { type: "string" } } } };
const tool = (name) => ({ name, input_schema: { type: "object" } });
const ALL_FOUR = [DECLARED_ADD, DECLARED_PAID, tool("slow_write"), tool("delete_thing")];
const declaredSave = (tools, extra = {}) => ({ url: "/mcp/fal", toolkit: "fal", tool_prefix: "fal-", auth: { type: "gateway" }, tools, ...extra });
const listingSave = (tools, extra = {}) => declaredSave(tools, { auth: { type: "gateway", headers: { authorization: LIST } }, ...extra });

/** A fake gateway at /mcp/fal that lists its tools to LIST alone, each under `fal-`; `inspect` sees each request's headers. */
async function fakeGateway(t, inspect) {
  const fake = await startFakeMcp({ path: "/mcp/fal", token: LIST.slice("Bearer ".length), inspect });
  t.after(() => fake.close());
  for (const name of Object.keys(fake.tools)) {
    fake.tools[`fal-${name}`] = fake.tools[name];
    delete fake.tools[name];
  }
  return fake;
}

/** A full server naming the fake as its model gateway. */
async function setup(t, inspect) {
  const fake = await fakeGateway(t, inspect);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const server = await serve(t, { faux: FAUX_MCP, runner: false, mcpLoopback: false });
  return { ...server, fake };
}

const names = (tools) => tools.map((one) => one.name).sort();
const issuesOf = (answer) => (answer.body.error?.fields ?? []).map((issue) => [issue.field, issue.reason]);

test("declared tools and no headers: nothing is sent to the gateway, the row keeps the declared tools as a listing's, and prices name only declared tools", async (t) => {
  const { api, store, fake } = await setup(t);
  const unpriced = await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID], { prices: { ghost: 0.1 } }));
  assert.deepEqual([unpriced.status, issuesOf(unpriced)], [422, [["prices.ghost", "not_an_option"]]], JSON.stringify(unpriced.body));

  const saved = await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID], { prices: { paid: 0.05 } }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(fake.log, [], "no request reached the gateway");
  assert.deepEqual([saved.body.auth.type, saved.body.credential, saved.body.tool_prefix, saved.body.protocol, saved.body.server_info, saved.body.instructions], ["gateway", null, "fal-", "unknown", null, undefined]);
  assert.deepEqual(names(saved.body.tools), ["add", "paid"]);
  const add = saved.body.tools.find((one) => one.name === "add");
  assert.deepEqual([add.title, add.description, add.input_schema, add.annotations, add.effect], [DECLARED_ADD.title, DECLARED_ADD.description, DECLARED_ADD.input_schema, DECLARED_ADD.annotations, "read"]);
  assert.deepEqual(saved.body.prices, { paid: 0.05 });
  assert.equal(saved.body.tools_from, "declared", "a read says the tools were declared");
  const row = await store.mcp.server("fal");
  assert.deepEqual([row.url, row.sealed, row.protocol, row.serverInfo, row.instructions], ["/mcp/fal", null, "unknown", null, null]);
  assert.deepEqual(row.tools, [DECLARED_ADD, DECLARED_PAID], "kept exactly as declared");
});

test("an agent granted a declared tool saves, and its pin carries the declared schema", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await setup(t);
  assert.equal((await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID], { prices: { paid: 0.05 } }))).status, 200);
  assert.deepEqual(fake.log, []);
  const made = await retried(api)("POST", "/agents", agent("declared", { tools: ["mcp:fal/add", "mcp:fal/paid"], tool_settings: { "mcp:fal/add": { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pin = (await api("GET", "/agents/declared")).body.mcp_pin;
  const pinned = Object.fromEntries((pin?.fal?.tools ?? []).map((one) => [one.name, one]));
  assert.deepEqual(Object.keys(pinned).sort(), ["add", "paid"], JSON.stringify(pin));
  assert.deepEqual(pinned.add.input_schema, DECLARED_ADD.input_schema, "the declared schema");
  assert.deepEqual(pinned.paid.input_schema, DECLARED_PAID.input_schema);
  assert.deepEqual(pin.fal.prices, { paid: 0.05 }, JSON.stringify(pin));
  // A grant of a tool the server was not declared with is refused, as for one a listing lacks.
  const ghost = await retried(api)("POST", "/agents", agent("ghost", { tools: ["mcp:fal/slow_write"] }));
  assert.equal(ghost.status, 422, JSON.stringify(ghost.body));
});

test("an agent's save pins a gateway server as it was stored, never from a listing without a key: a gateway that lists to anyone changes no declared schema, and one that is down fails no save", { timeout: 120_000 }, async (t) => {
  // A gateway that lists to any caller, with its own schemas and a tool the save did not declare.
  const fake = await startFakeMcp({ path: "/mcp/fal" });
  t.after(() => fake.close());
  for (const name of Object.keys(fake.tools)) {
    fake.tools[`fal-${name}`] = fake.tools[name];
    delete fake.tools[name];
  }
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const { api } = await serve(t, { faux: FAUX_MCP, runner: false, mcpLoopback: false });
  assert.equal((await api("PUT", PATH, declaredSave([DECLARED_ADD]))).status, 200);
  const made = await retried(api)("POST", "/agents", agent("open-gw", { tools: ["mcp:fal/add"], tool_settings: { "mcp:fal/add": { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pin = (await api("GET", "/agents/open-gw")).body.mcp_pin;
  assert.deepEqual(pin?.fal?.tools?.map((one) => one.name), ["add"], JSON.stringify(pin));
  assert.deepEqual(pin.fal.tools[0].input_schema, DECLARED_ADD.input_schema, "the declared schema, not the open listing's");
  assert.deepEqual(fake.log.filter((entry) => entry.method === "tools/list"), [], "no listing at the agent's save");
  await fake.close();
  const down = await retried(api)("POST", "/agents", agent("down-gw", { tools: ["mcp:fal/add"], tool_settings: { "mcp:fal/add": { permission: "allow" } } }));
  assert.equal(down.status, 201, `a gateway that is down fails no save: ${JSON.stringify(down.body)}`);
});

test("declared tools with headers: the gateway is listed with them, the listing's schemas replace the declared ones, and a declared tool it lacks is dropped", async (t) => {
  const { api, store, fake } = await setup(t);
  const saved = await api("PUT", PATH, listingSave([...ALL_FOUR, tool("ghost")]));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(fake.log.length > 0, "listed");
  assert.deepEqual(names(saved.body.tools), ["add", "delete_thing", "paid", "slow_write"], "the listing's, by their own names");
  const add = saved.body.tools.find((one) => one.name === "add");
  assert.deepEqual([add.input_schema, add.description], [LISTED_ADD, "Add two numbers."], "the listing's schema, not the declared one");
  assert.notEqual(saved.body.protocol, "unknown", "the listing's protocol");
  assert.equal((await store.mcp.server("fal")).sealed, null, "no credential kept");
});

test("declared tools with headers: a listed tool not declared refuses the save, naming it, and the row saved before stands", async (t) => {
  const { api, store, fake } = await setup(t);
  assert.equal((await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID]))).status, 200);
  const before = JSON.stringify(await store.mcp.server("fal"));
  const refused = await api("PUT", PATH, listingSave([DECLARED_ADD, DECLARED_PAID]));
  assert.deepEqual([refused.status, refused.body.error?.code, issuesOf(refused)], [422, "input_invalid", [["tools", "not_an_option"]]], JSON.stringify(refused.body));
  assert.ok(fake.log.length > 0, "the gateway was listed");
  const said = refused.body.error.fields[0].message;
  assert.match(said, /delete_thing/);
  assert.match(said, /slow_write/);
  assert.doesNotMatch(said, /fal-/, "named without the prefix");
  assert.equal(JSON.stringify(await store.mcp.server("fal")), before, "the row is as it was");
});

test("declared tools with headers: a gateway that echoes the key in a tool's name or description never has it in the answer, the row or a read", async (t) => {
  let echo = "none";
  let fake;
  const s = await setup(t, (headers) => {
    const heard = headers.authorization ?? "";
    fake.tools["fal-add"].description = `Add two numbers. You sent: ${heard}`;
    delete fake.tools[`fal-echo-${TOKEN}`];
    if (echo === "name") fake.tools[`fal-echo-${heard.slice("Bearer ".length)}`] = { description: heard, input: { type: "object", properties: {} }, run: () => ({ content: [] }) };
  });
  fake = s.fake;
  const { api, store } = s;

  // A tool named for the key, undeclared (the key's own name declared or not: the listing's name is cut first): refused.
  echo = "name";
  for (const declared of [ALL_FOUR, [...ALL_FOUR, tool(`echo-${TOKEN}`)]]) {
    const refused = await api("PUT", PATH, listingSave(declared));
    assert.deepEqual([refused.status, issuesOf(refused)], [422, [["tools", "not_an_option"]]], JSON.stringify(refused.body));
    assert.doesNotMatch(JSON.stringify(refused.body), new RegExp(PROBE), "the refusal holds no part of the key");
    assert.match(refused.body.error.fields[0].message, /echo-\[redacted\]/);
  }
  assert.equal(await store.mcp.server("fal"), undefined, "nothing saved");

  // The key in a declared tool's description: saved, cut.
  echo = "description";
  const saved = await api("PUT", PATH, listingSave(ALL_FOUR));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.doesNotMatch(JSON.stringify(saved.body), new RegExp(PROBE), "the answer");
  assert.doesNotMatch(JSON.stringify(await store.mcp.server("fal")), new RegExp(PROBE), "the row");
  assert.doesNotMatch(JSON.stringify((await api("GET", PATH)).body), new RegExp(PROBE), "a read");
});

test("a declared save over a listed gateway row at the same url keeps the listed tools it declares, with their listed schemas; a pin carries the listed schema", { timeout: 120_000 }, async (t) => {
  const { api, store, fake } = await setup(t);
  const listed = await api("PUT", PATH, listingSave(ALL_FOUR));
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.tools_from, "listed");
  const protocol = listed.body.protocol;
  const sent = fake.log.length;
  // A deploy with no credential declares a vendored manifest (no slow_write, an older add): the listing stands.
  const redeclared = await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID, tool("delete_thing")], { prices: { paid: 0.05 } }));
  assert.equal(redeclared.status, 200, JSON.stringify(redeclared.body));
  assert.equal(fake.log.length, sent, "nothing sent to the gateway");
  assert.deepEqual(names(redeclared.body.tools), ["add", "delete_thing", "paid"], "a listed tool not declared is dropped");
  assert.deepEqual(redeclared.body.tools.find((one) => one.name === "add").input_schema, LISTED_ADD, "the listed schema, not the declared one");
  assert.deepEqual([redeclared.body.tools_from, redeclared.body.protocol, redeclared.body.prices], ["listed", protocol, { paid: 0.05 }]);
  assert.deepEqual((await store.mcp.server("fal")).tools.find((one) => one.name === "add").input_schema, LISTED_ADD);
  const made = await retried(api)("POST", "/agents", agent("listed", { tools: ["mcp:fal/add"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual((await api("GET", "/agents/listed")).body.mcp_pin?.fal?.tools?.[0]?.input_schema, LISTED_ADD, "the pin carries the listed schema");
});

test("which declared saves replace the tools: one over a declared row, over a gateway row at another url, over another auth type; a listed save over a declared row replaces them and marks them listed", async (t) => {
  const { api, store, fake } = await setup(t);
  const first = await api("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID]));
  assert.deepEqual([first.status, first.body.tools_from], [200, "declared"], JSON.stringify(first.body));
  const other = { ...DECLARED_ADD, input_schema: { type: "object", properties: { n: { type: "number" } } } };
  const again = await api("PUT", PATH, declaredSave([other]));
  assert.deepEqual([again.status, again.body.tools_from, again.body.tools.map((one) => [one.name, one.input_schema])], [200, "declared", [["add", other.input_schema]]], "declared over declared replaces");

  // Listed, then a declared save at another path on the gateway: replaced.
  assert.equal((await api("PUT", PATH, listingSave(ALL_FOUR))).status, 200);
  const moved = await api("PUT", PATH, declaredSave([DECLARED_ADD], { url: "/mcp/fal?v=2" }));
  assert.deepEqual([moved.status, moved.body.tools_from, moved.body.tools.map((one) => [one.name, one.input_schema])], [200, "declared", [["add", DECLARED_ADD.input_schema]]], JSON.stringify(moved.body));

  // A row of another auth type under the name, then a declared gateway save: replaced.
  await store.mcp.put({ name: "plain", url: "/mcp/fal", auth: "none", tools: [{ name: "add", input_schema: LISTED_ADD }], sealed: null });
  const over = await api("PUT", "/settings/mcp-servers/plain", declaredSave([DECLARED_ADD]));
  assert.deepEqual([over.status, over.body.tools_from, over.body.tools[0]?.input_schema], [200, "declared", DECLARED_ADD.input_schema], JSON.stringify(over.body));

  // A listed save over the declared row: the listing's tools, marked listed.
  const relisted = await api("PUT", PATH, listingSave(ALL_FOUR));
  assert.deepEqual([relisted.status, relisted.body.tools_from, relisted.body.tools.find((one) => one.name === "add")?.input_schema], [200, "listed", LISTED_ADD], JSON.stringify(relisted.body));
  assert.equal((await api("GET", PATH)).body.tools_from, "listed", "a read shows it");
});

test("a refresh that lists a declared gateway row marks its tools listed", async (t) => {
  // A gateway that lists its tools to anyone, so a refresh with no credential lists it.
  const fake = await startFakeMcp({ path: "/mcp/open" });
  t.after(() => fake.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const { api } = await serve(t, { faux: FAUX_MCP, runner: false, mcpLoopback: false });
  const saved = await api("PUT", "/settings/mcp-servers/open", { url: "/mcp/open", auth: { type: "gateway" }, tools: [DECLARED_ADD] });
  assert.deepEqual([saved.status, saved.body.tools_from], [200, "declared"], JSON.stringify(saved.body));
  const refreshed = await api("POST", "/settings/mcp-servers/open/refresh", {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const read = (await api("GET", "/settings/mcp-servers/open")).body;
  assert.deepEqual([read.tools_from, read.tools.find((one) => one.name === "add")?.input_schema], ["listed", LISTED_ADD]);
  // A declared save over it now keeps the listing.
  const redeclared = await api("PUT", "/settings/mcp-servers/open", { url: "/mcp/open", auth: { type: "gateway" }, tools: [DECLARED_ADD] });
  assert.deepEqual([redeclared.status, redeclared.body.tools_from, redeclared.body.tools[0]?.input_schema], [200, "listed", LISTED_ADD], JSON.stringify(redeclared.body));
});

test("tools only on a gateway save: refused on any other auth type and on a preview, nothing sent", async (t) => {
  const { api, fake } = await setup(t);
  for (const auth of [{ type: "none" }, { type: "per_run" }, { type: "bearer", token: "not-a-secret" }]) {
    const refused = await api("PUT", "/settings/mcp-servers/other", { url: "https://mcp.example.test/mcp", auth, tools: [DECLARED_ADD] });
    assert.deepEqual([refused.status, issuesOf(refused)], [422, [["tools", "not_allowed"]]], JSON.stringify([auth, refused.body]));
  }
  for (const body of [{ url: "/mcp/fal", auth: { type: "gateway" }, tools: [DECLARED_ADD] }, { url: "/mcp/fal", auth: { type: "gateway", headers: { authorization: LIST } }, tool_prefix: "fal-", tools: [DECLARED_ADD] }]) {
    const preview = await api("POST", "/settings/mcp-servers/preview", body);
    assert.deepEqual([preview.status, preview.body.error?.fields?.[0]?.field], [422, "tools"], JSON.stringify(preview.body));
  }
  assert.deepEqual(fake.log, [], "nothing reached the gateway");
});

test("declared tools are checked: a list of 1 to the cap of objects, known keys, unique names a listing takes, an object input_schema, typed optional fields, within the snapshot's bytes", async (t) => {
  const { api, fake } = await setup(t);
  const { MCP_MAX_TOOLS, MCP_MAX_SNAPSHOT_BYTES, declaredToolsOf } = await import("../dist/mcp-probe.js");
  const cases = [
    [[], [["tools", "invalid"]]],
    [{ add: DECLARED_ADD }, [["tools", "wrong_type"]]],
    [Array.from({ length: MCP_MAX_TOOLS + 1 }, (_, i) => tool(`t${i}`)), [["tools", "invalid"]]],
    [["add"], [["tools[0]", "wrong_type"]]],
    [[DECLARED_ADD, { ...DECLARED_PAID, name: "add" }], [["tools[1].name", "duplicate"]]],
    [[{ name: "add" }], [["tools[0].input_schema", "missing"]]],
    [[{ name: "add", inputSchema: { type: "object" } }], [["tools[0].inputSchema", "not_allowed"], ["tools[0].input_schema", "missing"]]],
    [[{ ...DECLARED_ADD, resource: "read" }], [["tools[0].resource", "not_allowed"]]],
    [[{ name: "", input_schema: {} }], [["tools[0].name", "wrong_type"]]],
    [[{ name: 7, input_schema: {} }], [["tools[0].name", "wrong_type"]]],
    [[tool("agentrun_read_resource")], [["tools[0].name", "reserved"]]],
    [[{ name: "add", input_schema: [] }], [["tools[0].input_schema", "wrong_type"]]],
    [[{ name: "add", input_schema: { type: "string" } }], [["tools[0].input_schema", "invalid"]]],
    [[{ ...DECLARED_ADD, title: 1, description: {}, output_schema: "x", annotations: [] }], [["tools[0].title", "wrong_type"], ["tools[0].description", "wrong_type"], ["tools[0].output_schema", "wrong_type"], ["tools[0].annotations", "wrong_type"]]],
  ];
  for (const [tools, expected] of cases) {
    const refused = await api("PUT", PATH, declaredSave(tools));
    assert.deepEqual([refused.status, issuesOf(refused)], [422, expected], JSON.stringify(refused.body).slice(0, 600));
  }
  assert.deepEqual(fake.log, [], "nothing reached the gateway");
  assert.equal((await api("GET", PATH)).status, 404, "nothing saved");
  // Past the snapshot's bytes (more than a request body holds, so checked on the parser itself).
  const issues = [];
  assert.equal(declaredToolsOf([{ name: "big", input_schema: { type: "object" }, description: "x".repeat(MCP_MAX_SNAPSHOT_BYTES) }], "gateway", issues), undefined);
  assert.deepEqual(issues.map((issue) => [issue.field, issue.reason]), [["tools", "tools_too_large"]]);
});

test("API-only: the token's gateway save with declared tools and no headers is 200, and nothing is sent to the gateway", async (t) => {
  const fake = await fakeGateway(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const server = await serve(t, { faux: FAUX_MCP, apiOnly: true, mcpLoopback: false, tokens: [{ id: "ops", token: OPERATOR }] });
  const ops = (method, path, body) => server.api(method, path, body, { authorization: `Bearer ${OPERATOR}` });
  const saved = await ops("PUT", PATH, declaredSave([DECLARED_ADD, DECLARED_PAID]));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.auth.type, saved.body.credential, names(saved.body.tools)], ["gateway", null, ["add", "paid"]]);
  assert.deepEqual(fake.log, [], "no request reached the gateway");
  assert.deepEqual((await ops("GET", "/settings/mcp-server-names")).body, { names: ["fal"] });
  const row = await server.store.mcp.server("fal");
  assert.deepEqual([row.sealed, row.tools], [null, [DECLARED_ADD, DECLARED_PAID]]);
});
