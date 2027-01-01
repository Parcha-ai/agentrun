// The wrap-up on a run with rates (`limits.rates`) counts as the cap does, in the host's dollars: the note's spend, holds
// and typical step, and the tools gate's reading of what the run has taken, each charge at its provider's rate. So a run
// on twice the cap at a rate of 2 winds down as the same run on the cap without rates: told on the same request, its
// tools stopped at the same call, with twice what is left in the note's words. Counted in the providers' dollars instead,
// the note and the gate would read half the spend, and the cap's own refusal would come first: the run parked for a raise
// instead of answering.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { agent, follow, scratch, serve, withEnv, wholeLines } from "./support.mjs";

const WRAPUP = new URL("./fixtures/faux-wrapup.mjs", import.meta.url).pathname;
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const ROW = /^AgentRun: About \$(\d+\.\d\d) left of this run's budget: finish now with your answer\. Don't decline the task because of the budget: give the most useful short answer you can, and if the full task needs more, say what raising the run's budget would add\.$/;
const journalOf = async (store, runId) => (await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT)).entries;

test("pi: a $4 cap at a rate of 2 winds down as a $2 cap without rates: the note on the same request, saying twice what is left, the same writes refused, and the model answers there", { timeout: 300_000 }, async (t) => {
  const dir = await scratch(t);
  const { api, store } = await serve(t, { faux: WRAPUP });
  assert.equal((await api("POST", "/agents", agent("wrap-rated", { instructions: "Write the pages.", tools: ["write"] }))).status, 201);
  const runOf = async (name, limits) => {
    const calls = join(dir, `${name}.jsonl`);
    withEnv(t, { AGENTRUN_TEST_FAUX_CALLS: calls });
    const started = await api("POST", "/agents/wrap-rated/runs", { input: { content: "go" }, limits });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    await follow(api, runId, ENDED, { deadlineMs: 240_000 });
    const run = (await api("GET", `/runs/${runId}`)).body;
    const timeline = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
    const rows = timeline.filter((row) => row.kind === "phase" && ROW.test(row.summary ?? ""));
    const refused = timeline.filter((row) => row.kind === "tool_result" && `${row.text ?? ""} ${row.summary ?? ""}`.includes("Budget nearly spent")).length;
    const seen = wholeLines(readFileSync(calls, "utf8")).map((line) => JSON.parse(line));
    const told = (await journalOf(store, runId)).filter((entry) => entry.kind === "agentrun.cap_wrapup").map((entry) => entry.data.capUsd);
    const read = { run, rows: rows.map((row) => row.summary), left: rows.length === 1 ? Number(ROW.exec(rows[0].summary)[1]) : undefined, refused, requests: seen.length, noted: seen.findIndex((call) => call.note), told };
    t.diagnostic(`${name}: ${run.status} ${run.pending?.kind ?? ""} ${JSON.stringify({ rows: read.rows, refused, requests: read.requests, noted: read.noted, told, cost: run.cost?.usd })}`);
    return read;
  };
  const plain = await runOf("plain", { time_usd: 0, other_usd: 2 });
  assert.deepEqual([plain.run.status, plain.run.result?.final_answer], ["completed", "Wrapping up: the pages so far are the answer."], JSON.stringify(plain.run.pending ?? plain.run.error));
  assert.equal(plain.rows.length, 1, JSON.stringify(plain.rows));
  // Every provider at 2, so whichever the faux model names (or none) counts at 2.
  const rated = await runOf("rated", { time_usd: 0, other_usd: 4, rates: { anthropic: 2, openai: 2 } });
  assert.deepEqual([rated.run.status, rated.run.result?.final_answer], ["completed", "Wrapping up: the pages so far are the answer."], `the rated run answers on the note rather than parking at its cap: ${JSON.stringify(rated.run.pending ?? rated.run.error)}`);
  assert.equal(rated.rows.length, 1, `one row: ${JSON.stringify(rated.rows)}`);
  // The same requests, the note on the same one, and the same writes refused before it.
  assert.deepEqual([rated.requests, rated.noted, rated.refused], [plain.requests, plain.noted, plain.refused], "the rated run winds down where the unrated one does");
  // What is left in the host's dollars: twice the unrated figure (each rounded to the cent).
  assert.ok(Math.abs(rated.left - 2 * plain.left) <= 0.011, `told $${rated.left} left at 2, $${plain.left} without rates`);
  assert.deepEqual([plain.told, rated.told], [[2], [4]], "each told under its own cap");
  // What it reports spent stays the providers' dollars: the same as the unrated run's.
  assert.ok(Math.abs(rated.run.cost.usd - plain.run.cost.usd) < 1e-6, `cost.usd ${rated.run.cost.usd} at 2, ${plain.run.cost.usd} without rates`);
  assert.equal(rated.run.stopped_for, "budget", "wound down for its cap");
});
