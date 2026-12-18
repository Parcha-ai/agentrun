// A server token can opt a saved agent's pane into 1Password, including when it names the person it acts for.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { readLaunchBody, launchBody } from "../dist/run-launch.js";
import { openStore } from "../dist/store/index.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const paneMode = "token_in_box";
const optIn = { "AgentRun-OnePassword": paneMode };
const pane = { input: { content: "" }, pane: "pi" };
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

test("a Codex pane refuses the 1Password opt-in before creating a run and still starts without it", async (t) => {
  const { api, store } = await panes(t);
  const codex = { ...pane, pane: "codex" };
  const refused = await api("POST", path, codex, optIn);
  assert.equal(refused.status, 422);
  assert.match(JSON.stringify(refused.body.error), /Codex.*1Password/);
  assert.equal((await store.runs.list({ agentId: "coder" })).length, 0);
  assert.equal((await api("POST", path, codex)).status, 202);
});

test("a server token with a caller opts a pane into 1Password and keeps the caller on the launch", async (t) => {
  const { api, store, tokenIds } = await panes(t);
  const started = await api("POST", path, pane, { ...optIn, "AgentRun-Caller": "user:writer" });
  assert.equal(started.status, 202, JSON.stringify(started.body.error));
  const launch = readLaunchBody((await store.runs.launch(started.body.run_id)).body);
  assert.equal(launch.tokenInBox, true);
  assert.equal(launch.caller, `token:${tokenIds[0]}/user:writer`);
});

test("a server token without a caller opts one pane into 1Password, keeps the flag on re-claim and cannot change a live pane by joining it", async (t) => {
  const { api, store, tokenIds } = await panes(t);
  const replay = { "Idempotency-Key": "pane-onepassword" };
  const start = (headers, body = pane) => api("POST", path, body, headers);
  const first = await start({ ...optIn, ...replay });
  assert.equal(first.status, 202, JSON.stringify(first.body.error));
  const stored = (await store.runs.launch(first.body.run_id)).body;
  assert.deepEqual(stored.onepassword, { token_in_box: true });
  assert.equal(readLaunchBody(stored).caller, `token:${tokenIds[0]}`);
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
  const replay = await api("POST", path, both, { ...headers, "AgentRun-Caller": "writer" });
  assert.equal(replay.body.run_id, first.body.run_id);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.equal((await api("POST", path, pane, optIn)).status, 409);
  assert.equal((await api("POST", path, both, optIn)).status, 409);
});

// Let an opted-in start win after the other request's live-pane lookup but before its insert.
async function raceForPane(t, headers) {
  let db, winner;
  const { api, store } = await panes(t, { openStore: async (options) => (db = await openStore(options)) });
  const create = db.runs.create;
  const attempt = t.mock.method(db.runs, "create", async (...args) => {
    winner = await api("POST", path, pane, optIn);
    return create(...args);
  }, { times: 1 });

  const reply = await api("POST", path, pane, headers);
  assert.equal(winner.status, 202);
  const runId = winner.body.run_id;
  await assert.rejects(attempt.mock.calls[0].result, { name: "PaneLive", runId });
  assert.equal(readLaunchBody((await store.runs.launch(runId)).body).tokenInBox, true);
  assert.deepEqual((await store.runs.list({ agentId: "coder" })).map((row) => row.id), [runId]);
  return { reply, runId };
}

test("a start that loses the pane race without opting into 1Password is refused", async (t) => {
  const { reply, runId } = await raceForPane(t, {});
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error.code, "agent_not_runnable");
  assert.match(reply.body.error.message, /1Password/);
  assert.equal(reply.headers.has("location"), false);
  assert.ok(!JSON.stringify(reply.body).includes(runId));
});

test("a start that loses the pane race with the same 1Password opt-in joins the winner", async (t) => {
  const { reply, runId } = await raceForPane(t, optIn);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.existing, true);
  assert.equal(reply.body.run_id, runId);
});

test("a console key or owner session cannot enable the pane token, even on a replay", async (t) => {
  const server = await panes(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const session = client(server.baseUrl, null);
  const page = { origin, cookie: cookieOf(setup) };
  const key = await session("POST", "/settings/api-keys", { name: "app" }, page);
  assert.equal(key.status, 201);
  const replay = { "Idempotency-Key": "authorized" };
  const headers = { ...optIn, ...replay };
  assert.equal((await server.api("POST", path, pane, headers)).status, 202);
  const auth = { authorization: `Bearer ${key.body.api_key}` };
  await t.test("a console key cannot replay an opted-in run through the reserved onepassword body field", async () => {
    const body = { ...pane, onepassword: { token_in_box: true } };
    const refused = await session("POST", path, body, { ...auth, ...replay });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.run_id, undefined);
    assert.equal(refused.headers.get("idempotent-replayed"), null);
  });
  for (const credential of [auth, page]) {
    const refused = await session("POST", path, pane, { ...credential, ...headers });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.message, "Only a server token can set AgentRun-OnePassword.");
  }
  const named = await session("POST", path, pane, { ...auth, ...headers, "AgentRun-Caller": "user:writer" });
  assert.equal(named.status, 400);
  assert.match(named.body.error.message, /AgentRun-Caller/);
  assert.equal((await server.api("POST", path, pane, { ...headers, "AgentRun-Caller": "writer" })).status, 202);
});

test("a console launch session cannot enable the pane token", async (t) => {
  const server = await panes(t);
  const origin = `http://127.0.0.1:${server.port}`;
  const opened = await call(server.port, { method: "GET", path: `/?launch=${server.launchCode}` });
  const session = client(server.baseUrl, null);
  const refused = await session("POST", path, pane, { ...optIn, origin, cookie: cookieOf(opened) });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.message, "Only a server token can set AgentRun-OnePassword.");
  assert.equal((await server.store.runs.list({ agentId: "coder" })).length, 0);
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
