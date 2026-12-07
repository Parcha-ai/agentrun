// What a Codex pane's commands print, cut of the values granted to its agent. Codex runs every command through `codex
// exec-server` in the sandbox, whose stdio the runner relays line by line (runner/codex-attach.ts bridgeConnection), and a
// person's own commands through the session's front (codex-front.ts `run`). Each value the pane's keys hold (pane-secrets.ts
// shown: what prime read at the claim's start, over the fake 1Password at the SDK's boundary) is put as `*`s of its
// length in each chunk of output before Codex, its model or a person sees it (onepassword/codex-secrets.ts).
// The exec-server here is the pinned Codex's own, fetched as the runner fetches it (runnerCodex), run on this machine by
// a stand-in sandbox client; its frames are the ones app-server 0.172 sends it.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { SECRET_GRANTS_KEY } from "../dist/onepassword/grants.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";

const { bridgeConnection, runnerCodex } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");

/** A folder of the test's own, removed when it ends. Not support.mjs's scratch: support.mjs points npm at no registry,
 *  and the pinned Codex is fetched from npm as the runner fetches it. */
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "onepassword-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const LINUX = process.platform === "linux" || "the pinned Codex's exec-server is fetched for linux";
let pinned;
const codexBinary = () => (pinned ??= runnerCodex(process.env.AGENTRUN_CODEX_CACHE ?? join(tmpdir(), "agentrun-test-codex")));

const GRANTS = [
  { agent: "triage", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" },
  { agent: "*", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" },
  { agent: "someone-else", name: "OPS_KEY", reference: "op://Ops/Deploy Host/credential" },
];
const stars = (text) => "*".repeat(text.length);
/** The thread a command is for: exec-server takes a UUID. */
const THREAD = randomUUID();

/** Pane keys over the fake 1Password and a settings row of grants. */
async function paneKeys(t) {
  const fx = onePasswordFixture(scratch(t));
  const rows = new Map([[SECRET_GRANTS_KEY, { grants: GRANTS }]]);
  const carried = [];
  const audit = [];
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  const secrets = paneSecrets({ agentId: "triage", settings: { get: async (key) => rows.get(key) }, lease: () => lease, carry: (values) => carried.push(...values), audit: (lines) => audit.push(...lines) });
  return { fx, secrets, carried, audit };
}

/** A sandbox's computer client whose processes run here: process.start, write, read and signal as the protocol has them. */
function localClient() {
  const procs = new Map();
  let next = 0;
  return {
    async call(method, params) {
      if (method === "process.start") {
        const id = `x${++next}`;
        const child = spawn(params.argv[0], params.argv.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: tmpdir() } });
        const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
        const wake = () => p.waiters.splice(0).forEach((w) => w());
        child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wake()));
        child.on("exit", () => ((p.exited = true), wake()));
        procs.set(id, p);
        return { ok: true, value: { id } };
      }
      const p = procs.get(params?.id);
      if (method === "process.write") return p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
      if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
      if (method === "process.read") {
        if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
        const data = p.out.subarray(params.offset);
        return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
      }
      return { ok: false, error: { code: "unknown_method", method } };
    },
    stop: () => { for (const p of procs.values()) p.child.kill("SIGKILL"); },
  };
}

/** A WebSocket's stand-in for the relay's Codex side: frames in by emit, out into `sent`. */
const fakeSocket = () => Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, sent: [], send(frame) { this.sent.push(frame); }, close() { this.readyState = 3; this.emit("close"); } });

/** Codex's process/start for a shell command, as app-server 0.172 sends it (its exec_command): the command under
 *  `/bin/bash -lc`, its folder a file URI, the environment Codex adds and its policy for the rest. */
const startFrame = (id, processId, command, folder) => ({
  id,
  method: "process/start",
  params: {
    processId,
    metadata: { threadId: THREAD, toolCallId: `call-${id}` },
    argv: ["/bin/bash", "-lc", command],
    cwd: pathToFileURL(folder).href,
    env: { TERM: "dumb", CODEX_CI: "1", PAGER: "cat" },
    envPolicy: { inherit: "all", ignoreDefaultExcludes: true, exclude: ["CODEX_VERSION"], set: {}, includeOnly: [] },
    tty: false,
    pipeStdin: false,
    arg0: null,
    sandbox: null,
    enforceManagedNetwork: false,
    managedNetwork: null,
  },
});

/** Codex's environment connection, relayed to the pinned exec-server: `run(command)` starts one command as Codex does and
 *  answers what reached Codex of it (its output, as Codex's client joins it, and its exit). */
async function relayed(t, secrets) {
  const binary = await codexBinary();
  const folder = scratch(t);
  const client = localClient();
  const ws = fakeSocket();
  t.after(() => (ws.close(), client.stop()));
  bridgeConnection(ws, { get: async () => ({ client, codex: binary }), drop: async () => {} }, new Set(), { clock: activityClock(), ...(secrets ? { secrets } : {}) });
  let id = 0;
  const send = (frame) => ws.emit("message", Buffer.from(JSON.stringify(frame)));
  const frames = () => ws.sent.map((frame) => JSON.parse(frame));
  const until = async (found, what) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const got = frames().find(found);
      if (got) return got;
    }
    assert.fail(`timed out waiting for ${what}: ${ws.sent.join("\n").slice(-600)}`);
  };
  send({ id: ++id, method: "initialize", params: { clientName: "codex-test" } });
  await until((m) => m.id === id && m.result, "initialize");
  send({ method: "initialized" });
  const run = async (command) => {
    const processId = `proc-${++id}`;
    send(startFrame(id, processId, command, folder));
    await until((m) => m.method === "process/closed" && m.params.processId === processId, `${command}'s end`);
    const mine = frames().filter((m) => m.params?.processId === processId);
    const output = Buffer.concat(mine.filter((m) => m.method === "process/output").sort((a, b) => a.params.seq - b.params.seq).map((m) => Buffer.from(m.params.chunk, "base64"))).toString("utf8");
    return { processId, output, exitCode: mine.find((m) => m.method === "process/exited")?.params.exitCode };
  };
  const read = async (processId) => {
    send({ id: ++id, method: "process/read", params: { processId } });
    const answer = await until((m) => m.id === id && m.result, "a read");
    return Buffer.concat(answer.result.chunks.map((chunk) => Buffer.from(chunk.chunk, "base64"))).toString("utf8");
  };
  return { run, read, folder, sent: () => ws.sent.join("\n") };
}

test("a value granted to a Codex pane's agent is cut from what any of its commands print, from the claim's start: a file an earlier command saved, split across output chunks, and in a read of the process's output", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { fx, secrets } = await paneKeys(t);
  await secrets.prime();
  const codex = await relayed(t, secrets);
  writeFileSync(join(codex.folder, "held.txt"), `token=${fx.values.github}\n`);
  const shown = await codex.run("cat held.txt");
  assert.equal(shown.output, `token=${stars(fx.values.github)}\n`);
  const split = await codex.run("head -c 18 held.txt; sleep 0.4; tail -c +19 held.txt");
  assert.equal(split.output, `token=${stars(fx.values.github)}\n`, "a value split across two chunks");
  assert.equal(await codex.read(split.processId), `token=${stars(fx.values.github)}\n`, "the same chunks as a read answers them");
  assert.equal(codex.sent().includes(fx.values.github), false);
});

test("a Codex pane with no keys: what its commands print reaches Codex as it is", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const codex = await relayed(t, undefined);
  writeFileSync(join(codex.folder, "plain.txt"), "nothing to cut here\n");
  assert.equal((await codex.run("cat plain.txt")).output, "nothing to cut here\n");
});

test("a chunk Codex reads again after its cut form is no longer kept comes back as *s: a value split across it and the chunk before is never shown", async () => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  const value = "ghp_split0123456789abcdefghij";
  const relay = codexRelay({ shown: () => [value] });
  const chunk = (seq, text) => ({ seq, stream: "stdout", chunk: Buffer.from(text).toString("base64") });
  const output = (one) => JSON.stringify({ method: "process/output", params: { processId: "p1", ...one } });
  const text = (b64) => Buffer.from(b64, "base64").toString();
  const head = chunk(0, `token ${value.slice(0, 10)}`);
  const tail = chunk(1, `${value.slice(10)} done\n`);
  const sent = [head, tail].map((one) => text(JSON.parse(relay.outbound(output(one))).params.chunk)).join("");
  assert.equal(sent, `token ${stars(value)} done\n`, "in order, the split value is *s");
  // Enough chunks after them that their cut forms are no longer kept.
  for (let seq = 2; seq < 4200; seq++) relay.outbound(output(chunk(seq, "x")));
  relay.inbound(JSON.stringify({ id: 9, method: "process/read", params: { processId: "p1" } }));
  const read = JSON.parse(relay.outbound(JSON.stringify({ id: 9, result: { chunks: [head, tail], nextSeq: 2, exited: true, exitCode: 0, closed: false } })));
  const again = read.result.chunks.map((one) => text(one.chunk));
  assert.deepEqual(again.map((one) => one.length), [head, tail].map((one) => text(one.chunk).length), "each chunk keeps its length");
  for (const piece of again) assert.equal(piece.includes(value.slice(10)) || piece.includes(value.slice(0, 10)), false, `no piece of the value: ${piece}`);
});

test("a person's own command in a Codex pane (the front's run: a !command, a view's command/exec): every value granted to the agent cut from both of its streams", async (t) => {
  const { secretRun } = await import("../dist/onepassword/codex-secrets.js");
  const { fx, secrets } = await paneKeys(t);
  await secrets.prime();
  const folder = scratch(t);
  writeFileSync(join(folder, "held.txt"), fx.values.github);
  // The front's run, here on this machine: argv in the folder.
  const local = (command) => new Promise((resolve) => {
    execFile(command.argv[0], command.argv.slice(1), { cwd: folder, env: { PATH: process.env.PATH, HOME: folder, ...command.env } }, (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr, timedOut: false }));
  });
  const run = secretRun(local, secrets);
  const shell = await run({ argv: ["bash", "-lc", "cat held.txt; echo; cat held.txt >&2"], cwd: folder, timeoutMs: 10_000 });
  assert.deepEqual([shell.exitCode, shell.stdout, shell.stderr], [0, `${stars(fx.values.github)}\n`, stars(fx.values.github)]);
  const viewed = await run({ argv: ["cat", "held.txt"], cwd: folder, timeoutMs: 10_000 });
  assert.equal(viewed.stdout, stars(fx.values.github), "a view's command's output, cut");
  const none = secretRun(local, undefined);
  assert.equal((await none({ argv: ["cat", "held.txt"], cwd: folder, timeoutMs: 10_000 })).stdout, fx.values.github, "a pane with no keys: as it is");
});
