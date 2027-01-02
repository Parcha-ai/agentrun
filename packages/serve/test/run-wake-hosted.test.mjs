// A run's own wake on a server whose launch hook hands its messages to a host: what the host may say of it ("keep", "rest",
// "end"), how long that holds, and a wake the host took and never brought to the run. Every other trigger's receiver has
// no such word.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { DUE_KEPT, Triggers } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { WAKE_NOT_ITS_OWN, WAKE_REASON_MAX, wakeInput, WAKES_MAX } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { endedReason, NEVER_DELIVERED, WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, keyOf, made, until } from "./trigger-support.mjs";
import { killed, processOn } from "./webhook-support.mjs";
import {
  DAY, GOES_ON, HOUR, MINUTE, NOTE, NOT_REACHED, SPENT, START, STOPPED, T, TAKEN, UNRUN,
  answers, atHost, hostedOn, iso, keep, pause, refusal, settled, waits,
} from "./run-wake-host-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

test("a host that says keep seven times has the wake asked again under the same firing, no try or failure counted, and then its run is woken once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  at.host.say = keep(900);
  let now = T + MINUTE;
  for (let n = 1; n <= 7; n++, now += 900_000) {
    await at.on(now, n);
    const waiting = await waits(at, "w", now + 900_000);
    assert.deepEqual([waiting.attempts, waiting.reason, waiting.error], [0, "wake_not_yet", null]);
    if (n === 3) await at.again();
  }
  const row = await at.row("w");
  assert.deepEqual([row.failuresInARow, row.disabled], [0, null]);
  at.host.say = TAKEN;
  await at.on(now, 8);
  await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  const hands = at.hands();
  assert.equal(new Set(hands.map((h) => h.firing_id)).size, 1, "one firing");
  assert.ok(hands.every((h) => h.kind === "message" && h.made_by_run === true && h.run_id === at.run && !("earlier_firing_ids" in h)), JSON.stringify(hands[0]));
  assert.ok(hands[7].input.content.includes(NOTE), hands[7].input.content);
  assert.equal((await at.deliver(hands[7])).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  assert.deepEqual((await at.fired("w")).map((f) => f.state.kind), ["delivered"]);
  await at.on(now + 11 * MINUTE);
  assert.equal(at.hook.got.length, 8, "nothing is fired again");
});

test("a wake its host keeps is shown at the time it is asked again, the same wake still, and at its own time once that has come", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  // A run's answer reads a wake's time against the real clock.
  const now = Math.ceil(Date.now() / 1000) * 1000;
  await at.wake("w", { due: now });
  const shown = async () => [(await at.api("GET", `/runs/${at.run}`)).body.wake, (await at.api("GET", "/runs")).body.runs.find((row) => row.run_id === at.run).wake].map((wake) => [wake.trigger_id, Date.parse(wake.at)]);
  at.host.say = keep(900);
  await at.on(now, 1);
  await waits(at, "w", now + 900_000);
  assert.deepEqual(await shown(), [["w", now + 900_000], ["w", now + 900_000]]);
  at.host.say = TAKEN;
  await at.on(now + 900_000, 2);
  await atHost(at);
  assert.deepEqual(await shown(), [["w", now], ["w", now]]);
  assert.equal(new Set(at.hands().map((hand) => hand.firing_id)).size, 1, "asked again under the same firing");
});

test("the seconds a host names are bounded: none, zero, a negative one, a word and a huge one are never a tight loop, nor a wake that never comes back", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  let now = T + MINUTE, n = 0;
  for (const [said, ms] of [[undefined, 300_000], [0, 300_000], [-5, 300_000], ["900", 300_000], [null, 300_000], [0.001, 10_000], [1, 10_000], [900, 900_000], [1e12, 3_600_000]]) {
    at.host.say = keep(said);
    await at.on(now, ++n);
    await waits(at, "w", now + ms);
    now += ms;
  }
  assert.equal(at.hook.got.length, 9);
});

/** The longest message there can be: a run's ten wakes, each with a note of 1,000 characters and as many due times as a
 *  trigger keeps, half of them with as much news of a pull request, the last news its merge. */
const LINK = `https://github.com/acme/widgets/pull/12#${"r".repeat(460)}`;
const LONG = Array.from({ length: WAKES_MAX }, (_, n) => ({
  id: `trg_${String(n).padStart(24, "0")}`,
  source: n % 2 ? "github" : "schedule",
  // Its closing tags are made harmless in the message, which makes it longer.
  reason: `Note ${n}: ${"</trigger-payload>".repeat(60)}`.slice(0, WAKE_REASON_MAX),
  times: Array.from({ length: DUE_KEPT }, (_, i) => T - (DUE_KEPT - i) * MINUTE),
  news: n % 2 ? [...Array.from({ length: DUE_KEPT - 1 }, (_, i) => `A review: reviewer-${n}-${i} commented: ${LINK}`), `The pull request was merged: https://github.com/acme/widgets/pull/${n}`] : [],
}));
/** `text` tells every wake of LONG: its note whole, its id, its newest time and its pull request's end. */
function tellsAll(text) {
  assert.ok(text.length <= 18_000, `${text.length} characters`);
  for (const { id, source, reason, times, news } of LONG) {
    assert.ok(text.includes(`\n${reason.replaceAll("</trigger-payload", "<\\/trigger-payload")}\n</trigger-payload>`), `the note of ${id}`);
    const at = (ms) => iso(ms).replace(".000Z", "Z");
    assert.ok(text.includes(source === "schedule" ? `(Wake ${id}, set for ${times.slice(-3).map(at).join(", ")} and 17 earlier times.)` : `(Wake ${id}, for what happened by ${at(times.at(-1))}.)`), `when ${id} came`);
    for (const end of news.slice(-1)) assert.ok(text.includes(end), end);
  }
  const said = text.split("\n").filter((line) => line.startsWith("A review: ")).length;
  assert.ok(text.includes(`And ${LONG.flatMap((one) => one.news).length - said - 5} more, too long to list here`), "the news left out is counted");
}
/** LONG set on `at`'s run, all of it due. */
async function setLong(at) {
  for (const { id, source, reason, times, news } of LONG) {
    await at.wake(id, { reason, every_s: 60 });
    const firings = times.map((ms, i) => ({ key: keyOf("wake", id, String(i)), by: source, nominalAt: ms, status: "due", ...(news[i] ? { payload: news[i] } : {}) }));
    await at.store().triggers.record(id, firings, { patch: { nextAt: T + DAY, ...(source === "github" ? { source: { kind: "github", accept: [], pull_request: { repository: "acme/widgets", number: Number(id.slice(-2)) } } } : {}) } });
  }
}

test("the longest wake message there can be is brought by its host as the run takes it: every note and every wake is in it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await setLong(at);
  await at.on(T + MINUTE, 1);
  const [sent] = at.hands();
  tellsAll(sent.input.content);
  await atHost(at, sent.trigger_id);
  const brought = await at.deliver(sent);
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
  assert.equal((await at.messages(2)).length, 2);
  for (const { id } of LONG) assert.deepEqual([(await at.row(id)).disabled, (await at.fired(id)).filter((f) => f.status === "due").length], [null, 0], id);
});

test("the longest wake message there can be is told by the server itself no longer than by a host", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { launchHook: undefined });
  await setLong(at);
  await at.on(T + MINUTE);
  await at.messages(2);
  // As the store keeps it: the timeline shows a long message in part.
  tellsAll((await at.store().commands(at.run, 0)).findLast((command) => typeof command.body?.message_id === "string").body.text);
  for (const { id } of LONG) assert.equal((await at.row(id)).disabled, null, id);
});

test("a wake message of ordinary length says every time and every piece of news, and one a little too long keeps its news and shortens its times", () => {
  const times = Array.from({ length: DUE_KEPT }, (_, i) => iso(T + i * MINUTE).replace(".000Z", "Z"));
  const news = ["A review: ada commented: https://github.com/acme/widgets/pull/12", "The pull request was merged: https://github.com/acme/widgets/pull/12"];
  const wake = (n, reason) => ({ id: `w${n}`, source: "schedule", reason, times });
  const one = wakeInput([wake(1, NOTE), { id: "w2", source: "github", reason: NOTE, times: times.slice(0, 2), news }]).content;
  assert.ok(one.endsWith(`<trigger-payload source="github" untrusted>\n${news.join("\n")}\n</trigger-payload>\n\n(Wake w1, set for ${times.join(", ")}.)\n(Wake w2, for what happened by ${times[1]}.)`), one);
  const many = wakeInput([...Array.from({ length: 9 }, (_, n) => wake(n, "x".repeat(WAKE_REASON_MAX))), { id: "w9", source: "github", reason: NOTE, times, news: [...news, "y".repeat(5_000)] }]).content;
  assert.ok(many.length <= 18_000 && many.includes("y".repeat(5_000)) && news.every((line) => many.includes(line)), `${many.length}`);
  assert.ok(many.includes(`(Wake w0, set for ${times.slice(-3).join(", ")} and 17 earlier times.)`) && !many.includes("too long to list"), many.slice(-900));
});

test("a run with no cap and a wake with no last time: its host brings it to the run each time, months on too", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { cap: null });
  await at.wake("w", { every_s: 45 * 86_400, until: null });
  for (const n of [1, 2, 3]) {
    await at.on(T + MINUTE + (n - 1) * 45 * DAY, n);
    await atHost(at);
    assert.equal((await at.deliver(at.hands()[n - 1])).status, 202);
    assert.equal((await at.messages(n + 1)).length, n + 1);
  }
  assert.deepEqual([(await at.row("w")).enabled, (await at.row("w")).disabled], [true, null]);
});

for (const [what, { last, end }] of Object.entries({
  "seven days after it came due": { last: null, end: T + MINUTE + 7 * DAY },
  "a day past its own last time": { last: T + 2 * MINUTE, end: T + 2 * MINUTE + DAY },
})) {
  test(`time wins over a host that says keep for ever: the wake is dropped ${what}, told once`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { until: last });
    at.host.say = keep(3_600);
    await at.on(T + MINUTE, 1);
    await waits(at, "w", Math.min(T + MINUTE + 3_600_000, end));
    // A time just before the end: asked once more, and then at the end at the latest.
    if (end > T + MINUTE + 3_600_000) {
      await at.on(end - 5 * MINUTE, 2);
      await waits(at, "w", end);
    }
    const before = at.hook.got.length;
    await at.on(end + 1);
    const [over, ...none] = await settled(at, "w", 1);
    assert.deepEqual([over.status, over.reason, none.length], ["skipped", "It could not wake the run in the time it is kept for, so it was dropped.", 0]);
    assert.ok(at.hook.got.length <= before + 1);
    const hands = at.hook.got.length;
    for (const days of [1, 2]) await at.on(end + days * DAY);
    assert.equal(at.hook.got.length, hands, "never asked again");
    assert.deepEqual([(await at.row("w")).failuresInARow, (await at.fired("w")).length], [0, 1]);
  });
}

for (const word of ["rest", "end"]) {
  test(`a host that says ${word} ends the wake in its words, whatever the status, and no failure is counted`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 60 });
    at.host.say = answers(word === "rest" ? 503 : 409, { code: "wake_access_gone", wake: word });
    await at.on(T + MINUTE, 1);
    const [over] = await settled(at, "w", 1);
    assert.deepEqual([over.status, over.reason], ["skipped", "wake_access_gone"]);
    const row = await at.row("w");
    assert.deepEqual([row.enabled, row.nextAt, row.failuresInARow, row.disabled.reason, row.disabled.detail], [false, null, 0, "wake_rests", "wake_access_gone"]);
    await at.on(T + 10 * MINUTE);
    assert.equal(at.hook.got.length, 1);
  });
}

test("a host that says rest of two wakes in one message ends both, the one never tried before too, and both stay in the run's list with the reason", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("old");
  at.host.say = answers(409, { code: "wake_unrun", wake: "unrun", retry_after_s: 600 });
  await at.on(T + MINUTE, 1);
  const next = T + 11 * MINUTE;
  await waits(at, "old", next);
  await at.wake("new", { due: next - MINUTE, reason: "Never tried." });
  at.host.say = answers(409, { code: "run_not_reached", wake: "rest" });
  // Both fall due with the server away, so the next message is made of the two.
  await at.again(next + MINUTE);
  await until(() => at.hook.got.length >= 2, 10_000, "told");
  const content = at.hands()[1].input.content;
  assert.ok(content.includes(NOTE) && content.includes("Never tried."), content);
  for (const id of ["old", "new"]) {
    await until(async () => (await at.row(id)).disabled !== null, 10_000, `${id} rests`);
    // The wakes are put to rest before their firings are settled.
    const fired = await settled(at, id, 1);
    assert.deepEqual([fired.at(-1).status, fired.at(-1).reason], ["skipped", "run_not_reached"], id);
  }
  const { triggers } = (await at.api("GET", `/triggers?run_id=${at.run}`)).body;
  const seen = triggers.map((one) => [one.id, one.enabled, one.next_at, one.failures_in_a_row, one.disabled?.reason, one.disabled?.detail]);
  assert.deepEqual(seen.sort(), [["new", false, null, 0, "wake_rests", "run_not_reached"], ["old", false, null, 0, "wake_rests", "run_not_reached"]]);
  await at.on(next + 60 * MINUTE);
  assert.equal(at.hook.got.length, 2, "neither is told again");
});

for (const [what, off] of Object.entries({ "both wakes of a message": ["one", "two"], "the first of a message's two wakes": ["one"] })) {
  test(`a server that stops once ${what} rest, before their firings are settled: the next one settles them and tells none of them again, and a later wake comes`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("one");
    await at.wake("two", { reason: "Second." });
    await at.wake("later", { due: T + 60 * MINUTE, reason: "Later." });
    at.host.say = keep(900);
    await at.on(T + MINUTE, 1);
    for (const id of ["one", "two"]) await waits(at, id, T + 16 * MINUTE);
    for (const id of off) await at.store().triggers.update(id, { enabled: false, nextAt: null, disabled: { at: iso(T + MINUTE), reason: "wake_rests", detail: "not_ready" } });
    const { wake } = (await at.api("GET", `/runs/${at.run}`)).body;
    assert.equal(wake.trigger_id, off.length === 2 ? "later" : "two", "one at rest is not the run's next wake");
    at.host.say = TAKEN;
    // The stopped server had them in hand: the next one leaves them until that hold's time is over.
    const over = T + 19 * MINUTE;
    await at.again(T + 17 * MINUTE, async () => {
      for (const id of off) await at.store().triggers.hold(id, { key: (await at.fired(id))[0].key, holder: STOPPED, kind: "drive" }, { now: at.clock.now(), until: over });
    });
    let n = 1;
    // The other one is still a wake of the run: told on its own, once.
    if (off.length === 1) {
      await at.on(T + 17 * MINUTE, ++n);
      await atHost(at, "two");
      assert.ok(!at.hands()[1].input.content.includes(NOTE), at.hands()[1].input.content);
      assert.equal((await at.deliver(at.hands()[1])).status, 202);
      await at.messages(2);
    }
    await at.on(over + 1);
    for (const id of off) assert.deepEqual((await settled(at, id, 1)).map((f) => [f.status, f.reason]), [["skipped", "not_ready"]], id);
    await at.on(T + 60 * MINUTE, ++n);
    await atHost(at, "later");
    const last = at.hands()[n - 1];
    assert.deepEqual([last.trigger_id, last.input.content.includes("Later."), last.input.content.includes(NOTE)], ["later", true, false]);
    await at.on(T + 61 * MINUTE);
    assert.equal(at.hook.got.length, n, "none is told again");
  });
}

test("a host's word on a wake counts in a 2xx too: kept, fired again under a new key, then at rest", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  at.host.say = answers(200, { code: "wake_not_yet", wake: "keep", retry_after_s: 900 });
  await at.on(T + MINUTE, 1);
  const kept = await waits(at, "w", T + 16 * MINUTE);
  assert.deepEqual([kept.attempts, kept.reason], [0, "wake_not_yet"]);
  at.host.say = answers(200, { code: "wake_unrun", wake: "unrun", retry_after_s: 60 });
  await at.on(T + 16 * MINUTE, 2);
  await waits(at, "w", T + 17 * MINUTE);
  at.host.say = answers(200, { code: "not_ready", wake: "rest" });
  await at.on(T + 17 * MINUTE, 3);
  await until(async () => (await at.row("w")).disabled !== null, 10_000, "rests");
  const [one, two, three] = at.hands().map((hand) => hand.firing_id);
  assert.deepEqual([one === two, two === three], [true, false]);
  assert.deepEqual([(await at.row("w")).disabled.detail, (await at.row("w")).failuresInARow], ["not_ready", 0]);
});

test("a host's rest ends the wakes its message told of alone: one that came due since is handed next, on its own", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("told");
  await at.wake("since", { due: T + 5 * MINUTE, reason: "Second." });
  at.host.say = keep(900);
  await at.on(T + MINUTE, 1);
  await waits(at, "told", T + 16 * MINUTE);
  await at.on(T + 5 * MINUTE);
  at.host.say = (res, sent) => (sent.trigger_id === "told" ? answers(409, { code: "not_ready", wake: "rest" }) : TAKEN)(res);
  await at.on(T + 16 * MINUTE, 2);
  await until(async () => (await at.row("told")).disabled !== null, 10_000, "rests");
  assert.ok(!at.hands()[1].input.content.includes("Second."), at.hands()[1].input.content);
  await at.on(T + 18 * MINUTE, 3);
  await atHost(at, "since");
  assert.deepEqual([at.hands()[2].trigger_id, (await at.row("since")).disabled], ["since", null]);
  assert.equal((await at.deliver(at.hands()[2])).status, 202);
  assert.equal((await at.messages(2)).filter((text) => text.includes("Second.")).length, 1);
});

for (const when of ["before", "after"]) test(`a wake refused ${when} the first response keeps its accepted message id`, { timeout: 120_000 }, async (t) => {
  let served;
  const at = await hosted(t, { openStore: async options => (served = await openStore(options)) });
  await at.server().closeRunner();
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  const [hand] = at.hands();
  const store = at.store();
  const messages = async () => (await store.commands(at.run, 0)).filter(row => row.body?.message_id === hand.firing_id);
  const refuse = async () => {
    const claim = await store.claim(at.run, "prior", { leaseMs: 60_000 });
    const [row] = await messages();
    await store.take(claim, row.id, "refused", NEVER_DELIVERED);
    await store.runs.update(claim, { state: "ended", outcome: "completed" });
  };
  if (when === "before") {
    // The command has committed, but the server has yet to read the firing back.
    const reopen = served.runs.reopen;
    served.runs.reopen = async (...args) => {
      const row = await reopen(...args);
      await refuse();
      return row;
    };
  }
  const first = await at.deliver(hand);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.message_id, hand.firing_id);
  assert.equal(first.headers.get("idempotent-replayed"), null);
  if (when === "after") await refuse();
  const again = await at.deliver(hand);
  assert.equal(again.status, 202, JSON.stringify(again.body));
  assert.equal(again.body.message_id, hand.firing_id);
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.deepEqual((await messages()).map(row => row.refused), [NEVER_DELIVERED]);
  assert.equal((await at.fired("w"))[0].status, "skipped");
  assert.equal((await missed(at))?.reason, NEVER_DELIVERED);
});

/** The run's host stops it, through the API, and its stop's end is written by a runner started after it. */
async function hostStops(at) {
  const stopped = await at.api("POST", `/runs/${at.run}/stop?by_host=true`);
  assert.deepEqual([stopped.status, stopped.body.stopped], [200, true], JSON.stringify(stopped.body));
}
const stateOf = (at, state) => until(async () => (await at.store().runs.get(at.run)).state === state, 60_000, `the run is ${state}`);
const commandOf = async (at, key) => (await at.store().commands(at.run, 0)).find((row) => row.body?.message_id === key);
/** What the store and the run's read say of the wakes `ids`, of the message `key` and of the miss. */
const asKept = async (at, key, ids) => ({
  firings: await Promise.all(ids.map(async (id) => (await at.fired(id)).map(({ status, reason, attrs }) => ({ status, reason, attrs })))),
  message: await commandOf(at, key).then(({ takenAt, refused }) => ({ takenAt, refused })),
  missed: await missed(at),
});

test("the run's own wakes the model was not given read as missed after the host's stop, and a second stop changes nothing", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second." });
  await at.server().closeRunner();
  await at.on(T + MINUTE, 1);
  await until(async () => [...(await at.fired("a")), ...(await at.fired("b"))].some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "at the host");
  const [hand] = at.hands();
  assert.equal((await at.deliver(hand)).status, 202);
  await hostStops(at);
  await at.again();
  await stateOf(at, "stopped");

  const reason = endedReason("stopped");
  const kept = await asKept(at, hand.firing_id, ["a", "b"]);
  assert.equal(kept.message.refused, reason);
  for (const [first, ...more] of kept.firings) {
    assert.deepEqual(more, []);
    assert.equal(first.status, "skipped");
    assert.equal(first.attrs.over_at, kept.message.takenAt);
  }
  // The one told with the message's own takes its reason and time too.
  assert.deepEqual(kept.firings.map(([one]) => one.reason), [reason, reason]);
  assert.equal(kept.missed?.reason, reason);
  assert.equal((await said(at, "input_required")).missed.reason, reason);

  // Its host delivers the same firing again: the answer is the one it had, and nothing is sent a second time.
  const again = await at.deliver(hand);
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed")], [202, "true"], JSON.stringify(again.body));
  await at.api("POST", `/runs/${at.run}/stop?by_host=true`);
  assert.deepEqual(await asKept(at, hand.firing_id, ["a", "b"]), kept);
});

test("a wake the model was given reads as told after the host's stop", { timeout: 120_000 }, async (t) => {
  const go = join(await scratch(t), "go");
  const at = await hosted(t, { faux: fixture("faux-held-note.mjs") });
  await at.wake("w", { reason: `Hold until ${go}.` });
  await at.on(T + MINUTE, 1);
  await atHost(at);
  const [hand] = at.hands();
  assert.equal((await at.deliver(hand)).status, 202);
  await until(() => existsSync(`${go}.asked`), 60_000, "the model was asked");
  await hostStops(at);
  await stateOf(at, "stopped");
  await writeFile(go, "");
  assert.equal((await commandOf(at, hand.firing_id)).refused, null);
  assert.deepEqual((await at.fired("w")).map(({ status }) => status), ["sent"]);
  assert.equal(await missed(at), undefined);
});

test("a person's message is withdrawn by the host's stop, and no wake reads as missed", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { due: T + DAY });
  await at.server().closeRunner();
  assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: "One more thing." })).status < 300);
  await hostStops(at);
  await at.again();
  await stateOf(at, "stopped");
  const message = (await at.store().commands(at.run, 0)).findLast((row) => row.kind === "steer");
  assert.equal(message.refused, WITHDRAWN_BY_STOP);
  assert.deepEqual([await at.fired("w"), (await at.row("w")).disabled, await missed(at)], [[], null, undefined]);
});

test("a wake its host took and has not delivered is asked about again by the same key and words, and stays deliverable all the time: one turn, however long the host's queue", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  // A host that says its turn is open names the time; one that only repeats its 2xx is asked every ten minutes.
  at.host.say = answers(202, { open: true, retry_after_s: 900 });
  await at.on(T + 11 * MINUTE + 1, 2);
  await atHost(at);
  await at.on(T + 25 * MINUTE);
  assert.equal(at.hook.got.length, 2, "not before the time it named");
  at.host.say = TAKEN;
  await at.on(T + 27 * MINUTE, 3);
  await atHost(at);
  await at.again();
  await at.on(T + 36 * MINUTE);
  assert.equal(at.hook.got.length, 3);
  at.host.say = keep(3_600);
  await at.on(T + 38 * MINUTE, 4);
  await waits(at, "w", T + 98 * MINUTE);
  const hands = at.hands();
  assert.deepEqual(new Set(hands.map((h) => JSON.stringify(h))).size, 1, "the same key, the same words");
  assert.equal((await at.fired("w")).length, 1);
  assert.equal((await at.deliver(hands[0])).status, 202, "an hour late, between two asks");
  const again = await at.deliver(hands[0]);
  assert.deepEqual([again.status, again.headers.get?.("idempotent-replayed") ?? again.headers["idempotent-replayed"]], [202, "true"], "one already told answers its first answer");
  assert.equal((await at.messages(2)).length, 2, "one turn");
  await at.on(T + 5 * 60 * MINUTE);
  assert.equal(at.hook.got.length, 4, "nothing more is asked");
  assert.equal((await at.row("w")).failuresInARow, 0);
});

test("a host that only ever repeats that it took a wake is asked every ten minutes at most, and no more once the wake's own time is over", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { until: T + 2 * MINUTE });
  await at.on(T + MINUTE, 1);
  await atHost(at);
  await at.on(T + DAY, 2);
  await atHost(at);
  assert.equal((await at.fired("w"))[0].startBy, T + DAY + 2 * MINUTE, "its end, not ten minutes from now");
  await at.on(T + DAY + 2 * MINUTE + 1);
  const [over] = await settled(at, "w", 1);
  assert.equal(over.status, "skipped");
  assert.equal(at.hook.got.length, 2);
  assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due");
  assert.equal((await at.messages(1)).length, 1);
});

test("a wake whose turn its host ended unrun is fired again under a new key, each time, naming the newest three before it, oldest first; the old key is over", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  at.host.say = (res, sent, n) => (n < 5 ? answers(409, { code: "wake_unrun", wake: "unrun", retry_after_s: 60 }) : TAKEN)(res);
  let now = T + MINUTE;
  for (let n = 1; n <= 5; n++, now += MINUTE) {
    await at.on(now, n);
    if (n < 5) await waits(at, "w", now + MINUTE);
    if (n === 2) await at.again();
  }
  await atHost(at);
  const hands = at.hands(), keys = hands.map((h) => h.firing_id);
  assert.equal(new Set(keys).size, 5);
  assert.deepEqual(hands.map((h) => h.earlier_firing_ids), [undefined, keys.slice(0, 1), keys.slice(0, 2), keys.slice(0, 3), keys.slice(1, 4)]);
  assert.ok(hands.every((h) => h.fired_at === hands[0].fired_at && h.input.content === hands[0].input.content), "the same time, the same words");
  assert.equal(refusal(await at.deliver(hands[3])), "not_due", "a late delivery of an ended one writes nothing");
  assert.equal((await at.deliver(hands[4])).status, 202);
  assert.equal((await at.messages(2)).length, 2, "one turn");
  assert.deepEqual((await at.fired("w")).map((f) => f.state.kind).sort(), ["delivered", "skipped", "skipped", "skipped", "skipped"]);
  assert.equal((await at.row("w")).failuresInARow, 0);
});

test("a wake its host took, and says at the next asking that its turn never ran, is fired again under a new key and told once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  at.host.say = answers(409, { code: "wake_unrun", wake: "unrun", retry_after_s: 60 });
  await at.on(T + 11 * MINUTE + 1, 2);
  await waits(at, "w", T + 12 * MINUTE + 1);
  at.host.say = TAKEN;
  await at.on(T + 12 * MINUTE + 1, 3);
  await atHost(at);
  const [first, asked, again] = at.hands();
  assert.deepEqual(asked, first, "asked about by the same key and words");
  assert.notEqual(again.firing_id, first.firing_id);
  assert.deepEqual(again.earlier_firing_ids, [first.firing_id]);
  assert.equal(refusal(await at.deliver(first)), "not_due", "a late delivery of the first writes nothing");
  assert.equal((await at.deliver(again)).status, 202);
  assert.equal((await at.messages(2)).length, 2, "one turn");
  assert.equal((await at.row("w")).failuresInARow, 0);
});

test("a repeating wake its host has no try left for ends that time alone: it stays on, the run says it missed one, and its next time is handed with no earlier firing named and told once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { every_s: 3_600 });
  at.host.say = (res, sent, n) => (n < 3 ? UNRUN : n === 3 ? SPENT : TAKEN)(res);
  for (const n of [1, 2, 3]) {
    await at.on(T + n * MINUTE, n);
    if (n < 3) await until(async () => (await at.fired("w")).length === n + 1, 10_000, "fired again");
  }
  await settled(at, "w", 3);
  const row = await at.row("w");
  assert.deepEqual([row.enabled, row.nextAt, row.failuresInARow, row.disabled], [true, T + MINUTE + HOUR, 0, null]);
  assert.deepEqual(await said(at), { wake: "w", missed: { at: iso(T + MINUTE), reason: GOES_ON } });
  await at.on(T + 30 * MINUTE);
  assert.equal(at.hook.got.length, 3, "that time is over");
  assert.equal(refusal(await at.deliver(at.hands()[2])), "not_due");
  await at.on(T + MINUTE + HOUR, 4);
  await atHost(at);
  const [first, , , next] = at.hands();
  assert.deepEqual([next.earlier_firing_ids, next.fired_at === first.fired_at], [undefined, false]);
  assert.equal((await at.deliver(next)).status, 202);
  assert.equal((await at.messages(2)).filter((text) => text.includes(NOTE)).length, 1);
  assert.deepEqual(await said(at), { wake: "w" });
});

test("a wake for one time alone, its host out of tries, is over and said as missed", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  at.host.say = SPENT;
  await at.on(T + MINUTE, 1);
  await settled(at, "w", 1);
  const row = await at.row("w");
  assert.deepEqual([row.enabled, row.nextAt, row.disabled], [false, null, null]);
  assert.deepEqual(await said(at), { missed: { at: iso(T + MINUTE), reason: NOT_REACHED } });
  await at.on(T + 2 * HOUR);
  assert.equal(at.hook.got.length, 1);
});

test("an unrun or a maybe_missed that crosses the delivery changes nothing: no new key, and the wake reads delivered", { timeout: 120_000 }, async (t) => {
  for (const said of [UNRUN, answers(202, { maybe_missed: true })]) {
    const at = await hosted(t);
    await at.wake("w");
    await at.on(T + MINUTE, 1);
    await atHost(at);
    // The delivery lands while the host's answer to the second ask is under way.
    at.host.say = async (res) => {
      assert.equal((await at.deliver(at.hands()[0])).status, 202);
      said(res);
    };
    await at.on(T + 11 * MINUTE + 1, 2);
    assert.equal((await at.messages(2)).length, 2);
    await at.on(T + 40 * MINUTE);
    assert.deepEqual((await at.fired("w")).map((f) => f.state.kind), ["delivered"]);
    assert.equal(at.hook.got.length, 2);
  }
});

test("a host that can't say whether the run heard a wake ends it: missed perhaps, never told twice", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  at.host.say = answers(202, { maybe_missed: true });
  await at.on(T + MINUTE, 1);
  const [one] = await settled(at, "w", 1);
  assert.deepEqual([one.status, one.reason], ["skipped", "Nobody can say whether the run heard this: the wake may have been missed."]);
  await at.on(T + 12 * MINUTE);
  assert.equal(at.hook.got.length, 1);
});

test("a host that knows none of this has a wake's refusals read as before: a busy one is a failed try and in the end one failure, another skips it with its code", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("busy");
  at.host.say = answers(503, { code: "busy" });
  let now = T + MINUTE, n = 0;
  for (const wait of [5_000, 15_000, 60_000, 300_000]) {
    await at.on(now, ++n);
    assert.equal((await waits(at, "busy", now + wait)).attempts, n);
    now += wait;
  }
  await at.on(now, 5);
  const [failed] = await settled(at, "busy", 1);
  assert.deepEqual([failed.status, failed.error.code, (await at.row("busy")).failuresInARow], ["failed", "hook_failed", 1]);
  at.host.say = answers(409, { code: "not_now" });
  await at.wake("no", { due: now + MINUTE });
  await at.on(now + 2 * MINUTE, 6);
  const [skipped] = await settled(at, "no", 1);
  assert.deepEqual([skipped.status, skipped.reason, (await at.row("no")).disabled], ["skipped", "not_now", null]);
});

test("a receiver's keep, rest or end counts for a run's own wake alone: another trigger's firing is tried, failed or skipped as before", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const trigger = async (due) => {
    const answer = await at.api("POST", "/triggers", { name: "later", source: { kind: "schedule", at: iso(due) }, target: { kind: "message_run", run_id: at.run, input: { content: "Look again." } } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body.id;
  };
  const kept = await trigger(T + MINUTE);
  at.host.say = keep(900);
  await at.on(T + MINUTE, 1);
  const waiting = await waits(at, kept, T + MINUTE + 5_000);
  assert.equal(waiting.attempts, 1, "a failed try, at the engine's own pace");
  assert.ok(!("made_by_run" in at.hands()[0]), "nor does it say it is the run's own");
  at.host.say = answers(409, { code: "not_now", wake: "rest" });
  await at.on(T + MINUTE + 5_000, 2);
  const [skipped] = await settled(at, kept, 1);
  assert.deepEqual([skipped.status, skipped.reason, (await at.row(kept)).disabled], ["skipped", "not_now", null]);
  const body = { name: "mine", source: { kind: "schedule", at: iso(T + DAY) }, target: { kind: "message_run", run_id: at.run, input: { content: "x" }, wake: { by: "run", reason: "x", until: iso(T + DAY) } } };
  assert.equal((await at.api("POST", "/triggers", body)).status, 422, "no body says it is a run's own");
});

/** A repeating trigger of a person's to the asleep run, its first two firings delivered by the host: what each delivery
 *  was answered, and how the firings and the run ended. */
async function byTrigger(at) {
  const made = await at.api("POST", "/triggers", { name: "later", source: { kind: "schedule", every_s: 300, start_at: iso(T + MINUTE) }, target: { kind: "message_run", run_id: at.run, input: { content: "Look again." } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const answered = [];
  for (const n of [1, 2]) {
    await at.on(T + MINUTE + (n - 1) * 5 * MINUTE, n);
    await atHost(at, made.body.id);
    const { status, body } = await at.deliver(at.hands()[n - 1]);
    answered.push([status, body.error?.code, body.error?.message]);
    await settled(at, made.body.id, n);
  }
  assert.equal((await at.api("PATCH", `/triggers/${made.body.id}`, { enabled: false })).status, 200);
  return { answered, firings: (await at.fired(made.body.id)).map((f) => [f.status, f.error?.code]), run: (await at.api("GET", `/runs/${at.run}`)).body.status };
}
test("behind a launch hook only a run's own wake opens a completed run: another trigger's messages to it are refused as with wakes off, each time", { timeout: 120_000 }, async (t) => {
  const on = await hosted(t);
  const refused = await byTrigger(on);
  assert.deepEqual(refused.answered.map(([status, code]) => [status, code]), [[409, "not_continuable"], [409, "not_continuable"]], JSON.stringify(refused));
  assert.deepEqual([refused.firings, refused.run], [[["failed", "not_continuable"], ["failed", "not_continuable"]], "completed"]);
  await on.wake("w", { due: T + 20 * MINUTE });
  await on.on(T + 20 * MINUTE, 3);
  await atHost(on);
  const woken = await on.deliver(on.hands()[2]);
  assert.ok(woken.status < 300, JSON.stringify(woken.body));
  assert.equal((await on.messages(2)).length, 2, "the message it began with and its wake's, no other trigger's");
  const off = await byTrigger(await hosted(t, { wakes: false }));
  assert.deepEqual(refused, off, "word for word as with wakes off");
});

test("a wake that comes due while its host brings an earlier one to the run waits for it, and is a turn of its own after", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second.", due: T + 2 * MINUTE });
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("a"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  await at.on(T + 2 * MINUTE);
  await waits(at, "b", T + 2 * MINUTE + 30_000);
  assert.equal(at.hook.got.length, 1, "not handed beside it");
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  await at.on(T + 4 * MINUTE, 2);
  const [first, second] = at.hands();
  assert.deepEqual([first.trigger_id, second.trigger_id, second.earlier_firing_ids], ["a", "b", undefined]);
  assert.ok(!second.input.content.includes("First."), second.input.content);
});

test("a person's message between a wake's firing and its delivery: the person's turn runs, the wake is no word in it and no failure, and once that turn is over it is told once, under a new key", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { faux: fixture("faux-held-turn.mjs") });
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  const go = join(await scratch(t), "go");
  assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: `One more thing. Hold until ${go}.` })).status < 300);
  await until(async () => (await at.api("GET", `/runs/${at.run}`)).body.status === "working", 10_000, "at work");
  const refused = await at.deliver(at.hands()[0]);
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details?.reason], [409, "not_continuable", "run_working"], JSON.stringify(refused.body));
  assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due", "the old key is over at once");
  await until(async () => (await at.fired("w")).some((f) => f.waitsOn === `turn:${at.run}`), 10_000, "the new firing waits for the turn");
  await at.on(T + 2 * MINUTE);
  assert.equal(at.hands().length, 1, "nothing is asked while the run works");
  assert.deepEqual([(await at.row("w")).disabled, (await at.row("w")).failuresInARow], [null, 0]);
  await writeFile(go, "");
  assert.ok(!(await at.messages(2)).some((text) => text.includes(NOTE)));
  await at.on(T + 3 * MINUTE, 2);
  assert.deepEqual(at.hands()[1].earlier_firing_ids, [at.hands()[0].firing_id]);
  await atHost(at);
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  assert.equal((await at.messages(3)).filter((text) => text.includes(NOTE)).length, 1);
  assert.deepEqual((await at.fired("w")).map((f) => f.state.kind).sort(), ["delivered", "skipped"]);
});

test("a turn that ends right as a wake is refused for it puts no wake to rest: what the write found decides, and the wake is told once after", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  const [one] = at.hands();
  // The write found the run at work; by the time anybody reads the run again, it is over.
  const other = new Triggers({ store: at.store(), clock: fakeClock(iso(T + 2 * MINUTE)), wakes: true, launchHook: { url: at.hook.url, secret: mintSecret() }, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => other.close());
  await assert.rejects(other.handedMessage({ trigger_id: one.trigger_id, firing_id: one.firing_id }, at.run, async () => ({ skipped: "The run is at work.", working: true })), (error) => {
    assert.deepEqual([error.code, error.extra.details], ["not_continuable", { reason: "run_working" }]);
    return true;
  });
  assert.deepEqual([(await at.row("w")).disabled, (await at.row("w")).failuresInARow], [null, 0]);
  await other.close();
  await at.on(T + 3 * MINUTE, 2);
  await atHost(at);
  assert.equal(refusal(await at.deliver(one)), "not_due");
  assert.equal((await at.deliver(at.hands()[1])).status, 202);
  assert.equal((await at.messages(2)).filter((text) => text.includes(NOTE)).length, 1);
});

test("a server killed after a host's keep asks again when the time has come, not before, under the same firing", { timeout: 240_000 }, async (t) => {
  let say = keep(20);
  const hook = await hookServer(t, (res, sent, n) => (sent.at = Date.now(), say(res, sent, n)));
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_LAUNCH_HOOK_URL: hook.url, AGENTRUN_LAUNCH_HOOK_SECRET: mintSecret() });
  await serverStoreOnTarget();
  const data = join(await scratch(t), "agents");
  const start = () => processOn(t, data, [CLI, "--data", data, "--port", "0", "--faux", fixture("faux-wake.mjs")]);
  const first = await start();
  const words = `Calls ${JSON.stringify([["wake", { action: "set", reason: NOTE, in_s: 60 }]])}`;
  assert.equal((await first.api("POST", "/agents", agent("sleeper", { instructions: words, tools: ["wake"] }))).status, 201);
  const run = (await first.api("POST", "/agents/sleeper/runs", { input: { content: words }, max_cost_usd: 1 })).body.run_id;
  await follow(first.api, run, ["completed"], { deadlineMs: 60_000 });
  await until(() => hook.got.length === 1, 100_000, "asked once");
  await pause(500);
  await killed(first.child);
  say = TAKEN;
  const second = await start();
  await until(() => hook.got.length === 2, 60_000, "asked again");
  const [one, two] = hook.got.map((got) => got.sent);
  assert.equal(two.firing_id, one.firing_id);
  assert.ok(two.at - one.at >= 19_500, `${two.at - one.at} ms after the first`);
  const delivered = await second.api("POST", `/runs/${run}/messages`, { content: two.input.content, trigger_firing: { trigger_id: two.trigger_id, firing_id: two.firing_id } });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  const { rows } = await follow(second.api, run, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= 2 });
  assert.equal(rows.filter(isMessageRow).length, 2);
});

/** `wake_missed` and `wake` as the run's own read and both lists say them: all three alike. */
const said = async (at, status = "completed") => {
  const run = (await at.api("GET", `/runs/${at.run}`)).body;
  assert.equal(run.status, status);
  for (const path of ["/runs", "/agents/chat/runs"]) {
    const row = (await at.api("GET", path)).body.runs.find((one) => one.run_id === at.run);
    assert.deepEqual([row.wake, row.wake_missed], [run.wake, run.wake_missed], path);
  }
  return { ...("wake" in run ? { wake: run.wake.trigger_id } : {}), ...("wake_missed" in run ? { missed: run.wake_missed } : {}) };
};
for (const [what, answer, reason, more = {}] of [
  ["puts to rest", answers(409, { code: "not_ready", wake: "rest" }), "not_ready"],
  ["ends", answers(409, { code: "run_gone", wake: "end" }), "run_gone"],
  ["can't tell the fate of", answers(200, { maybe_missed: true }), "Nobody can say whether the run heard this: the wake may have been missed."],
  ["refuses under a code of its own, the wake going on", answers(409, { code: "not_today" }), "not_today", { every_s: 86_400 }],
]) {
  test(`a wake its host ${what} is said as missed on the run and in its lists, until a person's message goes on with the run`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", more);
    assert.deepEqual(await said(at), { wake: "w" }, "still to come");
    at.host.say = answer;
    await at.on(T + MINUTE, 1);
    await settled(at, "w", 1);
    const still = more.every_s ? { wake: "w" } : {};
    assert.deepEqual(await said(at), { ...still, missed: { at: iso(T + MINUTE), reason } });
    assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: "Go on." })).status < 300);
    await at.messages(2);
    assert.deepEqual(await said(at), still, "gone on");
  });
}

for (const [what, end] of [
  ["removes", (at) => at.api("DELETE", "/triggers/w")],
  ["turns off", (at) => at.api("PATCH", "/triggers/w", { enabled: false })],
  ["ends with a stop", (at) => at.api("POST", `/runs/${at.run}/stop`)],
  ["ends with a cancel", (at) => at.api("POST", `/runs/${at.run}/cancel`)],
]) {
  test(`a wake that is due and that a person ${what} is never said as missed`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 86_400 });
    at.host.say = keep(900);
    await at.on(T + MINUTE, 1);
    await waits(at, "w", T + MINUTE + 900_000);
    assert.deepEqual(await said(at), { wake: "w" }, "due, and asked again");
    assert.ok((await end(at)).status < 300);
    assert.equal((await settled(at, "w", 1))[0].status, "skipped");
    assert.deepEqual(await said(at), {});
  });
}

/** The server started again with AGENTRUN_RUN_WAKES on or off. */
const switched = async (at, on) => {
  if (on) process.env.AGENTRUN_RUN_WAKES = "1";
  else delete process.env.AGENTRUN_RUN_WAKES;
  await at.again();
};
test("a wake its host brings while AGENTRUN_RUN_WAKES is off writes nothing and stays as it was; the same firing goes in once the switch is on, once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  const [hand] = at.hands();
  await switched(at, false);
  const was = [await at.fired("w"), (await at.row("w")).disabled];
  for (let n = 0; n < 2; n++) {
    const { status, body } = await at.deliver(hand);
    assert.deepEqual([status, body.error?.code, body.error?.details?.reason], [409, "not_continuable", "wakes_off"], JSON.stringify(body));
  }
  assert.deepEqual([await at.fired("w"), (await at.row("w")).disabled], was);
  assert.equal((await at.messages(1)).length, 1);
  await switched(at, true);
  assert.equal((await at.deliver(hand)).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  // Taken, its answer lost, and the switch off again: still the answer it had.
  await switched(at, false);
  const again = await at.deliver(hand);
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed")], [202, "true"], JSON.stringify(again.body));
  assert.equal((await at.messages(2)).length, 2);
});

test("a wake that an earlier version's server set and its host had taken by then opens nothing when the host brings it, and comes to rest once", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  const [hand] = at.hands();
  const { target } = await at.row("w");
  await at.store().triggers.update("w", { target: { ...target, wake: { ...target.wake, goal: true } } });
  for (let n = 0; n < 2; n++) {
    const brought = await at.deliver(hand);
    assert.deepEqual([brought.status, refusal(brought)], [422, "not_due"], JSON.stringify(brought.body));
  }
  await at.on(T + 12 * MINUTE);
  // Its firing is settled after the wake is put to rest.
  assert.deepEqual((await settled(at, "w", 1)).map(({ status, reason }) => [status, reason]), [["skipped", WAKE_NOT_ITS_OWN]]);
  assert.notEqual((await at.row("w")).disabled, null, "the wake at rest");
  assert.deepEqual([(await at.messages(1)).length, at.hook.got.length], [1, 1], "no turn, and its host is asked no more");
});

test("a wake its person's stop ended is over with AGENTRUN_RUN_WAKES off too", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  assert.ok((await at.api("POST", `/runs/${at.run}/stop`)).status < 300);
  await switched(at, false);
  const over = await at.deliver(at.hands()[0]);
  assert.deepEqual([over.status, refusal(over)], [422, "not_due"], JSON.stringify(over.body));
});

test("with AGENTRUN_RUN_WAKES off a person's own trigger still reaches a run at work", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { wakes: false, faux: fixture("faux-held-turn.mjs") });
  const made = await at.api("POST", "/triggers", { name: "later", source: { kind: "schedule", at: iso(T + MINUTE) }, target: { kind: "message_run", run_id: at.run, input: { content: "Look again." } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const go = join(await scratch(t), "go");
  assert.ok((await at.api("POST", `/runs/${at.run}/messages`, { content: `One more thing. Hold until ${go}.` })).status < 300);
  await until(async () => (await at.api("GET", `/runs/${at.run}`)).body.status === "working", 10_000, "at work");
  await at.on(T + MINUTE, 1);
  await atHost(at, made.body.id);
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  await writeFile(go, "");
  assert.equal((await at.messages(3)).filter((text) => text.includes("Look again.")).length, 1);
});

test("a run still sleeps for a wake its host took, until the host brings it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await atHost(at);
  assert.deepEqual(await said(at), { wake: "w" }, "at the host");
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  await at.messages(2);
  assert.deepEqual(await said(at), {}, "told");
});

test("two wakes told in one message are both told: neither is said as missed", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second." });
  await at.on(T + MINUTE, 1);
  await until(async () => [...(await at.fired("a")), ...(await at.fired("b"))].some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "taken");
  assert.equal((await at.deliver(at.hands()[0])).status, 202);
  await at.messages(2);
  assert.deepEqual(await said(at), {});
});

/** `value` with each id, runner and wall-clock time named by its kind and order, the same one alike everywhere, and measured times left out. */
function alike(value, dir) {
  const names = new Map();
  const named = (kind) => (one) => names.get(one) ?? (names.set(one, `<${kind} ${[...names.values()].filter((name) => name.startsWith(`<${kind} `)).length + 1}>`), names.get(one));
  return JSON.parse(JSON.stringify(value, (key, one) => (/_ms$/.test(key) ? undefined : one)).replaceAll(dir, "<dir>")
    .replace(/[\w.-]+:\d+:[0-9a-f]{8}\b/g, named("runner"))
    .replace(/\b127\.0\.0\.1:\d+\b/g, "<server>").replace(/("completed_turn":"\d+)\.\d+"/g, '$1"')
    .replace(/\b(trg|fir|msg|cmd)_[0-9a-f]+\b/g, (one, kind) => named(kind)(one))
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, named("id"))
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, (one) => (one.startsWith('"2026-12-0') ? one : '"<now>"')));
}
/** All that a daily schedule's two firings come to on a server with a launch hook, its agent given `tools`: what the host is
 *  sent, what the model is asked and offered, and the runs as read and listed; ids, times and folders by their kind. */
async function daily(t, { wakes, tools }) {
  const dir = await scratch(t);
  withEnv(t, { ...(wakes ? { AGENTRUN_RUN_WAKES: "1" } : {}), [REQUESTS_ENV]: join(dir, "requests") }, ["AGENTRUN_RUN_WAKES", REQUESTS_ENV]);
  await serverStoreOnTarget();
  const clock = fakeClock(START), runs = [];
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 1, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    runs.push(run.body.run_id);
    answers(run.status < 300 ? 202 : 500, {})(res);
  });
  const server = await serve(t, { triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() }, faux: fixture("faux-offered.mjs"), childRuns: {} });
  ({ api } = server);
  await made(api, "daily", tools ? { tools } : {});
  const trigger = await api("POST", "/triggers", { name: "daily", source: { kind: "schedule", every_s: 86_400, start_at: iso(T + MINUTE) }, target: { kind: "start_run", agent_id: "daily", input: { content: "Say what is new." }, max_cost_usd: 1 } });
  assert.equal(trigger.status, 201, JSON.stringify(trigger.body));
  const ended = [];
  for (const n of [1, 2]) {
    const at = T + MINUTE + (n - 1) * DAY;
    await armed(clock, at);
    await until(() => (clock.to(iso(at)), runs.length === n), 10_000, `start ${n}`);
    const { rows } = await follow(api, runs[n - 1], ["completed"], { deadlineMs: 60_000 });
    // The rows in their order: how far a row's number is from the one before it hangs on how the run's writes fell together.
    ended.push({ run: (await api("GET", `/runs/${runs[n - 1]}`)).body, rows: rows.map(({ seq, ...row }) => row) });
  }
  const all = { host: hook.got.map((one) => one.sent), model: notedRequests(join(dir, "requests")), ended, listed: (await api("GET", "/runs")).body, trigger: (await api("GET", "/triggers")).body };
  await server.close();
  return alike(all, dir);
}
test("with wakes on, an agent that was not given the wake tool and its schedule are as with wakes off: the same requests to the host and to the model, the same tools, the same runs", { timeout: 180_000 }, async (t) => {
  const off = await daily(t, { wakes: false });
  const on = await daily(t, { wakes: true });
  assert.deepEqual([off.host.length, off.model.length, off.ended.length], [2, 2, 2]);
  assert.deepEqual(on, off);
  assert.ok(!on.model[0].tools.some((tool) => tool.name === "wake"));
  const unset = await daily(t, { wakes: false, tools: ["wake"] });
  assert.ok(!unset.model[0].tools.some((tool) => tool.name === "wake"), "a server that was not switched on offers it to nobody");
  const given = await daily(t, { wakes: true, tools: ["wake"] });
  assert.ok(given.model[0].tools.some((tool) => tool.name === "wake"), "an agent that was given it is offered it");
});

const UNTOLD_OWN = "This run was due to wake up, but it could not be started. Send it a message to go on.";
const DOWN = answers(500, {});
const missed = async (at) => (await at.api("GET", `/runs/${at.run}`)).body.wake_missed;
const autoPause = (at, id) => at.store().triggers.update(id, { enabled: false, nextAt: null, failuresInARow: 5, disabled: { at: iso(T), reason: "auto_paused" } });

test("a run's own wake that repeats stays on after five times its host took no try of, says so once, and comes the next time", { timeout: 200_000 }, async (t) => {
  const said = [];
  const at = await hosted(t, { log: (line) => said.push(line) });
  await at.wake("w", { every_s: 3_600 });
  at.host.say = DOWN;
  let n = 0;
  for (let time = 0; time < 5; time++) {
    let now = T + MINUTE + time * HOUR;
    for (const wait of [5_000, 15_000, 60_000, 300_000]) {
      await at.on(now, ++n);
      await waits(at, "w", now + wait);
      now += wait;
    }
    await at.on(now, ++n);
    await settled(at, "w", time + 1);
  }
  const row = await at.row("w");
  assert.deepEqual([row.enabled, row.disabled, row.failuresInARow], [true, null, 5]);
  assert.equal((await at.fired("w")).at(-1).error.code, "hook_failed");
  assert.equal((await missed(at))?.reason, UNTOLD_OWN);
  const failing = () => said.filter((line) => line.includes("trigger_wake_failing"));
  // Said just after the firing is written as failed.
  await until(() => failing().length > 0, 10_000, "the fifth failure is said");
  const lines = failing();
  assert.ok(lines.length === 1 && lines[0].includes(`trigger=w run=${at.run} failures=5`), lines.join("\n"));
  at.host.say = TAKEN;
  await at.on(T + MINUTE + 5 * HOUR, ++n);
  await atHost(at);
  assert.equal((await at.deliver(at.hands().at(-1))).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  assert.equal(await missed(at), undefined);
});

test("a person's message turns on a run's own repeating wake that failures turned off, and no wake of one time or one a person turned off", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("again", { every_s: 3_600 });
  await at.wake("once");
  await at.wake("off", { every_s: 3_600 });
  await autoPause(at, "again");
  await autoPause(at, "once");
  const off = { at: iso(T), reason: "turned_off_by_person" };
  await at.store().triggers.update("off", { enabled: false, nextAt: null, disabled: off });
  await at.again();
  assert.equal((await at.api("POST", `/runs/${at.run}/messages`, { content: "Say hello again." })).status, 202);
  const row = await at.row("again");
  assert.deepEqual([row.enabled, row.disabled, row.failuresInARow], [true, null, 0]);
  assert.ok(row.nextAt > at.clock.now(), String(row.nextAt));
  assert.equal((await at.row("once")).disabled.reason, "auto_paused");
  assert.deepEqual((await at.row("off")).disabled, off);
});

test("a run's own repeating wake that failures turned off rests with a person's stop, and the next message does not turn it on", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("again", { every_s: 3_600 });
  await autoPause(at, "again");
  await at.again();
  assert.ok((await at.api("POST", `/runs/${at.run}/stop`)).status < 300);
  const rests = async () => { const { enabled, disabled, failuresInARow } = await at.row("again"); return [enabled, disabled?.reason, failuresInARow]; };
  assert.deepEqual(await rests(), [false, "wake_rests", 0]);
  assert.equal((await at.api("POST", `/runs/${at.run}/messages`, { content: "Say hello again." })).status, 202);
  assert.deepEqual(await rests(), [false, "wake_rests", 0]);
});

test("a schedule, a webhook, a mailbox and a pull request trigger that is no wake is still turned off at the fifth failure in a row", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const { triggers } = at.store();
  const targets = { start_run: { kind: "start_run", agent_id: "chat", input: { content: "x" } }, message_run: { kind: "message_run", run_id: at.run, input: { content: "x" } } };
  const sources = { schedule: { kind: "schedule", every_s: 3_600 }, webhook: { kind: "webhook" }, email: { kind: "email" }, github: { kind: "github", accept: [] } };
  for (const [kind, source] of Object.entries(sources)) {
    for (const [to, target] of Object.entries(targets)) {
      const id = `${kind}-${to}`;
      await triggers.create({ id, agentId: "chat", name: id, enabled: true, source, target, nextAt: null, catchupWindowS: 3_600 });
      for (let n = 0; n < 5; n++) {
        assert.equal((await triggers.get(id)).enabled, true, `${id} after ${n}`);
        await triggers.record(id, [{ key: `${id}-${n}`, by: kind, nominalAt: T, status: "due", shown: false }]);
        await triggers.settle(id, `${id}-${n}`, { status: "failed", error: { code: "internal", message: "No." } }, { failure: true, pauseAt: 5 });
      }
      const row = await triggers.get(id);
      assert.deepEqual([row.enabled, row.disabled?.reason], [false, "auto_paused"], id);
    }
  }
});
