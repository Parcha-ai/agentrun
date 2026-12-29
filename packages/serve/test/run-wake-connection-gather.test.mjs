// How often events at a connection wake their run: what comes within a minute is one turn, after three turns in a row that
// they alone began it is a quarter of an hour, and what ends that. And the wake's last day, which its run is told of once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONNECTION_GATHER_LONG_MS, CONNECTION_GATHER_MS, connectionSource, gatherMs } from "../dist/wake-connection.js";
import { wakeTarget, wakeToldWith } from "../dist/run-wakes.js";
import { connected, inDays, setConnection } from "./connection-wake-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

const MINUTE = 60_000;
/** A run asleep on a connection, `calls` more set beside it; `wake`: that wake's id. */
async function asleep(t, more = {}, calls = []) {
  await serverStoreOnTarget();
  const one = await connected(t);
  const run = await one.start([setConnection(more), ...calls]);
  const wake = one.claims()[0].wake;
  /** `n` turns, each begun by one event alone; `from`: how many messages the run has now. */
  const turns = async (n, from) => {
    for (let i = 1; i <= n; i++) {
      assert.equal(await one.taken(run, one.event(wake)), true);
      await one.pass(61_000);
      await one.told(run, from + i);
    }
  };
  return { ...one, run, wake, turns, tell: (extra) => one.taken(run, one.event(wake, extra)) };
}

test("events within a minute are one turn; the twenty-first is dropped, taken all the same, and the run is told to look", { timeout: 180_000 }, async (t) => {
  const one = await asleep(t);
  for (let i = 0; i < 21; i++) assert.equal(await one.tell({ about: `item${i}.` }), true, `event ${i}`);
  await one.pass(61_000);
  await one.told(one.run, 2);
  // Read as it was sent: a timeline shows the start of a long message.
  const text = one.messages()[0].input.content;
  for (let i = 0; i < 20; i++) assert.ok(text.includes(`id item${i}.`), `event ${i}`);
  assert.ok(!text.includes("id item20."));
  assert.ok(text.includes("There may be more than is listed here: look yourself"), text);
  await one.quiet(1);
  assert.equal(await one.tell({ about: undefined }), true, "one whose id has another shape comes without it");
  await one.pass(61_000);
  const last = (await one.told(one.run, 3))[2];
  assert.ok(!last.includes("There may be more"), "said only when it may be so");
  assert.ok(last.includes("googlecalendar: calendar_change at 2026-12-01T09:30:00.000Z\n"), last);
});

test("the end of a connection is told however many events wait", { timeout: 180_000 }, async (t) => {
  const one = await asleep(t);
  for (let i = 0; i < 21; i++) await one.tell();
  assert.equal(await one.tell({ event: "connection_ended" }), true);
  await one.pass(61_000);
  await one.told(one.run, 2);
  assert.ok(one.messages()[0].input.content.includes("its connection is gone"));
  await one.quiet(1);
});

test("the fourth turn in a row that events alone begin waits a quarter of an hour, over a restart too, and tells all that came", { timeout: 240_000 }, async (t) => {
  const one = await asleep(t);
  await one.turns(3, 1);
  assert.equal(await one.tell({ about: "early" }), true);
  await one.pass(61_000);
  await one.quiet(3);
  const at = Date.parse((await one.read(one.run)).wake.at);
  assert.ok(at > one.clock.now() + 12 * MINUTE && at <= one.clock.now() + 14 * MINUTE, "it reads as waking when they are told");
  await one.restart();
  assert.equal(await one.tell({ about: "late" }), true);
  assert.equal(Date.parse((await one.read(one.run)).wake.at), at, "one more event brings it no nearer");
  await one.pass(61_000);
  await one.quiet(3);
  await one.pass(13 * MINUTE);
  const text = (await one.told(one.run, 5))[4];
  assert.ok(text.includes("id early") && text.includes("id late"), text);
  await one.quiet(4);
});

test("a person's message brings the minute back", { timeout: 240_000 }, async (t) => {
  const one = await asleep(t);
  await one.turns(3, 1);
  assert.ok((await one.api("POST", `/runs/${one.run}/messages`, { content: "Go on." })).status < 300);
  await one.told(one.run, 5);
  await one.turns(1, 5);
  assert.equal(one.messages().length, 4);
});

test("an hour with no event brings the minute back", { timeout: 240_000 }, async (t) => {
  const one = await asleep(t);
  await one.turns(3, 1);
  await one.pass(62 * MINUTE);
  await one.quiet(3);
  await one.turns(1, 4);
});

test("the hour is from the last event itself, not from the message that told it, and one a timed wake told counts", async () => {
  const at = (minute) => Date.parse("2026-12-01T12:00:00Z") + minute * MINUTE;
  const row = { source: connectionSource({ name: "googlecalendar", event: "calendar_change" }), target: wakeTarget("run-1", { by: "run", reason: "See.", until: "2026-12-20T12:00:00Z" }) };
  const event = (key, minute, reason = null) => ({ triggerId: "w", key, by: "connection", payload: null, nominalAt: at(minute), reason });
  const message = (key, minute) => ({ kind: "steer", refused: null, createdAt: at(minute), body: { message_id: key, origin: { kind: "trigger", trigger_id: "w", source: "connection", owner: false } } });
  /** How long an event at `next` gathers, after three turns: at 11:56, 11:58, and at 12:00 told at 12:15. `gone`: its wake is. */
  const gathers = (next, more = [], gone = false) => {
    const firings = [event("a", -4), event("b", -2), event("c", 0), ...more, event("n", next)];
    const store = { triggers: { firings: async () => firings, firing: async (_, key) => firings.find((one) => one.key === key) }, commands: async () => [message("a", -3), message("b", -1), message("c", 15)] };
    return gatherMs(store, "run-1", new Map(gone ? [] : [["w", row]]), at(next));
  };
  assert.equal(await gathers(65), CONNECTION_GATHER_MS, "65 minutes with no event, 50 since the message");
  assert.equal(await gathers(55), CONNECTION_GATHER_LONG_MS, "55 minutes");
  assert.equal(await gathers(65, [event("late", 14, wakeToldWith("c"))]), CONNECTION_GATHER_LONG_MS, "another came at 12:14, told with it");
  assert.equal(await gathers(65, [event("timed", 40, wakeToldWith("timer"))]), CONNECTION_GATHER_LONG_MS, "one came at 12:40, told by a wake at its time");
  assert.equal(await gathers(70, [], true), CONNECTION_GATHER_LONG_MS, "its wake is gone: from the message on");
  assert.equal(await gathers(80, [], true), CONNECTION_GATHER_MS, "over an hour from the message on");
});

test("a wake that comes at its time takes the waiting events with it, counts for nothing and ends no row", { timeout: 240_000 }, async (t) => {
  const one = await asleep(t, {}, [["wake", { action: "set", reason: "Look anyway.", in_s: 600 }]]);
  await one.pass(6 * MINUTE);
  await one.turns(3, 1);
  assert.equal(await one.tell({ about: "with-it" }), true);
  await one.pass(3 * MINUTE);
  const text = (await one.told(one.run, 5))[4];
  assert.ok(text.includes("Look anyway.") && text.includes("id with-it"), text);
  assert.equal(await one.tell(), true);
  await one.pass(61_000);
  await one.quiet(4);
  await one.pass(15 * MINUTE);
  await one.told(one.run, 6);
});

test("on its last day the run is told once that the listening ended, with what still waited; nothing comes after", { timeout: 240_000 }, async (t) => {
  const until = inDays(1);
  const one = await asleep(t, { until });
  const day = Date.parse(until);
  await one.pass(day - 20_000 - one.clock.now());
  assert.equal((await one.read(one.run)).wake.at, null, "its last day is no time it wakes at");
  assert.equal(await one.tell({ about: "last-one" }), true);
  await one.pass(21_000);
  const [, text] = await one.told(one.run, 2);
  assert.ok(text.includes(`(Wake ${one.wake}: the listening has ended. Set it again if you still need it.)`), text);
  assert.ok(text.includes("id last-one"), text);
  assert.equal(await one.tell(), false);
  await one.pass(2 * MINUTE);
  await one.quiet(1);
  assert.equal((await one.read(one.run)).wake, undefined);
  assert.equal((await one.api("GET", `/triggers/${one.wake}`)).body.enabled, false);
});

test("a last day on which no event ever came is told too", { timeout: 180_000 }, async (t) => {
  const until = inDays(1);
  const one = await asleep(t, { until });
  await one.pass(Date.parse(until) + 1_000 - one.clock.now());
  const [, text] = await one.told(one.run, 2);
  assert.ok(text.includes("the listening has ended"), text);
  assert.ok(!text.includes('source="connection" untrusted>\n\n'), text);
  await one.pass(2 * MINUTE);
  await one.quiet(1);
});

test("a last day that comes while the server is down is told once it is up again, and once alone", { timeout: 180_000 }, async (t) => {
  const until = inDays(1);
  const one = await asleep(t, { until });
  await one.restart(Date.parse(until) + 10_000 - one.clock.now());
  const [, text] = await one.told(one.run, 2);
  assert.ok(text.includes("the listening has ended"), text);
  await one.restart();
  await one.quiet(1);
});

test("a wake taken away before its last day says nothing on it", { timeout: 180_000 }, async (t) => {
  const until = inDays(1);
  const one = await asleep(t, { until });
  assert.ok((await one.api("DELETE", `/triggers/${one.wake}`)).status < 300);
  one.clock.to(new Date(Date.parse(until) + 10_000).toISOString());
  await one.quiet(0);
  await one.restart(1_000);
  await one.quiet(0);
});
