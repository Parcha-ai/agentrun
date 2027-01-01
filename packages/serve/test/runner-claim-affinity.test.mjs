// A parked run's kept computer survives a resume while the runner that kept it is alive: that runner alone claims the
// run, and the same machine comes back. Once that runner is stale (no word of it for RUNNER_STALE_MS) any runner
// claims it, starts a new machine, and the run says in words that the kept one was lost with its runner. Once that runner
// refuses claims but is still there, any runner claims it too, and puts the kept row back as it read it when it can't
// reach the machine, so the runner that kept it still ends it at its time; that claim's own park later never writes over
// that row (it keeps nothing, and its own machine goes as at a run's end), and that runner never takes its machine back as
// the run's. A runner that
// may not claim the run claims nothing and moves nothing (no claim-and-give-back), at its usual poll. A single runner
// is unchanged. The store's own rule, on both dialects, is store-claim-affinity.test.mjs; the janitor's,
// workspace-computer-kept.test.mjs.
//
// The runner, the pi spec and the adapter loop as they really run (runner-park-keeps-computer.test.mjs), with the
// server's store and each runner's store on one clock the test can move (adapter-pi-cap-raise-crash.test.mjs): kill()
// leaves a runner's word to go stale, as a crash does. Each host has a vendor of its own (`hosts.a`, `hosts.b`): a
// machine A made is one B's provider cannot find, as a Docker container on A's engine or a dial machine whose socket is
// in A's hub. --faux's desktop is declared a dial provider here (PINNED_KINDS), so the keep pins it to its runner
// (computer-kept.ts pinnedOf); the vendor is the test's own, so nothing dials.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { runsOfLoops } from "./runner-support.mjs";

const { openSqliteStore, RUNNER_STALE_MS } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { endKept, KEEP_MS, keptKeyOf, readKept, sweepKept } = await import("../dist/workspace/computer-kept.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const FAUX = fauxComputers();
/** --faux's registry with its desktop declared a dial provider: a machine only the runner that made it can reach. */
const PINNED_KINDS = { ...FAUX.kinds, PROVIDERS: FAUX.kinds.PROVIDERS.map((one) => (one.id === "faux-desktop" ? { ...one, connect: "dial" } : one)) };
/** Each runner's poll: short, so B polls many times while A's polls are held. */
const POLL_MS = 20;
const TIMING = { leaseMs: 30_000, stopMarginMs: 5_000, pollMs: POLL_MS };
after(closeOpenSessions);

const SAME = "It's the same desktop, as the wait left it.";
const NEW = "It's a new desktop";
/** Why the resume's desktop is a new one, once the runner that kept it is gone: it names no runner. */
const LOST = "The desktop wasn't kept: the runner that kept it is gone.";
/** Why, while that runner is there but could not take the run back: it ends the kept one itself. */
const HELD = "The desktop wasn't kept: another runner kept it and couldn't take the run, so that runner ends it.";
/** The run's timeline as a park keeps its desktop (computer-deps.ts computerKeptWords). */
const KEPT = "The desktop is kept for up to 10 minutes while the run waits.";

/** What a wait in this file waits on, in place of a clock: `fire()` after anything that can change what a test reads (a
 *  runner's event, each call into a runner's store once it settles, a host's create or release), `next()` the next one. */
function changes() {
  const waiting = [];
  return {
    fire: () => {
      for (const resolve of waiting.splice(0)) resolve();
    },
    next: () => new Promise((resolve) => waiting.push(resolve)),
  };
}

/** Until `done()` answers something truthy, read again after each change (`changed`, changes()); never on a clock. A
 *  change that never comes is bounded by the test's own timeout. */
const until = async (changed, done) => {
  for (;;) {
    // Taken before the read, so a change while it reads is not missed.
    const next = changed.next();
    const value = await done();
    if (value) return value;
    await next;
  }
};

/** One host's vendor of --faux's desktops, its ids prefixed by the host: create starts one under the spec's labels,
 *  attach and connect find only this host's, delete ends it. Each create and release says so on `changed`. */
function hostVendor(host, changed) {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  const calls = [];
  let made = 0;
  const provider = {
    id: "faux-desktop",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `${host}-d${++made}`;
      calls.push(["create", id]);
      computers.set(id, { id, labels: { ...spec.labels }, desk: await FAUX.launch(entry, { kind: "desktop", keys: {} }) });
      changed.fire();
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      calls.push(["attach", id]);
      if (!computers.has(id)) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      return { ok: true, value: { id, name: id, spec: { image: "faux", user: "1000:1000", network: "open" } } };
    },
    async connect({ id }) {
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: one.desk.client, hello: one.desk.hello, close: async () => {} } };
    },
    async watch() {
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } };
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      if (!computers.has(ref.id)) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      if (how === "delete") {
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      changed.fire();
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls };
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);

/** `store` with its runs' claimMany counted (`calls.n`, each claim by the number of the call that made it in
 *  `calls.claimed`) and, while `gate.shut`, held until the gate opens (claimGate; each call counted in flight from the
 *  gate to its return): how the test makes A's poll wait while B's polls run, so a B that may claim the run claims it
 *  first whatever the timing. With `keptReads` ({ fail, failed }), the next `fail` reads of run-1's kept row throw as a
 *  store that did not answer, each counted in `failed`. Each call into it, or into one of its parts, says so on `changed`
 *  once it settles (told): the store's own change signal, which the test's waits read again on. */
function watchedStore(store, gate = claimGate(), calls = { n: 0, claimed: [] }, keptReads = undefined, changed = changes()) {
  const settings = keptReads && new Proxy(store.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
      return async (name, ...rest) => {
        if (name === keptKeyOf(RUN) && keptReads.fail > 0) {
          keptReads.fail -= 1;
          keptReads.failed += 1;
          throw new Error("the store did not answer");
        }
        return value.apply(target, [name, ...rest]);
      };
    },
  });
  const runs = new Proxy(store.runs, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      // What a runner that claims by memory asks in claimMany's place: held at the gate too, never counted.
      if (key === "claimable") return async (...args) => {
        await gate.pass();
        try {
          return await value.apply(target, args);
        } finally {
          gate.leave();
        }
      };
      if (key !== "claimMany") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        calls.n += 1;
        const n = calls.n;
        await gate.pass();
        try {
          const claims = await value.apply(target, args);
          if (claims.length > 0) calls.claimed.push({ n, runIds: claims.map((claim) => claim.runId) });
          return claims;
        } finally {
          gate.leave();
        }
      };
    },
  });
  return told(new Proxy(store, {
    get(target, key) {
      if (key === "runs") return runs;
      if (key === "settings" && settings) return settings;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }), changed);
}

/** `target` with each of its calls, and each call of its parts' (`depth` levels: store.runs, store.runners, ...), firing
 *  `changed` once it settles, a throw included. */
function told(target, changed, depth = 1) {
  const parts = new Map();
  return new Proxy(target, {
    get(from, key) {
      const value = Reflect.get(from, key, from);
      if (typeof value === "function") {
        return (...args) => {
          const result = value.apply(from, args);
          if (result instanceof Promise) return result.finally(changed.fire);
          changed.fire();
          return result;
        };
      }
      if (depth > 0 && value !== null && typeof value === "object") {
        if (!parts.has(key)) parts.set(key, told(value, changed, depth - 1));
        return parts.get(key);
      }
      return value;
    },
  });
}

/** A gate that starts open: close() holds every claimMany behind it until open(), and resolves once no claimMany is
 *  between the gate and its return (`inFlight`, counted by pass() and leave()), so a poll already past the gate when it
 *  closed has ended before the test goes on. holdNext() holds the next claimMany that gets past the gate, between the
 *  gate and the store's claim, until the test calls its release(): `waiting` says it is held, `waitedOn` that a close()
 *  waits on it. letGo(), at the test's end: every claimMany held goes on, and none is held after it. */
function claimGate() {
  const gate = { shut: false, opened: Promise.resolve(), inFlight: 0, drained: [], hold: undefined, held: undefined, over: false };
  gate.close = () => {
    let open;
    gate.opened = new Promise((resolve) => (open = resolve));
    gate.open = () => {
      gate.shut = false;
      open();
    };
    gate.shut = true;
    if (gate.inFlight === 0) return Promise.resolve();
    gate.held?.isWaitedOn();
    return new Promise((resolve) => gate.drained.push(resolve));
  };
  /** Into the gate: waits while it is shut (again, if it shut again as it opened), then counts the call in flight. */
  gate.pass = async () => {
    while (gate.shut && !gate.over) await gate.opened;
    gate.inFlight += 1;
    const hold = gate.over ? undefined : gate.hold;
    if (hold) {
      gate.hold = undefined;
      gate.held = hold;
      hold.isWaiting();
      await hold.released;
      gate.held = undefined;
    }
  };
  /** Out of the gate: the last call in flight lets every close() waiting on it go on. */
  gate.leave = () => {
    gate.inFlight -= 1;
    if (gate.inFlight > 0) return;
    for (const resolve of gate.drained.splice(0)) resolve();
  };
  gate.holdNext = () => {
    const hold = {};
    hold.waiting = new Promise((resolve) => (hold.isWaiting = resolve));
    hold.released = new Promise((resolve) => (hold.release = resolve));
    hold.waitedOn = new Promise((resolve) => (hold.isWaitedOn = resolve));
    gate.hold = hold;
    return hold;
  };
  gate.letGo = () => {
    gate.over = true;
    gate.open?.();
    gate.held?.release();
  };
  return gate;
}

/** A run that only holds its runner's drain open: its turn is over when the test calls its `finish`, or at the test's end
 *  (`letGo` settles), its runner killed or not. */
const heldLoop = (holds, changed, letGo) => (deps) => {
  let over;
  const done = new Promise((resolve) => (over = resolve));
  void letGo.then(() => over("stopped"));
  return {
    async start(claim) {
      holds.set(claim.runId, { runner: claim.runner, finish: () => over("ended") });
      changed.fire();
      if ((await done) !== "ended") return { state: "interrupted" };
      const journal = deps.journal(claim);
      const id = await journal.mintId();
      journal.stage({ run: { state: "ended" }, effect: id });
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id, conversationId: 1, kind: "message" } }], ctx);
      return { state: "ended" };
    },
    command: async () => ({ taken: true }),
    stop: async () => over("stopped"),
  };
};

/**
 * run-1 on a pinned desktop whose tools ask, parked on its screenshot's ask by runner-a (host a). The server's store and
 * the runners' stores share one clock the test moves (`clock.skewMs`, from `skewMs`); the runners' own clocks (their
 * computers') stay the real one. `start(name, host, options)` starts another runner on host `host`'s vendor; `gate` holds
 * runner-a's polls; while `refusal.words` is set, runner-a's claim gate refuses in those words (as runner/main.ts
 * diskFreeGate does), so it stays there and claims nothing. `script`: the model's turns (default: one screenshot, which
 * asks and parks, then done); `launch`: more of run-1's launch body (as the store keeps it), as its cap; `cost`: the
 * model's list price (all zeros is a free model, which no cap holds back).
 */
async function parkedOnA(t, { skewMs = 0, runnerA = {}, price = () => 0, launch = {}, cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, wrapFetch = (fetch) => fetch, script = [{ call: "computer_screenshot", args: {} }, { say: "done" }] } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-claim-affinity-"));
  const clock = { skewMs };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const stores = [];
  const runners = [];
  const runs = runsOfLoops();
  const gate = claimGate();
  /** Ends each run of the "hold" harness still waiting. */
  let endHeld;
  const letGo = new Promise((resolve) => (endHeld = resolve));
  t.after(async () => {
    // A row can break off anywhere: what it holds goes on first, so no poll and no drain waits as the runners close.
    gate.letGo();
    endHeld();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      for (const store of stores) await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: DESKTOP, tools: ["read"], toolSettings: { desktop: { permission: "ask" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, ...launch } });
  await server.settings.put("approvers", { approvers: true });
  await server.flush?.();
  const requests = [];
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: wrapFetch(scriptedOrigin(script, requests)), price, cost, outputCeiling: 100 };
  /** Fired at each thing a wait here reads again on (changes()): every runner's events, every call into a runner's store,
   *  each host's creates and releases. */
  const changed = changes();
  const hosts = { a: hostVendor("a", changed), b: hostVendor("b", changed) };
  const claimManyCalls = {};
  /** The runs of the "hold" harness by id: the runner that has each, and how the test lets it end (heldLoop). */
  const holds = new Map();
  /** The runs any runner said ended (its `ended` event: after the run's loop, its computers' release with it, settled). */
  const ended = [];
  /** What each drain said it held, and left at its end (the `drained` event). */
  const drains = [];
  const start = async (name, host, { gate, keptReads, refusal, ...options } = {}) => {
    const raw = await openSqliteStore({ dataDir: dir, role: "runner", now });
    stores.push(raw);
    claimManyCalls[name] = { n: 0, claimed: [] };
    const store = watchedStore(raw, gate, claimManyCalls[name], keptReads, changed);
    const computerDeps = { kinds: PINNED_KINDS, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => hosts[host].provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open" }), check: { readBackOf } };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
    const runner = startRunner({
      store, name, ...TIMING, ...options,
      ...(refusal ? { claimGate: async () => refusal.words } : {}),
      onEvent: (event) => {
        if (event.type === "ended") ended.push(event.runId);
        if (event.type === "drained") drains.push([event.held, event.left]);
        changed.fire();
      },
      createLoop: runs.of(createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (harness, given) => (harness === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : harness === "hold" ? heldLoop(holds, changed, letGo) : undefined) })),
    });
    runners.push(runner);
    return runner;
  };
  const refusal = { words: undefined };
  const a = await start("runner-a", "a", { gate, refusal, ...runnerA });
  const parked = await until(changed, async () => {
    const row = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null && row;
  });
  assert.equal(parked.state, "parked", JSON.stringify(parked));
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: parked.epoch, until: 0, from: parked.state }), ctx);
  const [ask] = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data);
  assert.ok(ask, "parked on the screenshot's ask");
  assert.deepEqual(creates(hosts.a), ["a-d1"], "runner-a made the desktop on its host");
  return { server, clock, storeNow: now, changed, hosts, ask, a, gate, refusal, start, claimManyCalls, ended, drains, holds, requests, parkedEpoch: parked.epoch };
}

/** Until runner-a's word in the store says it refuses claims. */
const refusing = (one) => until(one.changed, async () => (await one.server.runners.list()).find((row) => row.runner === "runner-a")?.refused);

/** Two screenshots, each asking and parking, then done: a run that parks again after its first resume. */
const TWO_ASKS = [{ call: "computer_screenshot", args: {} }, { call: "computer_screenshot", args: {} }, { say: "done" }];

/** Until the run rests parked again at an epoch past `epoch`; its row and its newest ask. */
async function parksAgain({ server, changed }, epoch) {
  const row = await until(changed, async () => {
    const now = await server.runs.get(RUN);
    return now.state === "parked" && now.runner === null && now.epoch > epoch && now;
  });
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const ask = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data).at(-1);
  return { row, ask };
}

/** run-1 parked on A, A refusing claims (its disk full) but there; B started on host b and the run answered: B gives the
 *  kept row back, goes on on a new desktop of its own host and parks on the second ask. */
async function reparkedOnB(t) {
  const one = await parkedOnA(t, { script: TWO_ASKS });
  const atPark = await readKept(one.server.settings, RUN);
  assert.equal(atPark?.id, "a-d1");
  one.refusal.words = "this runner's disk is full";
  await refusing(one);
  const b = await one.start("runner-b", "b");
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const again = await parksAgain(one, one.parkedEpoch);
  assert.ok(again.ask && again.ask.callId !== one.ask.callId, `parked on the second ask: ${JSON.stringify(again.ask)}`);
  assert.deepEqual(creates(one.hosts.b), ["b-d1"], "B went on on a new desktop of its own host");
  assert.ok(one.hosts.a.computers.has("a-d1"), "A's desktop still runs on A's host");
  return { ...one, atPark, b, again };
}

/** Until the run ends; its row and its timeline's summaries. */
async function ends({ server, changed }, state = "ended") {
  const row = await until(changed, async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  });
  assert.equal(row.state, state, JSON.stringify(row));
  return (await runTimeline(server, RUN, ctx)).map((entry) => entry.summary ?? "");
}

/** B started on host b, A's polls held, the run answered once the close resolves (no A poll in flight); until B polls 25
 *  times (or claims the run). With `pastTheGate`, one A poll is already past the gate, held before its claim, when the
 *  gate closes: it goes on once the answer is sent or once the close waits on it, whichever comes first. */
async function answeredWhileBPolls(one, { pastTheGate = false } = {}) {
  await one.start("runner-b", "b");
  const held = pastTheGate ? one.gate.holdNext() : undefined;
  if (held) await held.waiting;
  const closed = one.gate.close();
  const answered = (async () => {
    await closed;
    await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  })();
  if (held) {
    await Promise.race([answered, held.waitedOn]);
    held.release();
  }
  await answered;
  const polledFrom = one.claimManyCalls["runner-b"].n;
  await until(one.changed, async () => one.claimManyCalls["runner-b"].n - polledFrom >= 25 || (await one.server.runs.get(RUN)).epoch !== one.parkedEpoch);
}

test("park on A, answered while A is alive and B polls: B claims nothing and moves nothing at its usual poll, A claims it, and the same desktop comes back", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  const [rowA] = (await one.server.runners.list()).filter((row) => row.runner === "runner-a");
  const kept = await one.server.settings.get(keptKeyOf(RUN));
  await answeredWhileBPolls(one);
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "B claimed nothing and gave nothing back: the epoch did not move");
  assert.deepEqual(creates(one.hosts.b), [], "B made no desktop");
  // The keep named the runner that holds the desktop and its incarnation, as a dial token's row does.
  assert.equal(kept?.runner, "runner-a", `the keep names its runner: ${JSON.stringify(kept)}`);
  assert.equal(kept?.incarnation, rowA.incarnation, "and that runner's incarnation");

  one.gate.open();
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "the same desktop: no create at the resume");
  assert.deepEqual(creates(one.hosts.b), [], "nothing on B's host");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `the resume said it is the same one: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary.includes(NEW)), [], "never called a new one");
});

test("the gate holds a poll that was already past it when it closed: A's poll in flight at the close ends before the answer is sent, so it claims nothing, and B claims nothing while A's polls are held", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  const claimedBefore = one.claimManyCalls["runner-a"].claimed.length;
  await answeredWhileBPolls(one, { pastTheGate: true });
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "B claimed nothing and gave nothing back: the epoch did not move");
  assert.equal(one.claimManyCalls["runner-a"].claimed.length, claimedBefore, "A's poll past the gate claimed nothing: it ended before the answer was sent");
  assert.deepEqual(creates(one.hosts.b), [], "B made no desktop");

  one.gate.open();
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "the same desktop: no create at the resume");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `the resume said it is the same one: ${JSON.stringify(said)}`);
});

test("park on A with the runners' clocks a keep and more behind the store's: the keep's end is stamped on the store's clock, so B claims nothing while A is live, and A gets the same desktop back", { timeout: 120_000 }, async (t) => {
  // The store's clock (the deadlines', the one the claim rule judges the keep by) runs KEEP_MS and a minute ahead of the
  // runners' own from the start.
  const one = await parkedOnA(t, { skewMs: KEEP_MS + 60_000 });
  const kept = await readKept(one.server.settings, RUN);
  assert.ok(kept, "kept at the park");
  const storeNow = one.storeNow();
  assert.ok(kept.until > storeNow && kept.until <= storeNow + KEEP_MS, `the keep's end is stamped on the store's clock, KEEP_MS from the park: ${kept.until - storeNow} ms ahead of the store's now`);
  await answeredWhileBPolls(one);
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "B claimed nothing: the pin holds on the store's clock");
  assert.deepEqual(creates(one.hosts.b), [], "B made no desktop");
  one.gate.open();
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "the same desktop: A's resume judged the keep on the store's clock too");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `said the same one: ${JSON.stringify(said)}`);
});

test("leak (a): another runner's resume never orphans A's kept container: once the run ends, A's timer's end finds every machine on A's host gone or still named by its row", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  // The row A's park wrote, as A's own timer holds it to end at its time (computer-for-claim.ts park, endKept).
  const atPark = await readKept(one.server.settings, RUN);
  assert.equal(atPark?.id, "a-d1");
  await answeredWhileBPolls(one);
  one.gate.open();
  await ends(one);
  // A's timer at the keep's time: its end deletes the machine only while the row still reads as it wrote it.
  const timerDeleted = [];
  await endKept(one.server.settings, RUN, atPark, async () => {
    timerDeleted.push(atPark.id);
    await one.hosts.a.provider.release({ id: atPark.id, name: atPark.name }, "delete");
  });
  const named = (await readKept(one.server.settings, RUN))?.id;
  const leftOnA = () => [...one.hosts.a.computers.keys()].filter((id) => id !== named);
  // The run's end lets its desktop go a moment after its row reads ended: the runner says the run ended once that is done.
  await until(one.changed, () => one.ended.includes(RUN));
  assert.deepEqual(leftOnA(), [],`no container left on A's host that no kept row names: the resume's taking of the row left A's timer nothing to end (it deleted ${JSON.stringify(timerDeleted)})`);
});

test("park on A, A goes stale: B claims it, starts a new desktop, and the run says the kept one was lost with its runner", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  // A crash: its word stops and goes stale on the stores' clock. The keep's own 10 minutes are far off.
  one.a.kill();
  one.clock.skewMs += RUNNER_STALE_MS + 1_000;
  await one.start("runner-b", "b");
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.b), ["b-d1"], "a new desktop on B's host");
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "nothing more on A's");
  assert.equal(said.filter((summary) => summary.includes(`${LOST} ${NEW}`)).length, 1, `said once, with why: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary.endsWith(SAME)), [], "never called the same one");
  assert.deepEqual(said.filter((summary) => summary.includes("10 minutes passed") || summary.includes("has expired")), [], "not the lapsed words: its time had not passed");
  assert.equal((await readKept(one.server.settings, RUN))?.ending, true, "the keep given back marked ending, for any janitor to end: no claim takes it");
});

test("park on A, A still there but refusing claims: B claims on the answer, can't reach A's desktop, and puts the kept row back as A's park wrote it, marked ending, so A's own end at its time deletes the desktop", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  const key = keptKeyOf(RUN);
  // The row as A's park wrote it: A's timer ends the desktop only while the row still reads this (endKept's compare).
  const written = await one.server.settings.get(key);
  const atPark = await readKept(one.server.settings, RUN);
  assert.equal(atPark?.id, "a-d1");
  // A's claim gate refuses (a disk that filled up): A stays there, renewing its word, and claims nothing. The pin needs a
  // runner that claims, so the run is any runner's.
  one.refusal.words = "this runner's disk is full";
  await refusing(one);
  await one.start("runner-b", "b");
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.b), ["b-d1"], "B went on on a new desktop of its own host");
  // runner-a is there: the words say it kept the desktop and ends it, never that it is gone.
  assert.equal(said.filter((summary) => summary.includes(`${HELD} ${NEW}`)).length, 1, `said once, with why: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary.includes(LOST)), [], "never said the runner that kept it is gone");
  assert.ok(one.hosts.a.computers.has("a-d1"), "A's desktop still runs on A's host");
  assert.ok((await one.server.runners.live(RUNNER_STALE_MS)).some((row) => row.runner === "runner-a"), "runner-a is still there");
  // B took the row and could not reach the machine: the row is back as A's park wrote it, marked ending (B went on on a
  // new desktop, so no claim takes A's back as the run's), for A's end to finish.
  assert.equal(JSON.stringify(await one.server.settings.get(key)), JSON.stringify({ ...written, ending: true }), `the kept row is back as runner-a's park wrote it, marked ending: ${JSON.stringify(await one.server.settings.get(key))}`);
  // A's timer at the keep's time (computer-for-claim.ts park): its end finds the row it wrote, so marked, and deletes the
  // desktop.
  const ended = await endKept(one.server.settings, RUN, atPark, async () => {
    await one.hosts.a.provider.release({ id: atPark.id, name: atPark.name }, "delete");
  });
  assert.equal(ended, true, "A's end found its row");
  assert.equal(one.hosts.a.computers.has("a-d1"), false, "and deleted A's desktop: nothing left running with nothing to end it");
});

test("park on A, A there but refusing: B gives the row back, goes on on a new desktop and parks again; B's park never writes over A's row, so A's own end at its time still deletes A's desktop, and B's desktop is ended at that park, not left running with no row", { timeout: 120_000 }, async (t) => {
  const one = await reparkedOnB(t);
  const row = await readKept(one.server.settings, RUN);
  assert.deepEqual([row?.id, row?.runner], ["a-d1", "runner-a"], `the kept row is still runner-a's: ${JSON.stringify(row)}`);
  // B's park kept nothing: its desktop goes as at a run's end, so no machine is left with no row and no runner to end it.
  await until(one.changed, () => !one.hosts.b.computers.has("b-d1"));
  // So the run's timeline never says B's park kept it: the keep line is A's park's alone.
  const said = (await runTimeline(one.server, RUN, ctx)).map((entry) => entry.summary ?? "");
  assert.equal(said.filter((summary) => summary.includes(KEPT)).length, 1, `the desktop is said kept at A's park only, never at B's, which kept nothing: ${JSON.stringify(said)}`);
  // A's timer at the keep's time (computer-for-claim.ts park): its end still finds its row and deletes the desktop.
  const ended = await endKept(one.server.settings, RUN, one.atPark, async () => {
    await one.hosts.a.provider.release({ id: one.atPark.id, name: one.atPark.name }, "delete");
  });
  assert.equal(ended, true, "A's end found its row");
  assert.equal(one.hosts.a.computers.has("a-d1"), false, "and deleted A's desktop");
  assert.equal((await readKept(one.server.settings, RUN))?.ended, true, "its row reads ended");
});

test("park on A, A there but refusing, B gives the row back, goes on on a new desktop and parks again; then A claims again: a new desktop, never A's earlier one called the same, nor said to have lapsed", { timeout: 120_000 }, async (t) => {
  const one = await reparkedOnB(t);
  // Only runner-a from here, claiming again (its disk freed).
  await one.b.close();
  one.refusal.words = undefined;
  await one.server.command(RUN, { kind: "approve", body: { approval: one.again.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.a), ["a-d1", "a-d2"], "a new desktop on A's host: the one A kept stopped being the run's when B went on without it");
  assert.deepEqual(said.filter((summary) => summary.endsWith(SAME)), [], `never called the same one: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary.includes("10 minutes passed") || summary.includes("has expired")), [], "nor said to have lapsed: its time had not passed");
  assert.equal(said.filter((summary) => summary.includes(NEW)).length, 2, "each resume said its desktop is a new one");
});

test("a stop of a parked run pinned to a live runner whose loops are full ends within one poll on another runner, and that runner never takes the kept machine", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  const [rowA] = (await one.server.runners.list()).filter((row) => row.runner === "runner-a");
  await one.start("runner-b", "b");
  // A's loops full: its polls claim nothing while the gate is shut (as a runner with no free loop claims nothing), and the
  // stop goes only once A's poll in flight at the close has ended, so only B can claim it.
  await one.gate.close();
  await one.server.command(RUN, { kind: "stop" });
  const polledFrom = one.claimManyCalls["runner-b"].n;
  // A person's stop never waits on the pin: the poll B had in flight when it landed, or B's next, claims the run.
  const ended = await until(one.changed, async () => {
    const row = await one.server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
  });
  assert.equal(ended.state, "stopped", JSON.stringify(ended));
  const claimedAt = one.claimManyCalls["runner-b"].claimed.find(({ runIds }) => runIds.includes(RUN))?.n;
  assert.ok(claimedAt !== undefined && claimedAt - polledFrom <= 1, `B claimed it within one poll of the stop: at poll ${claimedAt}, the stop landed at ${polledFrom}`);
  // B ends the run with no loop: it never takes the kept row, and asks no provider of its own anything (no attach of
  // A's machine, no new desktop, no delete).
  assert.deepEqual(one.hosts.b.calls, [], "B asked its provider nothing");
  const kept = await readKept(one.server.settings, RUN);
  assert.equal(kept?.id, "a-d1", `the kept row is still there: ${JSON.stringify(kept)}`);
  assert.deepEqual([kept?.runner, kept?.incarnation], ["runner-a", rowA.incarnation], "and still names runner-a: B did not take it");
  assert.ok(!kept.ending && !kept.ended, "nor ended it");
  assert.ok(one.hosts.a.computers.has("a-d1"), "A's desktop still runs on A's host");
  one.gate.open();

  // B's janitor leaves it though the run is final: runner-a is still there (leak (b)).
  const janitor = (self) => sweepKept({ settings: one.server.settings, runs: one.server.runs, now: one.storeNow(), providerOf: async () => (self.runner === "runner-a" ? one.hosts.a.provider : one.hosts.b.provider), runners: one.server.runners, self });
  const byB = await janitor({ runner: "runner-b", incarnation: "b-any" });
  assert.deepEqual(byB.ended, [], "B's janitor ends nothing of runner-a's");
  assert.equal((await readKept(one.server.settings, RUN))?.runner, "runner-a", "the row stays runner-a's");
  // A sees the run ended at its janitor's pass (the run final, the row its own) and ends its desktop on its own host;
  // else its park's timer does at the keep's time.
  const byA = await janitor({ runner: "runner-a", incarnation: rowA.incarnation });
  assert.deepEqual(byA.ended, ["a-d1"], `A's janitor ends its own kept desktop: ${JSON.stringify(byA)}`);
  assert.equal(one.hosts.a.computers.has("a-d1"), false, "gone from A's host");
  assert.equal(await readKept(one.server.settings, RUN), undefined, "and its row with it, the run being over");
  assert.deepEqual(one.hosts.b.calls, [], "B's host was never asked, start to end");
});

test("a stop of a parked run pinned to a live runner, claimed by another runner whose read of the kept row fails, ends ends-only: no loop starts, and the kept row and machine stay runner-a's", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  const [rowA] = (await one.server.runners.list()).filter((row) => row.runner === "runner-a");
  // B's first read of the kept row fails, as a store that did not answer once; every later read succeeds. A loop
  // started on that failure would read the row again in its claim's computer, take it and try A's machine on B's host.
  const keptReads = { fail: 1, failed: 0 };
  await one.start("runner-b", "b", { keptReads });
  await one.gate.close();
  await one.server.command(RUN, { kind: "stop" });
  const ended = await until(one.changed, async () => {
    const row = await one.server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
  });
  assert.equal(ended.state, "stopped", JSON.stringify(ended));
  assert.equal(keptReads.failed, 1, "B's read of who holds the kept machine failed");
  // An unreadable holder counts as held elsewhere: B ends the run with no loop, so its provider is asked nothing.
  assert.deepEqual(one.hosts.b.calls, [], "B asked its provider nothing: no loop started on the failed read");
  const kept = await readKept(one.server.settings, RUN);
  assert.equal(kept?.id, "a-d1", `the kept row is still there: ${JSON.stringify(kept)}`);
  assert.deepEqual([kept?.runner, kept?.incarnation], ["runner-a", rowA.incarnation], "and still names runner-a");
  assert.ok(!kept.ending && !kept.ended, "nor ended");
  assert.ok(one.hosts.a.computers.has("a-d1"), "A's desktop still runs on A's host, for A's own timer or janitor to end");
  one.gate.open();
});

test("a single runner, unchanged: its resume gets the same desktop at once; after its clean restart, the next runner on the same host gets it too", { timeout: 120_000 }, async (t) => {
  const one = await parkedOnA(t);
  await one.server.command(RUN, { kind: "approve", body: { approval: one.ask.callId } });
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "the same desktop");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1);

  const two = await parkedOnA(t);
  // A clean stop removes runner-a's word at once (presence.ts close): nothing pins the run, with no wait.
  await two.a.close();
  await two.start("runner-a2", "a");
  await two.server.command(RUN, { kind: "approve", body: { approval: two.ask.callId } });
  const again = await ends(two);
  assert.deepEqual(creates(two.hosts.a), ["a-d1"], "the same container, from the same host's engine");
  assert.equal(again.filter((summary) => summary.endsWith(SAME)).length, 1, `the same one: ${JSON.stringify(again)}`);
});

/** run-1 parked on A, A holding a second run (HELD_RUN) and closing: its drain lasts until the test lets that run end. B
 *  polls beside it on host b. `closed` says whether A's close is over. A's poll in flight at the close has ended when this
 *  returns, so what the test does next is the drain's alone; with `atTheClose`, that does its work while the poll, begun
 *  before the close, is still held short of its claim. */
const HELD_RUN = "run-held";
async function parkedInDrain(t, { runnerA = {}, b = true, atTheClose, ...options } = {}) {
  const one = await parkedOnA(t, { ...options, runnerA: { drainMs: 60_000, drainClaimLeftMs: 0, ...runnerA } });
  await one.server.runs.create({ id: HELD_RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Hold." }, title: "h", place: { mode: "runner" }, harness: "hold", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
  await until(one.changed, () => one.holds.get(HELD_RUN));
  const hold = one.holds.get(HELD_RUN);
  assert.equal(hold.runner, "runner-a");
  if (b) await one.start("runner-b", "b");
  const drain = { closed: false };
  const held = one.gate.holdNext();
  await held.waiting;
  drain.closing = one.a.close().then(() => {
    drain.closed = true;
    one.changed.fire();
  });
  await atTheClose?.(one);
  const over = one.gate.close();
  held.release();
  await over;
  one.gate.open();
  return { ...one, drain, release: () => { hold.finish(); one.holds.get(HELD_RUN).finish(); } };
}
/** A runner that claims by what its runs weigh, as a runner process does (RunnerOptions.memory). */
const BY_MEMORY = { memory: { budgetMib: 1_000, weigh: async (runIds) => new Map(runIds.map((runId) => [runId, 100])) } };
const answer = (one, ask = one.ask) => one.server.command(RUN, { kind: "approve", body: { approval: ask.callId } });
/** Until runner `name` polled `polls` more times. */
const polls = async (one, name, count) => {
  const from = one.claimManyCalls[name].n;
  await until(one.changed, () => one.claimManyCalls[name].n - from >= count);
};
/** run-1's computers as they are paid for: each opened once, closed once, none overlapping the next. */
async function intervals(one) {
  const rows = [...(await one.server.computerIntervals.forRun(RUN))].sort((x, y) => x.startedAt - y.startedAt);
  for (const [at, row] of rows.entries()) {
    assert.ok(row.endedAt !== null && row.endedAt !== undefined, `closed: ${JSON.stringify(row)}`);
    if (at > 0) assert.ok(rows[at - 1].endedAt <= row.startedAt, `one after the other: ${JSON.stringify(rows)}`);
  }
  return rows.map((row) => row.providerId);
}

test("a drain: a run parked before it and answered in it goes on at once on the runner that keeps its desktop, on the same one, while another runner polls; its cost is counted on", { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { price: () => 0.25 });
  await answer(one);
  const said = await ends(one);
  assert.equal(one.drain.closed, false, "gone on while A was still draining");
  assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], []], "the same desktop, none made elsewhere");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `said the same one: ${JSON.stringify(said)}`);
  const row = await one.server.runs.get(RUN);
  assert.equal(row.epoch, one.parkedEpoch + 1 + 1, "claimed once and released once");
  assert.equal(one.requests.length, 2, "each model request once");
  assert.equal(row.costUsd, 0.5, "both booked, once each");
  one.release();
  await one.drain.closing;
  await until(one.changed, () => one.ended.includes(RUN));
  assert.deepEqual([...one.hosts.a.computers.keys()], [], "no desktop left");
  assert.deepEqual(await intervals(one), ["a-d1"], "one desktop, paid once");
});

test("a drain: a run answered, parked again in it and answered again goes on both times on the same desktop, and the drain ends when nothing is held (a runner that claims by memory)", { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { script: TWO_ASKS, runnerA: BY_MEMORY });
  await answer(one);
  const again = await parksAgain(one, one.parkedEpoch);
  assert.notEqual(again.ask.callId, one.ask.callId, "its second ask");
  await answer(one, again.ask);
  await ends(one);
  assert.equal(one.drain.closed, false);
  assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], []], "one desktop throughout");
  one.release();
  await one.drain.closing;
  assert.deepEqual(one.drains, [[2, 0]], "the drain held two runs, the one taken back twice counted once, and left none");
});

test("a drain: a parked run nobody answered holds nothing up: the runner leaves as its last held run ends, and an answer after it is the next runner's", { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t);
  await polls(one, "runner-b", 5);
  one.release();
  await one.drain.closing;
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "nobody claimed it");
  assert.equal((await readKept(one.server.settings, RUN))?.id, "a-d1", "its desktop's row is there for whoever ends it");
  await answer(one);
  const said = await ends(one);
  assert.deepEqual(creates(one.hosts.b), ["b-d1"], "gone on on B");
  assert.equal(said.filter((summary) => summary.includes(NEW)).length, 1, `said a new one: ${JSON.stringify(said)}`);
});

for (const [by, runnerA] of [["count", {}], ["memory", BY_MEMORY]]) test(`a drain: a run answered as the close begins, claimed by a poll begun before it, goes on on the same desktop, never given back for another runner's new one (a runner that claims by ${by})`, { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { runnerA, atTheClose: answer });
  await ends(one);
  assert.equal(one.drain.closed, false);
  assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], []], "the same desktop, none made elsewhere");
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch + 1 + 1, "claimed once and released once");
  assert.equal(one.requests.length, 2, "each model request once");
  one.release();
  await one.drain.closing;
  await until(one.changed, () => one.ended.includes(RUN));
  assert.deepEqual(await intervals(one), ["a-d1"], "one desktop, paid once");
});

/** run-1 stopped by a person, then opened again by a message. A's polls claim nothing meanwhile, so B takes the stop: it
 *  ends the run with no loop, and A's desktop stays kept. A stop A takes itself lets its desktop go. */
const openAgain = async (one) => {
  await one.server.command(RUN, { kind: "stop" });
  await until(one.changed, async () => {
    const row = await one.server.runs.get(RUN);
    return row.state === "stopped" && row.runner === null;
  });
  await one.server.runs.reopen(RUN, { kind: "steer", body: { content: "Go on." } });
};

for (const [when, how] of [["in it", async (t) => {
  const one = await parkedInDrain(t);
  await one.gate.close();
  await openAgain(one);
  one.gate.open();
  return one;
}], ["as it closed, its poll already under way", (t) => parkedInDrain(t, { atTheClose: openAgain })]]) {
  test(`a drain: a run opened again ${when} goes on on the runner that keeps its desktop, while another runner polls`, { timeout: 120_000 }, async (t) => {
    const one = await how(t);
    const from = one.parkedEpoch + 2;
    await ends(one);
    assert.equal(one.drain.closed, false, "gone on while A was still draining");
    assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], []], "the same desktop, none made elsewhere");
    assert.equal((await one.server.runs.get(RUN)).epoch, from + 2, "claimed once and released once");
    assert.equal(one.requests.length, 2, "the model is asked with the message");
    one.release();
    await one.drain.closing;
  });
}

/** run-1's desktop kept for `ms` more on the store's clock, everything else as it is. */
const keptUntil = async (one, ms) => {
  const kept = await readKept(one.server.settings, RUN);
  await one.server.settings.put(keptKeyOf(RUN), { ...kept, until: (await one.server.sealedKeys.clock()) + ms });
};

test("a drain: answered shortly before the desktop's time is over, the run goes on on it; answered after, another runner takes it at once", { timeout: 120_000 }, async (t) => {
  const before = await parkedInDrain(t);
  await keptUntil(before, 30_000);
  await answer(before);
  await ends(before);
  assert.deepEqual([creates(before.hosts.a), creates(before.hosts.b)], [["a-d1"], []], "still its own");
  before.release();

  const after = await parkedInDrain(t);
  await keptUntil(after, 0);
  await answer(after);
  await ends(after);
  assert.equal(after.drain.closed, false, "not waiting for A to leave");
  assert.deepEqual([creates(after.hosts.a), creates(after.hosts.b)], [["a-d1"], ["b-d1"]], "B's at once: A, draining, takes no run it no longer keeps");
  after.release();
});

for (const [by, runnerA] of [["count", {}], ["memory", BY_MEMORY]]) test(`a drain claims nothing but the runs kept there: a run queued in it waits for another runner (a runner that claims by ${by})`, { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { b: false, runnerA });
  await one.server.runs.create({ id: "run-new", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "New." }, title: "n", place: { mode: "runner" }, harness: "hold", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
  // run-1 taken back proves A polled past the queued run.
  await answer(one);
  await ends(one);
  const row = await one.server.runs.get("run-new");
  assert.deepEqual([row.state, row.epoch], ["queued", 0], "A left it as it was");
  await one.start("runner-b", "b");
  assert.equal((await until(one.changed, () => one.holds.get("run-new"))).runner, "runner-b");
  one.holds.get("run-new").finish();
  one.release();
  await one.drain.closing;
});

test("a drain with too little time left takes no answered run: it waits for the next runner, as before", { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { runnerA: { drainClaimLeftMs: 60_000 } });
  await answer(one);
  await polls(one, "runner-b", 25);
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "neither runner claimed it");
  one.release();
  await one.drain.closing;
  await ends(one);
  assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], ["b-d1"]], "gone on on B once A left");
});

test("a drain with no free place: the answered run waits for one, and goes on on the same desktop when the held run ends", { timeout: 120_000 }, async (t) => {
  const one = await parkedInDrain(t, { runnerA: { loops: 1 } });
  await answer(one);
  await polls(one, "runner-b", 25);
  assert.equal((await one.server.runs.get(RUN)).epoch, one.parkedEpoch, "no place on A, and not B's");
  one.release();
  await ends(one);
  await one.drain.closing;
  assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], []], "the same desktop: A went on with it before it left");
});

test("a drain: a person's stop after the answer, before the run is taken back, ends it stopped: no call runs, no model is asked", { timeout: 120_000 }, async (t) => {
  // No place on A until the held run ends, so both rows are there when the run is claimed.
  const one = await parkedInDrain(t, { runnerA: { loops: 1 }, b: false });
  await answer(one);
  await one.server.command(RUN, { kind: "stop" });
  one.release();
  await ends(one, "stopped");
  await one.drain.closing;
  assert.equal(one.requests.length, 1, "no model request after the stop");
  assert.deepEqual(creates(one.hosts.a), ["a-d1"]);
});

test("a drain: a parked run brought to its cap, then answered in it, asks the model nothing more: taken back, it pauses for its budget; with room left it goes on", { timeout: 120_000 }, async (t) => {
  // The one request before the park cost 0.25. A run that near its cap is refused its call before it can ask, so a
  // message lowers the cap of the parked one (its steer row, as the server writes it); no place on A until the held run
  // ends, so both rows are there when the run is claimed. The model has a list price: no cap holds back a free one.
  const lowered = async (capUsd) => {
    const one = await parkedInDrain(t, { b: false, runnerA: { loops: 1 }, price: () => 0.25, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, launch: { max_cost_usd: 5 } });
    await one.server.command(RUN, { kind: "steer", body: { content: "Go on.", max_cost_usd: capUsd, cap_fence: true } });
    await answer(one);
    one.release();
    return one;
  };
  const room = await lowered(4);
  await ends(room);
  assert.equal(room.requests.length, 2, "with room, its next request goes out");

  const one = await lowered(0.25);
  const { row } = await parksAgain(one, one.parkedEpoch);
  const records = await journalRecords(one.server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  assert.equal(records.entries.filter((entry) => entry.kind === "agentrun.budget").length, 1, "paused at its cap");
  await one.drain.closing;
  assert.equal(one.requests.length, 1, "no request after the one before the park");
  assert.deepEqual(records.entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.bookedUsd), [0.25], "nothing more booked");
  assert.deepEqual(creates(one.hosts.a), ["a-d1"], "on the same desktop");
});

/** A model whose second request is held until its signal aborts, or until `letGo()` fails it (a killed runner's close
 *  aborts none): the resumed turn is in flight while the test acts. */
function heldSecond() {
  let asked = 0;
  let inFlight;
  const reached = new Promise((resolve) => (inFlight = resolve));
  let letGo = () => {};
  const wrapFetch = (fetch) => async (url, init) => {
    asked += 1;
    if (asked === 2) {
      inFlight();
      await new Promise((_, reject) => {
        letGo = () => reject(new Error("the runner died"));
        init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    }
    return fetch(url, init);
  };
  return { wrapFetch, reached, asked: () => asked, letGo: () => letGo() };
}

for (const how of ["cut at the drain's end", "killed"]) {
  test(`a drain: a run taken back in it and ${how} goes on on another runner: the approved call ran once, the answer asked once, one desktop after the other`, { timeout: 120_000 }, async (t) => {
    const model = heldSecond();
    const one = await parkedInDrain(t, { wrapFetch: model.wrapFetch, runnerA: how === "killed" ? {} : { drainMs: 3_000 } });
    try {
      await answer(one);
      await model.reached;
      assert.equal((await one.server.runs.get(RUN)).runner, "runner-a");
      if (how === "killed") {
        one.a.kill();
        one.clock.skewMs += Math.max(RUNNER_STALE_MS, TIMING.leaseMs) + 1_000;
      } else {
        await one.drain.closing;
        assert.deepEqual(one.drains, [[2, 2]], "the run taken back is counted beside the one still held, both left at the drain's end");
      }
      await ends(one);
      assert.deepEqual([creates(one.hosts.a), creates(one.hosts.b)], [["a-d1"], ["b-d1"]], "gone on on B's own desktop");
      const { epoch, state } = await one.server.runs.get(RUN);
      const records = await journalRecords(one.server.journal({ runId: RUN, runner: "reader", epoch, until: 0, from: state }), ctx);
      const asks = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data.callId);
      assert.deepEqual(asks, [one.ask.callId], "asked once");
      // The cut request alone goes out again: neither the one before the park nor the approved call does.
      assert.equal(model.asked(), 3);
      assert.equal(one.requests.length, 2);
      if (how !== "killed") {
        await until(one.changed, () => one.ended.includes(RUN));
        assert.deepEqual(await intervals(one), ["a-d1", "b-d1"], "each paid once, one after the other");
      }
    } finally {
      if (how === "killed") one.release();
      model.letGo();
    }
  });
}
