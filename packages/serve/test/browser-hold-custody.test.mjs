import assert from "node:assert/strict";
import { test } from "node:test";
import { browserHeld, browserHoldKey, browserHoldWriter, clearBrowserHeld } from "../dist/browser-hold.js";
import { storeCall } from "../dist/runner/run-child-host.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const run = "held-browser";
const key = browserHoldKey(run);
const iso = new Date(T0).toISOString();
const held = (session, epoch) => ({ session, at: iso, epoch });

function gate(t) {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  t.after(released.resolve);
  return {
    entered: entered.promise,
    release: released.resolve,
    hold: async () => {
      entered.resolve();
      await released.promise;
    },
  };
}

async function fixture(t) {
  const { store, file, clock } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  await queued(store, run);
  const claim = await store.claim(run, "runner-a", { leaseMs: 60_000 });
  assert.ok(claim);
  return {
    store, file, clock, claim, db,
    text: async () => (await db.get("SELECT value FROM settings WHERE key = ?", key))?.value,
  };
}

test("a differently spaced legacy browser hold retains its exact text", async (t) => {
  const { db, store, text } = await fixture(t);
  const legacy = `{ "at" : "${iso}", "session": "first" }`;
  await db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, legacy, T0);
  assert.equal(await text(), legacy);
  assert.equal(await browserHeld(store.settings, run), true);
});

test("an exit clear cannot delete a later claim's browser hold", { timeout: 15_000 }, async (t) => {
  const { store, file, clock, claim, text } = await fixture(t);
  const { store: other } = await storeOn(t, { clock, file, role: "runner" });
  const paused = gate(t);
  await store.settings.put(key, held("first", claim.epoch));
  const removing = clearBrowserHeld({
    ...store.settings,
    get: async (key) => {
      const value = await store.settings.get(key);
      await paused.hold();
      return value;
    },
  }, run, claim.epoch);
  await paused.entered;
  try {
    clock.now = claim.until + 1;
    const next = await other.claim(run, "runner-b");
    assert.ok(next);
    await other.settings.put(key, held("second", next.epoch));
    assert.equal(await browserHeld(other.settings, run), true);
    paused.release();
    await removing;
    assert.equal(await text(), JSON.stringify(held("second", next.epoch)), "the later claim still has its hold");
  } finally {
    paused.release();
    await removing;
  }
});

test("an expired claim cannot publish a browser hold into an empty setting", async (t) => {
  const { store, clock, claim, text } = await fixture(t);
  const writer = browserHoldWriter(store.settings, run, claim.epoch);
  clock.now = claim.until + 1;
  await writer.held("first", true, T0);
  assert.equal(await text(), undefined, "an expired claim published a hold");
});

test("an older binding cannot clear a replacement take with identical bytes", async (t) => {
  const { store, claim, text } = await fixture(t);
  const first = browserHoldWriter(store.settings, run, claim.epoch);
  await first.held("same-tag", true, T0);
  const previous = await text();
  assert.equal(previous, JSON.stringify(held("same-tag", claim.epoch)));
  const second = browserHoldWriter(store.settings, run, claim.epoch);
  await second.held("same-tag", true, T0);
  assert.equal(await text(), previous, "the replacement deliberately repeats the same bytes");
  await first.held("same-tag", false, T0);
  assert.equal(await browserHeld(store.settings, run), true, "the old binding cleared the replacement");
  await second.held("same-tag", false, T0);
  assert.equal(await text(), undefined, "the current binding can clear its own take");
});

test("a delayed child clear cannot choose a replacement it did not observe", async (t) => {
  const { store, claim, text } = await fixture(t);
  const bound = { claim, agentId: "agent-1", revisionId: "rev-1" };
  const call = (method, args) => storeCall(store, method, args, bound, () => {});
  await call("settings.put", [key, held("same-tag", claim.epoch)]);
  assert.deepEqual(await call("settings.get", [key]), held("same-tag", claim.epoch));
  const second = { ...held("same-tag", claim.epoch), at: new Date(T0 + 1).toISOString() };
  await store.settings.put(key, second);
  await call("settings.remove", [key]);
  assert.equal(await text(), JSON.stringify(second), "the parent selected a replacement the child never observed");
});
