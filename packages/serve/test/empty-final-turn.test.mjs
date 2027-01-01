// A turn that ends of the model's own accord with no answer (no text after its last call) is not the run's answer: the run asks
// the model once more, in the same session, to go on (the server's message, its requests admitted and booked under the
// run's one cap like any turn's), and a second turn with no answer fails the run with no answer (`run_failed`,
// `details.reason` `no_answer`), never completed. The output contract's retry is never sent for an empty answer: what it
// asks for is the answer the run does not have yet. Only a natural stop of a run no person has opened a turn in since its input
// is asked again: a turn the cap's wrap-up ended, one a person stopped, a harness's halt, and a person's own follow-up
// that shows nothing (a CLI's /compact) end as they did before. A turn a person's message joined is asked too, and with
// nothing again its run ends as it is (message-joins-silent-turn.test.mjs). One whose cap leaves no room to ask again ends as it did
// too, field for field, and its timeline says why it has no answer, in one line (NO_ROOM).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { quiet, rootEntries, SONNET, specCap, STEADY } from "./adapter-pi-cap-support.mjs";
import { agent, follow, journalOf, scratch, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
after(closeOpenSessions);

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const WRAPUP_SILENT = new URL("./fixtures/faux-wrapup-silent.mjs", import.meta.url).pathname;
const TOLD_SILENT = new URL("./fixtures/faux-told-silent.mjs", import.meta.url).pathname;
/** The faux model priced on output only: a request's least is $0.1024, so a $0.105 cap has room for one turn and no more. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;

/** Leases short enough that a crashed runner's run is claimed again within seconds. */
const CRASHABLE = { leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };

/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";
/** The same message to a run told to wrap up near its cap. */
const CONTINUE_NEAR_CAP = "Your last turn ended without an answer, and this run is near its spend cap. Don't start new work or sub-agents. Reply now with your final answer: what is done, and what is not.";
/** The words a run fails in when the turn after that message has no answer either. */
const NO_ANSWER = "The model ended its turn without an answer, and again when asked to go on.";
/** The timeline's one line on a completed run whose turn had no answer and whose cap left no room to ask again. */
const NO_ROOM = "The model gave no answer, and the run's spend cap left no room to ask it again.";
/** The output contract's retry, by its words' start. */
const RETRY = /^Your final JSON did not match the output schema: /;

const DIGEST = { type: "object", additionalProperties: false, required: ["quiet"], properties: { quiet: { type: "boolean" } } };
const MET = { quiet: true };

const PAGES = { instructions: "Write the pages.", tools: ["write"] };

/** The server's continue rows a run's timeline shows. */
const continuesOf = (rows) => rows.filter((row) => row.text === CONTINUE);
const askedNearCap = (rows) => rows.filter((row) => row.text === CONTINUE_NEAR_CAP);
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

test("pi: a person's message that joins the running turn leaves it owing an answer: asked once, and with nothing again the run ends as it is", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("joined"))).status, 201);
  const gate = join(await scratch(t), "go");
  const started = await api("POST", "/agents/joined/runs", { input: { content: `Answer with nothing to anyone once ${gate} exists.` } });
  const runId = started.body.run_id;
  await until("the run works", async () => (await api("GET", `/runs/${runId}`)).body.status === "working");
  for (const content of ["And the date?", "And the hour?"]) assert.equal((await api("POST", `/runs/${runId}/messages`, { content })).status, 202);
  await writeFile(gate, "");
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 55_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(continuesOf(rows).length, 1, "one question for the turn, however many messages joined it");
  assert.equal(rows.filter((row) => row.summary === "The model gave no answer to the last message.").length, 1, JSON.stringify(rows.map((row) => [row.kind, row.summary])));
});

test("pi: a person's message that joins the running turn, its cap leaving no room to ask again: the run ends as it is, with the line that says so", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("joined"))).status, 201);
  const gate = join(await scratch(t), "go");
  const started = await api("POST", "/agents/joined/runs", { input: { content: `Answer with nothing to anyone once ${gate} exists.` }, max_cost_usd: 0.105 });
  const runId = started.body.run_id;
  await until("the run works", async () => (await api("GET", `/runs/${runId}`)).body.status === "working");
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "And the date?" })).status, 202);
  await writeFile(gate, "");
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 55_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(run.status, "completed", JSON.stringify(run.error ?? run.pending));
  assert.equal(continuesOf(rows).length, 0);
  assert.equal(noRoomOf(rows).length, 1, JSON.stringify(rows.map((row) => [row.kind, row.summary])));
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

test("pi at its cap's wrap-up: a turn with no answer is the cap's end, asked for no more than its answer (completed, stopped_for budget, as before)", { timeout: 240_000 }, async (t) => {
  const { api } = await serve(t, { faux: WRAPUP_SILENT });
  assert.equal((await api("POST", "/agents", agent("wrap", { instructions: "Write the pages.", tools: ["write"] }))).status, 201);
  const runId = (await api("POST", "/agents/wrap/runs", { input: { content: "go" }, max_cost_usd: 2 })).body.run_id;
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 200_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.deepEqual([run.status, run.stopped_for], ["completed", "budget"], JSON.stringify(run.error ?? run.pending));
  assert.deepEqual([continuesOf(rows).length, askedNearCap(rows).length], [0, 1], "asked for its answer alone, once");
  assert.ok(run.cost.usd <= 2, `under its cap: $${run.cost.usd}`);
});

/** A run on the told-and-silent model under a $2 cap, about to end its turn with nothing once `gate` exists. */
async function toldSilent(t, words) {
  const { api } = await serve(t, { faux: TOLD_SILENT });
  assert.equal((await api("POST", "/agents", agent("told", PAGES))).status, 201);
  const gate = join(await scratch(t), "go");
  const started = await api("POST", "/agents/told/runs", { input: { content: `${words} once ${gate} exists` }, max_cost_usd: 2 });
  const runId = started.body.run_id;
  const rowsNow = async () => (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  await until("the model read the wrap-up note", () => existsSync(`${gate}.waits`), 100_000);
  const ended = async () => {
    await writeFile(gate, "");
    await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 55_000 });
    return { run: (await api("GET", `/runs/${runId}`)).body, rows: await rowsNow() };
  };
  return { api, runId, ended };
}

test("pi told to wrap up, with room left: a turn with no answer is asked once for its answer alone, which is the run's, its request counted under the cap", { timeout: 240_000 }, async (t) => {
  const { run, rows } = await (await toldSilent(t, "write")).ended();
  assert.deepEqual([run.status, run.stopped_for, run.result.final_answer], ["completed", "budget", "The pages are written."], JSON.stringify(run.error ?? run.pending));
  assert.deepEqual([askedNearCap(rows).length, askedNearCap(rows)[0]?.origin, continuesOf(rows).length], [1, "server", 0]);
  const calls = rows.filter((row) => row.kind === "tool_use").length;
  assert.equal(run.cost.tokens.requests, calls + 2, "the pages' requests, the empty one and the one asked for");
  assert.ok(run.cost.usd <= 2, `under its cap: $${run.cost.usd}`);
});

test("pi told to wrap up, with room left: nothing again ends the run as a told run that says nothing ends, never failed, and never asked twice", { timeout: 240_000 }, async (t) => {
  const { run, rows } = await (await toldSilent(t, "mute")).ended();
  assert.deepEqual([run.status, run.stopped_for, run.error], ["completed", "budget", null], JSON.stringify(run.pending));
  assert.equal(askedNearCap(rows).length, 1);
});

test("pi told to wrap up, with no room left for one more step and an answer: a turn with no answer ends the run with no question", { timeout: 240_000 }, async (t) => {
  const { run, rows } = await (await toldSilent(t, "write until refused")).ended();
  assert.deepEqual([run.status, run.stopped_for, run.budget_refused_calls], ["completed", "budget", 1], JSON.stringify(run.error ?? run.pending));
  assert.deepEqual([askedNearCap(rows).length, continuesOf(rows).length], [0, 0]);
});

test("pi told to wrap up, its cap raised since: a turn with no answer is asked in the usual words, and nothing again fails the run as anywhere", { timeout: 240_000 }, async (t) => {
  const told = await toldSilent(t, "mute");
  const raised = await told.api("PATCH", `/runs/${told.runId}`, { max_cost_usd: 6 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  const { run, rows } = await told.ended();
  assert.deepEqual([run.status, run.error?.details], ["failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
  assert.deepEqual([askedNearCap(rows).length, continuesOf(rows).length], [0, 1]);
});

test("pi told to wrap up: a stop that comes before the turn ends is never answered with a question", { timeout: 240_000 }, async (t) => {
  const told = await toldSilent(t, "write");
  assert.equal((await told.api("POST", `/runs/${told.runId}/stop`)).body.stopped, true);
  const { run, rows } = await told.ended();
  assert.equal(run.status, "input_required", JSON.stringify(run.error));
  assert.equal(askedNearCap(rows).length, 0);
});

/** A claude-agent run under a $1.50 cap whose $0.40 first request makes the wrap-up due, its turn ending with nothing. */
async function toldCli(t, instructions, options = {}) {
  const server = await serve(t, { faux: OUTPUT_PRICED, harnessTable: fauxTable(FAUX_HARNESS), ...options });
  assert.equal((await server.api("POST", "/agents", agent("told", { harness: "claude-agent", instructions, tools: ["read"] }))).status, 201);
  const started = await server.api("POST", "/agents/told/runs", { input: { content: "go" }, max_cost_usd: 1.5 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const ended = async () => {
    await follow(server.api, runId, ["completed", "failed", "input_required"], { deadlineMs: 55_000 });
    return { run: (await server.api("GET", `/runs/${runId}`)).body, rows: (await server.api("GET", `/runs/${runId}/timeline`)).body.rows };
  };
  return { ...server, runId, ended };
}

test("claude-agent told to wrap up, with room left: a turn with no answer is asked once for its answer alone, which is the run's, its request counted under the cap", { timeout: 120_000 }, async (t) => {
  const { run, rows } = await (await toldCli(t, "Near the cap, the first turn answers nothing.")).ended();
  assert.deepEqual([run.status, run.stopped_for, run.result?.final_answer], ["completed", "budget", "What is done."], JSON.stringify(run.error ?? run.pending));
  assert.deepEqual([askedNearCap(rows).length, continuesOf(rows).length], [1, 0]);
  assert.ok(run.cost.tokens.requests >= 3 && run.cost.usd > 0.41 && run.cost.usd <= 1.5, JSON.stringify(run.cost));
});

test("claude-agent told to wrap up: its runner lost while the question is out, the next claim sends it no second time and ends the run as a told run that says nothing", { timeout: 120_000 }, async (t) => {
  const go = join(await scratch(t), "go");
  const told = await toldCli(t, `Near the cap, the first turn answers nothing, the next one's request cut at ${go}.`, { runnerTiming: CRASHABLE });
  const requests = () => journalOf(told.data, told.runId).filter((entry) => entry.kind === "runner.request" && !entry.data.side).length;
  await until("the question's request is admitted", () => requests() === 3);
  await told.crashRunner();
  await writeFile(go, "");
  const { run, rows } = await told.ended();
  assert.deepEqual([run.status, run.stopped_for, run.pending], ["completed", "budget", null], JSON.stringify(run.error ?? run.pending));
  assert.deepEqual([askedNearCap(rows).length, continuesOf(rows).length, requests()], [1, 0, 3], "asked once, its request never sent again");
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

const noRoomOf = (rows) => rows.filter((row) => row.summary === NO_ROOM);

/** A run of agent `id` on `content` under `cap`, followed to its end or pause: its view, its list item and its rows. */
async function cappedOn(api, id, content, cap) {
  const started = await api("POST", `/agents/${id}/runs`, { input: { content }, max_cost_usd: cap });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 100_000 });
  const item = (await api("GET", "/runs?limit=50")).body.runs.find((each) => each.run_id === runId);
  return { runId, run: (await api("GET", `/runs/${runId}`)).body, item, rows: (await api("GET", `/runs/${runId}/timeline`)).body.rows };
}

/** `view` with each id and time that differs from run to run checked for its shape and named in its place. */
function steady(view) {
  const out = structuredClone(view);
  const shapes = {
    run_id: /^[0-9a-f-]{36}$/, revision: /^[0-9a-f-]{36}$/, console_url: /^http:\/\/127\.0\.0\.1:\d+\/#\/runs\/[0-9a-f-]{36}$/,
    created_at: /^\d{4}-.*Z$/, updated_at: /^\d{4}-.*Z$/, ended_at: /^\d{4}-.*Z$/, completed_turn: /^2\.\d+$/,
  };
  for (const [key, shape] of Object.entries(shapes)) {
    if (!(key in out)) continue;
    assert.match(String(out[key]), shape, key);
    out[key] = `<${key}>`;
  }
  return out;
}

/** The whole run object and list item of a silent run at its cap, as the server gave them before its timeline said so
 *  (recorded from it): `own`, what differs between the two runs below. */
function silentAtCap({ id, content, answer, usd, basis, cap, room, tokens }) {
  const cost = { usd, basis, charge_state: null, cap_usd: cap, tokens: { ...tokens, cache_read: 0, cache_write: 0, unmetered: 0 } };
  const line = (kind) => ({ kind, usd: 0, billable_usd: 0, absorbed_usd: 0 });
  const item = {
    run_id: "<run_id>", agent_id: id, agent_version: 1, console_url: "<console_url>", revision: "<revision>", kind: "agentic", sha: null,
    status: "completed", state: "idle", title: content, created_at: "<created_at>", ended_at: "<ended_at>", error: null, review: null,
    pending: null, cost, stopped_for: null, budget_refused_calls: 0, archived_at: null, imported_from: null, trigger: null, labels: {},
    learning: null, path: "agent", workflow: null,
  };
  const run = {
    ...item,
    input: { content }, file_ids: [], place: { mode: "runner" }, claim: null, updated_at: "<updated_at>", completed_turn: "<completed_turn>",
    result: { output: null, final_answer: answer, artifact: { main: null, embeds: [], problem: null } },
    cost: {
      ...cost, tools_usd: 0, billable_usd: usd, learning_usd: 0, all_in_usd: usd, compile_usd: 0, followup_usd: 0, shadow_usd: 0, check_usd: 0, share_usd: 0,
      learning_spend: { room_usd: room, billable_usd: 0, absorbed_usd: 0, bill_usd: usd, lines: ["compile", "followup", "check", "shadow"].map(line) },
    },
    paid_calls_refused: [], refused_messages: [], lost_turns: [], after_message_id: null, audit_of: null,
    learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
    workflow_calls: [], first_choice: null, approvals: "ask", recordings: [], poll_after_ms: 0, last_progress_at: null, learning_receipt: null,
  };
  // The row names its agent; the run itself does not.
  return { run, item: { ...item, agent_name: id } };
}

const SILENT_CLI = { harness: "claude-agent", instructions: "The first turn writes, then answers nothing.", tools: ["write"] };

/** The line is there once, a plain step of the server's, below everything the turn did and above the run's usage. */
function saidOnce(rows) {
  assert.equal(noRoomOf(rows).length, 1, JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.equal(noRoomOf(rows)[0].kind, "phase");
  assert.deepEqual(rows.slice(-2).map((row) => row.kind), ["phase", "usage"], "the run's last words");
  assert.equal(continuesOf(rows).length, 0, "never asked to go on");
}

test("pi: a silent turn whose cap leaves no room to ask again says so in one timeline line; the run object and its list item are as before, field for field", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: WRAPUP_SILENT });
  assert.equal((await api("POST", "/agents", agent("pages", PAGES))).status, 201);
  const { run, item, rows } = await cappedOn(api, "pages", "go", 0.5);
  // The prompt names today, and the estimate counts its letters: a few tokens more or less by the day.
  const { input } = run.cost.tokens;
  assert.ok(Math.abs(input - 2427) <= 5, `${input} input tokens`);
  const before = silentAtCap({ id: "pages", content: "go", answer: "", usd: 0, basis: "estimate", cap: 0.5, room: 0.5, tokens: { input, output: 0, requests: 1 } });
  assert.deepEqual(steady(run), before.run);
  assert.deepEqual(steady(item), before.item);
  saidOnce(rows);
});

test("claude-agent: a silent turn whose cap leaves no room to ask again says so in one timeline line; the run object and its list item are as before, field for field", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED, harnessTable: fauxTable(FAUX_HARNESS) });
  assert.equal((await api("POST", "/agents", agent("pages", SILENT_CLI))).status, 201);
  const { run, item, rows } = await cappedOn(api, "pages", "hi", 0.105);
  const before = silentAtCap({ id: "pages", content: "hi", answer: null, usd: 0.002, basis: "unpriced", cap: 0.105, room: 0.103, tokens: { input: 20, output: 10, requests: 2 } });
  assert.deepEqual(steady(run), before.run);
  assert.deepEqual(steady(item), before.item);
  saidOnce(rows);
});

// Each run the line is not for, beside a silent one at its cap on the same server that has it.
test("pi: the line is not on a run told to wrap up near its cap that said nothing", { timeout: 240_000 }, async (t) => {
  const { api } = await serve(t, { faux: WRAPUP_SILENT });
  assert.equal((await api("POST", "/agents", agent("pages", PAGES))).status, 201);
  const wrapped = await cappedOn(api, "pages", "go", 2);
  assert.deepEqual([wrapped.run.status, wrapped.run.stopped_for, noRoomOf(wrapped.rows).length], ["completed", "budget", 0]);
  saidOnce((await cappedOn(api, "pages", "go", 0.5)).rows);
});

test("claude-agent: the line is not on a run that answered under the same cap", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED, harnessTable: fauxTable(FAUX_HARNESS) });
  assert.equal((await api("POST", "/agents", agent("answers", { harness: "claude-agent", instructions: "Answer." }))).status, 201);
  assert.equal((await api("POST", "/agents", agent("pages", SILENT_CLI))).status, 201);
  const answered = await cappedOn(api, "answers", "hi", 0.105);
  assert.deepEqual([answered.run.status, answered.run.result.final_answer, noRoomOf(answered.rows).length], ["completed", "Answer 1.", 0]);
  saidOnce((await cappedOn(api, "pages", "hi", 0.105)).rows);
});

test("pi: the line is not on a run paused at its cap", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: WRAPUP_SILENT });
  assert.equal((await api("POST", "/agents", agent("pages", PAGES))).status, 201);
  const paused = await cappedOn(api, "pages", "go", 0.05);
  assert.deepEqual([paused.run.status, paused.run.pending?.kind, noRoomOf(paused.rows).length], ["input_required", "budget", 0]);
  saidOnce((await cappedOn(api, "pages", "go", 0.5)).rows);
});

/** One silent pi run at its cap on a store of its own: `start(name, extra)` starts a runner on it, its spec carrying
 *  `extra`; `ended()` is its row once no runner holds it; `kinds()` its root's entries by kind, the line as "line" (read
 *  only while no runner holds the run: the reader opens the session too). */
async function silentRun(t, script = [{ say: "" }, { say: "Went on." }], { capUsd = 0.05, tools = {}, fetch = scriptedOrigin(script), price } = {}) {
  const dataDir = await scratch(t);
  const server = await openSqliteStore({ dataDir, role: "server" });
  const open = [server];
  t.after(async () => {
    for (const each of open.reverse()) await each.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Silent" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  let store;
  const start = async (name, extra = {}) => {
    store = await openSqliteStore({ dataDir, role: "runner" });
    const spec = piAdapterSpec({ script, tools, hooks: quiet }, { fetch, ...(price ? { price } : {}) });
    const capped = { agentId: "agent-1", cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => SONNET } };
    const runner = startRunner({ store, name, ...STEADY, createLoop: createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), ...capped, ...extra })) });
    open.push(store, runner);
    return runner;
  };
  const ended = async () => {
    let row;
    await until("the run ended", async () => ((row = await server.runs.get("run-1")), row.runner === null && ["ended", "stopped", "failed"].includes(row.state)));
    return row;
  };
  const kinds = async () => (await rootEntries(store)).map((entry) => (entry.data?.summary === NO_ROOM ? "line" : entry.kind.replace("agentrun.", "")));
  const asked = async () => (await rootEntries(store)).filter((entry) => JSON.stringify(entry.data ?? {}).includes('"reason":"continue"'));
  return { server, start, ended, kinds, asked };
}

/** A promise and what settles it. */
const signal = () => {
  let tell;
  const told = new Promise((resolve) => (tell = resolve));
  return { told, tell };
};

test("pi: a second claim that ends the run leaves the line there once, whether the first kept the job's end or was lost before it", { timeout: 120_000 }, async (t) => {
  // Lost in its end-of-run step, the job's end kept with its line: the next claim writes the end alone.
  const kept = await silentRun(t);
  const looking = signal();
  const first = await kept.start("runner-a", {
    endOfRun: async (input) => {
      looking.tell();
      await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("aborted");
    },
  });
  await looking.told;
  await first.close();
  await kept.start("runner-b", { endOfRun: async () => undefined });
  assert.equal((await kept.ended()).state, "ended");
  assert.deepEqual((await kept.kinds()).slice(-4), ["line", "end-of-run.job", "phase", "end"], "said with the job's end, the next claim's own start row after it");
  assert.equal((await kept.kinds()).filter((kind) => kind === "line").length, 1);

  // Lost while the end waited on its patch: nothing of the end was written, the line no more than the rest.
  const lost = await silentRun(t);
  const waiting = signal();
  const gone = await lost.start("runner-a", { endPatch: () => (waiting.tell(), new Promise(() => {})) });
  await waiting.told;
  await gone.close();
  assert.ok(!(await lost.kinds()).includes("line"), "a claim that lost the run writes no line");
  await lost.start("runner-b");
  assert.equal((await lost.ended()).state, "ended");
  assert.deepEqual((await lost.kinds()).slice(-2), ["line", "end"]);
  assert.equal((await lost.kinds()).filter((kind) => kind === "line").length, 1);
});

test("pi: a stop or a cancel that takes the end while it waits leaves no line; the same end left alone has it", { timeout: 120_000 }, async (t) => {
  for (const kind of ["stop", "cancel", undefined]) {
    const run = await silentRun(t);
    const waiting = signal();
    const patch = signal();
    await run.start("runner-a", { endPatch: async () => (waiting.tell(), await patch.told, {}) });
    await waiting.told;
    if (kind) {
      const { id } = await run.server.command("run-1", { kind });
      await new Promise((resolve) => setTimeout(resolve, 20 * STEADY.commandPollMs));
      assert.equal((await run.server.commands("run-1", 0)).find((each) => each.id === id)?.refused ?? null, null);
    }
    patch.tell();
    assert.equal((await run.ended()).state, kind ? "stopped" : "ended");
    assert.deepEqual((await run.kinds()).slice(-2), kind ? ["pi.assistant", "end"] : ["line", "end"], kind ?? "left alone");
  }
});

test("pi: a message to the ended run whose turn is silent too adds no second line", { timeout: 120_000 }, async (t) => {
  const run = await silentRun(t, [{ say: "" }, { say: "" }]);
  await run.start("runner-a");
  const { epoch } = await run.ended();
  assert.deepEqual((await run.kinds()).slice(-2), ["line", "end"]);
  await run.server.runs.reopen("run-1", { kind: "steer", body: { text: "And now?" } });
  await until("a later claim took the message", async () => (await run.server.runs.get("run-1")).epoch !== epoch);
  assert.equal((await run.ended()).state, "ended");
  const after = (await run.kinds()).slice((await run.kinds()).indexOf("end") + 1);
  assert.ok(after.includes("pi.user") && after.includes("pi.assistant"), `the later turn was asked and answered nothing: ${after}`);
  assert.ok(!after.includes("line"), `the first turn's line alone: ${after}`);
});

test("pi told to wrap up: its runner lost while the question is out, the next claim asks no second time and ends the run as a told run that says nothing", { timeout: 120_000 }, async (t) => {
  // The first request costs $0.30 of the $1.05 cap: the second is told to wrap up, with room left for a step and an answer.
  const script = [{ call: "note", args: {} }, { say: "" }, { say: "" }];
  const origin = scriptedOrigin(script, [], { inputOf: (body) => (body.messages.some((message) => message.role === "assistant") ? 100 : 100_000) });
  const price = (_model, usage) => ((usage.input ?? 0) * 3 + (usage.output ?? 0) * 15) / 1e6;
  const asking = signal();
  let lost = false;
  const fetch = (url, init) => {
    if (lost || !String(init?.body ?? "").includes("near its spend cap. Don't start")) return origin(url, init);
    asking.tell();
    return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  };
  const run = await silentRun(t, script, { capUsd: 1.05, tools: { note: { name: "note", replaySafe: true, run: async () => "noted" } }, fetch, price });
  const first = await run.start("runner-a");
  await asking.told;
  await first.close();
  lost = true;
  await run.start("runner-b");
  const row = await run.ended();
  assert.deepEqual([row.state, row.summary ?? null], ["ended", null], JSON.stringify(row));
  assert.equal((await run.asked()).length, 1, "the question is on the record once");
});
