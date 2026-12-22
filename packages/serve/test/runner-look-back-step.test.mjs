// Exercise the step from the real adapter loop, including a command
// arriving inside the grader's commit. No wall-clock waits.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { format } from "node:util";
import { Harness } from "@earendil-works/pi-durable";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const runId = "run-1";
const id = "learn-reflect-run-1";
const options = { origin: "reflect", deadlineMs: 10_000 };
const also = [{ table: "channel_told", row: { channel: "learning:test", marker: "step" } }];

function cli(sends) {
  return {
    id: "step-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text, opts) {
          if (text === "Ask") sends.push(opts.id);
          io.onEvent({ type: "text", delta: text === "Ask" ? "Note." : "Answer." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
}

async function drive(t, { pi, asks, close, cut, fail } = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "owner", { leaseMs: 60_000 });
  const stop = cut && await store.command(runId, { kind: "stop", body: {} });
  const journal = store.journal(claim);
  const events = [], writes = [], wakes = [], ticks = [], sends = [], requests = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  const stage = t.mock.method(journal, "stage");
  const log = (cut || fail || close) && t.mock.method(console, "warn", () => {});
  // Replace only the close notification between the job end and the
  // step. Put native Promise observers either side of its registration.
  let harness, registration;
  const closed = Promise.withResolvers();
  const open = Harness.open;
  if (close) t.mock.method(Harness, "open", async (...args) => (harness = await open(...args)));
  const commit = journal.commit.bind(journal);
  journal.commit = (batches, ...rest) => {
    for (const { type, value } of batches.flat()) {
      if (type === "submission" && value.requestId?.startsWith("learn-")) writes.push([value.requestId, value.status]);
      if (type !== "entry") continue;
      if ([KINDS.jobEnd, KINDS.endOfRunKept, KINDS.endOfRunTurn, KINDS.compared, KINDS.end].includes(value.kind)) writes.push([value.kind, value.data]);
      if (close && value.kind === KINDS.jobEnd) {
        const before = () => events.push("before");
        closed.promise.then(before, before);
        registration = t.mock.method(harness.closed, "then", (yes, no) => {
          events.push(["registered", typeof yes, typeof no]);
          return closed.promise.then(yes, no);
        });
      }
      if (stop && value.kind === KINDS.compared) void loop.stop({ kind: "command", commandId: stop.id });
    }
    return commit(batches, ...rest);
  };
  let fire;
  const schedule = setTimeout;
  if (cut === "late") t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 2_000 && events.includes("compare")) fire = fn;
    else return schedule(fn, ms, ...args);
  });
  const adapter = piAdapterSpec({ script: [{ say: "Answer." }, { say: "Note." }], tools: {}, hooks }, { requests, price: () => 0.125 });
  const loop = createAdapterLoop((claim, run) => ({
    ...(pi ? adapter(claim, run) : {
      adapter: cli(sends), record: "loop", hooks, input: "Job",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf() {} },
    }),
    agentId: "agent-1",
    async endOfRun(input) {
      if (close) {
        registration.mock.restore();
        const after = () => events.push("after");
        closed.promise.then(after, after);
        input.signal.addEventListener("abort", () => events.push(input.signal.reason.message));
        closed[close]();
        await closed.promise.catch(() => {});
      }
      if (cut && !input.cut) {
        events.push("compare");
        return { compared: { verdict: "same" } };
      }
      if (input.cut) {
        events.push(input.cut);
        await input.ask("Ask", options).catch((e) => events.push(e.message));
        if (cut === "late") fire();
      }
      if (fail) throw new Error("private detail");
      for (const opts of asks ?? []) events.push(await input.ask("Ask", opts));
      return { also };
    },
    endPatch: async () => ({ costUsd: requests.length * 0.125, metrics: { requests: requests.length } }),
  }), { now: () => { ticks.push(T0 + ticks.length + 1); return ticks.at(-1); } })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text.replace("private", "[cut]")),
  });
  await loop.start(claim);
  const { state, endedAt, costUsd } = await store.runs.get(runId);
  const patches = stage.mock.calls.map(({ arguments: [patch] }) => patch).filter((patch) => patch.run);
  const warnings = log ? log.mock.calls.map((call) => format(...call.arguments) + "\n").join("") : "";
  const trace = { events, sends, writes, patches, wakes, ticks, state, endedAt, costUsd, warnings };
  return trace;
}

// Use fresh stores so a cached answer cannot hide different first sends.
// JS callers can omit even the two required fields.
for (const field of ["again", "round", "step", "keep", "origin", "deadlineMs"]) {
  test(`ask with absent and explicit undefined ${field}`, async (t) => {
    const absent = { ...options };
    delete absent[field];
    const first = await drive(t, { asks: [absent, absent] });
    const explicit = { ...absent, [field]: undefined };
    assert.deepEqual(await drive(t, { asks: [explicit, explicit] }), first);
    assert.deepEqual(first.sends, [id]);
    assert.deepEqual(first.events, Array(2).fill({ ended: true, answer: "Note." }));
    assert.deepEqual(first.writes.slice(1, -1), [
      [KINDS.endOfRunTurn, { role: "person", text: "Ask", requestId: id }],
      [KINDS.endOfRunTurn, { role: "model", text: "Note." }], [id, "done"],
    ]);
  });
}

for (const pi of [false, true]) {
  test(`${pi ? "Pi" : "CLI"} keeps the step ID ahead of again`, async (t) => {
    const keep = { version: 1 };
    const requestId = id + ":round-3:compile-2";
    const trace = await drive(t, { pi, asks: [{ ...options, again: true, round: 3, step: "compile-2", keep }] });
    assert.deepEqual(trace.events, [{ ended: true, answer: "Note.", kept: keep }]);
    assert.deepEqual(trace.writes.slice(1, -1), pi ? [
      [KINDS.endOfRunKept, { requestId, kept: keep }], [requestId, "placed"], [requestId, "done"],
    ] : [
      [KINDS.endOfRunTurn, { role: "person", text: "Ask", requestId, kept: keep }],
      [KINDS.endOfRunTurn, { role: "model", text: "Note." }], [requestId, "done"],
    ]);
    assert.deepEqual(trace.ticks, Array.from({ length: pi ? 1 : 6 }, (_, i) => T0 + i + 1));
    assert.equal(trace.costUsd, pi ? 0.25 : 0);
    assert.equal(trace.endedAt, T0 + (pi ? 1 : 4));
    assert.deepEqual(trace.patches[0].also, also);
    assert.deepEqual(trace.wakes, [{ runId, what: "answered" }]);
  });
}

for (const close of ["resolve", "reject"]) {
  test(`step close order on ${close}`, async (t) => {
    const trace = await drive(t, { close });
    assert.deepEqual(trace.events, [["registered", "function", "function"], "before", "the Session closed", "after"]);
    assert.equal(trace.warnings, "");
  });
}

for (const cut of [undefined, "rows", "late", "throw"]) {
  test(`step warnings and rows on ${cut ?? "ordinary failure"}`, async (t) => {
    const trace = await drive(t, { cut, fail: !cut || cut === "throw" });
    assert.deepEqual(trace.events, cut ? ["compare", "stopped-looking", "a cut run's end-of-run step asks nothing"] : []);
    assert.equal(trace.warnings, cut === "rows" ? "" : cut === "late"
      ? "[runner] run-1: its end-of-run step gave no answer within 2 s; the end is written without it\n"
      : "[runner] run-1: its end-of-run step failed: [cut] detail\n");
    assert.deepEqual(trace.sends, []);
    assert.equal(trace.state, "ended");
    assert.equal(trace.endedAt, T0 + 4);
    const [patch] = trace.patches;
    assert.deepEqual(patch.also, cut === "rows" ? also : undefined);
    assert.deepEqual(patch.take, cut ? [{ command: 1, effect: patch.effect }] : undefined);
    if (cut) assert.deepEqual(trace.writes[1], [KINDS.compared, { verdict: "same" }]);
  });
}
