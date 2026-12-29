// Shared helpers for the trigger-engine test suites.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { mintSecret } from "../dist/standard-webhooks.js";
import { Triggers } from "../dist/triggers.js";
import { armed as armedBy, fakeClock } from "./trigger-support.mjs";

/** A promise and its settle functions, for a dependency the test holds open. */
export function held() {
  let resolve, reject;
  const promise = new Promise((ok, no) => ((resolve = ok), (reject = no)));
  return { promise, resolve, reject };
}

/** `store` with each method named in `triggers` (or `agents`) going through the test's hand on it: `hand(call, ...args)`
 *  in the method's place, `call()` the store's own method on those args. */
export function through(store, { triggers = {}, agents } = {}) {
  const wrap = (target, hands) => new Proxy(target, {
    get(on, name) {
      const value = Reflect.get(on, name, on);
      if (typeof value !== "function") return value;
      const hand = hands[name];
      return hand ? (...args) => hand(() => value.apply(on, args), ...args) : value.bind(on);
    },
  });
  return { ...store, triggers: wrap(store.triggers, triggers), ...(agents ? { agents: wrap(store.agents, agents) } : {}), runs: store.runs };
}

/** The store's triggers with its next `gate.settle` settle calls failing, as a store that does not answer. */
function failing(store, gate) {
  return through(store, {
    triggers: {
      settle: (write) => {
        if (gate.settle <= 0) return write();
        gate.settle -= 1;
        return Promise.reject(new Error("the store did not answer"));
      },
    },
  });
}

/** Helpers built on a test file's own `storeOn` import (so Postgres discovery sees the test file). */
export function overStore(storeOn) {
  /** The store the engines of one test share (a restart's engine opens on it), on the clock of the engine started last. */
  async function shared(t, at) {
    const clocks = { current: fakeClock(at) };
    const opened = await storeOn(t, { clock: { get now() { return clocks.current.now(); } } });
    for (const agent of ["a", "b"]) await opened.store.agents.create({ id: agent, name: agent }, { id: `rev-${agent}`, kind: "agentic", body: {} });
    return { ...opened, clocks };
  }

  /** An engine on `on`'s store (a new store when none), started; its start dep puts the run in the store as the run port
   *  does (store.triggers.fire), so a firing names a run that is there. */
  async function engine(t, deps, { on, at = "2026-06-01T00:00:00Z", gate } = {}) {
    const opened = on ?? (await shared(t, at));
    const clock = fakeClock(at);
    opened.clocks.current = clock;
    const store = gate ? failing(opened.store, gate) : opened.store;
    const start = deps.start ?? (async () => ({ run_id: "run-1" }));
    const triggers = new Triggers({
      store,
      targetIssues: async () => [],
      statusOf: async () => null,
      runOf: async () => null,
      notify: () => "queued",
      say: () => {},
      settings: () => ({ mint: () => "unused", remove: () => {} }),
      message: async () => undefined,
      clock,
      ...deps,
      start: async (target, input, origin, from) => {
        const answer = await start(target, input, origin, from);
        if (!(await opened.store.runs.get(answer.run_id))) await opened.store.triggers.fire({ triggerId: origin.id, key: origin.firing_key }, { id: answer.run_id, agentId: target.agent_id, revisionId: `rev-${target.agent_id}` });
        return answer;
      },
    });
    t.after(() => triggers.close());
    await triggers.start();
    return { ...opened, store: opened.store, clock, triggers };
  }

  return { shared, engine };
}

export const body = (source) => ({ name: "nightly", source: { kind: "schedule", ...source }, target: { kind: "start_run", agent_id: "a", input: { content: "Hello." }, max_cost_usd: 0.5 } });
export const toRun9 = { kind: "message_run", run_id: "run-9", input: { content: "Hello." } };
/** Run-9, the message_run targets' run. */
export const run9 = (store) => store.runs.create({ id: "run-9", agentId: "a", revisionId: "rev-a" });

/** Until `check()` is truthy, for at most 10 s. */
export async function until(check, what) {
  for (const end = Date.now() + 10_000; !(await check()); await sleep(10)) assert.ok(Date.now() < end, `waited for ${what}`);
}
/** trigger-support's armed, for a time as the API writes it. */
export const armed = (clock, at) => armedBy(clock, Date.parse(at));

export const hookBody = { name: "inbox", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "a", input: { content: "Hi." }, max_cost_usd: 0.5 } };

/** A host's launch hook on 127.0.0.1 that answers a POST only when the test does: each POST's response, in order, in
 *  `open`. Each POST's bound is a signal the test holds (`bounds`, in order), so a hook left unanswered fails its try
 *  when the test cuts it, never on the wall clock. `launchHook` is the setting for an engine. */
export async function heldHost(t) {
  const open = [];
  const host = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST") return void res.writeHead(404).end();
    req.on("end", () => open.push(res));
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    host.closeAllConnections();
    host.close(() => resolve());
  }));
  const bounds = [];
  const bound = () => {
    const cut = new AbortController();
    bounds.push(cut);
    return cut.signal;
  };
  return { open, bounds, launchHook: { url: `http://127.0.0.1:${host.address().port}/agentrun/firings`, secret: mintSecret(), timeoutMs: 300, bound } };
}
/** The host's start of firing `key`, as the API's: its run `runId` written under the firing's key, the firing started
 *  with it in the same write. */
export const hostRun = (store, key, runId) => async (handed) => {
  assert.equal(handed.key, key);
  await store.runs.create({ id: runId, agentId: "a", revisionId: "rev-a", origin: { key }, firing: { triggerId: handed.trigger.id, key, admittedAt: handed.admittedAt } });
  return { run_id: runId };
};

/** The host's start of firing `key`, its run written only once the test lets it go (`writing.resolve()`): `entered`
 *  reads true once the start is writing, its room checked and held. */
export function heldStart(triggers, store, id, key, runId) {
  const writing = held();
  const at = { entered: false };
  const done = triggers.handedStart({ trigger_id: id, firing_id: key }, "a", async (handed) => {
    at.entered = true;
    await writing.promise;
    return hostRun(store, key, runId)(handed);
  });
  return { done, writing, get entered() { return at.entered; } };
}

/** The server's reads of a run, over store `on`: its run under a firing's key (runOfOrigin) and a run's state. When
 *  `gate.next` is set, the next lookup under a key waits for it (`gate.entered` once it does), then reads the store. */
export function storeReads(on, gate = {}) {
  return {
    runOf: async (key) => {
      const wait = gate.next;
      if (wait) {
        gate.next = null;
        gate.entered = true;
        await wait.promise;
      }
      const found = await on.store.runOfOrigin(key);
      return found ? { run_id: found.runId } : null;
    },
    statusOf: async (id) => (await on.store.runs.get(id))?.state ?? null,
  };
}

/** `store` with each of its firing writes going through `settle(write, change)`: the test's hold on it. */
export function settledThrough(store, settle) {
  return through(store, { triggers: { settle: (write, id, key, change) => settle(write, change) } });
}
