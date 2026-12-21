// A run's cap bounds its agent's work, never its learning. A run that spent its whole cap (or whose spend under it is
// unknown) is still asked its compile turn, its audit's shadow and its own-key check's replays still start, each held only
// by learning's runaway bound (learning-work.ts learningCeilingOf: the cap and max($2, 2x the cap) past it). What learning
// spends past the cap is split out on the run read (`cost.learning_spend`): billable within the cap, absorbed past it,
// never billed. Learning the bound stops is a visible outcome (`learning_bound`), never a silent drop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ended, LEARN, learner, made, started } from "./learn-support.mjs";
import { NO_WEB, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const { createReflectHook } = await import("../dist/runner/reflect-hook.js");
const { said } = await import("../dist/learning-words.js");
const learningCost = await import("../dist/learning-cost.js");
const learningWork = await import("../dist/learning-work.js");
const { receiptOf } = await import("../dist/learning-receipt.js");

const FLOW = JSON.stringify({ v: 2, name: "answer", schemas: {}, root: { node: "chain", steps: [] } });
const BLOCK = `\`\`\`\`workflow answer\n---\ndescription: d\n---\n${FLOW}\n\`\`\`\``;
const NEW = { mode: "new", reference: "REF", traces: [], tools: [], judges: false };
const DRAFT = { name: "answer", files: [{ path: "workflows/answer/workflow.json", text: FLOW }, { path: "workflows/answer/README.md", text: "---\nname: answer\ndescription: d\n---\n" }] };
const claim = { runId: "run-1", runner: "runner-a", epoch: 1, until: 0, from: "running" };
/** The cap rule's refusal at learning's ceiling, as the loop hands it to the compile turn's ask. */
const REFUSED = { failed: { code: "refused", message: "spend_cap_reached (out of budget): Not sent: this run has $0.00 left of its $3.00 cap." } };

/** A reflect hook over fake deps whose facts say `facts`, its compile due (NEW), its asks answered by `answers`. */
function hookWith({ facts, answers = [{ ended: true, answer: BLOCK }], words = [] }) {
  const calls = { asked: 0, committed: [] };
  const hook = createReflectHook({
    facts: async () => ({ learns: true, costUsd: 1, ...facts }),
    feedback: async () => words,
    correctionRefused: async () => [],
    compileFacts: async () => NEW,
    checkDraft: async () => ({ errors: [], kept: DRAFT, digest: "d1" }),
    commit: async (input) => (calls.committed.push(input), { ok: true, commit: "c1" }),
    now: () => Date.UTC(2026, 11, 7),
  });
  const input = { runId: "run-1", agentId: "agent-1", claim, outcome: "completed", signal: new AbortController().signal, ask: async () => answers[calls.asked++] };
  return { run: async () => (await hook(input)).also.find((row) => row.table === "learning_proposals").row.proposal, calls };
}

test("a run that spent its whole cap, or whose spend under it is unknown, is still asked its compile turn and keeps its workflow", async () => {
  for (const facts of [{ capReached: true, capUsd: 1, spentUsd: 1 }, { capReached: true, capUsd: 1, spentUsd: 1.5 }, { capUsd: 1, spentUsd: null }]) {
    const { run, calls } = hookWith({ facts });
    const kept = await run();
    assert.equal(calls.asked, 1, `the compile turn is asked: ${JSON.stringify(facts)}`);
    assert.deepEqual([kept.state, kept.reason, kept.workflows?.map((one) => one.name)], ["merged", null, ["answer"]], JSON.stringify(kept));
    assert.equal(kept.compile?.outcome, "kept", `the compile reads kept, never refused for the cap: ${JSON.stringify(kept.compile)}`);
  }
});

test("a compile turn refused at learning's runaway bound is a visible outcome: dropped learning_bound in the refusal's words, its record kept and marked", async () => {
  const { run } = hookWith({ facts: {}, answers: [REFUSED] });
  const kept = await run();
  assert.deepEqual([kept.state, kept.reason], ["dropped", "learning_bound"], JSON.stringify(kept));
  const words = said.learningBound("Not sent: this run has $0.00 left of its $3.00 cap.");
  assert.equal(kept.detail, words);
  assert.equal(kept.compiled?.stopped, "learning_bound", JSON.stringify(kept.compiled));
  assert.deepEqual(kept.compiled.attempts.at(-1), { ok: false, errors: [words] }, "its last attempt says why");
  assert.match(words, /safety bound/);
  assert.deepEqual(kept.compile, { outcome: "refused", reason: "learning_bound" }, "the compile reads refused at the bound, never errored or missing");
});

test("with the owner's correction, a compile turn refused at the bound still merges the correction and says the bound stopped the workflow", async () => {
  const { run, calls } = hookWith({ facts: {}, answers: [REFUSED], words: ["Keep it short."] });
  const kept = await run();
  assert.deepEqual([kept.state, kept.corrections, kept.compiled?.stopped], ["merged", 1, "learning_bound"], JSON.stringify(kept));
  assert.deepEqual(kept.compile, { outcome: "refused", reason: "learning_bound" }, "the compile reads refused at the bound beside the merged correction");
  assert.equal(calls.committed[0].draft, undefined, "no draft is committed");
});

test("learning's runaway bound: max($2, 2x the cap) past the cap", () => {
  assert.equal(typeof learningWork.learningCeilingOf, "function", "learning-work.ts names the bound");
  assert.equal(learningWork.learningOverCapOf(0.5), 2, "the floor under a small cap");
  assert.equal(learningWork.learningOverCapOf(5), 10, "twice a larger cap");
  assert.equal(learningWork.learningCeilingOf(5), 15);
});

test("what a run that spent its whole cap leaves its audit's shadow and its own-key check is learning's bound, never 0; an unknown spend leaves the bound alone", async (t) => {
  const [{ storeOn }, { auditRoomOf }] = await Promise.all([import("./store-helpers.mjs"), import("../dist/runner/learning-end.js")]);
  const { store } = await storeOn(t);
  const spent = (usd) => [
    { kind: "runner.request", conversationId: 1, data: { turn: 1, heldUsd: usd } },
    { kind: "runner.turn", conversationId: 1, data: { turn: 1, usd } },
  ];
  assert.equal(await auditRoomOf(store, "run-whole", 1, spent(1)), 2, "a $1 cap spent whole leaves the $2 bound past it");
  assert.equal(await auditRoomOf(store, "run-past", 5, spent(5)), 10, "a $5 cap spent whole leaves 2x the cap");
  assert.equal(await auditRoomOf(store, "run-bound", 1, spent(3)), 0, "past the bound: nothing, never below 0");
  // A spend no one knows: the request held at no figure.
  const unknown = [{ kind: "runner.request", conversationId: 1, data: { turn: 1 } }];
  assert.equal(await auditRoomOf(store, "run-unknown", 1, unknown), 2, "an unknown spend leaves the bound alone, never nothing");
});

test("a learning child dropped at the bound reads learning_bound on the run's learning work, in words; an older no_budget drop still reads", async () => {
  const rows = new Map();
  const settings = {
    get: async (key) => rows.get(key),
    putIfAbsent: async (key, value) => (rows.has(key) ? rows.get(key) : (rows.set(key, value), value)),
    replaceIf: async (key, was, value) => (JSON.stringify(rows.get(key)) === JSON.stringify(was) ? (rows.set(key, value), true) : false),
  };
  await learningWork.noteLearningChild(settings, "run-1", { run: null, kind: "shadow", at: 1, dropped: "learning_bound" });
  await learningWork.noteLearningChild(settings, "run-1", { run: null, kind: "replay", at: 2, keyed: true, dropped: "no_budget" });
  const children = await learningWork.learningChildrenOf(settings, "run-1");
  assert.deepEqual(children.map((one) => one.dropped), ["learning_bound", "no_budget"], JSON.stringify(children));
  const dropped = learningWork.droppedWorkOf(children);
  assert.deepEqual(dropped.map((one) => one.reason), ["learning_bound", "no_budget"]);
  assert.match(dropped[0].detail, /safety bound/, dropped[0].detail);
  assert.match(dropped[1].detail, /cap left too little/, dropped[1].detail);
});

test("the receipt says learning's bound: a round that kept nothing for it, and one that merged a correction while the bound stopped its workflow", () => {
  const compile = { kind: "compile", outcome: "refused", reason: "learning_bound" };
  // Said once when the dropped item says it; beside a merged correction, the compile's own sentence says it.
  assert.equal(receiptOf([{ kind: "dropped", reason: "learning_bound" }, compile]).text, "Learning kept nothing from this run: learning reached its safety bound for this run.");
  assert.equal(receiptOf([{ kind: "corrections_added", count: 1 }, compile]).text, "Learned 1 correction. I did not write my workflow: learning reached its safety bound for this run.");
  // A run that ended before the bound still reads its old reason.
  assert.equal(receiptOf([{ kind: "compile", outcome: "refused", reason: "no_budget" }]).text, "I did not write my workflow: its cap left too little.");
});

test("a run's learning spend split at its cap: billable within what the job left, absorbed past it, in spend order; unknown is never $0", () => {
  const { learningSpendOf } = learningCost;
  assert.equal(typeof learningSpendOf, "function", "learning-cost.ts splits a run's learning spend");
  const lines = (compile, followup, check, shadow) => ({ compile, followup, check, shadow });
  const split = (out) => [out.room_usd, out.billable_usd, out.absorbed_usd, out.lines.map((one) => [one.kind, one.billable_usd, one.absorbed_usd])];
  // The job spent the whole $1 cap: every learning dollar is absorbed.
  assert.deepEqual(split(learningSpendOf({ capUsd: 1, usd: 1, lines: lines(0.3, 0, 0.2, 0.5) })), [0, 0, 1, [["compile", 0, 0.3], ["followup", 0, 0], ["check", 0, 0.2], ["shadow", 0, 0.5]]]);
  // $0.40 left: the compile fits, the check takes the rest, the shadow is all absorbed.
  assert.deepEqual(split(learningSpendOf({ capUsd: 1, usd: 0.6, lines: lines(0.3, 0, 0.2, 0.5) })), [0.4, 0.4, 0.6, [["compile", 0.3, 0], ["followup", 0, 0], ["check", 0.1, 0.1], ["shadow", 0, 0.5]]]);
  // No cap: all billable, none absorbed.
  assert.deepEqual(split(learningSpendOf({ capUsd: null, usd: 5, lines: lines(0.3, 0, 0.2, 0.5) })), [null, 1, 0, [["compile", 0.3, 0], ["followup", 0, 0], ["check", 0.2, 0], ["shadow", 0.5, 0]]]);
  // A line unknown: it and every line after it unknown, and the sums; the job unknown: every split unknown.
  assert.deepEqual(split(learningSpendOf({ capUsd: 1, usd: 0.6, lines: lines(0.3, 0, null, 0.5) })), [0.4, null, null, [["compile", 0.3, 0], ["followup", 0, 0], ["check", null, null], ["shadow", null, null]]]);
  assert.deepEqual(split(learningSpendOf({ capUsd: 1, usd: null, lines: lines(0.3, 0, 0, 0) })).slice(0, 3), [null, null, null]);
  // Rates: a $10 cap at the highest rate 2 is $5 of the job's dollars.
  assert.deepEqual(split(learningSpendOf({ capUsd: 10, usd: 4, rate: 2, lines: lines(3, 0, 0, 0) })).slice(0, 3), [1, 1, 2]);
});

test("a run's bill on this server's figures never passes its cap: a job booked past it (a cache miss under cap_pricing expected) bills the cap", () => {
  const { learningSpendOf } = learningCost;
  const lines = (compile, followup, check, shadow) => ({ compile, followup, check, shadow });
  // The job booked $1.20 on a $1 cap: the bill is the cap, and every learning dollar is absorbed.
  const over = learningSpendOf({ capUsd: 1, usd: 1.2, billableUsd: 1.2, lines: lines(0.3, 0, 0, 0) });
  assert.deepEqual([over.room_usd, over.billable_usd, over.absorbed_usd, over.bill_usd], [0, 0, 0.3, 1]);
  // Within the cap: the job's billable spend (its usd less an absorbed browser race) and the learning that fit.
  assert.equal(learningSpendOf({ capUsd: 1, usd: 0.6, billableUsd: 0.5, lines: lines(0.3, 0, 0.2, 0.5) }).bill_usd, 0.9);
  // A cut request lowers the job bill. Learning still fits only in the room left by the full job.
  const cut = { usd: 1.6414, billableUsd: 0.003, lines: lines(0.02, 0, 0, 0) };
  const full = learningSpendOf({ ...cut, capUsd: 1 });
  assert.deepEqual([full.room_usd, full.bill_usd], [0, 0.003]);
  const room = learningSpendOf({ ...cut, capUsd: 2 });
  assert.deepEqual([room.room_usd, room.bill_usd], [0.3586, 0.023]);
  // No cap: the job's billable spend and all its learning.
  assert.equal(learningSpendOf({ capUsd: null, usd: 5, billableUsd: 5, lines: lines(0.3, 0, 0.2, 0.5) }).bill_usd, 6);
  // Rates: a $10 cap at the highest rate 2 is $5 of the job's dollars, so a job booked at $6 bills $5.
  assert.equal(learningSpendOf({ capUsd: 10, usd: 6, rate: 2, billableUsd: 6, lines: lines(1, 0, 0, 0) }).bill_usd, 5);
  // Unknown is never $0: the job's billable spend, a learning line or the job unknown leaves the bill unknown.
  assert.equal(learningSpendOf({ capUsd: 1, usd: 0.6, billableUsd: null, lines: lines(0.3, 0, 0, 0) }).bill_usd, null);
  assert.equal(learningSpendOf({ capUsd: 1, usd: 0.6, billableUsd: 0.6, lines: lines(0.3, 0, null, 0) }).bill_usd, null);
  assert.equal(learningSpendOf({ capUsd: 1, usd: null, billableUsd: null, lines: lines(0, 0, 0, 0) }).bill_usd, null);
  // A job known only as a bound (its usd passed as null) bills nothing known, capped or not, whatever its billable figure.
  assert.equal(learningSpendOf({ capUsd: null, usd: null, billableUsd: 5, lines: lines(0, 0, 0, 0) }).bill_usd, null);
  assert.equal(learningSpendOf({ capUsd: 1, usd: null, billableUsd: 0.5, lines: lines(0, 0, 0, 0) }).bill_usd, null);
});

// A host's run is capped by its limits (the run's allowances and other spend), the cap their sum; a plain run by
// max_cost_usd. Each, settled, reads every learning figure: none null.
for (const [shape, capped] of [["max_cost_usd", { max_cost_usd: 0.01 }], ["limits", { limits: { time_usd: 0, other_usd: 0.01 } }]]) test(`through the server (capped by ${shape}): a run whose job leaves its cap less than its compile turn needs still compiles, its settled read gives every learning figure, and the compile's spend past the cap reads absorbed, never billable`, { timeout: 180_000 }, async (t) => {
  const { api } = await serve(t, { learning: "on", faux: LEARN, harnessTable: fauxTable(LEARN) });
  await made(api, learner("no-caps", { learning: { compile_after: 1 }, tool_settings: NO_WEB }));
  // The job's input sized so its one request fits the run's smallest cap ($0.01) and leaves less than its compile turn
  // costs (the faux model: $1 a million tokens each way).
  const runId = await started(api, "no-caps", `Go. ${"word ".repeat(1240)}`, capped);
  const { view } = await ended(api, runId);
  assert.deepEqual([view.status, view.learning?.state, view.learning?.reason], ["completed", "merged", null], `it compiled past its cap: ${JSON.stringify(view.learning)}`);
  // Settled: GET /v2/runs/{id} gives the job, its learning and their parts, never null.
  const read = (await api("GET", `/runs/${runId}`)).body;
  const figures = ["usd", "learning_usd", "all_in_usd", "compile_usd", "followup_usd", "shadow_usd", "check_usd", "share_usd", "billable_usd"];
  assert.deepEqual(figures.filter((key) => typeof read.cost?.[key] !== "number"), [], `every figure known on the settled read: ${JSON.stringify(read.cost)}`);
  assert.ok(read.cost.compile_usd > 0, `the compile turn's spend is on the run that asked it: ${read.cost.compile_usd}`);
  // The receipt's learning cost is this same read's cost.learning_usd (absent from the receipt when it is 0): one read can
  // never show the receipt's figure beside a null cost.learning_usd.
  const said = read.learning_receipt?.items?.find((item) => item.kind === "learning_cost_usd");
  assert.equal(said?.usd ?? 0, read.cost.learning_usd, JSON.stringify(read.learning_receipt));
  assert.deepEqual(["room_usd", "billable_usd", "absorbed_usd", "bill_usd"].filter((key) => typeof read.cost.learning_spend?.[key] !== "number"), [], JSON.stringify(read.cost.learning_spend));
  const cost = view.cost;
  assert.equal(cost.cap_usd, 0.01, JSON.stringify(cost));
  assert.ok(cost.usd + cost.compile_usd > cost.cap_usd, `job and compile together passed the cap: ${JSON.stringify(cost)}`);
  const spend = cost.learning_spend;
  assert.ok(spend, `the run read splits its learning spend: ${JSON.stringify(cost)}`);
  const room = Math.round((cost.cap_usd - cost.usd) * 1e12) / 1e12;
  assert.equal(spend.room_usd, room, "what the cap left after the job");
  const compile = spend.lines.find((one) => one.kind === "compile");
  assert.deepEqual([compile.usd, compile.billable_usd], [cost.compile_usd, room], JSON.stringify(spend));
  assert.ok(compile.absorbed_usd > 0, `the compile's spend past the cap is absorbed: ${JSON.stringify(spend)}`);
  assert.equal(Math.round((compile.billable_usd + compile.absorbed_usd) * 1e12) / 1e12, cost.compile_usd, "billable and absorbed make up the line");
  assert.ok(cost.usd + spend.billable_usd <= cost.cap_usd + 1e-12, "the job and the billable learning never pass the cap");
  assert.equal(spend.absorbed_usd, compile.absorbed_usd);
  // The bill: the job's billable spend and the learning that fit, the cap here, never past it.
  assert.equal(spend.bill_usd, Math.round((cost.billable_usd + spend.billable_usd) * 1e12) / 1e12, JSON.stringify(cost));
  assert.ok(spend.bill_usd <= cost.cap_usd + 1e-12, `the bill never passes the cap: ${JSON.stringify(cost)}`);
});
