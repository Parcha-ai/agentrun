import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runModels, FAUX_ENV } from "../dist/model.js";
import { capHeld, createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { allowancesNowOf, capNowOf, ceilingNowOf, keyNowOf, KINDS } from "../dist/runner/journal-kinds.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { createWorkflowLoop } from "../dist/runner/workflow-loop.js";
import { nodeRunner } from "../dist/workflow/node-runner.js";
import { taskScope } from "../dist/workflow/node.js";
import { cap, quiet, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { within } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { answerFlow, FAUX } from "./support.mjs";

after(closeOpenSessions);
const workflow = answerFlow();
const originKind = "agentrun.message_origin";
const launchCap = 3;
const park = (name, capUsd) => ({ name, kind: KINDS.budget, data: {
  words: `Paused at ${name}`,
  pending: { kind: "budget", cap_usd: capUsd, spent_usd: 1, held_usd: 0, needs_usd: 5, least_cap_usd: 6, suggested_cap_usd: 7 },
} });
const raised = (capUsd, pause, takes, extra = {}) => ({ kind: KINDS.raise, data: { capUsd, ...(pause ? { pause } : {}), takes, ...extra } });
const p1 = park("p1", 3);
const r1 = raised(5, "p1", [10], { ceilingUsd: 9, keyUsd: 8, allowances: [{ provider: "anthropic", usd: 5 }] });
const p2 = park("p2", 5);
const retry1 = raised(5, "p1", [11]);
const r2 = raised(7, "p2", [12]);

test("messages wait on the cap's pause only where it alone holds the run", () => {
  const stop = { kind: KINDS.end, data: { state: "stopped" } };
  const onRaise = (capUsd) => raised(capUsd, undefined, [13]);
  const entry = (kind, data) => ({ kind, data });
  const ask = entry(KINDS.ask, { callId: "c1" });
  const answer = (approved) => entry(KINDS.answer, { callId: "c1", approved });
  const done = entry(KINDS.callEnd, { callId: "c1", status: "done" });
  const rows = [
    ["unanswered", [p1], true],
    ["raised, no turn since", [p1, r1], true],
    ["stopped at the cap, then raised twice", [p1, stop, onRaise(4), onRaise(4.5)], true],
    ["a raise with no pause behind it", [ask, answer(false), onRaise(4)], false],
    ["an old raise, a turn since", [p1, stop, onRaise(4), done], false],
    ["an ask open beside the pause, a helper's too", [p1, ask], false],
    ["approved, the call not run yet: a claim lost in between", [ask, p1, answer(true)], false],
    ["approved and run", [ask, p1, answer(true), done], true],
    ["denied", [ask, p1, answer(false)], true],
    ["a hand-over open", [p1, entry(KINDS.handover, { id: "h", state: "waiting" })], false],
    ["an ask a failed end closed with no answer", [ask, entry(KINDS.callEnd, { callId: "c1", status: "refused" }), p1], true],
    ["no cap", [ask, answer(true), done], false],
  ];
  for (const [name, history, held] of rows) {
    const entries = history.map((each, at) => ({ ...each, id: each.name ?? `e${at}` }));
    assert.equal(capHeld(entries) !== undefined, held, name);
  }
});

async function seededClaim(store, kind, history, waiting) {
  const agentId = `agent-${kind}`;
  const revisionId = `rev-${kind}`;
  const runId = `run-${kind}`;
  await store.agents.create({ id: agentId, name: agentId }, { id: revisionId, kind, body: kind === "workflow" ? { workflow } : {} });
  await store.runs.create({ id: runId, agentId, revisionId });
  const claim = await store.claim(runId, "runner-raise", { leaseMs: 60_000 });
  assert.ok(claim);
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }];
  const pause = {};
  for (const { name, kind, data } of history) {
    const id = await journal.mintId();
    if (name) pause[name] = id;
    writes.push({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind, data: data.pause ? { ...data, pause: String(pause[data.pause]) } : data } });
  }
  if (waiting) journal.stage({ run: { state: "parked", summary: `Paused at ${waiting}` }, effect: pause[waiting] });
  await commitWrites(journal, writes, ctx);
  return { claim, agentId, revisionId, pause };
}

function trace(t, data) {
  if (process.env.CAP_RAISE_TRACE) t.diagnostic(`cap-raise-trace ${JSON.stringify(data)}`);
}

/** Read the actual state each loop handed to checkRaise. A fixed store clock keeps durable takes repeatable. */
async function runRaise(t, kind, { history, waiting, usd }) {
  const { store } = await storeOn(t);
  const { claim, agentId, revisionId, pause } = await seededClaim(store, kind, history, waiting);
  const delivered = Promise.withResolvers();
  const requests = [];
  const judged = [];
  const checks = [];
  const checkRaise = (state, amount) => {
    const verdict = cap.checkRaise(state, amount);
    checks.push({ state: structuredClone(state), verdict });
    return verdict;
  };
  let launchReads = 0;
  const rule = { get capUsd() { launchReads += 1; return launchCap; }, park: (refusal, capNow = launchCap) => cap.parkOf(refusal, capNow), checkRaise, followUpOf: cap.followUpOf };
  const signal = new AbortController();
  const deps = { journal: (one) => store.journal(one), flush: () => store.flush(), signal: signal.signal, delivered: delivered.promise, redact: heldRedactor((text) => text) };
  const script = [{ say: "done" }];
  const adapter = piAdapterSpec({ script, tools: {}, hooks: quiet }, { requests, price: () => 0.012 });
  const makeAdapter = () => createAdapterLoop((one, run) => ({
    ...adapter(one, run), cap: rule,
    runCap: {
      capUsd: () => launchCap, modelOf: () => SONNET,
      judged: (_request, answer) => judged.push("refuse" in answer ? { refused: answer.refuse } : { holdUsd: answer.holdUsd }),
    },
  }));
  const makeWorkflow = () => createWorkflowLoop(async () => {
    const { models, byTier } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
    return {
      models, workflow, input: { question: "What is six times seven?" }, tools: [], agentId, revisionId, cap: rule,
      build: () => {
        const nodes = nodeRunner({ agent: (node) => ({ model: byTier.get(node.tier ?? "default"), extensions: [], tools: [] }) });
        return { extensions: [nodes.extension], host: { run: ({ runtime, context }) => {
          const runNode = nodes.on(taskScope(runtime), context).runNode;
          return { durableNodes: true, adapters: { runNode: (params) => { requests.push("workflow step"); return runNode(params); } } };
        } } };
      },
    };
  });
  const loop = (kind === "agentic" ? makeAdapter() : makeWorkflow())(deps);
  const command = await store.command(claim.runId, { kind: "raise", body: { capUsd: usd } });
  const started = loop.start(claim);
  started.catch(() => undefined);
  let outcome;
  try {
    outcome = await within(loop.command(command), `${kind} checks the raise`, 15_000);
  } finally {
    delivered.resolve();
    if (!outcome) signal.abort();
  }
  const end = await within(started, `${kind} finishes or parks`, 15_000);
  assert.equal(checks.length, 1);
  const entries = await journalEntries(store.readJournal(claim.runId), ctx);
  const run = await store.runs.get(claim.runId);
  const row = (await store.commands(claim.runId, 0)).find((one) => one.id === command.id);
  const effect = entries.filter((e) => e.kind === KINDS.raise && e.data.takes.includes(command.id));
  const markers = entries.filter((e) => e.kind === originKind && e.data.origin?.reason === "cap_raised").map(({ data }) => ({ requestId: data.requestId, text: data.text }));
  const booked = entries.filter((e) => e.kind === "runner.turn").map(({ data }) => ({ usd: data.usd, bookedUsd: data.bookedUsd }));
  const { state, verdict } = checks[0];
  const nameOf = (id) => id === undefined ? null : Object.keys(pause).find((key) => String(pause[key]) === id);
  const normalized = { capUsd: state.capUsd ?? null, pause: nameOf(state.pause), lastRaise: state.lastRaise ? { to: state.lastRaise.to, pause: nameOf(state.lastRaise.pause) } : null };
  trace(t, { kind, normalized, fields: Object.keys(state), lastFields: Object.keys(state.lastRaise ?? {}), launchReads, verdict, outcome, taken: row.takenAt !== null, summary: run.summary, state: run.state, effect: effect.map(({ data }) => data), markers, sends: requests.length, judged, booked });
  return { normalized, state, verdict, outcome, end, run, row, effect, pause, markers, sends: requests.length };
}

const cases = [
  { name: "a queued raise still sees the outstanding cap", history: [p1], waiting: "p1", usd: 5,
    expected: { capUsd: 3, pause: "p1", lastRaise: null }, verdict: "advance", resume: "p1" },
  { name: "a retry of p1 leaves the newer p2 pause in force", history: [p1, r1, p2, retry1], waiting: "p2", usd: 5,
    expected: { capUsd: 5, pause: "p2", lastRaise: { to: 5, pause: "p1" } }, verdict: "retry" },
  { name: "the matched p2 raise clears exactly p2", history: [p1, r1, p2, retry1], waiting: "p2", usd: 7,
    expected: { capUsd: 5, pause: "p2", lastRaise: { to: 5, pause: "p1" } }, verdict: "advance", resume: "p2" },
  { name: "a retry after matched p2 keeps its original resume identity", history: [p1, r1, p2, retry1, r2], usd: 7,
    expected: { capUsd: 7, pause: null, lastRaise: { to: 7, pause: "p2" } }, verdict: "retry", recovered: "p2" },
  { name: "the pending cap wins over a different raw last raise", history: [p1, r1, p2, raised(0, "p1", [13])], waiting: "p2", usd: 7,
    expected: { capUsd: 5, pause: "p2", lastRaise: { to: 0, pause: "p1" } }, verdict: "advance", resume: "p2" },
];

for (const example of cases) {
  test(example.name, { timeout: 60_000 }, async (t) => {
    const adapter = await runRaise(t, "agentic", example);
    const workflow = await runRaise(t, "workflow", example);
    assert.deepEqual(adapter.normalized, workflow.normalized, "both raise checks read the same journal state");
    assert.deepEqual(adapter.normalized, example.expected);
    for (const [kind, actual] of [["agentic", adapter], ["workflow", workflow]]) {
      assert.deepEqual(actual.outcome, { taken: true });
      assert.equal(actual.row.takenAt !== null, true);
      assert.equal(actual.effect.length, 1);
      assert.equal(actual.effect[0].data.capUsd, example.usd);
      const answered = example.resume ?? example.expected.lastRaise?.pause;
      if (answered) assert.equal(actual.effect[0].data.pause, String(actual.pause[answered]));
      if (example.verdict === "advance") assert.deepEqual(actual.verdict, { raised: true, resumes: true, pause: String(actual.pause[example.resume]) });
      else assert.deepEqual(actual.verdict, { retry: true, resumed: example.recovered !== undefined });
      if (example.resume || example.recovered) {
        assert.equal(actual.end.state, "ended");
        assert.equal(actual.sends, 1);
        assert.equal(actual.run.state, "ended");
        if (kind === "agentic") assert.deepEqual(actual.markers, [{ requestId: `agentrun:raise:${actual.pause[answered]}`, text: cap.followUpOf(example.usd).text }]);
        else assert.deepEqual(actual.markers, []);
      } else {
        assert.equal(actual.end.state, "parked");
        assert.equal(actual.run.summary, "Paused at p2");
        assert.equal(actual.sends, 0);
        assert.deepEqual(actual.markers, []);
      }
    }
  });
}

test("no-history admission retains each loop's launch rule", { timeout: 60_000 }, async (t) => {
  const adapter = await runRaise(t, "agentic", { history: [], usd: launchCap });
  const workflow = await runRaise(t, "workflow", { history: [], usd: launchCap });
  assert.deepEqual(adapter.state, { capUsd: launchCap });
  assert.deepEqual(workflow.state, {});
  assert.deepEqual(adapter.verdict, cap.checkRaise({ capUsd: launchCap }, launchCap));
  assert.deepEqual(workflow.verdict, cap.checkRaise({ capUsd: undefined }, launchCap));
  assert.deepEqual([adapter.effect, workflow.effect], [[], []]);
});

test("an unlinked retry preserves each loop's last-raise shape", { timeout: 60_000 }, async (t) => {
  const example = { history: [raised(4, undefined, [10])], usd: 4 };
  const adapter = await runRaise(t, "agentic", example);
  const workflow = await runRaise(t, "workflow", example);
  assert.deepEqual(adapter.state, { capUsd: 4, lastRaise: { to: 4, pause: undefined } });
  assert.deepEqual(workflow.state, { capUsd: 4, lastRaise: { to: 4 } });
  for (const result of [adapter, workflow]) {
    assert.deepEqual(result.verdict, { retry: true, resumed: false });
    assert.equal(result.effect.length, 1);
    assert.equal(Object.hasOwn(result.effect[0].data, "pause"), false);
    assert.deepEqual(result.markers, []);
  }
});

test("the root raise fold keeps pause identity and the latest raw raise", async (t) => {
  const { foldCapRaiseState } = await import("../dist/runner/cap-raise-state.js");
  const budget1 = { id: 21, kind: KINDS.budget, data: p1.data };
  const budget2 = { id: 22, kind: KINDS.budget, data: p2.data };
  const priorRaise = { id: 23, kind: KINDS.raise, data: { ...r1.data, pause: "21" } };
  const currentRaise = { id: 24, kind: KINDS.raise, data: { ...r2.data, pause: "22" } };
  const rows = [
    { name: "no journal budget or raise gives no history", entries: [], budget: undefined, lastRaise: undefined },
    { name: "the newest outstanding budget supplies its exact pending figures", entries: [budget1, budget2], budget: budget2, lastRaise: undefined },
    { name: "a queued raise and a person's resume are outside the budget fold", entries: [budget2, { id: 23, kind: "raise", data: { capUsd: 100 } }, { id: 24, kind: KINDS.resume }], budget: budget2, lastRaise: undefined },
    { name: "an old-pause retry cannot answer the newer pause", entries: [budget1, budget2, priorRaise], budget: budget2, lastRaise: { to: 5, pause: "21" } },
    { name: "a matched raise clears the newer pending budget", entries: [budget1, budget2, priorRaise, currentRaise], budget: undefined, lastRaise: { to: 7, pause: "22" } },
    { name: "a numeric pause in a legacy raise does not match the string ID", entries: [budget2, { ...currentRaise, data: { ...currentRaise.data, pause: 22 } }], budget: budget2, lastRaise: { to: 7, pause: 22 } },
  ];
  for (const { name, entries, budget, lastRaise } of rows) await t.test(name, () => {
    const pending = budget ? { id: String(budget.id), data: budget.data } : undefined;
    assert.deepEqual(foldCapRaiseState(entries), { budget: pending, lastRaise });
  });

  await t.test("claim history keeps a raw zero while applied startup keeps its last positive raise", () => {
    const zero = { id: 25, kind: KINDS.raise, data: { capUsd: 0, takes: [13] } };
    const before = [budget1, priorRaise, zero];
    assert.deepEqual(foldCapRaiseState(before).lastRaise, { to: 0 });
    assert.equal(capNowOf(launchCap, before), 5);
    assert.equal(ceilingNowOf(6, before), 9);
    assert.equal(keyNowOf(before), 8);
    assert.deepEqual(allowancesNowOf(before), r1.data.allowances);

    const after = [budget1, priorRaise, budget2, currentRaise, zero];
    assert.deepEqual(foldCapRaiseState(after).lastRaise, { to: 0 });
    assert.equal(capNowOf(launchCap, after), 7);
    assert.equal(ceilingNowOf(6, after), undefined);
    assert.equal(keyNowOf(after), 8);
    assert.equal(allowancesNowOf(after), undefined);
  });
});
