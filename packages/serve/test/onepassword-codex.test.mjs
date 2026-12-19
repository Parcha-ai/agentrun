// A Codex pane's keys from 1Password. Codex runs every command through `codex exec-server` in the sandbox, whose stdio
// the runner relays line by line (runner/codex-attach.ts bridgeConnection), and a person's own commands through the
// session's front (codex-front.ts `run`). Both get what a pane's tool bridge gives the other CLIs' commands
// (pane-bridge.ts): `agentrun-secret exec --keys … --` found in the command, its keys resolved through the claim's lease
// (pane-secrets.ts, over the fake at the SDK's boundary) into that one process's environment, a name not granted refused
// by name with nothing run, and every value cut from what the command prints before Codex, its model or a person sees it.
// The exec-server here is the pinned Codex's own, fetched as the runner fetches it (runnerCodex), run on this machine by
// a stand-in sandbox client; its frames are the ones app-server 0.172 sends it.
// A run launched with `github: "operator"` (runner/operator-github.ts) gets its operator's GitHub token the same two
// ways: in each command's own environment, never in what Codex sent, and cut from what every command prints; none
// without the opt-in or under a bash policy, none for a refused command, and none after the claim's release.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { SECRET_GRANTS_KEY } from "../dist/onepassword/grants.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { LATE, paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { SECRET_USAGE } from "../dist/onepassword/secret-command.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { parse as parseToml } from "smol-toml";

const { bridgeConnection, PANE_MODEL_KEY_ENV, runnerCodex, sessionConfig } = await import("../dist/runner/codex-attach.js");
const { PANE_MCP_TOKEN_ENV } = await import("../dist/runner/pane-mcp.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { secretRun } = await import("../dist/onepassword/codex-secrets.js");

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

/** Pane keys over the fake 1Password and a settings row of `grants`. `lease` is the claim's: `next()` starts the next
 *  claim's, as a new claim reads 1Password again. */
async function paneKeys(t, grants = GRANTS, { readMs = () => 0 } = {}) {
  const fx = onePasswordFixture(scratch(t));
  const rows = new Map([[SECRET_GRANTS_KEY, { grants }]]);
  const carried = [];
  const audit = [];
  const leaseOf = () => new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  let lease = leaseOf();
  // readMs(n): how long the nth read of the grants takes (n from 1), as a slow store would.
  let reads = 0;
  const get = async (key) => {
    const ms = readMs(++reads);
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    return rows.get(key);
  };
  const secrets = paneSecrets({ agentId: "triage", settings: { get }, lease: () => lease, carry: (values) => carried.push(...values), audit: (lines) => audit.push(...lines) });
  return { fx, secrets, carried, audit, next: () => void (lease = leaseOf()) };
}

/** A sandbox's computer client whose processes run here: process.start, write, read and signal as the protocol has them.
 *  `written`: every byte written to a process's stdin (the frames the relay sent exec-server). `env`: variables each
 *  process starts with besides PATH and HOME. */
function localClient(env = {}) {
  const procs = new Map();
  const written = [];
  let next = 0;
  return {
    async call(method, params) {
      if (method === "process.start") {
        const id = `x${++next}`;
        const child = spawn(params.argv[0], params.argv.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: tmpdir(), ...env } });
        const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
        const wake = () => p.waiters.splice(0).forEach((w) => w());
        child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wake()));
        child.on("exit", () => ((p.exited = true), wake()));
        procs.set(id, p);
        return { ok: true, value: { id } };
      }
      const p = procs.get(params?.id);
      if (method === "process.write") return written.push(Buffer.from(params.data, "base64").toString("utf8")), p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
      if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
      if (method === "process.read") {
        if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
        const data = p.out.subarray(params.offset);
        return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
      }
      return { ok: false, error: { code: "unknown_method", method } };
    },
    stop: () => { for (const p of procs.values()) p.child.kill("SIGKILL"); },
    written,
  };
}

/** A WebSocket's stand-in for the relay's Codex side: frames in by emit, out into `sent`. */
const fakeSocket = () => Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, sent: [], send(frame) { this.sent.push(frame); }, close() { this.readyState = 3; this.emit("close"); } });

/** Codex's process/start for a shell command, as app-server 0.172 sends it (its exec_command): the command under
 *  `/bin/bash -lc`, its folder a file URI, the environment Codex adds and its policy for the rest. */
const CODEX_DEFAULT_POLICY = { inherit: "all", ignoreDefaultExcludes: true, exclude: ["CODEX_VERSION"], set: {}, includeOnly: [] };
const startFrame = (id, processId, command, folder, shell = ["/bin/bash", "-lc"], envPolicy = CODEX_DEFAULT_POLICY) => ({
  id,
  method: "process/start",
  params: {
    processId,
    metadata: { threadId: THREAD, toolCallId: `call-${id}` },
    argv: [...shell, command],
    cwd: pathToFileURL(folder).href,
    env: { TERM: "dumb", CODEX_CI: "1", PAGER: "cat" },
    envPolicy,
    tty: false,
    pipeStdin: false,
    arg0: null,
    sandbox: null,
    enforceManagedNetwork: false,
    managedNetwork: null,
  },
});

/** Codex's environment connection, relayed to the pinned exec-server: `run(command)` starts one command as Codex does and
 *  answers what reached Codex of it (its output, as Codex's client joins it, and its exit). `boxEnv`: exec-server's own
 *  environment besides PATH and HOME. */
async function relayed(t, secrets, github, boxEnv) {
  const binary = await codexBinary();
  const folder = scratch(t);
  const client = localClient(boxEnv);
  const ws = fakeSocket();
  t.after(() => (ws.close(), client.stop()));
  bridgeConnection(ws, { get: async () => ({ client, codex: binary }), drop: async () => {} }, new Set(), { underClaim: (operation) => operation(), clock: activityClock(), ...(secrets ? { secrets } : {}), ...(github ? { github } : {}) });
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
  const run = async (command, shell, envPolicy) => {
    const processId = `proc-${++id}`;
    send(startFrame(id, processId, command, folder, shell, envPolicy));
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
  // What the relay sent exec-server: each frame of Codex's as it went on.
  const forwarded = () => client.written.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const readFile = async (path) => {
    send({ id: ++id, method: "fs/readFile", params: { path: pathToFileURL(path).href } });
    return until((m) => m.id === id && (m.result || m.error), "file answer");
  };
  return { run, read, readFile, folder, sent: () => ws.sent.join("\n"), forwarded };
}

test("a Codex pane's command gets its granted keys in its own process's environment through the exec-server relay; what it prints reaches Codex as *s; ls lists the names", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { fx, secrets, carried, audit } = await paneKeys(t);
  const codex = await relayed(t, secrets);
  const asked = await codex.run(`agentrun-secret exec --keys GH_TOKEN -- sh -c 'printf %s "$GH_TOKEN" | wc -c; printenv GH_TOKEN'`);
  assert.equal(asked.exitCode, 0, asked.output);
  assert.equal(asked.output.trim(), `${fx.values.github.length}\n${stars(fx.values.github)}`, "the process had the value; Codex was sent *s of its length");
  assert.deepEqual(carried, [fx.values.github], "carried into the run's redactor");
  assert.deepEqual(audit.map((line) => [line.name, line.outcome, line.to]), [["GH_TOKEN", "granted", "pane"]]);
  // A command that does not ask has none, and a pipe after the `--` sees them.
  const other = await codex.run("printenv GH_TOKEN; echo end");
  assert.equal(other.output.trim(), "end", "only the process that asked has the key");
  const piped = await codex.run("agentrun-secret exec --keys GH_TOKEN,LINEAR_API_KEY -- printenv LINEAR_API_KEY | wc -c");
  assert.equal(piped.output.trim(), String(fx.values.envLinear.length + 1));
  assert.equal((await codex.run("agentrun-secret ls")).output, "GH_TOKEN\nLINEAR_API_KEY\n");
  for (const value of Object.values(fx.values)) assert.equal(codex.sent().includes(value), false, "no value in anything sent to Codex");
});

test("a Codex pane's command naming a key not granted, or using agentrun-secret any other way, is refused in one line naming it, and nothing it asked runs", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { secrets, carried } = await paneKeys(t);
  const codex = await relayed(t, secrets);
  const refused = await codex.run("agentrun-secret exec --keys GH_TOKEN,OPS_KEY -- touch ran");
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.output, "agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n");
  assert.equal(existsSync(join(codex.folder, "ran")), false, "nothing ran");
  assert.deepEqual(carried, [], "no value read for a refused command");
  const misused = await codex.run("agentrun-secret get GH_TOKEN; touch ran");
  assert.equal(misused.output, `agentrun-secret: ${SECRET_USAGE}\n`);
  assert.equal(existsSync(join(codex.folder, "ran")), false);
});

test("a Codex pane whose agent is granted nothing: ls lists nothing, and each way of asking for a key is refused in one line, nothing it asked run", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { secrets } = await paneKeys(t, []);
  const codex = await relayed(t, secrets);
  for (const listing of ["agentrun-secret ls", "agentrun-secret ls # the names"]) assert.deepEqual(await codex.run(listing).then((r) => [r.exitCode, r.output]), [0, ""], listing);
  const notGranted = "agentrun-secret: DEMO_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n";
  assert.deepEqual(await codex.run("agentrun-secret exec --keys DEMO_KEY -- true").then((r) => [r.exitCode, r.output]), [2, notGranted]);
  assert.deepEqual(await codex.run(`echo "agentrun-secret exec --keys DEMO_KEY -- x" > f`).then((r) => [r.exitCode, r.output]), [2, notGranted], "found anywhere in the command, quoted too");
  assert.equal(existsSync(join(codex.folder, "f")), false);
  for (const misuse of ["agentrun-secret ls --keys X; touch ran", "agentrun-secret get X"]) assert.deepEqual(await codex.run(misuse).then((r) => [r.exitCode, r.output]), [2, `agentrun-secret: ${SECRET_USAGE}\n`], misuse);
  assert.equal(existsSync(join(codex.folder, "ran")), false);
});

test("in a sandbox whose shell is sh (a hosted box's is dash, which takes no function named agentrun-secret), a command that uses agentrun-secret runs under bash with what it asked for; every other command runs as Codex sent it", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { fx, secrets } = await paneKeys(t);
  const codex = await relayed(t, secrets);
  const sh = ["/bin/sh", "-c"];
  const asked = await codex.run(`agentrun-secret exec --keys GH_TOKEN -- sh -c 'printf %s "$GH_TOKEN" | wc -c'; echo "\${BASH_VERSION:-not bash}"`, sh);
  assert.equal(asked.exitCode, 0, asked.output);
  const [length, shell] = asked.output.trim().split("\n");
  assert.equal(length, String(fx.values.github.length), "the process had the value");
  assert.notEqual(shell, "not bash", "run under bash");
  assert.deepEqual(await codex.run("agentrun-secret ls", sh).then((r) => [r.exitCode, r.output]), [0, "GH_TOKEN\nLINEAR_API_KEY\n"]);
  const refused = await codex.run("agentrun-secret exec --keys OPS_KEY -- touch ran", sh);
  assert.deepEqual([refused.exitCode, refused.output], [2, "agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n"]);
  assert.equal(existsSync(join(codex.folder, "ran")), false);
  const other = await codex.run('echo "${BASH_VERSION:-not bash}"', sh);
  assert.equal(other.output.trim(), "not bash", "a command that does not use it runs under sh, as sent");
});

test("a value granted to a Codex pane's agent is cut from what any of its commands print, from the claim's start: a file an earlier command saved, split across output chunks, and in a read of the process's output", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { fx, secrets } = await paneKeys(t);
  await secrets.prime();
  const codex = await relayed(t, secrets);
  writeFileSync(join(codex.folder, "held.txt"), `token=${fx.values.github}\n`);
  const held = await codex.readFile(join(codex.folder, "held.txt"));
  assert.equal(held.error?.code, -32000);
  assert.equal(held.result, undefined);
  const plain = join(codex.folder, "plain.txt");
  writeFileSync(plain, "unchanged");
  assert.equal(Buffer.from((await codex.readFile(plain)).result.dataBase64, "base64").toString(), "unchanged");
  const shown = await codex.run("cat held.txt");
  assert.equal(shown.output, `token=${stars(fx.values.github)}\n`);
  const split = await codex.run("head -c 18 held.txt; sleep 0.4; tail -c +19 held.txt");
  assert.equal(split.output, `token=${stars(fx.values.github)}\n`, "a value split across two chunks");
  assert.equal(await codex.read(split.processId), `token=${stars(fx.values.github)}\n`, "the same chunks as a read answers them");
  assert.equal(codex.sent().includes(fx.values.github), false);
});

test("a Codex pane on a runner with no keys: a command that asks is refused, saying why; every other runs, and what it prints reaches Codex as it is", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const codex = await relayed(t, undefined);
  const refused = await codex.run("agentrun-secret exec --keys GH_TOKEN -- touch ran");
  assert.equal(refused.exitCode, 2);
  assert.match(refused.output, /^agentrun-secret: this pane has no keys: its runner holds no seal key to read 1Password with/);
  assert.equal(existsSync(join(codex.folder, "ran")), false);
  writeFileSync(join(codex.folder, "plain.txt"), "nothing to cut here\n");
  assert.equal((await codex.run("cat plain.txt")).output, "nothing to cut here\n");
});

// app-server holds the model proxy's key and the pane MCP server's token in its environment. Codex builds a command's
// environment from that one by the session config's shell_environment_policy, and exec-server applies the same policy
// to its own: here the pinned exec-server holds both names, as app-server does, and applies the policy the pane writes.
/** The pane's session config's shell_environment_policy as app-server sends it to exec-server
 *  (exec_env_policy_from_shell_policy): Codex's default for each key the file leaves out. */
const panePolicy = () => {
  const written = parseToml(sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://proxy.test", keyEnv: PANE_MODEL_KEY_ENV, mcp: { name: "agentrun", url: "http://loopback.test:4321/mcp", tokenEnv: PANE_MCP_TOKEN_ENV } })).shell_environment_policy ?? {};
  return { inherit: written.inherit ?? "all", ignoreDefaultExcludes: written.ignore_default_excludes ?? true, exclude: written.exclude ?? [], set: written.set ?? {}, includeOnly: written.include_only ?? [] };
};

test("a command the Codex pane's model runs gets neither the model proxy's key nor the pane MCP server's token: the session config's shell_environment_policy, applied by the pinned exec-server", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const held = { [PANE_MODEL_KEY_ENV]: `key-${randomUUID()}`, [PANE_MCP_TOKEN_ENV]: `token-${randomUUID()}` };
  const envPolicy = panePolicy();
  const codex = await relayed(t, undefined, undefined, held);
  const names = (output) => output.split("\n").filter(Boolean).map((line) => line.slice(0, line.indexOf("=")));
  // The control: under Codex's own default policy the same command sees both, so the check below can fail.
  const open = await codex.run("env", undefined, CODEX_DEFAULT_POLICY);
  assert.deepEqual(Object.keys(held).filter((name) => !names(open.output).includes(name)), [], "Codex's default policy passes both on");
  const ran = await codex.run("env", undefined, envPolicy);
  assert.equal(ran.exitCode, 0, ran.output);
  assert.deepEqual(Object.keys(held).filter((name) => names(ran.output).includes(name)), [], `a held name reached the command: ${names(ran.output).join(", ")}`);
  for (const value of Object.values(held)) assert.equal(ran.output.includes(value), false, "a held value reached the command");
  assert.ok(names(ran.output).includes("PATH") && names(ran.output).includes("HOME"), "the core variables reach it");
  assert.ok(names(ran.output).includes("TERM"), "the variables Codex adds are set over the policy");
});

test("a Codex pane's key, its token revoked: the next claim's command that asks is refused by name, and nothing runs", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { fx, secrets, next } = await paneKeys(t);
  const codex = await relayed(t, secrets);
  assert.equal((await codex.run("agentrun-secret exec --keys GH_TOKEN -- true")).exitCode, 0);
  fx.edit((fixture, token) => (fixture.tokens[token].revoked = true));
  next();
  const refused = await codex.run("agentrun-secret exec --keys GH_TOKEN -- touch ran");
  assert.equal(refused.exitCode, 2);
  assert.match(refused.output, /^agentrun-secret: 1Password refused GH_TOKEN \(.*revoked.*\): its owner checks the connection and each grant's reference in Settings → API Keys → 1Password\n$/);
  assert.equal(existsSync(join(codex.folder, "ran")), false);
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
  await relay.inbound(JSON.stringify({ id: 9, method: "process/read", params: { processId: "p1" } }));
  const read = JSON.parse(relay.outbound(JSON.stringify({ id: 9, result: { chunks: [head, tail], nextSeq: 2, exited: true, exitCode: 0, closed: false } })));
  const again = read.result.chunks.map((one) => text(one.chunk));
  assert.deepEqual(again.map((one) => one.length), [head, tail].map((one) => text(one.chunk).length), "each chunk keeps its length");
  for (const piece of again) assert.equal(piece.includes(value.slice(10)) || piece.includes(value.slice(0, 10)), false, `no piece of the value: ${piece}`);
});

test("a file read whose content holds a value only in its JSON-escaped form (a quote and a newline escaped) is refused; a read of other content passes", async () => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  const value = 'ghp_quote"and\nnewline0123456789';
  const relay = codexRelay({ shown: () => [value] });
  const file = JSON.stringify({ token: value });
  assert.equal(file.includes(value), false, "the file holds only the escaped form");
  const answer = async (id, content) => {
    await relay.inbound(JSON.stringify({ id, method: "fs/readFile", params: { path: "/tmp/settings.json" } }));
    return JSON.parse(relay.outbound(JSON.stringify({ id, result: { dataBase64: Buffer.from(content).toString("base64") } })));
  };
  const held = await answer(1, file);
  assert.equal(held.error?.code, -32000);
  assert.equal(held.result, undefined);
  const plain = await answer(2, JSON.stringify({ token: "other" }));
  assert.equal(Buffer.from(plain.result.dataBase64, "base64").toString(), '{"token":"other"}');
});

/** The relay's answer to an `fs/readFile` whose file is `bytes`, as the Codex side gets it. */
async function fileRead(relay, id, bytes) {
  await relay.inbound(JSON.stringify({ id, method: "fs/readFile", params: { path: "/tmp/file" } }));
  return JSON.parse(relay.outbound(JSON.stringify({ id, result: { dataBase64: Buffer.from(bytes).toString("base64") } })));
}

test("a file read holding a held value as written is refused, a value with a quote and a backslash in it too", async () => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  for (const value of ["ghp_written0123456789abcdefghij", 'ghp_wr"itten\\0123456789abcdefg']) {
    const held = await fileRead(codexRelay({ shown: () => [value] }), 1, `token=${value}\n`);
    assert.equal(held.error?.code, -32000, value);
    assert.equal(held.result, undefined);
  }
});

const FORMED = "ghp_forms0123456789abcdefghij";
for (const [i, file] of [
  `token=${FORMED.slice(0, 12)}\n${FORMED.slice(12)}\n`,
  `token=${FORMED.slice(0, 12)}\r\n    ${FORMED.slice(12)}\n`,
  `token=${FORMED.slice(0, 12)}\x1b[1m${FORMED.slice(12)}\x1b[0m\n`,
].entries()) {
  test(`a file read holding a held value in a form command output masks is refused (form ${i + 1})`, async () => {
    const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
    const { byteMask } = await import("../dist/onepassword/screen-mask.js");
    assert.equal(file.includes(FORMED), false, "the file never holds the value as written");
    assert.notEqual(byteMask(() => [FORMED])(Buffer.from(file)).toString(), file, "command output masks it");
    const held = await fileRead(codexRelay({ shown: () => [FORMED] }), 1, file);
    assert.equal(held.error?.code, -32000);
    assert.equal(held.result, undefined);
  });
}

test("a file read with no held value in it comes back byte for byte: text, binary bytes, an empty file and control bytes", async () => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  const value = "ghp_clean0123456789abcdefghij";
  const relay = codexRelay({ shown: () => [value] });
  const files = [
    Buffer.from("plain text, with a line\nand another\n"),
    Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)),
    Buffer.alloc(0),
    Buffer.from(`\x1b[31mred\x1b[0m\r\n\x00\x07\x08\t${value.slice(0, 7)}\n`),
  ];
  for (const [i, file] of files.entries()) {
    const back = await fileRead(relay, i + 1, file);
    assert.equal(back.error, undefined, `file ${i + 1}: not refused`);
    assert.deepEqual(Buffer.from(back.result.dataBase64, "base64"), file, `file ${i + 1}: byte for byte`);
  }
});

test("a command whose grant the pane's keys don't answer in time is refused at the relay's deadline, so the frames after it go on; the late answer is not used", { timeout: 10_000 }, async () => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  let granting = 0;
  const stuck = { shown: () => [], names: async () => ["GH_TOKEN"], grant: () => (granting++, new Promise(() => {})) };
  const relay = codexRelay(stuck, 50);
  const started = Date.now();
  const sent = JSON.parse(await relay.inbound(JSON.stringify(startFrame(1, "p1", "agentrun-secret exec --keys GH_TOKEN -- touch ran", "/tmp"))));
  assert.ok(Date.now() - started < 5_000, "answered at the deadline");
  assert.equal(granting, 1);
  assert.deepEqual(sent.params.argv.slice(0, 2), ["/bin/sh", "-c"]);
  assert.match(sent.params.argv[2], /agentrun-secret: this pane.*keys did not answer in 50 ms; run the command again/);
  assert.equal(JSON.stringify(sent.params.env ?? {}).includes("GH_TOKEN"), false, "no key in its environment");
  const next = JSON.stringify(startFrame(2, "p2", "echo next", "/tmp"));
  assert.equal(await relay.inbound(next), next, "the next frame goes on as it is");
});

test("a grant answered only after the relay's deadline is on the timeline as refused, as its command was; a grant in time shows as granted again", async (t) => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  const { secrets, audit, carried } = await paneKeys(t, GRANTS, { readMs: () => 300 });
  const asking = JSON.stringify(startFrame(1, "p1", "agentrun-secret exec --keys GH_TOKEN -- true", "/tmp"));
  const late = JSON.parse(await codexRelay(secrets, 50).inbound(asking));
  assert.deepEqual(late.params.argv.slice(0, 2), ["/bin/sh", "-c"], "refused at the deadline");
  for (const end = Date.now() + 5_000; !audit.length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(audit.map((line) => [line.name, line.outcome, line.reason]), [["GH_TOKEN", "refused", LATE]], "the late answer: refused, never granted");
  assert.deepEqual(secrets.shown(), [], "the late value was given to no command (only carried into the run's redactor)");
  assert.equal(carried.length, 1);
  const inTime = JSON.parse(await codexRelay(secrets, 5_000).inbound(asking));
  assert.equal(inTime.params.argv[0], "/bin/bash", "granted");
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]), [["GH_TOKEN", "refused"], ["GH_TOKEN", "granted"]]);
});

test("a command refused at the relay's deadline never has its key on the timeline as granted, though the grant answers at once and only the read after it is slow: the grant is the last thing a command waits on", async (t) => {
  const { codexRelay } = await import("../dist/onepassword/codex-secrets.js");
  // The first read of the grants answers at once and the second takes 300 ms: whichever of the names and the grant comes
  // second crosses the 50 ms deadline.
  const { secrets, audit } = await paneKeys(t, GRANTS, { readMs: (n) => (n === 2 ? 300 : 0) });
  const asking = JSON.stringify(startFrame(1, "p1", "agentrun-secret exec --keys GH_TOKEN -- true", "/tmp"));
  const sent = JSON.parse(await codexRelay(secrets, 50).inbound(asking));
  assert.deepEqual(sent.params.argv.slice(0, 2), ["/bin/sh", "-c"], "refused at the deadline");
  for (const end = Date.now() + 5_000; !audit.length && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(audit.map((line) => [line.name, line.outcome, line.reason]), [["GH_TOKEN", "refused", LATE]], "never granted");
  assert.deepEqual(secrets.shown(), []);
});

test("a person's own command in a Codex pane (the front's run: a !command, a view's command/exec) gets the same: keys asked for in its environment, a refusal by name with nothing run, and every value cut from what it prints", async (t) => {
  const { fx, secrets } = await paneKeys(t);
  await secrets.prime();
  const folder = scratch(t);
  writeFileSync(join(folder, "held.txt"), fx.values.github);
  const runs = [];
  // The front's run, here on this machine: argv in the folder, with the environment it adds.
  const local = (command) => new Promise((resolve) => {
    runs.push(command);
    execFile(command.argv[0], command.argv.slice(1), { cwd: folder, env: { PATH: process.env.PATH, HOME: folder, ...command.env } }, (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr, timedOut: false }));
  });
  const run = secretRun(local, secrets);
  const shell = (command) => run({ argv: ["bash", "-lc", command], cwd: folder, timeoutMs: 10_000 });
  const asked = await shell(`agentrun-secret exec --keys GH_TOKEN -- sh -c 'printf %s "$GH_TOKEN" | wc -c; printenv GH_TOKEN >&2'`);
  assert.deepEqual([asked.exitCode, asked.stdout.trim(), asked.stderr.trim()], [0, String(fx.values.github.length), stars(fx.values.github)]);
  const before = runs.length;
  const refused = await shell("agentrun-secret exec --keys OPS_KEY -- touch ran");
  assert.deepEqual(refused, { exitCode: 2, stdout: "agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n", stderr: "", timedOut: false });
  assert.equal(runs.length, before, "nothing was run");
  // A view's command/exec that unsets variables comes as the front builds it, `env -u NAME … bash -lc …`: granted the same.
  const unset = await run({ argv: ["env", "-u", "PAGER", "-u", "LESS", "bash", "-lc", `agentrun-secret exec --keys GH_TOKEN -- sh -c 'printf %s "$GH_TOKEN" | wc -c'`], cwd: folder, timeoutMs: 10_000 });
  assert.deepEqual([unset.exitCode, unset.stdout.trim()], [0, String(fx.values.github.length)]);
  // Any other wrapper is refused, nothing run.
  const wrapped = await run({ argv: ["env", "X=1", "bash", "-lc", "agentrun-secret ls"], cwd: folder, timeoutMs: 10_000 });
  assert.deepEqual([wrapped.exitCode, wrapped.stdout], [2, "agentrun-secret: it runs in a shell command (sh -c or bash -c), not as env's argument\n"]);
  const viewed = await run({ argv: ["cat", "held.txt"], cwd: folder, timeoutMs: 10_000 });
  assert.equal(viewed.stdout, stars(fx.values.github), "a view's command's output, cut");
  // The value went in the environment of the one command that asked, and in no command's text.
  assert.deepEqual(runs.map((one) => one.env?.GH_TOKEN === fx.values.github), [true, true, false]);
  assert.equal(JSON.stringify(runs.map((one) => one.argv)).includes(fx.values.github), false, "no value in a command's text");
});

// The run's operator GitHub token (runner/operator-github.ts), as pane-bridge.ts hands it to pi's and Claude Code's
// commands: here to each command Codex starts through exec-server and each a person runs through the front.
const { operatorGithubTokens, paneGetsOperatorToken } = await import("../dist/runner/operator-github.js");
const { codexRelay, GRANT_MS } = await import("../dist/onepassword/codex-secrets.js");
const TOKEN = "not-a-secret-operator-token-0001";
const MINUTE = 60_000;
/** A claim's operator tokens over an ask that always gives TOKEN; `revoked` lists each token the release revoked. */
const operatorTokens = () => {
  const revoked = [];
  let asked = 0;
  const tokens = operatorGithubTokens({ ask: async () => (asked++, { token: TOKEN, expiresAt: Date.now() + 60 * MINUTE }), hold: () => {}, revoke: async (token) => void revoked.push(token) });
  return { tokens, revoked, asked: () => asked, github: { commandEnv: tokens.commandEnv, shown: () => tokens.shown() } };
};
/** What a command sees of GitHub's variables, the token compared by its digest (so no command's text holds it), then
 *  printed. */
const SEES = `printf 'token=%s prompt=%s/%s count=%s\\n' "\${GH_TOKEN:+set}" "$GH_PROMPT_DISABLED" "$GIT_TERMINAL_PROMPT" "\${GIT_CONFIG_COUNT:-none}"; test "$(printf %s "$GH_TOKEN" | sha256sum | cut -c1-64)" = ${createHash("sha256").update(TOKEN).digest("hex")} && echo same; printenv GH_TOKEN`;
/** git's credential helper for github.com answers with the command's own $GH_TOKEN. */
const HELPER = `test "$(printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')" = "$GH_TOKEN" && echo helper`;
const outputFrame = (processId, seq, text) => JSON.stringify({ method: "process/output", params: { processId, seq, stream: "stdout", chunk: Buffer.from(text).toString("base64") } });
const chunkOf = (frame) => Buffer.from(JSON.parse(frame).params.chunk, "base64").toString("utf8");

test("a Codex pane of a run with its operator's GitHub token: each command Codex starts gets the token's variables in its own process's environment alone, git's helper answers with it, and what it prints reaches Codex cut", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { github } = operatorTokens();
  const codex = await relayed(t, undefined, github);
  const sees = await codex.run(SEES);
  assert.equal(sees.exitCode, 0, sees.output);
  assert.equal(sees.output, `token=set prompt=1/0 count=2\nsame\n${stars(TOKEN)}\n`, "the process had the token; Codex was sent *s of its length");
  assert.equal(await codex.read(sees.processId), sees.output, "a read of the process answers the same cut chunks");
  const helper = await codex.run(HELPER);
  assert.deepEqual([helper.exitCode, helper.output], [0, "helper\n"]);
  assert.equal(codex.sent().includes(TOKEN), false, "nothing sent to Codex holds the token");
  const starts = codex.forwarded().filter((m) => m.method === "process/start");
  assert.equal(starts.length, 2);
  for (const start of starts) {
    assert.equal(start.params.env.GH_TOKEN, TOKEN);
    assert.deepEqual([start.params.env.TERM, start.params.env.PAGER], ["dumb", "cat"], "Codex's own variables kept");
    assert.equal(JSON.stringify({ ...start, params: { ...start.params, env: undefined } }).includes(TOKEN), false, "the token in the environment alone: no argv, folder or other field holds it");
  }
});

// The pane's policy starts a command from the core variables alone and excludes *TOKEN*. What the relay hands a command
// (a granted key, the operator's GH_TOKEN) is in the frame's env, which exec-server sets over the policy, so it still
// reaches the command, a name the policy excludes included.
test("under the Codex pane's shell_environment_policy, a granted key (an op-env grant and one named *TOKEN*) and the operator's GH_TOKEN still reach the command through the pinned exec-server", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const envPolicy = panePolicy();
  assert.equal(envPolicy.inherit, "core", "the pane's own policy, not Codex's default");
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  // Whether the command's $name is `value`, compared by its digest so no command's text holds it.
  const same = (name, value) => `test "$(printf %s "$${name}" | sha256sum | cut -c1-64)" = ${digest(value)} && echo ${name}=same || echo ${name}=missing`;
  const { fx, secrets } = await paneKeys(t);
  const { github } = operatorTokens();
  const codex = await relayed(t, secrets, github);
  const asked = await codex.run(`agentrun-secret exec --keys LINEAR_API_KEY -- sh -c '${same("LINEAR_API_KEY", fx.values.envLinear)}; ${same("GH_TOKEN", TOKEN)}'`, undefined, envPolicy);
  assert.deepEqual([asked.exitCode, asked.output], [0, "LINEAR_API_KEY=same\nGH_TOKEN=same\n"], "the granted key and the operator's token, under the pane's policy");
  const plain = await codex.run(`${same("GH_TOKEN", TOKEN)}; echo "key=\${LINEAR_API_KEY:-none}"`, undefined, envPolicy);
  assert.deepEqual([plain.exitCode, plain.output], [0, "GH_TOKEN=same\nkey=none\n"], "a command that asks for no key still gets the operator's token");
  // A granted key whose name the policy excludes (*TOKEN*), on a pane with no operator token.
  const keysOnly = await relayed(t, secrets);
  const named = await keysOnly.run(`agentrun-secret exec --keys GH_TOKEN -- sh -c '${same("GH_TOKEN", fx.values.github)}'`, undefined, envPolicy);
  assert.deepEqual([named.exitCode, named.output], [0, "GH_TOKEN=same\n"], "a granted GH_TOKEN, under the pane's policy");
});

test("a Codex pane with keys and the operator's token: a command that asks for a key gets both, Codex's own git config entries kept before the helper; a refused command gets neither", async (t) => {
  const { fx, secrets } = await paneKeys(t);
  const { github } = operatorTokens();
  const relay = codexRelay(secrets, GRANT_MS, github);
  const frame = startFrame(1, "p1", "agentrun-secret exec --keys LINEAR_API_KEY -- git push", "/tmp");
  frame.params.env = { ...frame.params.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat" };
  const asked = JSON.parse(await relay.inbound(JSON.stringify(frame)));
  assert.equal(asked.params.argv[0], "/bin/bash", "granted");
  const env = asked.params.env;
  assert.deepEqual([env.LINEAR_API_KEY, env.GH_TOKEN, env.GH_PROMPT_DISABLED, env.GIT_TERMINAL_PROMPT], [fx.values.envLinear, TOKEN, "1", "0"]);
  assert.deepEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1, env.GIT_CONFIG_KEY_2], ["3", "core.pager", "cat", "credential.https://github.com.helper", "", "credential.https://github.com.helper"]);
  assert.equal(JSON.stringify(asked.params.argv).includes(TOKEN), false);
  const refused = JSON.parse(await relay.inbound(JSON.stringify(startFrame(2, "p2", "agentrun-secret exec --keys OPS_KEY -- git push", "/tmp"))));
  assert.deepEqual(refused.params.argv.slice(0, 2), ["/bin/sh", "-c"]);
  assert.equal(JSON.stringify(refused).includes(TOKEN), false, "a refused command runs only its refusal, with no token");
  // Both the keys and the token are cut from what any command prints.
  await secrets.prime();
  const shown = chunkOf(relay.outbound(outputFrame("p1", 0, `${TOKEN} ${fx.values.envLinear}\n`)));
  assert.equal(shown, `${stars(TOKEN)} ${stars(fx.values.envLinear)}\n`);
});

test("no operator token for a Codex pane without the opt-in or under a bash policy: its frames go on as Codex sent them, and nothing is asked", async () => {
  assert.equal(paneGetsOperatorToken("operator", undefined), true);
  assert.equal(paneGetsOperatorToken("operator", { bash: {} }), true);
  assert.equal(paneGetsOperatorToken(undefined, undefined), false, "no opt-in");
  assert.equal(paneGetsOperatorToken("operator", { bash: { policy: "read-only" } }), false, "a read-only policy");
  assert.equal(paneGetsOperatorToken("operator", { bash: { policy: "stricter-than-known" } }), false, "a policy this server does not know");
  // The pane is then started with no `github`: Codex's frames and the front's commands go on as they came.
  const { asked } = operatorTokens();
  const relay = codexRelay(undefined);
  const start = JSON.stringify(startFrame(1, "p1", "git push", "/tmp"));
  assert.equal(await relay.inbound(start), start);
  const output = outputFrame("p1", 0, "plain\n");
  assert.equal(relay.outbound(output), output);
  const runs = [];
  const ran = await secretRun(async (command) => (runs.push(command), { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }), undefined)({ argv: ["bash", "-lc", "git push"], cwd: "/tmp", timeoutMs: 1000 });
  assert.equal(ran.stdout, "ok");
  assert.equal(runs[0].env, undefined, "no environment added");
  assert.equal(asked(), 0);
});

test("a Codex pane's operator token is revoked at the claim's release: a command started after it gets none, and what commands print is still cut of it", async () => {
  const { tokens, revoked, github } = operatorTokens();
  const relay = codexRelay(undefined, GRANT_MS, github);
  const first = JSON.parse(await relay.inbound(JSON.stringify(startFrame(1, "p1", "git push", "/tmp"))));
  assert.equal(first.params.env.GH_TOKEN, TOKEN);
  await tokens.release();
  assert.deepEqual(revoked, [TOKEN], "revoked at GitHub");
  const after = JSON.parse(await relay.inbound(JSON.stringify(startFrame(2, "p2", "git push", "/tmp"))));
  assert.equal(after.params.env.GH_TOKEN, undefined);
  assert.equal(after.params.env.GIT_CONFIG_COUNT, undefined, "no helper either");
  assert.equal(chunkOf(relay.outbound(outputFrame("p1", 0, `late ${TOKEN}\n`))), `late ${stars(TOKEN)}\n`);
});

test("a person's own command in a Codex pane (the front's run: a !command, a view's command/exec) gets the operator's token in its environment and has it cut from both streams; a refused one is not run", async (t) => {
  const { github } = operatorTokens();
  const folder = scratch(t);
  const runs = [];
  const local = (command) => new Promise((resolve) => {
    runs.push(command);
    execFile(command.argv[0], command.argv.slice(1), { cwd: folder, env: { PATH: process.env.PATH, HOME: folder, ...command.env } }, (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr, timedOut: false }));
  });
  const run = secretRun(local, undefined, github);
  const sees = await run({ argv: ["bash", "-lc", `${SEES}; printenv GH_TOKEN >&2`], cwd: folder, timeoutMs: 10_000 });
  assert.deepEqual([sees.exitCode, sees.stdout, sees.stderr], [0, `token=set prompt=1/0 count=2\nsame\n${stars(TOKEN)}\n`, `${stars(TOKEN)}\n`]);
  const helper = await run({ argv: ["bash", "-lc", HELPER], cwd: folder, timeoutMs: 10_000 });
  assert.equal(helper.stdout, "helper\n");
  // A view's command/exec with its own environment: the token's variables after it.
  const viewed = await run({ argv: ["env", "-u", "PAGER", "bash", "-lc", 'echo "$MINE $GIT_CONFIG_COUNT"'], cwd: folder, timeoutMs: 10_000, env: { MINE: "kept" } });
  assert.equal(viewed.stdout, "kept 2\n");
  const before = runs.length;
  const refused = await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys OPS_KEY -- git push"], cwd: folder, timeoutMs: 10_000 });
  assert.equal(refused.exitCode, 2);
  assert.equal(runs.length, before, "nothing was run");
  assert.deepEqual(runs.map((one) => one.env?.GH_TOKEN === TOKEN), [true, true, true]);
  assert.equal(JSON.stringify(runs.map((one) => one.argv)).includes(TOKEN), false, "no token in a command's text");
});
