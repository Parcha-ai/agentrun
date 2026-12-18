// A pi run whose turn the provider's content filter stopped, its job's end kept before the end-of-run step (keepJobEnd),
// whose runner then stopped before it wrote the run's end: the next claim ends the run on that kept end (jobEndKept),
// and its trace still reads the model error the turn failed on, held beside the end for the trace alone
// (loop-trace.ts withModelError). The end it writes is the kept one, unchanged; any other model error stays
// `run-failed`. The journal is seeded as the stopped claim left it, and the next claim runs the real adapter loop.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { traceFailure } from "../dist/runner/loop-trace.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const runId = "run-1";
/** The end a pi turn that failed with no words of its own is kept with: its model error is the journal's alone. */
const PI_END = { state: "failed", summary: "the run gave no answer (failed)", cause: "model_error" };
const FILTERED = "Response incomplete: content_filter";
const REFUSED = '401: {"message":"User not found","code":401}';
/** pi's answer that ended its turn on a model error, as pi journals it. */
const errorAnswer = (words) => ({
  kind: "pi.assistant",
  model: [{ role: "assistant", content: [], api: "faux", provider: "faux", model: "faux-1", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "error", errorMessage: words, timestamp: T0 }],
});
const kept = { kind: KINDS.jobEnd, data: { end: PI_END, endedAt: T0 } };

/** A CLI whose session the next claim finds idle: it sends nothing on a kept end. */
const scriptedCli = {
  id: "scripted-cli", check: () => [],
  async open() {
    return { state: "new", async settleOpenTurn() {}, async recover() {}, async send() {}, async turnEnd() { return { status: "completed" }; }, async interrupt() {}, async close() {} };
  },
};

/** The run's end as the next claim writes it, on a journal the stopped claim left with `entries`. */
async function resumed(t, entries, { cli = false } = {}) {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const before = await store.claim(runId, "before", { leaseMs: 30_000 });
  const harness = await Harness.open(store.journal(before), { registry: createRegistry(), models: () => undefined, onReport() {} }, ctx);
  try {
    const conversation = await harness.root(ctx);
    await harness.commit(async (tx) => { for (const entry of entries) await tx.appendEntry(conversation.id, entry); }, ctx);
  } finally {
    await harness.close(ctx);
  }
  // The stopped claim's lease runs out; the next runner claims the run.
  clock.now = before.until + 1;
  const claim = await store.claim(runId, "after", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  const written = [];
  const commit = journal.commit.bind(journal);
  journal.commit = (batches, ...rest) => {
    for (const { type, value } of batches.flat()) if (type === "entry" && value.kind === KINDS.end) written.push(value.data);
    return commit(batches, ...rest);
  };
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  const adapter = piAdapterSpec({ script: [{ say: "Note." }], tools: {}, hooks }, { requests: [], price: () => 0 });
  let steps = 0;
  const loop = createAdapterLoop((one, run) => ({
    ...(cli ? {
      adapter: scriptedCli, record: "loop", hooks, input: "Job.",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf() {} },
    } : adapter(one, run)), agentId: "agent-1",
    async endOfRun() { steps += 1; },
    endPatch: async () => ({ costUsd: 0, metrics: { requests: 0 } }),
  }), { now: () => (clock.now += 1) })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  const end = await loop.start(claim);
  return { end, written, steps };
}

test("a pi run stopped on the content filter, its runner gone between keeping its job's end and writing the run's end: the next claim's trace ends moderated, on the kept end unchanged", async (t) => {
  const { end, written, steps } = await resumed(t, [errorAnswer(FILTERED), kept]);
  assert.equal(steps, 1, "the next claim runs the end-of-run step on the kept end");
  assert.deepEqual([end.state, end.error?.code, end.error?.message], ["failed", "run-failed", PI_END.summary]);
  assert.equal(traceFailure(end), "moderated");
  assert.deepEqual(written, [{ ...PI_END, costUsd: 0, metrics: { requests: 0 } }], "the end written is the kept one");
  assert.ok(!JSON.stringify(written).includes(FILTERED) && !JSON.stringify(end).includes(FILTERED), "the provider's words are on neither end");
});

test("the same with any other model error (a refused key): run-failed", async (t) => {
  const { end, written } = await resumed(t, [errorAnswer(REFUSED), kept]);
  assert.equal(traceFailure(end), "run-failed");
  assert.deepEqual(written, [{ ...PI_END, costUsd: 0, metrics: { requests: 0 } }]);
});

test("a content-filter error answer before a later answer the turn went on to is not the one its end is: run-failed", async (t) => {
  const later = { kind: "pi.assistant", model: [{ ...errorAnswer(FILTERED).model[0], stopReason: "stop", errorMessage: undefined, content: [{ type: "text", text: "Done." }] }] };
  const { end } = await resumed(t, [errorAnswer(FILTERED), later, kept]);
  assert.equal(traceFailure(end), "run-failed");
});

test("an answer the end-of-run turn gave after the kept end is not the turn's: the model error read is the one before it, moderated", async (t) => {
  const note = { kind: "pi.assistant", model: [{ ...errorAnswer(FILTERED).model[0], stopReason: "stop", errorMessage: undefined, content: [{ type: "text", text: "Note." }] }] };
  const { end } = await resumed(t, [errorAnswer(FILTERED), kept, note]);
  assert.equal(traceFailure(end), "moderated");
});

test("a kept pi end in words of its own (not one with no answer) reads no model error, as its run read serves none: run-failed", async (t) => {
  const own = { state: "failed", summary: "a tool call faulted on every restart: fetch", cause: "internal" };
  const { end, written } = await resumed(t, [errorAnswer(FILTERED), { kind: KINDS.jobEnd, data: { end: own, endedAt: T0 } }]);
  assert.equal(traceFailure(end), "run-failed");
  assert.deepEqual(written, [{ ...own, costUsd: 0, metrics: { requests: 0 } }]);
});

test("a CLI's kept end with no words reads no earlier turn's error answer (its run read serves the newest row alone): run-failed", async (t) => {
  const cliEnd = { state: "failed", summary: "the run gave no answer (failed)", cause: "harness_error" };
  const earlier = { kind: "pi.assistant", model: [{ ...errorAnswer("scripted-cli: content_filter: the model provider stopped this answer").model[0], api: "adapter", provider: "scripted-cli", model: "scripted-cli" }] };
  const { end } = await resumed(t, [earlier, { kind: KINDS.message, data: { role: "person", text: "and then?" } }, { kind: KINDS.jobEnd, data: { end: cliEnd, endedAt: T0 } }], { cli: true });
  assert.equal(traceFailure(end), "run-failed");
});
