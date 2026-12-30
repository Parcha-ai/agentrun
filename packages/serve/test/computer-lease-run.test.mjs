// A parked computer stays in settings while another claim tries to take it.
// The order of the fields matters because conditional writes compare the encoded row.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  endingKept, finishedKept, forgetEnded, keepKept, keptTaken, readKept, restoreKept, takeKept, takenOver, waitingKept, wakingKept,
} from "../dist/workspace/computer-kept.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const run = "work";
const key = "computer_kept:work";
const parked = {
  provider: "modal", kind: "sandbox", id: "c1", name: "first", epoch: 2, until: T0 + 600_000,
  started: T0, folder: "archil", disk: "disk-a", runner: "runner", incarnation: "one",
};
const taking = { ...parked, taking: 3 };
const ending = { ...parked, ending: true };
const ended = { ...parked, ended: true };
const next = { ...parked, id: "c2", name: "second", epoch: 4, disk: "disk-b" };

async function expectRow(settings, expected) {
  assert.equal(JSON.stringify(await settings.get(key)), JSON.stringify(expected));
  assert.deepEqual(await readKept(settings, run), expected);
}

test("only one of two connections can take the same parked computer", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  // Give the writer a different field order from the stored one.
  const input = { disk: "disk-a", ...parked };
  assert.deepEqual(await keepKept(store.settings, run, input, {}), parked);
  await expectRow(other.settings, parked);

  const results = await Promise.all([
    takeKept(store.settings, run, parked, 3),
    takeKept(other.settings, run, parked, 3),
  ]);
  assert.equal(results.filter(Boolean).length, 1, "exactly one take wins");
  assert.deepEqual(results.find(Boolean), taking);
  await expectRow(store.settings, taking);

  // The older claim's end cannot take a computer away from a newer claim.
  assert.deepEqual(await endingKept(other.settings, run, 2, T0), { kind: "left", id: "c1" });
  await expectRow(other.settings, taking);
  assert.equal(await keptTaken(store.settings, run, taking), true);
  await expectRow(other.settings, undefined);
  assert.equal(await keptTaken(other.settings, run, taking), false);
});

test("a claim about to wake a computer and a later claim taking its place, at the same moment: exactly one has the row", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const by = { runner: "runner-2", incarnation: "two" }, later = { runner: "runner-3", incarnation: "three" };
  const won = { older: 0, later: 0 };
  for (let round = 0; round < 12; round += 1) {
    await store.settings.remove(key);
    await keepKept(store.settings, run, parked, {});
    const taken = await takeKept(store.settings, run, parked, 3, undefined, T0 + 1_860_000, by);
    const waiting = await waitingKept(store.settings, run, taken);
    assert.equal(waiting.taker.waiting, true);
    const read = await readKept(other.settings, run);
    assert.equal(await takenOver(read, {}), true);
    const wake = () => wakingKept(store.settings, run, waiting), take = () => takeKept(other.settings, run, read, 5, undefined, T0 + 1_900_000, later);
    // Each begins first in turn.
    const [older, newer] = round % 2 ? await Promise.all([wake(), take()]) : (await Promise.all([take(), wake()])).reverse();
    assert.equal([older, newer].filter(Boolean).length, 1);
    won[older ? "older" : "later"] += 1;
    await expectRow(store.settings, older ?? newer);
    // The one that lost changes nothing: its give-back, and its own mark taken off.
    if (newer) {
      assert.equal(await restoreKept(store.settings, run, waiting, false), false);
      assert.equal(await keptTaken(store.settings, run, waiting), false);
      assert.equal(newer.taker.until, parked.until, "the row's own end is kept");
      await expectRow(store.settings, newer);
      // The later claim has the computer and its row is off: the older one puts none back.
      assert.equal(await keptTaken(other.settings, run, newer), true);
      assert.equal(await restoreKept(store.settings, run, waiting, false), false);
      await expectRow(store.settings, undefined);
    } else {
      assert.equal(await takenOver(await readKept(other.settings, run), {}), false, "past its wait it is that claim's");
    }
  }
  assert.ok(won.older + won.later === 12);
});

test("an interrupted take survives restart and cleanup waits for the disk revoke", async (t) => {
  const { store, file, clock } = await storeOn(t);
  await keepKept(store.settings, run, parked, {});
  assert.deepEqual(await takeKept(store.settings, run, parked, 3), taking);
  await store.close();

  const reader = await raw(file, { readOnly: true });
  try {
    const row = await reader.get("SELECT value FROM settings WHERE key = ?", key);
    assert.equal(row.value, JSON.stringify(taking));
  } finally {
    await reader.close();
  }

  const { store: reopened } = await storeOn(t, { file, clock });
  const { settings } = reopened;
  await expectRow(settings, taking);
  assert.equal(await restoreKept(settings, run, taking), true);
  await expectRow(settings, ending);
  assert.equal(await keepKept(settings, run, next, {}), undefined);
  assert.equal(await keptTaken(settings, run, taking), false);
  assert.equal(await finishedKept(settings, run, ending), false);
  await expectRow(settings, ending);

  const calls = [];
  const revoke = async (runId, row) => {
    calls.push([runId, row.id, row.disk, row.epoch, await settings.get(key)]);
    if (calls.length === 1) throw new Error("disk unavailable");
  };
  assert.equal(await finishedKept(settings, run, ending, revoke), false);
  await expectRow(settings, ending);
  assert.equal(await finishedKept(settings, run, ending, revoke), true);
  assert.deepEqual(calls, [
    ["work", "c1", "disk-a", 2, ending],
    ["work", "c1", "disk-a", 2, ending],
  ]);
  await expectRow(settings, ended);

  assert.equal(await forgetEnded(settings, run, 1, T0), false);
  assert.equal(await forgetEnded(settings, run, 3, T0 + 1), false);
  await expectRow(settings, ended);
  assert.equal(await forgetEnded(settings, run, 3, T0), true);
  await expectRow(settings, undefined);
});

test("a late take result cannot remove or restore over the next park", async (t) => {
  const { store: { settings } } = await storeOn(t);
  await keepKept(settings, run, parked, {});
  assert.deepEqual(await takeKept(settings, run, parked, 3), taking);
  assert.deepEqual(await endingKept(settings, run, 3, T0), { kind: "marked", kept: ending });
  await expectRow(settings, ending);
  assert.equal(await finishedKept(settings, run, ending, async () => {}), true);
  assert.deepEqual(await keepKept(settings, run, next, {}), next);

  assert.equal(await keptTaken(settings, run, taking), false, "the stale take must lose");
  await expectRow(settings, next);
  assert.equal(await restoreKept(settings, run, taking), false);
  await expectRow(settings, next);
});

test("a failed attach can give back a row already removed by its own take", async (t) => {
  const { store: { settings } } = await storeOn(t);
  await keepKept(settings, run, parked, {});
  await takeKept(settings, run, parked, 3);
  assert.equal(await keptTaken(settings, run, taking), true);
  await expectRow(settings, undefined);
  assert.equal(await restoreKept(settings, run, taking), true);
  await expectRow(settings, ending);
  assert.equal(await restoreKept(settings, run, taking), true);
  await expectRow(settings, ending);
});

test("old rows keep an unknown run start and read terminal markers before a take", async (t) => {
  const { store: { settings } } = await storeOn(t);
  const legacy = {
    provider: "modal", kind: "sandbox", id: "c1", name: "first", epoch: 2, until: T0 + 600_000,
  };
  for (const [markers, decoded] of [
    [{}, legacy],
    [{ taking: 3 }, { ...legacy, taking: 3 }],
    [{ taking: 3, ending: true }, { ...legacy, ending: true }],
    [{ taking: 3, ending: true, ended: true }, { ...legacy, ended: true }],
    [{ runner: "runner" }, undefined],
    [{ incarnation: "one" }, undefined],
  ]) {
    const raw = { ...legacy, ...markers };
    await settings.put(key, raw);
    assert.deepEqual(await readKept(settings, run), decoded);
    assert.equal(JSON.stringify(await settings.get(key)), JSON.stringify(raw));
  }
  await settings.put(key, legacy);
  assert.deepEqual(await endingKept(settings, run, 3, T0), { kind: "left", id: "c1" });
  assert.equal(await keepKept(settings, run, next, {}), undefined);
  await expectRow(settings, legacy);
});
