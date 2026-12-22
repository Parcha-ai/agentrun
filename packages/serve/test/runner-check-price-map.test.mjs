// The host's model price map (AGENT_MODEL_PRICES) between a server and its runners. A run is priced by its runner, and
// admitted and capped by the server, so the two must hold one map. The rollout trap this pins: the server lists the names of
// its run-facing settings, and a runner of an earlier release that lacks one refuses to start, so the map is no name in
// that list. A server says that it holds a map, and a fingerprint of it, beside the names; a runner of this release
// compares its own, and says in words when they differ, never a price. Every order of a rollout and a rollback:
//   new server + earlier runner      the earlier runner reads the names alone and starts (it prices without the map)
//   earlier server + new runner      the new runner warns that the server has not said, and starts
//   new + new, the same map          ok
//   new + new, the map on one side   missing / bad, said, so one run is never priced two ways in silence
//   rollback of either one           the first two cases again
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve, withEnv } from "./support.mjs";

const { checkRunnerEnv, priceMapRow, recordRunEnv, runFacing, runFacingNames, RUN_ENV_KEY, serverPriceNote, serverRunEnv } = await import("../dist/runner/runner-check.js");
const { MODEL_PRICES_ENV, priceFingerprint, hostModelPrices } = await import("../dist/model-prices.js");
const { forRun, RUN_ENV_NAMES, runEnv } = await import("../dist/runner/run-env.js");

const MAP = JSON.stringify({ "acme-1": { input: 1, output: 2 }, "fireworks/qwen9": { input: 0.5, output: 1.5 } });
const OTHER = JSON.stringify({ "acme-1": { input: 1, output: 2.5 }, "fireworks/qwen9": { input: 0.5, output: 1.5 } });
const SAME_RESPACED = ` ${JSON.stringify(JSON.parse(MAP), null, 2)} `;
const noteOf = (text) => {
  const { prices } = hostModelPrices({ [MODEL_PRICES_ENV]: text });
  return { models: prices.size, fingerprint: priceFingerprint(prices) };
};
const mine = (text) => (text === undefined ? {} : { [MODEL_PRICES_ENV]: text });

test("priceMapRow: every pairing of what the server said and what the runner holds, in words, never a price", () => {
  const same = priceMapRow(mine(SAME_RESPACED), noteOf(MAP), true);
  assert.equal(same.state, "ok");
  const differs = priceMapRow(mine(OTHER), noteOf(MAP), true);
  assert.equal(differs.state, "bad");
  assert.match(differs.why, /is not the server's.*2 models, fingerprint [0-9a-f]{12}/);
  // The server holds one and the runner none (new server, new runner started without it): missing, as any setting the server holds.
  const lacking = priceMapRow(mine(), noteOf(MAP), true);
  assert.equal(lacking.state, "missing");
  assert.match(lacking.why, /Hand this runner the server's AGENT_MODEL_PRICES/);
  // The runner holds one and the server none.
  assert.equal(priceMapRow(mine(MAP), null, true).state, "bad");
  // Neither: no row. A server of an earlier release (it said nothing): the runner's own is a warning, and nothing else is a row.
  assert.equal(priceMapRow(mine(), null, true), undefined);
  assert.equal(priceMapRow(mine(), undefined, true), undefined);
  const early = priceMapRow(mine(MAP), undefined, true);
  assert.equal(early.state, "warn");
  assert.match(early.why, /has not said whether it holds one \(a server older than this runner\)/);
  // A store that was not read: the runner's map is said as skipped, never compared.
  assert.equal(priceMapRow(mine(MAP), undefined, false).state, "skipped");
  assert.equal(priceMapRow(mine(), undefined, false), undefined);
  // A map that does not read is bad on the runner, whatever the server says, and its words quote no value.
  for (const said of [null, undefined, noteOf(MAP)]) {
    const unread = priceMapRow(mine('{"acme-1": {"input": "canary-not-a-price", "output": 1}}'), said, true);
    assert.equal(unread.state, "bad");
    assert.ok(!unread.why.includes("canary-not-a-price"), unread.why);
  }
  // No row ever holds a price, only counts and a fingerprint.
  for (const row of [same, differs, lacking, early]) assert.ok(!/0\.5|1\.5|2\.5/.test(row.why), row.why);
});

test("the map is no run-facing name: a server of this release lists none for it, so a runner of an earlier release, which refuses a name it lacks, starts with or without the map", async () => {
  assert.equal(runFacing(MODEL_PRICES_ENV), false);
  const startedWith = { AGENT_MODEL: "acme-1", AGENT_MODEL_BASE_URL: "http://gateway.example/v1", AGENT_MODEL_PRICE: "1,2,0", [MODEL_PRICES_ENV]: MAP };
  const names = runFacingNames((name) => startedWith[name], Object.keys(startedWith));
  assert.ok(names.includes("AGENT_MODEL_PRICE") && names.includes("AGENT_MODEL"), "a single price is a name, as always");
  assert.ok(!names.includes(MODEL_PRICES_ENV), names.join(","));
  // What a runner of an earlier release does with the record: each name must be in its own environment, and no other.
  const kept = new Map();
  const store = { settings: { get: async (key) => kept.get(key), put: async (key, value) => void kept.set(key, value) } };
  await recordRunEnv(store, names, noteOf(MAP));
  const oldRunnerEnv = { AGENT_MODEL: "acme-1", AGENT_MODEL_BASE_URL: "http://gateway.example/v1", AGENT_MODEL_PRICE: "1,2,0" };
  const missing = (await serverRunEnv(store)).filter((name) => !oldRunnerEnv[name]);
  assert.deepEqual(missing, [], "an earlier runner holds every name the new server lists, without the map");
  // And the record keeps `v` and `names` in the shape an earlier reader takes.
  assert.deepEqual([kept.get(RUN_ENV_KEY).v, kept.get(RUN_ENV_KEY).names], [1, names]);
  assert.deepEqual(await serverPriceNote(store), noteOf(MAP));
});

test("what a server says of its map: a note with a map, null with none, nothing from a server of an earlier release", async () => {
  const kept = new Map();
  const store = { settings: { get: async (key) => kept.get(key), put: async (key, value) => void kept.set(key, value) } };
  assert.equal(await serverPriceNote(store), undefined, "no record");
  await recordRunEnv(store, ["AGENT_MODEL"]);
  assert.equal(await serverPriceNote(store), null, "a server of this release with no map");
  await recordRunEnv(store, ["AGENT_MODEL"], noteOf(MAP));
  assert.deepEqual(await serverPriceNote(store), noteOf(MAP));
  kept.set(RUN_ENV_KEY, { v: 1, names: ["AGENT_MODEL"] });
  assert.equal(await serverPriceNote(store), undefined, "an earlier server's record has names alone");
  for (const garbled of [{ models: "2", fingerprint: 5 }, "x", []]) {
    kept.set(RUN_ENV_KEY, { v: 1, names: [], prices: garbled });
    assert.equal(await serverPriceNote(store), undefined, JSON.stringify(garbled));
  }
});

test("a run's process is handed the map: AGENT_MODEL_PRICES is one of the names it is started with, so a claimed run, an isolated run process, a subagent and a workflow step price as the runner does", () => {
  assert.ok(RUN_ENV_NAMES.has(MODEL_PRICES_ENV));
  assert.equal(forRun(MODEL_PRICES_ENV, MAP), true);
  assert.equal(runEnv({ PATH: "/usr/bin", [MODEL_PRICES_ENV]: MAP })[MODEL_PRICES_ENV], MAP);
});

/** The runner's check of the environment `env` against a live server's store on `data`: its rows by name. */
async function rowsOf(data, env) {
  const rows = await checkRunnerEnv({ dataDir: data, env, read: (name) => env[name], answers: async () => true });
  return rows.find((row) => row.name === MODEL_PRICES_ENV);
}

test("a real server records its map beside its names, and a runner's check on its store reads each rollout state", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "acme-1", [MODEL_PRICES_ENV]: MAP }, [MODEL_PRICES_ENV, "AGENT_MODEL", "AGENT_MODEL_BASE_URL"]);
  const { data, store } = await serve(t, { faux: undefined, runner: false });
  const record = await store.settings.get(RUN_ENV_KEY);
  assert.ok(!record.names.includes(MODEL_PRICES_ENV), "the map is no name");
  assert.deepEqual(record.prices, noteOf(MAP));
  assert.ok(!JSON.stringify(record).includes("acme-1"), "no price and no model id is stored");
  const base = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "acme-1" };
  // The same map on both, however it is spaced: ok.
  assert.equal((await rowsOf(data, { ...base, ...mine(SAME_RESPACED) }))?.state, "ok");
  // Another map, or none, on the runner: said, and failing.
  assert.equal((await rowsOf(data, { ...base, ...mine(OTHER) }))?.state, "bad");
  assert.equal((await rowsOf(data, { ...base }))?.state, "missing");
  assert.equal((await rowsOf(data, { ...base, ...mine("{") }))?.state, "bad");
  // The server rolled back to a release that says nothing of a map (its record is names alone): a runner of this release
  // holding the map warns and starts; one holding none has nothing to say.
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: record.names });
  assert.equal((await rowsOf(data, { ...base, ...mine(MAP) }))?.state, "warn");
  assert.equal(await rowsOf(data, { ...base }), undefined);
  // The server restarted this release with no map on it: a runner that holds one is bad, one that holds none is quiet.
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: record.names, prices: null });
  assert.equal((await rowsOf(data, { ...base, ...mine(MAP) }))?.state, "bad");
  assert.equal(await rowsOf(data, { ...base }), undefined);
});
