// A store with one queued run and a runner whose Pi adapter plays a script (runner/adapter-loop.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteStore } from "../dist/store/index.js";
import { startRunner } from "../dist/runner/runner.js";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { STEADY_LEASE } from "./runner-support.mjs";

/** The input a B run's loop sends (conformance-pi-adapter's piAdapterSpec) and its request id (runner/loop.ts). */
export const INPUT = "Follow the script.";

export const SCRIPT = [{ call: "read" }, { say: "done" }];

export const RUN = "run-1";
// Every live test runs one runner that is never meant to lose its claim: the sweep's steady lease (runner-support.mjs).
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
export const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(10);
  }
}

/** A store with one queued run; `run(script)` starts a runner whose pi loops play `script`. */
export async function liveWorld(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-live-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Live" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" });
  const tools = suiteTools();
  const run = async (script, options = {}) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
    // `options.subject`: a conformance subject's loops instead of pi's (the reference loop writes a CLI run's entries).
    const setup = { script, tools: tools.tools, hooks: options.hooks ?? quiet };
    // `options.deny`: the loop's gate refuses every call (none runs).
    const spec = options.deny ? async (claim, run) => ({ ...(await piAdapterSpec(setup)(claim, run)), gate: () => "deny" }) : piAdapterSpec(setup);
    const inner = options.subject ? options.subject.createLoop(setup) : createAdapterLoop(spec);
    closers.push(closeOpenSessions);
    // `options.journal` wraps the run's journal as the loop sees it (a slow store that makes pi group its commits).
    const wrapped = (deps) => inner(options.journal ? { ...deps, journal: (claim) => options.journal(deps.journal(claim)) } : deps);
    // `options.live`: the runner's held states go to run_live, one store write per tick for all its loops.
    let createLoop = wrapped;
    if (options.live) {
      const { withLiveTicker } = await import("../dist/runner/live-ticker.js");
      const ticker = withLiveTicker(store, wrapped, options.live);
      createLoop = ticker.createLoop;
      closers.push(() => ticker.close());
    }
    // The runner's own live ticker off: these cases wrap their loops in one of their own (options.live), or want none.
    const runner = startRunner({ store, createLoop, live: false, name: "runner-a", ...TIMING });
    closers.push(async () => {
      await runner.close();
      await store.close().catch(() => {});
    });
    return runner;
  };
  const row = async () => (await server.runs.get(RUN));
  const ended = (state = "ended") => until(async () => {
    const now = await row();
    return now.state === state && now.runner === null && now;
  }, `the run ${state} and released`);
  return { dir, server, run, row, ended, tools };
}
