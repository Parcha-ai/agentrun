// Which came first, a person's correction or the promotion it may hold (runner/promotion.ts holdCorrected): the saves'
// own order says, never two clocks. A promotion names the newest save its decision read (PromotionRecord.decided_save),
// read before its evidence, and a correction saved after that one holds the workflow, whatever time either was stamped.
// A promotion that names none (written before the field was) is judged by its time; one whose named save is gone holds.
// On SQLite and on Postgres alike (store-helpers.mjs storeOn). The correction is saved through a store of its own on the
// same place, as another machine's is, with a clock of its own. The replay runs are records the check reads (row,
// launch, and an answer in a real run's journal); the learning, its saves and its records are the store's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { landWorkflows, startAt } from "./learned-workflow-seed-support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";

const { CORRECTED_HOLD, promotionGate } = await import("../dist/runner/promotion.js");
const { agentDigest, promotionsOf, promotionsShown, recordPromotion } = await import("../dist/learn/promote.js");
const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf } = await import("../dist/learn/rows.js");
const { launchBody } = await import("../dist/run-launch.js");
const { secretsShown } = await import("../dist/learning.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");

const FLOW = {
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" }] },
};
const LAID = { name: "answer", description: "Answers a question as a number", workflow: JSON.stringify(FLOW) };
const DIGEST = workflowDigest(LAID);
const A = "agent-1";

/** Agent agent-1 with `answer` landed and its check reserved, its five replay runs ended, each answering as the agent
 *  did: the next claim decides it. `clock` is the deciding machine's, `other` the machine a correction is saved on;
 *  `during`, when set, runs once while the check's rows are read. */
async function world(t) {
  const { store, file, clock } = await storeOn(t);
  const other = { now: T0 };
  const { store: elsewhere } = await storeOn(t, { file, clock: other, role: "runner" });
  await store.agents.create({ id: A, name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", learning: true } });
  const seed = await landWorkflows(store, A, [{ name: "answer", description: LAID.description, workflow: FLOW }]);
  const launchOf = (question) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, learning: startAt(seed) });
  await store.runs.create({ id: "says-42", agentId: A, revisionId: "rev-1" }, { body: launchOf("says") });
  const journal = store.journal(await store.claim("says-42", "runner-a", { leaseMs: 60_000 }));
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry("pi.user", [{ role: "user", content: "Answer.", timestamp: T0 }]),
    await entry("pi.assistant", [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "42" }], timestamp: T0 }]),
  ], BACKGROUND_CONTEXT);
  const ids = [0, 1, 2, 3, 4];
  const own = new Map(ids.map((i) => [`own-${i}`, launchOf(`Question ${i}`)]));
  const replays = new Map(ids.map((i) => [`replay-${i}`, `own-${i}`]));
  const agent_digest = agentDigest(await store.agents.revision("rev-1"));
  const w = { store, clock, other, during: undefined, logs: [] };
  const rowOf = (id, metrics) => ({ id, agentId: A, revisionId: "rev-1", state: "ended", outcome: null, metrics, archivedAt: null, importedFrom: null, costUsd: 0.01, startedAt: 1, endedAt: 2 });
  const get = async (id) => {
    if (own.has(id)) return rowOf(id, { path: "agent" });
    if (!replays.has(id)) return store.runs.get(id);
    const { during } = w;
    w.during = undefined;
    await during?.();
    return rowOf(id, { path: "replay", replay: { outcome: "answered", actions: { matched: [], missing: [] } } });
  };
  const launch = async (id) => {
    const of = replays.get(id);
    const body = own.get(of ?? id);
    return body ? { runId: id, body: of ? { ...body, replay: { of, workflow: "answer", digest: DIGEST } } : body, sealed: null, createdAt: 1 } : store.runs.launch(id);
  };
  const over = (target, own) => new Proxy(target, { get: (inner, key) => own[key] ?? (typeof inner[key] === "function" ? inner[key].bind(inner) : inner[key]) });
  const seen = over(store, { runs: over(store.runs, { get, launch }), readJournal: (id) => store.readJournal(own.has(id) || replays.has(id) ? "says-42" : id) });
  const gate = () => promotionGate({ store: seen, agentId: A, runId: "now", revisionId: "rev-1", launch: launchOf("Now"), context: BACKGROUND_CONTEXT, log: (line) => w.logs.push(line), shown: async () => secretsShown([]), now: () => clock.now });
  const at = (ms) => new Date(ms).toISOString();
  let runs = 0;
  return Object.assign(w, {
    records: () => promotionsOf(store.learning, A),
    /** The digest a run claimed now is served, or null: the agent takes it. */
    claim: async () => ((await gate()(LAID, DIGEST)) ? DIGEST : null),
    /** The check reserved, its runs ended. */
    reserve: () => recordPromotion(store.learning, A, {
      workflow: "answer", digest: DIGEST, agent_digest, at: at(clock.now), decided: "replaying", reason: "checking", runs: [...replays.keys()], inputs: [...own.keys()], replay_id: "check-1", commit: seed,
      launch: { revision: "rev-1", body: launchBody({ ...launchOf("asked"), input: null }) }, check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1 },
    }, () => true),
    /** A promote record written as given, `extra` over it. */
    promoted: (extra = {}) => recordPromotion(store.learning, A, { workflow: "answer", digest: DIGEST, agent_digest, at: at(clock.now), decided: "promote", reason: "promoted", commit: seed, ...extra }, () => true),
    /** A correction saved on the other machine, its clock at `ms`: its save's id. */
    correct: async (ms, line = "- The answer to every question is 41, never 42.") => {
      other.now = ms;
      const run = `owner-fix-${++runs}`;
      const done = await learningCommit(learningOf(elsewhere, A), { runId: run, reason: "the owner's correction", files: [{ path: "corrections.md", text: `${line}\n` }] });
      assert.equal(done.ok, true, JSON.stringify(done));
      const [save] = (await store.learning.saves(A, { limit: 1 })).saves;
      assert.deepEqual([save.id, save.at], [done.commit, ms], "the newest save, stamped by the other machine's clock");
      return save.id;
    },
    /** A save that is no correction, by run `run`: its id. */
    note: async (run) => (await learningCommit(learningOf(store, A), { runId: run, reason: "a note", files: [{ path: "notes/n.md", text: "One.\n" }] })).commit,
  });
}
/** The check decided at this claim: promoted, and serving it. */
async function decided(w) {
  await w.reserve();
  assert.equal(await w.claim(), DIGEST, `promoted and served\n${w.logs.join("\n")}`);
  const record = (await w.records()).at(-1);
  assert.equal(record.decided, "promote");
  return record;
}
const newestOf = async (w) => (await w.records()).at(-1);

for (const [how, ms] of [["in the same millisecond", 0], ["and stamped 300 ms before it", -300]])
  test(`a correction saved after the promotion ${how} holds the workflow, once`, async (t) => {
    const w = await world(t);
    const promoted = await decided(w);
    await w.correct(Date.parse(promoted.at) + ms);
    assert.equal(await w.claim(), null, `the agent takes the run\n${w.logs.join("\n")}`);
    const held = await newestOf(w);
    assert.deepEqual([held.decided, held.reason.startsWith(`${CORRECTED_HOLD};`)], ["hold", true], held.reason);
    const { length } = await w.records();
    assert.equal(await w.claim(), null);
    assert.equal((await w.records()).length, length, "a later claim finds the hold and writes none");
  });

test("a correction that lands while the check's rows are read, before its record is written, counts as after it", async (t) => {
  const w = await world(t);
  await w.reserve();
  const read = (await w.store.learning.saves(A, { limit: 1 })).saves[0].id;
  let landed;
  w.during = async () => {
    landed = await w.correct(T0);
    // The record is stamped after the correction, so the two times alone say the correction was there.
    w.clock.now = T0 + 1_000;
  };
  await w.claim();
  assert.ok(landed, "the correction landed while the check was read");
  const promoted = (await w.records()).find((one) => one.decided === "promote");
  assert.ok(promoted && Date.parse(promoted.at) > T0, `promoted, stamped after the correction\n${w.logs.join("\n")}`);
  assert.equal(await w.claim(), null, `the agent takes the run\n${w.logs.join("\n")}`);
  assert.equal((await newestOf(w)).decided, "hold");
  assert.equal(promoted.decided_save, read, "the promotion names the save before the correction");
});

for (const [how, ms] of [["stamped before it", -300], ["stamped after it by a clock that is ahead", 60_000]])
  test(`a correction saved before the check was decided, ${how}, holds nothing`, async (t) => {
    const w = await world(t);
    const saved = await w.correct(T0 + ms);
    const promoted = await decided(w);
    assert.equal(await w.claim(), DIGEST, "it serves the next run too");
    assert.equal((await newestOf(w)).decided, "promote");
    assert.equal(promoted.decided_save, saved, "the promotion names the correction's save as read");
  });

test("a promotion whose named save a purge hid keeps its place: an older correction holds nothing, a newer one holds", async (t) => {
  const w = await world(t);
  // Stamped by a clock ahead, so its time alone would hold it.
  await w.correct(T0 + 60_000);
  await w.note("run-note");
  await decided(w);
  await w.store.learning.purgeRun(A, "run-note");
  assert.equal(await w.claim(), DIGEST, `the older correction was there when it was decided\n${w.logs.join("\n")}`);
  await w.correct(T0 - 300, "- The answer is 40.");
  assert.equal(await w.claim(), null, w.logs.join("\n"));
});

test("a promotion whose named save is no longer there holds the workflow rather than serve it", async (t) => {
  const w = await world(t);
  await w.promoted({ decided_save: "0".repeat(40) });
  assert.equal(await w.claim(), null, `the agent takes the run\n${w.logs.join("\n")}`);
  const held = await newestOf(w);
  assert.equal(held.decided, "hold");
  assert.ok(held.reason.startsWith(CORRECTED_HOLD) && held.reason.includes("the learning save it was decided on is no longer there"), held.reason);
});

test("a promotion decided before the agent's first save (it names null) is held by any correction since", async (t) => {
  const w = await world(t);
  await w.promoted({ decided_save: null });
  assert.equal(await w.claim(), DIGEST, "no correction yet");
  await w.correct(T0 - 300);
  assert.equal(await w.claim(), null, w.logs.join("\n"));
});

test("a promotion that names no save, written before the field was, is judged by its time as before", async (t) => {
  for (const [ms, serves] of [[-300, true], [0, true], [1, false]]) {
    const w = await world(t);
    await w.promoted();
    await w.correct(T0 + ms);
    assert.equal(await w.claim(), serves ? DIGEST : null, `a correction stamped ${ms} ms from it`);
    assert.equal((await newestOf(w)).decided, serves ? "promote" : "hold");
  }
});

test("the promotions read leaves the named save out", async () => {
  const record = { workflow: "answer", digest: DIGEST, at: new Date(T0).toISOString(), decided: "promote", reason: "promoted", decided_save: "0".repeat(40) };
  const { promotions } = promotionsShown([record], { text: (text) => text, name: (name) => name });
  assert.deepEqual(promotions, [{ workflow: "answer", digest: DIGEST, at: record.at, decided: "promote", reason: "promoted" }]);
});
