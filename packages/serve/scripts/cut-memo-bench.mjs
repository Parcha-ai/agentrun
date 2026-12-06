#!/usr/bin/env node
// What reading many runs in turn costs once their cuts are kept (store-reads/journal.ts rowCutsOnce, wholeAnswers;
// store-view.ts keptOnce): a store of --runs web-heavy runs (each --searches web searches, a held value in some of their
// results, and a long answer holding it), read in turn --rounds times as a console reads a run (its view, its Timeline's
// view and its served rows). It prints, for the first round and for the rounds after it: how many texts and answers
// were cut again (a memo miss), the share of the first round's cuts made again, the ms a read took (p50, p95), the bytes
// the cut memo counts against its bound, and the heap and RSS after a collection. Each run's served bytes are hashed
// (`served`), so two builds can be shown to serve the same bytes. On demand, never on a PR: nothing here fails on time.
// Run it from packages/serve after a build:
//   node --expose-gc scripts/cut-memo-bench.mjs [--runs 50] [--searches 60] [--rounds 4] [--bound-mb N] [--json]
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";

const { values: args } = parseArgs({ options: { runs: { type: "string", default: "50" }, searches: { type: "string", default: "60" }, rounds: { type: "string", default: "4" }, "bound-mb": { type: "string" }, json: { type: "boolean", default: false } } });
const RUNS = Number(args.runs);
const SEARCHES = Number(args.searches);
const ROUNDS = Number(args.rounds);
// --bound-mb is handed to the server's modules as a server takes it, through AGENTRUN_CUT_CACHE_MB before they load, so
// every memo it sizes takes it; cutBudget is set too, for a build that reads no such variable.
if (args["bound-mb"] !== undefined) process.env.AGENTRUN_CUT_CACHE_MB = args["bound-mb"];
const { answerPasses, cutPasses } = await import("../dist/key-refusal.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const journalReads = await import("../dist/store-reads/journal.js");
const { cutBudget, cutsKeptOf, forgetServedAnswers } = journalReads;
const { openSqliteStore } = await import("../dist/store/index.js");
const { runViewOverStore, timelineOverStore } = await import("../dist/store-view.js");
if (args["bound-mb"] !== undefined) cutBudget.bytes = Math.floor(Number(args["bound-mb"]) * 1024 * 1024);
const T0 = Date.parse("2026-11-08T05:00:00Z");
// A held value of 24 characters in no secret's shape, joined here so no line reads as one.
const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const words = (n, seed) => Array.from({ length: n }, (_, i) => ["widget", "part", "supplier", "price", "report", "market", "filing", "review"][(i * 7 + seed) % 8]).join(" ");

/** Search `n` of run `r`: five results with a title and a long snippet, the held value in one result of every third. */
const searchOf = (r, n) => JSON.stringify({
  query: `widgets ${r} ${n}`,
  results: Array.from({ length: 5 }, (_, i) => ({
    url: `https://h${i}.example/${r}/${n}/${i}`,
    title: `Widget ${r}.${n}.${i} ${words(6, n + i)}`,
    snippet: `${words(90, r + n + i)}${i === 2 && n % 3 === 0 ? ` code ${KEY} noted` : ""}.`,
  })),
});
const ANSWER = `${words(900, 3)}. The code is ${KEY}.`;

async function makeRun(store, runId) {
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Research the widget market." }, title: "Widget research", place: { mode: "runner" } } });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: T0 }] } });
  const writes = [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Research the widget market." })];
  const r = Number(runId.slice(4));
  for (let n = 1; n <= SEARCHES; n++) {
    writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "web_search", arguments: { query: `widgets ${r} ${n}` } }] }));
    writes.push(await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "web_search", content: [{ type: "text", text: searchOf(r, n) }], isError: false }));
  }
  writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: ANSWER }] }));
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended" });
}

const deps = { origin: "https://run.test", serverSecrets: () => [KEY], sealKey: undefined, keyEnv: () => ({}) };
async function read(store, runId) {
  const [cuts, answers] = [cutPasses.count, answerPasses.count];
  const start = process.hrtime.bigint();
  const run = await runViewOverStore(store, runId, deps);
  const view = await timelineOverStore(store, runId, deps);
  const rows = await servedTimelineRows(deps, store, runId, BACKGROUND_CONTEXT);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  const bytes = JSON.stringify([run, view, rows]);
  if (bytes.includes(KEY)) throw new Error(`${runId}: the held value was served`);
  return { ms, cuts: cutPasses.count - cuts, answers: answerPasses.count - answers, digest: createHash("sha256").update(bytes).digest("hex") };
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const mib = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
function memory() {
  globalThis.gc?.();
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed };
}

const dir = mkdtempSync(join(tmpdir(), "cut-memo-bench-"));
try {
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server", now: () => T0 });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Research." } });
  const ids = Array.from({ length: RUNS }, (_, i) => `run-${i}`);
  for (const id of ids) await makeRun(store, id);
  // One run read twice in a row, apart from the rest, under no bound: what its second read still cuts is what no memo
  // keeps (the view's title), whatever --bound-mb says. Its cuts are then forgotten and the bound put back.
  const probe = `run-${RUNS}`;
  await makeRun(store, probe);
  const bound = cutBudget.bytes;
  cutBudget.bytes = Number.MAX_SAFE_INTEGER;
  await read(store, probe);
  const steady = (await read(store, probe)).cuts;
  cutBudget.bytes = bound;
  forgetServedAnswers(store, probe);
  const before = memory();
  const rounds = [];
  const digests = new Map();
  for (let round = 1; round <= ROUNDS; round++) {
    const reads = [];
    for (const id of ids) {
      const one = await read(store, id);
      reads.push(one);
      const seen = digests.get(id);
      if (seen === undefined) digests.set(id, one.digest);
      else if (seen !== one.digest) throw new Error(`${id}: round ${round} served other bytes than round 1`);
    }
    rounds.push(reads);
  }
  const after = memory();
  const first = rounds[0];
  const firstCuts = first.reduce((n, one) => n + one.cuts - steady, 0);
  const firstAnswers = first.reduce((n, one) => n + one.answers, 0);
  const later = rounds.slice(1).flat();
  const laterCuts = later.reduce((n, one) => n + one.cuts - steady, 0);
  const laterAnswers = later.reduce((n, one) => n + one.answers, 0);
  const timesOf = (reads) => reads.map((one) => one.ms).sort((a, b) => a - b);
  const [t1, tn] = [timesOf(first), timesOf(later)];
  const kept = cutsKeptOf(store);
  const report = {
    runs: RUNS, searches: SEARCHES, rounds: ROUNDS,
    bound_mib: mib(cutBudget.bytes),
    answer_bound_mib: journalReads.answerBudget === undefined ? null : mib(journalReads.answerBudget.bytes),
    first_round: { text_cuts: firstCuts, answer_cuts: firstAnswers, ms_p50: quantile(t1, 0.5), ms_p95: quantile(t1, 0.95) },
    later_rounds: {
      text_cuts: laterCuts, answer_cuts: laterAnswers,
      text_hit_rate: firstCuts > 0 ? 1 - laterCuts / (firstCuts * (ROUNDS - 1)) : null,
      answer_hit_rate: firstAnswers > 0 ? 1 - laterAnswers / (firstAnswers * (ROUNDS - 1)) : null,
      ms_p50: quantile(tn, 0.5), ms_p95: quantile(tn, 0.95),
    },
    title_cuts_per_read: steady,
    memo: { bytes_mib: mib(kept.bytes), sets: kept.sets, texts: kept.texts, per_run_kib: Math.round(kept.bytes / Math.max(1, kept.sets) / 1024) },
    heap_mib: { before: mib(before.heapUsed), after: mib(after.heapUsed) },
    rss_mib: { before: mib(before.rss), after: mib(after.rss) },
    served: createHash("sha256").update([...digests].map(([id, digest]) => `${id} ${digest}`).join("\n")).digest("hex"),
  };
  if (args.json) console.log(JSON.stringify(report));
  else {
    const pct = (x) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
    console.log(`${RUNS} runs of ${SEARCHES} web searches, read in turn ${ROUNDS} times; cut memo bound ${report.bound_mib} MiB${report.answer_bound_mib === null ? " (answer memos bounded by count)" : `, each answer memo ${report.answer_bound_mib} MiB`}`);
    console.log(`round 1:     ${firstCuts} texts and ${firstAnswers} answers cut; ms per read p50 ${report.first_round.ms_p50.toFixed(1)}, p95 ${report.first_round.ms_p95.toFixed(1)}`);
    console.log(`rounds 2-${ROUNDS}: ${laterCuts} texts and ${laterAnswers} answers cut again (hit rate ${pct(report.later_rounds.text_hit_rate)} texts, ${pct(report.later_rounds.answer_hit_rate)} answers); ms per read p50 ${report.later_rounds.ms_p50.toFixed(1)}, p95 ${report.later_rounds.ms_p95.toFixed(1)}`);
    console.log(`(each read also makes ${steady} cut${steady === 1 ? "" : "s"} no memo keeps, such as the view's title: not counted above)`);
    console.log(`cut memo: ${report.memo.bytes_mib} MiB of ${report.bound_mib} MiB, ${kept.sets} runs, ${kept.texts} texts, about ${report.memo.per_run_kib} KiB a run`);
    console.log(`heap ${report.heap_mib.before} -> ${report.heap_mib.after} MiB, RSS ${report.rss_mib.before} -> ${report.rss_mib.after} MiB (after a collection)`);
    console.log(`served bytes digest ${report.served}`);
  }
  await store.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
