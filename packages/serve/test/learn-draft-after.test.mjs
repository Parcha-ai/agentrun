// A first draft before the check (learning-setting.ts draft_after, serve_after): the job compiles once the agent has
// draft_after completed runs of its own (3 by default), and the agent may call that unchecked draft through its
// learned_workflow tool, told it is one (learned-workflow.ts learnedWorkflowDescription; runner/promotion.ts toolFlowsFor),
// while nothing serves it first. The promotion check starts only once the agent has serve_after completed runs (20 by
// default; compile_after its old name) and replays the last serve_after of them (runner/promotion.ts startCheck), never
// counting a run whose agent answered through the very revision checked (it would agree with itself), unless graded. A
// draft is off the tool once a correction merged after it was written, and while it is held, as today.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
const ctx = BACKGROUND_CONTEXT;
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { startRunner } from "../dist/runner/runner.js";
import { openSqliteStore } from "../dist/store/index.js";

const { draftAfterOf, learningSettingIssue, loopOf } = await import("../dist/learning-setting.js");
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
  // The first draft: draft_after, else min(3, the check's window).
  assert.deepEqual([true, { compile_after: 5 }, { compile_after: 2 }, { serve_after: 1 }, { draft_after: 7, serve_after: 9 }].map(draftAfterOf), [3, 3, 2, 1, 7]);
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

test("the first draft is asked once the agent has draft_after completed runs, whatever serve_after says", async (t) => {
  const users = await world(t, { instructions: "Answer.", tools: ["read"], learning: { draft_after: 1, serve_after: 5 } });
  assert.notEqual(compileAskIn(users), "", `draft_after 1: its first completed run is asked the compile turn\n${users.join("\n---\n")}`);
});

test("with serve_after alone, no draft before its first completed run when draft_after is left out at 3", async (t) => {
  const users = await world(t, { instructions: "Answer.", tools: ["read"], learning: { serve_after: 5 } });
  assert.equal(compileAskIn(users), "", "draft_after left out is min(3, serve_after): not due on one run");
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

test("the learned_workflow tool offers a draft no record names yet, marked a draft; held, or older than a correction, it does not", async () => {
  const text = flowOf();
  const draft = { name: "answer", description: "Answers", workflow: text };
  const wrote = { id: "save-draft", at: 1_000, by: { run: "run-3" }, files: ["workflows/answer/workflow.json", "workflows/answer/README.md"] };
  const fresh = learningRowsOf({ saves: [wrote], versions: [versionOf("answer", text, wrote)] });
  const offered = await toolFlowsFor({ store: { learning: fresh }, agentId: "a", log() {} }, { learning: LEARNING }, [draft], { reason: "not_promoted" });
  assert.deepEqual(offered, [{ ...draft, draft: true }], "a draft is offered, marked");
  // A correction merged after the draft was written: the draft does not follow it, and is off the tool.
  const corrected = { id: "save-fix", at: 2_000, by: { run: "run-4" }, files: ["corrections.md"] };
  const stale = learningRowsOf({ saves: [corrected, wrote], versions: [versionOf("answer", text, wrote)] });
  assert.deepEqual(await toolFlowsFor({ store: { learning: stale }, agentId: "a", log() {} }, { learning: LEARNING }, [draft], { reason: "not_promoted" }), []);
  // A later save that changed only its README (a retire and restore, say) leaves its text dated by the save that wrote it:
  // still older than the correction, still off the tool (review on #5182).
  const restored = { id: "save-restore", at: 3_000, by: { person: "owner" }, files: ["workflows/answer/README.md"] };
  const readme = { ...versionOf("answer", text, restored), body: JSON.stringify({ "workflows/answer/workflow.json": text, "workflows/answer/README.md": "---\nname: answer\ndescription: Answers, restored\n---\n" }) };
  const relabeled = learningRowsOf({ saves: [restored, corrected, wrote], versions: [readme, versionOf("answer", text, wrote)] });
  assert.deepEqual(await toolFlowsFor({ store: { learning: relabeled }, agentId: "a", log() {} }, { learning: LEARNING }, [draft], { reason: "not_promoted" }), []);
  // Held at its check: off the tool, as today.
  const held = learningRowsOf({ saves: [wrote], versions: [versionOf("answer", text, wrote)] });
  await recordPromotion(held, "a", { workflow: "answer", digest: workflowDigest(draft), at: new Date().toISOString(), decided: "hold", reason: "held", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 4, agreed: 1, alone: 4 } }, () => true);
  assert.deepEqual(await toolFlowsFor({ store: { learning: held }, agentId: "a", log() {} }, { learning: LEARNING }, [draft], { reason: "held" }), []);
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

/** `runs` completed agent runs the workflow fits, graded but those in `ungraded`, each with `calls` (its metrics'
 *  workflow_calls) when given; the revision's definition says `learning`. */
async function checkStoreOf({ runs, learning: setting, calls = {}, ungraded = [] }) {
  const learning = learningRowsOf();
  const rows = new Map();
  const launches = new Map();
  for (let i = 0; i < runs; i++) {
    const id = `own-${i}`;
    rows.set(id, { id, state: "ended", metrics: { path: "agent", ...(calls[id] ? { workflow_calls: calls[id] } : {}) }, archivedAt: null });
    launches.set(id, { input: { question: `Question ${i}` }, title: `Question ${i}`, place: { mode: "runner" }, caller: CALLER, learning: LEARNING });
    if (!ungraded.includes(id)) await putGrade(learning, "a", { run: id, correct: true, expected: { question: `Question ${i}` }, source: "eval", at: `t${i}`, path: "agent" });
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
