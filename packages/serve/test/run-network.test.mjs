// A run's computer network and browser stealth (RunCreate `network`, `browser_stealth`; run-launch.ts): the operator's to
// set alone, on a run of a stored agent and on an inline one. Only a request a server token (AGENTRUN_TOKENS) opens, with
// no workspace, names them: a workspace's request, a console API key and the owner's session are refused 403
// operator_only, nothing started. What the operator names is stamped on the run's launch; behind a backend (an API-only
// server, or one with workspace tokens) a launch that names neither is stamped none and false, the closed floor; a server
// of its own stamps nothing, so its runs keep box_allow and their browsers as before. Capabilities say the server takes
// them (features.per_run_network).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const DEFINITION = { version: 1, name: "Net agent", instructions: "Answer.", skills: [], tools: [] };
const INLINE_DEFINITION = { name: "Expert 7", description: "Answers.", instructions: "Answer.", skills: [], tools: [] };
const inline = (extra = {}) => ({ external: { source: "grep", kind: "expert", id: "7", version: 1 }, definition: INLINE_DEFINITION, input: { content: "Go." }, ...extra });

/** One request with `token` as its bearer (none when null) and `workspace` as its AgentRun-Workspace (none when undefined). */
async function send(server, method, path, { token = OPERATOR, workspace, body, headers = {} } = {}) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    redirect: "manual",
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body: json };
}

/** The launch the server wrote for `runId`: its stored body. */
const launchOf = async (server, runId) => (await server.store.runs.launch(runId))?.body;

/** The run ids the store holds, every workspace's. */
const runIds = async (server) => (await send(server, "GET", "/v2/runs?limit=100")).body.runs.map((run) => run.id ?? run.run_id);

/** An API-only server with no runner and two tokens: `v2` (a workspace token) and `ops` (the operator's). */
const backend = (t, options = {}) => serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"], ...options });

test("capabilities say the server takes a run's network and browser stealth (features.per_run_network), and gives a run under none a synced folder where Archil can't be held (features.none_synced_folder)", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const answer = await send(server, "GET", "/v2/capabilities");
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.features.per_run_network, true);
  assert.equal(answer.body.features.none_synced_folder, true);
  const doc = (await send(server, "GET", "/v2/openapi.json", { token: SCOPED, workspace: W1 })).body;
  assert.ok(doc.components.schemas.Features.properties.per_run_network?.description, "the served document describes it");
  assert.ok(doc.components.schemas.Features.properties.none_synced_folder?.description, "and the synced folder under none");
  const create = doc.components.schemas.RunCreate.properties;
  assert.deepEqual(create.network.enum, ["none", "registries", "open"]);
  assert.equal(create.browser_stealth.type, "boolean");
});

test("capabilities say the server takes network registries (features.registry_network), and the served document describes it", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const answer = await send(server, "GET", "/v2/capabilities");
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.features.registry_network, true);
  const doc = (await send(server, "GET", "/v2/openapi.json", { token: SCOPED, workspace: W1 })).body;
  assert.match(doc.components.schemas.Features.properties.registry_network?.description ?? "", /registries/);
  assert.match(doc.components.schemas.RunCreate.properties.network.description, /`registries`: a sandbox and a desktop reach only the package registries, pypi\.org, files\.pythonhosted\.org, registry\.npmjs\.org, github\.com and codeload\.github\.com/);
});

test("behind a backend the operator's registries is stamped on the launch of a stored agent's run and an inline one, and kept on a replay's read; a workspace's request naming it is 403 operator_only", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const agent = await send(server, "POST", "/v2/agents", { token: SCOPED, workspace: W1, body: { definition: DEFINITION } });
  assert.equal(agent.status, 201, agent.text);
  const runs = `/v2/agents/${agent.body.agent_id}/runs`;
  const started = await send(server, "POST", runs, { body: { input: { content: "Go." }, network: "registries", browser_stealth: false } });
  assert.equal(started.status, 202, started.text);
  assert.deepEqual([(await launchOf(server, started.body.run_id)).network, (await launchOf(server, started.body.run_id)).browser_stealth], ["registries", false]);
  const inlined = await send(server, "POST", "/v2/runs", { body: inline({ network: "registries" }) });
  assert.equal(inlined.status, 202, inlined.text);
  assert.equal((await launchOf(server, inlined.body.run_id)).network, "registries", "an inline run's");
  const { readLaunchBody } = await import("../dist/run-launch.js");
  assert.equal(readLaunchBody(await launchOf(server, started.body.run_id)).network, "registries", "read back as kept");
  const before = await runIds(server);
  const scoped = await send(server, "POST", runs, { token: SCOPED, workspace: W1, body: { input: { content: "Go." }, network: "registries" } });
  assert.deepEqual([scoped.status, scoped.body.error?.details?.reason, scoped.body.error?.details?.fields], [403, "operator_only", ["network"]], scoped.text);
  assert.deepEqual(await runIds(server), before, "nothing started");
});

test("behind a backend the operator's network and browser stealth are stamped on the launch, on a stored agent's run and an inline one; a launch that names neither is stamped none and false", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  // A workspace's agent (an API-only server makes agents in a workspace alone), its runs started by the operator's backend.
  const agent = await send(server, "POST", "/v2/agents", { token: SCOPED, workspace: W1, body: { definition: DEFINITION } });
  assert.equal(agent.status, 201, agent.text);
  const runs = `/v2/agents/${agent.body.agent_id}/runs`;
  for (const [sent, network, stealth] of [[{ network: "open", browser_stealth: true }, "open", true], [{ network: "none", browser_stealth: false }, "none", false], [{ network: "open" }, "open", false], [{}, "none", false]]) {
    const started = await send(server, "POST", runs, { body: { input: { content: "Go." }, ...sent } });
    assert.equal(started.status, 202, `${JSON.stringify(sent)}: ${started.text}`);
    const launch = await launchOf(server, started.body.run_id);
    assert.deepEqual([launch.network, launch.browser_stealth], [network, stealth], JSON.stringify(sent));
  }
  const inlined = await send(server, "POST", "/v2/runs", { body: inline({ network: "open", browser_stealth: true }) });
  assert.equal(inlined.status, 202, inlined.text);
  const launch = await launchOf(server, inlined.body.run_id);
  assert.deepEqual([launch.network, launch.browser_stealth], ["open", true], "an inline run's");
  const floor = await send(server, "POST", "/v2/runs", { body: inline({ input: { content: "Again." } }) });
  assert.equal(floor.status, 202, floor.text);
  const floored = await launchOf(server, floor.body.run_id);
  assert.deepEqual([floored.network, floored.browser_stealth], ["none", false], "an inline run that names neither");
});

test("a workspace's request that names a network or browser stealth is 403 operator_only, naming the fields, and starts nothing; without them it starts under the closed floor", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const agent = await send(server, "POST", "/v2/agents", { token: SCOPED, workspace: W1, body: { definition: DEFINITION } });
  assert.equal(agent.status, 201, agent.text);
  const runs = `/v2/agents/${agent.body.agent_id}/runs`;
  const before = await runIds(server);
  for (const [sent, fields] of [[{ network: "open" }, ["network"]], [{ network: "none" }, ["network"]], [{ browser_stealth: true }, ["browser_stealth"]], [{ network: "open", browser_stealth: true }, ["network", "browser_stealth"]], [{ network: "anything" }, ["network"]]]) {
    const answer = await send(server, "POST", runs, { token: SCOPED, workspace: W1, body: { input: { content: "Go." }, ...sent } });
    assert.deepEqual([answer.status, answer.body.error?.code, answer.body.error?.details?.reason, answer.body.error?.details?.fields], [403, "forbidden", "operator_only", fields], `${JSON.stringify(sent)}: ${answer.text}`);
    assert.match(answer.body.error.message, /server token \(AGENTRUN_TOKENS\)/);
  }
  // The operator's own token under a workspace is the workspace's request: refused the same.
  const operatorInW1 = await send(server, "POST", runs, { workspace: W1, body: { input: { content: "Go." }, network: "open" } });
  assert.deepEqual([operatorInW1.status, operatorInW1.body.error?.details?.reason], [403, "operator_only"], operatorInW1.text);
  assert.deepEqual(await runIds(server), before, "nothing started");
  const plain = await send(server, "POST", runs, { token: SCOPED, workspace: W1, body: { input: { content: "Go." } } });
  assert.equal(plain.status, 202, plain.text);
  const launch = await launchOf(server, plain.body.run_id);
  assert.deepEqual([launch.network, launch.browser_stealth], ["none", false]);
});

test("a network other than none, registries or open, or a browser_stealth that is no boolean, is 422 at its field, nothing started", { timeout: 120_000 }, async (t) => {
  const server = await backend(t);
  const agent = await send(server, "POST", "/v2/agents", { token: SCOPED, workspace: W1, body: { definition: DEFINITION } });
  assert.equal(agent.status, 201, agent.text);
  const runs = `/v2/agents/${agent.body.agent_id}/runs`;
  const before = await runIds(server);
  for (const [sent, field, reason] of [[{ network: "allow" }, "network", "not_an_option"], [{ network: "Registries" }, "network", "not_an_option"], [{ network: { allow: ["example.com"] } }, "network", "not_an_option"], [{ network: null }, "network", "not_an_option"], [{ browser_stealth: "yes" }, "browser_stealth", "wrong_type"], [{ browser_stealth: 1 }, "browser_stealth", "wrong_type"]]) {
    for (const [path, body] of [[runs, { input: { content: "Go." }, ...sent }], ["/v2/runs", inline(sent)]]) {
      const answer = await send(server, "POST", path, { body });
      assert.equal(answer.status, 422, `${path} ${JSON.stringify(sent)}: ${answer.text}`);
      assert.deepEqual(answer.body.error.fields.filter((one) => one.field === field).map((one) => one.reason), [reason], `${path} ${JSON.stringify(sent)}: ${answer.text}`);
    }
  }
  assert.deepEqual(await runIds(server), before, "nothing started");
});

test("on a server of its own the owner's session and a console API key are refused a network, 403 operator_only; its token is taken; a launch that names none is stamped nothing, as before", { timeout: 120_000 }, async (t) => {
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
  const ownerAsked = await page("POST", runs, { input: { content: "Go." }, network: "open" });
  assert.deepEqual([ownerAsked.status, ownerAsked.body?.error?.details?.reason], [403, "operator_only"], ownerAsked.text);
  const keyAsked = await send(server, "POST", runs, { token: key, body: { input: { content: "Go." }, browser_stealth: true } });
  assert.deepEqual([keyAsked.status, keyAsked.body?.error?.details?.reason], [403, "operator_only"], keyAsked.text);
  const keyInline = await send(server, "POST", "/v2/runs", { token: key, body: inline({ network: "none" }) });
  assert.deepEqual([keyInline.status, keyInline.body?.error?.details?.reason], [403, "operator_only"], keyInline.text);
  const taken = await send(server, "POST", runs, { token: server.token, body: { input: { content: "Go." }, network: "none", browser_stealth: false } });
  assert.equal(taken.status, 202, taken.text);
  const stamped = await launchOf(server, taken.body.run_id);
  assert.deepEqual([stamped.network, stamped.browser_stealth], ["none", false]);
  const plain = await page("POST", runs, { input: { content: "Go." } });
  assert.equal(plain.status, 202, plain.text);
  const unstamped = await launchOf(server, plain.body.run_id);
  assert.deepEqual([unstamped.network, unstamped.browser_stealth], [undefined, undefined], "a server of its own stamps no floor");
});
