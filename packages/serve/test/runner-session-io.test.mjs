import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSessionIO } from "../dist/runner/loop/session-io.js";

function pending() {
  const { promise, resolve, reject } = Promise.withResolvers();
  let caught;
  promise.catch = fn => (caught = Promise.prototype.catch.call(promise, fn));
  return { promise, resolve, reject, get caught() { return caught; } };
}

test("the drain sees exactly the promises the CLI receives, across a change of pass", async () => {
  const { ownWrites, ownCallsOf } = createSessionIO({});
  const first = pending();
  const second = pending();
  const log = [];
  const record = write => ({
    start(...args) { log.push(["start", ...args]); return write.promise; },
    nestedIn(...args) { log.push(["nested", ...args]); },
    end(...args) { log.push(["end", ...args]); return write.promise; },
  });
  const fail = e => { throw e; };
  assert.equal(ownCallsOf(undefined, fail), undefined);
  const old = ownCallsOf(record(first), fail);
  const next = ownCallsOf(record(second), fail);
  const start = old.opened("id", "exec", { command: "pwd" });
  assert.equal(start, first.caught);
  old.nestedIn("child", "id");
  const end = next.ended("id", "no", true);
  assert.equal(end, second.caught);
  assert.deepEqual(log, [["start", "id", "exec", { command: "pwd" }, false, true], ["nested", "child", "id"], ["end", "id", "failed", "no"]]);
  assert.equal(ownWrites.size, 2);
  assert.ok(ownWrites.has(start) && ownWrites.has(end));
  assert.equal(createSessionIO({}).ownWrites.size, 0);
  first.resolve();
  await start;
  assert.equal(ownWrites.size, 1);
  assert.ok(ownWrites.has(end));
  const failed = assert.rejects(end, /open gate/);
  second.reject(new Error("open gate"));
  await failed;
  assert.equal(ownWrites.size, 0);
});

test("the pass checks its gate when a write rejects", async () => {
  const { ownWrites, ownCallsOf } = createSessionIO({});
  const write = pending();
  let sealed = false;
  const calls = ownCallsOf({
    end(id, status) { assert.deepEqual([id, status], ["id", "done"]); return write.promise; },
  }, error => { if (!sealed) throw error; });
  const sent = calls.ended("id", "ok", false);
  sealed = true;
  write.reject(new Error("sealed"));
  await sent;
  assert.equal(ownWrites.size, 0);
});

function timer(t, log) {
  const handle = {};
  let expire;
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    log.push(["timer", ms]);
    expire = fn;
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", id => {
    assert.equal(id, handle);
    log.push("clear");
  });
  return () => expire();
}

for (const timeout of [false, true]) {
  test(`close refuses a held request before closing either session, timeout=${timeout}`, async t => {
    const log = [];
    const expire = timer(t, log);
    const held = Promise.withResolvers();
    const original = { close() { throw new Error("stale session"); } };
    let session = original;
    const said = String;
    const { closeSession } = createSessionIO({
      get session() { return session; },
      set session(value) { log.push("unset"); session = value; },
      set phaseNow(value) { assert.equal(value, undefined); log.push("phase"); },
      get askCut() { return askCut; },
      get mcp() { return mcp; },
      gate: { seal(error) { log.push(error.message); } },
      endWait: () => log.push("wait"),
      harness: { async close(ctx) { assert.equal(ctx, BACKGROUND_CONTEXT); log.push("harness"); } },
      releaseWindow: { releasePass(fn) { assert.equal(fn, said); log.push("release"); } },
      said,
    });
    const askCut = { done() { log.push("refuse"); held.reject(new Error("cut")); } };
    const mcp = { close() { log.push("mcp"); } };
    const refused = assert.rejects(held.promise, /cut/);
    const closing = Promise.withResolvers();
    session = { close() { log.push("session"); return closing.promise; } };
    const result = closeSession();
    await drain();
    assert.deepEqual(log, ["the loop stopped (the Session is closing): it writes nothing more", "wait", "refuse", "session", "harness", ["timer", 2000]]);
    assert.ok(session);
    if (timeout) expire();
    else closing.reject(new Error("close failed"));
    await result;
    await refused;
    assert.equal(session, undefined);
    assert.deepEqual(log.slice(6), ["clear", "unset", "mcp", "phase", "release"]);
  });
}

test("an interrupt seals first and leaves the session for close", async t => {
  const log = [];
  timer(t, log);
  const live = {
    gate: { seal(error) { log.push(error.message); } },
    session: { async interrupt() { log.push("interrupt"); throw new Error("gone"); } },
  };
  const io = createSessionIO(live);
  assert.deepEqual(await io.interrupted("lost"), { state: "interrupted" });
  assert.ok(live.session);
  assert.deepEqual(log, ["the loop stopped (lost): it writes nothing more", "interrupt", ["timer", 2000], "clear"]);
});

test("the CLI unbinds before close, even on a synchronous throw", async t => {
  const log = [];
  timer(t, log);
  const live = {};
  const io = createSessionIO(live);
  live.session = { close() { assert.equal(live.session, undefined); throw new Error("sync"); } };
  await assert.rejects(io.closeCliSession(), /sync/);
  assert.deepEqual(log, []);
  live.session = { async close() { assert.equal(live.session, undefined); log.push("close"); } };
  await io.closeCliSession();
  await io.closeCliSession();
  assert.deepEqual(log, ["close", ["timer", 2000], "clear"]);
});
