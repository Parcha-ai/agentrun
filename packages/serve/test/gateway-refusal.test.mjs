// A run whose starter is a server token that no workspace holds keeps the model gateway's refusal as data: its end or wait
// says one fixed sentence in place of the gateway's words, and that token's read of the run alone carries the facts. The
// gateway is a loopback stand-in (fixtures/faux-gateway.mjs) refusing in LiteLLM's words; every name and figure is made up.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { REFUSAL_BLOCKED, REFUSAL_OVER, gatewayRefusalOf, keepsRefusalOf, refusalRecordOf, refusalsOfTurn } from "../dist/gateway-refusal.js";
import { piTurnError } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { noAnswerEnd } from "../dist/runner/loop-contract.js";
import { openStore } from "../dist/store/open.js";
import { openCodeBinary } from "../dist/harness-opencode/binary.js";
import { storeCall } from "../dist/runner/run-child-host.js";
import { gatewayRefusalAskedKey, keepGatewayRefusal } from "../dist/store/gateway-refusal-mark.js";
import { RunStorage } from "../dist/store/journal/storage.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { client, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
const { Webhook } = createRequire(import.meta.url)("standardwebhooks");

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_GATEWAY_KIND", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = `not-a-secret-${"refusal-key"}-3b9d`;
const WORDS = "Budget has been exceeded! Key=made-up-alias (sk-...Zz9q) Current cost: 7.3141, Max budget: 7.25";
const PRIVATE = ["made-up-alias", "Zz9q", "7.3141", "7.25"];
const SPENT = { status: 400, type: "budget_exceeded", message: WORDS };
const noOpenCode = !openCodeBinary() && "no OpenCode binary installed here";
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

test("the owner is read in the gateway's own label, never in a name, and a name is whole or null", () => {
  const read = (words) => { const { owner, name } = gatewayRefusalOf(words); return [owner, name]; };
  const spent = (part) => `Budget has been exceeded! ${part} Current cost: 2, Max budget: 1`;
  assert.deepEqual(read(spent("Key=my-user-key (sk-...Zz9q)")), ["key", "my-user-key"]);
  assert.deepEqual(read(spent("Key=project-7")), ["key", "project-7"]);
  assert.deepEqual(read(spent("Team=org-user-1")), ["team", "org-user-1"]);
  assert.deepEqual(read(spent("Team Member=u-1 Team=team-a")), ["other", null]);
  assert.deepEqual(read(spent("Key=two words (sk-...Zz9q)")), ["key", "two words"]);
  assert.deepEqual(read("Authentication Error, Team=project two is blocked."), ["team", "project two"]);
  assert.deepEqual(read("Budget has been exceeded! Key=two words and no next part"), ["key", null]);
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
  const gw = await startFauxGateway({ text: "Answered.", call: (request) => state.call?.(request), wait: () => state.wait?.(), refuse: () => (typeof state.refusal === "function" ? state.refusal() : state.refusal) });
  t.after(() => gw.close());
  // A shared server requires an immutable installation for code mode. The test's temporary
  // Codex is user-owned, so test the refusal through its classic protocol there.
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex,opencode", AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_GATEWAY_KIND: kind, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2" }, [...NAMES, "AGENTRUN_SERVE_HARNESSES"]);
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

for (const [harness, where, options] of [["claude-agent", "", {}], ["claude-agent", " in a run's own process", { childRuns: {} }], ["codex", "", {}], ["pi", "", {}]]) {
  test(`${harness}${where}: the host's read of a run ended by a spent key carries the facts, and nothing else names them`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const printed = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      t.mock.method(stream, "write", (chunk, ...rest) => (printed.push(String(chunk)), write(chunk, ...rest)));
    }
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
    // What leaves or is kept anywhere else: the export, the live stream, every row of the store (a webhook's queued
    // message and the journal among them), the files beside it and what this process printed.
    for (const path of [`/runs/${runId}/export`, `/runs/${runId}/timeline?stream=true`]) {
      const read = await at.api("GET", path);
      assert.equal(read.status, 200, `${path} ${JSON.stringify(read.body)}`);
      none(read.body, path);
    }
    const db = await rawStore(at);
    t.after(() => db.close());
    const tables = await db.all(onPostgres ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()" : "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    assert.ok(tables.some(({ name }) => name === "settings") && tables.length > 10, JSON.stringify(tables));
    for (const { name } of tables) {
      const rows = (await db.all(`SELECT * FROM "${name}"`)).filter((row) => !(name === "settings" && row.key === `gateway_refusal:${runId}`));
      // The name and the gateway's own figure for the spend; the shorter parts occur by chance in ids and times.
      const text = JSON.stringify(rows, (_, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value));
      assert.deepEqual(["made-up-alias", "Zz9q", "7.3141"].filter((part) => text.includes(part)), [], name);
    }
    for (const file of await readdir(at.data, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || file.name.startsWith("store.sqlite")) continue;
      const text = await readFile(join(file.parentPath, file.name), "utf8").catch(() => "");
      assert.ok(!text.includes("made-up-alias"), join(file.parentPath, file.name));
    }
    assert.ok(!printed.join("").includes("made-up-alias"), "what was printed");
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

// Claude Code and Codex have no halt at a spent key: each may ask a few more times before its turn ends. The gateway
// refuses every request, so nothing is booked; the bounds are on what the real programs were measured to send.
for (const [harness, models, counts] of [["claude-agent", 4, 0], ["codex", 6, 6]]) {
  test(`${harness}: a key spent at 422 ends the run once in the fixed sentence, books nothing and asks a bounded number of times`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await behindGateway(t, harness);
    at.state.refusal = { ...SPENT, status: 422 };
    const runId = await at.start();
    const run = await at.settle(runId);
    assert.equal(run.status, "failed", JSON.stringify(run));
    assert.ok(run.error.message.includes(REFUSAL_OVER), run.error.message);
    assert.deepEqual([run.gateway_refusal?.state, run.cost.usd, run.cost.billable_usd], ["over", 0, 0], JSON.stringify(run));
    // Anything the program still sends after the run's end is counted too.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const paths = at.gw.requests.filter((request) => request.method === "POST").map((request) => request.path);
    const counted = paths.filter((path) => /\/(input_tokens|count_tokens)$/.test(path)).length;
    assert.ok(paths.length > counted && paths.length - counted <= models && counted <= counts, JSON.stringify(paths));
    const db = await rawStore(at);
    t.after(() => db.close());
    const entries = await db.all("SELECT record FROM pi_entries");
    assert.equal(entries.filter(({ record }) => (typeof record === "string" ? JSON.parse(record) : record).kind === KINDS.end).length, 1);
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

/** Holds the next model request until released; `asked` resolves when it arrives. */
function hold(state) {
  let release, arrived;
  const held = new Promise((resolve) => (release = resolve));
  const asked = new Promise((resolve) => (arrived = resolve));
  state.wait = () => { state.wait = undefined; arrived(); return held; };
  return { asked, release };
}

test("claude-agent: the mark is the turn's that a taken message opens", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  // The run is a workspace's, so that workspace's token, which marks nothing, may send it a message too.
  const workspace = { "AgentRun-Workspace": "org-1" };
  const unmarked = client(at.baseUrl, at.scoped);
  const runId = await at.start({}, workspace);
  await at.settle(runId);
  const mark = () => at.store.settings.get(`gateway_refusal_asked:${runId}`);
  const send = (marked, extra = {}) => (marked ? at.api : unmarked)("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY, ...extra }, workspace);
  const settled = async () => { await follow(at.api, runId, ["completed", "failed"], { deadlineMs: 150_000 }); return (await at.api("GET", `/runs/${runId}`)).body; };

  const refused = await send(false, { max_cost_usd: 1 });
  assert.ok(refused.status >= 400, JSON.stringify(refused.body));
  assert.equal(await mark(), true, "a refused message");

  assert.equal((await send(false)).status, 202);
  assert.equal(await mark(), undefined, "an unmarked sender's turn");
  await settled();

  assert.equal((await send(true)).status, 202);
  assert.equal(await mark(), true, "a marked sender's turn");
  await settled();

  const own = await send(false, { refusal_asked: true });
  assert.equal(own.status, 422, JSON.stringify(own.body));
  assert.equal(await mark(), true, "a caller's own body sets nothing");
  for (const path of [`/runs/${runId}/export`, `/runs/${runId}/timeline`, `/runs/${runId}`]) {
    const read = await at.api("GET", path);
    assert.equal(read.status, 200, `${path} ${JSON.stringify(read.body)}`);
    assert.ok(!JSON.stringify(read.body).includes("refusal_asked"), path);
  }

  const gate = hold(at.state);
  at.state.refusal = SPENT;
  assert.equal((await send(true)).status, 202);
  await gate.asked;
  const steered = await send(false);
  assert.equal(steered.status, 202, JSON.stringify(steered.body));
  assert.equal(await mark(), true, "a steer into a live turn");
  gate.release();
  const run = await settled();
  assert.ok(run.error.message.includes(REFUSAL_OVER), JSON.stringify(run));
  assert.equal(run.gateway_refusal?.name, "made-up-alias", JSON.stringify(run));
});

test("a turn's refusal is cleared by a later answer of the same conversation alone", () => {
  const [main, child] = [gatewayRefusalOf("Budget has been exceeded! Key=main"), gatewayRefusalOf("Budget has been exceeded! Key=child")];
  const says = (words, state = "failed") => ({ state, summary: words });
  const turn = (...steps) => { const refusals = refusalsOfTurn(); for (const step of steps) step(refusals); return refusals; };
  const sent = (conversation) => (refusals) => refusals.sent(conversation);
  const heard = (refusal, conversation) => (refusals) => refusals.heard(refusal, conversation);
  const ended = says(`Failed: ${REFUSAL_OVER}`);
  const completed = says(`The helper answered: ${REFUSAL_OVER}`, "ended");
  assert.deepEqual(turn(heard(main, "child")).record(completed, true), { refusal: null }, "a completed run that quotes the sentence");
  assert.equal(turn(heard(main, "child")).record(completed, false), undefined);
  assert.deepEqual(turn(heard(main)).record({ state: "stopped", modelKeySpent: { said: REFUSAL_OVER } }, true), { refusal: main });
  assert.deepEqual(turn(sent(), heard(main), sent("child")).record(ended, true), { refusal: main }, "main refused, a sub-agent's request after");
  assert.deepEqual(turn(heard(main), heard(child, "child"), sent("child")).record(ended, true), { refusal: main });
  assert.equal(turn(heard(main), sent()).record(ended, true), undefined, "nothing held, and the end says a refusal");
  assert.deepEqual(turn(heard(main), sent()).record(says("another error"), true), { refusal: null });
  assert.equal(turn(heard(main)).record(says("another error"), true), undefined, "no later request passed the refusal: a harness's own words for it say nothing");
  assert.deepEqual(turn(heard(main)).record(says("another error", "stopped"), true), { refusal: null }, "a stop of a run that heard one");
  assert.deepEqual(turn(sent()).record(ended, true), { refusal: null }, "the turn heard none");
  assert.equal(turn(sent()).record(ended, false), undefined, "a resumed turn that heard none");
  assert.equal(turn(heard(main), sent()).record(says("another error"), false), undefined);
  assert.deepEqual(turn(heard(main)).record(ended, false), { refusal: main });
});

test("an end with no words of its own is judged on this turn's model error, and no record is made where it can't be read", async () => {
  const main = gatewayRefusalOf("Budget has been exceeded! Key=main");
  const noAnswer = { state: "failed", summary: noAnswerEnd("failed") };
  const heard = () => { const refusals = refusalsOfTurn(); refusals.heard(main); return refusals; };
  assert.deepEqual(await refusalRecordOf(heard(), noAnswer, true, async () => REFUSAL_OVER), { refusal: main });
  const passed = heard();
  passed.sent();
  assert.deepEqual(await refusalRecordOf(passed, noAnswer, true, async () => "another error"), { refusal: null }, "a later request passed it");
  assert.equal(await refusalRecordOf(heard(), noAnswer, true, async () => { throw new Error("the journal did not read"); }), undefined);
  const error = (errorMessage) => ({ kind: "pi.assistant", model: [{ stopReason: "error", errorMessage }] });
  assert.equal(piTurnError([error("first"), { kind: KINDS.end }]), undefined, "an earlier turn's error");
  assert.equal(piTurnError([error("first"), { kind: KINDS.end }, error("second")]), "second");
  assert.equal(piTurnError([error("job's"), { kind: KINDS.jobEnd }, error("after it")]), "job's");
  assert.equal(piTurnError([error("retried"), { kind: "pi.assistant", model: [{ stopReason: "stop" }] }]), undefined, "answered since");
});

test("pi: a turn refused, then a later one that ends on another error with no words of its own, has null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "pi");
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

test("pi: a turn refused, that goes on to an answer and then fails at the provider, has null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "pi");
  let asked = 0;
  at.state.refusal = () => [{ status: 429, type: "budget_exceeded", message: WORDS }, undefined][asked++] ?? (asked > 2 ? { status: 400, type: "invalid_request_error", message: "made-up upstream failure" } : undefined);
  at.state.call = () => { at.state.call = undefined; return { name: "bash", input: { command: "true" } }; };
  const run = await at.settle(await at.start());
  assert.ok(asked > 2 && run.error.message.includes("made-up upstream failure"), `${asked} ${JSON.stringify(run)}`);
  assert.equal(run.gateway_refusal, null);
});

test("pi: a journal that does not read at the end leaves the field off, and the end is written", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "pi");
  const scan = RunStorage.prototype.scanEntries;
  let failed = 0;
  // The read the end's record makes, and no other: it is asked for from under refusalRecordOf.
  t.mock.method(RunStorage.prototype, "scanEntries", function (...args) {
    if (!new Error().stack.includes("refusalRecordOf")) return scan.apply(this, args);
    failed += 1;
    return Promise.reject(new Error("the journal did not read"));
  });
  at.state.refusal = SPENT;
  const run = await at.settle(await at.start());
  assert.equal(failed, 1);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.ok(run.error.message.includes(REFUSAL_OVER) && run.ended_at, JSON.stringify(run));
  assert.ok(!("gateway_refusal" in run), JSON.stringify(run));
});

test("a turn that heard a refusal and ends with no words has no record, never null", async () => {
  const main = gatewayRefusalOf("Budget has been exceeded! Key=main");
  const heard = () => { const refusals = refusalsOfTurn(); refusals.heard(main); refusals.sent(); return refusals; };
  for (const summary of [noAnswerEnd("failed"), noAnswerEnd("interrupted"), "", undefined]) {
    assert.equal(heard().record({ state: "failed", summary }, true), undefined, String(summary));
    assert.equal(await refusalRecordOf(heard(), { state: "failed", summary }, true, async () => undefined), undefined, String(summary));
    assert.deepEqual(refusalsOfTurn().record({ state: "failed", summary }, true), { refusal: null }, "a turn that heard none");
  }
  assert.deepEqual(heard().record({ state: "failed", summary: "another error" }, true), { refusal: null });
  assert.deepEqual(heard().record({ state: "ended" }, true), { refusal: null }, "a completed end");
});

/** The next read of `runId` that asks for the facts, with `meanwhile` done between its body and its facts. */
async function readAcross(t, at, store, runId, meanwhile) {
  const get = store.runs.get;
  let armed = true;
  const mock = t.mock.method(store.runs, "get", async (...args) => {
    if (armed && new Error().stack.includes("shownGatewayRefusal")) {
      armed = false;
      await meanwhile();
    }
    return get(...args);
  });
  const read = (await at.api("GET", `/runs/${runId}`)).body;
  mock.mock.restore();
  assert.equal(armed, false, "the facts were asked for");
  return read;
}

const BLOCKED_TEAM = { status: 401, type: "auth_error", message: "Authentication Error, Team=made-up-team is blocked." };
const SPENT_TEAM = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Team=made-up-team Current cost: 1.5, Max budget: 1.25" };

for (const [what, first, extra, ends] of [
  ["an end", undefined, {}, ["completed", "failed"]],
  ["a reopened wait", SPENT, { on_model_key_spent: "wait" }, ["input_required", "input_required"]],
]) {
  test(`claude-agent: ${what} that lands between a read's body and its facts leaves the key off`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const opened = [];
    const at = await behindGateway(t, "claude-agent", { openStore: async (args) => (opened.push(await openStore(args)), opened.at(-1)) });
    // The server opens its store first, its runner after.
    const [served] = opened;
    at.state.refusal = first;
    const runId = await at.start(extra);
    const before = await at.settle(runId);
    assert.equal(before.status, ends[0], JSON.stringify(before));
    assert.ok("gateway_refusal" in before, JSON.stringify(before));
    at.state.refusal = first ? BLOCKED_TEAM : SPENT_TEAM;
    const across = await readAcross(t, at, served, runId, async () => {
      assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY })).status, 202);
      await at.settle(runId);
    });
    assert.deepEqual([across.status, across.ended_at], [before.status, before.ended_at], "the older body");
    assert.ok(!("gateway_refusal" in across), JSON.stringify(across.gateway_refusal));
    const after = (await at.api("GET", `/runs/${runId}`)).body;
    assert.deepEqual([after.status, after.gateway_refusal?.name], [ends[1], "made-up-team"], JSON.stringify(after));
    assert.deepEqual((await at.api("GET", `/runs/${runId}`)).body.gateway_refusal, after.gateway_refusal, "nothing moved");
  });
}

const BLOCKED_RAW = /Authentication Error|made-up-team|is blocked\b/;
for (const harness of ["claude-agent", "codex", "pi"]) {
  test(`${harness}: a blocked key on a run that does not wait ends in the whole sentence, with its facts`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await behindGateway(t, harness);
    at.state.refusal = BLOCKED_TEAM;
    const run = await at.settle(await at.start());
    assert.equal(run.status, "failed", JSON.stringify(run));
    assert.ok(run.error.message.includes(REFUSAL_BLOCKED), run.error.message);
    const { gateway_refusal: facts, ...rest } = run;
    assert.deepEqual([facts?.owner, facts?.state, facts?.name], ["team", "blocked", "made-up-team"], JSON.stringify(run));
    assert.doesNotMatch(JSON.stringify(rest), BLOCKED_RAW);
    for (const path of [`/runs/${run.run_id}/timeline`, `/runs/${run.run_id}/export`, "/runs"]) {
      assert.doesNotMatch(JSON.stringify((await at.api("GET", path)).body), BLOCKED_RAW, path);
    }
    const db = await rawStore(at);
    t.after(() => db.close());
    const tables = await db.all(onPostgres ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()" : "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    for (const { name } of tables) {
      const rows = (await db.all(`SELECT * FROM "${name}"`)).filter((row) => !(name === "settings" && row.key === `gateway_refusal:${run.run_id}`));
      assert.doesNotMatch(JSON.stringify(rows, (_, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value)), BLOCKED_RAW, name);
    }
  });
}

for (const [what, options, refusal, workspaceSender, field] of [
  ["a provider's own 401", {}, { status: 401, type: "auth_error", message: "litellm.AuthenticationError: Authentication Error, Team=made-up-team is blocked. A second sentence (gateway_refusal)" }, false, null],
  ["an unmarked run", {}, BLOCKED_TEAM, true, undefined],
  ["a gateway that is not LiteLLM", { kind: "" }, BLOCKED_TEAM, false, null],
]) {
  test(`claude-agent: ${what} keeps the words it had`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await behindGateway(t, "claude-agent", options);
    at.state.refusal = refusal;
    const workspace = workspaceSender ? { "AgentRun-Workspace": "org-1" } : {};
    const runId = await at.start({}, workspace, workspaceSender ? client(at.baseUrl, at.scoped) : at.api);
    await follow(at.api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
    const run = (await at.api("GET", `/runs/${runId}`)).body;
    assert.ok(run.error.message.includes("Authentication Error, Team=made-up-team is blocked"), run.error.message);
    assert.doesNotMatch(run.error.message, /second sentence|\(gateway_refusal\)/i, "its first sentence alone, as any provider's 401");
    assert.equal(run.gateway_refusal, field, JSON.stringify(run));
  });
}

// What Grep reads of a refused run: the whole fixed sentence in a failed run's error, a run_failed one that is no
// workflow's, or in what a waiting run's wait said.
for (const harness of ["claude-agent", "codex", "pi", "opencode"]) {
  for (const [what, refusal, sentence, state] of [["a spent budget", SPENT, REFUSAL_OVER, "over"], ["a blocked key", BLOCKED_TEAM, REFUSAL_BLOCKED, "blocked"]]) {
    for (const wait of [false, true]) {
      test(`${harness}: ${what}, ${wait ? "waiting" : "not waiting"}, reads as Grep's reader asks`, { timeout: 400_000, skip: noSetpriv || (harness === "opencode" && noOpenCode) }, async (t) => {
        const at = await behindGateway(t, harness);
        at.state.refusal = refusal;
        const run = await at.settle(await at.start(wait ? { on_model_key_spent: "wait" } : {}));
        if (wait) {
          assert.equal(run.status, "input_required", JSON.stringify(run));
          assert.ok(run.pending.said.includes(sentence), run.pending.said);
        } else {
          assert.deepEqual([run.status, run.error.code], ["failed", "run_failed"], JSON.stringify(run));
          assert.notEqual(run.error.details?.reason, "workflow_failed");
          assert.ok(run.error.message.includes(sentence), run.error.message);
        }
        assert.equal(run.gateway_refusal?.state, state, JSON.stringify(run));
      });
    }
  }
}

test("claude-agent: a turn refused, then resumed after its runner died, has no key", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { runnerTiming: { leaseMs: 6_000, stopMarginMs: 2_000, renewEveryMs: 1_000, cleanupMs: 1_000, releaseMarginMs: 500 } });
  let asked = 0, gate;
  at.state.refusal = () => {
    if (asked++ !== 0) return undefined;
    gate = hold(at.state);
    return { status: 429, type: "budget_exceeded", message: WORDS };
  };
  const runId = await at.start();
  while (gate === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
  await gate.asked;
  await at.crashRunner();
  gate.release();
  const run = await at.settle(runId);
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert.ok(!("gateway_refusal" in run), JSON.stringify(run));
});

// pi writes no turn start: its turn opens with its message's own entry (pi.user, or the host's input entry).
test("pi: a refused turn whose runner is lost before its end has the facts or no key, never null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "pi", { runnerTiming: { leaseMs: 6_000, stopMarginMs: 2_000, renewEveryMs: 1_000, cleanupMs: 1_000, releaseMarginMs: 500 } });
  // The runner that heard the refusal dies at its end's own commit, its refused answer journaled before it.
  const commit = RunStorage.prototype.commit;
  let lost = false, asked = 0, before;
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    if (lost || !JSON.stringify(batches).includes('"agentrun.end"')) return commit.call(this, batches, ...rest);
    lost = true;
    before = asked;
    await at.crashRunner();
    throw new Error("the runner died");
  });
  at.state.refusal = () => (asked++, SPENT);
  const runId = await at.start();
  const run = await at.settle(runId);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.ok(run.error.message.includes(REFUSAL_OVER), run.error.message);
  t.diagnostic(`model requests: ${before} before the runner was lost, ${asked - before} after`);
  assert.ok(!("gateway_refusal" in run) || run.gateway_refusal !== null, `${asked} model requests: ${JSON.stringify(run)}`);
});

const ORDINARY = { status: 400, type: "invalid_request_error", message: "made-up upstream failure" };

test("pi: a fresh turn's ordinary failure reads an explicit null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "pi");
  at.state.refusal = ORDINARY;
  const run = await at.settle(await at.start());
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.ok(run.error.message.includes("made-up upstream failure"), run.error.message);
  assert.equal(run.gateway_refusal, null, JSON.stringify(run));
});

// No door a trigger's turn comes through marks it, so the test sets the mark, before any runner claims the run.
test("pi: a fresh trigger turn's ordinary failure reads an explicit null", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  let api, opened;
  const signing = mintSecret();
  const hook = await hookServer(t, async (res, sent) => {
    opened = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, model_key: KEY, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    res.writeHead(opened.status < 300 ? 202 : 500, { "content-type": "application/json" }).end("{}");
  });
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const data = join(await scratch(t), "agents");
  const launchHook = { url: hook.url, secret: signing };
  // The agent and its trigger are saved on a server with no workspace list; its event is taken by the marked one.
  const first = await behindGateway(t, "pi", { data, launchHook, apiOnly: false, tokens: undefined, workspaceTokens: undefined, faux: undefined });
  const open = client(first.baseUrl, first.token);
  const saved = await open("POST", "/agents", { definition: { id: "fired", name: "fired", instructions: "Answer.", tools: [], harness: "pi" } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const created = await open("POST", "/triggers", { name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "fired", input: { content: "Answer the thread." }, max_cost_usd: 1 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // Stopped whole: close() leaves its runner, which would claim the run before the mark is set.
  await first.stop();
  const [host, scoped] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const at = await serve(t, { data, launchHook, faux: undefined, runner: false, apiOnly: true, tokens: [{ id: "host", token: host }, { id: "scoped", token: scoped }], workspaceTokens: ["scoped"] });
  api = client(at.baseUrl, host);
  const { id, signing_secret: secret } = created.body;
  first.state.refusal = ORDINARY;
  const body = JSON.stringify({ conversation: "T01:C02:1", text: "First." });
  const [msg, stamp] = [`msg_${randomBytes(8).toString("hex")}`, Math.floor(Date.now() / 1000)];
  const sent = await fetch(`${at.baseUrl}/hooks/${id}`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": msg, "webhook-timestamp": String(stamp), "webhook-signature": new Webhook(secret).sign(msg, new Date(stamp * 1000), body) }, body });
  assert.ok(sent.ok, `${sent.status} ${await sent.text()}`);
  while (opened === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  // Longer than a runner's poll: a runner still up would have claimed the run by now.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal((await at.store.runs.get(opened.body.run_id)).state, "queued", "no runner has the run before its mark");
  await at.store.settings.put(gatewayRefusalAskedKey(opened.body.run_id), true);
  t.after(await startInProcessRunner(data, { faux: undefined }));
  await follow(api, opened.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
  const run = (await api("GET", `/runs/${opened.body.run_id}`)).body;
  assert.equal(run.status, "failed", JSON.stringify(run));
  const db = await rawStore(at);
  t.after(() => db.close());
  assert.ok((await db.all("SELECT record FROM pi_entries")).some(({ record }) => record.includes('"agentrun.input"')), "the turn opened with the host's input entry");
  assert.equal(run.gateway_refusal, null, JSON.stringify(run));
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

test("claude-agent: a second write of an end and a repair of it leave the facts as the end that is shown", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { runner: false });
  const runId = await at.start();
  const [claim] = await at.store.runs.claimMany("runner-1", 1, { leaseMs: 60_000 });
  const end = (name) => at.store.runs.update(claim, { state: "failed", summary: REFUSAL_OVER, gatewayRefusal: { refusal: { ...RECORD, name } } });
  await end("first");
  const shown = (await at.api("GET", `/runs/${runId}`)).body;
  assert.equal(shown.gateway_refusal?.name, "first", JSON.stringify(shown));
  await assert.rejects(end("second"), "the end is written once");
  await at.store.runs.repairEnd(runId, claim.epoch, { cost: { costUsd: 0.5, costUpperBound: false } });
  const after = (await at.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([after.ended_at, after.gateway_refusal], [shown.ended_at, shown.gateway_refusal], JSON.stringify(after));
});

test("claude-agent: a stop leaves a waiting run's facts with its wait, and a cancel takes both", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent");
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.ok(waiting.gateway_refusal, JSON.stringify(waiting));
  assert.equal((await at.api("POST", `/runs/${runId}/stop`)).status, 200);
  const stopped = (await at.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([stopped.pending?.said, stopped.gateway_refusal], [waiting.pending.said, waiting.gateway_refusal], JSON.stringify(stopped));
  const cancelled = await at.api("POST", `/runs/${runId}/cancel`);
  assert.ok(cancelled.status < 300, JSON.stringify(cancelled.body));
  await follow(at.api, runId, ["cancelled"], { deadlineMs: 150_000 });
  const run = (await at.api("GET", `/runs/${runId}`)).body;
  assert.ok(!JSON.stringify([run.error, run.pending]).includes("(gateway_refusal)"), JSON.stringify(run));
  assert.ok(!("gateway_refusal" in run), JSON.stringify(run));
});

test("claude-agent: a message still waiting when its turn ends opens the next turn with its own sender's mark", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { runner: false });
  const done = [];
  for (const [sender, expected] of [[{}, undefined], [{ refusal_asked: true }, true]]) {
    const runId = await at.start();
    const [claim] = await at.store.runs.claimMany("runner-1", 1, { leaseMs: 60_000, except: done });
    done.push(runId);
    await at.store.command(runId, { kind: "steer", body: { text: "Go on.", ...sender } });
    await at.store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", gatewayRefusal: { refusal: null } });
    assert.equal((await at.store.runs.get(runId)).state, "running", "opened again");
    assert.equal(await at.store.settings.get(`gateway_refusal_asked:${runId}`), expected, JSON.stringify(sender));
  }
});

test("claude-agent: an answer leaves a waiting run's mark, and a message to a spent wait brings its sender's", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "claude-agent", { definition: { tools: ["ask_person"] } });
  const workspace = { "AgentRun-Workspace": "org-1" };
  const unmarked = client(at.baseUrl, at.scoped);
  const send = async (runId, content) => assert.equal((await unmarked("POST", `/runs/${runId}/messages`, { content, model_key: KEY }, workspace)).status, 202);
  const mark = (runId) => at.store.settings.get(`gateway_refusal_asked:${runId}`);
  const ask = (request) => {
    const name = request.body.tools?.map((tool) => tool.name).find((one) => one.endsWith("ask_person"));
    at.state.call = undefined;
    return name ? { name, input: { question: "Which bird?" } } : undefined;
  };
  at.state.call = ask;
  const asking = await at.start({}, workspace);
  assert.equal((await at.settle(asking)).status, "input_required");
  await send(asking, "A heron.");
  assert.equal(await mark(asking), true, "an answer");
  await follow(at.api, asking, ["completed", "failed"], { deadlineMs: 150_000 });

  at.state.refusal = SPENT;
  const spent = await at.start({ on_model_key_spent: "wait" }, workspace);
  assert.equal((await at.settle(spent)).pending?.kind, "model_key_spent");
  at.state.refusal = undefined;
  await send(spent, "Go on.");
  assert.equal(await mark(spent), undefined, "a message to a spent wait");
});
