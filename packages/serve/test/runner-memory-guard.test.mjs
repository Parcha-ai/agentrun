// A runner's memory guard (runner/memory-pressure.ts): what its container holds of its memory limit, read from the
// container's cgroup as the OOM killer reads it (usage less the page cache it can drop), on the gauge line and in its
// claim pause. A runner at 85% of its limit claims nothing until it is below 80%: a claim then could take the container to
// its OOM kill, and every run on it with it. A pause, not a refusal: nothing goes on its presence row, so the server never
// fails the runs queued meanwhile or refuses a launch for it.
import assert from "node:assert/strict";
import { test } from "node:test";

const { MEMORY_HIGH, MEMORY_RECLAIM_PCT, MEMORY_REFUSE_PCT, cgroupDirs, containerMemory, memoryGate } = await import("../dist/runner/memory-pressure.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { runnersRefused } = await import("../dist/runner/presence.js");
const { queue, stores, until } = await import("./runner-support.mjs");
const { gaugeLine, startRunnerGauge } = await import("../dist/runner/runner-metrics.js");

const MIB = 1024 * 1024;

/** A cgroup file reader over `files` (paths under the root to contents); a path not there throws as a missing file does. */
const cgroup = (files) => (path) => {
  const name = path.replace(/^\/cg\//, "");
  if (!(name in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return files[name];
};

/** What containerMemory reads: the fullest level's figures, its level, and what each level read holds and its limit
 *  (`levels` and `limits`, by level in MiB; the fullest alone when omitted). */
const reading = (level, usedMib, limitMib, levels = { [level]: usedMib }, limits = { [level]: limitMib }) => ({ usedBytes: usedMib * MIB, limitBytes: limitMib * MIB, level, usedAt: new Map(Object.entries(levels).map(([at, mib]) => [at, mib * MIB])), limitAt: new Map(Object.entries(limits).map(([at, mib]) => [at, mib * MIB])) });

const fieldsOf = (line) => Object.fromEntries(line.split(" ").slice(1).map((pair) => pair.split("=")));

test("cgroup v2: the container's memory is memory.current less the inactive page cache, of memory.max", () => {
  const read = cgroup({
    "memory.current": `${900 * MIB}\n`,
    "memory.max": `${1024 * MIB}\n`,
    "memory.stat": `anon ${700 * MIB}\nfile ${200 * MIB}\nactive_file ${50 * MIB}\ninactive_file ${100 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", read), reading("v2:/", 800, 1024));
});

test("cgroup v1: memory.usage_in_bytes less total_inactive_file, of memory.limit_in_bytes", () => {
  const read = cgroup({
    "memory/memory.usage_in_bytes": `${600 * MIB}`,
    "memory/memory.limit_in_bytes": `${2048 * MIB}`,
    "memory/memory.stat": `cache ${200 * MIB}\ntotal_inactive_file ${150 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", read), reading("v1:/", 450, 2048));
});

test("a container with no limit, or no cgroup to read, has no memory to guard", () => {
  assert.equal(containerMemory("/cg", cgroup({ "memory.current": "1000", "memory.max": "max\n", "memory.stat": "inactive_file 0\n" })), undefined);
  assert.equal(containerMemory("/cg", cgroup({ "memory/memory.usage_in_bytes": "1000", "memory/memory.limit_in_bytes": "9223372036854771712", "memory/memory.stat": "" })), undefined);
  assert.equal(containerMemory("/cg", cgroup({})), undefined);
  assert.equal(containerMemory("/cg", cgroup({ "memory.current": "junk", "memory.max": "1024", "memory.stat": "" })), undefined);
});

test("a stat file without the inactive page cache counts all the usage", () => {
  const read = cgroup({ "memory.current": `${512 * MIB}`, "memory.max": `${1024 * MIB}`, "memory.stat": "anon 1\n" });
  assert.deepEqual(containerMemory("/cg", read), reading("v2:/", 512, 1024));
});

test("the gate refuses from 85% of the limit, and claims again only below 80%", async () => {
  assert.equal(MEMORY_REFUSE_PCT, 85);
  assert.equal(MEMORY_RECLAIM_PCT, 80);
  let pct = 84;
  const gate = memoryGate(() => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB }));
  assert.equal(await gate(false), undefined, "84% claims");
  pct = 85;
  assert.equal(await gate(false), MEMORY_HIGH, "85% refuses");
  pct = 92;
  assert.equal(await gate(true), MEMORY_HIGH, "the same words while it refuses, so the runner says the change once");
  pct = 82;
  assert.equal(await gate(false), MEMORY_HIGH, "still refusing between 80% and 85%");
  pct = 80;
  assert.equal(await gate(false), MEMORY_HIGH, "80% is not below 80%");
  pct = 79;
  assert.equal(await gate(false), undefined, "below 80% claims again");
  pct = 82;
  assert.equal(await gate(false), undefined, "and keeps claiming until 85%");
});

test("a container whose memory cannot be read is never refused by the memory gate", async () => {
  assert.equal(await memoryGate(() => undefined)(false), undefined);
  assert.equal(
    await memoryGate(() => {
      throw new Error("EACCES");
    })(false),
    undefined,
  );
});

test("the words say the limit, the two thresholds and why, and no figure that changes between polls", () => {
  assert.match(MEMORY_HIGH, /85%/);
  assert.match(MEMORY_HIGH, /80%/);
  assert.match(MEMORY_HIGH, /OOM/);
  assert.doesNotMatch(MEMORY_HIGH, /MiB/);
});

test("the gauge line says the container's memory and its share of the limit when it has them", () => {
  const memory = { usedBytes: 870 * MIB, limitBytes: 1024 * MIB };
  assert.deepEqual(fieldsOf(gaugeLine("r1", 2, 4, 300 * MIB, 12, memory)), { event: "runner_gauge", runner: "r1", active: "2", slots: "4", rss_mib: "300", loop_delay_ms: "12", mem_mib: "870", mem_limit_mib: "1024", mem_pct: "85" });
  assert.equal(fieldsOf(gaugeLine("r1", 2, 4, 300 * MIB, 12)).mem_pct, undefined, "none without a limit");
});

test("the running gauge reads the container's memory at each line", async () => {
  const lines = [];
  let used = 512;
  const gauge = startRunnerGauge({ runner: "r1", held: () => 1, slots: 2, write: (line) => lines.push(line), everyMs: 10, rssBytes: () => 0, loopDelayMs: () => 0, memory: () => ({ usedBytes: used * MIB, limitBytes: 1024 * MIB }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  used = 1000;
  await new Promise((resolve) => setTimeout(resolve, 25));
  gauge.stop();
  assert.equal(fieldsOf(lines[0]).mem_pct, "50");
  assert.equal(fieldsOf(lines.at(-1)).mem_pct, "98");
});

test("a runner's memory is its claim pause and its disk its claim gate: the pause reads the memory it is handed, the gate the disk gate's store", async () => {
  const { runnerGates } = await import("../dist/runner/main.js");
  const reads = [];
  const store = { settings: { get: async (key) => (reads.push(key), null) } };
  let pct = 90;
  const { claimPause, claimGate } = runnerGates(store, "/nonexistent-data-dir", {}, "postgres", () => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB }));
  assert.equal(await claimPause(true), MEMORY_HIGH, "the memory it was handed, at 90%");
  assert.deepEqual(reads, [], "the pause reads no store");
  pct = 10;
  assert.equal(await claimPause(true), undefined);
  assert.notEqual(await claimGate(true), MEMORY_HIGH, "the gate is the disk's, never the memory's words");
  assert.notDeepEqual(reads, [], "and it read the disk gate's store");
});

const TIMING = { leaseMs: 60_000, renewEveryMs: 50, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 20 };

/** Loops that hold their turn until the runner closes: the runs started, by id. */
function heldLoops() {
  const started = new Set();
  const ends = [];
  const createLoop = () => {
    let end;
    const ended = new Promise((resolve) => (end = resolve));
    ends.push(() => end({ state: "interrupted" }));
    return {
      async start(claim) {
        started.add(claim.runId);
        return ended;
      },
      async command() {
        return { taken: true };
      },
      async stop() {
        end({ state: "interrupted" });
      },
    };
  };
  return { started, createLoop, endAll: () => ends.forEach((end) => end()) };
}

test("while its memory pauses it, a runner claims nothing and its presence row stays a claiming runner's, so the run queued waits; below 80% it claims it", async (t) => {
  const { server, runners: [store] } = await stores();
  await queue(server, "run-waits");
  const loops = heldLoops();
  const events = [];
  let beats = 0;
  let pct = 90;
  const runner = startRunner({ store, createLoop: loops.createLoop, name: "runner-full", claimPause: memoryGate(() => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB })), onEvent: (event) => events.push(event), onBeat: () => void beats++, ...TIMING });
  t.after(async () => {
    loops.endAll();
    await runner.close();
  });
  await until(async () => (await server.runners.live(60_000)).some((row) => row.runner === "runner-full" && row.refused === null), "the runner's presence row");
  await until(async () => beats >= 5, "five polls");
  assert.equal(loops.started.size, 0, "nothing claimed while paused");
  assert.equal(await runnersRefused(server.runners), undefined, "no refusal on its row: the server neither fails the queued run nor refuses a launch");
  assert.equal((await server.runs.get("run-waits")).state, "queued", "the run waits");
  assert.deepEqual(events.filter((event) => event.type === "pausing"), [{ type: "pausing", reason: MEMORY_HIGH }], "said once");
  assert.deepEqual(events.filter((event) => event.type === "refusing"), [], "and never as a refusal");

  pct = 79;
  await until(async () => loops.started.has("run-waits"), "the run is claimed below 80%");
  assert.deepEqual(events.filter((event) => event.type === "pausing").map((event) => event.reason), [MEMORY_HIGH, null]);
});

test("a pause asked fresh after a poll's claim gives the claimed run back untouched", async (t) => {
  const { server, runners: [store] } = await stores();
  await queue(server, "run-raced");
  const loops = heldLoops();
  const asked = [];
  const gated = [];
  const runner = startRunner({ store, createLoop: loops.createLoop, name: "runner-raced", claimPause: async (fresh) => (asked.push(fresh), fresh ? MEMORY_HIGH : undefined), claimGate: async (fresh) => void gated.push(fresh), ...TIMING });
  t.after(() => runner.close());
  await until(async () => asked.includes(true), "the pause is asked fresh after a claim");
  await until(async () => (await server.runs.get("run-raced"))?.runner === null, "the claim is released");
  assert.ok((await server.runs.claimable({ limit: 10 })).includes("run-raced"), "claimable again");
  assert.equal(loops.started.size, 0, "no loop started on it");
  assert.ok(gated.includes(true), "the claim gate is asked while paused too");
});

test("a disk refusal whose cause cleared leaves the presence row while memory still pauses the runner, and the runner claims only once both let it", async (t) => {
  const { server, runners: [store] } = await stores();
  await queue(server, "run-both");
  const loops = heldLoops();
  let pct = 90;
  let disk = "a test's disk refusal";
  let beats = 0;
  const runner = startRunner({ store, createLoop: loops.createLoop, name: "runner-both", claimPause: memoryGate(() => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB })), claimGate: async () => disk ?? undefined, onBeat: () => void beats++, ...TIMING });
  t.after(async () => {
    loops.endAll();
    await runner.close();
  });
  await until(async () => (await runnersRefused(server.runners))?.includes(disk), "the disk refusal on its row");
  disk = null;
  await until(async () => (await runnersRefused(server.runners)) === undefined, "the refusal leaves its row while memory still pauses it");
  const seen = beats;
  await until(async () => beats >= seen + 5, "five more polls");
  assert.equal(loops.started.size, 0, "still paused: nothing claimed");
  pct = 10;
  await until(async () => loops.started.has("run-both"), "claimed once memory lets it too");
});

test("cgroup dirs: the process's own cgroup, then each parent up to the mount; a path outside the mount is the mount", () => {
  assert.deepEqual(cgroupDirs("/"), [""]);
  assert.deepEqual(cgroupDirs("/kubepods/pod1/c1"), ["/kubepods/pod1/c1", "/kubepods/pod1", "/kubepods", ""]);
  assert.deepEqual(cgroupDirs("/../.."), [""]);
  assert.deepEqual(cgroupDirs(undefined), [""]);
});

test("under the host's cgroup namespace, the memory is read in the process's own cgroup, or the nearest parent with a limit", () => {
  const v2 = cgroup({
    "memory.max": "max",
    "system.slice/docker-abc.scope/memory.max": `${1024 * MIB}`,
    "system.slice/docker-abc.scope/memory.current": `${900 * MIB}`,
    "system.slice/docker-abc.scope/memory.stat": `inactive_file ${100 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", v2, () => "0::/system.slice/docker-abc.scope\n"), reading("v2:/system.slice/docker-abc.scope", 800, 1024));
  const pod = cgroup({
    "kubepods/pod1/c1/memory.max": "max",
    "kubepods/pod1/c1/memory.current": "1",
    "kubepods/pod1/memory.max": `${2048 * MIB}`,
    "kubepods/pod1/memory.current": `${1800 * MIB}`,
    "kubepods/pod1/memory.stat": "inactive_file 0\n",
  });
  assert.deepEqual(containerMemory("/cg", pod, () => "0::/kubepods/pod1/c1\n"), reading("v2:/kubepods/pod1", 1800, 2048), "the pod's limit when the container has none");
  const v1 = cgroup({
    "memory/memory.limit_in_bytes": "9223372036854771712",
    "memory/docker/abc/memory.limit_in_bytes": `${512 * MIB}`,
    "memory/docker/abc/memory.usage_in_bytes": `${500 * MIB}`,
    "memory/docker/abc/memory.stat": `total_inactive_file ${50 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", v1, () => "12:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n0::/\n"), reading("v1:/docker/abc", 450, 512), "v1's memory controller's line");
  assert.equal(containerMemory("/cg", v2, () => "0::/\n"), undefined, "its own namespace's root, with no limit: none");
  const both = cgroup({
    "kubepods/pod1/c1/memory.max": `${512 * MIB}`,
    "kubepods/pod1/c1/memory.current": `${100 * MIB}`,
    "kubepods/pod1/c1/memory.stat": "inactive_file 0\n",
    "kubepods/pod1/memory.max": `${1024 * MIB}`,
    "kubepods/pod1/memory.current": `${900 * MIB}`,
    "kubepods/pod1/memory.stat": "inactive_file 0\n",
  });
  assert.deepEqual(containerMemory("/cg", both, () => "0::/kubepods/pod1/c1\n"), reading("v2:/kubepods/pod1", 900, 1024, { "v2:/kubepods/pod1/c1": 100, "v2:/kubepods/pod1": 900 }, { "v2:/kubepods/pod1/c1": 512, "v2:/kubepods/pod1": 1024 }), "a parent fuller than the container's own limit is the one read");
  const v1both = cgroup({
    "memory/docker/abc/memory.limit_in_bytes": `${512 * MIB}`,
    "memory/docker/abc/memory.usage_in_bytes": `${100 * MIB}`,
    "memory/docker/memory.limit_in_bytes": `${1024 * MIB}`,
    "memory/docker/memory.usage_in_bytes": `${950 * MIB}`,
  });
  assert.deepEqual(containerMemory("/cg", v1both, () => "4:memory:/docker/abc\n"), reading("v1:/docker", 950, 1024, { "v1:/docker/abc": 100, "v1:/docker": 950 }, { "v1:/docker/abc": 512, "v1:/docker": 1024 }), "and on cgroup v1");
  const ownFuller = cgroup({
    "a/memory.max": `${100 * MIB}`,
    "a/memory.current": `${95 * MIB}`,
    "memory.max": `${1024 * MIB}`,
    "memory.current": `${200 * MIB}`,
  });
  assert.deepEqual(containerMemory("/cg", ownFuller, () => "0::/a\n"), reading("v2:/a", 95, 100, { "v2:/a": 95, "v2:/": 200 }, { "v2:/a": 100, "v2:/": 1024 }), "the container's own when it is the fuller");
});

// The server fixture removes its data in an after hook. Close this separately started runner in the test body,
// including on failure, so its claim and run writes have stopped before that hook runs.
async function withRunner(runner, body) {
  try {
    return await body();
  } finally {
    await runner.close();
  }
}

test("a failed test waits for a real runner's input write before removing its data", { timeout: 90_000 }, async (t) => {
  const { rm, readFile, stat } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { agent, serve } = await import("./support.mjs");
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const { localWorkspace, localFolderOf } = await import("../dist/workspace/local.js");
  const { within } = await import("./runner-support.mjs");
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("coder"))).status, 201);

  let releaseWrite;
  let startedWrite;
  const held = new Promise((resolve) => { releaseWrite = resolve; });
  const started = new Promise((resolve) => { startedWrite = resolve; });
  let inputFolder;
  let writeFinished = false;
  const prototype = Object.getPrototypeOf(localWorkspace(server.data));
  const write = prototype.write;
  const spy = t.mock.method(prototype, "write", async function (path, ...args) {
    const folder = localFolderOf(this);
    if (path === "inputs/message.md" && folder?.startsWith(`${server.data}/`)) {
      inputFolder = folder;
      startedWrite();
      await held;
      await write.call(this, path, ...args);
      writeFinished = true;
      return;
    }
    return write.call(this, path, ...args);
  });
  const runner = await runnerBeside(server.data, { env: process.env, drainMs: 0, readMemory: () => undefined, onLine: () => {} });
  let closing;
  const close = () => (closing ??= runner.close());
  let bodyEnded = false;
  const failure = new Error("test failure");
  const result = withRunner({ close }, async () => {
    const launched = await server.api("POST", "/agents/coder/runs", { input: { content: "Input to save." } });
    assert.equal(launched.status, 202);
    await within(started, "the input write starts", 30_000);
    bodyEnded = true;
    throw failure;
  });
  // Observe rejection immediately, including if an earlier assertion fails.
  let bodySettled = false;
  const observed = result.then(() => { bodySettled = true; }, (error) => { bodySettled = true; return error; });
  try {
    await until(() => bodyEnded && closing !== undefined, "runner shutdown begins", 30_000);
    let closed = false;
    void closing.then(() => { closed = true; }, () => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(writeFinished, false, "the actual input write is held");
    assert.equal(closed, false, "shutdown waits for the in-flight input write");
    assert.equal(bodySettled, false, "the test cannot finish and start fixture cleanup yet");
  } finally {
    releaseWrite();
    await observed;
    await close();
    spy.mock.restore();
  }
  assert.equal(await observed, failure, "the test failure returns after shutdown");
  assert.equal(writeFinished, true, "the write finishes before shutdown returns");
  assert.equal(await readFile(join(inputFolder, "inputs", "message.md"), "utf8"), "Input to save.");
  await server.stop();
  await rm(server.data, { recursive: true });
  await assert.rejects(stat(server.data), { code: "ENOENT" });
});

test("the runner beside a server (the CLI's start) pauses on its container's memory as the runner subcommand does: its run waits, a launch is taken, and below 80% it claims", { timeout: 90_000 }, async (t) => {
  const { agent, serve } = await import("./support.mjs");
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("coder"))).status, 201);
  let pct = 90;
  const lines = [];
  const runner = await runnerBeside(server.data, { env: process.env, readMemory: () => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB }), onLine: (line) => lines.push(line) });
  await withRunner(runner, async () => {
    const first = await server.api("POST", "/agents/coder/runs", { input: { content: "Say hi." } });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    // Past two of the server's sweeps of runs no runner here can take (server.ts REFUSED_SWEEP_MS, 2 s).
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.equal((await server.api("GET", `/runs/${first.body.run_id}`)).body.status, "queued", "the run waits: no runner refused it");
    const second = await server.api("POST", "/agents/coder/runs", { input: { content: "Say hi again." } });
    assert.equal(second.status, 202, "a launch is taken while the runner pauses");
    assert.ok(lines.some((line) => line.includes("claims nothing for now") && line.includes(MEMORY_HIGH)), "said once, as a pause");
    pct = 10;
    await until(async () => (await server.api("GET", `/runs/${first.body.run_id}`)).body.status !== "queued", "claimed below 80%", 30_000);
  });
});

test("the runner beside a server (the CLI's start) says its gauge line as the runner subcommand does, a log record at info", { timeout: 60_000 }, async (t) => {
  const { serve } = await import("./support.mjs");
  const { runnerBeside } = await import("../dist/runner/beside.js");
  const server = await serve(t, { runner: false });
  const lines = [];
  const runner = await runnerBeside(server.data, { env: process.env, gaugeEveryMs: 50, onLine: (line, level) => lines.push([line, level]) });
  await withRunner(runner, async () => {
    await until(async () => lines.some(([line]) => line.includes("event=runner_gauge ")), "a gauge line", 20_000);
    const [line, level] = lines.find(([said]) => said.includes("event=runner_gauge "));
    assert.equal(level, "info", "a log record at info, where logs are sent");
    assert.ok("loop_delay_ms" in fieldsOf(line), line);
  });
});
