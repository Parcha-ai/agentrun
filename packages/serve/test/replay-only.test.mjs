// A run create sent with `AgentRun-Replay-Only: true` (replayonly/1): a read of the answer its Idempotency-Key holds at
// the create's route, which starts nothing. A key that holds nothing is 404 and nothing is made (no agent, revision or
// run, whatever the body); a key whose create answered replays that answer, marked, `input` null; a key whose run the
// store has (its answer lost to a restart) answers that run; a key whose create is still at work, on this server or
// another on the store, is 409 idempotency_in_progress; a key of another workspace holds nothing here.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, client, scratch, serve } from "./support.mjs";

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

test("a read while the key's create is at work is 409 idempotency_in_progress, the create marked at work in the store meanwhile; once it answers, the read replays it and the mark is gone", { timeout: 120_000 }, async (t) => {
  const hold = holdAt("/runs");
  const { api, store } = await serve(t, { runner: false, beforeKeep: hold.beforeKeep });
  const key = { "idempotency-key": "at-work" };
  const posting = api("POST", "/runs", inline(), key);
  const answer = await hold.reached;
  const read = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([read.status, read.body.error?.code, read.body.error?.retryable], [409, "idempotency_in_progress", true], JSON.stringify(read.body));
  // What another server on the store reads of it (the next test): one mark, under the key's origin.
  const held = await marks(store);
  assert.equal(held.length, 1, JSON.stringify(held));
  assert.ok(held[0].startsWith(`${markPrefix("at-work")}.`), held[0]);
  hold.release();
  const created = await posting;
  assert.deepEqual([created.status, created.body.run_id], [202, answer.run_id], JSON.stringify(created.body));
  const after = await api("POST", "/runs", {}, { ...key, ...READ });
  assert.deepEqual([after.status, after.body.run_id], [202, answer.run_id], JSON.stringify(after.body));
  assert.deepEqual(await marks(store), [], "the mark goes when the create answers");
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
