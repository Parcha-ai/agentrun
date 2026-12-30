// A claim closes its run to the messages that never open an ended run again: from then on such a message is refused in the
// insert, as at a final run, and everything else is taken as before. The mark is the claim's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Fenced, RunFinal } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";

const once = (text) => ({ kind: "steer", body: { text, reopens: false } });
const LEASE = { leaseMs: 30_000 };

test("a closed run refuses a message that never opens it again, and takes every other command", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  assert.equal(await store.closeToMessages(claim), true);
  assert.equal(await store.closeToMessages(claim), true, "closed once");
  await assert.rejects(store.command("run-1", once("late")), RunFinal);
  for (const one of [{ kind: "steer", body: { text: "next" } }, { kind: "approve", body: { approval: "a" } }, { kind: "raise", body: { capUsd: 5 } }, { kind: "stop" }, { kind: "cancel" }]) await store.command("run-1", one);
  assert.deepEqual((await store.commands("run-1", 0)).map((one) => [one.kind, one.takenAt !== null]), [["steer", false], ["approve", false], ["raise", false], ["stop", false], ["cancel", false]]);
});

test("a run whose stop is asked refuses a message that never opens it again until the stop is taken, and takes every other command", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  const stop = await store.command("run-1", { kind: "stop" });
  await assert.rejects(store.command("run-1", once("late")), RunFinal);
  await store.command("run-1", { kind: "steer", body: { text: "next" } });
  await store.take(claim, stop.id);
  await store.command("run-1", once("in the turn after it"));
  assert.deepEqual((await store.commands("run-1", 0)).map((one) => [one.kind, one.body?.text]), [["stop", undefined], ["steer", "next"], ["steer", "in the turn after it"]]);
});

test("a message that waits keeps the run open until it is taken, unless the end is being written", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  const waiting = await store.command("run-1", once("in time"));
  assert.equal(await store.closeToMessages(claim), false);
  const second = await store.command("run-1", once("in time too"));
  await store.take(claim, waiting.id);
  assert.equal(await store.closeToMessages(claim), false);
  assert.equal(await store.closeToMessages(claim, { now: true }), true);
  await assert.rejects(store.command("run-1", once("late")), RunFinal);
  assert.equal((await store.commands("run-1", second.id - 1))[0].takenAt, null, "the waiting one is as it was");
});

test("a run claimed again after its runner was lost takes messages again, and the lost claim closes nothing", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const lost = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  assert.equal(await store.closeToMessages(lost), true);
  clock.now += 2_000;
  const next = await store.claim("run-1", "runner-b", LEASE);
  await store.command("run-1", once("again"));
  await assert.rejects(store.closeToMessages(lost), Fenced);
  assert.equal(await store.closeToMessages(next), false);
});

test("a run that parks after it closed takes messages", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  assert.equal(await store.closeToMessages(claim), true);
  await store.release(claim, { state: "parked" });
  assert.equal((await store.runs.get("run-1")).runner, null);
  await store.command("run-1", once("while parked"));
});

test("a trigger's message for the turn at work is refused by a closed run, its firing as it was; one for whatever the run takes is written", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  await store.triggers.create({ id: "trg-1", agentId: "agent-1", name: "poke", enabled: true, source: { kind: "schedule" }, target: { kind: "message_run", run_id: "run-1", input: { content: "Poke." } }, nextAt: null, catchupWindowS: 0 });
  const claim = await store.claim("run-1", "runner-a", LEASE);
  await store.triggers.record("trg-1", ["k-1", "k-2"].map((key) => ({ key, by: "webhook", nominalAt: clock.now, status: "due", attrs: {} })));
  assert.equal(await store.closeToMessages(claim), true);
  const send = (key, command) => store.triggers.message({ triggerId: "trg-1", key }, "run-1", command, { max: 5, reason: "full" });
  await assert.rejects(send("k-1", once("late")), RunFinal);
  assert.equal((await store.triggers.firing("trg-1", "k-1")).status, "due");
  assert.equal((await send("k-2", { kind: "steer", body: { text: "next" } }))?.sent, true);
});

test("the store's mark of a closed run stands in no list of the run's commands", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  assert.equal(await store.closeToMessages(claim), true);
  assert.deepEqual(await store.commands("run-1", 0), []);
  await store.command("run-1", { kind: "stop" });
  assert.deepEqual((await store.commands("run-1", 0)).map((one) => one.kind), ["stop"]);
  assert.deepEqual([...(await store.commandsOf([{ runId: "run-1", after: 0 }])).values()].flat().map((one) => one.kind), ["stop"]);
});
