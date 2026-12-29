// AGENTRUN_RUN_GOES_ON where a turn fails, breaks off or loses its runner: which ends set the server's wake, and which end
// for good, on servers with the faux model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Fenced } from "../dist/store/index.js";
import { follow } from "./support.mjs";
import { server } from "./goes-on-support.mjs";

for (const [id, what, words, goes] of [
  ["busy", "a provider's overload sets the wake that opens the run again", "503 the service is overloaded", true],
  ["spent", "a used-up budget ends the run for good", "429 the monthly budget is used up", false],
  ["filtered", "a refusal ends the run for good", "Provider finish_reason: content_filter", false],
]) {
  test(`a turn that failed: ${what}`, async (t) => {
    const { api, asked, closes, start, answers } = await server(t, { answer: "not_yet", reason: "x" }, { inProcess: true });
    const run = await start(id, { more: `\nFail with ${words}` });
    await follow(api, run, ["failed"], { deadlineMs: 60_000 });
    const { set } = closes.at(-1)?.wake ?? {};
    assert.deepEqual([(await answers(run)).map(({ answer }) => answer), set?.target.run_id === run && set.opens === true], [goes ? ["unanswered"] : [], goes]);
    assert.equal(asked().length, 0, "no reader is asked of a failed turn");
  });
}

test("claude-agent: a turn that broke off with no stop on the record ends as it does today, and its close sets the wake that opens it", async (t) => {
  const { api, asked, closes, start, answers } = await server(t, { answer: "done", reason: "x" });
  const run = await start("keeper", { harness: "claude-agent", more: "\nEnd interrupted." });
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  assert.deepEqual([asked().length, (await answers(run)).map(({ answer }) => answer), closes.at(-1)?.wake.set.opens], [0, ["unanswered"], true]);
  assert.equal((await api("GET", `/runs/${run}`)).body.error ?? null, null);
});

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
