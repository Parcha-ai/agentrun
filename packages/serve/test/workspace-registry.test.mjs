// A run's tools on the kernel's registry (serve/src/workspace/run-tools.ts runTools): the registry's definitions over
// the run's hands and executors. With no computer the run sees read, write and edit, and bash too only in Mode 2 (Archil's
// exec; in Mode 1 the folder is one of this server's own, and a bash call answers how to get a shell), and its hands have
// no processes; a computer gives the five background tools too, on the attached Workspace's processes (hands.ts
// processesOf, the kernel's narrow port over computerd's calls). bash's bound is the registry's, by the hands' ceiling;
// a timeout keeps what the command printed; the run's end ends background processes, then sweeps where its claim holds.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { NEEDS_A_COMPUTER, NO_SHELL } from "@parcha/agentrun-kernel/kernel";
import { archilWorkspace, localWorkspace, processesOf, runTools } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-registry-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}
const call = (tools, name, args, attempt) => tools.find((tool) => tool.name === name).call(args, { callId: `c-${name}-${Math.random()}`, signal: new AbortController().signal, ...(attempt ? { attempt } : {}) });

test("no computer in Mode 1: the file tools alone (no bash family), no processes on the hands, a bash or background call refused in words naming the setting; the end sweeps where the claim holds", async () => {
  const root = scratch();
  const run = await runTools(localWorkspace(root), undefined, { mode: 1, context: ctx });
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit"]);
  assert.equal(run.hands.processes, undefined);
  const tools = run.hostTools(["read", "write", "bash", "bash_background", "web_fetch"]);
  assert.deepEqual(tools.map((tool) => [tool.name, tool.replay]), [["read", "safe"], ["write", "never"]]);
  assert.equal((await call(tools, "write", { path: "a.txt", content: "hi" })).text, "Successfully wrote to a.txt");
  const bash = await run.registry.invoke("bash", { command: "touch ran" }, { hands: run.hands });
  assert.equal(bash.error, NO_SHELL, "bash is not available, in words that say how to get a shell");
  assert.ok(!existsSync(join(root, "ran")), "and nothing ran");
  const refused = await run.registry.invoke("bash_background", { command: "sleep 9" }, { hands: run.hands });
  assert.equal(refused.error, NEEDS_A_COMPUTER, "the registry's own words for it");
  await run.end();
  assert.ok(existsSync(join(root, ".agentrun", "tmp")), "an end not told the claim holds sweeps nothing");
  await run.end({ sweep: () => true });
  assert.ok(!existsSync(join(root, ".agentrun", "tmp")), "the end swept TMPDIR where the claim holds");
});

test("no computer in Mode 2: bash on Archil's exec (never a process of this server's), the background tools still refused", async () => {
  const run = await runTools(localWorkspace(scratch()), undefined, { mode: 2, context: ctx });
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit", "grep", "bash"]);
  assert.equal((await run.registry.invoke("bash_list", {}, { hands: run.hands })).error, NEEDS_A_COMPUTER);
});

test("on Archil read brings grep, answered by the disk's grep (not the run's shell), scoped to the run's folder", async () => {
  const disk = new FakeArchilDisk();
  const workspace = archilWorkspace(disk, "run/work");
  await workspace.write("notes/a.md", "first\nneedle 12\n");
  await workspace.write("notes/a.txt", "needle 34");
  await archilWorkspace(disk, "other/work").write("notes/b.md", "needle 56");
  const run = await runTools(workspace, undefined, { mode: 2, context: ctx, skills: {} });
  assert.equal(run.shell, "local");
  assert.deepEqual(run.hostTools(["write"]).map((tool) => tool.name), ["write"]);
  const tools = run.hostTools(["read"]);
  assert.deepEqual(tools.map((tool) => [tool.name, tool.replay]), [["read", "safe"], ["grep", "safe"]]);
  const answer = await call(tools, "grep", { pattern: "^needle [0-9]+", glob: "*.md" });
  assert.deepEqual(answer, { text: "notes/a.md:2:needle 12", isError: false });
  const cut = await call(tools, "grep", { pattern: "needle", path: "notes", maxMatches: 1 });
  assert.match(cut.text, /\(cut: more lines match than the 1 shown\)$/);
  assert.deepEqual(disk.calls.filter((one) => one.op === "grep").map(({ directory, within, globs, maxResults }) => [directory, within, globs, maxResults]),
    [["run/work", "", ["*.md"], 1000], ["run/work", "notes", undefined, 1]], "the run's folder is what the disk mounts; the path searched is inside it");
  assert.ok(!disk.calls.some((one) => one.op === "exec"));
});

test("in a region with no serverless calls (no exec), read brings no grep: Archil's grep runs where its exec does", async () => {
  const run = await runTools(archilWorkspace(new FakeArchilDisk(), "run/work"), undefined, { mode: 2, noExec: "gcp-us-central1", context: ctx, skills: {} });
  assert.equal(run.shell, "none");
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit"]);
  assert.deepEqual(run.hostTools(["read"]).map((tool) => tool.name), ["read"]);
});

test("grep on the disk leaves a lazy sandbox unmade", async () => {
  const workspace = archilWorkspace(new FakeArchilDisk(), "run/work");
  await workspace.write("notes.txt", "needle");
  let starts = 0;
  const lazy = { setUp() {}, made: () => false, async starting() {}, async make() { starts++; throw new Error("unexpected start"); } };
  const run = await runTools(workspace, { kind: "sandbox", computer: {}, check: { readBackOf }, lazy }, { mode: 2, context: ctx });
  const tools = run.hostTools(["read"]);
  assert.ok(tools.some((tool) => tool.name === "grep"));
  assert.deepEqual(await call(tools, "grep", { pattern: "needle" }), { text: "notes.txt:1:needle", isError: false });
  assert.equal(starts, 0);
});

test("bash's bound is the registry's: no timeout runs at 120 s; one past the hands' ceiling runs at it and says so; a timeout keeps its output", async () => {
  const run = await runTools(localWorkspace(scratch()), undefined, { mode: 2, context: ctx });
  const [bash] = run.hostTools(["bash"]);
  assert.match(bash.description, /at most 295 s/, "Archil's ceiling, in bash's words");
  const capped = await call([bash], "bash", { command: "echo hi", timeout: 900 });
  assert.equal(capped.text, "hi\n\n\nbash runs a command for at most 295 s: this one ran with 295 s, not the 900 s asked.");
  const timed = await call([bash], "bash", { command: "echo before; sleep 30", timeout: 1 });
  assert.deepEqual(timed, { text: "before\n\n\nCommand timed out after 1 seconds", isError: true });
});

test("a computer: the registry's computer list, with the five background tools on the attached Workspace's processes", async () => {
  const root = scratch();
  const computer = realProcesses(fakeComputer(root), root);
  const run = await runTools(localWorkspace(root), { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx });
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit", "bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"]);
  assert.ok(run.hands.processes, "the hands carry the computer's processes");
  computer.overrides["process.list"] = () => ({ processes: [], truncated: false, next: 0 });
  const [list] = run.hostTools(["bash_list"]);
  const listed = await call([list], "bash_list", {});
  assert.equal(listed.isError, false, listed.text);
  assert.ok(computer.calls.some(([method]) => method === "process.list"), "bash_list read the computer's processes");
  await run.end();
});

test("a background command runs on past its call and later ones; the run's end ends it, and a reopened run does not get it back", async () => {
  const root = scratch();
  const computer = realProcesses(fakeComputer(root), root);
  // The fixture runs real processes but lists none: list what this test started, as the computer's table does.
  const start = computer.overrides["process.start"];
  const started = [];
  computer.overrides["process.start"] = async (params) => {
    const made = await start(params);
    started.push({ id: made.id, pid: made.pid, argv: params.argv });
    return made;
  };
  computer.overrides["process.list"] = async () => ({
    processes: await Promise.all(started.map(async (one, at) => ({ ...one, argvClipped: false, pty: false, ...(await computer.overrides["process.wait"]({ id: one.id, timeoutMs: 0 })), startedAt: at, endedAt: null }))),
    truncated: false,
    next: 0,
  });
  const open = () => runTools(localWorkspace(root), { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx });
  const names = ["bash", "bash_background", "bash_list"];
  const ticks = () => (existsSync(join(root, "ticks")) ? statSync(join(root, "ticks")).size : 0);
  const grows = async () => {
    const from = ticks();
    for (let i = 0; i < 100 && ticks() === from; i += 1) await delay(50);
    return ticks() > from;
  };
  const run = await open();
  const tools = run.hostTools(names);
  assert.equal((await call(tools, "bash_background", { command: "for i in $(seq 300); do echo tick >> ticks; sleep 0.05; done" })).isError, false);
  assert.equal((await call(tools, "bash", { command: "true" })).isError, false);
  assert.ok(await grows(), "alive after its own call returned and another call ran");
  assert.match((await call(tools, "bash_list", {})).text, /^1 of at most \d+ running\./);
  await run.end();
  assert.ok(!(await grows()), "the run's end ended it");
  const reopened = await open();
  assert.match((await call(reopened.hostTools(names), "bash_list", {})).text, /^0 of at most \d+ running\./);
  assert.ok(!(await grows()), "and reopening does not start it again");
  await reopened.end();
});

test("processesOf: the kernel's port over the attached Workspace's process calls, only the fields the tools use; a refusal throws its code and words", async () => {
  const calls = [];
  const answer = (method, value) => async (params) => (calls.push([method, params]), { ok: true, value });
  const process = {
    start: answer("start", { id: "p7", pid: 70 }),
    read: answer("read", { data: Buffer.from("héllo").toString("base64"), nextOffset: 6, dropped: 0, exited: false, size: 6, capped: true }),
    write: answer("write", {}),
    signal: answer("signal", { note: "no foreground job" }),
    wait: answer("wait", {}),
    list: async (params) => {
      calls.push(["list", params]);
      const one = (id) => ({ id, pid: 1, argv: ["bash", "-c", "x", "agentrun-background", id], argvClipped: false, pty: false, running: true, exitCode: null, signal: null, startedAt: 5, endedAt: null });
      return params.from === 0 ? { ok: true, value: { processes: [one("p1")], truncated: true, next: 1 } } : { ok: true, value: { processes: [one("p2")], truncated: false, next: 2 } };
    },
  };
  const port = processesOf(process);
  assert.deepEqual(await port.start({ argv: ["bash", "-c", "s"], cwd: ".", log: "background/1/output.log", waitGroup: true, orphans: "keep", pty: { cols: 80, rows: 24 } }), { handle: "p7", pid: 70 });
  assert.deepEqual(calls.at(-1), ["start", { argv: ["bash", "-c", "s"], cwd: ".", log: "background/1/output.log", waitGroup: true, orphans: "keep", pty: { cols: 80, rows: 24 } }]);
  const read = await port.read("p7", { offset: 0, maxBytes: 100 });
  assert.deepEqual([Buffer.from(read.data).toString(), read.size, read.capped], ["héllo", 6, true]);
  assert.deepEqual(calls.at(-1), ["read", { id: "p7", stream: "log", offset: 0, maxBytes: 100 }]);
  await port.write("p7", { data: Buffer.from("y\n"), close: true });
  assert.deepEqual(calls.at(-1), ["write", { id: "p7", data: Buffer.from("y\n").toString("base64"), close: true }]);
  assert.deepEqual(await port.signal("p7", "INT"), { note: "no foreground job" });
  assert.deepEqual(calls.at(-1), ["signal", { id: "p7", signal: "INT" }]);
  assert.deepEqual((await port.list()).map((info) => [info.handle, info.running, info.startedAt, info.argv[3]]), [["p1", true, 5, "agentrun-background"], ["p2", true, 5, "agentrun-background"]], "every page");
  const refusing = processesOf({ ...process, signal: async () => ({ ok: false, error: { code: "not_found", message: "no process p9" } }) });
  await assert.rejects(refusing.signal("p9", "TERM"), (error) => error.code === "not_found" && error.message === "no process p9");
});
// Played once more on this commit.
