// Only a host starting a saved agent's pane may give that run's commands its 1Password connection.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { readLaunchBody, launchBody } from "../dist/run-launch.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const paneMode = "token_in_box";
const optIn = { "AgentRun-OnePassword": paneMode };
const pane = { input: { content: "" }, pane: "codex" };
const path = "/agents/coder/runs";
const fakeKey = "fixture-provider-credential-for-panes";

async function panes(t, options = {}) {
  withEnv(t, {
    AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_ARCHIL_REGION: "aws-us-east-1",
    ARCHIL_API_KEY: fakeKey, E2B_API_KEY: fakeKey, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
  }, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const server = await serve(t, { runner: false, ...options });
  for (const id of ["coder", "other"]) {
    const made = await server.api("POST", "/agents", agent(id, { computer: { kind: "sandbox", provider: "e2b" } }));
    assert.equal(made.status, 201, JSON.stringify(made.body.error));
  }
  return server;
}

test("an operator opts one pane into 1Password, keeps only the flag on re-claim and cannot change a live pane by joining it", async (t) => {
  const { api, store } = await panes(t);
  const replay = { "Idempotency-Key": "pane-onepassword" };
  const start = (headers, body = pane) => api("POST", path, body, headers);
  const first = await start({ ...optIn, ...replay });
  assert.equal(first.status, 202, JSON.stringify(first.body.error));
  const stored = (await store.runs.launch(first.body.run_id)).body;
  assert.deepEqual(stored.onepassword, { token_in_box: true });
  assert.deepEqual(launchBody(readLaunchBody(stored)).onepassword, stored.onepassword);
  for (const onepassword of [null, true, { token_in_box: "true" }, { token_in_box: true, other: true }]) {
    assert.equal(readLaunchBody({ ...stored, onepassword }), undefined);
  }
  const { pane: _pane, ...withoutPane } = stored;
  assert.equal(readLaunchBody(withoutPane), undefined);
  assert.deepEqual(stored.input, pane.input);
  assert.equal((await start({ ...optIn, ...replay })).body.run_id, first.body.run_id);
  assert.equal((await start(replay)).body.error.code, "idempotency_mismatch");
  assert.equal((await start(optIn)).body.existing, true);
  for (const body of [pane, { ...pane, labels: { kind: "demo" } }]) {
    assert.equal((await start({}, body)).body.error.code, "agent_not_runnable");
  }

  const other = "/agents/other/runs";
  const plain = await api("POST", other, pane);
  assert.equal(plain.status, 202);
  assert.equal((await store.runs.launch(plain.body.run_id)).body.onepassword, undefined);
  assert.equal((await api("POST", other, pane, optIn)).body.error.code, "agent_not_runnable");
  assert.equal((await api("POST", other, pane)).body.run_id, plain.body.run_id);
});

test("a pane with both 1Password and MCP grants keeps both on replay and refuses either kind of fresh join", async (t) => {
  const { api, store } = await panes(t);
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/calc", { url: fake.url, auth: { type: "none" } })).status, 200);
  const both = { ...pane, mcp_grants: [{ server: "calc", tools: ["add"] }] };
  const headers = { ...optIn, "Idempotency-Key": "pane-access" };
  const first = await api("POST", path, both, headers);
  assert.equal(first.status, 202, JSON.stringify(first.body.error));
  const launch = readLaunchBody((await store.runs.launch(first.body.run_id)).body);
  assert.equal(launch.tokenInBox, true);
  assert.ok(launch.paneMcpPin);
  assert.equal((await api("POST", path, both, headers)).body.run_id, first.body.run_id);
  assert.equal((await api("POST", path, both, { ...headers, "AgentRun-Caller": "writer" })).status, 403);
  assert.equal((await api("POST", path, pane, optIn)).status, 409);
  assert.equal((await api("POST", path, both, optIn)).status, 409);
});

test("a console key, page session or delegated request cannot enable the pane token, even on a replay", async (t) => {
  const server = await panes(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const session = client(server.baseUrl, null);
  const page = { origin, cookie: cookieOf(setup) };
  const key = await session("POST", "/settings/api-keys", { name: "app" }, page);
  assert.equal(key.status, 201);
  const headers = { ...optIn, "Idempotency-Key": "authorized" };
  assert.equal((await server.api("POST", path, pane, headers)).status, 202);
  for (const auth of [page, { authorization: `Bearer ${key.body.api_key}` }]) {
    assert.equal((await session("POST", path, pane, { ...auth, ...headers })).status, 403);
  }
  assert.equal((await server.api("POST", path, pane, { ...headers, "AgentRun-Caller": "writer" })).status, 403);
});

test("1Password opt-in rejects non-panes, unknown header values and a flag smuggled into the body or definition", async (t) => {
  const { api, store } = await panes(t);
  const flag = { onepassword: { token_in_box: true } };
  assert.equal((await api("POST", path, { input: { content: "Hi" } }, optIn)).status, 422);
  assert.equal((await api("POST", "/runs", { ...pane, agent: agent("inline") }, optIn)).status, 422);
  for (const value of ["", "true", "token_in_box, token_in_box"]) {
    assert.equal((await api("POST", path, pane, { "AgentRun-OnePassword": value })).status, 422);
  }
  assert.equal((await api("POST", path, { ...pane, ...flag })).status, 422);
  assert.equal((await api("POST", "/agents", agent("third", flag))).status, 422);
  assert.equal((await store.runs.list({ agentId: "coder" })).length, 0);
});

test("an operator cannot add a service account to commands under a read-only shell policy", async (t) => {
  const { api, store } = await panes(t);
  const made = await api("POST", "/agents", agent("reviewer", {
    computer: { kind: "sandbox", provider: "e2b" }, tool_settings: { bash: { policy: "read-only" } },
  }));
  assert.equal(made.status, 201, JSON.stringify(made.body.error));
  const refused = await api("POST", "/agents/reviewer/runs", pane, optIn);
  assert.equal(refused.status, 422);
  assert.match(JSON.stringify(refused.body.error), /shell policy/);
  assert.equal((await store.runs.list({ agentId: "reviewer" })).length, 0);
});
