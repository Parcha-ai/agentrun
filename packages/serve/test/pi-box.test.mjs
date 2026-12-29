// A pi pane's file and shell operations in its sandbox (runner/pi-box.ts), over the computer protocol's process calls
// alone. The sandbox is the stand-in whose process calls run real programs on this machine over a folder bound at
// /workspace (workspace-fake-processes.mjs), as an Archil sandbox or computerd runs them.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { DaemonClient, MAX_CHUNK_BYTES } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { boxExec, boxProbe, boxRead, boxRun, boxWrite, PROBE_BYTES } = await import("../dist/runner/pi-box.js");

function sandbox(t) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pi-box-"));
  t.after(() => {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  const computer = realProcesses(fakeComputer(root), root);
  return { root, computer, client: computer.client, methods: () => computer.calls.map(([method]) => method) };
}

const read = async (client, path) => {
  const parts = [];
  await boxRead(client, path, (data) => parts.push(data));
  return Buffer.concat(parts);
};

test("pi-box: a write makes its folders and writes every byte, in chunks past one call's; a read streams them back whole", async (t) => {
  const { root, client, methods } = sandbox(t);
  const big = Buffer.alloc(MAX_CHUNK_BYTES * 2 + 123);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 7) % 251;
  await boxWrite(client, "/workspace/deep/er/big.bin", big);
  assert.ok(readFileSync(join(root, "deep", "er", "big.bin")).equals(big), "written whole, its folders made");
  assert.ok((await read(client, "/workspace/deep/er/big.bin")).equals(big), "read back whole");
  assert.ok(methods().filter((m) => m === "process.write").length >= 3, "stdin fed in chunks");
  assert.deepEqual(methods().filter((m) => !m.startsWith("process.")), [], "process calls alone: no files.* call, no exec.run");
  // An empty write leaves an empty file.
  await boxWrite(client, "/workspace/empty.txt", Buffer.alloc(0));
  assert.equal(readFileSync(join(root, "empty.txt"), "utf8"), "");
});

test("pi-box: a probe says a file is there, readable and writable, with its first bytes (what tells an image); a folder is there with none; a path that is not there is ENOENT", async (t) => {
  const { root, client } = sandbox(t);
  const bytes = Buffer.alloc(PROBE_BYTES + 900, 0x61);
  writeFileSync(join(root, "a.txt"), bytes);
  const file = await boxProbe(client, "/workspace/a.txt");
  assert.deepEqual([file.readable, file.writable, file.head.length], [true, true, PROBE_BYTES]);
  assert.ok(file.head.equals(bytes.subarray(0, PROBE_BYTES)));
  writeFileSync(join(root, "line"), "\n\nsecond\n");
  assert.equal((await boxProbe(client, "/workspace/line")).head.toString(), "\n\nsecond\n", "a file that starts with newlines keeps them");
  mkdirSync(join(root, "dir"));
  const dir = await boxProbe(client, "/workspace/dir");
  assert.deepEqual([dir.readable, dir.writable, dir.head.length], [true, true, 0]);
  await assert.rejects(boxProbe(client, "/workspace/none.txt"), (error) => error.code === "ENOENT" && /no such file or directory, access '\/workspace\/none.txt'/.test(error.message));
});

test("pi-box: a file the tool user may not read probes unreadable, and its read fails EACCES; a folder read fails EISDIR; a missing file ENOENT", { skip: process.getuid?.() === 0 ? "root reads every file" : false }, async (t) => {
  const { root, client } = sandbox(t);
  writeFileSync(join(root, "secret"), "no");
  chmodSync(join(root, "secret"), 0o200);
  const probe = await boxProbe(client, "/workspace/secret");
  assert.deepEqual([probe.readable, probe.writable, probe.head.length], [false, true, 0]);
  await assert.rejects(read(client, "/workspace/secret"), (error) => error.code === "EACCES");
  mkdirSync(join(root, "d"));
  await assert.rejects(read(client, "/workspace/d"), (error) => error.code === "EISDIR");
  await assert.rejects(read(client, "/workspace/gone"), (error) => error.code === "ENOENT" && /open '\/workspace\/gone'/.test(error.message));
});

test("pi-box: a command runs in its folder with stdout and stderr both given as they come, and its exit code answered", async (t) => {
  const { root, client } = sandbox(t);
  mkdirSync(join(root, "sub"));
  const out = [];
  const code = await boxExec(client, "pwd; echo to-err >&2; exit 7", "/workspace/sub", (data) => out.push(data.toString()));
  assert.equal(code, 7);
  const all = out.join("");
  assert.match(all, /sub\n/);
  assert.match(all, /to-err/);
  assert.equal(await boxExec(client, "true", "/workspace", () => {}), 0);
});

test("pi-box: an abort kills the program in the sandbox and throws the signal's reason; an aborted signal starts nothing", async (t) => {
  const { client, methods } = sandbox(t);
  const stop = new AbortController();
  const began = Date.now();
  const running = boxExec(client, "echo started; sleep 30", "/workspace", () => stop.abort(new Error("aborted")), stop.signal);
  await assert.rejects(running, /aborted/);
  assert.ok(Date.now() - began < 10_000, `ended at once: ${Date.now() - began} ms`);
  assert.ok(methods().includes("process.signal"), "the program was sent KILL");
  const before = methods().length;
  await assert.rejects(boxRun(client, ["true"], { signal: stop.signal }), /aborted/);
  assert.equal(methods().length, before, "nothing started");
});

function daemon(t) {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const client = new DaemonClient({ readable, writable });
  t.after(() => client.close());
  const requests = [];
  writable.on("data", (chunk) => requests.push(JSON.parse(chunk.toString())));
  return { client, requests, readable };
}

test("a start answered 1 ms before the deadline lets a longer command finish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = Promise.withResolvers();
  const read = Promise.withResolvers();
  const calls = [];
  const client = { call(method) {
    calls.push(method);
    if (method === "process.start") return start.promise;
    if (method === "process.read") return read.promise;
    assert.equal(method, "process.wait");
    return Promise.resolve({ ok: true, value: { running: false, exitCode: 7 } });
  } };
  const result = boxRun(client, ["true"]);
  t.mock.timers.tick(29_999);
  start.resolve({ ok: true, value: { id: "ready" } });
  await new Promise(setImmediate);
  t.mock.timers.tick(60_000);
  read.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } });
  assert.equal((await result).exitCode, 7);
  assert.deepEqual(calls, ["process.start", "process.read", "process.read", "process.wait"]);
});

test("a start answered 1 ms after the deadline gets one KILL and no replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, requests, readable } = daemon(t);
  const result = boxRun(client, ["true"]).catch((error) => error.message);
  t.mock.timers.tick(30_000);
  assert.match(await Promise.race([result, new Promise((resolve) => setImmediate(resolve, "pending"))]), /timed out/);
  t.mock.timers.tick(1);
  readable.write(JSON.stringify({ jsonrpc: "2.0", id: requests[0].id, result: { id: "late" } }) + "\n");
  await new Promise(setImmediate);
  assert.deepEqual(requests.map((r) => r.method), ["process.start", "process.signal"]);
  assert.deepEqual(requests[1].params, { id: "late", signal: "KILL" });
});

test("pi-box: abort releases the caller before a start reply and stops the daemon's late process", { timeout: 5_000 }, async (t) => {
  const { client, requests, readable } = daemon(t);
  const stop = new AbortController();
  const running = boxRun(client, ["true"], { signal: stop.signal });
  assert.equal(requests[0].method, "process.start");
  stop.abort(new Error("stopped while starting"));
  const late = new Promise((resolve) => {
    const timer = setTimeout(resolve, 1_500, "still waiting");
    t.after(() => clearTimeout(timer));
  });
  await assert.rejects(Promise.race([running, late]), /stopped while starting/);
  // Cancelling the wire request would discard the only ID we can use to stop this process.
  readable.write(JSON.stringify({ jsonrpc: "2.0", id: requests[0].id, result: { id: "late" } }) + "\n");
  await new Promise(setImmediate);
  assert.deepEqual(requests.map((r) => r.method), ["process.start", "process.signal"]);
  assert.deepEqual(requests[1].params, { id: "late", signal: "KILL" });
});

test("pi-box: an abort that lands while the program's start is still answering kills the program once it has an id, and throws the signal's reason", { timeout: 60_000 }, async (t) => {
  const { client, methods } = sandbox(t);
  const stop = new AbortController();
  // The abort comes after the sandbox started the program, before its start is answered here: no listener is on yet.
  const racing = { call: async (method, params) => {
    const result = await client.call(method, params);
    if (method === "process.start") stop.abort(new Error("aborted while starting"));
    return result;
  } };
  const later = new Promise((resolve) => setTimeout(() => resolve("still running"), 5_000).unref());
  const outcome = await Promise.race([boxRun(racing, ["sleep", "30"], { signal: stop.signal }).then(() => "ended", (error) => error.message), later]);
  assert.equal(outcome, "aborted while starting", "the run ends at once on the abort");
  assert.ok(methods().includes("process.signal"), "the program was sent KILL");
});

/** `client` whose first page of a program's stdout says the sandbox's ring dropped `bytes` before it, as a computer says
 *  so for output past what it keeps (protocol.ts ProcessReadResult.dropped). */
const dropping = (client, bytes) => {
  let told = false;
  return { call: async (method, params) => {
    const result = await client.call(method, params);
    if (method !== "process.read" || params.stream !== "stdout" || told || !result.ok) return result;
    told = true;
    return { ...result, value: { ...result.value, dropped: bytes } };
  } };
};

test("pi-box: output the sandbox dropped fails a file's read (an edit never writes back a cut file), and a command's output says where it was cut and how much", async (t) => {
  const { root, client } = sandbox(t);
  writeFileSync(join(root, "big.txt"), "the part the ring kept\n");
  const parts = [];
  await assert.rejects(boxRead(dropping(client, 4096), "/workspace/big.txt", (data) => parts.push(data)), /4096 bytes.*dropped/, "a read of a file the sandbox did not keep whole fails");
  const out = [];
  const code = await boxExec(dropping(client, 2048), "echo the tail", "/workspace", (data) => out.push(data.toString()));
  assert.equal(code, 0);
  assert.match(out.join(""), /2048 bytes of output were dropped here[^\n]*\n[\s\S]*the tail/, `the cut is said where it is: ${JSON.stringify(out.join(""))}`);
  // Nothing dropped: nothing said.
  const whole = [];
  await boxExec(client, "echo whole", "/workspace", (data) => whole.push(data.toString()));
  assert.equal(whole.join(""), "whole\n");
});

test("pi-box: what the sandbox's folder says after a command (a file not saved) follows its output, and its exit code stays its own", async (t) => {
  const { client } = sandbox(t);
  const noting = { call: async (method, params, options) => {
    const result = await client.call(method, params, options);
    return method === "process.wait" && result.ok ? { ...result, value: { ...result.value, note: "f is not saved" } } : result;
  } };
  const out = [];
  assert.equal(await boxExec(noting, "echo out; exit 3", "/workspace", (data) => out.push(data.toString())), 3);
  assert.equal(out.join(""), "out\n\n[f is not saved]\n");
});
