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
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { attachMessage } from "../dist/runner/codex-run-front.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { endedReason, StoreBusy } from "../dist/store/store.js";
import { ended, entriesOf } from "./learn-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";
import { sandboxForClaim } from "./workspace-fake-processes.mjs";
const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY_ONE = `not-a-secret-${"spent-key-one"}-5c1e`;
const KEY_TWO = `not-a-secret-${"spent-key-two"}-7a90`;
const KEY_THREE = `not-a-secret-${"later-key-three"}-1b8d`;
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
  /** `msg`: the delivery's webhook-id; one sent again with it is the same event. */
  const event = async (at, text, msg = `msg_${randomBytes(8).toString("hex")}`) => {
    const body = JSON.stringify({ conversation: "T01:C02:1", text });
    const stamp = Math.floor(Date.now() / 1000);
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
    const at = await behindGateway(t, "pi", { ...OWN_KEY, definition: { learning: { draft_after: 1, serve_after: 1 } } });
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

const UNTAKEN = "The run takes no message from this trigger now: ";

/** A server whose host starts a conversation's run, told to wait on a spent key, and is handed its later events. The run
 *  is left as `left` says: waiting on its key, stopped by a person before the refusal reached it, or working, its first
 *  request held. `handed`: the newest event the host was handed. `hold` keeps the next model request unanswered until
 *  `release`. */
async function conversationRun(t, { left = "waiting", wait = true, server = {}, started = () => {}, definition, call, harness = "pi" } = {}) {
  let api, handed, held, release = () => {};
  const hold = () => (held = new Promise((resolve) => (release = resolve)));
  if (left !== "waiting") hold();
  t.after(() => release());
  const signing = mintSecret();
  const hook = await hookServer(t, async (res, sent) => {
    let ok = true;
    if (sent.kind === "message") handed = sent;
    else ok = (await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, model_key: KEY_ONE, ...(wait ? { on_model_key_spent: "wait" } : {}), trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status < 300;
    res.writeHead(ok ? 202 : 500, { "content-type": "application/json" }).end("{}");
  });
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  let asked = 0;
  const at = await behindGateway(t, harness, { env: OWN_KEY.env, definition, gateway: { wait: () => held, ...(call ? { call: () => call(++asked) } : {}) }, server: { launchHook: { url: hook.url, secret: signing }, ...server } });
  api = at.api;
  at.state.refusal = wait ? SPENT : undefined;
  const { event } = await conversationOf(at);
  const opened = await event(at, "First.");
  assert.equal(opened.status, "started", JSON.stringify(opened));
  const more = { hold, release: () => release(), runId: opened.run_id };
  await started(at, opened.run_id);
  if (left !== "waiting") await until(() => at.posts().length === 1, 60_000, "the first request left");
  const written = async () => (await at.store.commands(opened.run_id, 0)).length;
  const deliver = (key) => at.api("POST", `/runs/${opened.run_id}/messages`, { content: handed.input.content, ...(key ? { model_key: key } : {}), trigger_firing: { trigger_id: handed.trigger_id, firing_id: handed.firing_id } });
  const made = { ...at, ...more, event, written, deliver, triggerId: () => handed.trigger_id, handed: () => handed };
  if (left === "working") return made;
  if (left === "stopped") {
    assert.ok((await at.api("POST", `/runs/${opened.run_id}/stop`, {})).status < 300);
    release();
  }
  const run = await at.settle(opened.run_id);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", left === "stopped" ? "stopped" : "model_key_spent"], JSON.stringify(run));
  at.state.refusal = undefined;
  return made;
}

test("an install's conversation event to a run that waits on its spent key is skipped once, in words, and writes nothing", { timeout: 200_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const at = await conversationRun(t, { server: { data } });
  const before = await at.written();
  // The server then serves without its hook and delivers the events itself.
  await at.close();
  const next = await serve(t, { data, faux: undefined });
  const { event } = at;
  const fired = await event(next, "Second.", "msg_twice");
  assert.equal(fired.status, "skipped", JSON.stringify(fired));
  assert.match(fired.reason, NEEDS_KEY);
  assert.deepEqual(await event(next, "Second.", "msg_twice"), fired, "the same delivery again");
  assert.equal((await next.store.commands(at.runId, 0)).length, before, "nothing is written");
  assert.deepEqual([(await next.api("GET", `/runs/${at.runId}`)).body.pending?.kind, at.posts().length], ["model_key_spent", 1]);
});

test("a host's delivery with a new model_key continues the run that waits on its key, once, on that key", { timeout: 200_000 }, async (t) => {
  const at = await conversationRun(t);
  const fired = await at.event(at, "Second.");
  assert.equal(fired.status, "sent", JSON.stringify(fired));
  const before = await at.written();
  const first = await at.deliver(KEY_TWO);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const again = await at.deliver(KEY_TWO);
  assert.deepEqual([again.status, again.body.message_id], [202, first.body.message_id], JSON.stringify(again.body));
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  assert.equal(await at.written(), before + 1, "one message row");
  assert.equal((await at.api("GET", `/triggers/${at.triggerId()}/firings/${fired.key}`)).body.status, "sent");
  assert.deepEqual(at.posts().slice(1).map((post) => post.headers.authorization), [`Bearer ${KEY_TWO}`]);
  assert.match(at.posts()[1].raw, /Second/);
});

test("a host's delivery without a model_key to a run that waits on its key is 422 and writes nothing", { timeout: 200_000 }, async (t) => {
  const at = await conversationRun(t);
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const before = await at.written();
  const refused = await at.deliver();
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "model_key_required"], JSON.stringify(refused.body));
  assert.equal(await at.written(), before, "nothing is written");
  assert.deepEqual([(await at.api("GET", `/runs/${at.runId}`)).body.pending?.kind, at.posts().length], ["model_key_spent", 1]);
});

test("a conversation event does not open a run a person stopped, though its key was spent", { timeout: 200_000 }, async (t) => {
  const at = await conversationRun(t, { left: "stopped" });
  const before = await at.written();
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const answered = await at.deliver(KEY_TWO);
  assert.ok(answered.status >= 400, JSON.stringify(answered.body));
  assert.equal(await at.written(), before, "nothing is written");
  assert.deepEqual([(await at.api("GET", `/runs/${at.runId}`)).body.pending?.kind, at.posts().length], ["stopped", 1]);
});

const STOPPED_EVENT = "This run was stopped. Send it a message to continue it. This event was not sent.";

test("a person's stop holds on a run that waits on its key: no event starts it, a message with a new key does, once", { timeout: 200_000 }, async (t) => {
  const at = await conversationRun(t);
  const read = async () => (await at.api("GET", `/runs/${at.runId}`)).body;
  const stop = async (named = "none", key = "stop-once") => {
    const answered = await at.api("POST", `/runs/${at.runId}/stop?last_message_id=${named}`, {}, { "idempotency-key": key });
    return [answered.status, answered.body.stopped];
  };
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const waiting = await read();
  const empty = await at.written();
  // A stop that names a message the run does not end on writes nothing.
  assert.deepEqual([(await stop("msg_older", "stop-old"))[0], await at.written()], [412, empty]);
  assert.deepEqual(await stop(), [200, true]);
  const written = await at.written();
  // The same stop again, under its key, answers as the first did; so does another stop, which writes nothing.
  assert.deepEqual([await stop(), await stop("none", "stop-again"), await at.written()], [[200, true], [200, true], written]);
  const stopped = await read();
  assert.deepEqual([stopped.status, stopped.pending?.kind, stopped.cost.usd], ["input_required", "stopped", waiting.cost.usd], JSON.stringify(stopped));
  const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === at.runId);
  assert.equal(listed.pending?.kind, "stopped", JSON.stringify(listed));
  // A raised cap alone starts nothing: the stopped run takes no raise, and a key only travels with a message.
  const raised = await at.api("PATCH", `/runs/${at.runId}`, { max_cost_usd: 8 });
  assert.deepEqual([raised.status, raised.body.error?.code, await at.written()], [409, "not_continuable", written], JSON.stringify(raised.body));
  const refused = await at.deliver(KEY_TWO);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.message], [412, "precondition_failed", UNTAKEN + STOPPED_EVENT], JSON.stringify(refused.body));
  // The refusal settled the firing, skipped in the same words: delivered again, it is no firing to deliver.
  const again = await at.deliver(KEY_TWO);
  assert.deepEqual([again.status, again.body.error?.message.includes(STOPPED_EVENT)], [422, true], JSON.stringify(again.body));
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner looked again");
  assert.deepEqual([await at.written(), at.posts().length, (await read()).pending?.kind], [written, 1, "stopped"]);
  assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  assert.deepEqual([done.cost.tokens.requests, done.cost.tokens.unmetered, at.posts()[1].headers.authorization], [2, 1, `Bearer ${KEY_TWO}`], "the refused request books nothing, the next one once");
  assert.ok(done.cost.usd > 0 && done.cost.usd < 0.0001, JSON.stringify(done.cost));
});

/** A seam that stops the run once it is armed, between an event's read of the run and the event's write. */
function stopBetween(end = "stop") {
  let stop;
  return { arm: (value) => (stop = value), beforeSubmit: async () => {
    const run = stop;
    stop = undefined;
    if (run) assert.ok((await run.api("POST", `/runs/${run.runId}/${end}`, {})).status < 300);
  } };
}

test("a stop written between a host event's read and its write refuses the event in words; a message with a new key goes on once", { timeout: 200_000 }, async (t) => {
  const seam = stopBetween();
  const at = await conversationRun(t, { server: { beforeSubmit: seam.beforeSubmit } });
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const before = await at.written();
  const sealed = async () => (await at.store.runs.launch(at.runId)).sealed;
  const kept = await sealed();
  seam.arm(at);
  const refused = await at.deliver(KEY_TWO);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.message, refused.body.error?.retryable], [412, "precondition_failed", UNTAKEN + STOPPED_EVENT, false], JSON.stringify(refused.body));
  assert.deepEqual(await sealed(), kept, "no launch secret of the refused delivery is kept");
  const run = (await at.api("GET", `/runs/${at.runId}`)).body;
  assert.deepEqual([run.status, run.pending?.kind, await at.written(), at.posts().length], ["input_required", "stopped", before + 1, 1], "the stop alone is written, and nothing is asked");
  const again = await at.deliver(KEY_TWO);
  assert.deepEqual([again.status, again.body.error?.message.includes(`is skipped (${STOPPED_EVENT})`)], [422, true], JSON.stringify(again.body));
  assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, at.posts().length], ["completed", 2], JSON.stringify(done));
});

test("a stop written between the install's event's read and its write skips the event in the same words", { timeout: 200_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const at = await conversationRun(t, { server: { data } });
  const before = await at.written();
  await at.close();
  const seam = stopBetween();
  const next = await serve(t, { data, faux: undefined, beforeSubmit: seam.beforeSubmit });
  seam.arm({ api: next.api, runId: at.runId });
  const fired = await at.event(next, "Second.");
  assert.deepEqual([fired.status, fired.reason], ["skipped", STOPPED_EVENT], JSON.stringify(fired));
  assert.deepEqual([(await next.store.commands(at.runId, 0)).length, (await next.api("GET", `/runs/${at.runId}`)).body.pending?.kind, at.posts().length], [before + 1, "stopped", 1]);
});

test("a person's message with a new key that a stop lands under still opens the waiting run, once", { timeout: 200_000 }, async (t) => {
  const seam = stopBetween();
  const at = await conversationRun(t, { server: { beforeSubmit: seam.beforeSubmit } });
  const before = await at.written();
  seam.arm(at);
  const sent = await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_TWO });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner looked again");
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
/** Model requests, the runs' bookings and those of them with no price. */
const booked = (at, run) => [at.posts().length, run.cost.tokens.requests, run.cost.tokens.unmetered ?? 0];
const stopOf = async (at) => (await at.api("POST", `/runs/${at.runId}/stop`, {})).body.stopped;

test("the run's wait on its key that begins between a stop's read and its write keeps the stop; a second stop answers the same", { timeout: 200_000 }, async (t) => {
  const seam = storeSeam();
  const at = await conversationRun(t, { left: "working", server: { openStore: seam.openStore } });
  seam.command = async () => {
    at.release();
    await at.settle(at.runId);
    at.state.refusal = undefined;
  };
  assert.equal(await stopOf(at), true);
  const read = async () => (await at.api("GET", `/runs/${at.runId}`)).body;
  const written = await at.written();
  assert.deepEqual([await stopOf(at), await at.written()], [true, written], "the same answer, nothing written twice");
  const stopped = await read();
  assert.deepEqual([stopped.status, stopped.pending?.kind, booked(at, stopped), written], ["input_required", "stopped", [1, 1, 1], 1], JSON.stringify(stopped));
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const refused = await at.deliver(KEY_TWO);
  assert.deepEqual([refused.status, refused.body.error?.message, await at.written(), at.posts().length], [412, UNTAKEN + STOPPED_EVENT, written, 1], JSON.stringify(refused.body));
  assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(at.runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, booked(at, done)], ["completed", [2, 2, 1]], JSON.stringify(done));
});

test("a run that ends between a stop's read and its write, waiting on no key, takes no stop: completed, and already stopped", { timeout: 300_000 }, async (t) => {
  const seam = storeSeam();
  // Started to wait, its key not refused: the launch alone is no wait.
  const at = await conversationRun(t, { left: "working", server: { openStore: seam.openStore } });
  at.state.refusal = undefined;
  seam.command = async () => {
    at.release();
    await at.settle(at.runId);
  };
  assert.deepEqual([await stopOf(at), await at.written()], [false, 0]);
  const done = await at.settle(at.runId);
  assert.deepEqual([done.status, booked(at, done)], ["completed", [1, 1, 0]], JSON.stringify(done));
  // A run a person stopped, its key never refused: a second stop answers as it always has.
  at.hold();
  assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Once more.", model_key: KEY_TWO })).status, 202);
  await until(() => at.posts().length === 2, 60_000, "the second request left");
  assert.equal(await stopOf(at), true);
  at.release();
  await until(async () => (await at.api("GET", `/runs/${at.runId}`)).body.pending?.kind === "stopped", 60_000, "the run reads stopped");
  const before = await at.written();
  assert.deepEqual([await stopOf(at), await at.written()], [false, before]);
});

test("an event that opens the waiting run just before the stop is kept: the stop is the working run's own, and at most the request sent is paid", { timeout: 200_000 }, async (t) => {
  const seam = storeSeam();
  const at = await conversationRun(t, { server: { openStore: seam.openStore } });
  seam.kept = async () => {
    at.hold();
    assert.equal((await at.event(at, "Second.")).status, "sent");
    assert.equal((await at.deliver(KEY_TWO)).status, 202);
    await until(() => at.posts().length === 2, 60_000, "the event's request left");
  };
  assert.equal(await stopOf(at), true);
  at.release();
  await until(async () => (await at.api("GET", `/runs/${at.runId}`)).body.pending?.kind === "stopped", 60_000, "the run reads stopped");
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner looked again");
  const run = (await at.api("GET", `/runs/${at.runId}`)).body;
  const rows = (await at.store.commands(at.runId, 0)).map((row) => [row.kind, row.refused]);
  assert.deepEqual(rows, [["steer", null], ["stop", null]], "no kept-stop mark: the runner took the stop");
  assert.deepEqual([run.pending?.kind, at.posts().length, run.cost.tokens.requests], ["stopped", 2, 2], JSON.stringify(run));
});

/** A trigger whose events are messages to run `at.runId`, each handed to the host. */
async function pokeOf(at) {
  const created = await at.api("POST", "/triggers", { name: "poke", source: { kind: "webhook" }, target: { kind: "message_run", run_id: at.runId, input: { content: "Once more." } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: secret } = created.body;
  const fire = async () => {
    const msg = `msg_${randomBytes(8).toString("hex")}`;
    const body = JSON.stringify({ text: "Poke." });
    const stamp = Math.floor(Date.now() / 1000);
    const res = await fetch(`${at.baseUrl}/hooks/${id}`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": msg, "webhook-timestamp": String(stamp), "webhook-signature": new Webhook(secret).sign(msg, new Date(stamp * 1000), body) }, body });
    const { key } = await res.json();
    await until(() => at.handed()?.firing_id === key, 30_000, "the host was handed the firing");
    await until(async () => (await at.api("GET", `/triggers/${id}/firings/${key}`)).body.status !== "due", 30_000, "the firing was sent");
    return key;
  };
  const deliver = (key) => at.api("POST", `/runs/${at.runId}/messages`, { content: "Once more.", model_key: KEY_TWO, trigger_firing: { trigger_id: id, firing_id: key } });
  const firing = async (key) => (await at.api("GET", `/triggers/${id}/firings/${key}`)).body;
  const trigger = async () => (await at.api("GET", `/triggers/${id}`)).body;
  return { fire, deliver, firing, trigger };
}

for (const left of ["stopped", "waiting"]) {
  test(`a host's delivery of a message trigger's event to a run a person stopped${left === "waiting" ? " while it waited on its key" : ""} is 412, skipped, no failure of the trigger's`, { timeout: 200_000 }, async (t) => {
    const at = await conversationRun(t, { left });
    const poke = await pokeOf(at);
    if (left === "waiting") assert.equal(await stopOf(at), true);
    const key = await poke.fire();
    const before = await at.written();
    const refused = await poke.deliver(key);
    const [fired, trigger] = [await poke.firing(key), await poke.trigger()];
    assert.deepEqual([fired.status, fired.reason, trigger.failures_in_a_row, trigger.enabled, await at.written()], ["skipped", STOPPED_EVENT, 0, true, before], JSON.stringify([fired, trigger]));
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.message], [412, "precondition_failed", UNTAKEN + STOPPED_EVENT], JSON.stringify(refused.body));
  });
}

test("a host's delivery a message trigger's run refuses for good is still a failure, and five in a row turn the trigger off", { timeout: 200_000 }, async (t) => {
  const at = await conversationRun(t);
  const poke = await pokeOf(at);
  const keys = [];
  for (let i = 0; i < 5; i++) keys.push(await poke.fire());
  assert.ok((await at.api("POST", `/runs/${at.runId}/cancel`, {})).status < 300);
  await follow(at.api, at.runId, ["cancelled"], { deadlineMs: 60_000 });
  for (const key of keys) assert.equal((await poke.deliver(key)).status, 409);
  const trigger = await poke.trigger();
  assert.deepEqual([trigger.failures_in_a_row, trigger.enabled, trigger.disabled?.reason, (await poke.firing(keys[0])).status], [5, false, "auto_paused", "failed"], JSON.stringify(trigger));
});

/** A runner of `at`'s in the test's hands. `dies`: it is killed as soon as its journal has committed an entry that
 *  matches, and nothing it writes after that lands. `holdStop`: it reads no stop until `take`. */
async function runnerOf(t, at, { dies, holdStop = false, unread, computerForClaim } = {}) {
  let died = false, holding = holdStop, hidden = unread;
  const frozen = [];
  t.after(() => { for (const fail of frozen.splice(0)) fail(new Error("the runner died (a test's fault)")); });
  const close = await startInProcessRunner(at.data, {
    faux: undefined,
    ...(computerForClaim ? { computerForClaim } : {}),
    runnerTiming: { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500, pollMs: 50, commandPollMs: 50 },
    watchRunnerStore: (store) => {
      const seen = (command) => command.kind !== hidden && (!holding || command.kind !== "stop");
      const [commands, commandsOf, journalOf] = [store.commands.bind(store), store.commandsOf.bind(store), store.journal.bind(store)];
      store.commands = async (...args) => (await commands(...args)).filter(seen);
      store.commandsOf = async (runs) => new Map([...(await commandsOf(runs))].map(([run, rows]) => [run, rows.filter(seen)]));
      store.journal = (claim) => {
        const journal = journalOf(claim);
        const commit = journal.commit.bind(journal);
        journal.commit = async (batches, ...rest) => {
          const result = await commit(batches, ...rest);
          if (!dies?.(JSON.stringify(batches))) return result;
          died = true;
          close.kill();
          return new Promise((_, reject) => frozen.push(reject));
        };
        return journal;
      };
    },
  });
  t.after(() => close());
  return { kill: () => close.kill(), died: () => died, take: () => (holding = false), readAll: () => (hidden = undefined) };
}

/** A conversation's run whose first request is out, on a runner that is then lost (`out`), lost with the refused turn's
 *  end written and its row not (`end`), or alive and yet to read a stop (`live`). `go` lets a runner read the stop. */
async function stoppable(t, how, { wait = true, ...more } = {}) {
  let first;
  const at = await conversationRun(t, { left: "working", wait, ...more, server: { runner: false, ...more.server }, started: async (server) => {
    first = await runnerOf(t, server, { ...more.server, ...(how === "end" ? { dies: (entries) => entries.includes("modelKeySpent") } : { holdStop: how === "live" }) });
  } });
  if (how === "out") first.kill();
  if (how !== "live") at.release();
  if (how === "end") await until(() => first.died(), 60_000, "the runner lost at the end's entry");
  at.state.refusal = undefined;
  const read = async () => (await at.api("GET", `/runs/${at.runId}`)).body;
  const rows = () => at.store.commands(at.runId, 0);
  const go = async (extra) => (how === "live" ? first.take() : runnerOf(t, at, { ...more.server, ...extra }));
  // With the cut request booked, the read says stopped and never working again. After a runner is lost that comes when
  // another claims the run: its lease (runner.ts RUNNER_LEASE_MS, 30 s) and one claim poll (RUNNER_POLL_MS, 1 s), then
  // the end's own work, which no one limit bounds.
  const rest = async () => {
    await until(async () => (await rows()).every((row) => row.takenAt !== null) && (await read()).status === "input_required", 60_000, "the run at rest, stopped");
    await booked_once(at);
    for (let i = 0; i < 3; i++) {
      const now = await read();
      assert.deepEqual([now.status, now.pending?.kind], ["input_required", "stopped"], JSON.stringify(now));
    }
    return read();
  };
  return { ...at, read, rows, go, rest };
}

/** Every request of the run has its booking, one each: nothing is held. */
async function booked_once(at) {
  const entries = await entriesOf(at, at.runId, ["runner.request", "runner.turn"]);
  const turns = (kind) => entries.filter((entry) => entry.kind === kind).map((entry) => entry.turn).sort();
  assert.deepEqual(turns("runner.turn"), turns("runner.request"), JSON.stringify(entries));
}

const REFUSED = [412, "precondition_failed", "stopped", UNTAKEN + STOPPED_EVENT];
const refusal = (answer) => [answer.status, answer.body.error?.code, answer.body.error?.details?.reason, answer.body.error?.message];

for (const [wait, how] of [[true, "out"], [true, "end"], [false, "out"], [false, "live"], [true, "live"]]) {
  test(`a host's event after a stop not yet taken is refused: ${wait ? "a run told to wait on its key" : "an ordinary run"}, ${how === "live" ? "its runner alive" : how === "out" ? "its runner lost with the request out" : "its runner lost as the wait was written"}`, { timeout: 300_000 }, async (t) => {
    const at = await stoppable(t, how, { wait });
    assert.equal(await stopOf(at), true);
    assert.equal((await at.event(at, "Second.")).status, "sent");
    const written = await at.written();
    assert.deepEqual(refusal(await at.deliver(KEY_TWO)), REFUSED);
    assert.equal(await at.written(), written, "nothing is written");
    await at.go();
    await at.rest();
    assert.equal(at.posts().length, 1, "no request after the stop");
    await booked_once(at);
  });
}

for (const [wait, how] of [[true, "out"], [false, "out"], [false, "live"]]) {
  test(`an event taken into a turn a stop then cuts is named nowhere and opens nothing; a person's message opens the run, and an event after it goes in (${wait ? "key wait" : "ordinary"}, ${how})`, { timeout: 300_000 }, async (t) => {
    const at = await stoppable(t, how, { wait });
    assert.equal((await at.event(at, "Second.")).status, "sent");
    const early = await at.deliver(KEY_TWO);
    assert.equal(early.status, 202, JSON.stringify(early.body));
    assert.equal(await stopOf(at), true);
    const asked = at.posts().length;
    await at.go();
    const stopped = await at.rest();
    assert.equal(at.posts().length, asked, "no request after the stop");
    await booked_once(at);
    assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
    assert.equal((await at.event(at, "Third.")).status, "sent");
    const later = await at.deliver(KEY_TWO);
    assert.equal(later.status, 202, JSON.stringify(later.body));
  });
}

for (const wait of [true, false]) {
  test(`an event still untaken when a stop ends the run is withdrawn and said, and the run stays stopped (${wait ? "key wait" : "ordinary"})`, { timeout: 300_000 }, async (t) => {
    const at = await stoppable(t, "out", { wait });
    assert.equal((await at.event(at, "Second.")).status, "sent");
    const early = await at.deliver(KEY_TWO);
    assert.equal(early.status, 202, JSON.stringify(early.body));
    assert.equal(await stopOf(at), true);
    // The runner reads the stop and ends on it before it has read the event's row.
    const runner = await at.go({ unread: "steer" });
    const stopped = await at.rest();
    assert.deepEqual((await at.rows()).filter((row) => row.kind === "steer").map((row) => row.refused), [endedReason("stopped")]);
    assert.deepEqual(stopped.refused_messages.map((one) => one.reason), [endedReason("stopped")], JSON.stringify(stopped));
    assert.equal(at.posts().length, 1, "no request after the stop");
    await booked_once(at);
    const turn = async () => (await entriesOf(at, at.runId, ["runner.turn"])).find((entry) => entry.turn === 1);
    const booked = await turn();
    runner.readAll();
    assert.equal((await at.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", model_key: KEY_THREE })).status, 202);
    const done = await at.settle(at.runId, () => at.posts().length === 2);
    assert.deepEqual([done.status, at.posts()[1].headers.authorization, at.posts()[1].raw.includes("Second."), done.refused_messages.length], ["completed", `Bearer ${KEY_THREE}`, false, 1], JSON.stringify(done));
    assert.deepEqual(await turn(), booked, "the stopped turn's booking is unmoved");
  });
}

for (const wait of [false, true]) {
  test(`an event after a stop already taken is refused, and delivered again it is no firing to deliver (${wait ? "key wait" : "ordinary"})`, { timeout: 300_000 }, async (t) => {
    const at = await stoppable(t, "out", { wait });
    assert.equal(await stopOf(at), true);
    await at.go();
    await at.rest();
    assert.equal((await at.event(at, "Second.")).status, "sent");
    const written = await at.written();
    assert.deepEqual(refusal(await at.deliver(KEY_TWO)), REFUSED);
    const again = await at.deliver(KEY_TWO);
    assert.deepEqual([again.status, again.body.error?.message.includes(`is skipped (${STOPPED_EVENT})`)], [422, true], JSON.stringify(again.body));
    assert.deepEqual([await at.written(), at.posts().length, (await at.read()).pending?.kind], [written, 1, "stopped"]);
  });
}

test("a stop and a host's event at once: the event is refused, or taken and then withdrawn by the stop, and nothing is asked", { timeout: 300_000 }, async (t) => {
  const at = await stoppable(t, "out", { wait: false });
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const [stopped, delivered] = await Promise.all([stopOf(at), at.deliver(KEY_TWO)]);
  assert.equal(stopped, true);
  await at.go();
  await at.rest();
  const steers = (await at.rows()).filter((row) => row.kind === "steer");
  if (delivered.status === 202) assert.deepEqual(steers.map((row) => row.refused), [endedReason("stopped")]);
  else assert.deepEqual([...refusal(delivered), steers.length], [...REFUSED, 0]);
  assert.equal(at.posts().length, 1);
});

for (const harness of ["pi", "codex"]) {
  test(`${harness}: an event with a new key right behind a stop, the old request out, is refused, keeps no key and asks nothing`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await conversationRun(t, { left: "working", wait: false, harness });
    assert.equal((await at.event(at, "Second.")).status, "sent");
    const sealed = async () => (await at.store.runs.launch(at.runId)).sealed;
    const kept = await sealed();
    assert.equal(await stopOf(at), true);
    assert.deepEqual(refusal(await at.deliver(KEY_TWO)), REFUSED);
    const again = await at.deliver(KEY_TWO);
    assert.deepEqual([again.status, again.body.error?.message.includes(`is skipped (${STOPPED_EVENT})`)], [422, true], JSON.stringify(again.body));
    const held = await sealed();
    assert.ok(held === null || Buffer.from(held).equals(Buffer.from(kept)), "the refused delivery's key is not sealed for the run");
    at.release();
    const run = await at.settle(at.runId);
    assert.deepEqual([run.status, run.pending?.kind, at.posts().length], ["input_required", "stopped", 1], JSON.stringify(run));
    await until(async () => (await sealed()) === null, 30_000, "the stopped run holds no launch secret");
  });
}

test("after a stop not yet taken, the turn that would call a tool and start a computer is never asked for", { timeout: 300_000 }, async (t) => {
  await fakeDocker(t);
  let claims = 0;
  const box = sandboxForClaim();
  const at = await stoppable(t, "live", { wait: false, definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } }, call: (n) => (n === 2 ? { name: "bash", input: { command: "true" } } : undefined), server: { computerForClaim: async (...args) => (claims++, box.forClaim(...args)) } });
  assert.equal(await stopOf(at), true);
  const before = [at.posts().length, claims];
  assert.equal((await at.event(at, "Second.")).status, "sent");
  assert.deepEqual(refusal(await at.deliver(KEY_TWO)), REFUSED);
  await at.go();
  await at.rest();
  const calls = await entriesOf(at, at.runId, ["pi.tool-result"]);
  assert.deepEqual([at.posts().length - before[0], claims - before[1], calls.length], [0, 0, 0]);
});

test("an event that meets a cancel not yet taken is refused as a cancelled run's", { timeout: 300_000 }, async (t) => {
  const seam = stopBetween("cancel");
  const at = await stoppable(t, "live", { wait: false, server: { beforeSubmit: seam.beforeSubmit } });
  assert.equal((await at.event(at, "Second.")).status, "sent");
  seam.arm(at);
  const refused = await at.deliver(KEY_TWO);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details?.reason], [409, "not_continuable", "cancelled"], JSON.stringify(refused.body));
  assert.deepEqual((await at.rows()).map((row) => row.kind), ["cancel"]);
  await follow(at.api, at.runId, ["cancelled"], { deadlineMs: 60_000 });
});

test("a stop of a run waiting on its key outlives its server, and the install's own event is skipped in words", { timeout: 200_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const at = await conversationRun(t, { server: { data } });
  assert.equal((await at.api("POST", `/runs/${at.runId}/stop`, {})).body.stopped, true);
  const before = await at.written();
  await at.close();
  const next = await serve(t, { data, faux: undefined });
  const fired = await at.event(next, "Second.", "msg_twice");
  assert.deepEqual([fired.status, fired.reason], ["skipped", STOPPED_EVENT], JSON.stringify(fired));
  const run = (await next.api("GET", `/runs/${at.runId}`)).body;
  assert.deepEqual([run.status, run.pending?.kind, (await next.store.commands(at.runId, 0)).length, at.posts().length], ["input_required", "stopped", before, 1], JSON.stringify(run));
  const cancelled = await next.api("POST", `/runs/${at.runId}/cancel`, {});
  assert.ok(cancelled.status < 300, JSON.stringify(cancelled.body));
  await follow(next.api, at.runId, ["cancelled"], { deadlineMs: 60_000 });
});

test("a stop that named the last message it saw ends no newer one's wait: 412, though the run waits again before the stop is written", { timeout: 200_000 }, async (t) => {
  let before;
  const openStoreHeld = async (options) => {
    const store = await openStore(options);
    const keep = store.runs.stopKeyWait;
    store.runs.stopKeyWait = async (...args) => {
      await before?.();
      return keep.apply(store.runs, args);
    };
    return store;
  };
  const at = await behindGateway(t, "pi", { server: { openStore: openStoreHeld } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  before = async () => {
    before = undefined;
    assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
    await at.settle(runId, () => at.posts().length === 2);
  };
  const stopped = await at.api("POST", `/runs/${runId}/stop?last_message_id=none`, {});
  assert.deepEqual([stopped.status, stopped.body.error?.code], [412, "precondition_failed"], JSON.stringify(stopped.body));
  const run = await at.settle(runId);
  assert.deepEqual([run.pending?.kind, at.posts().length], ["model_key_spent", 2], JSON.stringify(run));
});

test("a message that opens a waiting run between a stop's read and its write comes before the stop, which ends its turn", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const gate = {};
  // The server's own store, its stop on a waiting run held until a message has opened the run.
  let before;
  const openStoreHeld = async (options) => {
    const store = await openStore(options);
    const keep = store.runs.stopKeyWait;
    store.runs.stopKeyWait = async (...args) => {
      await before?.();
      return keep.apply(store.runs, args);
    };
    return store;
  };
  const at = await behindGateway(t, "pi", { gateway: { wait: () => gate.held }, server: { openStore: openStoreHeld } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await at.settle(runId);
  at.state.refusal = undefined;
  gate.held = held;
  let raced = 0;
  before = async () => {
    before = undefined;
    raced++;
    assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  };
  const stopped = await at.api("POST", `/runs/${runId}/stop`, {});
  assert.deepEqual([raced, stopped.body.stopped], [1, true], JSON.stringify(stopped.body));
  release();
  const run = await at.settle(runId);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
});

for (const when of ["while the run waits", "during the end"]) {
  test(`a message taken before the refusal is kept by a stop ${when}: the person's next message carries it, once`, { timeout: 200_000 }, async (t) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    t.after(() => release());
    let reached, commit;
    const atCommit = new Promise((resolve) => (reached = resolve)), committing = new Promise((resolve) => (commit = resolve));
    t.after(() => commit());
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
              reached();
              await committing;
            }
            return value.apply(journal, args);
          };
        },
      });
    };
    const at = await behindGateway(t, "pi", { gateway: { wait: () => held }, server: { watchRunnerStore } });
    at.state.refusal = SPENT;
    const runId = await at.start({ on_model_key_spent: "wait" });
    await until(() => at.posts().length === 1, 60_000, "the request is in flight");
    assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Also name the word osprey." })).status, 202);
    await until(async () => (await at.store.commands(runId, 0)).some((row) => JSON.stringify(row.body).includes("osprey") && row.takenAt !== null), 60_000, "the runner took it");
    const stop = async () => assert.equal((await at.api("POST", `/runs/${runId}/stop`, {})).body.stopped, true);
    release();
    if (when === "during the end") {
      await atCommit;
      await stop();
      commit();
    } else {
      await at.settle(runId);
      await stop();
    }
    const stopped = await at.settle(runId);
    assert.deepEqual([stopped.pending?.kind, at.posts().length], ["stopped", 1], JSON.stringify(stopped));
    at.state.refusal = undefined;
    assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
    const done = await at.settle(runId, () => at.posts().length > 1);
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(at.posts().at(-1).raw.split("osprey").length - 1, 1, "carried once");
  });
}

test("an event to a run a person stopped is refused in words and writes nothing, whatever key it was started with", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const at = await conversationRun(t, { left: "stopped", wait: false });
  const before = await at.written();
  assert.equal((await at.event(at, "Second.")).status, "sent");
  const refused = await at.deliver(KEY_TWO);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.retryable, refused.body.error?.message], [412, "precondition_failed", false, UNTAKEN + STOPPED_EVENT], JSON.stringify(refused.body));
  assert.deepEqual([await at.written(), at.posts().length], [before, 1]);
});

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

test("a message taken while the refused request is in flight is not lost: the next message's turn carries it", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const at = await behindGateway(t, "pi", { gateway: { wait: () => held } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await until(() => at.posts().length === 1, 60_000, "the request is in flight");
  const steered = await at.api("POST", `/runs/${runId}/messages`, { content: "Also name the word osprey." });
  assert.equal(steered.status, 202, JSON.stringify(steered.body));
  await until(async () => (await at.store.commands(runId, 0)).some((row) => JSON.stringify(row.body).includes("osprey") && row.takenAt !== null), 60_000, "the runner took it");
  release();
  const waiting = await at.settle(runId);
  assert.equal(waiting.pending?.kind, "model_key_spent", JSON.stringify(waiting));
  assert.equal(at.posts().length, 1, "nothing more is asked on the spent key");
  at.state.refusal = undefined;
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(runId, () => at.posts().length > 1);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const later = at.posts().slice(1);
  assert.ok(later.every((post) => post.headers.authorization === `Bearer ${KEY_TWO}`), "only the new key is used");
  assert.match(later.at(-1).raw, /osprey/, "the message taken before the refusal is answered");
  assert.match(later.at(-1).raw, /Go on\./);
  assert.equal(later.at(-1).raw.split("osprey").length - 1, 1, "and carried once");
});

test("a second refusal waits again; a blocked team counts; a stop and a cancel still work on a waiting run", { timeout: 200_000 }, async (t) => {
  const hook = await receiver(t);
  const at = await behindGateway(t, "pi", { server: PRIVATE_OK });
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
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner looked again");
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
  await store.runners.put({ ...runner, version: "0.1.0-beta.1399" });
  const refused = await start({ on_model_key_spent: "wait" });
  assert.deepEqual([refused.status, refused.body.error?.code], [503, "unavailable"], JSON.stringify(refused.body));
  assert.deepEqual((await api("GET", "/agents/spender/runs")).body.runs, [], "nothing was written");
  assert.equal((await start({})).status, 202, "a start that does not ask is taken");
  await store.runners.put({ ...runner, version: "0.1.0-beta.1400" });
  assert.equal((await start({ on_model_key_spent: "wait" })).status, 202);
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
  const again = await serve(t, { faux: undefined, data: at.data });
  await new Promise((resolve) => setTimeout(resolve, 3_000));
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
  const at = await behindGateway(t, "pi", { server: { watchRunnerStore } });
  at.state.refusal = SPENT;
  const runId = await at.start({ on_model_key_spent: "wait" });
  await inEnd;
  const stopped = await at.api("POST", `/runs/${runId}/stop`, {});
  assert.equal(stopped.body.stopped, true, JSON.stringify(stopped.body));
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner read the stop");
  at.state.refusal = undefined;
  release();
  const run = await at.settle(runId);
  assert.deepEqual([run.status, run.pending?.kind], ["input_required", "stopped"], JSON.stringify(run));
  // A host hands a new key only with a message: the stop left nothing that would ask with one.
  const after = at.runnerBeats();
  await until(() => at.runnerBeats() >= after + 20, "the runner looked again");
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
  const at = await behindGateway(t, "pi", { server: { watchRunnerStore } });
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
  const beats = at.runnerBeats();
  await until(() => at.runnerBeats() >= beats + 20, "the runner looked again");
  assert.equal(at.posts().length, 1, "nothing asked the model");
  assert.equal((await at.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY_TWO })).status, 202);
  const done = await at.settle(runId, () => at.posts().length === 2);
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
});

test("a claim lost after the refusal asks again, and with room on the key the run goes on without running a finished step twice", { timeout: 200_000 }, async (t) => {
  await fakeDocker(t);
  const computer = sandboxForClaim();
  let refused = false;
  let lost = false;
  const at = await behindGateway(t, "pi", {
    definition: { tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } },
    server: {
      computerForClaim: (...args) => computer.forClaim(...args),
      // The first journal commit after the refusal finds the store busy: the claim is handed back with no end written.
      failJournalCommit: () => (refused && !lost ? ((lost = true), new StoreBusy("a test's fault")) : undefined),
    },
    gateway: {
      call: () => (at.posts().length === 1 ? { name: "bash", input: { command: "echo step-one" } } : undefined),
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
