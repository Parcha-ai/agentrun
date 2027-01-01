import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner, lostInARow, lostTooOftenWords } from "../dist/runner/runner.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { bookCutRequests } from "../dist/runner/book-cut.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { activePauseOf } from "../dist/run-view.js";
import { runViewOverStore } from "../dist/store-view.js";
import { timelineOf } from "../dist/timeline/index.js";
import { runWakesOf, wakesOfRun } from "../dist/run-wake-view.js";
import { wakeToldWith, wakeTarget, WAKE_BEHIND_TURN } from "../dist/run-wakes.js";
import { queue, queuedInPi, stores, STEADY_LEASE, until, observed, recorder } from "./runner-support.mjs";
import { endCostOf, openRequestsOf, runCostOf } from "../dist/runner/metrics.js";
import { stopMarkerOf } from "../dist/webhooks.js";
import { runCommandRoutes } from "../dist/routes/run-commands.js";
import { refuseUnlessAllowed } from "../dist/message-check.js";
import { NEVER_DELIVERED, WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { stop, cancel, message as submit } from "../dist/runs-over-store.js";
import { sampleTime } from "../dist/usage-sampler.js";
import { endingDeletes, intervalWrites } from "../dist/workspace/computer-intervals.js";
import { Triggers } from "../dist/triggers.js";
import { startRowId } from "../dist/team.js";
import { ensureTeamWake, teamWakeId } from "../dist/team-workers.js";
import { closeOpenSessions as closeClaude, claudeAgentSpec } from "./conformance-claude-agent.mjs";
import { closeOpenSessions as closeCodex, codexSpec, scriptedResponses } from "./conformance-codex.mjs";
import { SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";

after(() => Promise.all([closeOpenSessions(), closeCodex(), closeClaude()]));
const run = "run-1";
const timing = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 20 };
const message = (id, origin) => ({ kind: "steer", body: { text: id, message_id: id, ...(origin ? { origin } : {}) } });
const trigger = { kind: "trigger", trigger_id: "own", source: "schedule", owner: false };
const view = async (store) => (await runViewOverStore(store, run, { origin: "https://run.test", serverSecrets: () => [] })).view;
const record = (store) => journalRecords(store.readJournal(run), BACKGROUND_CONTEXT);
const lost = async (store) => (await view(store)).lost_turns;
const ends = async (store) => (await record(store)).entries.filter(e => e.kind === "agentrun.end").map(e => e.data);
const claim = (store) => store.claim(run, "prior", timing);
const lapse = (all) => { all.clock.skewMs += timing.leaseMs + 1; };

async function write(store, by, rows, { first, end, take = [] } = {}) {
  const journal = store.journal(by);
  const writes = first ? [{ type: "conversation", value: { id: 1 } }] : [];
  for (const [kind, data, model] of rows) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data, model } });
  const effect = writes.at(-1).value.id;
  journal.stage({ ...(end ? { run: end, effect } : {}), take: take.map(({ id }) => ({ command: id, effect })) });
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
}

const good = { state: "ended", outcome: "completed" };
async function ready(wake = false, options) {
  const all = await stores(options);
  const { server } = all;
  await queue(server, run);
  const rows = [["agentrun.message", { role: "person", text: "Begin." }]];
  if (wake) rows.push(["agentrun.call.start", { callId: "w", tool: "wake", input: { action: "set", in_s: 60, reason: "Check." } }],
    ["agentrun.call.end", { callId: "w", status: "done", output: "ok" }]);
  await write(server, await claim(server), [...rows, ["agentrun.end", good]], { first: true, end: good });
  return all;
}

async function begin(all, id, { origin, placed = true, steer, rows = [] } = {}) {
  const { server } = all;
  const opener = await server.runs.reopen(run, message(id, origin));
  const by = await claim(server);
  if (!placed) return;
  const requestId = "agentrun:command:" + opener.id;
  const input = origin ? ["agentrun.input", { origin, requestId }, [{ role: "user", content: id }]]
    : ["agentrun.message", { role: "person", text: id, requestId }];
  const take = [opener];
  if (steer) {
    const next = await server.command(run, message(steer));
    rows.push(["agentrun.message", { role: "steer", text: steer, requestId: "agentrun:command:" + next.id }]);
    take.push(next);
  }
  await write(server, by, [input, ["agentrun.turn.start", {}], ...rows], { take });
  return by;
}

// Three real lease losses. A guard that starts any loop instead of writing just the end fails the test.
async function guard(all, change = store => store, losses = 3, options = {}) {
  for (let i = 1; i < losses; i++) {
    lapse(all);
    assert.ok(await claim(all.server));
  }
  lapse(all);
  const events = [];
  const runner = startRunner({ store: change(all.runners[0]), name: "guard", ...timing, ...options, pollMs: 60_000, live: false,
    createLoop() { assert.fail("the lost turn started"); }, onEvent: event => { events.push(event); options.onEvent?.(event); } });
  try {
    await until(async () => events.some(e => e.type === "error" && (e.step === "lost runners" || e.step === "lost runners (fenced)")) ||
      (await all.server.runs.get(run))?.runner !== "guard" && events.some(e => e.type === "lost-too-often"), "the guard finished", 5000, () => events);
  } finally {
    await runner.close();
  }
  return all.server.runs.get(run);
}

test("the first turn still fails the run and records one loss with no message", async () => {
  const all = await stores();
  await queue(all.server, run);
  await claim(all.server);
  const row = await guard(all);
  assert.deepEqual([row.state, row.summary], ["failed", lostTooOftenWords(3)]);
  const read = await view(all.server);
  assert.deepEqual(read.error.details, { reason: "platform", runner_lost: true });
  assert.equal(read.lost_turns[0].turn_message_id, null);
});

test("a later loss rests until a message, which starts its own count", async () => {
  const all = await ready();
  const { server } = all;
  assert.deepEqual(await lost(server), []);
  await begin(all, "second");
  const row = await guard(all);
  assert.deepEqual([row.state, row.outcome], ["stopped", "stopped"]);
  const end = (await ends(server)).at(-1);
  assert.deepEqual([end.byItself, end.brokeOff, end.runnerLost], [true, undefined, true]);
  assert.match(end.summary, /lost its runner 3 times in a row.*message/i);
  assert.deepEqual((await view(server)).pending, { kind: "stopped", broke_off: true });
  assert.equal(await claim(server), null);
  await server.runs.reopen(run, message("next"));
  assert.equal((await claim(server)).attempt, 1);
  lapse(all);
  const again = await claim(server);
  assert.equal(lostInARow(await server.runAttempts.forRun(run), again), 1);
});

test("a later turn stopped by a person on the record before the losses stays stopped", async () => {
  const all = await ready(true);
  await begin(all, "second", { rows: [["agentrun.turn.end", { status: "interrupted", byPerson: true, stop: null }]] });
  const row = await guard(all);
  assert.deepEqual([row.state, row.outcome], ["stopped", "stopped"]);
  assert.deepEqual(await lost(all.server), []);
  const history = await ends(all.server);
  assert.equal(history.length, 2);
  assert.equal(history[1].byPerson, true);
  assert.equal(history[1].byItself, undefined);
  assert.equal((await record(all.server)).entries.filter(e => e.kind === "agentrun.turn.end").length, 1);
  assert.equal(await claim(all.server), null);
});

test("a loss just after the next message was taken belongs to its turn alone", async () => {
  const all = await ready();
  const { server } = all;
  const by = await begin(all, "previous", { rows: [["agentrun.turn.end", { status: "completed", stop: null }]] });
  const next = await server.command(run, message("next"));
  await write(server, by, [
    ["agentrun.message", { role: "person", text: "next", requestId: "agentrun:command:" + next.id }],
    ["agentrun.turn.start", {}],
  ], { take: [next] });
  assert.equal((await guard(all)).state, "stopped");
  assert.deepEqual((await lost(server)).map(e => e.turn_message_id), ["next"]);
  assert.equal((await ends(server)).at(-1).lostInput, "agentrun:command:" + next.id);
  assert.deepEqual((await record(server)).entries.filter(e => e.kind === "agentrun.turn.end").map(e => e.data.status), ["completed", "interrupted"]);
  assert.equal(await claim(server), null);
});

async function lostBudgetWake(own = false) {
  const start = Date.now();
  const all = await ready(false, { time: () => start });
  const { server } = all;
  const pending = { kind: "budget", limit: "turn", cap_usd: 1, spent_usd: 1, held_usd: 0, needs_usd: 1, least_cap_usd: 2, suggested_cap_usd: 2 };
  const by = await begin(all, "limited", { rows: [["agentrun.turn.end", { status: "interrupted", stop: null }]] });
  await write(server, by, [["agentrun.budget", { pending, words: "At the turn limit." }]], { end: { state: "parked", summary: "At the turn limit." } });
  await server.release(by);
  assert.equal((await view(server)).pending.limit, "turn");
  const pause = activePauseOf((await record(server)).entries);
  assert.ok(pause);
  // Its next claim was woken but lost before the new figure answered the pause.
  const next = own ? message("due", trigger) : message("new");
  next.body.max_turn_cost_usd = 2;
  if (own) await wake(server);
  const queued = own ? { id: (await server.triggers.message({ triggerId: "own", key: "due" }, run, next, { max: 1 })).commandId }
    : await server.command(run, next);
  assert.equal((await claim(server)).from, "parked");
  return { all, server, pause, queued };
}

test("a lost budget wake waits before retrying its message", async () => {
  const { all, server, queued } = await lostBudgetWake();
  const row = await guard(all, undefined, 3, { now: all.now, resumeBackoffMs: 100 });
  assert.equal(row.backoffUntil, all.now() + 100);
  assert.equal((await server.commands(run, 0)).find(c => c.id === queued.id).tries, 1);
  assert.equal(await claim(server), null);
  all.clock.skewMs += 100;
  assert.equal((await claim(server)).from, "parked");
  const again = await guard(all, undefined, 3, { now: all.now, resumeBackoffMs: 100 });
  assert.equal(again.backoffUntil, all.now() + 200);
});

test("repeatedly losing a budget wake refuses its message and leaves the pause alone", async () => {
  const { all, server, pause, queued } = await lostBudgetWake();
  const options = { now: all.now, resumeBackoffMs: 100, resumeTries: 2 };
  await guard(all, undefined, 3, options);
  all.clock.skewMs += 100;
  assert.equal((await claim(server)).from, "parked");
  const row = await guard(all, undefined, 3, options);
  const wake = (await server.commands(run, 0)).find(c => c.id === queued.id);
  assert.equal(wake.tries, 2);
  assert.notEqual(wake.takenAt, null);
  assert.match(wake.refused, /after 2 tries.*lost its runner/);
  assert.equal(row.state, "parked");
  assert.equal(activePauseOf((await record(server)).entries), pause);
  assert.deepEqual(await lost(server), []);
  lapse(all);
  assert.equal(await claim(server), null);
});

test("a later turn lost at its turn limit keeps its budget pause", async () => {
  const { all, server, pause, queued } = await lostBudgetWake();
  const row = await guard(all);
  assert.equal(row.state, "parked");
  assert.equal(activePauseOf((await record(server)).entries), pause);
  assert.equal((await view(server)).status, "working");
  assert.deepEqual(await lost(server), []);
  assert.equal((await ends(server)).length, 1);
  assert.deepEqual((await server.commands(run, 0)).filter(c => c.takenAt === null).map(c => c.id), [queued.id]);
});

test("a one-loss limit uses the singular", async () => {
  const all = await ready();
  await begin(all, "later");
  const row = await guard(all, undefined, 1, { maxLostRunners: 1 });
  assert.equal(row.summary, "This turn lost its runner once. Send a message to continue.");
});

for (const placed of [false, true]) for (const steer of [false, true]) {
  if (!placed && steer) continue;
  test(`the next message waits once, opener placed ${placed}, steer taken ${steer}`, async () => {
    const all = await ready();
    await begin(all, "old", { placed, steer: steer && "new" });
    if (!steer) await all.server.command(run, message("new"));
    const row = await guard(all);
    assert.deepEqual([row.state, row.runner], ["running", null]);
    const commands = await all.server.commands(run, 0);
    assert.deepEqual(commands.filter(c => c.takenAt === null).map(c => c.body.message_id), ["new"]);
    assert.equal((await lost(all.server))[0].turn_message_id, "old");
    assert.equal((await claim(all.server)).attempt, 1);
  });
}

for (const kind of ["cancel", "stop"]) test(`a waiting ${kind} wins the loss`, async () => {
  const all = await ready(true);
  await begin(all, "follow");
  await all.server.command(run, { kind, body: {} });
  const row = await guard(all);
  const end = (await ends(all.server)).at(-1);
  assert.deepEqual([row.state, row.outcome, end.brokeOff, end.byItself, end.runnerLost], ["stopped", kind === "stop" ? "stopped" : "cancelled", undefined, undefined, undefined]);
  assert.deepEqual(await lost(all.server), []);
});

async function wake(store) {
  const nextAt = Date.now();
  await store.triggers.create({ id: "own", agentId: "agent-1", name: "own", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Check." }), nextAt, catchupWindowS: 3600 });
  await store.triggers.record("own", [{ key: "due", by: "schedule", nominalAt: nextAt, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
  await store.triggers.settle("own", "due", { waitsOn: "turn:" + run, reason: WAKE_BEHIND_TURN });
}

const missedWake = async server => (await runWakesOf(server, [await view(server)], async () => ({ values: [] }))).get(run)?.wake_missed;

test("a wake refused after its tries reads as missed and leaves the pause in place", async () => {
  const { all, server, pause, queued } = await lostBudgetWake(true);
  const options = { now: all.now, resumeBackoffMs: 100, resumeTries: 2 };
  await guard(all, undefined, 3, options);
  all.clock.skewMs += 100;
  assert.equal((await claim(server)).from, "parked");
  assert.equal((await guard(all, undefined, 3, options)).state, "parked");
  assert.equal(activePauseOf((await record(server)).entries), pause);
  const row = (await server.commands(run, 0)).find(c => c.id === queued.id);
  assert.match(row.refused, /after 2 tries/);
  assert.equal((await missedWake(server))?.reason, row.refused);
  const firing = await server.triggers.firing("own", "due");
  assert.deepEqual([firing.status, firing.reason, firing.attrs.over_at], ["skipped", row.refused, row.takenAt]);
});

test("a resting run with a failed wake needs no command reads", async () => {
  const { server } = await ready(true);
  await wake(server);
  await server.triggers.settle("own", "due", { status: "failed", error: { code: "unavailable", message: "Unavailable." } });
  const reads = [];
  const store = {
    triggers: server.triggers, runs: server.runs,
    commands: (id, after) => {
      reads.push([id, after]);
      return server.commands(id, after);
    },
  };
  const completed = await view(server);
  const resting = { ...completed, status: "input_required", pending: { kind: "budget" } };
  const cut = async () => ({ values: [] });
  assert.equal((await runWakesOf(store, [resting], cut)).get(run)?.wake_missed, undefined);
  assert.deepEqual(reads, []);
  assert.equal((await runWakesOf(store, [completed], cut)).get(run)?.wake_missed.reason, "Unavailable.");
  assert.deepEqual(reads, [[run, 0]]);
});

for (const [stage, missed] of [["not placed", true], ["with its send mark alone", true], ["with its send mark and a request", false], ["placed", false]]) {
  test(`a wake ${stage} reads as ${missed ? "missed" : "sent"}`, async () => {
    const all = await ready(true);
    const { server } = all;
    await wake(server);
    const firing = { triggerId: "own", key: "due", completedOnly: true };
    const sent = await server.runs.reopen(run, message("due", trigger), { firing });
    const by = await claim(server);
    if (stage === "placed") await write(server, by, [["agentrun.input", { origin: trigger, requestId: "agentrun:command:" + sent.id }, [{ role: "user", content: "Check." }]]], { take: [sent] });
    if (stage.startsWith("with its send mark")) {
      const rows = [["agentrun.message.sending", { commandId: sent.id }]];
      if (!missed) rows.push(["agentrun.request_started", { key: "model", request: 1 }]);
      await write(server, by, rows);
    }
    await guard(all);
    assert.deepEqual((await lost(server)).map(one => one.turn_message_id), ["due"]);
    const current = await server.triggers.firing("own", "due");
    assert.deepEqual(await missedWake(server), missed ? { at: new Date(current.nominalAt).toISOString(), reason: NEVER_DELIVERED } : undefined);
    const row = (await server.commands(run, 0)).find(c => c.id === sent.id);
    assert.equal(row.refused, missed ? NEVER_DELIVERED : null);
    assert.equal(current.status, missed ? "skipped" : "sent");
    if (!missed) return;
    assert.equal(current.attrs.over_at, row.takenAt);
    assert.equal(await server.triggers.opensEnd("own", run), true);
    await server.triggers.record("own", [{ key: "next", by: "schedule", nominalAt: all.now(), status: "due", attrs: {} }]);
    await server.runs.reopen(run, message("next", trigger), { firing: { ...firing, key: "next" } });
    assert.equal((await claim(server)).attempt, 1);
    assert.deepEqual((await server.commands(run, 0)).filter(c => c.takenAt === null).map(c => c.body.message_id), ["next"]);
  });
}

test("another wake told with an unplaced wake reads as missed for the same reason", async () => {
  const all = await ready(true);
  const { server } = all;
  await wake(server);
  await server.triggers.record("own", [{ key: "other", by: "schedule", nominalAt: all.now(), status: "due", attrs: {} }]);
  const told = [{ triggerId: "own", key: "other", reason: wakeToldWith("due") }];
  await server.runs.reopen(run, message("due", trigger), { firing: { triggerId: "own", key: "due", told } });
  await claim(server);
  await guard(all);
  const other = await server.triggers.firing("own", "other");
  assert.deepEqual([other.status, other.reason], ["skipped", NEVER_DELIVERED]);
  assert.equal(other.attrs.over_at, (await server.triggers.firing("own", "due")).attrs.over_at);
});

test("a person's unplaced message leaves wake firings alone", async () => {
  const all = await ready(true);
  const { server } = all;
  await wake(server);
  await server.triggers.settle("own", "due", { status: "sent", runId: run });
  const before = await server.triggers.firings("own");
  assert.equal(before[0].status, "sent");
  await begin(all, "due", { placed: false });
  await guard(all);
  assert.deepEqual(await server.triggers.firings("own"), before);
  assert.equal((await server.commands(run, 0)).at(-1).refused, null);
});

async function fireWaitingWake(server) {
  let sent;
  const events = [];
  const engine = new Triggers({ store: server, wakes: true, runOf: async () => undefined, settings: () => undefined, targetIssues: async () => [], say: e => events.push(e),
    message: async (target, input, key, origin) => {
      sent = await server.runs.reopen(run, message("wake", origin), { firing: { triggerId: "own", key, completedOnly: true } });
    },
  });
  try {
    await engine.start();
    await until(async () => sent || (await server.triggers.firing("own", "due")).status !== "due", "the released wake opened the run", 5000, () => events);
    assert.ok(sent, JSON.stringify([events, await server.triggers.firing("own", "due")]));
    assert.equal((await server.commands(run, 0)).filter(row => row.takenAt === null).length, 1);
  } finally { await engine.close(); }
  return sent;
}

test("a wake that starts and finishes in the second of the loss leaves just the old opener on the loss", async () => {
  const at = Date.now();
  const all = await ready(true, { time: () => at - 3 * (timing.leaseMs + 1) });
  const { server } = all;
  await begin(all, "question");
  await wake(server);
  const row = await guard(all, undefined, 3, { now: all.now });
  assert.equal(row.endedAt, at);
  const before = await lost(server);
  assert.deepEqual(before.map(one => [one.turn_message_id, Date.parse(one.at)]), [["question", at]]);
  const sent = await fireWaitingWake(server);
  const by = await claim(server);
  await write(server, by, [
    ["agentrun.input", { origin: trigger, requestId: "agentrun:command:" + sent.id }, [{ role: "user", content: "Check." }]],
    ["agentrun.turn.start", {}], ["agentrun.turn.end", { status: "completed" }], ["agentrun.end", good],
  ], { take: [sent], end: good });
  assert.equal((await server.runs.get(run)).endedAt, at);
  assert.deepEqual(await lost(server), before);
  assert.deepEqual(timelineOf((await record(server)).entries).filter(e => e.phase === "turn_lost").map(e => e.id), [before[0].id]);
  assert.equal(await claim(server), null);
});

test("an unread trigger message keeps its sender and does not reset the two-loss limit", async () => {
  const all = await ready(true);
  const { server } = all;
  const opener = await server.runs.reopen(run, message("person"));
  const by = await claim(server);
  const other = await server.command(run, message("scheduled", trigger));
  await write(server, by, [
    ["agentrun.message", { role: "person", text: "person", requestId: "agentrun:command:" + opener.id }],
    ["agentrun.input", { origin: trigger, requestId: "agentrun:command:" + other.id }, [{ role: "user", content: "scheduled" }]],
  ], { take: [opener, other] });
  assert.equal((await guard(all)).state, "running");
  const waiting = (await server.commands(run, 0)).filter(c => c.takenAt === null);
  assert.deepEqual(waiting.map(c => [c.id, c.body.origin]), [[other.id, trigger]]);
  assert.equal((await claim(server)).attempt, 1);
  // Its opener is still a trigger even if all its runners go before placement.
  assert.equal((await guard(all)).state, "stopped");
  assert.deepEqual((await lost(server)).map(one => one.turn_message_id), ["person", "scheduled"]);
  assert.equal((await ends(server)).at(-1).brokeOff, undefined);
});

test("a waiting wake opens once, the second loss holds wakes until a person speaks", async () => {
  const all = await ready(true);
  const { server } = all;
  await begin(all, "question");
  await wake(server);
  const free = async () => (await server.triggers.waiting(Date.now() + 1000)).find(f => f.key === "due").free;
  assert.equal(await free(), false);
  await guard(all);
  assert.equal(await free(), true);
  assert.equal(await server.triggers.opensEnd("own", run), true);
  const before = await lost(server);
  const shown = async () => wakesOfRun(server, await view(server));
  assert.equal((await shown()).wake.trigger_id, "own");
  const sent = await fireWaitingWake(server);
  const by = await claim(server);
  await write(server, by, [["agentrun.input", { origin: trigger, requestId: "agentrun:command:" + sent.id }, [{ role: "user", content: "Check." }]]], { take: [sent] });
  assert.deepEqual(await lost(server), before);
  await guard(all);
  assert.equal(await server.triggers.opensEnd("own", run), false);
  assert.match((await ends(server)).at(-1).summary, /Two turns in a row lost their runners/);
  const nextAt = Date.now() + 3600000;
  await server.triggers.create({ id: "later", agentId: "agent-1", name: "later", enabled: true,
    source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Next." }), nextAt, catchupWindowS: 3600 });
  assert.equal((await shown())?.wake, undefined);
  const list = await lost(server);
  assert.deepEqual(list.map(e => e.turn_message_id), ["question", "wake"]);
  assert.deepEqual(list[0], before[0]);
  assert.notEqual(list[0].id, list[1].id);
  const phases = timelineOf((await record(server)).entries).filter(e => e.phase === "turn_lost");
  assert.deepEqual(list.map(e => e.id), phases.map(e => e.id));
  for (const e of list) {
    assert.deepEqual(Object.keys(e).sort(), ["at", "id", "turn_message_id"]);
    assert.equal(new Date(e.at).toISOString(), e.at);
  }
  await begin(all, "person");
  await guard(all);
  assert.equal(await server.triggers.opensEnd("own", run), true);
  assert.equal((await shown()).wake.trigger_id, "later");
  await server.triggers.record("later", [{ key: "next", by: "schedule", nominalAt: nextAt, status: "due", attrs: {} }]);
  await server.runs.reopen(run, message("again", trigger), { firing: { triggerId: "later", key: "next", completedOnly: true } });
  assert.equal((await claim(server)).attempt, 1);
});

test("only the last 50 losses are kept on the run read", async () => {
  const all = await ready();
  for (let i = 1; i <= 51; i++) {
    await begin(all, "turn-" + i);
    assert.equal((await guard(all)).state, "stopped");
  }
  const list = await lost(all.server);
  assert.deepEqual(list.map(e => e.turn_message_id), Array.from({ length: 50 }, (_, i) => "turn-" + (i + 2)));
});

function brokenJournal(fail) {
  const wrap = object => new Proxy(object, { get(target, key) {
    if (key === "journal") return by => wrap(target.journal(by));
    if (key === fail) return async () => { throw new Error("store unavailable"); };
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return wrap;
}

const unreadable = brokenJournal("scanEntries");

for (const ending of ["loss", "stop", "cancel"]) test(`a late model answer counts once when a later turn ends by ${ending}`, async () => {
  const all = await ready();
  const { server } = all;
  const first = await begin(all, "second");
  const journal = server.journal(first);
  const conversation = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: conversation } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.session.key", data: { key: "model", conversation } } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: conversation, kind: "runner.request", data: { model: "m", turn: 1, heldUsd: 0.5 } } },
  ], BACKGROUND_CONTEXT);
  lapse(all);
  const next = await claim(server);
  // Exercise both an open request and one the intervening claim already cut.
  if (ending !== "loss") {
    await bookCutRequests(server.journal(next), BACKGROUND_CONTEXT, () => server.flush());
    assert.equal(runCostOf((await record(server)).entries).usd, 0.5);
  }
  await server.modelReports.refusedTurn(first, conversation, { turn: 1, usd: 0.125, bookedUsd: 0.125, rule: "answered" });
  assert.equal((await server.modelReports.forRun(run)).length, 1);
  const race = ending === "loss" ? undefined : beforeEndCommit(async () => {
    const current = await server.runs.get(run);
    if (ending === "stop") assert.equal((await stop(server, current)).stopped, true);
    else assert.equal((await cancel(server, current)).requested, true);
  });
  const row = await guard(all, race, 2);
  assert.equal(row.outcome, ending === "cancel" ? "cancelled" : "stopped");
  assert.equal(row.costUsd, 0.125);
  assert.equal((await ends(server)).at(-1).costUsd, 0.125);
  const { entries } = await record(server);
  assert.deepEqual(entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0.125]);
  assert.equal(entries.filter(e => e.kind === "agentrun.turn.end").length, 1);
  assert.deepEqual((await lost(server)).map(e => e.turn_message_id), ending === "loss" ? ["second"] : []);
  assert.deepEqual(await server.modelReports.forRun(run), []);
});

test("one unreadable claim lapses and the next ends the lost turn with its whole cost", async () => {
  const all = await ready();
  await begin(all, "question", { rows: [
    ["runner.request", { turn: 1, model: "m" }],
    ["runner.turn", { turn: 1, usd: 0.125, bookedUsd: 0.125, rule: "answered" }],
  ] });
  const first = await guard(all, unreadable);
  assert.deepEqual([first.state, first.runner], ["running", "guard"]);
  const next = await guard(all, undefined, 1);
  assert.deepEqual([next.state, next.costUsd], ["stopped", 0.125]);
  assert.equal((await ends(all.server)).at(-1).costUsd, 0.125);
  assert.deepEqual((await lost(all.server)).map(one => one.turn_message_id), ["question"]);
});

test("an unreadable journal past the loss limit ends the run on its row with unknown cost", async () => {
  const all = await ready();
  await begin(all, "question");
  assert.equal((await guard(all, unreadable)).state, "running");
  const row = await guard(all, unreadable, 1);
  assert.deepEqual([row.state, row.summary], ["failed", lostTooOftenWords(4)]);
  assert.deepEqual([row.costUsd, row.costAtMostUsd], [null, null]);
  assert.equal((await view(all.server)).error.details.reason, "platform");
  assert.equal((await ends(all.server)).length, 1);
  assert.equal(await claim(all.server), null);
});

test("an unreadable journal counts the stop and ends stopped on the row", async () => {
  const all = await ready();
  const { server } = all;
  await begin(all, "question");
  await server.command(run, { kind: "stop", body: {} });
  const options = { now: all.now, endRetryBackoffMs: 100, endRetryCapMs: 100, endRetryAtCap: 1 };
  const first = await guard(all, unreadable, 3, options);
  const stopRow = async () => (await server.commands(run, 0)).find(c => c.kind === "stop");
  assert.equal((await stopRow()).tries, 1);
  assert.equal(first.state, "running");
  assert.equal(await claim(server), null);
  lapse(all);
  const runner = startRunner({ store: unreadable(all.runners[0]), name: "retry", ...timing, ...options, live: false,
    createLoop() { assert.fail("a stopped turn started"); } });
  try {
    await until(async () => (await server.runs.get(run)).state === "stopped", "stop on the row");
  } finally { await runner.close(); }
  const row = await server.runs.get(run);
  assert.deepEqual([row.state, row.costUsd, row.costAtMostUsd], ["stopped", null, null]);
  assert.notEqual((await stopRow()).takenAt, null);
  assert.deepEqual(await lost(server), []);
  assert.equal(await claim(server), null);
});

for (const fail of ["scanEntries", "commit"]) test(`a failed ${fail} gives nothing back and the next runner writes the end once`, async () => {
  const all = await ready();
  await begin(all, "question");
  const row = await guard(all, brokenJournal(fail));
  assert.deepEqual([row.state, row.runner], ["running", "guard"]);
  assert.deepEqual(await lost(all.server), []);
  assert.equal((await guard(all, undefined, 1)).state, "stopped");
  assert.equal((await lost(all.server)).length, 1);
});

// Use the message writer behind expect_mode so ordinary and restricted steers
// have the same ids and flags as messages accepted by the server.
async function sendWhileWorking(server, id, steerOnly, text = id) {
  const sent = await submit(server, { id: run, agentId: "agent-1", kind: "agentic", working: true, steers: true }, text, { requestId: id, steerOnly });
  assert.deepEqual(sent, { mode: "steer", messageId: id });
  const row = (await server.commands(run, 0)).find(c => c.body.message_id === id);
  assert.equal(row.body.reopens === false, steerOnly);
  return row;
}

async function refusedOnce(server) {
  const read = await view(server);
  assert.deepEqual(read.refused_messages.map(m => [m.message_id, m.reason]), [["restricted", WITHDRAWN_BY_STOP]]);
  assert.deepEqual(read.lost_turns.map(m => m.turn_message_id), ["old"]);
  return read.refused_messages;
}

for (const placed of [false, true]) test(`a steer-only message is refused beside an ordinary message, taken ${placed}`, async () => {
  const all = await ready();
  const { server } = all;
  const opener = await server.runs.reopen(run, message("old"));
  const by = await claim(server);
  const restricted = await sendWhileWorking(server, "restricted", true);
  const rows = [["agentrun.message", { role: "person", text: "old", requestId: "agentrun:command:" + opener.id }]];
  if (placed) rows.push(["agentrun.message", { role: "steer", text: "restricted", requestId: "agentrun:command:" + restricted.id }]);
  await write(server, by, rows, { take: placed ? [opener, restricted] : [opener] });
  await sendWhileWorking(server, "new", false);
  assert.equal((await guard(all)).state, "running");
  await refusedOnce(server);
  assert.deepEqual((await server.commands(run, 0)).filter(c => c.takenAt === null).map(c => c.body.message_id), ["new"]);
});

const harnesses = ["pi", "Codex", "Claude Code"];
const cases = harnesses.flatMap(harness => ["uncapped", "before placement", "after result", "queued steer", "twice unread"].map(step => [harness, step]));
for (const harness of ["pi", "Codex"]) {
  for (const step of ["steer only", "steer and ordinary", "steer after takeover loss"]) cases.push([harness, step]);
}
cases.push(["pi", "recorded stop"], ["pi", "turn budget"], ["pi", "cap"]);
for (const [harness, step] of cases) test(`${harness} answers only the next message (${step})`, async () => {
  const twice = step === "twice unread";
  const restricted = step.startsWith("steer ");
  const mixed = step === "steer and ordinary";
  const retry = step === "steer after takeover loss";
  const steer = twice || step === "queued steer" || mixed;
  const stopped = step === "recorded stop";
  const before = step === "before placement" || stopped;
  const afterResult = step === "after result";
  let answered = false;
  let queued = 0;
  const all = await stores({ runners: twice ? 4 : 3 });
  const { server, runners } = all;
  await queue(server, run);
  const requests = [];
  let calls = 0;
  const script = [{ say: "First." }, ...(before ? [] : [{ call: "write" }]), ...(twice ? [{ call: "write" }] : []), { say: "Next." }, { say: "Done." }];
  const tools = { write: { name: "write", replaySafe: false, run: async () => { calls++; return afterResult ? "Written." : new Promise(() => {}); } } };
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {}, afterSteerPlaced: async () => { queued++; if (!twice || queued > 1) return new Promise(() => {}); } };
  const price = () => 0.125;
  const received = [];
  const setup = { script, tools, hooks, received: message => received.push(message.text) };
  const createLoop = createAdapterLoop(async (by, session) => {
    const make = harness === "pi" ? piAdapterSpec(setup, { requests, price })
      : harness === "Codex" ? codexSpec(setup, { requests, price })
      : claudeAgentSpec({ ...setup, script: [{ call: "write" }, { say: "Next." }] }, { price, fetch: scriptedOrigin(script, requests) });
    const spec = await make(by, session);
    if (step === "turn budget" || step === "cap") spec.runCap = {
      modelOf: () => SONNET, capUsd: () => step === "cap" ? 10 : undefined,
      ...(step === "turn budget" ? { turnBudget: async () => ({ guardUsd: 10, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 }) } : {}),
    };
    return { ...spec, ...(harness === "Claude Code" ? { input: "First." } : {}),
      endCost: async () => {
        if (afterResult && by.turn === 2) {
          answered = true;
          return new Promise(() => {});
        }
        return endCostOf(runCostOf((await record(server)).entries));
      } };
  });
  const gone = recorder();
  const first = startRunner({ store: observed(runners[1], gone), name: "first", createLoop, ...timing });
  try {
    await until(async () => (await server.runs.get(run)).state === "ended", "first answer", 20000);
    if (before) await first.close();
    const old = await server.runs.reopen(run, message(harness === "Claude Code" ? "Follow the script." : "old"));
    if (stopped) await write(server, await claim(server), [
      ["pi.user", { requestId: "agentrun:command:" + old.id }, [{ role: "user", content: "old", timestamp: Date.now() }]],
      ["agentrun.turn.start", {}],
      ["agentrun.turn.end", { status: "interrupted", byPerson: true, stop: null }],
    ], { take: [old] });
    else if (before) assert.ok(await claim(server));
    else if (afterResult) await until(() => answered, "the answer after the tool result", 20000);
    else await until(() => calls, "the call began", 20000);
    if (twice) {
      const text = harness === "Claude Code" ? "Follow the script." : "middle";
      const middle = await sendWhileWorking(server, "middle", false, text);
      if (harness === "pi") await queuedInPi(server, middle.id, "first unread steer", 20000);
      else await until(() => queued === 1, "first unread steer", 20000);
    }
    if (restricted || steer) {
      const next = await sendWhileWorking(server, restricted ? "restricted" : "new", restricted);
      if (harness === "pi") await queuedInPi(server, next.id, "pi queued the steer behind the call", 20000);
      else await until(() => queued === (twice ? 2 : 1), "the session holds the steer", 20000);
      if (mixed) await sendWhileWorking(server, "new", false);
    }
  } finally {
    first.kill();
    gone.dead = true;
  }
  if (retry) {
    // The runner writing the end loses its lease just before its commit.
    const failed = await guard(all, beforeEndCommit(() => lapse(all)));
    assert.equal(failed.state, "running");
    assert.deepEqual((await view(server)).refused_messages, []);
    assert.deepEqual(await lost(server), []);
  }
  const end = await guard(all, undefined, retry ? 1 : 3);
  assert.equal(end.state, steer ? "running" : "stopped");
  const refused = restricted && await refusedOnce(server);
  assert.equal(openRequestsOf((await record(server)).entries), 0);
  const booked = before ? 1 : afterResult ? 3 : 2;
  assert.equal((await ends(server)).at(-1).costUsd, booked * price());
  if (stopped) assert.deepEqual(await lost(server), []);
  else assert.equal((await lost(server))[0].turn_message_id, harness === "Claude Code" ? "Follow the script." : "old");
  if (restricted && !mixed) {
    assert.equal(await claim(server), null);
    assert.equal(requests.length, booked);
    assert.equal(end.costUsd, booked * price());
    assert.deepEqual(await refusedOnce(server), refused);
    return;
  }
  if (!steer) await server.runs.reopen(run, message("new"));
  if (twice) {
    const waiting = async () => (await server.commands(run, 0)).filter(c => c.takenAt === null);
    const rows = await waiting();
    assert.deepEqual(rows.map(c => c.body.message_id), ["middle", "new"]);
    const last = rows[1].id;
    // The next poll sees the second row once the first has started a call.
    const dead = recorder();
    const reader = observed(runners[3], dead);
    const visible = rows => rows.filter(row => row.id !== last || calls === 2);
    const middle = startRunner({ store: { ...reader,
      commands: async (...args) => visible(await reader.commands(...args)),
      commandsOf: async cursors => new Map([...(await reader.commandsOf(cursors))].map(([id, rows]) => [id, visible(rows)])),
    }, name: "middle", createLoop, ...timing });
    try {
      await until(() => calls === 2, "the first returned message started a call", 20000);
      if (harness === "pi") await until(async () => (await record(server)).submissions.some(
        row => row.requestId === "agentrun:command:" + last + ":again" && row.status === "queued"), "second queued steer", 20000);
      else await until(() => queued === 3, "second queued steer", 20000);
    } finally { middle.kill(); dead.dead = true; }
    assert.equal((await guard(all)).state, "running");
    assert.deepEqual((await waiting()).map(c => c.body.message_id), ["new"]);
    assert.equal((await lost(server))[1].turn_message_id, "middle");
  }
  const next = startRunner({ store: runners[2], name: "next", createLoop, ...timing });
  try {
    await until(async () => (await server.runs.get(run)).state === "ended", "next answer", 20000);
    assert.equal(calls, before ? 0 : twice ? 2 : 1);
    assert.equal(requests.length, booked + (twice ? 2 : 1));
    // The Claude stand-in sends only its scripted reply to the fake origin.
    // Its actual prompt and the tool result live in the SDK and transcript.
    if (harness === "Claude Code") {
      assert.equal(received.at(-1).match(/\bnew\b/g)?.length, 1);
      if (!before && !afterResult) assert.ok((await record(server)).entries.some(entry => JSON.stringify(entry).includes("may have run")));
    } else {
      const last = JSON.stringify(requests.at(-1).messages ?? requests.at(-1).input);
      assert.equal(last.match(/\bnew\b/g)?.length, 1, last);
      if (mixed) {
        assert.doesNotMatch(last, /\brestricted\b/);
        assert.deepEqual(await refusedOnce(server), refused);
      }
      if (stopped) assert.equal(last.match(/was stopped before any work on it began/g)?.length, 1, last);
      else if (!before && !afterResult) assert.match(last, /interrupted|aborted|may have/i);
    }
    if (twice) {
      const { entries, submissions } = await record(server);
      const prompt = harness === "pi" ? submissions.findLast(s => s.type === "input").requestId
        : entries.findLast(e => e.kind === "agentrun.message" && e.data.role === "person").data.requestId;
      assert.equal(prompt, "agentrun:command:" + (await server.commands(run, 0)).at(-1).id + ":again:again");
    }
    assert.equal((await ends(server)).at(-1).costUsd, (booked + (twice ? 2 : 1)) * price());
  } finally { await next.close(); }
});

test("Codex: a later turn that lost its runners with its call done is not told as stopped by a person", async () => {
  const all = await stores({ runners: 3 });
  const { server, runners } = all;
  await queue(server, run);
  const requests = [];
  const script = [{ say: "First." }, { call: "write" }, { say: "Next." }];
  const answer = scriptedResponses(script, requests);
  let asked = false;
  // The model's answer to the call's result never comes.
  const fetch = async (...args) => {
    if (requests.length < 2 || asked) return answer(...args);
    asked = true;
    return new Promise(() => {});
  };
  const tools = { write: { name: "write", replaySafe: false, run: async () => "Written." } };
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  const createLoop = createAdapterLoop(async (by, session) => codexSpec({ script, tools, hooks }, { fetch })(by, session));
  const gone = recorder();
  const first = startRunner({ store: observed(runners[1], gone), name: "first", createLoop, ...timing });
  try {
    await until(async () => (await server.runs.get(run)).state === "ended", "first answer", 20000);
    await server.runs.reopen(run, message("old"));
    await until(() => asked, "the model asked with the call's result", 20000);
  } finally {
    first.kill();
    gone.dead = true;
  }
  assert.equal((await guard(all)).state, "stopped");
  await server.runs.reopen(run, message("new"));
  const next = startRunner({ store: runners[2], name: "next", createLoop, ...timing });
  try {
    await until(async () => (await server.runs.get(run)).state === "ended", "next answer", 20000);
    const last = JSON.stringify(requests.at(-1).input);
    assert.match(last, /Written\..*\bnew\b/);
    assert.doesNotMatch(last, /stopped/i);
  } finally { await next.close(); }
});

test("the lost turn books its owed computer time once and owns the provider interval through deletion", async () => {
  const start = Date.now();
  const all = await stores({ time: () => start });
  const { server, now, clock } = all;
  const { computerIntervals: intervals, usageSnapshots: usage } = server;
  await server.runs.create({ id: run, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  await write(server, await claim(server), [["agentrun.end", good]], { first: true, end: good });
  const by = await begin(all, "work");
  const usageId = (await usage.head(run)).turnId;
  const writes = intervalWrites(server, assert.fail, now, by);
  const prices = [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.001 }];
  await writes.opened("sample", "box", run, "sandbox", { cpus: 2, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null });
  await writes.connected("sample", "box");
  assert.equal(await writes.custody("sample", "box", start, undefined, prices), true);
  clock.skewMs += 12000;
  await writes.custody("sample", "box", start, now(), prices);
  await writes.owed("sample", "box", start, now(), prices);
  const provider = endingDeletes({ release: async () => ({ ok: true }) }, "sample", writes);
  await guard(all, undefined, 3, { now, runEnded: async () => {
    clock.skewMs += 1000;
    await provider.release({ id: "box" }, "delete");
  } });
  const gone = now();
  assert.equal(gone - start, 12000 + 3 * (timing.leaseMs + 1) + 1000);
  const booked = async () => {
    const [row] = await intervals.forRun(run);
    assert.deepEqual([row.startedAt, row.endedAt, row.bookedMs], [start, gone, 12000]);
    assert.deepEqual(await intervals.owedForRun(run), []);
    await sampleTime(server, run, now, {});
    const { cut } = await usage.latest(run, now());
    const cpu = cut.lines.filter(line => line.resource === "vcpu");
    assert.deepEqual([...new Set(cpu.map(line => line.turnId))], [usageId]);
    assert.equal(cpu.reduce((sum, line) => sum + line.providerMicros, 0), 2 * (gone - start));
    assert.ok(cpu.every(line => line.open_computers === 0));
  };
  await booked();
  assert.equal((await ends(server)).at(-1).costUsd, 0.024);
  clock.skewMs += 5000;
  // Live usage alone keeps a cumulative host snapshot across messages.
  // The journal and the claims distinguish the two turns.
  const following = await begin(all, "next");
  assert.equal(following.turn, by.turn + 1);
  await guard(all, undefined, 3, { now });
  await booked();
  const [lost, next] = (await ends(server)).slice(-2);
  assert.equal(next.costUsd - lost.costUsd, 0);
});

test("a good turn between lost ones lets another wake through", async () => {
  const all = await ready(true);
  await begin(all, "first");
  await guard(all);
  const mid = await all.server.runs.reopen(run, message("middle", trigger));
  await write(all.server, await claim(all.server), [["agentrun.end", good]], { end: good, take: [mid] });
  await begin(all, "last", { origin: trigger });
  await guard(all);
  assert.equal((await ends(all.server)).at(-1).brokeOff, true);
  assert.deepEqual((await lost(all.server)).map(one => one.turn_message_id), ["first", "last"]);
});

function beforeEndCommit(action) {
  let written = false;
  const wrap = object => new Proxy(object, { get(target, key) {
    if (key === "journal") return by => wrap(target.journal(by));
    if (key === "commit") return async (...args) => {
      if (!written && args[0].flat().some(w => w.value.kind === "agentrun.end")) {
        await action();
        written = true;
      }
      return target.commit(...args);
    };
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return wrap;
}

test("deletion before the loss commit fences the end and leaves no run to open", async () => {
  const all = await ready();
  const { server } = all;
  await begin(all, "question", { steer: "unread" });
  const events = [];
  const row = await guard(all, beforeEndCommit(async () => {
    // Only a final run can be removed. Another claim finishes the cancellation first.
    lapse(all);
    const successor = await claim(server);
    await server.runs.update(successor, { state: "stopped", outcome: "cancelled" });
    await server.runs.remove(run);
  }), 3, { onEvent: e => events.push(e) });
  assert.equal(row, undefined);
  assert.ok(events.some(e => e.step === "lost runners (fenced)"));
  assert.deepEqual(await server.commands(run, 0), []);
  assert.deepEqual((await record(server)).entries, []);
  assert.equal(await claim(server), null);
});

for (const kind of ["stop", "cancel"]) test(`a ${kind} written during the end read wins in its commit`, async () => {
  const all = await ready(true);
  await begin(all, "question", { steer: "unread" });
  await wake(all.server);
  let written = false;
  const row = await guard(all, beforeEndCommit(async () => {
    const moment = await all.server.runs.get(run);
    if (kind === "stop") assert.equal((await stop(all.server, moment)).stopped, true);
    else assert.equal((await cancel(all.server, moment)).requested, true);
    written = true;
  }));
  assert.equal(written, true);
  assert.equal(row.state, "stopped");
  assert.equal(await all.server.triggers.opensEnd("own", run), false);
  assert.deepEqual((await all.server.commands(run, 0)).filter(c => c.takenAt === null), []);
  assert.equal(await claim(all.server), null);
  assert.equal(row.outcome, kind === "stop" ? "stopped" : "cancelled");
  const journalEnds = await ends(all.server);
  assert.equal(journalEnds.length, 2);
  assert.deepEqual([journalEnds[1].byItself, journalEnds[1].brokeOff, journalEnds[1].runnerLost], [undefined, undefined, undefined]);
  assert.deepEqual(await lost(all.server), []);
});

// A host refusal keeps a message out of the command log. Ending work already
// in flight is a separate host request, with no policy reason on its row.
for (const [category, kind] of [["content", "stop"], ["account", "cancel"]]) {
  test(`a host ${category} refusal followed by ${kind} leaves no unread message or wake to open the run`, async () => {
    const all = await ready(true);
    const { server } = all;
    await begin(all, "work", { steer: "unread" });
    await wake(server);
    const row = await guard(all, beforeEndCommit(async () => {
      const route = runCommandRoutes({
        store: server, needRun: () => server.runs.get(run), refuseHarness: async () => {},
        bodyOf: async () => ({ content: "held" }), handedBy: () => "owner", byHost: () => false,
        handedLaunchSecrets: body => ({ body, handed: async () => ({}) }), heldValues: async () => [],
        messageSeal: async () => undefined, apiOnly: () => false, keyedMessage: (_, req, id, body, mode, write) => write(),
        checkMessage: (req, run, text) => refuseUnlessAllowed(async question => {
          assert.equal((await question()).text, "held");
          return { refused: true, category };
        }, async () => ({ text: await text() })),
      });
      await assert.rejects(route.sendMessage({ headers: {} }, {}, run), { code: "message_refused" });
      const moment = await server.runs.get(run);
      await (kind === "stop" ? stop : cancel)(server, moment);
    }));
    assert.equal(row.state, "stopped");
    assert.equal(row.outcome, kind === "stop" ? "stopped" : "cancelled");
    assert.deepEqual((await server.commands(run, 0)).filter(c => c.kind === "steer").map(c =>
      [c.body.message_id, c.takenAt !== null, c.body.after_loss]), [["work", true, undefined], ["unread", true, undefined]]);
    assert.equal(await server.triggers.opensEnd("own", run), false);
    assert.equal(await claim(server), null);
  });
}

test("a worker's lost turn tells its lead once", async t => {
  const all = await stores();
  const { server: store } = all;
  const lead = "lead";
  await queue(store, lead);
  await write(store, await store.claim(lead, "lead", timing), [["agentrun.end", good]], { first: true, end: good });
  await ensureTeamWake(store, { runId: lead, agentId: "agent-1" });
  const name = "read";
  const id = startRowId(lead, name);
  await store.triggers.create({ id, agentId: "agent-1", name, enabled: true, source: { kind: "schedule", at: new Date().toISOString() },
    target: { kind: "start_run", team: { lead, name } }, nextAt: null, catchupWindowS: 3600 });
  await store.triggers.record(id, [{ key: "worker", by: "schedule", nominalAt: Date.now(), status: "due", attrs: {} }]);
  await store.runs.create({ id: run, agentId: "agent-1", revisionId: "rev-1", origin: { key: "worker" }, labels: { started_by: lead, worker: name } });
  await write(store, await claim(store), [["agentrun.end", good]], { first: true, end: good });
  await begin(all, "work");
  const row = await guard(all);
  assert.equal(row.state, "stopped");
  const triggers = new Triggers({ store, wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => triggers.close());
  for (let i = 0; i < 2; i++) await triggers.ranNews({ run_id: run, agent_id: "agent-1", status: "input_required" }, stopMarkerOf(row.endedAt), "stopped");
  assert.equal((await store.triggers.firings(teamWakeId(lead))).length, 1);
});
