// A command in the background on a held computer, door-free (computer-exec.ts): its params checked, its start, a read
// of where it is, and its kill, over a scripted computer's protocol calls (the ProcessCall any door hands it). The MCP
// door's tasks over it are in mcp-computer-tasks.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { EXEC_TAIL, ExecError, execParams, execRoute, killExec, processOf, readExec, sizedCall, STATUS_TAIL, startExec, textOf } = await import("../dist/computer-exec.js");

/** A computer with one process `p2` on the second page of process.list, its streams `state`'s. */
function computer(state) {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "process.start") return { id: "p2", pid: 31 };
    if (method === "process.list") {
      if (!params.from) return { processes: [{ id: "p1", pid: 30, argv: ["true"], running: false, exitCode: 0, signal: null, startedAt: 1, endedAt: 2 }], truncated: true, next: 1 };
      return { processes: state.listed ? [{ id: "p2", pid: 31, argv: ["sh", "-c", "train"], running: state.running, exitCode: state.running ? null : 0, signal: state.signal ?? null, startedAt: 1_000, endedAt: state.running ? null : 9_000 }] : [], truncated: false, next: 2 };
    }
    if (method === "process.read") {
      const all = state[params.stream];
      const part = all.subarray(params.offset, params.offset + params.maxBytes);
      return { data: part.toString("base64"), nextOffset: params.offset + part.length, dropped: 0, exited: !state.running, size: all.length };
    }
    if (method === "process.signal") return {};
    throw new ExecError("failed", `no ${method} here`);
  };
  return { call, calls };
}

test("an exec's params: argv a non-empty array of strings, cwd a non-empty string, env an object of strings; each wrong one named", () => {
  assert.deepEqual(execParams({ argv: ["sh", "-c", "x"], cwd: "/work", env: { A: "1" } }), { params: { argv: ["sh", "-c", "x"], cwd: "/work", env: { A: "1" } } });
  assert.deepEqual(execParams({ argv: ["true"] }), { params: { argv: ["true"] } });
  assert.deepEqual(execParams({}).issue, { field: "argv", reason: "missing", message: "argv is a non-empty array of strings: the program and its arguments" });
  for (const argv of [[], "sh -c x", [1]]) assert.deepEqual([execParams({ argv }).issue.field, execParams({ argv }).issue.reason], ["argv", "wrong_type"]);
  assert.equal(execParams({ argv: ["true"], cwd: "" }).issue.field, "cwd");
  assert.equal(execParams({ argv: ["true"], env: { A: 1 } }).issue.field, "env");
});

test("an exec started on a sized computer gets the size's env (execRoute's `env`) under the caller's own: a name the caller sets is the caller's", async () => {
  const box = computer({ listed: true, running: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  const size = { AGENTRUN_CPUS: "8", AGENTRUN_MEMORY_MB: "16384" };
  assert.deepEqual(await execRoute(box.call, "c1", { argv: ["nproc"] }, size), { id: "c1", process_id: "p2", pid: 31 });
  assert.deepEqual(box.calls.at(-1), ["process.start", { argv: ["nproc"], env: size }]);
  await execRoute(box.call, "c1", { argv: ["nproc"], env: { AGENTRUN_CPUS: "1", A: "x" } }, size);
  assert.deepEqual(box.calls.at(-1), ["process.start", { argv: ["nproc"], env: { AGENTRUN_CPUS: "1", AGENTRUN_MEMORY_MB: "16384", A: "x" } }]);
  await execRoute(box.call, "c1", { argv: ["true"] });
  assert.deepEqual(box.calls.at(-1), ["process.start", { argv: ["true"] }], "no size: no env added");
});

test("a call on a sized held computer (POST /computers/held/{id}/call, sizedCall): exec.run and process.start get the size's env under the caller's own; any other method, no size, or params not an object, the body as sent", () => {
  const size = { AGENTRUN_CPUS: "8", AGENTRUN_MEMORY_MB: "16384" };
  for (const method of ["exec.run", "process.start"]) {
    assert.deepEqual(sizedCall({ method, params: { argv: ["nproc"], timeoutMs: 5_000 } }, size), { method, params: { argv: ["nproc"], timeoutMs: 5_000, env: size } }, method);
    assert.deepEqual(sizedCall({ method, params: { argv: ["nproc"], env: { AGENTRUN_CPUS: "1", A: "x" } } }, size), { method, params: { argv: ["nproc"], env: { AGENTRUN_CPUS: "1", AGENTRUN_MEMORY_MB: "16384", A: "x" } } }, `${method}: a name the caller sets is the caller's`);
  }
  const as = (body, env = size) => assert.deepEqual(sizedCall(body, env), body, JSON.stringify(body));
  as({ method: "exec.run", params: { argv: ["nproc"] } }, {});
  as({ method: "files.read", params: { path: "/work/x" } });
  as({ method: "process.wait", params: { id: "p1", timeoutMs: 1_000 } });
  as({ method: "exec.run" });
  as({ method: "exec.run", params: "nproc" });
  as({ method: "exec.run", params: { argv: ["nproc"], env: "A=1" } });
  as("exec.run");
});

test("an exec read: running, its streams' ends; ended, its exit and its streams' last EXEC_TAIL bytes, each one, as text from a whole character when UTF-8; a process the computer does not have is not_found; a kill is process.signal KILL", async () => {
  const big = Buffer.concat([Buffer.alloc(5, "a"), Buffer.from("é"), Buffer.alloc(EXEC_TAIL - 11, "b"), Buffer.from("loss=0.01\n")]);
  const state = { listed: true, running: true, stdout: big, stderr: Buffer.from("warn\n") };
  const box = computer(state);
  assert.deepEqual(await startExec(box.call, { argv: ["sh", "-c", "train"] }), { id: "p2", pid: 31 });

  const running = await readExec(box.call, "p2");
  assert.deepEqual([running.running, running.argv, running.startedAt, running.endedAt, running.exitCode], [true, ["sh", "-c", "train"], 1_000, null, null]);
  assert.equal(running.stdout.size, big.length);
  assert.equal(running.stdout.tail.length, STATUS_TAIL, "a running process's ends");
  assert.ok(running.stdout.tail.toString().endsWith("loss=0.01\n"));
  assert.deepEqual(box.calls.filter(([method]) => method === "process.list").map(([, params]) => params), [{}, { from: 1 }], "listed page by page until found");

  state.running = false;
  const ended = await readExec(box.call, "p2");
  assert.deepEqual([ended.running, ended.exitCode, ended.signal, ended.endedAt], [false, 0, null, 9_000]);
  const cutAt = big.length - EXEC_TAIL;
  assert.deepEqual([big[cutAt - 1], big[cutAt]], [0xc3, 0xa9], "the tail starts inside é");
  // The read keeps every byte from where it read; its text starts at the first whole character.
  assert.deepEqual([ended.stdout.from, ended.stdout.tail.equals(big.subarray(cutAt))], [cutAt, true], "the last EXEC_TAIL bytes, each one");
  assert.equal(textOf(ended.stdout), big.subarray(cutAt + 1).toString("utf8"), "as text, from the first whole character");
  assert.deepEqual([ended.stderr.from, textOf(ended.stderr)], [0, "warn\n"]);
  // Bytes that are not UTF-8 are no text, and their tail keeps the bytes that look like a character's middle.
  const binary = { size: 10, from: 4, tail: Buffer.from([0x80, 0x81, 0xff, 0x00]) };
  assert.equal(textOf(binary), undefined);

  await killExec(box.call, "p2");
  assert.deepEqual(box.calls.at(-1), ["process.signal", { id: "p2", signal: "KILL" }]);

  state.listed = false;
  const missing = await processOf(box.call, "p2").catch((error) => error);
  assert.ok(missing instanceof ExecError);
  assert.equal(missing.kind, "not_found");
});
