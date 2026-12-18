// An MCP server on the model gateway (auth.type `gateway`, mcp-gateway-auth.test.mjs) saved by an API-only server's
// token (AGENTRUN_API_ONLY=1). Its url can only be a path on the gateway the server names (AGENT_MODEL_BASE_URL), which
// already carries every model request, so the operator's MCP origins (AGENTRUN_API_ONLY_MCP_ORIGINS) need not list the
// gateway's: the token saves one whenever the server names a gateway, with headers that only list its tools now, and
// reads it back as it reads any server it saved. Everything else of the API-only MCP gate stands: a server of another
// auth type at an origin off the list is still refused, and a server with no gateway refuses a gateway save in words.
// The fake gateway is a fake MCP server on loopback that lists its tools under a prefix, as LiteLLM's does. No key, no
// network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { serve, withEnv } from "./support.mjs";

const { apiOnlyRefusal } = await import("../dist/api-only.js");

const LIST = `not-a-secret-${"gateway-listing-key-0001"}`;
const OTHER = `not-a-secret-${"gateway-other-key-0002"}`;
const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const PATH = "/settings/mcp-servers/fal";
const LISTED = "https://listed.example.test";
const SAVE = { url: "/mcp/fal", toolkit: "fal", tool_prefix: "fal-", auth: { type: "gateway", headers: { authorization: `Bearer ${LIST}` } } };

/** A fake gateway at /mcp/fal that lists its tools to LIST alone, each under `fal-`, keeping every Authorization sent. */
async function fakeGateway(t) {
  const sent = [];
  const fake = await startFakeMcp({ path: "/mcp/fal", token: (authorization) => (sent.push(authorization), authorization === `Bearer ${LIST}`) });
  t.after(() => fake.close());
  for (const name of Object.keys(fake.tools)) {
    fake.tools[`fal-${name}`] = fake.tools[name];
    delete fake.tools[name];
  }
  return { fake, sent, origin: new URL(fake.url).origin };
}

/** An API-only server whose MCP origins list LISTED alone (never the gateway's), naming the fake as its model gateway
 *  unless `gateway` is false; `ops` sends with its unscoped token, `w1` with the scoped one in workspace w1. */
async function setup(t, gw, { gateway = true } = {}) {
  // With no gateway, AGENT_MODEL_BASE_URL is unset (named, so withEnv clears it).
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(gateway ? { AGENT_MODEL_BASE_URL: gw.origin } : {}) }, ["AGENTRUN_SEAL_KEY", "AGENT_MODEL_BASE_URL"]);
  const server = await serve(t, { faux: FAUX_MCP, apiOnly: true, apiOnlyMcpOrigins: [LISTED], mcpLoopback: false, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });
  const as = (workspace) => (method, path, body) => server.api(method, path, body, { authorization: `Bearer ${workspace === undefined ? OPERATOR : SCOPED}`, ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }) });
  return { server, ops: as(undefined), w1: as("w1") };
}

const bareNames = (tools) => tools.map((tool) => tool.name).sort();

test("API-only with a model gateway: the token's gateway save of /mcp/fal, with a listing header and tool_prefix, is 200 at an origin the list does not name; its tools are recorded without the prefix and it reads back", async (t) => {
  const gw = await fakeGateway(t);
  const s = await setup(t, gw);
  const saved = await s.ops("PUT", PATH, SAVE);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.url, saved.body.auth.type, saved.body.credential, saved.body.toolkit, saved.body.tool_prefix], ["/mcp/fal", "gateway", null, "fal", "fal-"]);
  assert.deepEqual(bareNames(saved.body.tools), ["add", "delete_thing", "paid", "slow_write"], "by their own names");
  assert.ok(gw.sent.includes(`Bearer ${LIST}`), "listed with the header sent");
  assert.equal(JSON.stringify(saved.body).includes(gw.origin), false, "the gateway's address is never shown");
  assert.deepEqual((await s.ops("GET", "/settings/mcp-server-names")).body, { names: ["fal"] }, "the token's listing names it");
  assert.equal((await s.server.store.mcp.server("fal")).sealed, null, "no credential kept");

  // A workspace's token saves one too, and reads it back with the list and the read its workspace is served.
  const scoped = await s.w1("PUT", PATH, SAVE);
  assert.equal(scoped.status, 200, JSON.stringify(scoped.body));
  const read = await s.w1("GET", PATH);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual([read.body.url, read.body.auth.type, read.body.tool_prefix, bareNames(read.body.tools)], ["/mcp/fal", "gateway", "fal-", ["add", "delete_thing", "paid", "slow_write"]]);
  const list = await s.w1("GET", "/settings/mcp-servers");
  assert.deepEqual([list.status, list.body.servers?.map((one) => [one.name, one.url, one.tool_prefix])], [200, [["fal", "/mcp/fal", "fal-"]]], JSON.stringify(list.body));
});

test("API-only with a model gateway: the rest of the gate stands; a none save at an origin off the list is the refused route's 404, a bearer save the secret-write refusal, and neither reaches the address", async (t) => {
  const gw = await fakeGateway(t);
  const s = await setup(t, gw);
  const none = await s.ops("PUT", PATH, { url: gw.fake.url, auth: { type: "none" } });
  assert.deepEqual([none.status, none.body.error?.message], [404, apiOnlyRefusal(`/v2${PATH}`)], JSON.stringify(none.body));
  const bearer = await s.ops("PUT", PATH, { url: gw.fake.url, auth: { type: "bearer", token: OTHER } });
  assert.equal(bearer.status, 403, JSON.stringify(bearer.body));
  const perRunOff = await s.ops("PUT", PATH, { url: gw.fake.url, auth: { type: "per_run" } });
  assert.deepEqual([perRunOff.status, perRunOff.body.error?.message], [404, apiOnlyRefusal(`/v2${PATH}`)], "per_run still needs a listed origin");
  assert.deepEqual(gw.fake.log, [], "the address got nothing");
  assert.deepEqual((await s.ops("GET", "/settings/mcp-server-names")).body, { names: [] }, "nothing saved");
});

test("API-only with no model gateway: a gateway save is refused in words, under url, and nothing is sent", async (t) => {
  const gw = await fakeGateway(t);
  const s = await setup(t, gw, { gateway: false });
  const refused = await s.ops("PUT", PATH, SAVE);
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field, refused.body.error?.fields?.[0]?.reason], [422, "url", "not_allowed"], JSON.stringify(refused.body));
  assert.match(refused.body.error.fields[0].message, /AGENT_MODEL_BASE_URL is not set/);
  assert.deepEqual(gw.fake.log, [], "nothing sent");
  assert.deepEqual((await s.ops("GET", "/settings/mcp-server-names")).body, { names: [] });
});
