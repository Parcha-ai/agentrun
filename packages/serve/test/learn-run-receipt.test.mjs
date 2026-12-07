// Every ended run of a learning agent reads a receipt (GET /v2/runs/{id} `learning_receipt`): one line a person reads of
// what learning did on that run, and the facts it is made of, derived by the server from the run's records alone
// (learning-receipt.ts), so it is the same on every harness:
//   - null while the run is not ended, for a run of an agent that does not learn, and for an audit's shadow;
//   - `off` for an agent whose definition turned learning off, and for one that learns on a server whose learning is off;
//   - an agent with no learned workflow yet counts toward its serve_after (compile_after): "N more runs until I write my
//     workflow", counted over its caller's completed runs up to the run read, so an older run reads the same later; with
//     draft_after under serve_after, two steps: "N more runs until I write my draft workflow" (draft_after), then with a
//     draft not checked yet "N more runs until I check my workflow to run it first" (serve_after);
//   - a correction kept reads as a count ("Learned 1 correction."), never its words, and a purge leaves none of them;
//   - a run its learned workflow served reads what it cost against the agent by hand, its audit's shadow on its learning
//     cost (unknown while the shadow is at work, never $0);
//   - an agent's own call of a draft not checked yet, of a checked workflow, a hold by audits, and the money rule's stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { putLearning } from "./learn-support.mjs";
import { putPromotions } from "./learned-workflow-seed-support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agent, serve } from "./support.mjs";

const DIGEST = "d".repeat(16);
const DRAFT = "e".repeat(16);
const CALLER = "key:receipt-test";
const learns = (workflows = []) => ({ input: { content: "What is 1 plus 41?" }, title: "t", place: { mode: "runner" }, caller: CALLER, learning: { seed: "a".repeat(40), section: "", ...(workflows.length ? { workflows } : {}) } });
const PLAIN = { input: { content: "What is 1 plus 41?" }, title: "t", place: { mode: "runner" }, caller: CALLER };
const dropped = { state: "dropped", reason: "empty", detail: "Nothing new to keep from this run." };
const merged = (corrections) => ({ state: "merged", reason: null, merged: "b".repeat(40), corrections, detail: "Kept your correction." });
const call = (caller, digest = DIGEST, usd = 0.04) => ({ workflow: "answer", digest, caller, outcome: "answered", usd });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ROOT = 1;

/** A server with no runner and agent `source` (its definition's `learning`, and the rest of `definition`), each run ended
 *  in the store as a runner ends it: its cost, its record's metrics, and the learning its end kept (`kept`, a
 *  learning_proposals row). */
async function world(t, learning, { definition = {}, ...options } = {}) {
  const server = await serve(t, { learning: "on", runner: false, ...options });
  const { api, store, baseUrl } = server;
  const made = await api("POST", "/agents", agent("source", { ...(learning === undefined ? {} : { learning }), ...definition }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const revisionId = (await store.agents.get("source")).currentRevision;
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const end = async (id, { body = learns(), costUsd = 0.04, metrics = { path: "agent" }, kept = dropped, state = "ended", entries = [] } = {}) => {
    await store.runs.create({ id, agentId: "source", revisionId }, { body });
    if (state === "queued") return;
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    if (state === "running") return;
    // What its claim wrote on its journal's root, as a runner commits it.
    if (entries.length) {
      const journal = store.journal(claim);
      const writes = [{ type: "conversation", value: { id: ROOT } }];
      for (const { kind, data } of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, data } });
      await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    }
    // `kept`: its one round's learning, or each round's in order (a follow-up's round after the first).
    const rounds = kept ? [kept].flat() : [];
    await store.runs.update(claim, { state, costUsd, metrics }, rounds.length ? { also: rounds.map((proposal, i) => ({ table: "learning_proposals", row: { round: i + 1, turn: {}, proposal } })) } : undefined);
    // Runs are told apart by their start: one millisecond is enough.
    await sleep(3);
  };
  /** Run `id`'s receipt, its read checked against the document. */
  const receipt = async (id) => {
    const { status, body } = await api("GET", `/runs/${id}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(schemaProblems(doc, doc.paths["/runs/{run_id}"].get.responses["200"].content["application/json"].schema, body), [], JSON.stringify(body));
    assert.ok(Object.hasOwn(body, "learning_receipt"), `the run read carries learning_receipt: ${JSON.stringify(Object.keys(body))}`);
    return body.learning_receipt;
  };
  return { ...server, end, receipt };
}

test("off: an agent whose definition turned learning off reads it, so does one that learns on a server with learning off; an agent that does not learn and a run not ended read none", async (t) => {
  {
    const { end, receipt } = await world(t, false);
    await end("off-1", { body: PLAIN });
    assert.deepEqual(await receipt("off-1"), { text: "Learning is off for this agent.", items: [{ kind: "off", why: "agent" }] });
  }
  {
    const { end, receipt } = await world(t, true, { learning: "off" });
    await end("server-off-1", { body: PLAIN });
    assert.deepEqual(await receipt("server-off-1"), { text: "Learning is off on this server.", items: [{ kind: "off", why: "server" }] });
  }
  {
    const { end, receipt } = await world(t, undefined);
    await end("plain-1", { body: PLAIN });
    assert.equal(await receipt("plain-1"), null, "an agent that does not learn has no receipt");
  }
  {
    const { end, receipt } = await world(t, { compile_after: 5 });
    await end("at-work", { state: "running" });
    await end("queued", { state: "queued" });
    assert.equal(await receipt("at-work"), null, "not ended: none yet");
    assert.equal(await receipt("queued"), null, "not started: none yet");
  }
});

test("counting toward the threshold: each completed run of the caller's counts, read as of the run itself; a correction is a count, never its words", async (t) => {
  const { end, receipt, store } = await world(t, { compile_after: 5 });
  await end("count-1");
  await end("count-2");
  assert.deepEqual(await receipt("count-2"), { text: "3 more runs until I write my workflow.", items: [{ kind: "runs_until", what: "compile", n: 3 }] });
  // The owner corrected the third run: its line is kept on the agent's learning, its receipt counts it.
  const words = "Always answer in roman numerals, the receipt-canary way.";
  await end("count-3", { kept: merged(1) });
  await putLearning(store, "source", { "corrections.md": `- ${words}\n` }, { runId: "count-3" });
  const third = await receipt("count-3");
  assert.deepEqual(third, { text: "Learned 1 correction. 2 more runs until I write my workflow.", items: [{ kind: "corrections_added", count: 1 }, { kind: "runs_until", what: "compile", n: 2 }] });
  assert.ok(!JSON.stringify(third).includes("roman"), "a correction is counted, never quoted");
  // A failed run counts toward nothing; the earlier runs read as they did.
  await end("count-4", { state: "failed" });
  assert.equal((await receipt("count-4")).text, "2 more runs until I write my workflow.");
  assert.equal((await receipt("count-1")).text, "4 more runs until I write my workflow.", "the first run still reads its own count");
});

test("draft_after left out: a written draft is said written, counted toward nothing, and while it is checked it is said so", async (t) => {
  const { end, receipt } = await world(t, { serve_after: 2 });
  await end("plain-before-1");
  const wrote = { ...merged(0), corrections: undefined, workflows: [{ file: "workflows/answer/workflow.json", name: "answer" }], compiled: { workflow: "answer", digest: DRAFT } };
  await end("plain-wrote-1", { kept: wrote });
  assert.deepEqual(await receipt("plain-wrote-1"), { text: "Wrote my workflow `answer`; it serves once its check passes.", items: [{ kind: "workflow_compiled", workflow: "answer", kept: true }] });
  await end("plain-offered-1", { body: learns(["answer"]), metrics: { path: "agent", workflow_calls: [], first_choice: "not_promoted" }, kept: null });
  assert.deepEqual(await receipt("plain-offered-1"), { text: "My workflow `answer` is being checked; I answered this run myself.", items: [{ kind: "workflow_checking", workflow: "answer" }] });
});

test("draft_after under serve_after: two steps, its first draft at draft_after, then its check at serve_after", async (t) => {
  const { end, receipt } = await world(t, { draft_after: 5, serve_after: 10 });
  await end("early-1");
  await end("early-2");
  assert.deepEqual(await receipt("early-2"), { text: "3 more runs until I write my draft workflow.", items: [{ kind: "runs_until", what: "draft", n: 3 }] });
});

test("a draft not checked yet counts toward its check: the run that wrote it, a run it was offered on before any check record, and a run its draft answered alone when the agent called it; never 'being checked'", async (t) => {
  const { end, receipt } = await world(t, { draft_after: 2, serve_after: 6 });
  await end("before-1");
  const wrote = { ...merged(0), corrections: undefined, workflows: [{ file: "workflows/answer/workflow.json", name: "answer" }], compiled: { workflow: "answer", digest: DRAFT } };
  await end("wrote-1", { kept: wrote });
  assert.deepEqual(await receipt("wrote-1"), {
    text: "Wrote my draft workflow `answer`; it serves once its check passes. 4 more runs until I check my workflow to run it first.",
    items: [{ kind: "workflow_compiled", workflow: "answer", kept: true, draft: true }, { kind: "runs_until", what: "check", n: 4 }],
  });
  // Offered the draft, served none (no promotion: not_promoted), no record names it: its check waits, nothing is checked.
  await end("offered-1", { body: learns(["answer"]), metrics: { path: "agent", workflow_calls: [], first_choice: "not_promoted" }, kept: null });
  assert.deepEqual(await receipt("offered-1"), { text: "3 more runs until I check my workflow to run it first.", items: [{ kind: "runs_until", what: "check", n: 3 }] });
  // The agent called its draft and the draft answered alone: one of the agent's own runs, counted (learn/compile.ts
  // agentRun), so a draft the agent relies on still reaches its check.
  await end("called-1", { body: learns(["answer"]), metrics: { path: "workflow", workflow: "answer", workflow_digest: DRAFT, workflow_calls: [{ ...call("agent", DRAFT), draft: true }], first_choice: "not_promoted" }, kept: null });
  assert.deepEqual(await receipt("called-1"), {
    text: "Called my draft workflow `answer` (not checked yet). 2 more runs until I check my workflow to run it first.",
    items: [{ kind: "workflow_called", workflow: "answer", checked: false }, { kind: "runs_until", what: "check", n: 2 }],
  });
  // It handed back and the agent went on: the agent's own run, counted, as before.
  await end("called-2", { body: learns(["answer"]), metrics: { path: "handed_back", workflow: "answer", workflow_digest: DRAFT, workflow_calls: [{ ...call("agent", DRAFT), outcome: "handed_back", draft: true }], first_choice: "not_promoted" }, kept: null });
  assert.equal((await receipt("called-2")).text, "Called my draft workflow `answer` (not checked yet). 1 more run until I check my workflow to run it first.");
});

// Review on #5182: a connected SDK agent's starts are given promoted workflows alone, and its draft is checked on its
// native turns' shadow checks, never on this count: its receipt promises no call and counts toward no check.
test("a connected SDK agent's early draft: said written, it serves once its check passes; no count toward its check", async (t) => {
  const { end, receipt } = await world(t, { draft_after: 2, serve_after: 5 }, { definition: { sdk: { runtime: "eve" } } });
  await end("sdk-before-1");
  const wrote = { ...merged(0), corrections: undefined, workflows: [{ file: "workflows/answer/workflow.json", name: "answer" }], compiled: { workflow: "answer", digest: DRAFT } };
  await end("sdk-wrote-1", { kept: wrote });
  assert.deepEqual(await receipt("sdk-wrote-1"), { text: "Wrote my draft workflow `answer`; it serves once its check passes.", items: [{ kind: "workflow_compiled", workflow: "answer", kept: true, draft: true }] });
});

test("a purged run's words never come back through a receipt: its own read is gone, and a later run's receipt holds none of them", async (t) => {
  const { api, end, receipt, store } = await world(t, { compile_after: 5 });
  const words = "Never mention the purge-canary-7c1 project.";
  await end("taught", { kept: merged(1) });
  await putLearning(store, "source", { "corrections.md": `- ${words}\n` }, { runId: "taught" });
  await end("later", { body: { ...learns(), learning: { seed: "a".repeat(40), section: `- ${words}\n` } } });
  assert.equal((await receipt("taught")).text, "Learned 1 correction. 4 more runs until I write my workflow.");
  const deleted = await api("DELETE", "/runs/taught");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  assert.equal((await api("GET", "/runs/taught")).status, 410, "the purged run reads gone");
  const later = await receipt("later");
  assert.equal(later.text, "4 more runs until I write my workflow.", "the purged run counts no more");
  assert.ok(!JSON.stringify(later).includes("purge-canary"), JSON.stringify(later));
});

test("served: a run its workflow answered reads what it cost against the agent by hand, and its learning cost: unknown while its audit's shadow is at work, its shadow's once it ended", async (t) => {
  const { end, receipt } = await world(t, { audit_every: 1 });
  await end("by-hand", { costUsd: 0.61 });
  const served = { path: "workflow", workflow: "answer", workflow_digest: DIGEST, workflow_calls: [call("platform")], first_choice: "served" };
  await end("served-1", { body: learns(["answer"]), metrics: served, kept: null });
  // Its shadow is queued: what learning cost the run is not known yet.
  await end("audit.served-1", { body: { ...PLAIN, audit: { of: "served-1", workflow: "answer", digest: DIGEST } }, state: "queued" });
  assert.deepEqual(await receipt("served-1"), {
    text: "Served by my workflow `answer`: $0.04 instead of $0.61 by hand. Learning's cost is not known yet.",
    items: [{ kind: "workflow_served", workflow: "answer", served_usd: 0.04, by_hand_usd: 0.61 }, { kind: "learning_cost_usd", usd: null }],
  });
  assert.equal(await receipt("audit.served-1"), null, "a shadow has no receipt of its own");

  await end("served-2", { body: learns(["answer"]), metrics: served, kept: null });
  await end("audit.served-2", { body: { ...PLAIN, audit: { of: "served-2", workflow: "answer", digest: DIGEST } }, costUsd: 0.12, metrics: { path: "audit", audit: { of: "served-2", workflow: "answer", digest: DIGEST } }, kept: null });
  assert.deepEqual(await receipt("served-2"), {
    text: "Served by my workflow `answer`: $0.04 instead of $0.61 by hand. Learning cost $0.12.",
    items: [{ kind: "workflow_served", workflow: "answer", served_usd: 0.04, by_hand_usd: 0.61 }, { kind: "learning_cost_usd", usd: 0.12 }],
  });
  // Handed back: the agent answered it.
  await end("handed-1", { body: learns(["answer"]), metrics: { ...served, path: "handed_back", workflow_calls: [{ ...call("platform"), outcome: "handed_back" }] }, kept: null });
  assert.equal((await receipt("handed-1")).text, "My workflow `answer` handed this run back to me.");
});

test("the agent's own call: a draft not checked yet says so, a checked one does not; a held workflow says why and whether it recompiles", async (t) => {
  const { end, receipt, store } = await world(t, { compile_after: 5 });
  await putPromotions(store, "source", [
    { workflow: "answer", digest: DIGEST, at: new Date(1_000).toISOString(), decided: "promote", reason: "checked: promoted", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, agreed: 5, alone: 5, of: [] } },
  ]);
  await end("draft-call", { body: learns(["answer"]), metrics: { path: "workflow", workflow: "answer", workflow_digest: DRAFT, workflow_calls: [call("agent", DRAFT)], first_choice: "not_promoted" }, kept: null });
  assert.deepEqual(await receipt("draft-call"), { text: "Called my draft workflow `answer` (not checked yet).", items: [{ kind: "workflow_called", workflow: "answer", checked: false }] });
  await end("checked-call", { body: learns(["answer"]), metrics: { path: "workflow", workflow: "answer", workflow_digest: DIGEST, workflow_calls: [call("agent")], first_choice: "off" }, kept: null });
  assert.deepEqual(await receipt("checked-call"), { text: "Called my workflow `answer`.", items: [{ kind: "workflow_called", workflow: "answer", checked: true }] });

  // Its audits held it: 3 of the 10 rows read disagreed; one recompile is asked.
  const disagreement = (n) => ({ run: `audit.r${n}`, served: `r${n}`, input: "", agent: null, draft: null });
  const held = [
    { workflow: "answer", digest: DIGEST, at: new Date(1_000).toISOString(), decided: "promote", reason: "checked: promoted" },
    { workflow: "answer", digest: DIGEST, at: new Date(2_000).toISOString(), decided: "hold", reason: "held: its audits disagreed", audit: { window: 10, disagree: 3, rows: 10, disagreements: [1, 2, 3].map(disagreement) } },
  ];
  await putPromotions(store, "source", held);
  const heldBy = { text: "My workflow `answer` is held: 3 of 10 audits disagreed; recompiling.", items: [{ kind: "workflow_held", workflow: "answer", reason: "audits", recompiling: true, disagreed: 3, of: 10 }] };
  // A hold reaches the claim as a promotion verdict that serves none (first_choice not_promoted), and as a check that
  // refused it at the claim (held): each says the hold.
  await end("held-1", { body: learns(["answer"]), metrics: { path: "agent", workflow_calls: [], first_choice: "not_promoted" }, kept: null });
  assert.deepEqual(await receipt("held-1"), heldBy);
  await end("held-2", { body: learns(["answer"]), metrics: { path: "agent", workflow_calls: [], first_choice: "held" }, kept: null });
  assert.deepEqual(await receipt("held-2"), heldBy);
  // Its recompile promoted after those runs ended: their receipts still say the hold they met.
  await putPromotions(store, "source", [...held, { workflow: "answer", digest: DRAFT, at: new Date(Date.now() + 1_000).toISOString(), decided: "promote", reason: "checked: promoted" }]);
  assert.deepEqual(await receipt("held-1"), heldBy, "a promotion written after the run ended never changes its receipt");
  // Its recompile's check at work: not promoted, being checked.
  await putPromotions(store, "source", [{ workflow: "answer", digest: DRAFT, at: new Date(3_000).toISOString(), decided: "replaying", reason: "checking" }]);
  await end("checking-1", { body: learns(["answer"]), metrics: { path: "agent", workflow_calls: [], first_choice: "not_promoted" }, kept: null });
  assert.equal((await receipt("checking-1")).text, "My workflow `answer` is being checked; I answered this run myself.");
});

test("a compiled draft is said written only when its round saved it; one whose save was refused is not", async (t) => {
  const { end, receipt } = await world(t, { compile_after: 5 });
  const compiled = { workflow: "answer", digest: DIGEST };
  const wrote = { ...merged(0), corrections: undefined, workflows: [{ file: "workflows/answer/workflow.json", name: "answer" }], compiled };
  await end("wrote-1", { kept: wrote });
  const written = { text: "Wrote my workflow `answer`; it serves once its check passes.", items: [{ kind: "workflow_compiled", workflow: "answer", kept: true }] };
  assert.deepEqual(await receipt("wrote-1"), written);
  // A follow-up's round drafted a revision that passed its checks, and its save was refused: the first round's workflow
  // is still the one written, and the run did keep something.
  await end("wrote-2", { kept: [wrote, { state: "dropped", reason: "checker", detail: "Nothing kept.", compiled: { workflow: "answer", digest: DRAFT } }] });
  assert.deepEqual(await receipt("wrote-2"), written);
  // Its draft passed its checks, but a run it started from was purged before the save: nothing was written.
  await end("unsaved-1", { kept: { state: "dropped", reason: "purged_since_seed", detail: "Nothing kept.", compiled } });
  assert.deepEqual(await receipt("unsaved-1"), { text: "Learning kept nothing from this run: a run it started from was deleted.", items: [{ kind: "dropped", reason: "purged_since_seed" }] });
});

test("learning's runaway bound is said: a round that kept nothing for it, and one that merged a correction while the bound stopped its workflow, never as a draft that failed its checks", async (t) => {
  const { end, receipt } = await world(t, { compile_after: 5 });
  const words = "Not kept: learning reached this run's safety bound for it (Not sent: this run has $0.00 left of its $3.00 cap).";
  const compiled = { workflow: "(unnamed)", attempts: [{ ok: false, errors: [words] }], stopped: "learning_bound" };
  // What it learned, never the count toward the next compile both carry after it.
  const learned = (one) => ({ items: one.items.filter((item) => item.kind !== "runs_until") });
  await end("bound-1", { kept: { state: "dropped", reason: "learning_bound", detail: words, compiled } });
  assert.deepEqual(learned(await receipt("bound-1")).items, [{ kind: "dropped", reason: "learning_bound" }]);
  assert.match((await receipt("bound-1")).text, /^Learning kept nothing from this run: learning reached its safety bound for this run\./);
  await end("bound-2", { kept: { ...merged(1), compiled } });
  assert.deepEqual(learned(await receipt("bound-2")).items, [{ kind: "corrections_added", count: 1 }, { kind: "learning_bound" }]);
  assert.match((await receipt("bound-2")).text, /^Learned 1 correction\. Learning reached its safety bound for this run, so my workflow was not written\./);
});

test("money rule: a workflow stopped for costing as much as the agent by hand says both sides", async (t) => {
  const { end, receipt } = await world(t, true);
  await end("by-hand", { costUsd: 0.61 });
  const served = { path: "workflow", workflow: "answer", workflow_digest: DIGEST, workflow_calls: [{ ...call("platform"), usd: 0.7 }], first_choice: "served" };
  for (let n = 1; n <= 10; n++) await end(`served-${n}`, { body: learns(["answer"]), costUsd: 0.7, metrics: served, kept: null });
  // Its claim kept the stop's two numbers on its journal, as a runner does.
  const stop = { kind: "agentrun.workflow_first", data: { workflow: "answer", digest: DIGEST, revision: "a".repeat(40), outcome: "needs_revision", served_usd: 0.7, by_hand_usd: 0.61, runs: 10 } };
  await end("stopped-1", { body: learns(["answer"]), costUsd: 0.61, metrics: { path: "agent", workflow_calls: [], first_choice: "cost_stop" }, kept: null, entries: [stop] });
  const stopped = {
    text: "My workflow `answer` is held: it cost $0.70 a run against $0.61 by hand.",
    items: [{ kind: "workflow_held", workflow: "answer", reason: "cost", recompiling: false, served_usd: 0.7, by_hand_usd: 0.61 }],
  };
  assert.deepEqual(await receipt("stopped-1"), stopped);
  // Runs by hand since cost more: today the workflow is under the line, and the stop still reads as its claim made it.
  for (let n = 1; n <= 3; n++) await end(`dear-${n}`, { costUsd: 2 });
  assert.deepEqual(await receipt("stopped-1"), stopped, "a stop's numbers are the claim's, never today's");
  // A stop for no by-hand cost to hold it to says so, though a by-hand cost is known since.
  await end("unheld-1", { body: learns(["answer"]), costUsd: 0.5, metrics: { path: "agent", workflow_calls: [], first_choice: "no_by_hand_cost" }, kept: null });
  assert.equal((await receipt("unheld-1")).text, "My workflow `answer` is held: no run by hand has a known cost to hold it to.");
});
