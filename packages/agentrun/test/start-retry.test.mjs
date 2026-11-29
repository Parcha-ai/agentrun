// `runs start --wait` against a server whose start answers a retryable error (503 unavailable, run_starting) while it
// goes on starting the run: the start is sent again under the same Idempotency-Key and the same body, after the wait the
// error asks for, until the run's 202 or the wait's budget; a refusal the server does not mark retryable ends it at once.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { cli, keptEnv } from "./support.mjs";

const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key" };
const BODY = JSON.stringify({ input: { content: "What is the answer?" }, max_cost_usd: 1 });
const STARTING = (retryAfterMs) => ({
  error: { code: "unavailable", reason: "run_starting", message: "The run is still starting. Retry with the same Idempotency-Key.", retryable: true, retry_after_ms: retryAfterMs, request_id: "req_1" },
});

/** A loopback server whose POST /agents/a1/runs answers each start with `answers[i]` (`{status, body}`), the last kept,
 *  and whose run r1 has completed. `starts` lists each start: its Idempotency-Key, its body's bytes and when it came. */
async function hosted(t, answers) {
  const starts = [];
  const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    const url = new URL(req.url.slice(prefix.length + 3), "http://host");
    if (req.method === "POST" && url.pathname === "/agents/a1/runs") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      return void req.on("end", () => {
        starts.push({ key: req.headers["idempotency-key"], body: Buffer.concat(chunks), at: Date.now() });
        const { status, body } = answers[Math.min(starts.length - 1, answers.length - 1)];
        json(res, status, body);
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
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, starts };
}

const start = (base, ...args) => cli(ENV, ["runs", "start", "a1", "--body", BODY, "--wait", ...args, "--base-url", base], { timeout: 45_000 });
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
