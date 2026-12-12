// Exercise the two writers of the job end through the real loop and journal.
// Give each adapter clock read a distinct value, independent of the lease clock.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const runId = "run-1";
const prompt = "Review.";
const script = [{ say: "Answer." }, { say: "Note." }, { say: "Correction." }];

function cli(fail, requests) {
  return {
    id: "scripted-cli",
    check: () => [],
    async open(_spec, io) {
      const sent = (await io.writer.read()).some((row) => row.kind === "cli.sent");
      let result;
      return {
        state: sent ? "idle" : "new",
        async send(text) {
          requests.push(text);
          await io.writer.append([{ kind: "cli.sent", data: null }]);
          result = fail && text !== prompt ? { status: "failed", error: "hidden detail" } : { status: "completed" };
          if (result.status === "completed") io.onEvent({ type: "text", delta: text === prompt ? "Note." : "Answer." });
          io.onEvent({ type: "turn_end", ...result });
        },
        async turnEnd() { return result; },
        async settleOpenTurn() {},
        async recover() { assert.fail("no job to recover"); },
        async interrupt() {},
        async close() {},
      };
    },
  };
}

function record(journal, events) {
  const commit = journal.commit.bind(journal);
  const stage = journal.stage.bind(journal);
  let pending;
  journal.stage = (patch) => {
    pending = patch;
    return stage(patch);
  };
  journal.commit = async (batches, ...args) => {
    const patch = pending;
    pending = undefined;
    const writes = batches.flat();
    for (const { type, value } of writes) {
      if (type === "entry" && value.kind === "pi.assistant" && value.model?.[0]?.stopReason === "error") {
        events.push(["error", value.model[0].errorMessage]);
      }
      if (type === "submission" && value.requestId?.startsWith("learn-")) events.push(["request", value.requestId]);
    }
    const entries = writes.filter((w) => w.type === "entry").map((w) => w.value)
      .filter((e) => [KINDS.feedback, KINDS.jobEnd, KINDS.end].includes(e.kind));
    if (entries.length) {
      const take = patch?.take?.map(({ command, effect }) => [command, entries.find((e) => e.id === effect)?.kind]);
      events.push(["commit", entries.map(({ kind, data }) => [kind, data]), patch?.run, take]);
    }
    return commit(batches, ...args);
  };
  return journal;
}

async function setup(t, mode, fail = false) {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const requests = [];
  const spec = piAdapterSpec({ script: [...script], tools: {}, hooks }, { requests, price: () => 0.125 });
  async function drive({ command, step = true, loss, round = 1 } = {}) {
    const events = [];
    const claim = await store.claim(runId, "owner", { leaseMs: 60_000 });
    const delivered = Promise.withResolvers();
    let tick = clock.now;
    const now = () => {
      events.push(["clock", ++tick]);
      return tick;
    };
    const redact = heldRedactor((text) => {
      if (text.includes("hidden")) events.push(["redact", text]);
      return text.replaceAll("hidden", "[cut]");
    });
    const endOfRun = async (input) => {
      events.push(["step", input.endedAt, input.outcome]);
      if (loss !== "before") {
        const answer = await input.ask(prompt, { origin: "reflect", deadlineMs: 10_000, round });
        events.push(["answer", answer]);
      }
      if (loss) void loop.stop({ kind: "claim-lost" });
    };
    const loop = createAdapterLoop((claim, run) => ({
      ...(mode === "pi" ? spec(claim, run) : {
        adapter: cli(fail, requests), record: "loop", hooks, input: "Answer.",
        session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
        runCap: { capUsd: () => undefined, modelOf: () => undefined },
      }),
      agentId: "agent-1",
      endOfRun: step ? endOfRun : undefined,
      endPatch: async () => ({ costUsd: requests.length * 0.125, metrics: { round } }),
    }), { now })({
      journal: () => record(store.journal(claim), events),
      signal: new AbortController().signal, delivered: delivered.promise,
      flush: () => store.flush(), redact,
    });
    const done = loop.start(claim);
    if (command) assert.deepEqual(await loop.command(command), { taken: true });
    delivered.resolve();
    await done;
    if (loss) clock.now = claim.until + 1;
    const row = await store.runs.get(runId);
    return { events, row };
  }
  return { drive, store, clock };
}

// The CLI also reads its clock to write the input, turn and answer, and
// twice for a new reflection. Pi records its own messages and clock.
const clockAt = (at) => ["clock", at];
const cliJob = [clockAt(T0 + 1), clockAt(T0 + 2), clockAt(T0 + 3)];
const job = "agentrun.end-of-run.job";
const feedback = "agentrun.feedback";
const save = (at) => ["commit", [[job, { end: { state: "ended" }, endedAt: at }]], undefined, undefined];
const stepAt = (at) => ["step", at, "completed"];
const answer = (text) => ["answer", { ended: true, answer: text }];

function ask(mode, at, id) {
  const request = ["request", id];
  // Pi writes the submission and its update. The CLI writes one submission.
  return mode === "pi" ? [request, request] : [clockAt(at + 1), clockAt(at + 2), request];
}

// Compare the actual journal data and staged run patch in serialization order.
// The fixture charges 1/8 dollar per send, including every learning turn.
function end(costUsd, keptAt, round = 1, data = { state: "ended" }) {
  const metrics = { round };
  const run = {
    state: data.state,
    ...(keptAt === undefined ? {} : { endedAt: keptAt, keepsEnd: true }),
    summary: data.summary ?? null, costUsd, costUpperBound: false, metrics,
  };
  return ["commit", [["agentrun.end", { ...data, costUsd, metrics }]], run, undefined];
}

function check(actual, expected) {
  assert.deepEqual(actual.events, expected);
  assert.equal(JSON.stringify(actual.events), JSON.stringify(expected));
}

for (const mode of ["pi", "cli"]) {
  const input = mode === "pi" ? [] : cliJob;
  const at = T0 + (mode === "pi" ? 1 : 4);
  const first = [...input, clockAt(at), save(at), stepAt(at)];
  const request = "learn-reflect-run-1";

  test(`${mode} without an end step samples no job-end clock and saves no job end`, async (t) => {
    const { drive } = await setup(t, mode);
    const plain = await drive({ step: false });
    check(plain, [...input, end(0.125)]);
    assert.equal(plain.row.endedAt, T0);
  });

  test(`${mode} loses the claim before the first ask and resumes at the saved time`, async (t) => {
    const { drive } = await setup(t, mode);
    const lost = await drive({ loss: "before" });
    check(lost, first);
    assert.equal(lost.row.endedAt, null);

    const resumed = await drive();
    check(resumed, [
      stepAt(at), ...ask(mode, T0 + 60_001, request), answer("Note."), end(0.25, at),
    ]);
    assert.deepEqual([resumed.row.endedAt, resumed.row.costUsd], [at, 0.25]);
  });

  test(`${mode} feedback takes its steer with the second job end and reuses its answer after loss`, async (t) => {
    const { drive, store, clock } = await setup(t, mode);
    const initial = await drive();
    check(initial, [...first, ...ask(mode, at, request), answer("Note."), end(0.25, at)]);
    clock.now += 1000;

    // Keep two distinct job ends in the same root. The feedback round carries
    // a summary the first lacks, and its own timestamp belongs only to feedback.
    const kept = { state: "ended", summary: "hidden feedback", endedAt: at };
    const body = { text: "Fix.", feedback: { round: "correction", correct: false, kept } };
    const command = await store.runs.reopen(runId, { kind: "steer", body }, { endedAt: at });
    const lost = await drive({ command, round: 2, loss: "after" });
    const stamp = T0 + 1001;
    const corrected = { state: "ended", summary: "[cut] feedback" };
    const response = answer(mode === "pi" ? "Correction." : "Note.");
    check(lost, [
      clockAt(stamp), ["redact", "hidden feedback"],
      ["commit", [
        [feedback, { round: "correction", correct: false, text: "Fix.", requestId: `agentrun:command:${command.id}`, at: stamp }],
        [job, { end: corrected, endedAt: at }],
      ], undefined, [[command.id, feedback]]],
      stepAt(at), ...ask(mode, stamp, "learn-reflect-run-1:round-2"), response,
    ]);
    assert.equal(lost.row.endedAt, null);
    const resumed = await drive({ round: 2 });
    check(resumed, [stepAt(at), response, end(0.375, at, 2, corrected)]);
    assert.deepEqual([resumed.row.summary, resumed.row.endedAt, resumed.row.costUsd], ["[cut] feedback", at, 0.375]);
  });
}

test("a failed CLI turn restores its redacted error answer from the saved end", async (t) => {
  const { drive } = await setup(t, "cli", true);
  const lost = await drive({ loss: "before" });
  const at = T0 + 3;
  const failed = { state: "failed", summary: "[cut] detail", cause: "harness_error" };
  const cut = ["redact", "hidden detail"];
  const step = ["step", at, "failed"];
  check(lost, [
    clockAt(T0 + 1), clockAt(T0 + 2), cut, cut, clockAt(at), cut,
    ["commit", [[job, { end: failed, failedWith: "[cut] detail", endedAt: at }]], undefined, undefined],
    step,
  ]);
  const resumed = await drive();
  check(resumed, [
    step, ...ask("cli", T0 + 60_001, "learn-reflect-run-1"), answer("Note."),
    clockAt(T0 + 60_004), ["error", "[cut] detail"], end(0.25, at, 1, failed),
  ]);
  assert.equal(resumed.row.endedAt, at);
});
