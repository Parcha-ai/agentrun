// A run create's `capacity` (POST /agents/{agent_id}/runs and POST /runs): the computers and browser sessions the run's
// account may hold at once, and the run's own browser sessions, the server's operator's alone, as `network` is. A request
// a server token opens outside any workspace names it, and it is kept on the run's launch; a workspace's request (the
// operator's own token under a workspace among them), the owner's session and a console API key naming it are refused
// 403 operator_only and start nothing. A malformed one is 422 at its field. Capabilities say the server takes it
// (features.per_run_capacity). A launch that names none holds no limit: the engine's default.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const DEFINITION = { version: 1, name: "Cap agent", instructions: "Answer.", skills: [], tools: [] };
const INLINE_DEFINITION = { name: "Expert 7", description: "Answers.", instructions: "Answer.", skills: [], tools: [] };
const inline = (extra = {}) => ({ external: { source: "grep", kind: "expert", id: "7", version: 1 }, definition: INLINE_DEFINITION, input: { content: "Go." }, ...extra });
const ZERO = { computers: 5, browsers: 4 };

/** One request with `token` as its bearer and `workspace` as its AgentRun-Workspace (none when undefined). */
async function send(server, method, path, { token = OPERATOR, workspace, body } = {}) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    redirect: "manual",
    headers: { authorization: `Bearer ${token}`, ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body: json };
}

const launchOf = async (server, runId) => (await server.store.runs.launch(runId))?.body;
const runIds = async (server) => (await send(server, "GET", "/v2/runs?limit=100")).body.runs.map((run) => run.id ?? run.run_id);

/** An API-only server with no runner and two tokens: `v2` (a workspace token) and `ops` (the operator's). */
const backend = (t) => serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });

async function workspaceAgent(server) {
  const agent = await send(server, "POST", "/v2/agents", { token: SCOPED, workspace: W1, body: { definition: DEFINITION } });
  assert.equal(agent.status, 201, agent.text);
  return `/v2/agents/${agent.body.agent_id}/runs`;
}

test("capabilities say the server takes a run's capacity (features.per_run_capacity), and the served document describes the field", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const answer = await send(server, "GET", "/v2/capabilities");
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.features.per_run_capacity, true);
  const doc = (await send(server, "GET", "/v2/openapi.json", { token: SCOPED, workspace: W1 })).body;
  assert.ok(doc.components.schemas.Features.properties.per_run_capacity?.description);
  const capacity = doc.components.schemas.RunCreate.properties.capacity;
  assert.equal(capacity.type, "object");
  assert.deepEqual(Object.keys(capacity.properties).sort(), ["browsers", "browsers_per_run", "computers"]);
  assert.equal(capacity.properties.computers.maximum, 10_000);
});

test("the operator's capacity is kept on the launch, on a stored agent's run and an inline one; a launch that names none keeps none", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const runs = await workspaceAgent(server);
  const started = await send(server, "POST", runs, { body: { input: { content: "Go." }, capacity: ZERO } });
  assert.equal(started.status, 202, started.text);
  assert.deepEqual((await launchOf(server, started.body.run_id)).capacity, ZERO);
  const inlined = await send(server, "POST", "/v2/runs", { body: inline({ capacity: { browsers_per_run: 2 } }) });
  assert.equal(inlined.status, 202, inlined.text);
  assert.deepEqual((await launchOf(server, inlined.body.run_id)).capacity, { browsers_per_run: 2 });
  const plain = await send(server, "POST", runs, { body: { input: { content: "Go." } } });
  assert.equal(plain.status, 202, plain.text);
  assert.equal((await launchOf(server, plain.body.run_id)).capacity, undefined, "none: no limit");
});

test("a workspace's request naming capacity is 403 operator_only and starts nothing, the operator's own token under a workspace among them", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const runs = await workspaceAgent(server);
  const before = await runIds(server);
  for (const [token, path, body] of [[SCOPED, runs, { input: { content: "Go." }, capacity: ZERO }], [OPERATOR, runs, { input: { content: "Go." }, capacity: { computers: 10_000 } }]]) {
    const answer = await send(server, "POST", path, { token, workspace: W1, body });
    assert.deepEqual([answer.status, answer.body.error?.code, answer.body.error?.details?.reason, answer.body.error?.details?.fields], [403, "forbidden", "operator_only", ["capacity"]], answer.text);
  }
  assert.deepEqual(await runIds(server), before, "nothing started");
});

test("a malformed capacity is 422 at its field, nothing started", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const runs = await workspaceAgent(server);
  const before = await runIds(server);
  for (const [sent, field] of [[5, "capacity"], [{}, "capacity"], [{ computers: 0 }, "capacity.computers"], [{ browsers: 10_001 }, "capacity.browsers"], [{ computers: 1.5 }, "capacity.computers"], [{ gpus: 1 }, "capacity.gpus"]]) {
    for (const [path, body] of [[runs, { input: { content: "Go." }, capacity: sent }], ["/v2/runs", inline({ capacity: sent })]]) {
      const answer = await send(server, "POST", path, { body });
      assert.equal(answer.status, 422, `${path} ${JSON.stringify(sent)}: ${answer.text}`);
      assert.ok(answer.body.error.fields.some((one) => one.field === field), `${path} ${JSON.stringify(sent)}: ${answer.text}`);
    }
  }
  assert.deepEqual(await runIds(server), before);
});

test("on a server of its own the owner's session and a console API key are refused a capacity, 403 operator_only; its token is taken", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const page = async (method, path, body) => {
    const res = await call(server.port, { method, path, headers: { cookie, origin, "content-type": "application/json" }, body });
    return { status: res.status, body: res.json, text: res.text };
  };
  const key = (await page("POST", "/v2/settings/api-keys", { name: "app" })).body.api_key;
  assert.ok(key, "a console API key");
  const agent = await server.api("POST", "/agents", { definition: DEFINITION });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  const runs = `/v2/agents/${agent.body.agent_id}/runs`;
  const ownerAsked = await page("POST", runs, { input: { content: "Go." }, capacity: ZERO });
  assert.deepEqual([ownerAsked.status, ownerAsked.body?.error?.details?.reason], [403, "operator_only"], ownerAsked.text);
  const keyAsked = await send(server, "POST", runs, { token: key, body: { input: { content: "Go." }, capacity: ZERO } });
  assert.deepEqual([keyAsked.status, keyAsked.body?.error?.details?.reason], [403, "operator_only"], keyAsked.text);
  const keyInline = await send(server, "POST", "/v2/runs", { token: key, body: inline({ capacity: ZERO }) });
  assert.deepEqual([keyInline.status, keyInline.body?.error?.details?.reason], [403, "operator_only"], keyInline.text);
  const taken = await send(server, "POST", runs, { token: server.token, body: { input: { content: "Go." }, capacity: ZERO } });
  assert.equal(taken.status, 202, taken.text);
  assert.deepEqual((await launchOf(server, taken.body.run_id)).capacity, ZERO);
  const plain = await page("POST", runs, { input: { content: "Go." } });
  assert.equal(plain.status, 202, plain.text);
});

test("the run read says a wait for the account's computers as waiting_for, while no runner holds the run under the backoff its give-back recorded; a list's item never does, and the served document describes it", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const runs = await workspaceAgent(server);
  const started = await send(server, "POST", runs, { body: { input: { content: "Go." }, capacity: ZERO } });
  assert.equal(started.status, 202, started.text);
  const id = started.body.run_id;
  const read = async () => {
    const answer = await send(server, "GET", `/v2/runs/${id}`);
    assert.equal(answer.status, 200, answer.text);
    return answer.body;
  };
  assert.equal("waiting_for" in (await read()), false, "queued, never given back: no wait");

  // A runner's give-back for capacity (runner.ts): its wait recorded under the claim, then the claim released queued with
  // that backoff.
  const store = server.store;
  const claim = await store.claim(id, "runner-cap", { leaseMs: 30_000 });
  const since = Date.now();
  const retryAt = since + 5_000;
  await store.settings.put(`capacity-wait:${id}`, { since, retryAt });
  assert.equal("waiting_for" in (await read()), false, "while the claim holds it: no wait");
  await store.release(claim, { state: "queued", backoffUntil: retryAt });
  const waiting = await read();
  assert.deepEqual(waiting.waiting_for, { reason: "capacity", since: new Date(since).toISOString(), retry_at: new Date(retryAt).toISOString() });
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.claim, null);
  const listed = (await send(server, "GET", "/v2/runs?limit=100")).body.runs.find((run) => (run.id ?? run.run_id) === id);
  assert.ok(listed, "listed");
  assert.equal("waiting_for" in listed, false, "a list's item says none");

  const doc = (await send(server, "GET", "/v2/openapi.json", { token: SCOPED, workspace: W1 })).body;
  const field = doc.components.schemas.Run.properties.waiting_for;
  assert.deepEqual(field.required, ["reason", "since", "retry_at"]);
  assert.equal(field.properties.reason.const, "capacity");
  assert.equal(field["x-agentrun-serve"], "runcapacity/1");
  assert.equal(doc.components.schemas.RunSummary.properties.waiting_for, undefined);
});
