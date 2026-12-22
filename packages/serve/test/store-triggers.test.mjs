// A trigger's three store methods (module E builds the rest on them): enable and disable change the trigger and its scope
// rows in one call; fire starts a run, the queued run, the `started` firing that names it and the trigger's last run, in one
// transaction, so a firing never names a run that is not there and no run is started by a firing that is not recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import * as stored from "../dist/store/store.js";

const { StoreConstraint } = stored;
import { storeOn } from "./store-helpers.mjs";

async function withTrigger(store) {
  await store.templates.apply({ id: "agent-1", name: "One" }, { id: "rev-1", kind: "agentic", body: {} }, [{ id: "trg-1", name: "weekly", source: { kind: "schedule" }, target: {}, scopes: [{ kind: "schedule", scope: "trg-1" }] }]);
}

test("a trigger belongs to an agent the store holds: one made, or moved, for an agent it does not hold is refused in words and writes nothing", async (t) => {
  const { store } = await storeOn(t);
  await withTrigger(store);
  const ghost = { id: "trg-2", agentId: "agent-ghost", name: "nightly", enabled: true, source: { kind: "schedule" }, target: {}, nextAt: null, catchupWindowS: 3600 };
  await assert.rejects(store.triggers.create(ghost), (error) => error instanceof StoreConstraint && error.message === "no agent agent-ghost: a trigger belongs to an agent the store holds");
  assert.equal(await store.triggers.get("trg-2"), undefined, "nothing made");
  await assert.rejects(store.triggers.update("trg-1", { agentId: "agent-ghost", name: "moved" }), (error) => error instanceof StoreConstraint && /^no agent agent-ghost: /.test(error.message));
  assert.deepEqual([(await store.triggers.get("trg-1")).agentId, (await store.triggers.get("trg-1")).name], ["agent-1", "weekly"], "nothing moved");
});

test("fire: the queued run, the started firing and the trigger's last run in one transaction; a firing key taken twice starts no second run", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  const run = await store.triggers.fire({ triggerId: "trg-1", key: "2026-11-09T09:00", by: "schedule", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual([run.id, run.state], ["run-1", "queued"]);
  assert.equal((await store.triggers.get("trg-1"))?.lastRunId, "run-1");
  // The same firing again: its insert is refused after the run's, in one transaction, so the second run is not there.
  await assert.rejects(store.triggers.fire({ triggerId: "trg-1", key: "2026-11-09T09:00", by: "schedule" }, { id: "run-2", agentId: "agent-1", revisionId: "rev-1" }), StoreConstraint);
  assert.equal(await store.runs.get("run-2"), undefined, "no run without its firing");
  assert.equal((await store.triggers.get("trg-1"))?.lastRunId, "run-1");
});

test("an agent's archive turns off its triggers that are on, with the why given, and drops their scope rows, in its one transaction; after it no firing starts a run of the agent, and none of its triggers is made or turned on; unarchived, none turns on", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  await store.agents.create({ id: "agent-2", name: "Two" }, { id: "rev-2", kind: "agentic", body: {} });
  const trigger = (id, agentId, name, enabled) => ({ id, agentId, name, enabled, source: { kind: "schedule" }, target: {}, nextAt: enabled ? clock.now + 60_000 : null, catchupWindowS: 3600 });
  await store.triggers.create(trigger("trg-other", "agent-2", "other", true));
  await store.triggers.create({ ...trigger("trg-off", "agent-1", "paused", false) });
  await store.triggers.disable("trg-off", { reason: "owner paused it" });
  // A firing recorded due before the archive.
  await store.triggers.record("trg-1", [{ key: "k-due", by: "schedule", nominalAt: clock.now, status: "due" }]);
  const why = { at: "2026-11-09T09:00:00.000Z", reason: "agent_archived", detail: "The agent One is archived." };
  assert.deepEqual(await store.agents.archive("agent-1", true, why), [{ id: "trg-1", name: "weekly" }], "the triggers it turned off");
  assert.notEqual((await store.agents.get("agent-1")).archivedAt, null);
  const off = await store.triggers.get("trg-1");
  assert.deepEqual([off.enabled, off.nextAt, off.disabled], [false, null, why]);
  assert.deepEqual(await store.triggers.scoped("schedule", "trg-1"), [], "its scope rows gone with it");
  assert.deepEqual((await store.triggers.get("trg-off")).disabled, { reason: "owner paused it" }, "one already off keeps its own why");
  assert.equal((await store.triggers.get("trg-other")).enabled, true, "another agent's stays on");
  // The firing due from before starts no run now: refused in the fire's own transaction, nothing written.
  const refused = (error) => error instanceof stored.AgentArchived &&error.agentId === "agent-1" && error.message === "the agent agent-1 is archived";
  await assert.rejects(store.triggers.fire({ triggerId: "trg-1", key: "k-due" }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" }), refused);
  assert.equal(await store.runs.get("run-1"), undefined, "no run");
  assert.deepEqual([(await store.triggers.firing("trg-1", "k-due")).status, (await store.triggers.get("trg-1")).lastRunId], ["due", null], "the firing as it was");
  // Nor is a trigger of it made on, turned on, or moved onto it on; one made off is.
  await assert.rejects(store.triggers.create(trigger("trg-new", "agent-1", "new", true)), refused);
  await assert.rejects(store.triggers.update("trg-1", { enabled: true, disabled: null }), refused);
  await assert.rejects(store.triggers.enable("trg-1", []), refused);
  await assert.rejects(store.triggers.update("trg-other", { agentId: "agent-1" }), refused);
  assert.deepEqual([(await store.triggers.get("trg-1")).enabled, (await store.triggers.get("trg-other")).agentId], [false, "agent-2"], "the refusals wrote nothing");
  assert.equal((await store.triggers.create(trigger("trg-new", "agent-1", "new", false))).enabled, false);
  // Unarchived: none turns on.
  assert.deepEqual(await store.agents.archive("agent-1", false), []);
  assert.equal((await store.agents.get("agent-1")).archivedAt, null);
  assert.deepEqual([(await store.triggers.get("trg-1")).enabled, (await store.triggers.get("trg-1")).disabled], [false, why], "still off, with why, until turned on");
  assert.equal((await store.triggers.update("trg-1", { enabled: true, disabled: null })).enabled, true);
  const run = await store.triggers.fire({ triggerId: "trg-1", key: "k-due" }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  assert.equal(run.id, "run-1", "the firing starts its run once the agent is back");
});

test("disable and enable change the trigger and its scope rows together", async (t) => {
  const { store } = await storeOn(t);
  await withTrigger(store);
  await store.triggers.disable("trg-1", { reason: "owner paused it" });
  assert.equal((await store.triggers.get("trg-1"))?.enabled, false);
  // A second trigger may take the scope once the first gave it up.
  await store.templates.upgrade("agent-1", { id: "rev-2", kind: "agentic", body: {} }, { upsert: [{ id: "trg-2", name: "other", source: {}, target: {}, scopes: [{ kind: "schedule", scope: "trg-1" }] }], remove: [] });
  await assert.rejects(store.triggers.enable("trg-1", [{ kind: "schedule", scope: "trg-1" }]), StoreConstraint, "the scope is taken now");
  assert.equal((await store.triggers.get("trg-1"))?.enabled, false, "and the refused enable changed nothing");
  await store.triggers.disable("trg-2");
  await store.triggers.enable("trg-1", [{ kind: "schedule", scope: "trg-1" }]);
  assert.equal((await store.triggers.get("trg-1"))?.enabled, true);
});

test("a trigger's conversations: kept with their run, last written only forward, the run kept when none is named; pruned by age and past the newest kept; gone with the trigger", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-1", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.fire({ triggerId: "trg-1", key: "k-2", by: "webhook", nominalAt: clock.now }, { id: "run-2", agentId: "agent-1", revisionId: "rev-1" });
  const t0 = clock.now;
  assert.equal(await store.triggers.conversation("trg-1", "C1:1.1"), undefined, "none yet");
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C1:1.1", runId: "run-1", at: t0 });
  assert.deepEqual(await store.triggers.conversation("trg-1", "C1:1.1"), { triggerId: "trg-1", key: "C1:1.1", runId: "run-1", opener: null, createdAt: t0, lastAt: t0 });
  // A later write moves last_at on and keeps the run; an earlier one moves nothing back; a run named replaces it.
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C1:1.1", at: t0 + 5_000 });
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C1:1.1", at: t0 + 1_000 });
  assert.deepEqual(await store.triggers.conversation("trg-1", "C1:1.1"), { triggerId: "trg-1", key: "C1:1.1", runId: "run-1", opener: null, createdAt: t0, lastAt: t0 + 5_000 });
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C1:1.1", runId: "run-2", at: t0 + 6_000 });
  assert.equal((await store.triggers.conversation("trg-1", "C1:1.1")).runId, "run-2");
  // A trigger the store does not hold keeps nothing.
  await store.triggers.keepConversation({ triggerId: "trg-ghost", key: "C1:1.1", runId: "run-1", at: t0 });
  assert.equal(await store.triggers.conversation("trg-ghost", "C1:1.1"), undefined);
  // Prune: one older than the kept window goes; past `kept`, the oldest go, the newest stay.
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "old", at: t0 - 100_000 });
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "a", at: t0 + 1 });
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "b", at: t0 + 2 });
  assert.equal(await store.triggers.pruneConversations("trg-1", { keptMs: 50_000, kept: 10, now: t0 }), 1, "the old one");
  assert.equal(await store.triggers.conversation("trg-1", "old"), undefined);
  assert.equal(await store.triggers.pruneConversations("trg-1", { keptMs: 50_000, kept: 2, now: t0 }), 1, "the oldest past two");
  assert.equal(await store.triggers.conversation("trg-1", "a"), undefined);
  assert.deepEqual([(await store.triggers.conversation("trg-1", "b"))?.key, (await store.triggers.conversation("trg-1", "C1:1.1"))?.key], ["b", "C1:1.1"]);
  assert.equal(await store.triggers.remove("trg-1"), true);
  assert.equal(await store.triggers.conversation("trg-1", "C1:1.1"), undefined, "gone with its trigger");
});

test("a conversation's firing keeps its run as the conversation's in the write that starts it; a follow-up that opens that run again is marked sent in the reopen's own write, once", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  await store.triggers.record("trg-1", [{ key: "k-open", by: "webhook", nominalAt: clock.now, status: "due", attrs: { conversation: "C1:1.1", user: "U1" } }]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-open", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  assert.equal((await store.triggers.conversation("trg-1", "C1:1.1"))?.runId, "run-1", "kept with its run, from the attrs its start cleared");
  assert.equal((await store.triggers.firing("trg-1", "k-open")).attrs, null);
  // The run completes; the conversation's next event opens it again, its firing marked sent in that same write.
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 30_000 }), { state: "ended" });
  // A firing no longer due (one driven again after its reopen landed, or another settle of it): refused, nothing written.
  await assert.rejects(store.runs.reopen("run-1", { kind: "steer", body: { text: "More." } }, { firing: { triggerId: "trg-1", key: "k-open" } }), (error) => error instanceof stored.FiringMoved);
  assert.equal((await store.runs.get("run-1")).state, "ended", "not opened");
  assert.equal((await store.commands("run-1", 0)).filter((row) => row.kind === "steer").length, 0, "no steer written");
  await store.triggers.record("trg-1", [{ key: "k-next", by: "webhook", nominalAt: clock.now, status: "due", attrs: { conversation: "C1:1.1" } }]);
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "More." } }, { firing: { triggerId: "trg-1", key: "k-next", conversation: "C1:1.1" } });
  const next = await store.triggers.firing("trg-1", "k-next");
  assert.deepEqual([next.status, next.runId, (await store.runs.get("run-1")).state], ["sent", "run-1", "running"]);
  assert.equal((await store.commands("run-1", 0)).filter((row) => row.kind === "steer").length, 1);
});

test("a trigger moved to another agent forgets its conversations in the move's own write; a conversation's message or reopen read before the move is refused (ConversationMoved), nothing written; a run of the agent it left is never linked again", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  await store.agents.create({ id: "agent-2", name: "Two" }, { id: "rev-2", kind: "agentic", body: {} });
  const due = (key, conversation) => ({ key, by: "webhook", nominalAt: clock.now, status: "due", attrs: { conversation } });
  await store.triggers.record("trg-1", [due("k-1", "C1"), due("k-2", "C2")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-1", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.fire({ triggerId: "trg-1", key: "k-2", by: "webhook", nominalAt: clock.now }, { id: "run-2", agentId: "agent-1", revisionId: "rev-1" });
  // run-1 completed (a follow-up opens it again), run-2 still running (a follow-up is a message to it).
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 30_000 }), { state: "ended" });
  await store.triggers.record("trg-1", [due("k-next", "C1"), due("k-msg", "C2"), due("k-late", "C3")]);
  const runs = async () => [(await store.triggers.conversation("trg-1", "C1"))?.runId, (await store.triggers.conversation("trg-1", "C2"))?.runId];
  // An update that keeps its agent (renamed, or the same agent named) keeps its conversations.
  await store.triggers.update("trg-1", { name: "renamed" });
  await store.triggers.update("trg-1", { agentId: "agent-1" });
  assert.deepEqual(await runs(), ["run-1", "run-2"]);
  // Moved: its conversations go in the same write as its agent.
  assert.equal((await store.triggers.update("trg-1", { agentId: "agent-2" })).agentId, "agent-2");
  assert.deepEqual(await runs(), [undefined, undefined], "forgotten with the move");
  // A follow-up read before the move: its reopen and its message are refused, the runs and firings as they were.
  const steer = { kind: "steer", body: { text: "More." } };
  await assert.rejects(store.runs.reopen("run-1", steer, { firing: { triggerId: "trg-1", key: "k-next", conversation: "C1" } }), (error) => error instanceof stored.ConversationMoved && error.key === "C1");
  await assert.rejects(store.triggers.message({ triggerId: "trg-1", key: "k-msg", conversation: "C2" }, "run-2", steer, { max: 5, reason: "full" }), (error) => error instanceof stored.ConversationMoved && error.key === "C2");
  assert.deepEqual([(await store.runs.get("run-1")).state, (await store.triggers.firing("trg-1", "k-next")).status, (await store.triggers.firing("trg-1", "k-msg")).status], ["ended", "due", "due"]);
  assert.equal((await store.commands("run-1", 0)).length + (await store.commands("run-2", 0)).length, 0, "no message written to either run");
  // A run of the agent it left, started for one of its firings after the move: never the conversation's run.
  await store.runs.create({ id: "run-old", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.settle("trg-1", "k-late", { status: "started", runId: "run-old" });
  assert.equal(await store.triggers.conversation("trg-1", "C3"), undefined, "a run of another agent is never linked");
});

test("max_active_runs counts runs, not firings: a conversation's run opened again by its follow-up holds the room after its opener left the history, each run once however it is reached", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  await store.triggers.update("trg-1", { maxActiveRuns: 1 });
  const due = (key, conversation) => ({ key, by: "webhook", nominalAt: clock.now, status: "due", attrs: { conversation } });
  await store.triggers.record("trg-1", [due("k-a", "CA")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-a", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 30_000 }), { state: "ended" });
  // The opener leaves the history (kept to none), its run ended.
  await store.triggers.prune("trg-1", { history: 0, dayMs: 0, keepByKey: () => false, now: clock.now });
  assert.equal(await store.triggers.firing("trg-1", "k-a"), undefined, "the opener left the history");
  // The conversation's follow-up opens run-1 again: its firing is sent, not started.
  await store.triggers.record("trg-1", [due("k-a2", "CA")]);
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "More." } }, { firing: { triggerId: "trg-1", key: "k-a2", conversation: "CA" } });
  assert.equal((await store.runs.get("run-1")).state, "running");
  // Another conversation's opener, waiting for room: there is none while run-1 runs.
  await store.triggers.record("trg-1", [due("k-b", "CB")]);
  await store.triggers.settle("trg-1", "k-b", { waitsOn: "run-1", reason: "waiting" });
  const free = async () => (await store.triggers.waiting(clock.now)).find((f) => f.key === "k-b")?.free;
  assert.equal(await free(), false, "run-1, opened again, holds the one place");
  assert.deepEqual(await store.triggers.roomTaken("trg-1", clock.now), [{ id: "run-1", keys: ["k-a2"] }], "the run, with the firing that reached it");
  // While run-1 works its conversation outlives every keep; moved to another agent, run-1 still counts by its follow-up.
  assert.equal(await store.triggers.pruneConversations("trg-1", { keptMs: 0, kept: 0, now: clock.now + 1 }), 0, "a conversation whose run works is kept");
  await store.agents.create({ id: "agent-2", name: "Two" }, { id: "rev-2", kind: "agentic", body: {} });
  await store.triggers.update("trg-1", { agentId: "agent-2" });
  assert.equal(await store.triggers.conversation("trg-1", "CA"), undefined, "forgotten with the move");
  assert.equal(await free(), false, "run-1 still holds the one place by the firing that opened it again");
  // That follow-up's firing past every keep of the history (shown, its key's day, the day's keys): kept while run-1 works,
  // since nothing else counts run-1 now.
  await store.triggers.prune("trg-1", { history: 0, dayMs: 0, keepByKey: () => true, kept: 0, now: clock.now + 1 });
  await store.triggers.prune("trg-1", { history: 0, dayMs: 0, keepByKey: () => false, now: clock.now + 1 });
  assert.equal((await store.triggers.firing("trg-1", "k-a2"))?.runId, "run-1", "the follow-up's firing outlives the history while its run works");
  assert.equal(await free(), false, "run-1 still holds the one place after the history was pruned");
  // A run reached by its started firing and by its conversation's row is counted once.
  await store.triggers.update("trg-1", { maxActiveRuns: 3 });
  await store.triggers.record("trg-1", [due("k-c", "CC")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-c", by: "webhook", nominalAt: clock.now }, { id: "run-2", agentId: "agent-2", revisionId: "rev-2" });
  assert.equal((await store.triggers.conversation("trg-1", "CC")).runId, "run-2");
  const taken = await store.triggers.roomTaken("trg-1", clock.now);
  assert.deepEqual(taken.map((one) => one.id).sort(), ["run-1", "run-2"]);
  assert.deepEqual(taken.find((one) => one.id === "run-2").keys, ["k-c"]);
  assert.equal(await free(), true, "two of three places taken");
});

test("a conversation's opener: recorded with its firing only on the row as read, else ConversationMoved and nothing written; taken over only on the row as read; cleared by the write that starts its run, whichever door starts it, never by another firing's start", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  const at = clock.now;
  const due = (key, conversation) => ({ key, by: "webhook", nominalAt: at, status: "due", attrs: { conversation } });
  // No row: the opener is recorded with its row naming it, in one write.
  await store.triggers.record("trg-1", [due("k-a", "C1")], { conversation: { key: "C1", was: null, opener: "k-a", at } });
  assert.deepEqual(await store.triggers.conversation("trg-1", "C1"), { triggerId: "trg-1", key: "C1", runId: null, opener: "k-a", createdAt: at, lastAt: at });
  // A second event that read no row: refused whole, its firing not recorded.
  await assert.rejects(store.triggers.record("trg-1", [due("k-b", "C1")], { conversation: { key: "C1", was: null, opener: "k-b", at } }), (error) => error instanceof stored.ConversationMoved && error.key === "C1");
  assert.equal(await store.triggers.firing("trg-1", "k-b"), undefined, "nothing recorded");
  assert.equal((await store.triggers.conversation("trg-1", "C1")).opener, "k-a");
  // The same key again is its one firing: no claim is read, nothing moves.
  assert.deepEqual(await store.triggers.record("trg-1", [due("k-a", "C1")], { conversation: { key: "C1", was: null, opener: "k-a", at } }), { created: [false] });
  // A takeover holds only on the row as read.
  assert.equal(await store.triggers.claimConversation("trg-1", { key: "C1", was: null, opener: "k-b", at: at + 1 }), false);
  assert.equal(await store.triggers.claimConversation("trg-1", { key: "C1", was: { runId: null, opener: "k-a" }, opener: "k-c", at: at + 1 }), true);
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C1")).opener, (await store.triggers.conversation("trg-1", "C1")).lastAt], ["k-c", at + 1]);
  // k-a's run starting (a late start of the firing it gave its place up for) leaves k-c the opener.
  await store.triggers.fire({ triggerId: "trg-1", key: "k-a", by: "webhook", nominalAt: at }, { id: "run-a", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C1")).runId, (await store.triggers.conversation("trg-1", "C1")).opener], [null, "k-c"]);
  // The opener's own start (here through settle, as a host's run found under its key is) sets the run and clears it.
  await store.triggers.record("trg-1", [due("k-c", "C1")]);
  await store.runs.create({ id: "run-c", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.settle("trg-1", "k-c", { status: "started", runId: "run-c" });
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C1")).runId, (await store.triggers.conversation("trg-1", "C1")).opener], ["run-c", null]);
  // Its run failed: the next opener reopens it on the row as read, the run gone from the row until its start.
  await store.triggers.record("trg-1", [due("k-d", "C1")], { conversation: { key: "C1", was: { runId: "run-c", opener: null }, opener: "k-d", at: at + 2 } });
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C1")).runId, (await store.triggers.conversation("trg-1", "C1")).opener], [null, "k-d"]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-d", by: "webhook", nominalAt: at }, { id: "run-d", agentId: "agent-1", revisionId: "rev-1" });
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C1")).runId, (await store.triggers.conversation("trg-1", "C1")).opener], ["run-d", null]);
  // A claim with no opener checks the row and writes nothing: an event that may not open one, skipped on the row as read.
  await assert.rejects(store.triggers.record("trg-1", [{ key: "k-e", by: "webhook", nominalAt: at, status: "skipped", reason: "no conversation" }], { conversation: { key: "C1", was: null, at } }), stored.ConversationMoved);
  await store.triggers.record("trg-1", [{ key: "k-e", by: "webhook", nominalAt: at, status: "skipped", reason: "no conversation" }], { conversation: { key: "C2", was: null, at } });
  assert.equal(await store.triggers.conversation("trg-1", "C2"), undefined);
  // A kept run clears an opener; a keep with no run leaves it.
  await store.triggers.claimConversation("trg-1", { key: "C3", was: null, opener: "k-f", at });
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C3", at: at + 3 });
  assert.equal((await store.triggers.conversation("trg-1", "C3")).opener, "k-f");
  await store.triggers.keepConversation({ triggerId: "trg-1", key: "C3", runId: "run-d", at: at + 4 });
  assert.deepEqual([(await store.triggers.conversation("trg-1", "C3")).runId, (await store.triggers.conversation("trg-1", "C3")).opener], ["run-d", null]);
});

test("a message firing its launch hook's host took (sent to its run, with a start_by) is delivered once: the message's write takes it only for that run, clears its start_by and seals the host's launch secrets in the same write; a second write takes nothing; a refusal's settle guarded on the start_by it read writes nothing after it; and the history keeps it, attrs and all, until its start_by", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  const due = (key) => ({ key, by: "webhook", nominalAt: clock.now, status: "due", attrs: { conversation: "C1" } });
  await store.triggers.record("trg-1", [due("k-1")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-1", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  await store.triggers.record("trg-1", [due("k-2")]);
  const startBy = clock.now + 600_000;
  const taken = await store.triggers.settle("trg-1", "k-2", { status: "sent", runId: "run-1", startBy }, { reset: true });
  assert.deepEqual([taken.firing.status, taken.firing.runId, taken.firing.startBy, taken.firing.attrs], ["sent", "run-1", startBy, { conversation: "C1" }]);

  // Past the history, within its start_by: kept with its attrs (its conversation), which the host's delivery reads.
  await store.triggers.record("trg-1", [{ key: "k-new", by: "schedule", nominalAt: clock.now, status: "skipped" }]);
  await store.triggers.prune("trg-1", { history: 0, dayMs: 0, keepByKey: () => false, now: startBy });
  assert.deepEqual((await store.triggers.firing("trg-1", "k-2"))?.attrs, { conversation: "C1" }, "kept while its host may deliver it");

  const steer = { kind: "steer", body: { text: "And the rollback?" } };
  const bound = { max: 5, reason: "full" };
  const firing = { triggerId: "trg-1", key: "k-2", conversation: "C1" };
  assert.equal(await store.triggers.message(firing, "run-other", steer, bound), undefined, "taken for its own run alone");
  const seen = [];
  const sealed = (current) => (seen.push(current), new Uint8Array([7]));
  const sent = await store.triggers.message(firing, "run-1", steer, bound, sealed);
  assert.equal(sent?.sent, true, JSON.stringify(sent));
  assert.equal(seen.length, 1, "the host's launch secrets sealed in the message's own write");
  const now = await store.triggers.firing("trg-1", "k-2");
  assert.deepEqual([now.status, now.runId, now.startBy], ["sent", "run-1", null], "delivered: its start_by cleared");
  assert.equal(await store.triggers.message(firing, "run-1", steer, bound, sealed), undefined, "a second delivery takes nothing");
  assert.equal(seen.length, 1);
  assert.equal((await store.commands("run-1", 0)).length, 1, "one message");
  assert.equal(await store.triggers.settle("trg-1", "k-2", { status: "skipped", reason: "waits on a person", receipt: { kind: "awaiting_host_delivery", runId: "run-1", startBy } }), undefined, "a refusal read before the delivery leaves it delivered");
  assert.equal((await store.triggers.firing("trg-1", "k-2")).status, "sent");
});

for (const mode of ["queue", "reopen"]) test(`host delivery checks the deadline in the ${mode} transaction`, async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  const triggerId = "trg-1";
  const began = clock.now;
  const startBy = began + 600_000;
  const seed = { agentId: "agent-1", revisionId: "rev-1" };
  const command = { kind: "steer", body: { text: "Continue the thread." } };
  const bound = { max: 5, reason: "full" };
  await store.runs.create({ id: "other-recipient", ...seed });
  const cases = [
    ["the deadline is inclusive", 0],
    ["a delivery checked in time can commit later", 1, 0],
    ["a fresh expired delivery writes nothing", 1, undefined, "firing"],
    ["a delivery checked too late writes nothing", 2, 1, "firing"],
    ["another recipient's receipt is refused", 0, undefined, "recipient"],
    ["a moved conversation is refused", 0, undefined, "conversation"],
  ];
  if (mode === "reopen") cases.push(["a stale end is refused", 0, undefined, "end"]);
  for (const [i, [name, later, checked, refusal]] of cases.entries()) await t.test(name, async () => {
    const key = `delivery-${i}`;
    const conversation = `thread-${i}`;
    const runId = `recipient-${i}`;
    clock.now = began;
    await store.runs.create({ id: runId, ...seed }, { body: { input: { content: "Open the thread." } }, sealed: new Uint8Array([4]) });
    if (mode === "reopen") await store.runs.update(await store.claim(runId, "runner", { leaseMs: 30_000 }), { state: "ended", outcome: "completed" });
    await store.triggers.keepConversation({ triggerId, key: conversation, runId: refusal === "conversation" ? "other-recipient" : runId, at: began });
    await store.triggers.record(triggerId, [{ key, by: "webhook", nominalAt: began, status: "due", attrs: { conversation }, payload: "{}" }]);
    await store.triggers.settle(triggerId, key, { status: "sent", runId: refusal === "recipient" ? "other-recipient" : runId, startBy });
    const before = await store.runs.get(runId);
    const receipt = await store.triggers.firing(triggerId, key);
    const conversationBefore = await store.triggers.conversation(triggerId, conversation);
    const launch = await store.runs.launch(runId);
    const trigger = await store.triggers.get(triggerId);
    const firing = { triggerId, key, conversation, ...(checked === undefined ? {} : { admittedAt: startBy + checked }) };
    let seals = 0;
    const seal = () => (++seals, new Uint8Array([7]));
    clock.now = startBy + later;
    const write = () => mode === "queue"
      ? store.triggers.message(firing, runId, command, bound, seal)
      : store.runs.reopen(runId, command, { firing, launchSealed: seal, endedAt: before.endedAt + (refusal === "end" ? 1 : 0) });
    if (refusal) {
      if (refusal === "conversation") await assert.rejects(write, stored.ConversationMoved);
      else if (refusal === "end") await assert.rejects(write, stored.RunFinal);
      else if (mode === "reopen") await assert.rejects(write, stored.FiringMoved);
      else assert.equal(await write(), undefined, "the delivery left no command");
      assert.deepEqual(await store.runs.get(runId), before);
      assert.deepEqual(await store.runs.launch(runId), launch);
      assert.deepEqual(await store.triggers.firing(triggerId, key), receipt);
      assert.deepEqual(await store.triggers.conversation(triggerId, conversation), conversationBefore);
      assert.deepEqual(await store.triggers.get(triggerId), trigger);
      assert.deepEqual(await store.commands(runId, 0), []);
      return;
    }
    assert.ok(await write());
    assert.deepEqual((await store.triggers.firing(triggerId, key)).state, { kind: "delivered", runId });
    if (mode === "reopen") {
      assert.equal((await store.runs.get(runId)).state, "running");
      await assert.rejects(write, stored.RunFinal);
    } else assert.equal(await write(), undefined, "the second delivery writes nothing");
    assert.equal(seals, 1);
    assert.equal((await store.commands(runId, 0)).length, 1);
    assert.deepEqual((await store.runs.launch(runId)).sealed, new Uint8Array([7]));
  });
});

test("a trigger's delivery to a run paused idle is written, and makes the run claimable", async (t) => {
  const { store, clock } = await storeOn(t);
  await withTrigger(store);
  const due = (key) => ({ key, by: "webhook", nominalAt: clock.now, status: "due", attrs: {} });
  await store.triggers.record("trg-1", [due("k-1")]);
  await store.triggers.fire({ triggerId: "trg-1", key: "k-1", by: "webhook", nominalAt: clock.now }, { id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "parked", summary: IDLE_PAUSED_WORDS });
  await store.release(claim);
  await store.triggers.record("trg-1", [due("k-2")]);
  await store.triggers.settle("trg-1", "k-2", { status: "sent", runId: "run-1", startBy: clock.now + 600_000 }, { reset: true });
  const sent = await store.triggers.message({ triggerId: "trg-1", key: "k-2" }, "run-1", { kind: "steer", body: { text: "More.", answers: false } }, { max: 5, reason: "full" });
  assert.equal(sent?.sent, true, JSON.stringify(sent));
  assert.deepEqual(await store.runs.claimable(), ["run-1"]);
});
