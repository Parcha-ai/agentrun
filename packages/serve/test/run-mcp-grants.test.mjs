import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const path = "/agents/coder/runs";
const input = { content: "Check the build." };
const pane = { input, pane: "codex" };
const grants = [{ server: "calc", tools: ["add"] }];
const boxKey = "fake-pane-computer";
const computer = { kind: "sandbox", provider: "e2b" };

async function install(t, options = {}) {
  withEnv(t, {
    AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: boxKey, E2B_API_KEY: boxKey,
  }, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const server = await serve(t, { runner: false, ...options });
  const made = await server.api("POST", "/agents", agent("coder", { computer }));
  assert.equal(made.status, 201, JSON.stringify(made.body.error));
  return server;
}

test("mcp_grants is advertised for saved pane starts only", async (t) => {
  const { api } = await install(t);
  assert.equal((await api("GET", "/capabilities")).body.features.run_mcp_grants, true);
  const { schemas } = (await api("GET", "/openapi.json")).body.components;
  assert.equal(schemas.Features.properties.run_mcp_grants.type, "boolean");
  const grant = schemas.RunCreate.properties.mcp_grants.items;
  assert.deepEqual(grant.required, ["server"]);
  assert.equal(grant.additionalProperties, false);
  assert.equal(grant.properties.tools.items.type, "string");
  assert.equal(schemas.RunCreateInline.properties.mcp_grants, undefined);
  assert.equal(schemas.MessageCreate.properties.mcp_grants, undefined);
});

test("mcp_grants rejects a member key and a console session before checking the named servers", async (t) => {
  const server = await install(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const headers = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const made = await session("POST", "/settings/api-keys", { name: "member" }, headers);
  assert.equal(made.status, 201);
  for (const auth of [{ authorization: `Bearer ${made.body.api_key}` }, headers]) {
    for (const mcp_grants of [grants, []]) {
      const refused = await session("POST", path, { ...pane, mcp_grants }, auth);
      assert.deepEqual([refused.status, refused.body.error?.code], [403, "forbidden"]);
      assert.match(refused.body.error.message, /server token.*mcp_grants/);
    }
  }
  assert.equal((await server.store.runs.list({})).length, 0);
});

test("mcp_grants rejects a non-pane start and an inline start, even with a server token", async (t) => {
  const { api, store } = await install(t);
  const inline = { external: { source: "example", kind: "project", id: "alpha", version: "1" },
    definition: { name: "Writer", instructions: "Answer.", tools: [], skills: [], computer } };
  for (const [url, body] of [[path, { input }], ["/runs", { ...pane, ...inline }]]) {
    const refused = await api("POST", url, { ...body, mcp_grants: grants });
    const issue = refused.body.error?.fields?.[0];
    assert.deepEqual([refused.status, refused.body.error?.code, issue?.field, issue?.reason], [422, "input_invalid", "mcp_grants", "not_allowed"]);
    assert.match(issue.message, /pane/);
  }
  assert.equal((await store.runs.list({})).length, 0);
  assert.equal((await api("POST", path, { input })).status, 202, "an ordinary run still starts");
});

test("mcp_grants refuses unknown servers, unknown tools, malformed lists and credentials before creating a run", async (t) => {
  const { api, store } = await install(t);
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/calc", { url: fake.url, auth: { type: "none" } })).status, 200);
  for (const [mcp_grants, field] of [
    [[...grants, { server: "absent" }], "mcp_grants[1].server"],
    [[{ server: "calc", tools: ["missing"] }], "mcp_grants[0].tools"],
    [[...grants, { server: "calc", tools: ["missing"] }], "mcp_grants[1].tools"],
    [{ server: "calc" }, "mcp_grants"],
    [[null], "mcp_grants[0]"],
    [[{}], "mcp_grants[0].server"],
    [[{ server: "another/calc" }], "mcp_grants[0].server"],
    [[{ server: "calc", tools: [] }], "mcp_grants[0].tools"],
    [[{ server: "calc", tools: "add" }], "mcp_grants[0].tools"],
    [[{ server: "calc", tools: ["add", "*"] }], "mcp_grants[0].tools[1]"],
    [[{ server: "calc", headers: { authorization: "must-stay-out" } }], "mcp_grants[0].headers"],
  ]) {
    const refused = await api("POST", path, { ...pane, mcp_grants });
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.fields?.[0]?.field], [422, "input_invalid", field]);
    assert.ok(!JSON.stringify(refused.body).includes("must-stay-out"));
  }
  assert.equal((await store.runs.list({})).length, 0);
});

test("mcp_grants stays on one run, participates in idempotency and cannot change a live pane", async (t) => {
  const { api, store } = await install(t);
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  const saved = "/settings/mcp-servers/calc";
  assert.equal((await api("PUT", saved, { url: fake.url, auth: { type: "none" } })).status, 200);
  const original = (await store.agents.get("coder")).currentRevision;
  const before = await store.agents.revision(original);
  const start = (mcp_grants, key) => api("POST", path, { ...pane, mcp_grants }, key ? { "idempotency-key": key } : {});
  const first = await start(grants, "start-one");
  assert.equal(first.status, 202, JSON.stringify(first.body.error));
  assert.deepEqual(await store.agents.revision(original), before);
  assert.equal((await store.agents.get("coder")).currentRevision, original);
  assert.equal((await start([{ server: "calc" }], "start-one")).body.error?.code, "idempotency_mismatch");
  assert.equal((await start([{ server: "calc" }])).status, 409, "a new start cannot broaden a live pane");
  assert.equal((await start()).status, 409, "an ordinary start cannot inherit another run's grants");
  assert.equal((await api("DELETE", saved)).status, 204);
  const replay = await start(grants, "start-one");
  assert.deepEqual([replay.status, replay.body.run_id], [202, first.body.run_id], "a replay needs no new grant check");
  assert.equal((await start(grants)).status, 422, "a fresh request checks the registry");
  assert.equal((await api("POST", `/runs/${first.body.run_id}/stop`, {})).status, 200);
  const plain = await start();
  assert.equal(plain.status, 202);
  assert.equal((await start()).body.run_id, plain.body.run_id, "ordinary pane joins still work");
  assert.equal((await api("PUT", saved, { url: fake.url, auth: { type: "none" } })).status, 200);
  const changed = await start(grants);
  assert.deepEqual([changed.status, changed.body.error?.code], [409, "agent_not_runnable"], "a new grant cannot be dropped on a join");
  assert.equal((await store.mcp.pin(plain.body.run_id)), undefined, "no change to the agent's pin");
});
