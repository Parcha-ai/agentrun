// A capped run on a server that absorbs a provider (AGENTRUN_ABSORBED_PROVIDERS): the cap admits each of that provider's
// steps and leaves their charges out of the run's spend, and so does the cap's wrap-up. Its note ("finish now") and its
// tools gate ("Budget nearly spent") count only what the run's cap holds. The same run on a server that absorbs nothing
// (the default) winds down on the same spend. pi on the tests' faux model priced on output only ($100 a million tokens,
// so it keeps back about a least answer, $0.10), reading pages through Parallel's extract ($0.001 a URL) on the server's
// key. Parallel is the faux module and the network a table: no socket leaves the machine, and the key is a canary.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PARALLEL_EXTRACT_USD } from "@parcha/agentrun-web/server";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
/** The tests' faux model priced on output only: its requests cost what they answer, a few hundredths of a cent here. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const PAGES = ["a", "b", "c", "d", "e", "f"].map((page) => `http://public.example/${page}`);
const ENDED = ["completed", "failed", "cancelled", "input_required"];
/** What the run keeps back to answer (a typical step, about $0.001, and a least answer, 1,024 tokens: $0.1024) plus about
 *  $0.0096 of work: the run's own seven model steps cost about $0.0068, its six extracts $0.006. Counted alone, the steps
 *  stay under the wrap-up's line to the end; counted with the extracts, they pass it at the fifth page. */
const CAP_USD = 0.113;
/** The providers a rate may name that the faux model's charges can name. Parallel's, which a rate cannot name, count at
 *  the highest rate given: the same one. */
const RATED = ["anthropic", "openai"];

/** Runs agent `id` (web_fetch on Parallel) over PAGES under CAP_USD on a server that absorbs `absorbed` (unset: none):
 *  the run's view, its timeline and the URLs Parallel was asked to read. With `rate`, the run starts with that rate for
 *  every provider (`limits.rates`) and a cap of CAP_USD at it, in the host's dollars. */
async function readPages(t, id, absorbed, rate) {
  const calls = join(await scratch(t), "parallel.jsonl");
  withEnv(t, { PARALLEL_API_KEY: CANARY, AGENTRUN_TEST_FAUX_PARALLEL_CALLS: calls, ...(absorbed === undefined ? {} : { AGENTRUN_ABSORBED_PROVIDERS: absorbed }) }, ["AGENTRUN_ABSORBED_PROVIDERS", "AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT", "AGENTRUN_TEST_FAUX_PARALLEL_SEARCH", "FIRECRAWL_API_KEY"]);
  const { api } = await serve(t, { faux: OUTPUT_PRICED, fauxParallel: FAUX_PARALLEL, fauxWeb: FAUX_WEB });
  assert.equal((await api("POST", "/agents", agent(id, { tools: ["web_fetch"], tool_settings: { web_fetch: { provider: "parallel" } } }))).status, 201);
  const budget = rate === undefined ? { max_cost_usd: CAP_USD } : { limits: { time_usd: 0, other_usd: CAP_USD * rate, rates: Object.fromEntries(RATED.map((provider) => [provider, rate])) } };
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: `Fetch these pages: ${JSON.stringify(PAGES)}` }, ...budget });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { last } = await follow(api, started.body.run_id, ENDED, { deadlineMs: 150_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const rows = (await api("GET", `/runs/${started.body.run_id}/timeline`)).body.rows;
  const read = (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).flatMap((call) => call.urls ?? []);
  return { status: last.status, view, rows, read };
}

/** The tool results the wrap-up's gate refused, and the server's "finish now" note rows. */
const gated = (rows) => rows.filter((row) => row.kind === "tool_result" && `${row.text ?? ""} ${row.summary ?? ""}`.includes("Budget nearly spent"));
const finishNotes = (rows) => rows.filter((row) => row.kind === "phase" && /^AgentRun: About \$\d+(?:\.\d\d)? left of this run's budget: finish now/.test(row.summary ?? ""));

test("a server that absorbs parallel: a capped run reads every page through Parallel's extract, each charge booked under parallel, and is never wound down for them: no finish-now note, no call refused by the wrap-up", { timeout: 180_000 }, async (t) => {
  const run = await readPages(t, "absorbed-pages", "jev,typesafe,parallel,exa,firecrawl");
  assert.equal(run.status, "completed", JSON.stringify(run.view.error ?? run.view.pending ?? run.view));
  assert.deepEqual(run.read, PAGES, "every page read through Parallel");
  assert.deepEqual(gated(run.rows).map((row) => row.summary), [], "no call refused by the wrap-up");
  assert.deepEqual(finishNotes(run.rows).map((row) => row.summary), [], "no finish-now note");
  assert.equal(run.view.stopped_for, null, "not wound down for the cap");
  assert.ok(run.view.cost.tools_usd >= PAGES.length * PARALLEL_EXTRACT_USD - 1e-9, `each extract booked: ${JSON.stringify(run.view.cost)}`);
});

test("the same run on a server that absorbs nothing (the default): the same Parallel spend winds it down, a page read refused by the wrap-up before the last page", { timeout: 180_000 }, async (t) => {
  const run = await readPages(t, "held-pages");
  assert.equal(run.status, "completed", JSON.stringify(run.view.error ?? run.view.pending ?? run.view));
  assert.ok(run.read.length < PAGES.length, `the wrap-up stopped the reads: ${JSON.stringify(run.read)}`);
  assert.ok(gated(run.rows).length > 0, `a read refused by the wrap-up: ${JSON.stringify(run.rows.filter((row) => row.kind === "tool_result").map((row) => row.summary))}`);
  assert.equal(run.view.budget_refused_calls, gated(run.rows).length, "the view counts the refused reads");
  assert.equal(run.view.stopped_for, "budget", "wound down for its cap");
});

test("a run with rates on a server that absorbs parallel: Parallel's charges stay out of its wrap-up at their rate, so it reads every page as the same run without rates does: no finish-now note, no call refused", { timeout: 180_000 }, async (t) => {
  // At a rate of 8 the cap is 8 times CAP_USD, and the run's own steps and holds count 8 times their dollars. Parallel's
  // six extracts count 8 times theirs in the cap's reading too ($0.048), and the gate leaves all of it out. (This run's
  // note is told at its first request, its budget with nothing priced yet, so the note's own figures are not read here.)
  const run = await readPages(t, "absorbed-rated-pages", "jev,typesafe,parallel,exa,firecrawl", 8);
  assert.equal(run.status, "completed", JSON.stringify(run.view.error ?? run.view.pending ?? run.view));
  assert.deepEqual(run.read, PAGES, "every page read through Parallel");
  assert.deepEqual(gated(run.rows).map((row) => row.summary), [], "no call refused by the wrap-up");
  assert.deepEqual(finishNotes(run.rows).map((row) => row.summary), [], "no finish-now note");
  assert.equal(run.view.stopped_for, null, "not wound down for the cap");
});

test("the same run with rates on a server that absorbs nothing: Parallel's spend at its rate winds it down as it does without rates, a page read refused by the wrap-up before the last page", { timeout: 180_000 }, async (t) => {
  const run = await readPages(t, "held-rated-pages", undefined, 8);
  assert.equal(run.status, "completed", JSON.stringify(run.view.error ?? run.view.pending ?? run.view));
  assert.ok(run.read.length < PAGES.length, `the wrap-up stopped the reads: ${JSON.stringify(run.read)}`);
  assert.ok(gated(run.rows).length > 0, `a read refused by the wrap-up: ${JSON.stringify(run.rows.filter((row) => row.kind === "tool_result").map((row) => row.summary))}`);
  assert.equal(run.view.stopped_for, "budget", "wound down for its cap");
});
