// What a run's model requests learn of the server's own model key (key-refusals.ts): which provider error answers say the
// key was refused or its account is out of credit, the proxy callbacks that tell it once (and a request taken after it),
// what a run's process may tell its runner, the store row's reading, and the runner's writer of it. No network.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heardOf, KEY_REFUSALS_KEY, keyRefusalsOf, keyRefusalsWriter, keyWatchOf, refusalOf, REFUSAL_WORDS_MAX } = await import("../dist/key-refusals.js");
const { routeOf, watchedRoute } = await import("../dist/runner/model-route.js");

/** A fake key, made at runtime: distinct per name, and no credential-shaped literal for the source export to flag. */
const fakeKey = (name) => ["not-a-secret", name].join("-");
const CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

test("a provider's error answer says the key was refused (401) or its account is out of credit (Anthropic's 400, OpenAI's insufficient_quota 429, a 402); any other error says nothing of the key", () => {
  assert.equal(refusalOf({ status: 401, words: "invalid x-api-key", type: "authentication_error" }), "refused");
  assert.equal(refusalOf({ status: 400, words: CREDIT, type: "invalid_request_error" }), "no_credit");
  assert.equal(refusalOf({ status: 429, words: "You exceeded your current quota.", type: "insufficient_quota" }), "no_credit");
  assert.equal(refusalOf({ status: 402, words: "Insufficient credits" }), "no_credit");
  for (const other of [
    { status: 400, words: "messages: at least one message is required", type: "invalid_request_error" },
    { status: 429, words: "Number of request tokens has exceeded your per-minute rate limit", type: "rate_limit_error" },
    { status: 529, words: "Overloaded", type: "overloaded_error" },
    { status: 403, words: "Your API key does not have permission to use the specified resource.", type: "permission_error" },
    { status: 500, words: "Internal server error", type: "api_error" },
  ]) assert.equal(refusalOf(other), undefined, JSON.stringify(other));
});

test("a watch tells a refusal each time, and a request taken once after none or after a refusal; a free route's or a failed answer's status tells nothing", () => {
  const told = [];
  const watch = keyWatchOf((key, heard) => told.push([key, heard]), "anthropic");
  watch.onResponse({ free: true, status: 200 });
  watch.onResponse({ free: false, status: 400 });
  assert.deepEqual(told, []);
  watch.onResponse({ free: false, status: 200 });
  watch.onResponse({ free: false, status: 200 });
  assert.deepEqual(told, [["anthropic", { taken: true }]], "the first request taken, once");
  watch.providerError({ status: 429, words: "rate limited", type: "rate_limit_error" });
  watch.providerError({ status: 400, words: CREDIT, type: "invalid_request_error" });
  watch.providerError({ status: 401, words: `invalid x-api-key ${"w".repeat(400)}` });
  watch.onResponse({ free: false, status: 200 });
  watch.onResponse({ free: false, status: 201 });
  assert.deepEqual(told.slice(1), [
    ["anthropic", { refused: "no_credit", status: 400, words: CREDIT }],
    ["anthropic", { refused: "refused", status: 401, words: `invalid x-api-key ${"w".repeat(400)}`.slice(0, REFUSAL_WORDS_MAX) }],
    ["anthropic", { taken: true }],
  ]);
});

test("a run's process may tell its runner a known key's refusal or a request taken, in those fields alone; anything else is refused", () => {
  assert.deepEqual(heardOf("anthropic", { taken: true }), { key: "anthropic", heard: { taken: true } });
  assert.deepEqual(heardOf("openai", { refused: "no_credit", status: 429, words: "quota" }), { key: "openai", heard: { refused: "no_credit", status: 429, words: "quota" } });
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

test("the row reads each known key's refusal and nothing else: an unreadable row, another version, an unknown key or a malformed entry reads as none", () => {
  const entry = { kind: "no_credit", status: 400, words: CREDIT, at: "2026-11-30T20:00:00.000Z", run_id: "run-1" };
  assert.deepEqual([...keyRefusalsOf({ v: 1, keys: { anthropic: entry } })], [["anthropic", entry]]);
  assert.deepEqual([...keyRefusalsOf({ v: 2, keys: { anthropic: entry } })], []);
  assert.deepEqual([...keyRefusalsOf({ v: 1, keys: { nobody: entry, openai: { ...entry, kind: "maybe" }, openrouter: { ...entry, status: "400" } } })], []);
  assert.deepEqual([...keyRefusalsOf(undefined)], []);
  assert.deepEqual([...keyRefusalsOf("garbage")], []);
});

/** A store.settings stand-in: a Map, with each put recorded; `fail` makes the next put throw. */
function fakeSettings() {
  const rows = new Map();
  const puts = [];
  const settings = { fail: false, async get(key) { return rows.get(key); }, async put(key, value) { if (settings.fail) { settings.fail = false; throw new Error("the disk is full"); } puts.push(key); rows.set(key, structuredClone(value)); } };
  return { settings, rows, puts };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the runner's writer keeps each key's latest refusal with its run and time, clears it on a later request taken, keeps a later one another run told, and drops a write that fails, saying so", async () => {
  const { settings, rows, puts } = fakeSettings();
  const lines = [];
  const one = keyRefusalsWriter(settings, "run-1", (line) => lines.push(line));
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual(puts, [], "a request taken with nothing kept writes nothing");
  one("anthropic", { refused: "no_credit", status: 400, words: CREDIT });
  await settle();
  const kept = keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).get("anthropic");
  assert.deepEqual({ ...kept, at: typeof kept.at }, { kind: "no_credit", status: 400, words: CREDIT, at: "string", run_id: "run-1" });
  // Another run's later refusal stays when this run's request, taken before it, clears.
  const later = { kind: "refused", status: 401, words: "invalid x-api-key", at: new Date(Date.now() + 60_000).toISOString(), run_id: "run-2" };
  rows.set(KEY_REFUSALS_KEY, { v: 1, keys: { anthropic: later } });
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual(keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).get("anthropic"), later);
  // An older one goes.
  rows.set(KEY_REFUSALS_KEY, { v: 1, keys: { anthropic: { ...later, at: "2026-01-01T00:00:00.000Z" }, openai: { ...later, run_id: "run-3" } } });
  one("anthropic", { taken: true });
  await settle();
  assert.deepEqual([...keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).keys()], ["openai"], "the anthropic key's refusal cleared, the openai key's kept");
  settings.fail = true;
  one("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^run run-1: what its provider said of the anthropic key was not kept: the disk is full$/);
  one("anthropic", { refused: "refused", status: 401, words: "invalid x-api-key" });
  await settle();
  assert.equal(keyRefusalsOf(rows.get(KEY_REFUSALS_KEY)).get("anthropic")?.kind, "refused", "a later write after one that failed is kept");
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
