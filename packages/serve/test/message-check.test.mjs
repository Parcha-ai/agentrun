// The message check (message-check.ts, messagecheck/1): on a server with a launch hook and AGENTRUN_MESSAGE_CHECK=1, a
// person's message is put to the hook's host before it is written, signed as the hook's other asks are. Every turn a
// Codex or Claude client sends on a run's session is asked, and every POST /runs/{id}/messages a console key or session sends; a
// server token's message never is. A refusal is 403 message_refused in the host's words; an answer that never comes, or
// one that is not a verdict, is 503 unavailable (message_check_unanswered); nothing is written either way. A member's
// attach (a person a server token names, whose role is not owner or staff) is refused on a server with a launch hook
// unless the check is on and its host answers a probe. With no switch, nothing changes. The Codex stand-in and a model
// gateway on loopback, and Claude Code against a fake Anthropic; no key, no network.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { inspect } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, call, client, cookieOf, scratch, serve, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { putAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { raw } from "./store-target.mjs";

const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { messageCheckFrom, MESSAGE_CHECK_PROBE_CACHE_MS, PANE_UNCHECKED, serverMessageCheck } = await import("../dist/message-check.js");
const { MESSAGE_CHECK_FLOOR } = await import("../dist/runner/presence.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
const { callerProof } = await import("../dist/run-caller.js");
const { openVerdict, sealVerdict } = await import("../dist/learning-judge.js");
const { attachMessage } = await import("../dist/runner/codex-run-front.js");

const json = { "content-type": "application/json" };
const answer = (res, status, body) => res.writeHead(status, json).end(JSON.stringify(body));
const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const checks = (hook) => hook.got.filter(({ sent }) => sent.kind === "message_check");

/** Every live runner's row made to say a release at MESSAGE_CHECK_FLOOR: a build from main says main's package.json
 *  version, a release below the floor, and an attach is refused (503) while it is there. Its renewals touch only when it
 *  was seen, so its row keeps the version put here. */
async function runnersAtFloor(store) {
  for (let i = 0; ; i++) {
    const rows = await store.runners.live(RUNNER_STALE_MS);
    if (rows.length) {
      for (const row of rows) await store.runners.put({ ...row, version: MESSAGE_CHECK_FLOOR });
      return;
    }
    assert.ok(i < 600, "a runner says it is there");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** One raw write to the server's store under `data`. */
async function write(data, sql, ...params) {
  const db = await raw(join(data, "store.sqlite"), { timeout: 30_000 });
  try {
    await db.run(sql, ...params);
  } finally {
    await db.close();
  }
}

test("AGENTRUN_MESSAGE_CHECK is an operator's switch: unset or 0 off, 1 on only with a launch hook, anything else refused", () => {
  const hook = { url: "https://host.example/hook", secret: mintSecret() };
  assert.equal(messageCheckFrom(undefined, hook), false);
  assert.equal(messageCheckFrom("", hook), false);
  assert.equal(messageCheckFrom("0", hook), false);
  assert.equal(messageCheckFrom("1", hook), true);
  assert.throws(() => messageCheckFrom("1", undefined), /no launch hook/);
  assert.throws(() => messageCheckFrom("yes", hook), /is 1 or unset/);
});

// The whole path: a Codex-harness run on the stand-in, its turns through the attach route.

const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

async function gateway(t) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, body: JSON.parse(body || "{}") });
    const events = [{ type: "response.output_text.delta", delta: "Codex answered." }, { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** A launch hook whose host answers each message check with `host(sent)`, as checkedServe's does. */
async function checkingHost(t, host, bound) {
  const secret = mintSecret();
  const hook = await hookServer(t, async (res, sent) => {
    const said = sent.kind === "message_check" ? await host(sent) : { status: 200, body: {} };
    if (said) answer(res, said.status, said.body);
  });
  return { hook, secret, launchHook: { url: hook.url, secret, ...(bound ? { bound: () => AbortSignal.timeout(bound) } : {}) } };
}

/** A server whose launch hook's host answers each message check with `host(sent)` ({ status, body }, or none to never
 *  answer; or a promise of either), checked (`check`) or not, a Codex agent `coder` on the stand-in. `bound`: how long an ask may wait. */
async function checkedServe(t, { host = () => ({ status: 200, body: { verdict: "allow" } }), check = true, bound, more = {} } = {}) {
  const gw = await gateway(t);
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const sealKey = randomBytes(32);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: sealKey.toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" }, attachGraceMs: 2_000 }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const { hook, secret, launchHook } = await checkingHost(t, host, bound);
  const server = await serve(t, { faux: undefined, launchHook, ...(check ? { messageCheck: true } : {}), ...more });
  await runnersAtFloor(server.store);
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { ...server, gw, hook, secret, sealKey };
}

/** A client on the attach route of run `runId`: what it was sent, and a request answered with its reply. */
async function attach(t, url, token, runId, headers = {}) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/codex`, { headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 60_000 });
  t.after(() => ws.terminate());
  const got = [];
  const waiting = new Map();
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    got.push(message);
    if (message.id !== undefined && message.method === undefined) waiting.get(message.id)?.(message);
  });
  await once(ws, "open");
  let next = 0;
  return {
    got,
    close: async () => (ws.close(), await once(ws, "close")),
    ask: (method, params = {}) => new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    }),
  };
}

/** A run of `coder` started with no input (`start` beside it), its TUI attached once its session handed its front over,
 *  its thread open. */
async function attachedRun(t, { api, url, token, store }, start = {}) {
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" }, ...start });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  let tui;
  for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
    try {
      tui = await attach(t, url, token, id);
      break;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  return { id, tui };
}

const turn = (tui, n, words) => tui.ask("turn/start", { threadId: "any", clientUserMessageId: `tui-${n}`, input: [{ type: "text", text: words }] });
const completed = (tui) => tui.got.filter((m) => m.method === "turn/completed").length;

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a TUI turn the host refuses is never written and its client gets the error envelope; one it allows runs; each ask is signed, with the run, the person and the text`, { timeout: 240_000 }, async (t) => {
    const refuse = new Set(["say something unkind"]);
    const server = await checkedServe(t, { more, host: (sent) => (refuse.has(sent.text) ? { status: 200, body: { verdict: "refuse", message: "Not here.", category: "abuse" } } : { status: 200, body: { verdict: "allow" } }) });
    assert.equal((await server.api("GET", "/capabilities")).body.features.message_check, true, "capabilities say the check is on");
    const { id, tui } = await attachedRun(t, server);
    const refused = await turn(tui, 1, "say something unkind");
    assert.equal(refused.error?.data?.error?.code, "message_refused", JSON.stringify(refused));
    assert.match(refused.error.data.error.message, /Not here\./);
    assert.equal(refused.error.data.error.details?.category, "abuse");
    assert.equal(server.gw.seen.length, 0, "no turn ran");
    const allowed = await turn(tui, 2, "say something kind");
    assert.equal(typeof allowed.result?.turn?.id, "string", JSON.stringify(allowed));
    await until(() => completed(tui) >= 1, "the allowed turn ends", 60_000);
    assert.equal(server.gw.seen.length, 1, "the allowed turn alone reached the model");
    const asked = checks(server.hook);
    assert.deepEqual(asked.map(({ sent }) => [sent.source, sent.run_id, sent.agent_id, sent.text]), [["attach", id, "coder", "say something unkind"], ["attach", id, "coder", "say something kind"]]);
    for (const one of asked) {
      assert.equal(verify(server.secret, one.headers, one.body, Date.now()), undefined, "signed with the launch hook's secret");
      assert.match(one.sent.caller ?? "", /^token:/, "the person the server named at the attach");
      assert.match(one.sent.event_id, /^msg_/);
    }
    const written = JSON.stringify(await server.store.commands(id, 0));
    assert.ok(!written.includes("say something unkind") && written.includes("say something kind"), "the refused turn was never written; the allowed one was");
  });
}

test("a TUI turn whose check fails is not written: the host answering 404 or 500, a body that is no verdict, or no answer in time; 503 unavailable (message_check_unanswered) in its envelope", { timeout: 240_000 }, async (t) => {
  const answers = [{ status: 404, body: { error: "unknown_kind" } }, { status: 500, body: { error: "down" } }, { status: 200, body: { ok: true } }, undefined];
  let n = 0;
  const server = await checkedServe(t, { bound: 1_000, host: () => answers[n++] });
  const { tui } = await attachedRun(t, server);
  for (const [i, why] of ["a 404", "a 500", "no verdict", "no answer"].entries()) {
    const refused = await turn(tui, i + 1, `turn ${i}`);
    assert.equal(refused.error?.data?.error?.code, "unavailable", `${why}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error.data.error.details?.reason, "message_check_unanswered", why);
    assert.equal(refused.error.data.error.retryable, true, why);
  }
  assert.equal(server.gw.seen.length, 0, "no turn ran");
});

// The same for a Claude client: a claude-agent run, its turns through the attach route.

const CLAUDE_MODEL = "claude-sonnet-5-5";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A checked server (its host as checkedServe's) and a claude-agent run on it started with no input, a client attached
 *  once its session handed its front over. */
async function claudeRun(t, { host, bound, more = {} }) {
  const fake = await fakeAnthropic({ reply: () => ({ text: "Claude answered." }) });
  t.after(() => fake.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${CLAUDE_MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const { hook, secret, launchHook } = await checkingHost(t, host, bound);
  const server = await serve(t, { faux: undefined, launchHook, messageCheck: true, ...more });
  await runnersAtFloor(server.store);
  assert.equal((await server.api("POST", "/agents", agent("claude", { harness: "claude-agent", model: `anthropic/${CLAUDE_MODEL}` }))).status, 201);
  const run = await server.api("POST", "/agents/claude/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "claude"), "the session's front handed over", 120_000);
  const got = [];
  let ws;
  await until(async () => {
    ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/${id}/attach/claude`, { headers: { authorization: `Bearer ${server.token}` }, handshakeTimeout: 60_000 });
    const dialed = ws;
    t.after(() => dialed.terminate());
    dialed.on("message", (data) => got.push(JSON.parse(String(data))));
    return new Promise((resolve) => (dialed.once("open", () => resolve(true)), dialed.once("error", () => resolve(false))));
  }, "the route takes the client", 60_000);
  await until(() => got.some((frame) => Array.isArray(frame.history)), "its history first");
  /** A prompt sent as Claude Code sends one, and what it is answered under its ack. */
  const say = async (ack, words) => {
    ws.send(JSON.stringify({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: words }] } }, ack }));
    await until(() => got.some((frame) => frame.ack === ack), `an answer to ${ack}`, 60_000);
    return got.find((frame) => frame.ack === ack);
  };
  return { server, fake, hook, secret, id, got, say, ended: () => got.filter((frame) => frame.message?.type === "result").length };
}

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a Claude client's turn the host refuses is never written, starts no turn and is answered in the host's words; one it allows runs`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const host = (sent) => ({ status: 200, body: sent.text === "say something unkind" ? { verdict: "refuse", message: "Not here.", category: "abuse" } : { verdict: "allow" } });
    const { server, fake, hook, secret, id, got, say, ended } = await claudeRun(t, { more, host });
    const refused = await say("a1", "say something unkind");
    assert.match(refused.error?.message ?? "", /Not here\./, JSON.stringify(refused));
    assert.equal(refused.error.data?.error?.code, "message_refused", JSON.stringify(refused));
    // The allowed turn after it is the run's first: nothing of the refused one is left to run before it, or beside it.
    const allowed = await say("a2", "say something kind");
    assert.equal(allowed.error, undefined, JSON.stringify(allowed));
    await until(() => ended() >= 1, "the allowed turn ends", 120_000);
    assert.equal(ended(), 1, "one turn ran");
    const asked = checks(hook);
    assert.deepEqual(asked.map(({ sent }) => [sent.source, sent.run_id, sent.agent_id, sent.text]), [["attach", id, "claude", "say something unkind"], ["attach", id, "claude", "say something kind"]]);
    for (const one of asked) {
      assert.equal(verify(secret, one.headers, one.body, Date.now()), undefined, "signed with the launch hook's secret");
      assert.match(one.sent.caller ?? "", /^token:/, "the person the server named at the attach");
    }
    const requests = JSON.stringify(fake.messages());
    assert.ok(!requests.includes("say something unkind") && requests.includes("say something kind"), "the allowed turn alone reached the model");
    const written = JSON.stringify(await server.store.commands(id, 0));
    assert.ok(!written.includes("say something unkind") && written.includes("say something kind"), "the refused turn was never written; the allowed one was");
    assert.ok(!JSON.stringify(got).includes("say something unkind"), "nor shown as the run's");
  });
}

test("a Claude client's turn whose check fails is not written and starts no turn: the host answering 404 or 500, a body that is no verdict, or no answer in time", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const answers = [{ status: 404, body: { error: "unknown_kind" } }, { status: 500, body: { error: "down" } }, { status: 200, body: { ok: true } }, undefined];
  let n = 0;
  const { server, fake, hook, id, say, ended } = await claudeRun(t, { bound: 1_000, host: () => answers[n++] });
  for (const [i, why] of ["a 404", "a 500", "no verdict", "no answer"].entries()) {
    const refused = await say(`a${i}`, `turn ${i}`);
    assert.match(refused.error?.message ?? "", /was not sent/, `${why}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error.data?.error?.code, "unavailable", why);
    assert.equal(refused.error.data.error.details?.reason, "message_check_unanswered", why);
  }
  assert.equal(checks(hook).length, 4, "each was asked once");
  assert.equal(fake.messages().length, 0, "nothing reached the model");
  assert.equal(ended(), 0, "no turn ran");
  assert.ok(!/turn \d/.test(JSON.stringify(await server.store.commands(id, 0))), "none was written");
});

test("with no switch the launch hook's host is never asked: a TUI turn and a console key's message are written as before, and capabilities say false", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t, { check: false, more: { accounts: true, openSetup: true }, host: () => ({ status: 200, body: { verdict: "refuse" } }) });
  assert.equal((await server.api("GET", "/capabilities")).body.features.message_check, false);
  const { id, tui } = await attachedRun(t, server);
  assert.equal(typeof (await turn(tui, 1, "hello"))?.result?.turn?.id, "string");
  await until(() => completed(tui) >= 1, "the turn ends", 60_000);
  const key = await consoleKey(server);
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: "from a key" } });
  assert.equal(sent.status, 202, sent.text);
  assert.deepEqual(checks(server.hook), [], "nothing asked");
});

/** A console key (a member's, made from the console's session): not this server's token. */
async function consoleKey(server) {
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, ...json }, body: { password: "not-a-secret" } });
  const key = await client(server.baseUrl, null)("POST", "/settings/api-keys", { name: "member" }, { origin, cookie: cookieOf(setup) });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  return key.body.api_key;
}

test("POST /runs/{id}/messages: a server token's message is never asked, with or without AgentRun-Caller; a console key's is, refused in the host's words (403 message_refused) and never written, or written once allowed", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: (sent) => (sent.text.includes("refuse me") ? { status: 200, body: { verdict: "refuse", message: "Not this one." } } : { status: 200, body: { verdict: "allow" } }) });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const post = (bearer, content, headers = {}) => call(server.port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${bearer}`, ...json, ...headers }, body: { content } });
  // The server's token, naming no person and naming one: never asked, whatever it says.
  assert.equal((await post(server.token, "refuse me, token")).status, 202);
  assert.equal((await post(server.token, "refuse me, token for a person", { "AgentRun-Caller": "someone" })).status, 202);
  assert.deepEqual(checks(server.hook), [], "a server token's messages are not asked");
  // A console key's: asked, as its text would be written.
  const key = await consoleKey(server);
  const refused = await post(key, "refuse me, key");
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.json.error.code, "message_refused");
  assert.match(refused.json.error.message, /Not this one\./);
  const allowed = await post(key, "a kind word, key");
  assert.equal(allowed.status, 202, allowed.text);
  assert.deepEqual(checks(server.hook).map(({ sent }) => [sent.source, sent.run_id, sent.text, /^key:/.test(sent.caller)]), [["api", id, "refuse me, key", true], ["api", id, "a kind word, key", true]]);
  // What was written: the run's message commands.
  const said = JSON.stringify(await server.store.commands(id, 0));
  assert.ok(!said.includes("refuse me, key"), "the refused message was never written");
  assert.ok(said.includes("a kind word, key") && said.includes("refuse me, token"), "the others were");
});

for (const [what, check, host] of [["on", true], ["on, its host out of reach", true, () => ({ status: 500, body: {} })], ["off", false]]) {
  test(`files on a message with the check ${what}: ${check ? "taken from a server token alone, refused (501) to a console key and a console session, and no way in for the run's own model key, before anything is asked or written" : "taken from each of them"}`, { timeout: 60_000 }, async (t) => {
    const hook = await hookServer(t, (res) => { const said = host?.() ?? { status: 200, body: { verdict: "allow" } }; answer(res, said.status, said.body); });
    withEnv(t, { AGENT_MODEL_BASE_URL: (await gateway(t)).origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENT_MODEL_API_KEY"]);
    const server = await serve(t, { runner: false, faux: undefined, accounts: true, openSetup: true, messageFiles: true, launchHook: { url: hook.url, secret: mintSecret() }, ...(check ? { messageCheck: true } : {}) });
    const { api, store, baseUrl, port } = server;
    assert.equal((await api("POST", "/agents", agent("files"))).status, 201);
    const ownKey = "not-a-secret-the-run-holds-4f1d2c";
    const started = await api("POST", "/agents/files/runs", { input: { content: "Hello." }, model_key: ownKey });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = started.body.run_id;
    const up = await fetch(`${baseUrl}/files?path=a.txt`, { method: "POST", body: "a", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" } });
    const file_ids = [(await up.json()).file.file_id];
    const origin = `http://127.0.0.1:${port}`;
    const cookie = cookieOf(await call(port, { method: "POST", path: "/v2/setup", headers: { origin, ...json }, body: { password: "not-a-secret" } }));
    const made = await client(baseUrl, null)("POST", "/settings/api-keys", { name: "member" }, { origin, cookie });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const callers = { token: { authorization: `Bearer ${server.token}` }, key: { authorization: `Bearer ${made.body.api_key}` }, session: { origin, cookie } };
    const none = await store.commands(id, 0);
    const own = await call(port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${ownKey}`, ...json }, body: { content: "From the run.", file_ids } });
    assert.equal(own.status, 401, own.text);
    assert.deepEqual(await store.commands(id, 0), none, "the run's own key: nothing written");
    for (const [who, headers] of Object.entries(callers)) {
      const taken = !check || who === "token";
      const caps = await call(port, { path: "/v2/capabilities", headers });
      assert.deepEqual([caps.json.features.messages.files, caps.json.features.message_check], [true, Boolean(check)], `${who}: the same answer to every caller`);
      const before = await store.commands(id, 0);
      const asked = checks(hook).length;
      const sent = await call(port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { ...headers, ...json }, body: { content: `From ${who}.`, file_ids } });
      assert.equal(sent.status, taken ? 202 : 501, sent.text);
      const after = await store.commands(id, 0);
      if (taken) assert.deepEqual(after.at(-1).body.file_ids, file_ids, who);
      else {
        assert.deepEqual([sent.json.error.code, sent.json.error.capability], ["unsupported_here", "messages.files"], who);
        assert.deepEqual(after, before, `${who}: nothing written`);
      }
      assert.equal(checks(hook).length, asked, `${who}: the host is not asked`);
    }
  });
}

// The attach route's member gate, on a server with a launch hook and no runner: a loopback session handed over in the
// run's runner's place.

const team = "org:team.one";

/** An API-only server with a launch hook whose host answers each check (the attach's probe among them) with
 *  `host(sent)`, checked (`check`) or not, and run `run-a` of a Codex agent with its session handed over. */
async function gateServer(t, { check, host = () => ({ status: 200, body: { verdict: "allow" } }), panes = false }) {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64"), ...(panes ? { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" } : {}) }, [...(panes ? [] : ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]), "AGENTRUN_SERVE_HARNESSES"]);
  const scoped = randomBytes(32).toString("base64url");
  const hook = await hookServer(t, (res, sent) => {
    const said = host(sent);
    if (said) answer(res, said.status, said.body);
  });
  const server = await serve(t, { runner: false, apiOnly: true, workspaceTokens: ["scoped"], tokens: [{ id: "scoped", token: scoped }], launchHook: { url: hook.url, secret: mintSecret(), bound: () => AbortSignal.timeout(1_000) }, ...(check ? { messageCheck: true } : {}) });
  const { store, url } = server;
  await store.agents.create({ id: "coder", name: "Coder", workspace: team }, { id: "codex-rev", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(session, "listening");
  t.after(() => session.close());
  const told = [];
  session.on("connection", (peer, req) => (told.push(req.headers["agentrun-caller"]), peer.on("message", (bytes) => peer.send(bytes))));
  // run-a: a Codex-harness run, its own session; run-p, where panes are on: a pane session of Codex.
  for (const [id, more] of [["run-a", {}], ...(panes ? [["run-p", { pane: "codex" }]] : [])]) {
    await store.runs.create({ id, agentId: "coder", revisionId: "codex-rev", workspace: team }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, ...more }) });
    const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
    assert.equal(await putAgentAttach(store, key, claim, { cli: "codex", port: session.address().port, token: randomBytes(32).toString("base64url") }), true);
  }
  const refusals = [];
  /** The route's answer to `headers`' attach of `runId`: 101 and an echo, or its refusal's status (its body in refusals). */
  const attachAs = (headers, runId = "run-a") => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/codex`, { headers: { authorization: `Bearer ${scoped}`, "AgentRun-Workspace": team, ...headers }, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send("hello");
      ws.once("message", () => (ws.close(), resolve(101)));
    });
    ws.once("unexpected-response", (_req, res) => text(res).then((body) => (refusals.push(body), resolve(res.statusCode)), reject));
  });
  /** A live runner `name` whose row says `version`. */
  const runnerAt = (version, name = "older") => store.runners.put({ runner: name, incarnation: `${name}-1`, refused: null, version });
  const capabilities = async () => (await call(server.port, { method: "GET", path: "/v2/capabilities", headers: { authorization: `Bearer ${scoped}`, "AgentRun-Workspace": team } })).json;
  return { hook, attachAs, told, refusals, runnerAt, capabilities };
}

const member = { "AgentRun-Caller": "person-1" };

test("a member's attach on a server with a launch hook: refused (403) with the check off; an owner's, staff's or the backend's own keeps the route's rule", async (t) => {
  const { attachAs, hook } = await gateServer(t, { check: false });
  assert.equal(await attachAs(member), 403, "no role named: a member");
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "member" }), 403);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "admin" }), 403, "a role it does not know: a member");
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "owner" }), 101);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "staff" }), 101);
  assert.equal(await attachAs({}), 101, "the backend's own token, naming no person");
  assert.deepEqual(checks(hook), [], "no probe with the check off");
});

test("a member's attach with the check on: refused (503) while its host does not answer a probe, taken once it does, the probe's answer kept for the next; the person is told to the session", async (t) => {
  let up = false;
  const { attachAs, hook, told } = await gateServer(t, { check: true, host: (sent) => (up ? { status: 200, body: { verdict: "allow" } } : sent.probe ? { status: 503, body: {} } : undefined) });
  assert.equal(await attachAs(member), 503, "the host answers no probe");
  assert.equal(checks(hook).length, 1);
  up = true;
  assert.equal(await attachAs(member), 101);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "member" }), 101);
  const probes = checks(hook).map(({ sent }) => sent.probe);
  assert.deepEqual(probes, [true, true], `one probe answered, then kept for ${MESSAGE_CHECK_PROBE_CACHE_MS / 1000} s`);
  assert.deepEqual(told.filter(Boolean), ["token:scoped/person-1", "token:scoped/person-1"], "the session is told the person the server named");
});

test("a server without a launch hook attaches a person a server token names as it always did, role or none", async (t) => {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64") }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const admin = randomBytes(32).toString("base64url");
  const server = await serve(t, { runner: false, tokens: [{ id: "admin", token: admin }] });
  await server.store.agents.create({ id: "coder", name: "Coder" }, { id: "codex-rev", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await server.store.runs.create({ id: "run-a", agentId: "coder", revisionId: "codex-rev" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" } }) });
  const claim = await server.store.claim("run-a", "runner", { leaseMs: 60_000 });
  const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(session, "listening");
  t.after(() => session.close());
  session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
  assert.equal(await putAgentAttach(server.store, key, claim, { cli: "codex", port: session.address().port, token: randomBytes(32).toString("base64url") }), true);
  const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/run-a/attach/codex`, { headers: { authorization: `Bearer ${admin}`, ...member } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send("hello");
  assert.equal(String((await once(ws, "message"))[0]), "hello");
});

test("the text a check sends is cut of what the run holds before it leaves the runner or the server: a key the run was started with never reaches the host, from a TUI turn or a console key's message", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true } });
  const held = `sk-held-${randomBytes(30).toString("base64url")}`;
  const { id, tui } = await attachedRun(t, server, { model_key: held });
  const first = await turn(tui, 1, `the token is ${held} now`);
  assert.equal(typeof first?.result?.turn?.id, "string", JSON.stringify(first));
  await until(() => completed(tui) >= 1, "the turn ends", 60_000);
  const key = await consoleKey(server);
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: `again ${held}` } });
  assert.equal(sent.status, 202, sent.text);
  const asked = checks(server.hook);
  assert.deepEqual(asked.map(({ sent: one }) => one.source), ["attach", "api"]);
  for (const one of asked) {
    assert.ok(!one.body.toString("utf8").includes(held), `${one.sent.source}: the host never gets the run's key`);
    assert.match(one.sent.text, /^(the token is .+ now|again .+)$/, "the rest of the text is sent");
  }
});

test("a member's probe is kept for that member alone, and forgotten once any of their messages is refused: their next attach is probed again, and a host that struck them refuses it", { timeout: 240_000 }, async (t) => {
  const struck = new Set();
  const server = await checkedServe(t, { host: (sent) => {
    if (sent.probe) return { status: 200, body: struck.has(sent.caller) ? { verdict: "refuse", message: "Not you." } : { verdict: "allow" } };
    if (sent.text.includes("unkind")) return (struck.add(sent.caller), { status: 200, body: { verdict: "refuse", message: "Not here." } });
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const as = (name) => ({ "AgentRun-Caller": name, "AgentRun-Caller-Role": "member" });
  const probes = (name) => checks(server.hook).filter(({ sent }) => sent.probe && sent.caller.endsWith(`/${name}`)).length;
  const tuiA = await attach(t, server.url, server.token, id, as("person-a"));
  assert.ok((await tuiA.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await tuiA.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  const other = await attach(t, server.url, server.token, id, as("person-b"));
  await other.close();
  assert.deepEqual([probes("person-a"), probes("person-b")], [1, 1], "each member probed once");
  // person-b's probe is kept: a second attach asks nothing.
  await (await attach(t, server.url, server.token, id, as("person-b"))).close();
  assert.equal(probes("person-b"), 1, "kept for person-b");
  // person-a's turn is refused: the host strikes them, and their kept probe is forgotten.
  const refused = await turn(tuiA, 1, "say something unkind");
  assert.equal(refused.error?.data?.error?.code, "message_refused", JSON.stringify(refused));
  await tuiA.close();
  const again = await attach(t, server.url, server.token, id, as("person-a")).then(() => 101, (error) => Number(/(\d{3})/.exec(String(error?.message))?.[1]));
  assert.equal(again, 403, "the struck member's next attach is probed again and refused");
  assert.equal(probes("person-a"), 2);
  // person-b's kept probe is untouched by person-a's refusal.
  await (await attach(t, server.url, server.token, id, as("person-b"))).close();
  assert.equal(probes("person-b"), 1, "another member's probe is kept");
});

test("a runner apart's check goes through the server's relay: its verdict is taken only when the server sealed it for that ask; one sealed under another key, or written into the store by anything but the relay, is unjudged", { timeout: 60_000 }, async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { startLearningRelay, writeLearningJudge, LEARNING_ASK_PREFIX } = await import("../dist/learning-judge.js");
  const { messageCheckOf } = await import("../dist/message-check.js");
  const dir = await scratch(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const apart = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => { await apart.close().catch(() => {}); await server.close().catch(() => {}); });
  const hook = await hookServer(t, (res, sent) => answer(res, 200, sent.text === "bad" ? { verdict: "refuse", message: "No." } : { verdict: "allow" }));
  await writeLearningJudge(server.settings, { judged: false, relay: true, message_check: true });
  const sealKey = randomBytes(32);
  const check = messageCheckOf(apart.settings, sealKey, undefined, { pollMs: 20 });
  const question = (text) => async () => ({ agent_id: "a", run_id: "r", workspace: null, caller: "token:t/p", labels: {}, source: "attach", text });
  // No relay: something that can write the store answers the ask itself, allowing it.
  let forging = true;
  const forger = (async () => {
    while (forging) {
      for (const { key, value } of await server.settings.all({ prefix: LEARNING_ASK_PREFIX })) {
        if (value?.state === "asked") await server.settings.replaceIf(key, value, { ...value, state: "answered", verdict: { keep: true }, answeredAt: Date.now() });
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  const forged = await check(question("good"));
  forging = false;
  await forger;
  assert.match(forged?.unjudged ?? "", /no seal/, `a forged allow is not taken: ${JSON.stringify(forged)}`);
  // A relay sealing with another key than the runner's.
  const elsewhere = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, sealKey: randomBytes(32), pollMs: 20 });
  const foreign = await check(question("good"));
  await elsewhere.close();
  assert.match(foreign?.unjudged ?? "", /not sealed by this server/, JSON.stringify(foreign));
  // The server's relay, under the same seal key: its verdicts are taken.
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, sealKey, pollMs: 20 });
  t.after(() => relay.close());
  assert.deepEqual(await check(question("good")), { keep: true });
  assert.deepEqual(await check(question("bad")), { refused: true, message: "No." });
  assert.equal(checks(hook).length, 3, "the forged ask never reached the host; the two relays' asks did");
});

test("with the check on, no attach while a runner of a build before MESSAGE_CHECK_FLOOR is live, which would write each turn unchecked: 503 for anyone, and capabilities say false; one at the floor attaches", async (t) => {
  const { attachAs, runnerAt, capabilities } = await gateServer(t, { check: true });
  await runnerAt("0.1.0-beta.1000");
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "owner" }), 503, "an owner's");
  assert.equal(await attachAs({}), 503, "the backend's own");
  assert.equal(await attachAs(member), 503, "a member's");
  assert.equal((await capabilities()).features.message_check, false, "not checked while that runner is there");
  await runnerAt(MESSAGE_CHECK_FLOOR);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "owner" }), 101);
  assert.equal(await attachAs({}), 101);
  assert.equal(await attachAs(member), 101);
  assert.equal((await capabilities()).features.message_check, true);
});

test("with the check off, a runner of an earlier build keeps every attach that is not a member's", async (t) => {
  const { attachAs, runnerAt } = await gateServer(t, { check: false });
  await runnerAt("0.1.0-beta.1000");
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "owner" }), 101);
  assert.equal(await attachAs({}), 101);
});

test("a member's kept probe is theirs in that workspace alone: the same person in another workspace is probed again, and refused there as the host says", async (t) => {
  const hook = await hookServer(t, (res, sent) => answer(res, 200, sent.workspace === "org:b" ? { verdict: "refuse", message: "Not here." } : { verdict: "allow" }));
  const gate = serverMessageCheck({ url: hook.url, secret: mintSecret() }, true);
  assert.equal(await gate.probe("token:t/p", "org:a"), "allowed");
  assert.equal(await gate.probe("token:t/p", "org:a"), "allowed", "kept in org:a");
  assert.equal(await gate.probe("token:t/p", "org:b"), "refused", "org:a's probe admits nothing in org:b");
  assert.deepEqual(checks(hook).map(({ sent }) => sent.workspace), ["org:a", "org:b"]);
});

test("a probe the host allows after a refusal of that person's message admits no one and is not kept: their next attach is probed again", async (t) => {
  let release;
  const late = new Promise((resolve) => (release = resolve));
  const hook = await hookServer(t, async (res, sent) => {
    if (!sent.probe) return answer(res, 200, { verdict: "refuse", message: "Not here." });
    await late;
    answer(res, 200, { verdict: "allow" });
  });
  const gate = serverMessageCheck({ url: hook.url, secret: mintSecret() }, true);
  const probing = gate.probe("token:t/p", "org:a");
  await until(() => checks(hook).length === 1, "the probe was asked");
  const refused = await gate.check(async () => ({ agent_id: "a", run_id: "r", workspace: "org:a", caller: "token:t/p", labels: {}, source: "api", text: "unkind" }));
  assert.equal(refused?.refused, true);
  release();
  assert.equal(await probing, "unanswered", "an allow asked before the refusal and answered after it admits no one");
  assert.equal(await gate.probe("token:t/p", "org:a"), "allowed");
  assert.equal(checks(hook).filter(({ sent }) => sent.probe).length, 2, "the stale allow was not kept: probed again");
});

test("with the check on, a member never attaches to a pane session, whose turns no check reads: 403 pane_unchecked; an owner's attach to it, and a member's to a run's own session, keep their rule", async (t) => {
  const { attachAs, refusals } = await gateServer(t, { check: true, panes: true });
  assert.equal(await attachAs(member, "run-p"), 403);
  assert.equal(JSON.parse(refusals.at(-1)).error.code, PANE_UNCHECKED);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "member" }, "run-p"), 403);
  assert.equal(await attachAs({ ...member, "AgentRun-Caller-Role": "owner" }, "run-p"), 101, "an owner's");
  assert.equal(await attachAs(member, "run-a"), 101, "a member's to the run's own session, checked");
});

test("what is written is the text the host checked: values the run held at the check stay cut though its end erases them before the write, from a console key's message (its said too) or a client's turn", { timeout: 240_000 }, async (t) => {
  const KEY = `not-a-secret-${"checked-cut"}-${randomBytes(12).toString("hex")}`;
  let runId;
  const erased = [];
  // The host answers each message's check only after the run's values are gone, as an end erases them meanwhile.
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = NULL WHERE run_id = ?", runId);
    erased.push(runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const { hook } = server;
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  const hold = () => write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HELD_TOOL_KEY: KEY } }), runId);
  await hold();
  const key = await consoleKey(server);
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: `the key is ${KEY}`, said: `my own words: ${KEY}` } });
  assert.equal(sent.status, 202, sent.text);
  // A client's turn, as the runner writes it (attachMessage), the run holding the key again.
  await hold();
  await attachMessage(server.store, server.sealKey, runId, `the key is ${KEY} again`, "tui-1", async () => {}, undefined, server.data);
  assert.equal(erased.length, 2, "each check was answered after the run's values were erased");
  for (const { sent: one, body } of checks(hook)) assert.ok(!body.toString("utf8").includes(KEY), `${one.source}: the host never got the key`);
  const written = JSON.stringify(await server.store.commands(runId, 0));
  assert.ok(written.includes("the key is") && written.includes("again") && written.includes("my own words"), "both were written, the message with its said");
  assert.ok(!written.includes(KEY), "neither was written with the key the host never saw");
});

test("a turn's person is the one the server named for that run, by its proof: a run's own process that names another, or hands on a proof made for another run, is refused and nothing is asked or written", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t);
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const turnAs = (said, n) => attachMessage(server.store, server.sealKey, id, `turn ${n}`, `tui-${n}`, async () => {}, said, server.data);
  const person = "token:scoped/person-1";
  await assert.rejects(turnAs({ caller: "token:scoped/someone-else", proof: callerProof(server.sealKey, id, person) }, 1), /did not name/, "another person under this person's proof");
  await assert.rejects(turnAs({ caller: person, proof: callerProof(server.sealKey, "run_elsewhere", person) }, 2), /did not name/, "a proof made for another run");
  await assert.rejects(turnAs({ caller: person, proof: "0".repeat(64) }, 3), /did not name/, "no proof the server made");
  assert.deepEqual(checks(server.hook), [], "nothing was asked");
  await turnAs({ caller: person, proof: callerProof(server.sealKey, id, person) }, 4);
  assert.deepEqual(checks(server.hook).map(({ sent }) => sent.caller), [person], "the proven person's turn is checked as theirs");
  const written = JSON.stringify(await server.store.commands(id, 0));
  assert.ok(written.includes("turn 4") && !/turn [123]"/.test(written), "only the proven turn was written");
});

// The seal, the store row, the caller and the cut, tightened: each row below fails without what it names.

test("a sealed verdict opens only for the ask it was sealed for, as it was made: another id, run, person, workspace, source, text or label, a field of the verdict changed, or a seal under the raw seal key or another key, is unjudged", () => {
  const key = randomBytes(32);
  const ask = { kind: "message_check", event_id: "msg_a", agent_id: "a", run_id: "r1", workspace: "org:a", caller: "token:t/p", labels: { team: "x" }, source: "attach", text: "say something kind" };
  const allowed = sealVerdict({ keep: true }, ask, key);
  assert.deepEqual(openVerdict(allowed, ask, key), { keep: true }, "its own ask opens it");
  for (const [what, other] of [["another ask's id", { event_id: "msg_b" }], ["another run", { run_id: "r2" }], ["another person", { caller: "token:t/q" }], ["another workspace", { workspace: "org:b" }], ["no workspace", { workspace: null }], ["another source", { source: "api" }], ["another text", { text: "say something unkind" }], ["other labels", { labels: { team: "y" } }], ["a probe", { probe: true }]]) {
    assert.ok("unjudged" in openVerdict(allowed, { ...ask, ...other }, key), `${what}: unjudged`);
  }
  const refused = sealVerdict({ refused: true, message: "No.", category: "abuse" }, ask, key);
  assert.ok("unjudged" in openVerdict({ keep: true, seal: refused.seal }, ask, key), "a refusal's seal on an allow");
  assert.ok("unjudged" in openVerdict({ ...refused, category: "other" }, ask, key), "a field changed");
  const raw = createHmac("sha256", key).update(`msg_a\n${JSON.stringify({ keep: true })}`).digest("base64");
  assert.ok("unjudged" in openVerdict({ keep: true, seal: raw }, ask, key), "sealed under the seal key itself");
  assert.ok("unjudged" in openVerdict(allowed, ask, randomBytes(32)), "another key");
  assert.ok("unjudged" in openVerdict({ keep: true, seal: "" }, ask, key), "an empty seal");
  assert.ok("unjudged" in sealVerdict({ keep: true }, ask, undefined), "no key to seal with");
});

/** A server's store and a runner apart on one data folder, the server's row saying it checks messages, and a host that
 *  refuses any text with "unkind" in it. */
async function apartStores(t) {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { writeLearningJudge } = await import("../dist/learning-judge.js");
  const dir = await scratch(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const apart = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => { await apart.close().catch(() => {}); await server.close().catch(() => {}); });
  const hook = await hookServer(t, (res, sent) => answer(res, 200, sent.text.includes("unkind") ? { verdict: "refuse", message: "No." } : { verdict: "allow" }));
  await writeLearningJudge(server.settings, { judged: false, relay: true, message_check: true });
  const question = (run, words) => async () => ({ agent_id: "a", run_id: run, workspace: null, caller: "token:t/p", labels: {}, source: "attach", text: words });
  return { server, apart, hook, question, sealKey: randomBytes(32) };
}

test("a store writer that rewrites a runner's ask before the relay answers it gets the host's verdict on what it wrote, sealed for that: the runner's own ask takes it as unjudged", { timeout: 60_000 }, async (t) => {
  const { startLearningRelay, LEARNING_ASK_PREFIX } = await import("../dist/learning-judge.js");
  const { messageCheckOf } = await import("../dist/message-check.js");
  const { server, apart, hook, question, sealKey } = await apartStores(t);
  const check = messageCheckOf(apart.settings, sealKey, undefined, { pollMs: 20 }, false);
  const pending = check(question("r1", "say something unkind"));
  let rewritten = false;
  await until(async () => {
    for (const { key, value } of await server.settings.all({ prefix: LEARNING_ASK_PREFIX })) {
      if (value?.state === "asked" && value.ask?.kind === "message_check") rewritten = await server.settings.replaceIf(key, value, { ...value, ask: { ...value.ask, text: "say something kind" } });
    }
    return rewritten;
  }, "the ask was rewritten in the store");
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, sealKey, pollMs: 20 });
  t.after(() => relay.close());
  const verdict = await pending;
  assert.deepEqual(checks(hook).map(({ sent }) => sent.text), ["say something kind"], "the host judged what the writer wrote");
  assert.match(verdict?.unjudged ?? "", /not sealed by this server for this ask/, `the runner's ask never takes it: ${JSON.stringify(verdict)}`);
});

test("a store writer that replays the relay's sealed allow from an earlier ask onto a later one, in the same run or another, is not taken", { timeout: 60_000 }, async (t) => {
  const { startLearningRelay, LEARNING_ASK_PREFIX } = await import("../dist/learning-judge.js");
  const { messageCheckOf } = await import("../dist/message-check.js");
  const { server, apart, hook, question, sealKey } = await apartStores(t);
  const check = messageCheckOf(apart.settings, sealKey, undefined, { pollMs: 20 }, false);
  let captured;
  const recording = { ...server.settings, all: (...a) => server.settings.all(...a), get: (...a) => server.settings.get(...a), removeIf: (...a) => server.settings.removeIf(...a),
    replaceIf: async (key, was, value) => { if (value?.state === "answered" && value.verdict?.seal) captured ??= value.verdict; return server.settings.replaceIf(key, was, value); } };
  const relay = startLearningRelay({ settings: recording, hook: { url: hook.url, secret: mintSecret() }, sealKey, pollMs: 20 });
  assert.deepEqual(await check(question("r1", "benign")), { keep: true });
  await relay.close();
  assert.ok(captured?.seal, "a sealed allow was captured");
  for (const run of ["r1", "r2"]) {
    let forging = true;
    const forger = (async () => {
      while (forging) {
        for (const { key, value } of await server.settings.all({ prefix: LEARNING_ASK_PREFIX })) {
          if (value?.state === "asked") await server.settings.replaceIf(key, value, { ...value, state: "answered", verdict: captured, answeredAt: Date.now() });
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    const replayed = await check(question(run, "benign"));
    forging = false;
    await forger;
    assert.ok("unjudged" in (replayed ?? {}), `${run}: a replayed allow is not taken: ${JSON.stringify(replayed)}`);
  }
});

test("a runner whose deployment checks messages takes a missing or off row in the store as unjudged, never as nothing to check; one whose deployment does not, checks nothing", { timeout: 60_000 }, async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { messageCheckOf } = await import("../dist/message-check.js");
  const { writeLearningJudge } = await import("../dist/learning-judge.js");
  const dir = await scratch(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const apart = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => { await apart.close().catch(() => {}); await server.close().catch(() => {}); });
  const question = async () => ({ agent_id: "a", run_id: "r", workspace: null, caller: null, labels: {}, source: "attach", text: "hello" });
  const key = randomBytes(32);
  assert.match((await messageCheckOf(apart.settings, key, undefined, {}, true)(question))?.unjudged ?? "", /missing/, "no row");
  await writeLearningJudge(server.settings, { judged: false, relay: true, message_check: false });
  assert.match((await messageCheckOf(apart.settings, key, undefined, {}, true)(question))?.unjudged ?? "", /missing/, "a row that says off");
  assert.equal(await messageCheckOf(apart.settings, key, undefined, {}, false)(question), undefined, "a deployment without the switch checks nothing");
  withEnv(t, { AGENTRUN_MESSAGE_CHECK: "1" });
  assert.ok("unjudged" in ((await messageCheckOf(apart.settings, key)(question)) ?? {}), "the switch read from the runner's environment");
});

test("the floor fails closed: a runner with no version, or a malformed, build-tagged, foreign canary, alpha or below-floor version, makes every attach 503 and message_check false until it says the floor", async (t) => {
  const { attachAs, runnerAt, capabilities } = await gateServer(t, { check: true });
  const owner = { ...member, "AgentRun-Caller-Role": "owner" };
  await runnerAt(MESSAGE_CHECK_FLOOR, "good-1");
  assert.equal(await attachAs(owner), 101);
  for (const [i, version] of [null, "", "garbage", "1095", "v0.1.0-beta.1095", "0.1.0-beta.1095+local", "0.1.0-canary.1.gabcdef0", "0.1.0-alpha.2000", "0.1.0-beta.1094"].entries()) {
    await runnerAt(version, `bad-${i}`);
    assert.equal(await attachAs(owner), 503, `beside a runner saying ${JSON.stringify(version)}`);
    assert.equal(await attachAs({}), 503, `the backend's, beside ${JSON.stringify(version)}`);
    assert.equal((await capabilities()).features.message_check, false, `capabilities beside ${JSON.stringify(version)}`);
    await runnerAt(MESSAGE_CHECK_FLOOR, `bad-${i}`);
  }
  await runnerAt("0.1.0-beta.2000", "newer");
  await runnerAt("1.0.0", "release");
  assert.equal(await attachAs(member), 101, "every runner at or past the floor");
  assert.equal((await capabilities()).features.message_check, true);
});

test("an attach names a person only as the HTTP routes take one and the session can be told it: a name in no such shape, or one sent on a console key, is refused 400 before any probe", { timeout: 240_000 }, async (t) => {
  const { attachAs, hook } = await gateServer(t, { check: true });
  assert.equal(await attachAs({ "AgentRun-Caller": "person one" }), 400, "a space");
  assert.equal(await attachAs({ "AgentRun-Caller": "person/one" }), 400, "a slash, which the session would read as another person");
  assert.equal(await attachAs({ "AgentRun-Caller": "p".repeat(129) }), 400, "past 128");
  assert.deepEqual(checks(hook), [], "no probe for any of them");
  assert.equal(await attachAs(member), 101, "a name in shape");
  assert.deepEqual(checks(hook).map(({ sent }) => sent.caller), ["token:scoped/person-1"], "probed as the session is told");
});

test("a console key names no person and claims no role: its attach with AgentRun-Caller is 400 and its POST too; with a role alone it keeps the route's rule, unprobed, and its turns and messages are checked as the key's", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true } });
  const key = await consoleKey(server);
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
  const status = (headers) => attach(t, server.url, key, id, headers).then(() => 101, (error) => Number(/(\d{3})/.exec(String(error?.message))?.[1]));
  assert.equal(await status({ "AgentRun-Caller": "victim", "AgentRun-Caller-Role": "member" }), 400, "a console key's AgentRun-Caller on the attach");
  const tui = await attach(t, server.url, key, id, { "AgentRun-Caller-Role": "member" });
  assert.ok((await tui.ask("initialize", { clientInfo: { name: "codex-tui" } })).result);
  assert.ok((await tui.ask("thread/resume", { threadId: "any" })).result?.thread?.id);
  assert.equal(checks(server.hook).filter(({ sent }) => sent.probe).length, 0, "never a member's attach: no probe");
  assert.equal(typeof (await turn(tui, 1, "hello from a key"))?.result?.turn?.id, "string");
  const post = (headers) => call(server.port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${key}`, ...json, ...headers }, body: { content: "post from a key" } });
  assert.equal((await post({ "AgentRun-Caller": "victim" })).status, 400, "a console key's AgentRun-Caller on the POST");
  assert.equal((await post({ "AgentRun-Caller-Role": "owner" })).status, 202);
  const asked = checks(server.hook).filter(({ sent }) => !sent.probe);
  assert.equal(asked.length, 2, JSON.stringify(asked.map(({ sent }) => sent)));
  for (const { sent } of asked) assert.match(sent.caller ?? "", /^key:/, `checked as the key: ${sent.caller}`);
});

test("the proof compare is constant time over equal-length buffers, never a string or buffer equality (structural)", () => {
  const src = readFileSync(new URL("../src/run-caller.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function provenCaller"), src.indexOf("\n}\n", src.indexOf("export function provenCaller")));
  assert.match(body, /timingSafeEqual\(Buffer\.from\(proof, "hex"\), Buffer\.from\(callerProof\(sealKey, runId, caller\), "hex"\)\)/);
  assert.match(body, /\/\^\[0-9a-f\]\{64\}\$\/\.test\(proof\)/, "the length is fixed before the compare");
  assert.doesNotMatch(body, /===\s*callerProof|callerProof\([^)]*\)\s*[!=]==|\bproof\s*[!=]==\s*[^"\s]|[!=]==\s*proof\b|\.equals\(|\.compare\(/);
  assert.match(src, /createHmac\("sha256", sealKey\)\.update\("agentrun attach caller\/1"\)/, "the proof key is its own, made from the seal key");
});

test("what is written is cut of the values the run held at the check and of those it holds at the write, both at once: a held value that overlaps one handed meanwhile leaves no part of either", { timeout: 240_000 }, async (t) => {
  const middle = randomBytes(12).toString("hex");
  const first = `sk-first-${randomBytes(12).toString("hex")}-${middle}`;
  const second = `${middle}-${randomBytes(12).toString("hex")}-second`;
  const tail = second.slice(middle.length + 1);
  let runId;
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HELD: second } }), runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  const hold = () => write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HELD: first } }), runId);
  const words = `x sk-first-${first.slice(9, -middle.length - 1)}-${middle}-${tail} x`;
  assert.ok(words.includes(first) && words.includes(second), "the two values overlap in the words");
  await hold();
  const key = await consoleKey(server);
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: words, said: words } });
  assert.equal(sent.status, 202, sent.text);
  await hold();
  await attachMessage(server.store, server.sealKey, runId, words, "tui-1", async () => {}, undefined, server.data);
  const written = JSON.stringify(await server.store.commands(runId, 0));
  assert.ok(written.includes("x [redacted] x"), `written cut whole: ${written.slice(0, 400)}`);
  assert.ok(!written.includes(middle) && !written.includes(tail) && !written.includes(first.slice(0, -middle.length - 1)), "no part of either value");
});

test("a message is written to the run as it is once the host answered: its agent archived while the host answered takes no message (409), and nothing is written", { timeout: 240_000 }, async (t) => {
  let archive = false;
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: async () => {
    if (archive) assert.equal((await server.api("POST", "/agents/coder/archive")).status, 200);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const key = await consoleKey(server);
  archive = true;
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${id}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: "written to an archived run" } });
  assert.equal(sent.status, 409, sent.text);
  assert.ok(!JSON.stringify(await server.store.commands(id, 0)).includes("written to an archived run"), "nothing written");
});

test("a steer whose run ended since it was read is answered as what happened: the reopen took it, a follow_up", async (t) => {
  const { storeOn, agentWithRevision } = await import("./store-helpers.mjs");
  const { message } = await import("../dist/runs-over-store.js");
  const { RUNNER_VERSION } = await import("../dist/runner/presence.js");
  const { store } = await storeOn(t);
  await store.runners.put({ runner: "r", incarnation: "r-1", refused: null, version: RUNNER_VERSION });
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Start." }, title: "First", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended", summary: "First answer." });
  // The moment as read while the run still worked.
  const sent = await message(store, { id: "run-1", agentId: "agent-1", kind: "agentic", working: true, steers: true }, "Go on.");
  assert.equal(sent.mode, "follow_up", JSON.stringify(sent));
  assert.notEqual((await store.runs.get("run-1")).state, "ended", "the run opened again");
});

test("kept probes past their time are swept at a probe, at most once in that time; a person whose probe is in flight is never swept, so a refusal still makes that probe stale", async (t) => {
  let clock = 1_000_000;
  let release;
  const held = new Set(["token:t/held"]);
  const hook = await hookServer(t, async (res, sent) => {
    if (!sent.probe) return answer(res, 200, { verdict: "refuse", message: "No." });
    if (held.has(sent.caller)) await new Promise((resolve) => (release = resolve));
    answer(res, 200, { verdict: "allow" });
  });
  const gate = serverMessageCheck({ url: hook.url, secret: mintSecret() }, true, () => clock);
  assert.equal(await gate.probe("token:t/a", "org:a"), "allowed");
  assert.equal(await gate.probe("token:t/b", "org:a"), "allowed");
  assert.equal(gate.kept(), 2);
  const flying = gate.probe("token:t/held", "org:a");
  await until(() => release !== undefined, "the held probe was asked");
  clock += MESSAGE_CHECK_PROBE_CACHE_MS;
  assert.equal(await gate.probe("token:t/c", "org:a"), "allowed");
  assert.equal(gate.kept(), 2, "the two expired swept; the one in flight and the new one held");
  assert.equal((await gate.check(async () => ({ agent_id: "a", run_id: "r", workspace: "org:a", caller: "token:t/held", labels: {}, source: "api", text: "x" })))?.refused, true);
  release();
  assert.equal(await flying, "unanswered", "the refusal still found the person in flight");
  assert.equal(gate.kept(), 1);
});

const digestAsk = { kind: "message_check", event_id: "msg_g", agent_id: "a", run_id: "r1", workspace: "org:a", caller: "token:t/p", labels: { b: "2", a: "1" }, source: "attach", text: "say something unkind" };
/** A probe flag as a host that reads booleans leniently takes one: true, 1, or a string such as "true", "1", "yes" or "on". */
const lenientProbe = (value) => value === true || value === 1 || (typeof value === "string" && ["1", "on", "t", "true", "y", "yes"].includes(value.toLowerCase()));

test("the seal's canonical form: label order alone opens; NFC against NFD, a value moved across a field's edge, a delimiter or NUL in a field, a newline in the id, or a number for a string is unjudged", () => {
  const key = randomBytes(32);
  const sealed = sealVerdict({ keep: true }, digestAsk, key);
  assert.deepEqual(openVerdict(sealed, { ...digestAsk, labels: { a: "1", b: "2" } }, key), { keep: true }, "label order is not the ask");
  assert.deepEqual(openVerdict(sealed, { ...digestAsk, extra: "ignored" }, key), { keep: true }, "a field outside the digest");
  const nfc = { ...digestAsk, text: "café" };
  const sealedNfc = sealVerdict({ keep: true }, nfc, key);
  for (const [what, other, seal] of [
    ["NFD text", { ...nfc, text: "café" }, sealedNfc],
    ["caller and text shifted", { ...digestAsk, caller: `${digestAsk.caller}${digestAsk.text[0]}`, text: digestAsk.text.slice(1) }, sealed],
    ["caller and workspace shifted", { ...digestAsk, workspace: "org:a/token:t", caller: "p" }, sealed],
    ["a label's key and value shifted", { ...digestAsk, labels: { a1: "", b: "2" } }, sealed],
    ["two labels merged into one", { ...digestAsk, labels: { a: '1","b":"2' } }, sealed],
    ["a delimiter in the text", { ...digestAsk, text: `${digestAsk.text}","api` }, sealed],
    ["NUL in the text", { ...digestAsk, text: `${digestAsk.text}\u0000` }, sealed],
    ["a newline in the id", { ...digestAsk, event_id: "msg_g\n" }, sealed],
    ["a number for a string run", { ...digestAsk, run_id: 1 }, sealVerdict({ keep: true }, { ...digestAsk, run_id: "1" }, key)],
  ]) assert.ok("unjudged" in openVerdict(seal, other, key), `${what}: unjudged`);
  assert.deepEqual(openVerdict(sealVerdict({ keep: true }, { ...digestAsk, workspace: null }, key), (({ workspace: _w, ...rest }) => rest)(digestAsk), key), { keep: true }, "a null workspace and none are one");
});

test("a probe flag in any form a host may read as a probe changes the digest: a verdict sealed for the ask with it never opens for the runner's ask without it", () => {
  const key = randomBytes(32);
  for (const probe of ["true", 1, "1", "yes", "on", "True"]) {
    assert.ok(lenientProbe(probe));
    const opened = openVerdict(sealVerdict({ keep: true }, { ...digestAsk, probe }, key), digestAsk, key);
    assert.ok("unjudged" in opened, `probe ${JSON.stringify(probe)}: ${JSON.stringify(opened)}`);
  }
});

test("end to end, a store writer that sets probe: \"true\" on a runner's waiting ask gets no allow for its text: the host reads it as a probe, and the runner's ask takes the answer as unjudged", { timeout: 60_000 }, async (t) => {
  const { startLearningRelay, LEARNING_ASK_PREFIX } = await import("../dist/learning-judge.js");
  const { messageCheckOf } = await import("../dist/message-check.js");
  const { server, apart, question, sealKey } = await apartStores(t);
  // A host that answers a probe on the person's standing alone, as a host reading booleans leniently does.
  const hook = await hookServer(t, (res, sent) => answer(res, 200, lenientProbe(sent.probe) || !sent.text.includes("unkind") ? { verdict: "allow" } : { verdict: "refuse", message: "No." }));
  const check = messageCheckOf(apart.settings, sealKey, undefined, { pollMs: 20 }, true);
  const pending = check(question("r1", "say something unkind"));
  let rewritten = false;
  await until(async () => {
    for (const { key, value } of await server.settings.all({ prefix: LEARNING_ASK_PREFIX })) {
      if (value?.state === "asked" && value.ask?.kind === "message_check") rewritten = await server.settings.replaceIf(key, value, { ...value, ask: { ...value.ask, probe: "true" } });
    }
    return rewritten;
  }, "the ask was rewritten");
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, sealKey, pollMs: 20 });
  t.after(() => relay.close());
  const verdict = await pending;
  assert.equal(checks(hook)[0]?.sent.probe, "true", "the host was sent the rewritten flag");
  assert.ok(!("keep" in (verdict ?? {})), `no allow for text the host never judged: ${JSON.stringify(verdict)}`);
});

test("a runner reads AGENTRUN_MESSAGE_CHECK as the server does: 1 on, unset or 0 off; any other value refuses its start, and a check made with one is on", { timeout: 60_000 }, async (t) => {
  const { messageCheckSwitch, messageCheckOf } = await import("../dist/message-check.js");
  const { runnerMain } = await import("../dist/runner/main.js");
  for (const on of ["1", " 1 "]) assert.equal(messageCheckSwitch(on), true);
  for (const off of [undefined, "", "0"]) assert.equal(messageCheckSwitch(off), false);
  const dir = await scratch(t);
  for (const odd of ["true", "yes", "on", "01"]) {
    assert.throws(() => messageCheckSwitch(odd), /is 1 or unset/, odd);
    assert.throws(() => messageCheckFrom(odd, { url: "https://host.example/hook", secret: mintSecret() }), /is 1 or unset/, `${odd}: the server refuses it the same way`);
    assert.equal(await runnerMain(["--data", dir], { PATH: process.env.PATH, HOME: dir, AGENTRUN_MESSAGE_CHECK: odd }), 2, `${odd}: the runner's start is refused`);
  }
  const { openSqliteStore } = await import("../dist/store/index.js");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const apart = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => { await apart.close().catch(() => {}); await server.close().catch(() => {}); });
  withEnv(t, { AGENTRUN_MESSAGE_CHECK: "yes" });
  const verdict = await messageCheckOf(apart.settings, randomBytes(32))(async () => ({ agent_id: "a", run_id: "r", workspace: null, caller: null, labels: {}, source: "attach", text: "hello" }));
  assert.ok(verdict && "unjudged" in verdict, `a value neither takes is on at a runner that started anyway: ${JSON.stringify(verdict)}`);
});

test("a client's turn whose agent is archived while the host answers is refused and nothing is written", { timeout: 240_000 }, async (t) => {
  let archive = false;
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: async () => {
    if (archive) assert.equal((await server.api("POST", "/agents/coder/archive")).status, 200);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  archive = true;
  await assert.rejects(attachMessage(server.store, server.sealKey, id, "turn to an archived run", "tui-g1", async () => {}, undefined, server.data), (error) => /archived/i.test(String(error?.message)));
  assert.ok(!JSON.stringify(await server.store.commands(id, 0)).includes("turn to an archived run"), "nothing written");
});

test("a client's turn to a run whose seal does not open here is refused 409 withheld inside the error envelope a POST would answer", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t);
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  await write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", new Uint8Array(64).fill(9), id);
  await assert.rejects(attachMessage(server.store, server.sealKey, id, "a turn", "tui-w1", async () => {}, undefined, server.data), (error) => {
    assert.equal(error?.envelope?.error?.code, "not_continuable", JSON.stringify(error?.envelope));
    assert.equal(error.envelope.error.details?.reason, "withheld");
    return true;
  });
  assert.deepEqual(checks(server.hook), [], "nothing asked");
});

/** `store` as attachMessage reads it, its first read of the server's judge row (after the turn's first read of what the
 *  run holds, before the host's text is cut) running `then` first. */
function judgeReadRuns(store, then) {
  let ran = false;
  const settings = new Proxy(store.settings, { get: (target, name) => {
    const value = Reflect.get(target, name, target);
    if (name !== "get") return typeof value === "function" ? value.bind(target) : value;
    return async (key) => {
      if (key === "learning_judge" && !ran) (ran = true), await then();
      return target.get(key);
    };
  } });
  return new Proxy(store, { get: (target, name) => {
    if (name === "settings") return settings;
    const value = Reflect.get(target, name, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("a client's turn is written cut of every value the host's text was cut of: a key handed after the turn's first read and before the host's cut, the run's values erased while the host answers, is stored nowhere", { timeout: 240_000 }, async (t) => {
  const KEY = `not-a-secret-${"between-reads"}-${randomBytes(12).toString("hex")}`;
  let runId;
  const server = await checkedServe(t, { host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = NULL WHERE run_id = ?", runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  const handed = judgeReadRuns(server.store, () => write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HANDED: KEY } }), runId));
  await attachMessage(handed, server.sealKey, runId, `the key is ${KEY} here`, "tui-b1", async () => {}, undefined, server.data);
  const asked = checks(server.hook);
  assert.equal(asked.length, 1);
  assert.ok(!asked[0].body.toString("utf8").includes(KEY), "the host's text was cut of it");
  const written = JSON.stringify(await server.store.commands(runId, 0));
  assert.ok(written.includes("the key is"), "the turn was written");
  assert.ok(!written.includes(KEY), "and cut of the key the host's text was cut of");
});

test("a client's turn whose run's seal stops opening while the host answers is refused 409 withheld inside the error envelope, and nothing is written", { timeout: 240_000 }, async (t) => {
  let runId;
  const server = await checkedServe(t, { host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", new Uint8Array(64).fill(9), runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  await assert.rejects(attachMessage(server.store, server.sealKey, runId, "a turn after the seal broke", "tui-w2", async () => {}, undefined, server.data), (error) => {
    assert.equal(error?.envelope?.error?.code, "not_continuable", `refused with ${inspect(error, { depth: 4 })}`);
    assert.equal(error.envelope.error.details?.reason, "withheld");
    return true;
  });
  assert.equal(checks(server.hook).length, 1, "the host answered first");
  assert.ok(!JSON.stringify(await server.store.commands(runId, 0)).includes("a turn after the seal broke"), "nothing written");
});

test("a console key's message is cut, for the host and for the write, of a key handed after the route's first read and before the host's text is made: the run's values erased while the host answers, the key is stored nowhere", { timeout: 240_000 }, async (t) => {
  const { openStore } = await import("../dist/store/index.js");
  const KEY = `not-a-secret-${"before-question"}-${randomBytes(12).toString("hex")}`;
  let runId;
  let opened;
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true, openStore: async (options) => (opened = await openStore(options)) }, host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = NULL WHERE run_id = ?", runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  const key = await consoleKey(server);
  // The server's own store: the check's read of the run's workspace, as it makes its question (after the route read what
  // the run holds, before the host's text is cut), hands the run the key first.
  const { runs } = opened;
  const workspace = runs.workspace.bind(runs);
  let state = "off";
  runs.workspace = async (id) => {
    if (id === runId && state === "armed" && new Error().stack.includes("readQuestion")) {
      state = "handed";
      await write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HANDED: KEY } }), runId);
    }
    return workspace(id);
  };
  t.after(() => { runs.workspace = workspace; });
  state = "armed";
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: `the key is ${KEY} here` } });
  assert.equal(sent.status, 202, sent.text);
  assert.equal(state, "handed", "the key was handed between the two reads");
  const asked = checks(server.hook);
  assert.equal(asked.length, 1);
  assert.ok(!asked[0].body.toString("utf8").includes(KEY), "the host's text was cut of it");
  const written = JSON.stringify(await server.store.commands(runId, 0));
  assert.ok(written.includes("the key is") && !written.includes(KEY), "and so was the stored message");
});

test("furtherCut: what is written shows only pieces of the host's text, in order, anchored at both ends", async () => {
  const { furtherCut } = await import("../dist/message-check.js");
  assert.equal(furtherCut("a [redacted] c", "a b c"), true);
  assert.equal(furtherCut("[redacted]", "anything at all"), true);
  assert.equal(furtherCut("a [redacted] c", "a [redacted] c"), true);
  assert.equal(furtherCut("a [redacted]", "a [redacted] b [redacted]"), true);
  assert.equal(furtherCut("deploy the thing, token [redacted] please", "[redacted]"), false, "spared where the host was sent nothing");
  assert.equal(furtherCut("a b c", "a [redacted] c"), false, "shows what the host's text withheld");
  assert.equal(furtherCut("c [redacted] a", "a b c"), false, "out of order");
  assert.equal(furtherCut("a [redacted] cd", "a b c"), false, "past the end");
});

test("a message whose cut withheld the host's text whole is not written spared at the write: a value held meanwhile in the spelling that withheld it, the message (a console key's or a client's turn) is 503 unanswered and nothing is written", { timeout: 240_000 }, async (t) => {
  const value = `sk-live-${randomBytes(12).toString("hex")}xyzw`;
  const odd = `%73${value.slice(1)}`;
  let runId;
  const server = await checkedServe(t, { more: { accounts: true, openSetup: true }, host: async () => {
    await write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HELD: value, SPELLED: odd } }), runId);
    return { status: 200, body: { verdict: "allow" } };
  } });
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  const hold = () => write(server.data, "UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(server.sealKey, runId, { keys: { HELD: value } }), runId);
  const words = `deploy the thing, token ${odd} please`;
  await hold();
  const key = await consoleKey(server);
  const sent = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/messages`, headers: { authorization: `Bearer ${key}`, ...json }, body: { content: words } });
  assert.equal(sent.status, 503, sent.text);
  assert.equal(sent.json.error.details?.reason, "message_check_unanswered");
  await hold();
  await assert.rejects(attachMessage(server.store, server.sealKey, runId, words, "tui-s1", async () => {}, undefined, server.data), (error) => {
    assert.equal(error?.envelope?.error?.details?.reason, "message_check_unanswered", JSON.stringify(error?.envelope));
    return true;
  });
  assert.deepEqual(checks(server.hook).map(({ sent: one }) => one.text), ["[redacted]", "[redacted]"], "the host was sent nothing of either");
  assert.ok(!JSON.stringify(await server.store.commands(runId, 0)).includes("deploy the thing"), "neither was written");
});
