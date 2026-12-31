import assert from "node:assert/strict";
import { test } from "node:test";
import { traceClaim } from "./workspace-computer-trace.mjs";

const request = "0123456789ab:1764547200000:run#3";
const tail = ["release", "syncProject", "keepRow", "leave", "park"];
const desktop = ["computer", "hold", "held"];
const fresh = ["computer", "fresh", "keeps", "size", "port", ...tail];
const shared = [...desktop, "outlives", ...tail];
const linux = { os: "linux", arch: "amd64" };
const start = [["list"], ["create", request], ["connect", "c1"]];
const end = [["close", "c1"], ["delete", "c1"], ["revoke"]];
const modal = { provider: "Modal", kind: "sandbox" };
const launched = [["starting", modal], ...start, ["ready", { ...modal, hello: linux }], ["made", "sandbox"]];

test("no computer and an unused lazy sandbox rent nothing and expose different operations", async (t) => {
  for (const [name, setting, keys, trace] of [
    ["none", { kind: "none" }, ["computer", "release"], []],
    ["lazy", { kind: "sandbox", provider: "modal" }, fresh, [["list"], ["revoke"]]],
  ]) {
    await t.test(name, async (t) => {
      const { claim, events, intervals } = traceClaim(t, setting);
      const answer = await claim();
      assert.deepEqual(Object.keys(answer), keys);
      await answer.release();
      assert.deepEqual(events, trace);
      assert.deepEqual(await intervals(), []);
    });
  }
});

test("an eager sandbox opens one interval and concurrent releases close it once", async (t) => {
  const { claim, events, intervals } = traceClaim(t);
  const answer = await claim(3, { startNow: true });
  assert.deepEqual(Object.keys(answer), fresh);
  assert.deepEqual(events, launched);
  assert.deepEqual(await intervals(), [["modal", "c1", 0, false, null, 0]]);
  t.mock.timers.tick(10);
  await Promise.all([answer.release(), answer.release()]);
  assert.deepEqual(events, [...launched, ...end]);
  assert.deepEqual(await intervals(), [["modal", "c1", 0, false, 10, 0]]);
});

for (const path of ["left", "kept"]) {
  test(`a sandbox ${path} by the previous claim transfers its mount and keeps one interval`, async (t) => {
    const { claim, events, intervals } = traceClaim(t);
    const first = await claim(3, { startNow: true });
    t.mock.timers.tick(10);
    assert.equal(await (path === "left" ? first.leave() : first.park("ask")), true);
    assert.deepEqual(events, [...launched, ["close", "c1"]]);
    assert.deepEqual(await intervals(), [["modal", "c1", 0, true, null, 0]]);
    const next = await claim(4, { startNow: true });
    assert.deepEqual(Object.keys(next), ["computer", "keeps", "size", "port", ...tail]);
    t.mock.timers.tick(10);
    await next.release();
    const ready = { ...modal, hello: linux, ...(path === "kept" ? { kept: true } : {}) };
    assert.deepEqual(events, [...launched, ["close", "c1"], ["attach", "c1"], ["connect", "c1"],
      ["inherit"], ["ready", ready], ["made", "sandbox"], ...end]);
    assert.deepEqual(await intervals(), [["modal", "c1", 0, true, 20, 0]]);
  });
}

const screen = { kind: "desktop", provider: "e2b" };
const e2b = { provider: "E2B", kind: "desktop" };
const opened = [["starting", e2b], ...start, ["ready", { ...e2b, hello: linux }], ["view", "c1", true]];

test("release closes the live view before the person's hold and then deletes the desktop", async (t) => {
  const { claim, mark, events, intervals, hooks } = traceClaim(t, screen);
  const answer = await claim(3, {
    async openComputerView({ hold, tag }) {
      mark("view", tag, hold.take());
      hooks.close = () => mark("hold", hold.state(), hold.take());
      return { ok: true, view: { close: (why) => mark("closed", why, hold.state()) } };
    },
  });
  assert.deepEqual(Object.keys(answer), [...desktop, "fresh", "keeps", "size", "port", ...tail]);
  t.mock.timers.tick(10);
  await answer.release();
  assert.deepEqual(events, [...opened, ["made", "desktop"], ["closed", "released", "person"], ["hold", "agent", false], ...end]);
  assert.deepEqual(await intervals(), [["e2b", "c1", 0, false, 10, 0]]);
});

test("a fenced viewer releases the desktop before reporting the lost claim", async (t) => {
  const { claim, mark, events, intervals } = traceClaim(t, screen);
  await assert.rejects(claim(3, {
    async openComputerView({ hold, tag }) {
      mark("view", tag, hold.take());
      return { ok: false, refused: "fenced", message: "lost" };
    },
  }), { code: "claim_lost" });
  assert.deepEqual(events, [...opened, ...end]);
  assert.deepEqual(await intervals(), [["e2b", "c1", 0, false, 0, 0]]);
});

test("a supplied desktop goes back to its launcher without a provider interval", async (t) => {
  const { claim, mark, events, intervals } = traceClaim(t, screen);
  const groups = ["screen", "input.pointer", "input.keys"];
  const answer = await claim(3, {
    async launch(entry, { kind, run }) {
      mark("launch", entry.id, kind, run);
      const hello = { ...linux, version: "0", kind: "linux", groups };
      return { id: "f", groups, hello, client: { call() {}, close() {} }, release: async () => mark("end") };
    },
  });
  assert.deepEqual(Object.keys(answer), [...desktop, "fresh", ...tail]);
  await answer.release();
  assert.deepEqual(events, [["launch", "e2b", "desktop", "run"], ["end"], ["revoke"]]);
  assert.deepEqual(await intervals(), []);
});

function paired(mark) {
  const hello = { version: "0", kind: "desktop", os: "macos", arch: "arm64", groups: ["screen", "input.pointer", "input.keys", "apps", "ui"] };
  const row = { id: "desk", name: "My desktop", hello, driver: "0", labels: {}, pairingId: "p", createdAt: 0, seenAt: 0, revokedAt: null };
  let token;
  const hub = {
    hello: () => hello, online: () => true, hold: () => token,
    claimed: () => undefined, deadline: () => undefined,
    claim(id) { mark("claim", id); return (token = "mine"); },
    connection: () => ({ hello, client: { call() {}, close() {} }, close: async () => mark("disconnect") }),
    async unclaim(id, hold) { mark("unclaim", id, hold); token = undefined; },
  };
  return { rows: async () => [row], hub };
}

test("a paired desktop gives up only this run's hold and never opens a provider interval", async (t) => {
  const { claim, mark, events, intervals } = traceClaim(t, { kind: "desktop", provider: "desk" });
  const answer = await claim(3, { attached: paired(mark) });
  // Marked as a person's own: nothing of it goes to another computer.
  assert.deepEqual(Object.keys(answer), [...desktop, "outlives", "paired", ...tail]);
  assert.equal(answer.paired, true);
  await answer.release();
  const info = { provider: "My desktop (macos)", kind: "desktop" };
  assert.deepEqual(events, [["starting", info], ["claim", "desk"], ["ready", { ...info, hello: { os: "macos", arch: "arm64" } }],
    ["disconnect"], ["unclaim", "desk", "mine"], ["revoke"]]);
  assert.deepEqual(await intervals(), []);
});

test("the agent's own desktop detaches for the next run", async (t) => {
  const { claim, events, intervals } = traceClaim(t, { kind: "desktop", provider: "orgo", persistent: true });
  const answer = await claim();
  assert.deepEqual(Object.keys(answer), shared);
  await answer.release();
  assert.deepEqual(events, [["list"], ["list"], ["create", request],
    ["note", "Made this agent's own computer c1: later runs get it back."], ["connect", "c1"],
    ["ready", { provider: "Orgo", kind: "desktop", hello: linux }], ["close", "c1"], ["detach", "c1"], ["revoke"]]);
  assert.deepEqual(await intervals(), []);
});
