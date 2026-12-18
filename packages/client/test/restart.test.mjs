// A server restarting (or a gateway in front of it) answers 503 with `details.reason` `server_unavailable` and a
// Retry-After until it is back, which takes a minute or more. A call that may be tried again rides that out by time, up
// to a couple of minutes from the first such answer, never under the server's Retry-After, however many tries that
// takes; a write without an Idempotency-Key is still sent once. Played on a clock 100 times the wall's (fast-clock.mjs),
// so the 90 s restart takes under a second. The clients allow one count-based retry, so a restart's tries are plainly
// past it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AgentRun, AgentRunRefused } from "../dist/index.js";
import { fastClock } from "./fast-clock.mjs";
import { JSON_HEADERS, listener } from "./helpers.mjs";

const KEY = "test-key-restart";
const SPEED = 100;
const RESTARTING = { error: { code: "unavailable", message: "The server cannot answer right now. Try again shortly.", retryable: true, details: { reason: "server_unavailable" } } };
const json = (status, value, headers = {}) => [status, { ...JSON_HEADERS, ...headers }, JSON.stringify(value)];
const thrown = (promise) => promise.then(() => assert.fail("it resolved"), (error) => error);

/** A server that answers every request 503 `server_unavailable` with Retry-After 5 for `downMs` from its first request,
 *  then with `answer(request, res)`. `at` holds when each request came. */
async function restarting(t, downMs, answer) {
  const at = [];
  const server = await listener(t, (req, res) => {
    at.push(Date.now());
    if (Date.now() - at[0] < downMs) return json(503, RESTARTING, { "retry-after": "5" });
    return answer(req, res);
  });
  return { ...server, at };
}

const gaps = (at) => at.slice(1).map((when, i) => when - at[i]);

test("a GET rides out a server restarting for 90 s: tried again by time, past maxRetries, never under its Retry-After", async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 90_000, () => json(200, { agents: [], next_cursor: null }));
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  assert.deepEqual(await client.agents.list(), { agents: [], next_cursor: null });
  assert.ok(server.requests.length > client.maxRetries + 1, `more tries than maxRetries allows: ${server.requests.length}`);
  assert.ok(gaps(server.at).every((gap) => gap >= 5_000), `each try waited the server's 5 s: ${gaps(server.at)}`);
});

test("a request with an Idempotency-Key rides out a restart too; one without is sent once and fails", async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 90_000, () => json(202, { run_id: "r1", status: "queued" }));
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  const once = await thrown(client.runs.start("a", { input: {} }));
  assert.ok(once instanceof AgentRunRefused);
  assert.deepEqual([once.status, once.code, once.error?.details], [503, "unavailable", { reason: "server_unavailable" }]);
  assert.equal(server.requests.length, 1, "a start with no key is sent once");
  assert.deepEqual(await client.runs.start("a", { input: {} }, { "Idempotency-Key": "k1" }), { run_id: "r1", status: "queued" });
  assert.ok(server.requests.slice(1).every((r) => r.headers["idempotency-key"] === "k1"));
  assert.ok(server.requests.length > client.maxRetries + 2, `the keyed start was tried until the server was back: ${server.requests.length}`);
});

test("a restart longer than the client's two minutes fails the GET with the server's 503, about two minutes in", async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 600_000, () => json(200, { agents: [], next_cursor: null }));
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  const began = Date.now();
  const failed = await thrown(client.agents.list());
  assert.deepEqual([failed.status, failed.error?.details], [503, { reason: "server_unavailable" }]);
  const took = Date.now() - began;
  assert.ok(took >= 110_000 && took <= 130_000, `it gave up about two minutes in: ${took} ms`);
});

test("any other 503 is still tried maxRetries times, then fails", async (t) => {
  t.after(fastClock(SPEED));
  const server = await listener(t, () => json(503, { error: { code: "unavailable", retryable: true } }, { "retry-after": "5" }));
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  const failed = await thrown(client.agents.list());
  assert.equal(failed.status, 503);
  assert.equal(server.requests.length, client.maxRetries + 1);
});

test("runs.follow reconnects through a server restarting for 90 s, then streams the run", async (t) => {
  t.after(fastClock(SPEED));
  const done = { run_id: "r1", status: "completed", state: "idle", reset: true, rows: [], drop: [], next_after: 1, unchanged: false, has_more: false, final: true, cost: { usd: 0 } };
  const server = await restarting(t, 90_000, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`id: 1\nevent: rows\ndata: ${JSON.stringify(done)}\n\nevent: end\ndata: {"reason":"terminal"}\n\n`);
  });
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  const pages = [];
  for await (const p of client.runs.follow("r1")) pages.push(p);
  assert.deepEqual(pages, [done]);
  assert.ok(gaps(server.at).every((gap) => gap >= 5_000), `each reconnect waited the server's 5 s: ${gaps(server.at)}`);
  assert.ok(server.at.at(-1) - server.at[0] >= 90_000);
});

test("a restart wait that ends past the two minutes (the process was suspended) sends nothing more: the server's 503 is the outcome", async (t) => {
  t.after(fastClock(SPEED, { suspendMs: 200_000 }));
  const server = await restarting(t, 600_000, () => json(200, { agents: [], next_cursor: null }));
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1 });
  const failed = await thrown(client.agents.list());
  assert.deepEqual([failed.status, failed.error?.details], [503, { reason: "server_unavailable" }]);
  assert.equal(server.requests.length, 1, "no try was sent after the window ended");
});

test("a 503 whose body never comes is still tried again, on its status and Retry-After", async (t) => {
  const server = await listener(t, (req, res) => {
    if (server.requests.length > 1) return json(200, { agents: [], next_cursor: null });
    res.writeHead(503, { ...JSON_HEADERS, "retry-after": "1" });
    res.write('{"error":');
  });
  const client = new AgentRun({ baseUrl: server.base, apiKey: KEY, maxRetries: 1, timeoutMs: 500 });
  assert.deepEqual(await client.agents.list(), { agents: [], next_cursor: null });
  assert.equal(server.requests.length, 2);
});

const epoch = Date.parse("2026-11-01T00:00:00Z");
const run = { run_id: "r1", status: "queued" };
const page = (next, final) => ({ run_id: "r1", status: final ? "completed" : "working", state: "idle", rows: [], drop: [], reset: false, unchanged: false, final, has_more: false, next_after: next });
const response = (...args) => { const [status, headers, body] = json(...args); return new Response(body, { status, headers }); };
const sse = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } });

/** Use a fake wall clock and real turns to let the injected fetch and Web Streams finish their microtasks. */
function fakeServer(t, answer) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: epoch });
  const sent = [];
  const client = new AgentRun({ baseUrl: "https://run.example", apiKey: KEY, maxRetries: 1, fetch: async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push({ at: Date.now() - epoch, url, method: init.method, key: headers.get("idempotency-key"), cursor: headers.get("last-event-id"), body: init.body });
    return answer(sent.length - 1);
  } });
  async function settled(promise) {
    let outcome;
    void promise.then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
    for (let elapsed = 0; elapsed <= 125_000; elapsed += 100) {
      await setImmediate();
      if (outcome) return outcome;
      t.mock.timers.tick(100);
    }
    assert.fail("the restart case did not settle within the fake-clock bound");
  }
  return { client, sent, settled };
}

const floorCases = [
  { name: "a body-only delay does not change the SDK's first retry", headers: {}, bodyMs: 2700, at: 500 },
  { name: "the SDK's header floor does not take the body delay", headers: { "retry-after": "1" }, bodyMs: 2700, at: 1000 },
  { name: "the SDK reads an HTTP-date header", headers: { "retry-after": new Date(epoch + 3000).toUTCString() }, at: 3000 },
];
for (const { name, headers, bodyMs, at } of floorCases) {
  test(name, async (t) => {
    const replay = fakeServer(t, (index) => index
      ? response(200, page(1, true))
      : response(503, { error: { ...RESTARTING.error, retry_after_ms: bodyMs } }, headers));
    const outcome = await replay.settled(replay.client.runs.timeline("r1"));
    assert.deepEqual(outcome, { value: page(1, true) });
    assert.deepEqual(replay.sent.map(({ at }) => at), [0, at]);
  });
}

test("SDK restart retries preserve the original start key and body", async (t) => {
  const replay = fakeServer(t, (index) => index < 2 ? response(503, RESTARTING) : response(202, run));
  const result = await replay.settled(replay.client.runs.start("calc", { input: { text: "sample" } }, { "Idempotency-Key": "sample-key" }));
  assert.deepEqual(result, { value: run });
  assert.deepEqual(replay.sent.map(({ at, method, key, body }) => [at, method, key, body]),
    [0, 500, 1500].map((at) => [at, "POST", "sample-key", '{"input":{"text":"sample"}}']));
});

test("SDK recognized restarts stop at the two-minute time budget", async (t) => {
  const replay = fakeServer(t, () => response(503, RESTARTING));
  const { error } = await replay.settled(replay.client.runs.timeline("r1"));
  assert.equal(error?.status, 503);
  assert.deepEqual(replay.sent.map(({ at }) => at),
    [0, 500, 1500, 3500, 7500, ...Array.from({ length: 22 }, (_, i) => 12500 + i * 5000)]);
});

test("SDK abort during a restart wait keeps the abort reason and sends once", async (t) => {
  const replay = fakeServer(t, () => response(503, RESTARTING));
  const abort = new AbortController();
  const reason = new Error("Stopped following");
  setTimeout(() => abort.abort(reason), 100);
  const { error } = await replay.settled(replay.client.runs.timeline("r1", undefined, { signal: abort.signal }));
  assert.equal(error, reason);
  assert.deepEqual(replay.sent.map(({ at }) => at), [0]);
});

test("SDK follow keeps its retry floor and Last-Event-ID through a restart", async (t) => {
  const first = page(44, false), last = page(45, true);
  const replay = fakeServer(t, (index) => {
    if (index === 0) return sse(`id: 44\nretry: 1700\nevent: rows\ndata: ${JSON.stringify(first)}\n\nevent: end\ndata: {"reason":"reconnect"}\n\n`);
    if (index === 1) return response(503, { error: { ...RESTARTING.error, retry_after_ms: 2700 } }, { "retry-after": "1" });
    return sse(`id: 45\nevent: rows\ndata: ${JSON.stringify(last)}\n\nevent: end\ndata: {"reason":"terminal"}\n\n`);
  });
  const consume = async () => { const pages = []; for await (const value of replay.client.runs.follow("r1")) pages.push(value); return pages; };
  assert.deepEqual(await replay.settled(consume()), { value: [first, last] });
  assert.deepEqual(replay.sent.map(({ at, cursor }) => [at, cursor]), [[0, null], [1700, "44"], [3400, "44"]]);
});
