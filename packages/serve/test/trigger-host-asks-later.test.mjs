// A launch hook's host that asks for a moment (a 503 with a Retry-After): the firing is asked again after that time and it
// is no try of it, for an hour from the first such answer. Any other answer is read as trigger-launch-hook.test.mjs has it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { mintSecret } from "../dist/standard-webhooks.js";
import { START_TURNED_OFF } from "../dist/run-wakes.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, made, schedule, until } from "./trigger-support.mjs";

const START = "2026-06-01T00:00:00Z";
const FIRST = Date.parse("2026-06-01T00:10:00Z");
const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const FAILED = (status) => `hook_failed (${status}): the launch hook answered ${status}, so its host did not take this firing.`;

const iso = (ms) => new Date(ms).toISOString();
const answers = (status, retryAfter) => (res) => res.writeHead(status, { "content-type": "application/json", ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }) }).end("{}");
const LATER = answers(503, "30");
const TAKEN = answers(200);

/** A server and no runner, its triggers' clock moved by the test, and a host that answers each hand with `say(sent)`. */
async function hosted(t) {
  await serverStoreOnTarget();
  const host = { say: () => TAKEN };
  const hook = await hookServer(t, (res, sent) => host.say(sent)(res));
  const clock = fakeClock(START);
  const options = { data: join(await scratch(t), "agents"), triggerClock: clock, runner: false, launchHook: { url: hook.url, secret: mintSecret() } };
  let server = await serve(t, options);
  await made(server.api, "nightly");
  const at = {
    host, hook, clock,
    api: (...args) => server.api(...args),
    /** A schedule, first due at FIRST; daily, so that no second time of it comes due within a test's hour. */
    trigger: async (name = "nightly", target, every_s = 86_400, source = { every_s, start_at: iso(FIRST) }) => {
      const created = await server.api("POST", "/triggers", schedule("nightly", source, { name, ...(target ? { target } : {}) }));
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.id;
    },
    row: (id) => server.store.triggers.get(id),
    /** The trigger's newest firing. */
    firing: async (id) => (await server.store.triggers.firings(id)).sort((a, b) => b.nominalAt - a.nominalAt)[0],
    /** The clock moved to `ms`, and the host's `n`th hand awaited. */
    hand: async (ms, n) => {
      await armed(clock, ms);
      await until(() => (clock.to(iso(ms)), hook.got.length >= n), 10_000, `hand ${n}, at ${iso(ms)}`);
    },
    /** `id`'s newest firing, once `check` holds of it. */
    byKey: (id, key) => server.store.triggers.firing(id, key),
    once: async (id, check, what) => {
      await until(async () => check(await at.firing(id) ?? {}), 10_000).catch(() => undefined);
      const firing = await at.firing(id);
      assert.ok(firing && check(firing), `${what}: ${JSON.stringify(firing)}`);
      return firing;
    },
    /** `id`'s firing due again at `ms`, with no try counted. */
    waits: async (id, ms) => {
      const firing = await at.once(id, (f) => f.status === "due" && f.retryAt === ms, `waits until ${iso(ms)}`);
      assert.deepEqual([firing.attempts, firing.error], [0, null], "no try of it");
      return firing;
    },
    /** `id`'s firing kept for a try after `attempts` of them, next at `ms`. */
    tried: async (id, attempts, ms) => await at.once(id, (f) => f.status === "due" && f.attempts === attempts && f.retryAt === ms, `try ${attempts}, next at ${iso(ms)}`),
    /** `id` turned on or off by a person. */
    turn: async (id, enabled) => {
      const edited = await server.api("PATCH", `/triggers/${id}`, { enabled });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
    },
    /** The clock moved to `ms`, and `id`'s newest firing awaited until `check` holds of it: a turn that asks no host. */
    settles: async (ms, id, check, what) => {
      await armed(clock, ms);
      await until(async () => (clock.to(iso(ms)), check(await at.firing(id))), 10_000).catch(() => undefined);
      return at.once(id, check, what);
    },
    /** Until no server has `id`'s firing `key` in hand: one that closes sooner leaves its mark on it, which the next server
     *  waits out by the clock. Asked as a holder of its own, which lets go at once. */
    letGo: async (id, key) => {
      const mine = { key, holder: "the test", kind: "drive" }, now = clock.now();
      await until(async () => {
        const others = await server.store.triggers.hold(id, mine, { now, until: now });
        await server.store.triggers.letGo(id, mine);
        return !others.some((one) => one.key === key);
      }, 10_000, `the server's mark on ${key} gone`);
    },
    again: async () => {
      await server.close();
      server = await serve(t, options);
    },
  };
  return at;
}

/** The firing that comes due at `due` answered 503 with Retry-After 30 ten times, then taken: `before` hands came before. */
async function takenAfterTen(at, id, due, before) {
  at.host.say = () => LATER;
  for (let n = 0; n < 10; n++) {
    await at.hand(due + n * 30 * SECOND, before + n + 1);
    await at.waits(id, due + (n + 1) * 30 * SECOND);
  }
  at.host.say = () => TAKEN;
  await at.hand(due + 5 * MINUTE, before + 11);
  return at.once(id, (f) => f.status === "sent", "taken");
}

test("ten answers of 503 with Retry-After 30, then a 200: the firing is asked again every 30 s and taken once, with no failed try on it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger();
  const sent = await takenAfterTen(at, id, FIRST, 0);
  assert.deepEqual([sent.attempts, sent.error, sent.retryAt], [0, null, null]);
  assert.equal((await at.row(id)).failuresInARow, 0);
  assert.equal(at.hook.got.length, 11);
  assert.equal(new Set(at.hook.got.map((one) => one.headers["webhook-id"])).size, 1, "one firing, under one webhook-id");
});

test("six such firings in a row on one trigger: the trigger stays on", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger("nightly", undefined, 3600);
  for (let n = 0; n < 6; n++) await takenAfterTen(at, id, FIRST + n * HOUR, n * 11);
  const row = await at.row(id);
  assert.deepEqual([row.enabled, row.failuresInARow, row.disabled], [true, 0, null]);
});

test("the server restarts during the wait: the firing is asked again at its time, and the hour isn't begun anew", { timeout: 180_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger();
  at.host.say = () => LATER;
  await at.hand(FIRST, 1);
  const before = await at.waits(id, FIRST + 30 * SECOND);
  await at.letGo(id, before.key);
  await at.again();
  assert.equal((await at.firing(id)).retryAt, before.retryAt, "kept over the restart");
  await at.hand(FIRST + 30 * SECOND, 2);
  await at.waits(id, FIRST + 60 * SECOND);
  // An hour after the first answer, which the server before the restart heard.
  await at.hand(FIRST + HOUR, 3);
  await at.tried(id, 1, FIRST + HOUR + 5 * SECOND);
});

test("503 with Retry-After for longer than an hour: then the five tries, then failed with the same reason as without it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger();
  at.host.say = () => answers(503, "300");
  for (let n = 0; n < 12; n++) {
    await at.hand(FIRST + n * 5 * MINUTE, n + 1);
    await at.waits(id, FIRST + (n + 1) * 5 * MINUTE);
  }
  let now = FIRST + HOUR;
  for (const [n, ms] of [5 * SECOND, 15 * SECOND, MINUTE, 5 * MINUTE].entries()) {
    await at.hand(now, 13 + n);
    await at.tried(id, n + 1, (now += ms));
  }
  await at.hand(now, 17);
  const failed = await at.once(id, (f) => f.status === "failed", "failed");
  assert.deepEqual([failed.reason, failed.error.code, failed.error.message], [FAILED(503), "hook_failed", FAILED(503)]);
  assert.equal((await at.row(id)).failuresInARow, 1);
});

/** Each of `cases` ([name, status, Retry-After]) on a trigger of its own, all due at FIRST: its firing after that hand. */
async function firstAnswers(at, cases) {
  const ids = new Map();
  for (const [name] of cases) ids.set(await at.trigger(name), name);
  at.host.say = (sent) => {
    const [, status, retryAfter] = cases.find(([name]) => name === ids.get(sent.trigger_id));
    return answers(status, retryAfter);
  };
  await at.hand(FIRST, cases.length);
  const firings = {};
  for (const [id, name] of ids) firings[name] = await at.once(id, (f) => f.status === "due" && f.retryAt !== null, name);
  return firings;
}

test("503 without Retry-After or with one that names no wait, and any other status with one: a failed try, as without it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const cases = [
    ["none", 503], ["zero", 503, "0"], ["negative", 503, "-30"], ["word", 503, "soon"], ["fraction", 503, "1.5"], ["past", 503, "Mon, 01 Jun 2026 00:00:00 GMT"],
    ["now", 503, "Mon, 01 Jun 2026 00:10:00 GMT"], ["busy", 429, "30"], ["broken", 500, "30"], ["gateway", 502, "30"],
  ];
  const firings = await firstAnswers(at, cases);
  assert.deepEqual(
    Object.fromEntries(Object.entries(firings).map(([name, f]) => [name, [f.attempts, f.retryAt - FIRST, f.error?.message]])),
    Object.fromEntries(cases.map(([name, status]) => [name, [1, 5 * SECOND, FAILED(status)]])),
  );
});

test("a Retry-After in seconds or as a date is asked again after that time, and after 5 minutes at most", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const firings = await firstAnswers(at, [
    ["second", 503, "1"], ["date", 503, "Mon, 01 Jun 2026 00:11:30 GMT"], ["day", 503, "86400"], ["next-day", 503, "Tue, 02 Jun 2026 00:10:00 GMT"],
  ]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(firings).map(([name, f]) => [name, [f.attempts, f.retryAt - FIRST]])),
    { second: [0, SECOND], date: [0, 90 * SECOND], day: [0, 5 * MINUTE], "next-day": [0, 5 * MINUTE] },
  );
});

test("a message to a run waits the same way: asked again with no try counted, then sent", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.api("POST", "/agents/nightly/runs", { input: { content: "Say hello." }, max_cost_usd: 0.5 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = await at.trigger("poke", { kind: "message_run", run_id: run.body.run_id, input: { content: "Once more." } });
  const sent = await takenAfterTen(at, id, FIRST, 0);
  assert.deepEqual([sent.attempts, sent.error, sent.runId], [0, null, run.body.run_id]);
  assert.equal(at.hook.got.at(-1).sent.kind, "message");
});

test("a host that first told no cap, then asked for a moment: a cap the target gains meanwhile is told, and the hour stays", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger("open", { kind: "start_run", agent_id: "nightly", input: { content: "Say hello." } });
  at.host.say = () => LATER;
  await at.hand(FIRST, 1);
  await at.waits(id, FIRST + 30 * SECOND);
  const edited = await at.api("PATCH", `/triggers/${id}`, { target: { kind: "start_run", agent_id: "nightly", input: { content: "Say hello." }, max_cost_usd: 2 } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await at.hand(FIRST + 30 * SECOND, 2);
  await at.waits(id, FIRST + 60 * SECOND);
  assert.deepEqual(at.hook.got.map((one) => one.sent.max_cost_usd), [null, 2]);
  await at.hand(FIRST + HOUR, 3);
  await at.tried(id, 1, FIRST + HOUR + 5 * SECOND);
});

/** `id`'s waiting firing at its turn at `ms`, once a person has turned the trigger off: skipped, and its host, which has
 *  had `hands`, not asked again. `beside`: another firing of the same turn, handed to its host by then. Nothing is started. */
async function skippedAt(at, ms, id, hands, beside) {
  at.host.say = () => TAKEN;
  const skipped = await at.settles(ms, id, (f) => f.status !== "due", "its turn");
  assert.deepEqual([skipped.status, skipped.reason, skipped.retryAt, skipped.runId], ["skipped", START_TURNED_OFF, null, null]);
  if (beside) await at.once(beside, (f) => f.status === "sent", "taken");
  assert.equal(at.hook.got.length, hands, "the host isn't asked again");
  assert.equal((await at.row(id)).failuresInARow, 0, "no failure");
  return skipped;
}

test("a person turns the trigger off during the wait: nothing is started, the firing is skipped at its turn, and the host isn't asked again", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger();
  at.host.say = () => LATER;
  await at.hand(FIRST, 1);
  await at.waits(id, FIRST + 30 * SECOND);
  await at.turn(id, false);
  await skippedAt(at, FIRST + 30 * SECOND, id, 1);
  assert.deepEqual((await at.api("GET", "/runs?agent=nightly")).body.runs, []);
});

test("a person turns the trigger off while the host still holds its first answer, a message's: skipped at its turn too", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.api("POST", "/agents/nightly/runs", { input: { content: "Say hello." }, max_cost_usd: 0.5 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = await at.trigger("poke", { kind: "message_run", run_id: run.body.run_id, input: { content: "Once more." } });
  let answer;
  const held = new Promise((resolve) => (answer = resolve));
  at.host.say = () => async (res) => (await held, LATER(res));
  await at.hand(FIRST, 1);
  await at.turn(id, false);
  answer();
  await at.waits(id, FIRST + 30 * SECOND);
  await skippedAt(at, FIRST + 30 * SECOND, id, 1);
});

test("a one-time schedule, off by the server as it fired: its waiting firing goes on, unless a person turns it off", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const left = await at.trigger("left", undefined, undefined, { at: iso(FIRST) });
  const stopped = await at.trigger("stopped", undefined, undefined, { at: iso(FIRST) });
  at.host.say = () => LATER;
  await at.hand(FIRST, 2);
  for (const id of [left, stopped]) await at.waits(id, FIRST + 30 * SECOND);
  assert.deepEqual([(await at.row(left)).enabled, (await at.row(left)).disabled], [false, null], "off, and by nobody");
  await at.turn(stopped, false);
  await skippedAt(at, FIRST + 30 * SECOND, stopped, 3, left);
});

for (const [what, first] of [["", []], [", one a person had turned off and on again during the wait", [false, true]]]) {
  test(`the server turns a trigger off after failures${what}: the waiting firing goes on`, { timeout: 180_000 }, async (t) => {
    withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SEAL_KEY"]);
    const at = await hosted(t);
    // A webhook with conversations starts a run per firing, so the others are handed while the first waits.
    const created = await at.api("POST", "/triggers", { name: "events", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "nightly", input: { content: "Say hello." }, max_cost_usd: 0.5 } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    at.host.say = () => LATER;
    const fire = async (key) => assert.ok((await at.api("POST", `/triggers/${id}/fire`, undefined, { "idempotency-key": key })).status < 300);
    await fire("waiting");
    const waiting = await at.waits(id, Date.parse(START) + 30 * SECOND);
    for (const enabled of first) await at.turn(id, enabled);
    at.host.say = () => answers(400);
    for (let n = 0; n < 5; n++) await fire(`refused-${n}`);
    await until(async () => (await at.row(id)).disabled?.reason === "auto_paused", 10_000, "turned off by the server");
    at.host.say = () => TAKEN;
    await at.hand(waiting.retryAt, 7);
    await until(async () => (await at.byKey(id, waiting.key)).status === "sent", 10_000, "the waiting firing goes on");
  });
}

test("turned off and on again by a person before the firing's turn: it goes on, the trigger being on at its turn", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const id = await at.trigger();
  at.host.say = () => LATER;
  await at.hand(FIRST, 1);
  await at.waits(id, FIRST + 30 * SECOND);
  await at.turn(id, false);
  await at.turn(id, true);
  at.host.say = () => TAKEN;
  await at.hand(FIRST + 30 * SECOND, 2);
  await at.once(id, (f) => f.status === "sent", "taken");
});
