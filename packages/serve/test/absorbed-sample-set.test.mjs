// The set a sample's journal prefixes were figured with travels with them, and the room leaves out only providers
// absorbed both then and now, whichever way the set changes between samples (store/usage-snapshots.ts, store/turn-limits.ts).




import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { journalSessions } from "../dist/runner/sessions.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { launchBody } from "../dist/run-launch.js";
import { runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore, usageJournalSample } from "../dist/run-usage.js";
import { servedProviderOfHost } from "../dist/model-charger.js";
import { storeOn } from "./store-helpers.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";
import { withEnv } from "./support.mjs";

const CAP = 5;
const LEASE = 180_000;
const MODEL = "openai/gpt-5";
const ANT = "anthropic/claude-sonnet-4-5";

async function started(t, { pane, tools }) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", ...(tools ? { tools } : {}) } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": 1 },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", ...(pane ? { pane: "codex" } : {}),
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

async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(s), "stored");
  return s;
}

const request = (turn, model, heldUsd, chargedBy, more = {}) => ({ kind: "runner.request", data: { turn, model, heldUsd, ...(chargedBy ? { charged_by: chargedBy } : {}), ...more } });
const answer = (turn, usd, more = {}) => ({ kind: "runner.turn", data: { turn, usd, ...more } });

let asked = 0;
/** Kernel: absorbs `absorbed` (a Set), servedBy the deployment table unless `served` is false. */
async function loopAt(store, claim, sessions, usd, absorbed = new Set(["openai"]), served = true) {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim), absorbs: (p) => absorbed.has(p), rateOf: () => 1, ...(served ? { servedBy: servedProviderOfHost } : {}) });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `ask${++asked}`;
  const result = await paid.admit({ id, name: "Test search", chargedBy: "parallel", holdUsd: usd, basis: "a test's price" }).catch((error) => error);
  if (result instanceof Error) return result.code === "spend_cap_reached" ? "refused" : result.name;
  await paid.settle(id, 0, { givenBack: true });
  return "admitted";
}
/** A paid step booked on the paid-tools session at `usd`, charged to `by`. */
async function paidStep(store, claim, sessions, by, usd, absorbed) {
  const cap = runCap({ capUsd: () => 100, modelOf: () => undefined, sessions, absorbs: (p) => absorbed.has(p), rateOf: () => 1, servedBy: servedProviderOfHost });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const id = `step${++asked}`;
  await paid.admit({ id, name: `mcp:${by}/search`, chargedBy: by, holdUsd: usd, basis: "owner's price" });
  await paid.settle(id, usd);
}
const lines = (s) => JSON.stringify(s.lines.filter((l) => l.meter === "tokens" || l.meter === "tools").map((l) => [l.meter, l.charged_by, l.providerMicros]));
const sizes = async (store, claim, sessions, list, absorbed, served) => {
  const got = {};
  for (const usd of list) got[usd] = await loopAt(store, claim, sessions, usd, absorbed, served);
  return got;
};
const OPENAI = new Set(["openai"]);

/** A sample as usageJournalSample builds it, with `edit` applied before it is recorded (an old sample's shape). */
async function sampleEdited(store, edit) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  const e = edit(s);
  assert.equal(await store.usageSnapshots.recordSource(e), "stored");
  return e;
}
const budgetOf = async (store, claim) => { const b = await store.runs.turnBudget(claim); return JSON.stringify({ spent: b.spentUsd, held: b.heldUsd, jt: b.journalThrough }); };
const cutOf = async (store) => { const head = await store.usageSnapshots.head("run"); const c = await store.usageSnapshots.cut("run", head.sequence); return JSON.stringify({ absorbed: c.absorbed ?? null, adm: c.admission ? { absorbed: c.admission.absorbed ?? null, jt: c.admission.journalThrough } : null, jt: c.journalThrough, complete: c.complete }); };

for (const pane of [false, true]) {
  // V1 flip-flop across an incomplete re-sample: sample 1 complete with openai absorbed (MA place zeroed); openai stops
  // being absorbed; sample 2 is incomplete (a lost request with a kept charge) so the evidence keeps sample 1's list, but
  // its admission projection is figured with nothing absorbed; openai is absorbed again at the read. True ~$4.50.
  test(`an incomplete re-sample's admission view keeps its own set, not the kept one, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    const s1 = await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "";
    await book([request(2, ANT, 0.5, "anthropic", { ledgerId: "lost" })]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: { lost: { turnId: "one", micros: 500_000 } } });
    const s2 = await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    const got = await sizes(store, claim, sessions, [0.5, 0.51, 1.01, 4]);
    assert.notEqual(got[1.01], "admitted", "money: past the cap");
  });

  // V2 the set shrinks for good across an incomplete re-sample (absorbed, then not, and stays not). True ~$4.50.
  test(`a set that shrinks across an incomplete re-sample, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4)]);
    await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "";
    await book([request(2, ANT, 0.5, "anthropic", { ledgerId: "lost" })]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: { lost: { turnId: "one", micros: 500_000 } } });
    await sample(store);
    const got = await sizes(store, claim, sessions, [0.5, 0.51, 1.01], new Set());
    assert.notEqual(got[1.01], "admitted");
  });

  // V3 the set grows between two complete samples of one run: the second sample's list and prefixes replace the first's.
  test(`a set that grows between two complete samples, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    await book([request(2, ANT, 0.5, "anthropic"), answer(2, 0.5)]);
    await sample(store);
    const got = await sizes(store, claim, sessions, [0.5, 0.51, 1.01]);
    assert.notEqual(got[0.51], "admitted", "money: $4.50 spent");
  });

  // V4 grow between a complete sample and an incomplete re-sample (kept list empty, new admission zeroes openai):
  // the room leaves nothing out. MA. True ~$4.50.
  test(`a set that grows across an incomplete re-sample, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    await sample(store);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    await book([request(2, ANT, 0.5, "anthropic", { ledgerId: "lost" })]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: { lost: { turnId: "one", micros: 500_000 } } });
    await sample(store);
    const got = await sizes(store, claim, sessions, [0.5, 0.51, 1.01]);
    assert.notEqual(got[1.01], "admitted");
  });

  // V5 an old sample with no list (recorded before this change), its prefixes figured with nothing absorbed: the read
  // absorbs openai; the cut's missing list reads as nothing absorbed. MA. True $4.
  test(`a cut sampled before the set was kept counts as nothing absorbed, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    await sampleEdited(store, ({ absorbed, ...s }) => s);
    process.env.AGENTRUN_ABSORBED_PROVIDERS = "openai";
    const got = await sizes(store, claim, sessions, [1, 1.01]);
    assert.notEqual(got[1.01], "admitted");
  });

  // V6 a sample figured with openai absorbed whose list is dropped (a writer that forgets it): fail closed, $4 counted.
  test(`a cut whose set is missing counts as nothing absorbed, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4)]);
    await sampleEdited(store, ({ absorbed, ...s }) => s);
    const got = await sizes(store, claim, sessions, [1, 4.5]);
    assert.notEqual(got[4.5], "admitted");
  });

}

for (const pane of [false, true]) {
  test(`a re-served answer read as its serving provider keeps its room, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openai"), answer(1, 4), request(2, MODEL, 0.5, "openai"), answer(2, 4, { servedHost: "api.anthropic.com" })]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [0.9, 1, 1.01]);
    assert.equal(got[0.9], "admitted"); assert.equal(got[1], "admitted"); assert.notEqual(got[1.01], "admitted");
  });
  test(`a charge labelled absorbed and booked to another provider still counts, pane=${pane}`, async (t) => {
    withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
    const { store, claim, harness } = await started(t, { pane });
    const { book, sessions } = await shaped(harness, store, pane);
    await book([request(1, MODEL, 0.5, "openrouter"), answer(1, 4)]);
    const s = await sample(store);
    const got = await sizes(store, claim, sessions, [1, 1.01, 4.5]);
    assert.equal(got[1], "admitted"); assert.notEqual(got[1.01], "admitted");
  });
}
