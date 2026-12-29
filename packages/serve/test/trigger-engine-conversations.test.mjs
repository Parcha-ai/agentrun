// The triggers' engine (triggers.ts) on conversations.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError } from "../dist/errors.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { BEHIND_OPENER, conversationState } from "../dist/triggers.js";
import { stranger } from "./fixtures/stranger.mjs";
import { storeOn } from "./store-helpers.mjs";
import { held, hostRun, overStore, through, until } from "./trigger-engine-support.mjs";

const { engine, shared } = overStore(storeOn);

/** A webhook trigger with conversations, its runs started as run-1, run-2, ... (their states in `states`), and every
 *  message the engine sends kept in `sent`. `before()`: awaited by each start before it makes its run (a start that
 *  throws starts none). `deps`: the engine's others; `on`, the store they share (shared). A restart's engine: `again`, the first one's, whose store, trigger,
 *  states and messages it takes over. */
async function talking(t, { message, cap, before, deps = {}, again, on: given } = {}) {
  const states = again?.states ?? new Map();
  const sent = again?.sent ?? [];
  let n = states.size;
  const on = await engine(t, {
    ...deps,
    start: async () => {
      await before?.();
      const runId = `run-${++n}`;
      states.set(runId, "working");
      return { run_id: runId };
    },
    statusOf: async (runId) => states.get(runId) ?? null,
    message: async (...args) => {
      sent.push(args);
      return message?.(...args);
    },
  }, again ? { on: again } : given ? { on: given } : {});
  const hook = again?.hook ?? await on.triggers.create({ name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "a", input: { content: "Answer the thread." }, max_cost_usd: 0.5 }, ...(cap ? { max_active_runs: cap } : {}) });
  const settledFiring = async (key) => {
    await until(async () => (await on.store.triggers.firing(hook.id, key))?.status !== "due", `firing ${key} settled`);
    return on.store.triggers.firing(hook.id, key);
  };
  /** Run `runId` ended completed, in the store (its room freed) and as statusOf reads it. */
  const completed = async (runId) => {
    states.set(runId, "completed");
    await on.store.runs.update(await on.store.claim(runId, "runner-a", { leaseMs: 60_000 }), { state: "ended" });
  };
  /** The clock moved to each time the engine's timer is armed for, until `done()`, so its timer drives what waits. */
  const ticks = async (done, what) => {
    for (let step = 1; step <= 20 && !(await done()); step++) {
      await until(() => on.clock.timer !== null, "the engine's timer armed");
      on.clock.to(new Date(Math.max(on.clock.timer.at, on.clock.now())).toISOString());
      for (const end = Date.now() + 200; Date.now() < end && !(await done()); ) await sleep(5);
    }
    assert.ok(await done(), what);
  };
  return { ...on, hook, states, sent, settledFiring, completed, ticks };
}

test("a conversation's first event starts its run and keeps it as the conversation's; its next is a message to that run, from the trigger, with no second run", async (t) => {
  const { triggers, store, hook, sent, settledFiring } = await talking(t);
  const first = await triggers.receive(hook.id, "msg_1", "Deploy?", { user: "U1" }, { key: "C1:1.0", opens: true });
  assert.deepEqual([first.created, first.firing.status, first.firing.conversation, first.firing.run_id], [true, "due", "C1:1.0", null]);
  const opened = await settledFiring(first.firing.key);
  assert.deepEqual([opened.status, opened.runId], ["started", "run-1"]);
  await until(async () => (await store.triggers.conversation(hook.id, "C1:1.0"))?.runId === "run-1", "the conversation kept with its run");

  const next = await triggers.receive(hook.id, "msg_2", "Rollback?", undefined, { key: "C1:1.0", opens: false });
  assert.deepEqual([next.firing.conversation, next.firing.run_id], ["C1:1.0", "run-1"], "the run it reaches, at once");
  const reply = await settledFiring(next.firing.key);
  assert.deepEqual([reply.status, reply.runId], ["sent", "run-1"]);
  assert.equal(sent.length, 1);
  const [target, input, key, from, , options] = sent[0];
  assert.deepEqual([target.kind, target.run_id, key, from.kind, from.owner, options], ["message_run", "run-1", next.firing.key, "trigger", false, { conversation: "C1:1.0" }]);
  assert.match(input.content, /^<trigger-payload source="webhook" conversation="C1:1.0" untrusted>\nRollback\?\n<\/trigger-payload>/, "the event alone, its trigger's input told once at the start");
  assert.doesNotMatch(input.content, /Answer the thread\.|opens=/);
  assert.deepEqual((await store.triggers.firings(hook.id)).filter((f) => f.runId === "run-1").length, 2, "both firings name the one run");
});

test("a conversation event that may not open one, on a conversation with no run, is skipped at once with no run: answered settled", async (t) => {
  const { triggers, store, hook, sent } = await talking(t);
  const stray = await triggers.receive(hook.id, "msg_1", "Thanks", undefined, { key: "C9:9.9", opens: false });
  assert.deepEqual([stray.created, stray.settled, stray.firing.status, stray.firing.reason, stray.firing.run_id, stray.firing.conversation], [true, true, "skipped", "no conversation", null, "C9:9.9"]);
  assert.equal(await store.triggers.conversation(hook.id, "C9:9.9"), undefined, "no conversation kept");
  assert.equal(sent.length, 0);
  assert.deepEqual((await triggers.firing(hook.id, stray.firing.key)).status, "skipped");
  await assert.rejects(triggers.firing(hook.id, `fir_${"0".repeat(32)}`), (error) => error instanceof ApiError && error.code === "not_found");
});

test("an event that may not open a conversation, behind one still due that opens it, waits its turn and reaches the run it opened", async (t) => {
  const { triggers, hook, sent, settledFiring } = await talking(t);
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C2:2.0", opens: true });
  const after = await triggers.receive(hook.id, "msg_2", "Also", undefined, { key: "C2:2.0", opens: false });
  assert.notEqual(after.settled, true, "not skipped while its opener is due");
  assert.equal((await settledFiring(opener.firing.key)).runId, "run-1");
  const reply = await settledFiring(after.firing.key);
  assert.deepEqual([reply.status, reply.runId, sent.length], ["sent", "run-1", 1]);
});

test("a conversation whose run failed or was cancelled starts a new run at its next event that opens; a completed one is messaged", async (t) => {
  const { triggers, store, hook, states, sent, settledFiring } = await talking(t);
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C3:3.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  states.set("run-1", "completed");
  const followUp = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C3:3.0", opens: true });
  assert.deepEqual([(await settledFiring(followUp.firing.key)).status, sent.length], ["sent", 1], "a completed run is followed up");
  states.set("run-1", "failed");
  const ended = await triggers.receive(hook.id, "msg_3", "Three", undefined, { key: "C3:3.0", opens: false });
  assert.deepEqual([ended.settled, ended.firing.reason], [true, "no conversation"], "a failed run is no run to reach");
  const reopened = await triggers.receive(hook.id, "msg_4", "Four", undefined, { key: "C3:3.0", opens: true });
  const started = await settledFiring(reopened.firing.key);
  assert.deepEqual([started.status, started.runId], ["started", "run-2"]);
  await until(async () => (await store.triggers.conversation(hook.id, "C3:3.0"))?.runId === "run-2", "the conversation moved to its new run");
});

test("a conversation's message its run refuses is skipped in the run's words, never a failure toward the trigger's pause", async (t) => {
  const { triggers, hook, settledFiring } = await talking(t, { message: async () => { throw new ApiError("not_continuable", "The run is archived."); } });
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C4:4.0", opens: true });
  await settledFiring(first.firing.key);
  const next = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C4:4.0", opens: true });
  const row = await settledFiring(next.firing.key);
  assert.deepEqual([row.status, row.reason], ["skipped", "The run is archived."]);
  assert.deepEqual([(await triggers.get(hook.id)).failures_in_a_row, (await triggers.get(hook.id)).enabled], [0, true]);
});

test("events of a conversation whose opener waits for room wait behind it, never skipped nor a second run, and reach the run it opens", async (t) => {
  const { triggers, store, hook, sent, states, settledFiring, completed, ticks } = await talking(t, { cap: 1 });
  const other = await triggers.receive(hook.id, "msg_0", "Busy", undefined, { key: "C0:0.0", opens: true });
  assert.equal((await settledFiring(other.firing.key)).runId, "run-1");
  const firing = (key) => store.triggers.firing(hook.id, key);
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C5:5.0", opens: true });
  await until(async () => /max_active_runs/.test((await firing(opener.firing.key))?.reason ?? ""), "the opener waits for room");
  const reply = await triggers.receive(hook.id, "msg_2", "Also", undefined, { key: "C5:5.0", opens: false });
  const again = await triggers.receive(hook.id, "msg_3", "Again", undefined, { key: "C5:5.0", opens: true });
  assert.notEqual(reply.settled, true, "not skipped while its opener is due");
  const behind = async (key) => (await firing(key))?.reason === BEHIND_OPENER;
  await until(async () => (await behind(reply.firing.key)) && (await behind(again.firing.key)), "both wait behind the opener");
  assert.deepEqual([(await firing(reply.firing.key)).status, (await firing(again.firing.key)).status, sent.length], ["due", "due", 0]);
  await completed("run-1");
  const done = async () => (await Promise.all([opener, reply, again].map(async (f) => (await firing(f.firing.key))?.status))).every((status) => status !== "due");
  await ticks(done, "all three settled once there is room");
  const [o, r, a] = await Promise.all([opener, reply, again].map((f) => firing(f.firing.key)));
  assert.deepEqual([o.status, o.runId, r.status, r.runId, a.status, a.runId], ["started", "run-2", "sent", "run-2", "sent", "run-2"]);
  assert.deepEqual([sent.length, states.has("run-3")], [2, false], "two messages to the one run, no third run");
});

test("under max_active_runs, a conversation's event that would open its completed run again waits for room, as a start does", async (t) => {
  const { triggers, store, hook, sent, settledFiring, completed, ticks } = await talking(t, { cap: 1 });
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C6:6.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  await completed("run-1");
  const other = await triggers.receive(hook.id, "msg_2", "Other", undefined, { key: "C7:7.0", opens: true });
  assert.equal((await settledFiring(other.firing.key)).runId, "run-2");
  const followUp = await triggers.receive(hook.id, "msg_3", "Two", undefined, { key: "C6:6.0", opens: false });
  assert.equal(followUp.firing.run_id, "run-1", "the run it reaches, at once");
  await until(async () => /max_active_runs/.test((await store.triggers.firing(hook.id, followUp.firing.key))?.reason ?? ""), "the follow-up waits for room");
  assert.equal(sent.length, 0, "run-1 not opened again while run-2 holds the room");
  await completed("run-2");
  await ticks(async () => (await store.triggers.firing(hook.id, followUp.firing.key))?.status !== "due", "the follow-up sent once there is room");
  const row = await store.triggers.firing(hook.id, followUp.firing.key);
  assert.deepEqual([row.status, row.runId, sent.length, sent[0][0].run_id], ["sent", "run-1", 1, "run-1"]);
});

test("a trigger moved to another agent forgets its conversations: the next event that opens starts a run of the agent it moved to", async (t) => {
  const { triggers, store, hook, sent, settledFiring } = await talking(t);
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C8:8.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  await triggers.update(hook.id, { target: { kind: "start_run", agent_id: "b", input: { content: "Answer the thread." }, max_cost_usd: 0.5 } });
  assert.equal(await store.triggers.conversation(hook.id, "C8:8.0"), undefined, "forgotten with the move");
  const stray = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C8:8.0", opens: false });
  assert.deepEqual([stray.settled, stray.firing.reason], [true, "no conversation"], "the former agent's run is no run to reach");
  const next = await triggers.receive(hook.id, "msg_3", "Three", undefined, { key: "C8:8.0", opens: true });
  const row = await settledFiring(next.firing.key);
  assert.deepEqual([row.status, row.runId, sent.length], ["started", "run-2", 0]);
  assert.equal((await store.runs.get("run-2")).agentId, "b");
});

test("a trigger's move forgets its conversations in its own write: with the store's conversation prune failing, the next event after the move reaches no run of the agent it left", async (t) => {
  const on = await shared(t, "2026-06-01T00:00:00Z");
  const store = through(on.store, { triggers: { pruneConversations: () => Promise.reject(new Error("the store did not answer")) } });
  const { triggers, hook, sent, settledFiring } = await talking(t, { on, deps: { store } });
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C14:1.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  await triggers.update(hook.id, { target: { kind: "start_run", agent_id: "b", input: { content: "Answer the thread." }, max_cost_usd: 0.5 } });
  assert.equal(await on.store.triggers.conversation(hook.id, "C14:1.0"), undefined, "forgotten in the move's own write");
  const next = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C14:1.0", opens: false });
  assert.deepEqual([next.settled, next.firing.reason, sent.length], [true, "no conversation", 0], "never a message to the run of the agent it left");
});

test("a conversation's message read before its trigger moved to another agent is refused by the store's write, never sent to the run of the agent it left: read again, the conversation is none", async (t) => {
  let w;
  const message = async (target, input, key, from, bound, options) => {
    // The move lands between the engine's read of the conversation and its message's write (the trigger's door).
    await w.store.triggers.update(w.hook.id, { agentId: "b", target: { kind: "start_run", agent_id: "b", input: { content: "Answer the thread." }, max_cost_usd: 0.5 } });
    const done = await w.store.triggers.message({ triggerId: from.trigger_id, key, conversation: options?.conversation }, target.run_id, { kind: "steer", body: { text: input.content } }, bound);
    return done && "skipped" in done ? { skipped: done.skipped } : undefined;
  };
  w = await talking(t, { message });
  const { triggers, store, hook, settledFiring, ticks } = w;
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C15:1.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  const next = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C15:1.0", opens: false });
  await ticks(async () => (await store.triggers.firing(hook.id, next.firing.key))?.status !== "due", "the follow-up read again after the move");
  const row = await store.triggers.firing(hook.id, next.firing.key);
  assert.deepEqual([row.status, row.reason, row.runId], ["skipped", "no conversation", null]);
  assert.equal((await store.commands("run-1", 0)).length, 0, "nothing written to the run of the agent it left");
});

test("under max_active_runs 1, a conversation's run opened again by its follow-up holds the room after its opener left the history: another conversation's opener waits, never a second run", async (t) => {
  let w;
  // The follow-up's message opens the completed run again in the store, its firing marked sent, as the run's door does.
  const message = async (target, input, key, from, bound, options) => {
    await w.store.runs.reopen(target.run_id, { kind: "steer", body: { text: input.content } }, { firing: { triggerId: from.trigger_id, key, conversation: options?.conversation } });
    w.states.set(target.run_id, "working");
  };
  w = await talking(t, { cap: 1, message });
  const { triggers, store, hook, states, clock, settledFiring, completed } = w;
  const first = await triggers.receive(hook.id, "msg_1", "One", undefined, { key: "C16:1.0", opens: true });
  assert.equal((await settledFiring(first.firing.key)).runId, "run-1");
  await completed("run-1");
  await store.triggers.prune(hook.id, { history: 0, dayMs: 0, keepByKey: () => false, now: clock.now() });
  assert.equal(await store.triggers.firing(hook.id, first.firing.key), undefined, "the opener left the history");
  const followUp = await triggers.receive(hook.id, "msg_2", "Two", undefined, { key: "C16:1.0", opens: false });
  const reply = await settledFiring(followUp.firing.key);
  assert.deepEqual([reply.status, reply.runId, (await store.runs.get("run-1")).state], ["sent", "run-1", "running"], "run-1 opened again by the follow-up");
  const other = await triggers.receive(hook.id, "msg_3", "Other", undefined, { key: "C17:1.0", opens: true });
  const reason = async () => (await store.triggers.firing(hook.id, other.firing.key))?.reason ?? "";
  await until(async () => /max_active_runs/.test(await reason()) || states.has("run-2"), "the other conversation's opener waits or starts");
  assert.equal(states.has("run-2"), false, "no second run while run-1 runs");
  assert.match(await reason(), /^1 of this trigger's runs have not ended \(max_active_runs 1\)/);
});

test("a reply received while its conversation's opener is starting its run is held by the row's opener, not skipped, and reaches that run", async (t) => {
  const starting = held();
  const entered = held();
  const { triggers, store, hook, sent, settledFiring } = await talking(t, { before: async () => (entered.resolve(), starting.promise) });
  const opener = await triggers.receive(hook.id, "msg_1", "Deploy?", undefined, { key: "C10:1.0", opens: true });
  await entered.promise;
  // The opener's run is being written: the conversation is opening, by its row alone.
  const row = await store.triggers.conversation(hook.id, "C10:1.0");
  assert.deepEqual([row.opener, row.runId], [opener.firing.key, null]);
  const reply = await triggers.receive(hook.id, "msg_2", "Also the rollback", undefined, { key: "C10:1.0", opens: false });
  assert.deepEqual([reply.created, reply.settled, reply.firing.status, reply.firing.run_id], [true, undefined, "due", null], "a follower, not skipped");
  starting.resolve();
  assert.deepEqual([(await settledFiring(opener.firing.key)).runId, (await settledFiring(reply.firing.key)).status, (await settledFiring(reply.firing.key)).runId], ["run-1", "sent", "run-1"]);
  assert.deepEqual([sent.length, sent[0][0].run_id], [1, "run-1"]);
  assert.deepEqual([(await store.triggers.conversation(hook.id, "C10:1.0")).runId, (await store.triggers.conversation(hook.id, "C10:1.0")).opener], ["run-1", null], "the run's write set its run and cleared its opener");
});

test("a conversation whose opener failed with no run is none: a reply that may not open it is skipped, and a mention opens it again over the failed opener", async (t) => {
  let starts = 0;
  // The mention's run start is held until the opener is read: its run's write clears the opener, so the read must come first.
  const mentionStarting = held();
  const mentionEntered = held();
  const { triggers, store, hook, sent, settledFiring } = await talking(t, { before: async () => {
    if (++starts === 1) throw new ApiError("not_found", "no agent a");
    mentionEntered.resolve();
    await mentionStarting.promise;
  } });
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C11:1.0", opens: true });
  const failed = await settledFiring(opener.firing.key);
  assert.deepEqual([failed.status, failed.runId], ["failed", null]);
  assert.equal((await store.triggers.conversation(hook.id, "C11:1.0")).opener, opener.firing.key, "the row still names the failed opener: its state is none by that firing");
  const reply = await triggers.receive(hook.id, "msg_2", "Thanks", undefined, { key: "C11:1.0", opens: false });
  assert.deepEqual([reply.settled, reply.firing.status, reply.firing.reason], [true, "skipped", "no conversation"]);
  const mention = await triggers.receive(hook.id, "msg_3", "Try again", undefined, { key: "C11:1.0", opens: true });
  await mentionEntered.promise;
  assert.equal((await store.triggers.conversation(hook.id, "C11:1.0")).opener, mention.firing.key, "the mention is its opener now");
  mentionStarting.resolve();
  const started = await settledFiring(mention.firing.key);
  assert.deepEqual([started.status, started.runId, sent.length], ["started", "run-1", 0]);
  assert.deepEqual([(await store.triggers.conversation(hook.id, "C11:1.0")).runId, (await store.triggers.conversation(hook.id, "C11:1.0")).opener], ["run-1", null]);
});

test("a follower whose opener ended with no run takes its place, on the row as read: one that may open starts the conversation's run, and the conversation has one run", async (t) => {
  const starting = held();
  const entered = held();
  let starts = 0;
  const { triggers, store, hook, settledFiring } = await talking(t, { before: async () => { if (++starts === 1) { entered.resolve(); await starting.promise; throw new ApiError("not_found", "no agent a"); } } });
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C12:1.0", opens: true });
  await entered.promise;
  const second = await triggers.receive(hook.id, "msg_2", "Hello?", undefined, { key: "C12:1.0", opens: true });
  assert.equal((await store.triggers.conversation(hook.id, "C12:1.0")).opener, opener.firing.key, "the second waits as a follower");
  starting.resolve();
  assert.equal((await settledFiring(opener.firing.key)).status, "failed");
  const took = await settledFiring(second.firing.key);
  assert.deepEqual([took.status, took.runId, starts], ["started", "run-1", 2]);
  assert.deepEqual([(await store.triggers.conversation(hook.id, "C12:1.0")).runId, (await store.triggers.conversation(hook.id, "C12:1.0")).opener], ["run-1", null]);
});

test("after a restart with a conversation's opener still due, a reply waits behind it by the store's row and reaches the run the opener starts", async (t) => {
  const first = await talking(t, { before: async () => { throw new ApiError("unavailable", "busy"); } });
  const opener = await first.triggers.receive(first.hook.id, "msg_1", "Hi", undefined, { key: "C13:1.0", opens: true });
  await until(async () => (await first.store.triggers.firing(first.hook.id, opener.firing.key)).attempts === 1, "the opener's try failed, due on its retry");
  first.triggers.close();
  const second = await talking(t, { again: first });
  const reply = await second.triggers.receive(first.hook.id, "msg_2", "Still there?", undefined, { key: "C13:1.0", opens: false });
  assert.notEqual(reply.settled, true, "the opener, due across the restart, holds it");
  await until(async () => (await second.store.triggers.firing(first.hook.id, reply.firing.key)).reason === BEHIND_OPENER, "the reply waits behind its opener");
  const done = async () => (await second.store.triggers.firing(first.hook.id, reply.firing.key)).status !== "due";
  await second.ticks(done, "the opener started and the reply sent");
  const [o, r] = await Promise.all([opener, reply].map((f) => second.store.triggers.firing(first.hook.id, f.firing.key)));
  assert.deepEqual([o.status, o.runId, r.status, r.runId, second.sent.length], ["started", "run-1", "sent", "run-1", 1]);
});

test("with a launch hook, an opener its host took with no run yet holds its conversation: a reply waits and a second opener starts no second run; both are handed to the host as messages to the run it starts, never sent here", async (t) => {
  const posts = [];
  const host = createServer((req, res) => {
    if (stranger(req, res)) return;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => (posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")), res.writeHead(req.method === "POST" ? 200 : 404).end()));
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    host.closeAllConnections();
    host.close(() => resolve());
  }));
  const { triggers, store, hook, states, sent, ticks } = await talking(t, { deps: { launchHook: { url: `http://127.0.0.1:${host.address().port}/agentrun/firings`, secret: mintSecret() } } });
  const firing = (key) => store.triggers.firing(hook.id, key);
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C14:1.0", opens: true });
  await until(async () => (await firing(opener.firing.key)).status === "sent", "the host took it with no run");
  const reply = await triggers.receive(hook.id, "msg_2", "Also", undefined, { key: "C14:1.0", opens: false });
  const again = await triggers.receive(hook.id, "msg_3", "Hello?", undefined, { key: "C14:1.0", opens: true });
  assert.notEqual(reply.settled, true, "not skipped: the handed opener holds the conversation");
  const behind = async (key) => (await firing(key))?.reason === BEHIND_OPENER;
  await until(async () => (await behind(reply.firing.key)) && (await behind(again.firing.key)), "both wait behind the handed opener");
  assert.equal(posts.length, 1, "the second opener was never handed: no second run");
  assert.equal((await store.triggers.conversation(hook.id, "C14:1.0")).opener, opener.firing.key);
  // The host starts the opener's run: its write sets the conversation's run.
  states.set("run-host", "working");
  const ran = await triggers.handedStart({ trigger_id: hook.id, firing_id: opener.firing.key }, "a", hostRun(store, opener.firing.key, "run-host"));
  assert.deepEqual(ran, { run_id: "run-host", replayed: false });
  assert.deepEqual([(await store.triggers.conversation(hook.id, "C14:1.0")).runId, (await store.triggers.conversation(hook.id, "C14:1.0")).opener], ["run-host", null]);
  const done = async () => (await firing(reply.firing.key)).status !== "due" && (await firing(again.firing.key)).status !== "due";
  await ticks(done, "both followers settled");
  const [r, a] = await Promise.all([reply, again].map((f) => firing(f.firing.key)));
  assert.deepEqual([r.status, r.runId, a.status, a.runId], ["sent", "run-host", "sent", "run-host"]);
  assert.deepEqual(posts.slice(1).map((p) => [p.kind, p.run_id, p.conversation, p.firing_id]).sort(), [reply, again].map((f) => ["message", "run-host", "C14:1.0", f.firing.key]).sort(), "each handed once, as a message to the host's run");
  assert.deepEqual(sent, [], "never delivered here: the host delivers them");
});

test("conversationState: none, opening or open from the row, its opener firing and its run's status alone", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const row = (fields) => ({ triggerId: "trg", key: "C", runId: null, opener: null, createdAt: now, lastAt: now, ...fields });
  const firing = (state) => ({ state });
  const day = 86_400_000;
  const cases = [
    ["no row", undefined, undefined, undefined, "none"],
    ["a row with neither run nor opener", row({}), undefined, undefined, "none"],
    ["past its keep", row({ runId: "run-1", lastAt: now - 31 * day }), undefined, "working", "none"],
    ["opener due", row({ opener: "fir_1" }), firing({ kind: "due", retryAt: null, waitsOn: null }), undefined, "opening"],
    ["opener handed, its host may still start it", row({ opener: "fir_1" }), firing({ kind: "awaiting_host_start", startBy: now + 60_000 }), undefined, "opening"],
    ["opener handed, its start_by passed", row({ opener: "fir_1" }), firing({ kind: "awaiting_host_start", startBy: now - 1 }), undefined, "none"],
    ["opener failed", row({ opener: "fir_1" }), firing({ kind: "failed" }), undefined, "none"],
    ["opener skipped", row({ opener: "fir_1" }), firing({ kind: "skipped" }), undefined, "none"],
    ["opener gone from the history", row({ opener: "fir_1" }), undefined, undefined, "none"],
    ["run working", row({ runId: "run-1" }), undefined, "working", "open"],
    ["run waiting for a person", row({ runId: "run-1" }), undefined, "input_required", "open"],
    ["run completed: followed up", row({ runId: "run-1" }), undefined, "completed", "open"],
    ["run failed", row({ runId: "run-1" }), undefined, "failed", "none"],
    ["run cancelled", row({ runId: "run-1" }), undefined, "cancelled", "none"],
    ["run gone", row({ runId: "run-1" }), undefined, null, "none"],
  ];
  for (const [what, r, opener, status, want] of cases) assert.equal(conversationState(r, opener, status, now), want, what);
});

test("a follower whose read of its conversation straddles the opener's start reads the row again: it reaches the run, never skipped as no conversation", async (t) => {
  const host = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(req.method === "POST" ? 200 : 404).end());
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    host.closeAllConnections();
    host.close(() => resolve());
  }));
  const on = await shared(t, "2026-06-01T00:00:00Z");
  // The host's start of the opener, run once, between the follower's read of the row and its read of the opener firing.
  const between = { key: undefined, start: undefined };
  const store = through(on.store, { triggers: { firing: async (read, id, key) => {
    if (between.start && key === between.key) {
      const start = between.start;
      between.start = undefined;
      await start();
    }
    return read();
  } } });
  const { triggers, hook, states, sent, ticks } = await talking(t, { on, deps: { store, launchHook: { url: `http://127.0.0.1:${host.address().port}/agentrun/firings`, secret: mintSecret() } } });
  const firing = (key) => on.store.triggers.firing(hook.id, key);
  const opener = await triggers.receive(hook.id, "msg_1", "Hi", undefined, { key: "C15:1.0", opens: true });
  await until(async () => (await firing(opener.firing.key)).status === "sent", "the host took it with no run");
  const reply = await triggers.receive(hook.id, "msg_2", "Also", undefined, { key: "C15:1.0", opens: false });
  await until(async () => (await firing(reply.firing.key))?.reason === BEHIND_OPENER, "the reply waits behind the opener");
  states.set("run-host", "working");
  between.key = opener.firing.key;
  between.start = () => triggers.handedStart({ trigger_id: hook.id, firing_id: opener.firing.key }, "a", hostRun(on.store, opener.firing.key, "run-host"));
  await ticks(async () => (await firing(reply.firing.key)).status !== "due", "the reply settled");
  assert.equal(between.start, undefined, "the host's start ran between the reads");
  const row = await firing(reply.firing.key);
  assert.deepEqual([row.status, row.runId, sent.length], ["sent", "run-host", 0], `handed to the host for the run, never sent here: ${JSON.stringify(row)}`);
});
