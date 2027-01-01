// A run whose computer is refused at its start, on a whole server and either store: the wait counts no computer time, and
// a stop ends it at once.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { join } from "node:path";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { connected, setConnection } from "./connection-wake-support.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { asleep, messages, PRICED, read, serverOn, setIn, wakesOf } from "./run-wake-tool-support.mjs";
import { runEntries } from "./goes-on-support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { wakeToldWith } from "../dist/run-wakes.js";
import { TOLD_AT_NEXT_OPENING } from "../dist/store/store.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";

const server = serverOn(serverStoreOnTarget);
const DESKTOP = { kind: "desktop", provider: "e2b" };
/** A server whose provider refuses its first `refuse` desktops, asked for again after `waitMs`. `asked`: when each was. */
async function refusing(t, refuse, waitMs, { usd = "0.01", on: open = server, ...options } = {}) {
  withEnv(t, { E2B_API_KEY: "fake-test-key", AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: usd, AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: `${usd / 10}` });
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const provider = await desktop.load();
  const asked = Object.assign([], { refuse });
  const create = async (spec) => (asked.push(Date.now()) > asked.refuse ? provider.create(spec) : { ok: false, error: { code: "limit", message: "none free" } });
  const opened = await open(t, { ...options, computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: waitMs } });
  return { ...opened, asked };
}

test("no computer time is booked while a run waits for a computer that was refused", { timeout: 180_000 }, async (t) => {
  const { api, asked } = await refusing(t, 1, 3_000);
  const run = await asleep(api, "desk", [setIn()], { cap: 50, computer: DESKTOP });
  assert.equal(asked.length, 2);
  assert.ok(asked[1] - asked[0] >= 3_000);
  const [only, ...more] = await until(async () => {
    const all = (await api("GET", `/runs/${run}/usage`)).body.computer_intervals;
    return all.length > 0 && all.every((one) => one.ended_at) && all;
  }, 30_000, "the computer was let go");
  assert.deepEqual(more, []);
  assert.ok(Date.parse(only.started_at) >= asked[1], `from the start that gave one: ${JSON.stringify([only, asked])}`);
});

test("a stop while a run waits for a computer that was refused ends the wait at once", { timeout: 180_000 }, async (t) => {
  const { api, asked } = await refusing(t, 1_000, 120_000);
  assert.equal((await api("POST", "/agents", agent("desk", { computer: DESKTOP }))).status, 201);
  const { body: { run_id: run } } = await api("POST", "/agents/desk/runs", { input: { content: "Look." } });
  const { computer_wait: wait } = await until(async () => { const now = await read(api, run); return now.computer_wait && now; }, 30_000, "the run waits");
  assert.equal(wait.reason, "capacity");
  assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true);
  const stopped = await until(async () => { const now = await read(api, run); return now.status === "input_required" && now.state === "idle" && now; }, 30_000, "the stop ended the turn");
  assert.deepEqual([stopped.pending.kind, "computer_wait" in stopped], ["stopped", false]);
  await sleep(500);
  assert.equal(asked.length, 1, "nothing asks for a computer after it");
});

test("a cap used up at the wakes that waited for a computer leaves the person's message behind them waiting: once it is raised, it is answered once", { timeout: 400_000 }, async (t) => {
  const file = join(await scratch(t), "requests");
  withEnv(t, { [REQUESTS_ENV]: file });
  const { api, asked, on, store } = await refusing(t, 0, 5, { faux: PRICED, usd: "0.000001" });
  // Each turn costs $1.64, a wake's too (faux-wake-priced.mjs): after the first and the two wakes', less is left than a request costs.
  const set = [setIn(60, "Look at the first."), ["wake", { action: "set", reason: "Look at the second.", every_s: 3_600 }]];
  const run = await asleep(api, "desk", set, { cap: 4.98, computer: DESKTOP, say: "\nAwake at length." });
  const wakes = await wakesOf(api, run);
  assert.equal(wakes.length, 2);
  const firings = async () => (await Promise.all(wakes.map(({ id }) => store.triggers.firings(id)))).flat().map(({ status, reason }) => [status, reason]);
  const slept = notedRequests(file).length;
  asked.refuse = 1_000;
  for (const [n, seconds] of [[1, 75], [2, 3_600]]) {
    await on(seconds);
    await until(async () => (await firings()).filter(([status, reason]) => status === "skipped" && reason === TOLD_AT_NEXT_OPENING).length === n, 150_000, `wake ${n} waits as the run rests`);
  }
  assert.equal(notedRequests(file).length, slept, "no request while the computer is refused");
  asked.refuse = 0;
  const PERSON = "And how is it going?";
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: PERSON })).status, 202);
  await until(async () => (await read(api, run)).pending?.kind === "budget", 150_000, "the cap is used up");
  assert.equal(notedRequests(file).length, slept + 2, "one request for each wake, none for the person's message");
  assert.deepEqual(await firings(), [["sent", null], ["sent", null]]);
  assert.deepEqual((await read(api, run)).refused_messages, [], "the message waits");
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 20 })).status, 200);
  await follow(api, run, ["completed"], { deadlineMs: 150_000 });
  const said = await messages(api, run, 4);
  assert.deepEqual(["Look at the first.", "Look at the second.", PERSON].map((words) => said.slice(1).filter((text) => text.includes(words)).length), [1, 1, 1], JSON.stringify(said));
  assert.equal(notedRequests(file).length, slept + 3, "answered once, in the same run");
});

test("a kept wake with a NUL and a lone surrogate is told once without its figure when a person opens the run", { timeout: 300_000 }, async (t) => {
  const hook = await hookServer(t);
  const { api, asked, on, store } = await refusing(t, 0, 5, { usd: "0.000001", launchHook: { url: hook.url, secret: mintSecret() } });
  const run = await asleep(api, "desk", [setIn()], { cap: 10, computer: DESKTOP });
  const [wake] = await wakesOf(api, run);
  const firing = async () => (await store.triggers.firings(wake.id))[0];
  await on(75);
  await until(async () => (await firing())?.state.kind === "awaiting_host_delivery", 30_000, "the host has the wake");
  const { trigger_id, firing_id } = hook.got[0].sent;
  const content = "Look\u0000again\ud800.";
  asked.refuse = 1_000;
  const delivered = await api("POST", `/runs/${run}/messages`, { content, max_turn_cost_usd: 1, trigger_firing: { trigger_id, firing_id } });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  const command = async () => (await store.commands(run, 0)).find(({ body }) => body?.message_id === firing_id);
  await until(async () => (await command())?.refused === TOLD_AT_NEXT_OPENING, 150_000, "the wake waits as the run rests");
  const kept = (await command()).body;
  assert.equal(kept.text, content);
  assert.equal(kept.max_turn_cost_usd, 1);
  asked.refuse = 0;
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "And now?" })).status, 202);
  assert.deepEqual((await messages(api, run, 3)).slice(1), [content, "And now?"]);
  const { max_turn_cost_usd, ...withoutFigure } = kept;
  assert.deepEqual((await command()).body, withoutFigure);
  assert.equal((await firing()).status, "sent");
  assert.deepEqual((await runEntries(store, run)).filter((entry) => entry.kind === "agentrun.turn.figure"), []);
});

test("an event that comes while the computer is refused is told once, at the run's next opening; its firing's key is in nothing the model or a reader is given", { timeout: 300_000 }, async (t) => {
  const file = join(await scratch(t), "requests");
  withEnv(t, { [REQUESTS_ENV]: file });
  const one = await refusing(t, 0, 5, { on: async (t, options) => (await serverStoreOnTarget(), connected(t, options)) });
  const run = await one.start([setConnection()], "desk", { computer: DESKTOP });
  const { wake: { trigger_id: wake } } = await one.read(run);
  const firings = async () => (await one.store().triggers.firings(wake)).map(({ status, reason }) => [status, reason]);
  const slept = notedRequests(file).length;
  one.asked.refuse = 1_000;
  assert.equal(await one.taken(run, one.event(wake, { about: "moved-1" })), true);
  await one.pass(61_000);
  await until(async () => (await firings()).some(([status]) => status === "skipped"), 90_000, "the event waits as the run rests");
  assert.deepEqual(await firings(), [["skipped", TOLD_AT_NEXT_OPENING]]);
  assert.equal((await one.read(run)).wake_missed, undefined, "a wake that is kept is not missed");
  assert.equal(notedRequests(file).length, slept, "no request while the computer is refused");
  const moved = async () => (await one.store().commands(run, 0)).find(({ body }) => body?.text?.includes("moved-1")).body;
  const kept = await moved();
  one.asked.refuse = 0;
  assert.equal((await one.api("POST", `/runs/${run}/messages`, { content: "How is it going?" })).status, 202);
  const said = await one.told(run, 3);
  assert.deepEqual(["moved-1", "How is it going?"].map((words) => said.filter((text) => text.includes(words)).length), [1, 1], JSON.stringify(said));
  assert.deepEqual(await firings(), [["sent", null]]);
  assert.deepEqual(await moved(), kept, "the runner is handed the message as it came");
  const [{ key }] = await one.store().triggers.firings(wake);
  const exported = await one.api("GET", `/runs/${run}/export`);
  assert.equal(exported.status, 200);
  const given = { told: said, read: await one.read(run), rows: (await one.api("GET", `/runs/${run}/timeline`)).body, export: exported.body };
  for (const [where, what] of Object.entries(given)) assert.ok(!JSON.stringify(what).includes(key) && !JSON.stringify(what).includes(TOLD_AT_NEXT_OPENING), where);
});

test("two wakes told in one message while the computer is refused are both told at the run's next opening, though one of them has come again since", { timeout: 300_000 }, async (t) => {
  const { api, asked, on, store } = await refusing(t, 0, 5, { usd: "0.000001" });
  const set = [["wake", { action: "set", reason: "Look at the first.", every_s: 3_600 }], setIn(3_601, "Look at the second.")];
  const run = await asleep(api, "desk", set, { computer: DESKTOP, say: "\nAwake at length." });
  const [first, second] = ["first", "second"].map((which) => async (wakes) => store.triggers.firings(wakes.find(({ target }) => JSON.stringify(target).includes(which)).id));
  const wakes = await store.triggers.list("desk");
  const waits = async () => (await first(wakes)).filter(({ status, reason }) => status === "skipped" && reason === TOLD_AT_NEXT_OPENING).length;
  asked.refuse = 1_000;
  await on(3_700);
  await until(async () => (await waits()) === 1, 90_000, "both wait as the run rests");
  const [{ key }] = await first(wakes);
  assert.deepEqual((await second(wakes)).map(({ status, reason }) => [status, reason]), [["skipped", wakeToldWith(key)]], "in one message");
  await on(3_600);
  await until(async () => (await waits()) === 2, 90_000, "it has come again");
  asked.refuse = 0;
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "How is it going?" })).status, 202);
  const said = await messages(api, run, 4);
  assert.deepEqual(["Look at the first.", "Look at the second."].map((words) => said.slice(1).filter((text) => text.includes(words)).length), [2, 1], JSON.stringify(said));
});

for (const [what, gone, told] of [["the wake that leads it is removed", ["first"], 1], ["both its wakes are removed", ["first", "second"], 0]]) {
  test(`one message kept for a run's next opening tells of two wakes, and ${what}: it is told ${told ? "once" : "no more"}`, { timeout: 240_000 }, async (t) => {
    const { api, asked, on, store } = await refusing(t, 0, 5, { usd: "0.000001" });
    const run = await asleep(api, "desk", [setIn(3_600, "Look at the first."), setIn(3_601, "Look at the second.")], { computer: DESKTOP, say: "\nAwake at length." });
    const wakes = await store.triggers.list("desk");
    const [first, second] = ["first", "second"].map((which) => wakes.find(({ target }) => JSON.stringify(target).includes(which)).id);
    const kept = async (id) => (await store.triggers.firings(id)).map(({ status, reason }) => [status, reason]);
    asked.refuse = 1_000;
    await on(3_700);
    await until(async () => (await kept(first)).some(([status, reason]) => status === "skipped" && reason === TOLD_AT_NEXT_OPENING), 90_000, "both wait as the run rests");
    const [{ key }] = await store.triggers.firings(first);
    assert.deepEqual(await kept(second), [["skipped", wakeToldWith(key)]], "in one message, which the first leads");
    for (const which of gone) assert.ok((await api("DELETE", `/triggers/${which === "first" ? first : second}`)).status < 300);
    asked.refuse = 0;
    assert.equal((await api("POST", `/runs/${run}/messages`, { content: "How is it going?" })).status, 202);
    await until(async () => (await read(api, run)).status === "completed", 90_000, "the run goes on");
    const said = (await messages(api, run, 2 + told)).slice(1);
    assert.deepEqual(["Look at the second.", "How is it going?"].map((words) => said.filter((text) => text.includes(words)).length), [told, 1], JSON.stringify(said));
  });
}

test("a run that has already worked rests where its computer is refused, and its webhook says so as its read does", { timeout: 180_000 }, async (t) => {
  const hook = await receiver(t);
  const { api, asked } = await refusing(t, 0, 5, { ...PRIVATE_OK });
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  const run = await asleep(api, "desk", [setIn()], { cap: 50, computer: DESKTOP });
  asked.refuse = 1_000;
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "How is it going?" })).status, 202);
  const { pending } = await until(async () => { const now = await read(api, run); return now.pending?.computer_unavailable && now; }, 90_000, "it rests");
  const told = () => ofType(hook.got, "run.needs_input").map(({ body }) => JSON.parse(body).data.pending);
  await until(() => told().length > 0, 30_000, "its webhook");
  const says = { kind: "stopped", broke_off: true, computer_unavailable: { reason: "capacity" } };
  assert.deepEqual([told(), { kind: pending.kind, broke_off: pending.broke_off, computer_unavailable: pending.computer_unavailable }], [[says], says]);
});
