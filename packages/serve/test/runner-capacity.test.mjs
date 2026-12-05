// A runner holds each claim to its launch's capacity (capacity-slots.ts, runner.ts capacityGate) before any loop starts:
// a run whose agent makes a computer (a sandbox, desktop or phone) takes one of its account's computer slots; over the
// limit the claim makes nothing and is given back as it was (queued stays queued), claimable again after a backoff,
// said once ("handed-back", cause capacity). On the store alone, with loops that hold their turn until the test ends them:
//   - under computers 5, a workspace's sixth concurrent run waits queued, 4-5 s at first, and starts once one ends;
//   - three runs back to back (a Codex harness run, a pi run and a third) under the $0 numbers all start at once;
//   - a launch with no capacity, a run in no account, and an agent with no computer, a browser or a person's paired
//     computer take no slot and never wait; a fetch group counts with the workspace of its name, other accounts apart;
//   - a parked run woken past the limit is given back parked, its wake kept;
//   - a run stopped while its account is full (parked with no computer kept, or interrupted while it ran) ends stopped
//     with no loop and no slot: a stop is never held back;
//   - a batch whose capacities can't be read is given back with a backoff: nothing is made on a guess;
//   - a poll's claims read their capacities in one store read, never a launch a claim;
//   - a run that waits records its wait (capacity-wait:<run>: since, kept across its give-backs, and the backoff its
//     latest one set), which its read says (waiting_for); a claim that takes a computer deletes it, and so does a cancel
//     (the route's own, which an owner's cancel, an erasure and a ban all send) that ends the waiting run;
//   - a wait a delete missed is never said under another backoff, nor while a runner holds the run;
//   - a runner that lost its claim (paused past its lease, the run claimed and given back by another since) neither
//     overwrites nor deletes the later claim's wait: its write and its delete are fenced by its claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { lostTooOftenWords, MAX_LOST_RUNNERS, startRunner } from "../dist/runner/runner.js";
import { launchBody } from "../dist/run-launch.js";
import { capacityBackoffMs, capacityWaitOf, computerLive, takeSlot } from "../dist/capacity-slots.js";
import { cancel } from "../dist/runs-over-store.js";
import { stores, until } from "./runner-support.mjs";

const TIMING = { leaseMs: 60_000, renewEveryMs: 50, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 20, interruptBackoffMs: 60_000 };
const ZERO = { computers: 5, browsers: 4 };

/** Loops that hold their one turn until `finish(runId)` ends the run (one journal commit, state ended), or a stop. */
function heldLoops() {
  const started = new Map();
  const createLoop = (deps) => {
    let end;
    const ended = new Promise((resolve) => (end = resolve));
    return {
    async start(claim) {
      started.set(claim.runId, { claim, end: () => end("ended") });
      const how = await ended;
      if (how !== "ended") return { state: "interrupted" };
      const journal = deps.journal(claim);
      const id = await journal.mintId();
      journal.stage({ run: { state: "ended" }, effect: id });
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
      return { state: "ended" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {
      end("interrupted");
    },
    };
  };
  return { started, createLoop, finish: (runId) => started.get(runId).end() };
}

/** An agent whose revision's computer is `computer` (none for none). */
async function agentWith(server, id, computer) {
  await server.agents.create({ id, name: id }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer.", ...(computer ? { computer } : {}) } });
}

/** A queued run of `agent` in `workspace` (or a fetch group, or neither), its launch naming `capacity` (or none). */
async function run(server, id, { agent = "agent-sandbox", workspace = "acme", group, capacity = ZERO, harness } = {}) {
  await server.runs.create(
    { id, agentId: agent, revisionId: `rev-${agent}`, ...(workspace ? { workspace } : {}), ...(group ? { fetchGroup: group } : {}) },
    { body: launchBody({ input: { content: "Go." }, title: "t", place: { mode: "runner" }, ...(harness ? { harness } : {}), ...(capacity ? { capacity } : {}) }) },
  );
}

/** `store` with each launch read and each batch's capacity read counted in `counts`. */
function spied(store, counts) {
  const runs = new Proxy(store.runs, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "launch" || prop === "launchCapacities") return (...args) => (counts[prop]++, value.apply(target, args));
      return value.bind(target);
    },
  });
  return new Proxy(store, { get: (target, prop) => (prop === "runs" ? runs : typeof target[prop] === "function" ? target[prop].bind(target) : target[prop]) });
}

async function setUp(t, options = {}) {
  const { server, runners: [store], now, clock } = await stores();
  await agentWith(server, "agent-sandbox", { kind: "sandbox", provider: "faux-sandbox" });
  const loops = heldLoops();
  const events = [];
  const counts = { launch: 0, launchCapacities: 0 };
  // What the test sets up before the runner's first poll (`before`), so the runner never races it.
  await options.before?.(server, now);
  const runner = startRunner({ store: spied(options.store?.(store) ?? store, counts), createLoop: loops.createLoop, name: "runner-cap", onEvent: (event) => events.push(event), ...TIMING, ...options.runner });
  t.after(async () => {
    for (const { end } of loops.started.values()) end();
    await runner.close();
  });
  const capacityBacks = (runId) => events.filter((event) => event.type === "handed-back" && event.cause === "capacity" && (!runId || event.runId === runId));
  return { server, store, now, clock, loops, events, runner, capacityBacks, counts };
}

test("under computers 5, a workspace's sixth concurrent run waits queued (4-5 s at first, said once) and starts once one of the five ends", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks, now } = await setUp(t);
  for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
  await until(async () => loops.started.size === 5, "the five start");
  await run(server, "run-6");
  await until(async () => capacityBacks("run-6").length === 1, "the sixth is given back for capacity");
  const row = await server.runs.get("run-6");
  assert.equal(row.state, "queued", "it waits queued, as it was");
  assert.equal(row.runner, null);
  const wait = row.backoffUntil - now();
  assert.ok(wait > 3_000 && wait <= 5_000, `its first backoff is 4-5 s: ${wait} ms left`);
  assert.equal(loops.started.has("run-6"), false, "no loop started on it");
  const settled = await server.settings.all({ prefix: "capacity:computer:" });
  assert.equal(settled.length, 5, "five slots, the five runs'");
  assert.ok(!settled.some((slot) => slot.value.run === "run-6"));

  loops.finish("run-1");
  await until(async () => (await server.runs.get("run-1")).state === "ended", "run-1 ends");
  await until(async () => loops.started.has("run-6"), "the sixth starts once run-1's slot is free", 15_000);
  assert.equal(capacityBacks("run-6").length, 1, "said once, however many claims it waited through");
  assert.deepEqual((await server.settings.all({ prefix: "capacity:computer:" })).map((slot) => slot.value.run).sort(), ["run-2", "run-3", "run-4", "run-5", "run-6"], "run-1's slot went with its claim");
});

test("three runs back to back under the $0 numbers, a Codex harness run, a pi run and a third, all start at once: none waits", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks, counts } = await setUp(t);
  await run(server, "run-codex", { harness: "codex" });
  await run(server, "run-pi", { harness: "pi" });
  await run(server, "run-third");
  await until(async () => loops.started.size === 3, "all three start");
  assert.deepEqual(capacityBacks(), [], "none was given back for capacity");
  for (const id of ["run-codex", "run-pi", "run-third"]) assert.equal((await server.runs.get(id)).backoffUntil, null, `${id} never backed off`);
  assert.equal(counts.launch, 0, "the gate reads no launch");
});

test("a poll's claims read their capacities in one store read, never a launch read a claim: forty runs of one account claimed at once, the five past its computers given back", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks, counts } = await setUp(t, { runner: { loops: 40 } });
  for (let i = 0; i < 40; i++) await run(server, `run-${String(i).padStart(2, "0")}`, { capacity: { computers: 35, browsers: 4 } });
  await until(async () => loops.started.size === 35 && capacityBacks().length === 5, "35 start and 5 wait");
  assert.equal(counts.launch, 0, `no launch read for a claim: ${counts.launch}`);
  assert.ok(counts.launchCapacities >= 1 && counts.launchCapacities <= 10, `one capacity read a poll that claimed, never one a run: ${counts.launchCapacities}`);
});

test("what takes no slot never waits: a launch with no capacity, a run in no account, an agent with no computer, a browser or a person's paired computer", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks } = await setUp(t);
  await agentWith(server, "agent-none", undefined);
  await agentWith(server, "agent-browser", { kind: "browser", provider: "browserbase" });
  await agentWith(server, "agent-paired", { kind: "desktop", provider: "cmp-0123456789abcdef" });
  // The account is full: five runs hold its five slots.
  for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
  await until(async () => loops.started.size === 5, "the five start");
  await run(server, "run-uncapped", { capacity: null });
  await run(server, "run-alone", { workspace: null });
  await run(server, "run-none", { agent: "agent-none" });
  await run(server, "run-browser", { agent: "agent-browser" });
  await run(server, "run-paired", { agent: "agent-paired" });
  await until(async () => loops.started.size === 10, "all five more start");
  assert.deepEqual(capacityBacks(), []);
  assert.equal((await server.settings.all({ prefix: "capacity:computer:" })).length, 5, "none of them took a slot");
});

test("a backend's run under a fetch group counts with the workspace of the group's name; another account's runs never wait on it", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks } = await setUp(t);
  for (let i = 1; i <= 5; i++) await run(server, `ws-${i}`);
  await until(async () => loops.started.size === 5, "the workspace's five start");
  await run(server, "grp-acme", { workspace: null, group: "acme" });
  await run(server, "other-ws", { workspace: "globex" });
  await run(server, "other-grp", { workspace: null, group: "initech" });
  await until(async () => capacityBacks("grp-acme").length === 1, "the group run of acme's name waits with acme's");
  await until(async () => loops.started.has("other-ws") && loops.started.has("other-grp"), "the other accounts' runs start");
  assert.equal(loops.started.has("grp-acme"), false);
  assert.deepEqual(capacityBacks().map((event) => event.runId), ["grp-acme"]);
});

test("a parked run woken while its account is full is given back parked, its wake kept, and the backoff holds its answer", { timeout: 60_000 }, async (t) => {
  let wakeAt;
  const { server, loops, capacityBacks, now } = await setUp(t, {
    // Parked before the runner sees it: claimed and released parked by another runner, with a wake an hour out.
    before: async (server, now) => {
      await run(server, "run-parked");
      const claim = await server.claim("run-parked", "runner-other", { leaseMs: 30_000 });
      wakeAt = now() + 3_600_000;
      await server.release(claim, { state: "parked", wakeAt });
    },
  });
  for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
  await until(async () => loops.started.size === 5, "the five start and fill the account");
  await server.command("run-parked", { kind: "approve", body: { approval: "a1" } });
  await until(async () => capacityBacks("run-parked").length === 1, "its wake's claim is given back for capacity");
  const row = await server.runs.get("run-parked");
  assert.equal(row.state, "parked");
  assert.equal(row.wakeAt, wakeAt, "its own wake kept");
  assert.ok(row.backoffUntil > now(), "the answer waits for the backoff");
  assert.equal(loops.started.has("run-parked"), false);
});

// A stopped run needs no computer to end. Given back for its account's computers instead, a parked one would be claimed
// again at the next poll (the store's parked rule admits a stop whatever its backoff) and given back again, its stop
// never applied while the account stays full; an interrupted one would wait out each backoff the same way.
for (const [from, before, due] of [
  [
    "a parked run whose park kept no computer",
    async (server, now) => {
      await run(server, "run-stopped");
      const claim = await server.claim("run-stopped", "runner-other", { leaseMs: 30_000 });
      await server.release(claim, { state: "parked", wakeAt: now() + 3_600_000 });
    },
    () => {},
  ],
  [
    "a running run whose runner went after its first turn began",
    async (server) => {
      await run(server, "run-stopped");
      // Claimed by a runner that wrote its first turn's conversation and is gone: claimable once its lease runs out.
      const claim = await server.claim("run-stopped", "runner-other", { leaseMs: 30_000 });
      const journal = server.journal(claim);
      const id = await journal.mintId();
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
    },
    // Past that lease, well within the five's own (60 s, renewed every 50 ms): their slots stay held.
    (clock) => void (clock.skewMs += 31_000),
  ],
]) {
  test(`${from}, stopped while its account is full, ends stopped with no loop and takes no slot: a stop is never held back`, { timeout: 60_000 }, async (t) => {
    const { server, clock, loops, capacityBacks } = await setUp(t, { before });
    for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
    await until(async () => loops.started.size === 5, "the five start and fill the account");
    await server.command("run-stopped", { kind: "stop" });
    due(clock);
    const stopped = async () => (await server.runs.get("run-stopped")).state === "stopped";
    await until(async () => (await stopped()) || capacityBacks("run-stopped").length > 0, "its stop is claimed", 15_000);
    assert.deepEqual(capacityBacks("run-stopped"), [], "never given back for its account's computers");
    await until(stopped, "it ends stopped");
    const row = await server.runs.get("run-stopped");
    assert.equal(row.outcome, "stopped");
    assert.equal(row.runner, null, "its claim released");
    assert.equal(loops.started.has("run-stopped"), false, "no loop started on it");
    assert.deepEqual((await server.settings.all({ prefix: "capacity:computer:" })).map((slot) => slot.value.run).sort(), ["run-1", "run-2", "run-3", "run-4", "run-5"], "it took no slot");
    assert.deepEqual((await server.commands("run-stopped", 0)).map((command) => [command.kind, command.takenAt !== null]), [["stop", true]], "its stop taken");
  });
}

test("a batch whose capacities can't be read is given back with a backoff, said as an error: nothing is made on a guess", { timeout: 60_000 }, async (t) => {
  let failing = true;
  const { server, loops, events, capacityBacks } = await setUp(t, {
    runner: { capacityBackoff: () => 100 },
    // The runner's store, its read of a batch's capacities failing while `failing`.
    store: (store) => new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "runs") return typeof value === "function" ? value.bind(target) : value;
        return new Proxy(value, { get: (runs, name) => (name === "launchCapacities" ? async (ids) => { if (failing) throw new Error("the database is away"); return runs.launchCapacities(ids); } : typeof runs[name] === "function" ? runs[name].bind(runs) : runs[name]) });
      },
    }),
  });
  await run(server, "run-1");
  await until(async () => capacityBacks("run-1").length === 1, "given back");
  assert.ok(events.some((event) => event.type === "error" && event.step === "capacity" && event.runId === "run-1"), "said as an error");
  assert.equal((await server.runs.get("run-1")).state, "queued");
  assert.equal(loops.started.size, 0);
  failing = false;
  await until(async () => loops.started.has("run-1"), "read again, it starts");
});

test("the runner's own backoff is capacityBackoffMs unless told: 5 s doubling to 30 s", () => {
  assert.ok(capacityBackoffMs(1) <= 5_000 && capacityBackoffMs(1) >= 4_000);
  assert.ok(capacityBackoffMs(4) <= 30_000 && capacityBackoffMs(4) >= 24_000);
});

/** Run `runId`'s recorded wait for its account's computers, as its settings row holds it (undefined when none). */
const waitRow = (server, runId) => server.settings.get(`capacity-wait:${runId}`);

/** Run `runId`'s wait as its row and its recorded wait say it while no runner holds it: `{ since, retryAt }` once the
 *  recorded backoff is the row's own, else undefined. */
async function recordedWait(server, runId) {
  const row = await server.runs.get(runId);
  const wait = await waitRow(server, runId);
  return row.runner === null && wait && wait.retryAt === row.backoffUntil ? wait : undefined;
}

test("a run that waits for its account's computers records its wait, which its read says: since kept across its give-backs, retry_at its latest backoff; a claim that takes a computer deletes it", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks, now } = await setUp(t, { runner: { capacityBackoff: () => 300 } });
  for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
  await until(async () => loops.started.size === 5, "the five start");
  const queuedAt = now();
  await run(server, "run-6");
  const first = await until(() => recordedWait(server, "run-6"), "its first give-back records its wait");
  assert.ok(first.since >= queuedAt && first.since <= now(), `since is its first give-back: ${first.since - queuedAt} ms after its queue`);
  const second = await until(async () => {
    const wait = await recordedWait(server, "run-6");
    return wait && wait.retryAt !== first.retryAt ? wait : undefined;
  }, "a later give-back moves its retry", 10_000);
  assert.equal(second.since, first.since, "since kept: when the wait began");
  assert.ok(second.retryAt > first.retryAt);
  assert.equal(capacityBacks("run-6").length, 1, "still said once");

  // Its read, from the same rows: what GET /runs/{run_id} serves (store-view.ts).
  const said = await until(async () => {
    const row = await server.runs.get("run-6");
    const { waiting_for } = await capacityWaitOf(server.settings, row);
    return waiting_for && { row, waiting_for };
  }, "its read says the wait");
  assert.deepEqual(said.waiting_for, { reason: "capacity", since: new Date(first.since).toISOString(), retry_at: new Date(said.row.backoffUntil).toISOString() });

  loops.finish("run-1");
  await until(async () => loops.started.has("run-6"), "it starts once run-1's computer is free", 15_000);
  await until(async () => (await waitRow(server, "run-6")) === undefined, "the claim that took a computer deleted its wait");
  assert.deepEqual(await capacityWaitOf(server.settings, await server.runs.get("run-6")), {}, "its read says no wait");
});

test("a run cancelled while it waits for its account's computers (the cancel route's own write, as an owner's cancel, an erasure and a ban send it) ends cancelled with no loop, and its wait goes with it", { timeout: 60_000 }, async (t) => {
  const { server, loops, capacityBacks } = await setUp(t);
  for (let i = 1; i <= 5; i++) await run(server, `run-${i}`);
  await until(async () => loops.started.size === 5, "the five start");
  await run(server, "run-6");
  await until(() => recordedWait(server, "run-6"), "it waits, its wait recorded");
  await until(async () => capacityBacks("run-6").length === 1, "its give-back said");

  // POST /runs/{run_id}/cancel's write (runs-over-store.ts cancel): one cancel command row.
  assert.equal(await cancel(server, { id: "run-6", agentId: "agent-sandbox", kind: "agentic", cancelled: false, terminal: false }), true);
  await until(async () => ["stopped", "ended", "failed"].includes((await server.runs.get("run-6")).state), "it ends", 15_000);
  const row = await server.runs.get("run-6");
  assert.equal(row.outcome, "cancelled", "ended cancelled");
  assert.equal(row.runner, null);
  assert.equal(loops.started.has("run-6"), false, "no loop started on it");
  await until(async () => (await waitRow(server, "run-6")) === undefined, "its wait deleted with its end");
  assert.deepEqual(await capacityWaitOf(server.settings, row), {});
});

test("a recorded wait is said only under the backoff it recorded, with no runner holding the run: never under another backoff (an interrupt's), nor while it is claimed", { timeout: 60_000 }, async () => {
  const { server, clock, now } = await stores();
  await agentWith(server, "agent-sandbox", { kind: "sandbox", provider: "faux-sandbox" });
  await run(server, "run-w");
  const since = now() - 60_000;
  const recorded = now() + 5_000;
  // A wait recorded for the run, as a give-back records it before its release.
  await server.settings.put("capacity-wait:run-w", { since, retryAt: recorded });
  const read = async () => capacityWaitOf(server.settings, await server.runs.get("run-w"));
  assert.deepEqual(await read(), {}, "queued with no backoff: no wait said");
  const claim = await server.claim("run-w", "runner-other", { leaseMs: 30_000 });
  assert.deepEqual(await read(), {}, "claimed: no wait said");
  await server.release(claim, { state: "queued", backoffUntil: recorded + 7_000 });
  assert.deepEqual(await read(), {}, "released under another backoff (an interrupt's): no wait said");
  clock.skewMs += 13_000;
  const again = await server.claim("run-w", "runner-other", { leaseMs: 30_000 });
  await server.release(again, { state: "queued", backoffUntil: recorded });
  assert.deepEqual(await read(), { waiting_for: { reason: "capacity", since: new Date(since).toISOString(), retry_at: new Date(recorded).toISOString() } }, "under the backoff it recorded: said");
});

/** A store wrapper (setUp's `store`) whose first settings call on `key` waits until the test opens it: `reached` resolves
 *  as that call is made, before the store sees it; `open()` lets it go on. */
function heldAt(key) {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  let reach;
  const reached = new Promise((resolve) => (reach = resolve));
  let armed = true;
  const wrap = (store) => {
    const settings = new Proxy(store.settings, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args) => {
          if (armed && args[0] === key) {
            armed = false;
            reach();
            await opened;
          }
          return value.apply(target, args);
        };
      },
    });
    return new Proxy(store, {
      get(target, prop) {
        if (prop === "settings") return settings;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { wrap, reached, open: () => open() };
}

const ONE = { computers: 1, browsers: 1 };
const iso = (at) => new Date(at).toISOString();

/** While the first runner is held at its settings call on run `runId`'s wait, the runner pauses past its lease: another
 *  runner claims the run, records its own wait and gives it back under that wait's backoff. That wait, as recorded. */
async function laterClaimWaits({ server, store, clock, now }, runId) {
  clock.skewMs += TIMING.leaseMs + 1_000;
  const later = await store.claim(runId, "runner-later", { leaseMs: TIMING.leaseMs });
  assert.ok(later, "claimable again once the first claim's lease ran out");
  const wait = { since: now() - 1_000, retryAt: now() + 3_600_000 };
  await server.settings.put(`capacity-wait:${runId}`, wait);
  await store.release(later, { state: "queued", backoffUntil: wait.retryAt });
  return wait;
}

test("a runner that lost its claim while it gave the run back for capacity never overwrites the wait a later claim recorded: its write is fenced", { timeout: 60_000 }, async (t) => {
  const held = heldAt("capacity-wait:run-x");
  const set = await setUp(t, { store: held.wrap });
  const { server, loops, events } = set;
  await run(server, "run-a", { capacity: ONE });
  await until(async () => loops.started.has("run-a"), "run-a starts, its account's one computer taken");
  await run(server, "run-x", { capacity: ONE });
  await held.reached;
  const wait = await laterClaimWaits(set, "run-x");
  held.open();
  await until(async () => events.some((event) => event.type === "error" && event.runId === "run-x" && event.step === "capacity give-back"), "the first runner's give-back is refused");
  assert.deepEqual(await waitRow(server, "run-x"), wait, "the later claim's wait stays as it recorded it");
  assert.deepEqual(await capacityWaitOf(server.settings, await server.runs.get("run-x")), { waiting_for: { reason: "capacity", since: iso(wait.since), retry_at: iso(wait.retryAt) } }, "its read says the later wait");
  assert.equal(events.some((event) => event.type === "error" && event.runId === "run-x" && event.step === "capacity wait"), false, "a fenced write is no error of its own");
});

test("a runner that lost its claim after its gate took a computer never deletes the wait a later claim recorded: its delete is fenced", { timeout: 60_000 }, async (t) => {
  const held = heldAt("capacity-wait:run-y");
  const set = await setUp(t, { store: held.wrap });
  const { server, loops, events } = set;
  await run(server, "run-y", { capacity: ONE });
  await held.reached;
  const wait = await laterClaimWaits(set, "run-y");
  held.open();
  await until(async () => loops.started.has("run-y"), "the first runner's gate goes on to its loop");
  assert.deepEqual(await waitRow(server, "run-y"), wait, "the later claim's wait stays");
  assert.deepEqual(await capacityWaitOf(server.settings, await server.runs.get("run-y")), { waiting_for: { reason: "capacity", since: iso(wait.since), retry_at: iso(wait.retryAt) } }, "its read says the later wait");
  assert.equal(events.some((event) => event.type === "error" && event.runId === "run-y" && event.step === "capacity wait"), false, "a fenced delete is no error of its own");
});

// A claim of a turn that lost its runner is never given back before its loop starts (runner.ts keepsLost): a release
// would start its count of lost runners again, so a turn that takes runners down would never reach maxLostRunners while
// its account stayed full. Such a claim starts over its account's computers; a fresh claim of the same account waits.
const SHORT = { leaseMs: 400, renewEveryMs: 100, stopMarginMs: 100, pollMs: 20, commandPollMs: 20, interruptBackoffMs: 60_000 };

/** Loops that start and hold until stopped; `starts` lists each loop's runner and run, in order. */
function holdingLoops() {
  const starts = [];
  const createLoop = () => {
    let stopNow;
    const stopped = new Promise((resolve) => (stopNow = resolve));
    return {
      async start(claim) {
        starts.push([claim.runner, claim.runId]);
        await stopped;
        return { state: "interrupted" };
      },
      async command() {
        return { taken: true };
      },
      async stop() {
        stopNow();
      },
    };
  };
  return { starts, createLoop };
}

/** "run-lost" of account acme (computers 1) is started on runner-a, which dies holding it (killed, no release). Once its
 *  lease runs out, "run-holder" of the same account is claimed elsewhere and takes the account's one computer, sweeping
 *  the lost claim's slot, as a take does once that run is no longer claimed. The account is then full, and run-lost's
 *  next claim is one that lost its runner. */
async function lostInFullAccount(t, runnerCount) {
  const { server, runners, now } = await stores({ runners: runnerCount });
  await agentWith(server, "agent-sandbox", { kind: "sandbox", provider: "faux-sandbox" });
  await run(server, "run-lost", { capacity: ONE });
  const loops = holdingLoops();
  const started = [];
  const startOn = (index, extra = {}) => {
    const runner = startRunner({ store: runners[index], createLoop: loops.createLoop, name: `runner-${"abcdefgh"[index]}`, ...SHORT, ...extra });
    started.push(runner);
    return runner;
  };
  t.after(async () => {
    for (const runner of started) await runner.close();
  });
  const first = startOn(0);
  await until(async () => loops.starts.length === 1, "runner-a starts run-lost");
  const [slot] = await server.settings.all({ prefix: "capacity:computer:" });
  assert.equal(slot.value.run, "run-lost", "run-lost took the account's one computer");
  first.kill();
  await until(async () => ((await server.runs.get("run-lost")).claimedUntil ?? 0) < now(), "run-lost's lease runs out");
  await run(server, "run-holder", { capacity: ONE });
  const held = await server.runs.claimMany("runner-x", 1, { leaseMs: 120_000, except: ["run-lost"] });
  assert.deepEqual(held.map((claim) => claim.runId), ["run-holder"], "run-holder is claimed elsewhere");
  const prefix = slot.key.slice(0, -"run-lost".length);
  const slots = { settings: server.settings, runs: server.runs, now };
  assert.equal(await takeSlot(slots, `${prefix}run-holder`, prefix, 1, "run-holder", computerLive(slots)), "taken", "run-holder takes the computer, the lost claim's slot swept");
  assert.deepEqual((await server.settings.all({ prefix })).map((row) => row.value.run), ["run-holder"], "the account is full");
  return { server, loops, startOn };
}

test("a claim that lost its runner (lost 1) starts in a full account, over its computers, and is not given back", { timeout: 60_000 }, async (t) => {
  const { server, loops, startOn } = await lostInFullAccount(t, 2);
  const events = [];
  startOn(1, { leaseMs: 60_000, renewEveryMs: 50, onEvent: (event) => events.push(event) });
  await until(async () => loops.starts.length === 2, "runner-b starts run-lost", 15_000);
  assert.deepEqual(loops.starts, [["runner-a", "run-lost"], ["runner-b", "run-lost"]]);
  const attempts = await server.runAttempts.forRun("run-lost");
  assert.deepEqual(attempts.map((row) => [row.runner, row.cause]), [["runner-a", null], ["runner-b", "crash"]], "runner-b's claim took the turn over from a lost runner");
  assert.deepEqual(events.filter((event) => event.type === "handed-back").map((event) => [event.runId, event.cause]), [], "never given back");
  const row = await server.runs.get("run-lost");
  assert.deepEqual([row.state, row.runner], ["running", "runner-b"], "held by runner-b, its loop running");
});

test("a fresh claim (no lost runner) in that full account still waits for its computers", { timeout: 60_000 }, async (t) => {
  const { server, loops, startOn } = await lostInFullAccount(t, 2);
  await run(server, "run-fresh", { capacity: ONE });
  const events = [];
  startOn(1, { leaseMs: 60_000, renewEveryMs: 50, onEvent: (event) => events.push(event) });
  await until(async () => events.some((event) => event.type === "handed-back" && event.cause === "capacity" && event.runId === "run-fresh"), "run-fresh is given back for capacity", 15_000);
  assert.ok(!loops.starts.some(([, runId]) => runId === "run-fresh"), "no loop started on it");
  const row = await server.runs.get("run-fresh");
  assert.deepEqual([row.state, row.runner], ["queued", null], "it waits queued");
});

test("a turn that takes its runners down in a full account still fails at maxLostRunners, its waits never starting the count again", { timeout: 60_000 }, async (t) => {
  assert.equal(MAX_LOST_RUNNERS, 3);
  const { server, loops, startOn } = await lostInFullAccount(t, 4);
  for (const [index, name] of [[1, "runner-b"], [2, "runner-c"]]) {
    const runner = startOn(index);
    await until(async () => loops.starts.length === index + 1, `${name} starts run-lost over the full account`, 15_000);
    runner.kill();
    await until(async () => ((await server.runs.get("run-lost")).claimedUntil ?? 0) < Date.now(), `${name}'s lease runs out`);
  }
  startOn(3, { leaseMs: 60_000, renewEveryMs: 50 });
  const row = await until(async () => {
    const found = await server.runs.get("run-lost");
    return found.state === "failed" && found.runner === null && found;
  }, "the fourth claim fails the run", 15_000);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.deepEqual(loops.starts.map(([runner]) => runner), ["runner-a", "runner-b", "runner-c"], "runner-d started no loop");
  assert.deepEqual((await server.runAttempts.forRun("run-lost")).map((attempt) => attempt.cause), [null, "crash", "crash", "crash"]);
});
