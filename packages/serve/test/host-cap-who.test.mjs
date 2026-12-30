// Who may name a run's cap in its host's own dollars (host_cap), at a run's start and at a raise: the server's own token
// alone, one that must name a workspace too. A person's request, a key made in the console for an app and the owner's
// session are refused, and nothing is written.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const host_cap = { usd: 12.34, rate: 1.7 };

test("a person's request, an app's key and the owner's session are refused host_cap at a start and a raise, and nothing is written", { timeout: 120_000 }, async (t) => {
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
    "a person's request": (method, path, body) => api(method, path, body, { "agentrun-caller": "someone" }),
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
  assert.deepEqual((await store.commands(run.body.run_id, 0)).filter(({ kind }) => kind === "raise").map(({ body }) => body.host_cap), [{ usd: 20, rate: 1.7 }]);
});
