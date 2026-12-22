// The host's model price map (AGENT_MODEL_PRICES) between a server and its runners. A run is priced by its runner, and
// with its cap kept by the runner's map and only its start decided by the server's, so the two should hold one map. The server's note of its map is written once, at
// its start, and the map changes with every model launch, so a difference is never a refusal: a runner that refused one
// would crash-loop whenever it came up before its server, was restarted beside a newer one, or was rolled back. The trap
// this pins is the same one a setting's name was in production: a runner of an earlier release refuses to start when it
// lacks a name its server lists, so the map is no name in that list. A server says that it holds a map, and a fingerprint,
// beside the names; a runner compares its own, and says in words, in its check and in its own log at its start, when
// they differ, never a price. Every pairing passes the check and starts the runner, with a warning; only a map that does
// not parse fails the check, and it stops the server's start.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve, withEnv } from "./support.mjs";
const { startRunnerProcess } = await import("../dist/runner/main.js");

const { checkLines, checkRunnerEnv, failing, priceMapRow, priceMapStartWarning, recordRunEnv, runFacing, runFacingNames, RUN_ENV_KEY, serverPriceNote, serverRunEnv } = await import("../dist/runner/runner-check.js");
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
  assert.equal(differs.state, "warn");
  assert.match(differs.why, /is not the one the server held at its last start.*2 models, fingerprint [0-9a-f]{12}.*give this runner the server's AGENT_MODEL_PRICES/);
  // The server holds one and the runner none (new server, new runner started without it): a warning, said by which side to fix.
  const lacking = priceMapRow(mine(), noteOf(MAP), true);
  assert.equal(lacking.state, "warn");
  assert.match(lacking.why, /Hand this runner the server's AGENT_MODEL_PRICES/);
  // The runner holds one and the server none.
  assert.equal(priceMapRow(mine(MAP), null, true).state, "warn");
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

/** The runner's check of the environment `env` against a live server's store on `data`: the map's row, and whether the
 *  check as a whole passes (the decision `runner --check --env` exits on). */
async function checked(data, env) {
  const rows = await checkRunnerEnv({ dataDir: data, env, read: (name) => env[name], answers: async () => true });
  return { row: rows.find((row) => row.name === MODEL_PRICES_ENV), failed: rows.filter(failing).map((row) => row.name), lines: checkLines(rows).lines };
}

/** A runner started on `data` with `env`, as the runner process starts: whether it started, and what it said in its log. */
async function started(data, env) {
  const said = [];
  const runner = await startRunnerProcess({ dataDir: data, env, name: "price-map-runner", warn: (line) => said.push(line), createLoop: () => assert.fail("no run is claimed") });
  await runner.close();
  return said.filter((line) => line.includes(MODEL_PRICES_ENV));
}

test("a real server's record against runners on each map: only a map that does not read fails; every difference passes the check and starts the runner, with a warning in both", { timeout: 120_000 }, async (t) => {
  // GITHUB_API_URL is a run-facing name a CI job sets for itself: left in, the server lists it and every runner here lacks it.
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "acme-1", [MODEL_PRICES_ENV]: MAP }, [MODEL_PRICES_ENV, "AGENT_MODEL", "AGENT_MODEL_BASE_URL", "GITHUB_API_URL"]);
  const { data, store } = await serve(t, { faux: undefined, runner: false });
  const record = await store.settings.get(RUN_ENV_KEY);
  assert.ok(!record.names.includes(MODEL_PRICES_ENV), "the map is no name");
  assert.deepEqual(record.prices, noteOf(MAP));
  assert.ok(!JSON.stringify(record).includes("acme-1"), "no price and no model id is stored");
  const base = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "acme-1" };
  const onServer = (text) => ({ ...base, ...mine(text) });
  // The same map on both, however it is spaced: ok, and nothing said.
  assert.equal((await checked(data, onServer(SAME_RESPACED))).row?.state, "ok");
  assert.deepEqual(await started(data, onServer(SAME_RESPACED)), []);
  // (a) The server on map A, the runner on map B: the check passes with a warning, and the runner starts and says it.
  const a = await checked(data, onServer(OTHER));
  assert.deepEqual([a.row?.state, a.failed], ["warn", []]);
  assert.match(a.lines.join("\n"), /^warn\s+AGENT_MODEL_PRICES\s.*2 models, fingerprint/m);
  const said = await started(data, onServer(OTHER));
  assert.equal(said.length, 1, said.join("|"));
  assert.ok(said[0].includes(noteOf(MAP).fingerprint) && said[0].includes(noteOf(OTHER).fingerprint) && !/\b2\.5\b/.test(said[0]), "both fingerprints, no price");
  // A runner with none beside a server that holds one: the same.
  assert.deepEqual([(await checked(data, onServer(undefined))).failed, (await started(data, onServer(undefined))).length], [[], 1]);
  // (d) A map that does not parse fails the check, said without its text.
  const unread = await checked(data, onServer('{"acme-1": {"input": "canary-not-a-price", "output": 1}}'));
  assert.deepEqual(unread.failed, [MODEL_PRICES_ENV]);
  assert.ok(!unread.lines.join("\n").includes("canary-not-a-price"));
  // (b) The server restarted on map B (its record now says B): the same runner is ok.
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: record.names, prices: noteOf(OTHER) });
  assert.equal((await checked(data, onServer(OTHER))).row?.state, "ok");
  assert.deepEqual(await started(data, onServer(OTHER)), []);
  // (c) The server on B, a runner still on A (restarted or moved beside a newer server): passes, with a warning.
  const c = await checked(data, onServer(MAP));
  assert.deepEqual([c.row?.state, c.failed], ["warn", []]);
  assert.equal((await started(data, onServer(MAP))).length, 1);
  // The server rolled back to a release that says nothing of a map: a warning, and a runner with none is quiet.
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: record.names });
  assert.deepEqual([(await checked(data, onServer(MAP))).row?.state, (await checked(data, onServer(MAP))).failed], ["warn", []]);
  assert.equal((await checked(data, onServer(undefined))).row, undefined);
  // The server restarted with no map: a runner that holds one is warned, never refused.
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: record.names, prices: null });
  assert.deepEqual([(await checked(data, onServer(MAP))).row?.state, (await checked(data, onServer(MAP))).failed], ["warn", []]);
  assert.equal(await priceMapStartWarning(store, onServer(undefined)), undefined);
});
