// A command in the background on a held computer, door-free (computer-exec.ts): its params checked, its start, a read
// of where it is, and its kill, over a scripted computer's protocol calls (the ProcessCall any door hands it). The MCP
// door's tasks over it are in mcp-computer-tasks.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { EXEC_TAIL, ExecError, execParams, killExec, processOf, readExec, STATUS_TAIL, startExec } = await import("../dist/computer-exec.js");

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

test("an exec read: running, its streams' ends; ended, its exit and its streams' last EXEC_TAIL bytes from a whole character; a process the computer does not have is not_found; a kill is process.signal KILL", async () => {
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
  assert.deepEqual([ended.stdout.cut, ended.stdout.tail.equals(big.subarray(cutAt + 1))], [true, true], "cut, from the first whole character");
  assert.deepEqual([ended.stderr.cut, ended.stderr.tail.toString()], [false, "warn\n"]);

  await killExec(box.call, "p2");
  assert.deepEqual(box.calls.at(-1), ["process.signal", { id: "p2", signal: "KILL" }]);

  state.listed = false;
  const missing = await processOf(box.call, "p2").catch((error) => error);
  assert.ok(missing instanceof ExecError);
  assert.equal(missing.kind, "not_found");
});
