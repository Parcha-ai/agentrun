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
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { SECRET_GRANTS_KEY } from "../dist/onepassword/grants.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { auditData } from "../dist/onepassword/audit.js";
import { SECRET_AUDIT, timelineOf } from "../dist/timeline/index.js";
import { LATE, paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { SECRET_USAGE } from "../dist/onepassword/secret-command.js";
import { encodedOutput, onePasswordFixture, savedPaneConnection } from "./fixtures/onepassword.mjs";

const { bridgeConnection, runnerCodex } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { codexRelay, GRANT_MS, secretRun } = await import("../dist/onepassword/codex-secrets.js");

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
async function paneKeys(t, grants = GRANTS, { readMs = () => 0, tokenInBox, distinctEncodings } = {}) {
  const fx = onePasswordFixture(scratch(t), { distinctEncodings });
  const rows = new Map([[SECRET_GRANTS_KEY, { grants }]]);
  const carried = [];
  const audit = [];
  const env = { OP_SERVICE_ACCOUNT_TOKEN: fx.token };
  const leaseOf = () => new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, env, maker: fakeMaker(fx.path) });
  let lease = leaseOf();
  // readMs(n): how long the nth read of the grants takes (n from 1), as a slow store would.
  let reads = 0;
  const get = async (key) => {
    const ms = readMs(++reads);
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
    return rows.get(key);
  };
  const secrets = paneSecrets({ agentId: "triage", settings: { get }, lease: () => lease, carry: (values) => carried.push(...values), audit: (lines) => audit.push(...lines), tokenInBox });
  return { fx, secrets, carried, audit, env, next: () => void (lease = leaseOf()) };
}

/** A sandbox's computer client whose processes run here: process.start, write, read and signal as the protocol has them.
 *  `written`: every byte written to a process's stdin (the frames the relay sent exec-server). */
function localClient() {
  const procs = new Map();
  const written = [];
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
const startFrame = (id, processId, command, folder, shell = ["/bin/bash", "-lc"]) => ({
  id,
  method: "process/start",
  params: {
    processId,
    metadata: { threadId: THREAD, toolCallId: `call-${id}` },
    argv: [...shell, command],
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
async function relayed(t, secrets, github) {
  const binary = await codexBinary();
  const folder = scratch(t);
  const client = localClient();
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
  const run = async (command, shell) => {
    const processId = `proc-${++id}`;
    send(startFrame(id, processId, command, folder, shell));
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
  return { run, read, folder, sent: () => ws.sent.join("\n"), forwarded };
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

test("a Codex process/start gets the pane token only in env, including non-shell argv, with split notifications and reads masked", async (t) => {
  const end = new AbortController();
  const { secrets, fx, carried } = await paneKeys(t, [], { tokenInBox: end.signal });
  const relay = codexRelay(secrets);
  const start = startFrame(1, "p1", "whoami", "/tmp", []);
  const frame = JSON.stringify(start);
  assert.equal(await codexRelay((await paneKeys(t)).secrets).inbound(frame), frame);
  assert.equal(await relay.inbound('{"id":0,"method":"initialize"}'), '{"id":0,"method":"initialize"}');
  const sent = JSON.parse(await relay.inbound(frame));
  assert.deepEqual(sent, { ...start, params: { ...start.params, env: { ...start.params.env, OP_SERVICE_ACCOUNT_TOKEN: fx.token } } });
  assert.deepEqual(carried, [fx.token]);
  const chunks = [fx.token.slice(0, 12), fx.token.slice(12)].map((part, seq) => ({ stream: "stderr", seq, chunk: Buffer.from(part).toString("base64") }));
  const decode = (one) => Buffer.from(one.chunk, "base64").toString();
  const push = (one) => JSON.parse(relay.outbound(JSON.stringify({ method: "process/output", params: { processId: "p1", ...one } }))).params;
  assert.equal(chunks.map(push).map(decode).join(""), stars(fx.token));
  end.abort();
  assert.ok(!JSON.stringify(JSON.parse(await relay.inbound(frame)).params.env).includes(fx.token));
  await relay.inbound(JSON.stringify({ id: 2, method: "process/read", params: { processId: "p1" } }));
  const read = JSON.parse(relay.outbound(JSON.stringify({ id: 2, result: { chunks } })));
  assert.equal(read.result.chunks.map(decode).join(""), stars(fx.token), "late output stays masked");
});

/** Run the front's command with only its granted environment. Keep the two streams as the front receives them. */
function localFront(secrets) {
  const run = secretRun(({ argv, env }) => new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { env }, (error, stdout, stderr) =>
      error ? reject(error) : resolve({ stdout, stderr, exitCode: 0, timedOut: false }));
  }), secrets);
  return (command) => run({ argv: ["/bin/bash", "-c", command] });
}

test("a Codex front command cannot expose the token when the front joins stdout and stderr", async (t) => {
  const { secrets, fx } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  const split = 'printf %s "${OP_SERVICE_ACCOUNT_TOKEN:0:7}"; printf %s "${OP_SERVICE_ACCOUNT_TOKEN:7}" >&2';
  const { stdout, stderr } = await localFront(secrets)(split);
  assert.equal(stdout.length, 7);
  assert.equal(stderr, stars(fx.token.slice(7)));
  assert.ok(!(stdout + stderr).includes(fx.token));
});

for (const streams of ["stdout and stderr", "stdout interrupted by stderr"]) {
  test(`Codex relay masks a token split across ${streams} in notifications and readbacks`, async (t) => {
    const { secrets, fx } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
    const relay = codexRelay(secrets);
    await relay.inbound(JSON.stringify(startFrame(1, "job", "true", "/tmp")));
    const interrupted = streams.includes("interrupted");
    const parts = interrupted
      ? [["stdout", fx.token.slice(0, 12)], ["stderr", "note"], ["stdout", fx.token.slice(12)]]
      : [["stdout", fx.token.slice(0, 7)], ["stderr", fx.token.slice(7)]];
    const chunks = parts.map(([stream, text], seq) => ({ stream, seq, chunk: Buffer.from(text).toString("base64") }));
    const decode = (one) => Buffer.from(one.chunk, "base64").toString();
    const pushed = chunks.map((one) => JSON.parse(relay.outbound(JSON.stringify({ method: "process/output", params: { processId: "job", ...one } }))).params);
    const expected = interrupted ? [stars(fx.token.slice(0, 12)), "note", stars(fx.token.slice(12))] : [fx.token.slice(0, 7), stars(fx.token.slice(7))];
    assert.deepEqual(pushed.map(decode), expected);
    await relay.inbound(JSON.stringify({ id: 2, method: "process/read", params: { processId: "job" } }));
    const read = JSON.parse(relay.outbound(JSON.stringify({ id: 2, result: { chunks } })));
    assert.deepEqual(read.result.chunks.map(decode), expected);
  });
}

test("a Codex viewer sees encoded tokens and named grants masked on both streams", async (t) => {
  const { secrets, fx } = await paneKeys(t, GRANTS, { tokenInBox: new AbortController().signal, distinctEncodings: true });
  const { command, masked } = encodedOutput(fx);
  const run = localFront(secrets);
  assert.equal((await run(command)).stdout, masked);
  assert.equal((await run(command + " >&2")).stderr, masked);
});

test("the Codex relay masks encoded tokens and named grants before the CLI keeps its thread", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { secrets, fx } = await paneKeys(t, GRANTS, { tokenInBox: new AbortController().signal, distinctEncodings: true });
  const codex = await relayed(t, secrets);
  const { command, masked } = encodedOutput(fx);
  const result = await codex.run(command);
  const thread = join(scratch(t), "rollout.txt");
  writeFileSync(thread, result.output);
  assert.equal(result.exitCode, 0);
  assert.equal(readFileSync(thread, "utf8"), masked);
  assert.equal(await codex.read(result.processId), masked);
});

test("a Codex command failure cannot reflect the connection into a view or a refusal's argv", async (t) => {
  const { secrets, fx } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  await secrets.prime();
  const relay = codexRelay(secrets);
  const error = { code: -32603, message: `bad env ${fx.token}`, data: { detail: fx.token } };
  const answer = JSON.parse(relay.outbound(JSON.stringify({ id: 7, error })));
  assert.deepEqual(answer.error, { ...error, message: `bad env ${stars(fx.token)}`, data: { detail: stars(fx.token) } });
  const run = secretRun(async ({ env }) => { throw new Error(`failed ${env.OP_SERVICE_ACCOUNT_TOKEN}`); }, secrets);
  await assert.rejects(run({ argv: ["sh", "-c", "true"] }), { message: `failed ${stars(fx.token)}` });
  const broken = codexRelay({ ...secrets, grant: async () => { throw new Error(error.message); } });
  const refused = JSON.parse(await broken.inbound(JSON.stringify(startFrame(1, "p1", "true", "/tmp", []))));
  assert.match(refused.params.argv.join(" "), /could not be read/);
  assert.ok(!JSON.stringify(refused).includes(fx.token));
});

// Finish the lookup in time, then advance the clock before the caller can deliver it or a timer gets a turn.
function expireBeforeDelivery(t, secrets) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const grant = secrets.grant;
  t.mock.method(secrets, "grant", async (...args) => {
    const got = await grant(...args);
    assert.ok("env" in got);
    assert.equal(args[1].aborted, false);
    now += 1_001;
    return got;
  }, { times: 1 });
}

test("the Codex relay refuses a token one millisecond past delivery time before its timer fires", async (t) => {
  const { secrets, fx, audit } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  expireBeforeDelivery(t, secrets);
  const relay = codexRelay(secrets, 1_000);
  const frame = JSON.stringify(startFrame(1, "p1", "pwd", "/tmp", []));
  const late = JSON.parse(await relay.inbound(frame));
  assert.deepEqual(late.params.argv.slice(0, 2), ["/bin/sh", "-c"]);
  assert.match(late.params.argv[2], /keys did not answer in 1 s; run the command again/);
  assert.ok(!JSON.stringify(late).includes(fx.token));
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["refused", LATE]]);
  const next = JSON.parse(await relay.inbound(JSON.stringify(startFrame(2, "p2", "pwd", "/tmp", []))));
  assert.equal(next.params.env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
  assert.deepEqual(audit.map((line) => line.outcome), ["refused", "granted"]);
});

test("the Codex front audits only the dispatched grant when a previous lookup expired before delivery", async (t) => {
  const { secrets, fx, audit } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  expireBeforeDelivery(t, secrets);
  let starts = 0;
  const run = secretRun(async ({ env }) => {
    starts++;
    assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
    assert.ok(!audit.some((line) => line.outcome === "granted"), "no grant before dispatch");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }, secrets);
  const command = { argv: ["pwd"], cwd: "/tmp", timeoutMs: 1_000 };
  assert.equal((await run(command)).timedOut, true);
  assert.equal(starts, 0);
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["refused", LATE]]);
  assert.equal((await run(command)).exitCode, 0);
  assert.equal(starts, 1);
  assert.deepEqual(audit.map((line) => line.outcome), ["refused", "granted"]);
});

test("a late named grant gets the relay timeout refusal even when the lookup notices expiry first", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { secrets, audit } = await paneKeys(t, GRANTS, { readMs: (n) => {
    if (n === 2) now = 1_001;
    return 0;
  } });
  const frame = JSON.stringify(startFrame(1, "p1", "agentrun-secret exec --keys GH_TOKEN -- true", "/tmp"));
  const sent = JSON.parse(await codexRelay(secrets, 1_000).inbound(frame));
  assert.match(sent.params.argv[2], /keys did not answer in 1 s; run the command again/);
  assert.equal(sent.params.env.GH_TOKEN, undefined);
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["refused", LATE]]);
});

test("the Codex front records a grant on handoff even if the reply is lost, never on a failed box acquisition", async (t) => {
  const { CommandOutcomeUnknown } = await import("../dist/runner/codex-front.js");
  const { secrets, audit } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  const command = { argv: ["pwd"], cwd: "/tmp", timeoutMs: 1_000 };
  const failed = secretRun(async () => { throw new Error("box unavailable"); }, secrets);
  await assert.rejects(failed(command), /box unavailable/);
  assert.deepEqual(audit, []);
  const lost = secretRun(async (_command, dispatched) => {
    dispatched();
    assert.deepEqual(audit.map((line) => line.outcome), ["granted"]);
    throw new CommandOutcomeUnknown();
  }, secrets);
  await assert.rejects(lost(command), CommandOutcomeUnknown);
});

// Hold the first sandbox write until the next frame has its grant, then inspect what reaches each side.
async function queuedGrant(t, secrets, beforeWrite, readKey, checkClaim, command, settings) {
  const writing = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const grant = secrets.grant;
  t.mock.method(secrets, "grant", async (...args) => {
    const answer = await grant(...args);
    ready.resolve();
    return answer;
  });
  const writes = [];
  const client = {
    async call(method, params) {
      if (method === "process.start") return { ok: true, value: { id: "p1" } };
      if (method === "process.read") return sent.promise.then(() => ({ ok: true, value: { data: "", exited: true } }));
      if (method === "process.write") {
        const frame = JSON.parse(Buffer.from(params.data, "base64").toString());
        if (frame.method === "initialize") {
          writing.resolve();
          await release.promise;
        } else {
          writes.push(frame);
          sent.resolve();
        }
      }
      return { ok: true, value: {} };
    },
  };
  const ws = fakeSocket();
  ws.send = (frame) => {
    const reply = JSON.parse(frame);
    ws.sent.push(reply);
    if (reply.method === "process/closed") ws.emit("message", JSON.stringify({ id: 3, method: "process/read", params: { processId: "p1" } }));
    if (reply.id === 3) ws.emit("message", JSON.stringify({ id: 4, method: "process/read", params: { processId: "p1", afterSeq: 1 } }));
    if (reply.id === 4) sent.resolve();
  };
  ws.once("close", () => sent.resolve());
  t.after(() => { ws.close(); release.resolve(); sent.resolve(); });
  bridgeConnection(ws, { get: async () => ({ client, codex: "/codex" }) }, new Set(), { underClaim: (operation) => operation(readKey, checkClaim, settings), clock: activityClock(), secrets });
  ws.emit("message", JSON.stringify({ id: 1, method: "initialize" }));
  await writing.promise;
  ws.emit("message", JSON.stringify(startFrame(2, "p1", command ?? "pwd", "/tmp", command ? undefined : [])));
  await ready.promise;
  await new Promise(setImmediate);
  await beforeWrite();
  release.resolve();
  await sent.promise;
  await new Promise(setImmediate);
  return { writes, replies: ws.sent, closed: ws.readyState !== ws.OPEN };
}

test("the Codex relay expires a queued grant behind an earlier sandbox write", { timeout: 10_000 }, async (t) => {
  const { secrets, fx, audit } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { writes: [frame] } = await queuedGrant(t, secrets, () => { now = GRANT_MS + 1; });
  assert.match(frame.params.argv.at(-1), /keys did not answer in 30 s/);
  assert.ok(!JSON.stringify(frame).includes(fx.token));
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["refused", LATE]]);
});

test("the Codex relay reports a recheck timeout even when the timer fires before the clock reaches the deadline", { timeout: 10_000 }, async (t) => {
  const { secrets, audit } = await savedPaneConnection();
  const timer = new AbortController();
  t.mock.method(performance, "now", () => 0);
  t.mock.method(AbortSignal, "timeout", () => timer.signal);
  const { writes, replies } = await queuedGrant(t, secrets, () => {}, () => {
    queueMicrotask(() => timer.abort(new DOMException("Timed out", "TimeoutError")));
    return new Promise(() => {});
  });
  assert.deepEqual(writes, []);
  const refusal = Buffer.from(replies[1].params.chunk, "base64").toString();
  assert.match(refusal, /keys did not answer in 30 s/);
  assert.doesNotMatch(refusal, /connection changed|Reconnect/);
  assert.equal(replies[2].params.retryable, true);
  assert.equal(replies[4].result.retryable, true);
  assert.equal(replies[4].result.chunks[0].chunk, replies[1].params.chunk);
  assert.deepEqual(audit.map((line) => line.reason), [LATE]);
});

async function savedLease(t) {
  const { putSealedKey } = await import("../dist/server-keys.js");
  const fx = onePasswordFixture(scratch(t));
  const sealKey = randomBytes(32);
  let row;
  const store = { sealedKeys: { get: async () => row, put: async (_name, value) => { row = value; } } };
  const save = (token) => putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", token);
  await save(fx.token);
  const makeLease = () => new VaultLease({ env: {}, store, sealKey, maker: fakeMaker(fx.path) });
  return { fx, store, lease: makeLease(), makeLease, save, disconnect() { row = undefined; } };
}

for (const change of ["disconnect", "rotation", "same token saved again", "lease replacement", "read failure", "claim expiry", "lease drop at handoff", "no change"]) {
  test(`the Codex relay checks the queued connection before the sandbox write on ${change}`, { timeout: 10_000 }, async (t) => {
    let { fx, store, lease, makeLease, save, disconnect } = await savedLease(t);
    const audit = [];
    const secrets = paneSecrets({
      agentId: "triage", tokenInBox: new AbortController().signal, settings: { get: async () => undefined },
      lease: () => lease, carry() {}, audit: (lines) => audit.push(...lines),
    });
    let expired = false;
    const { writes, replies, closed } = await queuedGrant(t, secrets, async () => {
      if (change === "disconnect") disconnect();
      if (change === "rotation") await save(onePasswordFixture(scratch(t)).token);
      if (change === "same token saved again") await save(fx.token);
      if (change === "lease replacement") {
        lease = makeLease();
        await lease.paneToken();
      }
    }, async (name) => {
      if (change === "read failure") throw new Error("unavailable");
      if (change === "claim expiry") expired = true;
      return store.sealedKeys.get(name);
    }, async () => {
      if (expired) throw new Error("claim expired during the key read");
      if (change === "lease drop at handoff") lease.drop();
    });
    if (change === "claim expiry") {
      assert.ok(expired);
      assert.equal(writes.length, 0);
      assert.ok(closed);
      assert.deepEqual(replies, []);
      assert.deepEqual(audit, []);
      return;
    }
    if (change === "no change") {
      assert.equal(writes.length, 1);
      assert.equal(writes[0].params.env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
      assert.deepEqual(audit.map((line) => line.outcome), ["granted"]);
      return;
    }
    assert.equal(writes.length, 0, "no sandbox write for a stale command");
    assert.equal(replies[0].id, 2);
    assert.equal(replies[0].result.processId, "p1");
    const refusal = Buffer.from(replies[1].params.chunk, "base64").toString();
    assert.match(refusal, /1Password connection changed or is unavailable\. Reconnect in Settings → API Keys → 1Password/);
    assert.doesNotMatch(refusal, /did not answer|30 s|timed? out|retry|run the command again/i);
    assert.equal(replies[2].params.retryable, false);
    assert.equal(replies[2].params.exitCode, 2);
    assert.equal(replies[3].method, "process/closed");
    assert.equal(replies[4].result.exitCode, 2);
    assert.equal(replies[4].result.retryable, false);
    assert.equal(replies[4].result.chunks[0].chunk, replies[1].params.chunk);
    assert.deepEqual(replies[5].result.chunks, []);
    assert.ok(!JSON.stringify(replies).includes(fx.token));
    assert.deepEqual(audit.map((line) => line.outcome), ["refused"]);
  });
}

test("a default Codex pane can request a named key that happens to use the connection variable's name", async (t) => {
  const { secrets, fx } = await paneKeys(t, [{ ...GRANTS[0], name: "OP_SERVICE_ACCOUNT_TOKEN" }]);
  const command = "agentrun-secret exec --keys OP_SERVICE_ACCOUNT_TOKEN -- true";
  const sent = JSON.parse(await codexRelay(secrets).inbound(JSON.stringify(startFrame(1, "p1", command, "/tmp"))));
  assert.equal(sent.params.env.OP_SERVICE_ACCOUNT_TOKEN, fx.values.github);
  assert.ok(!JSON.stringify(sent).includes(fx.token));
});

for (const change of ["disconnect", "rotation", "no change"]) {
  test(`the Codex front checks the connection at handoff after ${change} during GitHub preparation`, async () => {
    const { secrets, token, audit, change: update } = await savedPaneConnection();
    const starts = [];
    const run = secretRun(async ({ env }, dispatched) => {
      starts.push(env.OP_SERVICE_ACCOUNT_TOKEN);
      dispatched();
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }, secrets, {
      shown: () => [],
      async commandEnv(env) {
        assert.ok(secrets.shown().includes(token));
        await update(change);
        return env;
      },
    });
    const result = await run({ argv: ["pwd"], cwd: "/tmp", timeoutMs: 10_000 });
    const current = change === "no change";
    assert.equal(result.exitCode, current ? 0 : 2);
    assert.deepEqual(starts, current ? [token] : []);
    assert.deepEqual(audit.map((line) => line.outcome), [current ? "granted" : "refused"]);
    if (!current) assert.match(result.stdout, /1Password connection/);
  });
}

for (const route of ["front", "relay"]) for (const change of ["withdrawal", "replacement", "withdrawal and disconnect"]) {
  test(`the Codex ${route} refuses a named grant after ${change} during the final connection check`, { timeout: 10_000 }, async (t) => {
    const { fx, store, lease } = await savedLease(t);
    const disconnect = change === "withdrawal and disconnect";
    const grants = GRANTS.slice(0, 1), audit = [];
    const settings = { get: async () => ({ grants }) };
    const secrets = paneSecrets({
      agentId: "triage", lease: () => lease, settings: { get: async () => ({ grants: GRANTS }) },
      tokenInBox: disconnect ? new AbortController().signal : undefined,
      carry() {}, audit: (lines) => audit.push(...lines),
    });
    const command = "agentrun-secret exec --keys GH_TOKEN -- true";
    const readKey = async (name) => {
      const sealed = await store.sealedKeys.get(name);
      assert.ok(secrets.shown().includes(fx.values.github));
      if (change !== "replacement") grants.length = 0;
      else grants[0] = { ...grants[0], reference: GRANTS[1].reference };
      return disconnect ? undefined : sealed;
    };
    if (route === "front") {
      const run = secretRun(async (_cmd, _sent, guard) => {
        (await guard(readKey, undefined, settings))();
        assert.fail("the command reached the sandbox");
      }, secrets);
      const result = await run({ argv: ["bash", "-c", command], timeoutMs: 5_000 });
      assert.equal(result.exitCode, 2);
      assert.equal(result.timedOut, false);
      assert.match(result.stdout, /GH_TOKEN is not granted/);
    } else {
      const { writes, replies } = await queuedGrant(t, secrets, () => {}, readKey, undefined, command, settings);
      assert.equal(writes.length, 0);
      assert.match(Buffer.from(replies[1].params.chunk, "base64").toString(), /GH_TOKEN is not granted/);
      assert.equal(replies[2].params.retryable, false);
      assert.equal(replies[4].result.exitCode, 2);
    }
    assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), disconnect
      ? [["GH_TOKEN", "refused"], ["OP_SERVICE_ACCOUNT_TOKEN", "refused"]] : [["GH_TOKEN", "refused"]]);
    assert.equal(audit[0].reason, "its grant was taken back");
    if (disconnect) assert.match(audit[1].reason, /1Password connection/);
  });
}

for (const change of ["withdrawal", "disconnect"]) {
  test(`an older Codex command awaiting names records a ${change} observed after a newer grant`, async (t) => {
    const grants = GRANTS.slice(0, 1);
    const { secrets, audit, env } = await paneKeys(t, grants, { readMs: (n) => n === 1 ? 100 : 0 });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const run = localFront(secrets);
    const command = "agentrun-secret exec --keys GH_TOKEN -- true";
    const older = run(command);
    assert.equal((await run(command)).exitCode, 0);
    if (change === "disconnect") delete env.OP_SERVICE_ACCOUNT_TOKEN;
    else grants.length = 0;
    t.mock.timers.tick(100);
    const refused = await older;
    assert.equal(refused.exitCode, 2);
    assert.match(refused.stdout, change === "disconnect" ? /no 1Password connected/ : /GH_TOKEN is not granted/);
    assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [["GH_TOKEN", "granted"], ["GH_TOKEN", "refused"]]);
    assert.equal(audit[0].reason, undefined);
    assert.match(audit[1].reason, change === "disconnect" ? /no 1Password connected/ : /^its grant was taken back$/);
  });
}

for (const retry of ["rotation", "recheck"]) {
  test(`Codex grant order kept across the ${retry} retry`, async (t) => {
    const first = onePasswordFixture(scratch(t)), next = onePasswordFixture(scratch(t));
    const env = { OP_SERVICE_ACCOUNT_TOKEN: first.token };
    const maker = async (token) => {
      const client = await fakeMaker(token === first.token ? first.path : next.path)(token);
      return { ...client, secrets: { async resolveAll(refs) {
        const answer = await client.secrets.resolveAll(refs);
        if (token === first.token) {
          env.OP_SERVICE_ACCOUNT_TOKEN = next.token;
          // Another command notices rotation during the read, or this one discovers it at the token recheck.
          if (retry === "rotation") await lease.paneToken();
        }
        return answer;
      } } };
    };
    const lease = new VaultLease({ env, store: { sealedKeys: { get: async () => undefined } }, maker });
    const audit = [];
    const secrets = paneSecrets({
      agentId: "triage", tokenInBox: new AbortController().signal, settings: { get: async () => ({ grants: GRANTS }) },
      lease: () => lease, carry() {}, audit: (lines) => audit.push(...lines),
    });
    // Both commands have begun their name lookups before the older command has to retry.
    const older = secrets.beginGrant(), newer = secrets.beginGrant();
    const grant = (order) => secrets.grant(["GH_TOKEN"], undefined, undefined, order);
    const pending = await grant(older);
    assert.equal(pending.env.GH_TOKEN, next.values.github);
    const delivered = await grant(newer);
    assert.equal(delivered.env.GH_TOKEN, next.values.github);
    delivered.audit(delivered.env);
    pending.audit(undefined, LATE);
    assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [
      ["GH_TOKEN", "granted"], ["OP_SERVICE_ACCOUNT_TOKEN", "granted"],
    ]);
  });
}

test("an older Codex grant dispatched after a newer grant and a newer timeout refusal is on the timeline as granted", async (t) => {
  const { secrets, audit } = await paneKeys(t);
  const older = secrets.beginGrant(), newer = secrets.beginGrant(), newest = secrets.beginGrant();
  const grant = (order) => secrets.grant(["GH_TOKEN"], undefined, undefined, order);
  const [first, second, third] = [await grant(older), await grant(newer), await grant(newest)];
  second.audit(second.env);
  third.audit(undefined);
  first.audit(first.env);
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["granted", undefined], ["refused", LATE], ["granted", undefined]]);
});

test("a Codex command refused at handoff for one withdrawn key has every key it asked for on the timeline as not given", async (t) => {
  const grants = GRANTS.slice(0, 2);
  const { secrets, audit } = await paneKeys(t, grants);
  const names = ["GH_TOKEN", "LINEAR_API_KEY"];
  const given = await secrets.grant(names);
  given.audit(given.env);
  const pending = await secrets.grant(names);
  grants.shift();
  const status = (await pending.recheck())();
  assert.match(status.refused, /GH_TOKEN is not granted/);
  status.audit();
  assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]), [
    ["GH_TOKEN", "granted", undefined], ["LINEAR_API_KEY", "granted", undefined],
    ["GH_TOKEN", "refused", "its grant was taken back"], ["LINEAR_API_KEY", "refused", "another key requested by the command was refused"],
  ]);
});

for (const wait of ["recheck", "name lookup"]) {
  test(`the Codex front keeps a newer grant and records its withdrawal after an interrupted ${wait} finishes`, { timeout: 10_000 }, async (t) => {
    const { fx, store, lease } = await savedLease(t);
    const grants = GRANTS.slice(0, 2), audit = [];
    const reading = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
    const block = () => { reading.resolve(); return release.promise; };
    let blockNames = false;
    const secrets = paneSecrets({
      agentId: "triage", lease: () => lease, carry() {},
      settings: { async get() {
        if (blockNames) {
          blockNames = false;
          await block();
        }
        return { grants };
      } },
      audit(lines) {
        audit.push(...lines);
        // Only the interrupted command asked for the second key. Its refusal must still appear.
        if (lines.some((line) => line.name === "LINEAR_API_KEY")) finished.resolve();
      },
    });
    const interrupt = new AbortController();
    const starts = [];
    const run = secretRun(async ({ signal, env }, dispatched, guard) => {
      const check = await guard(async (name) => {
        if (signal) await block();
        return store.sealedKeys.get(name);
      });
      check();
      dispatched();
      starts.push(env.GH_TOKEN);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }, secrets);
    const command = (keys) => ({ argv: ["bash", "-lc", `agentrun-secret exec --keys ${keys} -- true`], cwd: "/tmp", timeoutMs: 10_000 });
    if (wait === "name lookup") {
      // The later delivery repeats this grant, so it must take precedence even without a new audit line.
      assert.equal((await run(command("GH_TOKEN"))).exitCode, 0);
      starts.length = 0;
      blockNames = true;
    }
    const first = run({ ...command("GH_TOKEN,LINEAR_API_KEY"), signal: interrupt.signal });
    await reading.promise;
    interrupt.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal((await run(command("GH_TOKEN"))).exitCode, 0);
    release.resolve();
    await finished.promise;
    grants.length = 0;
    assert.equal((await run(command("GH_TOKEN"))).exitCode, 2);
    assert.deepEqual(starts, [fx.values.github]);
    assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]), [
      ["GH_TOKEN", "granted", undefined],
      ["LINEAR_API_KEY", "refused", wait === "recheck" ? "1Password answered after the command was interrupted" : LATE],
      ["GH_TOKEN", "refused", "its grant was taken back"],
    ]);
  });
}

test("the Codex front refuses a prepared named grant when operator lookup times out", { timeout: 10_000 }, async (t) => {
  const { secrets, audit } = await paneKeys(t);
  const command = { argv: ["bash", "-lc", "agentrun-secret exec --keys GH_TOKEN -- true"], cwd: "/tmp", timeoutMs: 1_000 };
  const started = [];
  const run = async ({ env }) => {
    started.push(env);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  await secretRun(run, secrets)(command);
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = secretRun(run, secrets, {
    shown: () => [],
    async commandEnv(env) {
      waiting.resolve();
      await release.promise;
      return env;
    },
  })(command);
  await waiting.promise;
  t.mock.timers.tick(command.timeoutMs);
  assert.equal((await result).timedOut, true);
  release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 1, "only the earlier grant was delivered");
  assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]), [
    ["GH_TOKEN", "granted", undefined],
    ["GH_TOKEN", "refused", LATE],
  ]);
});

test("the Codex front gives the sandbox only the time left after looking up named keys", async (t) => {
  const { secrets } = await paneKeys(t, GRANTS, { readMs: () => 50 });
  const run = secretRun(async ({ timeoutMs }) => {
    assert.ok(timeoutMs > 0 && timeoutMs <= 9_950, "the lookup spent part of the command's 10 seconds");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }, secrets);
  const result = await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys GH_TOKEN -- true"], cwd: "/tmp", timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0);
});

test("a Codex front lookup past its deadline is audited as refused even before the timer fires", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const audit = [];
  const secrets = paneSecrets({
    agentId: "triage", tokenInBox: new AbortController().signal, settings: {},
    lease: () => ({ paneToken: async () => {
      now += 1_100;
      return { value: randomUUID() };
    } }),
    carry() {}, audit: (lines) => audit.push(...lines),
  });
  const run = secretRun(async () => assert.fail("never dispatched"), secrets);
  const result = await run({ argv: ["pwd"], cwd: "/tmp", timeoutMs: 1_000 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(audit.map((line) => [line.outcome, line.reason]), [["refused", LATE]]);
});

for (const stop of ["interrupt", "pane end"]) {
  test(`a Codex front ${stop} stops waiting even if a grant later rejects`, { timeout: 5_000 }, async (t) => {
    const end = new AbortController(), interrupt = new AbortController();
    const held = Promise.withResolvers();
    const grant = t.mock.fn(() => {
      // The signal can fire inside the lookup, before the caller gets its pending promise.
      if (stop === "interrupt") interrupt.abort();
      return held.promise;
    });
    const run = secretRun(async () => assert.fail("never dispatched"), {
      tokenInBox: end.signal, grant, shown: () => [],
    });
    const command = { argv: ["pwd"], cwd: "/tmp", timeoutMs: 10_000, ...(stop === "interrupt" ? { signal: interrupt.signal } : {}) };
    const pending = run(command);
    if (stop === "interrupt") {
      await assert.rejects(pending, { name: "AbortError" });
      await assert.rejects(run(command), { name: "AbortError" });
    } else {
      end.abort();
      assert.equal((await pending).exitCode, 2);
      assert.equal((await run(command)).exitCode, 2);
    }
    assert.equal(grant.mock.calls[0].arguments[1].aborted, true);
    held.reject(new Error("late lookup failure"));
    await new Promise(setImmediate);
    assert.equal(grant.mock.callCount(), 1, "an already stopped command never asks");
  });
}

test("a Codex front command keeps its env, receives the token alongside named keys and returns both streams masked", async (t) => {
  const end = new AbortController();
  const { secrets, fx } = await paneKeys(t, GRANTS, { tokenInBox: end.signal });
  const runs = [];
  const run = secretRun(async (command) => {
    runs.push(command);
    const value = command.env.OP_SERVICE_ACCOUNT_TOKEN ?? "missing";
    return { exitCode: 0, stdout: value, stderr: value, timedOut: false };
  }, secrets);
  const plain = { argv: ["bash", "-lc", "true"], env: { TERM: "dumb" }, cwd: "/tmp" };
  assert.deepEqual(await run(plain), { exitCode: 0, stdout: stars(fx.token), stderr: stars(fx.token), timedOut: false });
  assert.deepEqual(runs[0], { ...plain, env: { TERM: "dumb", OP_SERVICE_ACCOUNT_TOKEN: fx.token } });
  await run({ ...plain, argv: ["bash", "-lc", "agentrun-secret exec --keys GH_TOKEN -- true"] });
  assert.equal(runs[1].env.GH_TOKEN, fx.values.github);
  assert.equal(runs[1].env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
  assert.ok(!runs[1].argv.join(" ").includes(fx.token));
  end.abort();
  assert.equal((await run(plain)).exitCode, 2);
  assert.equal(runs.length, 2);
});

test("the pinned Codex exec-server runs an ordinary shell command with the opted-in token and masks its output", { skip: LINUX !== true && LINUX, timeout: 300_000 }, async (t) => {
  const { secrets, fx } = await paneKeys(t, [], { tokenInBox: new AbortController().signal });
  const codex = await relayed(t, secrets);
  const command = await codex.run("printenv OP_SERVICE_ACCOUNT_TOKEN");
  assert.deepEqual([command.exitCode, command.output.trim()], [0, stars(fx.token)]);
  assert.equal((await codex.read(command.processId)).trim(), stars(fx.token));
  assert.ok(!codex.sent().includes(fx.token));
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
const { GITHUB_CREDENTIAL_HELPER, operatorGithubTokens, paneGetsOperatorToken } = await import("../dist/runner/operator-github.js");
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

for (const path of ["relay", "front"]) {
  for (const count of [0, 1, 3]) {
    const title = count ? `appends the operator helper after ${count} named Git configuration ${count === 1 ? "entry" : "entries"}` : "refuses uncounted named Git variables and preserves both helper slots";
    test(`the Codex ${path} ${title}`, async (t) => {
      const config = count ? { GIT_CONFIG_COUNT: String(count).padStart(8, "0") } : {
        GIT_CONFIG_KEY_0: "example.reset", GIT_CONFIG_VALUE_0: "example-reset",
        GIT_CONFIG_KEY_1: "example.helper", GIT_CONFIG_VALUE_1: "example-helper",
        GIT_CONFIG_VALUE_7: "example-uncounted",
      };
      for (let i = 0; i < count; i++) {
        config[`GIT_CONFIG_KEY_${i}`] = `example.entry${i}`;
        config[`GIT_CONFIG_VALUE_${i}`] = `fixture-value-${i}`;
      }
      const names = Object.keys(config);
      const { fx, secrets, audit } = await paneKeys(t, names.map((name) => ({ agent: "triage", name, reference: `op-env://envpanes01/${name}` })));
      fx.edit(({ environments }) => {
        environments[0].variables = names.map((name) => ({ name, value: config[name] }));
      });
      const { github } = operatorTokens();
      const command = `agentrun-secret exec --keys ${names.join(",")} -- true`;
      let env;
      if (path === "relay") {
        const frame = startFrame(1, "p1", command, "/tmp");
        const prepared = await codexRelay(secrets, GRANT_MS, github).prepare(JSON.stringify(frame));
        const current = await prepared.check();
        assert.deepEqual(audit, []);
        env = JSON.parse(prepared.deliver(current())).params.env;
      } else {
        await secretRun(async (ready, dispatched) => {
          assert.deepEqual(audit, []);
          env = ready.env;
          dispatched();
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }, secrets, github)({ argv: ["bash", "-lc", command], cwd: "/tmp", timeoutMs: 10_000 });
      }
      assert.equal(Number(env.GIT_CONFIG_COUNT), count + 2);
      for (const index of [count, count + 1]) assert.equal(env[`GIT_CONFIG_KEY_${index}`], "credential.https://github.com.helper");
      assert.equal(env[`GIT_CONFIG_VALUE_${count}`], "");
      assert.equal(env[`GIT_CONFIG_VALUE_${count + 1}`], GITHUB_CREDENTIAL_HELPER);
      if (!count) {
        assert.equal(env.GIT_CONFIG_VALUE_7, undefined);
        assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]).sort(),
          names.map((name) => [name, "refused", "collides with the run's Git helper"]).sort());
        return;
      }
      for (const name of names.slice(1)) assert.equal(env[name], config[name]);
      assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]).sort(), names.map((name) => [name, name === "GIT_CONFIG_COUNT" ? "merged" : "granted"]).sort());
      const timeline = timelineOf(audit.map((line) => ({ kind: SECRET_AUDIT, data: auditData(line, 1) })));
      assert.ok(timeline.some((row) => row.summary === "Merged GIT_CONFIG_COUNT from 1Password (pane)"));
    });
  }
}

test("the Codex front records a withdrawn merged Git count alongside its withdrawn key and value", async (t) => {
  const config = { GIT_CONFIG_COUNT: "00000001", GIT_CONFIG_KEY_0: "example.entry", GIT_CONFIG_VALUE_0: "fixture-value" };
  const names = Object.keys(config);
  const grants = names.map((name) => ({ agent: "triage", name, reference: `op-env://envpanes01/${name}` }));
  const { fx, secrets, audit } = await paneKeys(t, grants);
  fx.edit(({ environments }) => {
    environments[0].variables = names.map((name) => ({ name, value: config[name] }));
  });
  let starts = 0;
  const run = secretRun(async (ready, dispatched) => {
    starts++;
    assert.equal(ready.env.GIT_CONFIG_COUNT, "3");
    dispatched();
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }, secrets, operatorTokens().github);
  const command = { argv: ["bash", "-lc", `agentrun-secret exec --keys ${names.join(",")} -- true`], cwd: "/tmp", timeoutMs: 10_000 };
  assert.equal((await run(command)).exitCode, 0);
  assert.deepEqual(audit.splice(0).map(({ name, outcome }) => [name, outcome]).sort(), [
    ["GIT_CONFIG_COUNT", "merged"], ["GIT_CONFIG_KEY_0", "granted"], ["GIT_CONFIG_VALUE_0", "granted"],
  ]);
  grants.length = 0;
  assert.equal((await run(command)).exitCode, 2);
  assert.equal(starts, 1);
  assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]).sort(),
    names.map((name) => [name, "refused", "its grant was taken back"]).sort());
});

test("the Codex relay keeps a counted Git value and refuses the adjacent one only when the helper is present", async (t) => {
  const names = ["GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1"];
  const { fx, secrets, audit } = await paneKeys(t, names.map((name) => ({ agent: "triage", name, reference: `op-env://envpanes01/${name}` })));
  fx.edit(({ environments }) => {
    environments[0].variables = names.map((name, i) => ({ name, value: `fixture-value-${i}` }));
  });
  const frame = startFrame(1, "p1", `agentrun-secret exec --keys ${names.join(",")} -- true`, "/tmp");
  frame.params.env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "example.entry" };
  const run = async (github) => JSON.parse(await codexRelay(secrets, GRANT_MS, github).inbound(JSON.stringify(frame))).params.env;
  const env = await run(operatorTokens().github);
  assert.deepEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_VALUE_1, env.GIT_CONFIG_VALUE_2], ["3", "fixture-value-0", "", GITHUB_CREDENTIAL_HELPER]);
  assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [[names[0], "granted"], [names[1], "refused"]]);
  const plain = await run({ commandEnv: async (env) => env, shown: () => [] });
  assert.equal(plain.GIT_CONFIG_VALUE_1, "fixture-value-1");
  assert.deepEqual([audit.at(-1).name, audit.at(-1).outcome], [names[1], "granted"]);
});

test("a named GH_TOKEN overrides the operator token at Codex relay dispatch for just that command", async (t) => {
  const { fx, secrets, audit } = await paneKeys(t, GRANTS, { tokenInBox: new AbortController().signal });
  const { github } = operatorTokens();
  const relay = codexRelay(secrets, GRANT_MS, github);
  const frame = startFrame(1, "p1", "agentrun-secret exec --keys GH_TOKEN -- true", "/tmp");
  const prepared = await relay.prepare(JSON.stringify(frame));
  const current = await prepared.check();
  assert.deepEqual(audit, []);
  const { env } = JSON.parse(prepared.deliver(current())).params;
  assert.equal(env.GH_TOKEN, fx.values.github);
  assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
  assert.equal(env.GIT_CONFIG_COUNT, "2");
  assert.deepEqual(audit.filter((line) => line.name === "GH_TOKEN").map((line) => line.outcome), ["granted"]);
  const shown = chunkOf(relay.outbound(outputFrame("p1", 0, `${fx.values.github} ${TOKEN}`)));
  assert.equal(shown, `${stars(fx.values.github)} ${stars(TOKEN)}`);

  const next = JSON.parse(await relay.inbound(JSON.stringify(startFrame(2, "p2", "true", "/tmp"))));
  assert.equal(next.params.env.GH_TOKEN, TOKEN);
});

test("a named GH_TOKEN overrides the operator token at Codex front dispatch and both values stay masked", async (t) => {
  const { fx, secrets, audit } = await paneKeys(t);
  const { github } = operatorTokens();
  const run = secretRun(async ({ env }, dispatched) => {
    assert.equal(env.GH_TOKEN, fx.values.github);
    assert.deepEqual(audit, []);
    dispatched();
    assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [["GH_TOKEN", "granted"]]);
    return { exitCode: 0, stdout: env.GH_TOKEN, stderr: TOKEN, timedOut: false };
  }, secrets, github);
  const result = await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys GH_TOKEN -- true"], cwd: "/tmp", timeoutMs: 10_000 });
  assert.deepEqual([result.stdout, result.stderr], [stars(fx.values.github), stars(TOKEN)]);
});

test("a Codex command naming GITHUB_TOKEN keeps the operator's GH_TOKEN", async (t) => {
  const { fx, secrets } = await paneKeys(t, [{ ...GRANTS[0], name: "GITHUB_TOKEN" }]);
  const { github } = operatorTokens();
  const relay = codexRelay(secrets, GRANT_MS, github);
  const frame = startFrame(1, "p1", "agentrun-secret exec --keys GITHUB_TOKEN -- true", "/tmp");
  const { env } = JSON.parse(await relay.inbound(JSON.stringify(frame))).params;
  assert.equal(env.GH_TOKEN, TOKEN);
  assert.equal(env.GITHUB_TOKEN, fx.values.github);
});

test("a plain Codex command without either opt-in stays unchanged even when GH_TOKEN is available by name", async (t) => {
  const { secrets, audit } = await paneKeys(t);
  const frame = startFrame(1, "p1", "true", "/tmp");
  const sent = JSON.stringify(frame);
  assert.equal(await codexRelay(secrets).inbound(sent), sent);
  const command = { argv: frame.params.argv, cwd: "/tmp", env: frame.params.env, timeoutMs: 10_000 };
  await secretRun(async (received) => {
    assert.deepEqual(received, command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }, secrets)(command);
  const stopped = secretRun(async () => assert.fail("an interrupted command must not acquire a sandbox"), secrets);
  await assert.rejects(stopped({ ...command, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(audit, []);
});

// Finish the real grant before moving the clock. The relay must check the answer before it asks for the operator
// environment, even if the timer has not fired yet or the timer alone has aborted the lookup.
for (const [when, elapsed] of [["inside the deadline", 999], ["after the deadline", 1_001], ["after the abort", null]]) {
  test(`the Codex relay checks a grant returned ${when} before preparing the operator environment`, async (t) => {
    const { fx, secrets, audit } = await paneKeys(t);
    const { github, asked } = operatorTokens();
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const grant = secrets.grant;
    t.mock.method(secrets, "grant", async (...args) => {
      const got = await grant(...args);
      assert.ok("env" in got);
      if (elapsed === null) t.mock.timers.tick(1_000);
      else now = elapsed;
      return got;
    });
    const relay = codexRelay(secrets, 1_000, github);
    const frame = startFrame(1, "p1", "agentrun-secret exec --keys LINEAR_API_KEY -- true", "/tmp");
    const sent = await relay.inbound(JSON.stringify(frame));
    const { argv, env } = JSON.parse(sent).params;
    if (elapsed === 999) {
      assert.equal(asked(), 1);
      assert.deepEqual([env.TERM, env.GH_TOKEN, env.LINEAR_API_KEY], ["dumb", TOKEN, fx.values.envLinear]);
      assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [["LINEAR_API_KEY", "granted"]]);
      return;
    }
    // If the timer won the race, let the grant's continuation finish before checking its audit.
    if (elapsed === null) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked(), 0, "an expired grant must not request the operator token");
    assert.deepEqual(audit.map(({ name, outcome, reason }) => [name, outcome, reason]), [["LINEAR_API_KEY", "refused", LATE]]);
    assert.deepEqual(argv.slice(0, 2), ["/bin/sh", "-c"]);
    assert.match(argv[2], /keys did not answer in 1 s; run the command again/);
    assert.deepEqual(env, frame.params.env);
    assert.ok(!sent.includes(fx.values.envLinear) && !sent.includes(TOKEN));
  });
}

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
