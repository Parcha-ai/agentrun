// A run that learns with no cap of its own, held to its turn's guard: its start is not refused for the missing cap, no
// cap is stored for it, and its learning work (the audit's shadow, the keyed check's replays) shares what the guard
// leaves its turn, never more. An explicit cap keeps learning's ceiling past it, as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { agent, answered, serve, withEnv } from "./support.mjs";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { launchBody } from "../dist/run-launch.js";
import { learningCeilingOf } from "../dist/learning-work.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { REFLECT_PREFIX } from "../dist/runner/end-of-run.js";
import { guardBound, guardRoomOf, learningRoomOf } from "../dist/runner/learning-end.js";
import { keyedCapOf } from "../dist/runner/promotion.js";
// The kernel cap's admission ceiling is not on the package's index (kernel/cap/index.ts): read beside it.
const { admissionLimit } = await import(new URL("./port.js", import.meta.resolve("@parcha/agentrun-kernel/kernel/cap")).href);

const SCOPE = { source: "sample", kind: "session", id: "one", version: "1" };
const LEARNING = { settings: {} };

function prepare(body, { features = { turn_budget_v1: true }, ...options } = {}) {
  const revision = { id: "r", agentId: "a", kind: "agentic", body: { instructions: "Read.", harness: "pi", tools: [], skills: {} } };
  const entry = { agent: { id: "a", name: "Reader", currentRevision: "r" }, revision, version: 1 };
  const deps = {
    runFeatures: features,
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }),
    inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => undefined, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }),
    serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => undefined,
    mediaReady: async () => true,
  };
  return prepareLaunch(deps, entry, { input: { content: "Start." }, learning: LEARNING, ...body }, { ownModelKey: true, learningNeedsCap: true, ...options });
}

const BUDGET = { guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
/** The journal's name for its one model session (conversation 1), as a runner writes it before its first booking. */
const SESSION_KEY = { id: 0, conversationId: 1, kind: "agentrun.session.key", data: { key: "model", conversation: 1 } };

/** A store with run `run-1` on its turn's counter (`turn`, or a read that throws) and learning children of its own. */
function storeOf({ turn = BUDGET, children = [], rows = {}, journal = [], submissions = [], turns, attempts } = {}) {
  const read = [];
  const store = {
    // The run's journal: one conversation holding `journal`'s booking records, and its inputs' submissions.
    readJournal: () => ({
      scanConversations: async () => ({ items: journal.length ? [{ id: 1 }] : [] }),
      scanEntries: async () => ({ items: [SESSION_KEY, ...journal.map((entry, i) => ({ id: i + 1, conversationId: 1, ...entry }))] }),
      scanSubmissions: async () => ({ items: submissions }),
    }),
    // The turn boundaries its follow-ups wrote and its claims' attempts, when the store keeps them.
    ...(turns ? { usageSnapshots: { turns: async () => turns } } : {}),
    ...(attempts ? { runAttempts: { forRun: async () => attempts } } : {}),
    runs: {
      get: async (id) => (id === "run-1" ? { id, epoch: 3, state: "running" } : rows[id]?.row),
      launch: async (id) => ({ body: rows[id]?.body ?? {} }),
      turnBudget: async (claim) => {
        read.push(claim);
        if (turn instanceof Error) throw turn;
        return turn;
      },
    },
    settings: { get: async () => ({ children }) },
  };
  return { store, read };
}

/** A protected launch: its turn held to the guard at the host's turn rates (one, for every provider). */
const guarded = { features: { turn_budget_v1: true }, turnRates: { "*": 1 } };
/** The room reads of the claim (epoch 3) that ends run `run-1` on `store`: its own fenced turn budget, and nothing held
 *  open beside it. */
const claimReads = (store, epoch = 3) => ({ turnBudget: () => store.runs.turnBudget({ runId: "run-1", epoch }), openHoldsUsd: async () => 0 });
/** What the guard leaves run `run-1`'s learning work on `store`, read by that claim. */
const roomOn = (store, entries) => guardRoomOf(store, "run-1", undefined, entries, claimReads(store));

test("a protected run that learns with no cap starts with none stored: no max_cost_usd in its launch or its body", async () => {
  const { launch } = await prepare({ host_scope: SCOPE, turn_rates: { "*": 1 } });
  assert.equal(launch.maxCostUsd, undefined);
  assert.equal(launch.features?.turn_budget_v1, true);
  assert.equal("max_cost_usd" in launchBody(launch), false);
});

test("a protected run's explicit cap is kept, and learning's ceiling past it is the cap's, never the guard's", async () => {
  const { launch } = await prepare({ host_scope: SCOPE, max_cost_usd: 5, turn_rates: { "*": 1 } });
  assert.equal(launch.maxCostUsd, 5);
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 999 } });
  assert.equal(await learningRoomOf(store, "run-1", launch, [], claimReads(store)), learningCeilingOf(5));
});

test("a run with no cap that is not held to a turn budget is still refused for learning", async () => {
  for (const [body, features] of [[{}, { turn_budget_v1: true }], [{ host_scope: SCOPE }, {}], [{ host_scope: SCOPE }, { live_usage_v1: true }]]) {
    await assert.rejects(prepare(body, { features }), (error) => error.code === "learning_needs_cap", JSON.stringify({ body, features }));
  }
  // Without the route's deferral, nothing changes: a start with no cap that does not ask to learn starts.
  assert.equal((await prepare({ learning: undefined, host_scope: SCOPE }, { features: {}, learningNeedsCap: undefined })).launch.maxCostUsd, undefined);
});

test("learning is bound by an explicit cap first, else by the guard its start pinned, else by neither", async () => {
  assert.equal(guardBound({ maxCostUsd: 5, ...guarded }), false);
  assert.equal(guardBound(guarded), true);
  assert.equal(guardBound({}), false);
  assert.equal(guardBound({ features: { live_usage_v1: true } }), false);
  const { store } = storeOf();
  assert.equal(await learningRoomOf(store, "run-1", {}, undefined, claimReads(store)), undefined);
  assert.equal(await learningRoomOf(store, "run-1", guarded, undefined, claimReads(store)), 1000);
});

test("the guard's room is the guard less what the turn spent and holds and what its learning work took beside it", async () => {
  const shadow = { row: { id: "audit.run-1", state: "ended", costUsd: 40 } };
  const replay = { row: { id: "replay-1", state: "ended", costUsd: 60 } };
  const { store, read } = storeOf({
    turn: { ...BUDGET, spentUsd: 200, heldUsd: 50, earlierUsd: 5000, earlierHeldUsd: 7 },
    children: [{ run: "replay-1", kind: "replay", at: 1, keyed: true }],
    rows: { "audit.run-1": shadow, "replay-1": replay },
  });
  // What earlier turns spent is never counted: the guard is the turn's.
  assert.equal(await roomOn(store), 1000 - 200 - 50 - 40 - 60);
  assert.deepEqual(read.at(-1), { runId: "run-1", epoch: 3 });
  assert.equal(await learningRoomOf(store, "run-1", guarded, undefined, claimReads(store)), 650);
  // At the host's turn rates, the guard counts the host's dollars and the room is given in the child's at the highest rate:
  // the turn's rates, never its limits' (a protected turn is rated as its admissions rate it).
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates: { first: 2, second: 1.5 } }, undefined, claimReads(store)), (1000 - 200 - 50 - 100 * 2) / 2);
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates: { "*": 1.5, first: 2 }, limits: { rates: { first: 1 } } }, undefined, claimReads(store)), (1000 - 200 - 50 - 100 * 2) / 2);
  // A protected launch whose turn rates can't be read: no room, as its admissions stop.
  for (const turnRates of [undefined, {}, { "*": 0 }, { first: -1 }]) assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates, limits: { rates: { first: 1 } } }, undefined, claimReads(store)), 0, JSON.stringify(turnRates));
  const spent = storeOf({ turn: { ...BUDGET, spentUsd: 990, heldUsd: 20 } });
  assert.equal(await roomOn(spent.store), 0);
});

/** A model request of the run booked at `usd`, as its runner writes it (RUNNER_RECORDS request then turn). */
const booking = (turn, usd) => [{ kind: RUNNER_RECORDS.request, data: { turn, model: "cap-model" } }, { kind: RUNNER_RECORDS.turn, data: { turn, usd } }];

test("a booking the runner's ledger names takes its share of the cut's proof with it: the rest of its session is never credited with it", async () => {
  // The cut proves $500 of the model session: request 1 ($400, a booking the runner's ledger counts) and request 2 ($100),
  // amended to $300 since. The proof can't be split back, so request 2 counts in full on top of the cut: high, never low.
  const named = { kind: RUNNER_RECORDS.request, data: { turn: 1, model: "cap-model", ledgerId: "booking-1" } };
  const journal = [named, { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 400 } }, ...booking(2, 300)];
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 500, journalThrough: { model: { through: 2, rated: 500_000_000 } } }, journal });
  const ids = new Map([["booking-1", 400_000_000]]);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, { ...claimReads(store), openHoldsUsd: async () => ({ usd: 0, ids }) }), 1000 - 500 - 300);
  // Named by no read, the proof covers both: request 2's $200 past it counts once.
  assert.equal(await roomOn(store), 1000 - 500 - 200);
  // Another session's booking named (a paid tool's): the model session keeps its proof.
  const tools = [{ id: 10, conversationId: 2, kind: "agentrun.session.key", data: { key: "tools", conversation: 2 } }, { ...named, id: 11, conversationId: 2 }, { id: 12, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 400 } }];
  const entries = [SESSION_KEY, ...[...booking(1, 400), ...booking(2, 300)].map((e, i) => ({ id: i + 1, conversationId: 1, ...e })), ...tools];
  assert.equal(await guardRoomOf(store, "run-1", undefined, entries, { ...claimReads(store), openHoldsUsd: async () => ({ usd: 0, ids }) }), 1000 - 500 - 200);
});

test("what the run booked past the prefix the turn's cut proves counts against the guard: a refresh behind its last requests never frees room", async () => {
  // The cut proves $200 of the run's journal and counts it as the turn's spend; the run booked $100 more after it.
  const behind = storeOf({
    turn: { ...BUDGET, spentUsd: 200, journalThrough: { model: { through: 1, rated: 200_000_000 } } },
    journal: [...booking(1, 200), ...booking(2, 100)],
  });
  assert.equal(await roomOn(behind.store), 1000 - 200 - 100);
  assert.equal(await learningRoomOf(behind.store, "run-1", guarded, undefined, claimReads(behind.store)), 700);
  assert.equal(await keyedCapOf({ store: behind.store, runId: "run-1", launch: guarded, roomReads: claimReads(behind.store) }, 7), 100);
  // Caught up: the same bookings, all proven, count once.
  const caught = storeOf({
    turn: { ...BUDGET, spentUsd: 300, journalThrough: { model: { through: 2, rated: 300_000_000 } } },
    journal: [...booking(1, 200), ...booking(2, 100)],
  });
  assert.equal(await roomOn(caught.store), 700);
  // Entries already read (the audit's) are used as given.
  assert.equal(await guardRoomOf(behind.store, "run-1", undefined, [SESSION_KEY, ...[...booking(1, 200), ...booking(2, 100), ...booking(3, 50)].map((e, i) => ({ id: i + 1, conversationId: 1, ...e }))], claimReads(behind.store)), 650);
  // A booking whose cost is unknown leaves no room.
  const unknown = storeOf({ journal: [{ kind: RUNNER_RECORDS.request, data: { turn: 1, model: "cap-model" } }, { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: null } }] });
  assert.equal(await roomOn(unknown.store), 0);
});

const attempt = (epoch, journalFrom) => ({ epoch, turn: 1, attempt: 1, journalFrom, claimedAt: epoch * 1000, from: epoch === 1 ? "queued" : "ended" });

/** A run over two turns with a compile round in each, in one model session as its runner numbers it. Turn "one" (claim 1,
 *  from entry 1): $200 of work (request 1), then a $30 compile round (request 2) and its end. A follow-up opened turn
 *  "two" (claim 2, from entry 7): $100 of work (request 3), a $20 round (request 4), its end; a grader's feedback steer
 *  reopened it on the same turn (claim 3, from entry 13): a $10 round (request 5). The cut counts turn two's $100. */
function twoTurns() {
  const end = { kind: KINDS.end, data: {} };
  const round = (name) => ({ kind: KINDS.endOfRunTurn, data: { role: "person", requestId: `${REFLECT_PREFIX}${name}` } });
  const journal = [...booking(1, 200), round("a"), ...booking(2, 30), end, ...booking(3, 100), round("b"), ...booking(4, 20), end, round("c"), ...booking(5, 10), end];
  const turn = { ...BUDGET, turnId: "two", spentUsd: 100 };
  const attempts = [attempt(1, 1), attempt(2, 7), attempt(3, 13)];
  return { journal, submissions: [], turn, attempts, entries: journal.map((entry, i) => ({ id: i + 1, conversationId: 1, ...entry })) };
}

/** The journal proof the usage cut makes of `journal` (run-usage.ts usageJournalSample, over a store of its own): its
 *  booking records in one model session, its compile rounds and ends beside it, as a runner writes them. */
async function cutProofOf(t, journal) {
  const { storeOn, agentWithRevision, T0 } = await import("./store-helpers.mjs");
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Two turns", place: { mode: "runner" }, max_cost_usd: 1000, host_scope: SCOPE, features: { live_usage_v1: true, turn_budget_v1: true }, turn_rates: { "*": 1 } } });
  const writer = store.journal(await store.claim("run-1", "runner", { leaseMs: 60_000 }));
  const session = await writer.mintId();
  const entry = async ({ kind, data }) => ({ type: "entry", value: { id: await writer.mintId(), conversationId: kind === RUNNER_RECORDS.request || kind === RUNNER_RECORDS.turn ? session : 1, kind, data } });
  await commitWrites(writer, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: session } },
    await entry({ kind: "agentrun.session.key", data: { key: "model", conversation: session } }),
    ...await Promise.all(journal.map(entry)),
  ], BACKGROUND_CONTEXT);
  return (await usageJournalSample(store, "run-1", T0)).journalThrough;
}

test("a turn counter whose spend, holds or guard is not a figure leaves no room: a spend left unknown while a reservation answers for it never counts as nothing", async () => {
  assert.equal(await roomOn(storeOf({ turn: { ...BUDGET, spentUsd: 200 } }).store), 800);
  for (const [field, value] of [["spentUsd", null], ["spentUsd", undefined], ["spentUsd", Number.NaN], ["spentUsd", -1], ["spentUsd", "200"], ["heldUsd", null], ["heldUsd", Number.POSITIVE_INFINITY], ["guardUsd", null]]) {
    assert.equal(await roomOn(storeOf({ turn: { ...BUDGET, spentUsd: 200, [field]: value } }).store), 0, `${field}: ${String(value)}`);
  }
});

test("a reservation the turn's cut holds and the runner's ledger holds too is taken off twice, never added back; an answer it covers, still unpriced in the journal, leaves no room", async () => {
  // The cut's admission view holds a $100 reservation in heldUsd beside $200 spent; the runner's ledger holds the same $100.
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200, heldUsd: 100 } });
  const reads = { ...claimReads(store), openHoldsUsd: async () => 100 };
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, reads), 1000 - 200 - 100 - 100);
  assert.equal(await learningRoomOf(store, "run-1", guarded, undefined, reads), 1000 - 200 - 100 - 100);
  // Its answer came back with no price: the journal's booking is unknown, so no room at all while it is.
  const lost = storeOf({ turn: { ...BUDGET, spentUsd: 200, heldUsd: 100 }, journal: [...booking(1, 50), ...booking(2, null)] });
  assert.equal(await guardRoomOf(lost.store, "run-1", undefined, undefined, { ...claimReads(lost.store), openHoldsUsd: async () => 100 }), 0);
});

test("a protected turn's journal past its cut's proof counts at the turn's rates, as its admissions do, never at its limits': a $100 tail at 2x is $200 of the guard", async () => {
  // The cut proves request 1 ($200 of the provider's, $400 at the turn's 2x) and counts it as spent; request 2 ($100) is
  // past the proof.
  const { store } = storeOf({
    turn: { ...BUDGET, spentUsd: 400, journalThrough: { model: { through: 1, rated: 400_000_000 } } },
    journal: [...booking(1, 200), ...booking(2, 100)],
  });
  // The guard less $400 and the $200 tail is $400, given in the child's dollars at 2x: $200. At the limits' 1x it would be
  // $500 left, the tail counted at $100.
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates: { "*": 2 }, limits: { rates: { "cap-model": 1 } } }, undefined, claimReads(store)), (1000 - 400 - 200) / 2);
});

/** A run whose end started one keyed replay, ended at `costUsd`; no audit shadow. */
const replayStore = (costUsd) => ({
  settings: { get: async (key) => (key === "learning_work:run-1" ? { children: [{ run: "replay-1", kind: "replay", at: 1, keyed: true }] } : undefined) },
  runs: { get: async (id) => (id === "replay-1" ? { id, state: "ended", costUsd } : undefined), launch: async () => ({ body: {} }) },
});

test("a protected run's learning work counts at its turn's highest rate at each later admission, on rated sessions and on separate key pricing, rounded up to the micro", async () => {
  const { spentBesideOf } = await import("../dist/runner/learning-end.js");
  const { turnRate } = await import("../dist/turn-rates.js");
  const { runCap, TOOL_SESSION, CapRefused } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const learns = { learning: { seed: null, section: "" } };
  const card = { "*": 3, expensive: 7 };
  // A $1 replay that may have spent on `expensive`: $7 of the guard. A gate reads it at the "*" rate, 3: it is handed as
  // 7/3 rounded up to the micro, never a hair below $7 once rated.
  const beside = spentBesideOf({ ...learns, ...guarded, turnRates: card }, replayStore(1), "run-1");
  // $0.03 and $0.57 are spends whose 7/3 in floats, read back at 3, lands a hair under 7x; at $0.033 even the micro it
  // rounds up to does (0.077 x 3 is 0.23099...), so it is handed a micro more.
  for (const child of [1, 0.03, 0.57, 0.033]) {
    const handed = await spentBesideOf({ ...learns, ...guarded, turnRates: card }, replayStore(child), "run-1")();
    assert.ok(handed * 3 >= child * 7, `${child}: ${handed} x 3 >= ${child} x 7`);
    assert.ok(handed * 3 < child * 7 + 3e-6 + 1e-9, `${child}: ${handed} x 3 within a micro of ${child} x 7`);
  }
  const model = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "provider" };
  const step = (name, holdUsd) => ({ id: name, name, tool: name, holdUsd, basis: "quoted" });
  /** A step at the "*" rate (3) on a fresh turn's $1,000 guard, the replay beside it, on `paths`' reading. */
  const admit = async (paths, holdUsd) => {
    const sessions = Object.assign(memorySessionStore(), { beside });
    const turn = { guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
    const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => turn, rateOf: turnRate(card, "run-1"), ...paths });
    return (await cap.tools(await sessions.open(TOOL_SESSION))).admit(step(`s-${holdUsd}`, holdUsd));
  };
  // $1,000 less the replay's $7 (and the micro it is rounded up by) leaves just under $993: $330.99 of a step at 3x fits,
  // $331.01 is refused. Read at "*" alone ($3 beside), $331.01 would fit.
  for (const [name, paths] of [["rated sessions", {}], ["separate key pricing", { modelKeyUsd: () => 1e9, keyRateOf: () => 1 }]]) {
    await assert.rejects(admit(paths, 331.01), CapRefused, name);
    await admit(paths, 330.99);
  }
});

test("learning work's spend beside a protected run: a card with no \"*\" hands it as is (its unnamed rate is its highest); unreadable rates leave it unknown, never nothing; a capped run with no turn budget reads it as on main", async () => {
  const { spentBesideOf } = await import("../dist/runner/learning-end.js");
  const learns = { learning: { seed: null, section: "" } };
  assert.equal(await spentBesideOf({ ...learns, ...guarded, turnRates: { cheap: 2, expensive: 7 } }, replayStore(1), "run-1")(), 1);
  assert.equal(await spentBesideOf({ ...learns, ...guarded, turnRates: { "*": 7 } }, replayStore(1.5), "run-1")(), 1.5);
  for (const turnRates of [undefined, {}, { "*": 0 }]) assert.equal(await spentBesideOf({ ...learns, ...guarded, turnRates }, replayStore(1), "run-1")(), null, JSON.stringify(turnRates));
  // Unknown child spend stays unknown.
  assert.equal(await spentBesideOf({ ...learns, ...guarded, turnRates: { "*": 3, expensive: 7 } }, { ...replayStore(1), settings: { get: async () => { throw new Error("unread"); } } }, "run-1")().catch(() => "threw"), "threw");
  assert.equal(await spentBesideOf({ ...learns, maxCostUsd: 5 }, replayStore(1.25), "run-1")(), 1.25);
});

test("learning work's spend too large to carry micros at the highest rate is unknown, at once: never a figure a hair short, never a loop that does not end", { timeout: 5000 }, async () => {
  const { spentBesideOf, atHighestRate } = await import("../dist/runner/learning-end.js");
  const learns = { learning: { seed: null, section: "" } };
  // Handed about 1e11, which a micro no longer moves; and one a micro can't move whose figure reads back a hair short.
  assert.equal(atHighestRate(1e5, { "*": 1, big: 1e6 }), null);
  assert.equal(atHighestRate(10000000019.18, { "*": 3, expensive: 7 }), null);
  assert.equal(await spentBesideOf({ ...learns, ...guarded, turnRates: { "*": 1, big: 1e6 } }, replayStore(1e5), "run-1")(), null);
  // Just under the edge, a figure still: what the highest rate makes of it, rounded up to the micro.
  assert.equal(atHighestRate(1e3, { "*": 1, big: 1e6 }), 1e9);
});

test("a protected run's learning room that its child's cap can't hold in whole micros is none, under the guard or a cap: a turn rate of 1e-304 never writes a cap that overflows into none", async () => {
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200 } });
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates: { "*": 1e-304 } }, undefined, claimReads(store)), 0);
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, turnRates: { "*": 1 } }, undefined, claimReads(store)), 800);
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, maxCostUsd: 5, turnRates: { "*": 1e-304 } }, [], claimReads(store)), 0);
  assert.equal(await learningRoomOf(store, "run-1", { ...guarded, maxCostUsd: 5, turnRates: { "*": 1 } }, [], claimReads(store)), learningCeilingOf(5));
});

test("an earlier turn's compile rounds never count against a later turn's guard; this turn's do, across a feedback reopen", async (t) => {
  const { journal, submissions, turn: counted, attempts } = twoTurns();
  // The cut's own proof of that journal: every request number in the prefix, the rounds' at $0 and named free, so its $300
  // of ordinary work is proven on both sides of turn one's round.
  const journalThrough = await cutProofOf(t, journal);
  assert.deepEqual({ ...journalThrough }, { model: { through: 5, rated: 300_000_000, free: [2, 4, 5] } });
  const turn = { ...counted, journalThrough };
  const placed = storeOf({ turn, journal, submissions, turns: [{ turnId: "two", afterEpoch: 1 }], attempts });
  assert.equal(await roomOn(placed.store), 1000 - 100 - 20 - 10);
  assert.equal(await keyedCapOf({ store: placed.store, runId: "run-1", launch: guarded, roomReads: claimReads(placed.store) }, 10), 87);
  // Where a round can't be placed, every round counts: high, never low.
  const all = 1000 - 100 - 30 - 20 - 10;
  assert.equal(await roomOn(storeOf({ turn, journal, submissions }).store), all, "no boundaries or attempts kept");
  assert.equal(await roomOn(storeOf({ turn, journal, submissions, turns: [{ turnId: "two", afterEpoch: 1 }] }).store), all, "no attempts");
  assert.equal(await roomOn(storeOf({ turn, journal, submissions, turns: [{ turnId: "two", afterEpoch: 1 }, { turnId: "three", afterEpoch: 3 }], attempts }).store), all, "newest boundary not this turn's");
  assert.equal(await roomOn(storeOf({ turn, journal, submissions, turns: [{ turnId: "two", afterEpoch: 1 }], attempts: [attempt(2, 7), attempt(3, 13)] }).store), all, "a round no attempt places stays counted");
});

test("an explicit cap's learning room never reads the guard: every compile round counts, earlier turns' too, as the cap is the run's", async () => {
  const { journal, submissions, turn, attempts, entries } = twoTurns();
  const capped = { maxCostUsd: 1000, ...guarded };
  const placed = storeOf({ turn, journal, submissions, turns: [{ turnId: "two", afterEpoch: 1 }], attempts });
  // All $360 the run booked, its three rounds included, under learning's ceiling past the cap.
  const room = learningCeilingOf(1000) - 360;
  assert.equal(await learningRoomOf(placed.store, "run-1", capped, entries, claimReads(placed.store)), room);
  assert.equal(await learningRoomOf(placed.store, "run-1", capped, undefined, claimReads(placed.store)), room, "the journal read now");
  assert.equal(await keyedCapOf({ store: placed.store, runId: "run-1", launch: capped, roomReads: claimReads(placed.store) }, 10), room / 10);
  assert.deepEqual(placed.read, [], "the turn's counter is never read under a cap");
});

test("the cut's proof credits what its proven requests hold now, never more: a booking amended down after the cut frees no room", async () => {
  // The cut counted $0.375, $0.25 of it the session's request 1. Request 1 was amended to $0 since, and request 2 booked
  // $0.50 after the cut: only request 1's $0 is proven now, so all $0.50 counts on top.
  const amended = storeOf({
    turn: { ...BUDGET, spentUsd: 0.375, journalThrough: { model: { through: 1, rated: 250_000 } } },
    journal: [...booking(1, 0), ...booking(2, 0.5)],
  });
  assert.equal(await roomOn(amended.store), 1000 - 0.375 - 0.5);
  // Amended up to $0.40 instead: the proof still credits only the $0.25 it saw, so the $0.15 more counts too.
  const raised = storeOf({
    turn: { ...BUDGET, spentUsd: 0.375, journalThrough: { model: { through: 1, rated: 250_000 } } },
    journal: [...booking(1, 0.4), ...booking(2, 0.5)],
  });
  assert.equal(await roomOn(raised.store), 1000 - 0.375 - 0.15 - 0.5);
  // A compile round's request in the prefix (a $0 slot) borrows nothing request 1's amendment freed: its $0.25 counts.
  const round = { kind: KINDS.endOfRunTurn, data: { role: "person", requestId: `${REFLECT_PREFIX}a` } };
  const compiled = storeOf({
    turn: { ...BUDGET, spentUsd: 0.375, journalThrough: { model: { through: 2, rated: 250_000 } } },
    journal: [...booking(1, 0), round, ...booking(2, 0.25), { kind: KINDS.end, data: {} }],
  });
  assert.equal(await roomOn(compiled.store), 1000 - 0.375 - 0.25);
  // A proof of a session the journal names no key for proves nothing of it.
  const unnamed = storeOf({
    turn: { ...BUDGET, spentUsd: 300, journalThrough: { other: { through: 2, rated: 300_000_000 } } },
    journal: [...booking(1, 200), ...booking(2, 100)],
  });
  assert.equal(await roomOn(unnamed.store), 1000 - 300 - 300);
});

test("a turn counter that cannot be read, or learning work whose spend is unknown, leaves no room", async () => {
  const unread = Object.assign(new Error("usage cut unavailable"), { name: "UsageCutUnavailable" });
  assert.equal(await roomOn(storeOf({ turn: unread }).store), 0);
  const running = storeOf({ rows: { "audit.run-1": { row: { id: "audit.run-1", state: "running" }, body: {} } } });
  assert.equal(await roomOn(running.store), 0);
  assert.equal(await roomOn(storeOf({ turn: { ...BUDGET, spentUsd: Number.NaN } }).store), 0);
});

test("a claim that lost the run reads no room: its own fenced read, never the epoch a later claim holds", async () => {
  // The run moved on to epoch 4 (another runner's claim) while this claim, epoch 3, ends its learning work.
  const { store, read } = storeOf();
  store.runs.get = async (id) => (id === "run-1" ? { id, epoch: 4, state: "running" } : undefined);
  const counter = store.runs.turnBudget;
  store.runs.turnBudget = async (claim) => {
    if (claim.epoch !== 4) throw Object.assign(new Error(`run ${claim.runId}: the claim at epoch ${claim.epoch} is no longer the run's`), { name: "Fenced" });
    return counter(claim);
  };
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, claimReads(store, 3)), 0);
  assert.deepEqual(read, [], "the fenced read refused before any budget was read");
  // With no claim's read, no room at all: never the run's epoch read now.
  assert.equal(await guardRoomOf(store, "run-1"), 0);
  assert.equal(await keyedCapOf({ store, runId: "run-1", launch: guarded }, 1), null);
  assert.deepEqual(read, []);
  // The successor's own claim reads its room.
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, claimReads(store, 4)), 1000);
});

test("a computer still held past the cut is never room for the learning work: the replays and the hold stay within the guard", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { roomReadsOf } = await import("../dist/runner/learning-end.js");
  // The runner's ledger of the claim: a priced computer's stretch held at $300 since the cut (the counter has $200 spent).
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined);
  await ledger.over(undefined).admit({ id: "stretch-1", name: "computer", basis: "estimate", holdUsd: 300, owed: true, hold: true, chargedBy: "computer" });
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200 } });
  const roomReads = { ...claimReads(store), openHoldsUsd: () => ledger.heldUsd() };
  assert.equal(await ledger.heldUsd(), 300);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 1000 - 200 - 300);
  // Two replays on the run's key share what is left: $200 spent + $300 held + 2 x $250 is the guard, never past it.
  const each = await keyedCapOf({ store, runId: "run-1", launch: guarded, roomReads }, 2);
  assert.equal(each, 250);
  assert.ok(200 + 300 + 2 * each <= 1000);
  // In a run's own process, its ledger's paid holds as its cap reads them; a hold that can't be read leaves no room.
  const turnBudget = claimReads(store).turnBudget;
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReadsOf({ paid: { capHeldUsd: () => 300 } }, turnBudget).roomReads), 500);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReadsOf({ paid: { capHeldUsd: () => null } }, turnBudget).roomReads), 0);
  assert.deepEqual(roomReadsOf(undefined, turnBudget).roomReads, { turnBudget });
  // With no reader of what is held open, no room: never counted as nothing held.
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, { turnBudget }), 0);
  // Settled at what it ran ($120), the stretch holds nothing more: what it spent is the counter's once a cut covers it.
  await ledger.over(undefined).settle("stretch-1", 120);
  assert.equal(await ledger.heldUsd(), 0);
});

test("a browser session's reserve held on the run's own process alone is never room for its keyed replays: they share the guard less it, and nothing before the end step hands it", async (t) => {
  const { setHeld, setProcessHolds, heldEndOfRun } = await import("../dist/runner/held.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  t.after(() => setHeld(undefined));
  // The turn has $200 spent; the runner's ledger holds nothing open, the run's process's a browser session's $300 reserve.
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200 } });
  const { roomReads, hand } = processRoomReads(claimReads(store).turnBudget, async () => 0, async () => 0);
  // Before the run's end step hands what its process holds, its runner reads no room.
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 0);
  assert.equal(await keyedCapOf({ store, runId: "run-1", launch: guarded, roomReads }, 2), null);
  // The process's end step, its runner's (held.ts heldEndOfRun): it hands the process's holds with the step's input. A
  // process whose loop set none hands a read that answers nothing: no room.
  const ended = { runId: "run-1", agentId: "agent-1", claim: { runId: "run-1", epoch: 3 }, outcome: "completed" };
  setHeld({ endOfRun: async (input) => void hand(input.openHolds) });
  await heldEndOfRun()(ended);
  setHeld(undefined);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 0);
  let reserve = 300;
  setProcessHolds(() => (reserve === null ? null : { heldUsd: reserve }));
  setHeld({ endOfRun: async (input) => void hand(input.openHolds) });
  await heldEndOfRun()(ended);
  setHeld(undefined);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 1000 - 200 - 300);
  // Two replays on the run's key share what is left: $200 spent + the $300 reserve + 2 x $250 is the guard, never past it.
  const each = await keyedCapOf({ store, runId: "run-1", launch: guarded, roomReads }, 2);
  assert.equal(each, 250);
  assert.ok(200 + 300 + 2 * each <= 1000);
  // What the runner's ledger holds counts beside it.
  const both = processRoomReads(claimReads(store).turnBudget, async () => 100, async () => 0);
  both.hand(async () => ({ heldUsd: 300 }));
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, both.roomReads), 1000 - 200 - 100 - 300);
  // A process hold that can't be read, or a hand that is no read, leaves no room.
  reserve = null;
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 0);
  hand(undefined);
  assert.equal(await guardRoomOf(store, "run-1", undefined, undefined, roomReads), 0);
});

test("a served run held to its turn's guard with no cap goes on to its audit at its end, as a capped run does: its journal is read for its shadow's room", async () => {
  const { withAudit } = await import("../dist/runner/audit.js");
  for (const launch of [guarded, { ...guarded, maxCostUsd: 5 }]) {
    // A store that records each thing read of it and refuses it: a start that reads nothing is seen to read nothing.
    const touched = [];
    const store = new Proxy({}, { get(_, key) { touched.push(String(key)); throw new Error(`store.${String(key)} read`); } });
    const end = withAudit(undefined, { store, agentId: "a", revisionId: "r", context: {}, shown: async () => ({ text: "" }), log: () => {}, launch: { input: { content: "Start." }, harness: "pi", learning: { settings: {} }, ...launch }, redact: (text) => text });
    await end({ runId: "run-1" });
    assert.ok(touched.length > 0, `read for the audit: ${JSON.stringify(launch)}`);
  }
});

test("a run in its own process: its runner's room reads (run-child-host heldFor) take off what the runner's ledger and the process's hold open, handed by its end step whatever step follows", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-1", { leaseMs: 60_000 });
  // The turn's counter as the claim's own fenced read gives it: $200 spent. This store keeps no usage cut to read one from.
  store.runs.turnBudget = async (asked) => {
    assert.deepEqual([asked.runId, asked.epoch], ["run-1", claim.epoch], "read by the claim that ends the run");
    return { ...BUDGET, spentUsd: 200, turnId: "turn-1", baselineSequence: 0 };
  };
  // and one turn so far: no boundary a follow-up wrote.
  store.usageSnapshots.turns = async () => [];
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "pi", features: { turn_budget_v1: true } };
  const side = heldFor({ store, sealKey: Buffer.alloc(32, 9), env: {}, data: "/nonexistent-data" }, { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch, revision: { kind: "agentic", body: { instructions: "Do it." } }, claimed: {} }, heldRedactor((text) => text), () => {});
  const room = () => guardRoomOf(store, "run-1", undefined, undefined, side.roomReads);
  // The runner's ledger holds a priced computer's $300 stretch.
  await side.ledger.over(undefined).admit({ id: "stretch-1", name: "computer", basis: "estimate", holdUsd: 300, owed: true, hold: true, chargedBy: "computer" });
  // Before the process hands its holds: no room.
  assert.equal(await room(), 0);
  // Its end step hands them ($100, a browser session's reserve), whatever step follows (none, for this run).
  await side.held.endOfRun({ runId: "run-1", agentId: "agent-1", claim, outcome: "completed", openHolds: async () => ({ heldUsd: 100 }), signal: new AbortController().signal }).catch(() => undefined);
  assert.equal(await room(), 1000 - 200 - 300 - 100);
  assert.equal(await keyedCapOf({ store, runId: "run-1", launch: guarded, roomReads: side.roomReads }, 2), 200);
  // An operator decision the runner admits and settles alone ($50), which the turn's counter doesn't count yet: its
  // settled read (run-child-host's settledSinceCutRead) takes it off too.
  const decision = side.ledger.over(undefined);
  await decision.admit({ id: "decision-1", name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd: 50, basis: "Jev input" });
  await decision.settle("decision-1", 50);
  assert.equal(await room(), 1000 - 200 - 300 - 100 - 50);
});

/** A computer's stretch of `usd` for provider `by`, held ahead as compute-cost.ts holdOf admits it. */
const stretch = (id, usd, by = "e2b") => ({ id, name: `${by}'s computer time`, holdUsd: usd, basis: "a stretch", chargedBy: by, tool: "compute", hold: true });

test("a computer's stretch held on both the runner's ledger and the run's process's counts on each beside a browser reserve: the room reads low by that stretch at most, never high, and never past the guard", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { heldComputeLedgers } = await import("../dist/runner/run-child-host.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  // The runner's ledger of the claim, its computer's $100 stretch held through its compute ledger (heldComputeLedgers).
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined);
  await heldComputeLedgers(undefined, ledger).ledger.paid.admit(stretch("compute:e2b#hold-1", 100));
  assert.equal(await ledger.heldUsd(), 100);
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200 } });
  const readsOf = (handed) => {
    const reads = processRoomReads(claimReads(store).turnBudget, () => ledger.heldUsd(), async () => 0);
    reads.hand(async () => handed);
    return reads.roomReads;
  };
  const room = (handed) => guardRoomOf(store, "run-1", undefined, undefined, readsOf(handed));
  // The process meters the same computer on its own ledger ($100) and holds a browser session's $300 reserve there alone:
  // $200 spent, the runner's $100 and the process's $400 leave $300. Counted once it would be $400: never more than that.
  assert.equal(await room({ heldUsd: 400 }), 1000 - 200 - 100 - 400);
  assert.equal(await keyedCapOf({ store, runId: "run-1", launch: guarded, roomReads: readsOf({ heldUsd: 400 }) }, 2), 150);
  // A field the process no longer hands is read as nothing: what it holds is `heldUsd`, taken off nothing.
  assert.equal(await room({ heldUsd: 400, stretchUsd: { "compute:e2b#hold-1": 100 } }), 1000 - 200 - 100 - 400);
  // Never past the guard, and none for what can't be read.
  assert.equal(await room({ heldUsd: 0 }), 1000 - 200 - 100);
  for (const given of [300, null, {}, { heldUsd: -1 }, { heldUsd: Number.NaN }, { heldUsd: Number.POSITIVE_INFINITY }, { heldUsd: "300" }]) assert.equal(await room(given), 0, JSON.stringify(given));
});

test("no computer stretch is taken off the process's holds: one open on the process alone and another of the same provider on the runner alone count $200, and one on both counts twice; a runner's figure below nothing never makes room", async () => {
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store } = storeOf({ turn: { ...BUDGET, spentUsd: 200 } });
  const room = (handed, runnerHeld) => {
    const reads = processRoomReads(claimReads(store).turnBudget, runnerHeld, async () => 0);
    reads.hand(async () => handed);
    return guardRoomOf(store, "run-1", undefined, undefined, reads.roomReads);
  };
  // A: $100 on the process's ledger alone (the runner let its copy go); B: $100 on the runner's alone (the process's not
  // yet admitted). Two holds, $200, never $100.
  assert.equal(await room({ heldUsd: 100 }, async () => 100), 1000 - 200 - 200);
  // One stretch held on both, $100 each: counted twice, $100 below what counting it once would leave (the accepted bound).
  assert.equal(await room({ heldUsd: 100 }, async () => 100), 1000 - 200 - 100 - 100);
  // Beside a $300 reserve on the process: all of it counted.
  assert.equal(await room({ heldUsd: 400 }, async () => 100), 1000 - 200 - 100 - 400);
  // The runner's held figure below nothing counts as nothing, never as room; one that isn't a number leaves none.
  for (const held of [-1, -0.000001]) assert.equal(await room({ heldUsd: 400 }, async () => held), 1000 - 200 - 400, String(held));
  for (const held of [Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(await room({ heldUsd: 400 }, async () => held), 0, String(held));
});

/** A computer's stretch from `from` to `to` (ms) booked at `usd` on the run's paid session (its runner's meter). */
const PAID_KEY = { id: 100, conversationId: 2, kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 2 } };
const stretchBooked = (n, from, to, usd) => [
  { id: 100 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: n, tool: "compute", ref: `compute:sbx-1:cpu@${from}-${to}`, tag: "cpu", charged_by: "e2b" } },
  { id: 101 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: n, usd } }];

test("a computer's time the turn's cut sampled and its stretches booked counts once against the guard, never less than either", async () => {
  const roomWith = (turn, journal) => {
    const { store } = storeOf({ turn: { ...BUDGET, ...turn } });
    return guardRoomOf(store, "run-1", undefined, [SESSION_KEY, PAID_KEY, ...journal], claimReads(store));
  };
  const sampled = (usd, through = 2000) => ({ spentUsd: usd, compute: { through, turn: usd * 1e6, run: usd * 1e6 } });
  // $600 of computer time, sampled and booked: $400 left, never $0.
  assert.equal(await roomWith(sampled(600), stretchBooked(1, 1000, 2000, 600)), 400);
  // beside a $100 model request no cut proves yet: that still counts, the stretch once.
  const model = booking(1, 100).map((e, i) => ({ id: i + 1, conversationId: 1, ...e }));
  assert.equal(await roomWith(sampled(600), [...model, ...stretchBooked(1, 1000, 2000, 600)]), 300);
  // Booked, not sampled yet (it ends after the cut's time): counted once, at its booking.
  assert.equal(await roomWith({ spentUsd: 0, compute: { through: 2000, turn: 0, run: 0 } }, stretchBooked(1, 2000, 4000, 600)), 400);
  // A stretch still open is in the sample in part ($100 of $200): only the stretch that ended is taken off it.
  assert.equal(await roomWith(sampled(700), [...stretchBooked(1, 1000, 2000, 600), ...stretchBooked(2, 2000, 4000, 200)]), 1000 - 700 - 200);
  // Sampled, never booked: counted once, as sampled.
  assert.equal(await roomWith(sampled(600), []), 400);
  // Sampled at less than its booking: only what both hold is taken off, so its booking counts in full.
  assert.equal(await roomWith(sampled(400), stretchBooked(1, 1000, 2000, 600)), 400);
  // A paid tool call beside it in the same session, on its own request, is never taken off with it.
  const call = (n, usd) => [
    { id: 300 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: n, tool: "web_fetch", charged_by: "parallel" } },
    { id: 301 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: n, usd } }];
  assert.equal(await roomWith(sampled(600), [...stretchBooked(1, 1000, 2000, 600), ...call(2, 100)]), 300);
  // A request number the stretch shares with another request (a journal whose numbers don't hold) takes nothing off.
  assert.equal(await roomWith(sampled(600), [...stretchBooked(1, 1000, 2000, 600), ...call(1, 100)]), 0);
  // A cut with no sampled time (none open, or a runner that reads none) takes nothing off.
  assert.equal(await roomWith({ spentUsd: 600 }, stretchBooked(1, 1000, 2000, 600)), 0);
});

test("an operator decision the runner settled alone, which books nothing in the journal, counts until the turn's cut does, then once", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  let budget = { ...BUDGET, spentUsd: 200, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  const { store } = storeOf();
  const room = () => {
    const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
    reads.hand(async () => ({ heldUsd: 0 }));
    return guardRoomOf(store, "run-1", undefined, [], reads.roomReads);
  };
  assert.equal(await room(), 800);
  const paid = ledger.over(undefined);
  const { ledgerId } = await paid.admit({ id: "decision-1", name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd: 50, basis: "Jev input" });
  // In flight: held, counted once.
  assert.equal(await room(), 750);
  // Settled on the runner alone, the cut not caught up: still counted, never back to $800.
  await paid.settle("decision-1", 50);
  assert.equal(await ledger.heldUsd(), 0);
  assert.equal(await room(), 750);
  // The cut counts it now (its spend, and the charge by the same booking): counted once, never twice.
  budget = { ...budget, spentUsd: 250, ledgerCharges: { [ledgerId]: { turnId: "turn-1", micros: 50_000_000 } } };
  assert.equal(await room(), 750);
  // No cut given: nothing read, no room.
  const unread = processRoomReads(async () => ({ ...BUDGET }), () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
  unread.hand(async () => ({ heldUsd: 0 }));
  assert.equal(await unread.roomReads.openHoldsUsd(undefined), null);
});

test("in a run's own claim, a protected tool call its turn's ledger settled at the host's rating, above the provider's price the journal books, counts at the rating until the turn's cut does, then once; a ledger that can't be read leaves no room", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { roomReadsOf } = await import("../dist/runner/learning-end.js");
  const { turnRate } = await import("../dist/turn-rates.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  let budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const rateOf = turnRate({ "*": 1 }, "run-1", true);
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, rateOf, async () => budget);
  const { store } = storeOf();
  const process = { paid: { capHeldUsd: () => 0 } };
  const room = (entries, protectedReads = ledger) => guardRoomOf(store, "run-1", rateOf, entries, roomReadsOf(process, async () => budget, protectedReads).roomReads);
  assert.equal(await room([]), 1000);
  // Rated $800, priced $1, booked as paid-calls.ts bookToolDecision does: the rating on the turn's ledger, the price under its id.
  let ledgerId;
  const child = { admit: async (request) => { ledgerId = request.ledgerId; return {}; }, settle: async () => {}, spentUsd: () => 0, heldUsd: () => 0 };
  const paid = ledger.over(child, new Map([["call-1:0", 800_000_000]]));
  await paid.admit({ id: "call-1:0", call: "call-1", name: "search", chargedBy: "vendor", basis: "quote", holdUsd: 1, pending: true, pendingEstimate: true });
  assert.equal(typeof ledgerId, "string");
  await paid.settle("call-1:0", 1, { trackOverage: true });
  const journal = [
    { id: 1, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, paid: true, tool: "search", charged_by: "vendor", ledgerId } },
    { id: 2, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 1 } }];
  // Settled on the turn's ledger, the cut not caught up: $200 left, never $999; the journal's request comes off once.
  assert.equal(await room(journal), 200);
  // The cut counts it now, by the same booking: counted once, never twice.
  budget = { ...budget, spentUsd: 800, ledgerCharges: { [ledgerId]: { turnId: "turn-1", micros: 800_000_000 } } };
  assert.equal(await room(journal), 200);
  budget = { ...budget, spentUsd: 0, ledgerCharges: {} };
  assert.equal(await room(journal, { heldRead: async () => ({ usd: 0, ids: new Map() }), settledSinceCutRead: async () => null }), 0);
  assert.equal(await room(journal, { heldRead: async () => { throw new Error("unread"); }, settledSinceCutRead: async () => ({ usd: 0, ids: new Map() }) }), 0);
});

test("a protected run held to its own cap counts a tool call its turn's ledger settled at the host's rating, which the journal books at the provider's price, once and at the rating; a ledger that can't be read leaves no room", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { roomReadsOf } = await import("../dist/runner/learning-end.js");
  const { turnRate } = await import("../dist/turn-rates.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const rateOf = turnRate({ "*": 1 }, "run-1", true);
  const first = await rows.claim("run-1", "runner-1", { leaseMs: 60_000 });
  const ledger = runnerLedger(rows, first, 1000, () => {}, rateOf, async () => ({ ...BUDGET, turnId: "turn-1", baselineSequence: 1 }));
  let ledgerId;
  const child = { admit: async (request) => { ledgerId = request.ledgerId; return {}; }, settle: async () => {}, spentUsd: () => 0, heldUsd: () => 0 };
  const paid = ledger.over(child, new Map([["call-1:0", 800_000_000]]));
  await paid.admit({ id: "call-1:0", call: "call-1", name: "search", chargedBy: "vendor", basis: "quote", holdUsd: 1, pending: true, pendingEstimate: true });
  await paid.settle("call-1:0", 1, { trackOverage: true });
  const journal = [{ id: 1, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, paid: true, tool: "search", charged_by: "vendor", ledgerId } },
    { id: 2, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 1 } }];
  const { store } = storeOf();
  const room = (turn) => learningRoomOf(store, "run-1", { ...guarded, maxCostUsd: 1000 }, journal, roomReadsOf({ paid: { capHeldUsd: () => 0 } }, claimReads(store).turnBudget, turn).roomReads);
  // $800 at the host's rating, never the journal's $1; and never $801.
  assert.equal(await room(ledger), learningCeilingOf(1000) - 800);
  assert.equal(await room({ ...ledger, settledRead: async () => { throw new Error("unread"); } }), 0);
  // Reopened under a later claim on a later turn: the run's ledger row carries what the earlier claim settled.
  await ledger.flush(5000); await rows.release(first);
  const later = runnerLedger(rows, await rows.claim("run-1", "runner-2", { leaseMs: 60_000 }), 1000, () => {}, rateOf, async () => ({ ...BUDGET, turnId: "turn-2", baselineSequence: 2 }));
  assert.equal(await room(later), learningCeilingOf(1000) - 800);
});

test("the settled read is the room's own cut's: a cut that catches up on an operator decision between the room's read and it never drops the decision from both", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const before = { ...BUDGET, spentUsd: 200, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  let budget = before;
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  const paid = ledger.over(undefined);
  const { ledgerId } = await paid.admit({ id: "decision-1", name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd: 550, basis: "Jev input" });
  await paid.settle("decision-1", 550);
  // The cut counts it from just after the room's read: its spend, and the charge by the same booking.
  const after = { ...before, spentUsd: 750, ledgerCharges: { [ledgerId]: { turnId: "turn-1", micros: 550_000_000 } } };
  const reads = processRoomReads(async () => {
    const read = budget;
    budget = after;
    return read;
  }, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
  reads.hand(async () => ({ heldUsd: 0 }));
  const { store } = storeOf();
  // Its cut spent $200 and doesn't count the decision; the settled read against that same cut does: $750, once.
  assert.equal(await guardRoomOf(store, "run-1", undefined, [], reads.roomReads), 1000 - 750);
  // Read against the newer cut, it is counted once there too.
  assert.equal(await ledger.settledSinceCutUsd(after), 0);
  assert.equal(await ledger.settledSinceCutUsd(before), 550);
});

test("a paid call booked through the runner's ledger and in the run's journal counts once against the guard, by its booking, before and after the cut proves it", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  let budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  // The run's process books the call as its kernel does, under the runner's booking id.
  let ledgerId;
  const child = { admit: async (request) => ((ledgerId = request.ledgerId), { booked: true }), settle: async () => {} };
  const paid = ledger.over(child);
  await paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 500, basis: "list price" });
  await paid.settle("call-1", 500);
  assert.equal(typeof ledgerId, "string");
  const call = (n, usd, data = {}) => [
    { id: 300 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: n, tool: "web_fetch", charged_by: "parallel", ...data } },
    { id: 301 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: n, usd } }];
  const { store } = storeOf();
  const room = (journal) => {
    const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
    reads.hand(async () => ({ heldUsd: 0 }));
    return guardRoomOf(store, "run-1", undefined, journal, reads.roomReads);
  };
  // Settled on the runner, booked in the journal, the cut behind: $500 counted once, never $1000.
  assert.equal(await room(call(1, 500, { ledgerId })), 500);
  // A call the runner's ledger never booked is the journal's alone: counted there.
  assert.equal(await room([...call(1, 500, { ledgerId }), ...call(2, 100)]), 400);
  // A number the call shares with another request keeps both: never less than what is booked.
  assert.equal(await room([...call(1, 500, { ledgerId }), ...call(1, 100)]), 0);
  // The cut counts it now, by its booking: once, in the cut's spend.
  budget = { ...budget, spentUsd: 500, ledgerCharges: { [ledgerId]: { turnId: "turn-1", micros: 500_000_000 } } };
  assert.equal(await room(call(1, 500, { ledgerId })), 500);
  // Its journal prefix proven too, beside a $100 call after it: the proof credits only what is counted here, so the $100
  // still counts (never the call's $500 taken off it).
  const key = { id: 299, conversationId: 2, kind: "agentrun.session.key", data: { key: "paid", conversation: 2 } };
  budget = { ...budget, journalThrough: { paid: { through: 1, rated: 500_000_000 } } };
  assert.equal(await room([key, ...call(1, 500, { ledgerId }), ...call(2, 100)]), 400);
});

test("a paid call booked through the runner's ledger after the room's holds read, before its journal read, counts: the room takes off only the bookings the ledger's reads named", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  // The run's process books each call as its kernel does, under the runner's booking id.
  const ids = [];
  const child = { admit: async (request) => (ids.push(request.ledgerId), { booked: true }), settle: async () => {} };
  const paid = ledger.over(child);
  await paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 500, basis: "list price" });
  await paid.settle("call-1", 500);
  const call = (n, usd, ledgerId) => [
    { id: 300 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: n, tool: "web_fetch", charged_by: "parallel", ledgerId } },
    { id: 301 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: n, usd } }];
  const journal = call(1, 500, ids[0]);
  const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
  reads.hand(async () => ({ heldUsd: 0 }));
  // Between the holds read and the journal read, a second call is admitted on the runner and booked in the journal.
  const gap = { ...reads.roomReads, openHoldsUsd: async (turn) => {
    const read = await reads.roomReads.openHoldsUsd(turn);
    await paid.admit({ id: "call-2", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 300, basis: "list price" });
    journal.push(...call(2, 300, ids[1]));
    return read;
  } };
  const { store } = storeOf();
  // The first counted once, by its booking; the second, which neither ledger read named, from the journal: never $500.
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, gap), 1000 - 500 - 300);
  assert.equal(ids.length, 2);
  // Read again, both are held or settled on the runner and named there: each counted once.
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, reads.roomReads), 1000 - 500 - 300);
});

test("a ledger read that names no bookings takes none off the journal read: a booked call counts twice, never in neither; a read that throws leaves no room", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads, roomReadsOf } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  let ledgerId;
  const child = { admit: async (request) => ((ledgerId = request.ledgerId), { booked: true }), settle: async () => {} };
  const paid = ledger.over(child);
  await paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 300, basis: "list price" });
  await paid.settle("call-1", 300);
  const journal = [
    { id: 302, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, tool: "web_fetch", charged_by: "parallel", ledgerId } },
    { id: 303, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 300 } }];
  const { store } = storeOf();
  const room = (held, settled) => {
    const reads = processRoomReads(async () => budget, held, settled);
    reads.hand(async () => ({ heldUsd: 0 }));
    return guardRoomOf(store, "run-1", undefined, journal, reads.roomReads);
  };
  // Both reads name their bookings: once.
  assert.equal(await room(() => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn)), 1000 - 300);
  // Either read names none: the journal read stays whole, the call counted twice.
  assert.equal(await room(() => ledger.heldUsd(), (turn) => ledger.settledSinceCutRead(turn)), 1000 - 300 - 300);
  assert.equal(await room(() => ledger.heldRead(), (turn) => ledger.settledSinceCutUsd(turn)), 1000 - 300 - 300);
  // An in-process claim's holds read names none either.
  const turnBudget = async () => ({ ...budget, spentUsd: 300 });
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, roomReadsOf({ paid: { capHeldUsd: () => 0 } }, turnBudget).roomReads), 1000 - 300 - 300);
  // A read of the bookings that throws: no room.
  assert.equal(await room(async () => { throw new Error("unread"); }, (turn) => ledger.settledSinceCutRead(turn)), 0);
});

test("a ledger whose row is on an earlier turn names none of its charges, even one tagged with the cut's turn: the journal keeps that request, never in neither", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const claim = await rows.claim("run-1", "runner-1", { leaseMs: 60_000 });
  // The row's turn is an earlier one, its settled that turn's; a charge carries the cut's turn.
  await rows.settings.put(runnerLedgerKey("run-1"), { epoch: 0, settled: 300_000_000, open: {}, turn: { id: "turn-0", settled: 300_000_000 }, charges: { "booking-1": { turnId: "turn-1", micros: 300_000_000 } } });
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, claim, undefined, () => {}, undefined, async () => budget);
  const settled = await ledger.settledSinceCutRead(budget);
  assert.equal(settled.usd, 0, "the cut's turn settled nothing on this row");
  assert.deepEqual([...settled.ids], [], "so it names no booking");
  const journal = [
    { id: 302, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, tool: "web_fetch", charged_by: "parallel", ledgerId: "booking-1" } },
    { id: 303, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 300 } }];
  const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
  reads.hand(async () => ({ heldUsd: 0 }));
  const { store } = storeOf();
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, reads.roomReads), 1000 - 300);
});

test("a paid call settled above its hold after the ledger's reads, before the journal's, counts at what it settled beside its hold, never at its hold alone; one the ledger counted in full is taken off once, to the micro", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  const ids = [];
  const paid = ledger.over({ admit: async (request) => (ids.push(request.ledgerId), { booked: true }), settle: async () => {} });
  await paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 300, basis: "list price" });
  const journal = [{ id: 302, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, tool: "web_fetch", charged_by: "parallel", heldUsd: 300, ledgerId: ids[0] } }];
  const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
  reads.hand(async () => ({ heldUsd: 0 }));
  // The ledger's reads see it held at $300; it settles at $450 before the journal is read.
  const late = { ...reads.roomReads, openHoldsUsd: async (turn) => {
    const read = await reads.roomReads.openHoldsUsd(turn);
    await paid.settle("call-1", 450);
    journal.push({ id: 303, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 450 } });
    return read;
  } };
  const { store } = storeOf();
  // Its $450 in the journal stays whole beside the $300 the ledger read: never $1000 - $300, the $150 counted in neither.
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, late), 1000 - 300 - 450);
  // Read again, the ledger's settled read counts it at $450, as the journal does: taken off once.
  const settled = await ledger.settledSinceCutRead(budget);
  assert.deepEqual([...settled.ids], [[ids[0], 450_000_000]]);
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, reads.roomReads), 1000 - 450);
  // A figure the journal sums a float hair past the ledger's micros (0.1 + 0.2) is the same micros: taken off once.
  await paid.admit({ id: "call-2", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 0.3, basis: "list price" });
  await paid.settle("call-2", 0.3);
  journal.push(
    { id: 304, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 2, tool: "web_fetch", charged_by: "parallel", heldUsd: 0.3, ledgerId: ids[1] } },
    { id: 305, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 2, usd: 0.1 + 0.2 } });
  assert.ok(Math.abs(await guardRoomOf(store, "run-1", undefined, journal, reads.roomReads) - (1000 - 450 - 0.3)) < 1e-9);
});

test("the ledger's reads take a call off the journal only by what they counted of it, call by call: below its hold once, above or unknown kept, never netted against another call's hold", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const { store } = storeOf();
  const request = (n, ledgerId, heldUsd) => ({ id: 300 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: n, tool: "web_fetch", charged_by: "parallel", heldUsd, ledgerId } });
  const answer = (n, usd) => ({ id: 301 + 2 * n, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: n, usd } });
  const ledgerOf = async (runId, rateOf) => {
    await queued(rows, runId);
    const ledger = runnerLedger(rows, await rows.claim(runId, "runner-1", { leaseMs: 60_000 }), undefined, () => {}, rateOf, async () => budget);
    const ids = [];
    const paid = ledger.over({ admit: async (request) => (ids.push(request.ledgerId), { booked: true }), settle: async () => {} });
    const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
    reads.hand(async () => ({ heldUsd: 0 }));
    return { ids, paid, reads };
  };
  // Two calls the ledger's reads see held, $400 and $100; before the journal is read, the first answers at $100 and the
  // second at $250. The first is taken off ($100 within the $400 counted); the second stays whole ($250 past its $100):
  // never both taken off because $350 is within the $500 held between them.
  const netted = await ledgerOf("run-1");
  await netted.paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 400, basis: "list price" });
  await netted.paid.admit({ id: "call-2", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 100, basis: "list price" });
  const journal = [request(1, netted.ids[0], 400), request(2, netted.ids[1], 100)];
  const late = { ...netted.reads.roomReads, openHoldsUsd: async (turn) => {
    const read = await netted.reads.roomReads.openHoldsUsd(turn);
    journal.push(answer(1, 100), answer(2, 250));
    return read;
  } };
  assert.equal(await guardRoomOf(store, "run-1", undefined, journal, late), 1000 - 500 - 250);
  // A call the ledger settled whose journal figure is unknown is kept, so its unknown leaves no room; known, it is taken off.
  const unknown = await ledgerOf("run-2");
  await unknown.paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 300, basis: "list price" });
  await unknown.paid.settle("call-1", 300);
  assert.equal(await guardRoomOf(store, "run-2", undefined, [request(1, unknown.ids[0]), answer(1, null)], unknown.reads.roomReads), 0);
  assert.equal(await guardRoomOf(store, "run-2", undefined, [request(1, unknown.ids[0]), answer(1, 300)], unknown.reads.roomReads), 1000 - 300);
  // On a run with rates, both sides are the host's dollars at the provider's rate: $300 at 0.5 is $150 on each, taken off
  // once (never the provider's $300 against the ledger's $150).
  const rateOf = (provider) => (provider === "parallel" ? 0.5 : 1);
  const rated = await ledgerOf("run-3", rateOf);
  await rated.paid.admit({ id: "call-1", name: "a paid call", chargedBy: "parallel", tool: "web_fetch", holdUsd: 300, basis: "list price" });
  await rated.paid.settle("call-1", 300);
  assert.equal(await guardRoomOf(store, "run-3", rateOf, [request(1, rated.ids[0], 300), answer(1, 300)], rated.reads.roomReads), 1000 - 150);
});

test("a hold-only step booked through the runner's ledger stays counted from the journal: twice while its claim keeps it, and once a later claim's ledger gives it back, never in neither", async () => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  // Settings as a claim writes them, read back across a claim change.
  const kept = new Map();
  const settings = {
    get: async (key) => kept.get(key),
    putIfAbsent: async (key, value) => (kept.has(key) || kept.set(key, structuredClone(value)), kept.get(key)),
    replaceIf: async (key, was, value) => JSON.stringify(kept.get(key)) === JSON.stringify(was) && Boolean(kept.set(key, structuredClone(value))),
  };
  const rows = { settings, commands: async () => [] };
  const budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const claim = (epoch) => ({ runId: "run-1", runner: "runner-1", epoch });
  // A browser call held at $200 on the runner (browser-cost paidStep, hold: true, as fal-batch and compute-cost hold
  // theirs), its cost written to the journal by the run's process, its settle never written.
  let ledgerId;
  const child = { admit: async (request) => ((ledgerId = request.ledgerId), { booked: true }), settle: async () => {} };
  const first = runnerLedger(rows, claim(1), undefined, () => {}, undefined, async () => budget);
  await first.over(child).admit({ id: "call-1", name: "this browser call", chargedBy: "browserbase", tool: "browser", hold: true, holdUsd: 200, basis: "its rate" });
  await first.flush(5000);
  assert.equal(typeof ledgerId, "string");
  const journal = [
    { id: 300, conversationId: 2, kind: RUNNER_RECORDS.request, data: { turn: 1, tool: "browser", charged_by: "browserbase", hold: true, ledgerId } },
    { id: 301, conversationId: 2, kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 200 } }];
  const { store } = storeOf();
  const room = (ledger) => {
    const reads = processRoomReads(async () => budget, () => ledger.heldRead(), (turn) => ledger.settledSinceCutRead(turn));
    reads.hand(async () => ({ heldUsd: 0 }));
    return guardRoomOf(store, "run-1", undefined, journal, reads.roomReads);
  };
  // Its claim keeps it: held on the runner and booked in the journal, counted twice (less room, never more).
  assert.equal(await room(first), 1000 - 200 - 200);
  // A later claim's ledger gives the hold back: the journal's $200 still counts.
  const next = runnerLedger(rows, claim(2), undefined, () => {}, undefined, async () => budget);
  assert.equal(await next.heldUsd(), 0);
  assert.equal(await room(next), 1000 - 200);
});

test("a meter that books a computer's stretch and lets its hold go while the room reads is counted at least once: holds read first, then the journal, never an audit's earlier entries", async () => {
  // The room reads the holds: a $300 stretch is booked into the journal at that moment and its hold let go.
  const ticking = () => {
    const journal = [];
    const { store } = storeOf({ journal });
    const reads = { ...claimReads(store), openHoldsUsd: async () => (journal.push(...booking(1, 300)), 0) };
    return { store, reads };
  };
  // The audit read its entries before (none booked yet): the room never takes them for its journal.
  const audit = ticking();
  assert.equal(await learningRoomOf(audit.store, "run-1", guarded, [], audit.reads), 1000 - 300);
  const own = ticking();
  assert.equal(await guardRoomOf(own.store, "run-1", undefined, undefined, own.reads), 1000 - 300);
});

test("a runner step settled between the room's held and settled reads is counted at least once: held is read first", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { processRoomReads } = await import("../dist/runner/learning-end.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const budget = { ...BUDGET, spentUsd: 200, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), undefined, () => {}, undefined, async () => budget);
  const paid = ledger.over(undefined);
  await paid.admit({ id: "decision-1", name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd: 50, basis: "Jev input" });
  // Its settle lands right after the settled read: held still counts it.
  const reads = processRoomReads(async () => budget, () => ledger.heldRead(), async (turn) => {
    const settled = await ledger.settledSinceCutRead(turn);
    await paid.settle("decision-1", 50);
    return settled;
  });
  reads.hand(async () => ({ heldUsd: 0 }));
  const { store } = storeOf();
  assert.equal(await guardRoomOf(store, "run-1", undefined, [], reads.roomReads), 1000 - 200 - 50);
});

test("on a run with a cap, the settled read counts what admission counts: the run's spend, under the same cap read", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  let budget = { ...BUDGET, spentUsd: 0, turnId: "turn-1", baselineSequence: 1, heldByFlight: {}, compute: { through: 0, turn: 0, run: 0 } };
  const ledger = runnerLedger(rows, await rows.claim("run-1", "runner-1", { leaseMs: 60_000 }), 100, () => {}, undefined, async () => budget);
  const paid = ledger.over(undefined);
  await paid.admit({ id: "decision-1", name: "Jev decision", chargedBy: "typesafe", tag: "operator_jev", holdUsd: 30, basis: "Jev input" });
  await paid.settle("decision-1", 30);
  // A later turn whose cut counts none of it: under the cap it is the run's spend still, $30; the turn's alone has none.
  budget = { ...budget, turnId: "turn-2", baselineSequence: 2 };
  assert.equal(await ledger.settledSinceCutUsd(budget), 30);
  // Admission subtracts the same $30 from the $100 cap: $70 fits, and past it is refused.
  await assert.rejects(paid.admit({ id: "step-2", name: "next step", chargedBy: "typesafe", holdUsd: 70.01, basis: "input" }), /spend_cap_reached|cap/);
  await paid.admit({ id: "step-3", name: "next step", chargedBy: "typesafe", holdUsd: 70, basis: "input" });
});

test("an admission with no turn read leaves the ledger's computer stretches as stored: nothing compacted, nothing written but its hold", async (t) => {
  const { storeOn, queued } = await import("./store-helpers.mjs");
  const { runnerLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store: rows } = await storeOn(t);
  await queued(rows, "run-1");
  const claim = await rows.claim("run-1", "runner-1", { leaseMs: 60_000 });
  const stored = { epoch: claim.epoch, settled: 300_000_000, open: {}, compute: { 1000: 100_000_000, 2000: 200_000_000, 9000: 50_000_000 } };
  await rows.settings.put(runnerLedgerKey("run-1"), stored);
  const ledger = runnerLedger(rows, claim, undefined);
  await ledger.over(undefined).admit({ id: "step-1", name: "a step", chargedBy: "parallel", holdUsd: 5, basis: "input" });
  await ledger.flush(5000);
  const row = await rows.settings.get(runnerLedgerKey("run-1"));
  assert.deepEqual(row.compute, stored.compute);
  assert.equal(row.turn, undefined);
  assert.equal(row.settled, stored.settled);
  assert.deepEqual(Object.keys(row.open), ["step-1"]);
});

test("a protected run's keyed replays share what the guard leaves, and drop as learning_bound when that is too little", async () => {
  const roomy = storeOf({ turn: { ...BUDGET, spentUsd: 400 } });
  assert.equal(await keyedCapOf({ store: roomy.store, runId: "run-1", launch: guarded, roomReads: claimReads(roomy.store) }, 6), 100);
  const spent = storeOf({ turn: { ...BUDGET, spentUsd: 1000 } });
  assert.equal(await keyedCapOf({ store: spent.store, runId: "run-1", launch: guarded, roomReads: claimReads(spent.store) }, 6), null);
  const unread = storeOf({ turn: new Error("unread") });
  assert.equal(await keyedCapOf({ store: unread.store, runId: "run-1", launch: guarded, roomReads: claimReads(unread.store) }, 6), null);
  // Bound by neither, as before: its replays carry no cap.
  assert.equal(await keyedCapOf({ store: roomy.store, runId: "run-1", launch: {}, roomReads: claimReads(roomy.store) }, 6), undefined);
  assert.equal(await keyedCapOf({ store: roomy.store, launch: guarded, roomReads: claimReads(roomy.store) }, 6), undefined);
});

test("while it learns, an uncapped protected run is admitted up to the guard, never learning's ceiling past it", () => {
  const ceiling = (cap) => learningCeilingOf(cap);
  assert.deepEqual(admissionLimit({ capUsd: () => undefined, learningCeilingUsd: ceiling }, BUDGET), { capUsd: 1000, guard: true });
  assert.deepEqual(admissionLimit({ capUsd: () => 5, learningCeilingUsd: ceiling }, BUDGET), { capUsd: learningCeilingOf(5), guard: false });
});

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_PRICE: "1,2" };
const SWITCHES = ["AGENTRUN_LIVE_USAGE_V1", "AGENTRUN_TURN_BUDGET_V1", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENTRUN_EXPERIMENTAL_CODEX_TUI"];

const { TURN_BUDGET_FLOOR } = await import("../dist/runner/presence.js");
const ADAPTERS = { tools: () => {}, gateway: () => {}, usageChanged: async () => {} };

/** The refusal a learning start with a run key and no cap gets on a server with the turn switch `on` (host-scoped unless
 *  `scoped` is false) or off (a server with every switch off takes no host scope), its request id left out. With the
 *  switch on, the server holds turn budgets (usage adapters and a runner past the floor) unless `unready`; `twin` then
 *  makes the same start host-scoped once the refusal is read, for the row to check. */
async function refusedAt(t, on, pane, { unready = false, scoped = on, status = pane === "on" ? 422 : 400, twin } = {}) {
  withEnv(t, { ...(on ? { AGENTRUN_LIVE_USAGE_V1: "1", AGENTRUN_TURN_BUDGET_V1: "1" } : {}), ...(pane === "on" ? { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" } : {}), ...GATEWAY }, SWITCHES);
  const { api, store } = await serve(t, { learning: "on", runner: false, faux: undefined, ...(on && !unready ? { usageAdapters: ADAPTERS } : {}) });
  if (on) await store.runners.put({ runner: "remote", incarnation: "remote-1", refused: null, version: TURN_BUDGET_FLOOR, slots: 1 });
  await answered(api("POST", "/agents", agent("summary", { model: "agent-model/claude-sonnet-5-5" })), 201);
  const body = { input: { content: "Summarize." }, ...(scoped ? { host_scope: SCOPE, turn_rates: { "*": 1 } } : {}), ...(pane ? { pane: "codex" } : {}), model_key: "not-a-secret-run", learning: LEARNING };
  const refused = await answered(api("POST", "/agents/summary/runs", body, { "idempotency-key": "learn" }), status);
  assert.equal((await store.runs.list({ agentId: "summary" })).length, 0, "nothing was made");
  if (twin) await twin(() => api("POST", "/agents/summary/runs", { ...body, host_scope: SCOPE, turn_rates: { "*": 1 } }, { "idempotency-key": "learn-scoped" }), store);
  const { request_id, ...error } = refused.body.error;
  assert.ok(request_id);
  return error;
}

test("a start that asks to learn with no cap gets learning_needs_cap with the turn switch off, as on main", async (t) => {
  const off = await refusedAt(t, false);
  assert.equal(off.code, "learning_needs_cap");
});

test("with the turn switch on, a start the server pins no turn budget for is refused in the same words; its host-scoped twin is held to the guard", async (t) => {
  // A host-scoped start on a switch-on server is held to a turn budget or refused as not ready, so only an unscoped one
  // goes unpinned here; the twin is the guard-bound learning run, admitted with no cap.
  const off = { code: "learning_needs_cap", message: (await import("../dist/learning-setting.js")).RUN_LEARNING_NEEDS_CAP, retryable: false };
  const twin = async (start, store) => {
    const held = await answered(start(), 202);
    assert.equal((await store.runs.launch(held.body.run_id)).body.features?.turn_budget_v1, true);
  };
  assert.deepEqual(await refusedAt(t, true, undefined, { scoped: false, twin }), off);
});

test("with the turn switch on and no usage adapters, the same start is refused as not ready before its cap is read", async (t) => {
  const refused = await refusedAt(t, true, undefined, { unready: true, status: 503 });
  assert.deepEqual([refused.code, refused.retryable, refused.details?.reason], ["unavailable", true, "turn_budget_not_ready"]);
  assert.match(refused.message, /usage adapters/);
});

test("with the pane experiment on, a pane start that asks to learn with no cap is refused on learning, never sent to add a cap", async (t) => {
  const refused = await refusedAt(t, false, "on");
  assert.deepEqual([refused.code, refused.fields?.map((f) => [f.field, f.reason])], ["input_invalid", [["learning", "not_an_option"]]]);
});

test("with the pane experiment off, the same pane start that asks to learn with no cap gets learning_needs_cap, as on main", async (t) => {
  assert.equal((await refusedAt(t, false, "off")).code, "learning_needs_cap");
});
