// A run on a CLI harness reads `reflecting` while its end-of-run turn (the compile turn) runs, as a pi run does (#2349):
// the CLI record writes the turn's prompt as the turn is asked, not only once it is answered, so the run's view and
// Timeline say it is keeping what it learned from the moment the turn starts, between the job's answer and its commit.
import { compileTools, withAction } from "./fixtures/compile-action.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { askedForCompile } from "../dist/learn/compile.js";
import { said } from "../dist/learning-words.js";
import { timelineFrames } from "./fixtures/timeline-sse.mjs";
import { ended, learner, made, reflectRows, sleep, started } from "./learn-support.mjs";
import { serve, withEnv } from "./support.mjs";

const MODEL = "claude-haiku-5-5";
const textOf = (m) => (typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
/** A compile answer whose draft the checks and the dry run pass. */
const COMPILED = `\`\`\`\`workflow answer\n---\ndescription: Answers a question; use when asked\nexample: {"content":"What is six times seven?"}\n---\n${JSON.stringify({
  v: 2, name: "answer",
  schemas: { In: { type: "object", properties: { content: { type: "string" } }, required: ["content"] }, Answer: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" },
})}\n\`\`\`\``;

test("on claude-agent, a run reads reflecting while its compile turn runs: after the job's answer, before its commit", { timeout: 180_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const { promise: answerMayFinish, resolve: releaseAnswer } = Promise.withResolvers();
  let turnStarted;
  const asked = new Promise((resolve) => (turnStarted = resolve));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const fake = await fakeAnthropic({
    reply: withAction(async (r) => {
      // The compile turn: held open until the test has read the run while it runs.
      if (r.messages.some((m) => m.role === "user" && askedForCompile(textOf(m)))) {
        turnStarted();
        await held;
        return { text: COMPILED };
      }
      await answerMayFinish;
      return { text: "Claude answered." };
    }),
  });
  t.after(async () => {
    releaseAnswer();
    release();
    await fake.close();
  });
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
  const server = await serve(t, { learning: "on", faux: undefined });
  const { api } = server;
  await made(api, learner("cli-reflect", { harness: "claude-agent", tools: await compileTools(t, api), model: `anthropic/${MODEL}`, learning: { compile_after: 1 } }));
  const runId = await started(api, "cli-reflect", "Answer.");

  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(14_000)]);
  const stream = timelineFrames(server, runId, signal);
  try {
    const first = (await stream.next()).value;
    assert.equal(first.event, "rows");
    assert.deepEqual(reflectRows(first.data.rows), [], "the stream opens before the compile turn");
    releaseAnswer();

    let prompt;
    for await (const frame of stream) {
      if (frame.event !== "rows") break;
      prompt = reflectRows(frame.data.rows).find((row) => row.kind === "user_message");
      if (prompt) break;
    }
    assert.equal(prompt?.text, said.askedCompile, "the open stream receives the labelled compile prompt");
  } finally {
    abort.abort();
    await stream.return().catch(() => {});
  }

  await asked;
  // The turn runs (its model request is held): the run reads reflecting, its answer is already given, and its Timeline
  // shows the turn's prompt, labelled the turn's.
  let view;
  for (let i = 0; i < 200; i++) {
    view = (await api("GET", `/runs/${runId}`)).body;
    if (view.learning?.state === "reflecting") break;
    await sleep(50);
  }
  assert.equal(view.learning?.state, "reflecting", JSON.stringify(view.learning));
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.ok(rows.some((row) => row.kind === "final_answer"), "the job has answered");
  assert.ok(reflectRows(rows).some((row) => row.kind === "user_message"), JSON.stringify(rows.map((row) => [row.kind, row.agent_label, row.summary])));

  release();
  const { view: done } = await ended(api, runId);
  assert.equal(done.status, "completed");
  assert.equal(done.learning?.state, "merged", JSON.stringify(done.learning));
});
