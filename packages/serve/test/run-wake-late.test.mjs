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
