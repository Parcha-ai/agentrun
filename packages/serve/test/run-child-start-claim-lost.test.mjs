// A claim lost while its run's start is still on its way to the run's process (run-child-host.ts childLoop start): the
// start goes no further. No process is spawned for a claim this runner no longer holds, and nothing is written for it: no
// release and no hand-back from a runner whose claim is fenced. The run's row stays as the lost claim left it, for the
// lease to settle.
//
// The loss is the runner's own (runner.ts loseClaim): the claim's deadline passes with no renew, on a clock the test moves,
// while the start waits at one of three points: its own read of the run's launch (before its keys and its slot, where a
// slow store held it), its tracing (after its keys, its slot and its viewer, before its inputs), or its inputs' read of
// the server's Archil settings (its Workspace's open, the last wait before its spawn). Runs on SQLite, and on Postgres
// with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeClock, release, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { ARCHIL_SETTINGS_KEY } = await import("../dist/archil-settings.js");

const LEASE_MS = 30_000;

/** A runner whose one claim's start waits `at` its reads, its tracing or its inputs until the claim is lost; what it did
 *  meanwhile. */
async function lostDuring(t, at) {
  const s = await stores();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-start-lost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // What a spawn would leave: the run's process writes this file as its first line, and exits.
  const spawned = join(dir, "spawned");
  await s.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });

  let lost;
  const claimLost = new Promise((resolve) => (lost = resolve));
  let waiting;
  const atWait = new Promise((resolve) => (waiting = resolve));
  // The start's own read of the run's launch (the second: the dispatch reads it first, to pick the run's harness).
  let launches = 0;
  const inner = s.runners[0];
  const runs = new Proxy(inner.runs, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "launch" && at === "reads") {
        return async (...args) => {
          if (++launches === 2) {
            waiting();
            await claimLost;
          }
          return value.apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // The inputs' read of the server's Archil settings (archil-settings.ts loadArchilSettings), once the start's scratch is
  // laid: its runner.scratch step said, so no earlier read of the same row waits.
  const lines = [];
  const settings = new Proxy(inner.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "get" && at === "inputs") {
        return async (...args) => {
          if (args[0] === ARCHIL_SETTINGS_KEY && lines.some((line) => /step=runner\.scratch\b/.test(line))) {
            waiting();
            await claimLost;
          }
          return value.apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === "runs") return runs;
      if (key === "settings") return settings;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // The start's tracing, read after its keys, its slot and its viewer (the start waits on it once its runner.viewer step is
  // said): none, once the claim is lost.
  const tracing = at === "tracing" ? claimLost.then(() => undefined) : Promise.resolve(undefined);

  const starts = [];
  const loops = childLoops({
    deps: { store, data: join(dir, "data"), sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } },
    isolation: { kind: "process", why: "a test's runner" },
    log: (line) => {
      lines.push(line);
      if (at === "tracing" && /step=runner\.viewer\b/.test(line)) waiting();
    },
    subreaper: false,
    tracing,
    argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(spawned)}, "")`],
  });
  const createLoop = (deps) => {
    const loop = loops(deps);
    const start = loop.start.bind(loop);
    loop.start = (claim) => {
      const started = start(claim);
      starts.push(started.then((end) => end, (error) => ({ threw: error.message })));
      return started;
    };
    return loop;
  };
  const clock = fakeClock();
  const events = [];
  // One poll (the run is queued already), no renew before the test ends (20 s): the claim's deadline is the test's to pass.
  const runner = startRunner({ store, createLoop, name: "r1", clock, leaseMs: LEASE_MS, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 600_000, onEvent: (event) => {
    events.push(event);
    if (event.type === "claim-lost") lost();
  } });
  t.after(async () => {
    lost();
    await runner.close();
    await release(s);
  });

  await atWait;
  // To the claim's deadline, on time, with no renew: the runner loses the claim (not-renewed), and the start goes on.
  clock.toNext();
  await until(() => events.some((event) => event.type === "claim-lost"), "the claim lost", 10_000);
  await until(() => starts.length === 1, "the start began", 10_000);
  const end = await starts[0];
  return { end, spawned: existsSync(spawned), lines, events, row: await s.server.runs.get("run-1") };
}

for (const at of ["reads", "tracing", "inputs"]) {
  test(`a claim lost between its claim and its process's spawn (at the start's ${at}): no process is spawned, and the fenced runner writes nothing for it`, { timeout: 60_000 }, async (t) => {
    const { end, spawned, lines, events, row } = await lostDuring(t, at);
    assert.deepEqual(end, { state: "interrupted" }, "the start ends interrupted, its claim gone");
    assert.equal(spawned, false, "no process was spawned for the lost claim");
    assert.deepEqual(lines.filter((line) => /step=child\.spawn\b/.test(line)), [], "no spawn step");
    assert.ok(lines.some((line) => line.includes("run run-1: its claim was let go before")), `the start says why it stopped: ${lines.join("\n")}`);
    assert.deepEqual(events.filter((event) => event.type === "released" || event.type === "handed-back").map((event) => event.type), [], "nothing released or handed back by the fenced runner");
    assert.equal(row.runner, "r1", "the run's row is left as the lost claim had it: no write from the runner that lost it");
    assert.equal(row.state, "running");
  });
}
