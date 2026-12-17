// Load shedding (load-shed.ts): a server that falls behind refuses reads before it starts them, 503 `unavailable` with
// Retry-After (429 `rate_limited` for a caller past its own bound), so a run's start, a message, a stop, a cancel and the health checks still answer. A read is refused while
// the loop is behind (its watch's 99th percentile over 5 s), while the server has its reads in flight, or while the read's
// caller (a workspace, a person, an API key) has its own; the host's light list of working runs has a lane of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, serve } from "./support.mjs";

const { BUSY_RETRY_MS, COOL_MAX_MS, COOL_MS, DEFAULT_SHED, LoadShed, REFUSAL_LINE_EVERY_MS, REFUSAL_LINES_AT_MOST, shedRefusalLog, shedSettingsOf } = await import("../dist/load-shed.js");
const { LoopWatch } = await import("../dist/liveness.js");
const { openStore } = await import("../dist/store/open.js");
const { serverGaugeLine } = await import("../dist/server-gauge.js");

const caller = (key) => ({ kind: "caller", key });
const SETTINGS = { lagMs: 500, heldPct: 50, reads: 3, callerReads: 2, hostReads: 3, sweepReads: 1 };
/** The loop as shedding reads it: a lag of `lag` ms, the loop held for 4 s of the 5 s window when it lags at all. */
const loopAt = (lag) => ({ lagMs: lag, busyMs: lag ? 4_000 : 0 });

test("the settings: on by default with its bounds; AGENTRUN_SHED=0 is off; a bound that is not a number of 1 or more is its default", () => {
  assert.deepEqual(shedSettingsOf({}), DEFAULT_SHED);
  assert.deepEqual(DEFAULT_SHED, { lagMs: 500, heldPct: 50, reads: 64, callerReads: 4, hostReads: 32, sweepReads: 2 });
  assert.equal(shedSettingsOf({ AGENTRUN_SHED: "0" }), undefined);
  assert.equal(shedSettingsOf({ AGENTRUN_SHED: " 0 " }), undefined);
  assert.deepEqual(shedSettingsOf({ AGENTRUN_SHED: "1" }), DEFAULT_SHED);
  assert.deepEqual(shedSettingsOf({ AGENTRUN_SHED_LAG_MS: "250", AGENTRUN_SHED_READS: "8.7", AGENTRUN_SHED_CALLER_READS: "0", AGENTRUN_SHED_HOST_READS: "lots", AGENTRUN_SHED_SWEEP_READS: "" }), { ...DEFAULT_SHED, lagMs: 250, reads: 8 });
  assert.equal(shedSettingsOf({ AGENTRUN_SHED_HELD_PCT: "80" }).heldPct, 80);
  assert.equal(shedSettingsOf({ AGENTRUN_SHED_HELD_PCT: "150" }).heldPct, 100, "a share is at most all of it");
  assert.equal(shedSettingsOf({ AGENTRUN_SHED_HELD_PCT: "0" }).heldPct, 50);
});

test("a caller's reads past its lane's bound are refused, others' are not, and a read let in frees its place once over", () => {
  const shed = new LoadShed(SETTINGS, () => loopAt(0));
  const a1 = shed.admit(caller("workspace a"));
  const a2 = shed.admit(caller("workspace a"));
  assert.ok("release" in a1 && "release" in a2);
  assert.deepEqual(shed.admit(caller("workspace a")), { refused: "caller_busy", retryAfterMs: BUSY_RETRY_MS });
  assert.ok("release" in shed.admit(caller("workspace b")), "another caller's read goes on");
  a1.release();
  a1.release();
  assert.equal(shed.inFlight(), 2, "a second release frees nothing more");
  assert.ok("release" in shed.admit(caller("workspace a")), "its place freed");
  assert.deepEqual(shed.refused(), { loop_behind: 0, server_busy: 0, caller_busy: 1 });
});

test("reads past the server's bound are refused whoever sends them; the host's sweep has its own lane, never counted against the server's", () => {
  const shed = new LoadShed(SETTINGS, () => loopAt(0));
  for (const key of ["a", "b", "c"]) assert.ok("release" in shed.admit(caller(key)));
  assert.equal(shed.admit({ kind: "host", key: "default" }).refused, "server_busy");
  assert.equal(shed.admit(caller("d")).refused, "server_busy");
  const sweep = shed.admit({ kind: "sweep", key: "default" });
  assert.ok("release" in sweep, "the sweep's list goes on");
  assert.equal(shed.admit({ kind: "sweep", key: "default" }).refused, "caller_busy", "its own lane's bound");
  assert.equal(shed.inFlight(), 3);
});

test("a stream or a long poll is never in flight: only the loop's lag refuses it", () => {
  let lag = 0;
  const shed = new LoadShed(SETTINGS, () => loopAt(lag));
  for (let i = 0; i < 10; i++) assert.ok("release" in shed.admit(caller("a"), false));
  assert.equal(shed.inFlight(), 0);
  lag = 600;
  assert.equal(shed.admit(caller("a"), false).refused, "loop_behind");
});

test("a refused read is told with its lane's source, its bound and reads in flight, and the server's", () => {
  const lanes = [
    [{ kind: "caller", key: "workspace team:acme", source: "workspace" }, 2],
    [{ kind: "caller", key: "person tok-1 user:alice", source: "person" }, 2],
    [{ kind: "caller", key: "key k-1", source: "key" }, 2],
    [{ kind: "host", key: "tok-1", source: "host" }, 3],
    [{ kind: "host", key: "session", source: "session" }, 3],
    [{ kind: "sweep", key: "tok-1", source: "sweep" }, 1],
  ];
  for (const [lane, cap] of lanes) {
    const told = [];
    const shed = new LoadShed({ ...SETTINGS, reads: 100 }, () => loopAt(0), { onRefuse: (refusal) => told.push(refusal) });
    for (let i = 0; i < cap; i++) assert.ok("release" in shed.admit(lane));
    assert.deepEqual(shed.admit(lane), { refused: "caller_busy", retryAfterMs: BUSY_RETRY_MS }, "the verdict is as before");
    const server = lane.kind === "sweep" ? 0 : cap;
    assert.deepEqual(told, [{ reason: "caller_busy", lane, laneCap: cap, laneInFlight: cap, reads: server, readsCap: 100 }], lane.source);
  }
  const told = [];
  const full = new LoadShed({ ...SETTINGS, reads: 1 }, () => loopAt(0), { onRefuse: (refusal) => told.push(refusal) });
  full.admit(caller("workspace a"));
  full.admit(caller("workspace b"));
  assert.deepEqual(told, [{ reason: "server_busy", lane: caller("workspace b"), laneCap: 2, laneInFlight: 0, reads: 1, readsCap: 1 }]);
});

test("a refused read's verdict never depends on who is told: a teller that throws still leaves the read refused and counted", () => {
  const shed = new LoadShed({ ...SETTINGS, callerReads: 1 }, () => loopAt(0), { onRefuse: () => { throw new Error("the sink is down"); } });
  assert.ok("release" in shed.admit(caller("workspace a")));
  assert.deepEqual(shed.admit(caller("workspace a")), { refused: "caller_busy", retryAfterMs: BUSY_RETRY_MS });
  assert.deepEqual(shed.refused(), { loop_behind: 0, server_busy: 0, caller_busy: 1 });
});

test("the refusal line names the lane's source and a salted digest of it, never its key, at most once per lane every few seconds", () => {
  let now = 0;
  const log = shedRefusalLog({ now: () => now, salt: Buffer.from("salt") });
  const refusal = (key, source = "workspace") => ({ reason: "caller_busy", lane: { kind: "caller", key, source }, laneCap: 4, laneInFlight: 4, reads: 9, readsCap: 64 });
  const [first, ...more] = log(refusal("workspace team:acme"));
  assert.deepEqual(more, []);
  assert.match(first, /event=read_shed reason=caller_busy lane=workspace lane_id=[0-9a-f]{8} lane_cap=4 lane_in_flight=4 reads_in_flight=9 reads_cap=64 refused=1 level=warn$/);
  assert.doesNotMatch(first, /acme/);
  const id = first.match(/lane_id=([0-9a-f]{8})/)[1];
  assert.deepEqual(log(refusal("workspace team:acme")), [], "once per lane in a while");
  assert.deepEqual(log(refusal("workspace team:acme")), []);
  const [other] = log(refusal("workspace team:other"));
  assert.notEqual(other.match(/lane_id=([0-9a-f]{8})/)[1], id, "another lane is told at once, by another digest");
  now += REFUSAL_LINE_EVERY_MS;
  const [again] = log(refusal("workspace team:acme"));
  assert.match(again, new RegExp(`lane_id=${id} .*refused=3 `), "the same digest, with the refusals since its last line");
  const [otherSalt] = shedRefusalLog({ now: () => now, salt: Buffer.from("another") })(refusal("workspace team:acme"));
  assert.notEqual(otherSalt.match(/lane_id=([0-9a-f]{8})/)[1], id, "a digest is salted per server: it never names a workspace across restarts");
});

test("many lanes refused at once are told in at most so many lines a window, and the next window says how many were held back", () => {
  let now = 0;
  const log = shedRefusalLog({ now: () => now });
  const refusal = (n) => ({ reason: "caller_busy", lane: { kind: "caller", key: `workspace w${n}`, source: "workspace" }, laneCap: 4, laneInFlight: 4, reads: 64, readsCap: 64 });
  const first = Array.from({ length: REFUSAL_LINES_AT_MOST + 10 }, (_, n) => log(refusal(n))).flat();
  assert.equal(first.length, REFUSAL_LINES_AT_MOST);
  assert.deepEqual(log(refusal(0)), [], "a lane told this window waits its turn");
  now += REFUSAL_LINE_EVERY_MS;
  const [held, line, ...rest] = log(refusal(REFUSAL_LINES_AT_MOST));
  assert.match(held, /event=read_shed_suppressed suppressed=10 level=warn$/);
  assert.match(line, /event=read_shed .*refused=2 /, "a lane held back says its refusals since, the held one included");
  assert.deepEqual(rest, []);
  assert.equal(log(refusal(REFUSAL_LINES_AT_MOST + 1)).length, 1, "said once");
});

test("lanes the global bound holds back never push out a lane told moments ago: it keeps its quiet spell and its count", () => {
  let now = 0;
  const log = shedRefusalLog({ now: () => now });
  const refusal = (key) => ({ reason: "caller_busy", lane: { kind: "caller", key, source: "person" }, laneCap: 4, laneInFlight: 4, reads: 64, readsCap: 64 });
  for (let n = 0; n < REFUSAL_LINES_AT_MOST - 1; n++) log(refusal(`person t p${n}`));
  now = 4_900;
  assert.equal(log(refusal("person t told")).length, 1, "told: the window's last line");
  assert.deepEqual(log(refusal("person t told")), [], "counted, not told");
  for (let n = 0; n < 1_100; n++) assert.deepEqual(log(refusal(`person t held${n}`)), [], "held back by the global bound");
  now = 5_000;
  const told = log(refusal("person t told"));
  assert.deepEqual(told, [], "still within its own quiet spell");
  now = 4_900 + REFUSAL_LINE_EVERY_MS;
  const [line] = log(refusal("person t told")).filter((l) => l.includes("event=read_shed "));
  assert.match(line, /refused=3 /, "its count since its last line, none lost");
});

test("while the loop is behind every read but the sweep's is refused; a lag that comes back soon after reads were let in keeps them out longer each time", () => {
  let now = 0;
  let lag = 0;
  // Bounds no read here reaches: only the lag refuses.
  const shed = new LoadShed({ ...SETTINGS, reads: 100, callerReads: 100 }, () => loopAt(lag), { now: () => now });
  assert.ok("release" in shed.admit(caller("a")));
  lag = 3_000;
  assert.deepEqual(shed.admit(caller("b")), { refused: "loop_behind", retryAfterMs: 5_000 }, "the first lag: its window, no cool-off");
  assert.equal(shed.admit({ kind: "host", key: "default" }).refused, "loop_behind");
  assert.ok("release" in shed.admit({ kind: "sweep", key: "default" }), "the sweep's list goes on");
  // The lag leaves the window: reads are let back in at once.
  now = 5_000;
  lag = 0;
  assert.ok("release" in shed.admit(caller("b")));
  // It comes back 3 s later (a read let in held the loop again): a cool-off of COOL_MS past the lag's last sight.
  now = 8_000;
  lag = 3_000;
  assert.deepEqual(shed.admit(caller("b")), { refused: "loop_behind", retryAfterMs: COOL_MS + 5_000 });
  // It leaves the window at 13 s: the cool-off runs from the first read that finds it gone.
  now = 13_000;
  lag = 0;
  assert.equal(shed.admit(caller("b")).refused, "loop_behind", "within the cool-off");
  now = 13_000 + COOL_MS - 1;
  assert.equal(shed.admit(caller("b")).refused, "loop_behind", "still within it");
  now = 13_000 + COOL_MS;
  assert.ok("release" in shed.admit(caller("c")), "past it");
  // Back again soon: the cool-off doubles, up to COOL_MAX_MS.
  let cool = COOL_MS;
  for (let round = 0; round < 4; round++) {
    now += 3_000;
    lag = 3_000;
    cool = Math.min(COOL_MAX_MS, cool * 2);
    assert.equal(shed.admit(caller("d")).refused, "loop_behind");
    now += 5_000;
    lag = 0;
    assert.equal(shed.admit(caller("d")).refused, "loop_behind", `round ${round}: cooling from here`);
    now += cool - 1;
    assert.equal(shed.admit(caller("d")).refused, "loop_behind", `round ${round}: still cooling`);
    now += 1;
    assert.ok("release" in shed.admit(caller("e")), `round ${round}: let in after ${cool} ms`);
  }
  assert.equal(cool, COOL_MAX_MS);
  // A lag long after the last: no cool-off again.
  now += 120_000;
  lag = 3_000;
  assert.equal(shed.admit(caller("f")).refused, "loop_behind");
  lag = 0;
  assert.ok("release" in shed.admit(caller("f")));
  assert.equal(shed.refused().loop_behind > 0, true);
});

test("one stall, however long its lag, is not a loop behind: reads are refused only while the loop was held for HELD_PCT of the window", () => {
  let loop = { lagMs: 900, busyMs: 900 };
  const shed = new LoadShed(SETTINGS, () => loop);
  assert.ok("release" in shed.admit(caller("a")), "one 900 ms stall in 5 s: 18% held");
  loop = { lagMs: 900, busyMs: 2_400 };
  assert.ok("release" in shed.admit(caller("b")), "48% held");
  loop = { lagMs: 900, busyMs: 2_500 };
  assert.equal(shed.admit(caller("c")).refused, "loop_behind", "half the window held");
  loop = { lagMs: 400, busyMs: 5_000 };
  const calm = new LoadShed(SETTINGS, () => loop);
  assert.ok("release" in calm.admit(caller("d")), "held all along in short holds under the lag bound");
});

test("one stall that is over is not a loop behind however long it was: the reads that waited on it are answered; holds one after another still are", () => {
  let now = 0;
  const watch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const advance = (ms) => ((now += ms), watch.tick());
  const shed = new LoadShed({ ...SETTINGS, reads: 100, callerReads: 100 }, () => ({ lagMs: watch.lagMs(), busyMs: watch.busyMs(), longestMs: watch.longestMs() }), { now: () => now });
  for (let i = 0; i < 20; i++) advance(250);
  // One 4.4 s hold (a run's start planning its holds), then the loop on time again.
  advance(250 + 4_400);
  assert.ok(watch.lagMs() >= 4_000 && watch.busyMs() >= 2_500, "lag and busy time both past their bounds");
  assert.ok("release" in shed.admit(caller("a")), "the read that waited on the stall is answered");
  advance(250);
  assert.ok("release" in shed.admit(caller("b")));
  assert.equal(shed.refused().loop_behind, 0);
  // Holds one after another: six of 600 ms.
  for (let i = 0; i < 20; i++) advance(250);
  for (let i = 0; i < 6; i++) advance(250 + 600);
  assert.ok(watch.busyMs() - watch.longestMs() >= 2_500, "held for half the window by holds other than the longest");
  assert.equal(shed.admit(caller("c")).refused, "loop_behind");
});

test("the loop watch's longest hold is its part within the window, a hold still going among them", () => {
  let now = 0;
  const watch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const advance = (ms) => ((now += ms), watch.tick());
  for (let i = 0; i < 4; i++) advance(250);
  assert.equal(watch.longestMs(), 0);
  advance(250 + 800);
  advance(250 + 700);
  assert.equal(watch.longestMs(), 800);
  now += 250 + 900;
  assert.equal(watch.longestMs(), 900, "a hold still going counts");
  watch.tick();
  // The 900 ms hold ran from 3.25 s to 4.15 s. With the loop on time for 4.5 s after it, the window starts at 3.65 s.
  for (let i = 0; i < 18; i++) advance(250);
  assert.equal(watch.longestMs(), 500, "its part within the window");
});

test("the loop watch's busy time is all its holds within its window, a hold still going among them", () => {
  let now = 0;
  const watch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const advance = (ms) => ((now += ms), watch.tick());
  for (let i = 0; i < 4; i++) advance(250);
  assert.equal(watch.busyMs(), 0);
  advance(250 + 800);
  advance(250 + 700);
  assert.equal(watch.busyMs(), 1_500);
  now += 250 + 600;
  assert.equal(watch.busyMs(), 2_100, "a hold still going counts");
  for (let i = 0; i < 25; i++) advance(250);
  assert.equal(watch.busyMs(), 0, "out of the window");
});

test("the loop watch's busy time counts only the part of a hold within its window", () => {
  let now = 0;
  const watch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const advance = (ms) => ((now += ms), watch.tick());
  advance(250 + 3_000);
  assert.equal(now, 3_250);
  while (now < 6_000) advance(250);
  // The hold ran from 250 ms to 3,250 ms; the window is now 1,000 ms to 6,000 ms.
  assert.equal(watch.busyMs(), 2_250);
});

test("the loop watch's lag is the 99th percentile of its ticks' lateness over its window, a hold still going among them", () => {
  let now = 0;
  const watch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const advance = (ms) => ((now += ms), watch.tick());
  assert.equal(watch.lagMs(), 0);
  for (let i = 0; i < 10; i++) advance(250);
  assert.equal(watch.lagMs(), 0);
  advance(250 + 3_000);
  assert.equal(watch.lagMs(), 3_000);
  for (let i = 0; i < 19; i++) advance(250);
  assert.equal(watch.lagMs(), 3_000, "still within the window");
  advance(250);
  assert.equal(watch.lagMs(), 0, "out of it");
  now += 250 + 900;
  assert.equal(watch.lagMs(), 900, "a hold still going counts");
});

test("the gauge line says the reads in flight and those refused, by why, as numbers", () => {
  const line = serverGaugeLine({ p50Ms: 1, p99Ms: 2, maxMs: 3, heapUsedBytes: 0, heapTotalBytes: 0, rssBytes: 0, inFlight: 1, readAhead: { missed: 0, failed: 0 }, shed: { reads: 5, refused: { loop_behind: 7, server_busy: 0, caller_busy: 2 } } });
  assert.match(line, /reads_in_flight=5 shed_loop_behind=7 shed_server_busy=0 shed_caller_busy=2/);
  assert.doesNotMatch(serverGaugeLine({ p50Ms: 1, p99Ms: 2, maxMs: 3, heapUsedBytes: 0, heapTotalBytes: 0, rssBytes: 0, inFlight: 1, readAhead: { missed: 0, failed: 0 } }), /shed_/, "off: none");
});

/** A server whose store holds a read of run `run-held` until `release()`, on a loop watch the test ticks. */
async function heldServer(t, shed, more = {}) {
  let open;
  let gate = new Promise((resolve) => (open = resolve));
  // Resolves once a read of run-held is in the store, so in flight: its lane is taken.
  let reach;
  const reached = new Promise((resolve) => (reach = resolve));
  const held = async (options) => {
    const store = await openStore(options);
    const runs = store.runs;
    const get = runs.get.bind(runs);
    runs.get = async (id, ...rest) => {
      if (id === "run-held") reach(), await gate;
      return get(id, ...rest);
    };
    return store;
  };
  let now = 0;
  const loopWatch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
  const server = await serve(t, { runner: false, openStore: held, loopWatch, shed, ...more });
  return {
    server,
    reached,
    hold: (ms) => ((now += 250 + ms), loopWatch.tick()),
    calm: () => {
      for (let i = 0; i < 40; i++) (now += 250), loopWatch.tick();
    },
    release: () => (open(), (gate = Promise.resolve())),
    as: (person) => (method, path, body) => fetch(`${server.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${server.token}`, ...(person ? { "agentrun-caller": person } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }),
  };
}

const answer = async (response) => ({ status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json().catch(() => null) });

test("a read past its person's bound is 429 rate_limited with Retry-After, nothing read; another person's read and a write go on", { timeout: 60_000 }, async (t) => {
  const { server, as, release } = await heldServer(t, { ...DEFAULT_SHED, callerReads: 1 });
  const first = as("user:alice")("GET", "/runs/run-held");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const refused = await answer(await as("user:alice")("GET", "/runs/run-other"));
  assert.equal(refused.status, 429);
  assert.equal(refused.retryAfter, "1");
  assert.equal(refused.body.error.code, "rate_limited");
  assert.equal(refused.body.error.retryable, true);
  assert.equal(refused.body.error.retry_after_ms, 1_000);
  assert.equal(refused.body.error.details.reason, "caller_busy");
  assert.equal((await as("user:bob")("GET", "/runs/run-other")).status, 404, "another person's read is served");
  assert.ok(![429, 503].includes((await as("user:alice")("POST", "/runs/run-other/cancel")).status), "a write is never refused");
  release();
  assert.equal((await first).status, 404);
  assert.equal((await as("user:alice")("GET", "/runs/run-other")).status, 404, "its place freed once the first was answered");
  assert.equal((await client(server.baseUrl, server.token)("GET", "/health")).status, 200);
});

test("a refused read's log line says its lane was a person's, with its bound, and neither the line nor the answer names the person or the token", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const { server, as, release } = await heldServer(t, { ...DEFAULT_SHED, callerReads: 1 }, { log: (line) => lines.push(line) });
  const first = as("user:alice")("GET", "/runs/run-held");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const refused = await as("user:alice")("GET", "/runs/run-other");
  const body = await refused.text();
  assert.equal(refused.status, 429);
  release();
  await first;
  const shedLines = lines.filter((line) => line.includes("event=read_shed"));
  assert.equal(shedLines.length, 1);
  assert.match(shedLines[0], /reason=caller_busy lane=person lane_id=[0-9a-f]{8} lane_cap=1 lane_in_flight=1 /);
  for (const said of [shedLines[0], body]) {
    assert.doesNotMatch(said, /alice/);
    assert.ok(!said.includes(server.token), "no token");
  }
});

test("a read sent with a server token for no one is refused in the host lane at its own bound, and logged as the host's", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const { server, as, release } = await heldServer(t, { ...DEFAULT_SHED }, { log: (line) => lines.push(line) });
  const held = Array.from({ length: DEFAULT_SHED.hostReads }, () => as()("GET", "/runs/run-held"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const refused = await as()("GET", "/runs/run-other");
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).error.details.reason, "caller_busy");
  release();
  await Promise.all(held);
  const shedLines = lines.filter((line) => line.includes("event=read_shed"));
  assert.equal(shedLines.length, 1);
  assert.equal(DEFAULT_SHED.hostReads, 32);
  assert.match(shedLines[0], /reason=caller_busy lane=host lane_id=[0-9a-f]{8} lane_cap=32 lane_in_flight=32 /);
  assert.ok(!shedLines[0].includes(server.token), "no token");
});

test("a log that throws on the refusal line changes nothing in the answer: the same 429, body and Retry-After", { timeout: 60_000 }, async (t) => {
  const refusedWith = async (log) => {
    const { as, reached, release } = await heldServer(t, { ...DEFAULT_SHED, callerReads: 1 }, { log });
    const first = as("user:alice")("GET", "/runs/run-held");
    await reached;
    const refused = await answer(await as("user:alice")("GET", "/runs/run-other"));
    release();
    await first;
    // Each answer has its own request id; everything else in it is the same.
    assert.match(refused.body.error.request_id, /^req_/);
    delete refused.body.error.request_id;
    return refused;
  };
  let thrown = 0;
  const throwing = await refusedWith((line) => {
    if (line.includes("event=read_shed")) throw new Error(`the sink is down (${++thrown})`);
  });
  const quiet = await refusedWith(() => undefined);
  assert.equal(thrown, 1, "the sink was told, and threw");
  assert.equal(throwing.status, 429);
  assert.equal(throwing.retryAfter, "1");
  assert.equal(throwing.body.error.details.reason, "caller_busy");
  assert.deepEqual(throwing, quiet);
});

test("only the timeline's stream or long poll goes uncounted: another read that names a wait or a stream is counted as any read", { timeout: 60_000 }, async (t) => {
  const { server, as, release } = await heldServer(t, { ...DEFAULT_SHED, callerReads: 1 });
  const alice = as("user:alice");
  const first = alice("GET", "/runs/run-held");
  await new Promise((resolve) => setTimeout(resolve, 200));
  // If a list or a run read naming wait_ms or an event stream were let past the bound, these would be answered.
  assert.equal((await answer(await alice("GET", "/runs?wait_ms=1"))).body?.error?.details?.reason, "caller_busy", "a list naming wait_ms");
  const streamed = await fetch(`${server.baseUrl}/runs/run-other`, { headers: { authorization: `Bearer ${server.token}`, "agentrun-caller": "user:alice", accept: "text/event-stream" } });
  assert.equal((await answer(streamed)).body?.error?.details?.reason, "caller_busy", "a run read asking for a stream");
  assert.equal((await alice("GET", "/runs/run-other/timeline?wait_ms=1")).status, 404, "the timeline's long poll is not counted");
  release();
  assert.equal((await first).status, 404);
});

test("a read an MCP tool makes in process gives its place back when it is refused, so refusals never use up its caller's reads", { timeout: 60_000 }, async (t) => {
  const { server, as } = await heldServer(t, { ...DEFAULT_SHED, hostReads: 1 });
  const rpc = (id) => fetch(`${server.baseUrl}/mcp`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "runs_get", arguments: { run_id: "run-missing" } } }) });
  for (let id = 1; id <= 3; id++) {
    const res = await rpc(id);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.doesNotMatch(text, /as many reads under way/, `call ${id} is the run's refusal, not the bound's`);
  }
  assert.equal((await as(undefined)("GET", "/runs")).status, 200, "the host's place is free");
});

test("a route's own read in process shares its request's place: a host with one place still reads the computers' providers", { timeout: 60_000 }, async (t) => {
  const { as } = await heldServer(t, { ...DEFAULT_SHED, hostReads: 1 });
  const providers = await answer(await as(undefined)("GET", "/computers/providers"));
  assert.equal(providers.status, 200, JSON.stringify(providers.body));
});

test("while the loop is behind, reads are 503 before they start; the health checks, a write and the host's light list of working runs are served", { timeout: 60_000 }, async (t) => {
  const { as, hold, calm } = await heldServer(t, undefined);
  const host = as(undefined);
  assert.equal((await host("GET", "/runs")).status, 200);
  // Holds one after another: six of 600 ms, the loop held for 3.6 s of the 5 s window.
  for (let i = 0; i < 6; i++) hold(600);
  const refused = await answer(await host("GET", "/runs"));
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.details.reason, "loop_behind");
  assert.equal(refused.retryAfter, "5");
  assert.equal((await host("GET", "/runs?status=working&view=light")).status, 200, "the sweep's list");
  assert.equal((await host("GET", "/health")).status, 200);
  assert.equal((await host("GET", "/capabilities")).status, 200);
  const start = await host("POST", "/runs", {});
  assert.ok(start.status >= 400 && start.status < 500, `a start is answered in its own words, not refused: ${start.status}`);
  calm();
  assert.equal((await host("GET", "/runs")).status, 200, "served again once the loop caught up");
});

test("a server serves the reads that waited on one stall once it is over, however long it was", { timeout: 60_000 }, async (t) => {
  const { as, hold } = await heldServer(t, undefined);
  const host = as(undefined);
  // One 4.4 s hold (a run's start planning its holds), then a tick on time.
  hold(4_400);
  hold(0);
  const read = await answer(await host("GET", "/runs"));
  assert.equal(read.status, 200, JSON.stringify(read.body));
});

test("AGENTRUN_SHED=0's server (shed: false) refuses no read, whatever the loop's lag", { timeout: 60_000 }, async (t) => {
  const { as, hold } = await heldServer(t, false);
  hold(3_000);
  assert.equal((await as(undefined)("GET", "/runs")).status, 200);
});
