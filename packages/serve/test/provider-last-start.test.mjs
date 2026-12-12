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
import { CapacityRefused, capacityEnd, capacityEndMessage, createRefusal } from "../dist/computer-capacity.js";
import { ownWords, providerError } from "../dist/workspace/provider-error-words.js";
import { byProvider, clearLastStart, KEEP_WAIT_MS, lastStartKey, lastStartsOf, noteStart, readLastStart } from "../dist/workspace/provider-last-start.js";
import { fakeFactories, KINDS, PROVIDERS, tools } from "./fixtures/computer-kinds.mjs";
import { storeOn } from "./store-helpers.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBackOf } from "@parcha/agentrun-computer";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS as CLAIM_KINDS } from "./workspace-kinds-fixture.mjs";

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
    put: async (key, value) => void (puts.push([key, value]), rows.set(key, value)),
    putIfAbsent: async (key, value) => (rows.has(key) ? rows.get(key) : (puts.push([key, value]), rows.set(key, value), value)),
    replaceIf: async (key, was, value) => same(key, was) && (puts.push([key, value]), rows.set(key, value), true),
    removeIf: async (key, was) => same(key, was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value, updatedAt: 0 })),
  };
}

const note = (settings, extra = {}) => ({ settings, provider: "orgo", label: "Orgo", kind: "desktop", now: () => AT, log: () => {}, ...extra });

test("an account's single phone is distinguished from a busy service without echoing either vendor reply", async () => {
  for (const sessionLimit of [1, 2, undefined]) {
    const settings = settingsOf();
    const refusal = createRefusal({ code: "limit", sessionLimit, message: "private reply" }, "r", "phone-harness", () => {});
    await assert.rejects(noteStart(Promise.reject(refusal), note(settings, { label: "Phone harness", kind: "phone", provider: "phone-harness" })), CapacityRefused);
    const words = settings.puts.at(-1)[1].words;
    assert.doesNotMatch(words, /private reply/);
    assert.equal(/one phone.*in use/i.test(words), sessionLimit === 1);
    assert.equal(capacityEndMessage(capacityEnd("Phone harness", "phone", refusal)), words);
  }
});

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
  for (const kept of [null, "failed", { at: "today", ok: false, words: DOWN }, { at: AT, ok: false }, { at: AT, ok: "yes" }, { at: Number.NaN, ok: true }, { at: 1e20, ok: true }, { at: -1e20, ok: false, words: DOWN }]) {
    settings.rows.set(lastStartKey("orgo"), kept);
    assert.deepEqual([...(await lastStartsOf(settings))], [], JSON.stringify(kept));
  }
  // A row whose time no Date holds is skipped alone: the other providers' rows still show.
  settings.rows.set(lastStartKey("orgo"), { at: 1e20, ok: true });
  settings.rows.set(lastStartKey("e2b"), { at: AT, ok: true });
  assert.deepEqual([...(await lastStartsOf(settings))], [["e2b", { at: "2026-12-09T17:07:29.000Z", ok: true, words: null }]]);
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

test("keys saved clear any last start; a passing account test clears a key refused alone (a provider not reached may be its machine's connect)", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  const now = () => AT + 1;
  for (const [kept, cleared] of [
    [{ at: AT, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key" }, true],
    [{ at: AT, ok: false, words: DOWN, class: "down" }, false],
    [{ at: AT, ok: false, words: "x", class: "capacity" }, false],
    [{ at: AT, ok: false, words: "x", class: "quota" }, false],
    [{ at: AT, ok: false, words: "x" }, false],
    [{ at: AT, ok: true }, false],
  ]) {
    settings.rows.set(key, kept);
    await clearLastStart(settings, "orgo", "test", { now, was: await readLastStart(settings, "orgo") });
    assert.deepEqual(settings.rows.get(key), cleared ? { at: AT + 1, cleared: true } : kept, JSON.stringify(kept));
    settings.rows.set(key, kept);
    await clearLastStart(settings, "orgo", "keys", { now });
    assert.deepEqual(settings.rows.get(key), { at: AT + 1, cleared: true }, `keys saved: ${JSON.stringify(kept)}`);
    assert.deepEqual([...(await lastStartsOf(settings))], [], "a cleared row is no last start");
  }
  await clearLastStart(undefined, "orgo", "keys");
});

test("a passing account test clears only the key refused it read before its keys: one kept while it ran stays", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  const before = { at: AT, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key" };
  settings.rows.set(key, before);
  const was = await readLastStart(settings, "orgo");
  // While the test runs, the key is replaced and a start under the new key is refused: its failure replaces the row.
  const after = { ...before, at: AT + 50 };
  settings.rows.set(key, after);
  await clearLastStart(settings, "orgo", "test", { now: () => AT + 60, was });
  assert.deepEqual(settings.rows.get(key), after, "the new key's refusal, which this test never tried, stays");
  // Nothing read (no row, or a read that failed): nothing cleared.
  await clearLastStart(settings, "orgo", "test", { now: () => AT + 60 });
  assert.deepEqual(settings.rows.get(key), after);
  assert.equal(await readLastStart({ get: async () => { throw new Error("SQLITE_BUSY: database is locked"); } }, "orgo"), undefined, "a read that fails reads none");
});

test("a clear that fails is said on the log and throws nothing", async () => {
  const logged = [];
  const broken = { get: async () => ({ at: AT, ok: false, words: "x", class: "key" }), put: async () => { throw new Error("SQLITE_BUSY: database is locked"); }, replaceIf: async () => { throw new Error("SQLITE_BUSY: database is locked"); } };
  await clearLastStart(broken, "orgo", "keys", { log: (line) => logged.push(line) });
  await clearLastStart(broken, "orgo", "test", { log: (line) => logged.push(line), was: await readLastStart(broken, "orgo") });
  assert.deepEqual(logged, ["orgo's last start could not be cleared for the provider list: SQLITE_BUSY: database is locked", "orgo's last start could not be cleared for the provider list: SQLITE_BUSY: database is locked"]);
});

test("a start that began before its keys were saved is not kept after: one that began after is", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  let clock = AT;
  const now = () => clock;
  // The start begins under the old keys; the keys are saved while it runs; its failure ends after.
  let fail;
  const ending = noteStart(new Promise((_, reject) => (fail = reject)), note(settings, { now }));
  clock = AT + 10;
  await clearLastStart(settings, "orgo", "keys", { now });
  clock = AT + 20;
  fail(providerError({ code: "denied", message: "Orgo answered 401" }));
  await assert.rejects(ending);
  assert.deepEqual(settings.rows.get(key), { at: AT + 10, cleared: true }, "the old keys' refusal does not come back");
  // A start that began after the save is kept.
  clock = AT + 30;
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "denied", message: "Orgo answered 401" })), note(settings, { now })));
  assert.deepEqual(settings.rows.get(key), { at: AT + 30, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key", clearedAt: AT + 10 }, "kept, with the clear's time");
});

test("a start under the old keys is not kept after a start under the new keys has replaced the clear", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  settings.rows.set(key, { at: AT + 10, cleared: true });
  // Under the new keys (read at +15) a start works and ends at +20: it replaces the clear, and keeps the clear's time.
  await noteStart(Promise.resolve("made"), note(settings, { now: () => AT + 20, keysAt: AT + 15 }));
  assert.deepEqual(settings.rows.get(key), { at: AT + 20, ok: true, clearedAt: AT + 10 });
  // An older claim under the old keys (read at +5) fails later, at +30: a later end, but under keys saved over since.
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "denied", message: "Orgo answered 401" })), note(settings, { now: () => AT + 30, keysAt: AT + 5 })));
  assert.deepEqual(settings.rows.get(key), { at: AT + 20, ok: true, clearedAt: AT + 10 }, "the old keys' refusal does not come back");
  // A later start under the new keys still replaces it, the clear's time carried on.
  await assert.rejects(noteStart(Promise.reject(providerError({ code: "denied", message: "Orgo answered 401" })), note(settings, { now: () => AT + 40, keysAt: AT + 15 })));
  assert.deepEqual(settings.rows.get(key), { at: AT + 40, ok: false, words: "Orgo refused its key. Check the Orgo key in Settings.", class: "key", clearedAt: AT + 10 });
});

test("a start under keys read before a clear is not kept, though it began after the clear", async () => {
  const settings = settingsOf();
  const key = lastStartKey("orgo");
  settings.rows.set(key, { at: AT + 10, cleared: true });
  const refused = () => Promise.reject(providerError({ code: "denied", message: "Orgo answered 401" }));
  await assert.rejects(noteStart(refused(), note(settings, { now: () => AT + 20, keysAt: AT + 5 })));
  assert.deepEqual(settings.rows.get(key), { at: AT + 10, cleared: true }, "keys read at +5, cleared at +10: not kept");
  await assert.rejects(noteStart(refused(), note(settings, { now: () => AT + 20, keysAt: AT + 15 })));
  assert.equal(settings.rows.get(key).ok, false, "keys read after the clear: kept");
});

test("what a provider's call threw as it is (an SDK's raw throw), marked by byProvider, is kept as the provider's failure, unchanged otherwise", async () => {
  const settings = settingsOf();
  const raw = new TypeError("fetch failed");
  const thrown = await byProvider(async () => { throw raw; }).catch((error) => error);
  assert.equal(thrown, raw, "the same error, passed on");
  assert.equal(Object.keys(thrown).length, 0, "nothing enumerable added");
  await assert.rejects(noteStart(Promise.reject(thrown), note(settings)), (error) => error === raw);
  assert.equal(settings.puts.length, 1, JSON.stringify(settings.puts));
  assert.deepEqual({ ...settings.puts[0][1], words: typeof settings.puts[0][1].words }, { at: AT, ok: false, words: "string", class: settings.puts[0][1].class });
  // A sync throw is the provider's too; serve's words over it, two causes deep, keep it.
  const sync = await byProvider(() => { throw new Error("socket hang up"); }).catch((error) => error);
  await assert.rejects(noteStart(Promise.reject(new Error("the start failed", { cause: new Error("its create failed", { cause: sync }) })), note(settings)));
  assert.equal(settings.puts.length, 2);
  // The same raw throw from no provider's call (serve's own) keeps nothing.
  await assert.rejects(noteStart(Promise.reject(new TypeError("fetch failed")), note(settings)));
  assert.equal(settings.puts.length, 2);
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
  assert.equal((await store.settings.get(key))?.cleared, true, "a key saved clears it");
  assert.equal((await routes.view()).kinds.flatMap((kind) => kind.providers).find((one) => one.id === "e2b").last_start, null);
  await store.settings.put(key, refusedKey);
  assert.equal((await routes.test("e2b")).ok, false);
  assert.deepEqual(await store.settings.get(key), refusedKey, "a test that fails leaves it");
  // The fake's account takes this key; the row is put back after the save, as a start under the new key would.
  await routes.saveKeys("e2b", { E2B_API_KEY: "good-e" });
  await store.settings.put(key, refusedKey);
  assert.deepEqual(await routes.test("e2b"), { ok: true, detail: "e2b: 2 computers" });
  assert.equal((await store.settings.get(key))?.cleared, true, "a passing test clears a key refused");
  // A provider not reached is left: it may be its machine's connect, which the account read does not reach.
  const down = { at: AT, ok: false, words: "E2B couldn't be reached. Try again, or pick another place in Settings.", class: "down" };
  await store.settings.put(key, down);
  assert.equal((await routes.test("e2b")).ok, true);
  assert.deepEqual(await store.settings.get(key), down);
  // A save that changes no key a run reads leaves it: nothing given, or a key the environment's value wins over.
  await routes.saveKeys("e2b", {});
  assert.deepEqual(await store.settings.get(key), down);
  const overridden = createComputerRoutes({ store, sealKey: randomBytes(32), kinds: KINDS, factories: fakeFactories().factories, tools, mode: "local", env: { E2B_API_KEY: "fake-test-key" } });
  await overridden.saveKeys("e2b", { E2B_API_KEY: "saved" });
  assert.deepEqual(await store.settings.get(key), down);
});

test("through the routes: a refused key kept while a passing account test runs is not cleared by it", async (t) => {
  const { store } = await storeOn(t);
  const { factories } = fakeFactories();
  let during;
  const e2b = factories.e2b;
  // E2B's account read, with what happens on the server while it is out (`during`) run before it answers.
  factories.e2b = (options) => {
    const made = e2b(options);
    return { testConnection: async (...args) => (await during?.(), made.testConnection(...args)) };
  };
  const routes = createComputerRoutes({ store, sealKey: randomBytes(32), kinds: KINDS, factories, tools, mode: "local" });
  const key = lastStartKey("e2b");
  await routes.saveKeys("e2b", { E2B_API_KEY: "good-e" });
  const before = { at: AT, ok: false, words: "E2B refused its key. Check the E2B key in Settings.", class: "key" };
  const meanwhile = { ...before, at: AT + 50 };
  await store.settings.put(key, before);
  // The key is replaced while the test runs, and a start under the replacement is refused.
  during = async () => store.settings.put(key, meanwhile);
  assert.deepEqual(await routes.test("e2b"), { ok: true, detail: "e2b: 2 computers" });
  assert.deepEqual(await store.settings.get(key), meanwhile, "the replacement's refusal stays");
  // With nothing kept meanwhile, the refusal the test read is cleared.
  during = undefined;
  assert.equal((await routes.test("e2b")).ok, true);
  assert.equal((await store.settings.get(key))?.cleared, true);
});

test("through the routes: a clear the store refuses leaves the save and the test answered, said on the log", async (t) => {
  const { store } = await storeOn(t);
  const routes = createComputerRoutes({ store, sealKey: randomBytes(32), kinds: KINDS, factories: fakeFactories().factories, tools, mode: "local" });
  await store.settings.put(lastStartKey("e2b"), { at: AT, ok: false, words: "x", class: "key" });
  t.mock.method(store.settings, "put", async () => { throw new Error("SQLITE_BUSY: database is locked"); });
  t.mock.method(store.settings, "replaceIf", async () => { throw new Error("SQLITE_BUSY: database is locked"); });
  const warned = t.mock.method(console, "warn", () => {});
  assert.equal((await routes.saveKeys("e2b", { E2B_API_KEY: "good-e" })).id, "e2b", "the save answers");
  assert.deepEqual(await routes.test("e2b"), { ok: true, detail: "e2b: 2 computers" }, "the test answers");
  assert.equal(warned.mock.calls.filter((call) => /last start could not be cleared/.test(call.arguments[0])).length, 2);
});

test("a run's browser: each session its claim opens is a start of the provider's, kept; one whose open was cut is not", async (t) => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-last-start-browser-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = settingsOf();
  const key = lastStartKey("local-chrome");
  // A browser provider whose creates answer in turn: refused, then made.
  const answers = [{ ok: false, error: { code: "denied", message: "POST /sessions: 401 {\"error\":\"bad key\"}" } }, { ok: true, value: { id: "chrome-1", name: "chrome-1" } }];
  let hold;
  const provider = {
    id: "local-chrome",
    version: "0",
    capabilities: () => ({ lifetime: "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"] }),
    check: () => [],
    list: async () => ({ ok: true, value: [] }),
    create: async () => (await hold, answers.shift() ?? { ok: true, value: { id: "chrome-2", name: "chrome-2" } }),
    release: async () => ({ ok: true, value: undefined }),
  };
  const store = { settings, agents: { revision: async () => undefined }, sealedKeys: { get: async () => undefined, put: async () => {}, remove: async () => {}, all: async () => [] }, computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} } };
  const claim = await computerForClaim(
    { runId: "run-1", epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "browser", provider: "local-chrome" } },
    store,
    { mode: 1, kinds: CLAIM_KINDS, sealKey: Buffer.alloc(32, 7), providers: { "local-chrome": () => provider }, spec: () => ({ image: "browser", lifetimeMs: 600_000, network: "open" }), workspace: localWorkspace(root), check: { readBackOf, epoch: 1 } },
  );
  t.after(() => claim.release());
  assert.equal(settings.rows.get(key), undefined, "no session opened yet: nothing kept");
  await assert.rejects(claim.computer.browser.open("ar-run-1-1", 600));
  const refused = settings.rows.get(key);
  assert.equal(refused?.ok, false, JSON.stringify(refused));
  assert.equal(refused.class, "key");
  assert.doesNotMatch(refused.words, /POST|bad key/, "serve's words, never the provider's");
  assert.equal(await claim.computer.browser.open("ar-run-1-1", 600), "chrome-1");
  assert.equal(settings.rows.get(key)?.ok, true, "a session made replaces it");
  // An open the tool cut: its create is no start of the provider's, whatever it answers.
  let let_go;
  hold = new Promise((resolve) => (let_go = resolve));
  answers.unshift({ ok: false, error: { code: "denied", message: "POST /sessions: 401" } });
  const cut = new AbortController();
  const opening = claim.computer.browser.open("ar-run-1-2", 600, undefined, cut.signal);
  cut.abort();
  let_go();
  await assert.rejects(opening);
  assert.equal(settings.rows.get(key)?.ok, true, "the cut open left the row as it was");
});

