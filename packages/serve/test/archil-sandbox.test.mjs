// The agent's Archil sandbox (workspace/archil-sandbox.ts): found by its labels and resumed, started or made with the
// agent's folder mounted; let go by a pause; its process API answering the calls a Codex pane makes of a computer.
import test from "node:test";
import assert from "node:assert/strict";
import { agentSandbox, sandboxClient } from "../dist/workspace/archil-sandbox.js";

const b64 = (s) => Buffer.from(s).toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString();

/** A process of the fake: output pushed by the test, input recorded. */
function fakeProcess(id) {
  const chunks = [];
  let wake;
  let ended = false;
  let exit;
  const proc = {
    id,
    input: [],
    stdinClosed: false,
    killed: false,
    push(stream, text) { chunks.push({ stream, data: new TextEncoder().encode(text) }); wake?.(); },
    end(code) { ended = true; exit = code; wake?.(); },
    output: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (chunks.length) { yield chunks.shift(); continue; }
          if (ended) return;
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
    async pause() { sbx.calls.push(["pause"]); sbx.status = "paused"; return sbx; },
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
