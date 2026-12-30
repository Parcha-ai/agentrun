// Who may move a run's budgets (PATCH /runs/{run_id} `move`): the server's own token alone, one that must name a workspace
// too. A person's request, an app's key, the owner's session and a run's own model key are refused with nothing written,
// and no read says that a move was made.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const limits = { time_usd: 1, other_usd: 1, allowances: [{ provider: "daytona", usd: 2 }] };
const move = { id: "move-seen-nowhere", from: "daytona", usd: 0.5 };
const RUN_KEY = "not-a-secret-run";

/** A server with an owner, an app's key and a run started with budgets, and each caller that is not the host. */
async function asked(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const { api, store } = server;
  const origin = `http://127.0.0.1:${server.port}`;
  const cookie = cookieOf(await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } }));
  const page = async (method, path, body) => {
    const answer = await call(server.port, { method, path: `/v2${path}`, headers: { cookie, origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body }) });
    return { status: answer.status, body: answer.json };
  };
  const key = (await page("POST", "/settings/api-keys", { name: "billing app" })).body.api_key;
  assert.ok(key);
  assert.equal((await api("POST", "/agents", agent("asks"))).status, 201);
  const started = await api("POST", "/agents/asks/runs", { input: { content: "hi" }, limits });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = started.body.run_id;
  const callers = {
    "a person's request": (method, path, body) => api(method, path, body, { "agentrun-caller": "someone" }),
    "an app's key": (method, path, body) => api(method, path, body, { authorization: `Bearer ${key}` }),
    "the owner's session": page,
  };
  const moves = async () => (await store.commands(run, 0)).filter(({ kind }) => kind === "move").length;
  return { api, run, callers, moves };
}

for (const who of ["a person's request", "an app's key", "the owner's session"]) {
  test(`${who} is refused a move, in words that say nothing of the allowances, and nothing is written`, { timeout: 120_000 }, async (t) => {
    const { api, run, callers, moves } = await asked(t);
    const answer = await callers[who]("PATCH", `/runs/${run}`, { move });
    assert.deepEqual([answer.status, answer.body.error?.code], [403, "forbidden"], JSON.stringify(answer.body));
    assert.doesNotMatch(JSON.stringify(answer.body), /daytona|allowance|0\.5|"usd"/);
    assert.equal(await moves(), 0);
    // The field is what is refused: the same caller raises the run's budgets.
    assert.equal((await callers[who]("PATCH", `/runs/${run}`, { limits: { other_usd: 2 } })).status, 200);
    assert.deepEqual((await api("GET", `/runs/${run}`)).body.cost.limits.allowances, limits.allowances);
  });
}

test("a run's own model key opens nothing: a move sent with it is refused, and nothing is written", { timeout: 120_000 }, async (t) => {
  const gw = await startFauxGateway({ text: "Answered." });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_PRICE: "1,2" });
  const { api, store } = await serve(t, { runner: false, faux: undefined });
  assert.equal((await api("POST", "/agents", agent("asks"))).status, 201);
  const started = await api("POST", "/agents/asks/runs", { input: { content: "hi" }, limits, model_key: RUN_KEY });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const answer = await api("PATCH", `/runs/${started.body.run_id}`, { move }, { authorization: `Bearer ${RUN_KEY}` });
  assert.equal(answer.status, 401, JSON.stringify(answer.body));
  assert.equal((await store.commands(started.body.run_id, 0)).filter(({ kind }) => kind === "move").length, 0);
  // The same move from the host is taken in.
  assert.equal((await api("PATCH", `/runs/${started.body.run_id}`, { move })).status, 200);
});

test("no read says that a move was made, to its host, a person, an app's key or the owner's session", { timeout: 120_000 }, async (t) => {
  const { api, run, callers, moves } = await asked(t);
  const sent = await api("PATCH", `/runs/${run}`, { move });
  assert.deepEqual([sent.status, sent.body.move.state], [200, "pending"], JSON.stringify(sent.body));
  assert.equal(await moves(), 1);
  for (const [who, ask] of Object.entries({ "its host": api, ...callers })) {
    for (const path of [`/runs/${run}`, `/runs/${run}/timeline`, "/agents/asks/runs", "/runs"]) {
      const read = await ask("GET", path);
      assert.equal(read.status, 200, `${who} ${path}: ${JSON.stringify(read.body)}`);
      assert.ok(!JSON.stringify(read.body).includes(move.id), `${who} ${path}`);
    }
  }
});

test("the backend's own token, which must name a workspace, moves a run of that workspace and no other's", { timeout: 120_000 }, async (t) => {
  const [operator, scoped] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const { baseUrl, store } = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: operator }, { id: "v2", token: scoped }], workspaceTokens: ["v2"] });
  const send = client(baseUrl, scoped);
  const as = (workspace) => (method, path, body, more = {}) => send(method, path, body, { "agentrun-workspace": workspace, ...more });
  const api = as("team:one");
  const made = await api("POST", "/agents", agent("asks"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await api("POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "hi" }, limits });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  const path = `/runs/${run.body.run_id}`;
  const moves = async () => (await store.commands(run.body.run_id, 0)).filter(({ kind }) => kind === "move").map(({ body }) => body);
  assert.equal((await as("team:two")("PATCH", path, { move })).status, 404);
  assert.equal((await api("PATCH", path, { move }, { "agentrun-caller": "someone" })).status, 403);
  assert.deepEqual(await moves(), []);
  const moved = await api("PATCH", path, { move });
  assert.deepEqual([moved.status, moved.body.move], [200, { ...move, state: "pending" }], JSON.stringify(moved.body));
  assert.deepEqual(await moves(), [move]);
});
