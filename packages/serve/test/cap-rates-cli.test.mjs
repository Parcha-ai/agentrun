// A CLI harness's run (codex through the faux harness, priced as Claude Sonnet 5.5) counts its requests at the run's
// rates (`limits.rates`), as the adapter loop's runs do: its spec hands its cap the launch's rateOf (run-limits.ts
// rateOfLimits, through launchAllowancesOf). The same run with and without rates of 2:
//   - on a $0.21 cap without rates it sends request 3, a cache miss billed $0.136, under its hold
//     (cap-never-passed.test.mjs);
//   - on a $0.42 cap at 2 it sends the same requests, each booked at the same providers' dollars;
//   - on a $0.21 cap at 2 its first request's least ($0.13072 of the providers') is $0.26144 of the host's, so nothing
//     is sent and the run parks for a raise, in the host's dollars.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { agent, follow, journalOf, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const SONNET = new URL("./fixtures/faux-sonnet55.mjs", import.meta.url).pathname;
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const MISS = "Grow a Codex-shaped context for 4 requests, missing the cache at request 3.";

/** The providers' dollars the run's records count spent (each session's sessionSpendOf, summed), and each request's
 *  figure. */
function spendOf(data, runId) {
  const entries = journalOf(data, runId).filter((entry) => entry.kind === "runner.request" || entry.kind === "runner.turn");
  let spent = 0;
  const figures = [];
  for (const records of Map.groupBy(entries, (entry) => entry.conversationId).values()) {
    const read = sessionSpendOf(records);
    assert.notEqual(read.spentUsd, null, `every request counted: ${JSON.stringify(records.map((r) => r.data))}`);
    spent += read.spentUsd;
    figures.push(...read.figures.map((one) => one.usd));
  }
  return { spent, figures };
}

test("codex: a CLI run's cap counts its requests at the run's rates: a $0.42 cap at 2 runs as a $0.21 cap without them, and a $0.21 cap at 2 parks at once", { timeout: 240_000 }, async (t) => {
  const { api, data } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), faux: SONNET });
  assert.equal((await api("POST", "/agents", agent("cli-rated", { harness: "codex", instructions: MISS, tools: ["read"] }))).status, 201);
  const runOf = async (limits) => {
    const started = await api("POST", "/agents/cli-rated/runs", { input: { content: "go" }, limits });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ENDED, { deadlineMs: 100_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    const read = { run, ...spendOf(data, started.body.run_id) };
    t.diagnostic(`${JSON.stringify(limits)}: ${run.status} ${run.pending?.kind ?? ""} needs $${run.pending?.needs_usd ?? "-"}, spent $${read.spent.toFixed(4)}: ${JSON.stringify(read.figures)}`);
    return read;
  };
  // Every provider at 2: whichever names the charge (or none does), it counts at 2.
  const rates = { anthropic: 2, openai: 2 };
  const plain = await runOf({ time_usd: 0, other_usd: 0.21 });
  assert.ok(plain.figures.some((usd) => usd !== null && usd > 0.13), `without rates the miss is sent: ${JSON.stringify(plain.figures)}`);
  // Twice the cap at 2: the same requests sent, each booked at the same providers' dollars; its records' spend at 2
  // within its cap, and what it reports spent the providers' dollars.
  const doubled = await runOf({ time_usd: 0, other_usd: 0.42, rates });
  assert.equal(doubled.figures.length, plain.figures.length, `the same requests: ${JSON.stringify([plain.figures, doubled.figures])}`);
  doubled.figures.forEach((usd, i) => assert.ok(Math.abs(usd - plain.figures[i]) < 1e-9, `request ${i}: $${usd}, unrated $${plain.figures[i]}`));
  assert.equal(doubled.run.pending?.kind ?? doubled.run.status, plain.run.pending?.kind ?? plain.run.status);
  assert.ok(doubled.spent * 2 <= 0.42 + 1e-9, `at 2 its records count $${doubled.spent * 2} of the host's on a $0.42 cap`);
  assert.ok(Math.abs(doubled.run.cost.usd - doubled.spent) < 1e-6, `cost.usd ${doubled.run.cost.usd} is the providers' $${doubled.spent}`);
  // The same $0.21 at 2: nothing is sent, and the run parks saying the host's dollars.
  const short = await runOf({ time_usd: 0, other_usd: 0.21, rates });
  assert.deepEqual([short.run.pending?.kind, short.figures], ["budget", []], JSON.stringify(short.run.pending ?? short.run.error));
  assert.match(short.run.pending.said, /needs at least \$0\.27, and this run's cap is \$0\.21/, short.run.pending.said);
  assert.equal(short.run.cost.usd, 0);
});
