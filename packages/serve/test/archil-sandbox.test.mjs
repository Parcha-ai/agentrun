// The agent's Archil sandbox (workspace/archil-sandbox.ts): found by its labels and resumed, started or made with the
// agent's folder mounted; let go by a pause; its process API answering the calls a Codex pane makes of a computer.
import test from "node:test";
import assert from "node:assert/strict";
import { agentSandbox, sandboxClient, sandboxComputer, sandboxName } from "../dist/workspace/archil-sandbox.js";

const b64 = (s) => Buffer.from(s).toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString();

/** A process of the fake: output pushed by the test, input recorded. */
function fakeProcess(id, offset = 0) {
  const chunks = [];
  let wake;
  let ended = false;
  let cut = false;
  let exit;
  const proc = {
    id,
    input: [],
    stdinClosed: false,
    killed: false,
    // Each chunk carries its offset in the process's output, as Archil's do.
    push(stream, text) { const data = new TextEncoder().encode(text); chunks.push({ stream, offset, data }); offset += data.length; wake?.(); },
    end(code) { ended = true; exit = code; wake?.(); },
    // The connection goes (a pause, a network blip): the process runs on, its iterator throws as Archil's does.
    disconnect() { cut = true; wake?.(); },
    get ended() { return ended; },
    output: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (chunks.length) { yield chunks.shift(); continue; }
          if (ended) return;
          if (cut) throw new Error("Process connection closed before exit");
          await new Promise((r) => (wake = r));
          wake = undefined;
        }
      },
    },
    async sendInput(data) { proc.input.push(typeof data === "string" ? data : new TextDecoder().decode(data)); },
    async closeStdin() { proc.stdinClosed = true; },
    async kill() { proc.killed = true; proc.end(137); },
    async wait() { while (!ended) await new Promise((r) => setTimeout(r, 1)); return { status: "exited", exitCode: exit, stdout: "", stderr: "" }; },
  };
  return proc;
}

function fakeSandbox(id, status) {
  const sbx = {
    id, status, calls: [], procs: [],
    async exec(command, options) {
      sbx.calls.push(["exec", command, options]);
      if (command.includes("sleep-forever")) return { status: "timed_out", stdout: "part", stderr: "" };
      return { status: "exited", exitCode: command.includes("false") ? 1 : 0, stdout: `out:${command}`, stderr: "err" };
    },
    async run(command, options) {
      sbx.calls.push(["run", command, options]);
      const p = fakeProcess(`proc-${sbx.procs.length + 1}`);
      sbx.procs.push(p);
      return p;
    },
    async pause() { sbx.calls.push(["pause"]); sbx.status = "paused"; for (const p of sbx.procs) if (!p.ended) p.disconnect(); return sbx; },
    async attach(id, options) {
      sbx.calls.push(["attach", id, options?.offset]);
      const p = fakeProcess(id, options?.offset ?? 0);
      sbx.procs.push(p);
      return p;
    },
    async resume() { sbx.calls.push(["resume"]); sbx.status = "running"; return sbx; },
    async start() { sbx.calls.push(["start"]); sbx.status = "running"; return sbx; },
    async delete() { sbx.calls.push(["delete"]); sbx.status = "deleted"; },
  };
  return sbx;
}

function fakeSandboxes(existing = []) {
  const all = [...existing];
  return {
    all, created: [], listed: [],
    async list(options) { this.listed.push(options); return all.filter((s) => Object.entries(options.labels).every(([k, v]) => s.labels?.[k] === v)); },
    async create(request) { this.created.push(request); const s = fakeSandbox(`sbx-${all.length + 1}`, "running"); s.labels = request.labels; all.push(s); return s; },
  };
}

const base = { diskId: "dsk-1", subdirectory: "agents/a1/workspace", agentId: "a1", server: "srv-1", allow: ["registry.npmjs.org", "github.com"] };

test("archil-sandbox: none yet is made with the agent's folder at /workspace, its labels, the allow list as its firewall, and set up for the tool user", async () => {
  const sandboxes = fakeSandboxes();
  const got = await agentSandbox({ ...base, sandboxes });
  assert.equal(sandboxes.created.length, 1);
  const req = sandboxes.created[0];
  assert.deepEqual(req.mounts, [{ disk: "dsk-1", path: "/workspace", subdirectory: "agents/a1/workspace", queueMs: 60_000 }]);
  assert.deepEqual(req.labels, { "agentrun.server": "srv-1", "agentrun.agent": "a1", "agentrun.disk": "dsk-1" });
  assert.deepEqual(req.network, { egress: { default: "deny", allow: ["registry.npmjs.org", "github.com"] } });
  assert.equal(req.onTimeout, "pause");
  const setup = sandboxes.all[0].calls.find(([kind]) => kind === "exec");
  assert.match(setup[1], /useradd .*-u 2510/);
  assert.equal(got.id, "sbx-1");
});

test("archil-sandbox: its name is one Archil takes (1 to 63 lowercase letters, digits and hyphens, a letter or digit at each end) whatever the agent's id holds", async () => {
  const valid = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const at = Date.UTC(2026, 11, 4);
  for (const id of ["a1", "Hello-World", "Widget_js", "x__Y--", "A".repeat(128), `${"b".repeat(50)}_${"c".repeat(20)}`]) {
    const name = sandboxName(id, at);
    assert.match(name, valid, `${id}: ${name}`);
    assert.ok(name.startsWith("agentrun-"), name);
    assert.ok(name.endsWith(`-${at.toString(36)}`), `the time kept at its end: ${name}`);
  }
  assert.equal(sandboxName("Hello-World", at), `agentrun-hello-world-${at.toString(36)}`);
  const sandboxes = fakeSandboxes();
  await agentSandbox({ ...base, agentId: "Hello-World", sandboxes });
  assert.match(sandboxes.created[0].name, valid, "the sandbox made for an agent with capitals in its id");
  assert.equal(sandboxes.created[0].labels["agentrun.agent"], "Hello-World", "found by the agent's own id");
});

test("archil-sandbox: no network is a firewall that denies everything", async () => {
  const sandboxes = fakeSandboxes();
  await agentSandbox({ ...base, allow: "none", sandboxes });
  assert.deepEqual(sandboxes.created[0].network, { egress: { default: "deny", allow: [] } });
});

test("archil-sandbox: the agent's paused one is resumed, a stopped one started, a running one used; none is made", async () => {
  for (const [status, call] of [["paused", "resume"], ["stopped", "start"], ["running", undefined]]) {
    const old = fakeSandbox("sbx-old", status);
    old.labels = { "agentrun.server": "srv-1", "agentrun.agent": "a1", "agentrun.disk": "dsk-1" };
    const other = fakeSandbox("sbx-other", "paused");
    other.labels = { "agentrun.server": "srv-1", "agentrun.agent": "a2", "agentrun.disk": "dsk-1" };
    const sandboxes = fakeSandboxes([other, old]);
    const got = await agentSandbox({ ...base, sandboxes });
    assert.equal(got.id, "sbx-old", status);
    assert.equal(sandboxes.created.length, 0, status);
    assert.deepEqual(old.calls.filter(([k]) => k !== "exec").map(([k]) => k), call ? [call] : [], status);
    assert.deepEqual(other.calls, [], status);
  }
});

test("archil-sandbox: one gone for good (deleted, failed) is not taken: a new one is made", async () => {
  const dead = fakeSandbox("sbx-dead", "failed");
  dead.labels = { "agentrun.server": "srv-1", "agentrun.agent": "a1", "agentrun.disk": "dsk-1" };
  const sandboxes = fakeSandboxes([dead]);
  const got = await agentSandbox({ ...base, sandboxes });
  assert.equal(got.id, "sbx-2");
});

test("archil-sandbox: release pauses it, never deletes", async () => {
  const sandboxes = fakeSandboxes();
  const got = await agentSandbox({ ...base, sandboxes });
  await got.release();
  assert.equal(sandboxes.all[0].status, "paused");
});

test("archil-sandbox client: exec.run runs argv quoted as the tool user, in cwd, and answers base64 with timedOut", async () => {
  const sbx = fakeSandbox("s", "running");
  const client = sandboxClient(sbx);
  const r = await client.call("exec.run", { argv: ["echo", "it's", "a b"], cwd: "/workspace", env: { A: "1" }, timeoutMs: 1500 });
  assert.equal(r.ok, true);
  const [, command, options] = sbx.calls[0];
  assert.match(command, /setpriv --reuid=2510 --regid=2510 --init-groups env -i -- 'PATH=[^']+' 'HOME=\/home\/agentrun-tool' /);
  assert.ok(command.endsWith(` 'A=1' 'echo' 'it'\\''s' 'a b'`), command);
  assert.equal(options.cwd, "/workspace");
  assert.equal(options.timeoutSeconds, 2);
  assert.equal(r.value.exitCode, 0);
  assert.equal(unb64(r.value.stderr), "err");
  assert.equal(r.value.timedOut, false);
  const t = await client.call("exec.run", { argv: ["sleep-forever"], timeoutMs: 1000 });
  assert.equal(t.value.timedOut, true);
  assert.equal(t.value.exitCode, null);
  assert.equal(unb64(t.value.stdout), "part");
});

test("archil-sandbox client: process.start/read/write/signal over the sandbox's process API, read by byte offset", async () => {
  const sbx = fakeSandbox("s", "running");
  const client = sandboxClient(sbx);
  const started = await client.call("process.start", { argv: ["codex", "exec-server", "--listen", "stdio"], cwd: "/workspace", stdin: true });
  assert.equal(started.ok, true);
  const id = started.value.id;
  const proc = sbx.procs[0];
  assert.match(sbx.calls[0][1], /'codex' 'exec-server' '--listen' 'stdio'$/);

  // A read with nothing there waits for bytes.
  const pending = client.call("process.read", { id, stream: "stdout", offset: 0, waitMs: 5000 });
  proc.push("stdout", "hello\n");
  const first = await pending;
  assert.equal(unb64(first.value.data), "hello\n");
  assert.equal(first.value.nextOffset, 6);
  assert.equal(first.value.exited, false);

  proc.push("stderr", "warn");
  proc.push("stdout", "world\n");
  await new Promise((r) => setTimeout(r, 5));
  const second = await client.call("process.read", { id, stream: "stdout", offset: 6, waitMs: 0 });
  assert.equal(unb64(second.value.data), "world\n");
  const err = await client.call("process.read", { id, stream: "stderr", offset: 0, waitMs: 0 });
  assert.equal(unb64(err.value.data), "warn");

  // Nothing new and no wait: an empty answer at once.
  const empty = await client.call("process.read", { id, stream: "stdout", offset: 12, waitMs: 0 });
  assert.equal(empty.value.data, "");
  assert.equal(empty.value.nextOffset, 12);

  assert.equal((await client.call("process.write", { id, data: b64("{\"id\":1}\n") })).ok, true);
  assert.deepEqual(proc.input, ["{\"id\":1}\n"]);
  await client.call("process.write", { id, close: true });
  assert.equal(proc.stdinClosed, true);

  assert.equal((await client.call("process.signal", { id, signal: "KILL" })).ok, true);
  assert.equal(proc.killed, true);
  const last = await client.call("process.read", { id, stream: "stdout", offset: 12, waitMs: 1000 });
  assert.equal(last.value.exited, true);
});

test("archil-sandbox client: an unknown process is not_found; any other method is unsupported", async () => {
  const client = sandboxClient(fakeSandbox("s", "running"));
  const r = await client.call("process.read", { id: "nope", stream: "stdout", offset: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "not_found");
  const u = await client.call("files.read", { path: "/x" });
  assert.equal(u.ok, false);
  assert.equal(u.error.code, "unsupported");
});

test("archil-sandbox: a dead client's hold on the agent's disk is revoked before a create or a start, never before a resume", async () => {
  for (const [status, revokes] of [[undefined, 1], ["stopped", 1], ["paused", 0], ["running", 0]]) {
    const existing = [];
    if (status) {
      const s = fakeSandbox("sbx-old", status);
      s.labels = { "agentrun.server": "srv-1", "agentrun.agent": "a1", "agentrun.disk": "dsk-1" };
      existing.push(s);
    }
    const order = [];
    const sandboxes = fakeSandboxes(existing);
    const create = sandboxes.create.bind(sandboxes);
    sandboxes.create = async (r) => { order.push("create"); return create(r); };
    let revoked = 0;
    await agentSandbox({ ...base, sandboxes, revokeOrphans: async () => { revoked += 1; order.push("revoke"); return 1; } });
    assert.equal(revoked, revokes, String(status));
    if (!status) assert.deepEqual(order, ["revoke", "create"]);
  }
});

test("archil-sandbox: the agent's failed sandboxes are deleted, and a new one made", async () => {
  const dead = fakeSandbox("sbx-dead", "failed");
  dead.labels = { "agentrun.server": "srv-1", "agentrun.agent": "a1", "agentrun.disk": "dsk-1" };
  const sandboxes = fakeSandboxes([dead]);
  const got = await agentSandbox({ ...base, sandboxes });
  assert.deepEqual(dead.calls.map(([k]) => k), ["delete"]);
  assert.equal(got.id, "sbx-2");
});

test("archil-sandbox client: a suspend pauses the sandbox and its processes live on; a read never wakes it; the next call resumes it and picks each process up from the last byte received", async () => {
  const sbx = fakeSandbox("s", "running");
  const computer = sandboxComputer(sbx);
  const { client } = computer;
  const { value: { id } } = await client.call("process.start", { argv: ["codex", "exec-server", "--listen", "stdio"], stdin: true });
  const first = sbx.procs[0];
  first.push("stdout", "one\n");
  const a = await client.call("process.read", { id, stream: "stdout", offset: 0, waitMs: 1000 });
  assert.equal(unb64(a.value.data), "one\n");

  await computer.suspend();
  await computer.suspend();
  assert.deepEqual(sbx.calls.filter(([k]) => k === "pause").length, 1, "one pause, however often it is asked");
  const quiet = await client.call("process.read", { id, stream: "stdout", offset: 4, waitMs: 50 });
  assert.equal(quiet.value.exited, false, "a stream cut by the pause is not the process's exit");
  assert.equal(quiet.value.data, "");
  assert.deepEqual(sbx.calls.filter(([k]) => k === "resume"), [], "a read does not wake the sandbox");

  assert.equal((await client.call("process.write", { id, data: b64("two\n") })).ok, true);
  const kinds = sbx.calls.map(([k]) => k).filter((k) => k !== "run");
  assert.deepEqual(kinds, ["pause", "resume", "attach"], "resumed, then the process attached again, before the write");
  assert.deepEqual(sbx.calls.find(([k]) => k === "attach").slice(1), [id, 4], "from the byte after the last one received");
  const second = sbx.procs[1];
  assert.deepEqual(second.input, ["two\n"], "the write went to the new connection");
  assert.deepEqual(first.input, []);
  second.push("stdout", "three\n");
  const b = await client.call("process.read", { id, stream: "stdout", offset: 4, waitMs: 1000 });
  assert.equal(unb64(b.value.data), "three\n");
  assert.equal(b.value.nextOffset, 10);
});

test("archil-sandbox client: a process's connection lost while the sandbox runs is attached again at once, from the last byte received", async () => {
  const sbx = fakeSandbox("s", "running");
  const client = sandboxClient(sbx);
  const { value: { id } } = await client.call("process.start", { argv: ["x"], stdin: true });
  sbx.procs[0].push("stdout", "ab");
  await client.call("process.read", { id, stream: "stdout", offset: 0, waitMs: 1000 });
  sbx.procs[0].disconnect();
  for (let i = 0; i < 200 && sbx.procs.length < 2; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sbx.calls.filter(([k]) => k === "attach").map((c) => c.slice(1)), [[id, 2]]);
  assert.deepEqual(sbx.calls.filter(([k]) => k === "resume"), [], "a running sandbox is not resumed");
  sbx.procs[1].push("stdout", "c");
  const r = await client.call("process.read", { id, stream: "stdout", offset: 2, waitMs: 1000 });
  assert.equal(unb64(r.value.data), "c");
  assert.equal(r.value.exited, false);
});

test("archil-sandbox: release after a suspend does not pause twice; a process that exited stays exited across a suspend", async () => {
  const sandboxes = fakeSandboxes();
  const got = await agentSandbox({ ...base, sandboxes });
  const sbx = sandboxes.all[0];
  const { value: { id } } = await got.client.call("process.start", { argv: ["x"] });
  sbx.procs[0].end(0);
  await got.suspend();
  await got.release();
  assert.equal(sbx.calls.filter(([k]) => k === "pause").length, 1);
  const r = await got.client.call("process.read", { id, stream: "stdout", offset: 0, waitMs: 0 });
  assert.equal(r.value.exited, true);
  assert.deepEqual(sbx.calls.filter(([k]) => k === "attach"), [], "an exited process is not attached again");
});

test("archil-sandbox client: a suspend waits for a call to the sandbox under way (a drop's kill, then its release), so the kill is not cut off by the pause", async () => {
  const sbx = fakeSandbox("s", "running");
  const computer = sandboxComputer(sbx);
  const { value: { id } } = await computer.client.call("process.start", { argv: ["codex", "exec-server"], stdin: true });
  const proc = sbx.procs[0];
  let finish;
  const order = [];
  proc.kill = () => new Promise((resolve) => (finish = () => { order.push("killed"); proc.end(137); resolve(); }));
  const pause = sbx.pause;
  sbx.pause = async () => { order.push("pause"); return pause(); };
  const killing = computer.client.call("process.signal", { id, signal: "KILL" });
  const suspending = computer.suspend();
  for (let i = 0; i < 100 && !finish; i += 1) await new Promise((r) => setTimeout(r, 2));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, [], "no pause while the kill is under way");
  finish();
  await killing;
  await suspending;
  assert.deepEqual(order, ["killed", "pause"]);
});

test("archil-sandbox client: process.wait answers a process's end and exit code, waiting up to timeoutMs, never waking a paused sandbox; an ended process is let go once its end was answered and its output read", async () => {
  const sbx = fakeSandbox("s", "running");
  const { client, suspend } = sandboxComputer(sbx);
  const { value: { id } } = await client.call("process.start", { argv: ["sh", "-c", "work"], cwd: "/workspace" });
  const proc = sbx.procs[0];
  const t0 = Date.now();
  const running = await client.call("process.wait", { id, timeoutMs: 50 });
  assert.deepEqual(running.value, { running: true, exitCode: null, signal: null });
  assert.ok(Date.now() - t0 >= 40, "it waited for its timeout");

  // A wait is of what was received: on a paused sandbox it never resumes it.
  await suspend();
  const before = sbx.calls.filter(([call]) => call === "resume").length;
  assert.equal((await client.call("process.wait", { id, timeoutMs: 0 })).value.running, true);
  assert.equal(sbx.calls.filter(([call]) => call === "resume").length, before, "no resume for a wait");
  await client.call("process.start", { argv: ["true"] });
  assert.equal(sbx.calls.filter(([call]) => call === "resume").length, before + 1, "a start resumes it");

  // Its end, while a wait is under way: answered at once, with its code.
  const attached = sbx.procs.find((p) => p.id === id && !p.ended && p !== proc) ?? proc;
  const pending = client.call("process.wait", { id, timeoutMs: 5_000 });
  attached.push("stdout", "done\n");
  attached.end(3);
  const ended = await pending;
  assert.deepEqual(ended.value, { running: false, exitCode: 3, signal: null });
  // Not let go before its output is read.
  const out = await client.call("process.read", { id, stream: "stdout", offset: 0, waitMs: 1_000 });
  assert.equal(unb64(out.value.data), "done\n");
  assert.equal(out.value.exited, true);
  const err = await client.call("process.read", { id, stream: "stderr", offset: 0 });
  assert.equal(err.value.exited, true);
  assert.equal((await client.call("process.read", { id, stream: "stdout", offset: 5 })).error?.code, "not_found", "let go: waited, ended and read");
});

test("archil-sandbox client: a process that is never waited for keeps its output for a later read (a Codex exec-server's reads alone)", async () => {
  const sbx = fakeSandbox("s", "running");
  const client = sandboxClient(sbx);
  const { value: { id } } = await client.call("process.start", { argv: ["codex", "exec-server"], cwd: "/workspace" });
  sbx.procs[0].push("stdout", "bye\n");
  sbx.procs[0].end(0);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await client.call("process.read", { id, stream: "stdout", offset: 0 })).value.exited, true);
  assert.equal((await client.call("process.read", { id, stream: "stdout", offset: 4 })).ok, true, "still there: no wait answered its end");
});
