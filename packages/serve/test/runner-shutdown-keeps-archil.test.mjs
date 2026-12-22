// A runner's close whose drain ran out keeps the run's sandbox on an Archil disk: the park writes the run's folder and its
// record after the run's signal is aborted, so the claim's keys stay until the claim's release, and never past the
// close's window. The disk here asks for its key at every call, as Archil's does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { mode2Run, RUN } from "./fixtures/mode2-mounted-run.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { readKept } = await import("../dist/workspace/computer-kept.js");

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** Whether the disk's key can still be asked for. */
const keyNow = (state) => {
  try {
    state.key();
    return "held";
  } catch (error) {
    assert.match(error.message, /keys were released/);
    return "released";
  }
};

/** `loop` whose claim never settles: a claim's release that never returns. */
const neverSettles = (loop) => new Proxy(loop, { get: (target, key) => (key === "start" ? (...given) => target.start(...given).then(() => new Promise(() => {})) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });

/** A run whose model has used its sandbox once and is in its next request, on runner-a; `disk.hang` leaves every later
 *  write to the disk unanswered. */
async function running(t, { wrap = (loop) => loop, onEvent } = {}) {
  t.after(closeOpenSessions);
  const state = { hang: false, hung: 0, inFlight: false, key: undefined, fenced: false };
  const inner = new FakeArchilDisk();
  const disk = new Proxy(inner, {
    get(target, name) {
      const found = Reflect.get(target, name, target);
      if (typeof found !== "function") return found;
      if (found.constructor.name !== "AsyncFunction") return found.bind(target);
      return async (...args) => {
        state.key();
        if (state.hang && name === "putObject") {
          state.hung++;
          return new Promise(() => {});
        }
        return found.apply(target, args);
      };
    },
  });
  const run = await mode2Run(t, { disk, synced: true, deps: { makeArchilDisk: (options) => ((state.key = options.key), disk) } });
  const first = scriptedOrigin([{ call: "read", args: { path: "notes.md" } }], []);
  let asked = 0;
  const fetch = (url, init) => {
    if (asked++ === 0) return first(url, init);
    state.inFlight = true;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const deps = { ...run.deps, routeOf: async () => route };
  const { store } = deps;
  const loop = createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: () => createAdapterLoop((claim, given) => adapterRunSpecFromLaunch(launch, given, deps, claim)) });
  // With a first message: a pi run on a sandbox started with none waits for a terminal to send it.
  let launch;
  // `state.fenced`: the store answers every later renewal as it does once another claim took the run.
  const renewed = new Proxy(store, { get: (target, key) => (key === "renewMany" ? async (claims, options) => (state.fenced ? claims.map(() => ({ kind: "fenced" })) : target.renewMany(claims, options)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  const runner = startRunner({ ...(onEvent ? { onEvent } : {}), store: renewed, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 12_000, stopMarginMs: 2_000, renewEveryMs: 3_000, drainMs: 0, createLoop: (made) => { launch = { ...made, input: { content: "Read notes.md." } }; return wrap(loop(made)); } });
  t.after(() => runner.close().catch(() => {}));
  await until(() => state.inFlight && run.mounts.length === 1, "the turn in flight on its sandbox");
  return { run, state, store, runner, claimGone: () => launch.claimGone };
}

test("a runner's close whose drain ran out keeps the run's sandbox on its Archil disk, and the disk's key goes with the claim", { timeout: 120_000 }, async (t) => {
  const { state, store, runner } = await running(t);
  await runner.close();
  assert.equal((await readKept(store.settings, RUN))?.kind, "sandbox", "kept for the next claim");
  assert.throws(() => state.key(), /keys were released/, "no key outlives the close");
});

test("a park that never answers holds the disk's key no longer than the close's window", { timeout: 120_000 }, async (t) => {
  const { state, runner } = await running(t);
  state.hang = true;
  await runner.close();
  assert.ok(state.hung > 0, "the park was writing when the window ended");
  assert.throws(() => state.key(), /keys were released/);
});

test("a claim whose release has not returned at the close's window is told its keys go", { timeout: 120_000 }, async (t) => {
  const { runner, claimGone } = await running(t, { wrap: neverSettles });
  assert.equal(claimGone().aborted, false);
  await runner.close();
  assert.equal(claimGone().aborted, true);
});

test("a claim lost after the close's abort drops the kept keys at once, not at the window's end", { timeout: 120_000 }, async (t) => {
  let atLoss;
  let state;
  // Read right after the loss is said, in the same turn of the loop: nothing later, the window's end included, has run.
  const onEvent = (event) => {
    if (event.type === "claim-lost") queueMicrotask(() => (atLoss = keyNow(state)));
  };
  const made = await running(t, { onEvent });
  state = made.state;
  state.hang = true;
  const closing = made.runner.close();
  await until(() => state.hung > 0, "the park writing");
  assert.equal(keyNow(state), "held", "the close's own abort keeps the keys for the park");
  state.fenced = true;
  await until(() => atLoss !== undefined, "the claim lost");
  assert.equal(atLoss, "released");
  await closing;
});
