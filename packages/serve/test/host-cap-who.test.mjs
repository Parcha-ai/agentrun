// Who may name a run's cap in its host's own dollars (host_cap), at a run's start and at a raise: the server's own token
// alone, one that must name a workspace too, with or without the person it asks for. A key made in the console for an app,
// with or without a person's name, and the owner's session are refused, and nothing is written.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const host_cap = { usd: 12.34, rate: 1.7 };

test("an app's key, one that names a person and the owner's session are refused host_cap at a start and a raise, and nothing is written", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const { api, store } = server;
  const origin = `http://127.0.0.1:${server.port}`;
  const cookie = cookieOf(await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } }));
  const page = async (method, path, body) => {
    const answer = await call(server.port, { method, path: `/v2${path}`, headers: { cookie, origin, "content-type": "application/json" }, body });
    return { status: answer.status, body: answer.json };
  };
  const key = (await page("POST", "/settings/api-keys", { name: "billing app" })).body.api_key;
  assert.ok(key);
  assert.equal((await api("POST", "/agents", agent("asks"))).status, 201);
  const start = { input: { content: "hi" }, max_cost_usd: 6 };
  const run = (await api("POST", "/agents/asks/runs", start)).body.run_id;
  const written = async () => [(await api("GET", "/agents/asks/runs")).body.runs.length, (await store.commands(run, 0)).filter(({ kind }) => kind === "raise").length];
  const before = await written();
  const callers = {
    "an app's key": (method, path, body) => api(method, path, body, { authorization: `Bearer ${key}` }),
    "the owner's session": page,
  };
  for (const [who, ask] of Object.entries(callers)) {
    for (const [method, path, body] of [["POST", "/agents/asks/runs", { ...start, host_cap }], ["PATCH", `/runs/${run}`, { max_cost_usd: 7, host_cap }]]) {
      const answer = await ask(method, path, body);
      assert.deepEqual([answer.status, answer.body.error?.code], [403, "forbidden"], `${who}, ${method}: ${JSON.stringify(answer.body)}`);
      assert.match(answer.body.error.message, /host_cap/);
    }
    assert.deepEqual(await written(), before, who);
  }
  // An app's key that names a person is refused for the name, before its body is read.
  for (const [method, path, body] of [["POST", "/agents/asks/runs", { ...start, host_cap }], ["PATCH", `/runs/${run}`, { max_cost_usd: 7, host_cap }]]) {
    const answer = await api(method, path, body, { authorization: `Bearer ${key}`, "agentrun-caller": "someone" });
    assert.deepEqual([answer.status, answer.body.error?.code], [400, "bad_request"], JSON.stringify(answer.body));
    assert.deepEqual(await written(), before);
  }
  // The field is what is refused: each of them raises the cap without it.
  let cap = 7;
  for (const [who, ask] of Object.entries(callers)) assert.equal((await ask("PATCH", `/runs/${run}`, { max_cost_usd: cap++ })).status, 200, who);
});

test("the backend's own token, which must name a workspace, sends host_cap at a start and a raise", { timeout: 120_000 }, async (t) => {
  const [operator, scoped] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const { baseUrl, store } = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: operator }, { id: "v2", token: scoped }], workspaceTokens: ["v2"] });
  const send = client(baseUrl, scoped);
  const api = (method, path, body) => send(method, path, body, { "agentrun-workspace": "team:one" });
  const made = await api("POST", "/agents", agent("asks"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await api("POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "hi" }, max_cost_usd: 6, host_cap });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  const raised = await api("PATCH", `/runs/${run.body.run_id}`, { max_cost_usd: 7, host_cap: { usd: 20, rate: 1.7 } });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  const raises = async (id) => (await store.commands(id, 0)).filter(({ kind }) => kind === "raise").map(({ body }) => body.host_cap);
  assert.deepEqual(await raises(run.body.run_id), [{ usd: 20, rate: 1.7 }]);
  // The same token for a person it names.
  assert.equal((await api("GET", "/capabilities")).body.budgets.host_cap_with_caller, true);
  const asked = (method, path, body) => send(method, path, body, { "agentrun-workspace": "team:one", "agentrun-caller": "someone" });
  const theirs = await asked("POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "hi" }, max_cost_usd: 6, host_cap });
  assert.ok(theirs.status < 300, JSON.stringify(theirs.body));
  const more = await asked("PATCH", `/runs/${theirs.body.run_id}`, { max_cost_usd: 7, host_cap: { usd: 20, rate: 1.7 } });
  assert.equal(more.status, 200, JSON.stringify(more.body));
  assert.deepEqual(await raises(theirs.body.run_id), [{ usd: 20, rate: 1.7 }]);
  // A run exports once it has ended.
  const claim = await store.claim(theirs.body.run_id, "runner-test", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: Date.now() });
  for (const path of ["", "/timeline", "/export"]) {
    const read = await asked("GET", `/runs/${theirs.body.run_id}${path}`);
    assert.equal(read.status, 200, path);
    assert.doesNotMatch(JSON.stringify(read.body), /host_cap|hostCap|12\.34/, path);
  }
});

test("an agent's definition takes no host_cap, at its create and at an edit, and the refusal names the field", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  const refused = async (method, path, body, field) => {
    const answer = await api(method, path, body);
    assert.equal(answer.status, 422, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.error.fields.map(({ field, reason }) => [field, reason]), [[field, "not_allowed"]], `${method} ${field}`);
  };
  await refused("POST", "/agents", agent("asks", { host_cap }), "definition.host_cap");
  await refused("POST", "/agents", { ...agent("asks"), host_cap }, "host_cap");
  assert.equal((await api("GET", "/agents/asks")).status, 404);
  assert.equal((await api("POST", "/agents", agent("asks"))).status, 201);
  await refused("PUT", "/agents/asks/definition", agent("asks", { host_cap }), "definition.host_cap");
  await refused("PUT", "/agents/asks/definition", { ...agent("asks"), host_cap }, "host_cap");
});
