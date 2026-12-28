// Wakes across restarts and outages: setting off and on again, wakes hours past due, and server crashes.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { isMessageRow } from "../dist/timeline/index.js";
import { follow, scratch, serve, withEnv } from "./support.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { fakeClock, firings, until } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { killed, processOn } from "./webhook-support.mjs";
import { asleep, FAUX_WAKE, messages, ON, PRICED, read, setIn, wakesOf } from "./run-wake-tool-support.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

test("with the setting off a wake stays as it is, nothing fired; on again, the run is woken", { timeout: 180_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  withEnv(t, ON);
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const options = { data, faux: FAUX_WAKE, childRuns: {} };
  const first = await serve(t, { ...options, triggerClock: clock });
  const run = await asleep(first.api, "sleeper", [setIn()]);
  await first.stop();
  delete process.env.AGENTRUN_RUN_WAKES;
  const later = new Date(Date.now() + 75_000).toISOString();
  const off = await serve(t, { ...options, triggerClock: fakeClock(later) });
  await sleep(1_000);
  const [held] = await wakesOf(off.api, run);
  assert.deepEqual([held.enabled, held.last_firing, (await read(off.api, run)).wake], [true, null, undefined]);
  await off.stop();
  process.env.AGENTRUN_RUN_WAKES = "1";
  const on = await serve(t, { ...options, triggerClock: fakeClock(later) });
  assert.equal((await messages(on.api, run, 2)).length, 2);
});

test("a wake hours past its time, every server down since before it, wakes its run once", { timeout: 180_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  withEnv(t, ON);
  await serverStoreOnTarget();
  const at = (ms) => ({ data, faux: FAUX_WAKE, childRuns: {}, triggerClock: fakeClock(new Date(ms).toISOString()) });
  const first = await serve(t, at(Date.now()));
  const run = await asleep(first.api, "sleeper", [setIn()]);
  const [wake] = await wakesOf(first.api, run);
  await first.stop();
  const later = Date.now() + 3 * 3_600_000; // Past the hour any other trigger's time is caught up for.
  for (const again of [false, true]) {
    const { api, stop } = await serve(t, at(later));
    if (again) await sleep(1_500);
    assert.equal((await messages(api, run, 2)).length, 2);
    assert.deepEqual((await firings(api, wake.id, 1)).map((one) => one.status), ["sent"]);
    await stop();
  }
});

test("a server killed while the run sleeps, and again while the woken turn waits for the model, wakes it once, billed once", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const [file, go, data] = [join(dir, "requests"), join(dir, "go"), join(dir, "agents")];
  withEnv(t, { ...ON, [REQUESTS_ENV]: file });
  await serverStoreOnTarget();
  const start = () => processOn(t, data, [CLI, "--data", data, "--port", "0", "--faux", PRICED]);
  const first = await start();
  const run = await asleep(first.api, "sleeper", [setIn()], { cap: 10, say: `\nHold awake until ${go}.\nAwake at length.` });
  await killed(first.child);
  const second = await start();
  assert.ok((await read(second.api, run)).wake, "it still sleeps");
  await until(() => notedRequests(file).length === 3, 120_000, "awake, its request is out");
  await killed(second.child);
  await writeFile(go, "");
  // The run is taken again once the dead server's claim has run out, and the request the crash cut is asked again. What the
  // cut one cost nobody was told: it stands apart, never billed to the run.
  const bill = async (api) => {
    const { body } = await api("GET", `/runs/${run}/usage`);
    const of = (billable) => body.lines.filter((line) => line.billable === billable).map((line) => [line.requests, line.tokens.output]);
    return { billed: of(true), cut: of(false), requests: notedRequests(file).length };
  };
  const once = { billed: [[2, 16_394], [1, 16_384]], cut: [[1, 0]], requests: 4 };
  const third = await start();
  const { rows } = await follow(third.api, run, ["completed"], { deadlineMs: 120_000, done: (all) => all.filter(isMessageRow).length >= 2 });
  assert.equal(rows.filter(isMessageRow).length, 2);
  assert.deepEqual(await bill(third.api), once);
  await killed(third.child);
  const fourth = await start();
  await sleep(2_000);
  assert.equal((await messages(fourth.api, run, 2)).length, 2, "nothing fired again");
  assert.deepEqual(await bill(fourth.api), once);
});
