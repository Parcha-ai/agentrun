import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { browserHeld, browserHoldKey, browserHoldWriter, clearBrowserHeld } from "../dist/browser-hold.js";
import { heldFor, storeCall } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { Channel } from "../dist/runner/run-channel.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const run = "held-browser";
const key = browserHoldKey(run);
const iso = new Date(T0).toISOString();
const held = (session, epoch) => ({ session, at: iso, epoch });
const take = (writer, tag, id, at = T0) => writer.held(writer.binding, tag, true, at, id);
const handback = (writer, tag, id) => writer.held(writer.binding, tag, false, T0, id);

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
  assert.equal(await store.settings.browserHoldText(run), legacy);
  assert.equal(await browserHeld(store.settings, run), true);
  await clearBrowserHeld(store.settings, run, 1);
  assert.equal(await text(), undefined, "clear compares the legacy bytes read from the store");
});

test("an exit clear cannot delete a later claim's browser hold", { timeout: 15_000 }, async (t) => {
  const { store, file, clock, claim, text } = await fixture(t);
  const { store: other } = await storeOn(t, { clock, file, role: "runner" });
  const paused = gate(t);
  await store.settings.put(key, held("first", claim.epoch));
  const removing = clearBrowserHeld({
    ...store.settings,
    browserHoldText: async (runId) => {
      const value = await store.settings.browserHoldText(runId);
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
  const writer = browserHoldWriter(store.settings, claim);
  clock.now = claim.until + 1;
  await take(writer, "first", 1);
  assert.equal(await text(), undefined, "an expired claim published a hold");
});

test("the publish CAS refuses a competing change made after observation", { timeout: 15_000 }, async (t) => {
  const { store, file, clock, claim, text } = await fixture(t);
  const { store: other } = await storeOn(t, { clock, file, role: "runner" });
  const writing = gate(t);
  const writer = browserHoldWriter({
    ...store.settings,
    async moveBrowserHold(runId, change) {
      if (change.kind === "publish") await writing.hold();
      return store.settings.moveBrowserHold(runId, change);
    },
  }, claim);
  const starting = take(writer, "first", 1);
  await writing.entered;
  try {
    await other.settings.put(key, held("second", claim.epoch));
  } finally {
    writing.release();
    await starting;
  }
  await handback(writer, "first", 1);
  assert.equal(await text(), JSON.stringify(held("second", claim.epoch)), "the competing write stays byte-identical");
});

test("an older binding cannot clear a replacement take with identical bytes", async (t) => {
  const { store, claim, text } = await fixture(t);
  const first = browserHoldWriter(store.settings, claim);
  await take(first, "same-tag", 1);
  const previous = await text();
  assert.equal(previous, JSON.stringify(held("same-tag", claim.epoch)));
  const second = browserHoldWriter(store.settings, claim);
  await take(second, "same-tag", 1);
  assert.equal(await text(), previous, "the replacement deliberately repeats the same bytes");
  await handback(first, "same-tag", 1);
  assert.equal(await browserHeld(store.settings, run), true, "the old binding cleared the replacement");
  await handback(second, "same-tag", 1);
  assert.equal(await text(), undefined, "the current binding can clear its own take");
});

function childFor(t, store, claim) {
  const child = heldFor({ store, sealKey: Buffer.alloc(32), env: {} }, {
    claim, run: { agentId: "agent-1" }, launch: { input: { content: "test" } },
    revision: { kind: "agentic", body: {} }, claimed: {},
  }, heldRedactor((text) => text), () => {});
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const channel = new Channel(childEnd);
  runner.expose("held", (method, args) => child.held[method](...args));
  t.after(async () => {
    channel.close();
    runner.close();
    await child.release();
  });
  return channel.remote("held");
}

test("a delayed child clear cannot choose a replacement it did not observe", async (t) => {
  const { store, claim, text } = await fixture(t);
  const writer = await childFor(t, store, claim).browserHold();
  await take(writer, "same-tag", 1);
  assert.equal(await text(), JSON.stringify(held("same-tag", claim.epoch)));
  const second = { ...held("same-tag", claim.epoch), at: new Date(T0 + 1).toISOString() };
  await store.settings.put(key, second);
  await handback(writer, "same-tag", 1);
  assert.equal(await text(), JSON.stringify(second), "the parent selected a replacement the child never observed");
});

test("a child can use only its own binding and never writes a browser hold through Settings", async (t) => {
  const { store, claim, text } = await fixture(t);
  const bound = { claim, agentId: "agent-1", revisionId: "rev-1" };
  const call = (method, args) => storeCall(store, method, args, bound, () => {});
  const old = await childFor(t, store, claim).browserHold();
  const current = await childFor(t, store, claim).browserHold();
  await take(current, "x".repeat(4096), 1);
  await take(current, "first", 1, "tomorrow");
  assert.equal(await text(), undefined, "oversized or malformed requests write nothing");
  await assert.rejects(call("settings.put", [key, held("first", claim.epoch)]), { name: "ClaimRefused", message: "a run's process may not call the store's settings.put" });
  assert.equal(await text(), undefined, "a legacy child cannot put a takeover");
  await take(current, "first", 1);
  await current.held(old.binding, "first", false, T0, 1);
  await handback(current, "first", 2);
  await assert.rejects(call("settings.remove", [key]), { name: "ClaimRefused", message: "a run's process may not call the store's settings.remove" });
  assert.deepEqual(await call("settings.get", [key]), held("first", claim.epoch));
  await handback(current, "first", 1);
  assert.equal(await text(), undefined);
});

test("a pending take hands back after its put, including a committed put with a lost acknowledgement", { timeout: 15_000 }, async (t) => {
  const { store, claim, text } = await fixture(t);
  const writing = gate(t);
  let clears = 0;
  const settings = {
    ...store.settings,
    async moveBrowserHold(runId, change) {
      if (change.kind === "clear") clears++;
      const result = await store.settings.moveBrowserHold(runId, change);
      if (change.kind === "publish") {
        await writing.hold();
        throw new Error("the reply was lost");
      }
      return result;
    },
  };
  const writer = browserHoldWriter(settings, claim);
  const started = take(writer, "first", 1);
  await writing.entered;
  const returned = handback(writer, "first", 1);
  try {
    assert.equal(await text(), JSON.stringify(held("first", claim.epoch)), "the write landed before its reply");
    assert.equal(clears, 0, "handback waits for the put's reply");
  } finally {
    writing.release();
    await Promise.all([started, returned]);
  }
  assert.equal(await text(), undefined, "the attempted bytes still authorize an exact handback");
  assert.equal(clears, 1);
});

test("a refused replacement leaves its predecessor's handback valid", async (t) => {
  const { store, claim, text } = await fixture(t);
  let refuse = false;
  const writer = browserHoldWriter({
    ...store.settings,
    moveBrowserHold: (runId, change) => refuse && change.kind === "publish" ? false : store.settings.moveBrowserHold(runId, change),
  }, claim);
  await take(writer, "first", 1);
  refuse = true;
  await take(writer, "second", 2);
  await handback(writer, "second", 2);
  assert.equal(await text(), JSON.stringify(held("first", claim.epoch)));
  await handback(writer, "first", 1);
  assert.equal(await text(), undefined);
});

test("an expired claim can still clear its own exact take", async (t) => {
  const { store, claim, clock, text } = await fixture(t);
  const writer = browserHoldWriter(store.settings, claim);
  await take(writer, "first", 1);
  clock.now = claim.until + 1;
  await handback(writer, "first", 1);
  assert.equal(await text(), undefined);
});

test("an old take cannot clear a replacement with the same fields and different JSON text", async (t) => {
  const { store, claim, text, db } = await fixture(t);
  const writer = browserHoldWriter(store.settings, claim);
  await take(writer, "first", 1);
  const replacement = `{ "session": "first", "at": "${iso}", "epoch": ${claim.epoch} }`;
  await db.run("UPDATE settings SET value = ? WHERE key = ?", replacement, key);
  await handback(writer, "first", 1);
  assert.equal(await text(), replacement);
});
