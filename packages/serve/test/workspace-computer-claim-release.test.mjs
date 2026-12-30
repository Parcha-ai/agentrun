import assert from "node:assert/strict";
import { test } from "node:test";
import { traceClaim } from "./workspace-computer-trace.mjs";

const key = "computer_kept:run";
const local = 1_764_547_200_000;
const storeTime = local + 90_000;
const row = { provider: "e2b", kind: "desktop", id: "c1", name: "c1", epoch: 3, until: storeTime + 600_000, started: local };

function gate() {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  return {
    entered: entered.promise, resume: held.resolve,
    async wait() { entered.resolve(); await held.promise; },
  };
}

// Observe the store that serves the live view. Keep the two clocks apart even when a write stalls.
async function desktop(t) {
  const { claim, events, mark, intervals, hooks } = traceClaim(t, { kind: "desktop", provider: "e2b" });
  const revoked = Promise.withResolvers();
  let store;
  const answer = await claim(3, {
    spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "open", cpus: 2, memoryMb: 4096 }),
    compute: {
      env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.000002" },
      ledger: { paid: { admit: async () => ({}), settle: async (_, usd) => usd } },
      every: () => () => mark("meter stopped"),
    },
    openComputerView: async (opened) => {
      store = opened.store;
      return { ok: true, view: { close: (why) => mark("view", why) } };
    },
    revokeMount: async () => { mark("revoke"); revoked.resolve(); },
  });
  events.length = 0;
  const { settings, computerIntervals: times } = store;
  store.sealedKeys.clock = async () => {
    mark("clock");
    await hooks.clock?.();
    return storeTime;
  };
  const { putIfAbsent, removeIf } = settings;
  settings.putIfAbsent = async (...args) => {
    mark("reserve", args[0], JSON.stringify(args[1]));
    return putIfAbsent(...args);
  };
  settings.removeIf = async (...args) => {
    const removed = await removeIf(...args);
    mark("drop", removed);
    return removed;
  };
  for (const name of ["kept", "ended", "owedForRun"]) {
    const write = times[name];
    times[name] = async (...args) => {
      mark(name);
      await hooks[name]?.();
      return write(...args);
    };
  }
  return { ...answer, events, hooks, store, intervals, revoked: revoked.promise, read: () => settings.get(key) };
}

const reserved = [["clock"], ["reserve", key, JSON.stringify(row)]];
const closed = [["view", "released"], ["close", "c1"]];
const done = [...closed, ["delete", "c1"], ["meter stopped"], ["ended"], ["revoke"]];
const keeping = [["meter stopped"], ["kept"]];
const parked = (cause) => [["view", { parked: cause, until: local + 600_000 }], ["close", "c1"]];
const expired = [["delete", "c1"], ["ended"], ["revoke"]];

test("ordinary release shares its promise before and after cleanup, and rules out a later park", async (t) => {
  const c = await desktop(t);
  const first = c.release();
  assert.equal(c.release(), first);
  assert.equal(await c.park("answer"), false);
  assert.equal(c.release(), first);
  assert.equal(await c.leave(), false);
  assert.equal(await c.keepRow(), false);
  await c.settle();
  assert.deepEqual(c.events, [...done, ["owedForRun"]]);
});

test("a completed park owns release and rules out another park or leave until local expiry", async (t) => {
  const c = await desktop(t);
  assert.equal(await c.keepRow(), true);
  t.mock.timers.tick(500);
  assert.equal(await c.park("answer"), true);
  const joined = c.release();
  await joined;
  assert.equal(await c.park("approval"), false);
  assert.equal(await c.leave(), false);
  assert.equal(c.release(), joined);
  t.mock.timers.tick(599_499);
  assert.deepEqual(c.events, [...reserved, ...keeping, ...parked("answer")]);
  assert.deepEqual(await c.read(), row);
  t.mock.timers.tick(1);
  await c.revoked;
  assert.deepEqual(c.events.slice(-3), expired);
  assert.deepEqual(await c.intervals(), [["e2b", "c1", 0, true, 600_000, 500]]);
});

test("two reservations share one write and release waits for it before taking the row back", async (t) => {
  const c = await desktop(t);
  const clock = gate();
  c.hooks.clock = clock.wait;
  const first = c.keepRow();
  await clock.entered;
  const second = c.keepRow();
  const release = c.release();
  const park = c.park("cap");
  assert.notEqual(second, first); // Public boolean wrappers share the underlying write.
  assert.deepEqual(c.events, [["clock"]]);
  clock.resume();
  assert.deepEqual(await Promise.all([first, second, release, park]), [true, true, undefined, false]);
  assert.equal(await c.read(), undefined);
  assert.equal(await c.keepRow(), true);
  assert.deepEqual(c.events, [...reserved, ["drop", true], ...done]);
});

test("a successor's row and its computer survive release of the original reservation", async (t) => {
  const c = await desktop(t);
  assert.equal(await c.keepRow(), true);
  const next = { ...row, epoch: 4 };
  await c.store.settings.put(key, next);
  await c.release();
  // The computer is the successor's by now: this release ends its own view, connection and time, and deletes nothing.
  assert.deepEqual(c.events, [...reserved, ["drop", false], ...closed, ["meter stopped"]]);
  assert.deepEqual(await c.read(), next);
});

test("a failed clock read is a cached miss even after the clock recovers", async (t) => {
  const c = await desktop(t);
  c.hooks.clock = () => { throw new Error("offline"); };
  assert.equal(await c.keepRow(), false);
  delete c.hooks.clock;
  assert.equal(await c.keepRow(), false);
  assert.equal(await c.park("answer"), false);
  assert.deepEqual(c.events, [["clock"], ...done]);
});

test("a rejected reservation stays rejected on park but release still closes the desktop", async (t) => {
  const c = await desktop(t);
  const settings = c.store.settings;
  const failure = new Error("settings unavailable");
  // Fail the lookup before the clock read, outside the block that turns write errors into misses.
  Object.defineProperty(c.store, "settings", { get() { throw failure; }, configurable: true });
  await assert.rejects(c.keepRow(), (error) => error === failure);
  Object.defineProperty(c.store, "settings", { value: settings });
  await assert.rejects(c.park("answer"), (error) => error === failure);
  await c.release();
  assert.deepEqual(c.events, done);
});

test("release joins a leave already waiting for its reservation, before the row exists", async (t) => {
  const c = await desktop(t);
  const clock = gate();
  c.hooks.clock = clock.wait;
  const keep = c.keepRow();
  await clock.entered;
  const leave = c.leave();
  const release = c.release();
  assert.equal(c.release(), release);
  assert.deepEqual(c.events, [["clock"]]);
  clock.resume();
  assert.deepEqual(await Promise.all([keep, leave, release]), [true, true, undefined]);
  assert.equal(c.release(), release);
  assert.equal(await c.leave(), false);
  assert.equal(await c.park("cap"), false);
  assert.equal(await c.read(), undefined);
  t.mock.timers.tick(59_999);
  assert.deepEqual(c.events, [...reserved, ["drop", true], ...keeping, ...closed]);
  t.mock.timers.tick(1);
  await c.revoked;
  assert.deepEqual(c.events.slice(-3), expired);
});

test("leave without a reservation prevents a later write", async (t) => {
  const c = await desktop(t);
  assert.equal(await c.leave(), true);
  assert.equal(await c.keepRow(), false);
  await c.release();
  assert.deepEqual(c.events, [...keeping, ...closed]);
  t.mock.timers.tick(60_000);
  await c.revoked;
  assert.deepEqual(c.events.slice(-3), expired);
});

// These races describe the current order. A park checks for release before the interval write
// and publishes its own close afterwards, even when another caller got there during the write.
test("release during the kept write completes before park publishes a different promise", async (t) => {
  const c = await desktop(t);
  const write = gate();
  c.hooks.kept = write.wait;
  const park = c.park("answer");
  await write.entered;
  const early = c.release();
  await early;
  assert.equal(c.release(), early);
  assert.equal(await c.read(), undefined);
  const before = [...reserved, ...keeping, ["drop", true], ...closed, ...expired];
  assert.deepEqual(c.events, before);
  write.resume();
  assert.equal(await park, true);
  const late = c.release();
  assert.notEqual(late, early);
  assert.equal(c.release(), late);
  await late;
  assert.deepEqual(c.events, [...before, ...parked("answer")]);
});

test("two parks that pass the check both publish, in interval completion order", async (t) => {
  const c = await desktop(t);
  const write = gate();
  c.hooks.kept = write.wait;
  const first = c.park("cap");
  await write.entered;
  delete c.hooks.kept;
  assert.equal(await c.park("approval"), true);
  const early = c.release();
  await early;
  write.resume();
  assert.equal(await first, true);
  assert.notEqual(c.release(), early);
  assert.deepEqual(c.events, [...reserved, ...keeping, ["kept"], ...parked("approval"), ...parked("cap")]);
  assert.deepEqual(await c.read(), row);
});

test("a leave during the kept write drops the row before the original park closes its view", async (t) => {
  const c = await desktop(t);
  const write = gate();
  c.hooks.kept = write.wait;
  const park = c.park("cap");
  await write.entered;
  delete c.hooks.kept;
  assert.equal(await c.leave(), true);
  const early = c.release();
  await early;
  assert.equal(await c.read(), undefined);
  write.resume();
  assert.equal(await park, true);
  assert.notEqual(c.release(), early);
  assert.deepEqual(c.events, [...reserved, ...keeping, ["drop", true], ["kept"], ...closed, ...parked("cap")]);
  t.mock.timers.tick(60_000);
  await c.revoked;
  assert.deepEqual(c.events.slice(-3), expired);
});

test("a leave can still hand off locally after reservation failed", async (t) => {
  const c = await desktop(t);
  c.hooks.clock = () => { throw new Error("no clock"); };
  assert.equal(await c.keepRow(), false);
  assert.equal(await c.leave(), true);
  assert.equal(await c.park("answer"), false);
  assert.deepEqual(c.events, [["clock"], ...keeping, ...closed]);
  t.mock.timers.tick(60_000);
  await c.revoked;
  assert.deepEqual(c.events.slice(-3), expired);
});

test("an unmade sandbox can neither park nor leave, and shares ordinary release", async (t) => {
  const { claim, events } = traceClaim(t);
  const c = await claim();
  events.length = 0;
  assert.equal(await c.keepRow(), false);
  assert.equal(await c.leave(), false);
  const release = c.release();
  assert.equal(await c.park("answer"), false);
  assert.equal(c.release(), release);
  assert.deepEqual(events, [["revoke"]]);
});

test("a failed delete still stops the meter before revoking the mount", async (t) => {
  const c = await desktop(t);
  c.hooks.release = async () => { throw new Error("delete failed"); };
  const release = c.release();
  await assert.rejects(release, /delete failed/);
  assert.equal(c.release(), release);
  assert.deepEqual(c.events, [...closed, ["delete", "c1"], ["meter stopped"], ["revoke"]]);
});

test("a frozen coordinator shares the caller's promises and exposes no writable slots", async () => {
  const { ClaimRelease } = await import("../dist/workspace/claim-release.js");
  const closing = Object.freeze(new ClaimRelease());
  const unexpected = () => assert.fail("work started twice");
  const keep = Promise.resolve(undefined);
  const first = Promise.resolve();
  const second = Promise.resolve();
  assert.equal(closing.reserve(() => keep), keep);
  assert.equal(closing.reserve(unexpected), keep);
  assert.equal(closing.release(() => first), first);
  assert.equal(closing.release(unexpected), first);
  assert.equal(closing.publish(second), second);
  assert.equal(closing.release(unexpected), second);
  assert.deepEqual(Reflect.ownKeys(closing), []);
});
