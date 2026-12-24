// A run whose starter is a server token that no workspace holds keeps the model gateway's refusal as data: its end or wait
// says one fixed sentence in place of the gateway's words, and that token's read of the run alone carries the facts. The
// gateway is a loopback stand-in (fixtures/faux-gateway.mjs) refusing in LiteLLM's words; every name and figure is made up.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REFUSAL_BLOCKED, REFUSAL_OVER, gatewayRefusalOf, keepsRefusalOf } from "../dist/gateway-refusal.js";
import { storeCall } from "../dist/runner/run-child-host.js";
import { keepGatewayRefusal } from "../dist/store/gateway-refusal-mark.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { client, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_GATEWAY_KIND", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = `not-a-secret-${"refusal-key"}-3b9d`;
const WORDS = "Budget has been exceeded! Key=made-up-alias (sk-...Zz9q) Current cost: 7.3141, Max budget: 7.25";
const PRIVATE = ["made-up-alias", "Zz9q", "7.3141", "7.25"];
const SPENT = { status: 400, type: "budget_exceeded", message: WORDS };
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const none = (body, what) => assert.deepEqual(PRIVATE.filter((part) => JSON.stringify(body).includes(part)), [], what);

test("the gateway's words are read into their facts", () => {
  const at = new Date("2026-01-02T03:04:59Z");
  const read = (words) => gatewayRefusalOf(words, at);
  assert.deepEqual(read(WORDS), { owner: "key", state: "over", name: "made-up-alias", max: 7.25, at: "2026-01-02T03:04Z" });
  assert.deepEqual(read("Budget has been exceeded! Team=team-a Current cost: 2, Max budget: 1e-05"), { owner: "team", state: "over", name: "team-a", max: 0.00001, at: "2026-01-02T03:04Z" });
  assert.deepEqual(read("Authentication Error, Team=team-a is blocked. Update via `/team/unblock` if your admin."), { owner: "team", state: "blocked", name: "team-a", max: null, at: "2026-01-02T03:04Z" });
  assert.equal(read("Authentication Error, Key is blocked. Update via `/key/unblock` if your admin.").owner, "key");
  assert.equal(read("Budget has been exceeded! User=u-1 Current cost: 2, Max budget: 1").owner, "other");
  assert.equal(read("Budget has been exceeded! Team Member=u-1 Team=team-a Current cost: 2, Max budget: 1").owner, "other");
  assert.deepEqual([read("Budget has been exceeded!").owner, read("Budget has been exceeded!").max], ["other", null]);
});

const inlineRun = (harness, definition = {}, extra = {}) => ({
  external: { source: "backend", kind: "expert", id: "spender", version: 1 },
  definition: { name: "Expert spender", instructions: "Answer.", skills: [], tools: [], harness, max_cost_usd: 5, ...definition },
  input: { content: "Remember the word heron." },
  model_key: KEY,
  ...extra,
});

async function behindGateway(t, harness, { definition = {}, kind = "litellm", ...options } = {}) {
  await serverStoreOnTarget();
  const state = { refusal: undefined };
  const gw = await startFauxGateway({ text: "Answered.", call: (request) => state.call?.(request), refuse: () => (typeof state.refusal === "function" ? state.refusal() : state.refusal) });
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex", AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_GATEWAY_KIND: kind, AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-5" : "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, [...NAMES, "AGENTRUN_SERVE_HARNESSES"]);
  const [host, scoped] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const server = await serve(t, { faux: undefined, apiOnly: true, tokens: [{ id: "host", token: host }, { id: "scoped", token: scoped }], workspaceTokens: ["scoped"], ...options });
  const api = client(server.baseUrl, host);
  const start = async (extra = {}, headers = {}, as = api) => {
    const started = await as("POST", "/runs", inlineRun(harness, definition, extra), headers);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  const settle = async (runId) => {
    await follow(api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000 });
    return (await api("GET", `/runs/${runId}`)).body;
  };
  return { ...server, api, host, scoped, state, gw, start, settle };
}

for (const [harness, where, options] of [["claude-agent", "", {}], ["claude-agent", " in a run's own process", { childRuns: {} }]]) {
  test(`${harness}${where}: the host's read of a run ended by a spent key carries the facts, and nothing else names them`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await behindGateway(t, harness, options);
    at.state.refusal = SPENT;
    const runId = await at.start();
    const run = await at.settle(runId);
    assert.equal(run.status, "failed", JSON.stringify(run));
    assert.ok(run.error.message.includes(REFUSAL_OVER), run.error.message);
    const { at: when, ...facts } = run.gateway_refusal ?? {};
    assert.deepEqual(facts, { owner: "key", state: "over", name: "made-up-alias", max: 7.25 }, JSON.stringify(run));
    assert.match(when, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
    // A stop of a run that failed changes nothing.
    const stop = await at.api("POST", `/runs/${runId}/stop`);
    assert.deepEqual([stop.status, stop.body], [200, { run_id: runId, stopped: false, status: "failed", state: "idle" }]);
    const after = (await at.api("GET", `/runs/${runId}`)).body;
    assert.deepEqual([after.status, after.ended_at, after.error, after.gateway_refusal], [run.status, run.ended_at, run.error, run.gateway_refusal]);
    const { gateway_refusal: _, ...rest } = run;
    none(rest, "the run itself");
    for (const path of [`/runs/${runId}/timeline`, "/runs"]) {
      const read = await at.api("GET", path);
      assert.equal(read.status, 200, `${path} ${JSON.stringify(read.body)}`);
      none(read.body, path);
      assert.ok(!JSON.stringify(read.body).includes("\"gateway_refusal\""), path);
    }
    for (const [who, headers] of [["a server token sent for a person", { "AgentRun-Caller": "person-1" }]]) {
      const read = await at.api("GET", `/runs/${runId}`, undefined, headers);
      assert.equal(read.status, 200, `${who} ${JSON.stringify(read.body)}`);
      assert.ok(!("gateway_refusal" in read.body), who);
    }
  });

  test(`${harness}${where}: a waiting run's wait says the sentence and carries the facts, and a turn that goes on well has none`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await behindGateway(t, harness, options);
    at.state.refusal = { status: 401, type: "auth_error", message: "Authentication Error, Team=made-up-alias is blocked." };
    const runId = await at.start({ on_model_key_spent: "wait" });
    const waiting = await at.settle(runId);
    assert.deepEqual([waiting.status, waiting.pending?.kind, waiting.pending?.said], ["input_required", "model_key_spent", REFUSAL_BLOCKED], JSON.stringify(waiting));
    assert.deepEqual([waiting.gateway_refusal?.owner, waiting.gateway_refusal?.state], ["team", "blocked"], JSON.stringify(waiting));
    at.state.refusal = undefined;
    const sent = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await follow(at.api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
    const done = (await at.api("GET", `/runs/${runId}`)).body;
    assert.deepEqual([done.status, done.gateway_refusal], ["completed", null], JSON.stringify(done));
    assert.ok(!JSON.stringify(at.gw.requests).includes("made-up-alias"), "no request to the model holds the refusal's names");
  });
}

test("claude-agent: a run a workspace token starts keeps the gateway's words and has no facts", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  at.state.refusal = SPENT;
  const api = client(at.baseUrl, at.scoped);
  const workspace = { "AgentRun-Workspace": "org-1" };
  const runId = await at.start({}, workspace, api);
  await follow((method, path, body) => api(method, path, body, workspace), runId, ["failed", "completed"], { deadlineMs: 150_000 });
  const run = (await api("GET", `/runs/${runId}`, undefined, workspace)).body;
  assert.ok(run.error.message.includes("Budget has been exceeded! Key=made-up-alias"), JSON.stringify(run));
  assert.ok(!("gateway_refusal" in run));
});

test("claude-agent: a turn refused once and then ended for another reason has no facts", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  assert.ok((await at.settle(runId)).gateway_refusal);
  at.state.refusal = { status: 400, type: "invalid_request_error", message: "made-up upstream failure" };
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY })).status, 202);
  await follow(at.api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  const done = (await at.api("GET", `/runs/${runId}`)).body;
  assert.ok(done.error.message.includes("made-up upstream failure"), JSON.stringify(done));
  assert.equal(done.gateway_refusal, null);
});

/** The store of the server under test, raw: its SQLite file, or its Postgres schema. */
const rawStore = (at) => raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(at.data, "store.sqlite"));

test("claude-agent: a record write that fails writes no end either, and the key is left off, never null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  const db = await rawStore(at);
  t.after(() => db.close());
  await db.exec(onPostgres
    ? "CREATE FUNCTION no_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.key LIKE 'gateway_refusal:%' THEN RAISE EXCEPTION 'no record'; END IF; RETURN NEW; END $$; CREATE TRIGGER no_record BEFORE INSERT ON settings FOR EACH ROW EXECUTE FUNCTION no_record()"
    : "CREATE TRIGGER no_record BEFORE INSERT ON settings WHEN NEW.key LIKE 'gateway_refusal:%' BEGIN SELECT RAISE(ABORT, 'no record'); END");
  at.state.refusal = SPENT;
  const run = await at.settle(await at.start());
  assert.ok(!("gateway_refusal" in run), JSON.stringify(run));
  assert.ok(!(run.error?.message ?? "").includes("(gateway_refusal)"), JSON.stringify(run));
});

test("claude-agent: a deleted run keeps neither its mark nor its facts", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  at.state.refusal = SPENT;
  const runId = await at.start();
  await at.settle(runId);
  const keys = async () => (await at.store.settings.all({ prefix: "gateway_refusal" })).map((row) => row.key);
  assert.equal((await keys()).length, 2);
  const gone = await at.api("DELETE", `/runs/${runId}`);
  assert.ok(gone.status < 300, JSON.stringify(gone.body));
  assert.deepEqual(await keys(), []);
});

// A workspace list is taken by an API-only server alone, which serves no console, session, key or terminal: a server a
// person signs in to has no list, so nothing on it is marked.
test("claude-agent: a server with no workspace token marks nothing", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { workspaceTokens: [] });
  at.state.refusal = SPENT;
  const run = await at.settle(await at.start());
  assert.ok(run.error.message.includes("Budget has been exceeded! Key=made-up-alias"), JSON.stringify(run));
  assert.ok(!("gateway_refusal" in run));
});

test("claude-agent: an ordinary end has null, and an end from before the record has no key", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  const runId = await at.start();
  const run = await at.settle(runId);
  assert.deepEqual([run.status, run.gateway_refusal], ["completed", null], JSON.stringify(run));
  for (const key of [`gateway_refusal:${runId}`, `gateway_refusal_asked:${runId}`]) await at.store.settings.remove(key);
  assert.ok(!("gateway_refusal" in (await at.api("GET", `/runs/${runId}`)).body));
});

test("claude-agent: an own model address that answers with the exact sentence has null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { kind: "" });
  at.state.refusal = { status: 400, type: "invalid_request_error", message: REFUSAL_OVER };
  const run = await at.settle(await at.start());
  assert.ok(run.error.message.includes(REFUSAL_OVER), JSON.stringify(run));
  assert.equal(run.gateway_refusal, null);
});

test("claude-agent: a turn refused, that goes on and then fails at the provider, has null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  let asked = 0;
  at.state.refusal = () => (asked++ === 0 ? { status: 429, type: "budget_exceeded", message: WORDS } : { status: 400, type: "invalid_request_error", message: "made-up upstream failure" });
  const run = await at.settle(await at.start());
  assert.ok(asked > 1 && run.error.message.includes("made-up upstream failure"), `${asked} ${JSON.stringify(run)}`);
  assert.equal(run.gateway_refusal, null);
});

test("claude-agent: a turn refused, then a later one that waits for a person, has no key", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { definition: { tools: ["ask_person"] } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  assert.ok((await at.settle(runId)).gateway_refusal);
  at.state.refusal = undefined;
  // The harness's own name for the host's ask tool.
  at.state.call = (request) => {
    const name = request.body.tools?.map((tool) => tool.name).find((one) => one.endsWith("ask_person"));
    return name ? { name, input: { question: "Which bird?" } } : undefined;
  };
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY })).status, 202);
  const parked = await at.settle(runId);
  assert.equal(parked.status, "input_required", JSON.stringify(parked));
  assert.notEqual(parked.pending?.kind, "model_key_spent", JSON.stringify(parked));
  assert.ok(!("gateway_refusal" in parked), JSON.stringify(parked));
});

const RECORD = { owner: "key", state: "over", name: "made-up-alias", max: 7.25, at: "2026-01-02T03:04Z" };

test("a record is kept for a marked run alone, and only of its five fields in their bounds", async () => {
  const written = async (refusal, mark = "true") => {
    const rows = [];
    await keepGatewayRefusal({ get: async () => (mark === null ? undefined : { value: mark }), run: async (_, ...params) => void rows.push(params[1]) }, "run-1", 5, refusal, 6);
    return rows.map((row) => JSON.parse(row));
  };
  assert.deepEqual(await written(RECORD), [{ endedAt: 5, refusal: RECORD }]);
  assert.deepEqual(await written(null), [{ endedAt: 5, refusal: null }]);
  for (const mark of [null, "false"]) assert.deepEqual(await written(RECORD, mark), []);
  for (const bad of [{ ...RECORD, more: 1 }, { ...RECORD, at: undefined }, { ...RECORD, owner: "user" }, { ...RECORD, max: -1 }, { ...RECORD, name: "n".repeat(257) }, "text"]) assert.deepEqual(await written(bad), [], JSON.stringify(bad));
  assert.equal(gatewayRefusalOf(`Budget has been exceeded! Key=${"n".repeat(300)}`).name, null);
});

test("a run's process reads its own mark and no other refusal row, and writes none", async () => {
  const bound = { claim: { runId: "run-own", epoch: 1 }, agentId: "agent-own" };
  const store = { settings: { get: async () => true, put: async () => assert.fail("written") } };
  const call = (method, ...args) => storeCall(store, method, args, bound, () => {});
  assert.equal(await call("settings.get", "gateway_refusal_asked:run-own"), true);
  for (const key of ["gateway_refusal_asked:run-other", "gateway_refusal:run-other", "gateway_refusal:run-own", "api-keys"]) await assert.rejects(call("settings.get", key), /may not call the store's settings\.get/, key);
  for (const key of ["gateway_refusal_asked:run-own", "gateway_refusal:run-own", "gateway_refusal:run-other"]) await assert.rejects(call("settings.put", key, true), /may not call the store's settings\.put/, key);
});

test("a mark that can't be read leaves the run as any other", async () => {
  assert.equal(await keepsRefusalOf({ get: async () => { throw new Error("down"); } }, "run-1"), false);
});
