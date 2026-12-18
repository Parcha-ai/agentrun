// A model request the host refuses (the run's spend cap) is answered by no model. A CLI harness that writes the proxy's
// 400 as its own assistant message (Claude Code's "API Error: 400 …") never makes that the run's final answer: the turn
// ends with a structured stop, the refusal's code and the cap's figures as fields and no words, and the person reads the
// host's own sentence (the pause's). pi records the same refusal as a failed request, never as an answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, journalOf, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
/** What Claude Code writes as its assistant message when the model proxy answers its request 400. */
const CLI_WORDS = "API Error: 400 refused before it was sent: spend_cap_reached (out of budget): Not sent: the next step needs at least $0.11, and this run's cap is $0.05.";

for (const harness of ["claude-agent", "codex", "pi"]) {
  test(`${harness}: a request the cap refuses is no final answer, whatever the harness writes after it; a CLI turn ends with the cap's stop, its code and figures as fields`, { timeout: 90_000 }, async (t) => {
    const cli = harness !== "pi";
    const { api, data } = await serve(t, { faux: OUTPUT_PRICED, ...(cli ? { harnessTable: fauxTable(FAUX_HARNESS) } : {}) });
    const id = `refused-${harness}`;
    assert.equal((await api("POST", "/agents", agent(id, cli ? { harness, instructions: `Answer a refusal as the CLI does: ${CLI_WORDS}` } : {}))).status, 201);
    const { run_id } = (await api("POST", `/agents/${id}/runs`, { input: { content: "go" }, max_cost_usd: 0.05 })).body;
    const { rows } = await follow(api, run_id, SETTLED);
    const view = (await api("GET", `/runs/${run_id}`)).body;
    assert.deepEqual([view.status, view.pending?.kind], ["input_required", "budget"], JSON.stringify({ status: view.status, pending: view.pending, error: view.error }));
    assert.deepEqual(rows.filter((row) => row.kind === "final_answer").map((row) => row.text), [], "no final answer");
    assert.deepEqual(rows.filter((row) => JSON.stringify(row).includes("API Error")).map((row) => [row.kind, row.summary]), [], "the CLI's words are on no row");
    assert.equal(view.result?.final_answer ?? null, null);
    if (!cli) return;
    // The turn's end: failed, with the refusal's code and the cap's figures as numbers, the pause's own; no error words.
    const ends = journalOf(data, run_id).filter((entry) => entry.kind === "agentrun.turn.end").map((entry) => entry.data);
    assert.equal(ends.length, 1, JSON.stringify(ends));
    const [{ status, error, stop }] = ends;
    assert.deepEqual([status, error, stop?.kind, stop?.limit, stop?.forGood], ["failed", undefined, "spend_cap_reached", "usd", false], JSON.stringify(ends));
    assert.deepEqual(Object.entries(stop).filter(([key, value]) => !["kind", "limit", "forGood"].includes(key) && typeof value !== "number"), [], `kind, limit, permanence and figures only: ${JSON.stringify(stop)}`);
    assert.deepEqual([stop.spentUsd, stop.needsUsd], [view.pending.spent_usd, view.pending.needs_usd], JSON.stringify({ stop, pending: view.pending }));
    assert.equal(typeof stop.leastCapUsd, "number", JSON.stringify(stop));
  });
}

test("claude-agent: what the model said before the refused request stays its message, on the record before the pause; only the CLI's words after the refusal are dropped", { timeout: 90_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED, harnessTable: fauxTable(FAUX_HARNESS) });
  assert.equal((await api("POST", "/agents", agent("said-first", { harness: "claude-agent", instructions: `Say "Read it first.", then answer a refusal as the CLI does: ${CLI_WORDS}` }))).status, 201);
  // $0.15: the first request fits; once it is booked at $0.10, the next one's least ($0.1024) does not.
  const { run_id } = (await api("POST", "/agents/said-first/runs", { input: { content: "go" }, max_cost_usd: 0.15 })).body;
  const { rows } = await follow(api, run_id, SETTLED);
  const view = (await api("GET", `/runs/${run_id}`)).body;
  assert.deepEqual([view.status, view.pending?.kind], ["input_required", "budget"], JSON.stringify({ status: view.status, pending: view.pending, error: view.error }));
  const said = rows.filter((row) => row.kind === "final_answer" || row.kind === "text_block");
  assert.deepEqual(said.map((row) => row.text), ["Read it first."], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.deepEqual(rows.filter((row) => JSON.stringify(row).includes("API Error")).map((row) => [row.kind, row.summary]), [], "the CLI's words are on no row");
  const paused = rows.findIndex((row) => row.paused === true);
  assert.ok(paused > rows.indexOf(said[0]), `the model's words come before the pause: ${JSON.stringify(rows.map((row) => [row.kind, row.summary]))}`);
});
