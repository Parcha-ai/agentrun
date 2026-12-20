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

/** A model request as the kernel books it; `chargedBy`: whom the run's cap admitted it against, its runner.request's
 *  `charged_by` (a run whose cap absorbs a provider names it on that provider's requests). */
const request = (turn, model, heldUsd, chargedBy) => ({ kind: "runner.request", data: { turn, model, heldUsd, ...(chargedBy ? { charged_by: chargedBy } : {}) } });
const answer = (turn, usd, more = {}) => ({ kind: "runner.turn", data: { turn, usd, ...more } });

let asked = 0;
/** A $1 paid search now: "admitted" (then given back), "refused" (the cap's refusal for room) or "unavailable" (no
 *  usable usage cut: the cap fails closed). */
async function searchOf(store, claim, sessions, usd = 1) {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim) });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const r = await paid.admit({ id, name: "Test search", chargedBy: "parallel", holdUsd: usd, basis: "a test's price" }).catch((e) => e);
  if (r instanceof Error) {
    if (r.code === "spend_cap_reached" && r.forGood === false && r.figures) return "refused";
    if (r.name === "UsageCutUnavailable") return "unavailable";
    throw r;
  }
  await paid.settle(id, 0, { givenBack: true });
  return "admitted";
}

/** A run whose model answered $1 on turn 1, then made a request on turn 2, admitted against openai, that timed out with
 *  no figure, under `absorbed` as the server's absorbed providers; its sample, stored. */
async function timedOut(t, { pane, absorbed, model = MODEL }) {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: absorbed });
  const { store, claim, harness } = await started(t, { pane });
  const { book, sessions } = await shaped(harness, store, pane);
  await book([request(1, model, 1, "openai"), answer(1, 1), request(2, model, 0.5, "openai"), answer(2, null)]);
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


// Which charger decides: whom the run's cap admitted the request against (its runner.request's `charged_by`), what the
// kernel's absorbs read; never the line's own label (`charged_by`: the deployment that served it) or its provider. The
// run's model is pinned on anthropic; its timed-out request's line is labelled by `servedHost`.
for (const [admittedBy, servedHost, bridged, what] of [
  ["openai", "api.anthropic.com", true, "admitted against openai, its line labelled anthropic: bridged"],
  ["openrouter", "api.openai.com", false, "admitted against openrouter (an OpenRouter key), its line labelled openai: not bridged"],
  [undefined, "api.openai.com", false, "admitted against no named charger, its line labelled openai: not bridged"],
]) {
  test(`with openai absorbed, a timed-out request ${what}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane: false, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
    const { book, sessions } = await shaped(harness, store, false);
    await book([request(1, "claude-sonnet-5-5", 1, admittedBy), answer(1, 1), request(2, "claude-sonnet-5-5", 0.5, admittedBy), answer(2, null, { servedHost })]);
    const s = await sample(store);
    const unpriced = s.lines.filter((line) => line.meter === "tokens" && line.providerMicros === null);
    assert.deepEqual(unpriced.map((line) => line.charged_by), [servedHost === "api.openai.com" ? "openai" : "anthropic"], JSON.stringify(s.lines));
    assert.equal(!!s.admissionJournal, bridged, JSON.stringify(s.admissionJournal));
    assert.equal(await searchOf(store, claim, sessions), bridged ? "admitted" : "unavailable");
  });
}

// The admission prefix goes on past a bridged absorbed request at $0, so a later request in the same session that the
// sample proves is counted once: an absorbed timeout on turn 1, then a $2 request of a provider the server does not
// absorb on turn 2. $2 spent on a $5 cap: a $2 paid tool fits; counted twice ($4), it would not.
for (const pane of [false, true]) {
  test(`${pane ? "a pane" : "a headless run"}: after an absorbed timeout, a later priced request is counted once, so a $2 tool fits a $5 cap`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, null), request(2, "claude-sonnet-5-5", 2), answer(2, 2)]);
    const s = await sample(store);
    const key = pane ? "pane" : "root";
    assert.ok(s.admissionJournal, "bridged");
    assert.equal(Object.hasOwn(s.journalThrough ?? {}, key), false, `the public prefix stops before the timed-out request: ${JSON.stringify(s.journalThrough)}`);
    assert.deepEqual(s.admissionJournal.journalThrough?.[key], { through: 2, rated: 2_000_000 }, JSON.stringify(s.admissionJournal.journalThrough));
    assert.equal(await searchOf(store, claim, sessions, 2), "admitted");
    // Past the room a projection is never a refusal to raise from: the cap fails closed (UsageCutUnavailable).
    assert.notEqual(await searchOf(store, claim, sessions, 3.000001), "admitted");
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

// Every unknown request in a line must name an absorbed charger: one line holding a request admitted against openai and
// one admitted against anthropic (or naming none) is not bridged. Two different absorbed chargers in one line are.
for (const [chargers, absorbed, bridged] of [
  [["openai", "anthropic"], "openai", false],
  [["openai", undefined], "openai", false],
  [["openai", "typesafe"], "openai,typesafe", true],
]) {
  test(`one line of timed-out requests admitted against ${chargers.map((one) => one ?? "no charger").join(" and ")}, with ${absorbed} absorbed: ${bridged ? "bridged" : "not bridged"}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: absorbed });
    const { store, claim, harness } = await started(t, { pane: false });
    const { book, sessions } = await shaped(harness, store, false);
    await book([request(1, MODEL, 0.5, chargers[0]), answer(1, null), request(2, MODEL, 0.5, chargers[1]), answer(2, null)]);
    const s = await sample(store);
    assert.equal(s.lines.filter((line) => line.meter === "tokens" && line.providerMicros === null).length, 1, "one line");
    assert.equal(!!s.admissionJournal, bridged, JSON.stringify(s.admissionJournal));
    assert.equal(await searchOf(store, claim, sessions), bridged ? "admitted" : "unavailable");
  });
}

// Every runner.request at a place must name the same absorbed charger: a request re-sent at the same place naming none
// (or another) leaves that place unbridged.
for (const [second, bridged] of [[undefined, false], ["anthropic", false], ["openai", true]]) {
  test(`a place booked twice, admitted against openai then ${second ?? "no charger"}, with openai absorbed: ${bridged ? "bridged" : "not bridged"}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane: false });
    const { book, sessions } = await shaped(harness, store, false);
    await book([request(1, MODEL, 0.5, "openai"), request(1, MODEL, 0.5, second), answer(1, null)]);
    const s = await sample(store);
    assert.equal(!!s.admissionJournal, bridged, JSON.stringify(s.admissionJournal));
    assert.equal(await searchOf(store, claim, sessions), bridged ? "admitted" : "unavailable");
  });
}

// The projection bridges the same set the runner's room leaves out: an absorbed provider's name that one of the run's
// own MCP servers is saved under is not bridged, so a timed-out request admitted against it holds the cut, as before.
test("a timed-out request admitted against an absorbed provider an MCP server is saved as is not bridged", async (t) => {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
  const { store, claim, harness } = await started(t, { pane: false });
  await store.mcp.put({ name: "openai", url: "https://mcp.example.com/openai", auth: "none", tools: [], sealed: null });
  const { book, sessions } = await shaped(harness, store, false);
  await book([request(1, MODEL, 1, "openai"), answer(1, 1), request(2, MODEL, 0.5, "openai"), answer(2, null)]);
  const s = await sample(store);
  assert.equal(s.admissionJournal, undefined, "not bridged");
  assert.equal(await searchOf(store, claim, sessions), "unavailable");
});

// The bridged line also carries the absorbed provider's priced sibling ($1 answered on turn 1, same line): that spend is
// left out of the runner's room too (store/turn-limits.ts readClaimBudget). The claim budget counts none of it, and a
// $4 tool fits a $5 cap, where counting the $1 sibling and the $0.50 timed-out hold would leave $3.50.
for (const pane of [false, true]) {
  test(`${pane ? "a pane" : "a headless run"}: an absorbed line's priced sibling takes none of the room`, async (t) => {
    const { store, claim, sessions, s } = await timedOut(t, { pane, absorbed: "openai" });
    assert.ok(s.admissionJournal, "bridged");
    const budget = await store.runs.turnBudget(claim);
    assert.deepEqual([budget.spentUsd, budget.heldUsd], [0, 0], "the claim budget counts none of the absorbed line");
    assert.equal(await searchOf(store, claim, sessions, 4), "admitted");
  });
}

// Every unknown the line counts must be one the scan found to bridge: a non-absorbed request whose first answer has no
// figure and whose duplicate answer does is still unknown to the line's cost (its first answer counts), though the scan
// sees a priced answer for it. With an absorbed timed-out sibling in the same line, nothing is bridged.
test("a line whose unknowns include a non-absorbed request answered twice (no figure, then one) is not bridged", async (t) => {
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
  const { store, claim, harness } = await started(t, { pane: false });
  const { book, sessions } = await shaped(harness, store, false);
  await book([request(1, MODEL, 0.5, "anthropic"), answer(1, null), answer(1, 0.3), request(2, MODEL, 0.5, "openai"), answer(2, null)]);
  const s = await sample(store);
  const unpriced = s.lines.filter((line) => line.meter === "tokens" && line.providerMicros === null);
  assert.equal(unpriced.length, 1, `one line: ${JSON.stringify(s.lines)}`);
  assert.equal(s.admissionJournal, undefined, "not bridged");
  assert.equal(await searchOf(store, claim, sessions), "unavailable");
});
