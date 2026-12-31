import assert from "node:assert/strict";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { traceClaim } from "./workspace-computer-trace.mjs";

const request = "0123456789ab:1764547200000:run#3#lost-1";

// Stop a provider operation at its first call. A second call must be observable even while the first waits.
function gate() {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  return {
    entered: entered.promise, resume: held.resolve,
    async wait() { entered.resolve(); await held.promise; },
  };
}

async function running(t) {
  const { claim, events, hooks, mark, intervals } = traceClaim(t);
  const answer = await claim(3, { startNow: true, recreates: 1 });
  const client = answer.computer.computer.client;
  const call = () => bookedIn({ call: "tool", pause: async () => mark("pause") },
    () => client.call("files.stat", { path: "/workspace" }));
  hooks.call = (id, method) => {
    if (method !== "files.stat") return;
    mark("stat", id);
    if (id === "c1") return { ok: false, error: { code: "gone", message: "connection ended" } };
  };
  hooks.attach = async (id) => id === "c1" ? { ok: false, error: { code: "not_found", message: "gone" } } : undefined;
  events.length = 0;
  return { call, release: answer.release, events, hooks, intervals };
}

// The connection died: one more connection to the same computer, which answers that it is gone.
const cut = [["stat", "c1"], ["connect", "c1"], ["attach", "c1"], ["close", "c1"]];
const retired = [["close", "c1"], ["delete", "c1"]];
const retry = [["starting", { provider: "Modal", kind: "sandbox" }], ["revoke"], ["create", request]];
// The same request asked again mounts under the credential it had: none is taken back between.
const again = [["starting", { provider: "Modal", kind: "sandbox" }], ["create", request]];
const ready = [["connect", "c2"], ["attach", "c2"], ["note", "Its computer was lost; started a new one (c2)."]];
const served = ["stat", "c2"];
const ended = [["close", "c2"], ["delete", "c2"], ["revoke"]];

test("two calls share one replacement while deletion of the lost sandbox is pending", async (t) => {
  const { call, release, events, hooks, intervals } = await running(t);
  const deleting = gate();
  hooks.release = (id) => id === "c1" ? deleting.wait() : undefined;
  assert.equal((await call()).error.code, "gone");
  t.mock.timers.tick(10);
  const first = call();
  await deleting.entered;
  const second = call();
  deleting.resume();
  assert.deepEqual((await Promise.all([first, second])).map((r) => r.ok), [true, true]);
  t.mock.timers.tick(20);
  await release();
  assert.deepEqual(events, [...cut, ...retired, ...retry, ...ready, served, served, ...ended]);
  assert.deepEqual(await intervals(), [["modal", "c1", 0, false, 10, 0], ["modal", "c2", 10, false, 30, 0]]);
});

test("a second call waits for the same late probe, and the replacement stays usable", async (t) => {
  const { call, release, events, hooks } = await running(t);
  const probe = gate();
  const missing = hooks.attach;
  hooks.attach = async (id) => { await probe.wait(); return missing(id); };
  const first = call();
  await probe.entered;
  hooks.attach = missing;
  let answered = false;
  const second = call().finally(() => { answered = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false, "nothing is known about the computer until the probe answers");
  probe.resume();
  assert.deepEqual((await Promise.all([first, second])).map((r) => r.error?.code), ["gone", "gone"]);
  assert.equal((await call()).ok, true);
  assert.equal((await call()).ok, true);
  await release();
  // One probe for both calls, and the lost computer is deleted once.
  assert.deepEqual(events, [...cut, ...retired, ...retry, ...ready, served, served, ...ended]);
});

test("a failed start leaves the one replacement and its request available", async (t) => {
  const { call, release, events, hooks } = await running(t);
  assert.equal((await call()).error.code, "gone");
  hooks.create = () => ({ ok: false, error: { code: "vendor", vendor: "modal", message: "503" } });
  assert.equal((await call()).error.code, "gone");
  delete hooks.create;
  assert.equal((await call()).ok, true);
  await release();
  assert.deepEqual(events, [...cut, ...retired, ...retry, ...again, ...ready, served, ...ended]);
});

test("release during a remake does not delete the lost computer again and discards the late replacement", async (t) => {
  const { call, release, events, hooks, intervals } = await running(t);
  const creating = gate();
  hooks.create = creating.wait;
  assert.equal((await call()).error.code, "gone");
  const waiting = call();
  await creating.entered;
  hooks.release = async (id) => { if (id === "c1") throw new Error("second delete refused"); };
  await release();
  t.mock.timers.tick(10);
  creating.resume();
  assert.equal((await waiting).error?.code, "gone");
  assert.deepEqual(events, [...cut, ...retired, ...retry, ["revoke"],
    ["connect", "c2"], ["attach", "c2"], ["close", "c2"], ["delete", "c2"]]);
  assert.deepEqual(await intervals(), [["modal", "c1", 0, false, 0, 0], ["modal", "c2", 10, false, 10, 0]]);
});
