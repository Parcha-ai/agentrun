// A turn that ends of the model's own accord with no answer (no text after its last call) is not the run's answer: the run asks
// the model once more, in the same session, to go on (the server's message, its requests admitted and booked under the
// run's one cap like any turn's), and a second turn with no answer fails the run with no answer (`run_failed`,
// `details.reason` `no_answer`), never completed. The output contract's retry is never sent for an empty answer: what it
// asks for is the answer the run does not have yet. Only a natural stop of a run no person has spoken in since its input
// is asked again: a turn the cap's wrap-up ended, one a person stopped, a harness's halt, and a person's own follow-up
// that shows nothing (a CLI's /compact) end as they did before.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, scratch, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const WRAPUP_SILENT = new URL("./fixtures/faux-wrapup-silent.mjs", import.meta.url).pathname;

/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";
/** The words a run fails in when the turn after that message has no answer either. */
const NO_ANSWER = "The model ended its turn without an answer, and again when asked to go on.";
/** The output contract's retry, by its words' start. */
const RETRY = /^Your final JSON did not match the output schema: /;

const DIGEST = { type: "object", additionalProperties: false, required: ["quiet"], properties: { quiet: { type: "boolean" } } };
const MET = { quiet: true };

/** The server's continue rows a run's timeline shows. */
const continuesOf = (rows) => rows.filter((row) => row.text === CONTINUE);
const retriesOf = (rows) => rows.filter((row) => row.origin === "server" && RETRY.test(row.text ?? ""));

/** A run of agent `id` on `content`, followed to `until`: its view and its timeline's rows. */
async function ranOn(api, id, content, until = ["completed", "failed"]) {
  const started = await api("POST", `/agents/${id}/runs`, { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, until, { deadlineMs: 55_000 });
  return { runId: started.body.run_id, run: (await api("GET", `/runs/${started.body.run_id}`)).body, rows: (await api("GET", `/runs/${started.body.run_id}/timeline`)).body.rows };
}

/** Until `check()` holds, every 50 ms, failing past `ms`. */
async function until(what, check, ms = 30_000) {
  for (const end = Date.now() + ms; !(await check()); ) {
    assert.ok(Date.now() < end, what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("pi: a turn that ends with no answer is asked once, in the same session, to go on; the answer it gives then is the run's", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("quiet"))).status, 201);
  const { run, rows } = await ranOn(api, "quiet", "Answer with nothing, then go on when told.");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.result.final_answer, `Went on: ${CONTINUE}`, "the model read the server's message as its next one, in the same session");
  const asked = continuesOf(rows);
  assert.equal(asked.length, 1, "asked once");
  assert.equal(asked[0].origin, "server", "the server's message, never shown as the person's");
  assert.equal(rows.filter((row) => row.kind === "tool_use").length, 0, "a first turn with no tool call: nothing was called");
});

test("pi: a second turn with no answer fails the run with no answer, never completed: run_failed, details.reason no_answer", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("mute"))).status, 201);
  const { run, rows } = await ranOn(api, "mute", "Answer with nothing.");
  assert.equal(run.status, "failed", JSON.stringify(run.result));
  assert.deepEqual([run.error.code, run.error.message, run.error.details], ["run_failed", NO_ANSWER, { reason: "no_answer" }], JSON.stringify(run.error));
  assert.equal(continuesOf(rows).length, 1, "asked once, never a second time");
});

test("pi with an output schema: an empty answer is asked to go on, never told its json missed; the answer it gives then is checked as any", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("digest", { output_schema: DIGEST }))).status, 201);
  const went = await ranOn(api, "digest", `Answer with nothing, then with this json: ${JSON.stringify(MET)}`);
  assert.equal(went.run.status, "completed", JSON.stringify(went.run.error));
  assert.deepEqual(went.run.result.output, MET, "the answer after the continue is the run's output");
  assert.deepEqual([continuesOf(went.rows).length, retriesOf(went.rows).length], [1, 0], "one continue, no schema retry");
  assert.equal(went.rows.filter((row) => row.kind === "tool_use").length, 0, "a first turn with no tool call: nothing was called");
  const mute = await ranOn(api, "digest", "Answer with nothing.");
  assert.deepEqual([mute.run.status, mute.run.error?.details], ["failed", { reason: "no_answer" }], JSON.stringify(mute.run.error));
  assert.deepEqual([continuesOf(mute.rows).length, retriesOf(mute.rows).length], [1, 0], "no answer is never asked for its json");
});

test("pi: the continue comes only after the turn's tool results are in its history: the call it made runs once, its result before the server's message", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("noted", { tools: ["write"] }))).status, 201);
  const { run, rows } = await ranOn(api, "noted", "Write a note, then answer with nothing, then go on when told.");
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(rows.filter((row) => row.kind === "tool_use").length, 1, "the write ran once");
  const result = rows.findIndex((row) => row.kind === "tool_result");
  const asked = rows.findIndex((row) => row.text === CONTINUE);
  assert.ok(result >= 0 && asked > result, `the write's result, then the continue: ${JSON.stringify(rows.map((row) => [row.kind, row.summary]))}`);
});

test("pi: a person who spoke in the run is there to see its turn: their own message's turn that shows nothing completes the run as before, never asked again", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("chat"))).status, 201);
  const gate = join(await scratch(t), "go");
  const started = await api("POST", "/agents/chat/runs", { input: { content: `Answer with nothing to anyone once ${gate} exists.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await until("the run works", async () => (await api("GET", `/runs/${runId}`)).body.status === "working");
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "/compact" })).status, 202);
  await writeFile(gate, "");
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 55_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(continuesOf(rows).length, 0, "never asked to go on once a person spoke");
});

test("pi: a turn a person stops is not asked to go on: the run ends stopped as before", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("held"))).status, 201);
  const gate = join(await scratch(t), "never");
  const started = await api("POST", "/agents/held/runs", { input: { content: `Answer with nothing to anyone once ${gate} exists.` } });
  const runId = started.body.run_id;
  await until("the run works", async () => (await api("GET", `/runs/${runId}`)).body.status === "working");
  assert.equal((await api("POST", `/runs/${runId}/stop`)).body.stopped, true);
  await follow(api, runId, ["input_required", "completed", "failed"], { deadlineMs: 55_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(run.status, "input_required", JSON.stringify(run.error));
  assert.equal(continuesOf(rows).length, 0, "a stop is never asked to go on");
  assert.ok(!existsSync(gate));
});

test("pi at its cap's wrap-up: a turn with no answer is the cap's end, never asked to go on (completed, stopped_for budget, as before)", { timeout: 240_000 }, async (t) => {
  const { api } = await serve(t, { faux: WRAPUP_SILENT });
  assert.equal((await api("POST", "/agents", agent("wrap", { instructions: "Write the pages.", tools: ["write"] }))).status, 201);
  const runId = (await api("POST", "/agents/wrap/runs", { input: { content: "go" }, max_cost_usd: 2 })).body.run_id;
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 200_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.deepEqual([run.status, run.stopped_for], ["completed", "budget"], JSON.stringify(run.error ?? run.pending));
  assert.equal(continuesOf(rows).length, 0, "the cap's wrap-up is never asked to go on");
  assert.ok(run.cost.usd <= 2, `under its cap: $${run.cost.usd}`);
});

for (const harness of ["claude-agent", "codex", "opencode"]) {
  test(`${harness}: a turn that says a line, calls, then says nothing after its call is asked once to go on; when it says nothing again the run fails with no answer`, { timeout: 120_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    assert.equal((await api("POST", "/agents", agent("before", { harness, instructions: "The first turn says a line, writes, then answers nothing.", tools: ["write"] }))).status, 201);
    const { run, rows } = await ranOn(api, "before", "hi");
    assert.deepEqual([run.status, run.error?.code, run.error?.details], ["failed", "run_failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
    assert.equal(continuesOf(rows).length, 1, "asked once, never a second time");
    const line = rows.findIndex((row) => row.text === "Let me write it.");
    assert.ok(line >= 0 && line < rows.findIndex((row) => row.kind === "tool_use"), "the line before its call");
  });
}

for (const harness of ["claude-agent", "codex"]) {
  test(`${harness}: a first turn that ends after its call with nothing to show is asked once to go on, its requests booked like any turn's; a second fails the run with no answer`, { timeout: 120_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    assert.equal((await api("POST", "/agents", agent("went", { harness, instructions: "The first turn writes, then answers nothing.", tools: ["write"] }))).status, 201);
    const went = await ranOn(api, "went", "hi");
    assert.equal(went.run.status, "completed", JSON.stringify(went.run.error));
    assert.equal(went.run.result.final_answer, "Went on.");
    assert.equal(continuesOf(went.rows).length, 1, "asked once");
    assert.equal(went.rows.filter((row) => row.kind === "tool_use").length, 1, "the write ran once");
    assert.ok(went.rows.findIndex((row) => row.kind === "tool_result") < went.rows.findIndex((row) => row.text === CONTINUE), "its result before the continue");
    assert.deepEqual(went.rows.findLast((row) => row.kind === "usage")?.usage, { usd: 0.004, requests: 4 }, "the continue's requests counted with the run's");

    assert.equal((await api("POST", "/agents", agent("mute", { harness, instructions: "Every turn answers nothing." }))).status, 201);
    const mute = await ranOn(api, "mute", "hi");
    assert.equal(mute.run.status, "failed", JSON.stringify(mute.run.result));
    assert.deepEqual([mute.run.error.code, mute.run.error.details], ["run_failed", { reason: "no_answer" }], JSON.stringify(mute.run.error));
    assert.equal(continuesOf(mute.rows).length, 1, "asked once, never a second time");
  });

  test(`${harness}: a turn its harness halts fails as before, never asked to go on`, { timeout: 120_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    assert.equal((await api("POST", "/agents", agent("halted", { harness, instructions: "The harness halts the turn." }))).status, 201);
    const { run, rows } = await ranOn(api, "halted", "hi");
    assert.equal(run.status, "failed", JSON.stringify(run.result));
    assert.notDeepEqual(run.error.details, { reason: "no_answer" }, JSON.stringify(run.error));
    assert.equal(continuesOf(rows).length, 0, "a halt is never asked to go on");
  });
}
