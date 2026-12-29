// AGENTRUN_RUN_GOES_ON where a turn fails, breaks off or loses its runner: which ends set the server's wake, and which end
// for good, on servers with the faux model.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { wakeTarget } from "../dist/run-wakes.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { Fenced } from "../dist/store/index.js";
import { until } from "./live-support.mjs";
import { follow, scratch } from "./support.mjs";
import { server as serverOf } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

/** The server of goes-on-support.mjs, on the store this run of the file is for. */
const server = async (...given) => {
  await serverStoreOnTarget();
  return serverOf(...given);
};

for (const [id, what, words, goes] of [
  ["dropped", "a dropped connection sets the wake", "Connection error.", true],
  ["early", "an answer that broke off sets the wake", "Anthropic stream ended before message_stop", true],
  ["laden", "an overload said without a status sets the wake", '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', true],
  ["unreached", "a server that refused the connection sets the wake", "503 upstream connect error: Connection refused", true],
  ["busy", "a provider's overload sets the wake that opens the run again", "503 the service is overloaded", true],
  ["spent", "a used-up budget ends the run for good", "429 the monthly budget is used up", false],
  ["filtered", "a refusal ends the run for good", "Provider finish_reason: content_filter", false],
]) {
  test(`a turn that failed: ${what}`, async (t) => {
    const { api, store, asked, start, answers } = await server(t, { answer: "not_yet", reason: "x" }, { inProcess: true });
    const run = await start(id, { more: `\nFail with ${words}` });
    await follow(api, run, ["failed"], { deadlineMs: 60_000 });
    const { goes_on } = (await api("GET", `/runs/${run}`)).body;
    assert.deepEqual([(await answers(run)).map(({ answer }) => answer), goes_on, (await store.triggers.get(goalRowId(run)))?.enabled], goes ? [["unanswered"], true, true] : [[], undefined, undefined]);
    assert.equal(asked().length, 0, "no reader is asked of a failed turn");
  });
}

/** Until run `run`'s end is written: a turn that broke off reads as over a moment before. */
const over = (store, run) => until(async () => (await store.runs.get(run)).endedAt !== null, "the run's end", 60_000);

test("claude-agent: a turn that broke off with no stop on the record ends as it does today, and its end sets the wake that opens it", async (t) => {
  const { api, store, asked, start, answers } = await server(t, { answer: "done", reason: "x" });
  const run = await start("keeper", { harness: "claude-agent", more: "\nEnd interrupted." });
  await over(store, run);
  const { status, error, goes_on } = (await api("GET", `/runs/${run}`)).body;
  assert.deepEqual([status, error ?? null, goes_on], ["input_required", null, true]);
  assert.deepEqual([asked().length, (await answers(run)).map(({ answer }) => answer)], [0, ["unanswered"]]);
});

// The whole way, from the turn's own end to the next turn.
for (const [what, harness, more, status] of [
  ["failed on an outage", undefined, "Fail with 503 the service is overloaded", "failed"],
  ["failed on an outage", "codex", "Fail with unexpected status 503 Service Unavailable: the service is overloaded", "failed"],
  ["failed on an outage", "claude-agent", "Fail with API Error: 503 the service is overloaded", "failed"],
  ["gave no answer", undefined, "Say nothing.", "failed"],
  ["gave no answer", "codex", "Say nothing.", "failed"],
  ["gave no answer", "claude-agent", "Say nothing.", "failed"],
  ["broke off", "claude-agent", "End interrupted.", "input_required"],
  ["broke off", "codex", "End interrupted.", "input_required"],
]) {
  test(`${harness ?? "pi"}: a turn that ${what}: the run reads that it goes on, and its wake opens it again`, { timeout: 150_000 }, async (t) => {
    const { api, store, start, answers } = await server(t, { answer: "not_yet", reason: "x" }, { inProcess: !harness });
    const run = await start("keeper", { harness, more: `\n${more}` });
    await over(store, run);
    const { status: ended, goes_on, wake } = (await api("GET", `/runs/${run}`)).body;
    assert.deepEqual([ended, goes_on, wake?.trigger_id], [status, true, goalRowId(run)]);
    const [firing] = await until(async () => {
      const firings = await store.triggers.firings(goalRowId(run));
      return firings.length > 0 && firings.at(-1).status !== "due" && [firings.at(-1)];
    }, "its wake's time", 60_000);
    assert.deepEqual([firing.status, firing.reason], ["sent", null]);
    await until(async () => (await answers(run)).length > 1, "the next turn, over in its turn", 60_000);
  });
}

/** A wake of the server's from an earlier end of `run`, half an hour off. */
const standing = (store, run, agentId) => {
  const nextAt = Math.ceil(Date.now() / 1000) * 1000 + 1_800_000;
  return store.triggers.create({ id: goalRowId(run), agentId, name: "wake", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget(run, { by: "run", goal: true, reason: "The list is old." }), nextAt, catchupWindowS: 3600 });
};
for (const [id, what, harness, more, ends] of [
  ["capped", "its cap", "claude-agent", "Cost all.", ["completed", "failed", "input_required"]],
  ["refused", "a refusal", undefined, "Fail with Provider finish_reason: content_filter", ["failed"]],
]) {
  test(`a wake that still stands is taken away by the end of a turn that must not go on: ${what}`, async (t) => {
    const go = join(await scratch(t), "go");
    const { api, store, asked, start } = await server(t, { answer: "not_yet", reason: "x" });
    const run = await start(id, { harness, more: `\n${more}\nWait for ${go}` });
    await standing(store, run, id);
    writeFileSync(go, "");
    await follow(api, run, ends, { deadlineMs: 60_000 });
    await over(store, run);
    assert.deepEqual([asked().length, (await store.triggers.get(goalRowId(run))).enabled], [0, false]);
    assert.equal((await api("GET", `/runs/${run}`)).body.goes_on, undefined);
  });
}

for (const harness of [undefined, "claude-agent", "codex"]) {
  test(`${harness ?? "pi"}: a woken turn that came no nearer, by the reader's word, makes the next wake wait five minutes, and the reader has its last answer`, { timeout: 150_000 }, async (t) => {
    const { api, asked, start, answers, closes, lines } = await server(t, { answer: "not_yet", nearer: false, reason: "The list is old." }, { route: harness });
    const run = await start("keeper", { harness, tools: ["wake", "read", "write"], more: `\nTurn by turn ${JSON.stringify([["write", { path: "a.txt", content: "one" }], ["write", { path: "b.txt", content: "two" }]])}` });
    for (let i = 0; (await answers(run)).length < 2 || closes.filter(({ wake }) => wake?.set).length < 2; i++) { assert.ok(i < 1_800, lines.join("\n")); await new Promise((resolve) => setTimeout(resolve, 50)); }
    await follow(api, run, ["completed"], { deadlineMs: 60_000 });
    const given = await answers(run);
    assert.deepEqual(closes.filter(({ wake }) => wake?.set).map(({ wake }, i) => wake.set.nextAt - given[i].at), [0, 300_000]);
    assert.deepEqual(given.map(({ answer, nearer }) => [answer, nearer]), [["not_yet", false], ["not_yet", false]]);
    assert.deepEqual(asked().map((one) => JSON.stringify(one.messages).includes("not_yet, not nearer: ")), [false, true]);
    const { rows } = (await api("GET", `/runs/${run}/timeline`)).body;
    assert.ok(JSON.stringify(rows).includes("b.txt"), "the woken turn's own call ran");
  });
}

test("a runner lost between the reader's answer and the close: the next claim takes the answer up, and nobody is asked twice", async (t) => {
  let tried = 0;
  const made = await server(t, { answer: "not_yet", reason: "The list is old." }, {
    // Long enough that a loaded machine's own late renewals are no lost runner: three of those would end the run.
    runnerTiming: { leaseMs: 5_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 30 },
    closing: async (claim, options) => {
      if (!options?.wake?.set || tried++ > 0) return;
      await made.crashRunner();
      throw new Fenced(claim.runId);
    },
  });
  const run = await made.start("keeper");
  await follow(made.api, run, ["completed", "failed"], { deadlineMs: 60_000 });
  const { status, error } = (await made.api("GET", `/runs/${run}`)).body;
  assert.equal(status, "completed", JSON.stringify(error));
  assert.ok(tried > 1, "a later claim closes the run");
  assert.equal(made.asked().length, 1);
  const [{ at }, ...more] = await made.answers(run);
  assert.equal(more.length, 0);
  assert.equal(made.closes.at(-1).wake.set.nextAt, at, "the wake's time is the answer's, not the later claim's");
  await until(async () => (await made.answers(run)).length > 1, "the next turn, over in its turn", 60_000);
});

test("a store that fails the close that sets the wake is asked again: the run does not end without it", async (t) => {
  let tried = 0;
  const { api, closes, start } = await server(t, { answer: "not_yet", reason: "The list is old." }, {
    closing: async (_claim, options) => { if (options?.wake?.set && tried++ === 0) throw new Error("the store is away"); },
  });
  const run = await start("keeper");
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual([tried, closes.filter(({ wake }) => wake?.set).length], [2, 1]);
});
