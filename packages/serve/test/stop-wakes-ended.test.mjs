// The stop answer's `wakes_ended`: how many waiting wakes that stop took away, absent when there were none.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { isMessageRow } from "../dist/timeline/index.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, scratch } from "./support.mjs";
import { until } from "./trigger-support.mjs";
import { asleep, serverOn, setIn, wakesOf } from "./run-wake-tool-support.mjs";

const server = serverOn(serverStoreOnTarget);
const stop = async (api, run) => {
  const answer = await api("POST", `/runs/${run}/stop`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
/** The answer's `stopped`, and `wakes_ended` only where the answer has it. */
const said = ({ stopped, ...body }) => ({ stopped, ...("wakes_ended" in body ? { wakes_ended: body.wakes_ended } : {}) });
const given = async (api, run) => (await api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow).length;

test("a stop of a resting run says its wake went, once, and nothing opens the run at the wake's time", { timeout: 120_000 }, async (t) => {
  const { api, on } = await server(t);
  const run = await asleep(api, "chat", [setIn()]);
  assert.deepEqual(said(await stop(api, run)), { stopped: false, wakes_ended: 1 });
  assert.deepEqual(said(await stop(api, run)), { stopped: false }, "the same press again");
  await on(75);
  await sleep(1_500);
  assert.equal(await given(api, run), 1, "woken");
});

test("a stop counts each waiting wake, and says nothing of a run that has none", { timeout: 120_000 }, async (t) => {
  const { api } = await server(t);
  const two = await asleep(api, "two", [setIn(60), setIn(600)]);
  assert.deepEqual(said(await stop(api, two)), { stopped: false, wakes_ended: 2 });
  const none = await asleep(api, "none", []);
  assert.deepEqual(said(await stop(api, none)), { stopped: false });
});

test("a wake whose time has come and was told does not count", { timeout: 120_000 }, async (t) => {
  const { api, store, on } = await server(t);
  const run = await asleep(api, "chat", [setIn()]);
  const [{ id }] = await wakesOf(api, run);
  // The second turn makes the same calls, so it sets a wake of its own: that one is a person's to take first.
  await on(75);
  await until(async () => (await given(api, run)) === 2, 60_000, "woken");
  await follow(api, run, ["completed"]);
  for (const wake of await wakesOf(api, run)) if (wake.id !== id) assert.equal((await api("DELETE", `/triggers/${wake.id}`)).status, 204);
  const spent = await store.triggers.get(id);
  assert.deepEqual([spent.enabled, spent.disabled], [false, null], "spent, and never turned off");
  assert.deepEqual(said(await stop(api, run)), { stopped: false });
});

for (const [what, seconds] of [["is still to come", 600], ["came due and waits for the turn's end", 60]]) {
  test(`a stop of a run at work says its wake went when the wake ${what}`, { timeout: 120_000 }, async (t) => {
    const { api, store, on } = await server(t);
    const run = await asleep(api, "worker", [setIn(seconds)], { hold: join(await scratch(t), "never") });
    await until(async () => (await wakesOf(api, run)).length === 1, 60_000, "the run set its wake");
    if (seconds === 60) {
      const [{ id }] = await wakesOf(api, run);
      await on(75);
      await until(async () => (await store.triggers.pending(id)).some((firing) => firing.waitsOn !== null), 30_000, "the wake waits for the turn's end");
    }
    assert.deepEqual(said(await stop(api, run)), { stopped: true, wakes_ended: 1 });
    await follow(api, run, ["input_required"]);
    // The run reads stopped from the turn's cut on; until its runner has written the end, a second press is one more stop.
    await until(async () => (({ state, runner }) => state === "stopped" && runner === null)(await store.runs.get(run)), 30_000, "the stop is taken");
    assert.deepEqual(said(await stop(api, run)), { stopped: false }, "the same press again");
  });
}

test("of two stops pressed at the same moment, one says the wake went and the other says nothing of it", { timeout: 240_000 }, async (t) => {
  const { api } = await server(t);
  for (let n = 0; n < 5; n++) {
    const run = await asleep(api, `chat-${n}`, [setIn(600)]);
    const answers = (await Promise.all([stop(api, run), stop(api, run)])).map(said);
    assert.deepEqual(answers.map((one) => one.wakes_ended ?? 0).sort(), [0, 1], JSON.stringify(answers));
    assert.ok(answers.every((one) => one.stopped === false), JSON.stringify(answers));
  }
});
