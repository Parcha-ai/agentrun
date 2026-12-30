import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runModels, FAUX_ENV } from "../dist/model.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { allowancesNowOf, capNowOf, ceilingNowOf, keyNowOf, KINDS } from "../dist/runner/journal-kinds.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { createWorkflowLoop } from "../dist/runner/workflow-loop.js";
import { workflowSpecOf } from "../dist/runner/workflow-spec.js";
import { nodeRunner } from "../dist/workflow/node-runner.js";
import { taskScope } from "../dist/workflow/node.js";
import { cap, quiet, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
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

async function seededClaim(store, kind, history, waiting, launch) {
  const agentId = `agent-${kind}`;
  const revisionId = `rev-${kind}`;
  const runId = `run-${kind}`;
  await store.agents.create({ id: agentId, name: agentId }, { id: revisionId, kind, body: kind === "workflow" ? { workflow } : {} });
  await store.runs.create({ id: runId, agentId, revisionId }, ...(launch ? [{ body: launch }] : []));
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
    assert.deepEqual(allowancesNowOf(after), r1.data.allowances);
  });
});

/** An Anthropic Messages origin whose answer submits the workflow's {answer}. */
const submits = async (_url, init) => new Response([
  { type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model: JSON.parse(init.body).model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_0", name: "submit", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ answer: 42 }) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

for (const kind of ["agentic", "workflow"]) {
  test(`${kind}: a run whose allowances were raised, then sent the same raise again, is held to the raised ones on the claim after its runner is lost`, { timeout: 60_000 }, async (t) => {
    const model = { ...SONNET, chargedBy: "anthropic" };
    // The raise is nearly all openai's. It leaves the run no pool, and the model's provider room for one request: read with
    // the launch's allowances, the raised cap would leave a pool of $50 that any provider could draw.
    const launch = { time_usd: 0, other_usd: 0, allowances: [{ provider: "anthropic", usd: 0.0001 }, { provider: "openai", usd: 5 }] };
    const now = { ...launch, allowances: [{ provider: "anthropic", usd: 0.2 }, { provider: "openai", usd: 54.8 }] };
    const capUsd = 55;
    const { store, clock } = await storeOn(t);
    const { claim: { runId } } = await seededClaim(store, kind, [p1, raised(capUsd, "p1", [10], { allowances: now.allowances })], undefined, { input: { question: "What is six times seven?" }, title: "t", place: { mode: "runner" }, max_cost_usd: 5.0001, limits: launch });
    /** The next claim of the run, its last one's runner gone, and a loop on it whose model answers by `fetch`. */
    const claimed = async (runner, fetch) => {
      clock.now += 61_000;
      const claim = await store.claim(runId, runner, { leaseMs: 60_000 });
      assert.ok(claim, `${runner} claims the run`);
      const signal = new AbortController();
      t.after(() => signal.abort());
      const delivered = Promise.withResolvers();
      const rule = { capUsd: 5.0001, park: (refusal, at = 5.0001) => cap.parkOf(refusal, at), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
      const make = kind === "agentic"
        ? createAdapterLoop(async (one, run) => ({ ...(await piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet }, { fetch })(one, run)), cap: rule, runCap: { capUsd: () => 5.0001, modelOf: () => model, allowances: () => launch.allowances } }))
        : createWorkflowLoop(workflowSpecOf({ store, providerOf: () => ({ modelId: model.id, api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x", policy: anthropicPolicy({ model: model.id, tools: [] }), price: () => 0.012, capModel: model, fetch }) }));
      const loop = make({ journal: (one) => store.journal(one), flush: () => store.flush(), signal: signal.signal, delivered: delivered.promise, redact: heldRedactor((text) => text) });
      const worked = loop.start(claim);
      worked.catch(() => undefined);
      return { loop, worked, signal, delivered };
    };

    // The second claim takes the same raise again, and its runner is lost with its request out.
    const out = Promise.withResolvers();
    const second = await claimed("runner-second", (_url, init) => new Promise((_, reject) => {
      out.resolve();
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const again = await store.command(runId, { kind: "raise", body: { capUsd, limits: now } });
    assert.deepEqual(await within(second.loop.command(again), "the raise is checked", 15_000), { taken: true });
    second.delivered.resolve();
    await within(out.promise, "its request is out", 15_000);

    const sent = [];
    const answers = kind === "agentic" ? scriptedOrigin([{ say: "done" }], []) : submits;
    const third = await claimed("runner-third", (...asked) => { sent.push(asked); return answers(...asked); });
    second.signal.abort();
    third.delivered.resolve();
    const end = await within(third.worked, "the run ends or parks", 15_000);
    const { summary } = await store.runs.get(runId);
    assert.deepEqual([end.state, sent.length], ["parked", 0], `the lost request took what anthropic had, and openai's is not its to draw: ${summary}`);
    assert.match(summary, /anthropic's allowance and the run's remaining budget can't cover this request/);
    const entries = await journalEntries(store.readJournal(runId), ctx);
    assert.deepEqual(entries.filter((entry) => entry.kind === KINDS.raise).map(({ data }) => [data.capUsd, data.allowances]), [[capUsd, now.allowances], [capUsd, undefined]], "the raise sent again names no allowances");
    assert.deepEqual([capNowOf(5.0001, entries), allowancesNowOf(entries)], [capUsd, now.allowances]);
  });
}
