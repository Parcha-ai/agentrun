// POST /v2/scripts (remote-script.ts): a backend in front of this server runs a script in this server's jail, and answers
// each call the script makes itself. The answer is a stream of lines: the script's id, each call as the script makes it,
// and its end. Each call is answered with POST /v2/scripts/{id}/answers; DELETE /v2/scripts/{id}, or the stream's close,
// kills the script. A script runs jailed or not at all.
//
// Against the real jail where AGENTRUN_SCRIPT_JAIL_PATH names a built agentrun-jail (CI's jailed codemode job), else a
// stand-in that runs the script host as the jail would exec it, unconfined: the routes, the stream and the kill are the
// same either way; the jail's own confinement is script-jail.test.mjs's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { until } from "./runner-support.mjs";
import { clientOwnerSession, serve, serverLog } from "./support.mjs";

const { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } = await import("../dist/runner/script-jail.js");
const { MAX_SCRIPTS } = await import("../dist/mcp-code.js");
const { ANSWER_BODY_MAX, ANSWERS_MAX, SCRIPTS_PER_WORKSPACE } = await import("../dist/remote-script.js");

const LINUX = process.platform === "linux";
const OPERATOR = randomBytes(24).toString("hex");
const WORKSPACE = "org:acme";
const was = { mode: process.env[SCRIPT_JAIL_ENV], path: process.env[SCRIPT_JAIL_PATH_ENV] };
const dir = mkdtempSync(join(tmpdir(), "remote-script-test-"));
/** The jail: the real one when the environment names it, else a stand-in that skips the jail's own arguments and execs
 *  what follows `--`, as the real one does once it has confined itself. */
const JAIL = was.path || join(dir, "jail");

before(() => {
  if (was.path) return;
  writeFileSync(JAIL, '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  chmodSync(JAIL, 0o755);
});
const jailed = () => {
  process.env[SCRIPT_JAIL_ENV] = "required";
  process.env[SCRIPT_JAIL_PATH_ENV] = JAIL;
};
afterEach(() => {
  for (const [name, value] of [[SCRIPT_JAIL_ENV, was.mode], [SCRIPT_JAIL_PATH_ENV, was.path]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
after(() => {
  keepWarmChild(false);
  rmSync(dir, { recursive: true, force: true });
});

/** An API-only server, as a hosted deployment runs one, its token's every request in a workspace. */
const hosted = (t) => serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }], workspaceTokens: ["ops"] });

const ECHO = { name: "echo", description: "Answers what it is given.", input_schema: { type: "object" } };
const headers = (workspace) => ({ authorization: `Bearer ${OPERATOR}`, "AgentRun-Workspace": workspace });

/** POST /v2/scripts: its refusal ({status, body}), or its stream: the script's id, `next()` the stream's next line (ticks
 *  skipped; undefined at its end) and `close()`, which closes it. */
async function open(server, body, workspace = WORKSPACE) {
  const stop = new AbortController();
  const res = await fetch(`${server.url}/v2/scripts`, { method: "POST", headers: { ...headers(workspace), "content-type": "application/json" }, body: JSON.stringify(body), signal: stop.signal });
  if (!String(res.headers.get("content-type")).startsWith("application/x-ndjson")) {
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json ?? text };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let held = "";
  const next = async () => {
    for (;;) {
      const newline = held.indexOf("\n");
      if (newline >= 0) {
        const line = JSON.parse(held.slice(0, newline));
        held = held.slice(newline + 1);
        if (line.t !== "tick") return line;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      held += decoder.decode(value, { stream: true });
    }
  };
  const first = await next();
  assert.equal(first?.t, "script", JSON.stringify(first));
  return { status: res.status, id: first.id, next, close: () => stop.abort() };
}

/** POST /v2/scripts/{id}/answers with `body` (a string sent as it is). */
async function answer(server, id, body, workspace = WORKSPACE) {
  const res = await fetch(`${server.url}/v2/scripts/${encodeURIComponent(id)}/answers`, { method: "POST", headers: { ...headers(workspace), "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json ?? text };
}

const stopScript = (server, id, workspace = WORKSPACE) => fetch(`${server.url}/v2/scripts/${encodeURIComponent(id)}`, { method: "DELETE", headers: headers(workspace) });

/** This process's children that are a script host, by pid. */
function hosts() {
  return readdirSync(`/proc/${process.pid}/task`)
    .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((arg) => arg.endsWith("/script-host.js"));
      } catch {
        return false;
      }
    })
    .map(Number);
}

/** Whether process `pid` runs (not a zombie). */
function running(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

test("a script is refused (503 script_jail_off) unless AGENTRUN_SCRIPT_JAIL is required: none runs out of the jail", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  const server = await hosted(t);
  for (const mode of [undefined, "off"]) {
    if (mode === undefined) delete process.env[SCRIPT_JAIL_ENV];
    else process.env[SCRIPT_JAIL_ENV] = mode;
    const refused = await open(server, { code: "return 1;", calls: [ECHO] });
    assert.deepEqual([refused.status, refused.body?.error?.code], [503, "script_jail_off"], JSON.stringify(refused.body));
    assert.deepEqual(hosts(), [], "no script host was started");
  }
});

test("a script's call comes out on its stream, and its answer, posted, is what the script reads; the script's end is the stream's last line", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: 'const got = await tools.echo({ word: "hi" });\nlet failed;\ntry { await tools.echo({ word: "no" }); } catch (error) { failed = error.message; }\nreturn `${got.said}|${failed}`;', calls: [ECHO] });
  assert.equal(script.status, 200);
  assert.match(script.id, /^scr_[A-Za-z0-9_-]{22,}$/);
  assert.deepEqual(await script.next(), { t: "call", n: 1, name: "echo", args: { word: "hi" } });
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: { said: "hi back" } })).status, 204);
  assert.deepEqual(await script.next(), { t: "call", n: 2, name: "echo", args: { word: "no" } });
  assert.equal((await answer(server, script.id, { n: 2, ok: false, message: "echo refused it" })).status, 204);
  const end = await script.next();
  assert.equal(end.t, "end", JSON.stringify(end));
  assert.equal(end.is_error, undefined, end.text);
  assert.equal(end.text, "hi back|echo refused it");
  assert.equal(await script.next(), undefined, "the stream ends after its end line");
  // An ended script is gone: its id is no script's.
  assert.equal((await answer(server, script.id, { n: 3, ok: true, value: 1 })).status, 404);
});

test("a script's concurrent calls are all on its stream before any is answered, and each answer goes to its own call, in whatever order", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: "const [a, b] = await Promise.all([tools.echo({ i: 1 }), tools.echo({ i: 2 })]);\nreturn `${a.i}-${b.i}`;", calls: [ECHO] });
  const calls = [await script.next(), await script.next()];
  assert.deepEqual(calls.map((call) => [call.t, call.n, call.args.i]).sort(), [["call", 1, 1], ["call", 2, 2]]);
  assert.equal((await answer(server, script.id, { n: 2, ok: true, value: { i: 20 } })).status, 204);
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: { i: 10 } })).status, 204);
  const end = await script.next();
  assert.deepEqual([end.t, end.text], ["end", "10-20"]);
});

test("an answer to a call the script did not make, or to one already answered, is 409 and changes nothing", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: 'const first = await tools.echo({});\nconst second = await tools.echo({});\nreturn `${first}${second}`;', calls: [ECHO] });
  assert.equal((await script.next()).n, 1);
  const unasked = await answer(server, script.id, { n: 7, ok: true, value: "x" });
  assert.deepEqual([unasked.status, unasked.body?.error?.code], [409, "script_call_unasked"], JSON.stringify(unasked.body));
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: "a" })).status, 204);
  const again = await answer(server, script.id, { n: 1, ok: true, value: "z" });
  assert.deepEqual([again.status, again.body?.error?.code], [409, "script_call_unasked"], JSON.stringify(again.body));
  assert.equal((await script.next()).n, 2);
  assert.equal((await answer(server, script.id, { n: 2, ok: true, value: "b" })).status, 204);
  assert.deepEqual(await script.next(), { t: "end", text: "ab", structured: "ab" });
});

test("another workspace's request names no script by its id (404): it neither answers nor stops it", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: "return (await tools.echo({})).v;", calls: [ECHO] });
  assert.equal((await script.next()).n, 1);
  const answered = await answer(server, script.id, { n: 1, ok: true, value: { v: "theirs" } }, "org:other");
  assert.deepEqual([answered.status, answered.body?.error?.code], [404, "not_found"], JSON.stringify(answered.body));
  assert.equal((await stopScript(server, script.id, "org:other")).status, 404);
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: { v: "ours" } })).status, 204);
  assert.deepEqual(await script.next(), { t: "end", text: "ours", structured: "ours" });
});

test("a stream's close kills its script's child, and no process of it is left; DELETE kills one too, its stream ending in words", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  keepWarmChild(false);
  t.after(() => keepWarmChild(true));
  const server = await hosted(t);
  const script = await open(server, { code: "await tools.echo({});\nreturn 1;", calls: [ECHO] });
  assert.equal((await script.next()).n, 1);
  const children = hosts();
  assert.equal(children.length, 1, `one script host while the script waits: ${children}`);
  script.close();
  await until(() => children.every((pid) => !running(pid)), "the script's child is gone", 10_000);
  await until(async () => (await answer(server, script.id, { n: 1, ok: true, value: 1 })).status === 404, "the script is gone", 10_000);
  assert.deepEqual(hosts(), [], "no script host is left");

  const stopped = await open(server, { code: "await tools.echo({});\nreturn 1;", calls: [ECHO] });
  assert.equal((await stopped.next()).n, 1);
  const its = hosts();
  assert.equal((await stopScript(server, stopped.id)).status, 204);
  const end = await stopped.next();
  assert.deepEqual([end.t, end.is_error], ["end", true]);
  assert.match(end.text, /stopped/);
  await until(() => its.every((pid) => !running(pid)), "the stopped script's child is gone", 10_000);
  assert.equal((await stopScript(server, stopped.id)).status, 404, "a stopped script is gone: its id is no script's");
});

test("past MAX_SCRIPTS scripts at once, or past the most a workspace runs at once, a script is refused 429 too_many_scripts", { skip: !LINUX && "a jail is Linux's", timeout: 180_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const waiting = { code: "await tools.echo({});\nreturn 1;", calls: [ECHO] };
  const open_ = [];
  t.after(() => {
    for (const one of open_) one.close();
  });
  const workspaces = Math.ceil(MAX_SCRIPTS / SCRIPTS_PER_WORKSPACE);
  for (let w = 0; w < workspaces; w += 1) {
    for (let i = 0; i < SCRIPTS_PER_WORKSPACE && open_.length < MAX_SCRIPTS; i += 1) {
      const one = await open(server, waiting, `org:w${w}`);
      assert.equal(one.status, 200, JSON.stringify(one.body));
      open_.push(one);
    }
  }
  const past = await open(server, waiting, "org:another");
  assert.deepEqual([past.status, past.body?.error?.code], [429, "too_many_scripts"], JSON.stringify(past.body));
  const ownMost = await open(server, waiting, "org:w0");
  assert.deepEqual([ownMost.status, ownMost.body?.error?.code], [429, "too_many_scripts"], JSON.stringify(ownMost.body));
  // A script's place frees once it ends: its stream's close.
  open_.shift().close();
  await until(async () => {
    const one = await open(server, waiting, "org:another");
    if (one.status !== 200) return false;
    open_.push(one);
    return true;
  }, "a place is free once a script ends", 10_000);
});

test("a script past its time ends with its end line, in words, its unanswered call left", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: "await tools.echo({});\nreturn 1;", calls: [ECHO], ms: 4000 });
  assert.equal((await script.next()).n, 1);
  const end = await script.next();
  assert.deepEqual([end.t, end.is_error], ["end", true], JSON.stringify(end));
  assert.match(end.text, /ran past 4000 ms/);
  assert.equal(await script.next(), undefined);
});

test(`an answer over ${ANSWER_BODY_MAX} bytes is refused 413, and the script still waits on its call`, { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: "return (await tools.echo({})).length;", calls: [ECHO] });
  assert.equal((await script.next()).n, 1);
  const big = await answer(server, script.id, JSON.stringify({ n: 1, ok: true, value: "x".repeat(ANSWER_BODY_MAX) }));
  assert.deepEqual([big.status, big.body?.error?.code], [413, "payload_too_large"], JSON.stringify(big.body).slice(0, 300));
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: "x".repeat(1000) })).status, 204);
  assert.deepEqual(await script.next(), { t: "end", text: "1000", structured: 1000 });
});

test(`a script's answers past ${ANSWERS_MAX} bytes in all stop it: the answer that passes it is 413, the stream ends in words, and the id is gone`, { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  // The script keeps none of what it reads: the bound is on what this server holds of its answers, not the script's.
  const script = await open(server, { code: "let total = 0;\nfor (let i = 0; i < 100; i++) total += (await tools.echo({ i })).length;\nreturn total;", calls: [ECHO] });
  const value = "x".repeat(ANSWER_BODY_MAX - 1024);
  const each = Buffer.byteLength(JSON.stringify({ n: 1, ok: true, value }));
  const taken = Math.floor(ANSWERS_MAX / each);
  for (let n = 1; n <= taken; n++) {
    assert.equal((await script.next())?.n, n);
    assert.equal((await answer(server, script.id, JSON.stringify({ n, ok: true, value }))).status, 204, `answer ${n}`);
  }
  assert.equal((await script.next())?.n, taken + 1);
  const over = await answer(server, script.id, JSON.stringify({ n: taken + 1, ok: true, value }));
  assert.deepEqual([over.status, over.body?.error?.code], [413, "payload_too_large"], JSON.stringify(over.body).slice(0, 300));
  const end = await script.next();
  assert.deepEqual([end?.t, end?.is_error], ["end", true], JSON.stringify(end).slice(0, 300));
  assert.match(end.text, new RegExp(`answers passed ${ANSWERS_MAX} bytes`));
  assert.equal(await script.next(), undefined);
  assert.equal((await answer(server, script.id, { n: taken + 2, ok: true, value: 1 })).status, 404);
});

test("a call named for one of the engine's own tools (codemode, tools_call, tools_search) is refused 422 before any script runs", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  for (const name of ["codemode", "tools_call", "tools_search"]) {
    const refused = await open(server, { code: `return await tools.${name}({});`, calls: [ECHO, { name }] });
    assert.equal(refused.status, 422, `${name}: ${JSON.stringify(refused.body)}`);
    assert.deepEqual(refused.body?.error?.fields?.map((field) => [field.field, field.reason]), [["calls[1].name", "not_allowed"]], JSON.stringify(refused.body));
  }
});

test("a binding that is a word JavaScript or Python keeps for itself is refused 422 before any script runs, and an ordinary one runs", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  for (const [binding, language] of [["await", "javascript"], ["const", "javascript"], ["yield", "javascript"], ["def", "python"], ["lambda", "python"], ["class", "python"]]) {
    const refused = await open(server, { code: language === "python" ? "1" : "return 1;", language, binding, calls: [ECHO] });
    assert.equal(refused.status, 422, `${binding}: ${JSON.stringify(refused.body)}`);
    assert.deepEqual(refused.body?.error?.fields?.map((field) => field.field), ["binding"], JSON.stringify(refused.body));
  }
  const script = await open(server, { code: "return typeof computers.echo;", binding: "computers", calls: [ECHO] });
  assert.deepEqual(await script.next(), { t: "end", text: "function", structured: "function" });
});

test("an answer's images each fill one {type: \"image\"} entry of its value that has no data; one with more images than such entries is refused 422, the call still waiting", { skip: !LINUX && "a jail is Linux's", timeout: 120_000 }, async (t) => {
  jailed();
  const server = await hosted(t);
  const script = await open(server, { code: "const got = await tools.echo({});\nreturn `${got.shot.type}:${got.shot.data}:${got.shot.mimeType}`;", calls: [ECHO] });
  assert.equal((await script.next()).n, 1);
  const pixels = Buffer.from("not really a png").toString("base64");
  for (const value of [undefined, { said: "no place for it" }, { shot: { type: "image", data: "already-here" } }]) {
    const lost = await answer(server, script.id, { n: 1, ok: true, ...(value === undefined ? {} : { value }), images: [{ data: pixels, mime_type: "image/png" }] });
    assert.equal(lost.status, 422, JSON.stringify(lost.body));
    assert.deepEqual(lost.body?.error?.fields?.map((field) => field.field), ["images"], JSON.stringify(lost.body));
  }
  assert.equal((await answer(server, script.id, { n: 1, ok: true, value: { shot: { type: "image" } }, images: [{ data: pixels, mime_type: "image/png" }] })).status, 204);
  const end = await script.next();
  assert.deepEqual([end.t, end.text], ["end", `image:${pixels}:image/png`], JSON.stringify(end));
});

// The HTTP contract before the three operations reach the script engine. Use a fixed request id to
// compare the full refusal, including its field order, without rewriting a response.
const refused = (code, message, extra) =>
  JSON.stringify({ error: { code, message, retryable: false, request_id: "script", ...extra } });
const gone = refused("not_found", "No script here has this id: it ended, or it was never started here.");
const backendOnly = refused("forbidden", "A script is a backend's: it takes this server's own token (AGENTRUN_TOKENS), sent for no person (no AgentRun-Caller). A key made in the console and the console's session are refused.");

function noToken(text) {
  assert.ok(!text.includes(OPERATOR), "the script token must stay private");
}

function scriptRequests(t, { url }, hidden = []) {
  const messages = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  const log = serverLog(t);
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  t.after(() => {
    process.off("warning", warning);
    const recorded = log.text() + messages.join("\n") + errors.mock.calls.map((c) => c.this.message).join("\n");
    noToken(recorded);
    for (const value of hidden) assert.ok(!recorded.includes(value), "a fixture value reached the log");
  });
  return async (method, path, body, auth = headers(WORKSPACE)) => {
    const response = await fetch(url + "/v2/scripts" + path, {
      method,
      headers: { ...auth, "x-request-id": "script", "content-type": "application/json" },
      body,
    });
    const returned = JSON.stringify([...response.headers]);
    noToken(returned);
    for (const value of hidden) assert.ok(!returned.includes(value), "a fixture value reached a header");
    assert.equal(response.headers.get("x-request-id"), "script");
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response;
  };
}

async function checkReply(response, status, expected) {
  const text = await response.text();
  noToken(text);
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("content-type"), status === 204 ? null : "application/json");
  assert.equal(text, expected);
}

test("script HTTP: admission comes before a body read or script lookup on all three routes", async (t) => {
  const request = scriptRequests(t, await hosted(t));
  const unauthenticated = refused("unauthenticated", "this route needs Authorization: Bearer <the token in the data directory>");
  const caller = { ...headers(WORKSPACE), "AgentRun-Caller": "reader" };
  for (const [method, path] of [["POST", ""], ["POST", "/absent/answers"], ["DELETE", "/absent"]]) {
    const missing = await request(method, path, "{", {});
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    await checkReply(missing, 401, unauthenticated);
    await checkReply(await request(method, path, "{", caller), 403, backendOnly);
  }
  const malformed = refused("bad_request", "the body is not JSON");
  await checkReply(await request("POST", "", "{"), 400, malformed);
  await checkReply(await request("POST", "/absent/answers", "{"), 400, malformed);
  await checkReply(await request("DELETE", "/absent", "{"), 404, gone);
});

test("script HTTP: the owner's session and a key it created are distinct from the unscoped backend", async (t) => {
  const server = await serve(t, { runner: false, accounts: true, openSetup: true, token: OPERATOR });
  const owner = await clientOwnerSession(server);
  const made = await fetch(server.baseUrl + "/settings/api-keys", {
    method: "POST",
    headers: { ...owner, "content-type": "application/json" },
    body: JSON.stringify({ name: "script fixture" }),
  });
  assert.equal(made.status, 201);
  const { api_key } = await made.json();
  assert.ok(api_key);
  const request = scriptRequests(t, server, [owner.cookie, api_key]);
  const key = { authorization: "Bearer " + api_key };
  for (const auth of [owner, key]) {
    for (const [method, path] of [["POST", ""], ["POST", "/absent/answers"], ["DELETE", "/absent"]]) {
      const response = await request(method, path, "{", auth);
      const text = await response.text();
      assert.ok(!text.includes(api_key) && !text.includes(owner.cookie));
      assert.equal(response.status, 403);
      assert.equal(text, backendOnly);
    }
  }
  const backend = { authorization: "Bearer " + OPERATOR };
  await checkReply(await request("POST", "", "{", backend), 400, refused("bad_request", "the body is not JSON"));
  await checkReply(await request("POST", "/absent/answers", "{}", backend), 404, gone);
  await checkReply(await request("DELETE", "/absent", "{", backend), 404, gone);
});

test("script HTTP: start and answer accept different body sizes, including the last byte", async (t) => {
  const request = scriptRequests(t, await hosted(t));
  // A JSON array gets as far as the object check without starting anything. A valid object for
  // an absent script gets as far as its lookup. The same bytes plus one space must fail sooner.
  for (const [path, limit, json, status, expected] of [
    ["", 1_048_576, "[]", 400, refused("bad_request", "the body is not a JSON object")],
    ["/absent/answers", 4_194_304, "{}", 404, gone],
  ]) {
    const body = json.padEnd(limit);
    await checkReply(await request("POST", path, body), status, expected);
    const over = refused("payload_too_large", "the body is over " + limit + " bytes", { details: { limit: "max_body_bytes" } });
    await checkReply(await request("POST", path, body + " "), 413, over);
  }
});

// Keep each newline, even if a read splits a line or delivers several. A tick can arrive while
// waiting for an answer. Check its bytes and take the next non-tick line for the trace.
async function* scriptLines(response) {
  let buffered = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffered += chunk;
    for (let end; (end = buffered.indexOf("\n")) >= 0;) {
      const line = buffered.slice(0, end + 1);
      buffered = buffered.slice(end + 1);
      noToken(line);
      if (line !== '{"t":"tick"}\n') yield line;
    }
  }
  assert.equal(buffered, "", "the last line also ends in a newline");
}

for (const action of ["answer", "stop"]) {
  test("script HTTP: " + action + " in the original workspace finishes the stream once", { skip: !LINUX, timeout: 120_000 }, async (t) => {
    jailed();
    const request = scriptRequests(t, await hosted(t));
    const body = JSON.stringify({ code: 'return await tools.echo({ word: "hi" });', calls: [ECHO] });
    const response = await request("POST", "", body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/x-ndjson");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const lines = scriptLines(response);
    try {
      const first = (await lines.next()).value;
      const { id } = JSON.parse(first);
      assert.match(id, /^scr_[A-Za-z0-9_-]{22}$/);
      assert.equal(first, JSON.stringify({ t: "script", id }) + "\n");
      assert.equal((await lines.next()).value, '{"t":"call","n":1,"name":"echo","args":{"word":"hi"}}\n');

      const post = "/" + id + "/answers";
      const del = "/" + id;
      const reply = JSON.stringify({ n: 1, ok: true, value: "hello" });
      const other = headers("org:other");
      await checkReply(await request("POST", post, reply, other), 404, gone);
      await checkReply(await request("DELETE", del, undefined, other), 404, gone);

      if (action === "answer") {
        await checkReply(await request("POST", post, reply), 204, "");
        assert.equal((await lines.next()).value, '{"t":"end","text":"hello","structured":"hello"}\n');
      } else {
        await checkReply(await request("DELETE", del, "{"), 204, "");
        const text = "The script was stopped (DELETE /v2/scripts/" + id + "): nothing more of it runs, and a call it made that is still out gets no use of its answer.";
        assert.equal((await lines.next()).value, JSON.stringify({ t: "end", text, is_error: true }) + "\n");
      }
      assert.deepEqual(await lines.next(), { done: true, value: undefined });
      await checkReply(await request("POST", post, reply), 404, gone);
      await checkReply(await request("DELETE", del), 404, gone);
    } finally {
      await lines.return();
    }
  });
}
