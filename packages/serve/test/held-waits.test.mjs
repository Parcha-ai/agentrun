// The webhook follower's held waits (held-waits.ts): a run held in its claim waiting on its person is read again every
// AGENTRUN_HELD_WAIT_REREAD_MS (5 s by default, read at start), each read one render of its view and one of its timeline,
// and not read at all while no webhook or Slack would hear it; one set while the server runs is heard from the next pass.
// Each ask is told once. Every case drives the follower's passes on a fake clock, one pass per 250 ms of it (the feed's
// poll), and counts the renders: no case sleeps.
import { createRunNotices } from "../dist/jobs/run-notices.js";
import { createRunChangeFeed } from "../dist/jobs/run-change-feed.js";
import { RowCutUnserved } from "../dist/row-cut-pool.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { HELD_WAIT_REREAD_MS, heldWaitRereadMsOf, MAX_HELD_WAIT_REREAD_MS, MIN_HELD_WAIT_REREAD_MS, Waits } from "../dist/held-waits.js";
import { LateReads, lateReads } from "../dist/late-reads.js";
import { COMPUTER_LABEL } from "../dist/computers-held.js";
import { ASK_PERSON_WAITING, HANDOVER_WAITING } from "../dist/runner/journal-kinds.js";
import { SlackPosts } from "../dist/slack.js";
import { openSqliteStore } from "../dist/store/index.js";
import { scratch } from "./support.mjs";
import { logged, outboxOf, receiver, webhookOn } from "./webhook-support.mjs";

/** A Slack URL of the shape Slack's are (slack.ts), no real one: joined here, so no line of the source reads as one. */
const SLACK_URL = ["https://hooks.slack.com/services", "T000", "B000", "x000"].join("/");
/** The feed's poll (server.ts RUN_CHANGES_POLL_MS): the follower's passes, one per this many ms of its clock. */
const PASS_MS = 250;

/** A run's row as the store lists it: held in its claim on its question unless `over` says otherwise. */
const rowOf = (id, over = {}) => ({ id, agentId: "a", state: "running", epoch: 1, runner: "runner-1", summary: ASK_PERSON_WAITING, endedAt: null, ...over });

/** A follower's waits on a fake clock over `rows` (a function, so a case can move them), each run waiting on its question
 *  `asks[id]` (a timeline row id, the ask's marker). Counts each render of a view and of a timeline, each list of the
 *  running runs, and each notice told (`told`: [run, marker]). `heard` says whether its one subscriber hears now, and
 *  `tell` is what it does with a notice; `subscribers`, when given, are the subscribers instead. */
function follower({ rows, heard, rereadMs = HELD_WAIT_REREAD_MS, asks = {}, tell, subscribers }) {
  const clock = { now: 0 };
  const renders = { view: new Map(), timeline: new Map(), lists: 0 };
  const told = [];
  const bump = (map, id) => map.set(id, (map.get(id) ?? 0) + 1);
  const waits = new Waits({
    store: history([]).store,
    view: async (id) => (bump(renders.view, id), { status: "input_required", state: "waiting", pending: { kind: "question" }, title: `run ${id}` }),
    timeline: async (id) => (bump(renders.timeline, id), [{ id: `${id}:start`, kind: "message" }, { id: asks[id] ?? `${id}:ask-1`, kind: "waiting" }]),
    agentName: async (agentId) => agentId,
    subscribers: subscribers ?? [{ hears: heard, tell: async (notice, _wait, marker) => (told.push([notice.run_id, marker]), tell?.(notice, marker)) }],
    toldAll: async (_id, calls) => {
      for (const call of calls) await call();
      return true;
    },
    shadow: () => false,
    unread: (id, error) => assert.fail(`${id} unread: ${error}`),
    rereadMs,
    now: () => clock.now,
  });
  const left = [];
  /** One pass of the follower at the clock's time, then the clock on by one poll. */
  const pass = async () => {
    await waits.readHeld(async () => (renders.lists++, rows()), () => false, (id) => left.push(id));
    clock.now += PASS_MS;
  };
  /** Passes for `ms` of the fake clock. */
  const passFor = async (ms) => {
    for (let i = 0; i < ms / PASS_MS; i++) await pass();
  };
  const count = (map, id) => map.get(id) ?? 0;
  return { clock, renders, told, left, pass, passFor, count, waits };
}

test("AGENTRUN_HELD_WAIT_REREAD_MS: 5000 ms when unset, empty or not a number; a number is honoured, clamped to 250 through 60000", () => {
  assert.equal(HELD_WAIT_REREAD_MS, 5_000);
  assert.equal(MIN_HELD_WAIT_REREAD_MS, 250);
  assert.equal(MAX_HELD_WAIT_REREAD_MS, 60_000);
  const of = (value) => heldWaitRereadMsOf(value === undefined ? {} : { AGENTRUN_HELD_WAIT_REREAD_MS: value });
  assert.equal(of(undefined), 5_000, "unset");
  assert.equal(of(""), 5_000, "empty");
  assert.equal(of("   "), 5_000, "blank");
  assert.equal(of("soon"), 5_000, "not a number");
  assert.equal(of("5s"), 5_000, "a unit is not a number");
  assert.equal(of("2000"), 2_000);
  assert.equal(of(" 1500 "), 1_500, "trimmed");
  assert.equal(of("1e4"), 10_000);
  assert.equal(of("2500.6"), 2_501, "whole ms");
  assert.equal(of("10"), 250, "below the feed's poll reads as the poll");
  assert.equal(of("0"), 250);
  assert.equal(of("-5"), 250);
  assert.equal(of("3600000"), 60_000, "past the bound reads as the bound");
  assert.equal(of("Infinity"), 60_000);
});

test("with no webhook and no Slack to hear, held waits cause no render and no list of the running runs over 10 intervals", async () => {
  const rows = [rowOf("r1"), rowOf("r2", { summary: HANDOVER_WAITING }), rowOf("r3")];
  const f = follower({ rows: () => rows, heard: () => false });
  await f.passFor(10 * HELD_WAIT_REREAD_MS);
  assert.equal(f.clock.now, 50_000);
  assert.deepEqual([...f.renders.view], [], "no view rendered");
  assert.deepEqual([...f.renders.timeline], [], "no timeline rendered");
  assert.equal(f.renders.lists, 0, "the running runs are not listed");
  assert.deepEqual(f.told, [], "nothing told");
  // The feed's and the start's reads of a wait (a parked run, a held one at the start) read nothing either.
  for (const row of [rowOf("parked", { state: "parked", runner: null }), rowOf("r1")]) assert.equal(await f.waits.tell(row), true, `${row.id}: done`);
  assert.equal(f.renders.view.size + f.renders.timeline.size + f.told.length, 0, "no render, nothing told");
});

test("a held wait the start read while no one heard is told once a webhook is set: nothing of it was noted", async () => {
  let hears = false;
  const f = follower({ rows: () => [rowOf("r1")], heard: () => hears });
  // The server's start reads every run waiting on its person (server.ts startFollowing), this one among them.
  assert.equal(await f.waits.tell(rowOf("r1")), true);
  await f.passFor(2 * HELD_WAIT_REREAD_MS);
  hears = true;
  await f.pass();
  assert.deepEqual(f.told, [["r1", "r1:ask-1"]], "told at the first pass after the set");
});

test("with a webhook to hear, each held wait renders its view once and its timeline once per 5 s interval at the default, and a running run that holds no wait renders nothing", async () => {
  const rows = [rowOf("r1"), rowOf("r2", { summary: HANDOVER_WAITING }), rowOf("r3"), rowOf("busy", { summary: "Working" }), rowOf("free", { runner: null })];
  const f = follower({ rows: () => rows, heard: () => true });
  const intervals = 10;
  await f.passFor(intervals * HELD_WAIT_REREAD_MS);
  assert.equal(f.renders.lists, intervals * (HELD_WAIT_REREAD_MS / PASS_MS), "the running runs are listed at each pass (a row read, no render)");
  for (const id of ["r1", "r2", "r3"]) {
    assert.equal(f.count(f.renders.view, id), intervals, `${id}: one view render per interval`);
    assert.equal(f.count(f.renders.timeline, id), intervals, `${id}: one timeline render per interval`);
  }
  for (const id of ["busy", "free"]) assert.equal(f.count(f.renders.view, id) + f.count(f.renders.timeline, id), 0, `${id} holds no wait: no render`);
  // Rendered at 0, 5000, 10000, ...: two renders per held wait per interval, not per pass (20 passes an interval).
  assert.equal(f.renders.view.get("r1") + f.renders.timeline.get("r1"), 2 * intervals);
});

test("AGENTRUN_HELD_WAIT_REREAD_MS is honoured: a held wait renders once per its interval, clamped, and once per 5 s when it is garbage", async () => {
  for (const [value, every] of [["2000", 2_000], ["10", 250], ["90000", 60_000], ["soon", 5_000]]) {
    const f = follower({ rows: () => [rowOf("r1")], heard: () => true, rereadMs: heldWaitRereadMsOf({ AGENTRUN_HELD_WAIT_REREAD_MS: value }) });
    await f.passFor(120_000);
    assert.equal(f.count(f.renders.view, "r1"), 120_000 / every, `${value}: a view render every ${every} ms`);
    assert.equal(f.count(f.renders.timeline, "r1"), 120_000 / every, `${value}: a timeline render every ${every} ms`);
  }
});

test("a webhook set while held waits stand is heard within one interval: each held wait is then read and told, with no restart", async () => {
  let hears = false;
  const f = follower({ rows: () => [rowOf("r1"), rowOf("r2")], heard: () => hears });
  await f.passFor(3 * HELD_WAIT_REREAD_MS + 1_250);
  assert.equal(f.renders.view.size + f.renders.timeline.size + f.told.length, 0, "nothing read or told while no one hears");
  hears = true;
  const setAt = f.clock.now;
  while (f.told.length < 2 && f.clock.now - setAt <= HELD_WAIT_REREAD_MS) await f.pass();
  assert.deepEqual(f.told.map(([id]) => id).sort(), ["r1", "r2"], "both held waits told");
  assert.ok(f.clock.now - setAt <= HELD_WAIT_REREAD_MS, `told within one interval of the webhook set: ${f.clock.now - setAt} ms`);
  assert.equal(f.clock.now - setAt, PASS_MS, "in fact at the first pass after it");
});

test("a webhook removed and set again: a new ask in the held claim meanwhile is told within one interval of the set", async () => {
  let hears = true;
  const asks = { r1: "r1:ask-1" };
  const f = follower({ rows: () => [rowOf("r1")], heard: () => hears, asks });
  await f.pass();
  assert.deepEqual(f.told, [["r1", "r1:ask-1"]]);
  hears = false;
  await f.passFor(1_000);
  // The person answers; the run asks again in the same claim (its row the same), while no one hears.
  asks.r1 = "r1:ask-2";
  await f.passFor(2 * HELD_WAIT_REREAD_MS);
  assert.equal(f.told.length, 1, "nothing told while no one hears");
  hears = true;
  const setAt = f.clock.now;
  while (f.told.length < 2 && f.clock.now - setAt <= HELD_WAIT_REREAD_MS) await f.pass();
  assert.deepEqual(f.told, [["r1", "r1:ask-1"], ["r1", "r1:ask-2"]], "the new ask told");
  assert.ok(f.clock.now - setAt <= HELD_WAIT_REREAD_MS, `within one interval: ${f.clock.now - setAt} ms`);
});

test("an ask is told once: the outbound webhook queues one run.needs_input for it however many intervals it stands, and one more for the next ask", async (t) => {
  const dir = await scratch(t);
  const hook = await receiver(t);
  const on = await webhookOn(t, dir);
  await on.runs("r1");
  const webhooks = await on.open();
  await webhooks.save({ url: hook.url });
  const asks = { r1: "r1:ask-1" };
  const emitted = [];
  const f = follower({
    rows: () => [rowOf("r1")], heard: () => webhooks.hears("run.needs_input"), asks,
    tell: async (notice, marker) => emitted.push(await webhooks.emit("run.needs_input", notice, marker)),
  });
  await f.passFor(6 * HELD_WAIT_REREAD_MS);
  assert.equal(f.count(f.renders.view, "r1"), 6, "read again each interval");
  assert.deepEqual(f.told.map(([, marker]) => marker), Array(6).fill("r1:ask-1"), "each read keys the notice to the ask itself");
  const needs = () => outboxOf(dir).messages.filter((m) => JSON.parse(m.body).type === "run.needs_input");
  assert.equal(needs().length, 1, "one message for the ask");
  asks.r1 = "r1:ask-2";
  await f.passFor(3 * HELD_WAIT_REREAD_MS);
  assert.equal(needs().length, 2, "one more for the next ask");
  assert.deepEqual(emitted, Array(9).fill("queued"));
});

test("a wait is told only to the subscribers that hear it: a webhook set while Slack already hears a held wait queues it within one interval", async (t) => {
  const dir = await scratch(t);
  const on = await webhookOn(t, dir);
  await on.runs("r1");
  const hook = await receiver(t);
  const webhooks = await on.open();
  const slack = new SlackPosts(on.store, randomBytes(32), () => {}, { sendTo: "http://127.0.0.1:9" });
  t.after(() => slack.close());
  await slack.load();
  await slack.saveSlack({ url: SLACK_URL });
  const as = (posts) => ({ hears: () => posts.hears("run.needs_input"), tell: async (notice, _wait, marker) => {
    if ((await posts.emit("run.needs_input", notice, marker)) === "unsaved") throw new Error("unsaved");
  } });
  const f = follower({ rows: () => [rowOf("r1")], subscribers: [as(webhooks), as(slack)] });
  const webhookNeeds = () => outboxOf(dir).messages.filter((m) => JSON.parse(m.body).type === "run.needs_input");
  await f.passFor(2 * HELD_WAIT_REREAD_MS);
  assert.equal(f.count(f.renders.view, "r1"), 2, "Slack hears: the held wait is read each interval");
  assert.equal(webhookNeeds().length, 0, "no webhook is set: nothing queued for one");
  await webhooks.save({ url: hook.url });
  const setAt = f.clock.now;
  while (webhookNeeds().length === 0 && f.clock.now - setAt <= HELD_WAIT_REREAD_MS) await f.pass();
  assert.equal(webhookNeeds().length, 1, "the webhook set later queues the ask Slack heard");
  assert.ok(f.clock.now - setAt <= HELD_WAIT_REREAD_MS, `within one interval of the set: ${f.clock.now - setAt} ms`);
  await f.passFor(3 * HELD_WAIT_REREAD_MS);
  assert.equal(webhookNeeds().length, 1, "and once");
});

test("whether the webhook hears a wait follows it as it changes: unset, set, turned off by a 410, set again, removed", async (t) => {
  let answer = 200;
  const hook = await receiver(t, () => answer);
  const on = await webhookOn(t, await scratch(t));
  await on.runs("r1");
  const log = logged();
  const webhooks = await on.open(log.push);
  assert.equal(webhooks.hears("run.needs_input"), false, "unset");
  await webhooks.save({ url: hook.url });
  assert.equal(webhooks.hears("run.needs_input"), true, "set");
  answer = 410;
  await webhooks.emit("run.needs_input", { run_id: "r1", agent_id: "a", agent_name: "a", status: "input_required", title: "" }, "r1:ask-1");
  await log.when("condition=webhook_disabled");
  assert.equal(webhooks.hears("run.needs_input"), false, "turned off by its 410");
  answer = 200;
  await webhooks.save({ url: hook.url });
  assert.equal(webhooks.hears("run.needs_input"), true, "set again");
  await webhooks.remove();
  assert.equal(webhooks.hears("run.needs_input"), false, "removed");
});

test("whether Slack hears a wait follows its URL and its run.needs_input event", async (t) => {
  const dir = await scratch(t);
  const store = await openSqliteStore({ file: join(dir, "store.sqlite") });
  t.after(() => store.close());
  const posts = new SlackPosts(store, randomBytes(32), () => {}, { sendTo: "http://127.0.0.1:9" });
  t.after(() => posts.close());
  await posts.load();
  assert.equal(posts.hears("run.needs_input"), false, "unset");
  await posts.saveSlack({ url: SLACK_URL });
  assert.equal(posts.hears("run.needs_input"), true, "set, every event on by default");
  await posts.saveSlack({ events: { "run.needs_input": false } });
  assert.equal(posts.hears("run.needs_input"), false, "its run.needs_input turned off");
  assert.equal(posts.hears("run.ended"), true, "its other events still on");
  await posts.saveSlack({ events: { "run.needs_input": true } });
  assert.equal(posts.hears("run.needs_input"), true, "turned on again");
  await posts.remove();
  assert.equal(posts.hears("run.needs_input"), false, "removed");
});

// A single claim seen at successive polls. Save every delivery attempt, including repeated markers,
// so a subscriber's own deduplication cannot hide a change to the follower.
const heldRow = Object.freeze({
  id: "room", agentId: "desk", state: "running", epoch: 7, runner: "worker",
  summary: "Waiting for your reply", endedAt: null,
});
const question = {
  status: "input_required", state: "waiting", title: "Book a room",
  pending: { kind: "question", question: "Which floor?" },
};
const firstAsk = { id: "ask-1", kind: "waiting" };
const firstNotice = {
  run_id: "room", agent_id: "desk", agent_name: "Reception", status: "input_required",
  title: "Book a room", pending: { kind: "question" },
};

function watchClaim(store = history([]).store) {
  const reads = [];
  const deliveries = [];
  const retries = [];
  const clock = { now: 0 };
  const listeners = new Set();
  const frame = { view: question, rows: [firstAsk] };
  const waits = new Waits({
    store,
    now: () => clock.now,
    rereadMs: 5_000,
    shadow: (id) => id === "shadow",
    view: async (id) => {
      reads.push(["view", id]);
      return frame.view;
    },
    timeline: async (id) => {
      reads.push(["timeline", id]);
      if (frame.rows instanceof Error) throw frame.rows;
      return frame.rows;
    },
    agentName: async (id) => {
      assert.equal(id, "desk");
      return "Reception";
    },
    subscribers: ["hook", "chat"].map((name) => ({
      hears: () => listeners.has(name),
      tell: (notice, wait, marker) => deliveries.push([name, marker, notice, wait]),
    })),
    toldAll: async (_id, calls) => {
      for (const call of calls) await call();
      return true;
    },
    unread: (id, reason) => retries.push(["unread", id, reason]),
  });
  const poll = async (at, rows = [heldRow]) => {
    clock.now = at;
    await waits.readHeld(async () => {
      reads.push(["list"]);
      return rows;
    }, () => false, (id) => retries.push(["left", id]));
  };
  return { waits, poll, listeners, frame, reads, deliveries, retries };
}

test("a second question between polls reaches each listener under its own marker in the same claim", async () => {
  const { poll, frame, listeners, reads, deliveries } = watchClaim();
  await poll(0);
  assert.deepEqual(reads, []);
  listeners.add("hook");
  await poll(250, [heldRow, { ...heldRow, id: "shadow" }, { ...heldRow, id: "busy", summary: "Working" }]);
  frame.rows = [firstAsk, { id: "reply", kind: "user_message" }, { id: "ask-2", kind: "waiting" }];
  frame.view = { ...question, pending: { kind: "question", question: "Which room?" } };
  listeners.add("chat");
  await poll(5_249);
  assert.deepEqual(reads, [["list"], ["view", "room"], ["timeline", "room"], ["list"]]);
  await poll(5_250);
  frame.rows.push({ id: "later", kind: "usage" });
  listeners.delete("hook");
  await poll(10_250);
  assert.deepEqual(deliveries, [
    ["hook", "ask-1", firstNotice, { kind: "question" }],
    ["hook", "ask-2", firstNotice, { kind: "question" }],
    ["chat", "ask-2", firstNotice, { kind: "question" }],
    ["chat", "ask-2", firstNotice, { kind: "question" }],
  ]);
});

const asked = (id, callId = "a", extra = {}) => ({
  id, kind: "agentrun.person.asked", data: { callId, inClaim: true, at: 0, ...extra },
});

function history(entries, onlyRun) {
  const scans = [];
  const store = {
    commands: async () => [],
    readJournal: (run) => ({
      conversation: async () => ({ id: 1 }),
      scanEntries: async ({ conversationId, order, minEntryId = 0 }, limit) => {
        assert.deepEqual([conversationId, order], [1, "ascending"]);
        scans.push([run, minEntryId]);
        if (store.fail) throw new Error("unreadable");
        const remaining = onlyRun && run !== onlyRun ? [] : entries.filter((entry) => entry.id >= minEntryId);
        return { items: remaining.slice(0, limit), next: remaining.length > limit ? "more" : undefined };
      },
      close: async () => {},
    }),
  };
  return { store, scans };
}

test("a held question reaches the first poll even under a working or blank summary", async () => {
  for (const summary of ["Working", null]) {
    const { store } = history([asked(2)]);
    const { poll, listeners, reads, deliveries } = watchClaim(store);
    listeners.add("hook");
    await poll(0, [{ ...heldRow, summary }]);
    assert.deepEqual(reads, [["list"], ["view", "room"], ["timeline", "room"]]);
    assert.deepEqual(deliveries, [["hook", "ask-1", firstNotice, { kind: "question" }]]);
  }
});

test("an answer beats a stale waiting summary without rendering the run", async () => {
  const { store } = history([asked(2), asked(3, "a", { answered: true })]);
  const { poll, frame, listeners, reads, deliveries } = watchClaim(store);
  frame.view = { state: "working", status: "working" };
  listeners.add("chat");
  await poll(0);
  await poll(250);
  assert.deepEqual(reads, [["list"], ["list"]]);
  assert.deepEqual(deliveries, []);
});

test("a legacy waiting summary without journal evidence still reads the view once", async () => {
  const { poll, frame, listeners, reads, deliveries } = watchClaim(history([]).store);
  frame.view = { state: "working", status: "working" };
  listeners.add("chat");
  await poll(0);
  await poll(250);
  assert.deepEqual(reads, [["list"], ["view", "room"], ["list"]]);
  assert.deepEqual(deliveries, []);
});

test("an unreadable timeline leaves the question for the next poll without waiting a full interval", async () => {
  const { poll, listeners, frame, deliveries, retries } = watchClaim();
  listeners.add("chat");
  frame.rows = new Error("journal unavailable");
  await poll(0);
  assert.deepEqual(retries, [["unread", "room", "journal unavailable"], ["left", "room"]]);
  assert.deepEqual(deliveries, []);
  frame.rows = [firstAsk];
  await poll(250);
  assert.deepEqual(deliveries, [["chat", "ask-1", firstNotice, { kind: "question" }]]);
});

for (const kind of ["stopped", "model_key_spent"]) test(`a ${kind} end waits for the end time and keeps that marker across late timeline rows`, async () => {
  const { waits, frame, listeners, deliveries } = watchClaim();
  listeners.add("hook");
  frame.view = { ...question, state: "idle", pending: { kind } };
  assert.equal(await waits.tell(heldRow), true);
  assert.deepEqual(deliveries, []);
  const stopped = { ...heldRow, state: "stopped", runner: null, endedAt: 1_000 };
  assert.equal(await waits.tell(stopped), true);
  frame.rows.push({ id: "late", kind: "tool_result" });
  assert.equal(await waits.tell({ ...stopped, summary: "Stopped" }), true);
  const notice = { ...firstNotice, pending: { kind } };
  assert.deepEqual(deliveries, [
    ["hook", "stopped:1970-01-01T00:00:01.000Z", notice, { kind }],
    ["hook", "stopped:1970-01-01T00:00:01.000Z", notice, { kind }],
  ]);
});

test("a turn its run's model login stopped says why in the notice, and none of the words", async () => {
  const { waits, frame, listeners, deliveries } = watchClaim();
  listeners.add("hook");
  frame.view = { ...question, state: "idle", pending: { kind: "stopped", reason: "model_login_plan_limit", message: "model_login_plan_limit: reached", plan_limit: { status: "rejected" } } };
  assert.equal(await waits.tell({ ...heldRow, state: "stopped", runner: null, endedAt: 1_000 }), true);
  const pending = { kind: "stopped", reason: "model_login_plan_limit" };
  assert.deepEqual(deliveries, [["hook", "stopped:1970-01-01T00:00:01.000Z", { ...firstNotice, pending }, pending]]);
});

test("a run its host paused is told as that, and a stop of it afterwards is told too, though nothing of its row moved", async () => {
  const { waits, frame, listeners, deliveries } = watchClaim();
  listeners.add("hook");
  const said = () => deliveries.splice(0).map(([, marker, , pending]) => [marker, pending]);
  const ended = { ...heldRow, state: "stopped", runner: null, endedAt: 1_000 };
  frame.view = { ...question, state: "idle", pending: { kind: "stopped", pause: "question" } };
  assert.equal(await waits.tell(ended), true);
  assert.deepEqual(said(), [["paused:1970-01-01T00:00:01.000Z", { kind: "stopped", pause: "question" }]]);
  frame.view = { ...frame.view, pending: { kind: "stopped" } };
  assert.equal(await waits.tell(ended), true);
  assert.deepEqual(said(), [["stopped:1970-01-01T00:00:01.000Z", { kind: "stopped" }]]);
});

test("a turn that broke off, read before the run's own end, is told once, by its name, as that end is in; a parked run's unnamed wait is told", async () => {
  const { waits, frame, listeners, deliveries } = watchClaim();
  listeners.add("hook");
  const said = () => deliveries.splice(0).map(([, marker, , pending]) => [marker, pending]);
  frame.view = { ...question, state: "idle", pending: null };
  // The row as it was read before a runner took the run, and under its claim.
  for (const row of [{ ...heldRow, runner: null }, heldRow]) assert.equal(await waits.tell(row), true);
  assert.deepEqual(said(), []);
  frame.view = { ...frame.view, pending: { kind: "stopped", broke_off: true } };
  assert.equal(await waits.tell({ ...heldRow, state: "stopped", runner: null, endedAt: 1_000 }), true);
  assert.deepEqual(said(), [["stopped:1970-01-01T00:00:01.000Z", { kind: "stopped", broke_off: true }]]);
  frame.view = { ...question, state: "idle", pending: null };
  assert.equal(await waits.tell({ ...heldRow, state: "parked", runner: null, epoch: 9 }), true);
  assert.deepEqual(said(), [["ask-1", undefined]]);
});

test("a browser handover uses the time it was asked even if the timeline still shows an earlier question", async () => {
  const { poll, frame, listeners, deliveries } = watchClaim();
  const browser = { ...heldRow, summary: "Waiting for you in the browser" };
  frame.view = {
    ...question,
    pending: { kind: "browser", asked_at: "2026-11-08T05:00:00.000Z", id: "open-browser" },
  };
  listeners.add("chat");
  await poll(0, [browser]);
  frame.view = { ...frame.view, pending: { ...frame.view.pending, asked_at: "2026-11-08T05:00:04.000Z" } };
  await poll(5_000, [browser]);
  const notice = { ...firstNotice, pending: { kind: "browser" } };
  assert.deepEqual(deliveries, [
    ["chat", "browser:2026-11-08T05:00:00.000Z", notice, { kind: "browser" }],
    ["chat", "browser:2026-11-08T05:00:04.000Z", notice, { kind: "browser" }],
  ]);
});

test("discovery rotates 40 cold runs through 16, 16 and 8 pages and waits for each interval", async () => {
  const { store, scans } = history([]);
  const { poll, listeners, reads } = watchClaim(store);
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...heldRow, id: String(i), summary: "Working" }));
  await poll(0, rows);
  assert.deepEqual([reads.length, scans.length], [0, 0]);
  listeners.add("hook");
  for (const [at, count] of [[250, 16], [500, 32], [750, 40], [5_249, 40], [5_250, 56]]) {
    await poll(at, rows);
    assert.equal(scans.length, count);
  }
  assert.equal(new Set(scans.slice(0, 40).map(([id]) => id)).size, 40);
  assert.deepEqual(reads, Array(5).fill(["list"]));
});

test("the journal cursor retries a failed page and never publishes an ask before reaching its answer", async () => {
  const entries = [asked(2), ...Array.from({ length: 127 }, (_, i) => ({ id: i + 3, kind: "usage" }))];
  const { store, scans } = history([...entries, asked(130, "a", { answered: true })]);
  const { poll, listeners, deliveries, retries } = watchClaim(store);
  const rows = [{ ...heldRow, summary: null }];
  listeners.add("hook");
  await poll(0, rows);
  store.fail = true;
  await poll(250, rows);
  assert.deepEqual(retries, [["unread", "room", "unreadable"], ["left", "room"]]);
  store.fail = false;
  await poll(500, rows);
  assert.deepEqual(scans, [["room", 0], ["room", 130], ["room", 130]]);
  assert.deepEqual(deliveries, []);
});

test("discovery finds an older open question, then a second ask in the same epoch and forgets a released claim", async () => {
  const entries = [asked(2), ...Array.from({ length: 128 }, (_, i) => ({ id: i + 3, kind: "usage" }))];
  const { store, scans } = history(entries);
  const { poll, listeners, frame, deliveries } = watchClaim(store);
  const rows = [{ ...heldRow, summary: null }];
  listeners.add("hook");
  await poll(0, rows);
  await poll(250, rows);
  entries.push({ id: 131, kind: "pi.user" }, asked(132, "b"), asked(133, "a", { answered: true }));
  frame.rows = [{ id: "ask-2", kind: "waiting" }];
  await poll(5_250, rows);
  assert.deepEqual(deliveries.map(([, marker]) => marker), ["ask-1", "ask-2"]);
  await poll(5_500, []);
  await poll(5_750, [{ ...heldRow, epoch: 8 }]);
  assert.deepEqual(scans.map(([, from]) => from), [0, 130, 131, 0]);
});

test("a queued hand-back, an answer or expiry closes only the matching handover", async () => {
  const open = { id: 2, kind: "agent.handover", data: { state: "waiting", id: "one", expires_at: "1970-01-01T00:00:01.000Z" } };
  for (const [id, at, answered, count] of [["other", 999, false, 1], ["one", 999, false, 0], ["other", 1_000, false, 0], ["other", 0, true, 0]]) {
    const { store } = history(answered ? [open, { ...open, id: 3, data: { id: "one", state: "done" } }] : [open]);
    store.commands = async () => [{ kind: "browser_hand_back", body: { ask: id, outcome: "done" } }];
    const { poll, listeners, frame, deliveries } = watchClaim(store);
    frame.view = { ...question, pending: { kind: "browser", asked_at: "1970-01-01T00:00:00.000Z" } };
    listeners.add("chat");
    await poll(at, [{ ...heldRow, summary: count ? null : "Waiting for you in the browser" }]);
    assert.equal(deliveries.length, count);
  }
});

test("discovery finds a question at entry 129 on the next poll", async () => {
  const entries = Array.from({ length: 128 }, (_, i) => ({ id: i + 1, kind: "usage" }));
  const { store, scans } = history([...entries, asked(129)]);
  const { poll, listeners, deliveries } = watchClaim(store);
  listeners.add("hook");
  const rows = [{ ...heldRow, summary: null }];
  await poll(0, rows);
  assert.deepEqual(deliveries, []);
  await poll(250, rows);
  assert.deepEqual(scans, [["room", 0], ["room", 129]]);
  assert.deepEqual(deliveries, [["hook", "ask-1", firstNotice, { kind: "question" }]]);
});

test("discovery serves both pages of 40 cold runs even with a full poll of new arrivals every tick", async () => {
  const entries = Array.from({ length: 128 }, (_, i) => ({ id: i + 1, kind: "usage" }));
  const { store, scans } = history([...entries, asked(129)]);
  const { poll, listeners, deliveries } = watchClaim(store);
  listeners.add("hook");
  const group = (prefix, size) => Array.from({ length: size }, (_, i) => ({ ...heldRow, id: prefix + i, summary: null }));
  const cold = group("cold-", 40);
  const rows = [...cold];
  for (let tick = 0; tick < 7; tick++) {
    if (tick) rows.unshift(...group(`new-${tick}-`, 16));
    await poll(tick * 250, rows);
    assert.equal(scans.length, (tick + 1) * 16);
    if (tick === 2) assert.deepEqual(scans.slice(0, 40).map(([id]) => id), cold.map((row) => row.id));
    if (tick === 5) assert.equal(deliveries.filter(([, , notice]) => notice.run_id.startsWith("cold-")).length, 32);
  }
  const told = deliveries.map(([, , notice]) => notice.run_id).filter((id) => id.startsWith("cold-"));
  assert.deepEqual(told, cold.map((row) => row.id));
});

test("a visible question last among 40 cold runs reaches the hook on the first poll", async () => {
  const { store, scans } = history([asked(2)], "room");
  const { poll, listeners, deliveries } = watchClaim(store);
  const busy = Array.from({ length: 39 }, (_, i) => ({ ...heldRow, id: String(i), summary: "Working" }));
  listeners.add("hook");
  const rows = [...busy, heldRow];
  await poll(0, rows);
  assert.deepEqual(deliveries, [["hook", "ask-1", firstNotice, { kind: "question" }]]);
  assert.ok(scans.length <= 16);
  await poll(250, rows);
  await poll(500, rows);
  assert.equal(deliveries.length, 1);
});

test("a run whose read is late or refused holds back no other: another run's end is told meanwhile, and its own wait once it can be read", async (t) => {
  const were = { ...lateReads };
  t.after(() => Object.assign(lateReads, were));
  lateReads.ms = 20;
  let now = 1_000;
  let reads = 0;
  let answer;
  const told = [];
  const waits = new Waits({
    store: history([]).store, now: () => now, rereadMs: 5_000, shadow: () => false, unread: () => {},
    view: () => (reads++, new Promise((resolve, reject) => { answer = { resolve, reject }; })),
    timeline: async (id) => [{ id: `${id}:ask-1`, kind: "waiting" }],
    agentName: async (id) => id,
    subscribers: [{ hears: () => true, tell: (notice) => void told.push(`wait ${notice.run_id}`) }],
    toldAll: async (_id, calls) => { for (const call of calls) await call(); return true; },
  });
  const row = { id: "stuck", agentId: "desk", state: "parked", epoch: 1, runner: null, summary: null, endedAt: null };
  let pages = [[{ id: "stuck", state: "parked", runner: null }, { id: "other", state: "ended", runner: null }]];
  const feed = createRunChangeFeed({
    store: { runs: { changesHead: async () => undefined, list: async () => [], changedSince: async () => ({ changes: pages.shift() ?? [], next: undefined }) } },
    webhooks: { catchUp: async () => [] }, slack: { catchUp: async () => [] },
    notices: {
      final: (change) => change.state === "ended", tellEnd: async (id) => (told.push(`end ${id}`), true),
      tellLetGo: () => waits.tell(row).catch(() => false), letGo: () => false, stopRow: () => false, waits: { readHeld: async () => {} }, sayUnread: () => {},
    },
    watchStartedProcesses: async () => {}, closing: () => false, log: undefined,
  });
  t.after(() => feed.stop());
  const until = async (made, what) => {
    for (const end = Date.now() + 10_000; !made(); await new Promise((resolve) => setTimeout(resolve, 10))) assert.ok(Date.now() < end, what);
  };
  feed.follow();
  await until(() => told.includes("end other"), "the other run's end is told while the first one's read is under way");
  assert.deepEqual([told, reads], [["end other"], 1]);
  // Refused at last: it is left alone for a while, and the ends after it are told.
  answer.reject(new RowCutUnserved("a test's refusal"));
  pages = [[{ id: "third", state: "ended", runner: null }]];
  await until(() => told.includes("end third"), "a later end is told while it stays refused");
  assert.equal(await waits.tell(row), false);
  assert.equal(reads, 1, "not read again before its time");
  // Its time come, a late read that succeeds is not told from: the next one is, once.
  now += lateReads.againMs;
  await until(() => reads === 2, "read again");
  await new Promise((resolve) => setTimeout(resolve, 60));
  const view = { status: "input_required", state: "waiting", pending: { kind: "question" }, title: "stuck" };
  answer.resolve(view);
  lateReads.ms = 5_000;
  await until(() => reads === 3, "read afresh");
  assert.deepEqual(told, ["end other", "end third"]);
  answer.resolve(view);
  await until(() => told.length === 3, "told");
  assert.equal(await waits.tell(row), true);
  assert.deepEqual([told, reads], [["end other", "end third", "wait stuck"], 3]);
});

test("an end whose read is late holds back no other, and is told once from what that read made", async (t) => {
  const were = { ...lateReads };
  t.after(() => Object.assign(lateReads, were));
  lateReads.ms = 20;
  const sent = [];
  const reads = {};
  let answer;
  const quiet = { emit: async () => undefined, hears: () => false };
  const notices = createRunNotices({
    store: { runs: { get: async (id) => ({ id, agentId: "desk", state: "ended", epoch: 1, runner: null, labels: {}, endedAt: 1_000 }) }, agents: { get: async () => undefined } },
    webhooks: { ...quiet, emit: async (type, notice) => void sent.push(`${type} ${notice.run_id}`) }, slack: quiet, log: (line) => assert.fail(line),
    summary: (id) => {
      reads[id] = (reads[id] ?? 0) + 1;
      const summary = { run_id: id, agent_id: "desk", status: "completed", title: id, ended_at: new Date(1_000).toISOString() };
      return id === "stuck" ? new Promise((resolve) => { answer = () => resolve(summary); }) : Promise.resolve(summary);
    },
    view: async () => undefined, timeline: async () => undefined, computer: async () => undefined, endComputer: async () => undefined, rereadMs: 5_000,
  });
  assert.equal(await notices.tellEnd("stuck"), false);
  assert.equal(await notices.tellEnd("stuck"), false, "still under way");
  assert.equal(await notices.tellEnd("other"), true);
  assert.deepEqual(sent, ["run.ended other"]);
  answer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await notices.tellEnd("stuck"), true);
  assert.deepEqual([sent, reads], [["run.ended other", "run.ended stuck"], { stuck: 1, other: 1 }]);
});

test("a run that goes on between the read of its row and of its view is told as no end, nor its computer as released; its later end is told, once", async () => {
  const sent = [];
  const over = (epoch, endedAt) => ({ row: { state: "ended", epoch, endedAt }, status: "completed" });
  const works = { row: { state: "running", epoch: 2, endedAt: null }, status: "working" };
  let is = over(1, 1_000);
  // What happens once the row was read, before the view is.
  let between = () => { is = works; };
  const quiet = { emit: async () => undefined, hears: () => false };
  const notices = createRunNotices({
    store: { runs: { get: async (id) => ({ id, agentId: "desk", runner: null, labels: { [COMPUTER_LABEL.key]: COMPUTER_LABEL.value }, ...is.row }) }, agents: { get: async () => undefined } },
    webhooks: { hears: () => true, emitComputer: async (type, body, at) => void sent.push(`${type} ${body.id} ${at}`), emit: async (type, notice, marker) => void sent.push(`${type} ${notice.status} ${marker}`) }, slack: quiet, push: quiet, log: (line) => assert.fail(line),
    starter: { awaits: async () => true, tell: async (notice, marker) => void sent.push(`starter ${notice.status} ${marker}`) },
    summary: async (id) => (between(), { run_id: id, agent_id: "desk", status: is.status, title: id }),
    view: async () => undefined, timeline: async () => undefined, computer: async () => ({}), endComputer: async (run) => ({ processes: [], released: { id: run.run_id } }), rereadMs: 5_000,
  });
  assert.equal(await notices.tellEnd("moved"), false, "left for the next round");
  is = over(1, 1_000);
  assert.equal(await notices.tellStarter("moved"), false, "and so after a restart");
  between = () => {};
  assert.equal(await notices.tellEnd("moved"), true, "it works: nothing to tell");
  assert.deepEqual(sent, []);
  is = over(2, 2_000);
  for (let n = 0; n < 2; n++) assert.equal(await notices.tellEnd("moved"), true);
  assert.deepEqual([...new Set(sent)], [`computer.released moved ${new Date(2_000).toISOString()}`, `run.ended completed ${new Date(2_000).toISOString()}`, `starter completed ${new Date(2_000).toISOString()}`]);
  assert.equal(sent.filter((line) => !line.startsWith("computer.")).length, 2, "once");
});

test("A stopped run that is cancelled is told as one end.", async () => {
  const sent = [];
  const stopped = { agentId: "desk", state: "stopped", outcome: "stopped", importedFrom: null, epoch: 1, runner: null, labels: {}, endedAt: 1_000 };
  let row = stopped;
  const view = async (id) => id === "waiting" ? { status: "input_required", state: "idle", pending: { kind: "stopped" } } : { status: "cancelled" };
  const subscriber = (name) => ({
    hears: () => true,
    emit: async (type, run, marker) => void sent.push([name, type, run.status, marker]),
  });
  const notices = createRunNotices({
    store: { runs: { get: async (id) => ({ id, ...row }) }, agents: { get: async () => undefined } },
    webhooks: subscriber("webhook"), slack: subscriber("slack"), push: { hears: () => false },
    starter: { tell: async (run, marker, wait) => void sent.push(["starter", wait ?? "end", run.status, marker]) },
    summary: async (id) => {
      if (id === "between") row = { ...stopped, outcome: "cancelled", endedAt: 2_000 };
      return view(id);
    },
    view, timeline: async () => [], log: (line) => assert.fail(line), rereadMs: 5_000,
  });
  const end = (marker) => [
    ["webhook", "run.ended", "cancelled", marker],
    ["slack", "run.ended", "cancelled", marker],
    ["starter", "end", "cancelled", marker],
  ];
  const at = new Date(1_000).toISOString();
  assert.equal(await notices.tellEnd("in-turn"), true);
  assert.deepEqual(sent, end(at));
  assert.equal(await notices.tellEnd("in-turn"), true);
  assert.deepEqual(sent.splice(0), end(at));

  assert.equal(await notices.tellEnd("waiting"), true);
  assert.deepEqual(sent.splice(0), [
    ["webhook", "run.needs_input", "input_required", `stopped:${at}`],
    ["slack", "run.needs_input", "input_required", `stopped:${at}`],
    ["starter", "stopped", "input_required", `stopped:${at}`],
  ]);

  const told = await notices.tellEnd("between");
  assert.deepEqual(sent, []);
  assert.equal(told, false);
  assert.equal(await notices.tellEnd("between"), true);
  assert.deepEqual(sent, end(new Date(2_000).toISOString()));
  assert.equal(await notices.tellEnd("between"), true);
  assert.deepEqual(sent, end(new Date(2_000).toISOString()));
});

test("a question the run was paused at reaches a person as that question, once, and its host as the pause; a phone's message queued before the pause is still sent", async () => {
  const sent = [];
  const ask = { question: "Which region?", asked_at: "2026-12-06T00:00:05.000Z" };
  const rows = [{ id: "asked:waiting", kind: "waiting" }];
  let row = { state: "parked", endedAt: null, epoch: 1 };
  let view = { status: "input_required", state: "waiting", pending: { kind: "question", ...ask } };
  const once = (to) => (sent.includes(to) ? undefined : void sent.push(to));
  const quiet = { hears: () => false };
  const notices = createRunNotices({
    store: { runs: { get: async (id) => ({ id, agentId: "desk", runner: null, labels: {}, ...row }) }, agents: { get: async () => undefined } },
    webhooks: { hears: () => true, emit: async (_type, notice, marker) => once(`host ${notice.pending.kind} ${marker}`) },
    slack: { ...quiet, hears: () => true, emit: async (_type, notice, marker) => once(`slack ${notice.pending.kind} ${marker}`) },
    push: { hears: () => true, emit: async (notice, wait, marker) => once(`phone ${notice.pending.kind} ${wait.kind} ${marker}`) },
    log: (line) => assert.fail(line), summary: async () => undefined, view: async () => view, timeline: async () => rows,
    computer: async () => undefined, endComputer: async () => undefined, rereadMs: 5_000,
  });
  const tell = () => notices.tellWait({ id: "run-1", agentId: "desk", runner: null, labels: {}, summary: null, ...row });
  await tell();
  const open = ["host question asked:waiting", "slack question asked:waiting", "phone question question asked:waiting"];
  assert.deepEqual(sent, open);
  const before = await notices.asking("run-1");
  row = { state: "stopped", endedAt: 7_000, epoch: 1 };
  view = { status: "input_required", state: "idle", pending: { kind: "stopped", pause: "question", ...ask } };
  await tell();
  assert.deepEqual(sent, [...open, `host stopped paused:${new Date(7_000).toISOString()}`], "nobody is asked twice");
  assert.deepEqual([before, await notices.asking("run-1")], [{ marker: "asked:waiting", askedAt: ask.asked_at }, before]);
  // Paused before anybody was told: the person hears of the question all the same.
  sent.length = 0;
  await notices.tellWait({ id: "run-1", agentId: "desk", runner: null, labels: {}, summary: null, ...row, epoch: 2 });
  assert.deepEqual(sent.slice(1), open.slice(1));
  view = { ...view, pending: { kind: "stopped" } };
  assert.equal(await notices.asking("run-1"), undefined, "stopped for good, it asks nobody");
});

test("no end is told with a status that is none: it is said once, tried again, and told once its view says the end", async () => {
  const [sent, said] = [[], []];
  let status = "queued";
  const quiet = { emit: async () => undefined, hears: () => false };
  const notices = createRunNotices({
    store: { runs: { get: async (id) => ({ id, agentId: "desk", state: "ended", epoch: 1, runner: null, labels: {}, endedAt: 1_000 }) }, agents: { get: async () => undefined } },
    webhooks: { ...quiet, emit: async (type, notice) => void sent.push(`${type} ${notice.status}`) }, slack: quiet, push: quiet, log: (line) => said.push(line),
    summary: async (id) => ({ run_id: id, agent_id: "desk", status, title: id }),
    view: async () => undefined, timeline: async () => undefined, computer: async () => undefined, endComputer: async () => undefined, rereadMs: 5_000,
  });
  for (let n = 0; n < 2; n++) assert.equal(await notices.tellEnd("stands"), false);
  assert.deepEqual([sent, said.length], [[], 1]);
  assert.match(said[0], /run_notice_unread.*its view that it is queued/);
  status = "failed";
  assert.equal(await notices.tellEnd("stands"), true);
  assert.deepEqual(sent, ["run.ended failed"]);
});

test("a run whose read always takes longer than the follower stands at it is answered in the end", async (t) => {
  const were = { ...lateReads };
  t.after(() => Object.assign(lateReads, were));
  lateReads.ms = 1;
  const late = new LateReads((_id, error) => assert.fail(error));
  let asked = 0, got;
  for (const end = Date.now() + 10_000; got === undefined; await new Promise((resolve) => setTimeout(resolve, 5))) {
    assert.ok(Date.now() < end, "never answered");
    got = await late.of("slow", () => (asked++, new Promise((resolve) => setTimeout(() => resolve("read"), 40)))).catch(() => undefined);
  }
  assert.equal(got, "read");
  assert.ok(asked > 1, "late at first");
});

test("at most four late reads go on by themselves, waits and ends together: at a fifth the follower stands until one of them ends", { timeout: 60_000 }, async (t) => {
  const were = { ...lateReads };
  t.after(() => Object.assign(lateReads, were));
  assert.equal(lateReads.most, 4);
  lateReads.ms = 10;
  const [waits, ends] = [new LateReads(() => {}), new LateReads(() => {})];
  const reads = new Map();
  const ask = (of, id) => of.of(id, () => new Promise((resolve, reject) => reads.set(id, { resolve, reject })), "ended").then((value) => value, (error) => error.constructor.name);
  const stands = (asked) => Promise.race([asked.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 100))]);
  t.after(() => { for (const { resolve } of reads.values()) resolve(); });
  for (const [of, id] of [[waits, "a"], [ends, "b"], [waits, "c"], [ends, "d"]]) assert.equal(await ask(of, id), "ReadLater");
  // A fifth is stood at; once one of the four ends, by a refusal here, it goes on by itself in that one's place.
  const fifth = ask(ends, "e");
  assert.equal(await stands(fifth), true);
  reads.get("a").reject(new RowCutUnserved("a test's refusal"));
  assert.equal(await fifth, "ReadLater");
  // The four are full again: the next is stood at too, and is answered by its own read, no place taken.
  const sixth = ask(waits, "f");
  assert.equal(await stands(sixth), true);
  reads.get("f").resolve("read");
  assert.equal(await sixth, "read");
  const seventh = ask(waits, "g");
  assert.equal(await stands(seventh), true);
  reads.get("b").resolve("late");
  assert.equal(await seventh, "ReadLater");
  assert.equal(await ask(ends, "b"), "late", "none is dropped");
});
