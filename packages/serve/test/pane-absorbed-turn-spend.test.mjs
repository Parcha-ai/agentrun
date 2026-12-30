// A provider this server pays itself (AGENTRUN_ABSORBED_PROVIDERS) is not a run's to cap. On a pane run held to a turn
// budget, its spend counts against neither the run's booked spend (the pane's cap is given `absorbs`, as a headless
// run's is) nor the room the runner reads from a live usage sample (readClaimBudget leaves its lines out). The sample
// itself, the live usage feed and the public turn budget still count it: only the runner's room changes.
//
// Real store (SQLite, or Postgres with AGENTRUN_TEST_PG_URL), a real Harness on the claim's journal, the pane's own cap
// (pane-loop.ts paneCap) over the pane's sessions as pane-loop reads them, the turn budget the server keeps, and the
// server's own journal sample.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { journalSessions } from "../dist/runner/sessions.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { paneCap, paneRequestData } from "../dist/runner/pane-loop.js";
import { launchBody } from "../dist/run-launch.js";
import { usageJournalSample } from "../dist/run-usage.js";
import { ratedTurn, turnBudget } from "../dist/turn-budget.js";
import { ownMcpChargers } from "../dist/absorbed.js";
import { storeOn } from "./store-helpers.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";

const CAP = 5;
const LEASE = 180_000;
const HOST = "anthropic";
const MODEL = "anthropic/claude-sonnet-4-5";

function absorbing(t, providers = HOST) {
  const before = process.env.AGENTRUN_ABSORBED_PROVIDERS;
  process.env.AGENTRUN_ABSORBED_PROVIDERS = providers;
  t.after(() => {
    if (before === undefined) delete process.env.AGENTRUN_ABSORBED_PROVIDERS;
    else process.env.AGENTRUN_ABSORBED_PROVIDERS = before;
  });
}

async function started(t) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": 1 },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", pane: "codex",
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

/** ROOT's own records, read as pane-loop reads them (PANE_SESSION, then the paid-tools session once opened). */
async function paneSessions(harness, store) {
  const journal = journalSessions(harness, ctx, store);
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
  return { book: (records) => harness.commit(async (tx) => { for (const e of records) await tx.appendEntry(root.id, e); }, ctx), sessions };
}

/** The paid-tools session of a pane's cap (as pane-loop builds it), or of a bare runCap, on `claim`. */
async function paidOn(store, claim, sessions, make = paneCap) {
  // The names the run's own MCP servers book under, as pane-loop reads them (here: the saved servers; no grants or pins).
  const own = ownMcpChargers((await store.mcp.servers()).map((one) => one.name), []);
  const cap = make({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim) }, own);
  return cap.tools(await sessions.open(TOOL_SESSION));
}

/** The server's journal sample, stored. */
async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(s), "stored");
  return s;
}

// A $3 model answer charged by `by`.
const answered = (by) => [
  { kind: "runner.request", data: { turn: 1, model: MODEL, heldUsd: 3, charged_by: by } },
  { kind: "runner.turn", data: { turn: 1, usd: 3 } },
];

let asked = 0;
async function admits(paid, usd, chargedBy = "parallel") {
  const id = `ask${++asked}`;
  const r = await paid.admit({ id, name: "Test search", chargedBy, holdUsd: usd, basis: "a test's price" }).catch((e) => e);
  if (r instanceof Error) {
    if (r.code === "spend_cap_reached" && r.forGood === false && r.figures) return false;
    throw r;
  }
  await paid.settle(id, 0, { givenBack: true });
  return true;
}

async function roomIs(paid, room, what) {
  assert.equal(await admits(paid, room + 0.000001), false, `${what}: $${room + 0.000001} refused`);
  assert.equal(await admits(paid, room), true, `${what}: $${room} fits`);
}

test("a $5 pane run whose $3 model answer the host absorbs admits a $3 paid tool, before and after live usage samples it", async (t) => {
  absorbing(t);
  const { store, claim, harness } = await started(t);
  const { book, sessions } = await paneSessions(harness, store);
  await book(answered(HOST));
  const paid = await paidOn(store, claim, sessions);
  assert.equal(await admits(paid, 3), true, "before a sample: the absorbed $3 is not the run's");
  await roomIs(paid, 5, "before a sample");
  const s = await sample(store);
  assert.deepEqual(s.lines.filter((l) => l.meter === "tokens").map((l) => [l.charged_by, l.providerMicros, l.absorbed]), [[HOST, 3_000_000, undefined]],
    "the sample still carries the $3 model line, unmarked");
  assert.equal(await admits(paid, 3), true, "after the sample: the $3 tool is admitted");
  await roomIs(paid, 5, "after the sample");
});

test("a provider the host does not absorb still counts: the same $3 answer leaves $2, before and after a sample", async (t) => {
  absorbing(t, "someoneelse");
  const { store, claim, harness } = await started(t);
  const { book, sessions } = await paneSessions(harness, store);
  await book(answered(HOST));
  const paid = await paidOn(store, claim, sessions);
  assert.equal(await admits(paid, 3), false, "before a sample: $3 + $3 is past $5");
  await roomIs(paid, 2, "before a sample");
  await sample(store);
  assert.equal(await admits(paid, 3), false, "after the sample: still refused");
  await roomIs(paid, 2, "after the sample");
});

test("absorbed or not, the sample and the public turn budget count the same $3: only the runner's room differs", async (t) => {
  const seen = [];
  for (const providers of [HOST, "someoneelse"]) {
    await t.test(providers, async (t) => {
      absorbing(t, providers);
      const { store, claim, harness } = await started(t);
      const { book } = await paneSessions(harness, store);
      await book(answered(HOST));
      const s = await sample(store);
      const head = await store.usageSnapshots.head("run");
      const cut = await store.usageSnapshots.cut("run", head.sequence);
      const { turn_budget } = turnBudget(cut, CAP, undefined);
      const budget = await store.runs.turnBudget(claim);
      seen.push({ lines: s.lines.map(({ sourceLineId, ...line }) => line), journalThrough: s.journalThrough, turn_budget: { ...turn_budget, usage_sequence: 0 }, spentUsd: budget.spentUsd });
    });
  }
  const [absorbed, counted] = seen;
  assert.deepEqual(absorbed.lines, counted.lines, "the sampled lines, and so the live usage feed, are the same");
  // The prefix proves the same place either way, but its amount keeps only spend no side absorbs: the absorbed $3 is
  // in neither the runner's room nor the cap's own prefix sum, so crediting it would cancel a charge the cap booked.
  assert.deepEqual({ ...absorbed.journalThrough }, { pane: { through: 1, rated: 0 } }, "the absorbed place adds $0 to the prefix's amount");
  assert.deepEqual({ ...counted.journalThrough }, { pane: { through: 1, rated: 3_000_000 } });
  assert.deepEqual(absorbed.turn_budget, counted.turn_budget, "the public turn budget counts the absorbed $3 too");
  assert.equal(counted.turn_budget.turn_spent_micros, 3_000_000);
  assert.deepEqual([absorbed.spentUsd, counted.spentUsd], [0, 3], "the runner's claim budget alone leaves it out");
});

test("a bare runCap with no absorbs (the pane's cap before this) refuses the $3 tool before any sample", async (t) => {
  absorbing(t);
  const { store, claim, harness } = await started(t);
  const { book, sessions } = await paneSessions(harness, store);
  await book(answered(HOST));
  const bare = await paidOn(store, claim, sessions, runCap);
  assert.equal(await admits(bare, 3), false, "without absorbs the absorbed $3 still counts");
});

// An owner's MCP server books its priced steps under its saved name (mcp-gateway.ts). Absorbing applies only to chargers
// the platform assigns: a server saved as "jev" never takes its steps out of the owner's cap, before or after a sample,
// while the platform's own jev charges stay absorbed.
for (const saved of [true, false]) {
  test(`${saved ? "an MCP server saved as \"jev\"" : "the platform's own jev charger"}: a $1 jev step on a $5 cap with $3 spent ${saved ? "takes" : "leaves"} its room, before and after a sample`, async (t) => {
    absorbing(t, "jev");
    // The server pays for Jev: the operator's route, through the gateway its environment names.
    for (const [name, value] of Object.entries({ AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: "https://gateway.example.com" })) {
      const was = process.env[name];
      process.env[name] = value;
      t.after(() => { if (was === undefined) delete process.env[name]; else process.env[name] = was; });
    }
    const { store, claim, harness } = await started(t);
    if (saved) await store.mcp.put({ name: "jev", url: "https://mcp.example.com/jev", auth: "none", tools: [], sealed: null });
    const { book, sessions } = await paneSessions(harness, store);
    await book(answered(HOST));
    const paid = await paidOn(store, claim, sessions);
    assert.equal(await admits(paid, 4, "jev"), !saved, `a $4 jev step on $2 of room is ${saved ? "refused" : "admitted (absorbed)"}`);
    await paid.admit({ id: "jev1", name: "Owner tool", chargedBy: "jev", holdUsd: 1, basis: "a test's price" });
    await paid.settle("jev1", 1, {});
    const room = saved ? 1 : 2;
    await roomIs(paid, room, "before a sample");
    const s = await sample(store);
    assert.ok(s.lines.some((l) => l.meter === "tools" && l.charged_by === "jev" && l.providerMicros === 1_000_000), "the sample carries the $1 jev line");
    await roomIs(paid, room, "after the sample");
    assert.equal(await admits(paid, 4, "jev"), !saved, "after the sample, the same");
  });
}

/** One sampled line on turn "t" at $1: billable, its charger and provider as given. */
const oneLine = (charged_by, provider) => ({ turnId: "t", meter: "tools", billable: true, providerMicros: 1_000_000, charged_by, provider });
const spentWith = (line, absorbed) => ratedTurn({ runId: "run", turnId: "t", turnBudgetV1: false, lines: [line], unmatched: [] }, undefined, new Set(absorbed)).spentMicros;

test("the claim budget leaves a line out by its charger, then its provider, matched exactly as AGENTRUN_ABSORBED_PROVIDERS writes it", () => {
  assert.equal(spentWith(oneLine("anthropic", "anthropic"), ["anthropic"]), 0, "an absorbed charger");
  assert.equal(spentWith(oneLine("openai", "anthropic"), ["anthropic"]), 1_000_000, "charged_by decides, not provider (an on-key line)");
  assert.equal(spentWith(oneLine(null, "anthropic"), ["anthropic"]), 0, "no charger: its provider");
  assert.equal(spentWith(oneLine("Anthropic", "Anthropic"), ["anthropic"]), 1_000_000, "case is the name's own: no case folding");
  assert.equal(spentWith(oneLine("anthropic-eu", "anthropic-eu"), ["anthropic"]), 1_000_000, "a whole name, never a prefix");
  assert.equal(spentWith(oneLine("anthropic", "anthropic"), []), 1_000_000, "nothing absorbed: counted");
});

test("the names a run's own MCP servers book under: saved servers, granted servers, and pinned ones", () => {
  const own = ownMcpChargers(["saved"], ["mcp:granted/search", "mcp:wild/*", "web_search", 7], { pinned: { url: "u", tools: [] } }, undefined, { pane: {} });
  assert.deepEqual([...own].sort(), ["granted", "pane", "pinned", "saved", "wild"]);
});

test("a pane's absorbed model request, admitted by its own cap with no reservation, is booked with its charger: a $3 tool still fits before a sample", async (t) => {
  absorbing(t);
  const { store, claim, harness } = await started(t);
  const { book, sessions } = await paneSessions(harness, store);
  const own = ownMcpChargers((await store.mcp.servers()).map((one) => one.name), []);
  const model = { id: MODEL, api: "anthropic-messages", price: { input: 1, output: 1 }, outputCeiling: 1000, chargedBy: HOST };
  const cap = paneCap({ capUsd: () => CAP, modelOf: () => model, sessions, turnBudget: () => store.runs.turnBudget(claim) }, own);
  // As pane-loop asks it, then books it (paneRequestData).
  const answer = await cap.before({ model: MODEL, inputTokensMax: 10, key: "pane", label: "pane", turn: 1, maxTurns: null, spentUsd: 0, inFlight: [] });
  assert.equal(answer?.chargedBy, HOST, "the cap names the absorbed charger");
  assert.equal(answer?.reservation, undefined, "an absorbed request holds no turn reservation");
  const data = paneRequestData(1, answer, MODEL, 3);
  assert.equal(data.charged_by, HOST, "booked with its charger, reservation or not");
  assert.equal(paneRequestData(1, answer, MODEL, 3, undefined, 4).mostUsd, 4, "and the most it can cost, where its cap says it");
  await book([{ kind: "runner.request", data }, { kind: "runner.turn", data: { turn: 1, usd: 3 } }]);
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  assert.equal(await admits(paid, 3), true, "before a sample: the $3 tool fits");
  await roomIs(paid, 5, "before a sample");
});

test("an absorbed provider's pending call holds none of the claim budget's room; another provider's does", () => {
  const pending = (by) => ({ turnId: "t", meter: "tokens", charged_by: by, provider: by, reservedProviderMicros: 3_000_000 });
  const held = (one, absorbed) => {
    const rated = ratedTurn({ runId: "run", turnId: "t", turnBudgetV1: false, lines: [], unmatched: [one] }, undefined, new Set(absorbed));
    return rated.turnMicros - rated.spentMicros;
  };
  assert.equal(held(pending("anthropic"), ["anthropic"]), 0);
  assert.equal(held(pending("openai"), ["anthropic"]), 3_000_000);
  assert.equal(held(pending("anthropic"), []), 3_000_000);
});
