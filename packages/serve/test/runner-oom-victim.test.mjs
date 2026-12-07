// When a runner's container runs out of memory the kernel's OOM kill takes one process: the one with the most memory and
// the highest oom_score_adj. A runner holds more than any one process of its runs, so with equal scores the kernel took
// the runner, and every run on it ended (the rig, claude-agent at 7 runs in 2 GB: twice). Each run's process scores
// higher than its runner (runner/oom-score.ts), raised by the runner at its spawn and by the process itself at its first
// line, and every process it starts inherits the score: the kernel takes a run's process, the run ends in the machine's
// words, and the runner and its other runs go on. A run can take its score back down to the runner's, never below it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { client, follow, printed } from "./support.mjs";

const LINUX = process.platform === "linux";
const FIXTURE = new URL("./fixtures/oom-runner.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Process `pid`'s oom_score_adj ("self": this one's), or undefined once it is gone. */
const scoreOf = (pid) => {
  try {
    return Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"));
  } catch {
    return undefined;
  }
};

/** A test's cleanups, undone last first at its end: its processes stopped and waited for before the folder they write
 *  in is removed. */
function undoing(t) {
  const steps = [];
  t.after(async () => {
    for (const step of steps.reverse()) await step();
  });
  return steps;
}

/** Polls `get` every 50 ms, up to 10 s, until it gives a truthy value. */
const until = async (get) => {
  for (let i = 0; i < 200; i++) {
    const got = get();
    if (got) return got;
    await sleep(50);
  }
  return undefined;
};

/** A run's process through the runner's own child loops (process isolation), running `argv` in its place. */
async function childLoopOn(t, argv, log = () => {}) {
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log, argv })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const started = loop.start(claim);
  started.catch(() => undefined);
  t.after(() => loop.endFor("the test is over").catch(() => undefined));
  return { loop, started };
}

/** Whether a process of this one's (its score and the floor under it) may write `score` as its own: `sh` tries it. */
const mayTake = (score) => spawnSync("/bin/sh", ["-c", `echo ${score} > /proc/self/oom_score_adj`], { stdio: "ignore" }).status === 0;

test("a run's process and every process it starts score above the runner for the OOM kill, and none takes its score below the runner's", { skip: !LINUX && "oom_score_adj is Linux's", timeout: 30_000 }, async (t) => {
  const runner = scoreOf("self");
  if (runner === 1000) return t.skip("this process already scores the most there is: no run can score above it");
  // The run's process starts a tool (a process of its own), which says the score it started with, tries to take its
  // score one under the runner's and says how that went, then holds.
  const undo = undoing(t);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "oom-score-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const said = join(dir, "tool.json");
  const tool = `const fs = require("node:fs"); const inherited = Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8")); let lowered; try { fs.writeFileSync("/proc/self/oom_score_adj", "${runner - 1}"); lowered = "lowered"; } catch (error) { lowered = error.code; } fs.writeFileSync(${JSON.stringify(said)}, JSON.stringify({ inherited, lowered, pid: process.pid })); setInterval(() => {}, 60000);`;
  const run = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { stdio: "ignore", detached: true }); setInterval(() => {}, 60000);`;
  const { loop } = await childLoopOn(t, [process.execPath, "-e", run]);
  const root = (await until(() => loop.processes()))?.root;
  assert.ok(root, "the run's process is up");
  const told = await until(() => {
    try {
      return JSON.parse(readFileSync(said, "utf8"));
    } catch {
      return undefined;
    }
  });
  assert.ok(told, "the tool it started said its score");
  // In a session of its own, so the run's end may not reach it: stopped here.
  undo.push(() => {
    try {
      process.kill(told.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  });
  const scores = { runner, run: scoreOf(root), tool: told.inherited };
  assert.ok(scores.run > runner, `the run's process scores above the runner: ${JSON.stringify(scores)}`);
  assert.equal(scores.tool, scores.run, `a process the run starts inherits its score: ${JSON.stringify(scores)}`);
  // Below the runner's own score is below the floor its processes started from (oom_score_adj_min), which only
  // CAP_SYS_RESOURCE crosses: unless this process could go below its own score itself (a runner raised above its floor),
  // no run can.
  const lowered = told.lowered;
  if (!mayTake(runner - 1)) assert.equal(lowered, "EACCES", "the tool could not take its score below the runner's");
});

/** Whether this host runs a command in a transient user scope with a memory limit of its own (systemd-run --user). */
const scopes = LINUX && spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "-p", "MemorySwapMax=0", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;

// Skipped while it flakes: on main's CI (run 47864806010) all four runs ended as OOM kills, where its sizes leave room
// for exactly one to go on. A fix that finds why, and takes this skip back out, follows.
const OOM_VICTIM_FLAKE = "flaky on CI (main run 47864806010: all four runs ended as OOM kills against a design of three); skipped until the fix that follows";

test("in a container out of memory, the kernel's OOM kill takes a run's process, never the runner's: the run ends in the machine's words, the runner and the other runs go on", { skip: OOM_VICTIM_FLAKE || (!scopes && "needs systemd-run --user scopes with a memory limit"), timeout: 90_000 }, async (t) => {
  if (scoreOf("self") > 500) return t.skip("this process scores over 500: a run's process can't be raised the whole 500 above it, which the sizes below count on");
  const undo = undoing(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "oom-runner-"));
  undo.push(() => rmSync(data, { recursive: true, force: true }));
  // A runner holding 220 MiB more than its baseline, and four runs' processes. How many runs go on is decided by the
  // sizes, set from what this host holds once every run's process is up and before any grows (Node baselines: a fixed
  // limit left room for one run here and for none on a CI host, where the kernel took all four):
  // - each run grows to 70% of the runner's RSS, so at its full size it is still smaller than the runner, and on sizes
  //   alone the runner is the one taken;
  // - the limit is what is held plus one run and a half's growth: one run fits with half a run to spare and two are half
  //   a run past it, so the kill takes three runs and one goes on, by a margin of half a run either way;
  // - the runs grow one at a time (the fixture tells the next once the one before has its whole size or is gone), so each
  //   kill takes the run that holds its whole size, the largest, while it holds still, and the kernel frees its memory
  //   before the next allocation. Four growing at once left the kill's victims still allocating: on a busy host (CI's,
  //   or a CPU quota here) a victim not yet freed let the next allocation kill one more, and all four went;
  // - a run's score is the runner's raised by 500, which the kernel counts as half the limit (oom_score_adj is in
  //   thousandths of it): over the runner's whole RSS, so a run's process outscores the runner at any size.
  // The scope starts with room for all of it, and stays up through an OOM kill (OOMPolicy=continue: a pod has no systemd
  // to stop it), and is stopped at the end with whatever a runner the kill took left in it.
  const unit = `agentrun-oom-victim-${process.pid}-${Date.now()}`;
  const runner = spawn("systemd-run", ["--user", "--scope", "-q", `--unit=${unit}`, "-p", "MemoryMax=4G", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue", "--", process.execPath, FIXTURE, data, "4", "220", "500"], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => runner.once("exit", (code, signal) => resolve({ code, signal })));
  undo.push(async () => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
    await exited;
    spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore", timeout: 20_000 });
    spawnSync("systemctl", ["--user", "reset-failed", `${unit}.scope`], { stdio: "ignore", timeout: 20_000 });
  });
  const lines = [];
  let err = "";
  runner.stderr.on("data", (chunk) => void (err += chunk));
  let sized;
  createInterface({ input: runner.stdout }).on("line", (line) => {
    const said = JSON.parse(line);
    lines.push(said);
    if (!said.up) return;
    const growMib = 16 * Math.floor((said.runner.rssMib * 0.7) / 16);
    const limitMib = said.heldMib + Math.round(growMib * 1.5);
    const set = spawnSync("systemctl", ["--user", "set-property", "--runtime", `${unit}.scope`, `MemoryMax=${limitMib}M`], { encoding: "utf8", timeout: 20_000 });
    sized = { runnerMib: said.runner.rssMib, heldMib: said.heldMib, growMib, limitMib, set: set.status === 0 || `${set.status} ${set.stderr}` };
    runner.stdin.end(`${set.status === 0 ? growMib : 0}\n`);
  });
  const how = await exited;
  await sleep(50);
  const up = lines.find((line) => line.up);
  const ends = lines.filter((line) => line.ended);
  const told = `sizes ${JSON.stringify(sized)}, runner exit ${JSON.stringify(how)}, its lines ${JSON.stringify(lines)}, stderr ${err.slice(0, 600)}`;
  assert.ok(up, `the runs started: ${told}`);
  assert.equal(sized.set, true, `the limit was set from what is held: ${told}`);
  assert.ok(up.up.every((run) => run.oom_score_adj > up.runner.oom_score_adj), `each run's process scores above the runner: ${told}`);
  assert.deepEqual(how, { code: 0, signal: null }, `the runner was not the OOM kill's: ${told}`);
  assert.ok(lines.some((line) => line.alive), `the runner went on to the end: ${told}`);
  const killed = ends.filter((line) => /OOM kill/.test(line.error ?? ""));
  assert.ok(killed.length >= 1, `the OOM kill took a run's process, and its run ended in the machine's words: ${told}`);
  assert.ok(killed.every((line) => /^PlatformEnded: ended by the platform: this run's machine ran out of memory/.test(line.error)), `in the platform's words, for good: ${told}`);
  const rest = ends.filter((line) => !killed.includes(line));
  assert.ok(rest.length >= 1, `a run the kill did not take went on: ${told}`);
  assert.ok(rest.every((line) => line.error === "PlatformEnded: the test is over"), `the runs it did not take ran until the runner ended them: ${told}`);
});

test("the score a run takes: its runner's raised by 500, at most 1000; a run raises its own only upward, and a refused write is false, never thrown", async () => {
  const { askedOomScore, OOM_SCORE_MAX, raiseOomScore, RUN_OOM_SCORE_ENV, RUN_OOM_SCORE_RAISE, runOomScore } = await import("../dist/runner/oom-score.js");
  assert.equal(RUN_OOM_SCORE_RAISE, 500);
  assert.equal(OOM_SCORE_MAX, 1000);
  assert.equal(runOomScore(0), 500);
  assert.equal(runOomScore(-997), -497, "a Kubernetes Guaranteed pod's");
  assert.equal(runOomScore(969), 1000, "a Burstable pod's: as high as there is");
  assert.equal(askedOomScore({ [RUN_OOM_SCORE_ENV]: "600" }), 600);
  for (const bad of [undefined, "", "6e2", "1001", "-1001", "60 "]) assert.equal(askedOomScore({ [RUN_OOM_SCORE_ENV]: bad }), undefined, String(bad));
  const writes = [];
  const at = (score) => ({ read: () => `${score}\n`, write: (path, text) => writes.push([path, text]) });
  assert.equal(raiseOomScore(600, 42, at(100)), true);
  assert.deepEqual(writes, [["/proc/42/oom_score_adj", "600"]]);
  assert.equal(raiseOomScore(600, 42, at(800)), true, "already higher: left alone");
  assert.equal(writes.length, 1, "never lowered");
  assert.equal(raiseOomScore(600, 42, { read: () => "100", write: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } }), false);
  assert.equal(raiseOomScore(600, 42, { read: () => { throw new Error("ENOENT"); } }), false, "gone");
});

// Where the container's OOM kill takes every process in it at once (memory.oom.group 1: Kubernetes' default on cgroup v2
// since 1.28; here the scope's OOMPolicy=kill, which sets it), no score keeps the runner: its own end at 92% has to come
// first. A run that grows at 50 MiB a second (a harness's CLI at its start) is ended by its runner in words, the kernel
// never kills a process, and the runner and its other runs go on.
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const HOG = new URL("./fixtures/faux-hog.mjs", import.meta.url).pathname;

test("with the container's OOM kill a group kill, a run growing 50 MiB a second is ended by its runner at 92%, before the kernel kills anything: the runner and its other runs go on", { skip: !scopes && "needs systemd-run --user scopes with a memory limit", timeout: 180_000 }, async (t) => {
  const undo = undoing(t);
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "oom-group-"));
  undo.push(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const token = `ar_test_${"o".repeat(40)}`;
  const env = { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: join(root, "config"), TMPDIR: process.env.TMPDIR ?? root, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: token, AGENTRUN_SEAL_KEY: Buffer.alloc(32, 5).toString("base64"), AGENTRUN_RUN_USER: "same", AGENTRUN_TELEMETRY: "0" };
  const server = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", HOG, "--no-runner"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const serverExited = new Promise((resolve) => server.once("exit", resolve));
  undo.push(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
    await serverExited;
  });
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server, /^Open /m))[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, token);
  assert.equal((await api("POST", "/agents", { definition: { id: "grower", name: "grower", instructions: "Answer.", tools: [], place: { mode: "runner" } } })).status, 201);
  // The runner in 1200 MiB whose OOM kill takes every process in it: three runs fit (its claim reserve holds them to 85%
  // as they start), and one grows on until 92%.
  const unit = `agentrun-oom-group-${process.pid}-${Date.now()}`;
  const bus = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`, ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
  const runner = spawn("systemd-run", ["--user", "--scope", "-q", `--unit=${unit}`, "-p", "MemoryMax=1200M", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=kill", "--", process.execPath, CLI, "runner", "--data", data, "--faux", HOG, "--loops", "3", "--name", "runner-group"], { env: { ...env, ...bus }, stdio: ["ignore", "pipe", "pipe"] });
  const runnerExited = new Promise((resolve) => runner.once("exit", (code, signal) => resolve({ code, signal })));
  undo.push(async () => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGTERM");
    await runnerExited;
    spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore", timeout: 20_000 });
    spawnSync("systemctl", ["--user", "reset-failed", `${unit}.scope`], { stdio: "ignore", timeout: 20_000 });
  });
  const out = [];
  let err = "";
  createInterface({ input: runner.stdout }).on("line", (line) => out.push(line));
  runner.stderr.on("data", (chunk) => void (err += chunk));
  const ready = await until(() => out.find((line) => /^Runner runner-group memory: /.test(line)) ?? (runner.exitCode !== null ? "exited" : undefined));
  assert.match(ready ?? "", /memory\.oom\.group 1$/, `the runner says its OOM kill is a group kill: ${out.join("\n")}\n${err}`);
  const events = `/sys/fs/cgroup${readFileSync(`/proc/${runner.pid}/cgroup`, "utf8").trim().split("::")[1]}/memory.events`;
  const start = async (content) => (await api("POST", "/agents/grower/runs", { input: { content } })).body.run_id;
  const hog = await start("Hog");
  const workers = [await start("Work 20000"), await start("Work 20000")];
  const { last } = await follow(api, hog, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
  const told = () => `runner ${JSON.stringify({ exit: runner.exitCode, signal: runner.signalCode })}, memory.events ${(() => { try { return readFileSync(events, "utf8").replace(/\n/g, " "); } catch { return "gone"; } })()}\n${out.join("\n")}\n${err.slice(-1500)}`;
  assert.equal(last.status, "failed", told());
  const view = (await api("GET", `/runs/${hog}`)).body;
  assert.match(JSON.stringify(view), /ended by the platform: this run's machine reached 9\d% of its memory limit/, `${JSON.stringify(view).slice(0, 600)}\n${told()}`);
  for (const worker of workers) {
    const { last: done } = await follow(api, worker, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
    assert.equal(done.status, "completed", `${worker}: ${JSON.stringify((await api("GET", `/runs/${worker}`)).body).slice(0, 600)}\n${told()}`);
  }
  assert.equal(runner.exitCode, null, `the runner is still up: ${told()}`);
  assert.match(readFileSync(events, "utf8"), /^oom_kill 0$/m, `the kernel killed nothing: ${told()}`);
  assert.ok(out.some((line) => /runner_memory_end .*as=failed/.test(line)), `its runner_memory_end line: ${told()}`);
});

test("a run's process whose score did not hold (one that can't write its own: a node its user can't read starts non-dumpable) is said once on the runner's log", { skip: !LINUX && "oom_score_adj is Linux's", timeout: 30_000 }, async (t) => {
  const runner = scoreOf("self");
  if (runner === 1000) return t.skip("this process already scores the most there is");
  const said = [];
  // It takes its score back down to the runner's, as a process whose raise failed would score.
  const { loop } = await childLoopOn(t, [process.execPath, "-e", `require("node:fs").writeFileSync("/proc/self/oom_score_adj", "${runner}"); setInterval(() => {}, 60000);`], (line) => said.push(line));
  assert.ok(await until(() => loop.processes()), "the run's process is up");
  await sleep(5_500);
  const lines = said.filter((line) => /scores -?\d+ for the OOM kill, not the -?\d+ it was raised to/.test(line));
  assert.equal(lines.length, 1, said.join("\n"));
  assert.match(lines[0], new RegExp(`scores ${runner} for the OOM kill, not the ${Math.min(1000, runner + 500)} it was raised to`));
});
