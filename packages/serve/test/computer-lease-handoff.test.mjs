import assert from "node:assert/strict";
import { test } from "node:test";
import {
  endingKept, endingKeptMachine, keepKept,
} from "../dist/workspace/computer-kept.js";
import { leaveComputer, takeLeft } from "../dist/workspace/computer-left.js";

const holder = { runner: "runner", incarnation: "one" };
const match = { provider: "modal", kind: "sandbox", folder: "archil" };
const claim = { server: "server", startedAt: 10, runId: "work", epoch: 3 };

function machine(id, drop) {
  return { ...claim, ...match, epoch: 2, holder, id, name: id, disk: "disk", drop };
}

test("a local handoff is available at 59,999 ms and expires at 60,000 ms", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const calls = [];
  const first = machine("first", async () => { calls.push(["first", Date.now()]); });
  const second = { ...machine("second", async () => { calls.push(["second", Date.now()]); }), runId: "other" };
  leaveComputer(first);
  leaveComputer(second);

  t.mock.timers.tick(59_999);
  assert.deepEqual(calls, []);
  assert.equal(takeLeft(claim, holder, match), first);
  assert.equal(takeLeft(claim, holder, match), undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [["second", 60_000]]);
  assert.equal(takeLeft({ ...claim, runId: "other" }, holder, match), undefined);
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, [["second", 60_000]]);
});

test("a rejected local take leaves the exact entry for a matching later claim", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const entry = machine("box", async () => { calls.push("drop"); });
  leaveComputer(entry);
  for (const [who, runner, spec] of [
    [{ ...claim, server: "another" }, holder, match],
    [{ ...claim, startedAt: 11 }, holder, match],
    [{ ...claim, runId: "another" }, holder, match],
    [{ ...claim, epoch: 1 }, holder, match],
    [{ ...claim, epoch: 2 }, holder, match],
    [claim, undefined, match],
    [claim, { ...holder, runner: "another" }, match],
    [claim, { ...holder, incarnation: "two" }, match],
    [claim, holder, { ...match, provider: "another" }],
    [claim, holder, { ...match, kind: "desktop" }],
    [claim, holder, { ...match, folder: "sync" }],
    [claim, holder, { ...match, folder: undefined }],
  ]) {
    assert.equal(takeLeft(who, runner, spec), undefined, JSON.stringify([who, runner, spec]));
  }
  assert.equal(takeLeft(claim, holder, match), entry);
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, []);
});

// Deliver even a cancelled callback to check the identity guard independently of timer cancellation.
function captureTimers(t, calls) {
  const callbacks = [];
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    const id = callbacks.push(callback);
    calls.push(["schedule", id, ms]);
    return { id, unref() { calls.push(["unref", id]); } };
  });
  t.mock.method(globalThis, "clearTimeout", ({ id }) => { calls.push(["clear", id]); });
  return callbacks;
}

test("a pending drop and a stale timer cannot take a replacement with the same provider id", async (t) => {
  const calls = [];
  const callbacks = captureTimers(t, calls);
  const pending = Promise.withResolvers();
  const old = machine("box", async () => {
    calls.push(["dropping", takeLeft(claim, holder, match)]);
    await pending.promise;
    calls.push(["dropped"]);
  });
  const next = machine("box", async () => { calls.push(["wrong drop"]); });
  leaveComputer(old, 100);
  leaveComputer(next, 200);
  const before = [
    ["schedule", 1, 100], ["unref", 1], ["clear", 1], ["dropping", undefined],
    ["schedule", 2, 200], ["unref", 2],
  ];
  assert.deepEqual(calls, before);
  callbacks[0]();
  assert.deepEqual(calls, before);
  assert.equal(takeLeft(claim, holder, match), next);
  callbacks[1]();
  pending.resolve();
  await pending.promise;
  assert.deepEqual(calls, [...before, ["clear", 2], ["dropped"]]);
});

test("taking a local entry cancels its timer without disposing of the adopted machine", (t) => {
  const calls = [];
  const callbacks = captureTimers(t, calls);
  const entry = machine("box", async () => { calls.push(["drop"]); });
  leaveComputer(entry);
  assert.equal(takeLeft(claim, holder, match), entry);
  callbacks[0]();
  assert.deepEqual(calls, [["schedule", 1, 60_000], ["unref", 1], ["clear", 1]]);
});

const parked = {
  provider: "modal", kind: "sandbox", id: "box", name: "box", epoch: 2, until: 600_010,
  started: 10, runner: "runner", incarnation: "one",
};
const ending = { ...parked, ending: true };
const taking = { ...parked, taking: 3 };

function observe(row, calls) {
  return {
    async get(key) {
      calls.push(["read", key]);
      return row;
    },
    async replaceIf(key, was, next, fence) {
      calls.push(["replace", key, was, next, fence]);
      return true;
    },
  };
}

test("the run end and the provider sweep respect a newer take and the exact observed row", async () => {
  const read = ["read", "computer_kept:work"];
  const left = { kind: "left", id: "box" };
  const marked = { kind: "marked", kept: ending };
  for (const [row, epoch, verdict] of [
    [taking, 2, left],
    [taking, 3, marked],
    [parked, 1, left],
    [{ ...parked, started: 11 }, 3, left],
  ]) {
    const calls = [];
    assert.deepEqual(await endingKept(observe(row, calls), "work", epoch, 10), verdict);
    assert.deepEqual(calls, verdict === left ? [read] : [read, ["replace", read[1], row, ending, undefined]]);
  }
  const calls = [];
  const machine = { provider: "modal", id: "box" };
  assert.deepEqual(await endingKeptMachine(observe(taking, calls), "work", machine), left);
  assert.deepEqual(await endingKeptMachine(observe(parked, calls), "work", machine, taking), left);
  assert.deepEqual(await endingKeptMachine(observe(parked, calls), "work", machine, parked), marked);
  assert.deepEqual(calls, [read, read, read, ["replace", read[1], parked, ending, undefined]]);
});

test("a park consults the other runner only for a live row that can still be taken", async () => {
  const next = { ...parked, id: "new", epoch: 3 };
  const read = ["read", "computer_kept:work"];
  const replace = (was, row) => ["replace", read[1], was, row, claim];
  const ended = { ...parked, ended: true };
  for (const [row, live, result, expected] of [
    [{ ...parked, started: 11 }, [], undefined, [read]],
    [ending, [], undefined, [read]],
    [taking, [], undefined, [read, replace(taking, ending)]],
    [ended, [], next, [read, replace(ended, next)]],
    [parked, [holder], undefined, [read, "live", replace(parked, ending)]],
    [parked, [], next, [read, "live", replace(parked, next)]],
  ]) {
    const calls = [];
    const runners = { live: async () => { calls.push("live"); return live; } };
    assert.deepEqual(await keepKept(observe(row, calls), "work", next, { runners }, claim), result);
    assert.deepEqual(calls, expected);
  }
});

test("a park that loses a write checks the replacement before trying again", async () => {
  const observed = { note: "older writer", ...parked };
  const next = { ...parked, id: "new", epoch: 3 };
  const changed = { ...observed, taking: 4 };
  const calls = [];
  const rows = [observed, changed];
  const settings = {
    async get(key) {
      calls.push(["read", key]);
      return rows.shift();
    },
    async replaceIf(key, was, row, fence) {
      calls.push(["replace", key, JSON.stringify(was), JSON.stringify(row), fence]);
      return was === changed;
    },
  };
  const runners = { live: async () => { calls.push("live"); return []; } };
  assert.equal(await keepKept(settings, "work", next, { runners }, claim), undefined);
  // Match the exact bytes observed, but write the keeper in its usual field order.
  assert.deepEqual(calls, [
    ["read", "computer_kept:work"], "live",
    ["replace", "computer_kept:work", JSON.stringify(observed), JSON.stringify(next), claim],
    ["read", "computer_kept:work"],
    ["replace", "computer_kept:work", JSON.stringify(changed), JSON.stringify(ending), claim],
  ]);
});
