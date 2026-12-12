// One claim may open more than one session. Commands wait for the
// first open or the end of that claim. A raise waits for open alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { createClaimPhase } from "../dist/runner/loop/claim-phase.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const job = { type: "recovery", pending: false };
const learning = { type: "recovery", pending: true };
const step = { type: "look-back" };
const cleanup = { type: "cleanup" };

// Every opening supplies its own evidence, even after a previous pass
// learned. The requests on the new pass see the result synchronously.
const name = ({ type, pending }) => type === "recovery" ? (pending ? "saved turn" : "job") : type;
for (const initial of [job, learning]) {
  for (const [event, expected] of [[job, false], [learning, true], [step, true], [cleanup, false]]) {
    test(name(initial) + " then " + name(event) + " sets the request role immediately", () => {
      const phase = createClaimPhase({});
      assert.equal(phase.reflecting, false);
      phase.move(initial);
      assert.equal(phase.reflecting, initial.pending);
      phase.move(event);
      assert.equal(phase.reflecting, expected);
    });
  }
}

test("a restart changes the role without replacing the claim's ready promise", async () => {
  const phase = createClaimPhase({});
  const original = phase.ready;
  const seen = [];
  original.then(() => seen.push("ready"));
  const before = phase.readyOrOver().then(() => seen.push("first"));
  phase.move(learning);
  await drain();
  assert.deepEqual(seen, []);
  phase.opened();
  await before;
  phase.move(job);
  assert.equal(phase.ready, original);
  await phase.readyOrOver();
  phase.opened();
  phase.move(cleanup);
  assert.equal(phase.ready, original);
  assert.deepEqual(seen, ["ready", "first"]);
});

test("an opening or a settlement belongs only to its claim", async () => {
  const ending = Promise.withResolvers();
  const a = createClaimPhase({});
  const b = createClaimPhase({ settled: ending.promise });
  assert.notEqual(a.ready, b.ready);
  const seen = [];
  b.ready.then(() => seen.push("other ready"));
  const other = b.readyOrOver().then(() => seen.push("other over"));
  a.move(learning);
  a.opened();
  await a.readyOrOver();
  assert.equal(b.reflecting, false);
  assert.deepEqual(seen, []);
  ending.resolve({ state: "interrupted" });
  await drain();
  assert.deepEqual(seen, ["other over"]);
  await other;
});

test("each wait samples settlement once, including before start attaches it", async () => {
  let settled;
  let reads = 0;
  const phase = createClaimPhase({ get settled() { reads++; return settled; } });
  const seen = [];
  const first = phase.readyOrOver().then(() => seen.push("first"));
  const attached = Promise.withResolvers();
  settled = attached.promise;
  const second = phase.readyOrOver().then(() => seen.push("second"));
  const over = phase.over().then(() => seen.push("over"));
  assert.equal(reads, 3);
  attached.resolve({ state: "ended" });
  await drain();
  assert.deepEqual(seen, ["over", "second"]);
  await Promise.all([second, over]);
  phase.opened();
  await first;
  assert.deepEqual(seen, ["over", "second", "first"]);
  assert.equal(reads, 3);
});

// Count microtasks against a separate chain started immediately after
// the event. An async wrapper around the race adds a visible turn.
for (const winner of ["open", "resolve", "reject"]) {
  test(winner + " wakes a command at the original turn", async () => {
    const end = Promise.withResolvers();
    const phase = createClaimPhase({ settled: end.promise });
    let tick = 0;
    let observed;
    const wait = phase.readyOrOver().then((result) => { observed = [result, tick]; }, error => { observed = error; });
    if (winner === "open") phase.opened();
    else if (winner === "resolve") end.resolve({ state: "failed" });
    else end.reject(new Error("the session never opened"));
    const count = () => { if (++tick < 6) queueMicrotask(count); };
    queueMicrotask(count);
    await drain();
    assert.deepEqual(observed, [undefined, winner === "open" ? 1 : 2]);
    await wait;
  });
}

const kinds = ["browser_hand_back", "computer_take_over", "computer_start", "computer_call", "approve"];
const row = (kind, index) => ({
  id: index + 1, runId: "run-1", kind, createdAt: T0,
  body: { approval: "missing", content: "Hello." },
});

async function onClaim(t, onOpen, turnEnd, extra = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const adapter = {
    id: "cli", check: () => [],
    async open(spec, io) {
      await onOpen(io);
      return {
        state: "new",
        async send() {
          await io.writer.append([{ kind: "sent", data: null }]);
          io.onEvent({ type: "text", delta: "Done." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        turnEnd,
        async recover() {}, async settleOpenTurn() {},
        async interrupt() {}, async close() {},
      };
    },
  };
  const make = createAdapterLoop(() => ({
    ...extra, adapter, input: "Job.", record: "loop", gate: () => "allow",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
  }), { now: () => T0, tracing: Promise.resolve(undefined) });
  const loop = make({
    journal: () => store.journal(claim), delivered: Promise.resolve(),
    signal: new AbortController().signal, flush: () => store.flush(),
    redact: heldRedactor((text) => text),
  });
  return { claim, loop };
}

// Pause after the harness is available but before the session is.
// On success hold the first turn so every caller can read live state.
async function duringOpen(t, fail) {
  const opening = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { claim, loop } = await onClaim(t, async () => {
    opening.resolve();
    await resume.promise;
    if (fail) throw new Error("could not open the session");
  }, () => answer.promise);
  const started = loop.start(claim);
  const running = fail ? assert.rejects(started, /could not open the session/) : started;
  await Promise.race([opening.promise, running]);
  const done = [];
  const send = (kind, i) => loop.command(row(kind, i)).then((result) => {
    done.push(kind);
    return result;
  });
  const commands = fail ? [...kinds, "steer"] : kinds;
  const outcomes = Promise.all(commands.map(send));
  const raise = send("raise", commands.length);
  try {
    await drain();
    assert.deepEqual(done, []);
    resume.resolve();
    const results = await outcomes;
    if (fail) {
      await running;
      await drain();
      assert.ok(!done.includes("raise"));
    } else {
      assert.deepEqual(await raise, { refused: "This run has no cap to raise: a cap is named when a run starts." });
    }
    return results;
  } finally {
    resume.resolve();
    answer.resolve({ status: "completed" });
    await running;
  }
}

test("a failed open wakes all six command paths and leaves the raise pending", { timeout: 30_000 }, async t => {
  const later = "the run is parking or ending: the row waits for its next claim";
  assert.deepEqual(await duringOpen(t, true), [
    { later: "the run is parking or ending: the hand-back waits for its next claim" },
    { later }, { later },
    { refused: "The run's computer is not up now: the run is starting, parking or ending." },
    { later: "the run is parking or ending: the answer waits for its next claim" },
    { later: "the run is parking: the steer waits for its resume" },
  ]);
});

test("commands buffered while opening read the pass that became ready", { timeout: 30_000 }, async t => {
  assert.deepEqual(await duringOpen(t, false), [
    { refused: "This run's agent has not asked for you in its browser." },
    { refused: "This run has no desktop or phone up now." },
    { refused: "This run does not hold its computer: start it with hold: true." },
    { refused: "This run has no computer that takes protocol calls: none, or a browser." },
    { refused: 'no call of this run waits for approval "missing"' },
  ]);
});

// Only a job request looks up the model for the cap's wrap-up note.
// Sample the same port at open, inside the end step and on pass release.
// The last read happens after the claim's cleanup has reset the role.
test("a job learns only during its look-back, including across an await", { timeout: 30_000 }, async t => {
  const reads = [];
  const events = [];
  let port;
  function probe(at) {
    events.push(at);
    port.note(at);
  }
  const { claim, loop } = await onClaim(t, io => {
    port = io.models;
    probe("opening");
  }, async () => ({ status: "completed" }), {
    agentId: "agent-1", runCap: { capUsd: () => undefined, modelOf(model) { reads.push(model); } },
    async endOfRun() {
      probe("learning");
      await Promise.resolve();
      probe("still learning");
    },
    async release() { probe("release"); },
  });
  assert.equal((await loop.start(claim)).state, "ended");
  assert.deepEqual(events, ["opening", "learning", "still learning", "release"]);
  assert.deepEqual(reads, ["opening", "release"]);
});
