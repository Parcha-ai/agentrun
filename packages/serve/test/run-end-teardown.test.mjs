// Every way a run ends tears down every container its claims made, every epoch's: its computers and their egress
// proxies (the allowlist sidecar Docker starts before the computer). A runner that dies between its proxy's start and
// its computer's docker run (a crash mid-create) leaves a proxy with no computer, labelled with the run and that claim's
// epoch. Through the runner, its store, the spec builder pi really uses (adapter-run-spec.ts), the claim's computer
// (computer-for-claim.ts) and the run's end (run-end-computers.ts) as the runner process composes them, on the real
// Docker provider over the real Docker daemon: each claim's create is held at its computer's docker run (a wrapper in
// front of docker), and its runner killed there, as a runner killed mid-create leaves it. Skipped in words on a host
// where Docker does not answer or the images are not there (nothing is pulled).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { EGRESS_IMAGE, readBackOf } from "@parcha/agentrun-computer";
import { DockerProvider } from "@parcha/agentrun-computer/docker";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const SEAL_KEY = Buffer.alloc(32, 7);
/** A lease short enough that a killed runner's claim runs out within the test. */
const TIMING = { leaseMs: 2_000, renewEveryMs: 400, stopMarginMs: 800, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);
/** A model turn that runs a bash through codemode: the run's first tool call that uses its sandbox, which makes it. */
const BASH = { call: "codemode", args: { script: "return await tools.bash({ command: 'true' });" } };
/** The image the claims start from: one the host has, so nothing is pulled. */
const BASE = "debian:bookworm-slim";

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** The docker program on PATH, or undefined. */
const dockerBin = (() => {
  const found = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
const docker = (args) => execFileSync(dockerBin, args, { encoding: "utf8", timeout: 30_000 });
/** Why the real Docker host can't be used here, or false: Docker answers, and the images and the egress bridge are there
 *  (nothing is pulled, and no network is made on a shared host). */
const NO_DOCKER = (() => {
  if (dockerBin === undefined) return "no docker command on PATH";
  const ran = (args) => spawnSync(dockerBin, args, { encoding: "utf8", timeout: 15_000 });
  if (ran(["info", "--format", "{{.ServerVersion}}"]).status !== 0) return "Docker does not answer (docker info failed)";
  for (const image of [BASE, EGRESS_IMAGE]) if (ran(["image", "inspect", "--format", "{{.Id}}", image]).status !== 0) return `the image ${image} is not on this host`;
  if (ran(["network", "inspect", "agentrun-egress"]).status !== 0) return "the egress bridge agentrun-egress is not on this host";
  return false;
})();

/**
 * The real Docker host, behind a wrapper: every docker call goes through as it is, but the computer's docker run (the one
 * that carries agentrun.computer=1) never answers. Each one held writes its pid to `held`, so a create is known to be
 * between its proxy's start and its computer: a runner killed then leaves the proxy with no computer. The test's end
 * kills those pids (and only those) and removes what carries the run's label (a run id of this test's own).
 */
function realDocker(dir, runId) {
  const held = join(dir, "held");
  const program = join(dir, "docker");
  writeFileSync(held, "");
  writeFileSync(program, [
    "#!/bin/sh",
    'if [ "$1" = run ]; then',
    '  for arg in "$@"; do',
    `    if [ "$arg" = agentrun.computer=1 ]; then echo $$ >> '${held}'; exec sleep 600; fi`,
    "  done",
    "fi",
    `exec '${dockerBin}' "$@"`,
    "",
  ].join("\n"));
  chmodSync(program, 0o755);
  const daemonPath = join(dir, "computerd");
  writeFileSync(daemonPath, "a computerd the held run never starts");
  const options = { docker: program, daemonPath, daemonCache: join(dir, "cache") };
  /** The pids of the computer runs held so far. */
  const heldPids = () => readFileSync(held, "utf8").split("\n").filter(Boolean).map(Number);
  /** Every container and volume that carries the run's label, as "<name>@<epoch>". */
  const left = () => {
    const containers = docker(["ps", "-a", "--no-trunc", "--filter", `label=agentrun.run=${runId}`, "--format", '{{.Names}}@{{.Label "agentrun.epoch"}}']);
    const volumes = docker(["volume", "ls", "--filter", `label=agentrun.run=${runId}`, "--format", '{{.Name}} (volume)@{{.Label "agentrun.epoch"}}']);
    return [...containers.split("\n"), ...volumes.split("\n")].map((line) => line.trim()).filter(Boolean).sort();
  };
  const cleanup = () => {
    for (const pid of heldPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    // Only what carries this test's own run id, by the ids Docker answers for it.
    const ids = docker(["ps", "-a", "--no-trunc", "--filter", `label=agentrun.run=${runId}`, "--format", "{{.ID}}"]).split("\n").filter(Boolean);
    if (ids.length > 0) spawnSync(dockerBin, ["rm", "--force", "--volumes", ...ids], { timeout: 30_000 });
    const volumes = docker(["volume", "ls", "--filter", `label=agentrun.run=${runId}`, "--format", "{{.Name}}"]).split("\n").filter(Boolean);
    if (volumes.length > 0) spawnSync(dockerBin, ["volume", "rm", "--force", ...volumes], { timeout: 30_000 });
  };
  return { options, heldPids, left, cleanup };
}

/** The real provider over `options`, its image step answering the base image the host has (the recipe's build is not
 *  this test's), every other call its own. */
const provided = (options) => {
  const provider = new DockerProvider(options);
  return new Proxy(provider, {
    get(target, key) {
      if (key === "prepareImage") return async () => ({ ok: true, value: BASE });
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

async function opened(t) {
  const runId = `run-${randomBytes(6).toString("hex")}`;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-end-teardown-"));
  const data = join(dir, "data");
  mkdirSync(data);
  const host = realDocker(dir, runId);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [server];
  const runners = [];
  /** The model requests left hanging by a killed runner: cut at the test's end. */
  const cuts = [];
  t.after(async () => {
    for (const cut of cuts) cut();
    host.cleanup();
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  // Its bash is what makes its sandbox, behind an allowlist: at the run's first call of it, with its egress proxy first.
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  /** Each `ended` the runners said, with when (ms) and what carried the run's label then. */
  const ended = [];
  const logged = [];
  const start = async (name, { fetch = scriptedOrigin([BASH, BASH, { say: "done" }]) } = {}) => {
    const store = await openSqliteStore({ dataDir: data, role: "runner" });
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const computerDeps = { kinds: KINDS, providers: { docker: () => provided(host.options) }, spec: () => ({ image: BASE, lifetimeMs: 600_000, network: { allow: ["example.com"] } }), check: { readBackOf } };
    const deps = { env: {}, data, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim, computerDeps };
    const createLoop = createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim));
    const runner = startRunner({
      store, name, ...TIMING, createLoop,
      runEnded: runEndComputers({ store, computers: computerDeps, log: (line) => logged.push(line), retryMs: 50 }),
      onEvent: (event) => {
        if (event.type === "ended") ended.push({ at: Date.now(), status: event.status });
      },
    });
    runners.push(runner);
    return runner;
  };
  /** A runner `name` that takes the run, starts its sandbox at its first bash, and is killed while that create is held at
   *  its computer's docker run (its proxy up, its computer never run): nothing of its claim is stopped or let go. */
  const lose = async (name) => {
    const before = host.heldPids().length;
    // Its first request answers a bash at whichever step of the turn this claim resumes; any later one never answers.
    const bash = scriptedOrigin(Array.from({ length: 8 }, () => BASH));
    let requests = 0;
    const hanging = async (url, init = {}) => {
      requests += 1;
      if (requests === 1) return bash(url, init);
      return await new Promise((_resolve, reject) => {
        const cut = () => reject(Object.assign(new Error("the runner is gone"), { name: "AbortError" }));
        cuts.push(cut);
        init.signal?.addEventListener("abort", cut, { once: true });
      });
    };
    const runner = await start(name, { fetch: hanging });
    await until(() => host.heldPids().length > before, `${name}'s create reached its computer's docker run`);
    runner.kill();
    return runner;
  };
  const theEnd = () => until(() => ended[0], "the runner says the run ended");
  return { runId, server, host, start, lose, theEnd, logged };
}

test("a run the resume limit fails after three runners were killed mid-create leaves no container of any epoch: each claim's egress proxy goes with the run", { timeout: 180_000, skip: NO_DOCKER }, async (t) => {
  const run = await opened(t);
  for (const name of ["runner-a", "runner-b", "runner-c"]) await run.lose(name);
  const proxies = run.host.left().filter((one) => !one.includes("(volume)"));
  assert.deepEqual(proxies.map((one) => one.split("@")[1]).sort(), ["1", "2", "3"], `each killed claim left its proxy with no computer: ${proxies.join(", ")}`);
  await run.start("runner-d");
  const end = await run.theEnd();
  assert.equal(end.status, "failed");
  const row = await run.server.runs.get(run.runId);
  assert.match(String(row.summary), /lost its runner 3 times in a row/);
  assert.deepEqual(run.host.left(), [], `no container or volume of the run is left once its end is said; logged: ${JSON.stringify(run.logged)}`);
});
