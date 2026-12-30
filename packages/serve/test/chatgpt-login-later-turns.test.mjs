// A run on a ChatGPT login its host supplies (`model_access` provider `chatgpt`), past its start: a runner of a release
// that can't read its launch would claim its next turn and fail it, so nothing that brings the run back to a claim is
// taken while one is there. A message, a raise of its cap, an approval's answer and an attach that wakes it are 503
// `unavailable`, retryable, with nothing written; a tool setting that would answer its call leaves it parked. Once every
// runner knows the login each is taken. A run on a Claude login is taken by those runners as before, and stopping or
// cancelling a run never waits on a runner's release. A run on an OpenCode Go login (provider `opencode`) waits the same way.
//
// No runner is started: each row in `runners` is put there, and each run is left as its runner leaves it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { WebSocket } from "ws";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { CHATGPT_LOGIN_FLOOR, MODEL_LOGIN_FLOOR, OPENCODE_LOGIN_FLOOR } from "../dist/runner/presence.js";
import { loginTurnReadable } from "../dist/settings-wake.js";
import { asOwner, call, clientOwnerSession, serve } from "./support.mjs";
import { evidence } from "./turn-evidence.mjs";

const ROOT = 1;
const CALL = "call-1";
const LOGIN = { kind: "host_login", connection_id: "conn-0001", generation: 3 };

/** The owner's answer to run `id`'s waiting call: a token never gives one. */
async function answer(at, id) {
  const { cookie, origin } = (at.owner ??= await clientOwnerSession(at));
  const { status, json } = await call(at.port, { method: "POST", path: `/v2/runs/${id}/approvals/${CALL}`, headers: { "content-type": "application/json", cookie, origin }, body: { decision: "allow" } });
  return { status, body: json };
}

const HARNESSES = { chatgpt: "codex", claude: "claude-agent", opencode: "opencode" };
/** A server with no runner of its own, an agent of each login's harness, and one runner row whose version `runner` sets. */
async function server(t) {
  const made = await serve(t, { runner: false, accounts: true, openSetup: true });
  const { store } = made;
  for (const harness of Object.values(HARNESSES)) await store.agents.create({ id: harness, name: harness }, { id: `rev-${harness}`, kind: "agentic", body: { instructions: "Answer.", harness, tools: ["web_fetch"] } });
  const runner = (version) => store.runners.put({ runner: "runner-old", incarnation: "i-old", refused: null, slots: 4, version });
  // This release takes a Claude login, and can't read a launch on a ChatGPT one.
  await runner(MODEL_LOGIN_FLOOR);
  /** Run `id` on its host's `provider` login, its `entries` written under a claim, let go as `end` says. */
  async function run(id, { provider = "chatgpt", entries = [], end = { state: "ended" }, launch = {} } = {}) {
    const harness = HARNESSES[provider];
    await store.runs.create({ id, agentId: harness, revisionId: `rev-${harness}` }, { body: {
      input: { content: "Start." }, title: id, place: { mode: "runner" }, harness, max_cost_usd: 1, model_access: { ...LOGIN, provider }, ...launch,
    } });
    const claim = await store.claim(id, "runner-gone", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    const all = [{ kind: "pi.user", model: [{ role: "user", content: "Start.", timestamp: Date.now() }] }, { kind: KINDS.turnStart, data: { at: Date.now() } }, ...entries];
    const writes = [];
    for (const entry of all) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, ...entry } });
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, ...writes], BACKGROUND_CONTEXT);
    await store.runs.update(claim, end);
    await store.release(claim);
  }
  /** What a claim of run `id` rests on: its row's state and wake, and its command rows. */
  const kept = async (id) => {
    const row = await store.runs.get(id);
    return { state: row.state, epoch: row.epoch, wakeAt: row.wakeAt ?? null, commands: (await store.commands(id, 0)).map((command) => command.kind) };
  };
  return { ...made, runner, run, kept };
}

const WAITS = { state: "parked" };
const ASKS = { kind: KINDS.ask, data: { callId: CALL, tool: "web_fetch", args: { url: "http://public.example/" }, requestedAt: new Date().toISOString() } };
const CAPPED = { kind: KINDS.budget, data: { pending: { kind: "budget", limit: "user", cap_usd: 1, spent_usd: 0.9, needs_usd: 1.2 }, words: "Paused at its $1 cap." } };

/** Each act that brings a run back to a claim: the run as it waits, the act, and what the act writes. */
const ACTS = {
  "a message to a finished run": { run: {}, act: ({ api }, id) => api("POST", `/runs/${id}/messages`, { content: "And then?" }, { "idempotency-key": `m-${id}` }), writes: ["steer"] },
  "a message to a run paused with nothing to do": { run: { end: { ...WAITS, summary: IDLE_PAUSED_WORDS } }, act: ({ api }, id) => api("POST", `/runs/${id}/messages`, { content: "And then?" }), writes: ["steer"] },
  "a message that declines a waiting call": { run: { entries: [ASKS], end: WAITS }, act: ({ api }, id) => api("POST", `/runs/${id}/messages`, { content: "Not that page." }), writes: ["deny"] },
  "an approval's answer": { run: { entries: [ASKS], end: WAITS }, act: answer, writes: ["approve"] },
  "a raise of the cap a run waits at": { run: { entries: [CAPPED], end: WAITS }, act: ({ api }, id) => api("PATCH", `/runs/${id}`, { max_cost_usd: 5 }), writes: ["raise"] },
};

for (const [name, { run: as, act, writes }] of Object.entries(ACTS)) {
  test(`${name} of a run on a ChatGPT login is 503 while a runner that can't read its launch is there, nothing written; taken once each can, and on a Claude login as before`, { timeout: 60_000 }, async (t) => {
    const at = await server(t);
    await at.run("run-1", as);
    await at.run("run-claude", { ...as, provider: "claude" });
    const before = await at.kept("run-1");
    const refused = await act(at, "run-1");
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "unavailable");
    assert.ok(refused.body.error.retry_after_ms > 0, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /runner-old at .*can't run it on its host's ChatGPT login/);
    assert.deepEqual(await at.kept("run-1"), before, "nothing was written");
    const claude = await act(at, "run-claude");
    assert.ok(claude.status < 300, `a Claude login's: ${claude.status} ${JSON.stringify(claude.body)}`);
    // Every runner at the floor: the same request, with the same key where it has one, is taken.
    await at.runner(CHATGPT_LOGIN_FLOOR);
    const taken = await act(at, "run-1");
    assert.ok(taken.status < 300, `${taken.status} ${JSON.stringify(taken.body)}`);
    assert.deepEqual((await at.kept("run-1")).commands, writes);
  });
}

test("each of them on a run on an OpenCode Go login is 503 while a runner of the ChatGPT login's release is there, nothing written, and is taken once each knows this one", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  for (const [i, [name, { run: as, act, writes }]] of Object.entries(ACTS).entries()) {
    await at.runner(CHATGPT_LOGIN_FLOOR);
    await at.run(`run-${i}`, { ...as, provider: "opencode" });
    const before = await at.kept(`run-${i}`);
    const refused = await act(at, `run-${i}`);
    assert.equal(refused.status, 503, `${name}: ${JSON.stringify(refused.body)}`);
    assert.match(refused.body.error.message, /runner-old at .*can't run it on its host's OpenCode Go login/);
    assert.deepEqual(await at.kept(`run-${i}`), before, `${name}: nothing was written`);
    await at.runner(OPENCODE_LOGIN_FLOOR);
    const taken = await act(at, `run-${i}`);
    assert.ok(taken.status < 300, `${name}: ${taken.status} ${JSON.stringify(taken.body)}`);
    assert.deepEqual((await at.kept(`run-${i}`)).commands, writes, name);
  }
});

test("an approval's answer already written answers its retry whatever runners are there: nothing more would be written", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  await at.runner(CHATGPT_LOGIN_FLOOR);
  await at.run("run-1", { entries: [ASKS], end: WAITS });
  assert.ok((await answer(at, "run-1")).status < 300);
  await at.runner(MODEL_LOGIN_FLOOR);
  const again = await answer(at, "run-1");
  assert.ok(again.status < 300, `${again.status} ${JSON.stringify(again.body)}`);
  assert.deepEqual((await at.kept("run-1")).commands, ["approve"], "no second row");
});

test("a raise of the current turn's budget (expected_turn_id) waits the same way", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  await at.store.runs.create({ id: "run-1", agentId: "codex", revisionId: "rev-codex" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, harness: "codex", max_cost_usd: 5, model_access: { ...LOGIN, provider: "chatgpt" },
    host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  await at.store.claim("run-1", "runner-gone", { leaseMs: 60_000 });
  await evidence(at.store, "run-1", 19);
  const raise = () => at.api("PATCH", "/runs/run-1", { expected_turn_id: "one", max_cost_micros: 8_000_000 }, { "idempotency-key": "raise" });
  const refused = await raise();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /can't run it on its host's ChatGPT login/);
  assert.deepEqual((await at.kept("run-1")).commands, []);
  await at.runner(CHATGPT_LOGIN_FLOOR);
  const taken = await raise();
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.deepEqual((await at.kept("run-1")).commands, ["raise"]);
});

test("a stop and a cancel of a run on a ChatGPT login are taken whatever runners are there", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  for (const act of ["stop", "cancel"]) {
    await at.run(`run-${act}`, { entries: [ASKS], end: WAITS });
    const taken = await at.api("POST", `/runs/run-${act}/${act}`);
    assert.ok(taken.status < 300, `${act}: ${taken.status} ${JSON.stringify(taken.body)}`);
    assert.deepEqual((await at.kept(`run-${act}`)).commands, [act]);
  }
});

test("an attach that would wake a run paused with nothing to do is 503 while a runner that can't read its launch is there, and the run stays paused", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  await at.run("run-1", { end: { ...WAITS, summary: IDLE_PAUSED_WORDS } });
  const before = await at.kept("run-1");
  const dial = () => {
    const ws = new WebSocket(`${at.url.replace(/^http/, "ws")}/v2/runs/run-1/attach/codex`, { headers: { authorization: `Bearer ${at.token}`, "agentrun-wake": "1" }, handshakeTimeout: 20_000 });
    t.after(() => ws.terminate());
    return new Promise((resolve, reject) => ws.once("unexpected-response", (_req, res) => resolve(res.statusCode)).once("open", () => resolve(101)).once("error", reject));
  };
  assert.equal(await dial(), 503);
  assert.deepEqual(await at.kept("run-1"), before, "not woken");
  // Every runner at the floor: the attach wakes the run and waits for its session.
  await at.runner(CHATGPT_LOGIN_FLOOR);
  void dial().catch(() => undefined);
  for (const until = Date.now() + 10_000; Date.now() < until && (await at.kept("run-1")).wakeAt === null;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.notEqual((await at.kept("run-1")).wakeAt, null, "woken");
});

test("a tool setting that answers a waiting call wakes no run on a ChatGPT login while a runner that can't read its launch is there: its call still waits for its person", { timeout: 60_000 }, async (t) => {
  const at = await server(t);
  const set = async (permission) => assert.equal((await asOwner(at)("PUT", "/settings/tools", { web_fetch: { permission } })).status, 200);
  await set("ask");
  await at.run("run-1", { entries: [ASKS], end: WAITS });
  await at.run("run-claude", { provider: "claude", entries: [ASKS], end: WAITS });
  await set("allow");
  assert.equal((await at.kept("run-1")).wakeAt, null, "left as it waits");
  assert.notEqual((await at.kept("run-claude")).wakeAt, null, "a Claude login's run is woken as before");
  await set("ask");
  await at.runner(CHATGPT_LOGIN_FLOOR);
  await set("allow");
  assert.notEqual((await at.kept("run-1")).wakeAt, null, "woken once each runner can read it");
});

test("while the runners can't be read, a tool setting wakes no run on a ChatGPT or an OpenCode Go login, and the read's failure stops no other run's wake", async () => {
  const model_access = { kind: "host_login", connection_id: "conn-0001", generation: 1 };
  const store = {
    runs: { launch: async (id) => ({ body: id === "keyed" ? {} : { model_access: { ...model_access, provider: id } } }) },
    runners: { live: async () => { throw new Error("the store is away"); } },
  };
  assert.deepEqual(await Promise.all(["chatgpt", "opencode", "claude", "keyed"].map((id) => loginTurnReadable(store, id))), [false, false, true, true]);
});
