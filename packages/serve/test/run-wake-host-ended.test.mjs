import assert from "node:assert/strict";
import { test } from "node:test";
import { Triggers } from "../dist/triggers.js";
import { RUN_STOPPED, WAKE_REMOVED, WAKE_TURNED_OFF } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { fakeClock, until } from "./trigger-support.mjs";
import {
  MINUTE, NOTE, T, TAKEN, hostedOn, iso, keep, refusal, settled, waits,
} from "./run-wake-host-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);

test("a wake that ended while its host held it is not fired again, and the host can't deliver it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  assert.equal((await at.api("DELETE", "/triggers/w")).status, 204);
  assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due");
  await at.on(T + 12 * MINUTE);
  const [over, ...none] = await settled(at, "w", 1);
  assert.deepEqual([over.status, none.length, at.hook.got.length], ["skipped", 0, 1]);
  assert.equal((await at.messages(1)).length, 1, "nothing told");
});

/** What `end` does to the wakes on a server whose store takes the write that turns a wake off, and none that drops what is due of it. */
async function brokenOff(t, at, end) {
  const over = (target, own) => new Proxy(target, { get: (of, name) => own[name] ?? (typeof of[name] === "function" ? of[name].bind(of) : of[name]) });
  const gone = over(at.store(), { triggers: over(at.store().triggers, { settle: async () => assert.fail("the store went away") }) });
  const engine = new Triggers({ store: gone, clock: fakeClock(iso(at.clock.now())), wakes: true, launchHook: { url: at.hook.url, secret: mintSecret() }, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => engine.close());
  await assert.rejects(end(engine, at.run), /the store went away/);
}
/** A wake every day whose first time its host has: taken, or kept for later. */
const HELD = {
  "its host took": async (at) => {
    await at.on(T + MINUTE, 1);
    await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  },
  "its host keeps for later": async (at) => {
    at.host.say = keep(900);
    await at.on(T + MINUTE, 1);
    await waits(at, "w", T + MINUTE + 900_000);
  },
};
for (const [how, held] of Object.entries(HELD)) {
  for (const [what, end, words] of [
    ["stopped", (engine, run) => engine.restWakes("chat", run, RUN_STOPPED), RUN_STOPPED],
    ["turned off", (engine) => engine.update("w", { enabled: false }), WAKE_TURNED_OFF],
    ["removed", (engine) => engine.remove("w"), WAKE_REMOVED],
  ]) {
    test(`a wake ${how} and that is ${what}, the request broken off once the wake is off, is never told, nor its host asked again`, { timeout: 120_000 }, async (t) => {
      const at = await hosted(t);
      await at.wake("w", { every_s: 86_400 });
      await held(at);
      const [{ state }] = await at.fired("w");
      await brokenOff(t, at, end);
      assert.notEqual((await at.row("w")).disabled, null, "off");
      assert.equal((await at.fired("w"))[0].state.kind, state.kind, "and its time as it was");
      assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due");
      at.host.say = TAKEN;
      await at.on(T + 17 * MINUTE);
      const [first, ...more] = await settled(at, "w", 1);
      assert.deepEqual([first.status, first.reason, more.length, at.hook.got.length], ["skipped", words, 0, 1]);
      // Another wake of the run is told alone.
      await at.wake("x", { due: T + 20 * MINUTE, reason: "Another." });
      await at.api("PATCH", "/triggers/x", { enabled: true });
      await at.on(T + 21 * MINUTE, 2);
      const { content } = at.hands()[1].input;
      assert.ok(content.includes("Another.") && !content.includes(NOTE), content);
      await until(async () => (await at.fired("x"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
      assert.equal((await at.deliver(at.hands()[1])).status, 202);
      assert.equal((await at.messages(2)).length, 2, "one turn");
      assert.deepEqual((await at.fired("w")).map((f) => [f.status, f.reason]), [["skipped", words]], "the first stays dropped");
    });
  }

  test(`a wake ${how} and that a person turned off in a request that broke off, and on again, is still its host's to bring, once`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 86_400 });
    await held(at);
    await brokenOff(t, at, (engine) => engine.update("w", { enabled: false }));
    assert.equal((await at.api("PATCH", "/triggers/w", { enabled: true })).status, 200);
    assert.equal((await at.deliver(at.hands()[0])).status, 202);
    assert.equal((await at.messages(2)).length, 2);
    at.host.say = TAKEN;
    await at.on(T + 17 * MINUTE);
    assert.deepEqual([(await at.fired("w")).map((f) => f.state.kind), at.hook.got.length], [["delivered"], 1], "never asked again");
  });
}

test("two wakes in one message at the host, the first turned off in a request that broke off: that message is refused, and the second is told once, alone", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First.", every_s: 86_400 });
  await at.wake("b", { reason: "Second.", due: T + MINUTE + 1_000 });
  await at.on(T + MINUTE + 1_000, 1);
  await until(async () => (await at.fired("a"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken, the first leading");
  const [both] = at.hands();
  assert.match(both.input.content, /First\.[\s\S]*Second\./);
  await brokenOff(t, at, (engine) => engine.update("a", { enabled: false }));
  assert.equal(refusal(await at.deliver(both)), "not_due");
  await at.on(T + 17 * MINUTE, 2);
  const [, alone] = at.hands();
  assert.ok(alone.input.content.includes("Second.") && !alone.input.content.includes("First."), alone.input.content);
  assert.notEqual(alone.firing_id, both.firing_id, "under its own key");
  await until(async () => (await at.fired("b"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  assert.equal(refusal(await at.deliver(both)), "not_due", "the old one still is");
  assert.equal((await at.deliver(alone)).status, 202);
  assert.equal((await at.messages(2)).length, 2, "one turn");
  await at.on(T + 40 * MINUTE);
  assert.deepEqual([...(await at.fired("a")), ...(await at.fired("b"))].map((f) => [f.state.kind, f.reason]), [["skipped", WAKE_TURNED_OFF], ["delivered", null]]);
  assert.equal(at.hook.got.length, 2, "never asked again");
});
