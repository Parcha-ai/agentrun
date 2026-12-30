// `runs start` with or without --wait: every start carries an Idempotency-Key (--idempotency-key's, else one made for
// the command, none for a trigger firing's), and a start that fails names it on stderr. A gateway's 5xx with no AgentRun
// error (a CDN's 520 page) is printed as this CLI's `unavailable`, retryable, with the edge's request id, and a keyed
// start rides it out. --wait waits at the concurrency limit for a free slot. --attach uploads local files in one request
// each and names them in the start's file_ids. And files upload sends the --body-type its help allows. The CLI runs on a
// clock 100 times the wall's (fast-clock-preload.mjs), as does this file, so minutes of waiting take a second or two.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wallTimeout } from "node:timers";
import { fastClock } from "../../client/test/fast-clock.mjs";
import { keptEnv, scratch } from "./support.mjs";

const SPEED = 100;
const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const PRELOAD = new URL("../../client/test/fast-clock-preload.mjs", import.meta.url).href;
const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key", FAST_CLOCK_SPEED: String(SPEED) };
const BODY = JSON.stringify({ input: { content: "What is the answer?" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keyLine = (key) => `This start's Idempotency-Key is ${key}: send it again with --idempotency-key ${key}`;
const ACCEPTED = [202, { run_id: "r1", status: "queued", state: "working", poll_after_ms: 10 }];
const CF_PAGE = '<!DOCTYPE html><html><head><title>api.example | 520: Web server is returning an unknown error</title></head><body>Cloudflare</body></html>';

/** An `answer` of `scripted` that closes the connection before any answer. */
const DROP = [0];

/** A loopback server, under a random path prefix, that answers each request with `answer(request, n)` ([status, body,
 *  headers]; a string body goes as text/html, any other as JSON; DROP closes the connection unanswered), `n` the
 *  request's place from 0. Run r1 has completed, for a --wait. `requests` lists each: method, path, Idempotency-Key,
 *  content type, body and when it came. */
async function scripted(t, answer) {
  const requests = [];
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url.slice(prefix.length + 3);
      const json = (status, body, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
      const route = path.split("?")[0];
      if (route === "/runs/r1/timeline") {
        const rows = [{ id: "0:e1", seq: 1, kind: "final_answer", summary: "42.", text: "42.", timestamp: "2026-11-28T12:00:00.000Z", created_at: "2026-11-28T12:00:00.000Z" }];
        return void json(200, { run_id: "r1", status: "completed", state: "idle", reset: true, rows, drop: [], next_after: 10, unchanged: false, has_more: false, final: true, cost: { usd: null, basis: "unpriced" }, poll_after_ms: 10 });
      }
      if (route === "/runs/r1") return void json(200, { run_id: "r1", status: "completed", state: "idle", result: { final_answer: "42." }, pending: null });
      const request = { method: req.method, path, key: req.headers["idempotency-key"], type: req.headers["content-type"], body: Buffer.concat(chunks), at: Date.now() };
      requests.push(request);
      const [status, body, headers = {}] = answer(request, requests.length - 1, requests);
      if (status === 0) return void req.socket.destroy();
      if (typeof body === "string") return void res.writeHead(status, { "content-type": "text/html", ...headers }).end(body);
      json(status, body, headers);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, requests };
}

/** The CLI in a child process on the fast clock, `env` added to its environment: `{ code, out, err }`. Killed after 30 s
 *  of the wall, a guard. */
const cli = (args, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...ENV, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const timer = wallTimeout(() => child.kill("SIGKILL"), 30_000);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.once("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
});

/** The error JSON a refusal printed: stderr's first line that parses as one. */
const errorOf = (err) => err.split("\n").map((line) => {
  try {
    return JSON.parse(line).error;
  } catch {
    return undefined;
  }
}).find(Boolean);

test("runs start makes an Idempotency-Key for each command, names it on stderr when the start fails, sends --idempotency-key's as given, and makes none for a trigger firing", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const refused = await scripted(t, () => [422, { error: { code: "input_invalid", message: "The input is not valid.", retryable: false } }]);
  const first = await cli(["runs", "start", "a1", "--body", BODY, "--base-url", refused.base]);
  const second = await cli(["runs", "start", "a1", "--body", BODY, "--base-url", refused.base]);
  const [one, two] = refused.requests.map((request) => request.key);
  assert.match(one ?? "", UUID, "a key made for the start");
  assert.match(two ?? "", UUID);
  assert.notEqual(one, two, "one key for each command, never one shared");
  assert.notEqual(first.code, 0);
  assert.equal(errorOf(first.err)?.code, "input_invalid", "the server's error first, whole");
  assert.ok(first.err.includes(keyLine(one)), first.err);
  assert.ok(second.err.includes(keyLine(two)), second.err);
  const given = await cli(["runs", "start", "a1", "--body", BODY, "--idempotency-key", "k-given-9", "--base-url", refused.base]);
  assert.equal(refused.requests.at(-1).key, "k-given-9");
  assert.ok(given.err.includes(keyLine("k-given-9")), given.err);
  const firing = JSON.stringify({ input: { content: "What is the answer?" }, trigger_firing: { trigger_id: "trg_1", firing_id: "fir_7" } });
  await cli(["runs", "start", "a1", "--body", firing, "--base-url", refused.base]);
  assert.equal(refused.requests.at(-1).key, undefined, "a trigger firing's start takes no key: the firing is its key");

  const accepted = await scripted(t, () => ACCEPTED);
  const done = await cli(["runs", "start", "a1", "--body", BODY, "--base-url", accepted.base]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).run_id, "r1");
  assert.match(accepted.requests[0].key ?? "", UUID);
  assert.ok(!done.err.includes("Idempotency-Key"), `a start that succeeds names no key: ${done.err}`);
});

test("a gateway's 5xx with no AgentRun error (a Cloudflare 520 page) is `unavailable`, retryable, with the edge's request id, the page never printed; a keyed start rides it out, a write with no key and a GET are answered at once", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const down = (headers) => (request, n, all) => (request.at - all[0].at < 20_000 ? [520, CF_PAGE, headers] : request.method === "GET" ? [200, { agents: [], next_cursor: null }] : request.path === "/agents" ? [201, { agent_id: "a1" }] : ACCEPTED);
  const write = await scripted(t, down({ "cf-ray": "8f1e2d3c4b5a6978-IAD" }));
  const once = await cli(["agents", "create", "--body", "{}", "--base-url", write.base]);
  assert.equal(once.code, 1, once.err);
  assert.equal(write.requests.length, 1, "a write with no key is sent once");
  assert.ok(!once.err.includes("<html") && !once.err.includes("Cloudflare"), `the gateway's page is never printed: ${once.err}`);
  const error = errorOf(once.err);
  assert.deepEqual([error?.code, error?.retryable, error?.request_id, error?.details], ["unavailable", true, "8f1e2d3c4b5a6978-IAD", { reason: "gateway_error", status: 520 }], once.err);

  const named = await scripted(t, () => [502, { message: "Bad gateway" }, { "x-request-id": "req_edge_1", "cf-ray": "8f1e2d3c4b5a6978-IAD" }]);
  const idOf = errorOf((await cli(["agents", "create", "--body", "{}", "--base-url", named.base])).err);
  assert.deepEqual([idOf?.code, idOf?.request_id], ["unavailable", "req_edge_1"], "x-request-id first, a JSON body that holds no AgentRun error is the gateway's too");

  const start = await scripted(t, down({ "cf-ray": "8f1e2d3c4b5a6978-IAD" }));
  const started = await cli(["runs", "start", "a1", "--body", BODY, "--base-url", start.base]);
  assert.equal(started.code, 0, started.err);
  assert.equal(JSON.parse(started.out).run_id, "r1");
  assert.ok(start.requests.length > 1 && start.requests.every((request) => request.key === start.requests[0].key), "sent again under the one key it made");
  assert.ok(start.requests.at(-1).at - start.requests[0].at >= 20_000, "until the gateway answered");

  // Only a request with a key waits a gateway's 5xx out: a GET is answered at once, as the same error.
  const list = await scripted(t, down({}));
  const listed = await cli(["agents", "list", "--base-url", list.base]);
  assert.equal(listed.code, 1, listed.err);
  assert.equal(list.requests.length, 1);
  assert.equal(errorOf(listed.err)?.code, "unavailable");

  // The server's own 5xx keeps its error, as it gave it.
  const own = await scripted(t, () => [500, { error: { code: "internal", message: "Something broke.", retryable: false, request_id: "req_own" } }]);
  const internal = await cli(["agents", "create", "--body", "{}", "--base-url", own.base]);
  assert.deepEqual([errorOf(internal.err)?.code, errorOf(internal.err)?.request_id], ["internal", "req_own"]);
  assert.equal(own.requests.length, 1);
});

test("runs start --wait sends a start the gateway answered 520 again under the same key, and waits for the one run", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await scripted(t, (request, n) => (n < 2 ? [520, CF_PAGE, { "cf-ray": "8f1e2d3c4b5a6978-IAD" }] : ACCEPTED));
  const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).result.final_answer, "42.");
  assert.equal(server.requests.length, 3);
  assert.ok(server.requests.every((request) => request.key === server.requests[0].key), "every try under one key");
  assert.match(done.err, /\(520 gateway_error\)/);
});

test("runs start --wait at the concurrency limit waits for a free slot under its Retry-After and the same key, past 120 s with no --timeout; with --timeout it stops there, exit 1, naming the key", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const full = [429, { error: { code: "rate_limited", message: "Too many runs at once.", retryable: true, details: { reason: "concurrency_limit_exceeded", in_flight: 3, limit: 3 } } }, { "retry-after": "30" }];
  const server = await scripted(t, (request, n, all) => (request.at - all[0].at < 200_000 ? full : ACCEPTED));
  const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).run_id, "r1");
  const starts = server.requests;
  assert.ok(starts.at(-1).at - starts[0].at >= 200_000, "waited past the 120 s a retryable start gets");
  assert.ok(starts.slice(1).every((request, i) => request.at - starts[i].at >= 30_000 - 100), "each wait at least its Retry-After");
  assert.ok(starts.every((request) => request.key === starts[0].key), "every try under one key");
  assert.match(done.err, /At the concurrency limit \(3 of 3 runs in flight\)/);

  const bounded = await scripted(t, () => full);
  const stopped = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--timeout", "100", "--base-url", bounded.base]);
  assert.equal(stopped.code, 1, stopped.err);
  const key = bounded.requests[0].key;
  assert.ok(stopped.err.includes(`--idempotency-key ${key}`), stopped.err);
  assert.ok(bounded.requests.at(-1).at - bounded.requests[0].at < 100_000, "no start sent past --timeout");
});

/** The environment of a CLI whose first pause of `at` ms ends 200 s late, as in a suspended process. */
const asleep = (at) => ({ FAST_CLOCK_SUSPEND_MS: "200000", FAST_CLOCK_SUSPEND_AT: String(at) });
const FULL_5 = [429, { error: { code: "rate_limited", message: "Too many runs at once.", retryable: true, details: { reason: "concurrency_limit_exceeded", in_flight: 3, limit: 3 } } }, { "retry-after": "5" }];
const BUSY_5 = [503, { error: { code: "unavailable", message: "The store is busy.", retryable: true } }, { "retry-after": "5" }];

for (const [what, answer, code] of [["the server refused for now", BUSY_5, "unavailable"], ["the concurrency limit refused", FULL_5, "rate_limited"]]) {
  test(`runs start --wait whose pause ends past --timeout (the process was suspended) sends nothing more after a start ${what}: the refusal and the key, exit 1`, { timeout: 60_000 }, async (t) => {
    const server = await scripted(t, () => answer);
    const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--timeout", "60", "--base-url", server.base], asleep(5_000));
    assert.equal(server.requests.length, 1, `no start was sent after the time was over: ${done.err}`);
    assert.equal(done.code, 1, done.err);
    assert.equal(errorOf(done.err)?.code, code, done.err);
    const last = done.err.trim().split("\n").at(-1);
    const waited = Number(/^The server still had not started the run after (\d+) s \(1 tries\); the run may already be running: /.exec(last)?.[1]);
    assert.ok(waited >= 205, `the pause was slept through: ${done.err}`);
    assert.ok(last.includes(`--idempotency-key ${server.requests[0].key} `), done.err);
    assert.ok(!done.err.includes("did not answer the start"), done.err);
  });
}

test("runs start --wait whose pause after a closed connection ends past its time (the process was suspended) sends nothing more: the closed connection and the key, exit 3", { timeout: 60_000 }, async (t) => {
  for (const bound of [["--timeout", "60"], []]) {
    const server = await scripted(t, () => DROP);
    const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", ...bound, "--base-url", server.base], asleep(500));
    assert.equal(server.requests.length, 1, `no start was sent after the time was over: ${done.err}`);
    assert.equal(done.code, 3, done.err);
    const last = done.err.trim().split("\n").at(-1);
    const waited = Number(/The connection closed before the server answered the start \(\w+\), 1 tries in (\d+) s; the run may already be running: /.exec(last)?.[1]);
    assert.ok(waited >= 200, `the pause was slept through: ${done.err}`);
    assert.ok(last.includes(`--idempotency-key ${server.requests[0].key} `), done.err);
  }
});

test("runs start --wait at the concurrency limit with no --timeout sends the start again after a pause slept through, and waits for the run", { timeout: 60_000 }, async (t) => {
  const server = await scripted(t, (request, n) => (n === 0 ? FULL_5 : ACCEPTED));
  const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--base-url", server.base], asleep(5_000));
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).result.final_answer, "42.");
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1].key, server.requests[0].key);
});

/** The Idempotency-Key an --attach upload carries: a hash of the start's key (or its firing's id), the file's place and its sha256. */
const uploadKey = (seed, i, text) => `attach-${createHash("sha256").update(`${seed}\n${i}\n${createHash("sha256").update(text).digest("hex")}`).digest("hex")}`;

test("runs start --attach uploads each file in one request (its name, its sha256, its bytes, a key of the start's) and adds the file ids after the body's; a refused upload or two files of one name start nothing", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const { dir } = scratch("start-keyed");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "notes.md"), "# Notes\nalpha\n");
  writeFileSync(join(dir, "sub", "data.csv"), "a,b\n1,2\n");
  let files = 0;
  const server = await scripted(t, (request) => (request.path.startsWith("/files?") ? [201, { file: { file_id: `f_${++files}`, status: "ready" }, upload: null }] : ACCEPTED));
  const body = JSON.stringify({ input: { content: "Summarize the files." }, file_ids: ["f_kept"] });
  const done = await cli(["runs", "start", "a1", "--body", body, "--attach", join(dir, "notes.md"), "--attach", join(dir, "sub", "data.csv"), "--idempotency-key", "k-attach", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  const [first, second, start] = server.requests;
  for (const [upload, name, text, i] of [[first, "notes.md", "# Notes\nalpha\n", 0], [second, "data.csv", "a,b\n1,2\n", 1]]) {
    const query = new URL(upload.path, "http://host").searchParams;
    assert.deepEqual([upload.method, query.get("path"), query.get("sha256")], ["POST", name, createHash("sha256").update(text).digest("hex")]);
    assert.equal(upload.type, "application/octet-stream");
    assert.equal(upload.body.toString(), text);
    assert.equal(upload.key, uploadKey("k-attach", i, text), "a key of the start's, so the command sent again uploads nothing twice");
  }
  assert.equal(start.path, "/agents/a1/runs");
  assert.deepEqual(JSON.parse(start.body.toString()), { input: { content: "Summarize the files." }, file_ids: ["f_kept", "f_1", "f_2"] });

  const twice = await cli(["runs", "start", "a1", "--body", BODY, "--attach", join(dir, "notes.md"), "--attach", join(dir, "notes.md"), "--base-url", server.base]);
  assert.equal(twice.code, 2, twice.err);
  assert.match(twice.err, /two files are named notes\.md/);
  const missing = await cli(["runs", "start", "a1", "--body", BODY, "--attach", join(dir, "gone.md"), "--base-url", server.base]);
  assert.equal(missing.code, 2, missing.err);
  assert.equal(server.requests.length, 3, "nothing sent for either");

  // A start key of the server's longest (255) gives an upload key of 71, not one past the bound.
  const long = "k".repeat(255);
  const longest = await cli(["runs", "start", "a1", "--body", BODY, "--attach", join(dir, "notes.md"), "--idempotency-key", long, "--base-url", server.base]);
  assert.equal(longest.code, 0, longest.err);
  assert.deepEqual(server.requests.slice(3).map((request) => request.key), [uploadKey(long, 0, "# Notes\nalpha\n"), long]);
  assert.equal(server.requests[3].key.length, 71);

  // A trigger firing's start takes no key, its firing being one; its uploads are keyed by the firing, the same each time.
  const fired = JSON.stringify({ input: { content: "Summarize the files." }, trigger_firing: { trigger_id: "trg_1", firing_id: `fir_${"a".repeat(32)}` } });
  for (let n = 0; n < 2; n++) {
    const again = await cli(["runs", "start", "a1", "--body", fired, "--attach", join(dir, "notes.md"), "--base-url", server.base]);
    assert.equal(again.code, 0, again.err);
  }
  const firing = server.requests.slice(5);
  assert.deepEqual(firing.map((request) => [request.path.split("?")[0], request.key]), [0, 1].flatMap(() => [["/files", uploadKey(`firing fir_${"a".repeat(32)}`, 0, "# Notes\nalpha\n")], ["/agents/a1/runs", undefined]]));

  const refusing = await scripted(t, (request) => (request.path.startsWith("/files?") ? [413, { error: { code: "payload_too_large", message: "The file is too large.", retryable: false } }] : ACCEPTED));
  const refused = await cli(["runs", "start", "a1", "--body", BODY, "--attach", join(dir, "notes.md"), "--base-url", refusing.base]);
  assert.notEqual(refused.code, 0);
  assert.equal(errorOf(refused.err)?.code, "payload_too_large");
  assert.match(refused.err, /was not uploaded; no run was started/);
  assert.deepEqual(refusing.requests.map((request) => request.method), ["POST"], "no start after a refused upload");
});

test("files upload sends a --body-type its help allows as given (any but JSON, on a route of bytes), home write any (its route takes */*); a JSON type a bytes route does not list is refused, and a JSON route's help claims no other", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const { dir } = scratch("start-keyed");
  writeFileSync(join(dir, "notes.md"), "# Notes\n");
  const server = await scripted(t, () => [200, { file_id: "f_1", status: "ready" }]);
  const sent = await cli(["files", "upload", "f_1", "--body", `@${join(dir, "notes.md")}`, "--body-type", "text/markdown", "--base-url", server.base]);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual([server.requests[0].method, server.requests[0].type, server.requests[0].body.toString()], ["PUT", "text/markdown", "# Notes\n"]);
  const json = await cli(["files", "upload", "f_1", "--body", "{}", "--body-type", "application/json", "--base-url", server.base]);
  assert.equal(json.code, 2, json.err);
  assert.equal(server.requests.length, 1);
  assert.match((await cli(["files", "upload", "--help"])).out, /any other than JSON is sent as given/);
  // A route that takes any type (home write's */*) takes JSON as given too.
  const home = await cli(["home", "write", "a1", "config.json", "--body", '{"a":1}', "--body-type", "application/json", "--base-url", server.base]);
  assert.equal(home.code, 0, home.err);
  assert.deepEqual([server.requests[1].method, server.requests[1].type, server.requests[1].body.toString()], ["PUT", "application/json", '{"a":1}']);
  assert.match((await cli(["home", "write", "--help"])).out, /any type is sent as given/);
  assert.doesNotMatch((await cli(["agents", "create", "--help"])).out, /any other than JSON is sent as given/);
});

// A start answered 404: the CLI reads the agent once and, when no agent has that id there, says so after the server's
// own error, in the pane commands' sentence. Any other answer to that read leaves the server's words alone.
const NO_AGENT = "there is no agent";
const START_404 = [404, { error: { code: "not_found", message: "Nothing here has that id.", retryable: false } }];
const missingLine = (agent, base) => `agentrun runs start: there is no agent ${agent} on this server, so no run was started. \`agentrun agents list --base-url ${base}\` shows the ids: give one of them instead.`;
/** What a start answered `START_404` writes on stderr when nothing is added: the server's body, then the key's line. */
const serversWords = (key) => `${JSON.stringify(START_404[1])}\n${keyLine(key)} to get the run it may have started rather than a second one.\n`;
const sent = (server) => server.requests.map((request) => `${request.method} ${request.path}`);

for (const wait of [[], ["--wait"], ["--wait", "--timeout", "60"]]) {
  const how = `runs start${wait.map((word) => ` ${word}`).join("")}`;
  const start = (agent, base, env) => cli(["runs", "start", agent, "--body", BODY, "--idempotency-key", "k-1", ...wait, "--base-url", base], env);

  test(`${how}: a 404 whose agent is not there says so after the server's error, with a way out, and asks once`, { timeout: 60_000 }, async (t) => {
    t.after(fastClock(SPEED));
    const server = await scripted(t, (request) => (request.method === "POST" ? START_404 : [404, { error: { code: "not_found", message: "no agent gone" } }]));
    const got = await start("gone", server.base);
    // No run was started, so the line that says how to get one with the start's key is not there.
    assert.equal(got.err, `${JSON.stringify(START_404[1])}\n${missingLine("gone", server.base)}\n`);
    assert.equal(got.code, 1);
    assert.equal(got.out, "");
    assert.deepEqual(sent(server), ["POST /agents/gone/runs", "GET /agents/gone"]);
  });

  test(`${how}: an agent id with control characters is printed without them`, { timeout: 60_000 }, async (t) => {
    t.after(fastClock(SPEED));
    const server = await scripted(t, () => START_404);
    const id = "wrong\u001b[2J\u0007\r\n\u009b31m\u202eid";
    const got = await start(id, server.base);
    assert.ok(got.err.split("\n").includes(missingLine("wrong [2J 31m id", server.base)), JSON.stringify(got.err));
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/.test(got.err), JSON.stringify(got.err));
    assert.deepEqual(sent(server), [`POST /agents/${encodeURIComponent(id)}/runs`, `GET /agents/${encodeURIComponent(id)}`]);
  });

  for (const [name, answer] of [
    ["the agent is there and the 404 is of something else", [200, { agent_id: "a1", definition: {} }]],
    ["the key may not read agents (403)", [403, { error: { code: "forbidden", message: "This key may not read agents." } }]],
    ["the key is refused (401)", [401, { error: { code: "unauthorized", message: "no key" } }]],
    ["the server has no such route", [404, { error: { code: "not_found", message: "no route GET /v2/agents/a1" } }]],
    ["the 404 is a page, not the server's error", [404, "<html>Not Found</html>"]],
    ["the read is answered with a gateway's page", [520, CF_PAGE]],
    ["the server is restarting", [503, { error: { code: "unavailable", message: "restarting", retryable: true, details: { reason: "server_unavailable" } } }]],
  ]) {
    test(`${how}: ${name}: the server's words stay as they are, and the read is sent once`, { timeout: 60_000 }, async (t) => {
      t.after(fastClock(SPEED));
      const server = await scripted(t, (request) => (request.method === "POST" ? START_404 : answer));
      const got = await start("a1", server.base);
      assert.equal(got.err, serversWords("k-1"));
      assert.equal(got.code, 1);
      assert.equal(got.out, "");
      assert.deepEqual(sent(server), ["POST /agents/a1/runs", "GET /agents/a1"]);
    });
  }

  // This server counts only what comes under its own random path: a program on the same machine may send `GET /` to each
  // new port, and the row sends one itself while the command waits for its read. The command limits this read in one place
  // for all three forms, so the plain form alone holds that limit: there alone, a read never answered runs on the wall's
  // clock. With --wait it stays on the fast clock, where fetch's headers timeout ends it first.
  test(`${how}: a read never answered, or cut off, leaves the server's words as they are`, { timeout: 60_000 }, async (t) => {
    t.after(fastClock(SPEED));
    for (const cut of [false, true]) {
      const prefix = `/${randomBytes(8).toString("hex")}`;
      const arrived = [];
      const seen = [];
      const read = Promise.withResolvers();
      const server = createServer((req, res) => {
        arrived.push(`${req.method} ${req.url}`);
        req.resume();
        if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
        seen.push(`${req.method} ${req.url.slice(prefix.length + 3)}`);
        if (req.method === "POST") return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify(START_404[1]));
        read.resolve(req.socket);
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const running = start("a1", `${origin}${prefix}/v2`, cut || wait.length ? {} : { FAST_CLOCK_SPEED: "1" });
      const socket = await Promise.race([read.promise, running.then(() => undefined)]);
      // Not fetch: this process is on the fast clock too, which shortens fetch's own timeouts.
      get(`${origin}/`, (res) => res.resume()).on("error", () => {});
      await once(server, "request");
      if (cut) socket?.destroy();
      const got = await running;
      const all = `${cut ? "cut off" : "never answered"}: the server got ${arrived.join(", ")}\n${got.err}`;
      assert.equal(got.err, serversWords("k-1"), all);
      assert.equal(got.code, 1, all);
      assert.deepEqual(seen, ["POST /agents/a1/runs", "GET /agents/a1"], all);
    }
  });

  test(`${how}: a start sent more than once, or refused with another status, never asks about the agent`, { timeout: 60_000 }, async (t) => {
    t.after(fastClock(SPEED));
    // The first try may have been taken before the gateway's page or the restart, so the 404 after it proves nothing.
    for (const first of [[520, CF_PAGE], [503, { error: { code: "unavailable", message: "restarting", retryable: true, details: { reason: "server_unavailable" } } }]]) {
      const again = await scripted(t, (request, n) => (n === 0 ? first : START_404));
      const got = await start("gone", again.base);
      assert.equal(got.code, 1);
      assert.ok(got.err.includes(keyLine("k-1")), got.err);
      assert.ok(!got.err.includes(NO_AGENT), got.err);
      assert.deepEqual(sent(again), ["POST /agents/gone/runs", "POST /agents/gone/runs"]);
    }
    const other = await scripted(t, () => [422, { error: { code: "input_invalid", message: "The input is not valid.", retryable: false } }]);
    const got = await start("gone", other.base);
    assert.ok(!got.err.includes(NO_AGENT), got.err);
    assert.deepEqual(sent(other), ["POST /agents/gone/runs"]);
  });
}
