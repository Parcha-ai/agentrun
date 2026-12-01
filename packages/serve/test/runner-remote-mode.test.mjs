// A runner in remote mode (design T5 and the claim path): its environment names the server's runner API, and it holds no
// store URL, no seal key and no Archil key. Handed any of them, the runner refuses to start, in words, before it opens or
// claims anything (exit 2). Given none, it says hello over TLS pinned to the server's key, keeps its presence through the
// API, claims a queued run with its claim token, renews it past the lease, and hands it back at its close: every write on
// the server's store, none by the runner.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { apiOver, runnerKey } from "./runner-api-support.mjs";
import { queue, sleep, stores, until } from "./runner-support.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const { remoteModeOf } = await import("../dist/runner/remote-mode.js");
const { startRemoteRunner } = await import("../dist/runner/remote-runner.js");
const PIN = Buffer.alloc(32, 9).toString("base64");
const KEY = "k".repeat(43);

/** `node dist/cli.js runner ...` with `env` alone (no AGENTRUN_* from this shell): its exit and what it said. */
async function runnerCli(t, env) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-remote-mode-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const child = spawn(process.execPath, [CLI, "runner", "--data", data, "--name", "remote-1"], { env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: data, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_TELEMETRY: "0", AGENTRUN_RUN_USER: "same", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (chunk) => void (err += chunk));
  const code = await new Promise((resolve) => child.once("exit", (exit) => resolve(exit)));
  return { code, err };
}

const REMOTE = { AGENTRUN_RUNNER_SERVER_URL: "https://127.0.0.1:9", AGENTRUN_RUNNER_KEY: KEY, AGENTRUN_RUNNER_SERVER_PIN: PIN };

for (const [name, value] of [["AGENTRUN_SEAL_KEY", Buffer.alloc(32, 7).toString("base64")], ["AGENTRUN_STORE_URL", "postgres://runner:pw@db.invalid/agentrun"], ["ARCHIL_API_KEY", "archil-key-0123456789"]]) {
  test(`a runner in remote mode handed ${name} refuses to start, in words, and exits 2 before it reaches the server`, { timeout: 60_000 }, async (t) => {
    const { code, err } = await runnerCli(t, { ...REMOTE, [name]: value });
    assert.equal(code, 2, err);
    assert.match(err, new RegExp(`AGENTRUN_RUNNER_SERVER_URL is set, .* also handed ${name}: a runner in remote mode holds no store URL, seal key or Archil key`));
    assert.ok(!err.includes(value), "the refusal names the secret, never its value");
    assert.doesNotMatch(err, /refused this runner's hello/, "it never reached the server");
  });
}

test("remote mode's settings: an https URL with no path, a runner key, a pin; each gap refused in words, and no URL is no remote mode", () => {
  const none = () => undefined;
  assert.equal(remoteModeOf({}, none), undefined);
  assert.deepEqual(Object.keys(remoteModeOf(REMOTE, none)).sort(), ["key", "pin", "url"]);
  assert.throws(() => remoteModeOf({ ...REMOTE, AGENTRUN_RUNNER_SERVER_URL: "http://127.0.0.1:8788" }, none), /not https:\/\/<host>:<port>/);
  assert.throws(() => remoteModeOf({ ...REMOTE, AGENTRUN_RUNNER_SERVER_URL: "https://127.0.0.1:8788/v2" }, none), /no path/);
  assert.throws(() => remoteModeOf({ ...REMOTE, AGENTRUN_RUNNER_KEY: undefined }, none), /AGENTRUN_RUNNER_KEY is not set/);
  assert.throws(() => remoteModeOf({ ...REMOTE, AGENTRUN_RUNNER_SERVER_PIN: "abc" }, none), /AGENTRUN_RUNNER_SERVER_PIN is not a base64 SHA-256/);
  assert.throws(() => remoteModeOf(REMOTE, (name) => (name === "AGENTRUN_SEAL_KEY" ? "held" : undefined)), /also handed AGENTRUN_SEAL_KEY/, "a secret handed over the pipe counts as one in the environment");
});

test("a remote runner whose server does not hold its key is refused at its hello, in words, and claims nothing", { timeout: 60_000 }, async (t) => {
  const { server } = await stores({ runners: 0 });
  const { url, pin } = await apiOver(t, server);
  await queue(server, "unclaimed");
  await assert.rejects(startRemoteRunner({ remote: { url: new URL(url), key: runnerKey(), pin }, name: "remote-1", createLoop: () => assert.fail("no loop"), warn: () => {} }), /refused this runner's hello: .*\(401\)/);
  assert.equal((await server.runs.get("unclaimed")).state, "queued");
});

/** A loop that holds its run until it is stopped, then stops where the next claim resumes it. */
function heldLoops() {
  const started = [];
  const createLoop = (deps) => ({
    async start(claim) {
      started.push(claim);
      await new Promise((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", resolve, { once: true })));
      return { state: "interrupted" };
    },
    async command() {
      return { kind: "ignored" };
    },
    async stop() {},
  });
  return { createLoop, started };
}

test("a remote runner claims through the API with its claim token, renews the claim past the lease, keeps its presence, and hands the run back at its close", { timeout: 60_000 }, async (t) => {
  const { server } = await stores({ runners: 0 });
  const leaseMs = 1_500;
  const { url, pin, keys } = await apiOver(t, server, { leaseMs });
  await queue(server, "remote-run");
  const loops = heldLoops();
  const remote = await startRemoteRunner({ remote: { url: new URL(url), key: keys[0], pin }, name: "remote-1", createLoop: loops.createLoop, loops: 2, warn: () => {}, waitMs: 200 });
  t.after(() => remote.close());
  assert.equal(remote.hello.leaseMs, leaseMs);
  await until(async () => loops.started.length === 1, "the run is claimed", 10_000);
  const claimed = await server.runs.get("remote-run");
  assert.deepEqual([claimed.runner, claimed.state], ["remote-1", "running"]);
  assert.equal((await server.runners.live(30_000)).some((row) => row.runner === "remote-1"), true, "its presence row, written by the server");
  // Three leases on: still held, so the API renewed it.
  await sleep(leaseMs * 3);
  const held = await server.runs.get("remote-run");
  assert.deepEqual([held.runner, held.epoch], ["remote-1", claimed.epoch], "the claim was renewed through the API, never lost");
  await remote.close();
  const back = await server.runs.get("remote-run");
  assert.deepEqual([back.runner, back.state, back.epoch > claimed.epoch], [null, "running", true], "handed back through the API");
  assert.equal((await server.runners.live(30_000)).some((row) => row.runner === "remote-1"), false, "its presence row removed");
});
