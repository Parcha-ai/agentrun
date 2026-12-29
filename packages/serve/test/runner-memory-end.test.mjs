// A runner's end at 92% of its container's memory limit (runner/memory-pressure.ts memoryEnder): past the claim pause
// (85%), a run already held can still take the container to its OOM kill, and every run on it ends with it. So from 92%
// the runner ends one run, the one whose process tree holds the most (a harness's CLI in a session of its own and the
// tools under it among them), in words its person reads on the run's timeline (the machine's share of its limit and the
// run's own memory), and writes a runner_memory_end line once it ended so. Only a run that holds at least the memory over
// 92% is ended, and once an end freed less than half of what its run held, none more until the memory is below 92%: what
// holds the memory is not a run's. One at a time: none while the last one's processes are still going, and none within a
// minute of its end. The run ends failed for good (runner.ts PLATFORM_ENDED), never parked again for a retry.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { scratch } from "./support.mjs";

const { MEMORY_END_FREED_READS, MEMORY_END_FREED_SHARE, MEMORY_END_PCT, MEMORY_END_PACE_MS, memKbOf, memOf, memoryEnder, memoryEndCause, processesOf, procRows } = await import("../dist/runner/memory-pressure.js");
const { PlatformEnded } = await import("../dist/runner/loop-contract.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { gaugeLine } = await import("../dist/runner/runner-metrics.js");

const MIB = 1024 * 1024;
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };

const fieldsOf = (line) => Object.fromEntries(line.trim().split(" ").slice(1).map((pair) => pair.split("=")));

/** A container at `pct` of a 1000 MiB limit. */
const at = (pct) => ({ usedBytes: pct * 10 * MIB, limitBytes: 1000 * MIB });

/** A run whose processes are the tree under `root` (here: the group `root` leads); its ends are counted in `ended` (its
 *  cause), each resolving when `release` (if given) does, to `so` (how it ended: failed for the cause, a person's stop or
 *  cancel that took the end, or false, on its own terms first). */
const run = (runId, root, ended, release, so = "failed") => ({
  runId,
  processes: () => ({ root }),
  end: async (cause) => {
    ended.push({ runId, cause });
    await release;
    return so;
  },
});

/** Processes: [pid, pgid, MiB] each, their parent init (as a group's members whose leader the test leaves out). */
const procs = (...rows) => () => rows.map(([pid, pgid, mib]) => ({ pid, ppid: 1, pgid, uid: 1000, memBytes: mib * MIB }));

/** An ender over `runs` and `rows` at a memory `memory()` and a clock `clock.now`, its lines in `lines`. */
const ender = ({ memory, runs, rows, clock = { now: 0 } }) => {
  const lines = [];
  const it = memoryEnder({ read: memory, runs: () => runs, procs: rows, mem: (row) => row.memBytes, write: (line) => lines.push(line), runner: "runner-1", now: () => clock.now });
  return { it, lines, clock };
};

test("the end is at 92% of the limit, once a minute at most", () => {
  assert.equal(MEMORY_END_PCT, 92);
  assert.equal(MEMORY_END_PACE_MS, 60_000);
});

test("procRows: each process's parent, group, real uid and resident memory, its command's parentheses and spaces read past; a kernel thread, an unreadable or a vanished process left out", () => {
  const files = {
    // 150 MiB of its own, 200 MiB shared with three others (a quarter of it its share), and a 2 GiB file it maps (the
    // page cache's, never counted), though it reads 2.4 GiB resident.
    "/p/101/stat": "101 (node) S 1 101 101 0 -1 4194560 0",
    "/p/101/status": "Name:\tnode\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t 2508800 kB\nRssAnon:\t  153600 kB\nRssFile:\t 2150400 kB\nRssShmem:\t  204800 kB\n",
    "/p/101/smaps_rollup": "00400000-7fff0000 ---p 00000000 00:00 0  [rollup]\nRss:             2508800 kB\nPss:             2355200 kB\nPss_Anon:         153600 kB\nPss_File:        2150400 kB\nPss_Shmem:         51200 kB\n",
    // A command with a space and a ")" of its own: the group is read past the last ")". Its smaps_rollup can't be read
    // (another user's).
    "/p/102/stat": "102 (my (odd) cmd) R 101 101 101 0 -1 0 0",
    "/p/102/status": "Name:\tmy (odd) cmd\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t4096 kB\nRssAnon:\t1024 kB\nRssFile:\t2048 kB\nRssShmem:\t1024 kB\n",
    // A kernel thread: no memory of its own.
    "/p/2/stat": "2 (kthreadd) S 0 0 0 0 -1 0 0",
    "/p/2/status": "Name:\tkthreadd\nUid:\t0\t0\t0\t0\n",
    // A zombie: none either.
    "/p/104/stat": "104 (sh) Z 101 101 101 0 -1 0 0",
    "/p/104/status": "Name:\tsh\nState:\tZ (zombie)\nUid:\t1001\t1001\t1001\t1001\n",
    // Gone between its listing and its read: no status.
    "/p/103/stat": "103 (gone) S 1 103 103 0 -1 0 0",
  };
  const read = (path) => {
    if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return files[path];
  };
  const reads = [];
  const rows = procRows("/p", (path) => (reads.push(path), read(path)), () => ["101", "102", "2", "104", "103", "self", "meminfo"]);
  assert.deepEqual(rows, [
    { pid: 101, ppid: 1, pgid: 101, uid: 1001, memBytes: 350 * MIB },
    { pid: 102, ppid: 101, pgid: 101, uid: 1001, memBytes: 2 * MIB },
  ], "its status's anonymous and shared memory");
  assert.ok(!reads.some((path) => path.endsWith("/smaps_rollup")), "no smaps_rollup read for every process: seconds over a machine's");
  // A run's process: its share, read from its smaps_rollup; one that can't be read, its status's.
  assert.equal(memOf(rows[0], "/p", read), 200 * MIB, "150 MiB of its own and a quarter of 200 MiB, never the file");
  assert.equal(memOf(rows[1], "/p", read), 2 * MIB);
});

test("a process's memory is its own and its share of what it shares, never a file it maps: smaps_rollup's, else its status's", () => {
  const rollup = (anon, file, shmem) => `Rss: 1 kB\nPss_Anon:  ${anon} kB\nPss_File:  ${file} kB\nPss_Shmem:  ${shmem} kB\n`;
  const status = (anon, file, shmem) => `Uid:\t1\t1\t1\t1\nVmRSS:\t${anon + file + shmem} kB\nRssAnon:\t${anon} kB\nRssFile:\t${file} kB\nRssShmem:\t${shmem} kB\n`;
  assert.equal(memKbOf(rollup(100, 9000, 25), status(100, 9000, 100)), 125, "a page four share counted a quarter in each");
  assert.equal(memKbOf(undefined, status(100, 9000, 100)), 200, "no smaps_rollup: its status's anonymous and shared");
  assert.equal(memKbOf("Rss: 1 kB\nPss: 9100 kB\n", status(100, 9000, 100)), 200, "a smaps_rollup without the split: its status's");
  assert.equal(memKbOf(undefined, "Uid:\t1\t1\t1\t1\nRssAnon:\t7 kB\n"), 7);
  assert.equal(memKbOf(undefined, "Uid:\t0\t0\t0\t0\n"), undefined, "a kernel thread or a zombie: none");
  // Four processes sharing 400 MiB and holding 50 MiB each: their tree holds 600 MiB, never 1.8 GiB.
  const sum = [1, 2, 3, 4].reduce((total) => total + memKbOf(rollup(50 * 1024, 0, 100 * 1024), status(50 * 1024, 0, 400 * 1024)), 0);
  assert.equal(sum, 600 * 1024);
});

/** The live process reads need Linux's procfs; elsewhere (macOS) there is none to read. */
const LINUX = process.platform === "linux";

test("procRows with no procfs to list (macOS) reads no process, and throws nothing", () => {
  assert.deepEqual(procRows("/p", () => "", () => { throw Object.assign(new Error("ENOENT: /p"), { code: "ENOENT" }); }), []);
});

test("procRows on this machine reads this process, in its own group, with resident memory", { skip: !LINUX && "no procfs off Linux" }, () => {
  const self = procRows().find((row) => row.pid === process.pid);
  assert.ok(self, "this process is read");
  assert.ok(self.memBytes > 0);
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
  assert.deepEqual(fieldsOf(lines[0]), { event: "runner_memory_end", runner: "runner-1", run: "run-b", as: "failed", run_mib: "500", mem_mib: "930", mem_limit_mib: "1000", mem_pct: "93" });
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
  let freed = false;
  const release = new Promise((resolve) => (free = () => ((freed = true), resolve())));
  let reads = 0;
  const clock = { now: 0 };
  const { it } = ender({
    // 99%, then 93% once run-a's 120 MiB went: half of it or more freed, and still over 92%.
    memory: () => (reads++, at(freed ? 93 : 99)),
    runs: [run("run-a", 10, ended, release), run("run-b", 20, ended)],
    // An ended run's processes are gone.
    rows: () => procs([11, 10, 120], [21, 20, 100])().filter((row) => !ended.some((one) => one.runId === (row.pgid === 10 ? "run-a" : "run-b"))),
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
  assert.equal(reads, readsThen, "no memory read while ending");
  // From its end: a minute less a moment ends none, the memory read only for what the end freed.
  clock.now += 59_999;
  await it.check();
  assert.equal(ended.length, 1, "none within a minute of the last end");
  assert.equal(reads, readsThen + 1, "within the pace, the memory read for what the end freed");
  clock.now += 1;
  await it.check();
  assert.equal(reads, readsThen + 2, "the memory read again for the next");
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"]);
  assert.equal(it.ends(), 2);
});

test("a check from inside an end cannot start a second end before it settles", async () => {
  const clock = { now: 0 };
  const ended = [];
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  let nested;
  const first = {
    runId: "run-a",
    processes: () => ended.length === 0 ? { root: 10 } : undefined,
    async end() {
      ended.push({ runId: "run-a" });
      clock.now += MEMORY_END_PACE_MS;
      nested = it.check();
      await done;
      return "failed";
    },
  };
  const { it } = ender({ memory: () => at(99), runs: [first, run("run-b", 20, ended)], rows: procs([11, 10, 120], [21, 20, 100]), clock });
  const ending = it.check();
  const askedWhileEnding = ended.map(({ runId }) => runId);
  release();
  await Promise.all([ending, nested]);
  assert.deepEqual(askedWhileEnding, ["run-a"], "only one end before the first end completes");
});

test("memory end moves distinguish measuring, blocked and both cooldowns", async () => {
  const { moveMemoryEnd } = await import("../dist/runner/memory-pressure.js");
  assert.equal(typeof moveMemoryEnd, "function", "the ender has one typed transition function");
  const baseline = { usedBytes: 990, memBytes: 120, level: "v2:/runner" };
  const hold = { why: "none_covers", most: 30, at: 10 };
  const selecting = { kind: "selecting" };
  const ending = { kind: "ending", baseline };
  const measuring = { kind: "measuring", baseline, reads: 0, lastEndAt: 10 };
  const sampled = { ...measuring, reads: 1, lowest: 980 };
  const measured = { ...sampled, reads: 2 };
  const freed = { ...measured, lowest: 930 };
  const blocked = { kind: "blocked", lastEndAt: 10 };
  const cooling = { kind: "cooling", lastEndAt: 10 };
  const walked = { kind: "cooling", hold, lastEndAt: 10 };
  const withHistory = { ...selecting, lastEndAt: 10 };
  const begin = { kind: "chosen", baseline };
  const complete = { kind: "settled", baseline, as: "failed", at: 10 };
  const sample = { kind: "sample", used: 980 };
  const high = { kind: "selection", low: false, keepWalk: false };
  const low = { ...high, low: true };
  const walkHeld = { kind: "walk-held", hold };
  const elapsed = { kind: "release-pace" };
  const events = [begin, complete, sample, high, low, walkHeld, elapsed];
  const rows = [
    [selecting, [ending, undefined, undefined, selecting, selecting, { kind: "cooling", hold }, undefined]],
    [ending, [undefined, measuring, undefined, undefined, undefined, undefined, undefined]],
    [measuring, [undefined, undefined, sampled, withHistory, withHistory, undefined, undefined]],
    [sampled, [undefined, undefined, measured, blocked, withHistory, undefined, undefined]],
    [blocked, [undefined, undefined, undefined, blocked, withHistory, undefined, undefined]],
    [cooling, [undefined, undefined, undefined, withHistory, withHistory, undefined, undefined]],
    [walked, [undefined, undefined, undefined, withHistory, withHistory, undefined, undefined]],
  ];
  for (const [state, expected] of rows) {
    events.forEach((event, i) => assert.deepEqual(moveMemoryEnd(state, event), expected[i], `${state.kind} × ${event.kind}`));
  }
  assert.deepEqual(moveMemoryEnd(ending, { ...complete, as: false }), cooling);
  assert.equal(moveMemoryEnd(ending, { ...complete, baseline: { ...baseline } }), undefined, "another end cannot settle this choice");
  assert.deepEqual(moveMemoryEnd(walked, { ...high, keepWalk: true }), walked);
  assert.deepEqual(moveMemoryEnd(measured, { ...sample, used: 900 }), measured, "the third sample cannot count");
  const released = moveMemoryEnd(freed, elapsed);
  assert.deepEqual(released, { kind: "measuring", baseline, reads: 2, lowest: 930 }, "half freed opens the pace");
  assert.equal(moveMemoryEnd(released, elapsed), undefined, "the same end releases its pace once");
});

test("a second end is paced from the first's end, not its start: an end that took two minutes leaves a minute before the next", async () => {
  const ended = [];
  let free;
  const release = new Promise((resolve) => (free = resolve));
  const clock = { now: 0 };
  let freed = false;
  const { it } = ender({ memory: () => at(freed ? 93 : 99), runs: [run("run-a", 10, ended, release), run("run-b", 20, ended)], rows: () => procs([11, 10, 120], [21, 20, 100])().filter((row) => !freed || row.pgid !== 10), clock });
  const first = it.check();
  clock.now = 120_000;
  freed = true;
  free();
  await first;
  clock.now = 120_000 + 30_000;
  await it.check();
  assert.equal(ended.length, 1, "half a minute after the first's end: none");
  clock.now = 120_000 + 60_000;
  await it.check();
  assert.equal(ended.length, 2);
});

test("a clock rollback can put an untaken end back within its pace", async () => {
  const ended = [];
  const clock = { now: 0 };
  let pct = 99;
  let reads = 0;
  const { it } = ender({
    memory: () => { reads += 1; return at(pct); },
    runs: [run("run-a", 10, ended, undefined, false)], rows: procs([11, 10, 120]), clock,
  });
  await it.check();
  clock.now = MEMORY_END_PACE_MS;
  pct = 91.9;
  await it.check();
  assert.equal(reads, 2);
  clock.now -= 1;
  pct = 99;
  await it.check();
  assert.equal(reads, 2, "a clock rollback below the deadline holds the next read");
  assert.equal(ended.length, 1);
  clock.now += 1;
  await it.check();
  assert.equal(ended.length, 2, "the next end can be selected at the deadline");
});

test("an end that throws still lets the next come, paced from it", async () => {
  const ended = [];
  const clock = { now: 0 };
  const failing = { runId: "run-a", processes: () => ({ root: 10 }), end: async (cause) => (ended.push({ runId: "run-a", cause }), Promise.reject(new Error("kill failed"))) };
  const { it } = ender({ memory: () => at(96), runs: [failing, run("run-b", 20, ended)], rows: procs([11, 10, 800], [21, 20, 100]), clock });
  await it.check();
  clock.now = 60_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-a"], "still the largest: its processes are still there");
});

test("no end when no run's processes can be counted, when no run is held, or when the memory can't be read", async () => {
  const ended = [];
  for (const setup of [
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

/** A process row: pid, its parent, its group, MiB. */
const row = (pid, ppid, pgid, mib, uid = 1000) => ({ pid, ppid, pgid, uid, memBytes: mib * MIB });

test("a run's processes are the tree under its own: its children by parent, a harness CLI in a session of its own and the tools in that CLI's group, an orphan of that group; never another run's or the runner's", () => {
  const rows = [
    row(50, 1, 50, 100), // the runner
    row(100, 50, 100, 40), // the run's process, leading its own group
    row(101, 100, 100, 10), // a helper in its group
    row(200, 100, 200, 60), // the harness CLI, setsid: a group of its own
    row(201, 200, 200, 2000), // a build the CLI started
    row(202, 201, 200, 300), // the build's own child
    row(203, 1, 200, 500), // a tool whose parent is gone: reparented to init, still in the CLI's group
    row(300, 50, 300, 900), // another run's process
    row(301, 300, 300, 900),
  ];
  assert.deepEqual(processesOf({ root: 100 }, rows).map((one) => one.pid).sort(), [100, 101, 200, 201, 202, 203]);
  assert.deepEqual(processesOf({ root: 300 }, rows).map((one) => one.pid).sort(), [300, 301]);
  assert.deepEqual(processesOf({ root: 999 }, rows), [], "a run whose process is gone has no tree");
  assert.deepEqual(processesOf({ uid: 2001 }, [row(1, 0, 1, 1, 0), row(7, 1, 7, 5, 2001), row(8, 7, 7, 5, 2001)]).map((one) => one.pid), [7, 8], "a slot: every process of its uid");
});

test("the run whose harness tree holds the most is ended, though its own process is the smallest: its CLI's build counted", async () => {
  const ended = [];
  const lines = [];
  // run-a's process is 150 MiB and its CLI's build 2 GiB; run-b's process is 180 MiB, idle.
  const rows = [row(100, 50, 100, 150), row(200, 100, 200, 60), row(201, 200, 200, 2048), row(300, 50, 300, 180)];
  const it = memoryEnder({ read: () => ({ usedBytes: 7600 * MIB, limitBytes: 8000 * MIB }), runs: () => [run("run-a", 100, ended), run("run-b", 300, ended)], procs: () => rows, mem: (row) => row.memBytes, write: (line) => lines.push(line), runner: "runner-1" });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  assert.equal(ended[0].cause, memoryEndCause(95, (150 + 60 + 2048) * MIB));
  assert.equal(fieldsOf(lines[0]).run_mib, String(150 + 60 + 2048));
});

test("memory no run holds: no run is ended when none holds the memory over 92%, and the runner says so once", async () => {
  const ended = [];
  const clock = { now: 0 };
  // 7 GiB held in the runner's own process (in-runner runs, page cache): at 95% of 8 GiB, 240 MiB over 92%; the child
  // runs hold 200 and 150.
  const { it, lines } = ender({
    memory: () => ({ usedBytes: 7600 * MIB, limitBytes: 8000 * MIB }),
    runs: [run("run-a", 10, ended), run("run-b", 20, ended)],
    rows: procs([1, 1, 7000], [11, 10, 200], [21, 20, 150]),
    clock,
  });
  for (let i = 0; i < 5; i++) {
    await it.check();
    clock.now += 65_000;
  }
  assert.deepEqual(ended, []);
  assert.equal(it.ends(), 0);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.deepEqual(fieldsOf(lines[0]), { event: "runner_memory_end_held", runner: "runner-1", why: "none_covers", mem_mib: "7600", mem_limit_mib: "8000", mem_pct: "95", most_mib: "200" });
});

test("an end that frees less than half its run's memory ends no more until the memory is below 92%: at most one run ended for memory that is not the runs'", async () => {
  const ended = [];
  const clock = { now: 0 };
  let pct = 99;
  // Every run here covers the 70 MiB over 92%; ending run-a frees nothing of the 990 MiB used.
  const { it, lines } = ender({ memory: () => at(pct), runs: [run("run-a", 10, ended), run("run-b", 20, ended), run("run-c", 30, ended)], rows: () => procs([11, 10, 300], [21, 20, 200], [31, 30, 100])().filter((one) => !ended.some((e) => e.runId === `run-${String.fromCharCode(96 + one.pgid / 10)}`)), clock });
  for (let i = 0; i < 6; i++) {
    await it.check();
    clock.now += 65_000;
  }
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"], "one end, then none: nothing it ends frees the memory");
  assert.equal(it.ends(), 1);
  assert.deepEqual(lines.map((line) => fieldsOf(line).event), ["runner_memory_end", "runner_memory_end_held"]);
  assert.equal(fieldsOf(lines[1]).why, "not_freed");
  // Below 92%, then over it again: the next end is the runs' to make once more.
  pct = 91;
  await it.check();
  pct = 99;
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"]);
});

test("an end that frees half its run's memory or more lets the next come", async () => {
  assert.equal(MEMORY_END_FREED_SHARE, 0.5);
  const ended = [];
  const clock = { now: 0 };
  let used = 990;
  const { it } = ender({ memory: () => ({ usedBytes: used * MIB, limitBytes: 1000 * MIB }), runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 100], [21, 20, 90])().filter((one) => one.pgid !== 10 || ended.length === 0), clock });
  await it.check();
  // 50 of run-a's 100 MiB freed: enough, and 940 is still over 920.
  used = 940;
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"], "the next run is ended");
});

test("what an end freed is read while the next waits: memory it freed that another run took again within the minute still counts as freed", async () => {
  const ended = [];
  const clock = { now: 0 };
  let used = 990;
  const reads = [];
  const { it, lines } = ender({ memory: () => (reads.push(clock.now), { usedBytes: used * MIB, limitBytes: 1000 * MIB }), runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 100], [21, 20, 190])().filter((one) => one.pgid !== 20 || ended.length === 0), clock });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-b"]);
  // run-b's 190 MiB freed (800 MiB), read during the minute; then run-a grows the container back to 990 MiB.
  used = 800;
  clock.now += 5_000;
  await it.check();
  assert.ok(reads.includes(5_000), "the memory is read during the wait");
  assert.deepEqual(ended.map((one) => one.runId), ["run-b"], "no end within the minute");
  used = 990;
  clock.now += 60_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-b", "run-a"], "the end freed its memory: the next is ended, not held as not freed");
  assert.ok(!lines.some((line) => fieldsOf(line).why === "not_freed"), lines.join("\n"));
});

test("an end that freed nothing while the next waited still holds the next", async () => {
  const ended = [];
  const clock = { now: 0 };
  const { it, lines } = ender({ memory: () => at(99), runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: procs([11, 10, 300], [21, 20, 200]), clock });
  await it.check();
  for (let i = 0; i < 14; i++) {
    clock.now += 5_000;
    await it.check();
  }
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  assert.equal(fieldsOf(lines.at(-1)).why, "not_freed");
});

test("what an end freed is read at the cgroup level it was chosen at, though another level is the fullest now", async () => {
  // The container (990/1000 MiB) is the fullest at the end; its 100 MiB run's end frees 100 of the container's and of its
  // pod's, and the pod (1850/2000) is the fullest next. Freed is the container's 990 -> 890, never 990 -> 1850.
  const ended = [];
  const clock = { now: 0 };
  const reads = [
    { usedBytes: 990 * MIB, limitBytes: 1000 * MIB, level: "v2:/pod/c", usedAt: new Map([["v2:/pod/c", 990 * MIB], ["v2:/pod", 1950 * MIB]]) },
    { usedBytes: 1850 * MIB, limitBytes: 2000 * MIB, level: "v2:/pod", usedAt: new Map([["v2:/pod/c", 890 * MIB], ["v2:/pod", 1850 * MIB]]) },
  ];
  let n = 0;
  const { it, lines } = ender({ memory: () => reads[Math.min(n++, reads.length - 1)], runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 100], [21, 20, 50])().filter((one) => one.pgid !== 10 || ended.length === 0), clock });
  await it.check();
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"], `the next run is ended for the pod: ${lines.join(" | ")}`);
});

test("an end that freed nothing at its own level holds the next, its readings tagged with their level", async () => {
  const ended = [];
  const clock = { now: 0 };
  const read = () => ({ usedBytes: 990 * MIB, limitBytes: 1000 * MIB, level: "v2:/", usedAt: new Map([["v2:/", 990 * MIB]]) });
  const { it, lines } = ender({ memory: read, runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 100], [21, 20, 90])().filter((one) => one.pgid !== 10 || ended.length === 0), clock });
  await it.check();
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  assert.equal(fieldsOf(lines.at(-1)).why, "not_freed");
});

test("an end whose level cannot be read again holds nothing back for it", async () => {
  const ended = [];
  const clock = { now: 0 };
  const reads = [
    { usedBytes: 990 * MIB, limitBytes: 1000 * MIB, level: "v2:/pod/c", usedAt: new Map([["v2:/pod/c", 990 * MIB]]) },
    { usedBytes: 1880 * MIB, limitBytes: 2000 * MIB, level: "v2:/pod", usedAt: new Map([["v2:/pod", 1880 * MIB]]) },
  ];
  let n = 0;
  const { it } = ender({ memory: () => reads[Math.min(n++, reads.length - 1)], runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 100], [21, 20, 60])().filter((one) => one.pgid !== 10 || ended.length === 0), clock });
  await it.check();
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"]);
});

test("a run that ended on its own terms before the end took is neither logged nor counted, and holds nothing back", async () => {
  const ended = [];
  const clock = { now: 0 };
  const { it, lines } = ender({ memory: () => at(99), runs: [run("run-a", 10, ended, undefined, false)], rows: procs([11, 10, 300]), clock });
  await it.check();
  assert.equal(ended.length, 1, "its end was asked");
  assert.equal(it.ends(), 0);
  assert.deepEqual(lines, []);
  clock.now += 65_000;
  await it.check();
  assert.equal(ended.length, 2, "no freed-memory hold from an end that did not happen");
});

test("runs with processes of their own whose processes none can be read (a /proc hiding other users'): none ended, said once", async () => {
  const ended = [];
  const clock = { now: 0 };
  const { it, lines } = ender({ memory: () => at(99), runs: [run("run-a", 10, ended)], rows: procs([1, 1, 900]), clock });
  await it.check();
  clock.now += 65_000;
  await it.check();
  assert.deepEqual(ended, []);
  assert.equal(lines.length, 1);
  assert.equal(fieldsOf(lines[0]).why, "none_seen");
});

test("a run's memory is its processes' shares (mem): two runs' processes sharing pages are not counted the full pages each", async () => {
  const ended = [];
  const lines = [];
  // run-a's three processes read 400 MiB each in their status, 300 of it the same pages they share: 100 + 100 each, 600
  // MiB in all. run-b's one process holds 700 MiB of its own.
  const rows = () => procs([11, 10, 400], [12, 10, 400], [13, 10, 400], [21, 20, 700])();
  const share = (row) => (row.pgid === 10 ? 200 * MIB : row.memBytes);
  const it = memoryEnder({ read: () => at(99), runs: () => [run("run-a", 10, ended), run("run-b", 20, ended)], procs: rows, mem: share, write: (line) => lines.push(line), runner: "runner-1" });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-b"], "run-b holds the most, though run-a reads 1200 MiB summed");
  assert.equal(fieldsOf(lines[0]).run_mib, "700");
});

test("what an end freed is the least of the first reads after it: a dip later in the pace never calls an end that freed nothing freed", async () => {
  assert.equal(MEMORY_END_FREED_READS, 2);
  const ended = [];
  const clock = { now: 0 };
  // run-a's end (500 MiB) frees nothing: 93% in the two reads after it; then something else dips the memory to 60% for a
  // moment, inside the pace.
  const memory = () => (clock.now >= 15_000 && clock.now < 20_000 ? at(60) : at(93));
  const { it, lines } = ender({ memory, runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: procs([11, 10, 500], [21, 20, 300]), clock });
  await it.check();
  for (clock.now = 5_000; clock.now <= 55_000; clock.now += 5_000) await it.check();
  clock.now = 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"], "the next is held: the end freed nothing");
  assert.deepEqual(lines.slice(1).map((line) => fieldsOf(line).why), ["not_freed"]);
});

test("an end whose memory is freed by the second read after it, then taken again, freed it: the next end comes", async () => {
  const ended = [];
  const clock = { now: 0 };
  // run-a's end (500 MiB): still 93% on the first read after it (its processes' pages not yet given back), 50% on the
  // second, then another run takes the memory back to 93%.
  const memory = () => (clock.now >= 10_000 && clock.now < 15_000 ? at(50) : at(93));
  const { it } = ender({ memory, runs: [run("run-a", 10, ended), run("run-b", 20, ended)], rows: () => procs([11, 10, 500], [21, 20, 300])().filter((one) => one.pgid !== 10 || ended.length === 0), clock });
  await it.check();
  for (clock.now = 5_000; clock.now <= 55_000; clock.now += 5_000) await it.check();
  clock.now = 65_000;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"]);
});

test("a hold is said once per reason it changes to, and a run's processes are walked once a pace while held: no line nor walk every check", async () => {
  const ended = [];
  const clock = { now: 0 };
  let walks = 0;
  // A run whose processes come and go between reads (none seen, then 50 MiB, never the 70 MiB over 92%).
  const rows = () => (walks++ % 2 === 0 ? procs([11, 10, 50])() : []);
  const { it, lines } = ender({ memory: () => at(99), runs: [run("run-a", 10, ended)], rows, clock });
  for (clock.now = 0; clock.now < 60_000; clock.now += 5_000) await it.check();
  assert.equal(walks, 1, "one walk in the pace");
  assert.deepEqual(lines.map((line) => fieldsOf(line).why), ["none_covers"], "said once, though held every check");
  for (; clock.now < 180_000; clock.now += 5_000) await it.check();
  assert.equal(walks, 3, "one walk a pace");
  assert.deepEqual(lines.map((line) => fieldsOf(line).why), ["none_covers", "none_seen", "none_covers"], "a line when the reason changes, once a pace at most");
  assert.deepEqual(ended, []);
});

test("a reason held steady is said once; below 92% and back, it is said again", async () => {
  const ended = [];
  const clock = { now: 0 };
  let pct = 99;
  const { it, lines } = ender({ memory: () => at(pct), runs: [run("run-a", 10, ended)], rows: procs([11, 10, 50]), clock });
  for (clock.now = 0; clock.now < 300_000; clock.now += 5_000) await it.check();
  assert.equal(lines.length, 1);
  pct = 80;
  await it.check();
  pct = 99;
  clock.now += 5_000;
  await it.check();
  assert.deepEqual(lines.map((line) => fieldsOf(line).why), ["none_covers", "none_covers"]);
});

test("an end a person's stop or cancel took is logged as theirs and not counted, and is still read for what it freed", async () => {
  for (const as of ["stopped", "cancelled"]) {
    const ended = [];
    const clock = { now: 0 };
    const { it, lines } = ender({ memory: () => at(93), runs: [run("run-a", 10, ended, undefined, as), run("run-b", 20, ended)], rows: procs([11, 10, 500], [21, 20, 300]), clock });
    await it.check();
    assert.equal(it.ends(), 0, `${as}: not an end for memory`);
    assert.equal(lines.length, 1);
    assert.equal(fieldsOf(lines[0]).event, "runner_memory_end");
    assert.equal(fieldsOf(lines[0]).as, as);
    for (clock.now = 5_000; clock.now <= 65_000; clock.now += 5_000) await it.check();
    assert.deepEqual(ended.map((one) => one.runId), ["run-a"], `${as}: it freed nothing, so none more`);
  }
});

test("no process is read while no held run has processes of its own (not started, exited, or a loop in the runner's process)", async () => {
  const ended = [];
  let walks = 0;
  const none = { runId: "run-a", processes: () => undefined, end: async () => (ended.push("run-a"), "failed") };
  const { it, lines } = ender({ memory: () => at(99), runs: [none], rows: () => (walks++, procs([11, 10, 300])()) });
  await it.check();
  assert.equal(walks, 0);
  assert.deepEqual(ended, []);
  assert.deepEqual(lines, []);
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

/** A loop whose process tree is under `root`, held until its end: endFor fails it as the child loop does (PlatformEnded),
 *  or, `own`, the loop ends on its own terms as the end comes (its own end landed first). */
const endableLoop = (root, froms, own = false) => () => {
  let fail;
  let done;
  const failed = new Promise((resolve, reject) => ((fail = reject), (done = resolve)));
  return {
    start: async (claim) => (froms.push(claim.from), failed),
    command: async () => ({ later: "held" }),
    stop: async () => fail(new Error("stopped")),
    processes: () => ({ root }),
    endFor: async (cause) => (own ? done({ state: "completed" }) : fail(new PlatformEnded(cause))),
  };
};

for (const from of ["queued", "parked"]) for (const live of [false, true]) {
  test(`a run ended for memory (claimed ${from}${live ? ", live usage" : ""}) ends failed in the cause's words, once, never parked again for a retry`, async (t) => {
    const opened = await stores();
    if (live) {
      await opened.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {
        host_scope: { source: "example", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
      } });
    } else await queue(opened.server, "run-1");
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
    assert.deepEqual(endable[0].processes(), { root: 4242 });
    const cause = memoryEndCause(94, 700 * MIB);
    assert.equal(await endable[0].end(cause), "failed", "ended for the cause");
    const release = await first;
    const row = await opened.server.runs.get("run-1");
    assert.deepEqual(froms, [from]);
    assert.equal(release.end, "failed", JSON.stringify(release));
    assert.deepEqual([row.state, row.summary, row.backoffUntil ?? null], ["failed", cause, null], JSON.stringify(row));
    assert.equal(events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
    assert.deepEqual(runner.endable(), [], "an ended run is endable no more");
  });
}

test("a run whose own end lands as the end for memory comes reads as ended on its own terms: end() resolves false", async (t) => {
  const opened = await stores();
  await queue(opened.server, "run-1");
  let claimed;
  const held = new Promise((resolve) => (claimed = resolve));
  const runner = startRunner({ store: opened.runners[0], name: "runner-1", ...TIMING, createLoop: endableLoop(4242, [], true), onEvent: (event) => event.type === "claimed" && claimed() });
  t.after(() => runner.close());
  await held;
  assert.equal(await runner.endable()[0].end(memoryEndCause(94, 700 * MIB)), false);
});

// The two orders a person's cancel and the end for memory land in: the runner's stop first (its command poll sees the
// cancel before the end for memory fails the loop, the order that came 1 in about 18 under load), or the end for memory's
// failure first. Either reads as the cancel's end.
for (const first of ["stop", "ended"]) {
  test(`a run a person's cancel ends as the end for memory fails it reads as the cancel's end, ${first} first: end() resolves cancelled`, async (t) => {
    const opened = await stores();
    await queue(opened.server, "run-1");
    let claimed;
    const held = new Promise((resolve) => (claimed = resolve));
    let fail;
    let released;
    const out = new Promise((resolve) => (released = resolve));
    let stopped;
    const stop = new Promise((resolve) => (stopped = resolve));
    const order = [];
    // As a run's own process's loop (run-child-host.ts childLoop): endFor marks the cause before it waits on anything, and
    // from then the loop's start throws PlatformEnded in it, whatever stop comes.
    let endedFor;
    // Ended first: a stop the runner sends before the end for memory's failure lands (on Postgres its wake can deliver the
    // cancel before the command's own call returns) waits for that failure, so the order is the one under test.
    let pushed;
    const endedPushed = new Promise((resolve) => (pushed = resolve));
    const loop = () => ({
      start: async () => new Promise((_resolve, reject) => (fail = reject)),
      command: async () => ({ later: "held" }),
      stop: async () => {
        if (first === "ended") await endedPushed;
        order.push("stop");
        stopped();
        fail(endedFor === undefined ? new Error("stopped") : new PlatformEnded(endedFor));
      },
      processes: () => ({ root: 4242 }),
      endFor: async (cause) => {
        endedFor = cause;
        await opened.server.command("run-1", { kind: "cancel", body: {} });
        if (first === "stop") await stop;
        order.push("ended");
        pushed();
        fail(new PlatformEnded(cause));
      },
    });
    const runner = startRunner({ store: opened.runners[0], name: "runner-1", ...TIMING, createLoop: loop, onEvent: (event) => (event.type === "claimed" && claimed(), event.type === "released" && released(event)) });
    t.after(() => runner.close());
    await held;
    const ended = await runner.endable()[0].end(memoryEndCause(94, 700 * MIB));
    const release = await out;
    const row = await opened.server.runs.get("run-1");
    assert.equal(order[0], first, `the order under test: ${order.join(", ")}`);
    assert.equal(release.end, "stopped", `the cancel's end: ${JSON.stringify(row)}`);
    assert.equal(ended, "cancelled", "its processes killed for memory, its end the cancel's");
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

/** A child loop over `argv` (a stand-in for the run's process) on a run of a fresh store, or on the next claim of the run
 *  of an earlier call's (`on`, its lease gone by). */
async function childLoopOn(t, argv, options = {}) {
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, data, clock } = options.on ?? (await (async () => {
    const at = { now: Date.now() };
    const { store, dir } = await storeOn(t, { clock: at });
    return { store, data: dir, clock: at };
  })());
  if (options.on) clock.now += 120_000;
  else await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  if (!options.on) await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const { env = {}, dataIs, depsMore = {}, on: _, ...rest } = options;
  dataIs?.(data);
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv, ...rest })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text), ...depsMore,
  });
  const started = loop.start(claim);
  started.catch(() => undefined);
  t.after(() => loop.endFor("the test is over").catch(() => undefined));
  return { loop, started, on: { store, data, clock } };
}

/** Polls `get` every 50 ms, up to 10 s, until it gives a truthy value. */
const until = async (get) => {
  for (let i = 0; i < 200; i++) {
    const got = get();
    if (got) return got;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
};

/** Node code that holds `mib` MiB resident, then waits to be killed. */
const holding = (mib) => `const b = Buffer.alloc(${mib} * 1024 * 1024, 1); setInterval(() => b[0]++, 60000);`;

test("a harness-shaped run (its CLI in a session of its own, a big build under it) is the run ended, and its end leaves no process of its tree", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  // run-a: its process starts a CLI detached (setsid, as each harness host does), and the CLI a 160 MiB build in its own group.
  const tool = holding(160);
  const cli = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { stdio: "ignore" }); setInterval(() => {}, 60000);`;
  const runA = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(cli)}], { stdio: "ignore", detached: true }); setInterval(() => {}, 60000);`;
  const a = await childLoopOn(t, [process.execPath, "-e", runA]);
  // run-b: one process of 80 MiB, larger than run-a's own process alone.
  const b = await childLoopOn(t, [process.execPath, "-e", holding(80)]);
  const treeOf = (loop) => {
    const scope = loop.processes();
    return scope ? processesOf(scope, procRows()) : [];
  };
  const tree = await until(() => {
    const rows = treeOf(a.loop);
    return rows.length === 3 && rows.some((one) => one.memBytes > 150 * MIB) && treeOf(b.loop).some((one) => one.memBytes > 75 * MIB) ? rows : undefined;
  });
  assert.ok(tree, "run-a's tree: its process, the CLI and the build");
  const root = a.loop.processes().root;
  assert.ok(tree.some((one) => one.pid !== root && one.pgid !== root), "the CLI and its build are in a group of their own, out of run-a's process's group");
  const ended = [];
  const endable = (name, loop) => ({ runId: name, processes: () => loop.processes(), end: async (cause) => (ended.push(name), await loop.endFor(cause), "failed") });
  const it = memoryEnder({ read: () => ({ usedBytes: 990 * MIB, limitBytes: 1000 * MIB }), runs: () => [endable("run-a", a.loop), endable("run-b", b.loop)], write: () => {}, runner: "runner-1" });
  await it.check();
  assert.deepEqual(ended, ["run-a"], "the run whose tree holds the most");
  await assert.rejects(a.started, (error) => error instanceof PlatformEnded);
  const pids = new Set(tree.map((one) => one.pid));
  const left = await until(() => (procRows().some((one) => pids.has(one.pid)) ? undefined : "none"));
  assert.equal(left, "none", `no process of run-a's tree is left: ${JSON.stringify(procRows().filter((one) => pids.has(one.pid)))}`);
  assert.ok(b.loop.processes(), "run-b goes on");
});

test("an orphan whose parent and group leader both exited (a daemon's start) is still the run's: counted, and killed with it", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  // The run's process R starts a CLI C in a session of its own; C starts B in a session of its own; B starts T (150 MiB,
  // B's group) and exits. T's parent and its group's leader are gone: as gradle's, pg_ctl's or redis --daemonize's
  // daemon, it reads as no process's under R but its subreaper's.
  const mark = `orphan-${process.pid}-${Date.now()}`;
  const spawnOf = (code, tag, detached) => `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(code)}, ${JSON.stringify(`${mark}-${tag}`)}], { stdio: "ignore"${detached ? ", detached: true" : ""} });`;
  const B = `${spawnOf(holding(150), "T", false)} setTimeout(() => process.exit(0), 700);`;
  const C = `setTimeout(() => { ${spawnOf(B, "B", true)} }, 100); setInterval(() => {}, 60000);`;
  const R = `${spawnOf(C, "C", true)} setInterval(() => {}, 60000);`;
  const isTask = (one) => {
    try {
      return readFileSync(`/proc/${one.pid}/cmdline`, "utf8").split("\0").includes(`${mark}-T`);
    } catch {
      return false;
    }
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", R]);
  const orphan = await until(() => {
    const task = procRows().find(isTask);
    // B's command line can vanish before T is reparented. T's group ID is B's PID.
    // Wait for B to be reaped, then check who adopted T independently below.
    return task && task.memBytes > 140 * MIB && stateOf(task.pgid) === "gone" ? task.pid : undefined;
  });
  assert.ok(orphan, "T up and holding, B gone");
  t.after(() => {
    try {
      process.kill(orphan, "SIGKILL");
    } catch {
      // Gone, as it should be.
    }
  });
  const scope = loop.processes();
  const root = scope.root;
  const row = procRows().find((one) => one.pid === orphan);
  assert.notEqual(row.pgid, root, "T is in B's group, not R's");
  assert.equal(row.ppid, root, "T's parent is now R, its subreaper");
  const tree = processesOf(scope, procRows());
  assert.ok(tree.some((one) => one.pid === orphan), "T is counted as the run's");
  assert.ok(tree.reduce((sum, one) => sum + memOf(one), 0) > 140 * MIB, "its memory is the run's");
  await loop.endFor(memoryEndCause(95, 150 * MIB));
  await assert.rejects(started, (error) => error instanceof PlatformEnded);
  const gone = await until(() => (procRows().some((one) => one.pid === orphan) ? undefined : "gone"));
  assert.equal(gone, "gone", "T is killed with its run");
});

test("a run in a process of its own: its loop's processes are the tree under its process, and endFor kills it and fails its start in the cause's words", { timeout: 30_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  // A process that never answers its start: it holds until it is killed.
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", "setInterval(() => {}, 60000)"]);
  const scope = await until(() => loop.processes());
  assert.ok(scope, "its process is the root of the run's tree");
  const mine = await until(() => processesOf(scope, procRows()).find((one) => one.pid === scope.root));
  assert.ok(mine, "its process is read as the run's");
  assert.equal(mine.pgid, mine.pid, "the group its process leads");
  assert.ok(!processesOf(scope, procRows()).some((one) => one.pid === process.pid), "the runner is not the run's");
  const cause = memoryEndCause(93, mine.memBytes);
  await loop.endFor(cause);
  await assert.rejects(started, (error) => error instanceof PlatformEnded && error.message === cause);
  assert.equal(await until(() => loop.processes() === undefined), true, "its process is gone: no processes");
});

/** Node code for a run's process that answers its loop's start over its channel (run-channel.ts: a 4-byte length, a V8
 *  message) after `before` ran and `ms` passed, with `end`, and exits once its channel closes, as run-child.ts does. */
const answering = (before, ms, end) => `const v8 = require("node:v8"); const s = new (require("node:net").Socket)({ fd: 4, readable: true, writable: true });
let buf = Buffer.alloc(0); s.on("close", () => process.exit(0)); s.on("end", () => process.exit(0)); s.on("error", () => process.exit(0));
s.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); while (buf.length >= 4) { const n = buf.readUInt32BE(0); if (buf.length < 4 + n) return;
const m = v8.deserialize(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n);
if (m.t === "call" && m.to === "loop" && m.m === "start") { ${before}; setTimeout(() => { const b = v8.serialize({ t: "ok", id: m.id, v: ${JSON.stringify(end)} }); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); s.write(Buffer.concat([h, b])); }, ${ms}); } } });`;

/** A process's state and parent from its /proc stat (procRows reads every process, too slow to poll on a busy host):
 *  "gone" once there is none. */
const stateOf = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ").slice(0, 2).join(" ");
  } catch {
    return "gone";
  }
};

test("at a run's own end its process is alive while what it left is killed: a daemon it started (parent and group leader gone) never escapes to init", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  // The run's process R starts B in a session of its own; B starts the daemon T (its own session too) and exits. T is R's
  // child then (R is its tree's subreaper). R answers its start, its loop's own end, 1.5 s later.
  const mark = `own-end-${process.pid}-${Date.now()}`;
  const T = `${JSON.stringify(mark)}; setInterval(() => {}, 60000);`;
  const B = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(T)}, ${JSON.stringify(mark)}], { stdio: "ignore", detached: true }).unref(); setTimeout(() => process.exit(0), 200);`;
  const before = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(B)}], { stdio: "ignore", detached: true }).unref()`;
  const daemons = () => procRows().filter((one) => {
    try {
      return readFileSync(`/proc/${one.pid}/cmdline`, "utf8").split("\0").includes(mark);
    } catch {
      return false;
    }
  });
  t.after(() => {
    for (const one of daemons()) {
      try {
        process.kill(one.pid, "SIGKILL");
      } catch {
        // Gone, as it should be.
      }
    }
  });
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  const walks = [];
  let rootPid;
  const walk = async () => {
    const state = rootPid === undefined ? "gone" : stateOf(rootPid);
    walks.push(state === "gone" || state.startsWith("Z ") ? "exited" : "alive");
    return treeRows();
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering(before, 1500, { state: "interrupted" })], { walk });
  const root = await until(() => loop.processes()?.root);
  rootPid = root;
  assert.ok(root, "R is up");
  const daemon = await until(() => daemons().find((one) => one.ppid === root));
  assert.ok(daemon, "T is up, R's child (its subreaper), B gone");
  assert.deepEqual(await started, { state: "interrupted" }, "the run's loop ended on its own");
  const gone = await until(() => (/^(gone|Z )/.test(stateOf(daemon.pid)) ? "gone" : undefined));
  assert.equal(gone, "gone", `the daemon is killed with its run, never left to another parent: ${stateOf(daemon.pid)}`);
  // Walks of /proc while the run's process is alive (what it left under it), each killing what it read, until one finds
  // nothing left (the daemon's kill, then a walk that finds it gone), then one once it has exited (what its last moments
  // left); each read off the event loop (treeRows), never procRows' synchronous one.
  const alive = walks.slice(0, -1);
  assert.equal(walks.at(-1), "exited", JSON.stringify(walks));
  assert.ok(alive.length >= 2 && alive.length <= 3 && alive.every((one) => one === "alive"), JSON.stringify(walks));
});

/** The live processes (no zombie) whose command line carries `mark`. */
const marked = (mark) => {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (!readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").includes(mark)) continue;
      if (!/^Z /.test(stateOf(Number(name)))) found.push(Number(name));
    } catch {
      // Gone.
    }
  }
  return found;
};

const killMarked = (mark) => {
  for (const pid of marked(mark)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
};

test("at a run's own end a tool that keeps starting processes in sessions of their own through the end leaves none behind: what it started during a walk is found by the next", { timeout: 90_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  // The run's process R starts S in a session of its own; S starts a sleeper in a session of its own (setsid) every few
  // ms for seconds, through the end. Each walk is slow (as a /proc read on a busy host is): a sleeper S starts after a
  // walk's listing is in no group that walk read.
  const mark = `setsid-end-${process.pid}-${Date.now()}`;
  const S = `for i in $(seq 1 800); do setsid perl -e 'sleep 600' ${mark} & sleep 0.005; done`;
  const before = `require("node:child_process").spawn("bash", ["-c", ${JSON.stringify(S)}], { stdio: "ignore", detached: true }).unref()`;
  t.after(() => killMarked(mark));
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  const walk = async () => {
    const rows = await treeRows();
    await new Promise((resolve) => setTimeout(resolve, 400));
    return rows;
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering(before, 1500, { state: "interrupted" })], { walk });
  assert.ok(await until(() => loop.processes()?.root), "R is up");
  assert.ok(await until(() => marked(mark).length > 0), "S is starting sleepers");
  assert.deepEqual(await started, { state: "interrupted" }, "the run's loop ended on its own");
  const left = await until(() => (marked(mark).length === 0 ? "none" : undefined));
  assert.equal(left, "none", `sleepers left after the run's end: ${marked(mark).length}`);
});

test("an end for memory on a tool that keeps starting processes in sessions of their own leaves none behind: the run's process holds what a walk missed until a walk finds nothing, then dies", { timeout: 90_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  // As at a run's own end, but the run's process R is alive and its loop going when the runner ends it for memory.
  const mark = `setsid-memory-${process.pid}-${Date.now()}`;
  const S = `for i in $(seq 1 800); do setsid perl -e 'sleep 600' ${mark} & sleep 0.005; done`;
  const before = `require("node:child_process").spawn("bash", ["-c", ${JSON.stringify(S)}], { stdio: "ignore", detached: true }).unref()`;
  t.after(() => killMarked(mark));
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  const walk = async () => {
    const rows = await treeRows();
    await new Promise((resolve) => setTimeout(resolve, 400));
    return rows;
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering(before, 120_000, { state: "interrupted" })], { walk });
  const root = await until(() => loop.processes()?.root);
  assert.ok(root, "R is up");
  assert.ok(await until(() => marked(mark).length > 0), "S is starting sleepers");
  await loop.endFor("the runner's memory");
  await started.catch(() => undefined);
  assert.match(stateOf(root), /^(gone|Z )/, "R is ended");
  const left = await until(() => (marked(mark).length === 0 ? "none" : undefined));
  assert.equal(left, "none", `sleepers left after the end for memory: ${marked(mark).length}`);
});

test("an end for memory stops the run's processes before its kill; a run's own end stops none", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const mark = `stopped-memory-${process.pid}-${Date.now()}`;
  t.after(() => killMarked(mark));
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  // The run's process has a tool in a session of its own, as a harness CLI's is.
  const before = `require("node:child_process").spawn("perl", ["-e", "sleep 600", ${JSON.stringify(mark)}], { stdio: "ignore", detached: true }).unref()`;
  const states = async (ms, over) => {
    const seen = [];
    let root;
    const walk = async () => {
      const [tool] = marked(mark);
      // A stop is delivered a moment after it is sent: up to a second for it, the walk (and so the kill) held meanwhile.
      const now = () => [stateOf(root)[0], stateOf(tool)[0]];
      for (let i = 0; tool !== undefined && i < 50 && now().join("") !== "TT"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      if (tool !== undefined) seen.push(now());
      return treeRows();
    };
    const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering(before, ms, { state: "completed" })], { walk });
    root = await until(() => loop.processes()?.root);
    assert.ok(root, "the run's process is up");
    assert.ok(await until(() => marked(mark).length === 1), "its tool is up");
    await over(loop);
    await started.catch(() => undefined);
    assert.ok(await until(() => marked(mark).length === 0), "its tool is killed");
    assert.match(stateOf(root), /^(gone|Z )/, "the run's process is ended");
    return seen[0];
  };
  assert.deepEqual(await states(120_000, (loop) => loop.endFor("the runner's memory")), ["T", "T"]);
  const own = await states(1_000, async () => {});
  assert.ok(own !== undefined && !own.includes("T"), `at its own end: ${own}`);
});

// Processes under the run's process that no kill ends: pids above the kernel's highest pid_max (4194303), so no process
// has one (its kill throws ESRCH, caught).
const UNKILLED = 4_194_304;

/** A run whose walks name `under(walk, ms)` as the processes left under its own, `ms` after the first walk. Ended on its
 *  own terms, or by `over`: the state of its process at each walk, the end's lines about what was left, how long its walks
 *  went on, and whether its scratch was swept and the run marked as one that left something behind. */
async function endOver(t, under, over = async () => {}, options = {}) {
  const { scratchFolder, scratchLeftFolder } = await import("../dist/workspace/paths.js");
  const lines = [];
  const walks = [];
  let [rootPid, first, last, data] = [];
  const walk = async () => {
    await until(() => rootPid);
    const state = stateOf(rootPid);
    walks.push(state === "gone" || state.startsWith("Z ") ? "exited" : "alive");
    last = performance.now();
    first ??= last;
    return [{ pid: rootPid, ppid: process.pid, pgid: rootPid }, ...under(walks.length, last - first).map((pid) => ({ pid, ppid: rootPid, pgid: pid }))];
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering("", options.ms ?? 500, { state: "interrupted" })], { walk, log: (line) => lines.push(line), dataIs: (dir) => (data = dir), depsMore: options.deps });
  rootPid = await until(() => loop.processes()?.root);
  assert.ok(rootPid, "R is up");
  await over(loop);
  await started.catch(() => undefined);
  const said = lines.filter((line) => /rounds of kills at its end/.test(line));
  return { rootPid, walks, said, took: last - first, swept: !existsSync(scratchFolder(data, "agent", "run")), marked: existsSync(join(scratchLeftFolder(data), "run")) };
}

test("at a run's own end, a killed process that is slow to go is waited for: none is said to be left, and the run is not marked", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  const { walks, said, swept, marked, took } = await endOver(t, (_, ms) => (ms < 300 ? [UNKILLED] : []));
  assert.deepEqual({ said, swept, marked }, { said: [], swept: true, marked: false });
  assert.ok(walks.length > 4 && took < 1_500, `${walks.length} walks in ${took} ms`);
});

test("at a run's own end with nothing under its process, one walk is made while it is alive", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  assert.deepEqual((await endOver(t, () => [])).walks, ["alive", "exited"]);
});

for (const [name, under] of [["one no kill ends", () => [UNKILLED]], ["a new one at every walk", (walk) => [UNKILLED + walk]]])
  test(`at a run's own end, a tree that never empties (${name}) is killed for two seconds while the run's process is alive, then said on the runner's log and the run marked`, { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
    const { rootPid, walks, said, took, swept, marked } = await endOver(t, under);
    assert.equal(walks.pop(), "exited");
    assert.ok(walks.length > 4 && walks.every((state) => state === "alive"), JSON.stringify(walks));
    assert.ok(took >= 1_900 && took < 6_000, `${took} ms`);
    assert.equal(said.length, 1);
    assert.match(said[0], new RegExp(`the run's process \\(pid ${rootPid}\\) still had 1 process\\(es\\) under it after ${walks.length} rounds`));
    assert.deepEqual({ swept, marked }, { swept: true, marked: true });
  });

test("a run's own end as its runner closes does not go on killing past the time the runner's releases are cut at", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { walks, said, marked } = await endOver(t, () => [UNKILLED], undefined, { deps: { releaseBy: () => Date.now() - 1 } });
  assert.deepEqual({ walks, said: said.length, marked }, { walks: ["alive", "exited"], said: 1, marked: true });
});

test("a run's own end that is waiting when its runner begins to close is over by the time the runner's releases are cut at, and what it could not see gone marks the run", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  let waiting;
  let cutAt;
  const { walks, said, took, swept, marked } = await endOver(t, (_, ms) => ((waiting = ms > 200), [UNKILLED]), undefined, { deps: { releaseBy: () => (waiting ? (cutAt ??= Date.now() + 200) : undefined) } });
  t.diagnostic(`${walks.length} walks in ${Math.round(took)} ms`);
  assert.equal(walks.pop(), "exited");
  assert.ok(walks.length > 4 && walks.every((state) => state === "alive"), JSON.stringify(walks));
  assert.ok(took < 1_500, `${took} ms`);
  assert.deepEqual({ said: said.length, swept, marked }, { said: 1, swept: true, marked: true });
});

test("an end for memory does not wait between its rounds: four of them, then the run's process is killed", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  let took;
  const { walks, said } = await endOver(t, () => [UNKILLED], async (loop) => {
    const at = performance.now();
    await loop.endFor("the runner's memory");
    took = performance.now() - at;
  }, { ms: 120_000 });
  assert.deepEqual(walks.slice(0, 4), ["alive", "alive", "alive", "alive"]);
  assert.match(said[0], /after 4 rounds/);
  assert.ok(took < 1_500, `${took} ms`);
});

test("a run whose first message left an idle script helper keeps its folder: the next message's harness is given the same one", { timeout: 60_000, skip: !LINUX && "a jail is Linux's" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  const { treeRows, treeUnder } = await import("../dist/runner/memory-pressure.js");
  const jail = await scriptJailPath(t);
  const at = join(await scratch(t), "folders");
  const module = new URL("../dist/runner/script-jail.js", import.meta.url).href;
  const said = `require("node:fs").appendFileSync(${JSON.stringify(at)}, m.a[0].harnessFolder + ";")`;
  // As a codemode call leaves it: the script's own child ended, and an idle one started for the next script.
  const script = `import(${JSON.stringify(module)}).then(async (j) => j.scriptChildDone(await j.scriptChild(${JSON.stringify(jail)}, "javascript", 5, AbortSignal.timeout(30_000)), ${JSON.stringify(jail)}, 5))`;
  const lines = [];
  const left = [];
  let on;
  for (const before of [`${said}; ${script}`, said]) {
    let root;
    const walk = async () => {
      const rows = await treeRows();
      if (root) left.push(treeUnder(root, rows).filter((row) => row.pid !== root).length);
      return rows;
    };
    const ran = await childLoopOn(t, [process.execPath, "-e", answering(before, 3_000, { state: "interrupted" })], { walk, on, log: (line) => lines.push(line) });
    root = await until(() => ran.loop.processes()?.root);
    assert.deepEqual(await ran.started, { state: "interrupted" }, lines.join("\n"));
    if (!on) assert.ok(left[0] > 0, "the idle helper was there at the first message's end");
    on = ran.on;
  }
  const folders = readFileSync(at, "utf8").split(";").slice(0, -1);
  assert.equal(folders.length, 2);
  assert.equal(folders[1], folders[0], lines.join("\n"));
});

test("at a run's own end, a run's process that dies during the walk still has what the walk read under it killed", { timeout: 60_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl to make the run's process a subreaper");
  // R starts D in a session of its own. R is killed while the end's walk reads the tree: D is init's by the walk's end,
  // and only the rows that walk read still name it.
  const mark = `dies-mid-walk-${process.pid}-${Date.now()}`;
  const before = `require("node:child_process").spawn("perl", ["-e", "sleep 600", ${JSON.stringify(mark)}], { stdio: "ignore", detached: true }).unref()`;
  t.after(() => killMarked(mark));
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  let rootPid;
  let killedRoot = false;
  const walk = async () => {
    const rows = await treeRows();
    if (!killedRoot && rootPid !== undefined) {
      killedRoot = true;
      process.kill(rootPid, "SIGKILL");
      await until(() => /^(gone|Z )/.test(stateOf(rootPid)));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return rows;
  };
  const { loop, started } = await childLoopOn(t, [process.execPath, "-e", answering(before, 1500, { state: "interrupted" })], { walk });
  rootPid = await until(() => loop.processes()?.root);
  assert.ok(rootPid, "R is up");
  assert.ok(await until(() => marked(mark).length > 0), "D is up");
  await started.catch(() => undefined);
  assert.ok(killedRoot, "R died during the walk");
  const left = await until(() => (marked(mark).length === 0 ? "none" : undefined));
  assert.equal(left, "none", "D is killed from the rows the walk read before R died");
});

test("a shim the kernel refuses (prctl failing) is dropped once, said on the runner's log, and the run's process starts without it", { timeout: 30_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  const shim = subreaperPrefix();
  if (shim === undefined) return t.skip("no perl here");
  // The shim as made, with a syscall number no kernel has: its prctl fails (ENOSYS) as a seccomp policy's refusal would.
  const refused = [...shim.slice(0, 3), "999999"];
  const lines = [];
  const { loop } = await childLoopOn(t, [process.execPath, "-e", "setInterval(() => {}, 60000)"], { subreaper: refused, log: (line) => lines.push(line) });
  // Linux can expose the child PID while exec is still filling its procfs command line.
  const executable = await until(() => {
    const root = loop.processes()?.root;
    if (root === undefined) return undefined;
    return readFileSync(`/proc/${root}/cmdline`, "utf8").split("\0", 1)[0];
  });
  assert.ok(executable, "the run's process published its command line");
  assert.equal(executable, process.execPath, "it is the run's own program, no shim in front of it");
  assert.equal(lines.filter((line) => /subreaper/.test(line)).length, 1, lines.join("\n"));
  assert.match(lines.find((line) => /subreaper/.test(line)), /failed its probe \(agentrun: the run.s process could not be made its tree.s subreaper/);
});

test("perl's own startup variables never reach the shim, and the run's process has them as the runner gave them", { timeout: 30_000, skip: !LINUX && "no procfs off Linux" }, async (t) => {
  const { subreaperPrefix } = await import("../dist/runner/subreaper.js");
  if (subreaperPrefix() === undefined) return t.skip("no perl here");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const out = join(mkdtempSync(join(tmpdir(), "perl5-")), "env.json");
  // A module no perl has: perl dies before -e runs when PERL5OPT reaches it.
  // A shim's name the runner's own environment has (stale, or set by hand) is dropped: no PERLLIB is made from it.
  // PERL_UNICODE and PERL_SIGNALS with values perl refuses: it exits 25 before -e runs when either reaches it.
  const env = { PERL5OPT: "-MAgentrunNoSuchModule", PERL5LIB: "/nonexistent/perl5lib", AGENTRUN_SHIM_PERLLIB: "/nonexistent/perllib", PERL_UNICODE: "XYZ", PERL_SIGNALS: "bogus" };
  const program = `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify([["PERL5OPT", "PERL5LIB", "PERLLIB", "PERL_UNICODE", "PERL_SIGNALS"].map((n) => process.env[n]), Object.keys(process.env).filter((n) => n.startsWith("AGENTRUN_SHIM_"))])); setInterval(() => {}, 60000);`;
  const lines = [];
  await childLoopOn(t, [process.execPath, "-e", program], { env, log: (line) => lines.push(line) });
  const said = await until(() => {
    try {
      return readFileSync(out, "utf8");
    } catch {
      return undefined;
    }
  });
  assert.ok(said, `the run's process started: ${lines.join("\n")}`);
  const [given, shims] = JSON.parse(said);
  assert.deepEqual(given, [env.PERL5OPT, env.PERL5LIB, null, env.PERL_UNICODE, env.PERL_SIGNALS]);
  assert.deepEqual(shims, [], "nothing of the shim's is left in the run's environment");
});

test("the shim's probe: kept where prctl answers, whatever perl's startup variables or node's NODE_OPTIONS say; refused in its own words where it does not", { skip: !LINUX && "no prctl off Linux" }, async (t) => {
  const { probeSubreaper, subreaperPrefix } = await import("../dist/runner/subreaper.js");
  const shim = subreaperPrefix();
  if (shim === undefined) return t.skip("no perl here");
  const poisoned = { ...process.env, PERL5OPT: "-MAgentrunNoSuchModule", PERL5LIB: "/nonexistent/perl5lib", PERL_UNICODE: "XYZ", PERL_SIGNALS: "bogus", NODE_OPTIONS: "--require /nonexistent/agentrun-probe.js" };
  assert.deepEqual(await probeSubreaper(shim, { env: poisoned }), { ok: true });
  const refused = await probeSubreaper([...shim.slice(0, 3), "999999"]);
  assert.equal(refused.ok, false);
  assert.match(refused.why, /could not be made its tree's subreaper/);
});

test("the shim's probe on a host that refuses to start it at all (spawn throws, no callback) is a refusal in words, never a rejection", async () => {
  const { probeSubreaper } = await import("../dist/runner/subreaper.js");
  const run = () => { throw Object.assign(new Error("spawn EPERM"), { code: "EPERM", syscall: "spawn" }); };
  assert.deepEqual(await probeSubreaper(["/usr/bin/perl", "-e", "shim", "36"], { run }), { ok: false, why: "spawn EPERM" });
});

test("the shim's probe tries once more after a timeout or a spawn error, never after the shim's own refusal, and starts the runner's own node", async () => {
  const { probeSubreaper } = await import("../dist/runner/subreaper.js");
  const shim = ["/usr/bin/perl", "-e", "shim", "36"];
  const scripted = (...answers) => {
    const calls = [];
    const run = (file, args, _options, done) => {
      calls.push([file, ...args]);
      const answer = answers[Math.min(calls.length, answers.length) - 1];
      if (answer === "throw") throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN", syscall: "spawn" });
      setImmediate(() => done(answer?.error ?? null, "", answer?.stderr ?? ""));
    };
    return { calls, run };
  };
  const ok = {};
  const timedOut = { error: Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", code: null }) };
  const spawnFailed = { error: Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN", syscall: "spawn" }) };
  const refused = { error: Object.assign(new Error("exit 38"), { code: 38 }), stderr: "agentrun: the run's process could not be made its tree's subreaper: Function not implemented\n" };
  for (const [name, answers, want, tries] of [
    ["a timeout, then an answer", [timedOut, ok], { ok: true }, 2],
    ["a spawn error, then an answer", [spawnFailed, ok], { ok: true }, 2],
    ["a spawn that throws, then an answer", ["throw", ok], { ok: true }, 2],
    ["two timeouts", [timedOut, timedOut], { ok: false, why: "signal SIGTERM" }, 2],
    ["the shim's refusal", [refused, ok], { ok: false, why: "agentrun: the run's process could not be made its tree's subreaper: Function not implemented" }, 1],
  ]) {
    const { calls, run } = scripted(...answers);
    assert.deepEqual(await probeSubreaper(shim, { run }), want, name);
    assert.equal(calls.length, tries, name);
    for (const call of calls) assert.deepEqual(call.slice(-3), [process.execPath, "-e", "0"], `${name}: the shim execs the runner's own node, never /bin/true`);
  }
});

test("treeRows: each process's parent and group from its stat alone, its command's parentheses read past, a vanished one and a zombie left out, a read refused for want of a file tried again and said when it still fails, the loop let run between reads", async (t) => {
  const { treeRows } = await import("../dist/runner/memory-pressure.js");
  const names = ["1", "self", "200", "201", "202", "203", "204", "205", ...Array.from({ length: 500 }, (_, i) => String(1000 + i))];
  const stats = { "/proc/1/stat": "1 (init) S 0 1 1", "/proc/200/stat": "200 (a (b) c) S 1 200 200", "/proc/201/stat": "201 (node) S 200 200 200", "/proc/203/stat": "203 (sleep) Z 200 203 203" };
  let reads = 0;
  let ticks = 0;
  let open = 0;
  let mostOpen = 0;
  let refused204 = false;
  const tick = setInterval(() => ticks++, 0);
  t.after(() => clearInterval(tick));
  const read = async (path) => {
    reads++;
    mostOpen = Math.max(mostOpen, ++open);
    await new Promise((resolve) => setImmediate(resolve));
    open--;
    if (path in stats) return stats[path];
    if (path === "/proc/202/stat") throw Object.assign(new Error("gone"), { code: "ENOENT" });
    if (path === "/proc/204/stat" && !refused204) {
      refused204 = true;
      throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    }
    if (path === "/proc/205/stat") throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    return `${path.split("/")[2]} (x) S 1 1 1`;
  };
  const said = [];
  const rows = await treeRows("/proc", read, async () => names, (line) => said.push(line));
  assert.deepEqual(rows.slice(0, 3), [{ pid: 1, ppid: 0, pgid: 1 }, { pid: 200, ppid: 1, pgid: 200 }, { pid: 201, ppid: 200, pgid: 200 }]);
  assert.ok(rows.some((row) => row.pid === 204), "a read refused once is tried again");
  assert.ok(!rows.some((row) => row.pid === 203), "a zombie is no process to kill");
  assert.equal(rows.length, 504, "the vanished process, the zombie, the unreadable one and the non-pid name left out");
  assert.equal(reads, 509, "one read a process (its stat, never its status), and one more for each refused for want of a file");
  assert.equal(said.length, 1, `said once a walk: ${JSON.stringify(said)}`);
  assert.match(said[0], /1 of 507 .*EMFILE/);
  assert.ok(ticks > 0, "timers ran while the tree was read");
  assert.ok(mostOpen > 1 && mostOpen <= 64, `reads a batch at a time, never every file at once: ${mostOpen} open at most`);
  const unlisted = [];
  assert.deepEqual(await treeRows("/proc", read, async () => { throw new Error("no procfs"); }, (line) => unlisted.push(line)), []);
  assert.equal(unlisted.length, 1);
  assert.match(unlisted[0], /no procfs/);
});

test("a slot's hold reads settled once settled: the slot's processes are a run's no more", async () => {
  const { SlotHold } = await import("../dist/runner/run-child-host.js");
  const hold = new SlotHold(3, "/nonexistent-helper", () => {});
  assert.equal(hold.settled, false);
  await hold.settle();
  assert.equal(hold.settled, true);
});

test("the shim in front of a run's process: prctl by its number on x64 and arm64, Linux with a perl alone", async () => {
  const { subreaperPrefix, SUBREAPER_PERL } = await import("../dist/runner/subreaper.js");
  const yes = () => undefined;
  const linux = (arch) => subreaperPrefix({ platform: "linux", arch, perl: "/usr/bin/perl", runnable: yes });
  assert.deepEqual(linux("x64").slice(0, 2), ["/usr/bin/perl", "-e"]);
  assert.equal(linux("x64")[3], "157");
  assert.equal(linux("arm64")[3], "167");
  assert.match(linux("x64")[2], /syscall\(shift @ARGV, 36, 1, 0, 0, 0\) == 0 or die/, "PR_SET_CHILD_SUBREAPER on, or the run does not start");
  assert.match(linux("x64")[2], /exec \{ \$ARGV\[0\] \} @ARGV or die/);
  assert.equal(linux("ia32"), undefined, "no known prctl number");
  assert.equal(subreaperPrefix({ platform: "darwin", arch: "arm64", runnable: yes }), undefined);
  assert.equal(subreaperPrefix({ platform: "linux", arch: "x64", runnable: () => { throw new Error("ENOENT"); } }), undefined, "no perl: none");
  assert.equal(SUBREAPER_PERL, "/usr/bin/perl");
});

// A burst (several runs' CLIs starting at once) grows on past one end: once the reads after an end saw its memory freed,
// the next end comes at the next check, not a minute on, when the OOM kill would have come first.
test("an end whose memory the reads after it saw freed ends the pace: a burst still over 92% gets its next end at the next check", async () => {
  const ended = [];
  const clock = { now: 0 };
  let used = 990;
  const gone = (runId) => ended.some((one) => one.runId === runId);
  const { it, lines } = ender({
    memory: () => ({ usedBytes: used * MIB, limitBytes: 1000 * MIB }),
    runs: [run("run-a", 10, ended), run("run-b", 20, ended), run("run-c", 30, ended)],
    rows: () => procs([11, 10, 120], [21, 20, 100], [31, 30, 50])().filter((one) => !gone(`run-${String.fromCharCode(96 + one.pgid / 10)}`)),
    clock,
  });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  // run-a's 120 MiB freed (990 to 870), and the burst grows back to 960 a quarter second later.
  used = 870;
  clock.now += 250;
  await it.check();
  assert.equal(ended.length, 1, "the first read after it: one read of the two");
  used = 960;
  clock.now += 250;
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a", "run-b"], "seen freed (870 is 120 under 990): the pace is over, and 96% gets the next end now");
  assert.equal(it.last().usedBytes, 960 * MIB, "the ender's last read");
  // run-b's end freed nothing in its two reads: the minute's pace holds, then the end is held until below 92%.
  clock.now += 250;
  await it.check();
  clock.now += 250;
  await it.check();
  assert.equal(ended.length, 2, "an end not seen freed keeps its minute");
  clock.now += 60_000;
  await it.check();
  assert.equal(ended.length, 2, "and then nothing that is not the runs'");
  assert.equal(fieldsOf(lines.at(-1)).why, "not_freed");
});

test("startMemoryEnder reads every 250 ms, and at once when the kernel changes a memory.events file it watches", async (t) => {
  const { MEMORY_END_EVERY_MS, startMemoryEnder, memoryEventFiles } = await import("../dist/runner/memory-pressure.js");
  assert.equal(MEMORY_END_EVERY_MS, 250);
  let reads = 0;
  let poke;
  const watched = [];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // Moves the mocked clock, then lets the pending promises settle: setImmediate is not mocked, and runs after them.
  const pass = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  let running;
  try {
    running = startMemoryEnder({
      read: () => (reads++, at(14)),
      runs: () => [],
      write: () => {},
      runner: "runner-1",
      events: ["/cg/memory.events"],
      watcher: (files, changed) => (watched.push(...files), (poke = changed), { close: () => watched.splice(0) }),
    });
    assert.deepEqual(watched, ["/cg/memory.events"]);
    for (let n = 1; n <= 8; n++) {
      await pass(249);
      assert.equal(reads, n - 1, `no read before ${n * 250} ms`);
      await pass(1);
      assert.equal(reads, n, `one read at ${n * 250} ms`);
    }
    poke();
    await pass(0);
    assert.equal(reads, 9, "a memory.events change reads at once");
    poke();
    await pass(0);
    assert.equal(reads, 9, "a second change at the same time reads nothing more");
    await pass(99);
    poke();
    await pass(0);
    assert.equal(reads, 9, "nor does a change 99 ms after the first");
    await pass(1);
    assert.equal(reads, 9, "the 100 ms passing reads nothing by itself");
    poke();
    await pass(0);
    assert.equal(reads, 10, "a change 100 ms after the first reads at once again");
    running.stop();
    assert.deepEqual(watched, [], "stopped: the watch is closed");
    await pass(1_000);
    poke();
    await pass(0);
    assert.equal(reads, 10, "stopped: no read follows, by time or by a change");
  } finally {
    running?.stop();
    t.mock.timers.reset();
  }
  // The files watched: the runner's own cgroup's memory.events, and each parent's with a limit; none under cgroup v1.
  const files = { "/cg/a/b/memory.events": "max 0\noom_kill 0\n", "/cg/a/b/memory.max": "max\n", "/cg/a/memory.events": "max 3\n", "/cg/a/memory.max": `${1024 * MIB}\n`, "/cg/memory.events": "max 0\n", "/cg/memory.max": "max\n" };
  const read = (path) => {
    if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return files[path];
  };
  assert.deepEqual(memoryEventFiles("/cg", read, () => "0::/a/b\n"), ["/cg/a/b/memory.events", "/cg/a/memory.events"]);
  assert.deepEqual(memoryEventFiles("/cg", read, () => "4:memory:/a/b\n"), []);
});

test("the OOM kills of the runner's cgroup (memory.events oom_kill, else cgroup v1's memory.oom_control), and whether its OOM kill takes every process at once (memory.oom.group)", async () => {
  const { oomKills, oomGroup } = await import("../dist/runner/memory-pressure.js");
  const reader = (files) => (path) => {
    if (!(path in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return files[path];
  };
  const v2 = reader({ "/cg/pod/c/memory.events": "low 0\nhigh 0\nmax 12\noom 2\noom_kill 2\noom_group_kill 0\n", "/cg/pod/c/memory.oom.group": "0\n", "/cg/pod/memory.oom.group": "1\n" });
  assert.equal(oomKills("/cg", v2, () => "0::/pod/c\n"), 2);
  assert.equal(oomGroup("/cg", v2, () => "0::/pod/c\n"), true, "a parent's group kill takes the runner too");
  assert.equal(oomGroup("/cg", reader({ "/cg/memory.oom.group": "0\n" }), () => "0::/\n"), false);
  assert.equal(oomGroup("/cg", reader({}), () => "0::/\n"), undefined);
  const v1 = reader({ "/cg/memory/kube/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 5\n" });
  assert.equal(oomKills("/cg", v1, () => "5:memory:/kube\n"), 5);
  assert.equal(oomKills("/cg", reader({}), () => "0::/\n"), undefined);
});

test("each OOM kill counted since the last read is said once as runner_oom_kill, at each read of the ender's, polled with no file watched", async () => {
  const { oomKillTeller, startMemoryEnder } = await import("../dist/runner/memory-pressure.js");
  let count = 3;
  const lines = [];
  const tell = oomKillTeller({ runner: "runner-1", write: (line) => lines.push(line), read: () => at(95), count: () => count });
  tell();
  assert.deepEqual(lines, [], "the kills before it started are not said");
  count = 5;
  tell();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /runner_oom_kill/);
  assert.match(lines[0], /oom_kills=5/);
  assert.match(lines[0], /killed=2/);
  assert.match(lines[0], /mem_pct=95/);
  tell();
  assert.equal(lines.length, 1, "a kill is said once");
  count = undefined;
  tell();
  count = 6;
  tell();
  assert.equal(lines.length, 2, "a count that could not be read once loses no kill after it");
  assert.match(lines[1], /killed=1/);
  // Through the ender with no file watched (cgroup v1, no inotify): each poll reads it.
  let reads = 0;
  const running = startMemoryEnder({ read: () => at(50), runs: () => [], write: () => {}, runner: "runner-1", everyMs: 20, onRead: () => reads++ });
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    running.stop();
  }
  assert.ok(reads >= 4, `each poll calls onRead: ${reads} in 200 ms`);
});
