// A run's own wake on a server whose launch hook hands its messages to a host: what the host may say of it ("keep", "rest",
// "end"), how long that holds, and a wake the host took and never brought to the run. Every other trigger's receiver has
// no such word.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKOFF_MS, DUE_KEPT, Triggers } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { RUN_STOPPED, WAKE_REASON_MAX, WAKE_REMOVED, WAKE_TURNED_OFF, wakeInput, WAKES_MAX } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, keyOf, LOOK_MS, made, until } from "./trigger-support.mjs";
import { killed, processOn } from "./webhook-support.mjs";

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

const START = "2026-12-01T12:00:00Z";
const MINUTE = 60_000, DAY = 86_400_000;
const T = Date.parse(START);
const iso = (ms) => new Date(ms).toISOString();
const NOTE = "See whether the build has ended.";
const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const TAKEN = answers(202, {});
const keep = (retry_after_s) => answers(503, { code: "wake_not_yet", wake: "keep", retry_after_s });

/** The name on a hold no server lets go of. */
const STOPPED = "stopped";

/** A server with wakes on and a launch hook, one run asleep on it, and `say`, what the host answers each hand with. */
async function hosted(t, { wakes = true, cap = 1, ...more } = {}) {
  withEnv(t, wakes ? { AGENTRUN_RUN_WAKES: "1" } : {}, ["AGENTRUN_RUN_WAKES"]);
  await serverStoreOnTarget();
  const host = { say: TAKEN };
  const hook = await hookServer(t, (res, sent, n) => host.say(res, sent, n));
  const data = join(await scratch(t), "agents");
  const clock = fakeClock(START);
  const options = { data, triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() }, ...more };
  let server = await serve(t, options);
  const set = [];
  /** Each wake's last hand over and let go of in the store: the engine passes over a firing still held, and a server
   *  stopped before that leaves the hold behind until its time runs out. */
  const free = async () => {
    for (const id of set) {
      const mine = { key: "none", holder: "test", kind: "drive" };
      await until(async () => {
        const others = await server.store.triggers.hold(id, mine, { now: clock.now(), until: clock.now() });
        await server.store.triggers.letGo(id, mine);
        return others.every((hold) => hold.holder === STOPPED);
      }, 10_000, `${id} is let go of`);
    }
  };
  await made(server.api, "chat");
  const began = await server.api("POST", "/agents/chat/runs", { input: { content: "Say hello." }, ...(cap === null ? {} : { max_cost_usd: cap }) });
  assert.ok(began.status < 300, JSON.stringify(began.body));
  const run = began.body.run_id;
  await follow(server.api, run, ["completed"]);
  const at = {
    host, hook, clock, run,
    api: (...args) => server.api(...args),
    hands: () => hook.got.map((one) => one.sent),
    /** A wake the run set, due at `due`; with `every_s`, again and again. */
    wake: async (id, { due = T + MINUTE, until: last = T + 30 * DAY, reason = NOTE, every_s } = {}) => {
      const source = every_s ? { kind: "schedule", every_s, start_at: iso(due) } : { kind: "schedule", at: iso(due) };
      await server.store.triggers.create({ id, agentId: "chat", name: `wake ${id}`, enabled: true, source, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason, ...(last === null ? {} : { until: iso(last) }) } } });
      set.push(id);
    },
    row: (id) => server.store.triggers.get(id),
    store: () => server.store,
    /** The trigger's firings, oldest first. */
    fired: async (id) => (await server.store.triggers.firings(id)).sort((a, b) => a.nominalAt - b.nominalAt || a.at - b.at),
    /** The clock moved to `ms` once the last hand is over and the timer is armed, and what falls due by then driven: until
     *  the host has had `n` hands, or, with none named, for 300 ms. The timer is armed anew after each write, so one armed
     *  since is fired too. A look that passes over a firing the engine still has in hand comes again BACKOFF_MS[0] on: here
     *  without that wait. */
    on: async (ms, n) => {
      await free();
      // A restart at ms already looked then. Its next timer can be the next periodic look.
      await armed(clock, ms === clock.now() ? ms + LOOK_MS : ms);
      const end = Date.now() + 300;
      const look = () => {
        clock.to(iso(ms));
        const held = clock.timer;
        if (!held || held.at > ms + BACKOFF_MS[0]) return;
        clock.timer = null;
        held.fire();
      };
      await until(() => (look(), n === undefined ? Date.now() >= end : hook.got.length >= n), 10_000, `hand ${n}, at ${iso(ms)}`);
    },
    deliver: (sent) => server.api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } }),
    messages: async (n) => (await follow(server.api, run, ["completed"], { done: (all) => all.filter(isMessageRow).length >= n })).rows.filter(isMessageRow).map((row) => row.text ?? row.summary),
    /** The server stopped, no wake in its hand, and one started on its store, the clock moved to `ms` meanwhile when it is
     *  named, and `left` done as the last thing before the stop. */
    again: async (ms, left) => {
      await free();
      await left?.();
      await server.close();
      if (ms !== undefined) clock.to(iso(ms));
      server = await serve(t, options);
    },
  };
  return at;
}
/** `id`'s one due firing, once it waits for `retryAt`. */
const waits = async (at, id, retryAt) => {
  const due = async () => (await at.fired(id)).filter((f) => f.status === "due");
  await until(async () => (await due())[0]?.retryAt === retryAt, 10_000, `waits until ${iso(retryAt)}`).catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify(await at.fired(id))}`));
  return (await due())[0];
};
const settled = async (at, id, n) => {
  await until(async () => { const all = await at.fired(id); return all.length >= n && all.every((f) => f.status !== "due"); }, 10_000);
  return at.fired(id);
};
const refusal = ({ body }) => body.error?.fields?.[0]?.reason;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const atHost = (at, id = "w") => until(async () => (await at.fired(id)).some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "at the host");
const UNRUN = answers(409, { code: "wake_unrun", wake: "unrun" });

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

const SPENT = answers(409, { code: "wake_tries_spent", wake: "rest", tries_spent: true });
const HOUR = 60 * MINUTE;
const NOT_REACHED = "It was tried as often as a wake is, and did not reach the run.";
const GOES_ON = `${NOT_REACHED} The wake stays on.`;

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

test("a repeating wake and one for a pull request, told in one message its host has no try left for, both stay on, and the next event names no earlier firing", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("hourly", { every_s: 3_600 });
  const event = (n, ms) => at.store().triggers.record("pull", [{ key: `event-${n}`, by: "github", nominalAt: ms, status: "due", payload: `Check ${n} failed.` }]);
  await at.store().triggers.create({ id: "pull", agentId: "chat", name: "wake pull", enabled: true, source: { kind: "github", accept: [{ event: "check_run" }], pull_request: { repository: "acme/app", number: 7 } }, nextAt: null, catchupWindowS: 0,
    target: { kind: "message_run", run_id: at.run, input: { content: "Wake." }, wake: { by: "run", reason: "Mend it.", until: iso(T + 30 * DAY) } } });
  await event(1, T + MINUTE);
  at.host.say = SPENT;
  await at.on(T + MINUTE, 1);
  for (const id of ["hourly", "pull"]) {
    const [over] = await settled(at, id, 1);
    assert.deepEqual([over.status, over.reason], ["skipped", GOES_ON], id);
    const row = await at.row(id);
    assert.deepEqual([row.enabled, row.disabled], [true, null], id);
  }
  const { content } = at.hands()[0].input;
  assert.ok(content.includes(NOTE) && content.includes("Check 1 failed."), content);
  at.host.say = TAKEN;
  await event(2, T + 5 * MINUTE);
  await at.on(T + 5 * MINUTE, 2);
  const next = at.hands()[1];
  assert.deepEqual([next.trigger_id, next.earlier_firing_ids], ["pull", undefined]);
  assert.ok(next.input.content.includes("Check 2 failed.") && !next.input.content.includes("Check 1 failed."), next.input.content);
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

test("a repeating wake is put to rest once nothing has reached its run for seven days and its time before was out of tries too; a time that was delivered between starts that anew", { timeout: 180_000 }, async (t) => {
  const at = await hosted(t);
  const ended = Date.parse((await at.api("GET", `/runs/${at.run}`)).body.ended_at);
  const first = Math.ceil(ended / HOUR) * HOUR + HOUR;
  await at.wake("w", { every_s: 3_600, due: first, until: null });
  /** The host's answer to the wake's time at `ms`; what the wake is then. */
  const hour = async (ms, answer) => {
    const n = at.hook.got.length + 1;
    at.host.say = answer;
    await at.on(ms, n);
    if (answer === TAKEN) {
      await atHost(at);
      assert.equal((await at.deliver(at.hands()[n - 1])).status, 202);
      await at.messages(2);
    }
    await until(async () => (await at.fired("w")).every((f) => f.status !== "due"), 10_000, "settled");
    const row = await at.row("w");
    return row.enabled ? "on" : row.disabled.detail;
  };
  const late = first + 8 * DAY;
  assert.deepEqual([await hour(first, SPENT), await hour(first + HOUR, SPENT)], ["on", "on"], "within the seven days");
  assert.equal(await hour(late, TAKEN), "on");
  // The store's own clock dates the run's end, so the days since still read as eight.
  assert.equal(await hour(late + HOUR, SPENT), "on", "its time before was delivered");
  assert.equal(await hour(late + 2 * HOUR, SPENT), `${NOT_REACHED} Nothing has reached the run for seven days, so the wake is off.`);
  const row = await at.row("w");
  assert.deepEqual([row.nextAt, row.disabled.reason], [null, "wake_rests"]);
});

for (const [what, body] of [["a plain rest", {}], ["a rest whose tries_spent is not true", { tries_spent: "true" }]]) {
  test(`${what} after a time its host was out of tries for turns the wake off`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 3_600 });
    at.host.say = SPENT;
    await at.on(T + MINUTE, 1);
    await settled(at, "w", 1);
    at.host.say = answers(409, { code: "wake_access_gone", wake: "rest", ...body });
    await at.on(T + MINUTE + HOUR, 2);
    await until(async () => (await at.row("w")).disabled !== null, 10_000, "at rest");
    assert.deepEqual([(await at.row("w")).enabled, (await at.row("w")).disabled.detail], [false, "wake_access_gone"]);
  });
}

test("a repeating wake's next time is not handed while its host may still bring the one before; once that is out of tries, it is, naming none", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w", { every_s: 3_600 });
  at.host.say = answers(202, { open: true, retry_after_s: 3_600 });
  await at.on(T + MINUTE, 1);
  await atHost(at);
  await at.on(T + MINUTE + HOUR);
  await until(async () => (await at.fired("w")).length === 2, 10_000, "the next time came due");
  assert.equal(at.hook.got.length, 1, "no second message beside an open one");
  at.host.say = (res, sent, n) => (n === 2 ? SPENT : TAKEN)(res);
  await at.on(T + 2 * MINUTE + HOUR, 2);
  await at.on(T + 4 * MINUTE + HOUR, 3);
  const [one, again, next] = at.hands();
  assert.equal(again.firing_id, one.firing_id, "asked again about the same");
  assert.deepEqual([next.firing_id === one.firing_id, next.earlier_firing_ids], [false, undefined]);
  await atHost(at);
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

test("a wake that ended while its host held it is not fired again, and the host can't deliver it", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("w");
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  assert.equal((await at.api("DELETE", "/triggers/w")).status, 204);
  assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due");
  await at.on(T + 12 * MINUTE);
  const [over, ...none] = await settled(at, "w", 1);
  assert.deepEqual([over.status, none.length, at.hook.got.length], ["skipped", 0, 1]);
  assert.equal((await at.messages(1)).length, 1, "nothing told");
});

/** What `end` does to the wakes on a server whose store takes the write that turns a wake off, and none that drops what is due of it. */
async function brokenOff(t, at, end) {
  const over = (target, own) => new Proxy(target, { get: (of, name) => own[name] ?? (typeof of[name] === "function" ? of[name].bind(of) : of[name]) });
  const gone = over(at.store(), { triggers: over(at.store().triggers, { settle: async () => assert.fail("the store went away") }) });
  const engine = new Triggers({ store: gone, clock: fakeClock(iso(at.clock.now())), wakes: true, launchHook: { url: at.hook.url, secret: mintSecret() }, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => engine.close());
  await assert.rejects(end(engine, at.run), /the store went away/);
}
/** A wake every day whose first time its host has: taken, or kept for later. */
const HELD = {
  "its host took": async (at) => {
    await at.on(T + MINUTE, 1);
    await until(async () => (await at.fired("w"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  },
  "its host keeps for later": async (at) => {
    at.host.say = keep(900);
    await at.on(T + MINUTE, 1);
    await waits(at, "w", T + MINUTE + 900_000);
  },
};
for (const [how, held] of Object.entries(HELD)) {
  for (const [what, end, words] of [
    ["stopped", (engine, run) => engine.restWakes("chat", run, RUN_STOPPED), RUN_STOPPED],
    ["turned off", (engine) => engine.update("w", { enabled: false }), WAKE_TURNED_OFF],
    ["removed", (engine) => engine.remove("w"), WAKE_REMOVED],
  ]) {
    test(`a wake ${how} and that is ${what}, the request broken off once the wake is off, is never told, nor its host asked again`, { timeout: 120_000 }, async (t) => {
      const at = await hosted(t);
      await at.wake("w", { every_s: 86_400 });
      await held(at);
      const [{ state }] = await at.fired("w");
      await brokenOff(t, at, end);
      assert.notEqual((await at.row("w")).disabled, null, "off");
      assert.equal((await at.fired("w"))[0].state.kind, state.kind, "and its time as it was");
      assert.equal(refusal(await at.deliver(at.hands()[0])), "not_due");
      at.host.say = TAKEN;
      await at.on(T + 17 * MINUTE);
      const [first, ...more] = await settled(at, "w", 1);
      assert.deepEqual([first.status, first.reason, more.length, at.hook.got.length], ["skipped", words, 0, 1]);
      // Another wake of the run is told alone.
      await at.wake("x", { due: T + 20 * MINUTE, reason: "Another." });
      await at.api("PATCH", "/triggers/x", { enabled: true });
      await at.on(T + 21 * MINUTE, 2);
      const { content } = at.hands()[1].input;
      assert.ok(content.includes("Another.") && !content.includes(NOTE), content);
      await until(async () => (await at.fired("x"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
      assert.equal((await at.deliver(at.hands()[1])).status, 202);
      assert.equal((await at.messages(2)).length, 2, "one turn");
      assert.deepEqual((await at.fired("w")).map((f) => [f.status, f.reason]), [["skipped", words]], "the first stays dropped");
    });
  }

  test(`a wake ${how} and that a person turned off in a request that broke off, and on again, is still its host's to bring, once`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t);
    await at.wake("w", { every_s: 86_400 });
    await held(at);
    await brokenOff(t, at, (engine) => engine.update("w", { enabled: false }));
    assert.equal((await at.api("PATCH", "/triggers/w", { enabled: true })).status, 200);
    assert.equal((await at.deliver(at.hands()[0])).status, 202);
    assert.equal((await at.messages(2)).length, 2);
    at.host.say = TAKEN;
    await at.on(T + 17 * MINUTE);
    assert.deepEqual([(await at.fired("w")).map((f) => f.state.kind), at.hook.got.length], [["delivered"], 1], "never asked again");
  });
}

test("two wakes that are due are one message to the host and one turn of the run, told again together when it was not delivered", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second." });
  await at.on(T + MINUTE, 1);
  await until(async () => [...(await at.fired("a")), ...(await at.fired("b"))].some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "taken");
  await pause(300);
  assert.equal(at.hook.got.length, 1, "one hand");
  // One that comes due meanwhile is no part of that message, however often the host is asked about it.
  await at.wake("c", { reason: "Third.", due: T + 2 * MINUTE });
  await at.api("PATCH", "/triggers/c", { enabled: true });
  await at.on(T + 3 * MINUTE);
  await waits(at, "c", (await at.fired("c"))[0].retryAt);
  at.host.say = keep(60);
  await at.on(T + 11 * MINUTE + 1, 2);
  await until(async () => (await at.fired("a")).concat(await at.fired("b")).some((f) => f.reason === "wake_not_yet"), 10_000, "kept");
  await pause(300);
  const hands = at.hands();
  assert.equal(hands.length, 2);
  assert.equal(JSON.stringify(hands[1]), JSON.stringify(hands[0]), "the same message");
  assert.match(hands[0].input.content, /First\.[\s\S]*Second\./);
  assert.equal((await at.deliver(hands[1])).status, 202);
  assert.equal((await at.messages(2)).length, 2);
  const all = [...(await at.fired("a")), ...(await at.fired("b"))];
  assert.deepEqual(all.map((f) => f.state.kind).sort(), ["delivered", "skipped"], "both told, in one turn");
  at.host.say = TAKEN;
  await at.on(T + 40 * MINUTE, 3);
  assert.ok(!/First|Second/.test(at.hands()[2].input.content) && at.hands()[2].input.content.includes("Third."), at.hands()[2].input.content);
});

test("two wakes in one message at the host, the first turned off in a request that broke off: that message is refused, and the second is told once, alone", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First.", every_s: 86_400 });
  await at.wake("b", { reason: "Second.", due: T + MINUTE + 1_000 });
  await at.on(T + MINUTE + 1_000, 1);
  await until(async () => (await at.fired("a"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken, the first leading");
  const [both] = at.hands();
  assert.match(both.input.content, /First\.[\s\S]*Second\./);
  await brokenOff(t, at, (engine) => engine.update("a", { enabled: false }));
  assert.equal(refusal(await at.deliver(both)), "not_due");
  await at.on(T + 17 * MINUTE, 2);
  const [, alone] = at.hands();
  assert.ok(alone.input.content.includes("Second.") && !alone.input.content.includes("First."), alone.input.content);
  assert.notEqual(alone.firing_id, both.firing_id, "under its own key");
  await until(async () => (await at.fired("b"))[0].state.kind === "awaiting_host_delivery", 10_000, "taken");
  assert.equal(refusal(await at.deliver(both)), "not_due", "the old one still is");
  assert.equal((await at.deliver(alone)).status, 202);
  assert.equal((await at.messages(2)).length, 2, "one turn");
  await at.on(T + 40 * MINUTE);
  assert.deepEqual([...(await at.fired("a")), ...(await at.fired("b"))].map((f) => [f.state.kind, f.reason]), [["skipped", WAKE_TURNED_OFF], ["delivered", null]]);
  assert.equal(at.hook.got.length, 2, "never asked again");
});

test("what a host says of one message ends that message alone: a wake due since is told next", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First." });
  await at.wake("b", { reason: "Second.", due: T + 2 * MINUTE });
  await at.on(T + MINUTE, 1);
  await atHost(at, "a");
  await at.on(T + 2 * MINUTE);
  await until(async () => (await at.fired("b"))[0]?.retryAt, 10_000, "b waits");
  at.host.say = (res, sent, n) => (n === 2 ? answers(202, { maybe_missed: true }) : TAKEN)(res);
  await at.on(T + 11 * MINUTE + 1, 2);
  await settled(at, "a", 1);
  await at.on(T + 12 * MINUTE + 1, 3);
  assert.deepEqual([at.hands()[2].trigger_id, (await at.fired("a"))[0].status], ["b", "skipped"]);
  assert.equal((await at.deliver(at.hands()[2])).status, 202);
  assert.equal((await at.messages(2)).filter((text) => text.includes("First.")).length, 0);
});

test("two wakes in one message are each dropped at their own end, and the new key names the ended ones of both", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.wake("a", { reason: "First.", until: T + 2 * MINUTE });
  await at.wake("b", { reason: "Second." });
  at.host.say = UNRUN;
  await at.on(T + MINUTE, 1);
  await until(async () => (await at.fired("a")).concat(await at.fired("b")).length === 3, 10_000, "fired again");
  at.host.say = keep(3_600);
  await at.on(T + MINUTE + 10_000, 2);
  await pause(300);
  const [one, two] = at.hands();
  assert.deepEqual(two.earlier_firing_ids, [one.firing_id], "whichever of the two leads");
  at.host.say = TAKEN;
  await at.on(T + DAY + 2 * MINUTE + 1, 3);
  await atHost(at, "b");
  assert.ok((await at.fired("a")).every((f) => f.status === "skipped"), "a's time is over");
  assert.ok(at.hands().at(-1).input.content.includes("Second."));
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
const said = async (at) => {
  const run = (await at.api("GET", `/runs/${at.run}`)).body;
  assert.equal(run.status, "completed");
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
