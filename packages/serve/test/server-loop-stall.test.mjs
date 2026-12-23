// A server whose event loop is held says so, and says what held it. Its loop watch (liveness.ts) tells each hold past its
// stall bound once it is over (onStall), and the server writes a `server_loop_stall` line naming the work that overlapped
// it (loop-doing.ts): the requests it was serving, the listings it was building, the webhook notices it was reading, each
// with how long it ran, background builds first and then requests, newest first. Every minute a `server_gauge` line says the loop's delay (median, 99th percentile,
// longest), its heap and resident memory, and the work under way. A stall that once left only 500s and connections ended
// as idle names its own work.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { serve } from "./support.mjs";

const { LoopWatch } = await import("../dist/liveness.js");
const { DOING_KEPT, DOING_NAMED, LoopDoing, loopDoing } = await import("../dist/loop-doing.js");
const { loopDelayMs, SERVER_GAUGE_EVERY_MS, serverGaugeLine, startServerGauge } = await import("../dist/server-gauge.js");

const MIB = 1024 * 1024;
const fieldsOf = (line) => Object.fromEntries([...line.matchAll(/(\w+)=("[^"]*"|\S+)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, "")]));

/** A LoopWatch on a clock the test moves, ticked by the test: `advance(ms)` moves the clock and ticks once. */
function watchOnClock(stallMs = 2_000) {
  let now = 0;
  const watch = new LoopWatch({ stallMs, now: () => now, tickMs: 250, windowMs: 5_000 });
  return { watch, advance: (ms) => ((now += ms), watch.tick()) };
}

test("the loop watch tells each hold of its stall bound or more, once it is over, with how long it was; a shorter one, none", () => {
  const clock = watchOnClock(2_000);
  const told = [];
  clock.watch.onStall((ms) => told.push(ms));
  clock.watch.onStall(() => {
    throw new Error("a listener's throw is its own");
  });
  clock.advance(250);
  clock.advance(250 + 1_999);
  assert.deepEqual(told, [], "1999 ms late: no stall");
  clock.advance(250 + 2_000);
  clock.advance(250 + 27_000);
  assert.deepEqual(told, [2_000, 27_000]);
});

test("the work during a hold: under way now, or ended within it, background builds first and then requests, newest first; work that ended before it, or a second end, counts for nothing", () => {
  let now = 0;
  const doing = new LoopDoing(() => now);
  const listing = doing.begin("listing run-1");
  now = 10;
  const early = doing.begin("GET /v2/agents");
  now = 20;
  early();
  now = 100;
  const read = doing.begin("GET /v2/runs/run-2");
  now = 110;
  const live = doing.begin("GET /v2/live");
  now = 112;
  live();
  live();
  now = 120;
  assert.equal(doing.inFlight(), 2);
  // The last 50 ms: 70 to 120.
  assert.deepEqual(doing.during(50), [
    { label: "listing run-1", ms: 120 },
    { label: "GET /v2/live", ms: 2 },
    { label: "GET /v2/runs/run-2", ms: 20 },
  ]);
  listing();
  read();
  assert.equal(doing.inFlight(), 0);
  assert.deepEqual(doing.during(1).map((work) => work.label), ["listing run-1", "GET /v2/runs/run-2"], "ended at the hold's end: still in it");
});

test("streams held open long before a hold never crowd out the work that held it: a newer build or request is named", () => {
  let now = 0;
  const doing = new LoopDoing(() => now);
  for (let i = 0; i < DOING_NAMED; i++) doing.begin(`GET /v2/runs/run-${i}/timeline`), (now += 1_000);
  now = 60_000;
  doing.begin("GET /v2/runs/run-big");
  doing.begin("listing run-big");
  now = 90_000;
  const named = doing.during(30_000).map((work) => work.label);
  assert.equal(named.length, DOING_NAMED);
  assert.deepEqual(named.slice(0, 2), ["listing run-big", "GET /v2/runs/run-big"], JSON.stringify(named));
  assert.ok(!named.includes("GET /v2/runs/run-0/timeline"), "the oldest stream is the one left out");
});

test("the work under way now: each by its pattern, read when asked, builds first and then requests, newest first; none that ended", () => {
  let now = 0;
  const doing = new LoopDoing(() => now);
  let route = "GET other";
  doing.begin("GET /v2/runs/run_1", () => route);
  now = 10;
  doing.begin("listing run_2");
  doing.begin("GET /v2/health")();
  now = 30;
  route = "GET /v2/runs/{run_id}";
  assert.deepEqual(doing.underWay(), [{ label: "listing run_2", ms: 20 }, { label: "GET /v2/runs/{run_id}", ms: 30 }]);
});

test("work that ended is kept by its label alone: what its pattern held, a request, is let go", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const doing = new LoopDoing();
  const held = (() => {
    const req = { url: "/v2/runs/run_1" };
    doing.begin("GET /v2/runs/run_1", () => `GET ${req.url}`)();
    return new WeakRef(req);
  })();
  await sleep(10);
  gc();
  assert.equal(held.deref(), undefined);
  assert.equal(doing.during(60_000)[0].label, "GET /v2/runs/run_1", "still named for a stall that saw it");
});

test("the work during a hold names at most DOING_NAMED, and keeps only the last DOING_KEPT that ended", () => {
  // A build ends first, then requests: a build is named ahead of every request, so it is named while it is kept, and is
  // not once DOING_KEPT later ones pushed it out.
  const ended = (requests) => {
    let now = 0;
    const doing = new LoopDoing(() => now);
    const build = doing.begin("listing first");
    now += 1;
    build();
    for (let i = 0; i < requests; i++) {
      const end = doing.begin(`GET /r${i}`);
      now += 1;
      end();
    }
    return doing.during(1_000_000).map((work) => work.label);
  };
  const kept = ended(DOING_KEPT - 1);
  assert.equal(kept.length, DOING_NAMED);
  assert.equal(kept[0], "listing first", "kept while DOING_KEPT hold it");
  const pushed = ended(DOING_KEPT + 10);
  assert.equal(pushed.length, DOING_NAMED);
  assert.ok(!pushed.includes("listing first"), `pushed out by DOING_KEPT later ones: ${pushed}`);
  assert.equal(pushed[0], `GET /r${DOING_KEPT + 9}`, "the newest named first");
  assert.deepEqual(new LoopDoing(() => 0).during(1_000), [], "nothing under way, nothing ended: none");
});

test("the gauge line: the loop's delay median, 99th percentile and longest, heap used and total, resident memory, the work under way, and the reads built again inside a snapshot", () => {
  assert.equal(SERVER_GAUGE_EVERY_MS, 60_000);
  const line = serverGaugeLine({ p50Ms: 10.4, p99Ms: 210.6, maxMs: 27_695.2, heapUsedBytes: 512 * MIB, heapTotalBytes: 700 * MIB, rssBytes: 1_100 * MIB, inFlight: 7, readAhead: { missed: 2, failed: 1 } });
  assert.match(line, /event=server_gauge /);
  const fields = fieldsOf(line);
  assert.deepEqual(
    [fields.loop_p50_ms, fields.loop_p99_ms, fields.loop_max_ms, fields.heap_used_mib, fields.heap_total_mib, fields.rss_mib, fields.in_flight, fields.read_ahead_missed, fields.read_ahead_failed],
    ["10", "211", "27695", "512", "700", "1100", "7", "2", "1"],
  );
});

test("the gauge says the reads built again inside a snapshot over each interval, 0 when none were", async () => {
  const lines = [];
  const counts = { missed: 5, failed: 3 };
  const gauge = startServerGauge({ write: (line) => lines.push(line), inFlight: () => 0, everyMs: 30, fallbacks: () => counts });
  const said = async (n) => {
    for (let i = 0; i < 200 && lines.length < n; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await said(1);
  counts.missed += 2;
  counts.failed += 1;
  const at = lines.length;
  await said(at + 1);
  const next = lines.length;
  await said(next + 1);
  gauge.stop();
  const of = (line) => [fieldsOf(line).read_ahead_missed, fieldsOf(line).read_ahead_failed];
  assert.deepEqual(of(lines[0]), ["0", "0"], "the counts before the gauge started are not this interval's");
  assert.ok(lines.slice(at - 1).some((line) => of(line)[0] === "2" && of(line)[1] === "1"), lines.join("\n"));
  assert.deepEqual(of(lines.at(-1)), ["0", "0"], "an interval with none says 0");
  const total = lines.reduce((sum, line) => sum + Number(of(line)[0]), 0);
  assert.equal(total, 2, "each said once");
});

test("the gauge says its line every interval until stopped, with this process's figures", async () => {
  const lines = [];
  const gauge = startServerGauge({ write: (line) => lines.push(line), inFlight: () => 3, everyMs: 30 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  gauge.stop();
  const said = lines.length;
  assert.ok(said >= 2, `${said} lines`);
  const fields = fieldsOf(lines.at(-1));
  assert.equal(fields.in_flight, "3");
  assert.ok(Number(fields.rss_mib) > 0 && Number(fields.heap_used_mib) > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(lines.length, said, "none after its stop");
});

test("the gauge's counts are the process's own: a read ahead that failed in a view is said on the next line", async () => {
  const { readAheadSaid } = await import("../dist/read-ahead.js");
  const lines = [];
  const gauge = startServerGauge({ write: (line) => lines.push(line), inFlight: () => 0, everyMs: 30 });
  const warn = console.warn;
  const warned = [];
  console.warn = (line) => warned.push(line);
  try {
    readAheadSaid("view", "run-9")("StoreDeadline", "failed");
  } finally {
    console.warn = warn;
  }
  for (let i = 0; i < 200 && !lines.some((line) => fieldsOf(line).read_ahead_failed === "1"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  gauge.stop();
  assert.ok(lines.some((line) => fieldsOf(line).read_ahead_failed === "1"), lines.join("\n"));
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^at=\S+ event=read_ahead_failed reader=view run=run-9 read=StoreDeadline$/);
});

test("a delay the monitor recorded reads past its own 20 ms sampling interval, never below 0", () => {
  assert.equal(loopDelayMs(20e6), 0, "a sample of the interval alone is no delay");
  assert.ok(Math.abs(loopDelayMs(20.4e6) - 0.4) < 1e-9, "0.4 ms past it");
  assert.equal(loopDelayMs(1_520e6), 1_500, "a loop held 1.5 s");
  assert.equal(loopDelayMs(5e6), 0, "never below 0");
  assert.equal(loopDelayMs(Number.NaN), 0);
  assert.equal(loopDelayMs(Number.POSITIVE_INFINITY), 0);
});

test("an idle loop's gauge reads no delay: the monitor's own sampling interval is not the loop's", async () => {
  // The real monitor on this idle loop. A line is the least delayed of three, so a burst of the host's other work during one
  // interval (the suite runs files side by side) does not decide it; the interval itself is in every line, so before the
  // fix all three read 20 or more.
  const lines = [];
  const gauge = startServerGauge({ write: (line) => lines.push(line), inFlight: () => 0, everyMs: 300 });
  for (let i = 0; i < 200 && lines.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  gauge.stop();
  assert.ok(lines.length >= 3, `${lines.length} lines`);
  const least = Math.min(...lines.map((line) => Number(fieldsOf(line).loop_p50_ms)));
  assert.ok(least < 2, lines.join("\n"));
});

test("a server that logs starts its gauge, and its close stops it", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { runner: false, log: (line) => lines.push(line), gaugeEveryMs: 50 });
  const gauges = () => lines.filter((line) => line.includes("event=server_gauge")).length;
  for (let i = 0; i < 200 && gauges() < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(gauges() >= 2, "the gauge says its line");
  await server.stop();
  const said = gauges();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(gauges(), said, "none after the close");
});

test("a server whose loop is held past its bound logs server_loop_stall with how long, naming the request it was serving and one that ended within the hold", { timeout: 120_000 }, async (t) => {
  const clock = watchOnClock(2_000);
  const lines = [];
  const server = await serve(t, { runner: false, loopWatch: clock.watch, log: (line) => lines.push(line) });
  const { port } = new URL(server.url);
  // A request under way: its body is still coming.
  const pending = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v2/runs?x=secret-query", headers: { "content-type": "application/json", "content-length": "1000" } });
  pending.on("error", () => undefined);
  pending.write("{");
  t.after(() => pending.destroy());
  for (let i = 0; i < 100 && loopDoing.inFlight() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  // One answered just now.
  assert.equal((await fetch(`${server.url}/v2/live`)).status, 200);
  clock.advance(250);
  assert.equal(lines.filter((line) => line.includes("event=server_loop_stall")).length, 0, "no stall yet");
  clock.advance(250 + 3_000);
  const stalls = lines.filter((line) => line.includes("event=server_loop_stall"));
  assert.equal(stalls.length, 1, lines.join("\n"));
  const fields = fieldsOf(stalls[0]);
  assert.equal(fields.held_ms, "3000");
  assert.match(fields.doing, /POST \/v2\/runs \d+ms/, "the request under way");
  assert.doesNotMatch(fields.doing, /secret-query/, "never its query");
  // The live request ended in real time within 3000 ms of the stall line.
  assert.match(fields.doing, /GET \/v2\/live \d+ms/, "the request that ended within the hold");
});

test("a listing's build is work under way while it builds: a stall during it names the run", { timeout: 60_000 }, async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { createLister } = await import("../dist/run-listing.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Listed" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run-listed", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const deps = { origin: "http://127.0.0.1:7340", serverSecrets: () => [] };
  const lister = createLister(store, () => deps, { idleMs: Infinity });
  t.after(() => lister.stop());
  let during;
  // Read while the build is under way: the build's own store read of the run.
  const runs = store.runs;
  const get = runs.get.bind(runs);
  runs.get = async (...args) => ((during ??= loopDoing.during(0).map((one) => one.label)), get(...args));
  t.after(() => void (runs.get = get));
  await lister.build("run-listed", (await store.runs.listMark("run-listed")) ?? 0, deps);
  assert.ok(during?.includes("listing run-listed"), JSON.stringify(during));
});

test("a start's catch-up builds each end's notice as work under way: a stall during it names the run", { timeout: 60_000 }, async (t) => {
  const { askerStore, endedInStore, hadWebhook, ofType, receiver, startWithRunner } = await import("./webhook-support.mjs");
  const { scratch } = await import("./support.mjs");
  const { join } = await import("node:path");
  const hook = await receiver(t);
  const data = join(await scratch(t), "agents");
  await hadWebhook(t, data, hook);
  // The run ends with no server up: the next server's start reads its end and builds its notice (webhooks.ts catchUp).
  await endedInStore(await askerStore(t, data), "asker", "run-caught-up");
  const next = await startWithRunner(t, { data, runner: false });
  t.after(() => next.close());
  await hook.when((got) => ofType(got, "run.ended").length === 1, "the catch-up's run.ended", data);
  assert.ok(loopDoing.during(Number.MAX_SAFE_INTEGER).some((work) => work.label === "notice run-caught-up"), "the catch-up's notice build is named");
});
