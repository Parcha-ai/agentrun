// A run started with on_model_key_spent "wait" does not end when the model gateway refuses its own key for a spent budget:
// its turn ends, the run waits (input_required, idle, pending kind model_key_spent) and the next message, with its new key,
// continues the same run. Without the option, and for every other refusal, the run ends as before. The gateway is a loopback
// stand-in (fixtures/faux-gateway.mjs) refusing in LiteLLM's words.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mock, test } from "node:test";
import { WebSocket } from "ws";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { attachMessage } from "../dist/runner/codex-run-front.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { StoreBusy } from "../dist/store/store.js";
import { ended, entriesOf } from "./learn-support.mjs";
import { gatewayAnswers } from "./fixtures/faux-carry.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { gate, holds, LOST } from "./held-runner-support.mjs";
import { saysStore } from "./store-said.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, FAST_BEATS, follow, scratch, serve, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";
import { sandboxForClaim } from "./workspace-fake-processes.mjs";
const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY_ONE = `not-a-secret-${"spent-key-one"}-5c1e`;
const KEY_TWO = `not-a-secret-${"spent-key-two"}-7a90`;
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
const BLOCKED = { status: 401, type: "auth_error", message: "Authentication Error, Team=team-a is blocked. Update via `/team/unblock` if your admin." };
/** A server that holds a model key of its own, and whether a request went out on it. */
const OWN_KEY = { env: { AGENT_MODEL_API_KEY: "not-a-secret" } };
const onOwnKey = (post) => [post.headers.authorization, post.headers["x-api-key"]].some((sent) => sent === OWN_KEY.env.AGENT_MODEL_API_KEY || sent === `Bearer ${OWN_KEY.env.AGENT_MODEL_API_KEY}`);
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
/** A stand-in Docker (fixtures/fake-docker.mjs) on PATH, so an agent may name a sandbox computer. */
async function fakeDocker(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "spent-key-docker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [bin, state] = [join(dir, "bin"), join(dir, "state")];
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname}' "$@"\n`);
  await chmod(join(bin, "docker"), 0o755);
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW"]);
}

/** A server behind a gateway whose refusal the test turns on and off, and one agent of `harness`. */
async function behindGateway(t, harness, { gateway = {}, definition = {}, server: options = {}, env = {} } = {}) {
  await serverStoreOnTarget();
  saysStore(t);
  // A server on Postgres takes itself to serve others, and offers opencode only where it is named.
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex,opencode" }, ["AGENTRUN_SERVE_HARNESSES"]);
  const state = { refusal: undefined };
  const gw = await startFauxGateway({ text: "Answered.", refuse: () => state.refusal, ...gateway });
  t.after(() => gw.close());
  // A shared server requires an immutable installation for code mode. The test's temporary
  // Codex is user-owned, so test key rotation through its classic protocol on Postgres.
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : onPostgres && harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2", ...env }, NAMES);
  const server = await serve(t, { faux: undefined, ...options });
  const made = await server.api("POST", "/agents", agent("spender", { harness, max_cost_usd: 5, ...definition }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  const start = async (extra = {}) => {
    const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY_ONE, ...extra });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  const settle = async (runId, done) => {
    await follow(server.api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000, ...(done ? { done } : {}) });
    return (await server.api("GET", `/runs/${runId}`)).body;
  };
  return { ...server, gw, state, posts, start, settle };
}

if (onPostgres) test("a shared runner refuses a code-mode model on a user-owned Codex before sending the model key", { skip: noSetpriv }, async (t) => {
  const at = await behindGateway(t, "codex", { env: { AGENT_MODEL: "gpt-6.1-terra" } });
  const runId = await at.start({ on_model_key_spent: "wait" });
  const run = await at.settle(runId);
  assert.equal(run.status, "failed");
  assert.match(run.error?.message, /the run user could change Codex/);
  assert.equal(at.posts().length, 0);
});

for (const harness of ["pi", "claude-agent", "codex", "opencode"]) {
  test(`${harness}: a spent key leaves the run waiting, asked once and costing nothing, and the next message's key completes the same run`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await behindGateway(t, harness);
    at.state.refusal = SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    const waiting = await at.settle(runId);
    assert.deepEqual([waiting.status, waiting.state, waiting.pending?.kind], ["input_required", "idle", "model_key_spent"], JSON.stringify(waiting));
    assert.match(waiting.pending.said, /Budget has been exceeded/);
    assert.ok(!Number.isNaN(Date.parse(waiting.pending.at)), "at is a time");
    assert.ok(!JSON.stringify(waiting).includes(KEY_ONE), "no key in the read");
    assert.equal(waiting.error ?? null, null);
    assert.equal(waiting.cost?.usd ?? 0, 0, "the refused request cost nothing");
    const asked = at.posts().length;
    assert.equal(asked, 1, "the refused request is not asked again");
    at.state.refusal = undefined;
    const sent = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const done = await at.settle(runId, (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")));
    assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
    const later = at.posts().slice(asked);
    assert.equal(later[0].headers.authorization ?? `Bearer ${later[0].headers["x-api-key"]}`, `Bearer ${KEY_TWO}`);
    assert.match(later[0].raw, /heron/, "the conversation is kept");
  });
}

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: without the option, a spent budget at 429 ends the run in the gateway's words, asked once`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
    const at = await behindGateway(t, harness, { definition: { tools: ["wake"] } });
    at.state.refusal = { ...SPENT, status: 429 };
    const runId = await at.start();
    const run = await at.settle(runId);
    assert.deepEqual([run.status, run.pending], ["failed", null], JSON.stringify(run));
    assert.match(run.error?.message, /Budget has been exceeded! Current cost: 1\.02, Max budget: 1\.0/);
    assert.equal(at.posts().length, 1, "the refused request is not asked again");
    assert.equal(run.cost?.usd ?? 0, 0, "the refused request cost nothing");
    await until(async () => (await at.store.runs.get(runId)).endedAt !== null, 60_000, "the run's end");
  });
}

test("a run waiting on a spent key never goes on on the server's own key: a message brings the next one", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi", OWN_KEY);
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  at.state.refusal = undefined;
  const rows = (await at.store.commands(runId, 0)).length;
  const refused = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on." });
  assert.equal(refused.body.error?.code, "model_key_required", JSON.stringify(refused.body));
  assert.equal((await at.store.commands(runId, 0)).length, rows, "nothing is written");
  assert.deepEqual([(await at.settle(runId)).pending?.kind, at.posts().length], ["model_key_spent", 1], "it keeps waiting");
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  await at.settle(runId, () => at.posts().length === 2);
  assert.ok(!at.posts().some(onOwnKey), "never the server's own");
});

/** A webhook trigger of conversations on agent `spender` of `server`, and how to send its thread one event: the firing once
 *  it is no longer due. */
async function conversationOf(server) {
  const created = await server.api("POST", "/triggers", { name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "spender", input: { content: "Answer the thread." }, max_cost_usd: 1 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: secret } = created.body;
  const event = async (at, text) => {
    const body = JSON.stringify({ conversation: "T01:C02:1", text });
    const [msg, stamp] = [`msg_${randomBytes(8).toString("hex")}`, Math.floor(Date.now() / 1000)];
    const res = await fetch(`${at.baseUrl}/hooks/${id}`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": msg, "webhook-timestamp": String(stamp), "webhook-signature": new Webhook(secret).sign(msg, new Date(stamp * 1000), body) }, body });
    const { key } = await res.json();
    return until(async () => {
      const firing = (await at.api("GET", `/triggers/${id}/firings/${key}`)).body;
      return firing.status !== "due" && firing;
    }, 30_000, "the firing settled");
  };
  return { event };
}

// The doors besides POST /messages that open a run again, on a server that holds a key of its own.
const NEEDS_KEY = /spends only its caller's model keys/;

for (const wait of [true, false]) {
  test(`a grade's feedback round, the run started ${wait ? "to wait: the grade is kept and no round opens" : "without the option: the round opens as before"}`, { timeout: 200_000 }, async (t) => {
    // Merge a valid draft before grading. Leave promotion for later runs so its replay cannot race the request count.
    const at = await behindGateway(t, "pi", { ...OWN_KEY, gateway: gatewayAnswers, definition: { learning: { draft_after: 1 } } });
    const runId = await at.start(wait ? { on_model_key_spent: "wait" } : {});
    await at.settle(runId);
    await follow(at.api, runId, ["completed"], { done: async () => (await at.api("GET", `/runs/${runId}`)).body.learning?.state === "merged" });
    const before = (await at.store.commands(runId, 0)).length;
    const asked = at.posts().length;
    const graded = await at.api("PUT", `/runs/${runId}/grade`, { correct: false, label: "Review: the word was egret." });
    assert.equal(graded.status, 200, JSON.stringify(graded.body));
    assert.equal(graded.body.correct, false, "the grade is kept");
    if (!wait) {
      assert.equal(graded.body.feedback, "correction", JSON.stringify(graded.body));
      assert.equal((await at.store.commands(runId, 0)).length, before + 1);
      // The command is durable before the feedback round runs. Keep the gateway alive
      // until the runner has finished using it, including the learning step.
      await ended(at.api, runId);
      assert.equal((await at.api("GET", `/runs/${runId}/learning`)).body.graded.feedback_status, "ended");
      return;
    }
    assert.equal(graded.body.feedback, null, JSON.stringify(graded.body));
    assert.equal((await at.store.commands(runId, 0)).length, before, "no round is written");
    assert.equal((await at.api("GET", `/runs/${runId}`)).body.status, "completed");
    assert.equal(at.posts().length, asked, "nothing is asked, on any key");
    assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on." })).body.error?.code, "model_key_required", "the run still waits for its caller's key");
  });
}

test("a completed run started to wait takes no message without a model_key: 422 before anything is written", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi", OWN_KEY);
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  const before = (await at.store.commands(runId, 0)).length;
  const run = await at.store.runs.get(runId);
  const refused = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on." });
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "model_key_required"], JSON.stringify(refused.body));
  assert.equal((await at.store.commands(runId, 0)).length, before, "no command row");
  assert.deepEqual(await at.store.runs.get(runId), run, "the run is not reopened");
  assert.equal(at.posts().length, 1);
});

test("an attached client's message never opens a run started to wait on the server's key", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi", OWN_KEY);
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  const before = (await at.store.commands(runId, 0)).length;
  await assert.rejects(attachMessage(at.store, at.sealKey, runId, "Go on.", "tui-1", async () => {}, undefined, at.data), (error) => error.code === "model_key_required" && NEEDS_KEY.test(error.message));
  assert.equal((await at.store.commands(runId, 0)).length, before, "nothing is written");
  assert.deepEqual([(await at.api("GET", `/runs/${runId}`)).body.status, at.posts().length], ["completed", 1]);
});

/** Claude Code's terminal on run `runId` of `at`: what it is sent, a message `say(id, words)` answered by its ack, and its line. */
async function terminalOn(t, at, runId) {
  const got = [];
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
    const ws = new WebSocket(`${at.url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/claude`, { headers: { authorization: `Bearer ${at.token}` } });
    t.after(() => ws.terminate());
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    if (!(await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)))))) continue;
    await until(() => got.some((frame) => Array.isArray(frame.history)), 30_000, "its history");
    const say = async (id, content) => {
      ws.send(JSON.stringify({ event: { type: "user", uuid: id, message: { role: "user", content } }, ack: id }));
      await until(() => got.some((frame) => frame.ack === id) || ws.readyState === WebSocket.CLOSED, 30_000, `an answer to ${content}`);
      return got.find((frame) => frame.ack === id); // none: the line closed before the words reached the door
    };
    return { ws, got, say, results: () => got.filter((frame) => frame.message?.type === "result").length };
  }
  assert.fail("the run took no terminal");
}
const sentWith = (post, key) => [post.headers.authorization, post.headers["x-api-key"]].some((sent) => sent?.includes(key));

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a message typed in a terminal on a run on its own key, at rest between its turns, is the next turn in the same terminal, on the same key`, { timeout: 200_000, skip: noSetpriv }, async (t) => {
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    let release;
    const first = new Promise((resolve) => (release = resolve));
    const at = await behindGateway(t, "claude-agent", { gateway: { wait: () => first }, server: more });
    const runId = await at.start();
    await until(() => at.posts().length > 0, 60_000, "its first request");
    const tui = await terminalOn(t, at, runId);
    release();
    await until(() => tui.results() === 1, 60_000, "its first turn's end");
    for (const [turn, id] of [[2, "0a0a0a0a-1111-4222-8333-444444444451"], [3, "0a0a0a0a-1111-4222-8333-444444444452"]]) {
      await until(async () => (await at.api("GET", `/runs/${runId}`)).body.state === "idle", 30_000, "it rests");
      const before = at.posts().length;
      assert.equal((await tui.say(id, "Go on.")).error, undefined);
      await until(() => tui.results() === turn, 60_000, `turn ${turn}'s end`);
      assert.ok(at.posts().length > before);
    }
    assert.ok(at.posts().every((post) => sentWith(post, KEY_ONE)), "every request on the key it began with");
    assert.equal(tui.ws.readyState, WebSocket.OPEN, "the same line");
    assert.deepEqual((await at.store.commands(runId, 0)).map((row) => [row.kind, row.refused]), [["steer", null], ["steer", null]]);
  });

  test(`${where}: a message typed in an attached terminal as a run on its own key is stopped is refused, and the run stays stopped; sent to the run with a key, it goes on`, { timeout: 200_000, skip: noSetpriv }, async (t) => {
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const at = await behindGateway(t, "claude-agent", { gateway: { hang: (request) => JSON.stringify(request.body).includes("heron") && !JSON.stringify(request.body).includes("Go on.") }, server: more });
    const runId = await at.start();
    await until(() => at.posts().length > 0, 60_000);
    const tui = await terminalOn(t, at, runId);
    const asked = at.posts().length;
    const stopped = await at.api("POST", `/runs/${runId}/stop`);
    assert.ok(stopped.status < 300, JSON.stringify(stopped.body));
    // The run may have closed its line already: then nothing answers, and as after a refusal nothing of it is written.
    const refused = await tui.say("0a0a0a0a-1111-4222-8333-444444444444", "Go on.");
    if (refused) assert.deepEqual(refused.error?.data?.error?.details, { reason: "mode_not_expected", mode: "follow_up" });
    await until(async () => (await at.store.runs.get(runId)).state === "stopped");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal((await at.store.runs.get(runId)).state, "stopped", "it opened no turn");
    assert.deepEqual((await at.store.commands(runId, 0)).map((row) => row.kind), ["stop"], "nothing of it is written");
    assert.equal(at.posts().length, asked, "no model request went out for it");
    const next = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
    assert.equal(next.status, 202, JSON.stringify(next.body));
    assert.equal((await at.settle(runId)).status, "completed");
    assert.ok(sentWith(at.posts().at(-1), KEY_TWO), "on the key it was sent with");
  });
}

test("a conversation trigger's next event never opens a run started to wait on the server's key: skipped once, in words", { timeout: 200_000 }, async (t) => {
  let api;
  const signing = mintSecret();
  const hook = await hookServer(t, async (res, sent) => {
    const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, model_key: KEY_ONE, on_model_key_spent: "wait", trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    res.writeHead(run.status < 300 ? 202 : 500, { "content-type": "application/json" }).end("{}");
  });
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const dir = await scratch(t);
  const data = join(dir, "agents");
  // The host starts the conversation's run; the server then serves without its hook and delivers the next event itself.
  const at = await behindGateway(t, "pi", { ...OWN_KEY, server: { data, launchHook: { url: hook.url, secret: signing } } });
  api = at.api;
  const { event } = await conversationOf(at);
  const opened = await event(at, "First.");
  assert.equal(opened.status, "started", JSON.stringify(opened));
  await at.settle(opened.run_id);
  await at.close();
  const next = await serve(t, { data, faux: undefined });
  const before = (await next.store.commands(opened.run_id, 0)).length;
  const fired = await event(next, "Second.");
  assert.equal(fired.status, "skipped", JSON.stringify(fired));
  assert.match(fired.reason, NEEDS_KEY);
  assert.equal((await next.store.commands(opened.run_id, 0)).length, before, "nothing is written");
  assert.deepEqual([(await next.api("GET", `/runs/${opened.run_id}`)).body.status, at.posts().length], ["completed", 1]);
});

test("a run started to wait asks its person: the answer brings no model_key and goes on on the key the run holds", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi", { ...OWN_KEY, definition: { tools: ["ask_person"] }, gateway: { call: () => (at.posts().length === 1 ? { name: "ask_person", input: { question: "Which bird?" } } : undefined) } });
  const runId = await at.start({ on_model_key_spent: "wait" });
  const asking = await at.settle(runId);
  assert.deepEqual([asking.status, asking.state], ["input_required", "waiting"], JSON.stringify(asking));
  const answered = await at.api("POST", `/runs/${runId}/messages`, { content: "A heron." });
  assert.equal(answered.status, 202, JSON.stringify(answered.body));
  const done = await at.settle(runId, (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")));
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.ok(at.posts().length === 2 && at.posts().every((post) => post.headers.authorization === `Bearer ${KEY_ONE}`), "the run's own key, both turns");
});

/** Ways to the message that asks the person, each through one request that was refused. `at`: the server and its gateway,
 *  `start` the run's first request, `rests` its next rest, `say` a message to it, with a new key unless told otherwise. */
const waited = async ({ at, start, rests }) => {
  at.state.refusal = SPENT;
  await start({ on_model_key_spent: "wait" });
  await rests((run) => run.pending?.kind === "model_key_spent", "waiting on its key");
  at.state.refusal = undefined;
};
const finishes = async ({ rests, say }) => { await say("Go on."); await rests((run) => run.status === "completed", "finished"); };
const REFUSED_ONCE = {
  "that waited on its key at its first request, given a new key": waited,
  "that waited on its key at its first request, given a new key, finished and sent a message": async (run) => { await waited(run); await finishes(run); },
  "its cap paused at its first request, stopped, sent a message with a new key and raised, finished and sent a message": async (run) => {
    await run.start({ max_cost_usd: 0.00001, on_model_key_spent: "wait" });
    await run.rests((now) => now.pending?.kind === "budget", "paused at its cap");
    assert.equal((await run.call("POST", "/stop", {})).body.stopped, true);
    await run.rests((now) => now.pending?.kind === "stopped", "stopped");
    await run.say("Go on.");
    assert.equal((await run.call("PATCH", "", { max_cost_usd: 3 })).status, 200);
    await run.rests((now) => now.status === "completed", "finished");
  },
  "that waited on its key at a later message, given a new key": async (run) => {
    await run.start({ on_model_key_spent: "wait" });
    await run.rests((now) => now.status === "completed", "finished");
    run.at.state.refusal = SPENT;
    await run.say("Go on.", { model_key: KEY_ONE });
    await run.rests((now) => now.pending?.kind === "model_key_spent", "waiting on its key");
    run.at.state.refusal = undefined;
  },
};
for (const [how, reach] of Object.entries(REFUSED_ONCE)) {
  test(`pi: a run ${how}, asks its person: the answer alone finishes it, asked and charged once`, { timeout: 200_000 }, async (t) => {
    // The question comes on the message that says so; each other request is answered in text.
    const asks = (request) => { const last = JSON.parse(request.raw).input?.at(-1); return last?.role === "user" && JSON.stringify(last).includes("Which bird, ask me."); };
    const at = await behindGateway(t, "pi", { definition: { tools: ["ask_person"] }, gateway: { call: (request) => (asks(request) ? { name: "ask_person", input: { question: "Which bird?" } } : undefined) } });
    let runId;
    const start = async (extra) => { runId = await at.start(extra); };
    const call = (method, path, body) => at.api(method, `/runs/${runId}${path}`, body);
    const rests = async (done, what) => {
      let run;
      await until(async () => done(run = (await call("GET", "")).body) && (await at.store.runs.get(runId)).runner === null && (await at.store.commands(runId, 0)).every((one) => one.takenAt !== null), 60_000, what);
      return run;
    };
    const say = async (content, more = { model_key: KEY_TWO }) => {
      const sent = await call("POST", "/messages", { content, ...more });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    };
    await reach({ at, start, call, rests, say });
    await say("Which bird, ask me.");
    const asking = await rests((run) => run.pending?.kind === "question", "the question");
    const asked = at.posts().length;
    await say("A heron.", {});
    const done = await rests((run) => ["completed", "failed"].includes(run.status), "over");
    assert.deepEqual([done.status, done.result?.final_answer, at.posts().length], ["completed", "Answered.", asked + 1], JSON.stringify(done));
    // One answer of the gateway's 10 tokens in and 2 out, at this server's price.
    assert.equal(Number((done.cost.usd - asking.cost.usd).toFixed(7)), 0.000014);
  });
}

for (const wait of [true, false]) {
  test(`pi: a turn that took a message, its next request refused for a spent key, its runner lost before the run's end is written: the next claim ${wait ? "leaves the run waiting on its key, and the new key finishes it, the message had once" : "ends the run in the gateway's words"}`, { timeout: 200_000 }, async (t) => {
    const [held, first, timing] = [holds(t), gate(), { ...LOST }];
    held.after = (writes) => ['"stopReason":"error"', "Budget has been exceeded"].every((part) => JSON.stringify(writes).includes(part));
    const at = await behindGateway(t, "pi", { definition: { tools: ["write"] }, server: { watchRunnerStore: held.watchRunnerStore, runnerTiming: timing }, gateway: {
      call: () => (at.posts().length === 1 ? { name: "write", input: { path: "a.md", content: "a" } } : undefined),
      refuse: () => (at.posts().length === 2 ? SPENT : undefined),
      wait: () => first.opened,
    } });
    const runId = await at.start(wait ? { on_model_key_spent: "wait" } : {});
    const rests = async (statuses) => {
      let run;
      await until(async () => statuses.includes((run = (await at.api("GET", `/runs/${runId}`)).body).status) && (await at.store.runs.get(runId)).runner === null, 90_000, `the run ${statuses}`);
      return run;
    };
    await until(() => at.posts().length === 1, 60_000, "the first request out");
    const sent = await at.api("POST", `/runs/${runId}/messages`, { content: "Mind the birds.", ...(wait ? { model_key: KEY_ONE } : {}) });
    assert.deepEqual([sent.status, sent.body.mode], [202, "steer"], JSON.stringify(sent.body));
    await held.queued.opened;
    first.open();
    await held.reached.opened;
    // The next runner is the server's own too: a build with no release's version takes a new key beside no other.
    Object.assign(timing, { name: at.beside.runner, incarnation: at.beside.incarnation });
    await at.crashRunner();
    held.release();
    const run = await rests(["input_required", "completed", "failed"]);
    assert.equal(at.posts().length, 2, "the refused request is not asked again");
    assert.ok(at.posts()[1].raw.includes("Mind the birds."), "the refused turn had the message");
    if (!wait) {
      assert.equal(run.status, "failed", JSON.stringify(run));
      assert.match(run.error?.message, /Budget has been exceeded/);
      return;
    }
    assert.equal(run.pending?.kind, "model_key_spent", JSON.stringify(run));
    const more = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
    assert.equal(more.status, 202, JSON.stringify(more.body));
    const done = await rests(["completed", "failed"]);
    assert.deepEqual([done.status, done.result?.final_answer, at.posts().length], ["completed", "Answered.", 3], JSON.stringify(done));
    assert.equal(at.posts()[2].raw.split("Mind the birds.").length - 1, 1);
  });
}

for (const [on, env, asked] of [["a run started to wait", OWN_KEY.env, { on_model_key_spent: "wait" }], ["a server with no key of its own", {}, {}]]) {
  test(`a host's own delivery of a conversation's event without a model_key is still 422 on ${on}`, { timeout: 200_000 }, async (t) => {
    let api, hand;
    const signing = mintSecret();
    const hook = await hookServer(t, async (res, sent) => {
      let ok = true;
      if (sent.kind === "message") hand = sent;
      else ok = (await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, model_key: KEY_ONE, ...asked, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status < 300;
      res.writeHead(ok ? 202 : 500, { "content-type": "application/json" }).end("{}");
    });
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const at = await behindGateway(t, "pi", { env, server: { launchHook: { url: hook.url, secret: signing } } });
    api = at.api;
    const { event } = await conversationOf(at);
    const opened = await event(at, "First.");
    assert.equal(opened.status, "started", JSON.stringify(opened));
    await at.settle(opened.run_id);
    const sent = await event(at, "Second.");
    assert.equal(sent.status, "sent", JSON.stringify(sent));
    const before = (await at.store.commands(opened.run_id, 0)).length;
    const delivered = await api("POST", `/runs/${opened.run_id}/messages`, { content: hand.input.content, trigger_firing: { trigger_id: hand.trigger_id, firing_id: hand.firing_id } });
    assert.deepEqual([delivered.status, delivered.body.error?.code], [422, "model_key_required"], JSON.stringify(delivered.body));
    assert.equal((await at.store.commands(opened.run_id, 0)).length, before, "nothing is written");
    assert.equal(at.posts().length, 1);
  });
}

test("a learning agent's spent-key wait asks nothing more and learns nothing of the unfinished job", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi", { definition: { learning: { draft_after: 1, serve_after: 1 } } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.status, waiting.pending?.kind], ["input_required", "model_key_spent"], JSON.stringify(waiting));
  assert.equal(at.posts().length, 1, "no end-of-run turn is asked with the spent key");
  assert.equal(waiting.learning?.state, "seeded", "nothing is learned of a job not finished");
  const endings = async () => (await entriesOf(at, runId, ["agentrun.end-of-run.job", "agentrun.end-of-run.turn"])).map((entry) => entry.kind);
  assert.deepEqual(await endings(), [], "no job end is kept and no end-of-run turn is asked");

  at.state.refusal = undefined;
  const sent = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const done = await at.settle(runId, (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")));
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  const atEnd = await endings();
  assert.equal(atEnd.filter((kind) => kind === "agentrun.end-of-run.job").length, 1, "the job's one end is its real one");
  assert.equal(done.learning?.state, "merged", `the run learns at its real end: ${JSON.stringify(done.learning)}`);
});

test("a finished step is kept and not run again, on a new computer, and the second part is booked beside the first", { timeout: 200_000 }, async (t) => {
  await fakeDocker(t);
  let computer = sandboxForClaim();
  const at = await behindGateway(t, "pi", {
    definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } },
    server: { computerForClaim: (...args) => computer.forClaim(...args) },
    gateway: { call: () => ({ 1: { name: "bash", input: { command: "echo step-one; printf 'kept-%s' words > made.txt" } }, 3: { name: "bash", input: { command: "cat made.txt" } } })[at.posts().length], refuse: () => (at.posts().length > 1 ? at.state.refusal : undefined) },
  });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
  assert.ok(waiting.cost.usd > 0, "the answered request is booked");
  for (let tries = 0; computer.released() < computer.made.length && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([computer.made.length, computer.released()], [1, 1], "the computer is let go while the run waits");
  // The computer the first part ran on is gone.
  computer = sandboxForClaim();
  at.state.refusal = undefined;
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(runId, () => at.posts().length === 4);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.match(at.posts()[2].raw, /step-one/, "the finished step and its result are in the conversation");
  assert.match(at.posts()[3].raw, /kept-words/, "a file written before the wait is on the new computer: the folder was saved before the old one was let go");
  const rows = (await at.api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(rows.filter((row) => row.kind === "tool_use").length, 2, JSON.stringify(rows.map((row) => [row.kind, row.tool])));
  assert.ok(Math.abs(done.cost.usd - 3 * waiting.cost.usd) < 1e-9, `two requests' cost more, not the first part again: ${waiting.cost.usd} then ${done.cost.usd}`);
});

test("a second refusal waits again; a blocked team counts; a stop and a cancel still work on a waiting run", { timeout: 200_000 }, async (t) => {
  const hook = await receiver(t);
  const at = await behindGateway(t, "pi", { server: { ...PRIVATE_OK, runnerTiming: FAST_BEATS } });
  assert.equal((await at.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  const told = () => ofType(hook.got, "run.needs_input").map((request) => JSON.parse(request.body).data.pending?.kind);
  at.state.refusal = BLOCKED;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const first = await at.settle(runId);
  assert.equal(first.pending?.kind, "model_key_spent");
  assert.ok(first.pending.said.includes("Team=team-a is blocked"), "the gateway's words, the team they name among them");
  for (const path of ["/runs", "/agents/spender/runs"]) {
    const listed = (await at.api("GET", path)).body.runs.find((run) => run.run_id === runId);
    assert.deepEqual([listed.status, listed.pending?.kind], ["input_required", "model_key_spent"], `${path}: ${JSON.stringify(listed)}`);
  }
  assert.deepEqual((await at.api("GET", "/runs?status=working&view=light")).body.working, [], "a waiting run is not working");
  const usage = (await at.api("GET", `/runs/${runId}/usage`)).body;
  assert.ok(Array.isArray(usage.lines) && !Number.isNaN(Date.parse(usage.ended_at)) && usage.reason === null, JSON.stringify(usage));
  await hook.when(() => told().length === 1);
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const again = await at.settle(runId, () => at.posts().length === 2);
  assert.equal(again.pending?.kind, "model_key_spent", JSON.stringify(again));
  await hook.when(() => told().length === 2);
  assert.deepEqual(told(), ["model_key_spent", "model_key_spent"], "each wait is told once, never as a person's stop");
  // A stop of the waiting run is kept: it reads stopped, asks nothing, and is no second notice.
  const stopped = await at.api("POST", `/runs/${runId}/stop`, {});
  assert.deepEqual([stopped.status, stopped.body.stopped], [200, true], JSON.stringify(stopped.body));
  const run = (await at.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
  await lookedAgain(at);
  assert.equal(at.posts().length, 2);
  assert.deepEqual(told(), ["model_key_spent", "model_key_spent"]);
  const cancelled = await at.api("POST", `/runs/${runId}/cancel`, {});
  assert.ok(cancelled.status < 300, JSON.stringify(cancelled.body));
  await follow(at.api, runId, ["cancelled"], { deadlineMs: 60_000 });
});

test("unchanged: without the option a spent key fails the run; with it, an upstream 402, a rate limit's words and a revoked key still fail it", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  at.state.refusal = SPENT;
  for (const extra of [{}, { on_model_key_spent: "fail" }]) {
    const run = await at.settle(await at.start(extra));
    assert.deepEqual([run.status, run.pending], ["failed", null], JSON.stringify(run));
  }
  for (const refusal of [{ status: 402, message: "Insufficient credits. Add more to continue." }, { status: 401, type: "auth_error", message: "Authentication Error, Invalid proxy server token passed." }]) {
    at.state.refusal = refusal;
    const run = await at.settle(await at.start({ on_model_key_spent: "wait" }));
    assert.deepEqual([run.status, run.pending], ["failed", null], JSON.stringify(run));
  }
});

test("a waiting run is ended, never parked: a cap raise is refused and nothing is stored", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.status, waiting.state, waiting.cost.cap_usd], ["input_required", "idle", 5], JSON.stringify(waiting));
  const raised = await at.api("PATCH", `/runs/${runId}`, { max_cost_usd: 8 });
  assert.equal(raised.status, 409, JSON.stringify(raised.body));
  at.state.refusal = undefined;
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(runId, (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")));
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 5], "the refused raise applied nothing");
});

test("a harness that says its turn completed although the turn's own request was refused still waits", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  // Claude Code as it is, but saying "completed" of every turn.
  const dir = await mkdtemp(join(tmpdir(), "says-completed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const table = join(dir, "table.mjs");
  const said = join(dir, "said.txt");
  await writeFile(table, `const SAID = ${JSON.stringify(said)};
export const entries = (builtins) => ({ "claude-agent": { adapter: async (...given) => {
    const adapter = await builtins["claude-agent"].adapter(...given);
    return { ...adapter, open: async (...opened) => {
      const session = await adapter.open(...opened);
      const turnEnd = session.turnEnd.bind(session);
      session.turnEnd = async () => {
        const end = await turnEnd();
        await (await import("node:fs/promises")).appendFile(SAID, end.status + "\\n");
        return { status: "completed" };
      };
      return session;
    } };
  } } });
`);
  const at = await behindGateway(t, "claude-agent", { server: { harnessTable: table } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.equal(await readFile(said, "utf8"), "failed\n", "the loop asked the wrapped turnEnd, over a turn that had failed");
  assert.deepEqual([waiting.status, waiting.pending?.kind, at.posts().length], ["input_required", "model_key_spent", 1], JSON.stringify(waiting));
});

test("while a runner that would fail a waiting run is there, a start that asks to wait is 503 and nothing is written", { timeout: 60_000 }, async (t) => {
  const { api, store } = await behindGateway(t, "pi", { server: { runner: false } });
  const runner = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
  const start = (extra) => api("POST", "/agents/spender/runs", { input: { content: "Hi" }, model_key: KEY_ONE, ...extra });
  await store.runners.put({ ...runner, version: "0.1.0-beta.1442" });
  const refused = await start({ on_model_key_spent: "wait" });
  assert.deepEqual([refused.status, refused.body.error?.code], [503, "unavailable"], JSON.stringify(refused.body));
  assert.deepEqual((await api("GET", "/agents/spender/runs")).body.runs, [], "nothing was written");
  assert.equal((await start({})).status, 202, "a start that does not ask is taken");
  await store.runners.put({ ...runner, version: "0.1.0-beta.1443" });
  assert.equal((await start({ on_model_key_spent: "wait" })).status, 202);
});

const EARLIER = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
/** What a refused message must leave as it was: the run's read, its commands, its sealed launch and its requests. */
const asItStands = async (at, runId) => {
  const run = (await at.api("GET", `/runs/${runId}`)).body;
  const { sealed } = await at.store.runs.launch(runId);
  return [run.status, run.pending?.kind, (await at.store.commands(runId, 0)).length, sealed ? Buffer.from(sealed).toString("base64") : null, at.posts().length];
};

test("while an earlier runner is there, a message with a new key to a waiting run is 503 and nothing is written; the same message is taken later", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  at.state.refusal = undefined;
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1442" });
  const before = await asItStands(at, runId);
  assert.equal(before[1], "model_key_spent", JSON.stringify(before));
  const send = () => at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO }, { "idempotency-key": "go-on" });
  const refused = await send();
  assert.deepEqual([refused.status, refused.body.error?.code], [503, "unavailable"], JSON.stringify(refused.body));
  assert.deepEqual(await asItStands(at, runId), before);
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1443" });
  const taken = await send();
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  const done = await at.settle(runId, () => at.posts().length === 2);
  assert.equal(done.status, "completed", JSON.stringify(done));
});

test("a message with a new key asks the same when the run begins to wait after the message read it", { timeout: 200_000 }, async (t) => {
  const gate = held(t), seam = {};
  const at = await behindGateway(t, "pi", { gateway: { wait: () => gate.promise }, server: { beforeSubmit: () => seam.run?.() } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await until(() => at.posts().length === 1, 60_000, "the first request left");
  let before;
  seam.run = async () => {
    seam.run = undefined;
    gate.release();
    await at.settle(runId);
    await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1442" });
    before = await asItStands(at, runId);
  };
  const refused = await at.api("POST", `/runs/${runId}/messages`, { content: "Also this.", model_key: KEY_TWO });
  assert.deepEqual([refused.status, refused.body.error?.code], [503, "unavailable"], JSON.stringify(refused.body));
  assert.equal(before[1], "model_key_spent", JSON.stringify(before));
  assert.deepEqual(await asItStands(at, runId), before);
});

test("while an earlier runner is there, a new key does not open a completed run that may wait, and nothing is written", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  const runId = await at.start({ on_model_key_spent: "wait" });
  const done = await at.settle(runId);
  assert.equal(done.status, "completed", JSON.stringify(done));
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1442" });
  const before = await asItStands(at, runId), read = (await at.api("GET", `/runs/${runId}`)).body;
  const plain = () => at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO }, { "idempotency-key": "plain" });
  const guarded = () => at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO, expect_mode: "follow_up", follow_up_after: read.completed_turn }, { "idempotency-key": "guarded" });
  for (const send of [plain, guarded]) {
    const refused = await send();
    assert.deepEqual([refused.status, refused.body.error?.code], [503, "unavailable"], JSON.stringify(refused.body));
    assert.deepEqual([await asItStands(at, runId), (await at.api("GET", `/runs/${runId}`)).body], [before, read]);
  }
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1443" });
  const taken = await guarded();
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  await at.settle(runId, () => at.posts().length === 2);
});

test("while an earlier runner is there, a completed run that does not wait takes a message with a new key", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  const runId = await at.start();
  await at.settle(runId);
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1442" });
  const taken = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  await at.settle(runId, () => at.posts().length === 2);
});

test("a message already taken, sent again under its key while the run waits again and an earlier runner is there, answers as first", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t, "pi");
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  const send = (key) => at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO }, { "idempotency-key": key });
  const first = await send("once");
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await at.settle(runId, () => at.posts().length === 2);
  await at.store.runners.put({ ...EARLIER, version: "0.1.0-beta.1442" });
  const before = await asItStands(at, runId);
  assert.equal(before[1], "model_key_spent", JSON.stringify(before));
  const again = await send("once");
  assert.deepEqual([again.status, again.body, again.headers.get("idempotent-replayed")], [202, first.body, "true"]);
  assert.equal((await send("another")).status, 503);
  assert.deepEqual(await asItStands(at, runId), before);
});

test("a waiting run opened by a raise, a resume or a new runner sends nothing on the server's own key", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const at = await behindGateway(t, "pi", { env: OWN_KEY.env, gateway: { wait: () => held } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  for (let tries = 0; at.posts().length < 1 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  // A message taken while the refused request is in flight: it asks on the run's own key, and the run waits again.
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Also this." })).status, 202);
  release();
  await at.settle(runId);
  const waits = async (api) => (await api("GET", `/runs/${runId}`)).body.pending?.kind;
  assert.equal(await waits(at.api), "model_key_spent");
  const asked = at.posts().length;
  assert.equal((await at.api("PATCH", `/runs/${runId}`, { max_cost_usd: 8 })).status, 409);
  assert.ok((await at.api("POST", `/runs/${runId}/resume`, {})).status >= 400);
  // Another runner, on the restarted server: it claims nothing of a waiting run.
  await at.stop();
  const again = await restartAndObserve(t, at.data);
  assert.deepEqual([await waits(again.api), at.posts().length], ["model_key_spent", asked]);
  const refused = await again.api("POST", `/runs/${runId}/messages`, { content: "Go on." });
  assert.equal(refused.body.error?.code, "model_key_required", JSON.stringify(refused.body));
  assert.ok(!at.posts().some(onOwnKey), "never the server's key");
});

test("on_model_key_spent is \"wait\" or \"fail\", and capabilities say it is served", async (t) => {
  const at = await behindGateway(t, "pi");
  const refused = await at.api("POST", "/agents/spender/runs", { input: { content: "Hi" }, model_key: KEY_ONE, on_model_key_spent: "retry" });
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, "on_model_key_spent"], JSON.stringify(refused.body));
  assert.equal((await at.api("GET", "/capabilities")).body.features.model_key_spent_wait, true);
  // The start's answer and the run read say whether the run took it.
  const took = await at.api("POST", "/agents/spender/runs", { input: { content: "Hi" }, model_key: KEY_ONE, on_model_key_spent: "wait" });
  assert.equal(took.body.on_model_key_spent, "wait", JSON.stringify(took.body));
  assert.equal((await at.api("GET", `/runs/${took.body.run_id}`)).body.on_model_key_spent, "wait");
  const not = await at.api("POST", "/agents/spender/runs", { input: { content: "Hi" }, model_key: KEY_ONE, on_model_key_spent: "fail" });
  assert.deepEqual([not.status, not.body.on_model_key_spent ?? null], [202, null], JSON.stringify(not.body));
});

for (const verb of ["stop", "cancel"]) {
  test(`a person's ${verb} that lands with the refusal wins`, { timeout: 200_000 }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const at = await behindGateway(t, "pi", { gateway: { wait: () => held } });
    at.state.refusal = SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    for (let tries = 0; at.posts().length < 1 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    const answered = await at.api("POST", `/runs/${runId}/${verb}`, {});
    assert.ok(answered.status < 300, JSON.stringify(answered.body));
    release();
    const run = await at.settle(runId);
    assert.deepEqual([run.status, run.pending?.kind ?? null], verb === "stop" ? ["input_required", "stopped"] : ["cancelled", null], JSON.stringify(run));
  });
}

test("a person's stop taken by the spent-key end reads as stopped, and no key starts the run by itself", { timeout: 200_000 }, async (t) => {
  let reached, release;
  const inEnd = new Promise((resolve) => (reached = resolve)), held = new Promise((resolve) => (release = resolve));
  let holding = true;
  // The end reads the run's MCP names for its metrics, before it reads the stops that came while it was written.
  const watchRunnerStore = (store) => {
    const pin = store.mcp.pin.bind(store.mcp);
    store.mcp.pin = async (...args) => {
      if (holding && /\bwriteEnd\b/.test(new Error().stack)) {
        holding = false;
        reached();
        await held;
      }
      return pin(...args);
    };
  };
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  t.after(() => void (Error.stackTraceLimit = limit));
  const at = await behindGateway(t, "pi", { server: { runnerTiming: FAST_BEATS, watchRunnerStore } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await inEnd;
  const stopped = await at.api("POST", `/runs/${runId}/stop`, {});
  assert.equal(stopped.body.stopped, true, JSON.stringify(stopped.body));
  await lookedAgain(at, "the runner read the stop");
  at.state.refusal = undefined;
  release();
  const run = await at.settle(runId);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
  // A host hands a new key only with a message: the stop left nothing that would ask with one.
  await lookedAgain(at);
  assert.deepEqual([at.posts().length, (await at.store.commands(runId, 0)).filter((row) => row.takenAt == null).length], [1, 0]);
});

test("a person's stop that the spent-key end refuses still reads as stopped, and only a person's message starts the run", { timeout: 200_000 }, async (t) => {
  let reached, release;
  const atCommit = new Promise((resolve) => (reached = resolve)), held = new Promise((resolve) => (release = resolve));
  let holding = true;
  // The end's own commit, after the last read of the stops that came while it was written.
  const watchRunnerStore = (store) => {
    const journalOf = store.journal.bind(store);
    store.journal = (...claim) => new Proxy(journalOf(...claim), {
      get(journal, key) {
        const value = Reflect.get(journal, key, journal);
        if (typeof value !== "function") return value;
        if (key !== "commit") return value.bind(journal);
        return async (...args) => {
          if (holding && JSON.stringify(args).includes("modelKeySpent")) {
            holding = false;
            reached();
            await held;
          }
          return value.apply(journal, args);
        };
      },
    });
  };
  const at = await behindGateway(t, "pi", { server: { runnerTiming: FAST_BEATS, watchRunnerStore } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await atCommit;
  const stopped = await at.api("POST", `/runs/${runId}/stop`, {});
  assert.equal(stopped.body.stopped, true, JSON.stringify(stopped.body));
  at.state.refusal = undefined;
  release();
  const run = await at.settle(runId);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
  const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === runId);
  assert.equal(listed.pending?.kind, "stopped", JSON.stringify(listed));
  await lookedAgain(at);
  assert.equal(at.posts().length, 1, "nothing asked the model");
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
});

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: a claim lost after the refusal asks again, and with room on the key the run goes on without running a finished step twice`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    await fakeDocker(t);
    const computer = sandboxForClaim();
    let refused = false;
    let lost = false;
    const at = await behindGateway(t, harness, {
      env: harness === "codex" ? { AGENT_MODEL: "gpt-5.4-mini" } : {},
      definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } },
      server: {
        computerForClaim: (...args) => computer.forClaim(...args),
        // The first journal commit after the refusal finds the store busy: the claim is handed back with no end written.
        failJournalCommit: () => (refused && !lost ? ((lost = true), new StoreBusy("a test's fault")) : undefined),
      },
      gateway: {
        call: () => (at.posts().length === 1 ? { name: harness === "claude-agent" ? "mcp__hands__bash" : "bash", input: { command: "echo step-one" } } : undefined),
        refuse: () => (at.posts().length === 2 ? ((refused = true), SPENT) : undefined),
      },
    });
    const runId = await at.start({ on_model_key_spent: "wait" });
    const done = await at.settle(runId);
    assert.ok(lost, "the fault fired");
    assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
    assert.equal(at.posts().length, 3, "the refused request is the one asked again");
    const rows = (await at.api("GET", `/runs/${runId}/timeline`)).body.rows;
    assert.equal(rows.filter((row) => row.kind === "tool_use").length, 1, JSON.stringify(rows.map((row) => [row.kind, row.tool])));
  });
}

/** A paid fal job sent behind the gateway, its result not ready: the run's next model request meets a spent key.
 *  `charge`: what the submit says it charged the key, none for a job whose cost is not known. */
async function paidJobAndSpentKey(t, charge) {
  mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  const fal = { ready: false, submits: 0, reads: [] };
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname } = new URL(url instanceof Request ? url.url : url);
    if (!pathname.includes("/fal-")) return original(url, init);
    if (pathname.endsWith("/fal-models")) return Response.json({ models: [{ id: "demo/edit" }] });
    if (pathname.endsWith("/fal-submit/demo/edit")) {
      fal.submits += 1;
      return Response.json({ request_id: "request-1" }, { headers: charge === undefined ? {} : { "x-litellm-response-cost": String(charge) } });
    }
    if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (!pathname.endsWith("/requests/request-1")) return new Response(null, { status: 404 });
    fal.reads.push(new Headers(init?.headers).get("authorization"));
    return fal.ready ? Response.json({ text: "the job's answer" }) : Response.json({ status: "IN_PROGRESS" }, { status: 202 });
  });
  const calls = [{ name: "fal", input: { model: "demo/edit", input: { prompt: "first" } } }, undefined, { name: "fal", input: { model: "demo/edit", request_id: "request-1" } }];
  const state = { refusal: undefined };
  let at;
  at = await behindGateway(t, "pi", { definition: { tools: ["fal"], tool_settings: { fal: { models: ["demo/edit"] } } }, env: charge === undefined ? {} : { AGENT_FAL_PRICES: JSON.stringify({ "demo/edit": 0.125 }) },
    gateway: { call: () => calls[at.posts().length - 1], refuse: () => (at.posts().length === 2 ? SPENT : undefined) } });
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.pending?.kind, fal.submits], ["model_key_spent", 1], JSON.stringify(waiting));
  return { at, fal, runId, waiting };
}

const falLines = async (api, runId) => (await api("GET", `/runs/${runId}/usage`)).body.lines.filter((line) => line.meter === "tools").map((line) => [line.quantity, line.usd]);

for (const restarted of [false, true]) {
  test(`a paid fal job due when the key is spent: booked once, collected by its id under the new key, not bought again${restarted ? ", over a restart" : ""}`, { timeout: 200_000 }, async (t) => {
    const { at, fal, runId, waiting } = await paidJobAndSpentKey(t, 0.1);
    assert.deepEqual(await falLines(at.api, runId), [[1, 0.1]]);
    let api = at.api;
    if (restarted) {
      await at.stop();
      api = (await serve(t, { faux: undefined, data: at.data })).api;
    }
    fal.ready = true;
    const send = (max_cost_usd) => api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO, max_cost_usd });
    assert.equal((await send(waiting.cost.usd - 0.01)).status, 422, "no cap under what is booked");
    const sent = await send(waiting.cost.usd + 1);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000, done: () => at.posts().length === 4 });
    assert.match(at.posts()[3].raw, /the job's answer/, "the model has the result");
    assert.equal(fal.submits, 1, "not bought again");
    assert.equal(fal.reads.at(-1), `Bearer ${KEY_TWO}`);
    assert.deepEqual(await falLines(api, runId), [[1, 0.1]], "booked once");
  });
}

test("a paid fal job of unknown cost, due when the key is spent: the cost never reads as $0 and no lower cap is taken", { timeout: 200_000 }, async (t) => {
  const { at, waiting, runId } = await paidJobAndSpentKey(t, undefined);
  assert.ok(waiting.cost.unknown || waiting.cost.unpriced || waiting.cost.usd === null, JSON.stringify(waiting.cost));
  const rows = (await at.store.commands(runId, 0)).length;
  const refused = await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO, max_cost_usd: 4 });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal((await at.store.commands(runId, 0)).length, rows);
});

const ENDPOINT_SPENT = { status: 429, message: "Budget has been exceeded! Team=t1 Current cost: 3" };
/** A promise a test holds a request on, let go at the test's end if not before. */
function held(t) {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  return { promise, release };
}
const skipFor = (harness) => harness !== "pi" && noSetpriv;
const pendingOf = async (at, runId) => (await at.api("GET", `/runs/${runId}`)).body.pending?.kind;
const commandsOf = async (at, runId) => (await at.store.commands(runId, 0)).length;
const stopRun = async (at, runId) => (await at.api("POST", `/runs/${runId}/stop`, {})).body.stopped;
const goOn = async (at, runId) => assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
// Keep all 20 beats. FAST_BEATS scales the runner's poll and retry backoffs together.
async function lookedAgain(at, what = "the runner looked again") {
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, 20_000, what);
}

// The old three-second quiet window covered three default polls. Keep three poll
// intervals and require actual progress even if the restarted runner is busy.
async function restartAndObserve(t, data) {
  const again = await serve(t, { faux: undefined, data, runnerTiming: FAST_BEATS });
  const beats = again.runnerBeats();
  const untilTime = performance.now() + 3 * FAST_BEATS.pollMs;
  await until(() => again.runnerBeats() >= beats + 3 && performance.now() >= untilTime, 3_000, "the restarted runner looked again");
  return again;
}
/** Model requests, the run's bookings and those of them with no price. */
const booked = (at, run) => [at.posts().length, run.cost.tokens.requests, run.cost.tokens.unmetered ?? 0];
/** A server, its one run waiting on its spent key, the gateway taking requests again. */
async function waitingRun(t, harness = "pi", options = {}) {
  const at = await behindGateway(t, harness, options);
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  const waiting = await at.settle(runId);
  assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
  at.state.refusal = undefined;
  return { ...at, runId, waiting };
}

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: a refusal at the gateway's own ceiling for the workspace waits too and books nothing`, { timeout: 400_000, skip: skipFor(harness) }, async (t) => {
    const at = await behindGateway(t, harness);
    at.state.refusal = ENDPOINT_SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    const waiting = await at.settle(runId);
    assert.deepEqual([waiting.status, waiting.pending?.kind, waiting.cost?.usd ?? 0, at.posts().length], ["input_required", "model_key_spent", 0, 1], JSON.stringify(waiting));
    assert.match(waiting.pending.said, /Team=t1/);
    at.state.refusal = undefined;
    await goOn(at, runId);
    const done = await at.settle(runId, () => at.posts().length === 2);
    assert.equal(done.status, "completed", JSON.stringify(done));
  });

  test(`${harness}: three runs refused at once each wait, their refused tries book nothing, and each goes on once on its new key`, { timeout: 400_000, skip: skipFor(harness) }, async (t) => {
    const gate = held(t);
    const at = await behindGateway(t, harness, { server: { runnerTiming: FAST_BEATS }, gateway: { wait: () => gate.promise } });
    at.state.refusal = SPENT;
    const runs = [];
    for (let n = 0; n < 3; n++) runs.push(await at.start({ on_model_key_spent: "wait" }));
    await until(() => at.posts().length === 3, 120_000, "three requests in flight");
    gate.release();
    for (const runId of runs) {
      const waiting = await at.settle(runId);
      assert.deepEqual([waiting.pending?.kind, waiting.cost?.usd ?? 0], ["model_key_spent", 0], JSON.stringify(waiting));
    }
    assert.equal(at.posts().length, 3, "one request each");
    at.state.refusal = undefined;
    for (const runId of runs) await goOn(at, runId);
    for (const runId of runs) {
      const done = await at.settle(runId, () => at.posts().length === 6);
      assert.equal(done.status, "completed", JSON.stringify(done));
    }
    await lookedAgain(at);
    assert.equal(at.posts().length, 6);
  });
}

for (const harness of ["claude-agent", "codex"]) {
  test(`${harness}: a step finished before the refusal is not run again and is booked once`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    await fakeDocker(t);
    const computer = sandboxForClaim();
    let at;
    at = await behindGateway(t, harness, {
      definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } },
      server: { computerForClaim: (...args) => computer.forClaim(...args) },
      // A model that is offered the run's shell as a tool of its own, not only inside a script.
      env: harness === "codex" ? { AGENT_MODEL: "gpt-5.4-mini" } : {},
      gateway: { call: () => (at.posts().length === 1 ? { name: harness === "codex" ? "bash" : "mcp__hands__bash", input: { command: "printf 'kept-%s' words" } } : undefined), refuse: () => (at.posts().length > 1 ? at.state.refusal : undefined) },
    });
    at.state.refusal = SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    const waiting = await at.settle(runId);
    assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
    assert.ok(waiting.cost.usd > 0, "the answered request is booked");
    at.state.refusal = undefined;
    await goOn(at, runId);
    const done = await at.settle(runId, () => at.posts().length === 3);
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.match(at.posts()[2].raw, /kept-words/, "the finished step and its result are in the conversation");
    const rows = (await at.api("GET", `/runs/${runId}/timeline`)).body.rows;
    assert.equal(rows.filter((row) => row.kind === "tool_use").length, 1, JSON.stringify(rows.map((row) => [row.kind, row.tool])));
    assert.deepEqual(booked(at, done), [3, 3, 1], "the refused request books nothing");
    assert.ok(Math.abs(done.cost.usd - 2 * waiting.cost.usd) < 1e-9, `${waiting.cost.usd} then ${done.cost.usd}`);
  });

  test(`${harness}: a person's stop that lands with the refusal wins`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const gate = held(t);
    const at = await behindGateway(t, harness, { gateway: { wait: () => gate.promise } });
    at.state.refusal = SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    await until(() => at.posts().length === 1, 120_000, "the request is in flight");
    assert.equal(await stopRun(at, runId), true);
    gate.release();
    const run = await at.settle(runId);
    assert.deepEqual([run.status, run.pending?.kind, at.posts().length], ["input_required", "stopped", 1], JSON.stringify(run));
  });

  test(`${harness}: a person's stop holds on a run that waits on its key, until the person's next message`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await waitingRun(t, harness, { server: { runnerTiming: FAST_BEATS } });
    assert.equal(await stopRun(at, at.runId), true);
    await lookedAgain(at);
    assert.deepEqual([await pendingOf(at, at.runId), at.posts().length], ["stopped", 1]);
    await goOn(at, at.runId);
    const done = await at.settle(at.runId, () => at.posts().length === 2);
    assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  });

  test(`${harness}: a new runner takes nothing of a waiting run, and a message with a new key completes it there`, { timeout: 400_000, skip: noSetpriv }, async (t) => {
    const at = await waitingRun(t, harness);
    await at.stop();
    const again = await restartAndObserve(t, at.data);
    assert.deepEqual([await pendingOf(again, at.runId), at.posts().length], ["model_key_spent", 1]);
    await goOn(again, at.runId);
    await follow(again.api, at.runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000, done: () => at.posts().length === 2 });
    assert.equal((await again.api("GET", `/runs/${at.runId}`)).body.status, "completed");
    assert.equal(at.posts()[1].headers.authorization ?? `Bearer ${at.posts()[1].headers["x-api-key"]}`, `Bearer ${KEY_TWO}`);
  });
}

test("a person's stop on a waiting run is written once: the same answer again, nothing starts, and the next message goes on", { timeout: 200_000 }, async (t) => {
  const at = await waitingRun(t, "pi", { server: { runnerTiming: FAST_BEATS } });
  const read = async () => (await at.api("GET", `/runs/${at.runId}`)).body;
  const stop = async (named = "none", key = "stop-once") => {
    const answered = await at.api("POST", `/runs/${at.runId}/stop?last_message_id=${named}`, {}, { "idempotency-key": key });
    return [answered.status, answered.body.stopped];
  };
  const empty = await commandsOf(at, at.runId);
  // A stop that names a message the run does not end on writes nothing.
  assert.deepEqual([(await stop("msg_older", "stop-old"))[0], await commandsOf(at, at.runId)], [412, empty]);
  assert.deepEqual(await stop(), [200, true]);
  const written = await commandsOf(at, at.runId);
  // The same stop again, under its key, answers as the first did; so does another stop, which writes nothing.
  assert.deepEqual([await stop(), await stop("none", "stop-again"), await commandsOf(at, at.runId)], [[200, true], [200, true], written]);
  const stopped = await read();
  assert.deepEqual([stopped.status, stopped.pending?.kind, stopped.cost.usd], ["input_required", "stopped", at.waiting.cost.usd], JSON.stringify(stopped));
  const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === at.runId);
  assert.equal(listed.pending?.kind, "stopped", JSON.stringify(listed));
  // A raised cap alone starts nothing: the stopped run takes no raise, and a key only travels with a message.
  const raised = await at.api("PATCH", `/runs/${at.runId}`, { max_cost_usd: 8 });
  assert.deepEqual([raised.status, raised.body.error?.code, await commandsOf(at, at.runId)], [409, "not_continuable", written], JSON.stringify(raised.body));
  await lookedAgain(at);
  assert.deepEqual([await commandsOf(at, at.runId), at.posts().length, (await read()).pending?.kind], [written, 1, "stopped"]);
  await goOn(at, at.runId);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  assert.deepEqual([done.cost.tokens.requests, done.cost.tokens.unmetered, at.posts()[1].headers.authorization], [2, 1, `Bearer ${KEY_TWO}`], "the refused request books nothing, the next one once");
});

test("a stop of a run waiting on its key outlives its server, and the run can still be cancelled", { timeout: 200_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const at = await waitingRun(t, "pi", { server: { data } });
  assert.equal(await stopRun(at, at.runId), true);
  const before = await commandsOf(at, at.runId);
  await at.close();
  const next = await serve(t, { data, faux: undefined });
  assert.deepEqual([await pendingOf(next, at.runId), await commandsOf(next, at.runId), at.posts().length], ["stopped", before, 1]);
  const cancelled = await next.api("POST", `/runs/${at.runId}/cancel`, {});
  assert.ok(cancelled.status < 300, JSON.stringify(cancelled.body));
  await follow(next.api, at.runId, ["cancelled"], { deadlineMs: 60_000 });
});

test("a stop of a waiting run sent again under its key to a new server answers as stopped, marked replayed, and writes nothing", { timeout: 200_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const at = await waitingRun(t, "pi", { server: { data } });
  const stop = async (on) => {
    const answered = await on.api("POST", `/runs/${at.runId}/stop`, {}, { "idempotency-key": "stop-once" });
    return [answered.status, answered.body.stopped, answered.headers.get("idempotent-replayed")];
  };
  assert.deepEqual(await stop(at), [200, true, null]);
  const written = await commandsOf(at, at.runId);
  await at.close();
  const next = await serve(t, { data, faux: undefined });
  assert.deepEqual([await stop(next), await commandsOf(next, at.runId), await pendingOf(next, at.runId), at.posts().length], [[200, true, "true"], written, "stopped", 1]);
});

test("a person's message with a new key that a stop lands under still opens the waiting run, once", { timeout: 200_000 }, async (t) => {
  let stop;
  const at = await waitingRun(t, "pi", { server: { runnerTiming: FAST_BEATS, beforeSubmit: async () => {
    const run = stop;
    stop = undefined;
    await run?.();
  } } });
  const before = await commandsOf(at, at.runId);
  stop = async () => assert.ok((await at.api("POST", `/runs/${at.runId}/stop`, {})).status < 300);
  await goOn(at, at.runId);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  await lookedAgain(at);
  const rows = (await at.store.commands(at.runId, 0)).slice(before).map((row) => row.kind);
  assert.deepEqual([rows, at.posts().length], [["stop", "steer"], 2], "the stop first, then one message, asked once");
});

/** The server's store, `before` run once ahead of its next stop's command, or of its next kept stop. */
function storeSeam() {
  const seam = { command: undefined, kept: undefined };
  const once = async (name) => {
    const run = seam[name];
    seam[name] = undefined;
    await run?.();
  };
  seam.openStore = async (options) => {
    const store = await openStore(options);
    const [command, kept] = [store.command, store.runs.stopKeyWait];
    store.command = async (...args) => {
      if (args[1].kind === "stop") await once("command");
      return command.apply(store, args);
    };
    store.runs.stopKeyWait = async (...args) => {
      await once("kept");
      return kept.apply(store.runs, args);
    };
    return store;
  };
  return seam;
}

/** A run started to wait whose first request is held, on a server whose store the test reaches into. */
async function heldRun(t) {
  const seam = storeSeam(), gate = { now: held(t) };
  const at = await behindGateway(t, "pi", { gateway: { wait: () => gate.now.promise }, server: { openStore: seam.openStore } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await until(() => at.posts().length === 1, 60_000, "the first request left");
  return { ...at, seam, gate, runId };
}

test("the run's wait on its key that begins between a stop's read and its write keeps the stop; a second stop answers the same", { timeout: 200_000 }, async (t) => {
  const at = await heldRun(t);
  at.seam.command = async () => {
    at.gate.now.release();
    await at.settle(at.runId);
    at.state.refusal = undefined;
  };
  assert.equal(await stopRun(at, at.runId), true);
  const written = await commandsOf(at, at.runId);
  assert.deepEqual([await stopRun(at, at.runId), await commandsOf(at, at.runId)], [true, written], "the same answer, nothing written twice");
  const stopped = (await at.api("GET", `/runs/${at.runId}`)).body;
  assert.deepEqual([stopped.status, stopped.pending?.kind, booked(at, stopped), written], ["input_required", "stopped", [1, 1, 1], 1], JSON.stringify(stopped));
  await goOn(at, at.runId);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, booked(at, done)], ["completed", [2, 2, 1]], JSON.stringify(done));
});

test("a run that ends between a stop's read and its write, waiting on no key, takes no stop: completed, and already stopped", { timeout: 300_000 }, async (t) => {
  const at = await heldRun(t);
  // Started to wait, its key not refused: the launch alone is no wait.
  at.state.refusal = undefined;
  at.seam.command = async () => {
    at.gate.now.release();
    await at.settle(at.runId);
  };
  assert.deepEqual([await stopRun(at, at.runId), await commandsOf(at, at.runId)], [false, 0]);
  const done = await at.settle(at.runId);
  assert.deepEqual([done.status, booked(at, done)], ["completed", [1, 1, 0]], JSON.stringify(done));
  // A run a person stopped, its key never refused: a second stop answers as it always has.
  at.gate.now = held(t);
  assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Once more.", model_key: KEY_TWO })).status, 202);
  await until(() => at.posts().length === 2, 60_000, "the second request left");
  assert.equal(await stopRun(at, at.runId), true);
  at.gate.now.release();
  // Its row closes a moment after the read says stopped.
  await until(async () => (await pendingOf(at, at.runId)) === "stopped" && (await at.store.runs.get(at.runId)).state === "stopped", 60_000, "the run reads stopped, its row closed");
  const before = await commandsOf(at, at.runId);
  assert.deepEqual([await stopRun(at, at.runId), await commandsOf(at, at.runId)], [false, before]);
});

test("a stop that named the last message it saw ends no newer one's wait: 412, though the run waits again before the stop is written", { timeout: 200_000 }, async (t) => {
  const seam = storeSeam();
  const at = await waitingRun(t, "pi", { server: { openStore: seam.openStore } });
  seam.kept = async () => {
    at.state.refusal = SPENT;
    await goOn(at, at.runId);
    await at.settle(at.runId, () => at.posts().length === 2);
  };
  const stopped = await at.api("POST", `/runs/${at.runId}/stop?last_message_id=none`, {});
  assert.deepEqual([stopped.status, stopped.body.error?.code], [412, "precondition_failed"], JSON.stringify(stopped.body));
  const run = await at.settle(at.runId);
  assert.deepEqual([run.pending?.kind, at.posts().length], ["model_key_spent", 2], JSON.stringify(run));
});

test("a message that opens a waiting run between a stop's read and its write comes before the stop, which ends its turn", { timeout: 200_000 }, async (t) => {
  const seam = storeSeam(), gate = {}, open = held(t);
  const at = await waitingRun(t, "pi", { gateway: { wait: () => gate.promise }, server: { openStore: seam.openStore } });
  gate.promise = open.promise;
  let raced = 0;
  seam.kept = async () => {
    raced++;
    await goOn(at, at.runId);
  };
  const stopped = await stopRun(at, at.runId);
  assert.deepEqual([raced, stopped], [1, true]);
  open.release();
  const run = await at.settle(at.runId);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
});

/** A run whose first request is held and which a second message, "osprey", reaches before the request is refused. */
async function takenBeforeRefusal(t, watchRunnerStore) {
  const gate = held(t);
  const at = await behindGateway(t, "pi", { gateway: { wait: () => gate.promise }, server: { runnerTiming: FAST_BEATS, watchRunnerStore } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await until(() => at.posts().length === 1, 60_000, "the request is in flight");
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Also name the word osprey." })).status, 202);
  // The runner has looked since the message was written, the request still out.
  await lookedAgain(at);
  return { ...at, runId, release: gate.release };
}

for (const when of ["while the run waits", "during the end"]) {
  test(`a message sent before the refusal is kept by a stop ${when}: the person's next message carries it, once`, { timeout: 200_000 }, async (t) => {
    const atCommit = held(t), committing = held(t);
    let holding = when === "during the end";
    const watchRunnerStore = (store) => {
      const journalOf = store.journal.bind(store);
      store.journal = (...claim) => new Proxy(journalOf(...claim), {
        get(journal, key) {
          const value = Reflect.get(journal, key, journal);
          if (typeof value !== "function") return value;
          if (key !== "commit") return value.bind(journal);
          return async (...args) => {
            if (holding && JSON.stringify(args).includes("modelKeySpent")) {
              holding = false;
              atCommit.release();
              await committing.promise;
            }
            return value.apply(journal, args);
          };
        },
      });
    };
    const at = await takenBeforeRefusal(t, watchRunnerStore);
    const stop = async () => assert.equal(await stopRun(at, at.runId), true);
    at.release();
    if (when === "during the end") {
      await atCommit.promise;
      await stop();
      committing.release();
    } else {
      await at.settle(at.runId);
      await stop();
    }
    const stopped = await at.settle(at.runId);
    assert.equal(stopped.pending?.kind, "stopped", JSON.stringify(stopped));
    await lookedAgain(at);
    const asked = at.posts().length;
    assert.ok(asked <= 2, `at most one more request: ${asked}`);
    assert.ok(at.posts().every((post) => post.headers.authorization === `Bearer ${KEY_ONE}`), "nothing on another key");
    at.state.refusal = undefined;
    await goOn(at, at.runId);
    const done = await at.settle(at.runId, () => at.posts().length > asked);
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(at.posts().at(-1).raw.split("osprey").length - 1, 1, "carried once");
  });
}

test("a message sent while the refused request is in flight is not lost: the next message's turn carries it", { timeout: 200_000 }, async (t) => {
  const at = await takenBeforeRefusal(t);
  at.release();
  const waiting = await at.settle(at.runId);
  assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
  // The run may ask once more with the message, on the key it holds; that one is refused too and books nothing.
  const asked = at.posts().length;
  assert.ok(asked <= 2 && (waiting.cost?.usd ?? 0) === 0, `${asked} ${JSON.stringify(waiting.cost)}`);
  await lookedAgain(at);
  assert.equal(at.posts().length, asked, "and never another");
  at.state.refusal = undefined;
  await goOn(at, at.runId);
  const done = await at.settle(at.runId, () => at.posts().length > asked);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const later = at.posts().slice(asked);
  assert.ok(later.every((post) => post.headers.authorization === `Bearer ${KEY_TWO}`), "only the new key is used");
  assert.match(later.at(-1).raw, /osprey/, "the message sent before the refusal is answered");
  assert.match(later.at(-1).raw, /Go on\./);
  assert.equal(later.at(-1).raw.split("osprey").length - 1, 1, "and carried once");
});

/** takenBeforeRefusal, each of its two requests held and let go by the test. */
async function twoHeld(t, refuses) {
  const gates = [held(t), held(t)];
  let at;
  const order = (request) => at.posts().indexOf(request);
  const gateway = { wait: (request) => gates[order(request)]?.promise, refuse: (request) => (refuses(order(request)) ? SPENT : undefined) };
  at = await behindGateway(t, "pi", { gateway, server: { runnerTiming: FAST_BEATS } });
  const runId = await at.start({ on_model_key_spent: "wait" });
  await until(() => at.posts().length === 1, 60_000, "the request is in flight");
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Also name the word osprey." })).status, 202);
  await lookedAgain(at);
  gates[0].release();
  await until(() => at.posts().length === 2, 60_000, "the message's request left");
  return { ...at, runId, release: gates[1].release };
}

test("the run reads as waiting only once its last request on the held key is over", { timeout: 200_000 }, async (t) => {
  const at = await twoHeld(t, () => true);
  await lookedAgain(at);
  assert.equal(await pendingOf(at, at.runId), undefined, "not waiting while a request is out");
  at.release();
  const waiting = await at.settle(at.runId);
  assert.deepEqual([waiting.pending?.kind, waiting.cost?.usd ?? 0, at.posts().length], ["model_key_spent", 0, 2], JSON.stringify(waiting));
});

test("a message's request that the key still has room for, after a refused one, is answered and booked once", { timeout: 200_000 }, async (t) => {
  const at = await twoHeld(t, (index) => index === 0);
  at.release();
  const done = await at.settle(at.runId);
  await lookedAgain(at);
  // Two requests on the books, one with no price: the refused one, which had no answer to price. The tokens and dollars
  // are the one answer's, counted once (the gateway's 10 in and 2 out, at this server's price).
  assert.deepEqual([done.status, done.pending, booked(at, done)], ["completed", null, [2, 2, 1]], JSON.stringify(done));
  assert.deepEqual([done.cost.usd, done.cost.tokens.input, done.cost.tokens.output], [0.000014, 10, 2], JSON.stringify(done.cost));
  const { lines } = (await at.api("GET", `/runs/${at.runId}/usage`)).body;
  assert.deepEqual(lines.map((line) => [line.meter, line.usd, line.requests, line.unmetered_requests]), [["tokens", 0.000014, 2, 1]], JSON.stringify(lines));
});

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: an event at a run that waits, and at one whose stop is held, opens nothing and writes nothing`, { timeout: 400_000, skip: skipFor(harness) }, async (t) => {
    let api, hand;
    const signing = mintSecret();
    const hook = await hookServer(t, async (res, sent) => {
      let ok = true;
      if (sent.kind === "message") hand = sent;
      else ok = (await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, model_key: KEY_ONE, on_model_key_spent: "wait", trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status < 300;
      res.writeHead(ok ? 202 : 500, { "content-type": "application/json" }).end("{}");
    });
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const data = join(await scratch(t), "agents");
    const at = await behindGateway(t, harness, { env: OWN_KEY.env, server: { data, launchHook: { url: hook.url, secret: signing } } });
    api = at.api;
    at.state.refusal = SPENT;
    const { event } = await conversationOf(at);
    const opened = await event(at, "First.");
    assert.equal(opened.status, "started", JSON.stringify(opened));
    const runId = opened.run_id;
    await at.settle(runId);
    at.state.refusal = undefined;
    const nothingOpens = async (kind) => {
      const before = await commandsOf(at, runId);
      assert.equal((await event(at, "Second.")).status, "sent");
      const delivered = await api("POST", `/runs/${runId}/messages`, { content: hand.input.content, model_key: KEY_TWO, trigger_firing: { trigger_id: hand.trigger_id, firing_id: hand.firing_id } });
      assert.equal(delivered.status, 500, JSON.stringify(delivered.body));
      assert.deepEqual([await commandsOf(at, runId), await pendingOf(at, runId), at.posts().length], [before, kind, 1]);
    };
    await nothingOpens("model_key_spent");
    assert.equal(await stopRun(at, runId), true);
    await nothingOpens("stopped");
    // The server then serves without its hook and delivers the event itself.
    const before = await commandsOf(at, runId);
    await at.close();
    const next = await serve(t, { data, faux: undefined });
    const fired = await event(next, "Third.");
    assert.equal(fired.status, "failed", JSON.stringify(fired));
    assert.deepEqual([await commandsOf(next, runId), await pendingOf(next, runId), at.posts().length], [before, "stopped", 1]);
  });
}

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: one of three runs is refused while two are still answering: it goes on as the same run, no step runs twice and each is booked once`, { timeout: 400_000, skip: skipFor(harness) }, async (t) => {
    await fakeDocker(t);
    const computer = sandboxForClaim();
    const [others, third] = [held(t), held(t)];
    const jobOf = (request) => ["job-a", "job-b", "job-c"].find((job) => request.raw.includes(`word ${job}`));
    const stepped = (request) => request.raw.includes(`kept-${jobOf(request)}`);
    const state = { refusing: true };
    const at = await behindGateway(t, harness, {
      definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } },
      server: { computerForClaim: (...args) => computer.forClaim(...args) },
      // A model that is offered the run's shell as a tool of its own, not only inside a script.
      env: harness === "codex" ? { AGENT_MODEL: "gpt-5.4-mini" } : {},
      gateway: {
        call: (request) => (stepped(request) ? undefined : { id: `toolu_${at.posts().length}`, name: harness === "claude-agent" ? "mcp__hands__bash" : "bash", input: { command: `printf 'kept-%s' ${jobOf(request)}` } }),
        wait: (request) => (!stepped(request) ? undefined : jobOf(request) !== "job-c" ? others.promise : third.promise),
        refuse: (request) => (state.refusing && stepped(request) && jobOf(request) === "job-c" ? ENDPOINT_SPENT : undefined),
      },
    });
    const postsOf = (job) => at.posts().filter((post) => jobOf(post) === job).length;
    const runs = {};
    for (const job of ["job-a", "job-b", "job-c"]) runs[job] = await at.start({ input: { content: `Remember the word ${job}.` }, on_model_key_spent: "wait" });
    await until(() => at.posts().length === 6, 150_000, "each run's step done and its next request out");
    third.release();
    const waiting = await at.settle(runs["job-c"]);
    assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
    const working = async () => Promise.all(["job-a", "job-b"].map(async (job) => (await at.api("GET", `/runs/${runs[job]}`)).body.status));
    assert.deepEqual(await working(), ["working", "working"]);
    state.refusing = false;
    await goOn(at, runs["job-c"]);
    const third_ = await at.settle(runs["job-c"], () => postsOf("job-c") >= 3);
    assert.equal(third_.status, "completed", JSON.stringify(third_));
    assert.deepEqual(await working(), ["working", "working"], "the other two are still answering");
    others.release();
    for (const job of ["job-a", "job-b", "job-c"]) {
      const done = await at.settle(runs[job]);
      assert.equal(done.status, "completed", `${job}: ${JSON.stringify(done)}`);
      const rows = (await at.api("GET", `/runs/${runs[job]}/timeline`)).body.rows;
      assert.equal(rows.filter((row) => row.kind === "tool_use").length, 1, `${job}: ${JSON.stringify(rows.map((row) => [row.kind, row.tool]))}`);
      const refused = job === "job-c" ? 1 : 0;
      assert.deepEqual([postsOf(job), done.cost.tokens.requests, done.cost.tokens.unmetered ?? 0], [2 + refused, 2 + refused, refused], `${job}: its requests, its bookings, and those with no price`);
    }
    const spent = await Promise.all(Object.values(runs).map(async (runId) => (await at.api("GET", `/runs/${runId}`)).body.cost.usd));
    assert.ok(spent[0] > 0 && spent.every((usd) => Math.abs(usd - spent[0]) < 1e-9), `each pays its two answers and no more: ${spent}`);
  });

  test(`${harness}: a second refusal in a row waits again, is told once and books nothing`, { timeout: 400_000, skip: skipFor(harness) }, async (t) => {
    const hook = await receiver(t);
    const at = await behindGateway(t, harness, { server: { ...PRIVATE_OK, runnerTiming: FAST_BEATS } });
    assert.equal((await at.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const told = () => ofType(hook.got, "run.needs_input").map((request) => JSON.parse(request.body).data.pending?.kind);
    at.state.refusal = ENDPOINT_SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    const first = await at.settle(runId);
    assert.deepEqual([first.pending?.kind, first.cost?.usd ?? 0, at.posts().length], ["model_key_spent", 0, 1], JSON.stringify(first));
    await hook.when(() => told().length === 1);
    await goOn(at, runId);
    const second = await at.settle(runId, () => at.posts().length === 2);
    await hook.when(() => told().length === 2);
    await lookedAgain(at);
    assert.deepEqual([second.status, second.pending?.kind, second.cost?.usd ?? 0, at.posts().length], ["input_required", "model_key_spent", 0, 2], JSON.stringify(second));
    assert.deepEqual(told(), ["model_key_spent", "model_key_spent"], "each wait is told once");
  });
}
