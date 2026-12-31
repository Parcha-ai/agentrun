import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createTurnMessages as turnMessages } from "../dist/runner/loop/turn-messages.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { stores, queue, until, STEADY_LEASE, commandRow } from "./runner-support.mjs";
import { claudeAgentSpec, closeOpenSessions } from "./conformance-claude-agent.mjs";
import { closeOpenSessions as closeCodexSessions, codexSpec, scriptedResponses } from "./conformance-codex.mjs";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { quiet } from "../dist/runner/loop.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalRecords } from "../dist/runner/journal-reader.js";

/** A claim in which no message was stopped (createTurnMessages' stopIfStopped). */
const createTurnMessages = (live) => {
  for (const [name, one] of Object.entries({ stopIfStopped: () => undefined, stopKept: () => false, begun() {}, escape: async () => {} })) live[name] ??= one;
  return turnMessages(live);
};

const id = "agentrun:command:7";
const other = "agentrun:command:8";
const origin = { kind: "trigger", trigger_id: "t", source: "webhook", owner: false };
const end = { status: "completed" };
const gate = { expect: () => Promise.resolve() };
const session = { async steer() {}, turnEnd: async () => end };

function place(claim, steered, request = id, on = session, by) {
  return claim.steerCli(on, { steered }, gate, 7, "check", request, by);
}

for (const [by, kind, wrong] of [
  [undefined, "agentrun.message", "agentrun.input"],
  [origin, "agentrun.input", "agentrun.message"],
]) {
  test("a CLI take needs the exact request id on " + kind, async () => {
    const entry = (kind, requestId) => ({ type: "entry", value: { id: 19, kind, data: { requestId } } });
    const misses = [entry(wrong, "7"), entry(kind, 7), entry(kind, other)];
    const captured = { expect(match, patch) {
      assert.deepEqual(patch, { take: [7] });
      assert.equal(match([misses]), undefined);
      assert.deepEqual(match([misses, [entry(kind, "7")]]), { index: 1, id: 19 });
      return Promise.resolve();
    } };
    const claim = createTurnMessages({});
    const placed = await claim.steerCli(session, { steered: assert.fail }, captured, 7, "check", "7", by);
    assert.deepEqual(placed, { taken: true });
  });
}

test("the model can take a steer during placement, but recording waits for the live hook", async () => {
  const log = [];
  const sent = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const live = { specNow: { hooks: { afterSteerPlaced: assert.fail } } };
  const claim = createTurnMessages(live);
  const captured = { async expect() { log.push("expect"); throw new Error("sealed"); } };
  const record = { async steered(...args) { log.push(["record", ...args]); } };
  const on = {
    steer(...args) {
      assert.equal(this, on);
      log.push(["steer", ...args]);
      claim.tookNow([id]);
      return sent.promise;
    },
  };
  const pending = claim.steerCli(on, record, captured, 7, "check", id, origin);
  assert.deepEqual(log, ["expect", ["steer", "check", id, "steer", { origin }]]);
  Object.assign(live, { session, gate, cliRecord: { steered: assert.fail } });
  live.specNow = { hooks: { afterSteerPlaced() { log.push("hook"); return resume.promise; } } };
  sent.resolve();
  await drain();
  assert.deepEqual(log.slice(2), ["hook"]);
  assert.deepEqual(claim.steeredIn, []);
  resume.resolve();
  assert.deepEqual(await pending, { taken: true });
  assert.deepEqual(log.slice(2), ["hook", ["record", "check", id, origin]]);
  assert.deepEqual(claim.steeredIn, [id]);
});

test("a request takes the messages the conversation held as it was made, and only as it leaves", async () => {
  const claim = createTurnMessages({});
  const taken = [];
  const hand = (one) => place(claim, async () => { taken.push(one); }, one);
  await hand("before");
  // The session's word can come after the request that holds the message.
  const refused = claim.requestMade({});
  claim.sessionTook(["before"]);
  refused();
  await drain();
  assert.deepEqual(taken, [], "a request that never leaves takes none");
  const first = claim.requestMade({});
  await hand("behind");
  claim.sessionTook(["behind"], true);
  claim.takenAt("asked");
  first();
  await drain();
  assert.deepEqual(taken, ["before"]);
  const second = claim.requestMade({});
  claim.takenAt("asked");
  second();
  await drain();
  assert.deepEqual(taken, ["before", "behind"]);
});

test("a request of a sub-agent, or another of the run's own, that leaves while one waits takes none of what that one holds", async () => {
  const claim = createTurnMessages({ cliRecord: {} });
  const taken = [];
  // Each is told apart by its signal, on a copy of it too.
  const [own, later, child] = [{}, {}, { conversation: "helper" }].map((one) => ({ ...one, signal: new AbortController().signal }));
  const leaves = async (request) => { claim.takenAt("asked", false, { ...request }); await drain(); return taken; };
  await place(claim, async () => { taken.push("held"); }, "held");
  claim.sessionTook(["held"]);
  claim.requestMade(own);
  claim.requestMade(child);
  assert.deepEqual(await leaves(child), []);
  await place(claim, async () => { taken.push("next"); }, "next");
  claim.sessionTook(["next"], true);
  claim.requestMade(later);
  assert.deepEqual(await leaves(own), ["held"]);
  assert.deepEqual(await leaves(later), ["held", "next"]);
});

test("a batch wakes all waiters in receipt order and duplicates never repeat a write", async () => {
  const claim = createTurnMessages({});
  const writes = [];
  const note = word => async () => { writes.push(word); };
  for (const word of ["first", "second"]) await place(claim, note(word));
  await place(claim, note("other"), other);
  assert.deepEqual(claim.steeredIn, [id, id, other]);
  assert.deepEqual(writes, []);
  claim.tookNow([other, id, id]);
  claim.tookNow([id]);
  assert.deepEqual(writes, []);
  await drain();
  assert.deepEqual(writes, ["other", "first", "second"]);
  await place(claim, note("already taken"));
  assert.deepEqual(writes, ["other", "first", "second", "already taken"]);
});

test("a pass rebind preserves the queues and receipts without leaking to another claim", async () => {
  const live = { session };
  const one = createTurnMessages(live);
  const two = createTurnMessages(live);
  const { afterTurn, steeredIn } = one;
  const log = [];
  afterTurn.push({ requestId: other });
  one.tookNow([other]);
  await place(one, async () => { log.push("one"); });
  Object.assign(live, { session: { ...session }, specNow: {} });
  assert.equal(one.afterTurn, afterTurn);
  assert.equal(one.steeredIn, steeredIn);
  assert.deepEqual(one.afterTurn, [{ requestId: other }]);
  assert.deepEqual(two.afterTurn, []);
  assert.deepEqual(two.steeredIn, []);
  assert.equal(await two.cliSteerAnswered({ turnEnd: session.turnEnd, steer: assert.fail }, id), end);
  await place(two, async () => { log.push("two"); }, other);
  await place(one, async () => { log.push("known"); }, other);
  one.tookNow([id]);
  await drain();
  assert.deepEqual(log, ["known", "one"]);
  await one.cliSteerAnswered({ turnEnd: session.turnEnd, steer: assert.fail }, id);
  two.tookNow([other]);
  await drain();
  assert.deepEqual(log, ["known", "one", "two"]);
});

test("a missed steer is re-placed with its origin and retained if the turn ends without receipt", async () => {
  const claim = createTurnMessages({});
  const calls = [];
  const on = {
    async steer(...args) { calls.push(args); },
    async turnEnd() { calls.push("end"); return end; },
  };
  await place(claim, assert.fail, id, session, origin);
  for (let i = 0; i < 2; ++i) assert.equal(await claim.cliSteerAnswered(on, id), end);
  const retry = ["check", id, "steer", { origin }];
  assert.deepEqual(calls, [retry, "end", retry, "end"]);
});

for (const [name, by, has, want] of [
  ["a person's message it never read starts the recovery of that turn", undefined, false, ["placed", "recovered"]],
  ["a person's message it turns out to have read starts nothing", undefined, true, ["placed"]],
  ["the runner's own text starts no recovery", { kind: "server" }, false, ["placed"]],
]) {
  test("after a stop that left the model's turn open, " + name, async () => {
    const claim = createTurnMessages({});
    await place(claim, async () => {}, id, session, by);
    const calls = [];
    const on = {
      state: "open_turn",
      async steer() { calls.push("placed"); if (has) claim.tookNow([id]); },
      async recover() { calls.push("recovered"); on.state = "idle"; claim.tookNow([id]); },
      turnEnd: async () => end,
    };
    assert.equal(claim.steerAfterStop(), id);
    assert.equal(await claim.cliSteerAnswered(on, id), end);
    assert.deepEqual(calls, want);
  });
}

test("a message that comes once a person's stop cut the turn, theirs or another's, is not handed over, and is kept for a turn of its own; an answer is handed over", async () => {
  const [steered, kept] = [[], []];
  const on = { ...session, async stopUnread() {}, async steer(text) { steered.push(text); } };
  const claim = createTurnMessages({ gate, session: on, escaped: true, async flush() {} });
  const next = (text) => () => (kept.push(text), { taken: true });
  const record = { async steered() {} };
  assert.deepEqual(await claim.steerCli(on, record, gate, 7, "mine", id, undefined, undefined, false, undefined, false, next("mine")), { taken: true });
  assert.deepEqual([steered, kept, claim.steeredIn, claim.takenAt("stopped", true)], [[], ["mine"], [], []]);
  await claim.steerCli(on, record, gate, 8, "an answer", other, undefined, undefined, false, undefined, true, next("an answer"));
  assert.deepEqual(await claim.steerCli(on, record, gate, 9, "a worker's", "9", origin, undefined, false, undefined, false, next("a worker's")), { taken: true });
  assert.deepEqual(await claim.steerCli(on, record, gate, undefined, "the runner's", "10", origin, undefined, false, undefined, false, next("the runner's")), { taken: true });
  assert.deepEqual([steered, kept], [["an answer"], ["mine", "a worker's", "the runner's"]]);
});

test("a person's stop while the runner's own word is on its way to be placed: the word goes into no turn, and is the next one, once", async () => {
  const [steered, kept] = [[], []];
  const on = { ...session, async stopUnread() {}, async steer(text) { steered.push(text); } };
  const live = { gate, session: on, escaped: false, async flush() {} };
  const claim = createTurnMessages(live);
  let go;
  const placing = claim.steerCli(on, { async steered() {} }, gate, undefined, "the runner's", "10", origin, undefined, false, (attempt) => new Promise((resolve) => (go = () => resolve(attempt()))), false, () => (kept.push("the runner's"), { taken: true }));
  live.escaped = true;
  go();
  assert.deepEqual([await placing, steered, kept, claim.steeredIn], [{ taken: true }, [], ["the runner's"], []]);
});

/** A message placed in a turn whose session has it in the conversation, and what of it is known: the texts on the record,
 *  the turns sent of their own, and the messages waiting. */
async function inConversation(by, { said = true } = {}) {
  const [written, sent] = [[], []];
  const on = { ...session, state: "open_turn", async send(text, { id: under }) { sent.push([text, under]); }, async recover() { assert.fail("the stopped turn never goes on"); } };
  const claim = createTurnMessages({ gate, session: on, async flush() {}, cliRecord: { async sending() { return false; }, async message(text) { written.push(text); } } });
  await place(claim, async (text) => { written.push(text); }, id, on, by);
  if (said) claim.sessionTook([id]);
  await drain();
  return { claim, on, written, sent };
}

test("a message in the conversation is taken as the next request leaves, the turn's first or a later one, never by the words of an answer asked for before it", async () => {
  const { claim, written } = await inConversation();
  assert.deepEqual(written, [], "no request carried it yet");
  claim.takenAt("asked");
  await drain();
  assert.deepEqual(written, ["check"]);
  assert.deepEqual(claim.stopLeaves(), []);
  assert.deepEqual(claim.takenAt("stopped"), [], "a stop from here on is its turn's");
  assert.equal(claim.steerAfterStop(), undefined);
  claim.takenAt("asked");
  await place(claim, async (text) => { written.push(text); }, other);
  claim.sessionTook([other]);
  claim.takenAt("answers");
  await drain();
  assert.deepEqual(written, ["check"], "no request carried the second yet");
  claim.takenAt("asked");
  await drain();
  assert.deepEqual(written, ["check", "check"]);
});

test("a message the session has after a request left with it is taken at once, and a stop in between gives one no request carried back", async () => {
  const { claim, written } = await inConversation();
  claim.takenAt("asked");
  await place(claim, async (text) => { written.push(text); }, other);
  claim.takenAt("asked");
  claim.sessionTook([other]);
  await drain();
  assert.deepEqual(written, ["check", "check"]);
  const last = "33333333-3333-4333-8333-333333333333";
  await place(claim, async (text) => { written.push(text); }, last);
  claim.sessionTook([last]);
  assert.deepEqual(claim.takenAt("stopped", true), [last]);
  await drain();
  assert.deepEqual(written, ["check", "check"]);
});

test("a stop before any request gives a person's message back: it is a turn of its own, once", async () => {
  const { claim, on, written, sent } = await inConversation();
  assert.deepEqual(claim.takenAt("stopped"), [id]);
  assert.deepEqual(written, []);
  assert.equal(claim.steerAfterStop(), id);
  assert.equal(await claim.cliSteerAnswered(on, id), end);
  assert.deepEqual([sent, written], [[["check", id]], ["check"]]);
  assert.equal(claim.steerAfterStop(), undefined);
});

for (const [whose, by] of [["a trigger's or a team's", origin], ["the runner's own", { kind: "server" }]]) {
  test(`a stop before any request opens no turn for ${whose} message: it is on the record, in the conversation the next message goes on with`, async () => {
    const { claim, written, sent } = await inConversation(by);
    assert.deepEqual(claim.takenAt("stopped"), []);
    await drain();
    assert.deepEqual([written, sent], [["check"], []]);
    assert.equal(claim.steerAfterStop(), undefined);
  });
}

for (const [when, tell] of [
  ["right after the stop", async ({ claim }) => claim.sessionTook([id])],
  ["as it is placed again", async ({ claim, on }) => void (on.steer = async () => claim.sessionTook([id]))],
]) {
  test(`a session that says ${when} that it has the message of a turn stopped before any request: it is a turn of its own`, async () => {
    const all = await inConversation(undefined, { said: false });
    assert.deepEqual(all.claim.takenAt("stopped"), [id]);
    await tell(all);
    assert.equal(all.claim.steerAfterStop(), id);
    await all.claim.cliSteerAnswered(all.on, id);
    assert.deepEqual([all.sent, all.written], [[["check", id]], ["check"]]);
  });
}

test("a stop before any request of the turn that a message has of its own stops that message, and gives back the one behind it", async () => {
  const { claim, on } = await inConversation(undefined, { said: false });
  await place(claim, async () => {}, other, on);
  claim.takenAt("asked");
  claim.takenAt("over");
  let ends;
  Object.assign(on, { state: "idle", turnEnd: () => new Promise((resolve) => (ends = resolve)) });
  const its = claim.cliSteerAnswered(on, id);
  await drain();
  claim.sessionTook([id, other]);
  assert.deepEqual(claim.stopLeaves(), [other]);
  ends({ status: "interrupted" });
  await its;
  assert.deepEqual(claim.takenAt("stopped"), [other]);
  assert.equal(claim.steerAfterStop(), other);
});

test("a message its person stopped by itself stays stopped, also behind a turn stopped before any request", async () => {
  const { claim, on, written, sent } = await inConversation(undefined, { said: false });
  claim.takenAt("stopped");
  Object.assign(on, { stoppedUnread: () => true, steer: async () => claim.sessionTook([id]) });
  assert.equal(claim.steerAfterStop(), id);
  assert.equal(await claim.cliSteerAnswered(on, id), end);
  assert.deepEqual([sent, written], [[], ["check"]]);
});

test("a message the session took up before this claim handed it over is told apart once it is", async () => {
  for (const [by, given] of [[undefined, [["check", id]]], [origin, []]]) {
    const sent = [];
    const on = { ...session, async send(text, { id: under }) { sent.push([text, under]); } };
    const claim = createTurnMessages({ gate, session: on, async flush() {}, cliRecord: { async sending() { return false; }, async message() {} } });
    claim.sessionTook([id]);
    assert.deepEqual(claim.takenAt("stopped"), [id]);
    await place(claim, async () => {}, id, on, by);
    const next = claim.steerAfterStop();
    if (next) await claim.cliSteerAnswered(on, next);
    assert.deepEqual(sent, given);
  }
});

test("a run stopped while its unread message is placed again starts no turn for it", async () => {
  const live = { stopped: false };
  const claim = createTurnMessages(live);
  await place(claim, async () => {});
  const calls = [];
  const stopped = { status: "interrupted" };
  const on = { state: "open_turn", async steer() { calls.push("placed"); live.stopped = true; }, async recover() { calls.push("recovered"); }, turnEnd: async () => stopped };
  assert.equal(claim.steerAfterStop(), id);
  assert.equal(await claim.cliSteerAnswered(on, id), stopped);
  assert.deepEqual(calls, ["placed"]);
  assert.equal(claim.steerAfterStop(), undefined);
});

for (const [name, by, state, again] of [
  ["the runner's own text is not given back", { kind: "server" }, "open_turn", undefined],
  ["nor a message whose session holds no open turn", undefined, "idle", undefined],
]) {
  test("after another stop before the model read it, " + name, async () => {
    const claim = createTurnMessages({});
    await place(claim, async () => {}, id, session, by);
    const stopped = { status: "interrupted" };
    const on = { state: "open_turn", async steer() {}, async recover() {}, turnEnd: async () => ((on.state = state), stopped) };
    assert.equal(claim.steerAfterStop(), id);
    assert.equal(await claim.cliSteerAnswered(on, id), stopped);
    assert.equal(claim.steerAfterStop(), again);
  });
}

test("another stop before the model read them stops every message of that turn: withdrawn, then on the record, then the stop; one that came into it later is next", async () => {
  const log = [];
  const claim = createTurnMessages({ escape: async () => void log.push("stop") });
  const wrote = (what) => async () => void log.push(what);
  await place(claim, wrote("first"), "first");
  await place(claim, wrote("second"), "second");
  const on = {
    state: "open_turn", async steer() {}, turnEnd: async () => ({ status: "interrupted" }),
    async recover() { await place(claim, wrote("late"), "late"); },
    async stopUnread(ids) { log.push(["withdrawn", ...ids]); },
  };
  assert.equal(claim.steerAfterStop(), "first");
  assert.deepEqual(await claim.cliSteerAnswered(on, "first"), { status: "interrupted" });
  assert.deepEqual(log, [["withdrawn", "first", "second"], "first", "second", "stop"]);
  assert.equal(claim.steerAfterStop(), "late");
});

test("a stop kept for a message before its turn began stops it alone, and asks the model nothing", async () => {
  const log = [];
  const claim = createTurnMessages({ stopIfStopped: (one) => (one === "first" ? assert.fail : undefined) });
  await place(claim, async () => void log.push("first"), "first");
  await place(claim, async () => void log.push("second"), "second");
  const on = { state: "open_turn", async steer() {}, async interrupt() {}, recover: assert.fail, turnEnd: assert.fail, async stopUnread(ids) { log.push(["withdrawn", ...ids]); } };
  assert.equal(claim.steerAfterStop(), "first");
  assert.deepEqual(await claim.cliSteerAnswered(on, "first"), { status: "interrupted" });
  assert.deepEqual([log, claim.steerAfterStop()], [[["withdrawn", "first"], "first"], "second"]);
});

// The session withdraws those of them that its CLI never kept: the next message carries them, told as stopped.
for (const [status, told] of [["interrupted", [["ahead", "typed"]]], ["completed", []]]) {
  test("a turn of messages the model was to read that ends " + status + " tells its session of them: " + told.length, async () => {
    const withdrawn = [];
    const claim = createTurnMessages({ escape: assert.fail });
    await place(claim, async () => {}, "ahead");
    await place(claim, async () => {}, "typed");
    const on = { state: "open_turn", async steer() {}, turnEnd: async () => ({ status }), async recover() { claim.tookNow(["ahead", "typed"]); }, async stopUnread(ids) { withdrawn.push([...ids]); } };
    assert.equal(claim.steerAfterStop(), "ahead");
    assert.deepEqual(await claim.cliSteerAnswered(on, "ahead"), { status });
    assert.deepEqual(withdrawn, told);
  });
}

// Its stop came while the message ahead of it, sent without a terminal, was still unread too.
for (const [name, again, want, end] of [
  ["the turn that answers the one ahead goes without it, and it comes on the record after that one", false, [["withdrawn", "typed"], "recovered", "ahead", "typed"], { status: "completed" }],
  ["another stop before the model read the one ahead stops that one as well", true, [["withdrawn", "typed"], "recovered", ["withdrawn", "ahead", "typed"], "ahead", "typed", "stop"], { status: "interrupted" }],
]) {
  test("a stop kept for a message behind another: " + name, async () => {
    const log = [], stopped = new Set(["typed"]);
    const claim = createTurnMessages({ stopKept: (one) => stopped.has(one), begun: (one) => void stopped.delete(one), escape: async () => void log.push("stop") });
    await place(claim, async () => void log.push("ahead"), "ahead");
    await place(claim, async () => void log.push("typed"), "typed");
    const on = {
      state: "open_turn", async steer() {}, async interrupt() {}, turnEnd: async () => end,
      async recover() { log.push("recovered"); if (!again) claim.tookNow(["ahead"]); },
      async stopUnread(ids) { log.push(["withdrawn", ...ids]); },
    };
    assert.equal(claim.steerAfterStop(), "ahead");
    assert.deepEqual(await claim.cliSteerAnswered(on, "ahead"), end);
    await drain();
    assert.deepEqual(log, want);
    assert.deepEqual([claim.steerAfterStop(), [...stopped]], [undefined, []]);
  });
}

for (const during of [false, true]) {
  test("the answer waits for the write when receipt comes " + (during ? "as the turn ends" : "before the race"), async () => {
    const claim = createTurnMessages({});
    const write = Promise.withResolvers();
    const first = Promise.withResolvers();
    const calls = [];
    let ends = 0;
    const on = {
      async steer() { calls.push("retry"); },
      turnEnd() {
        calls.push("end");
        return ++ends === 1 ? first.promise : Promise.resolve(end);
      },
    };
    await place(claim, () => { calls.push("record"); return write.promise; });
    if (!during) claim.tookNow([id]);
    const answered = claim.cliSteerAnswered(on, id);
    answered.then(() => calls.push("answered"));
    await drain();
    if (during) {
      first.resolve({ status: "failed" });
      claim.tookNow([id]);
      await drain();
    }
    const before = during ? ["retry", "end", "record"] : ["end", "record"];
    assert.deepEqual(calls, before);
    write.resolve();
    await drain();
    assert.deepEqual(calls, [...before, "end", "answered"]);
    assert.equal(await answered, end);
    assert.equal(await claim.cliSteerAnswered(on, id), end);
    assert.equal(ends, 3);
  });
}

test("a rejected write is still owed on the next check", async () => {
  const claim = createTurnMessages({});
  const loss = new Error("record lost");
  await place(claim, async () => { throw loss; });
  claim.tookNow([id]);
  const on = { steer: assert.fail, turnEnd: session.turnEnd };
  await drain();
  for (let i = 0; i < 2; ++i) await assert.rejects(claim.cliSteerAnswered(on, id), error => error === loss);
});

test("ending is read live before arming the gate, and failed placements never enqueue", async () => {
  const live = { turnsOver: false };
  const claim = createTurnMessages(live);
  live.turnsOver = true;
  const outcome = await claim.steerCli(session, {}, { expect: assert.fail }, 7, "check", id);
  assert.deepEqual(outcome, { later: "the run has answered and is ending: the message waits for the run's end" });
  live.turnsOver = false;
  const failed = { async steer() { throw new Error("gone"); } };
  for (const sealed of [false, true]) {
    const answer = await claim.steerCli(failed, { steered: assert.fail }, { ...gate, sealed }, 7, "check", id);
    assert.deepEqual(answer, sealed
      ? { later: "the run is parking: the steer waits for its resume" }
      : { refused: "the steer was not placed: gone" });
  }
  claim.tookNow([id]);
  await drain();
  assert.deepEqual(claim.steeredIn, []);
});

for (const [whose, commandId, by] of [["a person's message", 7, undefined], ["the runner's own text", undefined, { kind: "server" }]]) {
  test("a steer that throws at once ends as one that fails later: " + whose, async () => {
    const lost = new Error("gone");
    const steers = { later: async () => { throw lost; }, "at once": () => { throw lost; } };
    for (const [sealed, askOpen, want] of [
      [false, false, { refused: "the steer was not placed: gone" }],
      [true, false, { later: "the run is parking: the steer waits for its resume" }],
      // A resumed turn does not wait for the placing: it is placed again as the turn ends.
      [false, true, { taken: true }],
    ]) {
      for (const [when, steer] of Object.entries(steers)) {
        const claim = createTurnMessages({});
        const expected = [];
        const writes = [];
        const captured = { sealed, expect(_match, patch) { expected.push(patch); return Promise.resolve(); } };
        const outcome = await claim.steerCli({ steer }, { steered: async () => { writes.push("record"); } }, captured, commandId, "check", id, by, undefined, askOpen);
        assert.deepEqual(outcome, want, when);
        assert.deepEqual(expected, commandId === undefined ? [] : [{ take: [commandId] }], when);
        assert.deepEqual(claim.steeredIn, askOpen ? [id] : [], when);
        claim.tookNow([id]);
        await drain();
        assert.deepEqual(writes, askOpen ? ["record"] : [], when);
      }
    }
  });
}

// Characterize steer-placed-crash on the Claude stand-in: the model answers the steer once, after its one record. A client's steer (a
// session with clients, its row's message_id the client's) is placed under the client's id by both runners, and its
// record keeps the request id.
async function steerPlacedCrash(t, client) {
  const { server, runners, clock } = await stores({ runners: 2 });
  const { tools, slowStarted, letSlowGo } = suiteTools();
  const script = [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }];
  const text = "check the totals";
  const request = "agentrun:command:1";
  const placedAs = client ?? request;
  const placements = [];
  const receipts = [];
  const lost = Promise.withResolvers();
  function start(store, name, hooks) {
    const spec = claudeAgentSpec({ script, tools, hooks: { ...quiet, ...hooks } });
    const createLoop = createAdapterLoop(async (...args) => {
      const pass = await spec(...args);
      if (client) pass.attached = { held: () => false, used: () => undefined };
      const open = pass.adapter.open;
      pass.adapter.open = async (options, io) => {
        const onEvent = (event) => {
          if (event.type === "message_taken") receipts.push(...event.ids.filter(id => id === placedAs));
          return io.onEvent(event);
        };
        const session = await open(options, { ...io, onEvent });
        const steer = session.steer.bind(session);
        session.steer = (...args) => { placements.push([name, args[1]]); return steer(...args); };
        return session;
      };
      return pass;
    });
    return startRunner({ store, name, createLoop, loops: 1, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  }
  await queue(server, "run");
  const afterSteerPlaced = () => {
    a.kill();
    lost.resolve();
    return new Promise(() => {});
  };
  const a = start(runners[0], "runner-a", { afterSteerPlaced });
  let b;
  t.after(async () => { a.kill(); letSlowGo(); await a.close(); await b?.close(); await closeOpenSessions(); });
  await slowStarted;
  const row = await sendCommand(server, "run", { kind: "steer", body: { text, ...(client ? { message_id: client } : {}) } });
  await lost.promise;
  assert.equal((await commandRow(server, "run", row.id)).takenAt, null);
  clock.skewMs += 2 * STEADY_LEASE.leaseMs;
  letSlowGo();
  b = start(runners[1], "runner-b", {});
  const run = () => server.runs.get("run");
  await until(async () => (await run()).state === "ended", "the replacement ended the run", 30_000);
  const { epoch, state } = await run();
  const journal = server.journal({ runId: "run", runner: "reader", epoch, until: 0, from: state });
  const { entries } = await journalRecords(journal, BACKGROUND_CONTEXT);
  assert.deepEqual(placements, [["runner-a", placedAs], ["runner-b", placedAs]]);
  assert.deepEqual(receipts, [placedAs]);
  const messages = entries.filter(e => e.kind === "agentrun.message").map(e => e.data);
  const fromSteer = messages.slice(messages.findIndex(m => m.role === "steer"));
  assert.deepEqual(fromSteer.map(m => [m.role, m.text, m.requestId]), [["steer", text, request], ["model", text, undefined]]);
  const taken = await commandRow(server, "run", row.id);
  assert.ok(taken.takenAt !== null && taken.refused === null);
}
test("the next runner places the untaken steer again and records one receipt", { timeout: 60_000 }, (t) => steerPlacedCrash(t));
test("the next runner places a client's untaken steer again under the client's id and records one receipt", { timeout: 60_000 }, (t) => steerPlacedCrash(t, randomUUID()));

// Codex, its runner lost once the adapter said the model took the steer and before the host's record of it: the next
// claim's steer() places nothing again and Codex is owed nothing, so only the recovery can say it taken. Unsaid, the row
// stays untaken and the run reads as owing that message for good. The lost runner's Codex lives on in this process and
// asks with the steer. A dead host's request goes nowhere, so it is held to the row's end; `lives`, a host that only lost
// the run, it reaches the runner's own check once the next runner has the run, and is refused there.
for (const [name, client, lives] of [["", undefined, false], [" under the client's id", randomUUID(), false], [" while its Codex lives on", undefined, true]]) {
  test(`codex: the next runner records a steer its last one lost as it was taken${name}, once, and takes its row`, { timeout: 120_000 }, async (t) => {
    const { server, runners, clock } = await stores({ runners: 2 });
    const { tools, slowStarted, letSlowGo } = suiteTools();
    const script = [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }];
    const text = "check the totals";
    const request = "agentrun:command:1";
    const placedAs = client ?? request;
    const receipts = [];
    const asked = { "runner-a": 0, "runner-b": 0 };
    const lost = Promise.withResolvers();
    const asking = Promise.withResolvers();
    const over = Promise.withResolvers();
    const refused = Promise.withResolvers();
    let checks = 0;
    // The lost runner's second request is the one with the steer.
    const checkOf = (check) => async (request) => {
      if (++checks === 1) return check(request);
      await lost.promise;
      asking.resolve();
      await over.promise;
      try {
        const ticket = await check(request);
        refused.resolve("admitted");
        return ticket;
      } catch (error) {
        refused.resolve(error.message);
        throw error;
      }
    };
    function start(store, runner, losing) {
      const answer = scriptedResponses(script);
      const spec = codexSpec({ script, tools, hooks: quiet }, { fetch: async (url, init) => {
        if (String(init?.body).includes(text)) asked[runner]++;
        return answer(url, init);
      } });
      const createLoop = createAdapterLoop(async (...args) => {
        const pass = await spec(...args);
        if (client) pass.attached = { held: () => false, used: () => undefined };
        const open = pass.adapter.open;
        pass.adapter.open = (options, io) => open(options, { ...io, ...(losing ? { models: { ...io.models, beforeRequest: checkOf(io.models.beforeRequest.bind(io.models)) } } : {}), onEvent: (event) => {
          if (event.type === "message_taken" && event.ids.includes(placedAs)) {
            if (losing) {
              a.kill();
              lost.resolve();
              return;
            }
            receipts.push(runner);
          }
          return io.onEvent(event);
        } });
        return pass;
      });
      return startRunner({ store, name: runner, createLoop, loops: 1, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
    }
    await queue(server, "run");
    const a = start(runners[0], "runner-a", true);
    let b;
    t.after(async () => { over.resolve(); a.kill(); letSlowGo(); await a.close(); await b?.close(); await closeCodexSessions(); });
    await slowStarted;
    const row = await sendCommand(server, "run", { kind: "steer", body: { text, ...(client ? { message_id: client } : {}) } });
    // Codex is sent a steer once the call in flight is in, so the call is let go once the steer has reached the session.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    letSlowGo();
    await lost.promise;
    assert.equal((await commandRow(server, "run", row.id)).takenAt, null);
    if (lives) await asking.promise;
    clock.skewMs += 2 * STEADY_LEASE.leaseMs;
    b = start(runners[1], "runner-b", false);
    const run = () => server.runs.get("run");
    if (lives) {
      await until(async () => (await run()).runner === "runner-b", "the replacement holds the run", 30_000);
      over.resolve();
      // Three texts: the lost runner also closes its Codex now, and a request whose client went first is refused for that.
      assert.match(await refused.promise, /a newer writer holds it|Session failed after a storage error|the client went while its request waited for room under the run's cap/, "the lost runner's request is refused before it is sent");
    }
    await until(async () => (await run()).state === "ended", "the replacement ended the run", 60_000);
    const { epoch, state } = await run();
    const journal = server.journal({ runId: "run", runner: "reader", epoch, until: 0, from: state });
    const { entries } = await journalRecords(journal, BACKGROUND_CONTEXT);
    assert.deepEqual(receipts, ["runner-b"]);
    const messages = entries.filter((e) => e.kind === "agentrun.message").map((e) => e.data).filter((m) => m.text === text && m.role !== "model");
    assert.deepEqual(messages.map((m) => [m.role, m.requestId]), [["steer", request]], "on the record once");
    const taken = await commandRow(server, "run", row.id);
    assert.ok(taken.takenAt !== null && taken.refused === null, "its row is taken");
    assert.deepEqual(asked, { "runner-a": 0, "runner-b": 1 }, "only the next runner asks the model with it, once");
  });
}

// A message that answers nothing comes to a turn in flight, held in its first call of two. A team's (mid_turn) is in that
// turn's next request; any other's, and a team's to a run that may ask its person, is a turn of its own after it.
const HARNESSES = [
  ["claude-agent", claudeAgentSpec, closeOpenSessions],
  ["codex", codexSpec, closeCodexSessions],
];
for (const [kind, specOf, closeAll] of HARNESSES) {
  for (const [what, body, asks, turns] of [
    ["a team's message is read at the turn's next step", { answers: false, mid_turn: true }, false, 1],
    ["a team's message to a run that may ask its person waits for the turn's end", { answers: false, mid_turn: true }, true, 2],
    ["a trigger's message waits for the turn's end", { answers: false }, false, 2],
  ]) {
    test(`${kind}: ${what}`, { timeout: 60_000 }, async (t) => {
      const { server, runners } = await stores({ runners: 1 });
      const { tools, slowStarted, letSlowGo } = suiteTools();
      const text = "leave the rest";
      const spec = specOf({ script: [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }], tools, hooks: quiet });
      const createLoop = createAdapterLoop(async (...args) => Object.assign(await spec(...args), asks ? { asksPerson: true } : {}));
      await queue(server, "run");
      const runner = startRunner({ store: runners[0], name: "runner", createLoop, loops: 1, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
      t.after(async () => { letSlowGo(); await runner.close(); await closeAll(); });
      await slowStarted;
      const row = await sendCommand(server, "run", { kind: "steer", body: { text, origin, ...body } });
      // The runner hands it to the session within its poll; the call in flight is let go after that.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      letSlowGo();
      const run = () => server.runs.get("run");
      await until(async () => (await run()).state === "ended", "the run ended", 30_000);
      const { epoch, state } = await run();
      const { entries } = await journalRecords(server.journal({ runId: "run", runner: "reader", epoch, until: 0, from: state }), BACKGROUND_CONTEXT);
      const at = (name) => entries.flatMap((entry, n) => (entry.kind === name ? [n] : []));
      assert.equal(at("agentrun.turn.start").length, turns);
      assert.equal(at("agentrun.input").length, 1, "on the record once");
      assert.ok(at("agentrun.input")[0] > at("agentrun.call.end")[0], "after the call in flight");
      assert.match(entries.filter((entry) => entry.kind === "agentrun.message").at(-1).data.text, /leave the rest/, "and answered");
      const { takenAt, refused } = await commandRow(server, "run", row.id);
      assert.ok(takenAt !== null && refused === null, "its row is taken");
    });
  }
  test(`${kind}: a person's stop before the model read a team's message ends the run stopped, and the message opens no turn`, { timeout: 60_000 }, async (t) => {
    const { server, runners } = await stores({ runners: 1 });
    const { tools, slowStarted, letSlowGo } = suiteTools();
    const createLoop = createAdapterLoop(specOf({ script: [{ call: "slow" }, { sayLastSteer: true }], tools, hooks: quiet }));
    await queue(server, "run");
    const runner = startRunner({ store: runners[0], name: "runner", createLoop, loops: 1, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
    t.after(async () => { letSlowGo(); await runner.close(); await closeAll(); });
    await slowStarted;
    // The lead's message is a one-shot trigger's (team.ts): a stop refuses it by that row.
    await server.triggers.create({ id: origin.trigger_id, agentId: "agent-1", name: "message", enabled: true, source: { kind: "schedule", at: new Date(Date.now() + 3_600_000).toISOString() }, target: { kind: "message_run", run_id: "run", input: { content: "leave the rest" }, team: { lead: "lead-run", name: "w", from: "lead" } }, nextAt: Date.now() + 3_600_000, catchupWindowS: 3600 });
    const row = await sendCommand(server, "run", { kind: "steer", body: { text: "leave the rest", origin, answers: false, mid_turn: true } });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await sendCommand(server, "run", { kind: "stop", body: {} });
    const run = () => server.runs.get("run");
    await until(async () => (await run()).runner === null, "the run came to rest", 30_000);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const { epoch, state, runner: held } = await run();
    const { entries } = await journalRecords(server.journal({ runId: "run", runner: "reader", epoch, until: 0, from: state }), BACKGROUND_CONTEXT);
    assert.deepEqual([state, held], ["stopped", null]);
    assert.equal(entries.filter((entry) => entry.kind === "agentrun.turn.start").length, 1);
    assert.equal(entries.filter((entry) => entry.kind === "agentrun.input").length, 0, "never on its record");
    assert.equal((await commandRow(server, "run", row.id)).refused, "the run was stopped before this command was taken");
  });
}
