// Resume a claim from the root an earlier one left. Keep the persisted
// entries real, and supply the small inspection snapshots that distinguish
// an old prefix-only turn from a modern saved job end.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness, ROOT_CONVERSATION_ID as root } from "@earendil-works/pi-durable";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { WORKFLOW_FIRST } from "../dist/runner/workflow-first.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const runId = "run-1";
const first = "learn-reflect-run-1";
const second = first + ":round-2";
const saved = { state: "ended", summary: "original" };
const job = { kind: KINDS.jobEnd, data: { end: saved, endedAt: T0 } };
const end = { kind: KINDS.end, data: saved };
const input = (requestId, conversationId = root) => ({ type: "input", conversationId, requestId });
const prompt = (requestId, kept) => ({
  kind: KINDS.endOfRunTurn, data: { role: "person", text: "Reflect.", requestId, kept },
});
const snapshot = (requestId, kept) => ({ kind: KINDS.endOfRunKept, data: { requestId, kept } });

async function seed(store, clock, entries) {
  await queued(store);
  const claim = await store.claim(runId, "before", { leaseMs: 30_000 });
  const harness = await Harness.open(store.journal(claim), {
    registry: createRegistry(), models: () => undefined, onReport() {},
  }, ctx);
  try {
    const conversation = await harness.root(ctx);
    await harness.commit(async (tx) => {
      for (const entry of entries) await tx.appendEntry(conversation.id, entry);
    }, ctx);
  } finally {
    await harness.close(ctx);
  }
  clock.now = claim.until + 1;
}

function cli(state, events) {
  return {
    id: "scripted-cli", check: () => [],
    async open(_spec, io) {
      // Only a job looks up the model for a wrap-up note. Check the role
      // before the adapter has returned its session.
      io.models.note("recovery-probe");
      return {
        state,
        async settleOpenTurn() { events.push("settle"); this.state = "idle"; },
        async recover() { events.push("recover"); },
        async send(text, options) {
          events.push(["send", text, options?.id]);
          io.onEvent({ type: "text", delta: "Reply." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { events.push("wait"); return { status: "completed" }; },
        async interrupt() {},
        async close() {},
      };
    },
  };
}

async function resume(t, { entries, submissions, pi, state = "new", workflowFirst, follow, ask }) {
  const { store, clock } = await storeOn(t);
  await seed(store, clock, entries);
  const events = [];
  const requests = [];
  const claim = await store.claim(runId, "after", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  const writes = [];
  const commit = journal.commit.bind(journal);
  journal.commit = (batches, ...rest) => {
    for (const { type, value } of batches.flat()) {
      if (type === "submission") writes.push([type, value.requestId, value.status]);
      if (type === "entry" && [KINDS.jobEnd, KINDS.end, KINDS.endOfRunTurn, KINDS.endOfRunKept].includes(value.kind)) {
        writes.push([value.kind, value.data]);
      }
    }
    return commit(batches, ...rest);
  };
  const stage = journal.stage.bind(journal);
  const patches = [];
  journal.stage = (patch) => {
    if (patch.run) patches.push(patch.run);
    return stage(patch);
  };
  const wakes = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  if (submissions) {
    const open = Harness.open;
    t.mock.method(Harness, "open", async (...args) => {
      const harness = await open(...args);
      const inspect = harness.inspect.bind(harness);
      // Only the pre-open read. The later check for a live follow-up
      // sees the actual state of the journal.
      t.mock.method(harness, "inspect", async (context) => ({
        ...await inspect(context), submissions,
      }), { times: 1 });
      return harness;
    });
  }

  const adapter = piAdapterSpec({ script: [{ say: "Note." }], tools: {}, hooks }, { requests, price: () => 0.125 });
  const ticks = [];
  const now = () => {
    const tick = clock.now + ticks.length + 1;
    ticks.push(tick);
    return tick;
  };
  const loop = createAdapterLoop((claim, run) => ({
    ...(pi ? adapter(claim, run) : {
      adapter: cli(state, events), record: "loop", hooks, input: "Job.",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      runCap: {
        capUsd: () => undefined,
        modelOf(model) { if (model === "recovery-probe") events.push("job-note"); },
      },
    }),
    agentId: "agent-1", workflowFirst,
    ...(follow ? { cap: { capUsd: 1, followUpOf: () => ({ text: "Continue." }) } } : {}),
    async endOfRun(step) {
      events.push(["step", step.endedAt, step.keptOf(1), step.keptOf(2), step.keptOf(3)]);
      if (ask) events.push(["answer", await step.ask("Reflect.", {
        origin: "reflect", deadlineMs: 10_000, round: 2, keep: { value: "new" },
      })]);
    },
    endPatch: async () => ({ costUsd: requests.length * 0.125, metrics: { requests: requests.length } }),
  }), { now })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  await loop.start(claim);
  const row = await store.runs.get(runId);
  const trace = { events, writes, patches, wakes, ticks, state: row.state, endedAt: row.endedAt, cost: row.costUsd };
  return trace;
}

// Expected bytes at the journal and store boundaries. Clock samples
// start one tick after the prior lease expires.
const resumed = T0 + 30_001;
const step = (at, one, two) => ["step", at, one, two, undefined];
const one = { value: "one" };
function check(trace, events, { ticks = 0, requests = 0, writes = [], fresh, error } = {}) {
  const cost = requests * 0.125;
  const metrics = { requests };
  const at = fresh ? resumed + ticks : T0;
  const data = error ? { state: "failed", summary: error, cause: "internal" } : fresh ? { state: "ended" } : saved;
  const patch = {
    state: data.state, ...(error ? {} : { endedAt: at, keepsEnd: true }),
    summary: data.summary ?? null, costUsd: cost, costUpperBound: false, metrics,
  };
  const expected = {
    events,
    writes: [
      ...writes,
      ...(fresh ? [[KINDS.jobEnd, { end: data, endedAt: at }]] : []),
      [KINDS.end, { ...data, costUsd: cost, metrics }],
    ],
    patches: [patch], wakes: [{ runId, what: "answered" }],
    ticks: Array.from({ length: ticks }, (_, i) => resumed + i + 1),
    state: data.state, endedAt: error ? resumed : at, cost,
  };
  assert.deepEqual(trace, expected);
  assert.equal(JSON.stringify(trace), JSON.stringify(expected));
}

for (const pi of [true, false]) {
  test(`${pi ? "Pi" : "CLI"} restores a round's saved prompt data`, async (t) => {
    const entry = pi ? snapshot : prompt;
    const trace = await resume(t, {
      pi, ask: true, state: "open_turn",
      entries: [
        job, entry(first, one), entry(second, { value: "first" }),
        entry(second, { value: "last" }), entry(first + ":round-3", ["invalid"]),
      ],
    });
    const kept = { value: pi ? "first" : "last" };
    const answer = ["answer", { ended: true, answer: pi ? "Note." : "Reply.", kept }];
    const placed = ["submission", second, "placed"];
    const done = ["submission", second, "done"];
    const reply = [KINDS.endOfRunTurn, { role: "model", text: "Reply." }];
    if (pi) check(trace, [step(T0, one, kept), answer], { requests: 1, writes: [placed, done] });
    else check(trace, ["settle", step(T0, one, kept), ["send", "Reflect.", second], "wait", answer],
      { ticks: 1, writes: [reply, done] });
  });
}

for (const reset of [
  { kind: KINDS.turnStart, data: {} },
  { kind: KINDS.input, data: { text: "Job." } },
  { kind: KINDS.message, data: { role: "person", text: "New." } },
]) {
  test(`CLI: ${reset.kind} after the last ask clears the open turn but keeps its snapshot`, async (t) => {
    const trace = await resume(t, { entries: [job, prompt(first, one), reset], state: "open_turn" });
    check(trace, [step(T0, one)]);
  });
}

const flow = { name: "answer", digest: "d".repeat(16), revision: "one", input: {} };
const served = { kind: WORKFLOW_FIRST, data: { workflow: flow.name, digest: flow.digest, outcome: "answered" } };
const older = [job, end, { kind: KINDS.message, data: { role: "model", text: "Prior." } }];

test("the latest root input supersedes an older reflection and ignores a child reflection", async (t) => {
  const trace = await resume(t, { entries: older, submissions: [input(first), input("job"), input(second, 2)] });
  check(trace, ["job-note", ["send", "Job.", undefined], "wait", step(resumed + 4)], { fresh: true, ticks: 4 });
});

test("legacy reflection alone still seeks the saved end even without one", async (t) => {
  const submissions = [input("job"), input(first), input("child", 2), { ...input("later"), type: "tool" }];
  const trace = await resume(t, { entries: [], submissions });
  check(trace, [step(undefined)], { error: "the end-of-run turn is open, but the job's end was never kept before it" });
});

test("a served workflow takes precedence over the old prefix", async (t) => {
  const trace = await resume(t, { entries: [...older, served], submissions: [input(first)], workflowFirst: flow });
  check(trace, [step(resumed + 1)], { fresh: true, ticks: 1 });
});

test("a job kept after the last end prevents serving the workflow again", async (t) => {
  const trace = await resume(t, { entries: [...older, served, job], workflowFirst: flow });
  check(trace, [step(T0)]);
});

test("a follow-up already sent takes precedence over recovery", async (t) => {
  const trace = await resume(t, {
    entries: [job, { kind: KINDS.raise, data: { capUsd: 2, pause: "earlier" } }],
    follow: true,
  });
  check(trace, [["send", "Continue.", "agentrun:raise:earlier"], "wait", step(resumed + 4)], { fresh: true, ticks: 4 });
});
