// `runs wait` and `runs start --wait` against a server that limits how often one run is read (hosted /v2's lowest plan:
// 12 reads of a run a minute per key). A read refused for now (a retryable 429 with retry_after_ms) is read again after
// that wait, and the wait goes on to the run's end; one refused for good still ends it. And a wait reads a run at most
// 11 times a minute, spread through it, even from a server whose timeline answers at once with no rows (a queued run's,
// on hosted), so a wait never meets the limit, and a wait with --timeout still sees an end before it and stops at it. The CLI runs on a clock 100 times the wall's (fast-clock-preload.mjs), as does this file,
// so minutes of waiting take a second or two.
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
const ROW = { id: "0:e1", seq: 1, kind: "final_answer", summary: "42.", text: "42.", timestamp: "2026-12-11T12:00:00.000Z", created_at: "2026-12-11T12:00:00.000Z" };
const COMPLETED = { run_id: "r1", status: "completed", state: "idle", result: { final_answer: "42." }, pending: null };
/** A queued run's timeline page as hosted answers it: at once, nothing new, but not `unchanged`. */
const QUEUED = { run_id: "r1", status: "queued", state: "working", reset: true, rows: [], drop: [], next_after: 0, unchanged: false, has_more: false, final: false, cost: { usd: null, basis: "unpriced" }, poll_after_ms: 1000 };
const ENDED = { ...QUEUED, status: "completed", state: "idle", rows: [ROW], next_after: 1, final: true, poll_after_ms: 0 };
const LIMITED = [429, { error: { code: "rate_limited", message: "You've reached your free plan's limit of 12 reads of this run per minute for this API key.", retryable: true, retry_after_ms: 40_000, details: { reason: "agentrun_rate_limited", tier: "free", limit: 12, window_seconds: 60 } } }];

/** A loopback server, under a random path prefix, that answers each GET of run r1 or its timeline with
 *  `answer(request, n)` ([status, body]), `n` its place among those reads from 0, and a start of a1 with the run
 *  queued. `reads` holds each read: its path and when it came. */
async function scripted(t, answer) {
  const reads = [];
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    req.resume();
    req.on("end", () => {
      const path = req.url.slice(prefix.length + 3);
      if (req.method === "POST" && path === "/agents/a1/runs") return void json(202, { run_id: "r1", status: "queued", state: "working", poll_after_ms: 1000 });
      const read = { path: path.split("?")[0], at: Date.now() };
      reads.push(read);
      json(...answer(read, reads.length - 1));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, reads };
}

/** The CLI in a child process on the fast clock: `{ code, out, err }`. Killed after 30 s of the wall, a guard. */
const cli = (args) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  const timer = wallTimeout(() => child.kill("SIGKILL"), 30_000);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.once("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
});

/** The most reads that came in any 60 s. */
const busiestMinute = (reads) => Math.max(0, ...reads.map((read) => reads.filter((other) => other.at >= read.at && other.at < read.at + 60_000).length));

test("runs wait reads again after a read refused for now (429 rate_limited, retry_after_ms), says so, and ends with the run", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const server = await scripted(t, (read, n) => (read.path === "/runs/r1" ? [200, COMPLETED] : n === 0 ? [200, QUEUED] : n === 1 ? LIMITED : [200, ENDED]));
  const done = await cli(["runs", "wait", "r1", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).status, "completed");
  assert.match(done.err, /12 reads of this run per minute[^\n]*reading again in 40 s/);
  const [, limited, after] = server.reads;
  assert.ok(after.at - limited.at >= 39_000, `read again ${after.at - limited.at} ms after the 429, not after its retry_after_ms`);
});

test("runs start --wait rides out a read refused for now too; a read refused for good (403) still ends the wait, naming the run", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const limited = await scripted(t, (read, n) => (read.path === "/runs/r1" ? [200, COMPLETED] : n === 1 ? LIMITED : n === 0 ? [200, QUEUED] : [200, ENDED]));
  const started = await cli(["runs", "start", "a1", "--body", '{"input":{"content":"hi"}}', "--wait", "--base-url", limited.base]);
  assert.equal(started.code, 0, started.err);
  assert.equal(JSON.parse(started.out).status, "completed");

  const refused = await scripted(t, (read, n) => (n === 0 ? [200, QUEUED] : [403, { error: { code: "forbidden", message: "This key may not read this run.", retryable: false } }]));
  const ended = await cli(["runs", "start", "a1", "--body", '{"input":{"content":"hi"}}', "--wait", "--base-url", refused.base]);
  assert.notEqual(ended.code, 0);
  assert.match(ended.err, /forbidden/);
  assert.match(ended.err, /Run r1 was started and goes on/);
  assert.equal(refused.reads.length, 2, "not read again after a refusal for good");
});

test("a wait reads a run at most 11 times a minute by its clock, even when its timeline answers at once with nothing new, so it never meets a 12-a-minute limit", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  const began = Date.now();
  // Queued for three minutes, answered at once each time, then ended; any read past 12 in a minute is refused.
  const server = await scripted(t, (read) => {
    const recent = server.reads.filter((other) => other.at > read.at - 60_000).length;
    if (recent > 12) return LIMITED;
    if (read.path === "/runs/r1") return [200, COMPLETED];
    return read.at - began < 180_000 ? [200, QUEUED] : [200, ENDED];
  });
  const done = await cli(["runs", "wait", "r1", "--base-url", server.base]);
  assert.equal(done.code, 0, done.err);
  assert.doesNotMatch(done.err, /reading again/, "never refused");
  // 11 by the CLI's clock; the server never refused one (above), its own count of the same minute.
  assert.ok(busiestMinute(server.reads) <= 12, `${busiestMinute(server.reads)} reads in one minute`);
  assert.ok(server.reads.length >= 20, `${server.reads.length} reads in three minutes: the wait kept reading`);
});

test("with --timeout, a paced wait reads on to its deadline: it sees a run that ends before it, and one that never ends stops at it", { timeout: 60_000 }, async (t) => {
  t.after(fastClock(SPEED));
  // Queued, answered at once, for 20 s from the wait's first read; then ended. A wait of 50 s sees the end: its reads
  // are not spent in its first seconds.
  const ending = await scripted(t, (read) => (read.path === "/runs/r1" ? [200, COMPLETED] : read.at - ending.reads[0].at < 20_000 ? [200, QUEUED] : [200, ENDED]));
  const done = await cli(["runs", "wait", "r1", "--timeout", "50", "--base-url", ending.base]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).status, "completed");

  // Queued for good: a wait of 65 s ends by its deadline (and the one brief read past it), not a long poll past it.
  const never = await scripted(t, (read) => (read.path === "/runs/r1" ? [200, { ...COMPLETED, status: "queued", state: "working", result: null }] : [200, QUEUED]));
  const late = await cli(["runs", "wait", "r1", "--timeout", "65", "--base-url", never.base]);
  assert.equal(late.code, 1, late.err);
  assert.match(late.err, /Run r1 is still queued after 65 s/);
  // Timed from its first read (the process's start, on a clock 100 times the wall's, takes many seconds of it).
  const first = never.reads[0].at;
  assert.ok(never.reads.at(-1).at - first < 66_000, `its last read came ${never.reads.at(-1).at - first} ms in, past its 65 s`);
  // Read on to within one pace step (12 s) of its deadline, not stopped once its first reads were spent.
  assert.ok(never.reads.at(-2).at - first >= 45_000, `it read on to its deadline: its last read before the end ${never.reads.at(-2).at - first} ms in`);
});
