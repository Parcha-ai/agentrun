// A run waiting on the agent's question (ask_person) carries the question's waiting row in its served Timeline (GET
// /v2/runs/{id}/timeline, run-timeline-served.ts), as its view does (store-view withAsks) and main's served Timeline did:
// the console's "The agent asks" box reads the question from the newest waiting row, so without it a run that waited on
// something else before (a browser hand-over) shows that earlier wait's words as the agent's question.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { follow, serve, withEnv } from "./support.mjs";

const FAUX_ASK_GATE = new URL("./fixtures/faux-ask-gate.mjs", import.meta.url).pathname;

test("the timeline shows the pending question and delivers one cancellation phase to a follower waiting there", { timeout: 90_000 }, async (t) => {
  const server = await serve(t, { faux: FAUX_ASK_GATE });
  assert.equal((await server.api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  const started = await server.api("POST", "/agents/asker/runs", { input: { content: "Ask: Shall I go on?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["input_required"]);
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([view.status, view.state, view.pending?.kind, view.pending?.question], ["input_required", "waiting", "question", "Shall I go on?"], JSON.stringify(view.pending));
  const { rows, next_after } = (await server.api("GET", `/runs/${runId}/timeline`)).body;
  const waiting = rows.filter((row) => row.kind === "waiting");
  assert.equal(waiting.length, 1, `one waiting row: ${JSON.stringify(rows.map((row) => [row.kind, row.summary]))}`);
  assert.equal(waiting[0].summary, "Waiting for you: Shall I go on?");
  assert.equal(waiting[0].text, "Shall I go on?", "its text, the question the box shows");
  assert.equal(rows.at(-1)?.kind === "waiting" || rows.findLastIndex((row) => row.kind === "waiting") > rows.findLastIndex((row) => row.kind === "tool_result"), true, "after the call's result");

  const cancel = await server.api("POST", `/runs/${runId}/cancel`, {});
  assert.equal(cancel.status, 202, JSON.stringify(cancel.body));
  const ended = await follow(server.api, runId, ["cancelled"], { after: next_after });
  const cancelled = (row) => row.kind === "phase" && row.summary === "Run cancelled";
  const phases = ended.rows.filter(cancelled);
  assert.equal(phases.length, 1, "a follower at the question sees the cancellation");
  const replay = (await server.api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.deepEqual(replay.filter(cancelled), phases);
  assert.ok(phases[0].seq > waiting[0].seq);
  assert.equal(phases[0].created_at, (await server.api("GET", `/runs/${runId}`)).body.ended_at);
});

test("a question that echoes a value the server holds as a key shows it cut in its waiting row, never in the clear, as every row of the run is", { timeout: 90_000 }, async (t) => {
  // A test key, no real one: the server holds every *_API_KEY value it starts with in the run's one cut.
  const held = `held-${randomBytes(16).toString("hex")}`;
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const server = await serve(t, { faux: FAUX_ASK_GATE });
  assert.equal((await server.api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Ask.", tools: ["ask_person"] } })).status, 201);
  const started = await server.api("POST", "/agents/asker/runs", { input: { content: `Ask: Shall I sign in with ${held}?` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["input_required"]);
  const timeline = (await server.api("GET", `/runs/${runId}/timeline`)).body;
  const [waiting] = timeline.rows.filter((row) => row.kind === "waiting");
  assert.ok(waiting, `a waiting row: ${JSON.stringify(timeline.rows.map((row) => [row.kind, row.summary]))}`);
  assert.equal(waiting.summary, "Waiting for you: Shall I sign in with [redacted]?");
  assert.equal(waiting.text, "Shall I sign in with [redacted]?");
  assert.ok(!JSON.stringify(timeline).includes(held), "the held value is in no row of the Timeline");
});
