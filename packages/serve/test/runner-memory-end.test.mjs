// A runner's end at 92% of its container's memory limit (runner/memory-pressure.ts memoryEnder): past the claim pause
// (85%), a run already held can still take the container to its OOM kill, and every run on it ends with it. So from 92%
// the runner ends one run, the one whose processes hold the most, in words its person reads on the run's timeline (the
// machine's share of its limit and the run's own memory), and writes a runner_memory_end line for it. One at a time: none
// while the last one's processes are still going, and none within a minute of its end, so the memory it freed is read
// before another is chosen. The run ends failed for good (runner.ts PLATFORM_ENDED), never parked again for a retry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";

const { MEMORY_END_PCT, MEMORY_END_PACE_MS, memoryEnder, memoryEndCause, procRows } = await import("../dist/runner/memory-pressure.js");
const { PlatformEnded } = await import("../dist/runner/loop-contract.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { gaugeLine } = await import("../dist/runner/runner-metrics.js");

const MIB = 1024 * 1024;
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };

const fieldsOf = (line) => Object.fromEntries(line.trim().split(" ").slice(1).map((pair) => pair.split("=")));

/** A container at `pct` of a 1000 MiB limit. */
const at = (pct) => ({ usedBytes: pct * 10 * MIB, limitBytes: 1000 * MIB });

/** A run whose processes are those of process group `pgid`; its ends are counted in `ended` (its cause), each resolving
 *  when `release` (if given) does. */
const run = (runId, pgid, ended, release) => ({
  runId,
  owns: (proc) => proc.pgid === pgid,
  end: async (cause) => {
    ended.push({ runId, cause });
    await release;
  },
});

/** Processes: [pid, pgid, MiB] each. */
const procs = (...rows) => () => rows.map(([pid, pgid, mib]) => ({ pid, pgid, uid: 1000, rssBytes: mib * MIB }));

/** An ender over `runs` and `rows` at a memory `memory()` and a clock `clock.now`, its lines in `lines`. */
const ender = ({ memory, runs, rows, clock = { now: 0 } }) => {
  const lines = [];
  const it = memoryEnder({ read: memory, runs: () => runs, procs: rows, write: (line) => lines.push(line), runner: "runner-1", now: () => clock.now });
  return { it, lines, clock };
};

test("the end is at 92% of the limit, once a minute at most", () => {
  assert.equal(MEMORY_END_PCT, 92);
  assert.equal(MEMORY_END_PACE_MS, 60_000);
});

test("procRows: each process's group, real uid and resident memory, its command's parentheses and spaces read past; a kernel thread, an unreadable or a vanished process left out", () => {
  const files = {
    "/p/101/stat": "101 (node) S 1 101 101 0 -1 4194560 0",
    "/p/101/status": "Name:\tnode\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t  204800 kB\n",
    // A command with a space and a ")" of its own: the group is read past the last ")".
    "/p/102/stat": "102 (my (odd) cmd) R 101 101 101 0 -1 0 0",
    "/p/102/status": "Name:\tmy (odd) cmd\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t1024 kB\n",
    // A kernel thread: no VmRSS.
    "/p/2/stat": "2 (kthreadd) S 0 0 0 0 -1 0 0",
    "/p/2/status": "Name:\tkthreadd\nUid:\t0\t0\t0\t0\n",
    // Gone between its listing and its read: no status.
    "/p/103/stat": "103 (gone) S 1 103 103 0 -1 0 0",
  };
  const read = (path) => {
    if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return files[path];
  };
  const rows = procRows("/p", read, () => ["101", "102", "2", "103", "self", "meminfo"]);
  assert.deepEqual(rows, [
    { pid: 101, pgid: 101, uid: 1001, rssBytes: 200 * MIB },
    { pid: 102, pgid: 101, uid: 1001, rssBytes: 1 * MIB },
  ]);
});

/** The live process reads need Linux's procfs; elsewhere (macOS) there is none to read. */
const LINUX = process.platform === "linux";

test("procRows with no procfs to list (macOS) reads no process, and throws nothing", () => {
  assert.deepEqual(procRows("/p", () => "", () => { throw Object.assign(new Error("ENOENT: /p"), { code: "ENOENT" }); }), []);
});

test("procRows on this machine reads this process, in its own group, with resident memory", { skip: !LINUX && "no procfs off Linux" }, () => {
  const self = procRows().find((row) => row.pid === process.pid);
  assert.ok(self, "this process is read");
  assert.ok(self.rssBytes > 0);
  assert.equal(self.uid, process.getuid());
});

test("at 92% the run whose processes hold the most is ended, in words naming the share and its memory, on a runner_memory_end line", async () => {
  const ended = [];
  // run-a: 300 MiB in two processes; run-b: 500 in one; run-c: 100. A process of no run's (the runner's own) is not one.
  const { it, lines } = ender({
    memory: () => at(93),
    runs: [run("run-a", 10, ended), run("run-b", 20, ended), run("run-c", 30, ended)],
    rows: procs([11, 10, 200], [12, 10, 100], [21, 20, 500], [31, 30, 100], [1, 1, 900]),
  });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-b"], "the largest, by its processes' sum");
  assert.equal(ended[0].cause, memoryEndCause(93, 500 * MIB));
  assert.equal(it.ends(), 1);
  assert.equal(lines.length, 1);
  assert.deepEqual(fieldsOf(lines[0]), { event: "runner_memory_end", runner: "runner-1", run: "run-b", rss_mib: "500", mem_mib: "930", mem_limit_mib: "1000", mem_pct: "93" });
});

test("a run's memory is the sum of its processes: two of 300 outweigh one of 500", async () => {
  const ended = [];
  const { it } = ender({ memory: () => at(95), runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: procs([11, 10, 300], [12, 10, 300], [21, 20, 500]) });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  assert.equal(ended[0].cause, memoryEndCause(95, 600 * MIB));
});

test("below 92% no run is ended; at 92% one is", async () => {
  const ended = [];
  let pct = 91.9;
  const { it, lines } = ender({ memory: () => at(pct), runs: [run("run-a", 10, ended)], rows: procs([11, 10, 300]) });
  await it.check();
  assert.deepEqual(ended, [], "91.9% ends nothing");
  assert.equal(it.ends(), 0);
  assert.equal(lines.length, 0);
  pct = 92;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
});

test("one end at a time: none while the last is still ending, then none within a minute of its end, the memory read again each time", async () => {
  const ended = [];
  let free;
  const release = new Promise((resolve) => (free = resolve));
  let reads = 0;
  const clock = { now: 0 };
  const { it } = ender({
    memory: () => (reads++, at(96)),
    runs: [run("run-a", 10, ended, release), run("run-b", 20, ended)],
    // An ended run's processes are gone.
    rows: () => procs([11, 10, 800], [21, 20, 100])().filter((row) => !ended.some((one) => one.runId === (row.pgid === 10 ? "run-a" : "run-b"))),
    clock,
  });
  const first = it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  // Its processes are still going: past the minute, still no second end, and the memory is not read for one.
  clock.now = 5 * 60_000;
  const readsThen = reads;
  await it.check();
  assert.equal(ended.length, 1, "none while the first is ending");
  free();
  await first;
  // From its end: a minute less a moment ends none, and reads nothing.
  clock.now += 59_999;
  await it.check();
  assert.equal(ended.length, 1, "none within a minute of the last end");
  assert.equal(reads, readsThen, "no memory read while ending or within the pace");
  clock.now += 1;
  await it.check();
  assert.equal(reads, readsThen + 1, "the memory read again for the next");
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"]);
  assert.equal(it.ends(), 2);
});

test("a second end is paced from the first's end, not its start: an end that took two minutes leaves a minute before the next", async () => {
  const ended = [];
  let free;
  const release = new Promise((resolve) => (free = resolve));
  const clock = { now: 0 };
  const { it } = ender({ memory: () => at(96), runs: [run("run-a", 10, ended, release), run("run-b", 20, ended)], rows: procs([11, 10, 800], [21, 20, 100]), clock });
  const first = it.check();
  clock.now = 120_000;
  free();
  await first;
  clock.now = 120_000 + 30_000;
  await it.check();
  assert.equal(ended.length, 1, "half a minute after the first's end: none");
  clock.now = 120_000 + 60_000;
  await it.check();
  assert.equal(ended.length, 2);
});

test("an end that throws still lets the next come, paced from it", async () => {
  const ended = [];
  const clock = { now: 0 };
  const failing = { runId: "run-a", owns: (proc) => proc.pgid === 10, end: async (cause) => (ended.push({ runId: "run-a", cause }), Promise.reject(new Error("kill failed"))) };
  const { it } = ender({ memory: () => at(96), runs: [failing, run("run-b", 20, ended)], rows: procs([11, 10, 800], [21, 20, 100]), clock });
  await it.check();
  clock.now = 60_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-a"], "still the largest: its processes are still there");
});

test("no end when no run's processes can be counted, when no run is held, or when the memory can't be read", async () => {
  const ended = [];
  for (const setup of [
    { memory: () => at(99), runs: [run("run-a", 10, ended)], rows: procs([1, 1, 900]) },
    { memory: () => at(99), runs: [], rows: procs([11, 10, 300]) },
    { memory: () => undefined, runs: [run("run-a", 10, ended)], rows: procs([11, 10, 300]) },
    { memory: () => { throw new Error("cgroup gone"); }, runs: [run("run-a", 10, ended)], rows: procs([11, 10, 300]) },
    { memory: () => at(99), runs: [run("run-a", 10, ended)], rows: () => { throw new Error("no /proc"); } },
  ]) {
    const { it, lines } = ender(setup);
    await it.check();
    assert.equal(it.ends(), 0);
    assert.equal(lines.length, 0);
  }
  assert.deepEqual(ended, []);
});

test("the cause says who ended the run, the machine's share of its limit, and the run's own memory, in a person's words", () => {
  assert.equal(
    memoryEndCause(93, 1536 * MIB),
    "ended by the platform: this run's machine reached 93% of its memory limit, and this run was using the most of it (1536 MiB), so it was ended before the machine ran out of memory and every run on it ended with it.",
  );
});

test("the gauge line counts the runs ended for memory (mem_ends), and says nothing of them without a count", () => {
  assert.equal(fieldsOf(gaugeLine("runner-1", 2, 4, 100 * MIB, 3, at(93), 2)).mem_ends, "2");
  assert.equal(fieldsOf(gaugeLine("runner-1", 2, 4, 100 * MIB, 3, at(93))).mem_ends, undefined);
});

/** A loop whose process group is `pgid`, held until its end: endFor fails it as the child loop does (PlatformEnded). */
const endableLoop = (pgid, froms) => () => {
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  return {
    start: async (claim) => (froms.push(claim.from), failed),
    command: async () => ({ later: "held" }),
    stop: async () => fail(new Error("stopped")),
    owns: (proc) => proc.pgid === pgid,
    endFor: async (cause) => fail(new PlatformEnded(cause)),
  };
};

for (const from of ["queued", "parked"]) {
  test(`a run ended for memory (claimed ${from}) ends failed in the cause's words, once, never parked again for a retry`, async (t) => {
    const opened = await stores();
    await queue(opened.server, "run-1");
    if (from === "parked") {
      const earlier = await opened.server.claim("run-1", "runner-earlier", { leaseMs: 60_000 });
      await opened.server.release(earlier, { state: "parked" });
      await opened.server.command("run-1", { kind: "steer", body: { content: "Go on." } });
    }
    const froms = [];
    const events = [];
    let released;
    const first = new Promise((resolve) => (released = resolve));
    let claimed;
    const held = new Promise((resolve) => (claimed = resolve));
    const runner = startRunner({
      store: opened.runners[0],
      name: "runner-1",
      ...TIMING,
      createLoop: endableLoop(4242, froms),
      onEvent: (event) => {
        events.push(event);
        if (event.type === "claimed") claimed();
        if (event.type === "released" && event.runId === "run-1") released(event);
      },
    });
    t.after(() => runner.close());
    await held;
    const endable = runner.endable();
    assert.deepEqual(endable.map((one) => one.runId), ["run-1"], "the held run is endable");
    assert.equal(endable[0].owns({ pid: 1, pgid: 4242, uid: 0, rssBytes: 1 }), true);
    assert.equal(endable[0].owns({ pid: 1, pgid: 1, uid: 0, rssBytes: 1 }), false);
    const cause = memoryEndCause(94, 700 * MIB);
    await endable[0].end(cause);
    const release = await first;
    const row = await opened.server.runs.get("run-1");
    assert.deepEqual(froms, [from]);
    assert.equal(release.end, "failed", JSON.stringify(release));
    assert.deepEqual([row.state, row.summary, row.backoffUntil ?? null], ["failed", cause, null], JSON.stringify(row));
    assert.equal(events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
    assert.deepEqual(runner.endable(), [], "an ended run is endable no more");
  });
}

test("a run whose loop knows none of its processes (a loop in the runner's own process) is never endable", async (t) => {
  const opened = await stores();
  await queue(opened.server, "run-1");
  let claimed;
  const held = new Promise((resolve) => (claimed = resolve));
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    createLoop: () => {
      let stopped;
      const ended = new Promise((resolve) => (stopped = resolve));
      return { start: () => ended, command: async () => ({ later: "held" }), stop: async () => stopped({ state: "interrupted" }) };
    },
    onEvent: (event) => event.type === "claimed" && claimed(),
  });
  t.after(() => runner.close());
  await held;
  assert.deepEqual(runner.held().map((claim) => claim.runId), ["run-1"]);
  assert.deepEqual(runner.endable(), []);
});

test("a run in a process of its own: its loop owns its process group alone, and endFor kills it and fails its start in the cause's words", { timeout: 30_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  // A process that never answers its start: it holds until it is killed.
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "-e", "setInterval(() => {}, 60000)"] })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  assert.equal(loop.owns({ pid: 1, pgid: 1, uid: 0, rssBytes: 1 }), false, "no process yet");
  const started = loop.start(claim);
  started.catch(() => undefined);
  let mine;
  for (let i = 0; i < 200 && !mine; i++) {
    mine = procRows().find((row) => row.pid !== process.pid && loop.owns(row));
    if (!mine) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(mine, "its process is read as the run's");
  assert.equal(mine.pgid, mine.pid, "the group its process leads");
  assert.equal(loop.owns({ ...mine, pgid: process.pid }), false, "the runner's own group is not the run's");
  const cause = memoryEndCause(93, mine.rssBytes);
  await loop.endFor(cause);
  await assert.rejects(started, (error) => error instanceof PlatformEnded && error.message === cause);
  assert.equal(loop.owns(mine), false, "its process is gone");
});
