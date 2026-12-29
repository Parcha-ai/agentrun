// A run's process that dies under its runner (run-child-host.ts, run-death.ts): killed by a signal, by the kernel's OOM
// kill, crashed, or hung. Its run is handed back and resumed from its journal, a tool call it finished never made again;
// a run whose process dies every time ends failed after its runner's resumes, in words that name the cause; a process
// that stops answering is held hung, killed and resumed; and at the end of its runner's close no run's process is left.
// The model is scripted (faux) and runs in the run's own process, so it is the one that dies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ended, model, scratchDir, sleep, started } from "./run-death-support.mjs";
import { serve } from "./support.mjs";

// Read apart from the runs below, so a build without it still runs them (each unit test below fails on its own then).
const { stopDeath, deathOf, deathWords, killTreeNow, RunDeaths, stopTreeNow, treeNow } = await import("../dist/runner/run-death.js").catch(() => ({}));
const { OOM_KILLED } = await import("../dist/runner/run-child-host.js").catch(() => ({}));


test("a run whose process is SIGKILLed after its tool call is resumed from its journal and completes; the call is never made again", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-kill-");
  const faux = model(dir, { death: "kill", at: "result", times: 1 });
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line) } });
  const runId = await started(server.api, "killed");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "completed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.match(view.result.final_answer, /^Wrote it: /);
  const rows = faux.rows();
  const pids = [...new Set(rows.map((row) => row.pid))];
  assert.equal(pids.length, 2, `one process killed, one that resumed: ${JSON.stringify(rows)}`);
  assert.ok(pids.every((pid) => pid !== process.pid), "the model ran in the run's own processes");
  // The resumed process was asked with the write's result already in: it never asked for the write again.
  const resumed = rows.filter((row) => row.pid === pids[1]);
  assert.deepEqual(resumed.map((row) => [row.role, row.results]), [["toolResult", 1]], JSON.stringify(rows));
  assert.ok(lines.some((line) => /its process died \(a signal: the run's process was killed by SIGKILL.*handed back to resume from its journal \(resume 1 of 2\)/.test(line)), lines.join("\n").slice(-3000));
});

test("a run whose process crashes every time ends failed after its runner's two resumes, in words that name the crash", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-crash-");
  const faux = model(dir, { death: "exit", at: "first", times: 99 });
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line) } });
  const runId = await started(server.api, "crashing");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(view.error?.message ?? "", /the run's process died 3 times in this turn, the last by a crash: the run's process exited with code 7/, JSON.stringify(view));
  assert.match(view.error?.message ?? "", /resumed from its journal after each of the first 2/, JSON.stringify(view));
  assert.equal(faux.marked().length, 3, "three processes, then no more: it never loops");
  assert.equal(lines.filter((line) => /handed back to resume from its journal/.test(line)).length, 2, lines.join("\n").slice(-3000));
});

// An OOM kill is a death like any other under the turn's budget: handed back while the turn has resumes left, and only
// the death past them ends the run, in the machine's words (run-child-host.ts OOM_KILLED, a PlatformEnded).
test("a run whose process the OOM kill ends once is handed back under the turn's death budget, resumed from its journal, and completes", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-oom-once-");
  const faux = model(dir, { death: "kill", at: "first", times: 1 });
  const lines = [];
  // The cgroup's count of OOM kills, as memory.events would say it: one more for each process the model killed.
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), oomKills: () => faux.marked().length } });
  const runId = await started(server.api, "oom-once");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "completed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.ok(lines.some((line) => /its process died \(an OOM kill: .*handed back to resume from its journal \(resume 1 of 2\)/.test(line)), lines.join("\n").slice(-3000));
  assert.equal(faux.marked().length, 1, "one process killed");
});

test("a run whose process the OOM kill ends every time is handed back twice, and the turn's third death ends it in the machine's OOM words", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-oom-");
  const faux = model(dir, { death: "kill", at: "first", times: 99 });
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), oomKills: () => faux.marked().length } });
  const runId = await started(server.api, "oom");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.ok(OOM_KILLED, "the build says its OOM words");
  assert.equal(view.error?.message, OOM_KILLED, JSON.stringify(view));
  assert.equal(faux.marked().length, 3, "three processes, then no more");
  assert.equal(lines.filter((line) => /its process died \(an OOM kill: .*handed back to resume from its journal/.test(line)).length, 2, lines.join("\n").slice(-3000));
  assert.ok(lines.some((line) => /its process died \(an OOM kill: .*the turn's death 3, past its 2 resumes: the run ends/.test(line)), lines.join("\n").slice(-3000));
});

test("a run whose process stops answering is held hung, killed, and resumed from its journal", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-hung-");
  const faux = model(dir, { death: "stop", at: "result", times: 1 });
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), liveness: { everyMs: 250, hungMs: 5_000, startMs: 60_000 } } });
  const runId = await started(server.api, "hung");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "completed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.ok(lines.some((line) => /its process answered its runner nothing for \d+ s \(state T\): held hung, killed/.test(line)), lines.join("\n").slice(-3000));
  assert.ok(lines.some((line) => /its process died \(a hang: .*handed back to resume from its journal \(resume 1 of 2\)/.test(line)), lines.join("\n").slice(-3000));
  const [stopped] = faux.marked();
  assert.notEqual(procStateOf(stopped), "T", "the hung process is gone");
});

const procStateOf = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
};

test("at the end of its runner's close, a run's process that never stopped (SIGSTOP) is killed: none is left behind", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-close-");
  const faux = model(dir, { death: "stop", at: "first", times: 99 });
  const lines = [];
  // A short close: a 4 s lease less 1 s, a 1 s cleanup bound and margins, no drain to speak of. No liveness ask, so only
  // the close can end the stopped process.
  const server = await serve(t, { faux: faux.file, drainTimeout: "200ms", runnerTiming: { leaseMs: 4_000, stopMarginMs: 1_000, renewEveryMs: 1_000, drainMs: 200, cleanupMs: 1_000, releaseMarginMs: 500 }, childRuns: { log: (line) => void lines.push(line), liveness: false } });
  const runId = await started(server.api, "never-stops");
  let pid;
  for (const end = Date.now() + 60_000; ; await sleep(100)) {
    [pid] = faux.marked();
    if (pid !== undefined && procStateOf(pid) === "T") break;
    assert.ok(Date.now() < end, `the run's process never stopped: ${runId}`);
  }
  const closedAt = Date.now();
  await server.stop();
  const took = Date.now() - closedAt;
  // Sent SIGKILL before the close resolved: gone (or a zombie) a moment after, never stopped still.
  let state = procStateOf(pid);
  for (const end = Date.now() + 2_000; state !== undefined && state !== "Z" && Date.now() < end; state = procStateOf(pid)) await sleep(50);
  assert.ok(state === undefined || state === "Z", `the stopped process is left behind the runner's close (state ${state}, close ${took} ms): ${lines.filter((line) => !line.includes("event=step")).join("\n").slice(-2000)}`);
  // Killed by its shutdown stop's grace, which now ends inside the close's window, or else by the close's last SIGKILL
  // (Loop.killNow) at the window's end: whichever comes first on the machine, never neither.
  assert.ok(lines.some((line) => /did not stop within its stop's grace: killed|was still alive at the end of its runner's close: killed/.test(line)), lines.join("\n").slice(-2000));
});

test("deathOf names the cause: an OOM kill (SIGKILL while the count rose), a signal, a crash, a hang, a lost process", () => {
  assert.deepEqual(deathOf({ code: null, signal: "SIGKILL" }, 3, 4), { kind: "oom-kill" });
  assert.deepEqual(deathOf({ code: null, signal: "SIGKILL" }, 3, 3), { kind: "signal", signal: "SIGKILL" });
  assert.deepEqual(deathOf({ code: null, signal: "SIGKILL" }, undefined, 4), { kind: "signal", signal: "SIGKILL" });
  assert.deepEqual(deathOf({ code: null, signal: "SIGSEGV" }, 3, 4), { kind: "signal", signal: "SIGSEGV" });
  assert.deepEqual(deathOf({ code: 134, signal: null }, 0, 0), { kind: "crash", code: 134 });
  assert.deepEqual(deathOf({ code: null, signal: "SIGKILL" }, 0, 1, 61_000), { kind: "hung", ms: 61_000 });
  assert.deepEqual(deathOf(undefined, 0, 0), { kind: "gone" });
  assert.match(deathWords({ kind: "oom-kill" }), /OOM kill/);
  assert.match(deathWords({ kind: "hung", ms: 61_000 }), /nothing for 61 s/);
});

test("RunDeaths counts each run's deaths, starts over when a claim lived to its end, and keeps a bounded count", () => {
  const deaths = new RunDeaths(2);
  assert.equal(deaths.resumes, 2);
  assert.equal(deaths.died("a"), 1);
  assert.equal(deaths.died("a"), 2);
  assert.equal(deaths.died("b"), 1);
  deaths.lived("a");
  assert.equal(deaths.of("a"), 0);
  assert.equal(deaths.died("a"), 1);
  for (let i = 0; i < 1_500; i++) deaths.died(`run-${i}`);
  assert.equal(deaths.of("b"), 0, "the oldest is forgotten past the bound");
  assert.equal(deaths.of("run-1499"), 1);
});

test("stopDeath: a SIGTERM, SIGINT or SIGHUP may be a machine's stop; a SIGKILL, an OOM kill, a crash, a hang or a lost process never is", () => {
  const deaths = [
    { kind: "signal", signal: "SIGTERM" }, { kind: "signal", signal: "SIGINT" }, { kind: "signal", signal: "SIGHUP" },
    { kind: "signal", signal: "SIGKILL" }, { kind: "oom-kill" }, { kind: "crash", code: 1 }, { kind: "hung", ms: 60_000 }, { kind: "gone" },
  ];
  assert.deepEqual(deaths.map((death) => stopDeath(death)), [true, true, true, false, false, false, false, false]);
});

test("treeNow reads a process's tree by parent, and killTreeNow kills each group and process of it, never its own", () => {
  const procs = { 10: { ppid: 1, pgid: 10, children: [11, 12] }, 11: { ppid: 10, pgid: 10, children: [] }, 12: { ppid: 10, pgid: 12, children: [13] }, 13: { ppid: 12, pgid: 12, children: [] } };
  const read = (path) => {
    const [, , pid, file, , last] = path.split("/");
    const proc = procs[pid];
    if (!proc) throw new Error("ENOENT");
    if (file === "stat") return `${pid} (node) S ${proc.ppid} ${proc.pgid} ${proc.pgid} 0`;
    if (last === "children") return proc.children.join(" ");
    throw new Error("ENOENT");
  };
  const list = (path) => [path.split("/")[2]];
  const tree = treeNow(10, read, list);
  assert.deepEqual(tree.map((row) => row.pid).sort(), [10, 11, 12, 13]);
  const sent = [];
  killTreeNow(10, () => tree, (pid, signal) => void sent.push([pid, signal]));
  assert.deepEqual(sent.filter(([pid]) => pid < 0).map(([pid]) => pid).sort((a, b) => a - b), [-12, -10]);
  assert.deepEqual(sent.filter(([pid]) => pid > 0).map(([pid]) => pid).sort(), [10, 11, 12, 13]);
  assert.ok(sent.every(([, signal]) => signal === "SIGKILL"));
});

test("stopTreeNow stops each process of the tree once, reads again for what started meanwhile, goes past one that is gone, and spares its own", () => {
  const reads = [[10, 11, process.pid], [10, 11, 12], [10, 11, 12]];
  const sent = [];
  let read = 0;
  stopTreeNow(10, () => reads[read++].map((pid) => ({ pid })), (pid, signal) => {
    sent.push([pid, signal]);
    if (pid === 11) throw new Error("ESRCH");
  });
  assert.deepEqual(sent, [[10, "SIGSTOP"], [11, "SIGSTOP"], [12, "SIGSTOP"]]);
  assert.equal(read, 3, "read until nothing is new");
});
