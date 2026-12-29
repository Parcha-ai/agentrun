// @parcha/agentrun-client/computers: the handle a launcher holds (start, exec and run, read and write, push, port,
// release, `await using`), spawn and gather, on FakeComputers; and the same calls on the wire against a loopback
// listener that plays the server (a long wait cut into waits of 50 s at most, a feature the server has not got refused
// as NotSupportedYet). The Python client's python/tests/test_computers.py, case for case where both have the case.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentRun, AgentRunRefused } from "../dist/index.js";
import { CHUNK, CommandFailed, ComputerCallError, ComputerEnded, Computers, NotSupportedYet, filesHash, filesOf, gpuOf, tarOf } from "../dist/held.js";
import { FakeComputers, RING_BYTES } from "../dist/held-testing.js";
import { listener } from "./helpers.mjs";

const JSON_TYPE = { "content-type": "application/json" };

function fake(t, options) {
  const one = new FakeComputers(options);
  t.after(() => one.close());
  return one;
}

test("a start sends the contract's body and the handle reads its answer", async (t) => {
  const f = fake(t);
  const c = await f.start({ gpu: "H100!", cpus: 8, memoryGb: 32, image: { from: "python:3.12-slim", build: ["pip install uv"], env: { A: "1" } }, volumes: { "/mnt/cache": "model-cache" }, name: "eval-variant", maxSeconds: 1800 });
  assert.deepEqual(f.starts, [{ kind: "sandbox", wait: false, needs: { gpu: { type: "H100", count: 1 }, cpus: 8, memory_gb: 32, image: { from: "python:3.12-slim", build: ["pip install uv"], env: { A: "1" } }, volumes: { "/mnt/cache": "model-cache" } }, name: "eval-variant", limits: { max_seconds: 1800 } }]);
  assert.deepEqual([c.provider, c.name, c.gpu, c.image.ref], ["fake", "eval-variant", { type: "H100", count: 1 }, "python:3.12-slim"]);
  assert.match(c.image.id, /^fake-im-/);
  assert.deepEqual(await c.port(8000), { url: `https://${c.id}-8000.fake.invalid/`, auth: { kind: "none" } }, "a URL that reaches nothing");
  await c.release();
  assert.deepEqual(f.left(), []);
});

test("gpu strings as launchers write them", () => {
  assert.deepEqual([gpuOf("H100"), gpuOf("H100:4"), gpuOf("H100!"), gpuOf("A100-80GB:2")], [{ type: "H100", count: 1 }, { type: "H100", count: 4 }, { type: "H100", count: 1 }, { type: "A100-80GB", count: 2 }]);
  for (const bad of ["", "H100:0", "H100:x", ":2", "H 100"]) assert.throws(() => gpuOf(bad), TypeError, bad);
});

test("await using releases on any exit, and a release again does nothing", async (t) => {
  const f = fake(t);
  let held;
  await assert.rejects(async () => {
    await using c = await f.start({ name: "a" });
    held = c;
    throw new Error("launcher bug");
  }, /launcher bug/);
  assert.equal(held.released, true);
  assert.deepEqual(f.left(), []);
  await held.release();
});

test("features an older server lacks are refused by name, and nothing starts", async (t) => {
  const f = fake(t, { unsupported: ["name", "maxSeconds", "volumes", "image", "port"] });
  for (const [options, feature] of [[{ name: "x" }, "name"], [{ maxSeconds: 60 }, "maxSeconds"], [{ volumes: { "/mnt/x": "v" } }, "volumes"], [{ image: { from: "python:3.12-slim" } }, "image (an ImageSpec)"]]) {
    await assert.rejects(f.start(options), (error) => error instanceof NotSupportedYet && error.feature === feature && error.message.includes(`doesn't support ${feature} yet`), feature);
  }
  assert.deepEqual(f.left(), []);
  await using c = await f.start({ image: "registry.example/plain:1" });
  await assert.rejects(c.port(8000), NotSupportedYet);
});

test("run gives the exit code and both streams, check throws, env and cwd reach the command", async (t) => {
  await using c = await fake(t).start();
  const p = await c.run(["sh", "-c", "echo hi; echo oops >&2; exit 3"]);
  assert.deepEqual([p.exitCode, p.stdout, p.stderr, p.running], [3, "hi\n", "oops\n", false]);
  await assert.rejects(c.run(["sh", "-c", "echo bad >&2; exit 2"], { check: true }), (error) => error instanceof CommandFailed && /exit 2: bad/.test(error.message));
  const env = await c.run(["sh", "-c", "pwd; echo $X"], { env: { X: "y" }, cwd: "/work/sub" });
  assert.match(env.stdout, /\/work\/sub\ny\n$/);
});

test("a responder answers a command and writes its computer's files", async (t) => {
  const f = fake(t);
  f.on(["python3", "/opt/w.py"], (call) => {
    call.write("/work/out/answers.jsonl", '{"a": 1}\n');
    return { stdout: `ran ${call.argv[1]} in ${call.cwd}` };
  });
  await using c = await f.start();
  assert.equal((await c.run(["python3", "/opt/w.py", "variant"], { cwd: "/work" })).stdout, "ran /opt/w.py in /work");
  assert.equal((await c.read("/work/out/answers.jsonl")).toString(), '{"a": 1}\n');
  assert.deepEqual(f.execs[0].argv, ["python3", "/opt/w.py", "variant"]);
});

test("a wait past its timeout throws, and run kills the command", async (t) => {
  const f = fake(t);
  f.on(["serve"], () => ({ hang: true }));
  await using c = await f.start();
  const p = await c.exec(["serve"]);
  await assert.rejects(p.wait({ timeoutMs: 50 }), { name: "TimeoutError" });
  assert.equal(await p.poll(), null);
  await p.kill();
  await p.wait({ timeoutMs: 1_000 });
  assert.deepEqual([p.exitCode, p.signal], [null, "TERM"]);
  await assert.rejects(c.run(["sh", "-c", "sleep 30"], { timeoutMs: 200 }), { name: "TimeoutError" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(f.running(c.id), [], "run killed it");
});

test("spawn starts several and gather waits for all; one failed start releases the others", async (t) => {
  const f = fake(t);
  const hosts = await f.spawn(3, { gpu: "H100:2", name: "seed" });
  assert.deepEqual(hosts.map((h) => h.name).sort(), ["seed-0", "seed-1", "seed-2"]);
  const done = await Computers.gather(await Promise.all(hosts.map((h, i) => h.exec(["sh", "-c", `echo ${i}`]))));
  assert.deepEqual(done.map((p) => p.stdout), ["0\n", "1\n", "2\n"]);
  await Promise.all(hosts.map((h) => h.release()));
  const real = f.backend.start.bind(f.backend);
  let n = 0;
  f.backend.start = (body, key) => (++n === 2 ? Promise.reject(new AgentRunRefused("POST /computers/held", 503, "computer_unavailable", { code: "computer_unavailable", message: "none" })) : real(body, key));
  await assert.rejects(f.spawn(3), AgentRunRefused);
  assert.deepEqual(f.left(), []);
});

test("write and read carry a file larger than one call", async (t) => {
  const f = fake(t);
  const data = randomBytes(CHUNK * 2 + 17);
  await using c = await f.start();
  await c.write("/work/big.bin", data);
  assert.ok((await c.read("/work/big.bin")).equals(data));
  const writes = f.calls.filter(([, method]) => method === "files.write").map(([, , params]) => ["append" in params, "parents" in params]);
  assert.deepEqual(writes, [[false, true], [true, false], [true, false]]);
  await c.write("/work/empty", "");
  assert.equal((await c.read("/work/empty")).length, 0);
  await assert.rejects(c.read("/work/missing"), { code: "ENOENT" });
});

test("push copies a tree, leaves out what ignore names, keeps a symlink, and skips the same tree again", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(join(src, "pkg", "__pycache__"), { recursive: true });
  writeFileSync(join(src, "pkg", "a.py"), "A = 1\n");
  writeFileSync(join(src, "pkg", "__pycache__", "a.pyc"), "x");
  writeFileSync(join(src, "run.sh"), "echo run\n");
  writeFileSync(join(src, "secret.env"), "K=v\n");
  symlinkSync("run.sh", join(src, "link.sh"));
  const deep = join(src, "d".repeat(60), "e".repeat(60));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "long.txt"), "long path\n");
  await using c = await f.start();
  const ignore = ["__pycache__", "*.env"];
  const first = await c.push(src, "/work/code", { ignore });
  assert.deepEqual([first.files, first.skipped], [4, false]);
  assert.equal((await c.read("/work/code/pkg/a.py")).toString(), "A = 1\n");
  assert.equal((await c.read(`/work/code/${"d".repeat(60)}/${"e".repeat(60)}/long.txt`)).toString(), "long path\n", "a path past ustar's 100 bytes");
  assert.equal((await c.run(["sh", "link.sh"], { cwd: "/work/code" })).stdout, "run\n");
  for (const gone of ["/work/code/secret.env", "/work/code/pkg/__pycache__/a.pyc"]) await assert.rejects(c.read(gone), { code: "ENOENT" });
  const again = await c.push(src, "/work/code", { ignore });
  assert.deepEqual([again.filesHash, again.skipped, again.bytes], [first.filesHash, true, 0]);
  writeFileSync(join(src, "run.sh"), "echo changed\n");
  assert.notEqual((await c.push(src, "/work/code", { ignore })).filesHash, first.filesHash);
});

test("a volume outlives its computer and the next one reads it", async (t) => {
  const f = fake(t);
  {
    await using a = await f.start({ volumes: { "/mnt/models": "cache" } });
    await a.write("/mnt/models/weights/w.bin", "w");
  }
  await using b = await f.start({ volumes: { "/mnt/cache": "cache" } });
  assert.equal((await b.read("/mnt/cache/weights/w.bin")).toString(), "w");
  assert.equal(readFileSync(join(f.volume("cache"), "weights", "w.bin"), "utf8"), "w");
});

test("a start whose read finds its computer already ended (its cap between reads, a retry onto one let go) throws ComputerEnded with why, never hands back a dead computer", async () => {
  const released = [];
  const backend = {
    start: async () => ({ id: "walk-1", kind: "sandbox", state: "starting", provider: "modal", tried: [] }),
    get: async (id) => ({ id, provider: "modal", kind: "sandbox", state: "ended", ended_by: "expired", until: null, run_status: "cancelled", processes: [] }),
    release: async (id) => (released.push(id), { id, released: true }),
  };
  await assert.rejects(new Computers(backend, { pollMs: 5 }).start({ maxSeconds: 30 }), (error) => {
    assert.ok(error instanceof ComputerEnded, String(error));
    assert.deepEqual([error.id, error.endedBy], ["walk-1", "expired"]);
    return true;
  });
});

test("the fake says a let-go computer as the server does, state ended with ended_by, and a start whose read finds its computer ended (its cap passed before the read) throws ComputerEnded", async (t) => {
  const f = fake(t);
  const c = await f.start();
  await c.release();
  const info = await c.refresh();
  assert.deepEqual([info.state, info.ended_by, info.run_status], ["ended", "release", "cancelled"]);
  // The cap passes between the start and its first read.
  const starting = f.start({ maxSeconds: 5 });
  f.advance(10);
  await assert.rejects(starting, (error) => error instanceof ComputerEnded && error.endedBy === "expired" && error.id === "fake-2");
  assert.deepEqual(f.left(), []);
});

test("the fake lists a computer let go for a day after it ended, as the server does (by name too), its state ended and why; left() says only the live ones", async (t) => {
  const f = fake(t);
  const released = await f.start({ name: "job" });
  const capped = await f.start({ name: "other", maxSeconds: 10 });
  const live = await f.start({ name: "job" });
  await released.release();
  f.advance(20);
  const listed = (await f.list()).map((one) => [one.id, one.info.state, one.info.ended_by ?? null]);
  assert.deepEqual(listed, [[released.id, "ended", "release"], [capped.id, "ended", "expired"], [live.id, "started", null]], JSON.stringify(listed));
  assert.deepEqual((await f.list({ name: "job" })).map((one) => one.id), [released.id, live.id]);
  assert.deepEqual(f.left(), [live.id]);
  // A day after each ended, it is listed no more.
  f.advance(24 * 3600);
  assert.deepEqual((await f.list()).map((one) => one.id), [live.id]);
  assert.equal((await live.refresh()).ended_by, "expired");
  assert.ok(Number.isFinite(Date.parse(live.info.expires_at)));
  await live.release();
});

test("maxSeconds ends the computer, its commands with it", async (t) => {
  const f = fake(t);
  f.on(["train"], () => ({ hang: true }));
  const c = await f.start({ gpu: "H100:2", maxSeconds: 100 });
  const p = await c.exec(["train"]);
  f.advance(40);
  assert.equal((await c.refresh()).gpu_seconds, 80);
  f.advance(70);
  const info = await c.refresh();
  assert.deepEqual([info.state, info.ended_by, info.gpu_seconds], ["ended", "expired", 200]);
  assert.deepEqual(f.left(), []);
  await assert.rejects(p.wait({ timeoutMs: 1_000 }), (error) => error instanceof AgentRunRefused && error.status === 410);
  await c.release();
  f.close();
  assert.equal(existsSync(f.root), false);
});

/** Whether `pid` runs: a signal 0 reaches it, and where there is a /proc (Linux), it is not a zombie its new parent has
 *  yet to reap. */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
  if (!existsSync("/proc/self/stat")) return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return false;
  }
};

async function until(done, what, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) assert.fail(`no ${what} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A tar of one header (and no body): what a push of something the computer refuses looks like. */
function rawTar(name, type, link = "") {
  const block = Buffer.alloc(512);
  block.write(name, 0);
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write("00000000000\0", 124);
  block.write("00000000000\0", 136);
  block.fill(" ", 148, 156);
  block.write(type, 156);
  block.write(link, 157);
  block.write("ustar\x0000", 257);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([block, Buffer.alloc(1024)]);
}

test("a release ends the command's whole group, and waits for it", async (t) => {
  const f = fake(t);
  const c = await f.start();
  await c.exec(["sh", "-c", "sleep 300 & echo $! > bg.pid; wait"]);
  const pidFile = f.path(c.id, "/work/bg.pid");
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim(), "background pid");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(alive(pid), true);
  await c.release();
  assert.equal(alive(pid), false, "the command's background child ended with it, before release resolved");
});

test("output past the computer's ring is counted as dropped", async (t) => {
  const f = fake(t);
  f.on(["chatty"], () => ({ stdout: Buffer.concat([Buffer.alloc(5, "a"), Buffer.alloc(RING_BYTES, "b")]) }));
  await using c = await f.start();
  const p = await c.run(["chatty"]);
  assert.deepEqual([p.stdout.length, p.stdout[0], p.dropped], [RING_BYTES, "b", { stdout: 5, stderr: 0 }]);
});

test("an upload whose write fails is ended, and the write's error thrown", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "a.txt"), "a");
  const real = f.backend.call.bind(f.backend);
  f.backend.call = (id, method, params, timeoutMs) => (method === "tar.push.write" ? Promise.resolve({ ok: false, error: { code: "timeout", message: "no answer" } }) : real(id, method, params, timeoutMs));
  await using c = await f.start();
  await assert.rejects(c.push(src, "/work/code"), (error) => error instanceof ComputerCallError && error.code === "timeout");
  assert.deepEqual(f.calls.map(([, method]) => method), ["tar.push.begin", "tar.push.end"]);
});

test("a mode change alone is a new tree, and reaches the computer", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\necho run\n", { mode: 0o644 });
  chmodSync(join(src, "run.sh"), 0o644);
  await using c = await f.start();
  const first = await c.push(src, "/work/code");
  chmodSync(join(src, "run.sh"), 0o755);
  const again = await c.push(src, "/work/code");
  assert.equal(again.skipped, false, "an executable bit is part of the tree");
  assert.notEqual(again.filesHash, first.filesHash);
  assert.equal(statSync(f.path(c.id, "/work/code/run.sh")).mode & 0o777, 0o755);
  assert.equal((await c.run(["./run.sh"], { cwd: "/work/code" })).stdout, "run\n");
  const [linked, written] = [join(f.root, "linked"), join(f.root, "written")];
  mkdirSync(linked);
  mkdirSync(written);
  symlinkSync("x", join(linked, "l"));
  writeFileSync(join(written, "l"), "x");
  chmodSync(join(written, "l"), 0o777);
  assert.notEqual(await filesHash(await filesOf(linked)), await filesHash(await filesOf(written)), "a symlink is not a file of its target's text");
});

test("directories go with their modes, an empty one too", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(join(src, "out"), { recursive: true });
  mkdirSync(join(src, "conf"));
  chmodSync(join(src, "conf"), 0o750);
  writeFileSync(join(src, "conf", "c.toml"), "a = 1\n");
  await using c = await f.start();
  const pushed = await c.push(src, "/work/code");
  assert.equal(pushed.files, 1, "files counts files and symlinks, not directories");
  assert.equal(statSync(f.path(c.id, "/work/code/out")).isDirectory(), true, "an empty directory arrives");
  assert.equal(statSync(f.path(c.id, "/work/code/conf")).mode & 0o777, 0o750);
});

test("a push's tar is made a piece at a time, none past one call's", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "big.bin"), randomBytes(CHUNK * 3 + 5));
  const made = tarOf(await filesOf(src));
  assert.equal(typeof made[Symbol.asyncIterator], "function", "tarOf yields the tar as it reads the tree");
  let total = 0;
  for await (const piece of made) {
    assert.ok(piece.length <= CHUNK, `a piece of ${piece.length} bytes`);
    total += piece.length;
  }
  assert.ok(total > CHUNK * 3 + 5);
  await using c = await f.start();
  const pushed = await c.push(src, "/work/code");
  assert.equal(pushed.bytes, total);
  assert.equal(statSync(f.path(c.id, "/work/code/big.bin")).size, CHUNK * 3 + 5);
});

test("a file dated before 1970 pushes, its mtime kept", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "old.txt"), "old\n");
  const when = Date.UTC(1960, 0, 1) / 1000;
  // A Date: utimes takes a negative number of seconds as now.
  utimesSync(join(src, "old.txt"), new Date(when * 1000), new Date(when * 1000));
  await using c = await f.start();
  await c.push(src, "/work/code");
  assert.equal((await c.read("/work/code/old.txt")).toString(), "old\n");
  assert.equal(Math.floor(statSync(f.path(c.id, "/work/code/old.txt")).mtimeMs / 1000), when);
});

test("a fake push replaces a symlink, never writing through it", async (t) => {
  const f = fake(t);
  const src = join(f.root, "src");
  mkdirSync(src);
  const outside = join(f.root, "outside.txt");
  writeFileSync(outside, "keep\n");
  symlinkSync(outside, join(src, "entry"));
  await using c = await f.start();
  await c.push(src, "/work/code");
  rmSync(join(src, "entry"));
  writeFileSync(join(src, "entry"), "new\n");
  await c.push(src, "/work/code");
  assert.equal(readFileSync(outside, "utf8"), "keep\n", "the link's target is untouched");
  assert.equal(lstatSync(f.path(c.id, "/work/code/entry")).isSymbolicLink(), false);
  assert.equal((await c.read("/work/code/entry")).toString(), "new\n");
});

test("a fake push refuses what the computer refuses", async (t) => {
  await using c = await fake(t).start();
  for (const [name, type, code] of [["h", "1", "invalid"], ["../up", "0", "denied"], ["p", "6", "invalid"]]) {
    const push = String((await c.call("tar.push.begin", { path: "/work/x" })).id);
    await c.call("tar.push.write", { id: push, data: rawTar(name, type, type === "1" ? "a" : "").toString("base64") });
    await assert.rejects(c.call("tar.push.end", { id: push }), (error) => error instanceof ComputerCallError && error.code === code, name);
  }
});

// ---- On the wire -----------------------------------------------------------------------------------------------------

async function server(t, { waits = 3, refuse, ports = false, readFails = false } = {}) {
  let left = waits;
  const seen = { waits: [] };
  const UP = { id: "c1", provider: "modal", kind: "sandbox", state: "started", until: null, image: null, gpu: null, size: null, size_file: null, run_status: "running" };
  const s = await listener(t, (req) => {
    const at = `${req.method} ${req.url}`;
    if (at === "POST /v2/computers/held") return refuse ? [422, JSON_TYPE, JSON.stringify({ error: { code: "input_invalid", message: "no", fields: refuse } })] : [202, JSON_TYPE, JSON.stringify({ id: "c1", kind: "sandbox", state: "starting", provider: "modal", tried: [] })];
    if (at === "GET /v2/computers/held/c1") return readFails ? [500, JSON_TYPE, JSON.stringify({ error: { code: "internal", message: "try again" } })] : [200, JSON_TYPE, JSON.stringify(UP)];
    if (at === "POST /v2/computers/held/c1/exec") return [200, JSON_TYPE, JSON.stringify({ id: "c1", process_id: "p1", pid: 7 })];
    if (at === "POST /v2/computers/held/c1/call") {
      const { method, params } = JSON.parse(req.body.toString("utf8"));
      if (method === "process.wait") {
        seen.waits.push(params.timeoutMs);
        left -= 1;
        return [200, JSON_TYPE, JSON.stringify({ ok: true, value: { running: left > 0, exitCode: left > 0 ? null : 0, signal: null } })];
      }
      if (method === "process.read") return [200, JSON_TYPE, JSON.stringify({ ok: true, value: { data: "", nextOffset: 0, dropped: 0, exited: true, size: 0 } })];
      if (method === "files.read") return [200, JSON_TYPE, JSON.stringify({ ok: true, value: { data: Buffer.from("hello").toString("base64"), eof: true, size: 5 } })];
    }
    if (at === "POST /v2/computers/held/c1/ports") return ports ? [200, JSON_TYPE, JSON.stringify({ url: "https://p.example/x", auth: { kind: "header", header: "x-key" } })] : [404, JSON_TYPE, JSON.stringify({ error: { code: "not_found", message: "no route /v2/computers/held/c1/ports" } })];
    if (at === "DELETE /v2/computers/held/c1") return [200, JSON_TYPE, JSON.stringify({ id: "c1", released: true, run_status: "canceled" })];
    return [500, JSON_TYPE, JSON.stringify({ error: { code: "unexpected", message: at } })];
  });
  return { ...s, seen, computers: new Computers(new AgentRun({ baseUrl: s.base, apiKey: "test-key", maxRetries: 0 })) };
}

test("on the wire: a start under a key, a long wait in waits of 50 s at most, a release", async (t) => {
  const s = await server(t, { waits: 4 });
  {
    await using c = await s.computers.start({ gpu: "H100!" });
    assert.equal((await (await c.exec(["python3", "train.py"])).wait()).exitCode, 0);
  }
  const [posted] = s.requests;
  assert.deepEqual(JSON.parse(posted.body.toString("utf8")), { kind: "sandbox", needs: { gpu: { type: "H100", count: 1 } }, wait: false });
  assert.ok(posted.headers["idempotency-key"]);
  assert.deepEqual(s.seen.waits, [50_000, 50_000, 50_000, 50_000]);
  assert.equal(s.requests.at(-1).method, "DELETE");
});

test("on the wire: a start whose read fails releases the computer it asked for", async (t) => {
  const s = await server(t, { readFails: true });
  await assert.rejects(s.computers.start(), (error) => error instanceof AgentRunRefused && error.status === 500);
  assert.deepEqual(s.requests.map((r) => `${r.method} ${r.url}`), ["POST /v2/computers/held", "GET /v2/computers/held/c1", "DELETE /v2/computers/held/c1"], "no handle reached the caller, so the start releases it");
});

test("on the wire: a field the server keeps none of is NotSupportedYet; any other refusal stays one", async (t) => {
  const s = await server(t, { refuse: [{ field: "needs.volumes", reason: "not_allowed", message: "needs keeps no field volumes" }] });
  await assert.rejects(s.computers.start({ volumes: { "/mnt/x": "v" } }), (error) => error instanceof NotSupportedYet && error.field === "needs.volumes");
  const other = await server(t, { refuse: [{ field: "needs.cpus", reason: "wrong_type", message: "cpus is a number" }] });
  await assert.rejects(other.computers.start({ cpus: 4 }), (error) => error instanceof AgentRunRefused && !(error instanceof NotSupportedYet));
});

test("on the wire: files come back decoded, a port is the route's or NotSupportedYet", async (t) => {
  const s = await server(t);
  {
    await using c = await s.computers.start();
    assert.equal((await c.read("/work/x")).toString(), "hello");
    await assert.rejects(c.port(8000), NotSupportedYet);
  }
  const opened = await server(t, { ports: true });
  await using c = await opened.computers.start();
  assert.deepEqual(await c.port(8000), { url: "https://p.example/x", auth: { kind: "header", header: "x-key" } });
  assert.deepEqual(JSON.parse(opened.requests.find((r) => r.url.endsWith("/ports")).body.toString("utf8")), { port: 8000 });
});
