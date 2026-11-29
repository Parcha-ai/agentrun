// `runs start --wait` against a server whose start answers a retryable error (503 unavailable, run_starting) while it
// goes on starting the run: the start is sent again under the same Idempotency-Key and the same body, after the wait the
// error asks for, until the run's 202 or the wait's budget; a refusal the server does not mark retryable ends it at once.
// A connection closed mid-answer (closed, or reset) is sent again the same way; any other failure is not: before any
// answer it is exit 3 at once (no server reached, a failed TLS handshake), and after one it gives up naming the key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import { cli, keptEnv, scratch } from "./support.mjs";

const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key" };
const BODY = JSON.stringify({ input: { content: "What is the answer?" }, max_cost_usd: 1 });
const STARTING = (retryAfterMs) => ({
  error: { code: "unavailable", reason: "run_starting", message: "The run is still starting. Retry with the same Idempotency-Key.", retryable: true, retry_after_ms: retryAfterMs, request_id: "req_1" },
});

/** A loopback server whose POST /agents/a1/runs answers each start with `answers[i]` (`{status, body, headers}`, a
 *  refusal with `starts: true` starting the run all the same, as a server still starting it does; `{drop: true}`:
 *  the run is started, then the connection closed before any answer, or `{reset: true}`: the same, closed with a reset),
 *  the last kept, and whose run r1 has completed. An answer with `gone: true` is the server's last: it stops listening
 *  once it has given it, so the next start reaches no server.
 *  A start's run is keyed as the server keys it: by its Idempotency-Key, or a trigger firing's start by its firing, which
 *  takes no key (422, as createRun refuses one); a key or firing seen before answers the run it started. `starts` lists
 *  each start: its Idempotency-Key, its body's bytes and when it came; `runs` every run started. */
async function hosted(t, answers) {
  const starts = [];
  const runs = new Map();
  const json = (res, status, body, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    const url = new URL(req.url.slice(prefix.length + 3), "http://host");
    if (req.method === "POST" && url.pathname === "/agents/a1/runs") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      return void req.on("end", () => {
        const key = req.headers["idempotency-key"];
        const body = Buffer.concat(chunks);
        starts.push({ key, body, at: Date.now() });
        const firing = JSON.parse(body.toString("utf8")).trigger_firing;
        if (firing !== undefined && key !== undefined) {
          return void json(res, 422, { error: { code: "input_invalid", message: "A run for a trigger firing is keyed by the firing, and a second start answers its run: send it without Idempotency-Key.", retryable: false, fields: [{ field: "trigger_firing", reason: "not_allowed" }] } });
        }
        const answer = answers[Math.min(starts.length - 1, answers.length - 1)];
        if (answer.gone) res.on("close", () => (server.close(), server.closeAllConnections()));
        const dedupe = firing !== undefined ? `firing:${firing.firing_id}` : key !== undefined ? `key:${key}` : `none:${starts.length}`;
        const accepted = answer.status === undefined || (answer.status >= 200 && answer.status < 300);
        if ((accepted || answer.starts) && !runs.has(dedupe)) runs.set(dedupe, `r${runs.size + 1}`);
        if (!accepted) return void json(res, answer.status, answer.body, answer.headers);
        if (answer.drop) return void req.socket.destroy();
        if (answer.reset) return void req.socket.resetAndDestroy();
        json(res, answer.status ?? 202, { ...answer.body, run_id: runs.get(dedupe) });
      });
    }
    if (url.pathname === "/runs/r1/timeline") {
      const rows = [{ id: "0:e1", seq: 1, kind: "final_answer", summary: "42.", text: "42.", timestamp: "2026-11-28T12:00:00.000Z", created_at: "2026-11-28T12:00:00.000Z" }];
      return void json(res, 200, { run_id: "r1", status: "completed", state: "idle", reset: true, rows, drop: [], next_after: 10, unchanged: false, has_more: false, final: true, cost: { usd: null, basis: "unpriced" }, poll_after_ms: 10 });
    }
    if (url.pathname === "/runs/r1") return void json(res, 200, { run_id: "r1", status: "completed", state: "idle", result: { final_answer: "42." }, pending: null });
    json(res, 404, { error: { code: "not_found", message: "no such route", retryable: false } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, starts, runs };
}

const start = (base, ...args) => cli(ENV, ["runs", "start", "a1", "--body", BODY, "--wait", ...args, "--base-url", base], { timeout: 45_000 });
const FIRING_BODY = JSON.stringify({ input: { content: "What is the answer?" }, trigger_firing: { trigger_id: "trg_1", firing_id: "fir_7" } });
const startFiring = (base, ...args) => cli(ENV, ["runs", "start", "a1", "--body", FIRING_BODY, "--wait", ...args, "--base-url", base], { timeout: 45_000 });
const DROPPED = { drop: true };
const RESET = { reset: true };
const ACCEPTED = { status: 202, body: { run_id: "r1", status: "queued", state: "working", poll_after_ms: 10 } };

test("a start answered 503 run_starting is sent again under the same Idempotency-Key and body, after retry_after_ms, and the one run is waited for", { timeout: 60_000 }, async (t) => {
  for (const given of [[], ["--idempotency-key", "k-given-1"]]) {
    const server = await hosted(t, [{ status: 503, body: STARTING(1500) }, ACCEPTED]);
    const done = await start(server.base, ...given, "--timeout", "20");
    assert.equal(done.code, 0, `exit 0 once the retried start is accepted: ${done.err}`);
    assert.equal(done.json().status, "completed");
    assert.equal(server.starts.length, 2, "one start refused as still starting, one accepted: one run");
    const [first, second] = server.starts;
    assert.ok(typeof first.key === "string" && first.key.length > 0, "every start carries an Idempotency-Key, one made for this command when none is given");
    if (given.length) assert.equal(first.key, "k-given-1", "the key given is the one sent");
    assert.equal(second.key, first.key, "the retry carries the first start's Idempotency-Key");
    assert.ok(second.body.equals(first.body), "the retry's body is byte-equal to the first start's");
    assert.ok(second.at - first.at >= 1500, `the retry waits retry_after_ms (1500 ms) at least, not ${second.at - first.at} ms`);
  }
});

test("a start answered a retryable 503 until the wait's budget is spent exits non-zero, naming the key to start it again with", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, [{ status: 503, body: STARTING(300) }]);
  const began = Date.now();
  const gave = await start(server.base, "--timeout", "3");
  assert.notEqual(gave.code, 0, "no run accepted within --timeout: non-zero");
  assert.ok(Date.now() - began < 10_000, "it gives up once --timeout is spent");
  assert.ok(server.starts.length >= 2, `the start was retried, ${server.starts.length} sent`);
  const keys = new Set(server.starts.map((s) => s.key));
  assert.equal(keys.size, 1, "every attempt carries the same Idempotency-Key");
  const [key] = keys;
  assert.ok(gave.err.includes(key), `the words name the key: ${gave.err}`);
  assert.match(gave.err, /may already be running/, "the words say the run may already be running");
  assert.equal(gave.out, "", "nothing on stdout");
});

test("a refusal the server does not mark retryable fails at once: one attempt", { timeout: 60_000 }, async (t) => {
  const refusals = [
    { status: 422, body: { error: { code: "invalid", message: "input is required", retryable: false, request_id: "req_2" } } },
    { status: 503, body: { error: { code: "unavailable", message: "The runner refused this run.", retryable: false, request_id: "req_3" } } },
  ];
  for (const refusal of refusals) {
    const server = await hosted(t, [refusal, ACCEPTED]);
    const began = Date.now();
    const failed = await start(server.base, "--timeout", "20");
    assert.equal(failed.code, 1, `refused: exit 1, ${failed.err}`);
    assert.equal(server.starts.length, 1, `a ${refusal.status} not marked retryable is sent once`);
    assert.ok(Date.now() - began < 5_000, "it fails at once");
    assert.match(failed.err, new RegExp(refusal.body.error.message), "the server's error is on stderr");
  }
});

test("a trigger firing's start carries no Idempotency-Key, its firing being its key, and a retryable 503 is retried with none", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, [{ status: 503, body: STARTING(300) }, ACCEPTED]);
  const done = await startFiring(server.base, "--timeout", "20");
  assert.equal(done.code, 0, `exit 0 once the retried firing start is accepted: ${done.err}`);
  assert.equal(server.starts.length, 2, "the retryable 503 was retried");
  assert.deepEqual(server.starts.map((s) => s.key), [undefined, undefined], "no attempt carries an Idempotency-Key");
  assert.ok(server.starts[1].body.equals(server.starts[0].body), "the retry's body is byte-equal to the first start's");
  assert.equal(server.runs.size, 1, "one run, for the firing");

  // A key given with a firing goes to the server as given, which refuses it (422, not retryable): one attempt.
  const keyed = await hosted(t, [ACCEPTED]);
  const refused = await startFiring(keyed.base, "--idempotency-key", "k-given-2", "--timeout", "20");
  assert.equal(refused.code, 1, `the server's 422 stands: ${refused.err}`);
  assert.deepEqual(keyed.starts.map((s) => s.key), ["k-given-2"], "the given key is sent, once");
  assert.match(refused.err, /send it without Idempotency-Key/);
});

test("a start whose connection closes before its answer (closed, or reset) is sent again under the same key, and the one run it started is waited for", { timeout: 60_000 }, async (t) => {
  for (const [closed, given] of [[DROPPED, []], [DROPPED, ["--idempotency-key", "k-given-3"]], [RESET, []]]) {
    const server = await hosted(t, [closed, ACCEPTED]);
    const done = await start(server.base, ...given, "--timeout", "20");
    assert.equal(done.code, 0, `exit 0 once the start sent again is answered: ${done.err}`);
    assert.match(done.err, closed.reset ? /\(ECONNRESET\)/ : /\(UND_ERR_SOCKET\)/, "the closed connection's cause, by its code");
    assert.equal(done.json().status, "completed");
    assert.equal(server.starts.length, 2, "the dropped start was sent again");
    assert.equal(server.starts[1].key, server.starts[0].key, "under the first start's Idempotency-Key");
    if (given.length) assert.equal(server.starts[0].key, "k-given-3");
    assert.ok(server.starts[1].body.equals(server.starts[0].body), "with a byte-equal body");
    assert.equal(server.runs.size, 1, "one run: the second start answered the run the first one started");
  }
  const firing = await hosted(t, [DROPPED, ACCEPTED]);
  const fired = await startFiring(firing.base, "--timeout", "20");
  assert.equal(fired.code, 0, `a firing's dropped start is sent again too: ${fired.err}`);
  assert.deepEqual(firing.starts.map((s) => s.key), [undefined, undefined]);
  assert.equal(firing.runs.size, 1);
});

test("a start whose connection always closes before its answer exits non-zero once the budget is spent, naming the key or the firing", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, [DROPPED]);
  const gave = await start(server.base, "--timeout", "3");
  assert.notEqual(gave.code, 0, "no answer within --timeout: non-zero");
  assert.ok(server.starts.length >= 2, `the start was sent again, ${server.starts.length} sent`);
  const keys = new Set(server.starts.map((s) => s.key));
  assert.equal(keys.size, 1, "every attempt carries the same Idempotency-Key");
  const [key] = keys;
  assert.ok(gave.err.includes(`--idempotency-key ${key}`), `the words name the key: ${gave.err}`);
  assert.match(gave.err, /may already be running/);
  assert.equal(gave.out, "");

  const firing = await hosted(t, [DROPPED]);
  const fired = await startFiring(firing.base, "--timeout", "3");
  assert.notEqual(fired.code, 0);
  assert.ok(firing.starts.every((s) => s.key === undefined), "a firing's attempts carry no key");
  assert.match(fired.err, /fir_7/, `the words name the firing: ${fired.err}`);
  assert.doesNotMatch(fired.err, /--idempotency-key/, "and no key to start it with");
  assert.match(fired.err, /may already be running/);
});

test("a server never reached is exit 3 at once, as before: no start was taken", { timeout: 60_000 }, async () => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const began = Date.now();
  const nowhere = await start(`http://127.0.0.1:${port}/v2`, "--timeout", "20");
  assert.equal(nowhere.code, 3, nowhere.err);
  assert.ok(Date.now() - began < 5_000, "it does not wait out --timeout");
});

test("a start whose TLS handshake fails (a self-signed certificate) is exit 3 at once, naming the cause by its code: no request was sent, so none is retried", { timeout: 60_000 }, async (t) => {
  const dir = scratch("start-tls").dir;
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const openssl = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", cert];
  if (spawnSync("openssl", openssl, { stdio: "ignore" }).status !== 0) return t.skip("openssl made no self-signed certificate here");
  let handshakes = 0;
  const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.writeHead(500).end());
  server.on("connection", () => handshakes++);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const env = Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== "NODE_TLS_REJECT_UNAUTHORIZED" && name !== "NODE_EXTRA_CA_CERTS"));
  const began = Date.now();
  const done = await cli(env, ["runs", "start", "a1", "--body", BODY, "--wait", "--timeout", "20", "--base-url", `https://127.0.0.1:${server.address().port}/v2`], { timeout: 45_000 });
  assert.equal(done.code, 3, done.err);
  assert.ok(Date.now() - began < 8_000, `at once, not waiting out --timeout: ${Date.now() - began} ms`);
  assert.equal(handshakes, 1, "one attempt: a failed handshake is not sent again");
  assert.match(done.err, /Cannot reach the server at .*\((?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)\)/, done.err);
  assert.doesNotMatch(done.err, /sending it again|may already be running/);
});

test("once a start reached the server, a later attempt that reaches none gives up at once, in words that name the key: the run may be running", { timeout: 60_000 }, async (t) => {
  for (const first of [{ status: 503, body: STARTING(100), gone: true }, { drop: true, gone: true }]) {
    const server = await hosted(t, [first]);
    const began = Date.now();
    const gave = await start(server.base, "--timeout", "20");
    assert.equal(gave.code, 3, gave.err);
    assert.ok(Date.now() - began < 8_000, `at once, not waiting out --timeout: ${Date.now() - began} ms`);
    assert.equal(server.starts.length, 1, "the server saw the one start it was sent");
    assert.match(gave.err, /\(ECONNREFUSED\)/, gave.err);
    assert.ok(gave.err.includes(`--idempotency-key ${server.starts[0].key}`), `the words name the key: ${gave.err}`);
    assert.match(gave.err, /may already be running/);
  }
});

// The hosted server's refusals (Grep's /v2): a 503 `unavailable` whose `details.reason` is run_starting (the launch wait
// elapsed), busy (a store busy) or server_unavailable (the install restarting), its wait in `retry_after_ms` and in the
// Retry-After header; and a keyed start's 409s, `idempotency_in_progress` while the first attempt under the key is still
// being made, `idempotency_mismatch` for a key used with another body. Neither 409 is marked retryable.
const UNAVAILABLE = (reason, retryAfterMs, { header = true, ms = true, runId } = {}) => ({
  status: 503,
  headers: header && retryAfterMs ? { "retry-after": String(Math.ceil(retryAfterMs / 1000)) } : {},
  body: { error: { code: "unavailable", message: `Not now (${reason}). Retry with the same Idempotency-Key.`, retryable: true, request_id: "req_9", ...(ms && retryAfterMs ? { retry_after_ms: retryAfterMs } : {}), details: { reason, ...(runId ? { run_id: runId } : {}) } } },
});
const IN_PROGRESS = { status: 409, body: { error: { code: "idempotency_in_progress", message: "A start with this Idempotency-Key is still being made.", retryable: false, request_id: "req_10" } } };
const MISMATCH = { status: 409, body: { error: { code: "idempotency_mismatch", message: "This Idempotency-Key was sent before with another body.", retryable: false, request_id: "req_11" } } };
const CREATED = { status: 201, body: { status: "queued", state: "working", poll_after_ms: 10 } };

test("two retryable 503s then the run's 201 start one run, every attempt under one Idempotency-Key", { timeout: 60_000 }, async (t) => {
  for (const [first, second] of [["run_starting", "server_unavailable"], ["busy", "run_starting"]]) {
    const server = await hosted(t, [{ ...UNAVAILABLE(first, 300), starts: true }, UNAVAILABLE(second, 300), CREATED]);
    const done = await start(server.base, "--timeout", "20");
    assert.equal(done.code, 0, `exit 0 once the start is answered 201: ${done.err}`);
    assert.equal(done.json().status, "completed");
    assert.equal(server.starts.length, 3, `${first}, ${second}, then the run`);
    assert.equal(new Set(server.starts.map((s) => s.key)).size, 1, "every attempt carries the same Idempotency-Key");
    assert.ok(typeof server.starts[0].key === "string" && server.starts[0].key.length > 0, "a key is made when none is given");
    assert.equal(server.runs.size, 1, "one run: the server answers a retry under the key with the run it started");
  }
});

test("a retryable 503 that names no retry_after_ms waits its Retry-After, and one that names neither waits 2 s", { timeout: 60_000 }, async (t) => {
  for (const [refusal, least] of [[UNAVAILABLE("server_unavailable", 3000, { ms: false }), 3000], [UNAVAILABLE("server_unavailable", 0), 2000]]) {
    const server = await hosted(t, [refusal, CREATED]);
    const done = await start(server.base, "--timeout", "20");
    assert.equal(done.code, 0, `exit 0 once the start is answered: ${done.err}`);
    const [first, second] = server.starts;
    assert.ok(second.at - first.at >= least, `the retry waits ${least} ms at least, not ${second.at - first.at} ms`);
  }
});

test("409 idempotency_in_progress is waited out under the same key, 2 s, and the one run is waited for", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, [{ ...IN_PROGRESS, starts: true }, CREATED]);
  const done = await start(server.base, "--idempotency-key", "k-given-9", "--timeout", "20");
  assert.equal(done.code, 0, `exit 0 once the start in progress is answered: ${done.err}`);
  assert.equal(done.json().status, "completed");
  assert.deepEqual(server.starts.map((s) => s.key), ["k-given-9", "k-given-9"], "sent again under the same key");
  assert.ok(server.starts[1].at - server.starts[0].at >= 2000, "after 2 s");
  assert.equal(server.runs.size, 1, "one run");
});

test("409 idempotency_mismatch fails at once: one attempt, exit 1", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, [MISMATCH, CREATED]);
  const began = Date.now();
  const failed = await start(server.base, "--idempotency-key", "k-given-10", "--timeout", "20");
  assert.equal(failed.code, 1, `refused: exit 1, ${failed.err}`);
  assert.equal(server.starts.length, 1, "sent once");
  assert.ok(Date.now() - began < 5_000, "it fails at once");
  assert.match(failed.err, /another body/, "the server's error is on stderr");
});

test("once the bound is spent the start exits 1, naming the key and the run the server named", { timeout: 60_000 }, async (t) => {
  const named = await hosted(t, [{ ...UNAVAILABLE("run_starting", 300, { runId: "01a2b3c4-run" }), starts: true }]);
  const gave = await start(named.base, "--idempotency-key", "k-given-11", "--timeout", "3");
  assert.equal(gave.code, 1, `exit 1 once the bound is spent: ${gave.err}`);
  assert.ok(named.starts.length >= 2, "the start was retried before the bound");
  assert.match(gave.err, /k-given-11/, "the words name the key");
  assert.match(gave.err, /agentrun runs wait 01a2b3c4-run/, `the words name the run to wait for: ${gave.err}`);
  assert.equal(named.runs.size, 1, "one run");

  // A wait past the bound is not waited: the start gives up at once, naming the key.
  const far = await hosted(t, [UNAVAILABLE("server_unavailable", 125_000)]);
  const began = Date.now();
  const once = await start(far.base);
  assert.equal(once.code, 1, `exit 1: ${once.err}`);
  assert.equal(far.starts.length, 1, "no second attempt past the bound");
  assert.ok(Date.now() - began < 10_000, "at once");
  assert.match(once.err, /may already be running/);
});

test("with no --timeout the start is retried for up to 120 s, past the wait's 70 s", { timeout: 150_000 }, async (t) => {
  const server = await hosted(t, [{ ...UNAVAILABLE("server_unavailable", 71_000), starts: true }, CREATED]);
  const done = await cli(ENV, ["runs", "start", "a1", "--body", BODY, "--wait", "--base-url", server.base], { timeout: 140_000 });
  assert.equal(done.code, 0, `exit 0 once the restart is over: ${done.err}`);
  assert.equal(server.starts.length, 2);
  assert.equal(server.runs.size, 1);
});
