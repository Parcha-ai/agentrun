// A media program's job rows under the render memo (store-reads/journal.ts rendersKept, its shared render): a job's state
// is read from its run's journal alone (media-jobs.ts: its intent, its receipt, its answer, a cancel, the run's end and the
// ledger's booking of its call), so each change of it is a new entry, which moves the journal's revision the memo is keyed
// by. An unchanged read takes the rows rendered last, its jobs with them (none read again); the read after a job's answer
// or its booking renders it again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { storeOn } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { journalRevisionOf, timelineRenders } = await import("../dist/store-reads/journal.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { MEDIA_ENTRY, mediaJobReads } = await import("../dist/store-reads/media-jobs.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const step = "a".repeat(64), call = `media-${step}`;
const job = { step, index: 1, digest: "d".repeat(64), model: "demo/edit" };
const deps = { serverSecrets: () => [], keyEnv: () => ({}) };

async function renders(read) {
  const seen = [];
  let jobReads = 0;
  timelineRenders.seen = (runId) => seen.push(runId);
  mediaJobReads.seen = () => { jobReads += 1; };
  try { return { rows: await read(), renders: seen, jobReads }; } finally { timelineRenders.seen = undefined; mediaJobReads.seen = undefined; }
}
const jobOf = (rows) => rows.find((row) => row.kind === "tool_use" && row.tool_use_id === call)?.media_job;

test("a live media job's row is kept while nothing changes, and its answer and its booking, each a new entry, render it again", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Media" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Media", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim("run-1", "runner-a", { leaseMs: 600_000 }));
  t.after(() => journal.close());
  const add = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  // The paid-tools ledger's own conversation, as the runner opens it (its id minted from the same space as entries').
  const SESSION = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: SESSION } },
    await add(ROOT, KINDS.sessionKey, { key: TOOL_SESSION, conversation: SESSION }),
    await add(ROOT, MEDIA_ENTRY, { type: "start", until: Date.now() + 600_000, fingerprint: "f" }),
    await add(ROOT, MEDIA_ENTRY, { type: "job", job }),
    await add(SESSION, RUNNER_RECORDS.request, { turn: 1, call, heldUsd: 0.125, at: "2026-12-14T00:00:00Z" }),
    await add(ROOT, MEDIA_ENTRY, { type: "job", job: { ...job, request_id: "request-1", usd: 0.125, wakeAt: 0, polls: 0 } }),
  ], context);
  const revision = async () => journalRevisionOf((await journalRecords(store.readJournal("run-1"), context)).entries);

  const first = await servedTimelineRows(deps, store, "run-1", context);
  assert.deepEqual(jobOf(first), { index: 1, model: "demo/edit", status: "running", meter: "pending" }, JSON.stringify(first.map((row) => [row.kind, row.tool_name])));
  const head = await revision();
  const again = await renders(() => servedTimelineRows(deps, store, "run-1", context));
  assert.deepEqual(again.renders, [], "an unchanged read renders nothing: it takes the kept rows");
  assert.equal(again.jobReads, 0, "and reads no job: the kept rows carry them");
  assert.deepEqual(jobOf(again.rows), jobOf(first));

  // The job's answer: a new entry, so a new revision, and the next read renders it, completed.
  await commitWrites(journal, [await add(ROOT, MEDIA_ENTRY, { type: "answer", record: { index: 1, kind: "run", digest: job.digest, result: { files: [{}] } }, receipt: { ...job, request_id: "request-1", usd: 0.125 } })], context);
  assert.notEqual(await revision(), head, "a job's change is a new entry: the journal's revision moves");
  const answered = await renders(() => servedTimelineRows(deps, store, "run-1", context));
  assert.ok(answered.renders.length > 0, "rendered again");
  assert.equal(answered.jobReads, answered.renders.length, "its jobs read once a render");
  assert.deepEqual(jobOf(answered.rows), { index: 1, model: "demo/edit", status: "completed", outputs: 1, meter: "pending" });

  // Its booking (the ledger's turn for its call): a new entry too, and the next read meters it.
  const before = await revision();
  await commitWrites(journal, [await add(SESSION, RUNNER_RECORDS.turn, { turn: 1, usd: 0.1 })], context);
  assert.notEqual(await revision(), before);
  const booked = await renders(() => servedTimelineRows(deps, store, "run-1", context));
  assert.ok(booked.renders.length > 0, "rendered again");
  assert.deepEqual(jobOf(booked.rows), { index: 1, model: "demo/edit", status: "completed", outputs: 1, meter: "metered", runner_metered_usd: 0.1 });
});

test("a job's model goes through the run's cut on the served timeline, on the read that renders it and on the one that takes the kept rows", async (t) => {
  const held = "held-value-1234";
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Media" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Media", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim("run-1", "runner-a", { leaseMs: 600_000 }));
  t.after(() => journal.close());
  const add = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, data } });
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  await commitWrites(journal, [
    await add(MEDIA_ENTRY, { type: "start", until: Date.now() + 600_000, fingerprint: "f" }),
    await add(MEDIA_ENTRY, { type: "job", job: { ...job, model: `demo/${held}` } }),
  ], context);
  const served = { ...deps, serverSecrets: () => [held] };

  const first = await renders(() => servedTimelineRows(served, store, "run-1", context));
  assert.ok(first.renders.length > 0, "the first read renders");
  assert.equal(jobOf(first.rows)?.model, "demo/[redacted]", "the held value is cut from the model");
  const again = await renders(() => servedTimelineRows(served, store, "run-1", context));
  assert.deepEqual(again.renders, [], "an unchanged read takes the kept rows");
  assert.equal(jobOf(again.rows)?.model, "demo/[redacted]", "and its model is cut as the render cut it");
  assert.ok(!JSON.stringify(again.rows).includes(held), "no row shows the held value");
});
