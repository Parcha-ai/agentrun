// A wake that repeats, on a server that stood still past many of its times, and a wake that finds nothing: what the run
// is told, and what a person can read of it afterwards.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { isMessageRow } from "../dist/timeline/index.js";
import { armed } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { asleep, messages, NOTE, serverOn, wakesOf } from "./run-wake-tool-support.mjs";

const server = serverOn(serverStoreOnTarget);

test("a server that stood still for three hours past a wake every ten minutes wakes the run once, and the wake's record counts the times that passed", { timeout: 120_000 }, async (t) => {
  const { api, clock } = await server(t);
  const run = await asleep(api, "watcher", [["wake", { action: "set", reason: NOTE, every_s: 600 }]]);
  const [wake] = await wakesOf(api, run);
  const first = Date.parse(wake.next_at);
  await armed(clock, first, 30_000);
  // 18 times have come: the first, and one every ten minutes in the three hours less a minute after it.
  clock.to(new Date(first + 3 * 3_600_000 - 60_000).toISOString());
  const told = await messages(api, run, 2);
  await sleep(1_500);
  const { rows } = (await api("GET", `/runs/${run}/timeline`)).body;
  assert.equal(rows.filter(isMessageRow).length, 2, "one turn for all of them");
  assert.ok(told[1].includes(NOTE), told[1]);
  // The wake found nothing: the run's timeline shows it all the same, and what the run answered.
  const woken = rows.findIndex((row) => isMessageRow(row) && JSON.stringify(row).includes(wake.id));
  assert.ok(woken > 0 && rows.slice(woken + 1).some((row) => JSON.stringify(row).includes("Awake.")), JSON.stringify(rows));
  const { firings } = (await api("GET", `/triggers/${wake.id}/firings`)).body;
  assert.deepEqual(firings.map(({ status, count }) => [status, count ?? 1]).sort(), [["missed", 17], ["sent", 1]], JSON.stringify(firings));
  assert.match(firings.find(({ status }) => status === "missed").reason, /^The server was down or its timer late: 17 times/);
  assert.equal((await wakesOf(api, run))[0].next_at, new Date(first + 3 * 3_600_000).toISOString(), "its next time keeps the grid");
});

for (const schedule of [{ every_s: 600 }, { in_s: 600 }]) test("What the server keeps for an agent lies in a folder of its own.", { timeout: 120_000 }, async t => {
  const { api, store, clock, on } = await server(t);
  const run = await asleep(api, "sleeper", [["wake", { action: "set", reason: NOTE, ...schedule }]]);
  const [wake] = await wakesOf(api, run);
  const diskId = "dsk-1111111111111111";
  await store.settings.put("archil.agent.sleeper", { diskId });
  const key = "archil.server-files." + diskId;
  await store.settings.put(key, { holder: "copy", until: Number.MAX_SAFE_INTEGER });
  await on(1801);
  const { until } = await import("./trigger-support.mjs");
  await until(async () => (await store.triggers.firings(wake.id)).length > 0);
  await sleep(500);
  const fired = () => store.triggers.firings(wake.id);
  assert.deepEqual((await fired()).map(f => [f.status, f.attempts]), [["due", 0]]);
  assert.equal((await store.triggers.get(wake.id)).enabled, true);
  await store.settings.remove(key);
  await on(31);
  assert.equal((await messages(api, run, 2)).length, 2);
  assert.deepEqual((await fired()).map(f => f.status), ["sent"]);
  assert.equal((await store.triggers.get(wake.id)).enabled, "every_s" in schedule);
});

test("What the server keeps for an agent lies in a folder of its own.", { timeout: 120_000 }, async t => {
  const { hostedOn, answers, T, MINUTE, settled } = await import("./run-wake-host-support.mjs");
  const at = await hostedOn(serverStoreOnTarget)(t);
  await at.wake("once");
  const diskId = "dsk-1111111111111111";
  await at.store().settings.put("archil.agent.chat", { diskId });
  const key = "archil.server-files." + diskId;
  await at.store().settings.put(key, { holder: "copy", until: Number.MAX_SAFE_INTEGER });
  await at.on(T + MINUTE);
  assert.deepEqual((await at.fired("once")).map(f => f.status), ["due"]);
  assert.equal((await at.row("once")).enabled, true);
  at.host.say = answers(202, { maybe_missed: true });
  await at.store().settings.remove(key);
  await at.on(T + 2 * MINUTE, 1);
  assert.deepEqual((await settled(at, "once", 1)).map(f => f.status), ["skipped"]);
  assert.equal((await at.row("once")).enabled, false);
  const answer = await at.api("GET", "/runs/" + at.run);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.wake, undefined);
});
