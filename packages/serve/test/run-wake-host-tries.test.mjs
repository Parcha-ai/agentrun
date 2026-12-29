import assert from "node:assert/strict";
import { test } from "node:test";
import { serverStoreOnTarget } from "./store-target.mjs";
import { until } from "./trigger-support.mjs";
import {
  DAY, GOES_ON, HOUR, MINUTE, NOTE, NOT_REACHED, SPENT, T, TAKEN, answers, atHost, hostedOn, iso, settled,
} from "./run-wake-host-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);

test("a repeating wake and one for a pull request, told in one message its host has no try left for, both stay on, and the next event names no earlier firing", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("hourly", { every_s: 3_600 });
  const event = (n, ms) => at.store().triggers.record("pull", [{ key: `event-${n}`, by: "github", nominalAt: ms, status: "due", payload: `Check ${n} failed.` }]);
  await at.store().triggers.create({ id: "pull", agentId: "chat", name: "wake pull", enabled: true, source: { kind: "github", accept: [{ event: "check_run" }], pull_request: { repository: "acme/app", number: 7 } }, nextAt: null, catchupWindowS: 0,
    target: { kind: "message_run", run_id: at.run, input: { content: "Wake." }, wake: { by: "run", reason: "Mend it.", until: iso(T + 30 * DAY) } } });
  await event(1, T + MINUTE);
  at.host.say = SPENT;
  await at.on(T + MINUTE, 1);
  for (const id of ["hourly", "pull"]) {
    const [over] = await settled(at, id, 1);
    assert.deepEqual([over.status, over.reason], ["skipped", GOES_ON], id);
    const row = await at.row(id);
    assert.deepEqual([row.enabled, row.disabled], [true, null], id);
  }
  const { content } = at.hands()[0].input;
  assert.ok(content.includes(NOTE) && content.includes("Check 1 failed."), content);
  at.host.say = TAKEN;
  await event(2, T + 5 * MINUTE);
  await at.on(T + 5 * MINUTE, 2);
  const next = at.hands()[1];
  assert.deepEqual([next.trigger_id, next.earlier_firing_ids], ["pull", undefined]);
  assert.ok(next.input.content.includes("Check 2 failed.") && !next.input.content.includes("Check 1 failed."), next.input.content);
});

test("a repeating wake is put to rest once nothing has reached its run for seven days and its time before was out of tries too; a time that was delivered between starts that anew", { timeout: 180_000 }, async (t) => {
  const at = await hosted(t);
  const ended = Date.parse((await at.api("GET", `/runs/${at.run}`)).body.ended_at);
  const first = Math.ceil(ended / HOUR) * HOUR + HOUR;
  await at.wake("w", { every_s: 3_600, due: first, until: null });
  /** The host's answer to the wake's time at `ms`; what the wake is then. */
  const hour = async (ms, answer) => {
    const n = at.hook.got.length + 1;
    at.host.say = answer;
    await at.on(ms, n);
    if (answer === TAKEN) {
      await atHost(at);
      assert.equal((await at.deliver(at.hands()[n - 1])).status, 202);
      await at.messages(2);
    }
    await until(async () => (await at.fired("w")).every((f) => f.status !== "due"), 10_000, "settled");
    const row = await at.row("w");
    return row.enabled ? "on" : row.disabled.detail;
  };
  const late = first + 8 * DAY;
  assert.deepEqual([await hour(first, SPENT), await hour(first + HOUR, SPENT)], ["on", "on"], "within the seven days");
  assert.equal(await hour(late, TAKEN), "on");
  // The store's own clock dates the run's end, so the days since still read as eight.
  assert.equal(await hour(late + HOUR, SPENT), "on", "its time before was delivered");
  assert.equal(await hour(late + 2 * HOUR, SPENT), `${NOT_REACHED} Nothing has reached the run for seven days, so the wake is off.`);
  const row = await at.row("w");
  assert.deepEqual([row.nextAt, row.disabled.reason], [null, "wake_rests"]);
});

for (const [what, body] of [["a plain rest", {}], ["a rest whose tries_spent is not true", { tries_spent: "true" }]]) {
  test(`${what} after a time its host was out of tries for turns the wake off`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 3_600 });
    at.host.say = SPENT;
    await at.on(T + MINUTE, 1);
    await settled(at, "w", 1);
    at.host.say = answers(409, { code: "wake_access_gone", wake: "rest", ...body });
    await at.on(T + MINUTE + HOUR, 2);
    await until(async () => (await at.row("w")).disabled !== null, 10_000, "at rest");
    assert.deepEqual([(await at.row("w")).enabled, (await at.row("w")).disabled.detail], [false, "wake_access_gone"]);
  });
}

test("a repeating wake's next time is not handed while its host may still bring the one before; once that is out of tries, it is, naming none", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { every_s: 3_600 });
  at.host.say = answers(202, { open: true, retry_after_s: 3_600 });
  await at.on(T + MINUTE, 1);
  await atHost(at);
  await at.on(T + MINUTE + HOUR);
  await until(async () => (await at.fired("w")).length === 2, 10_000, "the next time came due");
  assert.equal(at.hook.got.length, 1, "no second message beside an open one");
  at.host.say = (res, sent, n) => (n === 2 ? SPENT : TAKEN)(res);
  await at.on(T + 2 * MINUTE + HOUR, 2);
  await at.on(T + 4 * MINUTE + HOUR, 3);
  const [one, again, next] = at.hands();
  assert.equal(again.firing_id, one.firing_id, "asked again about the same");
  assert.deepEqual([next.firing_id === one.firing_id, next.earlier_firing_ids], [false, undefined]);
  await atHost(at);
});
