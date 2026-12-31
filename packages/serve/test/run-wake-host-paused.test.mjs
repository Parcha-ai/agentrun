// A run its launch hook's host paused (POST /runs/{id}/stop?by_host=true), or one that waits on its spent model key, keeps
// the wakes it set: each asks the host as it comes due, and a kept one reaches the run once somebody went on with it. A
// person's stop ends them, also while the run waits, and its host is never asked.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RUN_STOPPED, WAKE_KEPT_TOO_LONG } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, asOwner, client, follow, scratch, serve, withEnv } from "./support.mjs";
import { fakeClock, hookServer, LOOK_MS, until } from "./trigger-support.mjs";
import { asleep, messages, PRICED, serverOn, wakesOf } from "./run-wake-tool-support.mjs";
import { answers, atHost, DAY, hostedOn, iso, keep, MINUTE, NOTE, pause, settled, START, T, TAKEN, waits } from "./run-wake-host-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);
const DUE = T + MINUTE, KEPT = DUE + 900_000;

const read = async (at) => (await at.api("GET", `/runs/${at.run}`)).body;
/** What the run's own read and both lists name of its wakes: all three alike. */
const shown = async (at) => {
  const run = await read(at);
  for (const path of ["/runs", "/agents/chat/runs"]) {
    const row = (await at.api("GET", path)).body.runs.find((one) => one.run_id === at.run);
    assert.deepEqual([row.wake, row.wake_missed, row.wake_held], [run.wake, run.wake_missed, run.wake_held], path);
  }
  return { wake: run.wake?.trigger_id, missed: run.wake_missed?.reason, held: run.wake_held };
};
const NONE = { wake: undefined, missed: undefined, held: undefined };
const WAKES = { ...NONE, wake: "w" };

const stop = (at, { query = "?by_host=true", api = at.api, headers = {} } = {}) => api("POST", `/runs/${at.run}/stop${query}`, undefined, headers);
/** The run at work on a message: its model was asked, and answers once the file given back is there. */
async function atWorkOn(t, at) {
  const dir = await scratch(t);
  const [asked, gate] = [join(dir, "asked"), join(dir, "gate")];
  assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: `Take your time, and mark ${asked} as you start, until ${gate}.` })).status < 300);
  await until(() => existsSync(asked), 20_000, "the message's turn has begun");
  return gate;
}
/** The run at work on a message, stopped in the middle of it, and idle. */
async function stoppedAtWork(t, at, how) {
  const gate = await atWorkOn(t, at);
  const { status, body } = await stop(at, how);
  assert.deepEqual([status, body.stopped], [200, true], JSON.stringify(body));
  await writeFile(gate, "");
  await until(async () => { const run = await read(at); return run.status === "input_required" && run.state === "idle"; }, 10_000, "the stop's end is written");
  return body;
}
const goOn = async (at, n) => {
  assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: "Go on." })).status < 300);
  await at.messages(n);
};
const off = async (at) => (await at.row("w")).disabled?.detail;

test("a run its host paused keeps its wake: its host is asked, and it reaches the run once after somebody went on with it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  assert.ok(!("wakes_ended" in (await stoppedAtWork(t, at))), "its host's stop ends none");
  assert.deepEqual(await shown(at), WAKES);
  assert.equal(await off(at), undefined);
  at.host.say = keep(900);
  await at.on(DUE, 1);
  assert.equal((await waits(at, "w", KEPT)).attempts, 0);
  assert.deepEqual(await shown(at), WAKES);
  // The server starts again while it is kept.
  await at.again();
  await goOn(at, 3);
  at.host.say = TAKEN;
  await at.on(KEPT, 2);
  await atHost(at);
  const [asked, taken] = at.hands();
  assert.equal(taken.firing_id, asked.firing_id);
  assert.ok(taken.input.content.includes(NOTE));
  assert.equal((await at.deliver(taken)).status, 202);
  assert.equal((await at.messages(4)).length, 4);
  await at.on(KEPT + 12 * MINUTE);
  assert.deepEqual([at.hook.got.length, (await at.messages(4)).length], [2, 4], "told once");
});

test("a wake that comes due after somebody went on with the paused run reaches it as any wake does", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await stoppedAtWork(t, at);
  await goOn(at, 3);
  await at.on(DUE, 1);
  await atHost(at);
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  assert.equal((await at.messages(4)).length, 4);
});

for (const [what, atWork] of [["while the run is still stopped", false], ["while the run is at work on that message", true]]) {
  test(`a wake due three seconds after its run may go on, ${what}, comes once`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w");
    await stoppedAtWork(t, at);
    await at.on(DUE - 3_000);
    let gate = atWork ? await atWorkOn(t, at) : undefined;
    // Each hand its host has, brought to the run at once.
    const came = [];
    const brought = async (n) => {
      await until(() => at.hook.got.length >= n, 10_000);
      for (const hand of at.hands().slice(came.length)) came.push((await at.deliver(hand)).status);
    };
    await at.on(DUE);
    await brought(atWork ? 0 : 1);
    gate ??= await atWorkOn(t, at);
    await writeFile(gate, "");
    await at.messages(3);
    for (let look = 1; look <= 4; look += 1) {
      await at.on(DUE + look * LOOK_MS);
      await brought(0);
    }
    assert.equal((await at.messages(4)).length, 4, JSON.stringify([came, await at.fired("w")]));
    assert.equal(came.filter((status) => status === 202).length, 1, JSON.stringify(came));
    await at.on(DUE + 12 * MINUTE);
    await brought(0);
    assert.equal((await at.messages(4)).length, 4, "told once");
  });
}

test("a wake that repeats and came due twice while its host kept it is told once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { every_s: 600 });
  await stoppedAtWork(t, at);
  at.host.say = keep(900);
  await at.on(DUE, 1);
  await waits(at, "w", KEPT);
  await at.on(DUE + 600_000);
  await goOn(at, 3);
  at.host.say = TAKEN;
  await at.on(KEPT, 2);
  await until(() => at.hook.got.length === 2, 10_000);
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  assert.equal((await at.messages(4)).length, 4);
});

test("a host's stop counts from the moment it is asked, before its runner takes it; a person's stop, a cancel or a message after it doesn't", { timeout: 60_000 }, async (t) => {
  const says = async (id, ...sent) => {
    for (const [kind, body = {}] of sent) await store.command(id, { kind, body });
    return store.triggers.hostSays(id);
  };
  const { store } = await storeOn(t);
  const at = async (id) => {
    await queued(store, id);
    await store.claim(id, "runner", { leaseMs: 60_000, now: T0 });
    return id;
  };
  const HOST = ["stop", { by_host: true }];
  assert.deepEqual([
    await says(await at("run-1")), await says(await at("run-2"), HOST), await says(await at("run-3"), ["stop"]), await says(await at("run-4"), HOST, ["stop"]),
    await says(await at("run-5"), HOST, ["cancel"]), await says(await at("run-6"), HOST, ["steer", { text: "Go on.", message_id: "m-1" }]),
  ], [false, true, false, false, false, false]);
});

test("a wake its host brings while the run is stopped still opens nothing, and is asked of again and told once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await stoppedAtWork(t, at);
  await at.on(DUE, 1);
  await atHost(at);
  const early = await at.deliver(at.hands()[0]);
  assert.deepEqual([early.status, early.body.error?.code, early.body.error?.details?.reason], [409, "not_continuable", "run_working"], JSON.stringify(early.body));
  assert.deepEqual([(await read(at)).status, (await at.messages(2).catch(() => [])).length], ["input_required", 0]);
  assert.deepEqual(await shown(at), WAKES);
  await goOn(at, 3);
  await at.on(DUE + LOOK_MS, 2);
  await until(async () => (await at.fired("w")).some((f) => f.state.kind === "awaiting_host_delivery"), 10_000);
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  assert.equal((await at.messages(4)).length, 4);
  await at.on(DUE + 12 * MINUTE);
  assert.equal(at.hook.got.length, 2, "asked no more");
});

for (const [what, before] of [["before its wake is due", false], ["while its host keeps its wake", true]]) {
  test(`a person's stop of a run its host paused ends its wakes, ${what}`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w");
    await stoppedAtWork(t, at);
    at.host.say = keep(900);
    if (before) {
      await at.on(DUE, 1);
      await waits(at, "w", KEPT);
    }
    assert.equal((await stop(at, { query: "" })).status, 200);
    assert.equal(await off(at), RUN_STOPPED);
    // A further pause by its host brings none back.
    assert.equal((await stop(at)).status, 200);
    assert.deepEqual([await off(at), await shown(at)], [RUN_STOPPED, NONE]);
    await at.on(KEPT);
    assert.equal(at.hook.got.length, before ? 1 : 0, "its host is asked no more");
    assert.deepEqual((await at.fired("w")).map(({ status, reason }) => [status, reason]), before ? [["skipped", RUN_STOPPED]] : []);
  });
}

for (const [what, how] of [
  ["a stop without by_host", () => ({ query: "" })],
  ["a stop that names its caller", () => ({ headers: { "agentrun-caller": "ana" } })],
  ["a stop from the owner's session", (at) => ({ api: asOwner(at.server()) })],
  ["a stop with a person's API key", async (at) => ({ api: client(at.server().baseUrl, (await asOwner(at.server())("POST", "/settings/api-keys", { name: "ana" })).body.api_key) })],
]) {
  test(`${what} ends the run's wakes, and its host is never asked, also where the host pauses it afterwards`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w");
    await stoppedAtWork(t, at, await how(at));
    assert.equal(await off(at), RUN_STOPPED);
    assert.deepEqual(await shown(at), NONE);
    // Its host's pause after it brings none back.
    assert.equal((await stop(at)).status, 200);
    assert.equal(await off(at), RUN_STOPPED);
    assert.deepEqual(await shown(at), NONE);
    await at.on(DUE);
    assert.equal(at.hook.got.length, 0);
  });
}

for (const [what, paused] of [["asleep", false], ["its host paused", true]]) {
  test(`a person's stop of a run ${what}, whose wake its host has already, ends that wake, also where the host pauses the run afterwards: brought then, it opens nothing and is asked of no more`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w");
    if (paused) await stoppedAtWork(t, at);
    await at.on(DUE, 1);
    await atHost(at);
    assert.equal((await stop(at, { query: "" })).status, 200);
    assert.equal((await stop(at)).status, 200);
    assert.deepEqual([await off(at), await shown(at)], [RUN_STOPPED, NONE]);
    const before = await read(at);
    const brought = await at.deliver(at.hands()[0]);
    assert.ok(brought.status >= 400, JSON.stringify(brought.body));
    await at.on(DUE + 2 * LOOK_MS);
    const after = await read(at);
    assert.deepEqual([after.status, after.state, after.turns], [before.status, before.state, before.turns]);
    assert.equal((await at.api("GET", `/runs/${at.run}/timeline`)).body.rows.filter((row) => row.text?.includes(NOTE)).length, 0);
    assert.equal(at.hook.got.length, 1, "asked of no more");
    assert.deepEqual((await at.fired("w")).map(({ status, reason }) => [status, reason]), [["skipped", RUN_STOPPED]]);
  });
}

test("a cancel of a run its host paused ends its wakes", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await stoppedAtWork(t, at);
  assert.ok((await at.api("POST", `/runs/${at.run}/cancel`)).status < 300);
  assert.notEqual((await at.row("w")).disabled, null);
  await at.on(DUE);
  assert.equal(at.hook.got.length, 0);
});

test("a host's pause of a run asleep leaves its wake, which reaches it as any does", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  assert.equal((await stop(at)).status, 200);
  assert.deepEqual([(await read(at)).status, await shown(at)], ["completed", WAKES]);
  await at.on(DUE, 1);
  await atHost(at);
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  assert.equal((await at.messages(2)).length, 2);
});

test("a host that doesn't answer for a run it paused is tried as often as for any wake, and then the run says the wake was missed", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await stoppedAtWork(t, at);
  at.host.say = answers(500, {});
  let now = DUE, n = 0;
  for (;;) {
    await at.on(now, ++n);
    await until(async () => { const [one] = await at.fired("w"); return one.status !== "due" || one.retryAt > now; }, 10_000, `try ${n} is over`);
    const [one] = await at.fired("w");
    if (one.status !== "due") break;
    assert.ok(n < 20, "it ends");
    now = one.retryAt;
  }
  t.diagnostic(`tried ${n} times over ${(now - DUE) / 1000} s`);
  const said = await shown(at);
  assert.equal(said.wake, undefined);
  assert.ok(said.missed, JSON.stringify(said));
});

test("a wake its host keeps past its time is said as missed, with why", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { until: DUE + DAY });
  await stoppedAtWork(t, at);
  at.host.say = keep(900);
  await at.on(DUE, 1);
  await waits(at, "w", KEPT);
  await at.on(T + 60 * DAY);
  await settled(at, "w", 1);
  assert.deepEqual(await shown(at), { ...NONE, missed: WAKE_KEPT_TOO_LONG });
});

test("a server whose runs set no wakes has no such stop: by_host changes nothing, and it says so", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { wakes: false });
  await at.wake("w");
  assert.equal((await at.api("GET", "/capabilities")).body.features.host_stop, false);
  await stoppedAtWork(t, at);
  assert.equal(await off(at), RUN_STOPPED);
});

test("a server without a launch hook has no such stop: by_host changes nothing, and it says so", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  const clock = fakeClock(START);
  const { api, store } = await serve(t, { triggerClock: clock });
  assert.equal((await api("GET", "/capabilities")).body.features.host_stop, false);
  assert.equal((await api("POST", "/agents", agent("chat"))).status, 201);
  const gate = join(await scratch(t), "gate");
  const run = (await api("POST", "/agents/chat/runs", { input: { content: `Hold the answer until ${gate}.` }, max_cost_usd: 1 })).body.run_id;
  await store.triggers.create({ id: "w", agentId: "chat", name: "w", enabled: true, source: { kind: "schedule", at: iso(DUE) }, nextAt: DUE, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: NOTE, until: iso(Date.now() + DAY) } } });
  await follow(api, run, ["working"]);
  assert.equal((await api("POST", `/runs/${run}/stop?by_host=true`)).body.stopped, true);
  await writeFile(gate, "");
  assert.equal((await store.triggers.get("w")).disabled.detail, RUN_STOPPED);
});

for (const raised of [true, false]) test(`a wake that comes due while its run waits at its cap starts and charges nothing, and ${raised ? "reaches the run once after the raise" : "never comes after a person's stop"}`, { timeout: 180_000 }, async (t) => {
  let say = TAKEN;
  const hook = await hookServer(t, (res, sent) => say(res, sent));
  const { api, store, on } = await serverOn(serverStoreOnTarget)(t, { faux: PRICED, launchHook: { url: hook.url, secret: mintSecret() } });
  // Its first turn leaves less of the cap than the least a request can cost (faux-wake-priced.mjs).
  const run = await asleep(api, "spender", [["wake", { action: "set", reason: NOTE, every_s: 60 }]], { cap: 1.7 });
  const [wake] = await wakesOf(api, run);
  const firings = async () => (await store.triggers.firings(wake.id)).sort((a, b) => a.nominalAt - b.nominalAt);
  const bring = async ({ sent }) => (await api("POST", `/runs/${run}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status;
  await on(75);
  await until(async () => (await firings())[0]?.state.kind === "awaiting_host_delivery", 10_000, "at the host");
  assert.equal(await bring(hook.got[0]), 202);
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  const { cost, pending } = (await api("GET", `/runs/${run}`)).body;
  assert.equal(pending.kind, "budget");
  say = keep(900);
  await on(65);
  await until(async () => (await firings()).at(-1).status === "due", 10_000, "the next time waits");
  await pause(500);
  const waiting = (await api("GET", `/runs/${run}`)).body;
  assert.deepEqual([waiting.pending, waiting.cost.usd, hook.got.length], [pending, cost.usd, 1], "nothing starts, nothing is charged");
  if (!raised) {
    assert.equal((await api("POST", `/runs/${run}/stop`)).status, 200);
    assert.equal((await store.triggers.get(wake.id)).disabled.detail, RUN_STOPPED);
    await on(65, { idle: true });
    await pause(500);
    assert.equal(hook.got.length, 1);
    return;
  }
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 10 })).status, 200);
  await messages(api, run, 3);
  say = TAKEN;
  await on(31);
  await until(() => hook.got.length === 2, 10_000, "its host is asked");
  await until(async () => (await firings()).some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "at the host again");
  assert.equal(await bring(hook.got[1]), 202);
  assert.equal((await messages(api, run, 4)).length, 4);
});

test("a run that waits on its spent key keeps its wake: its host is asked, and it reaches the run once after a message brought a new key; a person's stop ends it", { timeout: 200_000 }, async (t) => {
  const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS"];
  const refusal = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
  const state = { refusal };
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => state.refusal });
  t.after(() => gateway.close());
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, ["AGENTRUN_RUN_WAKES", ...NAMES]);
  let say = keep(900);
  const hook = await hookServer(t, (res, sent) => say(res, sent));
  const clock = fakeClock(START);
  const { api, store } = await serve(t, { faux: undefined, triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() } });
  assert.equal((await api("GET", "/capabilities")).body.features.host_stop, true);
  assert.equal((await api("POST", "/agents", agent("spender", { harness: "pi", max_cost_usd: 5 }))).status, 201);
  const spent = async (id) => {
    state.refusal = refusal;
    const began = await api("POST", "/agents/spender/runs", { input: { content: "Hello." }, model_key: "not-a-secret-one", on_model_key_spent: "wait" });
    assert.equal(began.status, 202, JSON.stringify(began.body));
    const run = began.body.run_id;
    const due = clock.now() + MINUTE;
    await store.triggers.create({ id, agentId: "spender", name: id, enabled: true, source: { kind: "schedule", at: iso(due) }, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: NOTE, until: iso(Date.now() + 30 * DAY) } } });
    await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
    const now = (await api("GET", `/runs/${run}`)).body;
    assert.deepEqual([now.pending?.kind, now.wake?.trigger_id, now.wake_held], ["model_key_spent", id, undefined], JSON.stringify(now));
    const needs = (await api("GET", "/runs?scope=needs_person")).body.runs.map((one) => [one.run_id, one.wake?.trigger_id]);
    assert.ok(needs.some(([who, wake]) => who === run && wake === id), `it still needs its person: ${JSON.stringify(needs)}`);
    return { run, due };
  };
  const firing = async (id) => (await store.triggers.firings(id))[0];
  const moved = async (ms, n) => {
    await until(() => {
      clock.to(iso(ms));
      const held = clock.timer;
      if (held && held.at <= ms + 5_000) { clock.timer = null; held.fire(); }
      return hook.got.length >= n;
    }, 10_000, `hand ${n}`);
  };

  const one = await spent("w");
  await moved(one.due, 1);
  await until(async () => (await firing("w")).retryAt === one.due + 900_000, 10_000, "kept");
  assert.equal((await api("GET", `/runs/${one.run}`)).body.wake?.trigger_id, "w");
  state.refusal = undefined;
  assert.equal((await api("POST", `/runs/${one.run}/messages`, { content: "Go on.", model_key: "not-a-secret-two" })).status, 202);
  await follow(api, one.run, ["completed"], { deadlineMs: 60_000 });
  say = TAKEN;
  await moved(one.due + 900_000, 2);
  await until(async () => (await firing("w")).state.kind === "awaiting_host_delivery", 10_000, "at the host");
  const { sent } = hook.got[1];
  const before = gateway.requests.length;
  const brought = await api("POST", `/runs/${one.run}/messages`, { content: sent.input.content, model_key: "not-a-secret-two", trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
  await until(() => gateway.requests.length > before, 30_000, "its turn");
  await follow(api, one.run, ["completed"], { deadlineMs: 60_000 });

  const two = await spent("x");
  assert.equal((await api("POST", `/runs/${two.run}/stop`)).status, 200);
  assert.equal((await store.triggers.get("x")).disabled.detail, RUN_STOPPED);
  assert.equal((await api("GET", `/runs/${two.run}`)).body.wake, undefined);
  assert.equal(hook.got.length, 2, "its host is not asked");
});
