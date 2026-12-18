// A provider this server absorbs (AGENTRUN_ABSORBED_PROVIDERS, read once at its start) on a run with a turn budget:
// the server's journal sample marks its lines admission-only, so the turn's guard counts them (gross) and the run's cap
// never does (billable). The public usage lines are unchanged. An absorbed step reserves the guard's room through the
// runner's ledger, never the cap's, so two processes cannot both pass the guard. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION, CapRefused } from "@parcha/agentrun-kernel/kernel/cap";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { usageJournalSample, liveUsageOverStore } from "../dist/run-usage.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { ratedTurn, turnBudget } from "../dist/turn-budget.js";

const id = "run-1";
const scope = { source: "example", kind: "session", id: "scope-42", version: "1" };
const iso = (ms) => new Date(ms).toISOString();

async function protectedRun(t, capUsd, features = {}) {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, ...(capUsd !== undefined && { max_cost_usd: capUsd }),
    host_scope: scope, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true, ...features },
  } });
  const claim = await store.claim(id, "runner", { leaseMs: 30_000 });
  return { store, clock, claim };
}

/** The run's paid calls, as its runner books them: each a request and its answer in the paid-tools session (`ledgerId`: its booking's). */
async function paidCalls(store, claim, calls) {
  const log = store.journal(claim);
  const paid = await log.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await log.mintId(), conversationId, kind, data } });
  const writes = [{ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: paid } },
    await entry(1, "agentrun.session.key", { key: "paid-tools", conversation: paid })];
  for (const [n, { by, usd, ledgerId }] of calls.entries()) {
    writes.push(await entry(paid, "runner.request", { turn: n + 1, heldUsd: usd, model: "paid:Test search", paid: true, charged_by: by, tool: "web_search", call: `c${n + 1}`, ...(ledgerId && { ledgerId }) }));
    writes.push(await entry(paid, "runner.turn", { turn: n + 1, usd, bookedUsd: usd }));
  }
  await commitWrites(log, writes, BACKGROUND_CONTEXT);
}

/** A complete cut: every side source empty and complete, then the server's journal sample over `absorbed`. */
async function sampled(store, clock, absorbed) {
  const usage = store.usageSnapshots;
  const { epoch: claimEpoch } = await store.runs.get(id);
  for (const source of ["compute_time", "browser_time", "tools", "gateway"]) {
    const { turnId, sequence } = await usage.head(id);
    const sample = { runId: id, turnId, claimEpoch, revision: sequence + 1, source, observedThrough: iso(clock.now - 1), complete: true, lines: [] };
    assert.equal(source.endsWith("_time") ? await usage.recordTimeSample(sample) : await usage.recordSource({ ...sample, unmatched: [] }), "stored");
  }
  const observation = await usageJournalSample(store, id, clock.now, absorbed);
  assert.equal(await usage.recordSource(observation), "stored");
  return usage.cut(id, observation.revision);
}

test("the server's sample leaves an absorbed provider's lines out of the cap's figures and in the guard's", async (t) => {
  const { store, clock, claim } = await protectedRun(t, 5);
  await paidCalls(store, claim, [{ by: "openai", usd: 495 }, { by: "openai", usd: 495 }, { by: "parallel", usd: 3 }]);
  const cut = await sampled(store, clock, new Set(["openai"]));
  const budget = await store.runs.turnBudget(claim);
  assert.equal(budget.spentUsd, 993, "the guard's figure is gross");
  assert.deepEqual(budget.absorbed, ["openai"], "the server's own set, from its cut");
  assert.equal(budget.billable?.spentUsd, 3, "the cap's figure is billable only");
  const read = turnBudget(cut, 5, undefined).turn_budget;
  assert.equal(read.cap_remaining_micros, 2_000_000, "the cap has $2 left, not $0");
  assert.equal(read.guard_remaining_micros, 1_000_000_000 - 993_000_000);
  // The public lines say what they said before: billable, not absorbed, and no admission mark.
  const live = await liveUsageOverStore(store, id, clock.now);
  for (const line of live.lines) {
    assert.equal(line.billable, true);
    assert.equal(line.absorbed, undefined);
    assert.deepEqual(Object.keys(line).filter((key) => /admission/i.test(key)), []);
  }
});

test("with no absorbed set the cap's figure is the guard's, as today", async (t) => {
  const { store, clock, claim } = await protectedRun(t, 5);
  await paidCalls(store, claim, [{ by: "openai", usd: 2 }, { by: "parallel", usd: 1 }]);
  await sampled(store, clock, new Set());
  const budget = await store.runs.turnBudget(claim);
  assert.equal(budget.spentUsd, 3);
  assert.equal(budget.billable?.spentUsd ?? budget.spentUsd, 3);
  assert.deepEqual(budget.absorbed ?? [], []);
});

/** The runner's ledger of a claim, over a settings row two processes share, reading `turn` as the server's budget. */
function ledgers(cap, turn, initial) {
  let row = initial;
  const writes = [];
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => { row ??= value; writes.push(row); return row; },
    replaceIf: async (_, old, value) => { if (row !== old) return false; row = value; writes.push(row); return true; },
  };
  const open = (epoch = 1) => runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, cap, undefined, () => 1, async () => turn());
  return { open, read: () => row, writes };
}
const zero = { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
const reading = (gross = {}, billable = {}) => ({ guardUsd: 1000, turnId: "one", baselineSequence: 0, ...zero, ...gross, billable: { ...zero, ...billable }, absorbed: ["openai"] });

test("under a cap, an absorbed step reserves the guard's room and never the cap's", async () => {
  let turn = reading();
  const { open } = ledgers(5, () => turn);
  const ledger = open();
  const absorbed = await ledger.reserveTurn({ meter: "tools", provider: "openai", holdUsd: 400, absorbed: true });
  assert.ok("id" in absorbed, `a $400 absorbed step is reserved under a $5 cap: ${JSON.stringify(absorbed)}`);
  const billable = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 3 });
  assert.ok("id" in billable, `$3 billable fits the $5 cap beside $400 absorbed: ${JSON.stringify(billable)}`);
  const past = await ledger.reserveTurn({ meter: "tools", provider: "openai", holdUsd: 598, absorbed: true });
  assert.ok("refuse" in past, `$598 more absorbed passes the guard beside $403 held: ${JSON.stringify(past)}`);
  const capped = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 2.5 });
  assert.ok("refuse" in capped, `$2.50 more billable passes the $5 cap beside $3: ${JSON.stringify(capped)}`);
  assert.match(capped.refuse, /\$5 cap/);
});

test("two processes' absorbed steps at the guard's edge: one is reserved, the other refused", async () => {
  const turn = reading();
  const { open, read } = ledgers(undefined, () => turn);
  const one = open(), two = open();
  const process = (ledger) => {
    const sessions = memorySessionStore();
    const run = runCap({ sessions, capUsd: () => undefined, modelOf: () => undefined, absorbs: (provider) => provider === "openai",
      turnBudget: async () => ({ ...turn, reserve: async (ask) => {
        const answer = await ledger.reserveTurn(ask);
        if ("refuse" in answer) return answer;
        return { id: answer.id, settle: (usd, by) => ledger.settleTurn(answer.id, usd, by) };
      } }) });
    return { tools: async () => run.tools(await sessions.open(TOOL_SESSION)) };
  };
  const first = await (await process(one).tools()).admit({ id: "a", name: "absorbed a", holdUsd: 600, basis: "quoted", call: "c1", chargedBy: "openai" });
  assert.equal(first.heldUsd, 600);
  const second = await (await process(two).tools()).admit({ id: "b", name: "absorbed b", holdUsd: 600, basis: "quoted", call: "c1", chargedBy: "openai" }).then(() => undefined, (error) => error);
  assert.ok(second, `both $600 absorbed steps passed the $1,000 guard: ${JSON.stringify(read())}`);
  assert.ok(second instanceof CapRefused || /turn reservation changed/.test(second.message), String(second));
});

for (const absorbed of [[], ["parallel"], ["openai"]]) test(`the admission proof carries the cap's billable prefix through the overlap write, absorbed ${JSON.stringify(absorbed)}`, async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, clock, claim } = await protectedRun(t, 5);
  const { turnId } = await store.usageSnapshots.head(id);
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const entry = async (kind, data, conversationId = conversation) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  // A priced answer of openai's, then a lost request its kept reservation bounds: only the overlap write proves the prefix.
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry("agentrun.session.key", { key: "root", conversation }, 1),
    await entry("runner.request", { turn: 1, model: "openai/gpt-5.4-mini", charged_by: "openai", ledgerId: "stream", heldUsd: 0.01 }),
    await entry("runner.turn", { turn: 1, usd: null, bookedUsd: 0.002, rule: "stopped", streamed: true }),
    await entry("runner.request", { turn: 2, model: "openai/gpt-5.4-mini", charged_by: "openai", ledgerId: "lost", heldUsd: 25 / 1e6 }),
    await entry("runner.turn", { turn: 2, usd: null }),
  ], BACKGROUND_CONTEXT);
  await store.settings.putIfAbsent(runnerLedgerKey(id), { charges: { stream: { turnId, micros: 2000 }, lost: { turnId, micros: 25 } } });
  const sample = await usageJournalSample(store, id, clock.now, new Set(absorbed));
  const proof = sample.admissionJournal?.journalThrough?.root;
  assert.ok(proof, `the admission proof names the session's prefix: ${JSON.stringify(sample.admissionJournal)}`);
  // A server that absorbs nothing writes the proof as before: the cap credits `rated`.
  if (!absorbed.length) return assert.equal(proof.billableRated, undefined, `no absorbed set, no cap part: ${JSON.stringify(proof)}`);
  // One that absorbs any provider always writes the cap's part, through the overlap write too, even where it is `rated`.
  assert.equal(typeof proof.billableRated, "number", `the overlap write keeps the cap's part: ${JSON.stringify(proof)}`);
  assert.ok(proof.billableRated <= proof.rated);
  assert.equal(proof.billableRated, absorbed.includes("openai") ? proof.rated - 2000 : proof.rated, "openai's priced answer is the guard's alone");
});

/** Each row image the ledger wrote keeps its absorbed part within `settled` (run and turn), and moves it only with it. */
function splitKept(writes) {
  let before;
  for (const image of writes) {
    for (const part of [image, image.turn ?? {}]) {
      assert.ok((part.absorbed ?? 0) <= (part.settled ?? 0), `absorbed past settled: ${JSON.stringify(image)}`);
    }
    if (before) {
      const absorbed = (image.absorbed ?? 0) - (before.absorbed ?? 0), settled = image.settled - before.settled;
      assert.ok(absorbed === 0 || (Math.sign(absorbed) === Math.sign(settled) && Math.abs(absorbed) <= Math.abs(settled)),
        `the absorbed part moved apart from settled: ${JSON.stringify(before)} -> ${JSON.stringify(image)}`);
    }
    before = image;
  }
}

test("the ledger's absorbed part is written with settled, never apart, and survives a fold with the cap's credit split", async () => {
  let turn = reading();
  const { open, read, writes } = ledgers(5, () => turn);
  const ledger = open();
  const absorbed = await ledger.reserveTurn({ meter: "tools", provider: "openai", holdUsd: 400, absorbed: true });
  await ledger.settleTurn(absorbed.id, 300, "openai");
  const billable = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 3 });
  await ledger.settleTurn(billable.id, 3, "parallel");
  await ledger.flush(5000);
  assert.equal(read().settled, 303_000_000);
  assert.equal(read().absorbed, 300_000_000, "the absorbed part of what settled");
  assert.equal(read().turn.absorbed, 300_000_000);
  // The server's sample bills both bookings (the absorbed one on a line it marked) and proves the ledger's prefix.
  turn = { ...reading({ spentUsd: 303 }, { spentUsd: 3 }), ledgerProof: { count: 2, hash: "both" }, ledgerCharges: {
    [absorbed.id]: { turnId: "one", micros: 300_000_000, provider: "openai", hostAbsorbed: true }, [billable.id]: { turnId: "one", micros: 3_000_000, provider: "parallel" } } };
  const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 2.5 });
  assert.ok("refuse" in over, `$2.50 passes the $5 cap beside the billable $3: ${JSON.stringify(over)}`);
  assert.equal(over.figures.spentUsd, 3, "the cap counts the billable $3 once, never the absorbed $300");
  const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 1.9 });
  assert.ok("id" in fits, JSON.stringify(fits));
  await ledger.flush(5000);
  const folded = read();
  assert.equal(folded.folded?.run, 303_000_000, `the fold credits both bookings: ${JSON.stringify(folded.folded)}`);
  assert.deepEqual(folded.folded?.billableBy, { parallel: [3_000_000, 3_000_000] }, "and keeps the ledger's billable bookings apart, by provider");
  assert.equal(folded.settled, 303_000_000, "the fold leaves settled whole");
  assert.equal(folded.absorbed, 300_000_000, "and its absorbed part");
  splitKept(writes);
});

test("a ledger row written before the absorbed part (none on it) counts every settled charge on the cap", async () => {
  const turn = reading();
  const { open } = ledgers(5, () => turn, { epoch: 1, settled: 3_000_000, turn: { id: "one", settled: 3_000_000 }, open: {} });
  const over = await open().reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 2.5 });
  assert.ok("refuse" in over, `$2.50 passes the $5 cap beside $3 an older runner settled: ${JSON.stringify(over)}`);
  assert.equal(over.figures.spentUsd, 3);
});

test("the server reads its absorbed providers once at its start: a later change of its environment marks nothing", async (t) => {
  const { startUsageCoverage } = await import("../dist/usage-coverage.js");
  const { withEnv } = await import("./support.mjs");
  const { store, claim } = await protectedRun(t, 5, { live_usage_v1: true });
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "openai" });
  const controller = new AbortController();
  const monitor = startUsageCoverage(store, { gateway() {}, tools() {}, async usageChanged() {} }, controller.signal, () => {});
  t.after(async () => { controller.abort(); await monitor.stop(); });
  process.env.AGENTRUN_ABSORBED_PROVIDERS = "parallel";
  await paidCalls(store, claim, [{ by: "openai", usd: 2 }, { by: "parallel", usd: 1 }]);
  monitor.changed(id);
  // The monitor's start samples at once, maybe before the paid calls are written; it samples again on the wake and every
  // 5 s (usage-coverage.ts). Wait past that for a cut that holds both paid lines, not only one that carries the set.
  const paid = (one) => one?.lines.filter((line) => line.charged_by === "openai" || line.charged_by === "parallel").length === 2;
  let cut;
  for (const until = Date.now() + 12_000; !paid(cut) && Date.now() < until;) {
    const { sequence } = await store.usageSnapshots.head(id);
    if (sequence) cut = await store.usageSnapshots.cut(id, sequence);
    if (!paid(cut)) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(paid(cut), `no cut holds the paid lines: ${JSON.stringify(cut?.lines)}`);
  assert.deepEqual(cut?.absorbedProviders, ["openai"], "the set its start read");
  assert.deepEqual(cut.lines.filter((line) => line.hostAbsorbed).map((line) => line.charged_by), ["openai"]);
});

// The server's set changed between samples (a restart with another AGENTRUN_ABSORBED_PROVIDERS): the earlier sample
// absorbed openai, the next absorbs nothing. Each view keeps the set of the sample whose lines it reads, so the next cut
// marks nothing and proves its prefix gross; the cap then counts every line, the earlier absorbed one included, once.
test("a server whose absorbed set empties between samples: the cap counts every line once, and its credit never passes the billable lines", async (t) => {
  const { store, clock, claim } = await protectedRun(t, 405);
  await paidCalls(store, claim, [{ by: "openai", usd: 400 }, { by: "parallel", usd: 3 }]);
  await sampled(store, clock, new Set(["openai"]));
  const before = await store.runs.turnBudget(claim);
  assert.equal(before.billable?.spentUsd, 3, "under the earlier set, openai's $400 is the guard's alone");
  assert.equal(before.journalThrough?.["paid-tools"]?.billableRated, 3_000_000);
  await sampled(store, clock, new Set());
  const after = await store.runs.turnBudget(claim);
  assert.deepEqual(after.absorbed, [], "the cut carries the later sample's set");
  assert.equal(after.spentUsd, 403);
  assert.equal(after.billable?.spentUsd, 403, "every line is the cap's now");
  assert.deepEqual({ ...after.journalThrough?.["paid-tools"] }, { through: 2, rated: 403_000_000 }, "a gross proof, no cap part");

  // The runner's ledger booked openai's $400 as absorbed under the earlier set; the server now bills both bookings.
  let turn = reading();
  const { open, read } = ledgers(405, () => turn);
  const ledger = open();
  const absorbed = await ledger.reserveTurn({ meter: "tools", provider: "openai", holdUsd: 400, absorbed: true });
  await ledger.settleTurn(absorbed.id, 400, "openai");
  const billed = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 3 });
  await ledger.settleTurn(billed.id, 3, "parallel");
  assert.equal(read().absorbed, 400_000_000);
  turn = { ...reading({ spentUsd: 403 }, { spentUsd: 403 }), absorbed: [],
    ledgerCharges: { [absorbed.id]: { turnId: "one", micros: 400_000_000 }, [billed.id]: { turnId: "one", micros: 3_000_000 } } };
  const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 2.5 });
  assert.ok("refuse" in over, `$2.50 beside $403 passes the $405 cap: ${JSON.stringify(over)}`);
  const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 1.5 });
  assert.ok("id" in fits, `$1.50 beside $403, counted once, fits the $405 cap: ${JSON.stringify(fits)}`);
});

// The proof the runner folds is the bookings' alone: which of them the server absorbs is its set's reading, never a fact
// of a booking. A change of the set keeps the proof; a changed or new booking does not.
test("the bookings' proof: a change of the server's set keeps it, a changed or new booking changes it", async () => {
  const { journalBookings } = await import("../dist/runner/runner-ledger.js");
  const reading = (row) => ({ settings: { get: async () => row } });
  const bookings = (absorbed, searchMicros = 3_000_000) => [
    { entry: 1, id: "answer", turnId: "one", provider: "openai", providerMicros: 400_000_000, ...(absorbed && { hostAbsorbed: true }) },
    { entry: 2, id: "search", turnId: "one", provider: "parallel", providerMicros: searchMicros }];
  const { ledgerProof: first } = await journalBookings(reading(undefined), "r", bookings(true));
  const row = { epoch: 1, settled: 403_000_000, open: {}, folded: { count: first.count, hash: first.hash, run: 403_000_000, turn: 403_000_000, turnId: "one" } };
  const emptied = await journalBookings(reading(row), "r", bookings(false));
  assert.equal(emptied.ledgerProof.hash, first.hash, "the set's change keeps the bookings' proof");
  assert.equal(emptied.ledgerCharges, undefined, "every booking is in the fold: none to credit again");
  const repriced = await journalBookings(reading(row), "r", bookings(true, 2_000_000));
  assert.notEqual(repriced.ledgerProof.hash, first.hash, "a changed booking changes the proof");
  assert.equal(repriced.ledgerProof.after, undefined, "and is no extension of the fold");
  const added = await journalBookings(reading(row), "r", [...bookings(false), { entry: 3, id: "more", turnId: "one", provider: "parallel", providerMicros: 1_000_000 }]);
  assert.notEqual(added.ledgerProof.hash, first.hash, "a new priced booking changes the proof");
  assert.equal(added.ledgerProof.after, first.hash, "and extends the fold, across the set's change");
  assert.deepEqual(added.ledgerCharges.map((charge) => charge.id), ["more"]);
});

// The runner folded the server's proof under a set that absorbs openai; the server's set then empties. The proof stays,
// and the cap's credit for the folded bookings is what each read's set leaves billable: never the earlier set's credit.
// Booked absorbed by the runner, openai's $400 answer is the cap's only once the server bills it; booked billable (the
// runner does not absorb it), the cap counts it once under either set: never twice ($803) and never not at all. Beside
// them, `other` dollars of billable spend the server alone books: the credit for the bookings is never more than what
// the set leaves billable of theirs, however much else is billable.
for (const runnerAbsorbs of [true, false]) for (const other of [0, 100]) test(`a fold the server's set changes under keeps its proof, and the cap counts each booking once under each set (runner ${runnerAbsorbs ? "absorbs" : "bills"} openai, $${other} other)`, async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const cap = 405 + other;
  const { store, clock, claim } = await protectedRun(t, cap);
  const { turnId } = await store.usageSnapshots.head(id);
  await paidCalls(store, claim, [{ by: "openai", usd: 400, ledgerId: "answer" }, { by: "parallel", usd: 3, ledgerId: "search" }, ...(other ? [{ by: "parallel", usd: other }] : [])]);
  const part = (micros) => ({ settled: micros, ...(runnerAbsorbs && { absorbed: 400_000_000 }) });
  await store.settings.putIfAbsent(runnerLedgerKey(id), { epoch: claim.epoch, ...part(403_000_000), turn: { id: turnId, ...part(403_000_000) }, open: {},
    charges: { answer: { turnId, micros: 400_000_000, ...(runnerAbsorbs && { absorbed: true }) }, search: { turnId, micros: 3_000_000 } } }, undefined, claim);
  const ledger = runnerLedger(store, claim, cap, undefined, () => 1, () => store.runs.turnBudget(claim));
  // The cap counts `usd`: half a dollar more than its room is refused, half a dollar less is admitted (and given back).
  const counted = async (usd, phase) => {
    const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: cap - usd + 0.5 });
    assert.ok("refuse" in over, `${phase}: the cap counts less than $${usd}: ${JSON.stringify(over)}`);
    const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: cap - usd - 0.5 });
    assert.ok("id" in fits, `${phase}: the cap counts more than $${usd}: ${JSON.stringify(fits)}`);
    await ledger.settleTurn(fits.id, 0, "parallel");
  };
  await sampled(store, clock, new Set(["openai"]));
  const first = await store.runs.turnBudget(claim);
  await counted((runnerAbsorbs ? 3 : 403) + other, "under the set that absorbs openai");
  assert.equal((await store.settings.get(runnerLedgerKey(id))).folded?.hash, first.ledgerProof.hash, "the runner folded the proof");
  await sampled(store, clock, new Set());
  const second = await store.runs.turnBudget(claim);
  assert.deepEqual(second.absorbed, []);
  assert.equal(second.billable.spentUsd, 403 + other);
  await counted(403 + other, "once the set empties");
  assert.equal(second.ledgerProof.hash, first.ledgerProof.hash, "the set's change keeps the bookings' proof");
});

// The cap's credit for this ledger's settled bookings is what the server's set leaves billable of them, never more: $50
// of other billable spend in the journal, beside openai's $400 answer the server absorbs and this runner booked billable,
// lifts no part of that answer's credit. Counted: $50 + $3 (the search, once) + $400 (the runner's own) = $453.
test("under a $500 cap, $50 of other billable spend beside a $400 answer the server absorbs: $48 more is refused and $46 fits", async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, clock, claim } = await protectedRun(t, 500);
  const { turnId } = await store.usageSnapshots.head(id);
  await paidCalls(store, claim, [{ by: "openai", usd: 400, ledgerId: "answer" }, { by: "parallel", usd: 3, ledgerId: "search" }, { by: "parallel", usd: 50 }]);
  await store.settings.putIfAbsent(runnerLedgerKey(id), { epoch: claim.epoch, settled: 403_000_000, turn: { id: turnId, settled: 403_000_000 }, open: {},
    charges: { answer: { turnId, micros: 400_000_000 }, search: { turnId, micros: 3_000_000 } } }, undefined, claim);
  await sampled(store, clock, new Set(["openai"]));
  assert.equal((await store.runs.turnBudget(claim)).billable?.spentUsd, 53);
  const ledger = runnerLedger(store, claim, 500, undefined, () => 1, () => store.runs.turnBudget(claim));
  const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 48 });
  assert.ok("refuse" in over, `$48 beside $453 passes the $500 cap: ${JSON.stringify(over)}`);
  const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 46 });
  assert.ok("id" in fits, `$46 beside $453 is refused under the $500 cap: ${JSON.stringify(fits)}`);
});

// A routed model request's deployment is its gateway's pick: until it answers, who charges for it is unknown. Asked of a
// provider the host absorbs, it holds on the cap as billable, and settles absorbed only once the deployment that served
// it is known to be that provider. An unknown charger never reads as absorbed.
const routedAsk = { meter: "tokens", provider: "openai", holdUsd: 4, routed: true, absorbedAs: ["openai"] };

test("two routed requests of an absorbed provider under a $5 cap: the second is refused before either answers", async () => {
  const turn = reading();
  const { open, read } = ledgers(5, () => turn);
  const ledger = open();
  const first = await ledger.reserveTurn(routedAsk);
  assert.ok("id" in first, `a routed $4 request fits the $5 cap: ${JSON.stringify(first)}`);
  const second = await ledger.reserveTurn(routedAsk);
  assert.ok("refuse" in second, `two routed $4 requests passed the $5 cap: ${JSON.stringify(read())}`);
  assert.match(second.refuse, /\$5 cap/);
});

for (const [servedBy, absorbed] of [["openai", true], ["azure", false], [undefined, false]]) test(`a routed request of an absorbed provider served by ${servedBy ?? "an unnamed deployment"}: its charge is ${absorbed ? "the guard's alone" : "the cap's"}`, async () => {
  const turn = reading();
  const { open, read } = ledgers(5, () => turn);
  const ledger = open();
  const first = await ledger.reserveTurn(routedAsk);
  await ledger.settleTurn(first.id, 4, servedBy);
  assert.equal(read().absorbed ?? 0, absorbed ? 4_000_000 : 0);
  const next = await ledger.reserveTurn(routedAsk);
  assert.equal("id" in next, absorbed, `a second routed $4 request beside $4 settled: ${JSON.stringify(next)}`);
});

// A claim lost after a routed request answered, before its settle was written: the next claim inherits its hold as a
// charge, still billable, and the answer recovered there settles it. Absorbed only if the deployment that served it is the
// provider it was asked of: its whole charge then leaves the cap, on the run and on its turn.
for (const [servedBy, absorbed] of [["openai", true], ["azure", false], [undefined, false]]) test(`a routed request of an absorbed provider recovered by the next claim, served by ${servedBy ?? "an unnamed deployment"}: its charge is ${absorbed ? "the guard's alone" : "the cap's"}`, async () => {
  const turn = reading();
  const { open, read } = ledgers(5, () => turn);
  const first = await open(1).reserveTurn(routedAsk);
  assert.ok("id" in first, `a routed $4 request fits the $5 cap: ${JSON.stringify(first)}`);
  const next = open(2);
  await next.settleTurn(first.id, 3, servedBy, true);
  const row = read();
  assert.deepEqual(row.open, {}, "the next claim inherited the hold");
  assert.equal(row.settled, 3_000_000, "its hold, re-rated at what it answered");
  assert.equal(row.absorbed ?? 0, absorbed ? 3_000_000 : 0, "the run's absorbed part");
  assert.equal(row.turn.absorbed ?? 0, absorbed ? 3_000_000 : 0, "the turn's absorbed part");
  assert.deepEqual(row.charges[first.id], { turnId: "one", micros: 3_000_000, ...(absorbed && { absorbed: true }) });
  const step = await next.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 2.5 });
  assert.equal("id" in step, absorbed, `a $2.50 billable step beside the recovered $3: ${JSON.stringify(step)}`);
});

// Its `absorbedAs` names every provider absorbed on its turn (the kernel's: the server's set, as the runner absorbs it),
// whatever its model's provider: the answer is absorbed when the deployment that served it is any of them, and billable
// when it is none of them, or when the server named no set (none asked).
const served = [
  ["an openai model served by azure, both absorbed", { provider: "openai", absorbedAs: ["openai", "azure"] }, "azure", true],
  ["an openai model served by azure, only openai absorbed", { provider: "openai", absorbedAs: ["openai"] }, "azure", false],
  ["a model of a provider not absorbed, served by absorbed azure", { provider: "mistral", absorbedAs: ["azure"] }, "azure", true],
  ["a model asked with no absorbed set (the server named none), served by azure", { provider: "openai" }, "azure", false],
  ["an openai model served by an unrelated provider", { provider: "openai", absorbedAs: ["openai", "azure"] }, "google", false],
];
for (const [name, ask, servedBy, absorbed] of served) for (const recovered of [false, true]) test(`${name}${recovered ? ", recovered by the next claim" : ""}: its charge is ${absorbed ? "the guard's alone" : "the cap's"}`, async () => {
  const turn = reading();
  const { open, read } = ledgers(5, () => turn);
  const admitting = open(1);
  const first = await admitting.reserveTurn({ meter: "tokens", holdUsd: 4, routed: true, ...ask });
  assert.ok("id" in first, `a routed $4 request fits the $5 cap: ${JSON.stringify(first)}`);
  // Settled by the claim that admitted it, or by the next one after the first was lost before its settle was written.
  if (recovered) await open(2).settleTurn(first.id, 3, servedBy, true);
  else await admitting.settleTurn(first.id, 3, servedBy);
  const row = read();
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 3_000_000);
  assert.equal(row.absorbed ?? 0, absorbed ? 3_000_000 : 0, "the run's absorbed part");
  assert.equal(row.turn.absorbed ?? 0, absorbed ? 3_000_000 : 0, "the turn's absorbed part");
});

test("an answer recovered twice: the second recovery changes neither the charge nor its absorbed part", async () => {
  const turn = reading();
  const { open, read } = ledgers(5, () => turn);
  const first = await open(1).reserveTurn(routedAsk);
  const next = open(2);
  await next.settleTurn(first.id, 3, "openai", true);
  const once = read();
  assert.equal(once.absorbed, 3_000_000);
  await next.settleTurn(first.id, 2, "openai", true);
  const twice = read();
  assert.equal(twice.settled, once.settled, "the run's settled");
  assert.equal(twice.absorbed, once.absorbed, "the run's absorbed part");
  assert.equal(twice.turn.absorbed, once.turn.absorbed, "the turn's absorbed part");
  assert.deepEqual(twice.charges[first.id], once.charges[first.id]);
});

test("a pending model request's hold is the cap's whatever provider it names; a pending paid call's of an absorbed provider is the guard's alone", () => {
  const exposure = (callId, meter, micros) => ({ turnId: "one", callId, meter, provider: "openai", charged_by: "openai", reservedProviderMicros: micros });
  const usage = ratedTurn({ runId: id, turnId: "one", lines: [], unmatched: [exposure("c1", "tokens", 4_000_000), exposure("c2", "tools", 2_000_000)], absorbedProviders: ["openai"] });
  assert.equal(usage.turnMicros, 6_000_000, "the guard holds both");
  assert.equal(usage.billable.runMicros, 4_000_000, "the cap holds the model request's, never the paid call's");
});

/** The run's model requests, as its runner books them in its root session: `servedHost` is the deployment its answer named. */
async function modelCalls(store, claim, calls) {
  const log = store.journal(claim);
  const root = await log.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await log.mintId(), conversationId, kind, data } });
  const writes = [{ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: root } },
    await entry(1, "agentrun.session.key", { key: "root", conversation: root })];
  for (const [n, { model, by = "openai", usd, servedHost, ledgerId }] of calls.entries()) {
    writes.push(await entry(root, "runner.request", { turn: n + 1, heldUsd: usd, model, charged_by: by, ledgerId }));
    writes.push(await entry(root, "runner.turn", { turn: n + 1, usd, bookedUsd: usd, ...(servedHost && { servedHost }) }));
  }
  await commitWrites(log, writes, BACKGROUND_CONTEXT);
}

test("a model answer that named no deployment is nobody's known charge: under a set that absorbs its provider, the cap counts it once", async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, clock, claim } = await protectedRun(t, 10);
  const { turnId } = await store.usageSnapshots.head(id);
  const model = "agent-model/openai/gpt-5.4-mini";
  await modelCalls(store, claim, [{ model, usd: 4, ledgerId: "unnamed" }, { model, usd: 2, servedHost: "api.openai.com", ledgerId: "named" }]);
  // The runner settled the unnamed one billable (no servedBy) and the named one absorbed.
  const part = { settled: 6_000_000, absorbed: 2_000_000 };
  await store.settings.putIfAbsent(runnerLedgerKey(id), { epoch: claim.epoch, ...part, turn: { id: turnId, ...part }, open: {},
    charges: { unnamed: { turnId, micros: 4_000_000 }, named: { turnId, micros: 2_000_000, absorbed: true } } }, undefined, claim);
  await sampled(store, clock, new Set(["openai"]));
  const budget = await store.runs.turnBudget(claim);
  assert.equal(budget.spentUsd, 6, "the guard's figure is gross");
  assert.equal(budget.billable?.spentUsd, 4, "the unnamed deployment's answer is the cap's; openai's named one the guard's alone");
  assert.equal(budget.ledgerCharges?.unnamed?.fallback, true, `its booking says it named no deployment: ${JSON.stringify(budget.ledgerCharges)}`);
  const ledger = runnerLedger(store, claim, 10, undefined, () => 1, () => store.runs.turnBudget(claim));
  const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 6.5 });
  assert.ok("refuse" in over, `the cap counts less than $4: ${JSON.stringify(over)}`);
  const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 5.5 });
  assert.ok("id" in fits, `the cap counts the unnamed answer twice: ${JSON.stringify(fits)}`);
});

// While a protected capped run compiles, a model step's cap is the learning ceiling (the cap and its learning's runaway
// bound, never past the guard), judged on the cap's figures: billable, the absorbed spend left out. The guard still
// bounds every charge (gross). With no absorbed spend the two figures are one, and the admissions are main's.
const compileModel = { id: "example", api: "openai", chargedBy: "openai", outputCeiling: 4000, price: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0 } };
const compileAsk = { key: "chat", label: "chat", model: "example", turn: 1, maxTurns: null, inputTokensMax: 0, outputTokensAsked: 1000, outputTokensLeast: 1000, spentUsd: 0, inFlight: [] };
/** A $0.05 compile model step under a $0.10 cap (learning ceiling $2.10), beside `billableUsd` and `absorbedUsd` in the turn. */
async function compileStep(billableUsd, absorbedUsd, guardUsd = 1000) {
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const { learningCeilingOf } = await import("../dist/learning-work.js");
  const quiet = { earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0 };
  const budget = { turnId: "one", baselineSequence: 0, guardUsd, ...quiet, spentUsd: billableUsd + absorbedUsd,
    billable: { ...quiet, spentUsd: billableUsd }, absorbed: absorbedUsd ? ["typesafe"] : [] };
  let row;
  const store = { runs: { turnBudget: async () => budget }, commands: async () => [], settings: {
    get: async () => row, putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => old === row && Boolean(row = value) } };
  const launch = { maxCostUsd: 0.1, turnRates: { "*": 1 }, features: { turn_budget_v1: true } };
  const claim = { runId: "r", runner: "runner", epoch: 1, until: 60_000 };
  const cap = runCap({ ...turnAdmission(launch, store, claim), capUsd: () => 0.1, modelOf: () => compileModel, sessions: memorySessionStore(),
    absorbs: (provider) => provider === "typesafe", learningCeilingUsd: learningCeilingOf, compiling: () => true });
  const answer = await cap.before(compileAsk);
  return answer?.reservation ? "admitted" : answer?.refuse ?? JSON.stringify(answer);
}

for (const absorbedUsd of [5, 0]) test(`a compiling run's model step under a $0.10 cap meets the $2.10 learning ceiling on the cap's figures, ${absorbedUsd ? "beside $5 absorbed" : "with no absorbed spend (main's admissions)"}`, async () => {
  assert.equal(await compileStep(2.04, absorbedUsd), "admitted", "$0.05 beside $2.04 billable fits the $2.10 ceiling");
  assert.match(await compileStep(2.06, absorbedUsd), /cap/i, "$0.05 beside $2.06 billable passes the $2.10 ceiling");
});

test("a compiling run's model step beside absorbed spend: the guard still bounds every charge", async () => {
  assert.equal(await compileStep(0, 9.94, 10), "admitted", "$0.05 beside $9.94 absorbed fits the $10 guard");
  assert.notEqual(await compileStep(0, 9.96, 10), "admitted", "$0.05 beside $9.96 absorbed passes the $10 guard");
});

// The one rule for who charges a model request with no deployment named, the server's lines and a runner's absorbed
// check alike (run-usage.ts chargedByOf): known on a direct route, never behind the run's gateway, whatever the id names.
test("who charges a model request with no deployment named: known on a direct route, never behind the gateway", async () => {
  const { chargerKnownOf } = await import("../dist/run-usage.js");
  const gateway = chargerKnownOf({ model: { provider: "agent-model", modelId: "gpt-5.4-mini" } });
  for (const model of ["gpt-5.4-mini", "openai/gpt-5.4-mini", "agent-model/openai/gpt-5.4-mini"]) assert.equal(gateway(model), false, `behind the gateway: ${model}`);
  const pinned = chargerKnownOf({ model: { provider: "openai", modelId: "gpt-5.4-mini" } });
  assert.equal(pinned("gpt-5.4-mini"), true, "the run's own model on its direct route");
  assert.equal(pinned("anthropic/claude-x"), true, "an id that names its provider, off the gateway");
  assert.equal(chargerKnownOf(undefined)("agent-model/openai/gpt-5.4-mini"), false, "the gateway's id with no launch model");
});

test("one run on direct routes: an absorbed provider's answer with no deployment named is the guard's alone, another provider's beside it the cap's", async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, clock, claim } = await protectedRun(t, 5);
  const { turnId } = await store.usageSnapshots.head(id);
  await modelCalls(store, claim, [{ model: "openai/gpt-5.4-mini", usd: 4, ledgerId: "absorbed" }, { model: "anthropic/claude-x", by: "anthropic", usd: 1, ledgerId: "billed" }]);
  // The runner reserved openai's answer as absorbed (its charger known) and anthropic's on the cap.
  const part = { settled: 5_000_000, absorbed: 4_000_000 };
  await store.settings.putIfAbsent(runnerLedgerKey(id), { epoch: claim.epoch, ...part, turn: { id: turnId, ...part }, open: {},
    charges: { absorbed: { turnId, micros: 4_000_000, absorbed: true }, billed: { turnId, micros: 1_000_000 } } }, undefined, claim);
  await sampled(store, clock, new Set(["openai"]));
  const budget = await store.runs.turnBudget(claim);
  assert.equal(budget.spentUsd, 5, "the guard's figure is gross");
  assert.equal(budget.billable?.spentUsd, 1, "openai's answer is absorbed, anthropic's billable at its price");
  const ledger = runnerLedger(store, claim, 5, undefined, () => 1, () => store.runs.turnBudget(claim));
  const over = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 4.5 });
  assert.ok("refuse" in over, `the cap counts less than $1: ${JSON.stringify(over)}`);
  const fits = await ledger.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 3.5 });
  assert.ok("id" in fits, `the cap counts openai's absorbed answer: ${JSON.stringify(fits)}`);
});

// Main's hold for a routed model request is at the highest rate a deployment may serve it at (routedTokenRate); one whose
// charger is unknown and asked for an absorbed provider (`absorbedAs`) is held the same, on the cap as well as the guard.
for (const absorbedAs of [undefined, ["openai"]]) test(`a routed model request ${absorbedAs ? "of an absorbed provider, its charger unknown," : ""} is held at the highest serving rate`, async () => {
  let row;
  const settings = { get: async () => row, putIfAbsent: async (_, value) => (row ??= value), replaceIf: async (_, old, value) => old === row && Boolean(row = value) };
  const rate = (provider) => (provider === "azure" ? 3 : 1);
  const ledger = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch: 1 }, 10, undefined, rate, async () => reading());
  const held = await ledger.reserveTurn({ meter: "tokens", provider: "openai", holdUsd: 1, routed: true, ...(absorbedAs && { absorbedAs }) });
  assert.ok("id" in held, JSON.stringify(held));
  assert.equal(row.open[held.id].usd, 3_000_000, "$1 at azure's rate of 3, the highest serving rate");
  assert.deepEqual(row.open[held.id].absorbedAs, absorbedAs);
  assert.equal(row.open[held.id].absorbed, undefined);
});
