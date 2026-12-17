// POST /runs/{id}/messages with `question_asked_at`: the message is the answer to the question the run asked then, or
// nothing. It is checked in the message's write turn against the run read there, so an answer written first (this
// route's, or one with no precondition, as the console sends) makes a later one 412 precondition_failed, never a steer
// or a follow-up; two sent at once write one. On the faux model, whose asker asks "Which region should I use?".
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "./support.mjs";

/** The run's read until `check` holds on it. */
async function until(api, runId, check, what) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const read = (await api("GET", `/runs/${runId}`)).body;
    if (check(read)) return read;
  }
  assert.fail(`run ${runId} never ${what}`);
}

/** A message that is the answer to the question asked at `asked`. */
const answer = (api, runId, content, asked) => api("POST", `/runs/${runId}/messages`, { content, question_asked_at: asked });

test("a message naming its question is sent only while that question is the one the run waits on: another, none, or one answered at once is 412 and writes nothing", { timeout: 120_000 }, async (t) => {
  // Each message is held at its door (beforeSubmit: inside its agent's write turn, after its checks) until `release`,
  // so a second message sent meanwhile queues behind it.
  const submits = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const server = await serve(t, {
    beforeSubmit: async (runId, content) => {
      submits.push(content);
      await held;
    },
  });
  const { api } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const waiting = await until(api, runId, (read) => read.pending?.kind === "question", "asked");
  const asked = waiting.pending.asked_at;

  const wrongType = await answer(api, runId, "eu", 7);
  assert.deepEqual([wrongType.status, wrongType.body.error.fields[0].field], [422, "question_asked_at"]);
  const another = await answer(api, runId, "eu", "2020-01-01T00:00:00.000Z");
  assert.deepEqual([another.status, another.body.error.code, another.body.error.details], [412, "precondition_failed", { reason: "question_not_pending", question_asked_at: asked }]);
  // The server knows its own runner by name and incarnation. An older runner
  // alongside it can still reopen a run, even if it reports the checkout's version.
  const other = { runner: "other", incarnation: "another-process", refused: null, slots: 1, version: "0.1.0-beta.83" };
  await server.store.runners.put(other);
  const blocked = await answer(api, runId, "eu", asked);
  assert.equal(blocked.status, 503);
  assert.match(blocked.body.error.message, /other at 0.1.0-beta.83/);
  await server.store.runners.remove(other.runner, other.incarnation);
  assert.deepEqual(submits, [], "nothing reached the door");

  // Two answers to the question at once: the first is held at its door, the second waits for its turn, then reads the
  // run going on from the first.
  const first = answer(api, runId, "eu", asked);
  for (const end = Date.now() + 10_000; !submits.length; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "the first reached its door");
  const second = answer(api, runId, "us", asked);
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  const [sent, late] = await Promise.all([first, second]);
  assert.deepEqual([sent.status, sent.body.mode], [202, "answer"], JSON.stringify(sent.body));
  assert.deepEqual([late.status, late.body.error.code, late.body.error.details], [412, "precondition_failed", { reason: "question_not_pending", question_asked_at: null }]);
  assert.match(late.body.error.message, /^Not sent: the run waits on no question now/);
  assert.deepEqual(submits, ["eu"], "one answer written");

  const done = await until(api, runId, (read) => read.status === "completed", "completed");
  assert.deepEqual(JSON.parse(done.result.final_answer), { region: "eu" });
  // Ended: the question is gone, so an answer to it is refused.
  assert.equal((await answer(api, runId, "us", asked)).status, 412);
  assert.deepEqual(submits, ["eu"]);
});

test("an answer with no precondition (the console's) written first makes a named answer 412", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const asked = (await until(api, runId, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;
  const plain = await api("POST", `/runs/${runId}/messages`, { content: "eu" });
  assert.deepEqual([plain.status, plain.body.mode], [202, "answer"]);
  const late = await answer(api, runId, "us", asked);
  assert.deepEqual([late.status, late.body.error.details.reason], [412, "question_not_pending"]);
  const done = await until(api, runId, (read) => read.status === "completed", "completed");
  assert.deepEqual(JSON.parse(done.result.final_answer), { region: "eu" });
});
