// An opt-in first draft before the check (learning-setting.ts draft_after, serve_after): draft_after left out is
// serve_after (20 by default; compile_after its old name), and nothing changes: the job compiles at serve_after and its
// check starts on the next claim. Set under serve_after (draftsEarly), the job compiles once the agent has draft_after
// completed runs of its own, and the agent may call that unchecked draft through its learned_workflow tool, told it is
// one (learned-workflow.ts learnedWorkflowDescription; runner/promotion.ts toolFlowsFor), while nothing serves it first.
// The promotion check starts only once the agent has serve_after completed runs and replays the last serve_after of them
// (runner/promotion.ts startCheck), a run the agent's own call of the draft answered alone counted among them
// (learn/compile.ts agentRun), never one the platform served first; never using as an input a run whose agent answered
// through the very revision checked (it would agree with itself), unless graded. A draft is off the tool once a
// correction merged after it was written, and while it is held, as today.
import assert from "node:assert/strict";
import { storeOn } from "./store-helpers.mjs";
import { landWorkflows } from "./learned-workflow-seed-support.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
const ctx = BACKGROUND_CONTEXT;
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { startRunner } from "../dist/runner/runner.js";
import { openSqliteStore } from "../dist/store/index.js";

const { draftAfterOf, draftsEarly, learningSettingIssue, loopOf, thresholdOf } = await import("../dist/learning-setting.js");
const { agentRun, compilePrompt, DRAFT_LINE } = await import("../dist/learn/compile.js");
const { workflowCallsOf } = await import("../dist/runner/workflow-calls.js");
const { promotionGate, toolFlowsFor } = await import("../dist/runner/promotion.js");
const { putGrade, promotionsOf, recordPromotion } = await import("../dist/learn/promote.js");
const { secretsShown, seedOf } = await import("../dist/learning.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { learnedWorkflowDescription } = await import("../dist/learned-workflow.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { learningEndOfRun } = await import("../dist/runner/learning-end.js");

after(closeOpenSessions);

const CALLER = "token:default";
const LEARNING = { given: [], seed: "s", section: "" };
/** A learning start that asks to learn with draft_after under serve_after (its `settings`, read before its revision's). */
const EARLY = { ...LEARNING, settings: { draft_after: 3, serve_after: 6 } };
const flowOf = (words = "Answer.") => JSON.stringify({ v: 2, name: "answer", schemas: { In: { type: "object", required: ["question"], properties: { question: { type: "string" } } } }, input: { schemaId: "In" }, output: { schemaId: "In", path: "question" },
  root: { node: "agent", label: "answer", instructions: words, out: "In", as: "answer", tools: [] } });

test("learning takes draft_after and serve_after; compile_after is serve_after's old name, and a draft never comes after the check", () => {
  for (const ok of [{ draft_after: 3 }, { serve_after: 20 }, { draft_after: 3, serve_after: 20 }, { draft_after: 4, compile_after: 4 }, { compile_after: 2 }, { draft_after: 200, serve_after: 200 }]) {
    assert.equal(learningSettingIssue(ok), undefined, JSON.stringify(ok));
  }
  const refused = [
    [{ draft_after: 0 }, /learning\.draft_after is a whole number of completed runs from 1 to 200/],
    [{ serve_after: 201 }, /learning\.serve_after is a whole number of completed runs from 1 to 200/],
    [{ draft_after: 1.5 }, /learning\.draft_after/],
    [{ draft_after: 21 }, /learning\.draft_after is at most serve_after \(20\)/],
    [{ draft_after: 5, serve_after: 4 }, /learning\.draft_after is at most serve_after \(4\)/],
    [{ draft_after: 5, compile_after: 4 }, /learning\.draft_after is at most serve_after \(4\)/],
    [{ serve_after: 5, compile_after: 5 }, /learning\.compile_after is serve_after's old name: set serve_after alone/],
  ];
  for (const [value, words] of refused) assert.match(learningSettingIssue(value) ?? "", words, JSON.stringify(value));
  // The check's window: serve_after, else compile_after, else 20.
  assert.equal(loopOf({ serve_after: 7 }).compile_after, 7);
  assert.equal(loopOf({ compile_after: 9 }).compile_after, 9);
  assert.equal(loopOf(true).compile_after, 20);
  // The first draft: draft_after, else the check's window (serve_after, else compile_after, else 20).
  const settings = [true, { compile_after: 5 }, { compile_after: 2 }, { serve_after: 1 }, { draft_after: 7, serve_after: 9 }, { draft_after: 3 }, { draft_after: 6, serve_after: 6 }];
  assert.deepEqual(settings.map(draftAfterOf), [20, 5, 2, 1, 7, 3, 6]);
  // Early only when draft_after is under the check's window.
  assert.deepEqual(settings.map(draftsEarly), [false, false, false, false, true, true, false]);
  // The receipt's count: one step left out, two when early.
  assert.deepEqual([thresholdOf(true), thresholdOf(true, true)], [{ what: "compile", after: 20 }, undefined]);
  assert.deepEqual([thresholdOf({ draft_after: 3 }), thresholdOf({ draft_after: 3 }, true)], [{ what: "draft", after: 3 }, { what: "check", after: 20 }]);
});

/** A store in a directory of its own, agent-1 of `body`, and run-1 launched as a learning start over its learning. */
async function world(t, body) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-draft-after-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body });
  const seed = await seedOf(dir, server, "agent-1");
  const launch = { input: { content: "Follow the script." }, title: "t", place: { mode: "runner" }, caller: CALLER, learning: { seed: seed.sha, section: "" } };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  stores.push(store);
  const spec = piAdapterSpec({ script: [{ say: "The job's answer." }], tools: {}, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } }, { requests: [] });
  const endOfRun = learningEndOfRun(launch, { store, data: dir, env: {} });
  const createLoop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", endOfRun }));
  runners.push(startRunner({ store, createLoop, name: "runner-a", leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 }));
  const deadline = Date.now() + 30_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state === "ended" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error("run-1 did not end");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { entries } = await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  return entries.filter((entry) => entry.kind === "pi.user").map((entry) => {
    const content = entry.model?.[0]?.content;
    return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
  });
}
const compileAskIn = (users) => users.find((text) => text.startsWith("One more turn: write this agent's job as a learned workflow.")) ?? "";

test("the first draft is asked once the agent has draft_after completed runs, whatever serve_after says, told it is a draft offered as a tool", async (t) => {
  const users = await world(t, { instructions: "Answer.", tools: ["read"], learning: { draft_after: 1, serve_after: 5 } });
  const ask = compileAskIn(users);
  assert.notEqual(ask, "", `draft_after 1: its first completed run is asked the compile turn\n${users.join("\n---\n")}`);
  assert.ok(ask.includes(DRAFT_LINE), ask);
  assert.doesNotMatch(ask, /on later runs it runs first/);
});

test("with draft_after left out, the first draft waits for serve_after, told it runs first", async (t) => {
  const users = await world(t, { instructions: "Answer.", tools: ["read"], learning: { serve_after: 5 } });
  assert.equal(compileAskIn(users), "", "draft_after left out is serve_after: not due on one run");
  const due = compileAskIn(await world(t, { instructions: "Answer.", tools: ["read"], learning: { serve_after: 1 } }));
  assert.match(due, /on later runs it runs first, before you/);
  assert.equal(due.includes(DRAFT_LINE), false);
});

test("the compile turn's words: a draft is offered as a tool until its check passes, never said to run first", () => {
  const ask = { mode: "new", reference: "", traces: [], tools: [], judges: false };
  const draft = compilePrompt({ ...ask, draft: true });
  assert.match(draft, /until its check passes, it is a draft offered to you as a tool \(learned_workflow\) on later runs/);
  assert.doesNotMatch(draft, /on later runs it runs first/);
  assert.match(compilePrompt(ask), /on later runs it runs first, before you/);
});

/** The agent's learning records in memory, its saves (`saves`, newest first) and its workflow versions (`versions`). */
function learningRowsOf({ saves = [], versions = [] } = {}) {
  const kinds = new Map();
  let seq = 0;
  const stamp = (one) => ({ ...one, seq: one.seq ?? ++seq, at: one.at ?? Date.now() });
  return {
    records: async (_agentId, kind) => structuredClone(kinds.get(kind) ?? []),
    changeRecords: async (_agentId, kind, update) => {
      const out = update(structuredClone(kinds.get(kind) ?? []));
      if ("records" in out) kinds.set(kind, out.records.map(stamp));
      return out.result;
    },
    versions: async (_agentId, kind, name) => (kind === "workflow" ? versions.filter((one) => one.name === name) : (kinds.get("promotion") ?? []).filter((one) => one.data?.workflow === name).map((one) => ({ digest: one.data.digest }))),
    saves: async () => ({ saves, more: false, total: saves.length }),
  };
}

const versionOf = (name, text, save) => ({ name, kind: "workflow", body: JSON.stringify({ [`workflows/${name}/workflow.json`]: text, [`workflows/${name}/README.md`]: `---\nname: ${name}\ndescription: Answers\n---\n` }), save });

test("with draft_after under serve_after, the learned_workflow tool offers a draft no record names yet, marked a draft; held, or older than a correction, it does not; left out, never", async () => {
  const text = flowOf();
  const draft = { name: "answer", description: "Answers", workflow: text };
  const wrote = { id: "save-draft", at: 1_000, by: { run: "run-3" }, files: ["workflows/answer/workflow.json", "workflows/answer/README.md"] };
  const fresh = learningRowsOf({ saves: [wrote], versions: [versionOf("answer", text, wrote)] });
  const revisions = { revision: async () => ({ body: { instructions: "Answer.", learning: true } }) };
  const deps = learning => ({ store: { learning, agents: revisions }, revisionId: "rev", agentId: "a", log() {} });
  const offered = await toolFlowsFor(deps(fresh), { learning: EARLY }, [draft], { reason: "not_promoted" });
  assert.deepEqual(offered, [{ ...draft, draft: true }], "a draft is offered, marked");
  // draft_after left out (or equal to serve_after): no draft is offered, as before draft_after; read off the start's
  // settings, else the revision's definition.
  for (const settings of [undefined, { serve_after: 6 }, { draft_after: 6, serve_after: 6 }]) {
    const launch = { learning: { ...LEARNING, ...(settings ? { settings } : {}) } };
    assert.deepEqual(await toolFlowsFor({ store: { learning: fresh, agents: revisions }, agentId: "a", revisionId: "rev", log() {} }, launch, [draft], { reason: "not_promoted" }), [], JSON.stringify(settings));
  }
  const early = { revision: async () => ({ body: { instructions: "Answer.", learning: { draft_after: 2, serve_after: 4 } } }) };
  assert.deepEqual(await toolFlowsFor({ store: { learning: fresh, agents: early }, agentId: "a", revisionId: "rev", log() {} }, { learning: LEARNING }, [draft], { reason: "not_promoted" }), [{ ...draft, draft: true }], "the revision's draft_after under its serve_after");
  // A correction merged after the draft was written: the draft does not follow it, and is off the tool.
  const corrected = { id: "save-fix", at: 2_000, by: { run: "run-4" }, files: ["corrections.md"] };
  const stale = learningRowsOf({ saves: [corrected, wrote], versions: [versionOf("answer", text, wrote)] });
  assert.deepEqual(await toolFlowsFor(deps(stale), { learning: EARLY }, [draft], { reason: "not_promoted" }), []);
  // A later save that changed only its README (a retire and restore, say) leaves its text dated by the save that wrote it:
  // still older than the correction, still off the tool (review on #5182).
  const restored = { id: "save-restore", at: 3_000, by: { person: "owner" }, files: ["workflows/answer/README.md"] };
  const readme = { ...versionOf("answer", text, restored), body: JSON.stringify({ "workflows/answer/workflow.json": text, "workflows/answer/README.md": "---\nname: answer\ndescription: Answers, restored\n---\n" }) };
  const relabeled = learningRowsOf({ saves: [restored, corrected, wrote], versions: [readme, versionOf("answer", text, wrote)] });
  assert.deepEqual(await toolFlowsFor(deps(relabeled), { learning: EARLY }, [draft], { reason: "not_promoted" }), []);
  // Held at its check: off the tool, as today.
  const held = learningRowsOf({ saves: [wrote], versions: [versionOf("answer", text, wrote)] });
  await recordPromotion(held, "a", { workflow: "answer", digest: workflowDigest(draft), at: new Date().toISOString(), decided: "hold", reason: "held", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 4, agreed: 1, alone: 4 } }, () => true);
  assert.deepEqual(await toolFlowsFor(deps(held), { learning: EARLY }, [draft], { reason: "held" }), []);
});

test("the tool's description tells the agent a draft is unchecked and to check its output before it uses it", () => {
  const draft = { name: "answer", description: "Answers", workflow: flowOf(), draft: true };
  const said = learnedWorkflowDescription([draft]);
  assert.match(said, /- answer \(unchecked draft\)/);
  assert.match(said, /check its output/i);
  assert.doesNotMatch(learnedWorkflowDescription([{ ...draft, draft: undefined }]), /draft/);
});

/** Settings in memory, with the compare-and-set writes learning-work.ts makes. */
function memorySettings() {
  const kv = new Map();
  return {
    get: async (key) => (kv.has(key) ? structuredClone(kv.get(key)) : undefined),
    putIfAbsent: async (key, value) => (kv.has(key) ? kv.get(key) : (kv.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => (JSON.stringify(kv.get(key)) === JSON.stringify(was) ? (kv.set(key, structuredClone(value)), true) : false),
  };
}

/** `runs` completed agent runs the workflow fits, graded but those in `ungraded` (each graded right with its expected
 *  answer, or as `grades` says), each with `calls` (its metrics' workflow_calls) and its `paths` (metrics.path, `agent`
 *  when not given) when given; the revision's definition says `learning`. */
async function checkStoreOf({ runs, learning: setting, calls = {}, paths = {}, ungraded = [], grades = {} }) {
  const learning = learningRowsOf();
  const rows = new Map();
  const launches = new Map();
  for (let i = 0; i < runs; i++) {
    const id = `own-${i}`;
    rows.set(id, { id, revisionId: "rev", state: "ended", metrics: { path: paths[id] ?? "agent", ...(calls[id] ? { workflow_calls: calls[id] } : {}) }, archivedAt: null });
    launches.set(id, { input: { question: `Question ${i}` }, title: `Question ${i}`, place: { mode: "runner" }, caller: CALLER, learning: LEARNING });
    if (!ungraded.includes(id)) await putGrade(learning, "a", { run: id, correct: true, expected: { question: `Question ${i}` }, source: "eval", at: `t${i}`, path: "agent", ...(grades[id] ?? {}) });
  }
  const created = [];
  const store = {
    learning,
    settings: memorySettings(),
    runs: {
      get: async (id) => (rows.has(id) ? { agentId: "a", ...rows.get(id) } : undefined),
      list: async ({ agentId, state, archived, limit } = {}) => [...rows.values()].reverse().map((row) => ({ agentId: "a", outcome: null, importedFrom: null, ...row }))
        .filter((row) => (agentId === undefined || row.agentId === agentId) && (state === undefined || row.state === state) && (archived === undefined || ((row.archivedAt ?? null) !== null) === archived)).slice(0, limit),
      launch: async (id) => (launches.has(id) ? { runId: id, body: launchBody(launches.get(id)), sealed: null } : Promise.reject(new Error(`no run ${id}`))),
      create: async (row, launch) => {
        created.push(row.id);
        rows.set(row.id, { id: row.id, state: "queued", metrics: null, archivedAt: null });
        if (launch) launches.set(row.id, readLaunchBody(launch.body));
        return { id: row.id };
      },
    },
    agents: { revision: async (id) => ({ id, body: { instructions: "Answer.", learning: setting } }) },
    runOfOrigin: async () => undefined,
    // No team, and no message that gave a run anything (given-place.ts).
    triggers: { all: async () => [] },
    commands: async () => [],
    command: async (runId, command) => ({ id: `c-${runId}`, runId, ...command }),
  };
  const logs = [];
  const gate = promotionGate({ store, shown: async () => secretsShown([]), agentId: "a", runId: "now", revisionId: "rev", launch: { input: { question: "Now" }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING }, context: ctx, log: (line) => logs.push(line) });
  return { learning, created, logs, gate };
}

test("the check waits for serve_after completed runs of the agent's own, then replays the last serve_after", async () => {
  const text = flowOf();
  const flow = { name: "answer", workflow: text };
  const early = await checkStoreOf({ runs: 6, learning: { draft_after: 3, serve_after: 8 } });
  assert.equal(await early.gate(flow, workflowDigest(flow)), undefined, "a draft never serves first");
  assert.deepEqual([await promotionsOf(early.learning, "a"), early.created], [[], []], `6 of 8 runs: no check, nothing reserved\n${early.logs.join("\n")}`);
  assert.ok(early.logs.some((line) => line.includes("6 of 8")), early.logs.join("\n"));
  const due = await checkStoreOf({ runs: 10, learning: { draft_after: 3, serve_after: 8 } });
  assert.equal(await due.gate(flow, workflowDigest(flow)), undefined);
  const [record] = await promotionsOf(due.learning, "a");
  assert.equal(record?.decided, "replaying", due.logs.join("\n"));
  assert.equal(record.check.compile_after, 8, "the bar keeps the window it replays");
  assert.deepEqual([...record.inputs].sort(), Array.from({ length: 8 }, (_, i) => `own-${i + 2}`).sort(), "the last 8 runs");
});

test("a run whose agent answered through the revision checked is no input of its check, unless graded", async () => {
  const text = flowOf();
  const flow = { name: "answer", workflow: text };
  const digest = workflowDigest(flow);
  const answered = [{ workflow: "answer", digest, caller: "agent", outcome: "answered", usd: 0.001 }];
  const handedBack = [{ workflow: "answer", digest, caller: "agent", outcome: "handed_back", usd: 0.001 }];
  const other = [{ workflow: "answer", digest: "0000000000000000", caller: "agent", outcome: "answered", usd: 0.001 }];
  const store = await checkStoreOf({
    runs: 6, learning: { serve_after: 6 },
    calls: { "own-1": answered, "own-2": answered, "own-3": handedBack, "own-4": other, "own-5": answered },
    ungraded: ["own-1", "own-3", "own-4"],
  });
  await store.gate(flow, digest);
  const [record] = await promotionsOf(store.learning, "a");
  assert.equal(record?.decided, "replaying", store.logs.join("\n"));
  // own-1: answered through this revision, ungraded: left out. own-2 and own-5: graded, kept. own-3 handed back, own-4
  // another revision: the agent's own answers, kept.
  assert.deepEqual([...record.inputs].sort(), ["own-0", "own-2", "own-3", "own-4", "own-5"]);
  assert.ok(store.logs.some((line) => line.includes("1 answered through this revision")), store.logs.join("\n"));
});

// Review on #5182: a run its draft answered is an input only on a grade that gives the owner's known answer for what the
// check compares. Under agree_on a grade that only said the answer was wrong names no field, so the draft's own (wrong)
// answer would be the label it agrees with.
test("a run answered through the revision checked is an input only on a grade that gives the known answer for what the check compares", async () => {
  const text = flowOf();
  const flow = { name: "answer", workflow: text };
  const digest = workflowDigest(flow);
  const answered = [{ workflow: "answer", digest, caller: "agent", outcome: "answered", usd: 0.001 }];
  const through = { "own-1": answered, "own-2": answered, "own-3": answered, "own-4": answered };
  const grades = {
    "own-1": { correct: false, expected: {} }, // wrong, no known answer: out
    "own-2": { correct: false, expected: { other: "x" } }, // a known answer, but not at agree_on's path: out
    "own-3": { correct: false, expected: { question: "Right 3" } }, // the known answer at agree_on's path: in
    "own-4": { correct: true }, // the draft's answer marked right: in
  };
  const store = await checkStoreOf({ runs: 6, learning: { serve_after: 6, agree_on: ["question"] }, calls: through, grades });
  await store.gate(flow, digest);
  const [record] = await promotionsOf(store.learning, "a");
  assert.equal(record?.decided, "replaying", store.logs.join("\n"));
  assert.deepEqual([...record.inputs].sort(), ["own-0", "own-3", "own-4", "own-5"]);
  // With no agree_on, the whole answer: a wrong grade with any expected answer gives it, one with none does not.
  const whole = await checkStoreOf({ runs: 6, learning: { serve_after: 6 }, calls: through, grades });
  await whole.gate(flow, digest);
  const [wholeRecord] = await promotionsOf(whole.learning, "a");
  assert.deepEqual([...wholeRecord.inputs].sort(), ["own-0", "own-2", "own-3", "own-4", "own-5"]);
});

// A draft the agent relies on must reach its check: a run where the agent called its unchecked draft and the draft's
// answer came back alone (path `workflow`, its call marked `draft`) is one of the agent's own completed runs. A run the
// platform served first stays the workflow's, uncounted, and so does one where the agent called a revision that was no
// draft (as before draft_after).
test("draft_after 3, serve_after 6, the agent calls its draft on every run after it: those runs count, and the check starts at 6", async () => {
  const text = flowOf();
  const flow = { name: "answer", workflow: text };
  const digest = workflowDigest(flow);
  const learning = { draft_after: 3, serve_after: 6 };
  const after = ["own-3", "own-4", "own-5"];
  const each = (calls) => Object.fromEntries(after.map((id) => [id, calls]));
  const alone = each("workflow");
  const viaDraft = [{ workflow: "answer", digest, caller: "agent", outcome: "answered", usd: 0.001, draft: true }];
  const relied = await checkStoreOf({ runs: 6, learning, calls: each(viaDraft), paths: alone, ungraded: after });
  assert.equal(await relied.gate(flow, digest), undefined, "a draft never serves first");
  const [record] = await promotionsOf(relied.learning, "a");
  assert.equal(record?.decided, "replaying", `6 own runs, 3 of them through the draft: its check starts\n${relied.logs.join("\n")}`);
  assert.equal(record.check.compile_after, 6);
  // Counted as the agent's own, never an input: the draft's own answer, ungraded, would agree with itself.
  assert.deepEqual([...record.inputs].sort(), ["own-0", "own-1", "own-2"]);
  // Served first by the platform: the workflow's, never the agent's own; the check waits.
  const served = await checkStoreOf({ runs: 6, learning, calls: each([{ workflow: "answer", digest, caller: "platform", outcome: "answered", usd: null }]), paths: alone, ungraded: after });
  await served.gate(flow, digest);
  assert.deepEqual(await promotionsOf(served.learning, "a"), [], served.logs.join("\n"));
  assert.ok(served.logs.some((line) => line.includes("3 of 6")), served.logs.join("\n"));
  // The agent's call of a revision its tool gave as no draft: uncounted, as before.
  const { draft: _, ...notDraft } = viaDraft[0];
  const checked = await checkStoreOf({ runs: 6, learning, calls: each([notDraft]), paths: alone, ungraded: after });
  await checked.gate(flow, digest);
  assert.deepEqual(await promotionsOf(checked.learning, "a"), [], checked.logs.join("\n"));
  assert.ok(checked.logs.some((line) => line.includes("3 of 6")), checked.logs.join("\n"));
});

test("a run its agent's draft call answered alone is the agent's own; one the platform served first, or a call that handed back after it, reads as before", () => {
  const run = (path, calls) => ({ id: "r", state: "ended", outcome: "completed", metrics: { path, workflow_calls: calls } });
  const call = { workflow: "answer", digest: "d", caller: "agent", outcome: "answered", usd: 0, draft: true };
  assert.equal(agentRun(run("workflow", [call])), true, "its draft answered alone");
  assert.equal(agentRun(run("workflow", [{ ...call, caller: "platform", draft: undefined }, call])), false, "the platform served it first");
  assert.equal(agentRun(run("workflow", [{ ...call, draft: undefined }])), false, "a promoted revision's call, as before");
  assert.equal(agentRun(run("workflow", [{ ...call, outcome: "failed" }])), false, "a failed draft call answered nothing");
  assert.equal(agentRun(run("handed_back", [{ ...call, outcome: "handed_back" }])), true, "handed back: the agent's, as before");
  // The tool's record of a draft's call keeps `draft` into the run's workflow_calls; a platform call never.
  const entry = (data) => ({ kind: "agentrun.learned_nodes", data: { workflow: "answer", digest: "d", nodes: [{ label: "a", kind: "agent", status: "ok", duration_ms: 1 }], ended: "complete", ...data } });
  const calls = workflowCallsOf([entry({ call: "c1", caller: "agent", draft: true }), entry({ call: "c2", caller: "agent" })]);
  assert.deepEqual(calls.map((one) => [one.caller, one.outcome, one.draft]), [["agent", "answered", true], ["agent", "answered", undefined]]);
});

test("only agents whose tools read can call a draft", async t => {
  const flow = { name: "answer", workflow: flowOf() };
  const { store } = await storeOn(t);
  await store.agents.create({ id: "a", name: "Agent" }, { id: "initial", kind: "agentic", body: { instructions: "Answer." } });
  await landWorkflows(store, "a", [{ ...flow, description: "Answer.", workflow: JSON.parse(flow.workflow) }]);
  let revision = 0;
  const offered = async (body, start = {}) => {
    const revisionId = `rev-${++revision}`;
    await store.agents.addRevision({ id: revisionId, agentId: "a", kind: "agentic", body });
    return toolFlowsFor({ store, revisionId, agentId: "a", runId: "run", log() {} }, { learning: EARLY, ...start }, [flow], {});
  };
  assert.deepEqual(await offered({ instructions: "Read.", tools: ["web_fetch"] }), [{ ...flow, draft: true }]);
  assert.deepEqual(await offered({ instructions: "Read.", tools: ["web_fetch"] }, { defaultTools: ["browser"] }), [{ ...flow, draft: true }]);
  for (const computer of [{ computer: { kind: "none" } }, { place: { mode: "runner" } }])
    assert.deepEqual(await offered({ instructions: "Read.", tools: ["web_fetch"], ...computer }), [{ ...flow, draft: true }]);
  for (const extra of [{ place: { mode: "sandbox", box: "box" } }, { tools: ["email_send"] }, { tools: ["mcp:mail/send"] }, { tools: ["browser"] }, { tools: ["bash"] }, { tools: ["unknown"] }, { computer: { kind: "desktop" } }])
    assert.deepEqual(await offered({ instructions: "Work.", ...extra }), []);
  for (const harness of ["pi", "opencode", "goose", "cursor", "agy", "muse", "grok", "custom-harness"])
    assert.deepEqual(await offered({ instructions: "Work.", tools: [] }, { harness }), harness === "pi" ? [{ ...flow, draft: true }] : [], harness);
  const files = { instructions: "Save.", tools: ["write", "edit"] };
  const diskId = "dsk-0123456789abcdef";
  assert.deepEqual(await offered(files, { archilDisk: { kind: "agent", diskId } }), [{ ...flow, draft: true }]);
  assert.deepEqual(await offered(files, { archilDisk: { kind: "workspace", diskId } }), []);
  assert.deepEqual(await offered(files, { archilDisk: { kind: "launch", diskId } }), []);
  await store.settings.put("archil.run.run", { kind: "workspace", region: "west", diskId });
  assert.deepEqual(await offered(files), []);
});
