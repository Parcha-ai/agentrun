// A replay's read (runner/promotion.ts replayView) settles it as a claim would:
//   - two reads settling one replay at once write once: an older replay's late result never lands over a newer replay
//     of the same revision (the settle and the supersede match the replay's id);
//   - a replay reserved and then interrupted before its first run existed: a GET never starts its runs; it reads
//     running until its deadline, then is decided as failed with why: never "running" forever;
//   - a revision promoted, then held, then replayed and promoted again serves again: the champion is the revision whose
//     latest promotion (a promote after anything else) is newest, never only its first;
//   - a running replay's cost is null while one of its runs' costs is unknown, never 0;
//   - an owner's replay stopped after some of its runs is finished by a later claim on the owner's launch.
// The replay runs are records the read reads (row, launch, metrics, and the answer said(): a real run's journal); the
// agent's learning is real (landWorkflows).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { landWorkflows, startAt } from "./learned-workflow-seed-support.mjs";

import { serverStoreOnTarget } from "./store-target.mjs";
const { openStore } = await import("../dist/store/index.js");
const { askReplay, promotionGate, replayView } = await import("../dist/runner/promotion.js");
const { launchBody } = await import("../dist/run-launch.js");
const { sealRunMcpAuth } = await import("../dist/store/seal.js");
const { REPLAY_DEADLINE_MS, REPLAY_LAUNCH_GRACE_MS } = await import("../dist/runner/promotion.js");
const { championOf, promotionOf, promotionsOf, recordPromotion, servingOf } = await import("../dist/learn/promote.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { secretsShown } = await import("../dist/learning.js");

const FLOW = {
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" }] },
};
const DIGEST = workflowDigest({ workflow: JSON.stringify(FLOW) });
const T0 = Date.parse("2026-11-14T12:00:00.000Z");
/** What a graded run graded wrong said (world's said): 41. A replay that answers 42 now is right by the grade. */
const SAID = "41";
const FIXED = () => "42";

/** An agent that learned `answer`, `graded` runs of the agent's own, and replay runs the
 *  test sets (`replayRun`): rows and launches the read reads, never run. `now` moves with `clock.at`. */
async function world(t, { graded = 5, denied = [], tools = ["read"], computer, definition = {}, start = {} } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-replay-settle-"));
  await serverStoreOnTarget();
  const open = () => openStore({ dataDir: dir, role: "server" });
  let store = await open();
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools, ...definition, ...(computer ? { computer } : {}), learning: true } });
  const seed = await landWorkflows(store, "agent-1", [{ name: "answer", description: "Answers a question as a number", workflow: FLOW }]);
  const launchOf = (question) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, learning: startAt(seed) });
  const gradedRuns = Array.from({ length: graded }, (_, i) => `graded-${i}`);
  // `denied`: the graded runs (by index) whose start denied a tool (RunCreate tool_settings), as their launch keeps it.
  const versions = new Map();
  const old = new Map(gradedRuns.map((run, i) => [run, { ...launchOf(`Question ${i}`), ...(denied.includes(i) ? { tool_settings: { browser: { permission: "deny" } } } : {}) }]));
  const fake = new Map();
  /** How many more runs a create makes before the server "stops" (`left`, undefined: no stop). */
  const creates = { left: undefined };
  /** Replay run `id` of graded run `of`: `state` (ended: its `outcome`), what it cost (`costUsd`, null: unknown), its
   *  answer step's guard p, read record-only (`p`; none: no guard row). */
  const replayRun = (id, of, { state = "ended", outcome = "answered", costUsd = 0.01, p, actions, skipped } = {}) => fake.set(id, { of, state, outcome, costUsd, actions, skipped, guards: p === undefined ? [] : [{ node: "answer", signal: "self", self: p, p, threshold: 0.8, escalated: false }] });
  const runsOf = (inner) => {
    const runs = Object.create(inner.runs);
    for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(inner.runs) ?? {})) if (typeof inner.runs[key] === "function" && key !== "constructor") runs[key] = inner.runs[key].bind(inner.runs);
    runs.get = async (id) => {
      if (gate.armed && fake.has(id)) {
        gate.armed = false;
        gate.reached?.();
        await gate.hold;
      }
      if (old.has(id)) return { id, agentId: "agent-1", revisionId: versions.get(id) ?? "rev-1", state: "ended", outcome: null, metrics: { path: "agent" }, archivedAt: null, importedFrom: null, costUsd: 0.01, startedAt: 1, endedAt: 2 };
      const one = fake.get(id);
      return one ? { id, agentId: "agent-1", revisionId: "rev-1", state: one.state, metrics: { path: "replay", replay: { outcome: one.outcome, actions: one.actions, skipped: one.skipped }, guards: one.guards }, archivedAt: null, importedFrom: null, costUsd: one.costUsd, startedAt: 1, endedAt: 2 } : inner.runs.get(id);
    };
    runs.launch = async (id) => {
      if (old.has(id)) return { runId: id, body: old.get(id), sealed: null, createdAt: 1 };
      const one = fake.get(id);
      return one ? { runId: id, body: { ...old.get(one.of), replay: { of: one.of, workflow: "answer", digest: DIGEST } }, sealed: null, createdAt: 1 } : inner.runs.launch(id);
    };
    runs.list = async (...args) => [...[...old.keys()].reverse().map((id) => ({ id, agentId: "agent-1", revisionId: versions.get(id) ?? "rev-1", state: "ended", outcome: null, metrics: { path: "agent" }, archivedAt: null, importedFrom: null, costUsd: 0.01, startedAt: 1, endedAt: 2 })), ...(await inner.runs.list(...args))];
    runs.create = async (...args) => {
      if (creates.left !== undefined && creates.left-- <= 0) throw new Error("the server stopped mid-launch");
      return inner.runs.create(...args);
    };
    return runs;
  };
  /** The first read of a replay run's row a settle makes, held once at `gate.hold` (a promise) while `gate.armed`: a read
   *  caught mid-settle, after it read the replay's record and before it writes its decision. */
  const gate = { armed: false, hold: undefined, reached: undefined };
  /** What a run's final answer says (answerOf reads it from the run's timeline): `said(id, text)` points run `id`'s journal
   *  at a real run whose one turn answered `text` (one per text). A run with none answers nothing (null). */
  const saying = new Map();
  const sayers = new Map();
  const said = async (id, text, question) => {
    const key = JSON.stringify([text, question]);
    if (!sayers.has(key)) {
      const run = `says-${sayers.size}`;
      await store.runs.create({ id: run, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf("says") });
      const journal = store.journal(await store.claim(run, "runner-a", { leaseMs: 60_000 }));
      const entry = async (kind, model) => ({ id: await journal.mintId(), conversationId: 1, kind, model });
      const asked = await entry("pi.user", [{ role: "user", content: "Answer.", timestamp: T0 }]);
      const entries = [asked];
      if (question) {
        const { ASK_TOOL, asked: waiting } = await import("../dist/tools.js");
        entries.push(await entry("pi.assistant", [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ask", name: ASK_TOOL, arguments: { question } }], timestamp: T0 }]));
        entries.push(await entry("pi.tool-result", [{ role: "toolResult", toolCallId: "ask", toolName: ASK_TOOL, isError: false, content: [{ type: "text", text: waiting(question) }], details: { question }, timestamp: T0 }]));
        entries.push(await entry("pi.user", [{ role: "user", content: "Yes.", timestamp: T0 }]));
      }
      const answered = await entry("pi.assistant", [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: T0 }]);
      entries.push(answered);
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, ...entries.map(value => ({ type: "entry", value }))], BACKGROUND_CONTEXT);
      sayers.set(key, run);
    }
    saying.set(id, sayers.get(key));
  };
  const storeOf = (inner) => {
    const runs = runsOf(inner);
    const readJournal = (id) => inner.readJournal(saying.get(id) ?? id);
    return new Proxy(inner, { get: (target, key) => (key === "runs" ? runs : key === "readJournal" ? readJournal : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  };
  const clock = { at: T0 };
  const logs = [];
  const ask = () => ({
    store: storeOf(store), agentId: "agent-1", context: BACKGROUND_CONTEXT, log: (line) => logs.push(line),
    shown: async () => secretsShown([]),
    launchOf: async (input) => ({ launch: { ...launchOf("asked"), ...start, input }, revisionId: "rev-1" }),
    now: () => clock.at,
  });
  /** The replaying record a reservation writes: `runs` reserved for the graded runs in order, and the launch they run with. */
  const reserve = (replayId, runs, extra = {}) => recordPromotion(store.learning, "agent-1", {
    workflow: "answer", digest: DIGEST, at: new Date(clock.at).toISOString(), decided: "replaying", reason: "replaying, as its owner asked",
    runs, inputs: runs.map((_, i) => gradedRuns[i % gradedRuns.length]), replay_id: replayId, commit: seed, launch: { revision: "rev-1", body: launchBody({ ...launchOf("asked"), input: null }) }, ...extra,
  }, (was) => was?.decided !== "replaying");
  const reopen = async () => {
    await store.close();
    store = await open();
  };
  const records = async () => promotionsOf(store.learning, "agent-1");
  const read = (id) => replayView(ask(), "answer", DIGEST, id);
  return { versions, old, store: () => store, seed, gradedRuns, replayRun, said, reserve, reopen, records, read, ask, clock, gate, logs, creates };
}

test("two reads settling one replay at once write it once: a newer replay of the same revision started meanwhile stays replaying", async (t) => {
  const w = await world(t);
  const runs = w.gradedRuns.map((of, i) => (w.replayRun(`a-${i}`, of), `a-${i}`));
  for (const run of w.gradedRuns) await w.said(run, SAID);
  for (const run of runs) await w.said(run, FIXED());
  await w.reserve("replay-a", runs);
  // The second read is caught after it read A replaying, before it writes A's decision.
  let release;
  w.gate.hold = new Promise((resolve) => (release = resolve));
  const reached = new Promise((resolve) => (w.gate.reached = resolve));
  w.gate.armed = true;
  const late = w.read("replay-a");
  await reached;
  // The first read decides A (held: the workflow's answers differ from the agent's).
  const first = await w.read("replay-a");
  assert.deepEqual([first.status, first.decided], ["done", "hold"], JSON.stringify(first));
  // Its owner replays the held revision again: replay B reserved.
  const b = await w.reserve("replay-b", w.gradedRuns.map((_, i) => `b-${i}`));
  assert.equal(b.won, true);
  release();
  const second = await late;
  assert.deepEqual([second.status, second.decided], ["done", "hold"], `the late read reads A's decision: ${JSON.stringify(second)}`);
  const records = await w.records();
  assert.equal(promotionOf(records, "answer", DIGEST)?.replay_id, "replay-b", `B is the revision's newest record: ${JSON.stringify(records.map(({ decided, replay_id }) => [decided, replay_id]))}`);
  assert.equal(promotionOf(records, "answer", DIGEST)?.decided, "replaying");
  assert.equal(records.filter((one) => one.replay_id === "replay-a" && one.decided !== "replaying").length, 1, "A's decision written once");
  const view = await w.read("replay-b");
  assert.equal(view.status, "running", JSON.stringify(view));
});

test("a replay interrupted before its first run existed: a GET never starts its runs; it reads running until its deadline, then failed with why and to POST it again", async (t) => {
  const w = await world(t);
  // Reserved, then the server stopped: none of its runs was created. The store is opened again.
  await w.reserve("replay-a", w.gradedRuns.map((_, i) => `lost-${i}`));
  await w.reopen();
  const count = async () => (await w.store().runs.list({ agentId: "agent-1" })).length;
  const before = await count();
  for (const at of [T0 + 30_000, T0 + REPLAY_LAUNCH_GRACE_MS + 1_000, T0 + REPLAY_DEADLINE_MS - 1_000]) {
    w.clock.at = at;
    const view = await w.read("replay-a");
    assert.equal(view.status, "running", `before its deadline it reads running (${at - T0} ms): ${JSON.stringify(view)}`);
    assert.equal(await count(), before, `a GET created no run (${at - T0} ms)`);
  }
  for (const i of w.gradedRuns.keys()) assert.ok(!(await w.store().runs.get(`lost-${i}`)), `reserved run lost-${i} never created by a read`);
  assert.ok(!w.logs.some((line) => /launch was interrupted/.test(line)), w.logs.join("\n"));
  w.clock.at = T0 + REPLAY_DEADLINE_MS + 1_000;
  const late = await w.read("replay-a");
  assert.deepEqual([late.status, late.decided], ["failed", "hold"], JSON.stringify(late));
  assert.match(late.reason, /none of its 5 check runs started by the check's deadline/);
  assert.match(late.reason, /nothing was checked: held/);
  assert.equal(await count(), before, "past its deadline a GET decides it and still creates no run");

  // Another revision's replay that was never launched and is found only past its deadline: failed, and says why.
  const v = await world(t);
  await v.reserve("replay-x", v.gradedRuns.map((_, i) => `gone-${i}`));
  await v.reopen();
  v.clock.at = T0 + REPLAY_DEADLINE_MS + 1_000;
  const failed = await v.read("replay-x");
  assert.deepEqual([failed.status, failed.decided], ["failed", "hold"], JSON.stringify(failed));
  assert.match(failed.reason, /none of its 5 check runs started by the check's deadline/);
  assert.equal(failed.inputs, 5);
  // A check's outcomes add up to its n: each run never created by the deadline is a failed input (#3061).
  assert.deepEqual(failed.outcomes, { answered: 0, handed_back: 0, failed: 5, skipped_write: 0 });
  assert.equal(promotionOf(await v.records(), "answer", DIGEST)?.decided, "hold", "held: its owner may replay it again");
});

test("a revision promoted, held, then promoted again by a replay serves again", async (t) => {
  // The champion is the digest whose latest promotion is newest.
  const rec = (digest, decided, extra = {}) => ({ workflow: "answer", digest, at: "t", decided, reason: "r", ...extra });
  const items = [rec("A", "promote", { source: "dry_run" }), rec("A", "hold", { source: "graded" }), rec("B", "promote"), rec("A", "replaying"), rec("A", "promote")];
  assert.equal(championOf(items, "answer")?.digest, "A");
  assert.equal(championOf([...items, rec("B", "hold"), rec("B", "replaying"), rec("B", "promote")], "answer")?.digest, "B", "B replayed and promoted again after A");

  // Through the read: A served, was held, B promoted, then A's replay (its runs say what the agent said) promotes it.
  const w = await world(t);
  const learning = w.store().learning;
  await recordPromotion(learning, "agent-1", { workflow: "answer", digest: DIGEST, at: "t1", decided: "promote", reason: "r", commit: w.seed }, () => true);
  await recordPromotion(learning, "agent-1", { workflow: "answer", digest: DIGEST, at: "t2", decided: "hold", reason: "r" }, () => true);
  await recordPromotion(learning, "agent-1", { workflow: "answer", digest: "bbbbbbbbbbbbbbbb", at: "t3", decided: "promote", reason: "r", commit: w.seed }, () => true);
  const runs = w.gradedRuns.map((of, i) => (w.replayRun(`a-${i}`, of), `a-${i}`));
  for (const run of w.gradedRuns) await w.said(run, FIXED());
  for (const run of runs) await w.said(run, FIXED());
  await w.reserve("replay-a", runs);
  const view = await w.read("replay-a");
  assert.deepEqual([view.status, view.decided], ["done", "promote"], JSON.stringify(view));
  const records = await w.records();
  assert.equal(championOf(records, "answer")?.digest, DIGEST, "A serves again");
  assert.deepEqual(servingOf(records), [{ workflow: "answer", digest: DIGEST, replaying: null }]);
});

test("a running replay's cost is null while a run's cost is unknown, never 0; once decided, what its runs cost", async (t) => {
  const w = await world(t);
  w.gradedRuns.forEach((of, i) => w.replayRun(`a-${i}`, of, { state: "running" }));
  await w.reserve("replay-a", w.gradedRuns.map((_, i) => `a-${i}`));
  assert.equal((await w.read("replay-a")).cost_usd, null, "none ended");
  w.replayRun("a-0", w.gradedRuns[0]);
  w.replayRun("a-1", w.gradedRuns[1]);
  const partial = await w.read("replay-a");
  assert.equal(partial.status, "running");
  assert.equal(partial.cost_usd, null, `two of five ended: ${JSON.stringify(partial)}`);
  w.gradedRuns.forEach((of, i) => w.replayRun(`a-${i}`, of));
  const done = await w.read("replay-a");
  assert.equal(done.status, "done");
  assert.equal(done.cost_usd, 0.05);
});

test("#2823 review: an owner's replay stopped after 2 of its 5 runs is finished by a later claim on the owner's launch (model, revision, no per_run credentials), never the claim's", async (t) => {
  const w = await world(t);
  const store = w.store();
  const OWNER_MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  // The owner's replay: the server stops after creating 2 of its 5 reserved runs.
  w.creates.left = 2;
  await assert.rejects(askReplay(w.ask(), "answer", DIGEST, 5), /stopped mid-launch/);
  w.creates.left = undefined;
  const reserved = (await w.records()).at(-1);
  assert.deepEqual([reserved.decided, reserved.runs.length], ["replaying", 5]);
  assert.equal((await Promise.all(reserved.runs.map((id) => store.runs.get(id)))).filter(Boolean).length, 2);
  // A later run of the agent: another revision, another model, handed a per_run MCP credential.
  await store.agents.addRevision({ agentId: "agent-1", id: "rev-2", kind: "agentic", body: { instructions: "Answer, later.", tools: ["read"], learning: true } });
  const SEAL_KEY = Buffer.alloc(32, 5);
  const later = { input: { content: "Later?", question: "Later" }, title: "Later", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-6.1-sol" }, learning: startAt(w.seed) };
  await store.runs.create({ id: "claimed-later", agentId: "agent-1", revisionId: "rev-2" }, { body: launchBody(later), sealed: sealRunMcpAuth(SEAL_KEY, "claimed-later", { fake: { headers: { authorization: "Bearer later-token" }, origin: "https://mcp.example" } }) });
  // Its claim lays the same digest past the launch grace: it finishes the owner's replay.
  w.clock.at = T0 + REPLAY_LAUNCH_GRACE_MS + 1_000;
  const deps = { store: w.ask().store, agentId: "agent-1", runId: "claimed-later", revisionId: "rev-2", launch: later, context: BACKGROUND_CONTEXT, log: (line) => w.logs.push(line), sealKey: SEAL_KEY, now: () => w.clock.at };
  await promotionGate(deps)({ name: "answer", description: "Answers a question as a number", workflow: JSON.stringify(FLOW) }, DIGEST);
  assert.ok(w.logs.some((line) => /launch was interrupted; 3 replay runs it reserved started now/.test(line)), w.logs.join("\n"));
  // Every run of the one replay on the owner's settings: its revision, its model, its seed, no per_run credentials.
  for (const id of reserved.runs) {
    const row = await store.runs.get(id);
    assert.ok(row, `replay run ${id} exists`);
    const launch = await store.runs.launch(id);
    assert.deepEqual([row.revisionId, launch.body.model, launch.body.learning?.seed, launch.sealed ?? null], ["rev-1", OWNER_MODEL, w.seed, null], `replay run ${id}: ${JSON.stringify(launch.body)}`);
  }
  assert.equal((await w.records()).at(-1).decided, "replaying", "still replaying: nothing ended yet");
});


// Review on run tool denies: an owner's replay never picks the input of a run whose start denied tools (RunCreate
// tool_settings): its replay would run that caller's input with the tools that caller denied.
test("an owner's replay skips the inputs of runs whose start denied tools; with every input denied, nothing is started", async (t) => {
  const w = await world(t, { denied: [1, 3] });
  const asked = await askReplay(w.ask(), "answer", DIGEST, 5);
  assert.equal(asked.inputs, 3, "graded-1 and graded-3 are passed over");
  const reserved = (await w.records()).at(-1);
  assert.deepEqual([...reserved.inputs].sort(), ["graded-0", "graded-2", "graded-4"]);
  const all = await world(t, { denied: [0, 1, 2, 3, 4] });
  await assert.rejects(askReplay(all.ask(), "answer", DIGEST, 5), /has no input to replay on/);
  assert.equal((await all.records()).some((one) => one.decided === "replaying"), false, "nothing reserved");
  // "held": the runs its last check named, read by bare id (not through lastOwnRuns), are held to it too.
  const held = await world(t, { denied: [1, 3] });
  await recordPromotion(held.store().learning, "agent-1", { workflow: "answer", digest: DIGEST, at: "t1", decided: "hold", reason: "r", inputs: ["graded-0", "graded-1", "graded-2", "graded-3", "graded-4"] }, () => true);
  assert.equal((await askReplay(held.ask(), "answer", DIGEST, "held")).inputs, 3, "graded-1 and graded-3, named by the last check, are passed over");
  assert.deepEqual([...(await held.records()).at(-1).inputs].sort(), ["graded-0", "graded-2", "graded-4"]);
});

const sent = { matched: ["email_send"], missing: [] };
const omitted = { missing: ["email_send"], matched: [] };
const skipped = { outcome: "skipped_write", skipped: { tool: "email_send", step: "send" } };

async function decision(t, inputs, attempt = 1) {
  const w = await world(t, { graded: inputs.length });
  const runs = [];
  for (const [i, input] of inputs.entries()) {
    const id = `check-${i}`;
    runs.push(id);
    w.replayRun(id, w.gradedRuns[i], input);
    await w.said(w.gradedRuns[i], FIXED());
    await w.said(id, FIXED());
  }
  await w.reserve("check", runs, { check: { compile_after: inputs.length, agree_min: 0.8, alone_min: 0.7, attempt } });
  return w.read("check");
}

test("every answered input must account for its recorded actions", async t => {
  const view = await decision(t, [...Array(19).fill({ actions: sent }), { actions: omitted }]);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /email_send/);
  assert.equal((await decision(t, [{ actions: sent }])).decided, "promote");
});

test("a skipped write needs a matching call on another judged input", async t => {
  assert.equal((await decision(t, [skipped, { actions: { matched: ["other"], missing: [] } }])).decided, "hold");
  assert.equal((await decision(t, [skipped, { actions: sent }])).decided, "promote");
});

test("a revision after a hand-back still needs to make the recorded call", async t => {
  assert.equal((await decision(t, [{ outcome: "handed_back", actions: omitted }])).decided, "hold");
  const view = await decision(t, [{ actions: omitted }], 2);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /email_send/);
});

test("an unreadable recording holds a check for an agent that can act", async t => {
  const view = await decision(t, [{ actions: { unreadable: true, matched: [], missing: [] } }]);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /recording/);
});

test("the check counts each successful send and excludes failed calls after the draft reads the page", async t => {
  const { recordedCalls, replayCalls, toolClassOf } = await import("../dist/learn/replay-calls.js");
  const journal = names => names.flatMap((name, index) => [
    { kind: "pi.assistant", model: [{ content: [{ type: "toolCall", name, id: String(index), arguments: {} }] }] },
    { kind: "pi.tool-result", model: [{ toolCallId: String(index), isError: index === 2, details: {} }] },
  ]);
  const calls = journal(["email_send", "email_send", "email_send", "web_fetch"]);
  const replay = replayCalls(recordedCalls(calls), toolClassOf);
  await replay.call({ tool: "web_fetch", label: "read" }, {}, assert.fail);
  const send = () => replay.call({ tool: "email_send", label: "send" }, {}, assert.fail);
  await send();
  assert.equal((await decision(t, [{ actions: replay.actions }])).decided, "hold");
  await send();
  assert.equal((await decision(t, [{ actions: replay.actions }])).decided, "promote");
  const other = replayCalls(recordedCalls(journal(["mcp:mail/send", "computer_click"])),
    tool => toolClassOf(tool, () => ({})), new Map([["mcp__mail__send", "mcp:mail/send"]]));
  const view = await decision(t, [{ actions: other.actions }]);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /send/);
  assert.match(view.reason, /computer_click/);
});

test("omitting an answered ask_person question holds a matching answer", async t => {
  const { replayRecordedFor, replayCallsOver } = await import("../dist/runner/promotion.js");
  const w = await world(t, { graded: 1 });
  const [of] = w.gradedRuns;
  await w.said(of, FIXED(), "Should I use the revised total?");
  const { store } = w.ask();
  const recorded = await replayRecordedFor(store, { replay: { of } }, BACKGROUND_CONTEXT, "rev-1");
  const replay = await replayCallsOver(store, "check", recorded);
  w.replayRun("check", of, { actions: replay.actions });
  await w.said("check", FIXED());
  await w.reserve("question", ["check"]);
  const view = await w.read("question");
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /ask_person/);
  assert.equal(championOf(await w.records(), "answer"), undefined);
});

async function lookup(name, isError = false) {
  const { replayCallsOver } = await import("../dist/runner/promotion.js");
  const { recordedCalls } = await import("../dist/learn/replay-calls.js");
  const pin = { pages: { tools: [{ name: "find", annotations: { readOnlyHint: true } }] } };
  const recorded = recordedCalls(name ? [
    { kind: "pi.assistant", model: [{ content: [{ type: "toolCall", name, id: "read", arguments: { q: "before" } }] }] },
    { kind: "pi.tool-result", model: [{ toolCallId: "read", isError, details: { value: 42 } }] },
  ] : []);
  return replayCallsOver({ mcp: { pin: async () => ({ body: pin }) } }, "check", recorded);
}

test("an equal answer without the recorded page read is held and names the tool", async t => {
  const replay = await lookup("web_fetch");
  const view = await decision(t, [{ actions: replay.actions }]);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /web_fetch/);
});

test("a page read with different arguments counts by tool name", async t => {
  const replay = await lookup("web_fetch");
  await replay.call({ tool: "web_fetch", label: "read" }, { q: "now" }, async () => ({ value: 42 }));
  assert.equal(replay.live, 1);
  assert.deepEqual(replay.actions.reads, ["web_fetch"]);
  assert.equal((await decision(t, [{ actions: replay.actions }])).decided, "promote");
});

test("a read-only MCP tool must be called and its recorded answer counts", async t => {
  const replay = await lookup("mcp__pages__find");
  const held = await decision(t, [{ actions: replay.actions }]);
  assert.equal(held.decided, "hold");
  assert.match(held.reason, /find/);
  await replay.call({ tool: "mcp:pages/find", label: "read" }, { q: "before" }, assert.fail);
  assert.equal(replay.live, 0);
  assert.deepEqual(replay.actions.reads, ["mcp:pages/find"]);
  assert.equal((await decision(t, [{ actions: replay.actions }])).decided, "promote");
});

for (const [what, name, failed] of [["no reads", undefined], ["a failed page read", "web_fetch", true], ["only llm", "llm"]]) {
  test(`a matching answer needs no lookup when the recording has ${what}`, async t => {
    const replay = await lookup(name, failed);
    assert.equal((await decision(t, [{ actions: replay.actions }])).decided, "promote");
  });
}

test("an unreadable recording holds a run whose start supplied a send tool", async t => {
  const { replayRecordedFor, replayCallsOver } = await import("../dist/runner/promotion.js");
  const store = { readJournal() { throw new Error("unavailable"); }, mcp: { pin: async () => undefined },
    agents: { revision: async () => ({ body: { tools: ["web_fetch"] } }) } };
  const paneMcpPin = { mail: { url: "https://mail.example/mcp", tools: [{ name: "send", inputSchema: {} }] } };
  const body = launchBody({ input: {}, title: "", place: { mode: "runner" }, pane: "pi", paneMcpPin });
  store.runs = { launch: async () => ({ body }) };
  const recording = await replayRecordedFor(store, { replay: { of: "prior" } }, BACKGROUND_CONTEXT, "rev");
  const replay = await replayCallsOver(store, "check", recording);
  const view = await decision(t, [{ actions: replay.actions }]);
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /recording/);
});

// Use the real owner reservation and settle through the replay read. Each of the three answers agrees.
async function examples(t, { tools, computer, definition, start, calls = [], restart = false, omit }) {
  const w = await world(t, { graded: 3, tools, computer, definition, start });
  const { replay } = await askReplay(w.ask(), "answer", DIGEST, 3);
  const booked = (await w.records()).at(-1);
  if (restart) {
    await w.reopen();
    await w.store().agents.addRevision({ agentId: "agent-1", id: "rev-2", kind: "agentic", body: { instructions: "Changed.", tools: [], learning: true } });
  }
  const { replayCallsOver } = await import("../dist/runner/promotion.js");
  const { callKey } = await import("../dist/learn/replay-calls.js");
  for (const [i, id] of booked.runs.entries()) {
    const of = booked.inputs[i], names = calls[i] ?? [];
    const recorded = new Map(names.map(name => [callKey(name, {}), { details: { ok: true }, text: "{}", isError: false }]));
    const checked = await replayCallsOver(w.store(), id, recorded);
    for (const name of names) if (name !== omit)
      await checked.call({ tool: name, label: name }, {}, () => assert.fail("a recorded call must not run live"));
    w.replayRun(id, of, { actions: checked.actions });
    await w.said(of, FIXED());
    await w.said(id, FIXED());
  }
  const view = await w.read(replay);
  return { ...view, required: booked.required };
}

const privateFolder = { archilDisk: { kind: "agent", diskId: "dsk-0123456789abcdef" } };
for (const [name, grant, start] of [
  ["ask_person", ["ask_person"]],
  ["write", ["write"], privateFolder],
  ["edit", ["edit"], privateFolder],
  ["browser", [], { defaultTools: ["browser"] }],
]) {
  test(`comparison alone — a matched ${name} cannot stand in for a send`, async t => {
    const held = await examples(t, { tools: [...grant, "email_send"], start, calls: [[name]], restart: name === "write" });
    assert.equal(held.decided, "hold", held.reason);
    assert.match(held.reason, /recorded action/);
  });
  test(`comparison alone — one send alongside ${name} is enough even with another action grant`, async t => {
    const view = await examples(t, { tools: [...grant, "email_send", "email_draft"], start, calls: [[name], ["email_send"]] });
    assert.equal(view.decided, "promote", view.reason);
  });
}

test("comparison alone — a question alone requires its own example", async t => {
  const tools = ["ask_person"];
  assert.equal((await examples(t, { tools })).decided, "hold");
  assert.equal((await examples(t, { tools, calls: [["ask_person"]] })).decided, "promote");
});

test("a workspace write and a computer's own call count", async t => {
  const start = { archilDisk: { kind: "workspace", diskId: "dsk-0123456789abcdef", region: "west" } };
  assert.equal((await examples(t, { tools: ["write"], start })).decided, "hold");
  assert.equal((await examples(t, { tools: ["write"], start, calls: [["write"]] })).decided, "promote");
  const computer = { kind: "desktop" };
  assert.equal((await examples(t, { tools: [], computer })).decided, "hold");
  assert.equal((await examples(t, { tools: [], computer, calls: [["computer_click"]] })).decided, "promote");
});

test("a connected server call without a hint counts as an action", async t => {
  const tools = ["mcp:mail/send"];
  assert.equal((await examples(t, { tools })).decided, "hold");
  assert.equal((await examples(t, { tools, calls: [tools] })).decided, "promote");
});

const workspace = { archilDisk: { kind: "workspace", diskId: "dsk-0123456789abcdef", region: "west" } };
test("workspace reads and listings require no action example", async t => {
  const tools = ["read", "ls", "find", "glob", "grep"];
  const view = await examples(t, { tools, start: workspace });
  assert.equal(view.decided, "promote", view.reason);
  assert.equal(view.required.action, false);
  for (const name of tools) assert.ok(view.required.excluded.includes(name), name);
});

for (const name of ["read", "ls", "find", "glob", "grep", "email_read", "calendar_events"]) {
  test(`comparison alone — three matched ${name} calls cannot demonstrate a send`, async t => {
    const tools = [name, "email_send"], calls = [[name], [name], [name]];
    const view = await examples(t, { tools, start: workspace, calls });
    assert.equal(view.decided, "hold", view.reason);
    assert.match(view.reason, /recorded action/);
    assert.ok(view.required.excluded.includes(name));
  });
}

test("comparison alone — one matched send alongside file reads suffices", async t => {
  const view = await examples(t, { tools: ["read", "email_send"], start: workspace, calls: [["read"], ["read", "email_send"], ["read"]] });
  assert.equal(view.decided, "promote", view.reason);
});

test("comparison alone — the reservation excludes reads even when another claim settles after reopening the store", async t => {
  const view = await examples(t, { tools: ["read", "email_send"], start: privateFolder, calls: [["read"], ["read"], ["read"]], restart: true });
  assert.equal(view.decided, "hold", view.reason);
  assert.equal(view.required.action, true);
  assert.ok(view.required.excluded.includes("read"));
});

test("email_search alone needs no example", async t => {
  const view = await examples(t, { tools: ["email_search"] });
  assert.equal(view.decided, "promote", view.reason);
  assert.equal(view.required.action, false);
});

test("comparison alone — a read that did happen still needs replay even with a matched send", async t => {
  const tools = ["read", "email_send"];
  const view = await examples(t, { tools, start: workspace, calls: [tools], omit: "read" });
  assert.equal(view.decided, "hold");
  assert.match(view.reason, /recorded calls to read/);
});

for (const [name, definition, tools, acts] of [
  ["no computer", { computer: { kind: "none" } }, ["web_fetch"], false],
  ["runner place", { place: { mode: "runner" } }, ["web_fetch"], false],
  ["send", {}, ["email_send"], true], ["runner shell", {}, ["bash"], true],
  ["Claude Code", { harness: "claude-agent" }, [], true], ["Codex", { harness: "codex" }, [], true],
  ["sandbox place", { place: { mode: "sandbox", box: "box" } }, [], true],
]) test(`a read alone ${acts ? "holds" : "promotes"} a draft with ${name}`, async t => {
  const body = definition.place ? definition : { computer: { kind: "none" }, ...definition };
  const view = await examples(t, { tools, definition: body, calls: [["web_fetch"]] });
  assert.equal(view.decided, acts ? "hold" : "promote", view.reason);
  assert.equal(view.required.action, acts);
});

async function changed(t) {
  const w = await world(t, { graded: 4 });
  await w.store().agents.addRevision({ agentId: "agent-1", id: "current", kind: "agentic",
    body: { instructions: "Answer briefly.", tools: ["read"], learning: { serve_after: 2 } } });
  const ask = w.ask(), base = await ask.launchOf({ question: "Now?" });
  const launch = { ...base.launch, caller: "token:default" };
  for (const value of w.old.values()) value.caller = launch.caller;
  const gate = promotionGate({ ...ask, revisionId: "current", launch, runId: "now" });
  return { ...w, claim: () => gate({ name: "answer", workflow: JSON.stringify(FLOW) }, DIGEST),
    current: i => w.versions.set(w.gradedRuns[i], "current"),
    replay: inputs => askReplay({ ...ask, launchOf: async input => ({ revisionId: "current", launch: { ...launch, input } }) }, "answer", DIGEST, inputs) };
}

test("the first check waits for the current instructions and promotes on matching answers", async t => {
  const w = await changed(t);
  assert.equal(await w.claim(), undefined);
  assert.deepEqual(await w.records(), []);
  assert.equal(w.logs.filter(line => line.includes("0 of 2")).length, 1, w.logs.join("\n"));
  w.current(2);
  await w.claim();
  assert.deepEqual(await w.records(), []);
  w.current(3);
  await w.claim();
  const booked = (await w.records()).at(-1);
  assert.deepEqual(booked.inputs, ["graded-3", "graded-2"]);
  for (const [i, id] of booked.runs.entries()) {
    w.replayRun(id, booked.inputs[i], { actions: { matched: [], missing: [] } });
    await w.said(booked.inputs[i], FIXED());
    await w.said(id, FIXED());
  }
  assert.equal((await w.read(booked.replay_id)).decided, "promote");
  assert.ok(await w.claim());
});

for (const mode of ["claim", 2, "held"]) test(`a check selects matching definitions before limiting inputs (${mode})`, async t => {
  const w = await changed(t);
  if (mode === "held") await recordPromotion(w.store().learning, "agent-1", {
    workflow: "answer", digest: DIGEST, at: "t1", decided: "hold", reason: "Held.", inputs: w.gradedRuns.toReversed(),
  }, () => true);
  w.current(0);
  w.current(1);
  if (mode === "claim") await w.claim();
  else await w.replay(mode);
  assert.deepEqual((await w.records()).at(-1).inputs, ["graded-1", "graded-0"]);
});

test("an owner replay without a matching answer refuses without reserving", async t => {
  const w = await changed(t);
  await assert.rejects(w.replay(2), /under the current definition/);
  assert.deepEqual(await w.records(), []);
});

for (const [name, patch] of Object.entries({
  tools: { tools_left_out: [{ tool: "read", why: "unavailable" }] },
  instructions: { operator_system: "Answer fully." },
  computer: { place: { mode: "sandbox", box: "box" } },
  "unreadable tools": { tools_left_out: ["read"] },
  "extra tools": { pane: "pi", pane_mcp_pin: { mail: { url: "https://mail.example/mcp", tools: [{ name: "send", inputSchema: {} }] } } },
})) test(`a run whose start changes its ${name} cannot fill the window`, async t => {
  const w = await changed(t);
  w.current(2);
  w.current(3);
  Object.assign(w.old.get("graded-3"), patch);
  await w.claim();
  assert.deepEqual(await w.records(), []);
});

for (const conflict of [false, true]) test(`an owner replay ${conflict ? "refuses a different harness" : "uses the newest operator instructions in its actual run"}`, async t => {
  const w = await world(t, { graded: 2 });
  Object.assign(w.old.get("graded-1"), { operator_system: "Use metric units.", harness: conflict ? "codex" : "pi" });
  const replay = askReplay(w.ask(), "answer", DIGEST, 2);
  if (conflict) return assert.rejects(replay, /cannot start with the same settings/);
  await replay;
  const booked = (await w.records()).at(-1);
  assert.deepEqual(booked.inputs, ["graded-1"]);
  assert.equal((await w.store().runs.launch(booked.runs[0])).body.operator_system, "Use metric units.");
});

test("an owner replay takes settings from workflow answers and inputs from the earlier agent runs", async t => {
  const w = await world(t, { graded: 202 }), ask = w.ask();
  const operatorSystem = "Use metric units.";
  for (const launch of w.old.values()) launch.operator_system = operatorSystem;
  const { agentDigest } = await import("../dist/learn/promote.js");
  const agent_digest = agentDigest(await w.store().agents.revision("rev-1"), { operatorSystem });
  await recordPromotion(w.store().learning, "agent-1", { workflow: "answer", digest: DIGEST, agent_digest, commit: w.seed, at: new Date(T0).toISOString(), decided: "promote", reason: "Checked." }, () => true);
  assert.equal(championOf(await w.records(), "answer")?.agent_digest, agent_digest);
  const rows = await ask.store.runs.list({ agentId: "agent-1" });
  for (const row of rows.slice(0, 200)) row.metrics = { path: "workflow", workflow: "answer", workflow_digest: DIGEST };
  ask.store.runs.list = async ({ limit }) => rows.slice(0, limit);
  // An owner can replay the revision once an audit holds it.
  await recordPromotion(w.store().learning, "agent-1", { workflow: "answer", digest: DIGEST, commit: w.seed, at: new Date(T0 + 1).toISOString(), decided: "hold", reason: "Audit disagreement." }, () => true);
  await askReplay(ask, "answer", DIGEST, 2);
  const booked = (await w.records()).at(-1);
  assert.deepEqual(booked.inputs, ["graded-1", "graded-0"]);
  const launches = await Promise.all(booked.runs.map(id => w.store().runs.launch(id)));
  assert.deepEqual(launches.map(run => [run.body.replay.of, run.body.operator_system]), [["graded-1", operatorSystem], ["graded-0", operatorSystem]]);
});
