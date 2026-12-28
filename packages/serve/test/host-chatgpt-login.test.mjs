// A run on a person's ChatGPT login its host supplies (RunCreate `model_access`, provider `chatgpt`): the Codex harness on
// that login, end to end. The host seals the token to the run's own process (fixtures/model-login-host.mjs, a process of
// its own); that process's model proxy is the only thing that sends it, to OpenAI alone; Codex holds the proxy's session
// key and nothing of the login. A token near its end is asked for again; one OpenAI refuses is one new ask, and the same
// request sent again; every other end is the turn's typed failure, never a key, a gateway or this server's own sign-in.
//
// Codex is the stand-in that speaks its app-server protocol (run-adapters-codex/test/fake-app-server.mjs), and OpenAI a
// server in this process. Every token is made up, and nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MODEL_KEYS } from "../dist/model.js";
import { modelAccessOf, MODEL_LOGIN_FAILURES as F } from "../dist/model-access.js";
import { sealModelLogin, tokenFingerprint } from "../dist/model-login-envelope.js";
import { hostModelLogin, hostPlanOf } from "../dist/runner/host-model-login.js";
import { putSealedKey } from "../dist/server-keys.js";
import { endsWith } from "./fixtures/endings.mjs";
import { absent, filesText, keepingHelper, relayed, storeText, withEnv } from "./host-login-support.mjs";
import { agent, client, follow, startInProcessRunner, whenFree } from "./support.mjs";

const CODEX_FAKE = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
const MODEL_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_CODEX", "AGENT_MODEL_API_KEY", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_DEFAULT_MODEL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", ...MODEL_KEYS.map((row) => row.field)];
const MODEL = "chatgpt/gpt-6.1-sol";
const ACCESS = { kind: "host_login", provider: "chatgpt", generation: 5 };

/** OpenAI's Responses API, in this process. Each request is kept: which of the host's tokens it came with (`token`: "a",
 *  "b", or the bearer's own text when it is neither), its path and its body. One with a token of `refuses` is a 401; any
 *  other takes the next of `replies` (the last one again after that): `{ text }`, or `{ call }`, a call to that tool,
 *  answered `afterMs` late; `{ status, error }`, that HTTP error; or `{ breaks }`, an answer that begins (`says`: with that
 *  text) and then fails with that error, as a limit met mid-answer does, in `response.failed` or a `bare` error event. Every answer begins with reasoning sealed for who paid for it (the login, or
 *  each key), and a request that carries another's is refused as OpenAI refuses it, taking no reply. It is a model gateway
 *  too, for a run on a key: `GET /v1/models` lists its models, and is not kept. */
async function fakeOpenAI(t, { refuses = [], replies = [{ text: "Forty-two." }] } = {}) {
  const requests = [];
  let answered = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "openai/gpt-6.1-sol" }] }));
    const bearer = req.headers.authorization ?? "";
    const token = /-login-([ab])-/.exec(bearer)?.[1] ?? bearer;
    requests.push({ token, path: `${req.method} ${req.url}`, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
    // As a provider echoes a wrong key back: whatever it says of the token must not reach the run.
    if (refuses.includes(token)) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Incorrect API key provided: ${bearer.slice(7)}`, type: "invalid_request_error", code: "invalid_api_key" } }));
    const payer = token === bearer ? /key-(?:one|two)/.exec(bearer)?.[0] ?? "key" : "login";
    if (requests.at(-1).body.input?.some((item) => item.encrypted_content !== undefined && !item.encrypted_content.startsWith(`sealed-for-${payer}-`))) {
      return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "The encrypted content could not be verified.", type: "invalid_request_error", code: "invalid_encrypted_content" } }));
    }
    const reply = replies[Math.min(answered++, replies.length - 1)];
    if (reply.afterMs) await new Promise((resolve) => setTimeout(resolve, reply.afterMs));
    if (reply.status) return void res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.detail ? { detail: reply.detail } : { error: reply.error }));
    const id = `${answered}`;
    if (reply.breaks) {
      const events = [{ type: "response.created", response: { id: `resp_${id}`, status: "in_progress", output: [] } }, ...(reply.says ? [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: `msg_${id}`, delta: reply.says }] : []), reply.bare ? { type: "error", error: reply.breaks } : { type: "response.failed", response: { id: `resp_${id}`, status: "failed", output: [], error: reply.breaks } }];
      return void res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
    const item = reply.call
      ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: reply.call, arguments: "{}", status: "completed" }
      : { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: `resp_${id}`, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: `sealed-for-${payer}-${id}` } },
      { type: "response.output_item.added", output_index: 0, item: reply.call ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(reply.call ? [] : [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: reply.text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [item], usage: { input_tokens: 120, output_tokens: 12, total_tokens: 132 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, tokens: () => requests.map((one) => one.token) };
}

/** A server apart from its runner, with a host and a Codex agent, its runner's runs users of their own. `env`: the
 *  server's and the runner's own settings (a key, a gateway); `gateway`: the fake OpenAI is their model gateway, with no key
 *  of the server's. `plan`: the server is signed in to ChatGPT itself.
 *  `start(connection)` starts a run on the host's login; `end(runId)` waits for its turn's end and reads it. `codexSaw()`: every
 *  environment, argument and config file Codex was started with, and every frame it was sent. `handed()`: the keys the
 *  runner handed each run's process over its secrets pipe. */
async function chatgptServer(t, { env: set = {}, gateway = false, plan, openai: fake = {}, definition = {} } = {}) {
  const openai = await fakeOpenAI(t, fake);
  const env = { ...set, ...(gateway ? { AGENT_MODEL_BASE_URL: `${openai.url}/v1` } : {}) };
  withEnv(t, { AGENTRUN_CODEX_STANDIN: "1", ...env }, [...MODEL_VARS.filter((name) => !(name in env)), "AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const made = await relayed(t);
  const { server, store, data, runnerData, sealKey, dir } = made;
  const [started, frames] = [join(dir, "codex-started"), join(dir, "codex-frames")];
  const codex = join(dir, "codex-stand-in");
  writeFileSync(codex, `#!/bin/sh\n{ env; echo "$@"; cat "$CODEX_HOME/config.toml"; } >> ${JSON.stringify(started)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CODEX_FAKE)} "$@"\n`, { mode: 0o755 });
  withEnv(t, { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: codex, args: [], env: { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_FRAMES: frames } }) });
  if (plan) await putSealedKey(store, sealKey, "chatgpt:plan", JSON.stringify({ v: 1, state: "signed_in", credential: { type: "oauth", access: plan, refresh: `fake-${randomBytes(8).toString("hex")}`, expires: Date.now() + 3_600_000 }, models: ["gpt-6.1-sol"], listedAt: Date.now() }));
  const { helper, handed } = keepingHelper(dir);
  const api = client(server.baseUrl, server.token);
  const lines = [];
  const saved = await whenFree(() => api("POST", "/agents", agent("coder", { harness: "codex", model: MODEL, ...definition })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const close = await startInProcessRunner(data, { ownData: runnerData, log: (line) => void lines.push(line), childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, testModelLoginBaseUrl: openai.url, log: (line) => void lines.push(line) } });
  endsWith(t, () => close());
  const { CHATGPT_LOGIN_FLOOR } = await import("../dist/runner/presence.js");
  /** This checkout's version is the last release's, which a server reads as a build before the login: say one after it. */
  const known = async () => {
    for (const end = Date.now() + 15_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
      for (const row of await store.runners.live(60_000)) await store.runners.put({ ...row, version: CHATGPT_LOGIN_FLOOR });
      const { run_isolation: isolation, features } = (await api("GET", "/capabilities")).body;
      if (isolation === "uid" && features.model_login_providers?.includes("chatgpt")) return;
      assert.ok(Date.now() < end, `${isolation}, ${JSON.stringify(features.model_login_providers)}`);
    }
  };
  const post = async (connection, body = {}, id = "coder") => {
    await known();
    return whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: "Do the task." }, model_access: { ...ACCESS, connection_id: connection }, ...body }));
  };
  const start = async (connection, body) => {
    const run = await post(connection, body);
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const end = async (runId) => {
    const { rows: timeline } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 100_000 });
    return { view: (await api("GET", `/runs/${runId}`)).body, timeline };
  };
  /** A message to the run, taken as a follow-up, and its turn's end. */
  const say = async (runId, body) => {
    await known();
    const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, body));
    assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
    return { sent: sent.body, ...(await end(runId)) };
  };
  const codexSaw = () => [started, frames].map((file) => readFileSync(file, "utf8")).join("\n");
  return { ...made, api, openai, lines, known, post, start, end, say, close, codexSaw, handed };
}

/** What the host was asked, one line per ask: what it answered, and the refused token named. */
const askedOf = (host, markers) => host.asks.map(({ ask, answered }) => [answered, ask.refused_fingerprint === undefined ? undefined : ask.refused_fingerprint === tokenFingerprint(markers.a) ? "a" : ask.refused_fingerprint === tokenFingerprint(markers.b) ? "b" : "another"]);

/** A run its login stopped with `code`: it waits for a message, its reason typed, and nothing of it failed. */
function stoppedBy(view, code) {
  assert.deepEqual([view.status, view.state, view.error], ["input_required", "idle", null], JSON.stringify(view));
  assert.deepEqual([view.pending.kind, view.pending.reason], ["stopped", code]);
  assert.match(view.pending.message, new RegExp(`^${code}: `));
}

/** A claim's login over a host that answers each ask with the next of `answers`: a token, or a refusal's code. */
function planOver(answers) {
  const claim = { runId: "run_plan", epoch: 1, turn: 0 };
  const access = modelAccessOf({ ...ACCESS, connection_id: "conn-ok" });
  const asks = [];
  const login = hostModelLogin({ claim, access, hold: () => {}, ask: async ({ workerPublicKey, refusedFingerprint }) => {
    asks.push(refusedFingerprint);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const answer = answers.shift();
    if (answer in F) return { code: F[answer], words: "its host said so" };
    const [eventId, expiresAt] = [`evt-${asks.length}`, new Date(Date.now() + 3_600_000).toISOString()];
    return { eventId, login: { envelope: sealModelLogin(answer, { eventId, ...claim, provider: "chatgpt", connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt }), expires_at: expiresAt } };
  } });
  return { plan: hostPlanOf(login, "gpt-6.1-sol"), asks };
}
const [ONE, TWO] = ["one", "two"].map((which) => `not-a-secret-token-${which}`);

test("requests out together on one token OpenAI refuses are one new ask, and each goes on with the new token", async () => {
  const { plan, asks } = planOver([ONE, TWO]);
  assert.deepEqual(await Promise.all([plan.token(), plan.token()]), [ONE, ONE]);
  assert.deepEqual(await Promise.all([plan.refused(ONE, { again: false }), plan.refused(ONE, { again: false })]), [TWO, TWO]);
  assert.equal(await plan.refused(ONE, { again: false }), TWO, "one answered later still");
  assert.equal(await plan.token(), TWO);
  assert.deepEqual(asks, [undefined, tokenFingerprint(ONE)]);
});

test("once the login is refused for good, every later request of the claim ends in the same words and the host is asked nothing more", async () => {
  for (const [answers, refuse, code] of [
    [[ONE, "refused"], (plan) => plan.refused(ONE, { again: false }), F.refused],
    [[ONE, TWO], async (plan) => { await plan.refused(ONE, { again: false }); return plan.refused(TWO, { again: true }); }, F.tokenRefused],
  ]) {
    const { plan, asks } = planOver([...answers, "not-a-secret-token-never"]);
    assert.equal(await plan.token(), ONE);
    const ends = (error) => error.endsTurn === true && error.message.startsWith(`${code}: `);
    await assert.rejects(refuse(plan), ends);
    await assert.rejects(plan.token(), ends);
    await assert.rejects(plan.refused(ONE, { again: false }), ends);
    assert.equal(asks.length, 2);
  }
});

test("a request whose ask is out when another request's second refusal ends the turn is refused in the same words, never handed the token that ask brings", async () => {
  const { plan, asks } = planOver([ONE, TWO, "not-a-secret-token-three"]);
  await plan.token();
  // Both go on the second token: one again after its refusal, the other for the first time.
  assert.equal(await plan.refused(ONE, { again: false }), TWO);
  assert.equal(await plan.token(), TWO);
  const waiting = plan.refused(TWO, { again: false }).then((token) => ({ token }), (error) => ({ error }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asks.length, 3, "its ask is out");
  const ends = (error) => error.endsTurn === true && error.message.startsWith(`${F.tokenRefused}: `);
  await assert.rejects(plan.refused(TWO, { again: true }), ends);
  const { token, error } = await waiting;
  assert.equal(token, undefined, "no third token");
  assert.ok(ends(error), String(error));
});

test("a Codex run on its host's ChatGPT login and a follow-up run to their ends on a server with no ChatGPT sign-in and no key: OpenAI gets the host's token, usage is billed to the plan at no price, and nothing but the run's own proxy ever holds it", { timeout: 180_000 }, async (t) => {
  const { api, start, end, openai, host, markers, rows, lines, data, runnerData, known, codexSaw, close } = await chatgptServer(t, { openai: { replies: [{ call: "no_such_tool" }, { text: "Forty-two." }] } });
  const runId = await start("conn-ok");
  const first = await end(runId);
  assert.equal(first.view.status, "completed", JSON.stringify(first.view.error));
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined]], "one ask for the turn's two requests");
  const [ask] = host.asks;
  assert.equal(ask.verified, true);
  assert.deepEqual([ask.ask.run_id, ask.ask.provider, ask.ask.connection_id, ask.ask.generation], [runId, "chatgpt", "conn-ok", 5]);
  assert.deepEqual(openai.requests.map((one) => [one.path, one.token, one.body.model]), [["POST /v1/responses", "a", "gpt-6.1-sol"], ["POST /v1/responses", "a", "gpt-6.1-sol"]]);

  // The runner says its own version again at each beat, and a message waits on it as a start does.
  await known();
  const said = await api("POST", `/runs/${runId}/messages`, { content: "And again?" });
  assert.equal(said.status, 202, JSON.stringify(said.body));
  const second = await end(runId);
  assert.equal(second.view.status, "completed", JSON.stringify(second.view.error));
  assert.equal(openai.requests.length, 3);
  assert.equal(openai.requests[2].token, "a");
  assert.match(JSON.stringify(openai.requests[2].body.input), /And again\?/);
  assert.match(JSON.stringify(openai.requests[2].body.input), /Do the task\./, "the follow-up goes on in the same conversation");

  const usage = await api("GET", `/runs/${runId}/usage`);
  const models = usage.body.lines.filter((line) => line.meter === "tokens");
  assert.ok(models.length > 0);
  for (const line of models) {
    assert.deepEqual([line.billing, line.billable, line.usd, line.charged_by], ["plan", false, 0, null], JSON.stringify(line));
    assert.ok(line.quantity > 0);
  }

  const tokens = [markers.a, markers.b];
  const saw = codexSaw();
  assert.match(saw, /And again\?/, "positive control: the stand-in kept what Codex was sent");
  assert.match(saw, /^PATH=/m, "positive control: its environment");
  assert.match(saw, /base_url = "http:\/\/127\.0\.0\.1:/, "positive control: and its config, which names the run's own proxy");
  absent(saw, "Codex's environment, arguments, config or frames", tokens);
  absent(storeText(data), "the store", tokens);
  absent(rows.join("\n"), "a relay row", tokens);
  absent(lines.join("\n"), "the runner's or the run's log", tokens);
  absent(JSON.stringify([first, second, usage.body]), "a read of the run", tokens);
  await close();
  absent(filesText(data), "the server's folder", tokens);
  const files = filesText(runnerData);
  assert.match(files, /Do the task\./, "positive control: the run's conversation is among the files read");
  absent(files, "the runner's folder", tokens);
});

test("a token that ends mid-run is asked for again before the next request, and the run goes on to its end on the new one", { timeout: 120_000 }, async (t) => {
  const { start, end, openai, host, markers } = await chatgptServer(t, { openai: { replies: [{ call: "no_such_tool", afterMs: 4_000 }, { text: "Done." }] } });
  const { view } = await end(await start("conn-short"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(openai.tokens(), ["a", "b"]);
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined], ["sealed B", undefined]], "no token was refused, so none is named");
});

test("a token OpenAI refuses is one new ask that names its fingerprint; the same request goes again on the new token, and the run to its end", { timeout: 120_000 }, async (t) => {
  const { start, end, openai, host, markers, data } = await chatgptServer(t, { openai: { refuses: ["a"] } });
  const { view } = await end(await start("conn-ok"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(openai.tokens(), ["a", "b"]);
  assert.deepEqual(openai.requests[1].body, openai.requests[0].body, "the same request");
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined], ["sealed B", "a"]]);
  absent(storeText(data), "the store", [markers.a, markers.b]);
});

// A refusal its person mends leaves the run for a message (MODEL_LOGIN_STOPS); every other one fails it.
for (const [why, connection, openaiAs, code, asked, sent] of [
  ["the new token is refused too", "conn-ok", { refuses: ["a", "b"] }, "model_login_token_refused", [["sealed A", undefined], ["sealed B", "a"]], ["a", "b"]],
  ["the host answers with the refused token again", "conn-same", { refuses: ["a"] }, "model_login_token_refused", [["sealed A", undefined], ["sealed A", "a"]], ["a"]],
  ["the host gives no answer after a refusal", "conn-cut", { refuses: ["a"] }, "model_login_unanswered", [["sealed A", undefined], ["cut", "a"]], ["a"]],
  ["the host refuses before the run", "conn-revoked", {}, "model_login_refused", [["error", undefined]], []],
  ["the host refuses to renew a token that ends mid-run", "conn-ends", { replies: [{ call: "no_such_tool", afterMs: 4_000 }, { text: "Never." }] }, "model_login_refused", [["sealed A", undefined], ["error", undefined]], ["a"]],
]) {
  test(`${why}: the turn ends in its typed failure and nothing more is sent`, { timeout: 120_000 }, async (t) => {
    // A key and a sign-in of the server's own are there, and neither ever pays for the run.
    const signIn = `fake-server-sign-in-${randomBytes(8).toString("hex")}`;
    const { start, end, openai, host, markers, data } = await chatgptServer(t, { env: { OPENAI_API_KEY: "not-a-secret" }, plan: signIn, openai: openaiAs });
    const { view } = await end(await start(connection));
    if (code === F.tokenRefused) stoppedBy(view, code);
    else {
      assert.equal(view.status, "failed", JSON.stringify(view));
      assert.match(view.error.message, new RegExp(`^${code}: `), JSON.stringify(view.error));
      assert.equal(view.error.details.reason, "harness_signin");
    }
    assert.deepEqual(askedOf(host, markers), asked);
    assert.deepEqual(openai.tokens(), sent);
    absent(JSON.stringify(view), "the run's read", [markers.a, markers.b]);
    absent(storeText(data), "the store", [markers.a, markers.b]);
  });
}

// What OpenAI says of a plan's limit is a code and, at times, when it resets (`resets_at`, Unix seconds): its time is told
// where it gave one, and never guessed.
const RAW = "Contact person@example.com of workspace ws-example";
const RESETS = Math.floor(Date.now() / 1000) + 7_200;
for (const [why, reply, limit, code = "model_login_plan_limit"] of [
  ["a limit of the plan with its reset time", { status: 429, error: { type: "usage_limit_reached", code: "usage_limit_exceeded", message: RAW, plan_type: "plus", resets_at: RESETS } }, { limit: "usage_limit_exceeded", status: "rejected", resets_at: new Date(RESETS * 1000).toISOString() }],
  ["a limit of the plan with no reset time", { status: 429, error: { type: "insufficient_quota", code: "subscription_sharing_usage_limit_exceeded", message: RAW } }, { limit: "subscription_sharing_usage_limit_exceeded", status: "rejected" }],
  ["a limit of the plan in a bare error event after its answer began", { says: "Six times seven", bare: true, breaks: { type: "usage_limit_reached", code: "usage_limit_exceeded", message: RAW, resets_at: RESETS } }, { limit: "usage_limit_exceeded", status: "rejected", resets_at: new Date(RESETS * 1000).toISOString() }],
  ["a limit of the plan after its answer began", { says: "Six times seven", breaks: { code: "subscription_sharing_usage_limit_exceeded", message: RAW } }, { limit: "subscription_sharing_usage_limit_exceeded", status: "rejected" }],
  ["a request the plan may not make (403)", { status: 403, detail: RAW }, undefined, "model_login_forbidden"],
  ["an account whose plan may not be used here", { status: 403, error: { type: "invalid_request_error", code: "subscription_sharing_user_not_eligible", message: RAW } }, undefined, "model_login_forbidden"],
  ["a model outside the plan (400)", { status: 400, error: { type: "invalid_request_error", code: "subscription_sharing_unsupported_capability", param: "model", message: RAW } }, undefined, "model_login_model_unavailable"],
  ["a model the plan has not (404)", { status: 404, error: { type: "invalid_request_error", code: "model_not_found", message: `The model \`gpt-6.1-sol\` does not exist or you do not have access to it. ${RAW}` } }, undefined, "model_login_model_unavailable"],
]) {
  test(`${why} ends the turn in its typed words after one request: the host is asked for no other token, and no key pays`, { timeout: 120_000 }, async (t) => {
    const { start, end, openai, host, markers, data, runnerData, rows, lines, close } = await chatgptServer(t, { env: { OPENAI_API_KEY: "not-a-secret" }, openai: { replies: [reply] } });
    const { view, timeline } = await end(await start("conn-ok"));
    if (limit) {
      stoppedBy(view, code);
      assert.deepEqual(view.pending.plan_limit, limit);
      assert.equal(view.pending.message.includes("which resets at"), limit.resets_at !== undefined, view.pending.message);
    } else {
      assert.equal(view.status, "failed", JSON.stringify(view));
      assert.match(view.error.message, new RegExp(`^${code}: `));
    }
    assert.deepEqual(openai.tokens(), ["a"]);
    assert.deepEqual(askedOf(host, markers), [["sealed A", undefined]]);
    // OpenAI's own words, which may name the person or their workspace, are kept nowhere.
    await close();
    for (const [text, where] of [[JSON.stringify([view, timeline]), "the API's answers"], [storeText(data), "the store"], [rows.join("\n"), "a relay row"], [lines.join("\n"), "the log"], [filesText(runnerData), "the runner's folder"]]) absent(text, where, [RAW]);
  });
}

test("a run its plan's limit stopped goes on on a model key, and back on the plan, and on a key again, each when its host asks: one conversation, each payer's turns counted as its own, and nothing sealed for one sent to the other", { timeout: 300_000 }, async (t) => {
  const limited = { status: 429, error: { type: "usage_limit_reached", code: "usage_limit_exceeded", resets_at: RESETS } };
  const { api, start, end, say, openai, host, markers, rows, lines, data, runnerData, known, close } = await chatgptServer(t, { gateway: true, openai: { replies: [{ call: "no_such_tool" }, limited, { text: "Paid by the key." }] } });
  const runId = await start("conn-ok");
  const stopped = await end(runId);
  stoppedBy(stopped.view, F.planLimit);
  assert.deepEqual(stopped.view.model_payer, { now: "host_login" });
  assert.deepEqual(openai.tokens(), ["a", "a"]);

  // To a key: the same run, its conversation and its model, and the host is asked for nothing.
  const [one, two] = ["one", "two"].map((which) => `not-a-secret-key-${which}-${randomBytes(4).toString("hex")}`);
  const moved = await say(runId, { content: "Go on, on credits.", model_access: { kind: "model_key" }, model_key: one });
  assert.equal(moved.view.status, "completed", JSON.stringify(moved.view.error));
  assert.equal(moved.view.plan_limit, undefined);
  const toKey = { after_turn: stopped.view.completed_turn, message_id: moved.sent.message_id, at: moved.view.model_payer.moved?.at };
  assert.deepEqual(moved.view.model_payer, { now: "model_key", moved: toKey, moves: [{ to: "model_key", ...toKey }] });
  assert.deepEqual([openai.requests.length, openai.requests[2].token, openai.requests[2].body.model], [3, `Bearer ${one}`, "openai/gpt-6.1-sol"]);
  const conversation = JSON.stringify(openai.requests[2].body.input);
  for (const words of ["Do the task.", "no_such_tool", "Go on, on credits."]) assert.ok(conversation.includes(words), words);
  assert.equal(host.asks.length, 1);

  // Back: its own connection alone, at no generation before the one it left, and never beside a key.
  await known();
  const back = (access, more = {}) => api("POST", `/runs/${runId}/messages`, { content: "Back on my plan.", model_access: { ...ACCESS, connection_id: "conn-ok", ...access }, ...more });
  for (const [refused, code] of [[await back({ connection_id: "conn-again" }), "model_access_connection"], [await back({ generation: 4 }), "model_access_generation"], [await back({ provider: "claude" }), "model_access_connection"], [await back({}, { model_key: two }), "model_access_model_key"]]) {
    assert.deepEqual([refused.status, refused.body.error.fields?.map((field) => field.code)], [422, [code]], JSON.stringify(refused.body));
  }
  const returned = await say(runId, { content: "Back on my plan.", model_access: { ...ACCESS, connection_id: "conn-ok" } });
  assert.equal(returned.view.status, "completed", JSON.stringify(returned.view.error));
  assert.equal(returned.view.model_payer.now, "host_login");
  assert.equal(returned.view.model_payer.moved, undefined);
  assert.deepEqual(returned.view.model_payer.moves.map((move) => [move.to, move.message_id, move.after_turn]), [["model_key", moved.sent.message_id, stopped.view.completed_turn], ["host_login", returned.sent.message_id, moved.view.completed_turn]]);
  assert.deepEqual([openai.requests.length, openai.requests[3].token, openai.requests[3].body.model], [4, "a", "gpt-6.1-sol"]);
  assert.match(JSON.stringify(openai.requests[3].body.input), /Paid by the key\./, "what the key's turn said is in the conversation");
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined], ["sealed A", undefined]]);
  const twice = await back({});
  assert.deepEqual([twice.status, twice.body.error.fields?.[0].code], [422, "model_access_generation"], "it is on that generation already");

  const again = await say(runId, { content: "On credits again.", model_access: { kind: "model_key" }, model_key: two });
  assert.equal(again.view.status, "completed", JSON.stringify(again.view.error));
  assert.deepEqual(again.view.model_payer.moves.map((move) => move.to), ["model_key", "host_login", "model_key"]);
  assert.equal(openai.tokens().at(-1), `Bearer ${two}`);
  assert.equal(host.asks.length, 2);

  // Each payer's own reasoning goes back to it, and none of the other's (the fake refuses the request).
  const sealed = openai.requests.map((request) => request.body.input.flatMap((item) => item.encrypted_content ?? []));
  assert.deepEqual(sealed, [[], ["sealed-for-login-1"], [], ["sealed-for-login-1"], []], "the second key may be another organization's, so it is sent none of the first's");

  // What the login's turns used stays at zero, by its provider; what the keys paid is the whole of the run's cost.
  const tokens = (await api("GET", `/runs/${runId}/usage`)).body.lines.filter((line) => line.meter === "tokens");
  const plan = tokens.filter((line) => line.billing === "plan");
  const paid = tokens.filter((line) => line.billing !== "plan");
  assert.ok(plan.length && paid.length, JSON.stringify(tokens));
  for (const line of plan) assert.deepEqual([line.provider, line.billable, line.usd], ["chatgpt", false, 0], JSON.stringify(line));
  for (const line of paid) assert.equal(line.provider, null, JSON.stringify(line));
  const spent = paid.reduce((sum, line) => sum + line.usd, 0);
  assert.ok(spent > 0, JSON.stringify(paid));
  assert.ok(Math.abs(again.view.cost.usd - spent) < 1e-9, JSON.stringify([again.view.cost, spent]));

  const secrets = [markers.a, markers.b, one, two];
  absent(storeText(data), "the store", secrets);
  absent(rows.join("\n"), "a relay row", secrets);
  absent(lines.join("\n"), "the runner's or the run's log", secrets);
  await close();
  absent(filesText(runnerData), "the runner's folder", secrets);
});

test("a run whose sign-in was refused goes on at a newer sign-in of the same connection, and one on a key goes back to a newer one", { timeout: 240_000 }, async (t) => {
  const refuses = ["a"];
  const { start, end, say, openai, host } = await chatgptServer(t, { gateway: true, openai: { refuses } });
  const runId = await start("conn-again");
  stoppedBy((await end(runId)).view, F.tokenRefused);
  const generations = () => host.asks.map(({ ask }) => ask.generation);
  const asked = generations().length;
  const access = (generation) => ({ model_access: { ...ACCESS, connection_id: "conn-again", generation } });
  const newer = await say(runId, { content: "I signed in again.", ...access(6) });
  assert.equal(newer.view.status, "completed", JSON.stringify(newer.view.error));
  assert.deepEqual([newer.view.model_payer, generations().slice(asked), openai.tokens().at(-1)], [{ now: "host_login" }, [6], "b"]);
  assert.match(JSON.stringify(openai.requests.at(-1).body.input), /Do the task\./);
  await say(runId, { content: "On credits.", model_access: { kind: "model_key" }, model_key: "not-a-secret-key" });
  const back = await say(runId, { content: "And again.", ...access(8) });
  assert.equal(back.view.status, "completed", JSON.stringify(back.view.error));
  assert.deepEqual(generations().slice(asked), [6, 8]);
});

test("a move to a model key is refused, and the run stays on its login, where no route here takes a key for its model", { timeout: 120_000 }, async (t) => {
  const { api, start, end, known, openai } = await chatgptServer(t);
  const runId = await start("conn-ok");
  await end(runId);
  await known();
  const refused = await api("POST", `/runs/${runId}/messages`, { content: "On credits.", model_access: { kind: "model_key" }, model_key: "not-a-secret-key" });
  assert.deepEqual([refused.status, refused.body.error.fields?.map((field) => field.code)], [422, ["model_access_key_model"]], JSON.stringify(refused.body));
  assert.deepEqual((await api("GET", `/runs/${runId}`)).body.model_payer, { now: "host_login" });
  assert.deepEqual(openai.tokens(), ["a"]);
});

for (const [why, options] of [
  ["a server key and the server's own ChatGPT sign-in", { env: { OPENAI_API_KEY: "not-a-secret", OPENROUTER_API_KEY: "not-a-secret" }, plan: `fake-server-sign-in-${randomBytes(8).toString("hex")}` }],
  ["a model gateway and its key", { env: { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "gpt-6.1-sol" } }],
]) {
  test(`beside ${why}, every request still goes on the host's login`, { timeout: 120_000 }, async (t) => {
    const { start, end, openai, host, markers } = await chatgptServer(t, options);
    const { view } = await end(await start("conn-ok", { max_cost_usd: 1 }));
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.deepEqual(openai.tokens(), ["a"]);
    assert.deepEqual(askedOf(host, markers), [["sealed A", undefined]]);
  });
}

test("beside a gateway saved in Settings, the run's process is never handed the gateway's key; a run on the gateway is", { timeout: 120_000 }, async (t) => {
  const { api, start, end, openai, handed } = await chatgptServer(t);
  const key = `not-a-secret-gateway-${randomBytes(8).toString("hex")}`;
  const saved = await api("PUT", "/settings/model-gateway", { base_url: `${openai.url}/v1`, api_key: key, models: { default: "gpt-6.1-sol" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const { view } = await end(await start("conn-ok"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(openai.tokens(), ["a"]);
  absent(handed(), "what the run's process was handed", [key]);

  const other = await api("POST", "/agents", agent("gateway", { harness: "codex", model: "agent-model/gpt-6.1-sol" }));
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const run = await whenFree(() => api("POST", "/agents/gateway/runs", { input: { content: "Do the task." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal((await end(run.body.run_id)).view.status, "completed");
  assert.deepEqual(openai.tokens(), ["a", `Bearer ${key}`]);
  assert.ok(handed().includes(key), "positive control: a run on the gateway is handed its key");
});

test("a start on a ChatGPT login is refused by its code for another harness, another model or none; and a Claude login on Codex as before; nothing is asked or written", { timeout: 120_000 }, async (t) => {
  const { api, post, host, openai } = await chatgptServer(t, { env: { OPENAI_API_KEY: "not-a-secret", ANTHROPIC_API_KEY: "not-a-secret" } });
  for (const [id, definition] of [["keyed", { harness: "codex", model: "openai/gpt-6.1-sol" }], ["plain", { harness: "codex" }], ["claude", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }], ["pi", { harness: "pi", model: MODEL }]]) {
    const saved = await api("POST", "/agents", agent(id, definition));
    assert.equal(saved.status, 201, `${id}: ${JSON.stringify(saved.body)}`);
  }
  const refusals = async (id, body) => {
    const refused = await post("conn-ok", body, id);
    assert.equal(refused.status, 422, `${id}: ${JSON.stringify(refused.body)}`);
    assert.ok(refused.body.error.fields.every((field) => field.field === "model_access"), JSON.stringify(refused.body.error.fields));
    return refused.body.error.fields.map((field) => field.code);
  };
  assert.deepEqual(await refusals("keyed"), ["model_access_model"]);
  assert.deepEqual(await refusals("plain"), ["model_access_model"]);
  assert.deepEqual(await refusals("claude"), ["model_access_harness", "model_access_model"]);
  assert.deepEqual(await refusals("pi"), ["model_access_harness"]);
  assert.deepEqual(await refusals("keyed", { model_access: { kind: "host_login", provider: "claude", connection_id: "conn-ok", generation: 5 } }), ["model_access_harness", "model_access_model"]);
  assert.deepEqual((await api("GET", "/runs")).body.runs, []);
  assert.deepEqual(host.asks, []);
  assert.deepEqual(openai.requests, []);
});
