// A phase can create the root while another lookup is still in flight.
// Count the actual lookups and keep each commit separate in the trace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { hadComputer } from "../dist/runner/computer-journal.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { createClaimOpen } from "../dist/runner/loop/claim-open.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { HOST_PHASE } from "../dist/timeline/index.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const computer = { kind: KINDS.computerMade, data: { computer: "desktop" } };
const phase = (summary, at = T0) => ({ kind: HOST_PHASE, data: { summary, at } });

function claim() {
  const live = { context: "before", said: () => "[cut]" };
  const beginPass = createClaimOpen(live);
  return { live, beginPass };
}

function fixture(pass, found) {
  const calls = [];
  const commits = [];
  const making = Promise.withResolvers();
  const host = pass.bind({
    conversation(id, context) {
      assert.equal(id, ROOT_CONVERSATION_ID);
      calls.push(["lookup", context]);
      return Promise.resolve(found);
    },
    root(context) {
      calls.push(["root", context]);
      return making.promise;
    },
    async commit(write, context) {
      calls.push(["commit", context]);
      const entries = [];
      commits.push(entries);
      await write({ async appendEntry(id, entry) {
        assert.equal(id, ROOT_CONVERSATION_ID);
        entries.push(entry);
      } });
    },
  });
  return { ...host, calls, commits, making, finish: () => Promise.all([...pass.phaseWrites]) };
}

test("two phases and a computer share the creating commit in queue order", async t => {
  let ticks = 0;
  t.mock.method(Date, "now", () => T0 + ticks++);
  const { beginPass, live } = claim();
  const pass = beginPass();
  const h = fixture(pass);
  const made = h.computerMade("desktop");
  h.phase("one");
  h.phase("two");
  live.context = "after";
  await made;
  assert.deepEqual(h.calls, [
    ["lookup", "before"], ["lookup", "before"], ["lookup", "before"],
    ["root", "after"], ["root", "after"],
  ]);
  const receivers = [];
  const caught = h.making.promise.catch;
  h.making.promise.catch = function (onRejected) {
    receivers.push(this);
    return caught.call(this, onRejected);
  };
  const ready = pass.waitForRoot();
  assert.equal(receivers.length, 1);
  assert.equal(receivers[0], h.making.promise);
  assert.equal(pass.phaseWrites.size, 2);
  assert.deepEqual(pass.takeForCreation(), [computer, phase("one"), phase("two", T0 + 1)]);
  assert.equal(pass.rootMade, true);
  h.making.resolve();
  await ready;
  await h.finish();
  assert.equal(pass.phaseWrites.size, 0);
  h.phase("three");
  await h.finish();
  assert.equal(ticks, 3);
  assert.deepEqual(h.commits, [[phase("three", T0 + 2)]]);
  assert.equal(h.calls.length, 6);
  assert.deepEqual(h.calls.at(-1), ["commit", "after"]);
});

test("an empty lookup completed after creation writes separately on its original pass", async t => {
  t.mock.method(Date, "now", () => T0);
  const { beginPass, live } = claim();
  const first = beginPass();
  const lookup = Promise.withResolvers();
  const a = fixture(first, lookup.promise);
  a.phase("old");
  const pending = a.computerMade("desktop");
  assert.deepEqual(first.takeForCreation(), []);
  const second = beginPass();
  const b = fixture(second);
  await b.computerMade("phone");
  live.context = "resumed";
  lookup.resolve(undefined);
  await pending;
  await drain();
  assert.deepEqual(a.calls, [
    ["lookup", "before"], ["lookup", "before"], ["commit", "resumed"], ["commit", "resumed"],
  ]);
  assert.deepEqual(a.commits, [[phase("old")], [computer]]);
  assert.equal(second.rootMade, false);
  assert.deepEqual(second.takeForCreation(), []);
  assert.deepEqual(b.calls, []);
});

test("a root from an earlier claim takes each new entry in its own commit", async t => {
  t.mock.method(Date, "now", () => T0);
  const pass = claim().beginPass();
  const h = fixture(pass, { id: ROOT_CONVERSATION_ID });
  await h.computerMade("desktop");
  await h.computerMade("phone");
  h.phase("new");
  await h.finish();
  assert.deepEqual(h.calls, [
    ["lookup", "before"], ["commit", "before"], ["lookup", "before"], ["commit", "before"],
  ]);
  assert.deepEqual(h.commits, [[computer], [phase("new")]]);
  assert.equal(pass.rootMade, false);
});

test("a competing creator leaves one ordered batch for the phase to flush", async t => {
  t.mock.method(Date, "now", () => T0);
  const pass = claim().beginPass();
  const h = fixture(pass);
  await h.computerMade("desktop");
  h.phase("one");
  h.phase("two");
  h.making.resolve();
  await h.finish();
  assert.deepEqual(h.commits, [[computer, phase("one"), phase("two")]]);
  assert.deepEqual(h.calls.map(([name]) => name), ["lookup", "lookup", "lookup", "root", "root", "commit"]);
  assert.deepEqual(pass.takeForCreation(), []);
});

test("a rejected root write warns once and leaves the entries for creation", async t => {
  t.mock.method(Date, "now", () => T0);
  const warnings = [];
  t.mock.method(console, "warn", line => warnings.push(line));
  const pass = claim().beginPass();
  const h = fixture(pass);
  h.phase("waiting");
  await Promise.resolve();
  h.making.reject(new Error("private"));
  await h.finish();
  assert.deepEqual(h.calls, [["lookup", "before"], ["root", "before"]]);
  assert.deepEqual(warnings, ["[runner] a phase row was not written: [cut]"]);
  assert.deepEqual(pass.takeForCreation(), [phase("waiting")]);
  assert.equal(pass.phaseWrites.size, 0);
});

// Stop the phase at its lookup. The failed spec must wait for that
// write before it decides whether to make a root for the runner row.
test("setup failure waits for the phase and keeps the computer in the creating commit", { timeout: 30_000 }, async t => {
  const { store } = await storeOn(t);
  await queued(store);
  const owned = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  t.mock.method(Date, "now", () => T0);
  const journal = store.journal(owned);
  const commits = [];
  const commit = journal.commit.bind(journal);
  journal.commit = (batches, ...rest) => {
    const entries = batches.flat().filter(item => item.type === "entry").map(item => item.value);
    if (entries.length) commits.push(entries);
    return commit(batches, ...rest);
  };
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let lookups = 0;
  let roots = 0;
  const make = createAdapterLoop(async (_, run) => {
    const harness = run.harness;
    let waitForPhase = false;
    const find = harness.conversation.bind(harness);
    const root = harness.root.bind(harness);
    t.mock.method(harness, "root", context => { roots++; return root(context); });
    t.mock.method(harness, "conversation", (id, context) => {
      if (id === ROOT_CONVERSATION_ID) lookups++;
      if (waitForPhase && id === ROOT_CONVERSATION_ID) {
        waitForPhase = false;
        paused.resolve();
        return resume.promise;
      }
      return find(id, context);
    });
    await run.computerMade("desktop");
    await run.computerMade("phone");
    waitForPhase = true;
    run.phase("starting");
    throw new Error("setup failed");
  }, { now: () => T0, tracing: Promise.resolve(undefined) });
  const loop = make({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    redact: heldRedactor(text => text), flush: () => store.flush(),
  });
  const running = loop.start(owned);
  try {
    await Promise.race([paused.promise, running]);
    await drain();
    assert.equal(lookups, 2, "the first computer and the phase each looked once");
    assert.equal(roots, 0);
    assert.deepEqual(commits, []);
  } finally {
    resume.resolve(undefined);
    await running;
  }
  assert.deepEqual(commits.map(batch => batch.map(entry => entry.kind)), [
    [HOST_PHASE, KINDS.computerMade, HOST_PHASE], [KINDS.end],
  ]);
  const [runner, made, step] = commits[0];
  assert.equal(runner.data.runner, "owner");
  assert.deepEqual(made.data, computer.data);
  assert.equal(step.data.summary, "starting");
  assert.deepEqual([runner.data.at, step.data.at], [T0, T0]);
  assert.equal(await hadComputer(store.readJournal(owned.runId), BACKGROUND_CONTEXT), true);
});
