// What a poll of a workflow run's graph reads from the run's journal (graph-view.ts runGraph): its driver pin, its
// decisions and its node log. A decision row is written once (workflow/decisions.ts), so a poll reads the rows count and
// only the rows written since the last poll: how many reads a poll makes does not grow with the run's decisions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { appendDecision } from "../dist/workflow/decisions.js";
import { storeOn } from "./store-helpers.mjs";
import { answerFlow, FAUX } from "./support.mjs";

const { runGraph } = await import("../dist/graph-view.js");
const { decisionsOverStore } = await import("../dist/store-reads/decisions.js");
const { runModels, FAUX_ENV } = await import("../dist/model.js");

/** `store` with every read of a journal it opens counted (each JournalReads call but close), by method. */
function counted(store) {
  const reads = { total: 0, by: {} };
  const journal = (reader) => new Proxy(reader, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args) => {
        if (name !== "close") (reads.total++, (reads.by[name] = (reads.by[name] ?? 0) + 1));
        return value.apply(target, args);
      };
    },
  });
  const wrapped = new Proxy(store, {
    get(target, name) {
      if (name === "readJournal") return (id) => journal(target.readJournal(id));
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store: wrapped, reads };
}

const row = (place) => ({ v: 1, decision_id: `d-${place}`, execution_path: `/root/steps/0/items/${place}/body`, kind: "judge", provider: "faux", model: "faux-judge", status: "answered", answers: [{ valid: place % 2 === 0 }], cost_usd: 0.001, latency_ms: 5 });

/** A claimed workflow run whose journal holds `decisions` decision rows, and a harness to append more. */
async function runWithDecisions(t, runId, decisions) {
  const { store } = await storeOn(t);
  const workflow = answerFlow();
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
  const { models } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
  const harness = await Harness.open(store.journal(claim), { models, registry: createRegistry(), onReport: () => {} }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  for (let place = 0; place < decisions; place++) await appendDecision(harness, row(place));
  const poll = async (on) => runGraph({
    run: { id: runId, agent: "agent-1", revision: "rev-1", status: "working", paused: false, startedAt: new Date(0).toISOString(), endedAt: null },
    ended: false, workflow, input: { question: "x" }, modelCost: undefined, llmRead: 0, store: on, context: BACKGROUND_CONTEXT,
  });
  return { store, harness, poll };
}

/** A poll's reads: the poll's own count, and its graph's decisions. */
async function pollReads(store, poll) {
  const watched = counted(store);
  const graph = await poll(watched.store);
  return { reads: watched.reads, decisions: graph.decisions };
}

test("a poll of a live graph reads the same number of times whatever the run's decisions number, once it has read them", async (t) => {
  const few = await runWithDecisions(t, "run-few", 3);
  const many = await runWithDecisions(t, "run-many", 24);
  for (const { store, poll } of [few, many]) await poll(store);
  const [fewAgain, manyAgain] = [await pollReads(few.store, few.poll), await pollReads(many.store, many.poll)];
  t.diagnostic(`a poll's reads, 3 decisions: ${JSON.stringify(fewAgain.reads)}; 24: ${JSON.stringify(manyAgain.reads)}`);
  assert.deepEqual(manyAgain.reads, fewAgain.reads, `24 decisions read as often as 3: ${JSON.stringify({ few: fewAgain.reads, many: manyAgain.reads })}`);
  assert.equal(manyAgain.decisions.length, 24);
  assert.deepEqual(manyAgain.decisions.map((d) => d.id), Array.from({ length: 24 }, (_, i) => `d-${i}`));
});

test("a decision written since the last poll is read once, and the graph's decisions are those the journal holds, in order", async (t) => {
  const run = await runWithDecisions(t, "run-1", 5);
  await run.poll(run.store);
  const idle = await pollReads(run.store, run.poll);
  await appendDecision(run.harness, row(5));
  await appendDecision(run.harness, row(6));
  const after = await pollReads(run.store, run.poll);
  assert.equal(after.reads.total, idle.reads.total + 4, `two new rows, each found and read once: ${JSON.stringify({ idle: idle.reads, after: after.reads })}`);
  const stored = await decisionsOverStore(run.store, "run-1", BACKGROUND_CONTEXT);
  assert.deepEqual(after.decisions.map((d) => d.id), stored.map((r) => r.decision_id));
  assert.deepEqual(after.decisions.map((d) => d.id), ["d-0", "d-1", "d-2", "d-3", "d-4", "d-5", "d-6"]);
  // What a poll that reads every row (none kept) makes of the same journal is the same graph.
  const fresh = await runWithDecisions(t, "run-fresh", 7);
  const whole = (await fresh.poll(fresh.store)).decisions;
  assert.deepEqual(after.decisions, whole);
});

test("the rows after what was read: every row for none read or another count document, none past the count", async (t) => {
  const run = await runWithDecisions(t, "run-1", 3);
  const { decisionsAfterOverStore } = await import("../dist/store-reads/decisions.js");
  const after = (known) => decisionsAfterOverStore(run.store, "run-1", known, BACKGROUND_CONTEXT);
  const first = await after(undefined);
  assert.deepEqual([first.from, first.next, first.rows.map((r) => r.decision_id), first.whole], [0, 3, ["d-0", "d-1", "d-2"], true]);
  const again = await after(first);
  assert.deepEqual([again.from, again.next, again.rows], [3, 3, []]);
  const other = await after({ countId: "another incarnation", next: 3 });
  assert.deepEqual([other.from, other.rows.map((r) => r.decision_id)], [0, ["d-0", "d-1", "d-2"]]);
  // A reader that kept more rows than this read's count (a snapshot older than its last read) reads none.
  const ahead = await after({ countId: first.countId, next: 9 });
  assert.deepEqual([ahead.from, ahead.next, ahead.rows], [3, 3, []]);
});

test("a purged or deleted run's receipts are dropped from what the graph keeps: the next poll reads every row again", async (t) => {
  const run = await runWithDecisions(t, "run-1", 6);
  await run.poll(run.store);
  const idle = await pollReads(run.store, run.poll);
  const { forgetServed } = await import("../dist/store-view.js");
  assert.ok(forgetServed(run.store, "run-1").includes("receipts run-1"));
  const cold = await pollReads(run.store, run.poll);
  assert.equal(cold.reads.total, idle.reads.total + 12, `each of the 6 rows found and read again: ${JSON.stringify({ idle: idle.reads, cold: cold.reads })}`);
  assert.deepEqual(cold.decisions, idle.decisions);
});
