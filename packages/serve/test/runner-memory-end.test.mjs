// A runner's end at 92% of its container's memory limit (runner/memory-pressure.ts memoryEnder): past the claim pause
// (85%), a run already held can still take the container to its OOM kill, and every run on it ends with it. So from 92%
// the runner ends one run, the one whose process tree holds the most (a harness's CLI in a session of its own and the
// tools under it among them), in words its person reads on the run's timeline (the machine's share of its limit and the
// run's own memory), and writes a runner_memory_end line once it ended so. Only a run that holds at least the memory over
// 92% is ended, and once an end freed less than half of what its run held, none more until the memory is below 92%: what
// holds the memory is not a run's. One at a time: none while the last one's processes are still going, and none within a
// minute of its end. The run ends failed for good (runner.ts PLATFORM_ENDED), never parked again for a retry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";

const { MEMORY_END_FREED_SHARE, MEMORY_END_PCT, MEMORY_END_PACE_MS, memoryEnder, memoryEndCause, processesOf, procRows } = await import("../dist/runner/memory-pressure.js");
const { PlatformEnded } = await import("../dist/runner/loop-contract.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { gaugeLine } = await import("../dist/runner/runner-metrics.js");

const MIB = 1024 * 1024;
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };

const fieldsOf = (line) => Object.fromEntries(line.trim().split(" ").slice(1).map((pair) => pair.split("=")));

/** A container at `pct` of a 1000 MiB limit. */
const at = (pct) => ({ usedBytes: pct * 10 * MIB, limitBytes: 1000 * MIB });

/** A run whose processes are the tree under `root` (here: the group `root` leads); its ends are counted in `ended` (its
 *  cause), each resolving when `release` (if given) does, to `so` (ended for the cause, not on its own terms first). */
const run = (runId, root, ended, release, so = true) => ({
  runId,
  processes: () => ({ root }),
  end: async (cause) => {
    ended.push({ runId, cause });
    await release;
    return so;
  },
});

/** Processes: [pid, pgid, MiB] each, their parent init (as a group's members whose leader the test leaves out). */
const procs = (...rows) => () => rows.map(([pid, pgid, mib]) => ({ pid, ppid: 1, pgid, uid: 1000, rssBytes: mib * MIB }));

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

test("procRows: each process's parent, group, real uid and resident memory, its command's parentheses and spaces read past; a kernel thread, an unreadable or a vanished process left out", () => {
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
    { pid: 101, ppid: 1, pgid: 101, uid: 1001, rssBytes: 200 * MIB },
    { pid: 102, ppid: 101, pgid: 101, uid: 1001, rssBytes: 1 * MIB },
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
const row = (pid, ppid, pgid, mib, uid = 1000) => ({ pid, ppid, pgid, uid, rssBytes: mib * MIB });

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
  const it = memoryEnder({ read: () => ({ usedBytes: 7600 * MIB, limitBytes: 8000 * MIB }), runs: () => [run("run-a", 100, ended), run("run-b", 300, ended)], procs: () => rows, write: (line) => lines.push(line), runner: "runner-1" });
  await it.check();
  assert.deepEqual(ended.map((one) => one.runId), ["run-a"]);
  assert.equal(ended[0].cause, memoryEndCause(95, (150 + 60 + 2048) * MIB));
  assert.equal(fieldsOf(lines[0]).rss_mib, String(150 + 60 + 2048));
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

test("no process is read while no held run has processes of its own (not started, exited, or a loop in the runner's process)", async () => {
  const ended = [];
  let walks = 0;
  const none = { runId: "run-a", processes: () => undefined, end: async () => (ended.push("run-a"), true) };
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
    assert.deepEqual(endable[0].processes(), { root: 4242 });
    const cause = memoryEndCause(94, 700 * MIB);
    assert.equal(await endable[0].end(cause), true, "ended for the cause");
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

test("a run a person's cancel ends as the end for memory fails it reads as not ended for memory: end() resolves false", async (t) => {
  const opened = await stores();
  await queue(opened.server, "run-1");
  let claimed;
  const held = new Promise((resolve) => (claimed = resolve));
  let fail;
  let released;
  const out = new Promise((resolve) => (released = resolve));
  const loop = () => ({
    start: async () => new Promise((_resolve, reject) => (fail = reject)),
    command: async () => ({ later: "held" }),
    stop: async () => fail(new Error("stopped")),
    processes: () => ({ root: 4242 }),
    // The person's cancel is written as the end for memory fails the loop: the runner's end of the run is the cancel's.
    endFor: async (cause) => {
      await opened.server.command("run-1", { kind: "cancel", body: {} });
      fail(new PlatformEnded(cause));
    },
  });
  const runner = startRunner({ store: opened.runners[0], name: "runner-1", ...TIMING, createLoop: loop, onEvent: (event) => (event.type === "claimed" && claimed(), event.type === "released" && released(event)) });
  t.after(() => runner.close());
  await held;
  const ended = await runner.endable()[0].end(memoryEndCause(94, 700 * MIB));
  const release = await out;
  const row = await opened.server.runs.get("run-1");
  assert.equal(release.end, "stopped", `the cancel's end: ${JSON.stringify(row)}`);
  assert.equal(ended, false, "not an end for memory");
});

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

/** A child loop over `argv` (a stand-in for the run's process) on run `runId` of a fresh store. */
async function childLoopOn(t, argv) {
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const started = loop.start(claim);
  started.catch(() => undefined);
  t.after(() => loop.endFor("the test is over").catch(() => undefined));
  return { loop, started };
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
    return rows.length === 3 && rows.some((one) => one.rssBytes > 150 * MIB) && treeOf(b.loop).some((one) => one.rssBytes > 75 * MIB) ? rows : undefined;
  });
  assert.ok(tree, "run-a's tree: its process, the CLI and the build");
  const root = a.loop.processes().root;
  assert.ok(tree.some((one) => one.pid !== root && one.pgid !== root), "the CLI and its build are in a group of their own, out of run-a's process's group");
  const ended = [];
  const endable = (name, loop) => ({ runId: name, processes: () => loop.processes(), end: async (cause) => (ended.push(name), await loop.endFor(cause), true) });
  const it = memoryEnder({ read: () => ({ usedBytes: 990 * MIB, limitBytes: 1000 * MIB }), runs: () => [endable("run-a", a.loop), endable("run-b", b.loop)], write: () => {}, runner: "runner-1" });
  await it.check();
  assert.deepEqual(ended, ["run-a"], "the run whose tree holds the most");
  await assert.rejects(a.started, (error) => error instanceof PlatformEnded);
  const pids = new Set(tree.map((one) => one.pid));
  const left = await until(() => (procRows().some((one) => pids.has(one.pid)) ? undefined : "none"));
  assert.equal(left, "none", `no process of run-a's tree is left: ${JSON.stringify(procRows().filter((one) => pids.has(one.pid)))}`);
  assert.ok(b.loop.processes(), "run-b goes on");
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
  const cause = memoryEndCause(93, mine.rssBytes);
  await loop.endFor(cause);
  await assert.rejects(started, (error) => error instanceof PlatformEnded && error.message === cause);
  assert.equal(await until(() => loop.processes() === undefined), true, "its process is gone: no processes");
});

test("a slot's hold reads settled once settled: the slot's processes are a run's no more", async () => {
  const { SlotHold } = await import("../dist/runner/run-child-host.js");
  const hold = new SlotHold(3, "/nonexistent-helper", () => {});
  assert.equal(hold.settled, false);
  await hold.settle();
  assert.equal(hold.settled, true);
});
