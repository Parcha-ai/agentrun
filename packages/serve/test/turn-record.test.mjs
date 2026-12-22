// A run ends on its turn's end record (pi's settlement of the person's message, the bridge's turn end on claude-agent and
// codex), never on the order of its rows or on when its door read idle. One case per way the row order went wrong, on
// each harness that can take it: pi on the faux model, claude-agent and codex on the faux harness. Every case also
// checks that the first terminal status a poller reads is the run's last. No model, no network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { agent, follow, scratch, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const WEB_HOLD = new URL("./fixtures/faux-web-hold.mjs", import.meta.url).pathname;
/** The faux model priced on output only ($100 per million tokens): a request's hold is above $0. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const TERMINAL = ["completed", "failed", "cancelled"];
const ADAPTERS = ["claude-agent", "codex"];
const ALL = ["pi", ...ADAPTERS];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a run of a new agent on `harness` whose turn `phrase` scripts: the faux harness reads it from the agent's
 *  instructions, the faux model from the run's first message, so both get it. */
async function start(api, harness, phrase, { id = `${harness}-${Math.random().toString(36).slice(2, 8)}`, tools = [], input = phrase, ...run } = {}) {
  const definition = harness === "pi" ? { tools } : { harness, instructions: phrase, tools };
  assert.equal((await api("POST", "/agents", agent(id, definition))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: input }, ...run });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
}

/** Reads the run every 50 ms until `until(view)`; the view then, and every status read on the way (each change once). */
async function watch(api, runId, until, what, { deadlineMs = 30_000, seen = [] } = {}) {
  for (const end = Date.now() + deadlineMs; ; await sleep(50)) {
    const { body: view } = await api("GET", `/runs/${runId}`);
    if (seen.at(-1) !== view.status) seen.push(view.status);
    if (until(view)) return { view, seen };
    assert.ok(Date.now() < end, `${what}: the run reads ${view.status}/${view.state}, answer ${JSON.stringify(view.result?.final_answer)} (statuses read: ${seen.join(" > ")})`);
  }
}

/** Follows the run to its settled end, then checks the first terminal status read in `seen` is that end. */
async function endsAs(api, runId, seen, status) {
  await follow(api, runId, TERMINAL, { deadlineMs: 60_000 });
  const { body: view } = await api("GET", `/runs/${runId}`);
  assert.equal(view.status, status, JSON.stringify({ error: view.error, result: view.result }));
  const first = seen.find((s) => TERMINAL.includes(s));
  assert.equal(first ?? view.status, view.status, `the first terminal status read is the run's last: ${seen.join(" > ")} > ${view.status}`);
  return view;
}

const terminal = (view) => TERMINAL.includes(view.status);
const rowsOf = async (api, runId) => (await api("GET", `/runs/${runId}/timeline`)).body.rows;
const until = async (what, check, ms = 30_000) => {
  for (const end = Date.now() + ms; !(await check()); await sleep(50)) assert.ok(Date.now() < end, what);
};

// ---- a pi turn whose final stop shows no text (#1450, #1453) ------------------------------------------------------

// A stop with no answer (an empty text block, only a thinking block, no content at all) is asked once to go on; a model
// that stops with no answer again ends the run failed with no answer (empty-final-turn.test.mjs), never working for good.
for (const [what, phrase] of [["one empty text block (#1450)", "Answer with one empty text block."], ["only a thinking block (#1453)", "Answer only by thinking."], ["no content at all (#1453)", "Answer with no content."]]) {
  test(`pi: a final stop of the model's own with ${what}, again when asked to go on, ends the run failed with no answer`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t);
    const runId = await start(api, "pi", phrase);
    const { seen } = await watch(api, runId, terminal, "the stop ends the turn");
    const view = await endsAs(api, runId, seen, "failed");
    assert.deepEqual([view.error?.code, view.error?.details], ["run_failed", { reason: "no_answer" }], JSON.stringify(view.error));
  });
}

for (const [what, follow_up] of [["only a thinking block", "Now answer only by thinking."], ["no content at all", "Now answer with no content."]]) {
  test(`pi: a follow-up whose final stop has ${what} completes the run with no answer, never the earlier turn's answer`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t);
    const runId = await start(api, "pi", "hi");
    await follow(api, runId, ["completed"], { deadlineMs: 55_000 });
    assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "On hi: done.");
    assert.equal((await api("POST", `/runs/${runId}/messages`, { content: follow_up })).status, 202);
    const { seen } = await watch(api, runId, (view) => terminal(view) && view.result?.final_answer !== "On hi: done.", "the follow-up's stop ends the run", { seen: [] });
    const view = await endsAs(api, runId, seen, "completed");
    assert.equal(view.result?.final_answer, null, "the follow-up's own answer: no text, and not the earlier answer");
  });
}

// ---- an answerless claude-agent or codex turn (#1424: /compact, a cost-only request) ---------------------------------

for (const harness of ADAPTERS) {
  test(`${harness}: a follow-up whose turn ends with nothing to show (a /compact) completes the run at once, with no answer`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    const runId = await start(api, harness, "The second turn answers nothing.", { input: "hi" });
    await follow(api, runId, ["completed"], { deadlineMs: 55_000 });
    assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "/compact" })).status, 202);
    const { seen } = await watch(api, runId, (view) => terminal(view) && view.result?.final_answer !== "Answer 1.", "the answerless turn ends the run", { deadlineMs: 20_000 });
    const view = await endsAs(api, runId, seen, "completed");
    assert.equal(view.result?.final_answer, null, "the turn's own answer: none, never the earlier turn's");
  });
}

// ---- a cancel and the run's end ---------------------------------------------------------------------------------------

for (const harness of ADAPTERS) {
  test(`${harness}: a cancel after the turn's answer is in, before the turn is over, ends the run cancelled; it reads cancelled from the 202 on, never completed`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    const signal = join(await scratch(t), "admitted");
    const runId = await start(api, harness, `Answer, then hold a request unanswered (signal ${signal}).`, { input: "hi" });
    await until("the second request is admitted", async () => existsSync(signal));
    await until("the answer's row is in", async () => (await rowsOf(api, runId)).some((r) => r.kind === "final_answer" && r.text === "Done."));
    const seen = [(await api("GET", `/runs/${runId}`)).body.status];
    const cancel = await api("POST", `/runs/${runId}/cancel`, {});
    assert.deepEqual([cancel.status, cancel.body.cancel_requested, cancel.body.already_terminal, cancel.body.status], [202, true, false, "cancelled"], JSON.stringify(cancel.body));
    seen.push(cancel.body.status);
    await watch(api, runId, terminal, "the cancel ends the run", { seen });
    const view = await endsAs(api, runId, seen, "cancelled");
    assert.equal(view.result, null, JSON.stringify(view.result));
  });

  // The cut request is booked on the run's one ledger before its end (a lost request, at what its cap held: on the faux
  // model, free, $0), so no cost comes in after the cancel to take a capped run past its cap: a request's booking is never
  // past its hold, and every hold was admitted under the cap.
  test(`${harness}: a cancel that cuts a request in flight books it before the run's end, which reads cancelled from the 202 on, never failed`, { timeout: 90_000 }, async (t) => {
    const signal = join(await scratch(t), "admitted");
    const { api, store } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    const runId = await start(api, harness, `Answer, then hold a request the cancel cuts and books (signal ${signal}).`, { input: "hi", max_cost_usd: 0.001 });
    await until("the second request is admitted", async () => existsSync(signal));
    await until("the answer's row is in, under the cap", async () => (await rowsOf(api, runId)).some((r) => r.kind === "final_answer" && r.text === "Done."));
    const seen = [(await api("GET", `/runs/${runId}`)).body.status];
    assert.equal(seen[0], "working", "under the cap until the cancel");
    const cancel = await api("POST", `/runs/${runId}/cancel`, {});
    assert.deepEqual([cancel.status, cancel.body.cancel_requested], [202, true], JSON.stringify(cancel.body));
    seen.push(cancel.body.status);
    await watch(api, runId, terminal, "the cancel ends the run", { seen });
    const view = await endsAs(api, runId, seen, "cancelled");
    const entries = await runEntries(store, runId, BACKGROUND_CONTEXT);
    const cut = entries.findIndex((entry) => entry.kind === RUNNER_RECORDS.turn && entry.data?.rule === "lost:cut");
    const ended = entries.findIndex((entry) => entry.kind === KINDS.end);
    assert.ok(cut >= 0 && cut < ended, `the cut request is booked before the run's end: ${JSON.stringify(entries.map((entry) => [entry.kind, entry.data?.rule]))}`);
    assert.equal(entries[cut].data.bookedUsd, 0, JSON.stringify(entries[cut].data));
    assert.equal(view.cost?.usd, 0.0005, `the answer's cost, and the cut request's $0: ${JSON.stringify(view.cost)}`);
  });

  // The same on a priced model (output at $100 per million tokens), whose hold is above $0: the cut request is booked at
  // what the cap held for it, never at $0 and never at the $0.002 the harness says for it, so the $0 above is the free
  // model's figure and not a booking that skipped the hold.
  test(`${harness}: on a priced model, a cancel that cuts a request in flight books it at its hold before the run's end`, { timeout: 90_000 }, async (t) => {
    const signal = join(await scratch(t), "admitted");
    const { api, store } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), faux: OUTPUT_PRICED });
    const runId = await start(api, harness, `Answer, then hold a request the cancel cuts and books (signal ${signal}).`, { input: "hi", max_cost_usd: 10 });
    await until("the second request is admitted", async () => existsSync(signal));
    await until("the answer's row is in, under the cap", async () => (await rowsOf(api, runId)).some((r) => r.kind === "final_answer" && r.text === "Done."));
    const seen = [(await api("GET", `/runs/${runId}`)).body.status];
    assert.equal(seen[0], "working", "under the cap until the cancel");
    const cancel = await api("POST", `/runs/${runId}/cancel`, {});
    assert.deepEqual([cancel.status, cancel.body.cancel_requested], [202, true], JSON.stringify(cancel.body));
    seen.push(cancel.body.status);
    await watch(api, runId, terminal, "the cancel ends the run", { seen });
    await endsAs(api, runId, seen, "cancelled");
    const entries = await runEntries(store, runId, BACKGROUND_CONTEXT);
    const cut = entries.findIndex((entry) => entry.kind === RUNNER_RECORDS.turn && entry.data?.rule === "lost:cut");
    const ended = entries.findIndex((entry) => entry.kind === KINDS.end);
    assert.ok(cut >= 0 && cut < ended, `the cut request is booked before the run's end: ${JSON.stringify(entries.map((entry) => [entry.kind, entry.data?.rule]))}`);
    const booking = entries[cut];
    assert.equal(entries.filter((entry) => entry.kind === RUNNER_RECORDS.turn).length, 2, "the answer and the cut request, each booked once");
    const admitted = entries.find((entry) => entry.kind === RUNNER_RECORDS.request && entry.conversationId === booking.conversationId && entry.data?.turn === booking.data.turn);
    assert.ok(typeof admitted?.data?.heldUsd === "number" && admitted.data.heldUsd > 0, `its hold is above $0: ${JSON.stringify(admitted?.data)}`);
    assert.equal(booking.data.bookedUsd, admitted.data.heldUsd, `booked at the hold the cap admitted it at: ${JSON.stringify({ booked: booking.data, admitted: admitted.data })}`);
  });
}

// SKIP (follow-up #2089): a cancel while a pi turn holds on a tool does not end the run cancelled
test("pi: a cancel while a turn holds on a tool ends the run cancelled from the 202 on, never completed", { timeout: 90_000 }, async (t) => {
  const { api } = await serve(t, { fauxWeb: WEB_HOLD });
  const dir = await scratch(t);
  const runId = await start(api, "pi", `Fetch the pages held until ${join(dir, "one")} and ${join(dir, "two")}.`, { tools: ["web_fetch"] });
  await until("the turn holds on its first fetch", async () => (await rowsOf(api, runId)).some((r) => r.kind === "tool_use"));
  const seen = [(await api("GET", `/runs/${runId}`)).body.status];
  const cancel = await api("POST", `/runs/${runId}/cancel`, {});
  assert.deepEqual([cancel.status, cancel.body.cancel_requested, cancel.body.status], [202, true, "cancelled"], JSON.stringify(cancel.body));
  seen.push(cancel.body.status);
  await writeFile(join(dir, "one"), "");
  await watch(api, runId, terminal, "the cancel ends the run", { seen });
  await endsAs(api, runId, seen, "cancelled");
  // The second fetch may still be held in this process (the cut turn's fetch ends only at its own timeout): let it go,
  // so nothing keeps the test's process alive once its cases are done.
  await writeFile(join(dir, "two"), "");
});

// ---- an answerless turn after failing parallel calls ----------------------------------------------------------------

for (const harness of ALL) {
  // SKIP (follow-up #2089): a turn whose two parallel calls fail and that stops with no text does not end the run
  test(`${harness}: a turn whose two parallel calls fail and that then stops with no text ends the run, never working for good`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    // On claude-agent the answer's cost comes in after its calls ran, as the Claude CLI's does: results before calls.
    const phrase = harness === "claude-agent" ? "Fetch two pages at once and both fail (booked late), then stop." : "Fetch two pages at once and both fail, then stop.";
    const runId = await start(api, harness, phrase, { tools: ["web_fetch"] });
    await until("both calls fail", async () => (await rowsOf(api, runId)).filter((r) => r.kind === "tool_result" && r.tool_status === "failed").length >= 2);
    const { seen } = await watch(api, runId, terminal, "the turn's end ends the run");
    const view = await endsAs(api, runId, seen, "failed");
    assert.deepEqual([view.error?.code, view.error?.details], ["run_failed", { reason: "no_answer" }], "the turn said nothing, and again when asked to go on: no answer");
  });
}

// ---- a turn the harness itself ends interrupted (no stop, no cancel) -------------------------------------------------

for (const harness of ADAPTERS) {
  test(`${harness}: a turn the harness ends interrupted with no stop or cancel waits for the person (input_required), never working for good; a message goes on`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    const runId = await start(api, harness, "The turn ends interrupted.", { input: "hi", tools: ["read"] });
    const { seen } = await watch(api, runId, (view) => view.status === "input_required" || terminal(view), "the interrupted turn moves the run");
    assert.equal(seen.at(-1), "input_required", seen.join(" > "));
    assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
    await watch(api, runId, terminal, "the next turn ends the run", { seen });
    await endsAs(api, runId, seen, "completed");
  });
}

// ---- a failed turn with a message queued behind it ----------------------------------------------------------------

// The run's status is its last turn's end: the queued message's turn ran and completed, so the run completed, and the
// failed turn stays in its timeline as history, as an error in a chat followed by a good answer does.
for (const harness of ADAPTERS) {
  test(`${harness}: a turn that fails with a message queued behind it, whose own turn then completes, ends the run completed with that turn's answer; the failure stays in the timeline`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), fauxWeb: WEB_HOLD });
    const go = join(await scratch(t), "go");
    const runId = await start(api, harness, `Fail a turn held until ${go}, with a follow-up behind it.`, { input: "hi", tools: ["web_fetch"] });
    // Held on its fetch until `go` exists: the follow-up waits its place behind it.
    await watch(api, runId, (view) => view.status === "working" && view.state === "working", "the first turn works");
    await until("the first turn has the person's message", async () => (await rowsOf(api, runId)).some((r) => r.kind === "user_message"));
    const sent = await api("POST", `/runs/${runId}/messages`, { content: "and then?" });
    // claude-agent and codex steer mid-turn (their facts), so the API answers steer; this faux session takes no steer, so
    // the runner still sends it as the turn behind the failed one. The other harnesses take no message mid-turn: follow_up.
    assert.deepEqual([sent.status, sent.body.mode], [202, harness === "claude-agent" || harness === "codex" ? "steer" : "follow_up"], JSON.stringify(sent.body));
    await writeFile(go, "");
    const { seen } = await watch(api, runId, terminal, "the queued turn ends the run");
    const view = await endsAs(api, runId, seen, "completed");
    assert.equal(view.result?.final_answer, "Answer 2.", "the last turn's answer");
    const rows = await rowsOf(api, runId);
    assert.ok(rows.some((r) => r.kind === "error" && String(r.text ?? r.summary).includes("the faux turn failed")), `the failed turn stays in the timeline: ${JSON.stringify(rows.map((r) => [r.kind, r.summary]))}`);
    assert.deepEqual(rows.filter((r) => r.kind === "user_message").map((r) => r.summary), ["You: hi", "You: and then?"]);
  });
}

// ---- a working turn's liveness -----------------------------------------------------------------------------------

for (const harness of ALL) {
  test(`${harness}: a run working through a long tool phase shows its last progress, advancing as the turn writes, and none once it ends`, { timeout: 90_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), fauxWeb: WEB_HOLD });
    const dir = await scratch(t);
    const [one, two] = [join(dir, "one"), join(dir, "two")];
    const runId = await start(api, harness, `Fetch the pages held until ${one} and ${two}.`, { tools: ["web_fetch"] });
    // Held on the first fetch: once its request's start is in, the turn writes nothing until the fetch ends, so the last
    // progress holds still (read twice, 300 ms apart).
    let held;
    await watch(api, runId, (view) => view.status === "working" && typeof view.last_progress_at === "string", "the run shows its last progress");
    for (let tries = 0; ; tries++) {
      const before = (await api("GET", `/runs/${runId}`)).body.last_progress_at;
      await sleep(300);
      held = (await api("GET", `/runs/${runId}`)).body;
      if (held.last_progress_at === before && held.status === "working") break;
      assert.ok(tries < 50, `the last progress holds still while the fetch holds: ${before} then ${held.last_progress_at}`);
    }
    const first = Date.parse(held.last_progress_at);
    assert.ok(Number.isFinite(first) && first <= Date.now(), JSON.stringify(held.last_progress_at));
    await writeFile(one, "");
    const { view: moved } = await watch(api, runId, (view) => typeof view.last_progress_at === "string" && Date.parse(view.last_progress_at) > first, "the first fetch's end moves the last progress");
    assert.equal(moved.status, "working", "still working: the second fetch holds");
    await writeFile(two, "");
    const { seen } = await watch(api, runId, terminal, "the turn ends");
    const view = await endsAs(api, runId, seen, "completed");
    assert.equal(view.last_progress_at, null, "an ended run has no turn in progress");
  });
}

// ---- a drain cuts a claude-agent turn (the server restarts): it is resumed, not read as a stop ---------------------

test("claude-agent: a turn the server's restart drains mid-way is resumed by the next server and ends completed, never input_required", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const go = join(dir, "go");
  // The start is a server and the runner beside it on one data directory (serve): the restart stops both, the runner first
  // (it lets its run go, cut mid-turn), and the next start's runner claims the run and resumes its session.
  const options = { data, harnessTable: fauxTable(FAUX_HARNESS), drainTimeout: "2s" };
  const one = await serve(t, options);
  let api = one.api;
  const runId = await start(api, "claude-agent", `Hold mid-turn until ${go}.`, { input: "hi", tools: ["read"] });
  await until("the turn holds after its read", async () => (await rowsOf(api, runId)).some((r) => r.kind === "tool_result"));
  await one.stop();
  await writeFile(go, "");
  const two = await serve(t, options);
  api = two.api;
  const { seen } = await watch(api, runId, (view) => terminal(view) || view.status === "input_required", "the next server resumes the turn", { deadlineMs: 90_000 });
  const view = await endsAs(api, runId, seen, "completed");
  assert.equal(view.result?.final_answer, "Resumed and done.");
});
