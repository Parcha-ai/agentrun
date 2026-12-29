import assert from "node:assert/strict";
import { test } from "node:test";
import { serverStoreOnTarget } from "./store-target.mjs";
import { until } from "./trigger-support.mjs";
import {
  DAY, MINUTE, T, TAKEN, UNRUN, answers, atHost, hostedOn, keep, pause, settled, waits,
} from "./run-wake-host-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);

test("two wakes that are due are one message to the host and one turn of the run, told again together when it was not delivered", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second." });
  await at.on(T + MINUTE, 1);
  await until(async () => [...(await at.fired("a")), ...(await at.fired("b"))].some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "taken");
  await pause(300);
  assert.equal(at.hook.got.length, 1, "one hand");
  // One that comes due meanwhile is no part of that message, however often the host is asked about it.
  await at.wake("c", { reason: "Third.", due: T + 2 * MINUTE });
  await at.api("PATCH", "/triggers/c", { enabled: true });
  await at.on(T + 3 * MINUTE);
  await waits(at, "c", (await at.fired("c"))[0].retryAt);
  at.host.say = keep(60);
  await at.on(T + 11 * MINUTE + 1, 2);
  await until(async () => (await at.fired("a")).concat(await at.fired("b")).some((f) => f.reason === "wake_not_yet"), 10_000, "kept");
  await pause(300);
  const hands = at.hands();
  assert.equal(hands.length, 2);
  assert.equal(JSON.stringify(hands[1]), JSON.stringify(hands[0]), "the same message");
  assert.match(hands[0].input.content, /First\.[\s\S]*Second\./);
  assert.equal((await at.deliver(hands[1])).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  const all = [...(await at.fired("a")), ...(await at.fired("b"))];
  assert.deepEqual(all.map((f) => f.state.kind).sort(), ["delivered", "skipped"], "both told, in one turn");
  at.host.say = TAKEN;
  await at.on(T + 40 * MINUTE, 3);
  assert.ok(!/First|Second/.test(at.hands()[2].input.content) && at.hands()[2].input.content.includes("Third."), at.hands()[2].input.content);
});

test("what a host says of one message ends that message alone: a wake due since is told next", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second.", due: T + 2 * MINUTE });
  await at.on(T + MINUTE, 1);
  await atHost(at, "a");
  await at.on(T + 2 * MINUTE);
  await until(async () => (await at.fired("b"))[0]?.retryAt, 10_000, "b waits");
  at.host.say = (res, sent, n) => (n === 2 ? answers(202, { maybe_missed: true }) : TAKEN)(res);
  await at.on(T + 11 * MINUTE + 1, 2);
  await settled(at, "a", 1);
  await at.on(T + 12 * MINUTE + 1, 3);
  assert.deepEqual([at.hands()[2].trigger_id, (await at.fired("a"))[0].status], ["b", "skipped"]);
  assert.equal((await at.deliver(at.hands()[2])).status, 202);
  assert.equal((await at.messages(2)).filter((text) => text.includes("First.")).length, 0);
});

test("two wakes in one message are each dropped at their own end, and the new key names the ended ones of both", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First.", until: T + 2 * MINUTE });
  await at.wake("b", { reason: "Second." });
  at.host.say = UNRUN;
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("a")).concat(await at.fired("b")).length === 3, 10_000, "fired again");
  at.host.say = keep(3_600);
  await at.on(T + MINUTE + 10_000, 2);
  await pause(300);
  const [one, two] = at.hands();
  assert.deepEqual(two.earlier_firing_ids, [one.firing_id], "whichever of the two leads");
  at.host.say = TAKEN;
  await at.on(T + DAY + 2 * MINUTE + 1, 3);
  await atHost(at, "b");
  assert.ok((await at.fired("a")).every((f) => f.status === "skipped"), "a's time is over");
  assert.ok(at.hands().at(-1).input.content.includes("Second."));
});
