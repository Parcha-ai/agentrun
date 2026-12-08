// @parcha/agentrun-client/computers: the handle a launcher holds (start, exec and run, read and write, push, port,
// release, `await using`), spawn and gather, on FakeComputers; and the same calls on the wire against a loopback
// listener that plays the server (a long wait cut into waits of 50 s at most, a feature the server has not got refused
// as NotSupportedYet). The Python client's python/tests/test_computers.py, case for case where both have the case.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentRun, AgentRunRefused } from "../dist/index.js";
import { CHUNK, CommandFailed, Computers, NotSupportedYet, gpuOf } from "../dist/held.js";
import { FakeComputers } from "../dist/held-testing.js";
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
  assert.deepEqual(f.starts, [{ kind: "sandbox", needs: { gpu: { type: "H100", count: 1 }, cpus: 8, memory_gb: 32, image: { from: "python:3.12-slim", build: ["pip install uv"], env: { A: "1" } }, volumes: { "/mnt/cache": "model-cache" } }, name: "eval-variant", limits: { max_seconds: 1800 } }]);
  assert.deepEqual([c.provider, c.name, c.gpu, c.image.ref], ["fake", "eval-variant", { type: "H100", count: 1 }, "python:3.12-slim"]);
  assert.match(c.image.id, /^fake-im-/);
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

test("maxSeconds ends the computer, its commands with it", async (t) => {
  const f = fake(t);
  f.on(["train"], () => ({ hang: true }));
  const c = await f.start({ gpu: "H100:2", maxSeconds: 100 });
  const p = await c.exec(["train"]);
  f.advance(40);
  assert.equal((await c.refresh()).gpu_seconds, 80);
  f.advance(70);
  const info = await c.refresh();
  assert.deepEqual([info.state, info.ended_by, info.gpu_seconds], ["released", "cap", 200]);
  assert.deepEqual(f.left(), []);
  await assert.rejects(p.wait({ timeoutMs: 1_000 }), (error) => error instanceof AgentRunRefused && error.status === 410);
  await c.release();
  f.close();
  assert.equal(existsSync(f.root), false);
});

// ---- On the wire -----------------------------------------------------------------------------------------------------

async function server(t, { waits = 3, refuse, ports = false } = {}) {
  let left = waits;
  const seen = { waits: [] };
  const UP = { id: "c1", provider: "modal", kind: "sandbox", state: "started", until: null, image: null, gpu: null, size: null, size_file: null, run_status: "running" };
  const s = await listener(t, (req) => {
    const at = `${req.method} ${req.url}`;
    if (at === "POST /v2/computers/held") return refuse ? [422, JSON_TYPE, JSON.stringify({ error: { code: "input_invalid", message: "no", fields: refuse } })] : [202, JSON_TYPE, JSON.stringify({ id: "c1", kind: "sandbox", state: "starting", provider: "modal", tried: [] })];
    if (at === "GET /v2/computers/held/c1") return [200, JSON_TYPE, JSON.stringify(UP)];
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
