// A run's process that dies under its runner (run-child-host.ts, run-death.ts): killed by a signal, by the kernel's OOM
// kill, crashed, or hung. Its run is handed back and resumed from its journal, a tool call it finished never made again;
// a run whose process dies every time ends failed after its runner's resumes, in words that name the cause; a process
// that stops answering is held hung, killed and resumed; and at the end of its runner's close no run's process is left.
// The model is scripted (faux) and runs in the run's own process, so it is the one that dies.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { agent, serve, whenFree } from "./support.mjs";

// Read apart from the runs below, so a build without it still runs them (each unit test below fails on its own then).
const { deathOf, deathWords, killTreeNow, oomKillCount, RunDeaths, treeNow } = await import("../dist/runner/run-death.js").catch(() => ({}));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scratch = [];
after(() => Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))));
const scratchDir = (prefix) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

/** A faux model that writes one line per call to `calls` (its process, the last message's role and tool) and, at the
 *  turn's step `at` ("first": the opening ask; "result": once the write tool's result is in), does `death` while fewer
 *  than `times` of its processes have done it (counted by files in `marks`): "kill" SIGKILLs itself, "exit" exits 7,
 *  "stop" SIGSTOPs itself. Else it asks for one write, then answers with what the write's result said. */
function model(dir, { death, at, times }) {
  const file = join(dir, "model.mjs");
  const calls = join(dir, "calls.jsonl");
  const marks = join(dir, "marks");
  writeFileSync(file, `import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ pid: process.pid, role: last?.role, tool: last?.toolName ?? null, results: context.messages.filter((m) => m.role === "toolResult").length }) + "\\n");
  const step = last?.role === "toolResult" ? "result" : "first";
  mkdirSync(${JSON.stringify(marks)}, { recursive: true });
  if (step === ${JSON.stringify(at)} && readdirSync(${JSON.stringify(marks)}).length < ${times}) {
    writeFileSync(${JSON.stringify(marks)} + "/" + process.pid, "");
    if (${JSON.stringify(death)} === "kill") process.kill(process.pid, "SIGKILL");
    if (${JSON.stringify(death)} === "exit") process.exit(7);
    if (${JSON.stringify(death)} === "stop") process.kill(process.pid, "SIGSTOP");
  }
  if (step === "result") return faux.message("Wrote it: " + textOf(last));
  return faux.message(faux.toolCall("write", { path: "note.txt", content: "written once" }), { stopReason: "toolUse" });
}
`);
  const rows = () => {
    try {
      return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const marked = () => {
    try {
      return readdirSync(marks).map(Number);
    } catch {
      return [];
    }
  };
  return { file, rows, marked };
}

async function ended(api, runId, deadlineMs = 90_000) {
  let view;
  for (const end = Date.now() + deadlineMs; !["completed", "failed", "cancelled"].includes((view = (await api("GET", `/runs/${runId}`)).body).status); await sleep(200)) {
    assert.ok(Date.now() < end, `the run never ended: ${JSON.stringify(view)}`);
  }
  return view;
}

async function started(api, id) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { tools: ["write"], learning: false })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: "Write the note." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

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
  assert.match(view.error?.message ?? "", /the run's process died 3 times on its runner, the last by a crash: the run's process exited with code 7/, JSON.stringify(view));
  assert.match(view.error?.message ?? "", /resumed from its journal after each of the first 2/, JSON.stringify(view));
  assert.equal(faux.marked().length, 3, "three processes, then no more: it never loops");
  assert.equal(lines.filter((line) => /handed back to resume from its journal/.test(line)).length, 2, lines.join("\n").slice(-3000));
});

test("a run whose process the OOM kill ends is said so: SIGKILL while the cgroup's count of OOM kills rose", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-oom-");
  const faux = model(dir, { death: "kill", at: "first", times: 99 });
  // The cgroup's count of OOM kills, as memory.events would say it: one more for each process the model killed.
  const server = await serve(t, { faux: faux.file, childRuns: { deathResumes: 0, oomKills: () => faux.marked().length } });
  const runId = await started(server.api, "oom");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(view.error?.message ?? "", /the run's process died once on its runner, the last by an OOM kill: its machine ran out of memory/, JSON.stringify(view));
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

test("oomKillCount reads memory.events' oom_kill at the runner's own cgroup (v2), else memory.oom_control (v1)", () => {
  const files = {
    "/cg/runner/memory.events": "low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n",
    "/cg/memory/pod/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 5\n",
  };
  const read = (path) => {
    if (path in files) return files[path];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  assert.equal(oomKillCount("/cg", read, () => "0::/runner\n"), 2);
  assert.equal(oomKillCount("/cg", read, () => "4:memory:/pod\n"), 5);
  assert.equal(oomKillCount("/cg", read, () => "0::/elsewhere\n"), undefined);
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
