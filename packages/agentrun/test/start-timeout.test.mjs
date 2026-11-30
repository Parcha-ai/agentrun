// `runs start --wait --timeout N` against a server that makes the run before it answers the start (hosted /v2 does):
// --timeout bounds the wait and the sending of starts, not the answer to a start already sent. A start answered after N
// seconds names its run, and the wait then ends at once as a wait past --timeout does: exit 1, the run printed, and how
// to wait again. A start sent is never sent again past --timeout.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { cli, keptEnv } from "./support.mjs";

const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key" };
const BODY = JSON.stringify({ input: { content: "hi" }, max_cost_usd: 0.5 });
const STARTING = { error: { code: "unavailable", reason: "run_starting", message: "The run is still starting. Retry with the same Idempotency-Key.", retryable: true, retry_after_ms: 100, request_id: "req_1" } };

/** A loopback /v2 whose start answers after `startMs`, with `answer` (status and body, else 202 and run r1 queued; or
 *  `{drop: true}`: the connection closed with no answer). Run r1 stays working, or has completed with `done`; every
 *  read of it answers `reads` (a status other than 200: a refusal; 0: the connection closed). `starts`
 *  lists each start's Idempotency-Key. */
async function slowStart(t, startMs, answer = { status: 202, body: { run_id: "r1", status: "queued" } }, { done = false, reads = 200 } = {}) {
  const starts = [];
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const server = createServer((req, res) => {
    req.resume().on("end", () => {
      const url = req.url.slice(prefix.length);
      if (req.method === "POST") {
        starts.push(req.headers["idempotency-key"]);
        return void setTimeout(() => (answer.drop ? req.socket.destroy() : json(res, answer.status, answer.body)), startMs);
      }
      if (reads === 0) return void req.socket.destroy();
      if (reads !== 200) return json(res, reads, { error: { code: "internal", message: "The store failed.", retryable: false, request_id: "req_9" } });
      const status = done ? "completed" : "working";
      if (url.startsWith("/v2/runs/r1/timeline")) return json(res, 200, { run_id: "r1", status, final: done, rows: [], drop: [], next_after: 0, has_more: false, unchanged: !done });
      return json(res, 200, { run_id: "r1", status, ...(done ? { result: { final_answer: "42." } } : {}) });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, starts }; // key-gate: loopback-rule this test's own server
}

const start = (base, seconds = "1") => cli(ENV, ["runs", "start", "demo", "--body", BODY, "--wait", "--timeout", seconds, "--base-url", base], { timeout: 80_000 });

test("a start answered at once, its run still working at --timeout 1: exit 1, the run printed, and how to wait again", { timeout: 60_000 }, async (t) => {
  const server = await slowStart(t, 0);
  const got = await start(server.base);
  assert.equal(got.code, 1, got.err);
  assert.equal(JSON.parse(got.out).run_id, "r1");
  assert.match(got.err, /wait again with `agentrun runs wait r1`/);
});

test("a start the server answers after --timeout, the run made: the run is printed and the wait ends as one past --timeout does", { timeout: 60_000 }, async (t) => {
  const server = await slowStart(t, 1_500);
  const began = Date.now();
  const got = await start(server.base);
  assert.ok(Date.now() - began >= 1_500, "the start's answer was waited for");
  assert.equal(server.starts.length, 1, "one start sent");
  assert.equal(got.code, 1, got.err);
  assert.doesNotMatch(got.err, /it may have started the run/);
  assert.equal(JSON.parse(got.out).run_id, "r1");
  assert.match(got.err, /wait again with `agentrun runs wait r1`/);
});

test("a retryable refusal that answers the start after --timeout is not sent again: one start, exit 1, naming the key", { timeout: 60_000 }, async (t) => {
  const server = await slowStart(t, 1_500, { status: 503, body: STARTING });
  const got = await start(server.base);
  assert.equal(server.starts.length, 1, "no second start past --timeout");
  assert.equal(got.code, 1, got.err);
  assert.equal(got.out, "");
  assert.match(got.err, new RegExp(`the run may already be running: .*--idempotency-key ${server.starts[0]}`));
});

test("a start whose connection closes with no answer after --timeout is not sent again: one start, naming the key", { timeout: 60_000 }, async (t) => {
  const server = await slowStart(t, 1_500, { drop: true });
  const got = await start(server.base);
  assert.equal(server.starts.length, 1, "no second start past --timeout");
  assert.equal(got.code, 3, got.err);
  assert.equal(got.out, "");
  assert.match(got.err, new RegExp(`the run may already be running: .*--idempotency-key ${server.starts[0]}`));
});

test("a --timeout longer than 45 s keeps its whole length for the start's answer: a start answered at 46 s names its run", { timeout: 90_000 }, async (t) => {
  const server = await slowStart(t, 46_000, undefined, { done: true });
  const got = await start(server.base, "60");
  assert.equal(server.starts.length, 1, "one start sent");
  assert.equal(got.code, 0, got.err);
  assert.equal(JSON.parse(got.out).run_id, "r1");
});

test("a read of the started run that the server refuses, or that reaches no server, still names the run: answered at once, or after --timeout", { timeout: 60_000 }, async (t) => {
  for (const [startMs, seconds, reads] of [[0, "30", 500], [1_500, "1", 500], [0, "30", 0], [1_500, "1", 0]]) {
    const server = await slowStart(t, startMs, undefined, { reads });
    const got = await start(server.base, seconds);
    assert.equal(server.starts.length, 1, "one start sent");
    assert.notEqual(got.code, 0, got.err);
    assert.match(got.err, /Run r1 was started and goes on: wait for it with `agentrun runs wait r1`/, `start answered at ${startMs} ms, reads ${reads}: ${got.err}`);
  }
});
