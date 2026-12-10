// A computer provider's last start beside its `ready` in Settings → Computers (computers.ts ProviderView.last_start,
// provider-last-start.ts). `ready` says the provider is set up here (its keys saved); a provider whose every start fails
// read "Ready" with nothing beside it. Each create's end is kept in one settings row a provider, and the list shows it:
// when, whether it started, and on a failure serve's sentence for it, never the provider's own words. Only a failure the
// provider answered is kept: a start this server cut or refused itself (a cancel, the run's stop, its cap, its store) is no
// start of the provider's and leaves the row as it was. The claim's writes are checked through the runner
// (runner-computer-capacity.test.mjs, runner-lazy-sandbox.test.mjs, runner-lost-sandbox.test.mjs) and the agent's own
// computer (workspace-agent-computer.test.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createComputerRoutes } from "../dist/computers.js";
import { CapacityRefused } from "../dist/computer-capacity.js";
import { ownWords, providerError } from "../dist/workspace/provider-error-words.js";
import { clearLastStart, KEEP_WAIT_MS, lastStartKey, lastStartsOf, noteStart } from "../dist/workspace/provider-last-start.js";
import { fakeFactories, KINDS, PROVIDERS, tools } from "./fixtures/computer-kinds.mjs";
import { storeOn } from "./store-helpers.mjs";

const AT = Date.parse("2026-12-09T17:07:29.000Z");
const DOWN = "Orgo couldn't be reached. Try again, or pick another place in Settings.";

/** A settings stand-in: its rows, every write in order, and the store's compare-and-set on the JSON text. */
function settingsOf() {
  const rows = new Map();
  const puts = [];
  const same = (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was);
  return {
    rows,
    puts,
    get: async (key) => rows.get(key),
    putIfAbsent: async (key, value) => (rows.has(key) ? rows.get(key) : (puts.push([key, value]), rows.set(key, value), value)),
    replaceIf: async (key, was, value) => same(key, was) && (puts.push([key, value]), rows.set(key, value), true),
    removeIf: async (key, was) => same(key, was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value, updatedAt: 0 })),
  };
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
    assert.deepEqual([...(await lastStartsOf(settings))], [], JSON.stringify(kept));
  }
  assert.deepEqual([...(await lastStartsOf({ all: async () => { throw new Error("the store broke"); } }))], [], "a read that fails shows none");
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
  assert.deepEqual(settings.puts, [["computer.last_start.orgo", { at: AT, ok: false, words: DOWN, class: "down" }]]);
  assert.doesNotMatch(JSON.stringify(settings.puts), /files\/upload|Upload failed/, "nothing of the provider's own words is kept");
  // A refusal for capacity is serve's own words, and the provider's failure all the same.
  await assert.rejects(noteStart(Promise.reject(new CapacityRefused()), note(settings)), CapacityRefused);
  assert.deepEqual(settings.puts.at(-1), ["computer.last_start.orgo", { at: AT, ok: false, words: "Orgo could not start a desktop computer: the computer provider is at capacity; try again shortly or choose another computer.", class: "capacity" }]);
});

test("a start this server cut or refused itself leaves the provider's last start as it was", async () => {
  const settings = settingsOf();
  const cut = new AbortController();
  cut.abort();
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "aborted", message: "the create was cut" })), note(settings, { signal: cut.signal })));
  await assert.rejects(noteStart(Promise.reject(ownWords("the run's computer time is past its cap")), note(settings)));
  // Serve's own failures no word marks (its cap's hold, its store), thrown before or after the provider's calls.
  await assert.rejects(noteStart(Promise.reject(new Error("the run's spend cap could not be read")), note(settings)));
  await assert.rejects(noteStart(Promise.reject(Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })), note(settings)));
  assert.deepEqual(settings.puts, [], "nothing kept");
});

test("serve's words over a provider's failure (a lost image's rebuild that failed) keep the provider's failure as its cause says it", async () => {
  const settings = settingsOf();
  const rebuild = providerError({ code: "denied", message: "Orgo's POST /images answered 401: bad token" });
  const said = Object.assign(ownWords("Orgo no longer has the image img-1 built for this spec, and building it again failed: bad token"), { cause: rebuild });
  await assert.rejects(noteStart(Promise.reject(said), note(settings)), (error) => error === said);
  assert.deepEqual(settings.puts, [["computer.last_start.orgo", { at: AT, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key" }]]);
  // Serve's words over serve's own failure keep nothing.
  await assert.rejects(noteStart(Promise.reject(Object.assign(ownWords("the pin could not be dropped"), { cause: new Error("SQLITE_BUSY") })), note(settings)));
  assert.equal(settings.puts.length, 1);
});

test("a start that ends after a later one did leaves the later one's row: the latest end stays", async () => {
  const settings = settingsOf();
  await noteStart(Promise.resolve("made"), note(settings, { now: () => AT + 5000 }));
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "vendor", message: "answered 503" })), note(settings)));
  assert.deepEqual(settings.rows.get(lastStartKey("orgo")), { at: AT + 5000, ok: true }, "the older failure written last does not replace the newer start");
  // A row another end replaced between the read and the write is read again, and the later of the two kept.
  const racing = settingsOf();
  const get = racing.get;
  let once = true;
  racing.get = async (key) => {
    const read = await get(key);
    if (once) {
      once = false;
      racing.rows.set(key, { at: AT - 1, ok: true });
    }
    return read;
  };
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "vendor", message: "answered 503" })), note(racing)));
  assert.deepEqual(racing.rows.get(lastStartKey("orgo")), { at: AT, ok: false, words: DOWN, class: "down" });
});

test("a write that hangs holds the start's end no longer than KEEP_WAIT_MS, and changes neither its value nor its error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hung = { ...settingsOf(), get: () => new Promise(() => {}) };
  let answered;
  const ending = noteStart(Promise.resolve("made"), note(hung)).then((value) => (answered = value));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, undefined, "the write is waited on");
  t.mock.timers.tick(KEEP_WAIT_MS);
  await ending;
  assert.equal(answered, "made");
});

test("keys saved clear any last start; a passing account test clears a key refused or a provider not reached, never a capacity, quota or newer row", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  for (const [kept, cleared] of [
    [{ at: AT, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key" }, true],
    [{ at: AT, ok: false, words: DOWN, class: "down" }, true],
    [{ at: AT, ok: false, words: "x", class: "capacity" }, false],
    [{ at: AT, ok: false, words: "x", class: "quota" }, false],
    [{ at: AT, ok: false, words: "x" }, false],
    [{ at: AT, ok: true }, false],
  ]) {
    settings.rows.set(key, kept);
    await clearLastStart(settings, "orgo", "test");
    assert.equal(settings.rows.has(key), !cleared, JSON.stringify(kept));
    settings.rows.set(key, kept);
    await clearLastStart(settings, "orgo", "keys");
    assert.equal(settings.rows.has(key), false, `keys saved: ${JSON.stringify(kept)}`);
  }
  await clearLastStart(undefined, "orgo", "keys");
});

test("a last start that can't be kept is said on the log, and changes neither the value nor the error", async () => {
  const logged = [];
  const broken = { get: async () => undefined, putIfAbsent: async () => { throw new Error("the store broke"); }, replaceIf: async () => { throw new Error("the store broke"); } };
  assert.equal(await noteStart(Promise.resolve("made"), note(broken, { log: (line) => logged.push(line) })), "made");
  const failed = providerError({ code: "vendor", message: "Orgo answered 500: x" });
  await assert.rejects(noteStart(Promise.reject(failed), note(broken, { log: (line) => logged.push(line) })), (error) => error === failed);
  assert.equal(logged.length, 2, JSON.stringify(logged));
  assert.match(logged[0], /^Orgo's last start could not be kept for the provider list: the store broke$/);
});

test("through the routes: a saved key clears the provider's last start; a passing account test clears a key refused, a failing one leaves it", async (t) => {
  const { store } = await storeOn(t);
  const routes = createComputerRoutes({ store, sealKey: randomBytes(32), kinds: KINDS, factories: fakeFactories().factories, tools, mode: "local" });
  const key = lastStartKey("e2b");
  const refusedKey = { at: AT, ok: false, words: "E2B refused its key. Check the E2B key in Settings.", class: "key" };
  await store.settings.put(key, refusedKey);
  await routes.saveKeys("e2b", { E2B_API_KEY: "bad-e2b" });
  assert.equal(await store.settings.get(key), undefined, "a key saved clears it");
  await store.settings.put(key, refusedKey);
  assert.equal((await routes.test("e2b")).ok, false);
  assert.deepEqual(await store.settings.get(key), refusedKey, "a test that fails leaves it");
  // The fake's account takes this key; the row is put back after the save, as a start under the new key would.
  await routes.saveKeys("e2b", { E2B_API_KEY: "good-e" });
  await store.settings.put(key, refusedKey);
  assert.deepEqual(await routes.test("e2b"), { ok: true, detail: "e2b: 2 computers" });
  assert.equal(await store.settings.get(key), undefined, "a passing test clears a key refused");
});
