// What a run's model requests learn of the server's own model key (key-refusals.ts): which provider error answers say the
// key was refused or its account is out of credit, the proxy callbacks that tell it (and a request taken after it, and
// one a minute while they keep being taken), what a run's process may tell its runner, the store row's reading, and the
// runner's writer of it: by compare-and-set, each refusal of the key's version its claim read. No network.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heardOf, KEY_REFUSALS_KEY, keyRefusalsOf, keyRefusalsWriter, keyVersion, keyWatchOf, refusalOf, REFUSAL_WORDS_MAX, TAKEN_EVERY_MS } = await import("../dist/key-refusals.js");
const { routeOf, watchedRoute } = await import("../dist/runner/model-route.js");

/** A fake key, made at runtime: distinct per name, and no credential-shaped literal for the source export to flag. */
const fakeKey = (name) => ["not-a-secret", name].join("-");
const CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

test("a provider's error answer says the key was refused (401) or its account is out of credit (Anthropic's 400, OpenAI's insufficient_quota 429, a 402); any other error says nothing of the key", () => {
  assert.equal(refusalOf({ status: 401, words: "invalid x-api-key", type: "authentication_error" }), "refused");
  assert.equal(refusalOf({ status: 400, words: CREDIT, type: "invalid_request_error" }), "no_credit");
  assert.equal(refusalOf({ status: 429, words: "You exceeded your current quota.", type: "insufficient_quota" }), "no_credit");
  assert.equal(refusalOf({ status: 402, words: "Insufficient credits" }), "no_credit");
  // An answer that says no words (an empty body, a page) is read by its status alone.
  assert.equal(refusalOf({ status: 401, words: "" }), "refused");
  assert.equal(refusalOf({ status: 402, words: "" }), "no_credit");
  assert.equal(refusalOf({ status: 429, words: "", type: "insufficient_quota" }), "no_credit");
  assert.equal(refusalOf({ status: 400, words: "" }), undefined);
  for (const other of [
    { status: 400, words: "messages: at least one message is required", type: "invalid_request_error" },
    { status: 429, words: "Number of request tokens has exceeded your per-minute rate limit", type: "rate_limit_error" },
    { status: 529, words: "Overloaded", type: "overloaded_error" },
    { status: 403, words: "Your API key does not have permission to use the specified resource.", type: "permission_error" },
    { status: 500, words: "Internal server error", type: "api_error" },
  ]) assert.equal(refusalOf(other), undefined, JSON.stringify(other));
});

test("a watch tells a refusal each time, and a request taken: the first, the first after a refusal, then one a minute while they keep being taken; a free route's or a failed answer's status tells nothing", () => {
  const told = [];
  let clock = 1_000_000;
  const watch = keyWatchOf((key, heard) => told.push([key, heard]), "anthropic", () => clock);
  watch.onResponse({ free: true, status: 200 });
  watch.onResponse({ free: false, status: 400 });
  assert.deepEqual(told, []);
  watch.onResponse({ free: false, status: 200 });
  clock += TAKEN_EVERY_MS - 1;
  watch.onResponse({ free: false, status: 200 });
  assert.deepEqual(told, [["anthropic", { taken: true }]], "the first request taken, and none again within the minute");
  watch.providerError({ status: 429, words: "rate limited", type: "rate_limit_error" });
  watch.providerError({ status: 400, words: CREDIT, type: "invalid_request_error" });
  watch.providerError({ status: 401, words: `invalid x-api-key ${"w".repeat(400)}` });
  watch.onResponse({ free: false, status: 200 });
  watch.onResponse({ free: false, status: 201 });
  assert.deepEqual(told.slice(1), [
    ["anthropic", { refused: "no_credit", status: 400, words: CREDIT }],
    ["anthropic", { refused: "refused", status: 401, words: `invalid x-api-key ${"w".repeat(400)}`.slice(0, REFUSAL_WORDS_MAX) }],
    ["anthropic", { taken: true }],
  ], "a refusal each time, then the first request taken after it at once");
  // Another run's refusal of the key since is cleared at this run's next request taken a minute on (the writer's).
  clock += TAKEN_EVERY_MS - 1;
  watch.onResponse({ free: false, status: 200 });
  assert.equal(told.length, 4);
  clock += 1;
  watch.onResponse({ free: false, status: 200 });
  assert.deepEqual(told.slice(4), [["anthropic", { taken: true }]], "requests still taken: one again a minute on");
});

test("a run's process may tell its runner a known key's refusal or a request taken, in those fields alone; anything else is refused", () => {
  assert.deepEqual(heardOf("anthropic", { taken: true }), { key: "anthropic", heard: { taken: true } });
  assert.deepEqual(heardOf("openai", { refused: "no_credit", status: 429, words: "quota" }), { key: "openai", heard: { refused: "no_credit", status: 429, words: "quota" } });
  assert.deepEqual(heardOf("anthropic", { refused: "refused", status: 401, words: "" }), { key: "anthropic", heard: { refused: "refused", status: 401, words: "" } }, "a refusal that said no words");
  for (const [key, heard] of [
    ["tool:PARALLEL_API_KEY", { taken: true }],
    ["anthropic", { taken: true, extra: 1 }],
    ["anthropic", { taken: "yes" }],
    ["anthropic", { refused: "forged", status: 401, words: "x" }],
    ["anthropic", { refused: "refused", status: 200, words: "x" }],
    ["anthropic", { refused: "refused", status: 401.5, words: "x" }],
    ["anthropic", { refused: "refused", status: 401, words: 7 }],
    ["anthropic", { refused: "refused", status: 401, words: "x".repeat(REFUSAL_WORDS_MAX + 1) }],
    ["anthropic", { refused: "refused", status: 401, words: "x", run_id: "another-run" }],
    ["anthropic", null],
    [{}, { taken: true }],
  ]) assert.equal(heardOf(key, heard), undefined, JSON.stringify([key, heard]));
});

test("the row reads each known key's refusal and nothing else: an unreadable row, another version, an unknown key or a malformed entry (one with no key version among them) reads as none", () => {
  const entry = { kind: "no_credit", status: 400, words: CREDIT, at: "2026-11-30T20:00:00.000Z", run_id: "run-1", key_version: "saved:100" };
  assert.deepEqual([...keyRefusalsOf({ v: 1, keys: { anthropic: entry } })], [["anthropic", entry]]);
  assert.deepEqual([...keyRefusalsOf({ v: 2, keys: { anthropic: entry } })], []);
  const { key_version: _, ...unversioned } = entry;
  assert.deepEqual([...keyRefusalsOf({ v: 1, keys: { nobody: entry, openai: { ...entry, kind: "maybe" }, openrouter: { ...entry, status: "400" }, particle: unversioned } })], []);
  assert.deepEqual([...keyRefusalsOf(undefined)], []);
  assert.deepEqual([...keyRefusalsOf("garbage")], []);
});

test("a key's version is the environment's key, or a saved key by when it was saved; never the key", () => {
  assert.equal(keyVersion(true, 100), "env", "the environment the claim reads first wins");
  assert.equal(keyVersion(false, 1764534000000), "saved:1764534000000");
  assert.equal(keyVersion(false, undefined), undefined);
});

/** A store stand-in that steps reads and writes in waves, so both writers can read before either writes. */
function fakeStore(saved = { ANTHROPIC_API_KEY: 100, OPENAI_API_KEY: 200 }) {
  const rows = new Map();
  const puts = [];
  const reads = { sealed: 0 };
  const misses = [];
  const pending = [];
  const turn = (kind) => new Promise((release) => pending.push({ kind, release }));
  async function settle({ bothRead = false } = {}) {
    const maxOperations = 64;
    let operations = 0;
    for (;;) {
      // Promise jobs enqueue the next store operations before the next check phase.
      await new Promise((resolve) => setImmediate(resolve));
      if (bothRead) {
        assert.deepEqual(pending.map(({ kind }) => kind), ["get", "get"], "both writers read before either can write");
        bothRead = false;
      }
      const wave = pending.splice(0);
      if (wave.length === 0) return;
      assert.ok(operations + wave.length <= maxOperations,
        `Key refusal fixture drain exceeded its operation budget after ${operations} operations (${wave.length} pending, limit ${maxOperations})`);
      operations += wave.length;
      for (const { release } of wave) release();
    }
  }
  const failing = () => { if (!settings.fail) return; settings.fail = false; throw new Error("the disk is full"); };
  const settings = {
    fail: false,
    async get(key) { await turn("get"); return structuredClone(rows.get(key)); },
    async putIfAbsent(key, value) {
      await turn("insert");
      failing();
      if (rows.has(key)) misses.push("insert");
      else {
        rows.set(key, structuredClone(value));
        puts.push(key);
      }
      return structuredClone(rows.get(key));
    },
    async replaceIf(key, was, value) {
      await turn("replace");
      failing();
      if (JSON.stringify(rows.get(key)) !== JSON.stringify(was)) {
        misses.push("replace");
        return false;
      }
      rows.set(key, structuredClone(value));
      puts.push(key);
      return true;
    },
  };
  const sealedKeys = { async all() { reads.sealed++; return Object.entries(saved).map(([name, updatedAt]) => ({ name, sealed: new Uint8Array(1), updatedAt })); } };
  return { store: { settings, sealedKeys }, rows, puts, saved, reads, misses, settle };
}

/** Notifications in these sequential tests get distinct times without sleeping between them. */
function clockedWriter(t) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T00:00:00.000Z") });
  return (...args) => {
    const tell = keyRefusalsWriter(...args);
    return (key, heard) => {
      t.mock.timers.tick(1);
      tell(key, heard);
    };
  };
}
const refusalIn = (rows, key) => keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).get(key);

test("the runner's writer keeps each key's latest refusal with its run, time and key version, clears it on a later request taken on that version, keeps a later one another run told, and drops a write that fails, saying so", async (t) => {
  const { store, rows, puts, settle } = fakeStore();
  const lines = [];
  const one = clockedWriter(t)(store, {}, "run-1", (line) => lines.push(line));
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual(puts, [], "a request taken with nothing kept writes nothing");
  one("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  await settle();
  const kept = refusalIn(rows, "anthropic");
  assert.deepEqual({ ...kept, at: typeof kept.at }, { kind: "no_credit", status: 400, words: CREDIT, at: "string", run_id: "run-1", key_version: "saved:100" });
  // Another run's later refusal stays when this run's request, taken before it, clears.
  const later = { kind: "refused", status: 401, words: "invalid x-api-key", at: new Date(Date.now() + 60_000).toISOString(), run_id: "run-2", key_version: "saved:100" };
  rows.set(KEY_REFUSALS_KEY, { v: 1, keys: { anthropic: later } });
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual(refusalIn(rows, "anthropic"), later);
  // An older one goes, another run's too: the key's account was topped up since.
  rows.set(KEY_REFUSALS_KEY, { v: 1, keys: { anthropic: { ...later, at: "2026-01-01T00:00:00.000Z" }, openai: { ...later, run_id: "run-3", key_version: "saved:200" } } });
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual([...keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).keys()], ["openai"], "the anthropic key's refusal cleared, the openai key's kept");
  store.settings.fail = true;
  one("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^run run-1: what its provider said of the anthropic key was not kept: the disk is full$/);
  one("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  assert.equal(refusalIn(rows, "anthropic")?.kind, "refused", "a later write after one that failed is kept");
});

test("two runs' writers at once never lose each other's write: each is a compare-and-set of the row, read again when the other wrote first", async (t) => {
  const { store, rows, misses, settle } = fakeStore();
  const never = (line) => assert.fail(line);
  const writer = clockedWriter(t);
  const one = writer(store, {}, "run-1", never);
  const two = writer(store, {}, "run-2", never);
  // Both read the row before either writes it: no row yet.
  one("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  two("openai", { refused: "no_credit", status: 429, words: "You exceeded your current quota." });
  await settle({ bothRead: true });
  assert.deepEqual(misses, ["insert"], "one insert loses and reads the new row");
  assert.deepEqual([refusalIn(rows, "anthropic")?.run_id, refusalIn(rows, "openai")?.run_id], ["run-1", "run-2"]);
  // And a row there: one clears the openai key's refusal (its request taken) while the other keeps the anthropic key's.
  rows.set(KEY_REFUSALS_KEY, { v: 1, keys: { openai: { kind: "no_credit", status: 429, words: "quota", at: "2026-01-01T00:00:00.000Z", run_id: "run-0", key_version: "saved:200" } } });
  one("openai", { taken: true });
  two("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle({ bothRead: true });
  assert.deepEqual(misses, ["insert", "replace"], "one replace loses and reads the changed row");
  assert.deepEqual([...keyRefusalsOf(rows.get(KEY_REFUSALS_KEY))].map(([key, refusal]) => [key, refusal.run_id]), [["anthropic", "run-2"]]);
});

test("a writer names each refusal by the version of the key its claim read as it began: a run on a key since replaced neither marks the new key nor clears its refusal, and a run on the same key clears another run's", async (t) => {
  const { store, rows, saved, reads, settle } = fakeStore();
  const never = (line) => assert.fail(line);
  const writer = clockedWriter(t);
  const before = writer(store, {}, "run-old", never);
  await settle();
  saved.ANTHROPIC_API_KEY = 500; // the key saved again while run-old runs on the one it replaced
  const after = writer(store, {}, "run-new", never);
  const also = writer(store, {}, "run-also", never);
  await settle();
  assert.equal(reads.sealed, 3, "each claim's writer reads the saved keys once, as it begins");
  before("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  await settle();
  assert.equal(refusalIn(rows, "anthropic").key_version, "saved:100", "of the key run-old sends, which Settings no longer shows");
  after("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  before("anthropic", { taken: true });
  await settle();
  assert.deepEqual([refusalIn(rows, "anthropic").run_id, refusalIn(rows, "anthropic").key_version], ["run-new", "saved:500"], "a request taken on the replaced key clears nothing of the new one");
  also("anthropic", { taken: true });
  await settle();
  assert.equal(refusalIn(rows, "anthropic"), undefined, "another run on the same key clears it");
  // A key the claim's environment holds is the environment's: no saved key's read is needed when it holds every one.
  const envKeys = { ANTHROPIC_API_KEY: fakeKey("env-a"), OPENAI_API_KEY: fakeKey("env-o"), PARTICLE_API_KEY: fakeKey("env-p"), GEMINI_API_KEY: fakeKey("env-g"), XAI_API_KEY: fakeKey("env-x"), DEEPSEEK_API_KEY: fakeKey("env-d"), OPENROUTER_API_KEY: fakeKey("env-r") };
  const readBefore = reads.sealed;
  const onEnv = writer(store, envKeys, "run-env", never);
  onEnv("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  await settle();
  assert.equal(refusalIn(rows, "anthropic").key_version, "env");
  assert.equal(reads.sealed, readBefore);
  // A key with neither (removed since): what its run hears is not kept.
  delete saved.OPENAI_API_KEY;
  const none = writer(store, {}, "run-none", never);
  none("openai", { refused: "no_credit", status: 429, words: "quota" });
  await settle();
  assert.equal(refusalIn(rows, "openai"), undefined);
});

test("a refusal of a key saved again since never replaces the one kept of the key in use: a run still on the old key leaves the new key's refusal for Settings, whichever was told first and whatever the saves' stamps", async (t) => {
  const never = (line) => assert.fail(line);
  const writer = clockedWriter(t);
  const shown = (rows) => [refusalIn(rows, "anthropic")?.run_id, refusalIn(rows, "anthropic")?.key_version];
  for (const order of ["new first", "old first"]) {
    const { store, rows, saved, settle } = fakeStore();
    const old = writer(store, {}, "run-old", never);
    await settle();
    saved.ANTHROPIC_API_KEY = 500; // the key saved again while run-old runs on the one it replaced
    const fresh = writer(store, {}, "run-new", never);
    await settle();
    const tell = { old: () => old("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" }), fresh: () => fresh("anthropic", { refused: "no_credit", status: 400, words: CREDIT }) };
    for (const who of order === "new first" ? ["fresh", "old"] : ["old", "fresh"]) {
      tell[who]();
      await settle();
    }
    assert.deepEqual(shown(rows), ["run-new", "saved:500"], `${order}: the row keeps the refusal of the key in use`);
    // Told again by the run on the old key, any number of times: still the new key's.
    tell.old();
    await settle();
    assert.deepEqual(shown(rows), ["run-new", "saved:500"], order);
  }
  // Which key is in use is read from the saved keys as they are now, never from the order of their stamps: a key saved
  // with a stamp before the one it replaced (a clock set back between the saves) is the key in use all the same.
  {
    const { store, rows, saved, settle } = fakeStore();
    const old = writer(store, {}, "run-old", never);
    await settle();
    old("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
    await settle();
    saved.ANTHROPIC_API_KEY = 50;
    const fresh = writer(store, {}, "run-new", never);
    await settle();
    fresh("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
    await settle();
    assert.deepEqual(shown(rows), ["run-new", "saved:50"], "the key in use's refusal is kept, whatever its stamp");
    old("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
    await settle();
    assert.deepEqual(shown(rows), ["run-new", "saved:50"]);
  }
  // Between a key the runner's environment holds and a saved one, each is the key in use to its own runner: the latest is kept.
  const { store, rows, settle } = fakeStore();
  const onSaved = writer(store, {}, "run-saved", never);
  const onEnv = writer(store, { ANTHROPIC_API_KEY: fakeKey("env-a") }, "run-env", never);
  await settle();
  onSaved("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  onEnv("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  await settle();
  assert.deepEqual(shown(rows), ["run-env", "env"]);
  onSaved("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  assert.deepEqual(shown(rows), ["run-saved", "saved:100"]);
});

test("an Anthropic model's route marks the server's own key it sends, and a watched route's proxy callbacks tell what its provider says of it; never where the model gateway fills ANTHROPIC_API_KEY", async () => {
  const own = await routeOf("anthropic/claude-sonnet-5-5", { ANTHROPIC_API_KEY: fakeKey("own") }, "default");
  assert.equal(own.provider.key, "anthropic");
  const told = [];
  const watched = watchedRoute(own, (key, heard) => told.push([key, heard]));
  watched.provider.watch.providerError({ status: 400, words: CREDIT, type: "invalid_request_error" });
  assert.deepEqual(told, [["anthropic", { refused: "no_credit", status: 400, words: CREDIT }]]);
  assert.equal(watchedRoute(own, undefined), own, "no runner to tell: the route as it is");
  const gateway = "http://127.0.0.1:4000";
  const onGateway = await routeOf("anthropic/claude-sonnet-5-5", { ANTHROPIC_API_KEY: fakeKey("run"), AGENT_MODEL_BASE_URL: gateway, AGENT_MODEL_API_KEY: fakeKey("gw"), ANTHROPIC_BASE_URL: gateway }, "default");
  assert.equal(onGateway.provider.key, undefined, "ANTHROPIC_API_KEY on the gateway is never the server's Anthropic key");
  assert.equal(watchedRoute(onGateway, () => assert.fail("never told")).provider.watch, undefined);
});
