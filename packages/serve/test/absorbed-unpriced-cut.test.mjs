// A model request of a provider the server absorbs (AGENTRUN_ABSORBED_PROVIDERS) holds no reservation in the kernel's
// turn budget. When one times out or comes back with no figure, the sample's admission projection (run-usage.ts
// boundedJournal) has nothing to bridge it with. Before, it held the cut incomplete, so every later claim-budget read
// answered UsageCutUnavailable and the run's later paid tools were refused until a complete sample. Now an absorbed
// model request with no figure counts as nothing for room in the projection: it can never count against the run's
// room either way. Only a `tokens` line counts so, named by the charger the server assigns to a model request. A paid
// step of the run's own MCP server is a `tools` line under the server's saved name, so one saved as an absorbed
// provider's name still holds the cut incomplete, as does any non-absorbed request with no figure. The cut, the live
// usage feed and GET /runs/{id}/usage are unchanged.
//
// Real store, a real Harness on the claim's journal, the kernel's runCap with the turn budget the server keeps, and
// the server's own journal sample, as pane-journal-prefix.test.mjs drives them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { journalSessions } from "../dist/runner/sessions.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { launchBody } from "../dist/run-launch.js";
import { liveUsageOverStore, runUsageOverStore, usageJournalSample } from "../dist/run-usage.js";
import { storeOn } from "./store-helpers.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";
import { withEnv } from "./support.mjs";

const CAP = 5;
const LEASE = 180_000;
const MODEL = "openai/gpt-5";

async function started(t, { pane, model }) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": 1 },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", ...(pane ? { pane: "codex" } : {}), ...(model ? { model } : {}),
      hostScope: { source: "example", kind: "session", id: "reader", version: "1" } }),
  });
  const claim = await store.claim("run", "runner-a", { leaseMs: LEASE });
  const cut = await evidence(store, "run", 5);
  await store.usageSnapshots.recordTimeSample({ runId: "run", turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
    revision: 6, complete: true, observedThrough: cut.observedThrough, lines: [cpu("one", 0)] });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => {}));
  return { store, claim, harness };
}

/** The run's model records and its cap's sessions: a pane's ROOT records read as its PANE_SESSION, or a headless
 *  session opened by its key, as pane-journal-prefix.test.mjs shapes them. `book` appends to the model's records;
 *  `paid` books on the paid-tools session. */
async function shaped(harness, store, pane) {
  const journal = journalSessions(harness, ctx, store);
  if (!pane) {
    const writer = await journal.open("root");
    return { book: (records) => writer.append(records), sessions: journal, journal };
  }
  const root = await harness.root(ctx);
  let paidOpen = false;
  const rootRecords = async () => (await journalRecords(store.readJournal("run"), ctx)).entries
    .filter((e) => String(e.conversationId) === String(ROOT_CONVERSATION_ID) && (e.kind === "runner.request" || e.kind === "runner.turn" || e.kind === "runner.charge"))
    .map((e) => ({ kind: e.kind, data: e.data ?? null }));
  const sessions = {
    keys: async () => (paidOpen || (await journal.keys()).includes(TOOL_SESSION) ? ["pane", TOOL_SESSION] : ["pane"]),
    read: async (key) => (key === TOOL_SESSION ? journal.read(TOOL_SESSION) : rootRecords()),
    open: async (key) => { paidOpen = true; return journal.open(key); },
  };
  return { book: (records) => harness.commit(async (tx) => { for (const e of records) await tx.appendEntry(root.id, e); }, ctx), sessions, journal };
}

/** The server's journal sample, stored. */
async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(s), "stored");
  return s;
}

const request = (turn, model, heldUsd) => ({ kind: "runner.request", data: { turn, model, heldUsd } });
const answer = (turn, usd, more = {}) => ({ kind: "runner.turn", data: { turn, usd, ...more } });

let asked = 0;
/** A $1 paid search now: "admitted" (then given back), "refused" (the cap's refusal for room) or "unavailable" (no
 *  usable usage cut: the cap fails closed). */
async function searchOf(store, claim, sessions) {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim) });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const r = await paid.admit({ id, name: "Test search", chargedBy: "parallel", holdUsd: 1, basis: "a test's price" }).catch((e) => e);
  if (r instanceof Error) {
    if (r.code === "spend_cap_reached" && r.forGood === false && r.figures) return "refused";
    if (r.name === "UsageCutUnavailable") return "unavailable";
    throw r;
  }
  await paid.settle(id, 0, { givenBack: true });
  return "admitted";
}

/** A run whose model answered $1 on turn 1, then made a request on turn 2 that timed out with no figure, under
 *  `absorbed` as the server's absorbed providers; its sample, stored. */
async function timedOut(t, { pane, absorbed, model = MODEL }) {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: absorbed });
  const { store, claim, harness } = await started(t, { pane });
  const { book, sessions } = await shaped(harness, store, pane);
  await book([request(1, model, 1), answer(1, 1), request(2, model, 0.5), answer(2, null)]);
  return { store, claim, sessions, s: await sample(store) };
}

for (const pane of [false, true]) {
  const shape = pane ? "a pane" : "a headless run";
  test(`${shape}: an absorbed model request that timed out mid-turn leaves later paid tools with room admitted`, async (t) => {
    const { store, claim, sessions, s } = await timedOut(t, { pane, absorbed: "openai" });
    const unpriced = s.lines.filter((line) => line.meter === "tokens" && line.providerMicros === null);
    assert.deepEqual(unpriced.map((line) => line.charged_by ?? line.provider), ["openai"], JSON.stringify(s.lines));
    assert.equal(s.complete, false, "the public cut stays short of complete: the request has no figure");
    assert.ok(s.admissionJournal, "the admission projection bridges the absorbed request");
    assert.deepEqual(Object.keys(s.admissionJournal.overlap), [], "with no reservation of its own");
    assert.equal(s.admissionJournal.reserved, 0);
    assert.equal(await searchOf(store, claim, sessions), "admitted");
  });

  test(`${shape}: a request of a provider the server does not absorb, with no figure, still holds the cut incomplete`, async (t) => {
    const { store, claim, sessions, s } = await timedOut(t, { pane, absorbed: "anthropic" });
    assert.equal(s.admissionJournal, undefined, "nothing bridges it");
    assert.equal(await searchOf(store, claim, sessions), "unavailable");
  });
}

test("a paid step of the run's own MCP server saved as an absorbed provider's name, with no figure, still holds the cut incomplete", async (t) => {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "jev" });
  const { store, claim, harness } = await started(t, { pane: false });
  const { book, sessions, journal } = await shaped(harness, store, false);
  await book([request(1, MODEL, 1), answer(1, 1)]);
  // mcp-gateway.ts books a priced MCP step under its server's saved name (`charged_by`), here "jev".
  const tools = await journal.open(TOOL_SESSION);
  await tools.append([{ kind: "runner.request", data: { turn: 1, tool: "lookup", charged_by: "jev", heldUsd: 0.5 } }, answer(1, null)]);
  const s = await sample(store);
  const step = s.lines.filter((line) => line.meter === "tools" && line.charged_by === "jev");
  assert.equal(step.length, 1, JSON.stringify(s.lines));
  assert.equal(step[0].providerMicros, null);
  assert.equal(s.admissionJournal, undefined, "an MCP server's saved name is never an absorbed charger");
  assert.equal(await searchOf(store, claim, sessions), "unavailable");
});

test("the cut, the live usage feed and GET /runs/{id}/usage read the same whether the timed-out request is absorbed or not", async (t) => {
  const read = async (absorbed) => {
    const { store, s } = await timedOut(t, { pane: false, absorbed });
    const { admissionJournal: _projection, observedThrough: _at, ...cut } = s;
    const live = await liveUsageOverStore(store, "run", Date.parse("2026-01-01T00:00:00Z"));
    const usage = await runUsageOverStore(store, "run");
    return { cut, live, usage };
  };
  const absorbed = await read("openai");
  const not = await read("anthropic");
  assert.deepEqual(absorbed, not);
});


// Which charger decides: a line's `charged_by` (chargedByOf: the deployment its gateway said served it), the charger
// the kernel's absorbs reads; never its `provider`. The run's model is pinned on anthropic and sent there directly
// (provider "anthropic"), while the deployment that served its timed-out request was OpenAI's (charged_by "openai").
for (const [absorbed, bridged] of [["openai", true], ["anthropic", false]]) {
  test(`a timed-out request charged to openai on an anthropic route ${bridged ? "is bridged with openai absorbed" : "is not bridged with only anthropic absorbed"}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: absorbed });
    const { store, claim, harness } = await started(t, { pane: false, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
    const { book, sessions } = await shaped(harness, store, false);
    await book([request(1, "claude-sonnet-5-5", 1), answer(1, 1), request(2, "claude-sonnet-5-5", 0.5), answer(2, null, { servedHost: "api.openai.com" })]);
    const s = await sample(store);
    const unpriced = s.lines.filter((line) => line.meter === "tokens" && line.providerMicros === null);
    assert.deepEqual(unpriced.map(({ provider, charged_by }) => ({ provider, charged_by })), [{ provider: "anthropic", charged_by: "openai" }], JSON.stringify(s.lines));
    assert.equal(!!s.admissionJournal, bridged, JSON.stringify(s.admissionJournal));
    assert.equal(await searchOf(store, claim, sessions), bridged ? "admitted" : "unavailable");
  });
}

// A decision's line names the decision provider's id, not the charger the kernel's absorbs read, so it is never
// bridged as absorbed: here a Jev decision on a host whose operator bills decisions to TypeSafe (its line charged to
// "typesafe"), with both absorbed, still holds the cut incomplete when it times out.
test("a decision's line whose charger and provider are both absorbed, with no figure, still holds the cut incomplete", async (t) => {
  const { appendDecision } = await import("../dist/workflow/decisions.js");
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe" });
  const { store, claim, harness } = await started(t, { pane: false });
  const { book, sessions } = await shaped(harness, store, false);
  await book([request(1, MODEL, 1), answer(1, 1), request(2, "decision:d1", 0.5), answer(2, null)]);
  await appendDecision(harness, { v: 1, at: new Date(0).toISOString(), node: "check", kind: "judge", item: null, execution_path: "check", request_sha256: null, request_bytes: 2,
    model: "jev-1.16.0", questions: {}, answers: {}, rule: null, action: null, usage: null, cost_usd: null, latency_ms: 0, status: "failed", provider: "jev", decision_id: "d1" }, ctx);
  await store.settings.putIfAbsent(`runner-jev.run`, { decisions: { [claim.epoch]: { billable: true, calls: 1, usd: null, unpriced: 1, so_far_usd: 0 } } });
  const s = await sample(store);
  const decision = s.lines.filter((line) => line.meter === "tokens" && line.provider === "jev");
  assert.equal(decision.length, 1, JSON.stringify(s.lines));
  assert.equal(decision[0].providerMicros, null);
  assert.equal(s.admissionJournal, undefined, "a decision is never bridged as absorbed");
  assert.equal(await searchOf(store, claim, sessions), "unavailable");
});
