// learn-inline-follow-up.test.mjs's agent and correction, with the next inline run launched while the corrected run's
// follow-up round still runs: it starts from the correction once that round merges, or, past the runner's bound, from
// the learning as it is. Its own file so CI's shards run it beside the other half.
import { compileTools, withAction } from "./fixtures/compile-action.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { askedForCompile } from "../dist/learn/compile.js";
import { ended, sleep } from "./learn-support.mjs";
import { serve, withEnv } from "./support.mjs";
import { MODEL, CODE, FOLLOW_UP, textOf, systemOf, corrects, SKIP, inline } from "./learn-inline-support.mjs";

/** The host launches the next run as soon as the corrected one reads completed: the follow-up's answer is in (its job's
 *  end is kept, so the run reads completed) while its learning round still runs (here its compile turn, held open by the
 *  fake until the next run's POST has answered). The next run still starts from the correction once that round merges. */
async function raced(t, { harness = "claude-agent", split = false, waitMs, stop = false } = {}) {
  const asks = [];
  let armed = false;
  let roundAsked;
  const asked = new Promise((resolve) => (roundAsked = resolve));
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const fake = await fakeAnthropic({
    reply: withAction(async (request) => {
      if (request.path !== "/v1/messages") return { text: "" };
      // A compile ask (or its re-ask) is the request's last user message; earlier turns of the session stay in its history.
      const compile = askedForCompile(textOf((request.body.messages ?? []).findLast((m) => m.role === "user")?.content));
      asks.push({ system: systemOf(request), compile: Boolean(compile), at: Date.now() });
      if (compile) {
        // The follow-up round's compile turn (its first ask): held until the next run was launched. Every compile answer
        // drafts nothing the checks take, so no learned workflow ever answers the next run in its model's stead.
        if (armed && compile === true) {
          armed = false;
          roundAsked();
          await held;
        }
        return { text: "No workflow for this job." };
      }
      return { text: corrects(request) ? `The harbor code is ${CODE}.` : "UNKNOWN" };
    }),
  });
  t.after(() => fake.close());
  const bound = waitMs === undefined ? {} : { AGENTRUN_LEARNING_ROUND_WAIT_MS: String(waitMs) };
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}`, ...bound }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG", ...(waitMs === undefined ? ["AGENTRUN_LEARNING_ROUND_WAIT_MS"] : [])]);
  const { api } = await serve(t, { learning: "on", faux: undefined, ...(split ? { childRuns: {} } : {}) });
  const tools = harness === "pi" ? [] : await compileTools(t, api);
  const prompt = "You are the harbor expert. Answer the user's question.";
  // compile_after 1: each round of the corrected run asks a compile turn (its first fails its checks, so the follow-up
  // round's is the one more a failed first compile gets).
  const body = () => {
    const one = inline({ harness, version: "1.aaaaaaaaaaaaaaaa", prompt, tools });
    return { ...one, definition: { ...one.definition, learning: { compile_after: 1 } } };
  };

  const first = await api("POST", "/runs", body());
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const runId = first.body.run_id;
  const agentId = first.body.agent_id;
  await ended(api, runId);
  armed = true;
  const sent = await api("POST", `/runs/${runId}/messages`, { content: FOLLOW_UP });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  let timer;
  await Promise.race([asked, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the follow-up round asked no compile turn")), 90_000)))]).finally(() => clearTimeout(timer));
  // The follow-up's answer is in and its round is under way: the run reads completed, its learning not yet merged.
  let view;
  for (let i = 0; i < 600; i++) {
    view = (await api("GET", `/runs/${runId}`)).body;
    if (view.status === "completed") break;
    await sleep(50);
  }
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, learning: view.learning }));
  assert.equal(view.learning?.state, "reflecting", JSON.stringify(view.learning));

  const before = asks.length;
  const launched = Date.now();
  const next = await api("POST", "/runs", body());
  assert.equal(next.status, 202, JSON.stringify(next.body));
  assert.equal(next.body.agent_id, agentId, "the same agent");
  // The next run's own asks: after its launch, every ask but a compile turn's (the corrected run asks only those then).
  const ownAsks = () => asks.slice(before).filter((one) => !one.compile);
  if (stop) {
    // A person stops the next run while its claim waits on the held round, through the runner: the wait ends at the stop
    // (its loop starts and is stopped while the round is still held), the run ends stopped, never asks its model, and its
    // start is left as its POST read it (no wait's end written).
    // Claimed (its view still reads queued until its first turn), then left to wait a moment.
    let waiting;
    for (let i = 0; i < 600; i++) {
      waiting = (await api("GET", `/runs/${next.body.run_id}`)).body;
      if (waiting.claim) break;
      await sleep(50);
    }
    assert.ok(waiting.claim, JSON.stringify(waiting));
    await sleep(750);
    const rowsOf = async () => (await api("GET", `/runs/${next.body.run_id}/timeline`)).body.rows ?? [];
    assert.deepEqual([ownAsks().length, (await rowsOf()).length], [0, 0], "claimed, it waits on the round: no ask, no row of its own");
    const stopAt = Date.now();
    assert.equal((await api("POST", `/runs/${next.body.run_id}/stop`)).body.stopped, true);
    // The wait ended at the stop, the round still held: its loop started (its input row) well inside the bound.
    let rows = [];
    for (let i = 0; i < 300 && !rows.some((row) => row.kind === "user_message"); i++) {
      await sleep(50);
      rows = await rowsOf();
    }
    assert.ok(rows.some((row) => row.kind === "user_message"), `the stop ended the wait while the round was held: ${JSON.stringify(rows.map((row) => row.kind))}`);
    assert.ok(Date.now() - stopAt < 15_000, `the stop ended the wait, not its ${waitMs} ms bound`);
    // Its stopped end is written once the agent's round before it ends (an agent's rounds go one after another).
    release();
    let done;
    for (let i = 0; i < 600; i++) {
      done = (await api("GET", `/runs/${next.body.run_id}`)).body;
      if (done.pending?.kind === "stopped" || ["completed", "failed", "cancelled"].includes(done.status)) break;
      await sleep(50);
    }
    assert.deepEqual([done.status, done.pending?.kind], ["input_required", "stopped"], JSON.stringify(done));
    assert.equal(ownAsks().length, 0, "it never asked its model");
    await ended(api, runId);
    const read = (await api("GET", `/runs/${next.body.run_id}/learning`)).body;
    assert.equal(read?.seed_waited ?? null, null, `nothing written: its start is the one its POST read: ${JSON.stringify(read)}`);
    return;
  }
  if (waitMs !== undefined) {
    // A runner whose bound passes with the round still held: the next run starts once the bound passed (at once for 0),
    // from the learning as it is, and its start says its wait timed out. It is never refused.
    // Its own answer, while the round is still held (its own round may queue behind that one, so its learning read waits).
    let done;
    for (let i = 0; i < 1800; i++) {
      done = (await api("GET", `/runs/${next.body.run_id}`)).body;
      if (done.status === "completed" || done.status === "failed") break;
      await sleep(50);
    }
    release();
    assert.equal(done.status, "completed", JSON.stringify(done));
    const first = ownAsks()[0];
    assert.ok(first, "the next run asked its model while the round was held");
    if (waitMs > 0) assert.ok(first.at - launched >= waitMs - 100, `it waited its bound first: asked ${first.at - launched} ms after its launch`);
    await ended(api, runId);
    await ended(api, next.body.run_id);
    const read = (await api("GET", `/runs/${next.body.run_id}/learning`)).body;
    assert.deepEqual([read?.seed_waited, read?.seed_failed], ["timed_out", null], JSON.stringify(read));
    return;
  }
  release();

  await ended(api, runId);
  const learning = (await api("GET", `/runs/${runId}/learning`)).body;
  assert.equal(learning?.state, "merged", `the follow-up round kept the correction: ${JSON.stringify(learning)}`);
  const { view: done } = await ended(api, next.body.run_id);
  const laid = ownAsks().map((one) => one.system);
  assert.ok(laid.length, "the next run asked its model");
  assert.ok(laid.every((system) => system.includes("# Learned") && system.includes(CODE)), `the next run, launched while the corrected run's round ran, starts from the correction it merged: ${JSON.stringify({ learning: done.learning, system: laid[0]?.slice(-800) })}`);
  // Its learning read names the merge it started from, a seed read, and the # Learned text it was given.
  const read = (await api("GET", `/runs/${next.body.run_id}/learning`)).body;
  assert.deepEqual([read.seed, read.seed_failed, read.seed_waited], [learning.merged, null, "ended"], JSON.stringify(read));
  assert.ok(read.learned_chars >= CODE.length, JSON.stringify(read));
}

for (const harness of ["claude-agent", "pi"]) test(`${harness}: an inline run launched while the corrected run's follow-up round runs starts from its correction`, SKIP, (t) => raced(t, { harness }));
test("claude-agent: the same, each run in a process of its own", SKIP, (t) => raced(t, { split: true }));
test("claude-agent: a runner whose bound is 0 starts the next run at once from the learning as it is, its wait timed out", SKIP, (t) => raced(t, { waitMs: 0 }));
test("claude-agent: a runner whose 1.5 s bound passes with the round held starts the next run after it, from the learning as it is, its wait timed out", SKIP, (t) => raced(t, { waitMs: 1_500 }));
test("claude-agent: a stop while the next run's claim waits ends it stopped at once through the runner, nothing asked and nothing written", SKIP, (t) => raced(t, { waitMs: 60_000, stop: true }));
