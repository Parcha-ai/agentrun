import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import * as presence from "../dist/runner/presence.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const saved = "/agents/writer/runs";
const input = { content: "Write a summary." };
const section = "Use headings.";
const inline = {
  external: { source: "example", kind: "writer", id: "one", version: "1" },
  definition: { name: "Writer", instructions: "Answer.", skills: [], tools: [] },
};

test("a server token can attach operator text to one run for a caller without changing the agent or turn", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("writer"))).status, 201);
  for (const [path, extra] of [[saved, {}], ["/runs", inline]]) {
    const start = (fields) => api("POST", path, { ...extra, input, ...fields }, { "AgentRun-Caller": "reader" });
    const run = await start({ operator_system: section });
    assert.equal(run.status, 202, JSON.stringify(run.body.error));
    const launch = readLaunchBody((await store.runs.launch(run.body.run_id)).body);
    assert.equal(launch.operatorSystem, section);
    assert.deepEqual(launch.input, input);
    const plain = await start({});
    assert.equal(plain.status, 202);
    assert.equal(readLaunchBody((await store.runs.launch(plain.body.run_id)).body).operatorSystem, undefined);
    assert.equal((await start({ operator_system: 42 })).status, 422);
  }
  assert.equal((await api("GET", "/capabilities")).body.features.operator_system, true);
  assert.equal((await api("POST", "/agents", agent("other", { operator_system: section }))).status, 422);
});

test("a console key or session may start ordinary runs but cannot set operator text on either create route", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const headers = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const made = await session("POST", "/settings/api-keys", { name: "app" }, headers);
  assert.equal(made.status, 201);
  assert.equal((await server.api("POST", "/agents", agent("writer"))).status, 201);
  for (const auth of [headers, { authorization: `Bearer ${made.body.api_key}` }]) {
    for (const [path, extra] of [[saved, {}], ["/runs", inline]]) {
      const start = (fields) => session("POST", path, { ...extra, input, ...fields }, auth);
      assert.equal((await start({ operator_system: section })).status, 403);
      assert.equal((await start({})).status, 202);
    }
  }
});

test("an incompatible runner keeps operator text unavailable without preventing an ordinary start", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await api("POST", "/agents", agent("writer"));
  const register = (version) => store.runners.put({ runner: "worker", incarnation: "worker", refused: null, slots: 1, version });
  await register("0.1.0-beta.734");
  assert.equal((await api("GET", "/capabilities")).body.features.operator_system, false);
  assert.equal((await api("POST", saved, { input, operator_system: section })).status, 503);
  assert.equal((await api("POST", saved, { input })).status, 202);
  await register(presence.OPERATOR_SYSTEM_FLOOR);
  assert.equal((await api("GET", "/capabilities")).body.features.operator_system, true);
  assert.equal((await api("POST", saved, { input, operator_system: section })).status, 202);
});

test("a shared release number below the operator floor cannot stand in for an exact canary build", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await api("POST", "/agents", agent("writer"));
  const version = "0.1.0-beta.83";
  await store.runners.put({ runner: "worker", incarnation: "worker", refused: null, slots: 1, version });
  const start = await api("POST", saved, { input, operator_system: section });
  assert.equal(start.status, 503);
  assert.match(start.body.error.message, /operator_system/);
  assert.ok(start.body.error.message.includes(presence.OPERATOR_SYSTEM_FLOOR));
  assert.equal((await api("GET", "/capabilities")).body.features.operator_system, false);
  assert.equal(presence.knowsOperatorSystem(version, version), false);
  const canary = "0.1.0-canary.7.gabc1234";
  assert.equal(presence.knowsOperatorSystem(canary, canary), true);
  assert.equal(presence.knowsOperatorSystem(canary, "0.1.0-canary.8.gdef5678"), false);
  assert.equal(presence.knowsOperatorSystem(null, canary), false);
});
