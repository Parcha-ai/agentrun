// The wake tool's cost and usage: spending caps, uncapped repeating wakes, per-waking billing, and computer time while asleep.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { follow, scratch, withEnv } from "./support.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { firings, until } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { asleep, messages, NOTE, PRICED, read, SENTENCE, serverOn, setIn, wakesOf } from "./run-wake-tool-support.mjs";

const server = serverOn(serverStoreOnTarget);
/** What the run cost and used: its model requests and their output, in all. Its usage answer, there once it has completed, says the same. */
async function spent(api, run) {
  const { status, cost } = await read(api, run);
  const said = { usd: cost.usd, requests: cost.tokens.requests, output: cost.tokens.output };
  if (status !== "completed") return said;
  const { lines, total } = (await api("GET", `/runs/${run}/usage`)).body;
  const sum = (of) => lines.reduce((n, line) => n + of(line), 0);
  assert.deepEqual({ usd: total.usd, requests: sum((line) => line.requests), output: sum((line) => line.tokens.output) }, said, JSON.stringify(lines));
  return said;
}

test("a run whose cap is spent, with a wake that repeats: the first time pauses it at its cap with nothing sent, and no later time opens a turn; once a person raises it, those that waited are one", { timeout: 180_000 }, async (t) => {
  const file = join(await scratch(t), "requests");
  withEnv(t, { [REQUESTS_ENV]: file });
  const { api, on } = await server(t, { faux: PRICED });
  // Its first turn costs $1.64 (faux-wake-priced.mjs): what is left of the cap is less than the least a request can cost.
  const run = await asleep(api, "spender", [["wake", { action: "set", reason: NOTE, every_s: 60 }]], { cap: 1.7 });
  const [wake] = await wakesOf(api, run);
  const statuses = async () => (await api("GET", `/triggers/${wake.id}/firings`)).body.firings.map((one) => one.status);
  assert.equal(notedRequests(file).length, 2, "the call and the answer");
  const before = await spent(api, run);
  assert.deepEqual(before, { usd: 1.6394, requests: 2, output: 16_394 }, "10 tokens for the call, 16,384 for the answer, at $100 a million");
  await on(75);
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  const paused = await read(api, run);
  assert.deepEqual([paused.pending.kind, paused.pending.cap_usd], ["budget", 1.7], JSON.stringify(paused.pending));
  for (const waiting of [["due", "sent"], ["due", "due", "sent"]]) {
    await on(65);
    await until(async () => (await statuses()).join() === waiting.join(), 10_000, "the next time waits");
    await sleep(1_500);
    assert.deepEqual(await statuses(), waiting, "it opens no turn");
    assert.deepEqual((await read(api, run)).pending, paused.pending, "the run still waits for its cap to be raised");
  }
  assert.equal(notedRequests(file).length, 2, "no request past the cap");
  assert.deepEqual(await spent(api, run), before, "and nothing on its bill");

  // A person raises the cap: the time that paused the run has its turn, and the two that waited are one message, one turn.
  const waited = (await api("GET", `/triggers/${wake.id}/firings`)).body.firings.filter((one) => one.status === "due").map((one) => one.nominal_at).sort();
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 10 })).status, 200);
  await messages(api, run, 3); // The task, the wake that paused it, and the server's line on the raise.
  await on(31); // The server looks again at what waits for a turn, by the triggers' clock.
  await until(async () => !(await statuses()).includes("due"), 30_000, "nothing waits any more");
  await sleep(1_500);
  const got = await messages(api, run, 4);
  assert.equal(got.length, 4, JSON.stringify(got));
  assert.deepEqual(got.map((text) => text.includes(SENTENCE)), [false, true, false, true], JSON.stringify(got));
  assert.ok(got[3].includes(`set for ${waited.join(", ")}`), got[3]);
  assert.equal(notedRequests(file).length, 4, "one request for each of the two turns");
});

test("a run with no cap wakes itself, as often as it asked to", { timeout: 120_000 }, async (t) => {
  const { api, on } = await server(t);
  const run = await asleep(api, "worker", [["wake", { action: "set", reason: NOTE, every_s: 60 }]], { cap: 0 });
  assert.equal((await read(api, run)).cost.cap_usd ?? null, null, "no cap");
  for (const n of [2, 3]) {
    await on(75);
    assert.ok((await messages(api, run, n)).at(-1).includes(NOTE));
    await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  }
  const [wake] = await wakesOf(api, run);
  assert.deepEqual([wake.enabled, wake.disabled, "until" in wake.target.wake], [true, null, false]);
  // A person's own trigger to such a run is refused as before.
  const mine = await api("POST", "/triggers", { name: "mine", source: { kind: "schedule", every_s: 3_600 }, target: { kind: "message_run", run_id: run, input: { content: "Look." } } });
  assert.deepEqual([mine.status, mine.body.error.fields[0].field], [422, "target.run_id"]);
});

test("each waking is a turn of the run's own: its answer is on the run's bill once and counts towards its cap, and how often it was woken is in its wakes' firings", { timeout: 180_000 }, async (t) => {
  const file = join(await scratch(t), "requests");
  withEnv(t, { [REQUESTS_ENV]: file });
  const { api, on } = await server(t, { faux: PRICED });
  // The first turn is $1.6394, as above, and each answer awake $1.6384: the cap holds one waking, not two.
  const run = await asleep(api, "spender", [["wake", { action: "set", reason: NOTE, every_s: 60 }]], { cap: 3.3, say: "\nAwake at length." });
  const [wake] = await wakesOf(api, run);
  await on(75);
  await messages(api, run, 2);
  assert.deepEqual(await spent(api, run), { usd: 3.2778, requests: 3, output: 32_778 });
  await on(65);
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  assert.equal((await read(api, run)).pending.kind, "budget");
  assert.deepEqual([(await spent(api, run)).usd, notedRequests(file).length], [3.2778, 3], "the second waking sent no request");
  assert.deepEqual((await firings(api, wake.id, 2)).map((one) => one.status), ["sent", "sent"]);
});

test("no computer time is booked while a run sleeps, and each computer it had is booked once", { timeout: 180_000 }, async (t) => {
  // 2 vCPUs at $0.01 and 4 GiB at $0.001 a second: $0.024.
  withEnv(t, { E2B_API_KEY: "fake-test-key", AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.001" });
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const { api, on } = await server(t, { computers: { load: desktop.load } });
  const run = await asleep(api, "desk", [setIn()], { cap: 50, say: "\nGo.", computer: { kind: "desktop", provider: "e2b" } });
  const timeOf = async () => (await api("GET", `/runs/${run}/usage`)).body;
  const ended = (n) => until(async () => { const { computer_intervals: all } = await timeOf(); return all.length === n && all.every((one) => one.ended_at) && all; }, 30_000, `${n} computers, each let go`);
  const [first] = await ended(1);
  const slept = await timeOf();
  await sleep(4_000);
  assert.deepEqual(await timeOf(), slept, "asleep, it books nothing");
  assert.deepEqual([desktop.record.created.length, desktop.record.released], [1, [["desk-1", "delete"]]]);
  await on(75);
  await messages(api, run, 2);
  const [kept, second] = await ended(2);
  assert.deepEqual(kept, first, "the first computer's time stands as it was");
  assert.equal(desktop.record.created.length, 2);
  assert.ok(Date.parse(second.started_at) - Date.parse(first.ended_at) >= 4_000, JSON.stringify([first, second]));
  for (const one of [first, second]) {
    const held = (Date.parse(one.ended_at) - Date.parse(one.started_at)) / 1000;
    assert.ok(one.booked_seconds > 0 && one.booked_seconds <= held, `booked within the time it was up: ${JSON.stringify(one)}`);
  }
  const bill = (await timeOf()).lines.filter((line) => line.meter === "compute_time").reduce((sum, line) => sum + line.usd, 0);
  assert.ok(Math.abs(bill - 0.024 * (first.booked_seconds + second.booked_seconds)) < 1e-6, `each second once: ${bill}`);
});
