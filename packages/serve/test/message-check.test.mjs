// The message check (message-check.ts, messagecheck/1): on a server with a launch hook and AGENTRUN_MESSAGE_CHECK=1, a
// person's message is put to the hook's host before it is written, signed as the hook's other asks are. Every turn a
// Codex client sends on a run's session is asked, and every POST /runs/{id}/messages a console key or session sends; a
// server token's message never is. A refusal is 403 message_refused in the host's words; an answer that never comes, or
// one that is not a verdict, is 503 unavailable (message_check_unanswered); nothing is written either way. A member's
// attach (a person a server token names, whose role is not owner or staff) is refused on a server with a launch hook
// unless the check is on and its host answers a probe. With no switch, nothing changes. The Codex stand-in and a model
// gateway on loopback; no key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { agent, call, client, cookieOf, scratch, serve, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { putAgentAttach } from "../dist/agent-attach.js";
import { launchBody } from "../dist/run-launch.js";

const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { messageCheckFrom, MESSAGE_CHECK_PROBE_CACHE_MS } = await import("../dist/message-check.js");

const json = { "content-type": "application/json" };
const answer = (res, status, body) => res.writeHead(status, json).end(JSON.stringify(body));
const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const checks = (hook) => hook.got.filter(({ sent }) => sent.kind === "message_check");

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

/** A server whose launch hook's host answers each message check with `host(sent)` ({ status, body }, or none to never
 *  answer), checked (`check`) or not, a Codex agent `coder` on the stand-in. `bound`: how long an ask may wait. */
async function checkedServe(t, { host = () => ({ status: 200, body: { verdict: "allow" } }), check = true, bound, more = {} } = {}) {
  const gw = await gateway(t);
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" }, attachGraceMs: 2_000 }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const secret = mintSecret();
  const hook = await hookServer(t, (res, sent) => {
    const said = sent.kind === "message_check" ? host(sent) : { status: 200, body: {} };
    if (said) answer(res, said.status, said.body);
  });
  const launchHook = { url: hook.url, secret, ...(bound ? { bound: () => AbortSignal.timeout(bound) } : {}) };
  const server = await serve(t, { faux: undefined, launchHook, ...(check ? { messageCheck: true } : {}), ...more });
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { ...server, gw, hook, secret };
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
    assert.deepEqual((await server.api("GET", "/capabilities")).body.message_guard, { mode: "gate" }, "capabilities say the check is on");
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

test("with no switch the launch hook's host is never asked: a TUI turn and a console key's message are written as before, and capabilities say false", { timeout: 240_000 }, async (t) => {
  const server = await checkedServe(t, { check: false, more: { accounts: true, openSetup: true }, host: () => ({ status: 200, body: { verdict: "refuse" } }) });
  assert.deepEqual((await server.api("GET", "/capabilities")).body.message_guard, { mode: "off" });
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

// The attach route's member gate, on a server with a launch hook and no runner: a loopback session handed over in the
// run's runner's place.

const team = "org:team.one";

/** An API-only server with a launch hook whose host answers each check (the attach's probe among them) with
 *  `host(sent)`, checked (`check`) or not, and run `run-a` of a Codex agent with its session handed over. */
async function gateServer(t, { check, host = () => ({ status: 200, body: { verdict: "allow" } }) }) {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64") }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_SERVE_HARNESSES"]);
  const scoped = randomBytes(32).toString("base64url");
  const hook = await hookServer(t, (res, sent) => {
    const said = host(sent);
    if (said) answer(res, said.status, said.body);
  });
  const server = await serve(t, { runner: false, apiOnly: true, workspaceTokens: ["scoped"], tokens: [{ id: "scoped", token: scoped }], launchHook: { url: hook.url, secret: mintSecret(), bound: () => AbortSignal.timeout(1_000) }, ...(check ? { messageCheck: true } : {}) });
  const { store, url } = server;
  await store.agents.create({ id: "coder", name: "Coder", workspace: team }, { id: "codex-rev", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-a", agentId: "coder", revisionId: "codex-rev", workspace: team }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" } }) });
  const claim = await store.claim("run-a", "runner", { leaseMs: 60_000 });
  const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(session, "listening");
  t.after(() => session.close());
  const told = [];
  session.on("connection", (peer, req) => (told.push(req.headers["agentrun-caller"]), peer.on("message", (bytes) => peer.send(bytes))));
  assert.equal(await putAgentAttach(store, key, claim, { cli: "codex", port: session.address().port, token: randomBytes(32).toString("base64url") }), true);
  /** The route's answer to `headers`' attach: 101 and an echo, or its refusal's status. */
  const attachAs = (headers) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/run-a/attach/codex`, { headers: { authorization: `Bearer ${scoped}`, "AgentRun-Workspace": team, ...headers }, handshakeTimeout: 10_000 });
    t.after(() => ws.terminate());
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send("hello");
      ws.once("message", () => (ws.close(), resolve(101)));
    });
    ws.once("unexpected-response", (_req, res) => text(res).then(() => resolve(res.statusCode), reject));
  });
  return { hook, attachAs, told };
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
