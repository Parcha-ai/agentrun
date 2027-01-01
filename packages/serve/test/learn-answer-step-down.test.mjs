// An opt-in step-down of a learned workflow's answering step (learning-setting.ts answer_step_down, off by default). Off,
// nothing changes: a compile writes the answer on the agent's model (learn/check.ts answerTierProblems) and the promoted
// revision serves as it was checked. On, once a revision is promoted and serving an auditable run of an agent whose fast
// tier is a model of its own, the claim derives the same workflow with its answering step on the fast tier (learn/
// step-down.ts stepDownText) as the agent's newest revision. That revision is checked as a promotion is, at the same bar,
// on the agent's own answers alone: never a run a workflow answered, nor one the agent answered through any revision of
// the workflow (it would agree with itself), unless its grade gives the known answer (runner/promotion.ts checkInputs).
// While it is checked, and once it is held, the revision it stepped down from serves (learn/promote.ts championOf), never
// the agent; its hold asks no recompile and it is not tried again for that revision. Promoted, it serves only runs that
// can be audited, every one of its first STEP_DOWN_AUDITED served runs is audited, and one disagreement among them holds
// it (runner/audit.ts). A run's receipt says when it served, was checked or fell back.
import { agentDigest } from "../dist/learn/promote.js";
import assert from "node:assert/strict";
import { storeOn } from "./store-helpers.mjs";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { putPromotions } from "./learned-workflow-seed-support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { agent, serve } from "./support.mjs";

const ctx = BACKGROUND_CONTEXT;
const setting = await import("../dist/learning-setting.js");
const { compileExample, heldNamesOf } = await import("../dist/learn/compile.js");
const { answerTierProblems } = await import("../dist/learn/check.js");
const stepDown = await import("../dist/learn/step-down.js").catch(() => ({}));
const { auditDrawn } = await import("../dist/learn/audit.js");
const { championOf, promotionsOf, putGrade, recordPromotion } = await import("../dist/learn/promote.js");
const { claimPromotion, decideCheck, promotionGate } = await import("../dist/runner/promotion.js");
const { gradeRow, startAudit } = await import("../dist/runner/audit.js");
const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf, readView, readLearning } = await import("../dist/learn/rows.js");
const { secretsShown, seedOf } = await import("../dist/learning.js");
const { workflowsAt } = await import("../dist/runner/learning-seed.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");

const CALLER = "token:default";
const NAME = "licence-check";
const JSON_PATH = `workflows/${NAME}/workflow.json`;
const README = `---\nname: ${NAME}\ndescription: Says which licence a request names\n---\n`;
/** The promoted revision: the compile's own shape, legwork on the fast tier and the answer on the agent's model. */
const P = JSON.stringify(compileExample(false), null, 2);
const P_DIGEST = workflowDigest({ workflow: P });
const ON = { serve_after: 4, answer_step_down: true };
const AGENT_MODEL = { provider: "anthropic", modelId: "claude-opus-5.5" };
const FAST = "claude-haiku-5.5";
const LEARNING = { seed: "s", section: "" };
/** A run started over the API, on the agent's model: one its audit can rebuild. */
const AUDITABLE = { input: { content: "Is it MIT?" }, title: "t", place: { mode: "runner" }, caller: CALLER, learning: LEARNING, model: AGENT_MODEL };
const BAR = { compile_after: 4, agree_min: 0.8, alone_min: 0.7, attempt: 1 };
const iso = (ms) => new Date(ms).toISOString();

/** Settings in memory, with the compare-and-set writes learning-work.ts makes. */
function memorySettings() {
  const kv = new Map();
  return {
    get: async (key) => (kv.has(key) ? structuredClone(kv.get(key)) : undefined),
    put: async (key, value) => void kv.set(key, structuredClone(value)),
    putIfAbsent: async (key, value) => (kv.has(key) ? kv.get(key) : (kv.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => (JSON.stringify(kv.get(key)) === JSON.stringify(was) ? (kv.set(key, structuredClone(value)), true) : false),
  };
}

/** Agent `a` (its definition's `learning` and `tools`) on a store of its own: its learning rows real (saves, versions, the
 *  records' digest check), with P landed by run `run-compile`'s merge; its runs in memory, `runs` completed runs of its
 *  own (own-0 is the oldest) on inputs P takes, each with its `calls` (metrics.workflow_calls) and `paths`, each graded
 *  as `grades` says (none: ungraded). */
async function worldOf(t, { learning = ON, tools = ["web_fetch"], runs = 4, calls = {}, paths = {}, grades = {} } = {}) {
  const { store: db, dir } = await storeOn(t);
  await db.agents.create({ id: "a", name: "Learns" }, { id: "rev", kind: "agentic", body: { instructions: "Answer.", tools, learning } });
  await seedOf(dir, db, "a");
  const landed = await learningCommit(learningOf(db, "a"), { runId: "run-compile", reason: "compiled", files: [{ path: JSON_PATH, text: P }, { path: `workflows/${NAME}/README.md`, text: README }] });
  assert.equal(landed.ok, true, JSON.stringify(landed));
  const rows = new Map();
  const launches = new Map();
  const created = [];
  for (let i = 0; i < runs; i++) {
    const id = `own-${i}`;
    rows.set(id, { id, revisionId: "rev", state: "ended", startedAt: 1_000 + i, metrics: { path: paths[id] ?? "agent", ...(calls[id] ? { workflow_calls: calls[id] } : {}) }, archivedAt: null, disk: null });
    launches.set(id, { ...AUDITABLE, input: { content: `Request ${i}` }, title: `Request ${i}` });
    if (grades[id]) await putGrade(db.learning, "a", { run: id, source: "eval", at: `t${i}`, path: "agent", ...grades[id] });
  }
  const store = {
    learning: db.learning,
    agents: db.agents,
    settings: memorySettings(),
    runs: {
      get: async (id) => (rows.has(id) ? { agentId: "a", outcome: null, importedFrom: null, revisionId: "rev", ...rows.get(id) } : undefined),
      list: async ({ agentId, state, archived, limit } = {}) => [...rows.values()].reverse().map((row) => ({ agentId: "a", outcome: null, importedFrom: null, ...row }))
        .filter((row) => (agentId === undefined || row.agentId === agentId) && (state === undefined || row.state === state) && (archived === undefined || ((row.archivedAt ?? null) !== null) === archived)).slice(0, limit),
      launch: async (id) => (launches.has(id) ? { runId: id, body: launchBody(launches.get(id)), sealed: null } : Promise.reject(new Error(`no run ${id}`))),
      create: async (row, launch) => {
        created.push(row.id);
        rows.set(row.id, { id: row.id, state: "queued", startedAt: Date.now(), metrics: null, archivedAt: null, disk: null });
        if (launch) launches.set(row.id, readLaunchBody(launch.body));
        return { id: row.id };
      },
      seededBefore: async () => [],
    },
    runOfOrigin: async () => undefined,
    // No team, and no message that gave a run anything (given-place.ts).
    triggers: { all: async () => [] },
    commands: async () => [],
    command: async (runId, command) => ({ id: `c-${runId}`, runId, ...command }),
  };
  const shown = async () => secretsShown([]);
  const logs = [];
  const main = async () => (await readView(learningOf(db, "a")))?.main;
  const text = async () => readLearning(learningOf(db, "a"), ({ text: at }) => at(JSON_PATH));
  /** The workflows a run seeded now lays (the agent's newest save). */
  const laid = async () => workflowsAt({ store, agentId: "a", shown }, await main());
  /** P's promotion, as its check writes it: at the save that landed it. */
  const agent_digest = agentDigest(await db.agents.revision("rev"));
  const promote = async (at = 1_000) => assert.equal((await recordPromotion(db.learning, "a", { workflow: NAME, digest: P_DIGEST, agent_digest, at: iso(at), decided: "promote", reason: "checked on 4 of the agent's inputs: promoted", commit: landed.commit, check: { ...BAR, n: 4, agreed: 4, alone: 4, agent_agreed: 4, joint: true, of: [] } }, () => true)).won, true);
  /** The claim's gate, as a run's claim makes it (runner/learned-first.ts), for `launch`, the host's fast model `fastModel`. */
  const gateOf = (launch = AUDITABLE, extra = { fastModel: FAST }) => promotionGate(claimPromotion({ store, agentId: "a", runId: "now", revisionId: "rev", launch, context: ctx, log: (line) => logs.push(line), shown, ...extra }));
  /** The claim's choice on the workflow its seed lays now. */
  const claim = async (launch, extra) => {
    const [flow] = await laid();
    return (await gateOf(launch, extra)(flow, workflowDigest(flow)))?.workflow;
  };
  const saves = async () => (await db.learning.saves("a", { limit: 50 })).saves.length;
  return { db, rows, agent_digest, store, logs, created, main, text, laid, promote, gateOf, claim, saves, landed, records: () => promotionsOf(db.learning, "a") };
}

const S = typeof stepDown.stepDownText === "function" ? stepDown.stepDownText(P) : undefined;
const S_DIGEST = S === undefined ? "no-step-down" : workflowDigest({ workflow: S });
/** A run's call of the workflow at `digest`: the agent's call of an unchecked draft by default (`draft`), whose answer
 *  alone makes the run the agent's own (learn/compile.ts agentRun). */
const called = (digest, { caller = "agent", outcome = "answered", draft = caller === "agent" } = {}) => [{ workflow: NAME, digest, caller, outcome, usd: 0.001, ...(draft ? { draft: true } : {}) }];

test("learning takes answer_step_down, true or false, and it is off unless set", () => {
  for (const ok of [{ answer_step_down: true }, { answer_step_down: false }, { serve_after: 4, answer_step_down: true }]) assert.equal(setting.learningSettingIssue(ok), undefined, JSON.stringify(ok));
  assert.match(setting.learningSettingIssue({ answer_step_down: "yes" }) ?? "", /learning\.answer_step_down is true or false/);
  assert.deepEqual([true, false, {}, { answer_step_down: false }, { answer_step_down: true }].map((one) => setting.answerStepDownOf?.(one)), [false, false, false, false, true]);
});

test("the step-down is the same workflow with its answering step on the fast tier: the legwork as it was, nothing to step down none", () => {
  assert.equal(typeof S, "string", "a promoted revision with its answer on the agent's model steps down");
  assert.deepEqual(answerTierProblems(JSON.parse(P)), [], "the compile's shape: the answer on the agent's model");
  assert.equal(answerTierProblems(JSON.parse(S)).length, 1, "the step-down's answering step is on the fast tier");
  const before = JSON.parse(P).root.steps;
  const after = JSON.parse(S).root.steps;
  assert.deepEqual(after.map((one) => one.tier), before.map((one) => (one.label === "answer" ? "fast" : one.tier)), "only the answering step moved");
  assert.deepEqual(after.map(({ tier: _, ...rest }) => rest), before.map(({ tier: _, ...rest }) => rest), "nothing else changed");
  assert.equal(stepDown.stepDownText(S), undefined, "a revision already answering on the fast tier has nothing to step down");
  assert.equal(stepDown.stepDownText("{ not json"), undefined);
});

test("off (left out, or false), a promoted revision serves as it was checked and the agent's learning is untouched", async (t) => {
  const seen = [];
  for (const learning of [{ serve_after: 4 }, { serve_after: 4, answer_step_down: false }]) {
    const w = await worldOf(t, { learning });
    await w.promote();
    const [main, records] = [await w.main(), await w.records()];
    const served = await w.claim();
    assert.equal(served?.workflow, P, "the promoted revision serves");
    assert.equal(await w.main(), main, "no save is made");
    assert.deepEqual(await w.records(), records, "no record is written");
    seen.push(w.logs);
  }
  assert.deepEqual(seen[0], seen[1], "left out and false say the same");
});

test("on, a promoted revision serving an auditable run steps down once: its fast-answer revision is the agent's newest, and the claim still serves the promoted one", async (t) => {
  const w = await worldOf(t);
  await w.promote();
  const saves = await w.saves();
  assert.equal((await w.claim())?.workflow, P, "this claim serves the promoted revision");
  assert.equal(await w.text(), S, `the newest save holds the fast-answer revision\n${w.logs.join("\n")}`);
  assert.equal(await w.saves(), saves + 1);
  const save = (await w.db.learning.saves("a", { limit: 1 })).saves[0];
  assert.deepEqual(save.by, { run: "run-compile" }, "written as the promoted revision's own run's text: its purge takes both");
  // The next claim lays it: being checked, the promoted revision serves meanwhile, and nothing steps down again.
  assert.equal((await w.claim())?.workflow, P, `while it is checked the promoted revision serves\n${w.logs.join("\n")}`);
  assert.equal(await w.saves(), saves + 1, "stepped down once");
});

test("never before a revision is promoted: one being checked, held or never decided steps down nothing", async (t) => {
  for (const decided of [undefined, "replaying", "hold"]) {
    const w = await worldOf(t);
    if (decided) await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: P_DIGEST, at: iso(1_000), decided, reason: decided, commit: w.landed.commit, check: { ...BAR, n: 4, agreed: 1, alone: 4 } }, () => true);
    const main = await w.main();
    await w.claim();
    assert.equal(await w.text(), P, `${decided ?? "no record"}: nothing stepped down\n${w.logs.join("\n")}`);
    assert.equal(await w.main(), main);
  }
});

test("a no-op where the fast tier is the agent's own model: no fast model set, or the same one", async (t) => {
  for (const extra of [{}, { fastModel: undefined }, { fastModel: "claude-opus-5.5" }, { fastModel: "anthropic/claude-opus-5.5" }]) {
    const w = await worldOf(t);
    await w.promote();
    const main = await w.main();
    assert.equal((await w.claim(AUDITABLE, extra))?.workflow, P);
    assert.equal(await w.main(), main, `${JSON.stringify(extra)}: nothing cheaper to step down to\n${w.logs.join("\n")}`);
  }
});

test("never where audits can't run: an agent that can call a tool that writes, a triggered run, a run handed files", async (t) => {
  const cases = [
    [{ tools: ["web_fetch", "bash"] }, AUDITABLE, /audits off/],
    [{}, { ...AUDITABLE, trigger: { id: "trg-1", kind: "webhook" } }, /audit/],
    [{}, { ...AUDITABLE, files: [{ name: "a.txt", path: "a.txt", bytes: 1 }] }, /audit/],
  ];
  for (const [options, launch, said] of cases) {
    const w = await worldOf(t, options);
    await w.promote();
    const main = await w.main();
    assert.equal((await w.claim(launch))?.workflow, P);
    assert.equal(await w.main(), main, `${JSON.stringify(options)} ${JSON.stringify(launch.trigger ?? launch.files)}: nothing stepped down\n${w.logs.join("\n")}`);
    assert.ok(w.logs.some((line) => line.includes("answer_step_down") && said.test(line)), w.logs.join("\n"));
  }
});

test("the fast-answer revision is checked as a promotion is, on the agent's own answers alone: never a run a workflow answered or one answered through any revision of it, unless graded", async (t) => {
  const w = await worldOf(t, {
    runs: 7,
    learning: { ...ON, serve_after: 6 },
    // own-1: the agent called the revision it steps down from, as its unchecked draft, and kept its answer (ungraded): it
    // would agree with itself, out. own-2: the same, graded right: in. own-3: the agent's call handed back, its own
    // answer: in. own-4: the platform served it: never the agent's own.
    calls: { "own-1": called(P_DIGEST), "own-2": called(P_DIGEST), "own-3": called(P_DIGEST, { outcome: "handed_back" }), "own-4": called(P_DIGEST, { caller: "platform" }) },
    paths: { "own-1": "workflow", "own-2": "workflow", "own-3": "handed_back", "own-4": "workflow" },
    grades: { "own-2": { correct: true } },
  });
  await w.promote();
  await w.claim();
  assert.equal(await w.text(), S, w.logs.join("\n"));
  assert.equal((await w.claim())?.workflow, P, "the promoted revision serves while it is checked");
  const record = (await w.records()).findLast((one) => one.digest === S_DIGEST);
  assert.equal(record?.decided, "replaying", w.logs.join("\n"));
  assert.deepEqual(record.step_down, { from: P_DIGEST });
  assert.deepEqual({ ...record.check }, { ...BAR, compile_after: 6 }, "the same bar a promotion's check has");
  assert.deepEqual([...record.inputs].sort(), ["own-0", "own-2", "own-3", "own-5", "own-6"]);
});

test("held at its check, the promoted revision keeps serving, no recompile is asked, the folder goes back to it, and it is not stepped down again", async (t) => {
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  const derived = await w.main();
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, at: iso(2_000), decided: "hold", reason: "held", commit: derived, step_down: { from: P_DIGEST }, check: { ...BAR, n: 4, agreed: 2, alone: 4 } }, () => true);
  const records = await w.records();
  assert.equal(championOf(records, NAME)?.digest, P_DIGEST, "its champion stays the promoted revision");
  assert.equal(heldNamesOf(records).has(NAME), false, "a held step-down asks no recompile");
  assert.equal((await w.claim())?.workflow, P, `the promoted revision serves, not the agent\n${w.logs.join("\n")}`);
  assert.equal(await w.text(), P, "the folder goes back to the revision that serves");
  const saves = await w.saves();
  assert.equal((await w.claim())?.workflow, P);
  assert.equal(await w.saves(), saves, "not tried again for this revision");
});

test("promoted, then held by its audits, the revision it stepped down from serves again, not the agent", async (t) => {
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  const derived = await w.main();
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, agent_digest: w.agent_digest, at: iso(2_000), decided: "promote", reason: "promoted", commit: derived, step_down: { from: P_DIGEST }, check: { ...BAR, n: 4, agreed: 4, alone: 4 } }, () => true);
  assert.equal(championOf(await w.records(), NAME)?.digest, S_DIGEST, "promoted, it is the champion");
  assert.equal((await w.claim())?.workflow, S, "it serves an auditable run");
  assert.equal((await w.claim({ ...AUDITABLE, trigger: { id: "trg-1", kind: "webhook" } }))?.workflow, P, `a run its audit can't rebuild gets the revision on the agent's model\n${w.logs.join("\n")}`);
  // The audit's hold: a record that names no step-down keeps its digest's.
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, at: iso(3_000), decided: "hold", reason: "held: its audits disagreed", commit: derived, audit: { window: 10, disagree: 1, rows: 1, disagreements: [] } }, () => true);
  const records = await w.records();
  assert.deepEqual(records.at(-1).step_down, { from: P_DIGEST }, "a later record of its digest keeps its step-down");
  assert.equal(championOf(records, NAME)?.digest, P_DIGEST, "the revision it stepped down from is the champion again");
  assert.equal(heldNamesOf(records).has(NAME), false, "no recompile");
  assert.equal((await w.claim())?.workflow, P, w.logs.join("\n"));
});

test("its check promotes it only while the revision it stepped down from serves, and a hold says that revision serves, not a recompile", async (t) => {
  const rows = (agent) => [0, 1, 2, 3].map((i) => ({ of: `own-${i}`, input: `Request ${i}`, agent, outcome: "answered", answer: `{"verdict":"permissive"}` }));
  const readOf = (agent) => ({ rows: rows(agent), cost: 0.01, outcomes: { answered: 4, handed_back: 0, failed: 0, skipped_write: 0 }, unstarted: 0 });
  const decideOn = async (w, agent) => decideCheck({ store: w.store, agentId: "a", log: () => {}, shown: async () => secretsShown([]) }, NAME, S_DIGEST, BAR, readOf(agent), () => true, { step_down: { from: P_DIGEST }, commit: await w.main() });
  {
    const w = await worldOf(t);
    await w.promote();
    await w.claim();
    const decided = await decideOn(w, `{"verdict":"permissive"}`);
    assert.equal(decided.record?.decided, "promote", decided.record?.reason);
    assert.deepEqual(decided.record.step_down, { from: P_DIGEST });
  }
  {
    const w = await worldOf(t);
    await w.promote();
    await w.claim();
    const decided = await decideOn(w, `{"verdict":"copyleft"}`);
    assert.equal(decided.record?.decided, "hold", decided.record?.reason);
    assert.doesNotMatch(decided.record.reason, /recompiles/);
    assert.match(decided.record.reason, /answers on the agent's model serves/);
    assert.equal(decided.record.check?.stopped, undefined, "never a stop");
  }
  {
    // The revision it stepped down from held since (a correction, say): never promoted over it.
    const w = await worldOf(t);
    await w.promote();
    await w.claim();
    await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: P_DIGEST, at: iso(Date.now()), decided: "hold", reason: "a correction merged after it was promoted", commit: w.landed.commit }, () => true);
    const decided = await decideOn(w, `{"verdict":"permissive"}`);
    assert.equal(decided.record?.decided, "hold", decided.record?.reason);
    assert.match(decided.record.reason, /no longer serves/);
  }
});

/** A run `id` that `digest` served, ended (its row and launch in the world's store). */
function servedRun(w, id, digest) {
  return { id, agentId: "a", revisionId: "rev", state: "ended", outcome: "completed", startedAt: Date.now(), archivedAt: null, disk: null, costUsd: 0.001, metrics: { path: "workflow", workflow: NAME, workflow_digest: digest } };
}

test("its audits: every one of its first served runs is drawn, and one disagreement among them holds it; the promoted revision's own bar is as before", async (t) => {
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  const derived = await w.main();
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, agent_digest: w.agent_digest, at: iso(2_000), decided: "promote", reason: "promoted", commit: derived, step_down: { from: P_DIGEST }, check: { ...BAR, n: 4, agreed: 4, alone: 4 } }, () => true);
  // A run id the default 1 in 10 never draws.
  const id = Array.from({ length: 50 }, (_, i) => `served-${i}`).find((one) => !auditDrawn(one, 10));
  const auditDeps = { store: w.store, agentId: "a", revisionId: "rev", context: ctx, shown: async () => secretsShown([]), log: (line) => w.logs.push(line) };
  const rows = new Map();
  const runs = { ...w.store.runs, get: async (one) => rows.get(one) ?? (await w.store.runs.get(one)) };
  rows.set(id, servedRun(w, id, S_DIGEST));
  await startAudit({ ...auditDeps, store: { ...w.store, runs }, runId: id, launch: AUDITABLE }, { name: NAME, digest: S_DIGEST });
  assert.ok(w.created.includes(`audit.${id}`), `its first served runs are each audited\n${w.logs.join("\n")}`);
  // One disagreement holds it, and the revision it stepped down from serves again.
  await gradeRow({ ...auditDeps, store: { ...w.store, runs } }, servedRun(w, id, S_DIGEST), false);
  const records = await w.records();
  assert.equal(records.at(-1).digest, S_DIGEST);
  assert.equal(records.at(-1).decided, "hold", JSON.stringify(records.at(-1)));
  assert.equal(championOf(records, NAME)?.digest, P_DIGEST);
  // The same on the promoted revision itself: one in ten, and one disagreement is under its hold_disagree.
  const other = Array.from({ length: 50 }, (_, i) => `p-served-${i}`).find((one) => !auditDrawn(one, 10));
  rows.set(other, servedRun(w, other, P_DIGEST));
  await startAudit({ ...auditDeps, store: { ...w.store, runs }, runId: other, launch: AUDITABLE }, { name: NAME, digest: P_DIGEST });
  assert.equal(w.created.includes(`audit.${other}`), false, "the promoted revision's draw is as before");
  await gradeRow({ ...auditDeps, store: { ...w.store, runs } }, servedRun(w, other, P_DIGEST), false);
  assert.deepEqual([(await w.records()).at(-1).digest, (await w.records()).at(-1).decided], [S_DIGEST, "hold"], "nothing new written for the promoted revision");
  assert.equal(championOf(await w.records(), NAME)?.digest, P_DIGEST, "one disagreement is under its own bar");
});

test("its first served runs are the ones its audits began on: a disagreement on one of them holds it however late its row lands", async (t) => {
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, agent_digest: w.agent_digest, at: iso(2_000), decided: "promote", reason: "promoted", commit: await w.main(), step_down: { from: P_DIGEST }, check: { ...BAR, n: 4, agreed: 4, alone: 4 } }, () => true);
  const auditDeps = { store: w.store, agentId: "a", revisionId: "rev", context: ctx, shown: async () => secretsShown([]), log: (line) => w.logs.push(line) };
  const rows = new Map();
  const store = { ...w.store, runs: { ...w.store.runs, get: async (one) => rows.get(one) ?? (await w.store.runs.get(one)) } };
  const ids = Array.from({ length: 11 }, (_, i) => `slow-${i}`);
  for (const id of ids) {
    rows.set(id, servedRun(w, id, S_DIGEST));
    await startAudit({ ...auditDeps, store, runId: id, launch: AUDITABLE }, { name: NAME, digest: S_DIGEST });
  }
  // The first served run's verdict lands last: ten others agree first.
  for (const id of ids.slice(1)) await gradeRow({ ...auditDeps, store }, servedRun(w, id, S_DIGEST), true);
  assert.equal((await w.records()).at(-1).decided, "promote", "ten agreeing rows hold nothing");
  await gradeRow({ ...auditDeps, store }, servedRun(w, ids[0], S_DIGEST), false);
  const records = await w.records();
  assert.deepEqual([records.at(-1).digest, records.at(-1).decided], [S_DIGEST, "hold"], `${JSON.stringify(records.at(-1))}\n${w.logs.join("\n")}`);
  assert.equal(championOf(records, NAME)?.digest, P_DIGEST);
});

test("its owner can't replay a fast-answer revision: it is checked only at a claim, and once held it is not checked again", async (t) => {
  const { askReplay } = await import("../dist/runner/promotion.js");
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  const ask = { store: w.store, agentId: "a", context: ctx, log: (line) => w.logs.push(line), shown: async () => secretsShown([]), launchOf: async () => assert.fail("nothing is launched") };
  await assert.rejects(askReplay(ask, NAME, S_DIGEST, "held"), (error) => error.kind === "conflict" && /fast-answer revision of/.test(error.message), "written, before any record");
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, at: iso(2_000), decided: "hold", reason: "held", commit: await w.main(), step_down: { from: P_DIGEST } }, () => true);
  await assert.rejects(askReplay(ask, NAME, S_DIGEST, "held"), (error) => error.kind === "conflict" && /fast-answer revision of/.test(error.message), "held");
  assert.equal((await w.records()).filter((one) => one.digest === S_DIGEST && one.decided === "replaying").length, 0, "nothing reserved");
});

test("a run's receipt says, only when opted in, that its fast-answer revision served, is being checked, or fell back", async (t) => {
  const DIGEST = "d".repeat(16);
  const FASTER = "f".repeat(16);
  const learns = { input: { content: "Is it MIT?" }, title: "t", place: { mode: "runner" }, caller: "key:receipt-test", learning: { seed: "a".repeat(40), section: "", workflows: ["answer"] } };
  const served = (digest) => ({ path: "workflow", workflow: "answer", workflow_digest: digest, workflow_calls: [{ workflow: "answer", digest, caller: "platform", outcome: "answered", usd: 0.001 }], first_choice: "served" });
  for (const learning of [{ answer_step_down: true }, { serve_after: 20 }]) {
    const server = await serve(t, { learning: "on", runner: false });
    const { api, store, baseUrl } = server;
    assert.equal((await api("POST", "/agents", agent("source", { learning }))).status, 201);
    const revisionId = (await store.agents.get("source")).currentRevision;
    const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
    const end = async (id, metrics) => {
      await store.runs.create({ id, agentId: "source", revisionId }, { body: learns });
      const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
      await store.runs.update(claim, { state: "ended", costUsd: 0.001, metrics });
      await new Promise((resolve) => setTimeout(resolve, 3));
    };
    const receipt = async (id) => {
      const { status, body } = await api("GET", `/runs/${id}`);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(schemaProblems(doc, doc.paths["/runs/{run_id}"].get.responses["200"].content["application/json"].schema, body), [], JSON.stringify(body));
      return body.learning_receipt;
    };
    const promoted = { workflow: "answer", digest: DIGEST, at: iso(1_000), decided: "promote", reason: "promoted" };
    const stepped = (decided, at) => ({ workflow: "answer", digest: FASTER, at: iso(at), decided, reason: decided, step_down: { from: DIGEST } });
    const opted = learning.answer_step_down === true;
    const said = (receiptOf) => receiptOf.items.filter((one) => one.kind === "answer_step_down");
    // Checking: the promoted revision serves.
    await putPromotions(store, "source", [promoted, stepped("replaying", 2_000)]);
    await end("checking", served(DIGEST));
    const checking = await receipt("checking");
    assert.deepEqual(said(checking), opted ? [{ kind: "answer_step_down", workflow: "answer", state: "checking" }] : [], JSON.stringify(checking));
    if (opted) assert.match(checking.text, /A fast-answer revision of my workflow `answer` is being checked against my own answers\./);
    // Served by it.
    await putPromotions(store, "source", [promoted, stepped("replaying", 2_000), stepped("promote", 3_000)]);
    await end("fast", served(FASTER));
    const fast = await receipt("fast");
    assert.deepEqual(said(fast), opted ? [{ kind: "answer_step_down", workflow: "answer", state: "served" }] : [], JSON.stringify(fast));
    if (opted) assert.match(fast.text, /Its answer ran on the fast model, a step-down its check and audits hold to my own answers\./);
    // Fell back: held, the revision on the agent's model serves.
    await putPromotions(store, "source", [promoted, stepped("replaying", 2_000), stepped("promote", 3_000), stepped("hold", 4_000)]);
    await end("back", served(DIGEST));
    const back = await receipt("back");
    assert.deepEqual(said(back), opted ? [{ kind: "answer_step_down", workflow: "answer", state: "fell_back" }] : [], JSON.stringify(back));
    if (opted) assert.match(back.text, /The fast-answer revision of my workflow `answer` is held, so the one that answers on my own model served\./);
  }
});

test("a step back also requires a check under the current instructions", async t => {
  const w = await worldOf(t);
  await w.promote();
  await w.claim();
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, agent_digest: w.agent_digest, at: iso(2000), decided: "promote", reason: "Checked.", commit: await w.main(), step_down: { from: P_DIGEST } }, () => true);
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: P_DIGEST, at: iso(3000), decided: "promote", reason: "Earlier check.", commit: w.landed.commit }, () => true);
  await recordPromotion(w.db.learning, "a", { workflow: NAME, digest: S_DIGEST, agent_digest: w.agent_digest, at: iso(4000), decided: "promote", reason: "Checked.", commit: await w.main(), step_down: { from: P_DIGEST } }, () => true);
  assert.equal(await w.claim({ ...AUDITABLE, trigger: { id: "hook", kind: "webhook" } }), undefined);
});

test("a step-down waits for matching runs and looks past newer answers under other instructions", async t => {
  const w = await worldOf(t, { runs: 6 });
  await w.db.agents.addRevision({ agentId: "a", id: "other", kind: "agentic", body: { instructions: "Explain." } });
  for (const i of [3, 4, 5]) w.rows.get(`own-${i}`).revisionId = "other";
  await w.promote();
  await w.claim();
  await w.claim();
  assert.deepEqual(w.created, []);
  w.rows.get("own-3").revisionId = "rev";
  await w.claim();
  assert.deepEqual((await w.records()).at(-1).inputs, ["own-3", "own-2", "own-1", "own-0"]);
});
