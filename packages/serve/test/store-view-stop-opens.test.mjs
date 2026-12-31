// A run a stop will open again for a waiting message reads working from the stop's answer on: between the turn's cut and
// the end that takes the stop, the read counts a waiting message by the end's own rule (store/sqlite/run-patch.ts
// opensAfterStop), and a message that end refuses leaves it input_required and idle. On SQLite and, with
// AGENTRUN_TEST_PG_URL, Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { queued, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const { viewOverStore } = await import("../dist/store-view.js");
const { Gate, writesEntry } = await import("../dist/runner/loop.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { WAKE_WORDS } = await import("../dist/run-wakes.js");

const RUN = "run-1";
const deps = { origin: "https://run.test", serverSecrets: () => [] };
const DONE = { state: "ended", summary: "done" };
const STOPPED = { state: "stopped", summary: "stopped by a person", outcome: "stopped" };
const PARK = { pending: { kind: "budget", cap_usd: 0.5, spent_usd: 0.3, held_usd: 0, needs_usd: 1, least_cap_usd: 1.3, suggested_cap_usd: 11 }, words: "Out of budget." };

/** A run whose first turn ended, then opened again by a person and claimed, its second turn's message taken. */
async function working(t) {
  const { store, file } = await storeOn(t);
  await queued(store);
  let claim;
  let gate;
  let harness;
  let root;
  const claimRun = async () => {
    claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
    assert.ok(claim, "the run is claimable");
    gate?.seal(new Error("next claim"));
    gate = new Gate(store.journal(claim));
    const opened = (harness = await Harness.open(gate.journal, { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx));
    t.after(() => opened.close(ctx).catch(() => {}));
    root = await harness.root(ctx);
  };
  const entry = (kind, data = {}, model) => harness.commit((tx) => tx.appendEntry(root.id, { kind, data, ...(model ? { model } : {}) }), ctx);
  const turn = async (text) => {
    await entry(KINDS.turnStart);
    await harness.commit((tx) => tx.appendEntry(root.id, { kind: "pi.user", model: [{ role: "user", content: text, timestamp: 0 }] }), ctx);
  };
  /** The end entry and the run's patch in one commit, taking `take`, as the loop's stop end does. */
  const end = async (patch, take = []) => {
    gate.expect(writesEntry(KINDS.end), { run: patch, take: take.map((row) => row.id) });
    await entry(KINDS.end, patch);
  };
  await claimRun();
  await turn("First.");
  await end(DONE);
  await store.runs.reopen(RUN, { kind: "steer", body: { text: "Second.", message_id: "second" } });
  await claimRun();
  const first = (await store.commands(RUN, 0)).at(-1);
  gate.expect(writesEntry(KINDS.message), { take: [first.id] }).catch(() => {});
  await turn("Second.");
  await entry(KINDS.message, { text: "Second." });
  const steer = (name, body = {}) => store.command(RUN, { kind: "steer", body: { text: name, message_id: name, ...body } });
  const stop = () => store.command(RUN, { kind: "stop", body: {} });
  const read = async () => {
    const view = await viewOverStore(store, RUN, deps);
    return [view.status, view.state, view.pending?.kind ?? null];
  };
  return { store, file, claimRun, entry, end, steer, stop, read, release: (how) => store.release(claim, how) };
}

const WORKING = ["working", "working", null];
const STOPPED_READ = ["input_required", "idle", "stopped"];

/** A message of trigger `name`, its target as `target` says. */
async function triggered(store, name, target, text = name) {
  await store.triggers.create({ id: `trg-${name}`, agentId: "agent-1", name, enabled: true, source: { kind: "schedule" }, target: { kind: "message_run", run_id: RUN, input: {}, ...target }, nextAt: null, catchupWindowS: 0 });
  return store.command(RUN, { kind: "steer", body: { text, message_id: name, answers: false, origin: { kind: "trigger", trigger_id: `trg-${name}`, source: "schedule", owner: true } } });
}

test("a trigger's message waits and a stop is asked: the run reads working before the end and after it", async (t) => {
  const run = await working(t);
  await triggered(run.store, "news", {});
  const stop = await run.stop();
  await run.release();
  assert.deepEqual(await run.read(), WORKING, "before the end");
  await run.claimRun();
  await run.end(STOPPED, [stop]);
  assert.equal((await run.store.runs.get(RUN)).state, "running");
  assert.deepEqual(await run.read(), WORKING, "after the end");
});

test("at the cap, a person's message waits and a stop is asked: the run reads working before the end and after it, until its turn is claimed", async (t) => {
  const run = await working(t);
  await run.entry(KINDS.budget, PARK);
  await run.steer("more");
  // Parked for what no message answers: the waiting message is marked `wakes: false`.
  await run.release({ state: "parked", messagesWait: true });
  assert.deepEqual(await run.read(), ["input_required", "waiting", "budget"], "no stop: the cap's wait, as ever");
  const stop = await run.stop();
  assert.deepEqual(await run.read(), WORKING, "before the end");
  await run.claimRun();
  assert.deepEqual(await run.read(), WORKING, "claimed by the runner that takes the stop");
  await run.end(STOPPED, [stop]);
  assert.deepEqual(await run.read(), WORKING, "after the end, before its turn is claimed");
  await run.claimRun();
  assert.deepEqual(await run.read(), WORKING, "claimed");
});

test("at the cap, a raise waits and a stop is asked: the stop's end refuses the raise, so the run reads input_required, idle and stopped", async (t) => {
  const run = await working(t);
  await run.entry(KINDS.budget, PARK);
  await run.release({ state: "parked" });
  await run.store.command(RUN, { kind: "raise", body: { max_cost_usd: 11 } });
  assert.deepEqual(await run.read(), WORKING, "no stop: the raise reads as going on, as ever");
  const stop = await run.stop();
  assert.deepEqual(await run.read(), STOPPED_READ, "before the end");
  await run.claimRun();
  await run.end(STOPPED, [stop]);
  assert.deepEqual(await run.read(), STOPPED_READ, "after the end");
});

/** What waits when the stop is asked, none of which its end opens the run for. */
const OPENS_NOTHING = {
  "nothing": async () => {},
  "a message sent as one alone (reopens: false)": (run) => run.steer("answer", { reopens: false }),
  "a message of the run's own wake": (run) => triggered(run.store, "wake", { wake: { by: "run", reason: "See.", until: "2099-01-01T00:00:00.000Z" } }, `${WAKE_WORDS}\n\nSee.`),
  "a team's message": (run) => triggered(run.store, "team", { team: { lead: "run-0", name: "helper", from: "lead" } }),
  "a message out of its delivery tries": async (run) => {
    const row = await run.steer("stuck");
    const db = await raw(run.file);
    await db.run("UPDATE commands SET tries = 5 WHERE id = ?", row.id);
    await db.close();
  },
};
for (const [what, send] of Object.entries(OPENS_NOTHING)) {
  test(`a stop with ${what} behind it: the run reads input_required, idle and stopped, before the end and after it`, async (t) => {
    const run = await working(t);
    await send(run);
    const stop = await run.stop();
    await run.release();
    assert.deepEqual(await run.read(), STOPPED_READ, "before the end");
    await run.claimRun();
    await run.end(STOPPED, [stop]);
    assert.equal((await run.store.runs.get(RUN)).state, "stopped");
    assert.deepEqual(await run.read(), STOPPED_READ, "after the end");
  });
}

test("with no stop asked, a run waiting on a question reads as ever: a trigger's message leaves it waiting, a person's answers it", async (t) => {
  const run = await working(t);
  const call = { type: "toolCall", id: "c1", name: "ask_person", arguments: { question: "Which room?" } };
  await run.entry("pi.assistant", undefined, [{ role: "assistant", stopReason: "tool_use", content: [call], timestamp: 0 }]);
  await run.entry("pi.tool-result", undefined, [{ role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ok" }], timestamp: 0 }]);
  await run.release();
  const asked = ["input_required", "waiting", "question"];
  assert.deepEqual(await run.read(), asked);
  await triggered(run.store, "news", {});
  assert.deepEqual(await run.read(), asked, "a trigger's message answers nothing");
  await run.steer("The blue one.");
  assert.deepEqual(await run.read(), WORKING);
});
