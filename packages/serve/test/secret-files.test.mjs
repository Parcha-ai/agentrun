// A-T7: `agentrun-secret exec --files NAME -- cmd` (src/onepassword/secret-command.ts). The value travels to the sandbox
// in the command's process environment as __AGENTRUN_FILE_NAME, never in argv or the command's text; the shell function
// writes it to a 0600 file in a fresh 0700 folder under /dev/shm for the command after its `--` alone, unsets the
// variable, sets NAME_FILE, and removes the folder when the command ends, on TERM too. No tmpfs at /dev/shm: exit 2 and
// nothing written. The same on the pane's tool bridge, the Codex relay and the Codex front.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexRelay, secretRun } from "../dist/onepassword/codex-secrets.js";
import { deliveredLines } from "../dist/onepassword/pane-secrets.js";
import { FILE_ENV_PREFIX, secretAsk, secretPrelude, SECRET_USAGE } from "../dist/onepassword/secret-command.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
const { runInBox } = await import("../dist/runner/pane-sh.js");
const { sharedBox } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");

const fresh = (prefix) => `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url")}`;
const KEY = fresh("file-value-");
const OTHER = fresh("env-value-");
const stars = (text) => "*".repeat(text.length);
const SHM = "/dev/shm";
const ours = () => readdirSync(SHM).filter((name) => name.startsWith("agentrun-secret.")).sort();
const scratch = (t, prefix) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Pane keys granting KEY and OTHER, each command's keys on `audit` once it starts. */
function paneKeys() {
  const audit = [];
  const granted = { KEY, OTHER };
  const secrets = {
    names: async () => ["KEY", "OTHER"],
    shown: () => [KEY, OTHER],
    prime: async () => ({ held: [], unread: [] }),
    async grant(names) {
      const values = Object.fromEntries(names.map((name) => [name, granted[name]]));
      return { env: values, delivered: (env) => deliveredLines(values, env, (lines) => audit.push(...lines)) };
    },
  };
  return { secrets, audit };
}

/** What the command prints about its file: its path set, the file's and folder's modes, its length, and whether the
 *  variable it travelled in is still set. */
const PROBE = `sh -c 'echo "path=$KEY_FILE"; stat -c %a "$KEY_FILE" "$(dirname "$KEY_FILE")"; printf %s "$(cat "$KEY_FILE")" | wc -c; echo carrier=\${${FILE_ENV_PREFIX}KEY:-unset}; echo "$KEY_FILE" > held-path'`;
const probed = (out) => {
  const lines = out.trim().split("\n").map((line) => line.trim());
  return { path: /^path=\/dev\/shm\/agentrun-secret\.[A-Za-z0-9]{6}\/KEY$/.test(lines[0]) ? "path=ok" : lines[0], file: lines[1], folder: lines[2], length: Number(lines[3]), carrier: lines[4] };
};

test("secretAsk: --files after --keys or alone; any other order or form is refused with the usage", () => {
  assert.deepEqual(secretAsk("agentrun-secret exec --keys OTHER --files KEY -- true"), { keys: ["OTHER"], files: ["KEY"], ls: false });
  assert.deepEqual(secretAsk("agentrun-secret exec --files=KEY,B_2 -- true"), { keys: [], files: ["KEY", "B_2"], ls: false });
  assert.deepEqual(secretAsk("agentrun-secret exec --keys A -- true"), { keys: ["A"], files: [], ls: false });
  for (const wrong of ["agentrun-secret exec --files KEY --keys A -- true", "agentrun-secret exec --files KEY true", "agentrun-secret exec --files -- true", "agentrun-secret exec --files KEY,-x -- true"]) {
    assert.deepEqual(secretAsk(wrong), { refused: SECRET_USAGE }, wrong);
  }
  assert.match(SECRET_USAGE, /--files NAME\[,NAME\]/);
});

test("A-T7 (the tool bridge): a 0600 file in a 0700 folder under /dev/shm, KEY_FILE set, the variable it travelled in unset, the value in no argv, the folder gone after", async (t) => {
  const { secrets, audit } = paneKeys();
  const root = scratch(t, "secret-files-");
  const computer = realProcesses(fakeComputer(root), root);
  const starts = [];
  const client = { ...computer.client, call: (method, params) => (method === "process.start" && starts.push(params), computer.client.call(method, params)) };
  const clock = activityClock();
  const box = sharedBox(async () => ({ client, release: async () => undefined }), 60_000, clock);
  const bridge = await startPaneBridge({ box, dir: scratch(t, "secret-files-private-"), clock, secrets });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const sh = async (command) => {
    const out = [];
    const code = await runInBox(command, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
    return { code, out: Buffer.concat(out).toString("utf8") };
  };
  const before = ours();
  const ran = await sh(`agentrun-secret exec --keys OTHER --files KEY -- ${PROBE}; env | grep -c '^${FILE_ENV_PREFIX}KEY=' || true; cat "$(cat held-path)" 2>&1 || true`);
  assert.equal(ran.code, 0, ran.out);
  const got = probed(ran.out);
  assert.deepEqual(got, { path: "path=ok", file: "600", folder: "700", length: KEY.length, carrier: "carrier=unset" }, ran.out);
  const after = ran.out.trim().split("\n").slice(5);
  assert.equal(after[0], "0", "no other process of the command has the variable either");
  assert.match(after[1], /No such file or directory/, "the file is gone once its command ends");
  assert.deepEqual(ours(), before, "and its folder");
  assert.ok(!ran.out.includes(KEY), "the screen holds no value");
  // What the sandbox was handed: the value in the start's environment alone, by its carrier's name.
  assert.equal(starts.length, 1);
  assert.equal(starts[0].env[`${FILE_ENV_PREFIX}KEY`], KEY);
  assert.equal(starts[0].env.OTHER, OTHER);
  assert.equal(starts[0].env.KEY, undefined, "KEY itself is not in the environment");
  assert.ok(!JSON.stringify(starts[0].argv).includes(KEY), "the value is in no argument and not in the command's text");
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]).sort(), [["KEY", "granted"], ["OTHER", "granted"]], "a key given as a file is on the timeline as given");
  // A file read through the bridge's shell shows *s.
  const shown = await sh(`agentrun-secret exec --files KEY -- sh -c 'cat "$KEY_FILE"'`);
  assert.deepEqual([shown.code, shown.out], [0, stars(KEY)]);
});

/** The command as the bridge runs it, here: bash with the prelude, the carrier in its environment. */
const local = (command, env = {}, options = {}) => spawn("bash", ["-c", secretPrelude(["KEY", "OTHER"]) + command], { env: { PATH: process.env.PATH, [`${FILE_ENV_PREFIX}KEY`]: KEY, ...env }, stdio: ["ignore", "pipe", "pipe"], ...options });
const ended = async (child) => {
  let out = "";
  child.stdout.on("data", (data) => (out += data));
  child.stderr.on("data", (data) => (out += data));
  const [code, signal] = await once(child, "close");
  return { code, signal, out };
};

test("A-T7: TERM while the command runs removes the folder; so does INT", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const before = ours();
    const child = local(`agentrun-secret exec --files KEY -- sh -c 'echo "$KEY_FILE"; exec sleep 30'`, {}, { detached: true });
    let out = "";
    child.stdout.on("data", (data) => (out += data));
    for (const end = Date.now() + 5_000; !out.includes("\n") && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
    const file = out.trim();
    assert.ok(existsSync(file), `the file is there while it runs (${signal})`);
    process.kill(-child.pid, signal);
    await once(child, "close");
    assert.ok(!existsSync(file), `the file is gone after ${signal}`);
    assert.deepEqual(ours(), before, `and its folder (${signal})`);
  }
});

test("A-T7: a sandbox without /dev/shm as tmpfs refuses the command (2) and writes nothing", async (t) => {
  const bin = scratch(t, "secret-files-bin-");
  // stat answers as a disk would.
  writeFileSync(join(bin, "stat"), "#!/bin/sh\necho ext2/ext3\n");
  chmodSync(join(bin, "stat"), 0o755);
  const before = ours();
  const ran = await ended(local(`agentrun-secret exec --files KEY -- touch ran`, { PATH: `${bin}:${process.env.PATH}` }, { cwd: bin }));
  assert.equal(ran.code, 2);
  assert.match(ran.out, /^agentrun-secret: --files writes each key to \/dev\/shm, which this sandbox does not have as tmpfs, so nothing was written and nothing ran/);
  assert.ok(ran.out.includes(SECRET_USAGE), "with the usage");
  assert.ok(!existsSync(join(bin, "ran")), "nothing ran");
  assert.deepEqual(ours(), before, "nothing written");
});

test("A-T7: a shell the command starts is not handed the key, and --files there is refused in words", async () => {
  const ran = await ended(local(`exec 2>&1; bash -c 'agentrun-secret exec --files KEY -- true'; echo nested=$?; agentrun-secret exec --files OTHER -- true; echo unhanded=$?`));
  assert.match(ran.out, /agentrun-secret: KEY was not handed to this shell as a file: use agentrun-secret in the command itself, not in a shell it starts\nnested=2\n/);
  assert.match(ran.out, /agentrun-secret: OTHER was not handed to this shell as a file.*\nunhanded=2\n$/);
});

test("A-T7: the variable the key travelled in is unset before the command runs, a builtin or function in the same shell included", async () => {
  const ran = await ended(local(`agentrun-secret exec --files KEY -- eval 'echo "in-shell=\${${FILE_ENV_PREFIX}KEY:-unset}"; printf %s "$(cat "$KEY_FILE")" | wc -c'`));
  assert.equal(ran.code, 0, ran.out);
  assert.deepEqual(ran.out.trim().split("\n").map((line) => line.trim()), ["in-shell=unset", String(KEY.length)]);
});

test("A-T7 (a Codex pane: the relay and the front): the same delivery, the value in the start's environment by its carrier's name alone", async (t) => {
  const { secrets, audit } = paneKeys();
  const relay = codexRelay(secrets, 5_000);
  const frame = JSON.parse(await relay.inbound(JSON.stringify({ id: 1, method: "process/start", params: { processId: "p1", argv: ["/bin/sh", "-c", `agentrun-secret exec --files KEY -- ${PROBE}`], cwd: "/workspace", env: { PATH: "/usr/bin:/bin" } } })));
  assert.equal(frame.params.argv[0], "/bin/bash", "run under bash, which has the function");
  assert.ok(!JSON.stringify(frame.params.argv).includes(KEY), "the value is in no argument");
  assert.deepEqual(Object.keys(frame.params.env).sort(), ["PATH", `${FILE_ENV_PREFIX}KEY`]);
  // exec-server's start, here: argv with that environment.
  const cwd = scratch(t, "secret-files-codex-");
  const run = (argv, env) => new Promise((resolve) => execFile(argv[0], argv.slice(1), { cwd, env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr, timedOut: false })));
  const before = ours();
  const started = await run(frame.params.argv, frame.params.env);
  assert.deepEqual(probed(started.stdout), { path: "path=ok", file: "600", folder: "700", length: KEY.length, carrier: "carrier=unset" }, started.stdout + started.stderr);
  assert.deepEqual(ours(), before, "its folder gone after");
  relay.outbound(JSON.stringify({ id: 1, result: { processId: "p1" } }));
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]), [["KEY", "granted"]]);
  // The front: a person's !command.
  const handed = [];
  const front = secretRun(async (command) => (handed.push(command), run(command.argv, command.env)), secrets);
  const ran = await front({ argv: ["bash", "-lc", `agentrun-secret exec --files KEY -- ${PROBE}`], cwd, timeoutMs: 5_000, env: { PATH: "/usr/bin:/bin" } });
  assert.deepEqual(probed(ran.stdout), { path: "path=ok", file: "600", folder: "700", length: KEY.length, carrier: "carrier=unset" }, ran.stdout + ran.stderr);
  assert.equal(handed[0].env[`${FILE_ENV_PREFIX}KEY`], KEY);
  assert.equal(handed[0].env.KEY, undefined);
  assert.ok(!JSON.stringify(handed[0].argv).includes(KEY));
  assert.deepEqual(ours(), before);
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]), [["KEY", "granted"], ["KEY", "granted"]]);
});
