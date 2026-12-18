// A pane's model requests are booked in the run's own conversation (ROOT), with no session key naming them: pane-loop's
// cap reads them as its PANE_SESSION's (pane-loop.ts, paneSessions). A usage sample proves a session's booked prefix
// (journalThrough, run-usage.ts JournalPrefixes) so a cap in the turn does not count it twice: once in the cut, once in
// its own booking. These rows hold that a pane run's model prefix is proven as PANE_SESSION's, from its launch alone,
// and nowhere else: not for a run that is not a pane, not where a key says otherwise, never past a gap.
//
// Real store (SQLite, or Postgres with AGENTRUN_TEST_PG_URL), a real Harness on the claim's journal, real
// journalSessions, the kernel's runCap with the turn budget the server keeps, and the server's own journal sample. The
// model's records are booked as the kernel writes them (runner.request, runner.turn); everything after runs as served.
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
import { usageJournalSample } from "../dist/run-usage.js";
import { storeOn } from "./store-helpers.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";

const CAP = 5;
const LEASE = 180_000;
const SESSION_KEY = "agentrun.session.key";

async function started(t, { pane, clock }) {
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", maxCostUsd: CAP, turnRates: { "*": 1 },
      features: { turn_budget_v1: true, live_usage_v1: true }, initialTurnId: "one", ...(pane ? { pane: "claude" } : {}),
      hostScope: { source: "example", kind: "session", id: "reader", version: "1" } }),
  });
  const claim = await store.claim("run", "runner-a", { leaseMs: LEASE });
  const cut = await evidence(store, "run", 5);
  await store.usageSnapshots.recordTimeSample({ runId: "run", turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
    revision: 6, complete: true, observedThrough: cut.observedThrough, lines: [cpu("one", 0)] });
  return { store, claim };
}

async function opened(t, store, claim) {
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => {}));
  return harness;
}

/** The server's journal sample, stored. */
async function sample(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const s = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(s), "stored");
  return s;
}

const request = (turn, heldUsd) => ({ kind: "runner.request", data: { turn, model: "example", heldUsd } });
const answer = (turn, usd) => ({ kind: "runner.turn", data: { turn, usd } });

/** A run's model records and its cap's sessions, by shape:
 *  - pane: ROOT's own records, read as pane-loop reads them (PANE_SESSION, then the paid-tools session once opened).
 *  - headless: a session opened by its key ("root"), as adapter-loop opens the model's.
 *  - named: a headless session whose key is literally "pane".
 *  `lag`: the cap's own view of ROOT stops at that many records (a booking the sample has seen and the cap has not). */
async function shaped(harness, store, shape, { lag } = {}) {
  const journal = journalSessions(harness, ctx, store);
  if (shape === "headless" || shape === "named") {
    const writer = await journal.open(shape === "named" ? "pane" : "root");
    return { journal, book: (records) => writer.append(records), sessions: journal };
  }
  const root = await harness.root(ctx);
  let paidOpen = false;
  const rootRecords = async () => {
    const all = (await journalRecords(store.readJournal("run"), ctx)).entries
      .filter((e) => String(e.conversationId) === String(ROOT_CONVERSATION_ID) && (e.kind === "runner.request" || e.kind === "runner.turn" || e.kind === "runner.charge"))
      .map((e) => ({ kind: e.kind, data: e.data ?? null }));
    return lag === undefined ? all : all.slice(0, lag);
  };
  const sessions = {
    keys: async () => (paidOpen || (await journal.keys()).includes(TOOL_SESSION) ? ["pane", TOOL_SESSION] : ["pane"]),
    read: async (key) => (key === TOOL_SESSION ? journal.read(TOOL_SESSION) : rootRecords()),
    open: async (key) => { paidOpen = true; return journal.open(key); },
  };
  return { journal, book: (records) => harness.commit(async (tx) => { for (const e of records) await tx.appendEntry(root.id, e); }, ctx), sessions, root };
}

/** The paid-tools session of a cap on `claim` over `sessions`. */
async function paidOn(store, claim, sessions) {
  const cap = runCap({ capUsd: () => CAP, modelOf: () => undefined, sessions, turnBudget: () => store.runs.turnBudget(claim) });
  return cap.tools(await sessions.open(TOOL_SESSION));
}

let asked = 0;
/** A paid call of `usd` now: "admitted" (and given back), "refused" (the cap's own refusal for room) or "unavailable"
 *  (no usable usage cut: the cap fails closed). Anything else is the row's failure. */
async function outcome(paid, usd) {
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

/** Whether a paid call of `usd` is admitted now; only the cap's refusal for room is a refusal. */
async function admits(paid, usd) {
  const got = await outcome(paid, usd);
  if (got === "unavailable") throw new Error(`$${usd}: no usable usage cut`);
  return got === "admitted";
}

/** The room left, pinned at its edge: `room` admitted, a millionth more refused. */
async function roomIs(paid, room, what) {
  assert.equal(await admits(paid, room + 0.000001), false, `${what}: $${room + 0.000001} refused`);
  assert.equal(await admits(paid, room), true, `${what}: $${room} fits exactly`);
}

const tokenMicros = (s) => (s.lines ?? []).filter((l) => l.meter === "tokens").map((l) => l.providerMicros);
const keysOf = async (store) => (await journalRecords(store.readJournal("run"), ctx)).entries.filter((e) => e.kind === SESSION_KEY).map((e) => `${e.data.key}->${e.data.conversation}`);

test("A3, a pane run: its $3 model answer is counted once before a sample, after it and after a reclaim ($2 fits a $5 cap, $2.000001 does not)", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane");
  await book([request(1, 3), answer(1, 3)]);
  const paid = await paidOn(store, claim, sessions);
  await roomIs(paid, 2, "before a sample");
  const s = await sample(store);
  assert.deepEqual(tokenMicros(s), [3_000_000], "the cut's model line: $3, as before");
  await roomIs(paid, 2, "after the sample");
  assert.deepEqual(s.journalThrough?.pane, { through: 1, rated: 3_000_000 }, JSON.stringify(s.journalThrough));
  await harness.close(ctx);
  clock.now += LEASE + 1;
  const second = await store.claim("run", "runner-b", { leaseMs: LEASE });
  assert.ok(second && second.epoch > claim.epoch, "a second claim");
  const again = await opened(t, store, second);
  const after = await shaped(again, store, "pane");
  await roomIs(await paidOn(store, second, after.sessions), 2, "after a reclaim");
  await sample(store);
  await roomIs(await paidOn(store, second, after.sessions), 2, "after the reclaim's sample");
});

test("A3 control, headless: its $3 model answer under its session key is counted once", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: false, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "headless");
  await book([request(1, 3), answer(1, 3)]);
  const paid = await paidOn(store, claim, sessions);
  await roomIs(paid, 2, "before a sample");
  const s = await sample(store);
  assert.deepEqual(s.journalThrough?.root, { through: 1, rated: 3_000_000 });
  assert.equal(Object.hasOwn(s.journalThrough, "pane"), false);
  await roomIs(paid, 2, "after the sample");
});

for (const shape of ["pane", "headless"]) {
  test(`B1, ${shape}: a $0.10 model answer and a $1 paid tool read $1.10, each its own prefix`, async (t) => {
    const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
    const { store, claim } = await started(t, { pane: shape === "pane", clock });
    const harness = await opened(t, store, claim);
    const { book, sessions } = await shaped(harness, store, shape);
    await book([request(1, 0.1), answer(1, 0.1)]);
    const paid = await paidOn(store, claim, sessions);
    await paid.admit({ id: "tool1", name: "Test search", chargedBy: "parallel", holdUsd: 1, basis: "a test's price" });
    await paid.settle("tool1", 1, {});
    await roomIs(paid, 3.9, "before a sample");
    const s = await sample(store);
    await roomIs(paid, 3.9, "after the sample");
    assert.deepEqual(s.journalThrough?.[shape === "pane" ? "pane" : "root"], { through: 1, rated: 100_000 }, JSON.stringify(s.journalThrough));
    assert.equal(s.journalThrough?.[TOOL_SESSION]?.rated, 1_000_000, "the tool's own prefix: $1 (the given-back asks at $0)");
    assert.equal(Object.hasOwn(s.journalThrough, shape === "pane" ? "root" : "pane"), false);
  });
}

test("a headless session whose key is \"pane\" keeps its own prefix, from its own conversation", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: false, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "named");
  await book([request(1, 3), answer(1, 3)]);
  const paid = await paidOn(store, claim, sessions);
  const s = await sample(store);
  const [named] = (await keysOf(store)).filter((k) => k.startsWith("pane->"));
  assert.notEqual(named, `pane->${ROOT_CONVERSATION_ID}`, "its own conversation");
  await roomIs(paid, 2, "after the sample");
  assert.deepEqual(s.journalThrough?.pane, { through: 1, rated: 3_000_000 });
});

test("a run that is not a pane: ROOT's unnamed records prove no prefix for anyone", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: false, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane");
  await book([request(1, 3), answer(1, 3)]);
  const paid = await paidOn(store, claim, sessions);
  const s = await sample(store);
  assert.deepEqual(tokenMicros(s), [3_000_000]);
  assert.equal(Object.hasOwn(s.journalThrough ?? {}, "pane"), false, "no pane prefix without a pane launch");
});

test("a pane run whose \"pane\" key names another conversation: no pane prefix, from either", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions, journal } = await shaped(harness, store, "pane");
  await book([request(1, 3), answer(1, 3)]);
  const other = await journal.open("pane");
  await other.append([request(1, 1), answer(1, 1)]);
  const s = await sample(store);
  assert.equal(Object.hasOwn(s.journalThrough ?? {}, "pane"), false, `no pane prefix: ${JSON.stringify(s.journalThrough)} ${await keysOf(store)}`);
  void sessions;
});

test("a pane run whose ROOT another key names: no pane prefix; that key keeps its own", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, root } = await shaped(harness, store, "pane");
  await harness.commit(async (tx) => void (await tx.appendEntry(root.id, { kind: SESSION_KEY, data: { key: "other", conversation: ROOT_CONVERSATION_ID } })), ctx);
  await book([request(1, 3), answer(1, 3)]);
  const s = await sample(store);
  assert.equal(Object.hasOwn(s.journalThrough ?? {}, "pane"), false, `no pane prefix: ${JSON.stringify(s.journalThrough)}`);
  assert.deepEqual(s.journalThrough?.other, { through: 1, rated: 3_000_000 }, "the generic key's own, as before");
});

/** Session keys written straight into ROOT, in order: a journal that says these, whatever wrote them. */
const keyed = (harness, root, pairs) => harness.commit(async (tx) => { for (const [key, conversation] of pairs) await tx.appendEntry(root.id, { kind: SESSION_KEY, data: { key, conversation } }); }, ctx);

test("a pane run whose ROOT is named \"pane\" first and then another key: no pane prefix; the other key keeps its own", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, root } = await shaped(harness, store, "pane");
  await keyed(harness, root, [["pane", ROOT_CONVERSATION_ID], ["other", ROOT_CONVERSATION_ID]]);
  await book([request(1, 3), answer(1, 3)]);
  const s = await sample(store);
  assert.equal(Object.hasOwn(s.journalThrough ?? {}, "pane"), false, `no pane prefix: ${JSON.stringify(s.journalThrough)}`);
  assert.deepEqual(s.journalThrough?.other, { through: 1, rated: 3_000_000 }, "the other key's own");
});

test("a pane run whose \"pane\" key names ROOT and later another conversation: no pane prefix", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, root } = await shaped(harness, store, "pane");
  await keyed(harness, root, [["pane", ROOT_CONVERSATION_ID], ["pane", 99]]);
  await book([request(1, 3), answer(1, 3)]);
  const s = await sample(store);
  assert.equal(Object.hasOwn(s.journalThrough ?? {}, "pane"), false, `no pane prefix: ${JSON.stringify(s.journalThrough)}`);
});

test("a pane run with a gap: its prefix stops before the unanswered request, and the request's hold stays", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane");
  await book([request(1, 1), answer(1, 1), request(2, 1), request(3, 1), answer(3, 1)]);
  const paid = await paidOn(store, claim, sessions);
  await roomIs(paid, 2, "before a sample: $2 spent, $1 held");
  const s = await sample(store);
  // The open turn 2 leaves the cut short of complete: the cap may fail closed, never give more room than before.
  assert.notEqual(await outcome(paid, 2.000001), "admitted", "after the sample: no more room than before it");
  assert.equal(s.complete, false, "a cut with an unanswered request is not complete");
  assert.deepEqual(s.journalThrough?.pane, { through: 1, rated: 1_000_000 }, JSON.stringify(s.journalThrough));
});

test("a pane run's stale prefix: spend booked after the sample is counted in full", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane");
  await book([request(1, 3), answer(1, 3)]);
  const paid = await paidOn(store, claim, sessions);
  const s = await sample(store);
  await book([request(2, 1), answer(2, 1)]);
  await roomIs(paid, 1, "$3 sampled and $1 since");
  assert.deepEqual(s.journalThrough?.pane, { through: 1, rated: 3_000_000 });
});

test("a pane run's prefix ahead of the cap's own view: no credit past what the cap read", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane", { lag: 2 });
  await book([request(1, 3), answer(1, 3), request(2, 1), answer(2, 1)]);
  const paid = await paidOn(store, claim, sessions);
  const s = await sample(store);
  await roomIs(paid, 1, "the cut's $4, the cap's $3 inside it");
  assert.deepEqual(s.journalThrough?.pane, { through: 2, rated: 4_000_000 });
});

test("a pane run's open request: its hold stays beside a proven prefix", async (t) => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const { store, claim } = await started(t, { pane: true, clock });
  const harness = await opened(t, store, claim);
  const { book, sessions } = await shaped(harness, store, "pane");
  await book([request(1, 3), answer(1, 3), request(2, 1)]);
  const paid = await paidOn(store, claim, sessions);
  await roomIs(paid, 1, "before a sample: $3 spent and $1 held");
  const s = await sample(store);
  assert.notEqual(await outcome(paid, 1.000001), "admitted", "after the sample: the hold is not lost");
  assert.equal(s.complete, false, "a cut with an unanswered request is not complete");
  assert.deepEqual(s.journalThrough?.pane, { through: 1, rated: 3_000_000 });
});

// The admission projection (run-usage.ts boundedJournal, AdmissionSteps.through): a lost request's kept charge may
// bridge the prefix past it, for admission only. Turn 1 is priced at $1; turn 2 is lost (no figure), held at $0.50.
// The ordinary prefix stops at 1 either way. Only a kept charge matching the lost request's ledger id bridges to 2;
// with none, the sample has no admission projection at all, so no credit past 1 for anyone.
const booked = (turn, heldUsd, ledgerId) => ({ kind: "runner.request", data: { turn, model: "example", heldUsd, ledgerId } });
for (const [shape, kept] of [["pane", true], ["pane", false], ["headless", true], ["headless", false]]) {
  test(`a ${shape} run's lost request ${kept ? "with" : "without"} its kept charge: the prefix stops at 1${kept ? "; the admission projection alone bridges to 2" : ", with no admission projection"}`, async (t) => {
    const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
    const { store, claim } = await started(t, { pane: shape === "pane", clock });
    const harness = await opened(t, store, claim);
    const { book } = await shaped(harness, store, shape);
    await book([booked(1, 1, "first"), answer(1, 1), booked(2, 0.5, "lost"), answer(2, null)]);
    await store.settings.putIfAbsent(runnerLedgerKey("run"), { charges: {
      first: { turnId: "one", micros: 1_000_000 }, ...(kept && { lost: { turnId: "one", micros: 500_000 } }),
    } });
    const key = shape === "pane" ? "pane" : "root";
    const head = await store.usageSnapshots.head("run");
    const s = await usageJournalSample(store, "run", Date.parse((await store.usageSnapshots.cut("run", head.sequence)).observedThrough));
    assert.equal(s.complete, false, "a lost request leaves the cut short of complete");
    assert.deepEqual(s.journalThrough?.[key], { through: 1, rated: 1_000_000 }, JSON.stringify(s.journalThrough));
    if (!kept) {
      assert.equal(s.admissionJournal, undefined, "no kept charge, no admission projection");
      return;
    }
    assert.deepEqual(Object.keys(s.admissionJournal?.overlap ?? {}), ["lost"], JSON.stringify(s.admissionJournal));
    assert.deepEqual(s.admissionJournal.journalThrough?.[key], { through: 2, rated: 1_500_000 }, JSON.stringify(s.admissionJournal.journalThrough));
  });
}
