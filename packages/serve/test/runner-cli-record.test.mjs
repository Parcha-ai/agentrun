import assert from "node:assert/strict";
import { test } from "node:test";
import { HELD_FOR_CLIENTS, KINDS } from "../dist/runner/journal-kinds.js";
import { openCliRecord } from "../dist/runner/loop/cli-record.js";

function fixture() {
  const entries = [], submissions = [], batches = [];
  let clock = 0, fail = false, held;
  const journal = { scanEntries: async () => ({ items: entries }) };
  const harness = {
    root: async () => ({ id: 1 }),
    async commit(write) {
      await held;
      const batch = [];
      const result = await write({
        appendEntry: async (_, entry) => {
          if (fail) {
            fail = false;
            throw new Error("append failed");
          }
          batch.push(entry.kind);
          const row = { ...entry, id: entries.length + 1 };
          entries.push(row);
          return row;
        },
        submissionByRequest: async (_, id) => submissions.find(row => row.requestId === id),
        createSubmission: async row => submissions.push(row),
        createConversation: async () => ({ id: 2 }),
      });
      batches.push(batch);
      return result;
    },
  };
  const open = (ownEnds = false, reruns = false) => openCliRecord(harness, journal, {}, () => ++clock, undefined, ownEnds, reruns);
  return { open, entries, batches, submissions, failNext: () => { fail = true; }, hold: (until) => { held = until; } };
}

test("only a successful end closes a call, and a failed append leaves the next write runnable", async () => {
  const { open, entries, failNext } = fixture();
  const record = await open();
  await record.start("a", "read", {}, false);
  failNext();
  await assert.rejects(record.end("a", "done", "lost"), /append failed/);
  assert.equal(record.endOf("a"), undefined);
  assert.deepEqual(record.openCalls(), ["a"]);
  await record.end("a", "done", "");
  await record.end("a", "failed");
  assert.deepEqual(record.endOf("a"), { status: "done", output: "" });
  assert.equal(entries.length, 2);
  record.noteEnd("b", "interrupted");
  assert.deepEqual(record.endOf("b"), { status: "interrupted" });
});

test("recovery distinguishes an unsent park, a sent call and calls the harness reruns", async () => {
  const { open, entries } = fixture();
  const record = await open();
  await record.park("parked", "write", {}, false);
  await record.park("sent", "write", {}, false);
  await record.start("sent", "write", {}, false);
  await record.start("sent", "write", {}, false);
  await record.start("parent", "exec", {}, false, true);
  record.nestedIn("child", "parent");
  await record.start("child", "read", {}, true);
  assert.equal(entries.filter(row => row.kind === KINDS.callSent).length, 1);
  const resumed = await open(false, true);
  assert.deepEqual(resumed.unsentParked(), ["parked"]);
  assert.deepEqual(resumed.endOf("sent"), { status: "interrupted" });
  assert.deepEqual(resumed.openCalls(), ["child", "parent"]);
  assert.deepEqual((await open(true)).openCalls(), []);
  assert.equal(entries.filter(row => row.kind === KINDS.callEnd).length, 1);
});

test("an empty output cut survives on the turn and a replayed follow-up opens no second turn", async () => {
  const { open, entries, batches } = fixture();
  const record = await open();
  await record.followUp("again", "m");
  const capCut = { capUsd: 1, raiseToUsd: 2 };
  record.onEvent({ type: "turn_end", stopReason: "length", outputTokens: 0, capCut });
  await record.turnEnded("completed");
  await (await open()).followUp("again", "m");
  assert.deepEqual(batches, [[KINDS.message, KINDS.turnStart], [KINDS.turnEnd]]);
  assert.deepEqual(entries.map(row => row.data.at), [1, 2, undefined]);
  assert.deepEqual(entries[2].data, { status: "completed", stop: null, cut: "length", outputTokens: 0, capCut });
});

test("the last look-back answer is submitted once and stays out of job messages", async () => {
  const { open, entries, submissions } = fixture();
  const record = await open();
  await record.answering("r", "reflect");
  record.onEvent({ type: "text", delta: "partial" });
  record.onEvent({ type: "text_end" });
  record.onEvent({ type: "text", delta: "final" });
  await record.answered("r", "reflect", "completed");
  await (await open()).answered("r", "reflect", "completed");
  assert.deepEqual(entries.map(row => [row.kind, row.data.text]), [[KINDS.endOfRunTurn, "reflect"], [KINDS.endOfRunTurn, "final"]]);
  assert.deepEqual(submissions, [{ type: "input", conversationId: 1, requestId: "r", status: "done", entry: 1, answer: 2 }]);
});

test("a look-back answer that broke off and was asked for again is the new answer alone", async () => {
  const { open, entries } = fixture();
  const record = await open();
  await record.answering("r", "reflect");
  record.onEvent({ type: "text", delta: "Let me" });
  record.onEvent({ type: "text_end" });
  record.onEvent({ type: "notice", text: "The answer above broke off before its end. The model was asked again." });
  record.onEvent({ type: "text", delta: "Let me see." });
  await record.answered("r", "reflect", "completed");
  assert.deepEqual(entries.filter(({ kind }) => kind === KINDS.endOfRunTurn).map(({ data }) => data.text), ["reflect", "Let me see."]);
});

test("a park keeps what a sub-agent says while its earlier words are written, and does not wait on one that never stops", { timeout: 10_000 }, async () => {
  const { open, entries } = fixture();
  const record = await open();
  const say = (delta) => record.onEvent({ type: "text", delta, conversation: "a" });
  const said = () => entries.filter(({ kind }) => kind === KINDS.message).map(({ data }) => data.text);
  record.onEvent({ type: "child", id: "a", state: "running" });
  say("one");
  const parking = record.flushChildren();
  say("two");
  await parking;
  assert.deepEqual(said(), ["one", "two"]);
  const push = entries.push;
  entries.push = (...added) => (say("more"), push.apply(entries, added));
  say("more");
  await record.flushChildren(50);
  assert.ok(said().length > 3);
});

test("a sub-agent a stop had cut, working again, is closed by a later end without that stop's mark", async () => {
  const { open, entries } = fixture();
  // As a run's end writes one a person's stop cut.
  entries.push({ id: 1, conversationId: 1, kind: KINDS.child, data: { id: "a", conversation: 2, state: "unknown", stopped: true } });
  const record = await open();
  record.onEvent({ type: "child", id: "a", state: "running" });
  await record.written();
  assert.deepEqual(record.cutChildren().map(({ state, stopped }) => [state, stopped]), [["unknown", undefined]]);
});

test("a park waits for the writes under way no longer than its limit", { timeout: 10_000 }, async () => {
  const { open, entries, hold } = fixture();
  const record = await open();
  const written = Promise.withResolvers();
  hold(written.promise);
  const start = record.start("slow", "read", {}, false);
  await record.flushChildren(20);
  assert.equal(entries.length, 0);
  written.resolve();
  await start;
  await record.flushChildren(5_000);
  assert.equal(entries.length, 1);
});

test("a step written from a sub-agent's error notice says it is a turn's error; an ordinary notice's step does not", async () => {
  const { open, entries } = fixture();
  const record = await open();
  record.onEvent({ type: "notice", text: "refused", error: true, conversation: "a" });
  record.onEvent({ type: "notice", text: "resumed", conversation: "a" });
  record.onEvent({ type: "notice", text: "noted" });
  await record.flushChildren();
  await record.flushText();
  const steps = entries.filter(({ kind }) => kind === "agentrun.phase").map(({ data }) => [data.summary, data.turnError]);
  assert.deepEqual(steps.toSorted(), [["noted", undefined], ["refused", true], ["resumed", undefined]]);
});

test("the error of a cut turn is the run's only until another turn ends or starts", async () => {
  const cut = async () => {
    const { open } = fixture();
    const record = await open();
    await record.message("go");
    record.onEvent({ type: "notice", text: "refused", error: true });
    record.onEvent({ type: "turn_end", status: "interrupted" });
    await record.turnEnded("interrupted");
    assert.equal(record.cutError(), "refused");
    return record;
  };
  const ended = await cut();
  // A turn that says and calls nothing, asked with no message of its own on the record.
  ended.onEvent({ type: "turn_end", status: "completed" });
  assert.equal(ended.cutError(), undefined);
  const started = await cut();
  await started.message("again");
  assert.equal(started.cutError(), undefined);
});

test("a person's stop is on the open turn's record once, before its end, with the messages it gives back; one whose write failed is written by the next", async () => {
  const { open, entries, failNext, hold } = fixture();
  const stops = () => entries.filter(({ data }) => data?.summary === HELD_FOR_CLIENTS).map(({ data }) => data.givenBack ?? []);
  const record = await open();
  await record.stopped(() => ["none"]);
  assert.deepEqual([stops(), record.stopKept()], [[], undefined], "no turn is open");
  await record.followUp("one", "m1");
  failNext();
  await assert.rejects(record.stopped(() => ["m2"]), /append failed/);
  assert.equal(record.stopKept(), undefined);
  await record.stopped(() => ["m2"]);
  await record.stopped(() => ["m3"]);
  assert.deepEqual([stops(), record.stopKept(), (await open()).stopKept()], [[["m2"]], ["m2"], ["m2"]], "once, and the next runner has it");
  await record.turnEnded("interrupted");
  await record.followUp("two", "m3");
  assert.deepEqual([record.stopKept(), (await open()).stopKept()], [undefined, undefined], "that turn's alone");
  const ending = Promise.withResolvers();
  hold(ending.promise);
  const both = [record.turnEnded("completed"), record.stopped(() => ["m4"])];
  ending.resolve();
  await Promise.all(both);
  assert.deepEqual([stops(), entries.at(-1).kind], [[["m2"]], KINDS.turnEnd], "nothing after its turn's end");
});
