// A computer provider's last start beside its `ready` in Settings → Computers (computers.ts ProviderView.last_start,
// provider-last-start.ts). `ready` says the provider is set up here (its keys saved); a provider whose every start fails
// read "Ready" with nothing beside it. Each create's end is kept in one settings row a provider, and the list shows it:
// when, whether it started, and on a failure serve's sentence for it, never the provider's own words. A start this server
// cut or refused itself (a cancel, the run's stop, a tripwire) is no start of the provider's and leaves the row as it was.
// The claim's writes are checked through the runner (runner-computer-capacity.test.mjs, runner-lazy-sandbox.test.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createComputerRoutes } from "../dist/computers.js";
import { CapacityRefused } from "../dist/computer-capacity.js";
import { ownWords, providerError } from "../dist/workspace/provider-error-words.js";
import { lastStartKey, lastStartOf, noteStart } from "../dist/workspace/provider-last-start.js";
import { fakeFactories, KINDS, PROVIDERS, tools } from "./fixtures/computer-kinds.mjs";
import { storeOn } from "./store-helpers.mjs";

const AT = Date.parse("2026-12-09T17:07:29.000Z");
const DOWN = "Orgo couldn't be reached. Try again, or pick another place in Settings.";

/** A settings stand-in: its rows, and every put in order. */
function settingsOf() {
  const rows = new Map();
  const puts = [];
  return { rows, puts, get: async (key) => rows.get(key), put: async (key, value) => { puts.push([key, value]); rows.set(key, value); } };
}

const note = (settings, extra = {}) => ({ settings, provider: "orgo", label: "Orgo", kind: "desktop", now: () => AT, log: () => {}, ...extra });

test("the provider list shows each provider's last start beside ready: a failure in serve's words, a start, and null where none is kept", async (t) => {
  const { store } = await storeOn(t);
  const [failing, started] = PROVIDERS.filter((provider) => provider.kinds.length > 0).map((provider) => provider.id);
  await store.settings.put(lastStartKey(failing), { at: AT, ok: false, words: DOWN });
  await store.settings.put(lastStartKey(started), { at: AT + 1000, ok: true });
  const view = await createComputerRoutes({ store, sealKey: randomBytes(32), kinds: KINDS, factories: fakeFactories().factories, tools, mode: "local" }).view();
  const rows = view.kinds.flatMap((kind) => kind.providers);
  for (const row of rows.filter((one) => one.id === failing)) assert.deepEqual(row.last_start, { at: "2026-12-09T17:07:29.000Z", ok: false, words: DOWN }, JSON.stringify(row));
  for (const row of rows.filter((one) => one.id === started)) assert.deepEqual(row.last_start, { at: "2026-12-09T17:07:30.000Z", ok: true, words: null }, JSON.stringify(row));
  const others = rows.filter((one) => one.id !== failing && one.id !== started);
  assert.ok(others.length > 0, "a provider with no start kept");
  for (const row of others) assert.equal(row.last_start, null, JSON.stringify(row));
  // `ready` is the setup's, whatever the last start: the same for a provider with a failed start as with none.
  const readyOf = (id) => rows.find((one) => one.id === id)?.ready;
  const fresh = await createComputerRoutes({ store: { sealedKeys: store.sealedKeys }, sealKey: randomBytes(32), kinds: KINDS, factories: fakeFactories().factories, tools, mode: "local" }).view();
  const freshRows = fresh.kinds.flatMap((kind) => kind.providers);
  assert.equal(readyOf(failing), freshRows.find((one) => one.id === failing)?.ready, "ready is not moved by a failed start");
  assert.ok(freshRows.every((one) => one.last_start === null), "a store with no settings shows none");
});

test("a kept row of another shape is no last start", async () => {
  const settings = settingsOf();
  for (const kept of [null, "failed", { at: "today", ok: false, words: DOWN }, { at: AT, ok: false }, { at: AT, ok: "yes" }, { at: Number.NaN, ok: true }]) {
    settings.rows.set(lastStartKey("orgo"), kept);
    assert.equal(await lastStartOf(settings, "orgo"), null, JSON.stringify(kept));
  }
  assert.equal(await lastStartOf({ get: async () => { throw new Error("the store broke"); } }, "orgo"), null, "a read that fails shows none");
});

test("a create that started is kept as started, and answers what it made", async () => {
  const settings = settingsOf();
  const made = { ref: { id: "c1" } };
  assert.equal(await noteStart(Promise.resolve(made), note(settings)), made);
  assert.deepEqual(settings.puts, [["computer.last_start.orgo", { at: AT, ok: true }]]);
});

test("a create its provider failed is kept failed in serve's sentence for its class, never the provider's words, and throws what it threw", async () => {
  const settings = settingsOf();
  const failed = providerError({ code: "vendor", message: "Orgo's POST /files/upload answered 503: Upload failed" });
  await assert.rejects(noteStart(Promise.reject(failed), note(settings)), (error) => error === failed);
  assert.deepEqual(settings.puts, [["computer.last_start.orgo", { at: AT, ok: false, words: DOWN }]]);
  assert.doesNotMatch(JSON.stringify(settings.puts), /files\/upload|Upload failed/, "nothing of the provider's own words is kept");
  // A refusal for capacity is serve's own words, and the provider's failure all the same.
  await assert.rejects(noteStart(Promise.reject(new CapacityRefused()), note(settings)), CapacityRefused);
  assert.deepEqual(settings.puts.at(-1), ["computer.last_start.orgo", { at: AT, ok: false, words: "Orgo could not start a desktop computer: the computer provider is at capacity; try again shortly or choose another computer." }]);
});

test("a start this server cut or refused itself leaves the provider's last start as it was", async () => {
  const settings = settingsOf();
  const cut = new AbortController();
  cut.abort();
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "aborted", message: "the create was cut" })), note(settings, { signal: cut.signal })));
  await assert.rejects(noteStart(Promise.reject(ownWords("the run's computer time is past its cap")), note(settings)));
  assert.deepEqual(settings.puts, [], "nothing kept");
});

test("a last start that can't be kept is said on the log, and changes neither the value nor the error", async () => {
  const logged = [];
  const broken = { put: async () => { throw new Error("the store broke"); } };
  assert.equal(await noteStart(Promise.resolve("made"), note(broken, { log: (line) => logged.push(line) })), "made");
  const failed = providerError({ code: "vendor", message: "Orgo answered 500: x" });
  await assert.rejects(noteStart(Promise.reject(failed), note(broken, { log: (line) => logged.push(line) })), (error) => error === failed);
  assert.equal(logged.length, 2, JSON.stringify(logged));
  assert.match(logged[0], /^Orgo's last start could not be kept for the provider list: the store broke$/);
});
