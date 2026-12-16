// A run create sent with `AgentRun-Replay-Only: true` (replayonly/1): a read of the answer its Idempotency-Key holds at
// the create's route, which starts nothing. A key that holds nothing is 404 and nothing is made (no agent, revision or
// run, whatever the body); a key whose create answered replays that answer, marked, `input` null; a key whose run the
// store has (its answer lost to a restart, or its create still at work) answers that run; a key whose create is still at
// work with no run yet, on this server or another on the store, is 409 idempotency_in_progress; a key of another
// workspace holds nothing here, kept answer or run. The create's at-work mark never decides the create (a write or a
// removal the store refuses), and a read gives back none of the launch secrets the create was handed.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, client, scratch, serve, withEnv } from "./support.mjs";

const READ = { "agentrun-replay-only": "true" };
const DEFINITION = { name: "Expert 42", description: "Answers questions.", instructions: "Answer.", skills: [], tools: [] };
const inline = (content = "What is six times seven?") => ({ external: { source: "host", kind: "expert", id: "42", version: 7 }, definition: DEFINITION, input: { content } });

/** Every run and agent the server has, by id: what a read must leave as it found it. */
async function made(api) {
  const runs = (await api("GET", "/runs?limit=100")).body.runs.map((run) => run.run_id);
  const agents = (await api("GET", "/agents?limit=100")).body.agents.map((one) => one.agent_id);
  return { runs, agents };
}

/** The marks of creates at work under keys, as the store holds them (server.ts keyAtWork). */
const marks = async (store) => (await store.settings.all({ prefix: "idempotency.at_work." })).map((row) => row.key);

/** The prefix of the marks keyAtWork writes for an unscoped POST /runs under `key`: its origin, the slot hashed. */
const markPrefix = (key) => `idempotency.at_work.idk_${createHash("sha256").update(`/runs\n${key}`).digest("hex").slice(0, 32)}`;

/** A gate for the server's beforeKeep seam: `reached` once a create under `path` has its answer, held until `release`. */
function holdAt(path) {
  const hold = { armed: true };
  hold.reached = new Promise((resolve) => (hold.reach = resolve));
  hold.held = new Promise((resolve) => (hold.release = resolve));
  hold.beforeKeep = async (at, answer) => {
    if (at !== path || !hold.armed) return;
    hold.armed = false;
    hold.reach(answer);
    await hold.held;
  };
  return hold;
}

test("a read under a key that holds nothing is 404 on both create routes, and starts nothing: no agent, revision or run, though it carries a whole create's body", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const before = await made(api);
  const inlineRead = await api("POST", "/runs", inline(), { "idempotency-key": "never-sent", ...READ });
  assert.deepEqual([inlineRead.status, inlineRead.body.error?.code], [404, "not_found"], JSON.stringify(inlineRead.body));
  const agentRead = await api("POST", "/agents/calc/runs", { input: { content: "Answer soon." } }, { "idempotency-key": "never-sent", ...READ });
  assert.deepEqual([agentRead.status, agentRead.body.error?.code], [404, "not_found"], JSON.stringify(agentRead.body));
  assert.deepEqual(await made(api), before, "no agent and no run was made");
  assert.deepEqual(await marks(store), [], "a read marks no create at work");
  // A key that holds nothing is not taken by the read: a create under it afterwards starts its run.
  const created = await api("POST", "/runs", inline(), { "idempotency-key": "never-sent" });
  assert.deepEqual([created.status, created.headers.get("idempotent-replayed")], [202, null], JSON.stringify(created.body));
});

test("a read under a key whose create answered replays that answer, marked, with input null and the run's location; it starts nothing more", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  for (const [path, body] of [["/runs", inline()], ["/agents/calc/runs", { input: { content: "Answer soon." } }]]) {
    const key = { "idempotency-key": `kept${path}` };
    const created = await api("POST", path, body, key);
    assert.equal(created.status, 202, JSON.stringify(created.body));
    assert.deepEqual(created.body.input, body.input, "the create's own answer holds the input it sent");
    const before = await made(api);
    const read = await api("POST", path, {}, { ...key, ...READ });
    assert.deepEqual([read.status, read.headers.get("idempotent-replayed"), read.headers.get("location"), read.body.run_id], [202, "true", `/v2/runs/${created.body.run_id}`, created.body.run_id], JSON.stringify(read.body));
    assert.equal(read.body.input, null, "the read sent no body to give back");
    assert.equal(read.body.agent_id, created.body.agent_id);
    assert.deepEqual(await made(api), before, `${path}: nothing more made`);
    // The key's create route is the key's: the same key sent to the other create route holds nothing there.
    const other = path === "/runs" ? "/agents/calc/runs" : "/runs";
    assert.equal((await api("POST", other, {}, { ...key, ...READ })).status, 404, `${path}'s key read at ${other}`);
  }
  assert.deepEqual(await marks(store), [], "each create's mark goes when it answers");
});

test("a read under a key whose answer was lost to a restart answers the run the store started under it", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data, runner: false });
  // A directory where the kept keys' file is written first: no save lands, so the restart finds a run in the store under
  // the key and no kept answer.
  const partial = join(data, ".idempotency.json.partial");
  await mkdir(partial);
  const key = { "idempotency-key": "lost-answer" };
  const created = await first.api("POST", "/runs", inline(), key);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  await first.close();
  assert.equal(existsSync(join(data, ".idempotency.json")), false, "no key was saved");
  await rm(partial, { recursive: true });
  const next = await serve(t, { data, runner: false });
  const api = client(next.baseUrl, next.token);
  const read = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([read.status, read.headers.get("idempotent-replayed"), read.headers.get("location"), read.body.run_id, read.body.input], [202, "true", `/v2/runs/${created.body.run_id}`, created.body.run_id, null], JSON.stringify(read.body));
  assert.deepEqual((await made(api)).runs, [created.body.run_id], "one run");
});

/** A gate for the server's keyAtWorkAt seam: `reached` once a create's mark is written, held there (before the create
 *  reads its body) until `release`. `fail` names the steps where the seam throws as a store that refuses the write;
 *  `steps` is every step the seam saw, with its mark. */
function atWork({ hold = false, fail = [] } = {}) {
  const gate = { steps: [], armed: hold };
  gate.reached = new Promise((resolve) => (gate.reach = resolve));
  gate.held = new Promise((resolve) => (gate.release = resolve));
  gate.keyAtWorkAt = async (step, mark) => {
    gate.steps.push([step, mark]);
    if (fail.includes(step)) throw new Error(`the store refused the ${step} (a test's fault)`);
    if (step !== "work" || !gate.armed) return;
    gate.armed = false;
    gate.reach(mark);
    await gate.held;
  };
  return gate;
}

test("a read while the key's create is at work, before its run is in the store, is 409 idempotency_in_progress, the create marked at work in the store meanwhile; once it answers, the read replays it and the mark is gone", { timeout: 120_000 }, async (t) => {
  const gate = atWork({ hold: true });
  const { api, store } = await serve(t, { runner: false, keyAtWorkAt: gate.keyAtWorkAt });
  const key = { "idempotency-key": "at-work" };
  const posting = api("POST", "/runs", inline(), key);
  const mark = await gate.reached;
  const read = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([read.status, read.body.error?.code, read.body.error?.retryable], [409, "idempotency_in_progress", true], JSON.stringify(read.body));
  // What another server on the store reads of it (the next test): one mark, under the key's origin.
  assert.deepEqual(await marks(store), [mark]);
  assert.ok(mark.startsWith(`${markPrefix("at-work")}.`), mark);
  gate.release();
  const created = await posting;
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const after = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([after.status, after.body.run_id], [202, created.body.run_id], JSON.stringify(after.body));
  assert.deepEqual(await marks(store), [], "the mark goes when the create answers");
});

test("a read once the key's run is in the store answers that run, though its create is still at work: a key starts one run at most", { timeout: 120_000 }, async (t) => {
  const hold = holdAt("/runs");
  const { api } = await serve(t, { runner: false, beforeKeep: hold.beforeKeep });
  const key = { "idempotency-key": "run-made" };
  const posting = api("POST", "/runs", inline(), key);
  const answer = await hold.reached;
  const read = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([read.status, read.headers.get("idempotent-replayed"), read.body.run_id, read.body.input], [202, "true", answer.run_id, null], JSON.stringify(read.body));
  hold.release();
  assert.deepEqual([(await posting).body.run_id, (await made(api)).runs], [answer.run_id, [answer.run_id]]);
});

test("a create whose mark the store refuses to write starts its run once all the same; meanwhile a server that holds no answer under the key reads 404, and once it answers the read replays it", { timeout: 120_000 }, async (t) => {
  const gate = atWork({ hold: true, fail: ["mark"] });
  const { api, store } = await serve(t, { runner: false, keyAtWorkAt: gate.keyAtWorkAt });
  const key = { "idempotency-key": "unmarked" };
  const posting = api("POST", "/runs", inline(), key);
  await gate.reached;
  // Held before its body is read: no mark, no answer in the map, no run. This is what any server on the store reads of
  // the create until its run is in the store.
  assert.deepEqual(await marks(store), []);
  const read = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([read.status, read.body.error?.code], [404, "not_found"], JSON.stringify(read.body));
  gate.release();
  const created = await posting;
  assert.deepEqual([created.status, created.headers.get("idempotent-replayed")], [202, null], JSON.stringify(created.body));
  assert.deepEqual((await made(api)).runs, [created.body.run_id], "one run");
  const after = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([after.status, after.body.run_id], [202, created.body.run_id], JSON.stringify(after.body));
});

test("a create's mark is removed on every exit: a body refused before the key is checked, a key refused for another body, and a start that throws inside its work", { timeout: 120_000 }, async (t) => {
  const gate = atWork();
  const { api, store } = await serve(t, { runner: false, keyAtWorkAt: gate.keyAtWorkAt });
  const { uuidv7 } = await import("../dist/ids.js");
  const taken = uuidv7();
  assert.equal((await api("POST", "/runs", { ...inline("First."), run_id: taken })).status, 202);
  const cases = [
    ["a body refused", { ...inline(), revision: "r1" }, "body-refused", 422, "input_invalid"],
    ["the first body", inline(), "other-body", 202, undefined],
    ["another body under its key", inline("Something else."), "other-body", 409, "idempotency_mismatch"],
    ["a run id taken", { ...inline("Again."), run_id: taken }, "taken", 409, "run_exists"],
  ];
  for (const [what, body, key, status, code] of cases) {
    const answer = await api("POST", "/runs", body, { "idempotency-key": key });
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code], `${what}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(await marks(store), [], `${what}: no mark left`);
  }
  const written = gate.steps.filter(([step]) => step === "mark").map(([, mark]) => mark);
  const removed = gate.steps.filter(([step]) => step === "unmark").map(([, mark]) => mark);
  assert.equal(written.length, cases.length);
  assert.deepEqual(removed, written, "each mark written is removed");
});

test("a mark the store refuses to remove: the create answers all the same; where its run is in the store the read answers the run, and where no run was started the mark counts for 10 minutes at most", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const gate = atWork({ fail: ["unmark"] });
  const first = await serve(t, { data, runner: false, keyAtWorkAt: gate.keyAtWorkAt });
  // No kept answer lands (as in the restart test): the read after the restart has only the store to go on.
  const partial = join(data, ".idempotency.json.partial");
  await mkdir(partial);
  const created = await first.api("POST", "/runs", inline(), { "idempotency-key": "left-started" });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const refused = await first.api("POST", "/runs", { ...inline(), revision: "r1" }, { "idempotency-key": "left-refused" });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual((await marks(first.store)).length, 2, "both marks are left");
  await first.close();
  await rm(partial, { recursive: true });
  const next = await serve(t, { data, runner: false });
  const api = client(next.baseUrl, next.token);
  const started = await api("POST", "/runs", {}, { "idempotency-key": "left-started", ...READ });
  assert.deepEqual([started.status, started.body.run_id], [202, created.body.run_id], JSON.stringify(started.body));
  const held = await api("POST", "/runs", {}, { "idempotency-key": "left-refused", ...READ });
  assert.deepEqual([held.status, held.body.error?.code], [409, "idempotency_in_progress"], JSON.stringify(held.body));
  // Ten minutes on, as its time says: the mark is stale, the read is 404 and removes it.
  const [left] = (await next.store.settings.all({ prefix: markPrefix("left-refused") }));
  await next.store.settings.put(left.key, { at: Date.now() - 11 * 60_000 });
  const later = await api("POST", "/runs", {}, { "idempotency-key": "left-refused", ...READ });
  assert.deepEqual([later.status, later.body.error?.code], [404, "not_found"], JSON.stringify(later.body));
  assert.equal(await next.store.settings.get(left.key), undefined, "the stale mark is removed");
});

test("another server's create at work, as its mark in the store: a fresh mark is 409 though this server holds nothing under the key; one older than 10 minutes, left by a server that went down mid-create, holds nothing: 404, and the read removes it", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const markOf = (key) => `${markPrefix(key)}.${randomBytes(8).toString("hex")}`;
  const fresh = markOf("elsewhere");
  await store.settings.put(fresh, { at: Date.now() });
  const busy = await api("POST", "/runs", {}, { "idempotency-key": "elsewhere", ...READ });
  assert.deepEqual([busy.status, busy.body.error?.code], [409, "idempotency_in_progress"], JSON.stringify(busy.body));
  await store.settings.remove(fresh);
  const stale = markOf("elsewhere");
  await store.settings.put(stale, { at: Date.now() - 11 * 60_000 });
  const read = await api("POST", "/runs", {}, { "idempotency-key": "elsewhere", ...READ });
  assert.deepEqual([read.status, read.body.error?.code], [404, "not_found"], JSON.stringify(read.body));
  assert.equal(await store.settings.get(stale), undefined, "the stale mark is removed");
});

test("a read is 400 without an Idempotency-Key or with a value other than true, and starts nothing", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  const before = await made(api);
  const keyless = await api("POST", "/runs", inline(), READ);
  assert.deepEqual([keyless.status, keyless.body.error?.code], [400, "bad_request"], JSON.stringify(keyless.body));
  assert.match(keyless.body.error.message, /Idempotency-Key/);
  for (const value of ["false", "1", "TRUE"]) {
    const refused = await api("POST", "/runs", inline(), { "idempotency-key": "k", "agentrun-replay-only": value });
    assert.deepEqual([refused.status, refused.body.error?.code], [400, "bad_request"], `${value}: ${JSON.stringify(refused.body)}`);
  }
  assert.deepEqual(await made(api), before);
});

test("capabilities says the server reads a key (features.replay_only), and the document names the header on both create routes", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("GET", "/capabilities")).body.features.replay_only, true);
  const doc = (await server.api("GET", "/openapi.json")).body;
  for (const path of ["/runs", "/agents/{agent_id}/runs"]) {
    const op = doc.paths[path].post;
    const header = op.parameters.find((one) => one.name === "AgentRun-Replay-Only");
    assert.deepEqual([header?.in, header?.["x-agentrun-serve"]], ["header", "replayonly/1"], path);
    assert.ok(op.responses["404"], `${path}: 404 is documented`);
  }
});

const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");

test("a key is its workspace's: another workspace's read, and the operator's unscoped one, of a key W1's create holds are 404", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });
  const w1 = (method, path, body, headers = {}) => client(server.baseUrl, SCOPED)(method, path, body, { "agentrun-workspace": "org:one", ...headers });
  const w2 = (method, path, body, headers = {}) => client(server.baseUrl, SCOPED)(method, path, body, { "agentrun-workspace": "org:two", ...headers });
  const unscoped = client(server.baseUrl, OPERATOR);
  const w1Agent = await w1("POST", "/agents", { definition: { version: 1, name: "W1 agent", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(w1Agent.status, 201, JSON.stringify(w1Agent.body));
  const path = `/agents/${w1Agent.body.agent_id}/runs`;
  const key = { "idempotency-key": "w1-key" };
  const created = await w1("POST", path, { input: { content: "Hello." } }, key);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  for (const [who, api] of [["W2", w2], ["the operator, unscoped", unscoped]]) {
    const read = await api("POST", path, {}, { ...key, ...READ });
    assert.deepEqual([read.status, read.body.error?.code], [404, "not_found"], `${who}: ${JSON.stringify(read.body)}`);
  }
  const own = await w1("POST", path, {}, { ...key, ...READ });
  assert.deepEqual([own.status, own.body.run_id], [202, created.body.run_id], JSON.stringify(own.body));
});

test("a key's run in the store is its workspace's: with no answer kept, another workspace's read and the operator's unscoped one are 404, and W1's own answers its run", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const options = { data, runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] };
  const first = await serve(t, options);
  const partial = join(data, ".idempotency.json.partial");
  await mkdir(partial);
  const w1First = (method, path, body, headers = {}) => client(first.baseUrl, SCOPED)(method, path, body, { "agentrun-workspace": "org:one", ...headers });
  const w1Agent = await w1First("POST", "/agents", { definition: { version: 1, name: "W1 agent", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(w1Agent.status, 201, JSON.stringify(w1Agent.body));
  const key = { "idempotency-key": "w1-lost" };
  const path = `/agents/${w1Agent.body.agent_id}/runs`;
  const created = await w1First("POST", path, { input: { content: "Hello." } }, key);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  // POST /runs is served in a workspace too, but a key's slot is its create route's: this key started its run on the
  // agent's route, so the inline route's read in the same workspace holds no run under it.
  const inlineRead = await w1First("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([inlineRead.status, inlineRead.body.error?.code], [404, "not_found"], JSON.stringify(inlineRead.body));
  assert.ok(!JSON.stringify(inlineRead.body).includes(created.body.run_id), JSON.stringify(inlineRead.body));
  await first.close();
  assert.equal(existsSync(join(data, ".idempotency.json")), false, "no key was saved");
  await rm(partial, { recursive: true });
  const next = await serve(t, options);
  const as = (token, workspace) => (method, path, body, headers = {}) => client(next.baseUrl, token)(method, path, body, { ...(workspace ? { "agentrun-workspace": workspace } : {}), ...headers });
  for (const [who, api] of [["W2", as(SCOPED, "org:two")], ["the operator, unscoped", as(OPERATOR)]]) {
    const read = await api("POST", path, {}, { ...key, ...READ });
    assert.deepEqual([read.status, read.body.error?.code], [404, "not_found"], `${who}: ${JSON.stringify(read.body)}`);
  }
  const own = await as(SCOPED, "org:one")("POST", path, {}, { ...key, ...READ });
  assert.deepEqual([own.status, own.headers.get("idempotent-replayed"), own.body.run_id], [202, "true", created.body.run_id], JSON.stringify(own.body));
});

const KEYED_PARALLEL = new URL("./fixtures/faux-parallel-keys.mjs", import.meta.url).pathname;
/** A run key made here: distinct per case, and no credential-shaped literal for the source scan. */
const newKey = () => ["not-a-secret", "run-key", randomBytes(8).toString("hex")].join("-");
/** Whether `text` holds any 8 characters of `secret` in a row. */
const holdsRun = (text, secret) => {
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
  return false;
};
/** Every field name in `value`, at any depth. */
const namesIn = (value) => (Array.isArray(value) ? value.flatMap(namesIn) : value && typeof value === "object" ? Object.entries(value).flatMap(([name, inner]) => [name, ...namesIn(inner)]) : []);

test("a read gives back none of the launch secrets its create was handed: no keys, model_key or mcp_auth field, and no part of a key's value, from the kept answer or from the store's run", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const keyLog = join(dir, "parallel-keys.ndjson");
  writeFileSync(keyLog, "");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_TEST_FAUX_PARALLEL_KEYS: keyLog }, ["PARALLEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENT_MODEL_API_KEY", "AGENTRUN_SEAL_KEY", "AGENTRUN_TEST_FAUX_PARALLEL_KEYS"]);
  const options = { data, runner: false, fauxParallel: KEYED_PARALLEL };
  const first = await serve(t, options);
  assert.equal((await first.api("POST", "/agents", agent("searcher", { tools: ["web_search"], tool_settings: { web_search: { provider: "parallel" } } }))).status, 201);
  const partial = join(data, ".idempotency.json.partial");
  await mkdir(partial);
  const secret = newKey();
  const key = { "idempotency-key": "keyed-run" };
  // The key's value is in the run's words too (its input, so its title), where a read's body would show it uncut.
  const created = await first.api("POST", "/agents/searcher/runs", { input: { content: `Search the web for widgets with ${secret}.` }, keys: { PARALLEL_API_KEY: secret } }, key);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const secretFree = (where, body) => {
    const text = JSON.stringify(body);
    assert.equal(holdsRun(text, secret), false, `${where}: the body holds part of the key: ${text}`);
    assert.deepEqual(namesIn(body).filter((name) => ["keys", "model_key", "mcp_auth"].includes(name)), [], `${where}: ${text}`);
  };
  const kept = await first.api("POST", "/agents/searcher/runs", {}, { ...key, ...READ });
  assert.deepEqual([kept.status, kept.body.run_id], [202, created.body.run_id], JSON.stringify(kept.body));
  secretFree("the kept answer", kept.body);
  await first.close();
  await rm(partial, { recursive: true });
  const next = await serve(t, options);
  const stored = await client(next.baseUrl, next.token)("POST", "/agents/searcher/runs", {}, { ...key, ...READ });
  assert.deepEqual([stored.status, stored.body.run_id], [202, created.body.run_id], JSON.stringify(stored.body));
  secretFree("the store's run", stored.body);
});
