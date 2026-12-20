// A place the server and the run's cap read under different chargers never turns an absorbed figure into credit: the
// journal prefix's amount keeps only places no side calls absorbed (run-usage.ts JournalPrefixes).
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
import { servedProviderOfHost } from "../dist/model-charger.js";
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


/** A loop-shaped cap (absorbs `absorbs`, rateOf 1, servedBy the deployment table). "admitted", "refused", or error name. */
async function loopAt(store, claim, sessions, usd, absorbs = (p) => p === "openai") {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim), absorbs, rateOf: () => 1, servedBy: servedProviderOfHost });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const result = await paid.admit({ id, name: "Test search", chargedBy: "parallel", holdUsd: usd, basis: "a test's price" }).catch((error) => error);
  if (result instanceof Error) return result.code === "spend_cap_reached" ? "refused" : result.name;
  await paid.settle(id, 0, { givenBack: true });
  return "admitted";
}
const lines = (s) => JSON.stringify(s.lines.filter((l) => l.meter === "tokens").map((l) => [l.charged_by, l.providerMicros]));

for (const pane of [false, true]) {
  // The server labels the answer openai (absorbed) while the cap booked the request to openrouter (not absorbed). The
  // cap counts the $4; the server's room leaves it out; the prefix's amount must not credit it. $4 spent on a $5 cap:
  // $1 fits, $1.50 must not.
  test(`a charge the server absorbs by its label and the cap books to another provider still counts, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    const s = await sample(store);
    assert.equal(lines(s), JSON.stringify([["openai", 4_000_000]]), "the server labels the answer with the absorbed provider");
    const got = {};
    for (const usd of [1, 1.5, 4.5]) got[usd] = await loopAt(store, claim, sessions, usd);
    assert.equal(got[1], "admitted");
    assert.notEqual(got[1.5], "admitted", "the $4 openrouter-booked answer must count");
    assert.notEqual(got[4.5], "admitted", "the $4 openrouter-booked answer must count");
  });


  // A request admitted against openai (absorbed) and served by anthropic: the server labels it anthropic, while the cap
  // reads anthropic only where it resolves the serving host (servedBy) and openai where it does not. The server cannot
  // tell which from the journal, so the place adds $0 to the prefix's amount and the cap counts the $4 it booked on top
  // of the room's $4: room for neither $0.90 nor $1.10. This refuses more than the cap's own reading would, never less.
  test(`a re-served answer whose charger the two sides may read apart fails closed, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4), request(2, MODEL, 0.5, "openai"), answer(2, 4, { servedHost: "api.anthropic.com" })]);
    const s = await sample(store);
    assert.equal(lines(s), JSON.stringify([["anthropic", 4_000_000], ["openai", 4_000_000]]));
    const got = {};
    for (const usd of [0.9, 1.1]) got[usd] = await loopAt(store, claim, sessions, usd);
    assert.notEqual(got[0.9], "admitted");
    assert.notEqual(got[1.1], "admitted");
  });
}
