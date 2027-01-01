// Every way a run ends tears down every container its claims made, every epoch's: its computers and their egress
// proxies (the allowlist sidecar Docker starts before the computer), with the proxies' volumes. A runner that dies between
// its proxy's start and its computer's docker run (a crash mid-create) leaves a proxy with no computer, labelled with the
// run and that claim's epoch; once the run's end is said, none of that is left. Each end: completed, failed, cancelled
// (by its loop, and by a claim that only ends it), the resume limit's failure (lost too often), a lost lease whose runner
// lives on, and an end at the run's first claim.
//
// Through the runner, its store, the spec builder pi really uses (adapter-run-spec.ts), the claim's computer
// (computer-for-claim.ts) and the run's end (run-end-computers.ts) as the runner process composes them, on the real
// Docker provider. Each claim's create is held at its computer's docker run by a wrapper in front of docker (while the
// test's hold file is there), and its runner is killed there, as a runner killed mid-create leaves it. Two hosts: the fake
// Docker (computer/test/fake-docker.mjs), which always runs, and the real daemon, only with AGENTRUN_COMPUTER_LIVE_DOCKER=1.
// The live cases need a working daemon, local images and the egress bridge. They pull nothing and create no network.
// On the real daemon TEARDOWN_MS records the time from the run's terminal state to its last container removal.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { ownedDirectory } from "./fixtures/owned-directory.mjs";
import { promisify } from "node:util";
import { EGRESS_IMAGE, readBackOf } from "@parcha/agentrun-computer";
import { DockerProvider } from "@parcha/agentrun-computer/docker";
import { fakeDocker } from "../../computer/test/fake-docker.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { runsOfLoops } from "./runner-support.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const run$ = promisify(execFile);
const SEAL_KEY = Buffer.alloc(32, 7);
/** A lease short enough that a killed runner's claim runs out within the test, and long enough that a live runner's
 *  renews keep it on a loaded host (at 2 s, a load of 100 let live claims lapse: three in a row fail the run). */
const TIMING = { leaseMs: 5_000, renewEveryMs: 1_000, stopMarginMs: 2_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20, computerBackoffMs: 20 };
after(closeOpenSessions);
/** A model turn that runs a bash through codemode: the run's first tool call that uses its sandbox, which makes it. */
const BASH = { call: "codemode", args: { script: "return await tools.bash({ command: 'true' });" } };
/** A model that answers a bash at every step, or says it is done at every step. */
const BASHES = () => scriptedOrigin(Array.from({ length: 8 }, () => BASH));
const DONE = () => scriptedOrigin(Array.from({ length: 8 }, () => ({ say: "done" })));
/** The image the claims start from: one the host has, so nothing is pulled. */
const BASE = "debian:bookworm-slim";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await wait(25);
  }
};

const LIVE = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";
/** Look for the docker program on PATH only when the live tests were requested. */
const dockerBin = (() => {
  if (!LIVE) return undefined;
  const found = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
/** Why the real Docker host can't be used here, or false: Docker answers, and the images and the egress bridge are there
 *  (nothing is pulled, and no network is made on a shared host). */
const NO_DOCKER = (() => {
  if (!LIVE) return "set AGENTRUN_COMPUTER_LIVE_DOCKER=1 to run on real Docker";
  if (dockerBin === undefined) return "no docker command on PATH";
  const ran = (args) => spawnSync(dockerBin, args, { encoding: "utf8", timeout: 15_000 });
  if (ran(["info", "--format", "{{.ServerVersion}}"]).status !== 0) return "Docker does not answer (docker info failed)";
  for (const image of [BASE, EGRESS_IMAGE]) if (ran(["image", "inspect", "--format", "{{.Id}}", image]).status !== 0) return `the image ${image} is not on this host`;
  if (ran(["network", "inspect", "agentrun-egress"]).status !== 0) return "the egress bridge agentrun-egress is not on this host";
  return false;
})();

/**
 * A wrapper in front of `docker` (a program path) in `dir`: every call goes through as it is, but while the hold file is
 * there a computer's docker run (the one that carries agentrun.computer=1) waits, its pid written to the held file, and
 * goes on once the hold file is gone. A held run whose pid is killed never reaches Docker.
 */
function wrapper(dir, docker) {
  const hold = join(dir, "hold");
  const held = join(dir, "held");
  const failRm = join(dir, "fail-rm");
  const failSweeps = join(dir, "fail-sweeps");
  const program = join(dir, "docker");
  writeFileSync(held, "");
  writeFileSync(hold, "");
  writeFileSync(failSweeps, "0");
  writeFileSync(program, [
    "#!/bin/sh",
    // A list by the egress label alone is the leftover sweep's: it fails while the count is above 0, each one taking one.
    'for arg in "$@"; do',
    `  if [ "$arg" = label=agentrun.computer.egress ] && [ "$(cat '${failSweeps}')" -gt 0 ]; then`,
    `    echo $(( $(cat '${failSweeps}') - 1 )) > '${failSweeps}'`,
    "    echo 'Error response from daemon: the list failed' >&2",
    "    exit 1",
    "  fi",
    "done",
    `if [ "$1" = rm ] && [ -e '${failRm}' ]; then`,
    `  rm -f '${failRm}'`,
    "  echo 'Error response from daemon: the removal failed this once' >&2",
    "  exit 1",
    "fi",
    'if [ "$1" = run ]; then',
    '  for arg in "$@"; do',
    `    if [ "$arg" = agentrun.computer=1 ] && [ -e '${hold}' ]; then`,
    `      echo $$ >> '${held}'`,
    `      while [ -e '${hold}' ]; do sleep 0.05; done`,
    "      break",
    "    fi",
    "  done",
    "fi",
    `exec '${docker}' "$@"`,
    "",
  ].join("\n"));
  chmodSync(program, 0o755);
  /** The pids of the computer runs held so far. */
  const heldPids = () => readFileSync(held, "utf8").split("\n").filter(Boolean).map(Number);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return {
    program,
    heldPids,
    /** Whether any held run still waits. */
    waiting: () => existsSync(hold) && heldPids().some(alive),
    /** Whether every held run is over: killed, or let go and its docker call answered. */
    settled: () => !heldPids().some(alive),
    /** The next docker rm fails (exit 1, a daemon's error) without reaching Docker; the ones after it go through. */
    failNextRm: () => writeFileSync(failRm, ""),
    /** Whether the rm failNextRm asked to fail has failed. */
    rmFailed: () => !existsSync(failRm),
    /** The next `count` leftover sweeps' lists fail (exit 1, a daemon's error); `sweepsLeft()`: how many are still to fail. */
    failSweeps: (count) => writeFileSync(failSweeps, String(count)),
    sweepsLeft: () => Number(readFileSync(failSweeps, "utf8")),
    /** Lets every held run, and every later one, go on to Docker. */
    letGo: () => existsSync(hold) && unlinkSync(hold),
    /** Kills every held run (only those pids), so none reaches Docker. */
    killHeld: () => {
      for (const pid of heldPids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
    },
  };
}

/** The real Docker host behind the wrapper. `left()`: every container and volume that carries the run's label, as
 *  "<name>@<epoch>". The test's end removes only what carries the run's label (a run id of this test's own), by the ids
 *  Docker answers for it. `destroyed()`: when each of the run's containers was removed, in ms (Docker's events). */
function realHost(dir, runId) {
  const front = wrapper(dir, dockerBin);
  const daemonPath = join(dir, "computerd");
  writeFileSync(daemonPath, "a computerd the held run never starts");
  const docker = async (args) => (await run$(dockerBin, args, { encoding: "utf8", timeout: 30_000 })).stdout;
  const filter = ["--filter", `label=agentrun.run=${runId}`];
  const left = async () => {
    const containers = await docker(["ps", "-a", "--no-trunc", ...filter, "--format", '{{.Names}}@{{.Label "agentrun.epoch"}}']);
    const volumes = await docker(["volume", "ls", ...filter, "--format", '{{.Name}} (volume)@{{.Label "agentrun.epoch"}}']);
    return [...containers.split("\n"), ...volumes.split("\n")].map((line) => line.trim()).filter(Boolean).sort();
  };
  // Docker's own clock of each removal of the run's containers, from before anything is made.
  const events = spawn(dockerBin, ["events", ...filter, "--filter", "type=container", "--filter", "event=destroy", "--format", "{{.TimeNano}}"], { stdio: ["ignore", "pipe", "ignore"] });
  let said = "";
  events.stdout.on("data", (chunk) => (said += chunk));
  const destroyed = () => said.split("\n").filter(Boolean).map((nanos) => Number(BigInt(nanos) / 1_000_000n));
  /** The volumes of the run's computers' names a test looked for (watched), labelled or not: removed by name at the end. */
  const watched = new Set();
  const volume = async (name) => {
    watched.add(name);
    return (await run$(dockerBin, ["volume", "inspect", "--format", "{{.Name}}", name], { encoding: "utf8", timeout: 30_000 }).catch(() => ({ stdout: "" }))).stdout.trim() === name;
  };
  const cleanup = async () => {
    front.killHeld();
    front.letGo();
    events.kill("SIGKILL");
    const ids = (await docker(["ps", "-a", "--no-trunc", ...filter, "--format", "{{.ID}}"])).split("\n").filter(Boolean);
    if (ids.length > 0) await docker(["rm", "--force", "--volumes", ...ids]).catch(() => {});
    const volumes = (await docker(["volume", "ls", ...filter, "--format", "{{.Name}}"])).split("\n").filter(Boolean);
    if (volumes.length > 0) await docker(["volume", "rm", "--force", ...volumes]).catch(() => {});
    for (const name of watched) if (await volume(name)) await docker(["volume", "rm", "--force", name]).catch(() => {});
  };
  return { name: "real Docker", options: { docker: front.program, daemonPath, daemonCache: join(dir, "cache") }, front, left, volume, destroyed, cleanup };
}

/** The fake Docker host (computer/test/fake-docker.mjs) behind the wrapper: its containers and volumes are its state files. */
function fakeHost(dir, runId) {
  const fake = fakeDocker({ daemonCache: ownedDirectory(), settleMs: 1_000, settleQuietMs: 200 });
  const front = wrapper(dir, fake.program);
  const state = dirname(fake.options.daemonPath);
  const read = (file) => (existsSync(join(state, file)) ? JSON.parse(readFileSync(join(state, file), "utf8")) : []);
  const left = async () => {
    const containers = read("containers.json").filter((one) => one.Config?.Labels?.["agentrun.run"] === runId).map((one) => `${one.Name.slice(1)}@${one.Config.Labels["agentrun.epoch"]}`);
    const volumes = read("volumes.json").filter((one) => one.Labels?.["agentrun.run"] === runId).map((one) => `${one.Name} (volume)@${one.Labels["agentrun.epoch"]}`);
    return [...containers, ...volumes].sort();
  };
  const cleanup = async () => {
    front.killHeld();
    front.letGo();
  };
  const volume = async (name) => read("volumes.json").some((one) => one.Name === name);
  return { name: "fake Docker", options: { ...fake.options, docker: front.program }, front, left, volume, destroyed: () => [], cleanup };
}

const HOSTS = [
  { name: "fake Docker", make: fakeHost, skip: false },
  { name: "real Docker", make: realHost, skip: NO_DOCKER },
];

/** The real provider over `options`, its image step answering the base image the host has (the recipe's build is not
 *  this test's), or failing when `prepare` says so; every other call its own. */
const provided = (options, prepare = "ok") => {
  const provider = new DockerProvider(options);
  return new Proxy(provider, {
    get(target, key) {
      if (key === "prepareImage") return async () => (prepare === "fail" ? { ok: false, error: { code: "unavailable", message: "the image could not be had" } } : { ok: true, value: BASE });
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

/** `store` whose renews and claims throw while `cut.on`, as a store that stops answering one runner: its claims run
 *  out, and it takes no run again (a claim it could make would lapse too, one more lost runner on the run's turn). */
const renewsCut = (store, cut) =>
  new Proxy(store, {
    get(target, key) {
      if (key === "renewMany" || key === "claim") return async (...args) => {
        if (cut.on) throw new Error(`the store did not answer the ${key === "claim" ? "claim" : "renew"}`);
        return target[key](...args);
      };
      if (key === "runs") return new Proxy(target.runs, {
        get(runs, at) {
          if (at === "claimMany") return async (...args) => {
            if (cut.on) throw new Error("the store did not answer the claim");
            return runs.claimMany(...args);
          };
          const value = Reflect.get(runs, at, runs);
          return typeof value === "function" ? value.bind(runs) : value;
        },
      });
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

/** The final write lands before the renewal reaches the store, but the renewal's reply arrives first. */
function endReplyAfterRenew(t) {
  const fenced = Promise.withResolvers();
  let stored = false;
  t.after(() => fenced.resolve());
  return (store) => new Proxy(store, {
    get(target, key) {
      if (key === "renewMany") return async (...args) => {
        const renewed = await target.renewMany(...args);
        if (stored && renewed.some((result) => result.kind === "fenced")) fenced.resolve();
        return renewed;
      };
      if (key === "journal") return (claim) => {
        const journal = target.journal(claim);
        return new Proxy(journal, {
          get(journal, method) {
            if (method === "commit") return async (batches, ...args) => {
              const result = await journal.commit(batches, ...args);
              if (batches.slice(0, result.stored).some((batch) => batch.some((write) => write.value?.kind === "agentrun.end"))) {
                stored = true;
                await fenced.promise;
                await new Promise(setImmediate);
              }
              return result;
            };
            const value = Reflect.get(journal, method, journal);
            return typeof value === "function" ? value.bind(journal) : value;
          },
        });
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function opened(t, hostOf) {
  const runId = `run-${randomBytes(6).toString("hex")}`;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-end-teardown-"));
  const data = join(dir, "data");
  mkdirSync(data);
  const host = hostOf(dir, runId);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  const stores = [server];
  const runners = [];
  const runs = runsOfLoops();
  /** The model requests left hanging: cut at the test's end. */
  const cuts = [];
  t.after(async () => {
    for (const cut of cuts) cut();
    await host.cleanup();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      for (const store of stores.reverse()) await store.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // Its bash is what makes its sandbox, behind an allowlist: at the run's first call of it, with its egress proxy first.
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash"], computer: { kind: "sandbox", provider: "docker" } } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  /** Each `ended` the runners said, with what carried the run's label then. */
  const ended = [];
  const logged = [];
  /** A model whose first request answers by `first`, and every later one never answers (cut at the test's end). */
  const hangingAfter = (first) => {
    let requests = 0;
    return async (url, init = {}) => {
      requests += 1;
      if (first && requests === 1) return first(url, init);
      return await new Promise((_resolve, reject) => {
        const cut = () => reject(Object.assign(new Error("the request was cut"), { name: "AbortError" }));
        cuts.push(cut);
        init.signal?.addEventListener("abort", cut, { once: true });
      });
    };
  };
  /** Runner `name`: its model `fetch`, its provider's image step `prepare`, `wrap` over its store, and its run end's
   *  bound on the computers (`endMs`, the default's when undefined). */
  const start = async (name, { fetch = DONE(), prepare = "ok", wrap = (store) => store, endMs, onEvent } = {}) => {
    const own = await openSqliteStore({ dataDir: data, role: "runner" });
    stores.push(own);
    const store = wrap(own);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const computerDeps = { kinds: KINDS, providers: { docker: () => provided(host.options, prepare) }, spec: () => ({ image: BASE, lifetimeMs: 600_000, network: { allow: ["example.com"] } }), check: { readBackOf } };
    const deps = { env: {}, data, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
    const createLoop = createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(launch, run, deps, claim));
    const runner = startRunner({
      store, name, ...TIMING, createLoop: runs.of(createLoop),
      runEnded: runEndComputers({ store, computers: computerDeps, log: (line) => logged.push(line), retryMs: 50, ...(endMs === undefined ? {} : { timeoutMs: endMs }) }),
      onEvent: (event) => {
        if (event.type === "ended") ended.push({ status: event.status, at: Date.now(), left: host.left() });
        onEvent?.(event);
      },
    });
    runners.push(runner);
    return runner;
  };
  /** Runner `name` takes the run and starts its sandbox at its first bash; it waits until that create is held at its
   *  computer's docker run (its egress proxy up, its computer never run). */
  const heldAt = async (name, options = {}) => {
    const before = host.front.heldPids().length;
    const runner = await start(name, { fetch: hangingAfter(BASHES()), ...options });
    await until(() => host.front.heldPids().length > before, `${name}'s create reached its computer's docker run`);
    return runner;
  };
  /** Runner `name` held there, then killed: nothing of its claim is stopped or let go. */
  const lose = async (name) => (await heldAt(name)).kill();
  /** The run's end as the runners said it: its status, and what carried the run's label then. */
  const theEnd = async () => {
    const end = await until(() => ended[0], "the runner says the run ended");
    const { summary } = await server.runs.get(runId);
    return { ...end, left: await end.left, summary };
  };
  /** The run's proxies left now, by epoch. */
  const proxies = async () => (await host.left()).filter((one) => !one.includes("(volume)")).map((one) => one.split("@")[1]).sort();
  /** ms from the run's terminal state (its row's endedAt) to its last container's removal (Docker's events), said. */
  const teardown = async (end) => {
    if (host.name !== "real Docker") return;
    const row = await server.runs.get(runId);
    await wait(500);
    const last = Math.max(...host.destroyed());
    t.diagnostic(`TEARDOWN_MS end=${end} ms=${last - row.endedAt} removals=${host.destroyed().length}`);
  };
  return { runId, server, host, start, heldAt, lose, theEnd, proxies, teardown, hangingAfter, logged };
}

for (const { name: hostName, make, skip } of HOSTS) {
  const opts = { timeout: 180_000, skip };

  test(`${hostName}: a run the resume limit fails after three runners were killed mid-create leaves no container of any epoch`, opts, async (t) => {
    const run = await opened(t, make);
    for (const name of ["runner-a", "runner-b", "runner-c"]) await run.lose(name);
    await run.start("runner-d");
    const end = await run.theEnd();
    assert.equal(end.status, "failed");
    assert.match(String((await run.server.runs.get(run.runId)).summary), /lost its runner 3 times in a row/);
    assert.deepEqual(end.left, [], `no container or volume of the run is left once its end is said; logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("lost-too-often");
  });

  test(`${hostName}: a run completed by the claim after a runner killed mid-create leaves that claim's egress proxy behind none`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    assert.deepEqual(await run.proxies(), ["1"], "the killed claim left its proxy with no computer");
    await run.start("runner-b", { fetch: DONE() });
    const end = await run.theEnd();
    assert.equal(end.status, "ended", `its summary: ${end.summary}`);
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("completed");
  });

  test(`${hostName}: a run failed by the claim after a runner killed mid-create (its image fails) leaves no container`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    const lost = [];
    await run.start("runner-b", {
      fetch: BASHES(),
      prepare: "fail",
      wrap: endReplyAfterRenew(t),
      onEvent: (event) => { if (event.type === "claim-lost") lost.push(event.why); },
    });
    const end = await run.theEnd();
    assert.equal(end.status, "failed");
    assert.match(end.summary, /^computer_unavailable: Docker could not start a sandbox computer/);
    assert.deepEqual(lost, []);
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("failed");
  });

  test(`${hostName}: a run whose resumed claim's sweep of the killed claim's parts failed once is handed back, and the next claim finishes it with no container left`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    // The next claim's start lets go of the earlier claims' computers and parts before its own: its sweep fails once, a
    // refused start, so the claim hands the run back and the claim after it sweeps and finishes the turn.
    run.host.front.failSweeps(1);
    await run.start("runner-b", { fetch: DONE() });
    const end = await run.theEnd();
    assert.equal(end.status, "ended", `its summary: ${end.summary}`);
    assert.equal(run.host.front.sweepsLeft(), 0, "the claim's sweep failed");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("completed (its first resumed claim's sweep failed)");
  });

  test(`${hostName}: a run failed once every resumed claim's sweep of the killed claim's parts failed leaves no container once its end is said`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    // Each resumed claim's sweep fails, so each hands the run back, until the refusals pass the turn's budget and the
    // last claim fails the run: the run's end is the one left to remove them.
    run.host.front.failSweeps(4);
    await run.start("runner-b", { fetch: DONE() });
    const end = await run.theEnd();
    assert.equal(end.status, "failed");
    assert.match(end.summary, /^computer_unavailable: /);
    assert.equal(run.host.front.sweepsLeft(), 0, "every resumed claim's sweep failed");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("failed (its claims' sweeps failed)");
  });

  test(`${hostName}: a run cancelled through its loop after a runner killed mid-create leaves no container`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    await run.start("runner-b", { fetch: run.hangingAfter(undefined) });
    await until(async () => (await run.server.runs.get(run.runId)).epoch >= 2, "runner-b took the run");
    await wait(300);
    await sendCommand(run.server, run.runId, { kind: "cancel", body: {} });
    const end = await run.theEnd();
    assert.equal(end.status, "cancelled");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("cancelled (loop)");
  });

  test(`${hostName}: a run cancelled by a claim that only ends it (its end retried, no loop) after a runner killed mid-create leaves no container`, opts, async (t) => {
    const run = await opened(t, make);
    await run.lose("runner-a");
    await sendCommand(run.server, run.runId, { kind: "cancel", body: {} });
    const [cancel] = (await run.server.commands(run.runId, 0)).filter((row) => row.kind === "cancel");
    // A claim whose stopped end was refused once: its cancel row has a try, and the run is given back running.
    const refused = await until(() => run.server.claim(run.runId, "runner-x"), "runner-a's lease ran out");
    assert.equal(await run.server.retry(refused, cancel.id), 1);
    await run.server.release(refused, { state: "running" });
    await run.start("runner-b", { fetch: BASHES() });
    const end = await run.theEnd();
    assert.equal(end.status, "cancelled");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("cancelled (no loop)");
  });

  test(`${hostName}: a run whose first runner lost its lease mid-create but lives on, completed by the next claim, leaves no container once that create is done`, opts, async (t) => {
    const run = await opened(t, make);
    const cut = { on: false };
    await run.heldAt("runner-a", { wrap: (store) => renewsCut(store, cut) });
    cut.on = true;
    await run.start("runner-b", { fetch: DONE() });
    const end = await run.theEnd();
    assert.equal(end.status, "ended", `its summary: ${end.summary}`);
    // runner-a's create goes on to Docker now, its claim long lost: whatever it makes is gone once it is done.
    run.host.front.letGo();
    await until(() => run.host.front.settled(), "runner-a's held create went on");
    await wait(3_000);
    assert.deepEqual(await run.host.left(), [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("lease lost");
  });

  test(`${hostName}: a run whose first runner lost its lease mid-create and could not remove its own proxy (one docker rm failed), completed by the next claim, leaves no container once its end is said`, opts, async (t) => {
    const run = await opened(t, make);
    const cut = { on: false };
    await run.heldAt("runner-a", { wrap: (store) => renewsCut(store, cut) });
    // runner-a's claim runs out and its create is cut off; its own removal of its proxy is the rm that fails.
    run.host.front.failNextRm();
    cut.on = true;
    await until(() => run.host.front.settled() && run.host.front.rmFailed(), "runner-a's lost claim cut off its held create, and its removal of its proxy failed");
    await run.start("runner-b", { fetch: DONE() });
    const end = await run.theEnd();
    assert.equal(end.status, "ended", `its summary: ${end.summary}`);
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("lease lost (its create's removal failed)");
  });

  test(`${hostName}: a runner killed mid-create whose docker run lands after the next claim began (its proxy and volume swept by then), completed by that claim, leaves no container and no volume of its computer's`, opts, async (t) => {
    const run = await opened(t, make);
    // runner-a dies held at its computer's docker run; that docker process lives on, as a CLI outlives its runner.
    await run.lose("runner-a");
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    let asked = false;
    const done = DONE();
    await run.start("runner-b", { fetch: async (url, init) => ((asked = true), await gate, done(url, init)) });
    await until(() => asked, "runner-b's claim began and asked its model");
    // runner-a's docker run lands now: Docker makes its computer, and a volume for its mount where none is left.
    run.host.front.letGo();
    await until(() => run.host.front.settled(), "runner-a's docker run landed");
    const computer = (await run.host.left()).map((one) => one.split("@")[0]).find((name) => /^computer-[0-9a-f]{12}$/.test(name));
    assert.ok(computer, `runner-a's computer was made: ${JSON.stringify(await run.host.left())}`);
    assert.equal(await run.host.volume(`${computer}-egress`), true, "Docker made a volume of its proxy's name for the computer's mount");
    assert.ok((await run.host.left()).includes(`${computer}-egress (volume)@1`), `the volume Docker made carries the mount's labels, the run's and runner-a's epoch among them: ${JSON.stringify(await run.host.left())}`);
    open();
    const end = await run.theEnd();
    assert.equal(end.status, "ended", `its summary: ${end.summary}`);
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    // The computer's delete removes that volume, whichever delete it is: the run's end's, or (here, where runner-a's create
    // goes on in this process past its kill) that create's own, which finds the computer's proxy gone. The end can see the
    // computer gone while the create's delete is still at the volume, so the volume is looked for until that delete is done.
    await until(async () => !(await run.host.volume(`${computer}-egress`)), "no volume of the computer's proxy's name is left, labelled or not", 15_000);
    await run.teardown("killed mid-create, its docker run landing late");
  });

  test(`${hostName}: a run cancelled at its first claim while that claim's create is held leaves no container once its end is said`, opts, async (t) => {
    const run = await opened(t, make);
    await run.heldAt("runner-a");
    await sendCommand(run.server, run.runId, { kind: "cancel", body: {} });
    const end = await run.theEnd();
    assert.equal(end.status, "cancelled");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("cancelled (epoch 1)");
  });

  test(`${hostName}: a run cancelled at its first claim whose create could not remove its own proxy (one docker rm failed) leaves no container once its end is said`, opts, async (t) => {
    const run = await opened(t, make);
    await run.heldAt("runner-a");
    // The cut-off create's own removal of its proxy is that rm: it fails, and the run's end is all that is left to do it.
    run.host.front.failNextRm();
    await sendCommand(run.server, run.runId, { kind: "cancel", body: {} });
    const end = await run.theEnd();
    assert.equal(end.status, "cancelled");
    assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
    await run.teardown("cancelled (epoch 1, its create's removal failed)");
  });
}

// The run's end when its sweep of what the claims left fails: the release is incomplete, so the end asks again within
// its bound (the fake host alone: the failures are the wrapper's, whatever the daemon).
const [FAKE] = HOSTS;

/** The run cancelled at its first claim (no claim before it, so no claim's start sweeps), its create held and cut off
 *  there with its own removal of its proxy failing: the run's end is all that is left to remove it. */
const cancelledLeavingItsProxy = async (run, options = {}) => {
  await run.heldAt("runner-a", options);
  run.host.front.failNextRm();
  await sendCommand(run.server, run.runId, { kind: "cancel", body: {} });
};

test("fake Docker: a run's end whose leftover sweep fails twice asks again within its bound and removes the cut-off create's proxy", { timeout: 180_000 }, async (t) => {
  const run = await opened(t, FAKE.make);
  run.host.front.failSweeps(2);
  await cancelledLeavingItsProxy(run);
  const end = await run.theEnd();
  assert.equal(end.status, "cancelled");
  assert.equal(run.host.front.sweepsLeft(), 0, "both failing sweeps were asked");
  assert.deepEqual(end.left, [], `logged: ${JSON.stringify(run.logged)}`);
  assert.ok(run.logged.some((line) => /is over: removed what its claims left with no computer on docker, computer-[0-9a-f]{12}-egress\b/.test(line)), `logged: ${JSON.stringify(run.logged)}`);
});

test("fake Docker: a run's end whose leftover sweep fails until its bound says so in the log, and the run's end stands", { timeout: 180_000 }, async (t) => {
  const run = await opened(t, FAKE.make);
  run.host.front.failSweeps(1_000_000);
  await cancelledLeavingItsProxy(run, { endMs: 1_500 });
  const end = await run.theEnd();
  assert.equal(end.status, "cancelled");
  assert.ok(run.host.front.sweepsLeft() < 1_000_000 - 1, "the sweep was asked more than once");
  assert.ok(run.logged.some((line) => /its computers could not be let go: on docker, .*is incomplete: .*could not remove what its claims left behind: .*the list failed.* \(asked until its bound\)$/.test(line)), `logged: ${JSON.stringify(run.logged)}`);
  assert.deepEqual(await run.proxies(), ["1"], "the cut-off create's proxy is left, said, for the janitor");
});
