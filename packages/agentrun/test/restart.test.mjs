// A server restarting (or a gateway in front of it) answers 503 with `details.reason` `server_unavailable` and a
// Retry-After until it is back, which takes a minute or more. The CLI's plain requests ride that out when they may be
// sent again (a GET, or a request with --idempotency-key): by time, up to about two minutes from the first such answer,
// never under the server's wait. A write with no key is sent once. The CLI runs in a child process on a clock 100 times
// the wall's (the client's fast-clock-preload.mjs), as does this file, so a 90 s restart takes under a second. A read
// the server was too busy for (429 `caller_busy`, 503 `server_busy` or `loop_behind`) is waited out the same way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as wallTimeout } from "node:timers";
import { fastClock } from "../../client/test/fast-clock.mjs";
import { keptEnv } from "./support.mjs";

const SPEED = 100;
const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const PRELOAD = new URL("../../client/test/fast-clock-preload.mjs", import.meta.url).href;
const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key", FAST_CLOCK_SPEED: String(SPEED) };
const RESTARTING = { error: { code: "unavailable", message: "The server cannot answer right now. Try again shortly.", retryable: true, details: { reason: "server_unavailable" } } };
// What the server answers a read it is too busy for: nothing was read, with the wait it names for each reason.
const BUSY = [[429, "caller_busy", 1_000], [503, "server_busy", 1_000], [503, "loop_behind", 10_000]];
const refusal = (status, reason, waitMs) => [
  status,
  { error: { code: status === 429 ? "rate_limited" : "unavailable", message: "Nothing was read: try again shortly.", retryable: true, retry_after_ms: waitMs, ...(reason ? { details: { reason } } : {}) } },
  { "retry-after": String(waitMs / 1_000) },
];
const LIST = { agents: [], next_cursor: null };
const BODY = JSON.stringify({ input: { content: "What is the answer?" } });

/** A loopback server, under a random path prefix, that answers every request 503 `server_unavailable` with Retry-After
 *  5 for `downMs` from its first request, then with `answer(req)` ([status, body]). `requests` lists each one: its
 *  method, path, Idempotency-Key and when it came, on this file's clock. */
async function restarting(t, downMs, answer, down = RESTARTING) {
  const requests = [];
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    req.resume();
    req.on("end", () => {
      requests.push({ method: req.method, path: req.url.slice(prefix.length + 3), key: req.headers["idempotency-key"], at: Date.now() });
      const [status, body, headers] = Date.now() - requests[0].at < downMs ? [503, down, { "retry-after": "5" }] : answer(req);
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, requests };
}

/** The CLI in a child process on the fast clock: `{ code, out, err }`. Killed after 30 s of the wall (node:timers' own
 *  setTimeout, which the fast clock leaves alone), a guard. */
const cli = (args, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...ENV, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const timer = wallTimeout(() => child.kill("SIGKILL"), 30_000);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.once("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
});

const gaps = (requests) => requests.slice(1).map((r, i) => r.at - requests[i].at);
// Each process's clock runs 100 times the wall's from its own start, so a wait in the CLI reads here within a timer's
// slack of a millisecond of the wall: 100 ms on this clock.
const SLACK = 100;

test("agents list rides out a server restarting for 90 s: sent again by time, never under its Retry-After", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 90_000, () => [200, LIST]);
  const done = await cli(["agents", "list", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), LIST);
  assert.ok(server.requests.at(-1).at - server.requests[0].at >= 90_000, "sent again until the server was back");
  assert.ok(gaps(server.requests).every((gap) => gap >= 5_000 - SLACK), `each try waited the server's 5 s: ${gaps(server.requests)}`);
});

test("a start rides out a restart under its key, --idempotency-key's or one made for it; a write with no key is sent once and fails", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const accepted = () => [202, { run_id: "r1", status: "queued" }];
  const unkeyed = await restarting(t, 90_000, () => [201, { agent_id: "a1" }]);
  const once = await cli(["agents", "create", "--body", "{}", "--base-url", unkeyed.base]);
  assert.notEqual(once.code, 0);
  assert.match(once.err, /server_unavailable/);
  assert.equal(unkeyed.requests.length, 1, "a write with no key is sent once");
  const made = await restarting(t, 90_000, accepted);
  const started = await cli(["runs", "start", "a1", "--body", BODY, "--base-url", made.base]);
  assert.equal(started.code, 0, started.err);
  const key = made.requests[0].key;
  assert.match(key ?? "", /^[0-9a-f-]{36}$/, "runs start made a key of its own");
  assert.ok(made.requests.length > 1 && made.requests.every((r) => r.key === key), "every try carried the one key it made");
  const server = await restarting(t, 90_000, accepted);
  const keyed = await cli(["runs", "start", "a1", "--body", BODY, "--idempotency-key", "k1", "--base-url", server.base]);
  assert.equal(keyed.code, 0, keyed.err);
  assert.equal(JSON.parse(keyed.out).run_id, "r1");
  assert.ok(server.requests.every((r) => r.method === "POST" && r.key === "k1"), "every try carried the key");
  assert.ok(server.requests.at(-1).at - server.requests[0].at >= 90_000, "the keyed start was sent again until the server was back");
});

test("a restart longer than two minutes fails agents list with the server's 503, about two minutes in", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 600_000, () => [200, LIST]);
  const done = await cli(["agents", "list", "--base-url", server.base]);
  assert.notEqual(done.code, 0);
  assert.match(done.err, /server_unavailable/);
  const took = server.requests.at(-1).at - server.requests[0].at;
  assert.ok(took >= 110_000 && took <= 130_000, `it gave up about two minutes in: ${took} ms`);
});

test("any other 503 is still answered at once: agents list sends it once", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 90_000, () => [200, LIST], { error: { code: "unavailable", message: "Busy.", retryable: true } });
  const done = await cli(["agents", "list", "--base-url", server.base]);
  assert.notEqual(done.code, 0);
  assert.equal(server.requests.length, 1);
});

for (const [status, reason, waitMs] of BUSY) {
  test(`agents list sends a read turned away as ${status} ${reason} again, never under the server's wait, and prints only the list`, { timeout: 60_000 }, async (t) => {
    t.after(fastClock(SPEED));
    let left = 3;
    const server = await restarting(t, 0, () => (left-- > 0 ? refusal(status, reason, waitMs) : [200, LIST]));
    const done = await cli(["agents", "list", "--base-url", server.base]);
    assert.equal(done.code, 0, `${server.requests.length} request(s) sent, then: ${done.err}`);
    assert.deepEqual(JSON.parse(done.out), LIST);
    assert.equal(done.err, "", "nothing is printed about the waits");
    assert.equal(server.requests.length, 4, "three refusals, then the list");
    assert.ok(gaps(server.requests).every((gap) => gap >= waitMs - SLACK), `each try waited the server's ${waitMs} ms: ${gaps(server.requests)}`);
  });
}

test("a busy answer that never ends fails agents list with the server's own refusal, about two minutes in", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const busy = refusal(...BUSY[0]);
  const server = await restarting(t, 0, () => busy);
  const done = await cli(["agents", "list", "--base-url", server.base]);
  assert.notEqual(done.code, 0);
  assert.equal(done.out, "");
  assert.deepEqual(JSON.parse(done.err), busy[1], "the last refusal is printed, once and whole");
  const took = server.requests.at(-1).at - server.requests[0].at;
  assert.ok(took >= 110_000 && took <= 130_000, `it gave up about two minutes in: ${took} ms`);
});

test("a write with no key answered 429 caller_busy is sent once and fails", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 0, () => refusal(...BUSY[0]));
  const done = await cli(["agents", "create", "--body", "{}", "--base-url", server.base]);
  assert.notEqual(done.code, 0);
  assert.match(done.err, /caller_busy/);
  assert.deepEqual(server.requests.map((r) => [r.method, r.key]), [["POST", undefined]]);
});

test("a 429 with another reason or none, or a busy reason under another status, is answered at once: agents list sends it once", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  for (const [status, reason] of [[429, "too_many_requests"], [429, undefined], [429, "server_busy"], [429, "loop_behind"], [429, "server_unavailable"], [503, "caller_busy"]]) {
    const server = await restarting(t, 0, () => refusal(status, reason, 1_000));
    const done = await cli(["agents", "list", "--base-url", server.base]);
    assert.notEqual(done.code, 0, `${status} ${reason}`);
    assert.equal(server.requests.length, 1, `${status} ${reason}`);
  }
});

test("a restart wait that ends past the two minutes (the process was suspended) sends nothing more: agents list fails with the 503", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await restarting(t, 600_000, () => [200, LIST]);
  const done = await cli(["agents", "list", "--base-url", server.base], { FAST_CLOCK_SUSPEND_MS: "200000" });
  assert.notEqual(done.code, 0);
  assert.match(done.err, /server_unavailable/);
  assert.equal(server.requests.length, 1, "no try was sent after the window ended");
});

test("start --wait keeps one two-minute bound through a restart that never ends: exit 1 inside it, naming the key and the run, every try under one key", { timeout: 60_000 }, async (t) => {
  // runs start --wait retries a refused start itself (to START_MS), so its request is not also retried by the restart
  // rule: a restart past the bound ends the command inside the one 120 s, not 120 s of restart per try. The start loop
  // stops once its next wait (at most 30 s) would cross the bound, so it exits within 30 s of it: here its waits are
  // 5, 5, 5, 5, 8, 16, 30, 30 s (104 s), and the next 30 s would cross. The last try has what is left of the bound
  // to be answered, so this test runs at 20 times the wall, not 100: a few ms of a loaded machine are not seconds.
  const speed = 20;
  t.after(fastClock(speed));
  const down = { error: { ...RESTARTING.error, details: { reason: "server_unavailable", run_id: "01a2b3c4-run" } } };
  const server = await restarting(t, 600_000, () => [500, {}], down);
  const started = Date.now();
  const done = await cli(["runs", "start", "a1", "--body", BODY, "--wait", "--idempotency-key", "k-restart-1", "--base-url", server.base], { FAST_CLOCK_SPEED: String(speed) });
  const exited = Date.now() - started;
  assert.equal(done.code, 1, done.err);
  assert.match(done.err, /k-restart-1/, "the words name the key");
  assert.match(done.err, /agentrun runs wait 01a2b3c4-run/, `the words name the run to wait for: ${done.err}`);
  assert.ok(server.requests.length >= 2, "the start was sent again before the bound");
  assert.ok(server.requests.every((r) => r.method === "POST" && r.path === "/agents/a1/runs" && r.key === "k-restart-1"), `every try is the one start, under its one key: ${JSON.stringify(server.requests.map((r) => [r.method, r.path, r.key]))}`);
  assert.ok(exited >= 90_000 && exited < 135_000, `the command exited within one wait of the two minutes: ${exited} ms`);
  const last = server.requests.at(-1).at - server.requests[0].at;
  assert.ok(last <= 120_000, `every try came inside the one bound: the last ${last} ms in`);
  // A try that rode out a restart of its own would sit up to 120 s; start --wait backs off to at most 30 s.
  assert.ok(gaps(server.requests).every((gap) => gap < 60_000), `no try sat out a restart of its own: ${gaps(server.requests)}`);
});
