// Commands are rows (design: "commands from the console are rows, not files or doors"): the server writes one for a run, the
// run's runner reads them after a cursor and marks each taken, or refused with why. A command for a final run is refused in
// the insert itself, so a run's last commit and a command never race.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { CommandRaced, Fenced, RunEnding, RunFinal } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";

test("commands are read after a cursor, in id order, and marked taken once under the claim", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const steer = await store.command("run-1", { kind: "steer", body: { text: "shorter" } });
  const stop = await store.command("run-1", { kind: "stop" });
  assert.deepEqual([steer.kind, steer.body, steer.createdAt, steer.takenAt, steer.refused], ["steer", { text: "shorter" }, clock.now, null, null]);
  assert.deepEqual((await store.commands("run-1", 0)).map((c) => c.id), [steer.id, stop.id]);
  assert.deepEqual((await store.commands("run-1", steer.id)).map((c) => c.id), [stop.id], "after the cursor");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.take(claim, steer.id);
  clock.now += 5;
  await store.take(claim, steer.id);
  assert.deepEqual((await store.commands("run-1", 0)).map((c) => [c.id, c.takenAt, c.refused]), [[steer.id, clock.now - 5, null], [stop.id, null, null]], "taken once: the second take changes nothing");
});

test("a command refused by the runner keeps why, and a stale claim's take is Fenced and writes nothing", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const raise = await store.command("run-1", { kind: "raise", body: { usd: 5 } });
  const stale = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  clock.now += 2_000;
  const fresh = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  await assert.rejects(store.take(stale, raise.id, "refused", "stale"), Fenced);
  assert.equal((await store.commands("run-1", 0))[0].takenAt, null, "the stale take wrote nothing");
  await store.take(fresh, raise.id, "refused", "the run has no cap to raise");
  assert.deepEqual((await store.commands("run-1", 0)).map((c) => [c.takenAt, c.refused]), [[clock.now, "the run has no cap to raise"]]);
});

test("a command for a final run, or no run, is refused (RunFinal) and nothing is written", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "stopped" });
  await assert.rejects(store.command("run-1", { kind: "steer", body: { text: "go on" } }), (error) => error instanceof RunFinal && error.runId === "run-1");
  await assert.rejects(store.command("run-none", { kind: "stop" }), RunFinal);
  assert.deepEqual(await store.commands("run-1", 0), []);
});

test("a raise for a run a stop or a cancel waits on is refused (RunEnding) and nothing is written", async (t) => {
  const { store } = await storeOn(t);
  for (const kind of ["stop", "cancel"]) {
    const run = `run-${kind}`;
    await queued(store, run);
    await store.command(run, { kind: "raise", body: { capUsd: 2 } });
    await store.command(run, { kind });
    await assert.rejects(store.command(run, { kind: "raise", body: { capUsd: 3 } }), (error) => error instanceof RunEnding && error.command === kind);
    assert.equal((await store.commands(run, 0)).filter((row) => row.kind === "raise").length, 1);
  }
});

const raiseRow = (capUsd) => ({ kind: "raise", body: { capUsd } });
/** A raise the Stop beat: refused for the pending Stop, or for the final run once its end is written. */
const beaten = (result) => result.status === "fulfilled" || result.reason instanceof RunEnding || result.reason instanceof RunFinal;

test("two raises and a stop at once: a raise that got in is ahead of the Stop, never behind it", async (t) => {
  const first = await storeOn(t);
  const { store: other } = await storeOn(t, { file: first.file, role: "runner" });
  for (let round = 0; round < 20; round++) {
    const run = `run-raced-${round}`;
    await queued(first.store, run);
    const results = await Promise.allSettled([first.store.command(run, raiseRow(2)), other.command(run, { kind: "stop" }), other.command(run, raiseRow(3))]);
    assert.equal(results[1].status, "fulfilled");
    assert.ok(results.every(beaten), JSON.stringify(results.map((result) => String(result.reason))));
    const rows = await first.store.commands(run, 0);
    const stop = rows.findIndex((row) => row.kind === "stop");
    assert.equal(rows.length, stop + 1, `no raise behind the Stop: ${rows.map((row) => row.kind)}`);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, rows.length);
  }
});

test("two raises at once with the Stop's end being written: neither gets in", async (t) => {
  const first = await storeOn(t);
  const { store: other } = await storeOn(t, { file: first.file, role: "runner" });
  for (let round = 0; round < 20; round++) {
    const run = `run-ending-${round}`;
    await queued(first.store, run);
    const claim = await first.store.claim(run, "runner-end", { leaseMs: 60_000 });
    const stop = await first.store.command(run, { kind: "stop" });
    const [end, ...raises] = await Promise.allSettled([
      first.store.runs.update(claim, { state: "stopped", summary: "stopped by a person" }, { take: [stop.id] }),
      other.command(run, raiseRow(2)), other.command(run, raiseRow(3)),
    ]);
    assert.equal(end.status, "fulfilled", String(end.reason));
    assert.ok(raises.every((result) => result.status === "rejected" && beaten(result)), JSON.stringify(raises.map((result) => String(result.reason))));
    assert.deepEqual((await first.store.commands(run, 0)).map((row) => row.kind), ["stop"]);
  }
});

test("a command written on the newest of its kind the writer read: one read before another of that kind landed is CommandRaced, and nothing is written", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  // None of its kind yet: written on none (0).
  const first = await store.command("run-1", { kind: "raise", body: { capUsd: 2 } }, { after: { kind: "raise", id: 0 } });
  // A steer between changes nothing: only the kind named counts.
  await store.command("run-1", { kind: "steer", body: { text: "go on" } });
  const second = await store.command("run-1", { kind: "raise", body: { capUsd: 3 } }, { after: { kind: "raise", id: first.id } });
  // Read before the second landed: refused, nothing written.
  await assert.rejects(store.command("run-1", { kind: "raise", body: { capUsd: 4 } }, { after: { kind: "raise", id: first.id } }), (error) => error instanceof CommandRaced && error.runId === "run-1");
  await assert.rejects(store.command("run-1", { kind: "raise", body: { capUsd: 4 } }, { after: { kind: "raise", id: 0 } }), CommandRaced);
  assert.deepEqual((await store.commands("run-1", 0)).filter((c) => c.kind === "raise").map((c) => c.id), [first.id, second.id]);
});

test("a trigger's message makes a run paused idle claimable, and no other park", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const park = async (summary) => {
    const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
    await store.runs.update(claim, { state: "parked", summary });
    await store.release(claim);
  };
  const fromTrigger = { kind: "steer", body: { text: "from a trigger", answers: false } };
  await park("Waiting for an answer.");
  const first = await store.command("run-1", fromTrigger);
  assert.deepEqual(await store.runs.claimable(), [], "parked on a person: a trigger's message wakes nothing");
  await store.command("run-1", { kind: "steer", body: { text: "from a person" } });
  assert.deepEqual(await store.runs.claimable(), ["run-1"]);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  for (const command of await store.commands("run-1", 0)) await store.take(claim, command.id, "refused", "not placed");
  await store.runs.update(claim, { state: "parked", summary: IDLE_PAUSED_WORDS });
  await store.release(claim);
  assert.deepEqual(await store.runs.claimable(), [], "refused messages wake nothing");
  await store.command("run-1", { kind: "computer_call", body: { method: "screen.shot", params: "{}", answers: false } });
  assert.deepEqual(await store.runs.claimable(), [], "a computer call wakes nothing");
  assert.ok((await store.command("run-1", fromTrigger)).id > first.id);
  assert.deepEqual(await store.runs.claimable(), ["run-1"], "paused idle: a trigger's message wakes it");
});

test("a keyed steer lands on a run paused idle, and on no other park, which keeps no command and uses up no key", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const park = async (summary) => {
    const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
    await store.runs.update(claim, { state: "parked", summary });
    await store.release(claim);
  };
  const keyed = (key) => ({ scope: "message:run-1", key, fingerprint: `v1:${key}`, lifetimeMs: 60_000 });
  const steer = (key) => store.command("run-1", { kind: "steer", body: { text: "go on" } }, { receipt: { ...keyed(key), answer: { status: 202, body: {} } } });
  for (const [key, summary] of [["approval", "Waiting for your approval."], ["cap", "Paused at its $2.00 cap."]]) {
    await park(summary);
    await assert.rejects(steer(key), RunFinal, summary);
    assert.equal(await store.mutationReceipt(keyed(key)), undefined, `${summary} The key is not used up.`);
    await store.runs.wake("run-1");
  }
  assert.deepEqual(await store.commands("run-1", 0), [], "no command written");
  await park(IDLE_PAUSED_WORDS);
  const sent = await steer("idle");
  assert.equal((await store.mutationReceipt(keyed("idle"))).commandId, sent.id);
  assert.deepEqual(await store.runs.claimable(), ["run-1"]);
});
