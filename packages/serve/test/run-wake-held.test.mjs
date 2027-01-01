// A run is held when its last turn broke off by itself and its own wakes may not open it any more: here, after three
// openings with no answer. A wake that comes due then waits for the person's turn, and is told after it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { RUN_STOPPED, WAKE_CANCELLED, WAKE_KEPT_PAST_MS, WAKE_KEPT_TOO_LONG, WAKE_RESTS, wakeTarget, wakeToldWith } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { GOAL, runEntries } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, keyOf, LOOK_MS, until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
/** A time as a wake's message names it. */
const named = (ms) => iso(ms).replace(/\.\d+Z$/, "Z");

/** A server with wakes on, on a clock the test moves, and one run of the scripted claude-agent harness, which sets a wake
 *  and ends every turn as `ends` says. */
async function woken(t, ends) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  const clock = fakeClock(iso(Math.floor(Date.now() / 1000) * 1000));
  /** How often each firing was put to wait, by its key: a firing tried over and over writes each time. */
  const waits = new Map();
  const counted = async (options) => {
    const opened = await openStore(options);
    const { settle } = opened.triggers;
    opened.triggers.settle = (id, key, change, ...more) => {
      if (change.waitsOn) waits.set(key, (waits.get(key) ?? 0) + 1);
      return settle.call(opened.triggers, id, key, change, ...more);
    };
    return opened;
  };
  const options = { data: join(await scratch(t), "agents"), triggerClock: clock, faux: FAUX, harnessTable: fauxTable(FAUX), childRuns: { log: () => {} }, openStore: counted };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  const words = `${GOAL}\nCalls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]])}\nEvery turn so.\n${ends}`;
  const made = await api("POST", "/agents", agent("keeper", { instructions: words, tools: ["wake"], harness: "claude-agent" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const began = await api("POST", "/agents/keeper/runs", { input: { content: words }, max_cost_usd: 1 });
  assert.ok(began.status < 300, JSON.stringify(began.body));
  const run = began.body.run_id;

  const at = {
    run, api, clock, waits,
    store: () => server.store,
    view: async () => (await api("GET", `/runs/${run}`)).body,
    needsPerson: async () => (await api("GET", "/runs?scope=needs_person")).body.runs.some((one) => one.run_id === run),
    ends: async () => (await runEntries(server.store, run)).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => data),
    /** The messages the run was given, each as [who sent it, its text]. */
    messages: async () => (await server.store.commands(run, 0)).filter(({ kind }) => kind === "steer").map(({ body }) => [body.origin?.kind ?? "person", body.text]),
    /** Its turn `n` is over, and the run at rest. */
    over: (n) => until(async () => (await at.ends()).length >= n && (await server.store.runs.get(run)).endedAt !== null, 60_000, `turn ${n} ends`),
    say: async (content) => assert.equal((await api("POST", `/runs/${run}/messages`, { content })).status, 202),
    /** A wake of the run's own, first due at `due`; with `every_s`, again and again; `until` its last time. */
    wake: async (id, { due = clock.now() + 60_000, every_s, until: last } = {}) => {
      const source = every_s ? { kind: "schedule", every_s, start_at: iso(due) } : { kind: "schedule", at: iso(due) };
      await server.store.triggers.create({ id, agentId: "keeper", name: id, enabled: true, source, target: wakeTarget(run, { by: "run", reason: `Note of ${id}.`, ...(last ? { until: iso(last) } : {}) }), nextAt: due, catchupWindowS: 3_600 });
    },
    row: (id) => server.store.triggers.get(id),
    /** The wake's firings, oldest first, as [status, reason]. */
    fired: async (id) => (await server.store.triggers.firings(id)).sort((a, b) => a.nominalAt - b.nominalAt || a.at - b.at).map(({ status, reason }) => [status, reason]),
    /** The clock moved to `ms`, and what is due by then driven. */
    to: async (ms) => {
      await armed(clock, Math.max(ms, clock.now() + LOOK_MS));
      clock.to(iso(ms));
      await sleep(400);
    },
    /** The server's next two looks. */
    look: async () => {
      for (let n = 0; n < 2; n++) await at.to(clock.now() + LOOK_MS + 1_000);
    },
    /** The server's looks until `check` holds: the clock moved to each timer it arms. */
    lookFor: async (check, what) => {
      for (const end = Date.now() + 60_000; Date.now() < end; await sleep(100)) {
        if (await check()) return;
        if (clock.timer) clock.to(iso(Math.max(clock.now(), clock.timer.at)));
      }
      assert.fail(what);
    },
    /** The server stopped and one started on its store, with `more` of its options. */
    again: async (more = {}) => {
      await server.close();
      server = await serve(t, { ...options, ...more });
    },
  };

  await at.over(1);
  return at;
}

/** Such a run whose every turn ends interrupted, opened three times by wakes of its own: held. It has no wake left. */
async function held(t) {
  const at = await woken(t, "End interrupted.");
  const { clock } = at;
  for (let n = 1; n <= 3; n++) {
    await at.wake(`opening-${n}`, { due: clock.now() + 1_000 });
    await at.lookFor(async () => (await at.messages()).length === n, `opening ${n}`);
    await at.over(n + 1);
  }
  assert.deepEqual((await at.ends()).map(({ brokeOff, byItself }) => [brokeOff, byItself]), [[true, true], [true, true], [true, true], [undefined, true]]);
  // The wake its turns set, ten hours off: gone, so each test has its own wakes alone.
  for (const row of await at.store().triggers.list("keeper")) if (row.enabled) await at.store().triggers.remove(row.id);
  return at;
}

/** A one-time wake and an hourly one, both come due on the held run, the hourly one twice. Their times. */
async function dueTwice(at) {
  const first = at.clock.now() + 60_000;
  await at.wake("once", { due: first });
  await at.wake("hourly", { due: first, every_s: 3_600 });
  await at.to(first);
  await at.look();
  await at.to(first + HOUR);
  await at.look();
  return { first, second: first + HOUR };
}

/** Both wait: nothing opened, neither turned off, and no firing tried over and over. */
async function bothWait(at) {
  const behind = ["due", "The run is at work, or waits for a person: it is woken once its turn is over."];
  assert.deepEqual([await at.fired("once"), await at.fired("hourly")], [[behind], [behind, behind]]);
  assert.deepEqual([(await at.row("once")).disabled, (await at.row("hourly")).disabled, (await at.row("hourly")).enabled], [null, null, true]);
  assert.equal((await at.messages()).length, 3, "nothing opened");
  const writes = [...at.waits.values()].reduce((sum, n) => sum + n, 0);
  await at.look();
  await at.look();
  assert.equal([...at.waits.values()].reduce((sum, n) => sum + n, 0), writes, "no firing is tried while it waits");
}

/** The person writes: their turn, then one wake turn that names every time; then the hourly one goes on. */
async function toldAfter(at, { first, second }) {
  await at.say("Go on.");
  await at.over(5);
  await at.lookFor(async () => (await at.messages()).length === 5, "the wakes are told");
  await at.over(6);
  await at.look();
  const [said, told, ...more] = (await at.messages()).slice(3);
  assert.deepEqual([said, told[0], more], [["person", "Go on."], "trigger", []]);
  assert.ok(told[1].includes(`(Wake once, set for ${named(first)}.)`), told[1]);
  assert.ok(told[1].includes(`(Wake hourly, set for ${named(first)}, ${named(second)}.)`), told[1]);
  // The two go in one message, under whichever firing's key sorts first: that one is sent, the other says it went with it.
  const atFirst = (await Promise.all(["once", "hourly"].map((id) => at.store().triggers.firings(id)))).flat().filter((f) => f.nominalAt === first);
  const lead = atFirst.find((f) => f.status === "sent");
  assert.deepEqual(atFirst.filter((f) => f !== lead).map((f) => [f.status, f.reason]), [["skipped", wakeToldWith(lead?.key)]]);
  await at.to(second + HOUR);
  await at.lookFor(async () => (await at.messages()).length === 6, "the hourly wake's next time");
  const next = (await at.messages())[5][1];
  assert.ok(next.includes(`(Wake hourly, set for ${named(second + HOUR)}.)`) && !next.includes("(Wake once"), next);
}

test("a one-time and a repeating wake that come due while the run is held wait: a person's turn comes first, then one wake turn with the times, and the repeating one goes on", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const times = await dueTwice(at);
  await bothWait(at);
  await toldAfter(at, times);
});

test("a wake that waits on a held run waits on over a server's restart, and is told after the person's turn", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const times = await dueTwice(at);
  await at.again();
  await at.look();
  await bothWait(at);
  await toldAfter(at, times);
});

test("a held run says that its wake is held and needs its person while the wake waits, and neither after the person's turn", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  await dueTwice(at);
  const says = async () => {
    const view = await at.view();
    const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === at.run);
    const row = (await at.api("GET", "/triggers")).body.triggers.find((one) => one.id === "hourly");
    return [view.wake_held, listed.wake_held, row.wake_held, view.wake?.trigger_id, await at.needsPerson()];
  };
  assert.deepEqual(await says(), [true, true, true, undefined, true]);
  await at.say("Go on.");
  await at.lookFor(async () => (await at.messages()).length === 5, "the wakes are told");
  await at.over(6);
  assert.deepEqual(await says(), [undefined, undefined, undefined, "hourly", false]);
});

test("a person's stop while a wake waits on a held run ends the wake: nothing comes after their next message", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  await dueTwice(at);
  assert.equal((await at.fired("once"))[0][0], "due", "it waits");
  assert.equal((await at.api("POST", `/runs/${at.run}/stop`)).body.stopped, true);
  for (const id of ["once", "hourly"]) {
    assert.ok((await at.fired(id)).every(([status, reason]) => status === "skipped" && reason === RUN_STOPPED), JSON.stringify(await at.fired(id)));
    assert.deepEqual([(await at.row(id)).disabled.reason, (await at.row(id)).disabled.detail], [WAKE_RESTS, RUN_STOPPED]);
  }
  assert.deepEqual([(await at.view()).wake_held, (await at.view()).wake_missed], [undefined, undefined]);
  await at.say("Go on.");
  await at.over(5);
  await at.look();
  assert.deepEqual((await at.messages()).slice(3).map(([who]) => who), ["person"]);
});

test("a wake that waits on a held run longer than it is kept is dropped with its reason, and the run shows it as missed", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const first = at.clock.now() + 60_000;
  const last = first + HOUR / 2;
  await at.wake("short", { due: first, every_s: 3_600, until: last });
  await at.to(first);
  await at.look();
  await at.to(last + WAKE_KEPT_PAST_MS - 600_000);
  await at.look();
  assert.equal((await at.fired("short"))[0][0], "due", `still kept: ${JSON.stringify([await at.fired("short"), await at.row("short"), iso(at.clock.now())])}`);
  assert.equal((await at.view()).wake_held, true);
  await at.to(last + WAKE_KEPT_PAST_MS + 1_000);
  await at.lookFor(async () => (await at.fired("short"))[0][0] !== "due", "dropped");
  assert.deepEqual(await at.fired("short"), [["skipped", WAKE_KEPT_TOO_LONG]]);
  const view = await at.view();
  assert.deepEqual([view.wake_missed, view.wake_held, await at.needsPerson()], [{ at: iso(first), reason: WAKE_KEPT_TOO_LONG }, undefined, true]);
  assert.equal((await at.messages()).length, 3, "nothing opened");
});

test("with a launch hook, the host is asked about a held run's wake only after the person's turn, once", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const hook = await hookServer(t, (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}"));
  await at.again({ launchHook: { url: hook.url, secret: mintSecret() } });
  await dueTwice(at);
  assert.equal((await at.fired("once"))[0][0], "due");
  assert.equal(hook.got.length, 0, "not asked while held");
  await at.say("Go on.");
  await at.over(5);
  await at.lookFor(async () => hook.got.length === 1, "asked after the person's turn");
  await at.look();
  assert.equal(hook.got.length, 1, "once");
  const [{ sent }] = hook.got;
  assert.ok(sent.input.content.includes("(Wake once") && sent.input.content.includes("(Wake hourly"), sent.input.content);
  assert.equal((await at.api("POST", `/runs/${at.run}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status, 202);
  await at.over(6);
});

test("a held run that its host has paused too keeps its due wake waiting, its host not asked: after the person's turn it is told once, in one turn", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const hook = await hookServer(t, (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}"));
  await at.again({ launchHook: { url: hook.url, secret: mintSecret() } });
  const paused = await at.api("POST", `/runs/${at.run}/stop?by_host=true`);
  assert.equal(paused.body.stopped, true, JSON.stringify(paused.body));
  const kept = (await at.store().commands(at.run, 0)).findLast(({ kind }) => kind === "stop");
  assert.equal(kept?.body.by_host, true, "the run keeps the stop as its host's");

  const due = at.clock.now() + 60_000;
  await at.wake("once", { due });
  await at.to(due);
  await at.look();
  await at.look();
  assert.deepEqual(await at.fired("once"), [["due", "The run is at work, or waits for a person: it is woken once its turn is over."]]);
  assert.deepEqual([hook.got.length, (await at.messages()).length, (await at.row("once")).disabled], [0, 3, null], "the host is not asked, and nothing opens");
  const view = await at.view();
  const row = (await at.api("GET", "/triggers")).body.triggers.find((one) => one.id === "once");
  assert.deepEqual([view.wake_held, view.wake, row.wake_held], [true, undefined, true]);

  await at.say("Go on.");
  await at.over(5);
  await at.lookFor(async () => hook.got.length === 1, "asked after the person's turn");
  const [{ sent }] = hook.got;
  assert.equal((await at.api("POST", `/runs/${at.run}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } })).status, 202);
  await at.over(6);
  await at.look();
  await at.look();
  assert.equal(sent.input.content.split(`(Wake once, set for ${named(due)}.)`).length, 2, sent.input.content);
  assert.deepEqual([hook.got.length, (await at.messages()).slice(3).map(([who]) => who), (await at.ends()).length], [1, ["person", "trigger"], 6], "told once, in one turn");
  assert.equal((await at.fired("once"))[0][0], "sent");
});

test("a wake its host delivers to a run that is held by now waits too, under a new firing", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const hook = await hookServer(t, (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}"));
  await at.again({ launchHook: { url: hook.url, secret: mintSecret() } });
  // As the server leaves a wake its host took before the run was held.
  await at.wake("taken", { due: at.clock.now() + HOUR });
  const key = keyOf("wake", "taken", "once");
  await at.store().triggers.record("taken", [{ key, by: "schedule", nominalAt: at.clock.now(), status: "due" }]);
  assert.ok(await at.store().triggers.settle("taken", key, { status: "sent", runId: at.run, startBy: at.clock.now() + 600_000, keepsPayload: true }));
  const refused = await at.api("POST", `/runs/${at.run}/messages`, { content: "Look again.", trigger_firing: { trigger_id: "taken", firing_id: key } });
  assert.deepEqual([refused.status, refused.body.error?.details?.reason], [409, "run_working"], JSON.stringify(refused.body));
  await at.look();
  assert.deepEqual((await at.fired("taken")).map(([status]) => status).sort(), ["due", "skipped"]);
  assert.equal((await at.row("taken")).disabled, null);
  assert.equal(hook.got.length, 0, "not asked while held");
  await at.say("Go on.");
  await at.over(5);
  await at.lookFor(async () => hook.got.length === 1, "asked after the person's turn");
});

/** `at` under a launch hook, so that its host can stop it. */
async function hosted(t, at) {
  const hook = await hookServer(t, (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}"));
  await at.again({ launchHook: { url: hook.url, secret: mintSecret() } });
  return hook;
}

const stops = async (at, query = "") => {
  const stopped = await at.api("POST", `/runs/${at.run}/stop${query}`);
  assert.equal(stopped.body.stopped, true, JSON.stringify(stopped.body));
};
const hostStops = (at) => stops(at, "?by_host=true");
/** The run's team stops it, its turn over: the stop its lead's runner keeps on it. */
const teamStops = async (at) => assert.equal(await at.store().runs.stopKeyWait(at.run, { by_team: true }, (await at.store().commands(at.run, 0)).findLast(({ kind }) => kind === "steer").id), true);

/** What the run says it waits for, whether a wake of its own is held, and whether it needs its person. */
const waitsFor = async (at) => {
  const view = await at.view();
  return [view.pending, view.wake_held, await at.needsPerson()];
};
const NEEDS_PERSON = [{ kind: "stopped", broke_off: true }, true, true];
const STOPPED = [{ kind: "stopped" }, undefined, false];

test("a held run that its host has stopped says that it broke off and needs its person, until the person writes", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  const hook = await hosted(t, at);
  await dueTwice(at);
  assert.deepEqual(await waitsFor(at), NEEDS_PERSON);
  await hostStops(at);
  assert.deepEqual(await waitsFor(at), NEEDS_PERSON);
  await at.say("Go on.");
  await at.over(5);
  await at.lookFor(async () => hook.got.length === 1, "the host is asked about the wakes");
  assert.equal(await at.needsPerson(), false);
});

test("a held run whose kept listing says only that it was stopped, with no version, is built again after a start and listed for its person", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  await hosted(t, at);
  await hostStops(at);
  assert.equal(await at.needsPerson(), true);
  // The row as a server that stamps no version keeps it: current, its item a plain stop.
  await at.api("GET", "/runs");
  const [{ listing, listMark }] = await at.store().runs.listings([at.run]);
  const { item, cut, factory } = listing;
  assert.ok(await at.store().runs.putListing(at.run, listMark, { item: { ...item, pending: { kind: "stopped" } }, cut, factory, status: item.status, live: false, until: null, flags: 0 }));
  await at.again();
  await until(() => at.needsPerson(), 60_000, "the run is listed for its person");
});

for (const [what, first, then] of [
  ["a person's stop before its host's", stops, hostStops],
  ["a person's stop after its host's", hostStops, stops],
  ["its team's stop before its host's", teamStops, hostStops],
  ["its team's stop after its host's", hostStops, teamStops],
]) {
  test(`a held run with ${what} says nothing of a broken turn and is not listed for its person`, { timeout: 240_000 }, async (t) => {
    const at = await held(t);
    await hosted(t, at);
    await first(at);
    await then(at);
    const [pending, , listed] = await waitsFor(at);
    assert.deepEqual([pending.kind, pending.broke_off, listed], ["stopped", undefined, false], JSON.stringify(pending));
  });
}

test("a person's stop after its host's ends a held run's wake", { timeout: 240_000 }, async (t) => {
  const at = await held(t);
  await hosted(t, at);
  await dueTwice(at);
  await hostStops(at);
  await stops(at);
  assert.deepEqual(await waitsFor(at), STOPPED);
  assert.equal((await at.row("once")).disabled.detail, RUN_STOPPED);
});

// A wake of its own may open this one, so its host's stop reads as any stop does.
test("a broken-off run that its wake may open, stopped by its host, keeps its wake and is not listed for its person", { timeout: 240_000 }, async (t) => {
  const at = await woken(t, "End interrupted.");
  await hosted(t, at);
  const set = (await at.view()).wake?.trigger_id;
  assert.ok(set);
  await hostStops(at);
  const view = await at.view();
  assert.deepEqual([view.pending, view.wake?.trigger_id, view.wake_held, await at.needsPerson()], [{ kind: "stopped" }, set, undefined, false]);
});

/** The wake is off and its firing is settled: the server writes the one after the other. */
const atRest = async (at) => (await at.row("after")).disabled !== null && (await at.fired("after")).some(([status]) => status === "skipped");

// As before: these two pass without the change as well.
for (const [what, end, words] of [
  ["a person stopped", "stop", RUN_STOPPED],
  ["was cancelled", "cancel", WAKE_CANCELLED],
]) {
  test(`a wake that comes due on a run that ${what} is put to rest as before`, { timeout: 240_000 }, async (t) => {
    const at = await held(t);
    assert.ok((await at.api("POST", `/runs/${at.run}/${end}`)).status < 300);
    await at.wake("after");
    await at.lookFor(() => atRest(at), "at rest");
    assert.deepEqual([await at.fired("after"), (await at.row("after")).enabled, (await at.row("after")).disabled.detail], [[["skipped", words]], false, words]);
  });
}

test("a wake that comes due on a run that failed is put to rest as before", { timeout: 240_000 }, async (t) => {
  const at = await woken(t, "Fail with The model is away.");
  assert.equal((await at.store().runs.get(at.run)).state, "failed");
  await at.wake("after");
  await at.lookFor(() => atRest(at), "at rest");
  const words = "The run failed: no wake goes on with it.";
  assert.deepEqual([await at.fired("after"), (await at.row("after")).disabled.detail], [[["skipped", words]], words]);
});
