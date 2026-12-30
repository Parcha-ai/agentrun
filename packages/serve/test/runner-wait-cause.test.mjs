// Observe the runner at its journal boundary. A host that immediately lets go of its hold
// takes the question from a running row to a parked one without polling or a clock race.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { turnEndedOnAsk } from "../dist/store-reads/journal.js";
import { heldWait } from "../dist/held-waits.js";
import { browserAsk, handBackTarget } from "../dist/browser-commands.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { adapterRunSpecFromLaunch } from "../dist/runner/adapter-run-spec.js";
import { Gate } from "../dist/runner/loop.js";
import { heldRedactor, keepText } from "../dist/runner/redact.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";

async function runToPark(t, prior = []) {
  const { store, dir } = await storeOn(t);
  const gateway = await startFauxGateway({
    call: () => ({ name: "ask_person", input: { question: "Which floor?" } }),
  });
  t.after(() => gateway.close());
  const model = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const launch = { input: { content: "Book a room." }, title: "Room", place: { mode: "runner" }, model };
  await store.agents.create({ id: "desk", name: "Desk" }, {
    id: "one", kind: "agentic", body: { instructions: "Ask.", tools: ["ask_person"] },
  });
  await store.runs.create({ id: "room", agentId: "desk", revisionId: "one" }, { body: launch });
  const claim = await store.claim("room", "worker", { leaseMs: 60_000 });
  const trace = [];
  const journal = store.journal(claim);
  const expect = Gate.prototype.expect;
  t.mock.method(Gate.prototype, "expect", function (match, patch) {
    if (patch.run?.summary === "Waiting for your reply") trace.push(["expect", patch.run]);
    return expect.call(this, match, patch);
  });
  const stage = journal.stage.bind(journal);
  let effect;
  t.mock.method(journal, "stage", (patch) => {
    if (patch.run?.summary === "Waiting for your reply") {
      trace.push(["stage", patch.run]);
      effect = patch.effect;
    }
    stage(patch);
  });
  const commit = journal.commit.bind(journal);
  t.mock.method(journal, "commit", async (batches, receive, context) => {
    const ask = batches.flat().find((w) => w.type === "entry" && w.value.kind === "agentrun.person.asked");
    if (ask) {
      assert.equal(effect, ask.value.id);
      trace.push(["commit", JSON.stringify(ask.value.data)]);
    }
    const result = await commit(batches, receive, context);
    if (ask) trace.push(["stored", result.stored]);
    return result;
  });

  const deps = {
    env: {}, data: dir, store, sealKey: Buffer.alloc(32), journal: (claim) => store.journal(claim),
    routeOf: async () => ({
      model: model.modelId,
      provider: { api: "anthropic-messages", origin: gateway.url, credential: () => "fixture" },
      price: () => 0, outputCeiling: 8192, cost: { input: 0, output: 0 },
    }),
    computerForClaim: async () => ({ release: async () => {} }),
  };
  const hold = async (_harness, callId, since) => {
    trace.push(["hold", callId, since]);
    return { lapsed: Promise.resolve(), drop: () => {}, confirmed: () => trace.push(["lapse"]) };
  };
  const makeLoop = createAdapterLoop(async (claim, run) => {
    const spec = await adapterRunSpecFromLaunch(launch, run, deps, claim);
    return { ...spec, lifecycle: { ...spec.lifecycle, personWait: [hold] } };
  }, {
    now: () => T0,
    beforePersonWait: async () => {
      if (!prior.length) return;
      // Seed what an earlier claim wrote, outside the gate we are observing.
      const writes = [];
      for (const data of prior) {
        const value = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.person.asked", data };
        writes.push({ type: "entry", value });
      }
      await commitWrites({ commit }, writes, BACKGROUND_CONTEXT);
    },
  });
  const loop = makeLoop({
    journal: () => journal, flush: () => store.flush(), signal: new AbortController().signal,
    redact: heldRedactor(keepText),
  });
  assert.deepEqual(await loop.start(claim), { state: "parked", forMessage: true });
  return trace;
}

const parking = [
  ["expect", { state: "parked", sharesOn: true, summary: "Waiting for your reply" }],
  ["stage", { state: "parked", sharesOn: true, summary: "Waiting for your reply" }],
  ["commit", '{"callId":"toolu_faux_1"}'],
  ["stored", 1],
];

test("the held question and its park stage their row changes on their own journal entries", async (t) => {
  assert.deepEqual(await runToPark(t), [
    ["hold", "toolu_faux_1", 1794114000000],
    ["expect", { summary: "Waiting for your reply" }],
    ["stage", { summary: "Waiting for your reply" }],
    ["commit", '{"callId":"toolu_faux_1","inClaim":true,"at":1794114000000}'],
    ["stored", 1],
    ["lapse"],
    ...parking,
  ]);
});

test("a replay keeps the first matching start without writing a second held marker", async (t) => {
  const trace = await runToPark(t, [
    { callId: "other", inClaim: true, at: T0 - 300 },
    { callId: "toolu_faux_1", inClaim: true, at: T0 - 200 },
    { callId: "toolu_faux_1", inClaim: true, at: T0 - 100 },
  ]);
  assert.deepEqual(trace, [["hold", "toolu_faux_1", 1794113999800], ["lapse"], ...parking]);
});

const handover = {
  kind: "agent.handover",
  data: {
    state: "waiting", id: "browser-1", session: "session", instruction: "Choose a seat.",
    completion_condition: "The seat is selected.",
    asked_at: "2026-11-08T05:00:00.000Z", expires_at: "2026-11-08T05:01:00.000Z",
  },
};
const handBack = (ask) => ({
  id: 1, kind: "browser_hand_back", body: { ask, outcome: "done", at: T0 + 1 }, takenAt: null, refused: null,
});

test("a queued hand-back answers only its own ask, and expiry closes it at the bound", () => {
  const entries = [handover];
  assert.equal(browserAsk(entries, [handBack("other")], T0 + 59_999)?.id, "browser-1");
  assert.equal(browserAsk(entries, [handBack("browser-1")], T0 + 2), undefined);
  assert.equal(browserAsk(entries, [], T0 + 60_000), undefined);
  assert.deepEqual(handBackTarget(entries, [], T0 + 60_000), { id: "browser-1", answer: "expired" });
});

test("after a reply the previous turn cannot supply the next question", () => {
  const ask = (id) => [
    { kind: "pi.assistant", model: [{
      role: "assistant", stopReason: "toolUse", timestamp: T0,
      content: [{ type: "toolCall", id, name: "ask_person", arguments: { question: "Where?" } }],
    }] },
    { kind: "pi.tool-result", model: [{
      role: "tool", toolCallId: id, content: [{ type: "text", text: "ok" }], timestamp: T0,
    }] },
  ];
  const first = ask("a");
  const answered = [...first, { kind: "pi.user", model: [{ role: "user", content: "Here.", timestamp: T0 }] }];
  assert.equal(turnEndedOnAsk(first), "a");
  assert.equal(turnEndedOnAsk(answered), undefined);
  assert.equal(turnEndedOnAsk([...answered, ...ask("b")]), "b");
});

test("a terminal row and a reopened row without a runner hold no question", () => {
  const row = { summary: "Waiting for your reply", runner: "worker", state: "running" };
  assert.equal(heldWait(row), true);
  assert.equal(heldWait({ ...row, state: "ended" }), false);
  assert.equal(heldWait({ ...row, runner: null }), false);
});

// Exercise the synchronous matches separately from the two real commits above.
test("wait predicates distinguish a held question, its answer and no evidence for this call", async () => {
  const { questionWait } = await import("../dist/runner/wait-cause.js");
  const mark = (data) => ({ kind: "agentrun.person.asked", data });
  const held = mark({ callId: "a", inClaim: true, at: 0 });
  const answer = mark({ callId: "a", inClaim: true, answered: true });
  const other = mark({ callId: "b", inClaim: true, answered: true });
  for (const [name, entries, state, since] of [
    ["no entries", [], "no-evidence", undefined],
    ["parked", [mark({ callId: "a" })], "no-evidence", undefined],
    ["different kind", [{ ...held, kind: "agent.handover" }], "no-evidence", undefined],
    ["different call", [other], "no-evidence", undefined],
    ["missing time", [mark({ callId: "a", inClaim: true })], "no-evidence", undefined],
    ["text time", [mark({ callId: "a", inClaim: true, at: "1" })], "no-evidence", undefined],
    ["first start", [held, mark({ callId: "a", inClaim: true, at: 1 })], "open", 0],
    ["another answer", [held, other], "open", 0],
    ["answered", [held, answer], "resolved", 0],
    ["answer alone", [answer], "resolved", undefined],
  ]) {
    assert.deepEqual(questionWait(entries, "a"), { state, since }, name);
  }
});

test("wait predicates see only the root supplied by the loop, even with a matching child answer", async () => {
  const { entriesOf } = await import("../dist/runner/loop.js");
  const { questionWait } = await import("../dist/runner/wait-cause.js");
  const root = { kind: "agentrun.person.asked", data: { callId: "a", inClaim: true, at: 10 } };
  const child = { kind: root.kind, data: { callId: "a", answered: true } };
  const journal = {
    scanEntries: async ({ conversationId }) => ({ items: conversationId === 1 ? [root] : [child] }),
  };
  const entries = await entriesOf(journal, 1, BACKGROUND_CONTEXT);
  assert.deepEqual(questionWait(entries, "a"), { state: "open", since: 10 });
});

test("wait predicates match the summary gate before a replay has a start time", async () => {
  const { holdsQuestion, answersQuestion } = await import("../dist/runner/wait-cause.js");
  assert.equal(holdsQuestion({ callId: "a", inClaim: true }, "a"), true);
  assert.equal(holdsQuestion({ callId: "a", inClaim: true }, "b"), false);
  assert.equal(holdsQuestion({ callId: "a" }, "a"), false);
  assert.equal(answersQuestion({ callId: "a", answered: true }, "a"), true);
  assert.equal(answersQuestion({ callId: "a", answered: true }, "b"), false);
  assert.equal(answersQuestion({ callId: "a", answered: false }, "a"), false);
});

test("wait predicates register and clear a browser summary only for its own id", async () => {
  const { waitingHandoverId, handoverWait } = await import("../dist/runner/wait-cause.js");
  const { kind, data } = handover;
  assert.equal(waitingHandoverId(kind, data), "browser-1");
  assert.equal(waitingHandoverId("other", data), undefined);
  assert.equal(waitingHandoverId(kind, null), undefined);
  assert.equal(waitingHandoverId(kind, { state: "waiting", id: 7 }), undefined);
  assert.equal(handoverWait(data, "other"), "no-evidence");
  assert.equal(handoverWait(data, "browser-1"), "open");
  for (const state of ["done", "cancelled", "expired", "unknown"]) {
    const answer = { state, id: "browser-1" };
    assert.equal(waitingHandoverId(kind, answer), undefined);
    assert.equal(handoverWait(answer, "browser-1"), "resolved");
    assert.equal(handoverWait(answer, "other"), "no-evidence");
  }
});
