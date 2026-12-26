// A server's reads of a run leave the state its harness keeps to go on from in the database (store/journal/
// state-record.ts), and say the same as reads of the whole journal: the run's page, its timeline, usage, cost and open
// requests. Four runs of a CLI harness, each with its resume log: one finished, one stopped in the middle of a model
// request, one whose runner was lost, one paused at its cap; and a
// terminal's, whose kept state holds its conversation. On SQLite, and on Postgres when it is given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { PANE_STATE } from "../dist/runner/pane-rollout.js";
import { agyHome, converse, mirrored } from "./agy-home.mjs";
import { SERVED, sameWithoutState } from "./state-reads.mjs";

const MODEL = "anthropic/claude-haiku-5-5";
const BIG = 40 * 1024;
const WRITER = { id: "writer-1", epoch: 1 };

/** A run of a CLI harness on `store`, claimed; `put` writes entries on its root (1) or its session's conversation (7). */
async function cliRun(store, id) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Do it." }, title: "Example", place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, harness: "claude-agent" } });
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const put = async (...records) => {
    const writes = [];
    for (const [conversationId, kind, data] of records) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    await commitWrites(journal, writes, context);
  };
  await commitWrites(journal, [1, 7].map((each) => ({ type: "conversation", value: { id: each } })), context);
  const at = new Date(Date.now()).toISOString();
  await put([1, KINDS.sessionKey, { key: "root", conversation: 7 }], [1, KINDS.message, { role: "person", text: "Do it.", at }], [1, KINDS.turnStart, { at }]);
  return { claim, journal, put, at };
}

/** A batch of the harness's own records, as its journal keeps it: its start with the records, `end` unless it was cut. */
const batch = (n, { end = true, size = BIG } = {}) => [
  [7, "kernel.start", { key: `journal:${n}`, stepId: `step-j${n}`, name: "journal", replay: "journal", input: { v: 1, n, streams: { native: { from: n, entries: [{ id: `r${n}`, data: { text: "native ".repeat(size / 7) } }] } } }, writer: WRITER }],
  ...(end ? [[7, "kernel.end", { stepId: `step-j${n}`, status: "completed", output: { n, records: 1, writer: WRITER } }]] : []),
];
const blob = (n) => [7, "kernel.blob", { hash: `${n}`.padStart(64, "a"), piece: 0, count: 1, text: "b".repeat(BIG) }];
const tool = (n, input, at) => [
  [7, "kernel.start", { key: `tool:c${n}`, stepId: `step-t${n}`, name: "tool.write", replay: "never", input, writer: WRITER }],
  [1, KINDS.callStart, { callId: `c${n}`, tool: "write", input, replaySafe: false, at }],
  [1, KINDS.callEnd, { callId: `c${n}`, status: "done", output: "written", at }],
  [7, "kernel.end", { stepId: `step-t${n}`, status: "completed", output: { text: "written" } }],
];
const request = (turn, at) => [7, "runner.request", { turn, model: MODEL, at }];
const answered = (turn, usd) => [7, "runner.turn", { turn, usage: { input: 300, output: 40 }, usd, bookedUsd: usd }];

const RUNS = {
  async finished(store, id) {
    const { claim, journal, put, at } = await cliRun(store, id);
    await put(request(1, at), answered(1, 0.01), ...batch(0), blob(1), ...tool(1, { path: "a.txt", content: "x".repeat(BIG) }, at), request(2, at), answered(2, 0.02), ...batch(1), [1, KINDS.message, { role: "model", text: "Done.", at }], [1, KINDS.turnEnd, { at }]);
    await journal.close(context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0.03, endedAt: Date.now() });
  },
  async "stopped in the middle of a model request"(store, id) {
    const { claim, journal, put, at } = await cliRun(store, id);
    await put(request(1, at), answered(1, 0.01), ...batch(0), ...tool(1, { path: "a.txt" }, at), blob(1), request(2, at), ...batch(1, { end: false }));
    await journal.close(context);
    await store.runs.update(claim, { state: "ended", outcome: "stopped", summary: "Stopped.", endedAt: Date.now() });
  },
  async "its runner lost"(store, id, clock) {
    const { put, at } = await cliRun(store, id);
    await put(request(1, at), answered(1, 0.01), ...batch(0), [7, "kernel.start", { key: "tool:c1", stepId: "step-t1", name: "tool.write", replay: "never", input: { path: "a.txt" }, writer: WRITER }], [1, KINDS.callStart, { callId: "c1", tool: "write", input: { path: "a.txt" }, replaySafe: false, at }], request(2, at), blob(1), ...batch(1, { end: false }));
    clock.now += 120_000;
    const next = await store.claim(id, "runner-2", { leaseMs: 60_000 });
    assert.equal(next.lost?.runner ?? next.lost, next.lost?.runner ?? "runner", "taken over from the runner that was lost");
  },
  async "paused at its cap"(store, id) {
    const { claim, journal, put, at } = await cliRun(store, id);
    await put(request(1, at), answered(1, 0.9), ...batch(0), blob(1), ...tool(1, { path: "a.txt" }, at));
    const mark = await journal.mintId();
    journal.stage({ run: { state: "parked", summary: "Paused at $1.00." }, effect: mark });
    await commitWrites(journal, [{ type: "entry", value: { id: mark, conversationId: 1, kind: KINDS.budget, data: { words: "Paused at $1.00.", pending: { kind: "budget", cap_usd: 1, spent_usd: 0.9, held_usd: 0, needs_usd: 0.4, least_cap_usd: 1.3, suggested_cap_usd: 2 } } } }], context);
    await journal.close(context);
    await store.release(claim);
  },
};

/** The state mirror's records of a terminal's home, as journal records of the run's root. */
const kept = (records) => records.map(({ data }) => [1, PANE_STATE, data]);
/** A run of the terminal `pane` on `store`, over, whose journal holds `records`. */
async function terminalRun(store, id, pane, records) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: `${pane} session` }, pane } });
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  const writes = [];
  for (const [conversationId, kind, data] of records) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  await commitWrites(journal, writes, context);
  await journal.close(context);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Session over.", endedAt: Date.now() });
}

test("every read of an agy terminal is the same without its state left whole: its conversation is read from the pieces it needs", async (t) => {
  const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
  await agentWithRevision(store);
  const { home, step } = agyHome(t);
  converse(step);
  await terminalRun(store, "run-1", "agy", kept(mirrored(home, 1)));
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const { answers, left } = await sameWithoutState(store, other, "run-1");
  assert.ok(left.length > 0 && left.every(({ kind, data }) => kind === PANE_STATE && data.piece), "its pieces, and nothing else, were left out");
  const said = JSON.stringify(answers.servedTimeline.value);
  assert.ok(said.includes("It is sunny.") && said.includes("read_file"), said.slice(0, 600));
});

test("a terminal whose journal holds kept state alone still reads as a terminal's run, the same with that state left out", async (t) => {
  for (const pane of ["grok", "agy"]) {
    const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
    await agentWithRevision(store);
    await terminalRun(store, "run-1", pane, [[1, PANE_STATE, { piece: "ab".repeat(32), data: "x".repeat(BIG) }], [1, PANE_STATE, { piece: "cd".repeat(32), data: "y".repeat(BIG) }]]);
    const { store: other } = await storeOn(t, { file, clock, role: "runner" });
    const { answers, left } = await sameWithoutState(store, other, "run-1");
    assert.equal(left.length, 2, `${pane}: both pieces were left out`);
    assert.ok(answers.servedTimeline.value && answers.view.value && answers.usage.value, JSON.stringify(answers).slice(0, 600));
  }
});

test("an imported run's reads are the same without kept state in its journal, the values cut from them among those", async (t) => {
  const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
  await agentWithRevision(store);
  const secret = "Copper9Lumen4Harbor";
  const entries = [
    { kind: "pi.user", model: [{ role: "user", content: `Sign in with password: ${secret}`, timestamp: clock.now }] },
    ...[...batch(0), blob(1)].map(([, kind, data]) => ({ kind, data })),
    { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: `Signed in with ${secret}.` }], timestamp: clock.now, stopReason: "stop" }] },
  ];
  await store.importRun({
    id: "run-1", agentId: "agent-1", revisionId: "rev-1", importedFrom: { source: "claude-code", session: "s-1" }, launch: { body: { input: { content: "Imported." }, title: "Example" } }, startedAt: clock.now, endedAt: clock.now + 1_000,
    transcript: [[{ type: "conversation", value: { id: 1 } }, ...entries.map((entry, i) => ({ type: "entry", value: { id: 10 + i, conversationId: 1, ...entry } }))]],
  });
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const { answers, left } = await sameWithoutState(store, other, "run-1");
  assert.equal(left.length, 2, "its batch and its blob");
  assert.ok(JSON.stringify(answers.cut).includes(secret), JSON.stringify(answers.cut).slice(0, 400));
  assert.ok(JSON.stringify(answers.timeline).includes("Signed in with") && !JSON.stringify(answers.timeline).includes(secret), "cut from its rows");
});

for (const [name, write] of Object.entries(RUNS)) {
  test(`every read of a run ${name} is the same without its harness's kept state`, async (t) => {
    const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
    await agentWithRevision(store);
    await write(store, "run-1", clock);
    const { store: other } = await storeOn(t, { file, clock, role: "runner" });
    const { answers, left } = await sameWithoutState(store, other, "run-1");
    assert.deepEqual([...new Set(left.map((entry) => entry.kind))].sort(), ["kernel.blob", "kernel.start"], "what was left out");
    assert.ok(left.every((entry) => entry.kind === "kernel.blob" || entry.data.name === "journal"), "and of the starts, the resume log's alone");
    // The reads said something of the run: its page, its rows, its lines and its open request.
    assert.equal(answers.view.value?.run_id ?? answers.view.value?.id, "run-1", JSON.stringify(answers.view).slice(0, 400));
    assert.ok(answers.servedTimeline.value.length > 0, JSON.stringify(answers.servedTimeline).slice(0, 400));
    // Lines are for a run that is over; what one at work has spent is its cost.
    assert.ok(answers.usage.value.lines ? answers.usage.value.lines.some((line) => line.meter === "tokens" && (line.usd ?? line.so_far_usd) > 0) : answers.spend.value.usd > 0, JSON.stringify([answers.usage, answers.spend]).slice(0, 600));
    assert.equal(answers.inFlight.value.length, name === "finished" || name === "paused at its cap" ? 0 : 1, "its request sent and not answered");
    t.diagnostic(`${name}: ${left.length} records left out; threw: ${Object.entries(answers).filter(([, each]) => each.threw).map(([key, each]) => `${key} (${each.threw})`).join("; ") || "none"}`);
  });
}

test("a state record comes as its ids, kind and name; a short one, any other start and an unknown shape come whole", async (t) => {
  const { store, file, clock } = await storeOn(t, { clock: { now: Date.now() } });
  await agentWithRevision(store);
  const { put, journal } = await cliRun(store, "run-1");
  const long = "é𝄞\\\" ".repeat(2_000);
  const nested = { note: { kind: "x", kind2: '"kind":"kernel.start","data":{"key":"journal:' }, long };
  await put(
    [7, "kernel.start", { key: "journal:0", stepId: "s0", name: "journal", replay: "journal", input: { long } }],
    [7, "kernel.start", { key: "journal:1", stepId: "s1", name: "journal", replay: "journal", input: { short: 1 } }],
    [7, "kernel.start", { key: "journal:2", stepId: "s2", name: "tool.write", input: { long } }],
    [7, "kernel.start", { key: "tool:journal:3", stepId: "s3", name: "tool.write", input: { long } }],
    [7, "kernel.blob", { hash: "ab", piece: 0, count: 1, text: long }],
    [7, "agentrun.pane.state", { piece: "cd", data: long }],
    [7, "agentrun.pane.state", { path: "p", sha256: "s", pieces: [long] }],
    [1, KINDS.message, { role: "person", ...nested }],
  );
  // As a session's own writer lays a record out (runner/sessions.ts): its ids after its data.
  const last = await journal.mintId();
  await commitWrites(journal, [{ type: "entry", value: { kind: "kernel.start", data: { key: "journal:4", stepId: "s4", name: "journal", input: { long } }, id: last, conversationId: 7 } }], context);
  await journal.close(context);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const read = async (options) => (await journalRecords(other.readJournal("run-1", options), context)).entries.toSorted((a, b) => a.id - b.id).slice(3);
  const [served, whole] = [await read(SERVED), await read()];
  assert.deepEqual(served.map((entry, i) => (JSON.stringify(entry) === JSON.stringify(whole[i]) ? "whole" : entry.data)), [
    { key: "journal:0", stepId: "s0", name: "journal" }, "whole", "whole", "whole", { hash: "ab" }, { piece: "cd" }, "whole", "whole", { key: "journal:4", stepId: "s4", name: "journal" },
  ]);
  const reads = other.readJournal("run-1", SERVED);
  assert.deepEqual(await reads.wholeEntries(whole.map((entry) => entry.id)), whole, "each whole when asked by its id");
  assert.deepEqual(await reads.wholeEntries([999_999]), [], "an id of no entry is left out");
});
