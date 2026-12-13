import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeLoginRefresh } from "../dist/claude-login-refresh.js";
import { ClaudeSignIns } from "../dist/claude-sign-in.js";

function server(overrides = {}) {
  const turns = new ClaudeSignIns({});
  const trace = [];
  let login;
  const deps = {
    loginOff: undefined,
    busy: () => turns.busy,
    serial: (work) => turns.serial(work),
    readSetting: async () => {
      trace.push("read");
      return login;
    },
    resolveLogin: (setting) => setting,
    held: () => login,
    replace: (value) => {
      login = value;
      trace.push(value ? "on" : "off");
    },
    keysChanged: async () => { trace.push("change"); },
    offersCurrent: () => true,
    needsNow: async () => { trace.push("needs"); },
    offersNow: async () => { trace.push("offers"); },
    ...overrides,
  };
  return { ...claudeLoginRefresh(deps), trace, turns };
}

test("two requests share the queued look, while another server reads independently", async () => {
  const gate = Promise.withResolvers();
  const a = server(), b = server();
  const held = a.turns.serial(() => gate.promise);
  const first = a.loginNow(), second = a.loginNow();
  const independent = b.loginNow();
  await b.turns.serial(async () => {});
  assert.deepEqual(b.trace, ["read"]);
  assert.deepEqual(a.trace, []);
  gate.resolve();
  await Promise.all([held, first, second, independent]);
  assert.deepEqual(a.trace, ["read"]);
});

test("the setting read holds the turn, its probe does not, and a turn-off wins", async () => {
  const reading = Promise.withResolvers(), setting = Promise.withResolvers(), probe = Promise.withResolvers();
  let reads = 0, changes = 0;
  const s = server({
    readSetting() {
      s.trace.push("read");
      assert.equal(s.turns.busy, true);
      reading.resolve();
      return ++reads === 1 ? setting.promise : Promise.resolve(undefined);
    },
    keysChanged() {
      s.trace.push("probe");
      return ++changes === 1 ? probe.promise : Promise.resolve();
    },
  });
  const request = s.loginNow();
  await reading.promise;
  const off = s.turns.serial(async () => {
    s.trace.push("turn");
    return { made: s.handOver(undefined, "turn") };
  });
  setting.resolve({ dir: "first" });
  await (await off).made;
  assert.deepEqual(s.trace, ["read", "on", "probe", "turn", "off", "probe"]);
  probe.resolve();
  await request;
  assert.deepEqual(s.trace, ["read", "on", "probe", "turn", "off", "probe", "read"]);
});

test("the caller gets the original promise and a late success cannot clear a newer failure", async () => {
  const old = Promise.withResolvers(), latest = Promise.withResolvers();
  const retry = Promise.resolve();
  const probes = [old.promise, latest.promise, retry];
  const s = server({ keysChanged: () => probes.shift() });
  assert.equal(s.handOver({ dir: "old" }, "turn"), old.promise);
  assert.equal(s.handOver(undefined, "turn"), latest.promise);
  const failure = new Error("probe failed");
  latest.reject(failure);
  await assert.rejects(latest.promise, (error) => error === failure);
  old.resolve();
  await old.promise;
  await s.loginNow();
  await s.loginNow();
  assert.deepEqual(s.trace, ["on", "off", "read", "off", "read"]);
  assert.equal(probes.length, 0);
});

test("a failed refresh rejects its caller and retries the same login on the next look", async () => {
  const failure = new Error("read failed");
  let calls = 0;
  const s = server({
    readSetting: async () => ({ dir: "unchanged" }),
    keysChanged: async () => { if (++calls === 1) throw failure; },
  });
  await assert.rejects(s.loginNow(), (error) => error === failure);
  await s.loginNow();
  await s.loginNow();
  assert.equal(calls, 2);
  assert.deepEqual(s.trace, ["on", "on"]);
});

test("the current inputs are checked again after needs and offers, with at most three looks", async () => {
  let inputs = 1;
  const s = server({
    offersCurrent: () => {
      s.trace.push(inputs);
      return inputs === 2;
    },
    offersNow: async () => { s.trace.push("offers"); inputs++; },
  });
  await s.loginNow();
  assert.deepEqual(s.trace, ["read", 1, "needs", "offers", 2]);
  const stale = server({ offersCurrent: () => false });
  await assert.rejects(stale.loginNow(), /3 times: ask again\./);
  assert.deepEqual(stale.trace, Array(3).fill(["read", "needs", "offers"]).flat());
});
