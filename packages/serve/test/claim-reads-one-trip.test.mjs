// A claim's reads before its run's process starts are round trips to the store (Postgres on a hosted server), each one
// on the way from the run's create to its first model request. The keys a claim opens are one read of their rows, not one
// read a row; and the runner's first reads of a claim that need nothing of each other (the run's row, its launch, the
// server's sealed secrets its redactor holds, the saved gateway) are made at once, not one after another.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { claimSecrets, MODEL_KEY_NAMES, tierModelKeys } = await import("../dist/runner/claim-secrets.js");
const { putSealedKey, getSealedKey, getSealedKeys } = await import("../dist/server-keys.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");

const KEY = randomBytes(32);
const MONID_DUMMY = `not-a-secret-${"monid-one-read"}`;
const PARALLEL_DUMMY = `not-a-secret-${"parallel-one-read"}`;
const OPENAI_DUMMY = `not-a-secret-${"openai-one-read"}`;
const ENV_DUMMY = `not-a-secret-${"env-one-read"}`;

async function storeWith(t, keys) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claim-one-read-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => { await store.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  for (const [name, value] of Object.entries(keys)) await putSealedKey(store, KEY, name, value);
  return store;
}

/** `store` with every sealed-key call recorded: its method, and the names it asked for. */
function recorded(store, calls) {
  const sealedKeys = new Proxy(store.sealedKeys, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args) => {
        calls.push({ method: key, names: key === "get" ? [args[0]] : key === "getMany" ? [...args[0]] : [] });
        return value.apply(target, args);
      };
    },
  });
  return { sealedKeys, runs: store.runs };
}

test("a claim's keys are one read of the store: its tools' and model's keys, from every row it may lay, in one call; the values laid are the store's, the runner's environment's first", async (t) => {
  const store = await storeWith(t, { MONID_API_KEY: MONID_DUMMY, PARALLEL_API_KEY: PARALLEL_DUMMY, OPENAI_API_KEY: OPENAI_DUMMY });
  const calls = [];
  const env = await claimSecrets({ store: recorded(store, calls), sealKey: KEY, env: { PARALLEL_API_KEY: ENV_DUMMY } }, { kind: "agentic", body: { tools: ["monid:faux/person/enrich", "web_search"] } }, { plane: { web_search: "parallel", web_fetch: "parallel" }, model: { provider: "openai", modelId: "gpt-6.1-sol" } });
  assert.equal(env.MONID_API_KEY, MONID_DUMMY, "a key saved in the store is laid");
  assert.equal(env.PARALLEL_API_KEY, ENV_DUMMY, "the runner's environment wins over the store");
  assert.equal(env.OPENAI_API_KEY, OPENAI_DUMMY, "the run's model key is laid");
  const keyReads = calls.filter((call) => call.names.some((name) => name === "MONID_API_KEY" || name === "OPENAI_API_KEY"));
  assert.equal(keyReads.length, 1, `the claim's keys are one store call: ${JSON.stringify(calls.map((call) => call.method))}`);
  const asked = calls.flatMap((call) => call.names);
  assert.ok(!asked.includes("PARALLEL_API_KEY"), "a key the runner's environment holds is never read from the store");
  assert.ok(calls.length <= 2, `at most the keys' read and the ChatGPT sign-in's: ${calls.length} calls`);
});

/** `store` holding, beside the readable keys `keys`, a damaged row under each of `damaged` (its sealed bytes cut short)
 *  and a row sealed under another seal key under each of `otherKey`. */
async function storeWithUnreadable(t, keys, { damaged = [], otherKey = [] }) {
  const store = await storeWith(t, keys);
  for (const name of damaged) await store.sealedKeys.put(name, sealColumn(KEY, sealedAt.sealedKey(name), `not-a-secret-${name}`).subarray(0, 12));
  for (const name of otherKey) await store.sealedKeys.put(name, sealColumn(randomBytes(32), sealedAt.sealedKey(name), `not-a-secret-${name}`));
  return store;
}

test("one read of rows of which some do not open (damaged, or sealed under another key) answers every row that opens, as getSealedKey does, and throws for none", async (t) => {
  // Readable rows on both sides of the unreadable ones, in the names' order and the rows' own.
  const names = ["K1_READABLE", "K2_DAMAGED", "K3_OTHER_SEAL_KEY", "K4_READABLE"];
  const store = await storeWithUnreadable(t, { K1_READABLE: "not-a-secret-k1", K4_READABLE: "not-a-secret-k4" }, { damaged: ["K2_DAMAGED"], otherKey: ["K3_OTHER_SEAL_KEY"] });
  const opened = await getSealedKeys(store, KEY, names);
  assert.deepEqual(Object.fromEntries(opened), { K1_READABLE: "not-a-secret-k1", K4_READABLE: "not-a-secret-k4" }, "the readable rows, and no unreadable name");
  for (const name of names) assert.equal(opened.get(name), await getSealedKey(store, KEY, name), `${name}: the one read answers as the row's own read`);
});

test("a claim whose saved keys include a damaged row and one sealed under another key lays every key that opens and neither of those, and starts", async (t) => {
  const store = await storeWithUnreadable(t, { PARALLEL_API_KEY: PARALLEL_DUMMY }, { damaged: ["MONID_API_KEY"], otherKey: ["OPENAI_API_KEY"] });
  const calls = [];
  const env = await claimSecrets({ store: recorded(store, calls), sealKey: KEY, env: {} }, { kind: "agentic", body: { tools: ["monid:faux/person/enrich", "web_search"] } }, { plane: { web_search: "parallel", web_fetch: "parallel" }, model: { provider: "openai", modelId: "gpt-6.1-sol" } });
  assert.equal(env.PARALLEL_API_KEY, PARALLEL_DUMMY, "the key that opens is laid");
  assert.equal(env.MONID_API_KEY, undefined, "the damaged row lays nothing");
  assert.equal(env.OPENAI_API_KEY, undefined, "the row sealed under another key lays nothing");
  assert.equal(calls.filter((call) => call.names.includes("MONID_API_KEY")).length, 1, "still one read of the keys");
});

test("a run that sends no model key asks the store for no model key's row, in its one read", async (t) => {
  const store = await storeWith(t, { MONID_API_KEY: MONID_DUMMY, OPENAI_API_KEY: OPENAI_DUMMY });
  const calls = [];
  const env = await claimSecrets({ store: recorded(store, calls), sealKey: KEY, env: {} }, { kind: "agentic", body: { tools: ["monid:faux/person/enrich"] } }, { model: { provider: "openai", modelId: "gpt-6.1-sol" }, hold: { refused: { message: "held" } } });
  assert.equal(env.MONID_API_KEY, MONID_DUMMY);
  assert.equal(env.OPENAI_API_KEY, undefined);
  const asked = calls.flatMap((call) => call.names);
  assert.deepEqual(asked.filter((name) => MODEL_KEY_NAMES.includes(name) && name !== "AGENT_MODEL_API_KEY"), [], "no model key's row is asked for");
  assert.equal(calls.filter((call) => call.names.includes("MONID_API_KEY")).length, 1, "the tool key in one read");
});

test("a learned node's tiers read their model keys in one call too", async (t) => {
  const store = await storeWith(t, { OPENAI_API_KEY: OPENAI_DUMMY });
  const calls = [];
  const keys = await tierModelKeys({ store: recorded(store, calls), sealKey: KEY, env: { AGENT_MODEL_FAST: "openai/gpt-6-luna" }, handBack: undefined, signal: undefined }, ["fast"]);
  assert.equal(keys.OPENAI_API_KEY, OPENAI_DUMMY);
  assert.equal(calls.filter((call) => call.names.includes("OPENAI_API_KEY")).length, 1);
  assert.ok(calls.length <= 2, `${calls.length} calls: ${JSON.stringify(calls.map((call) => call.method))}`);
});

/** `store` whose reads are held: each waits in line, and one is let go at a time, 40 ms after the last, so reads made at
 *  once are seen in flight together and reads made one after another never are. `most` is the most seen at once, and
 *  `together` the methods of that moment. */
function heldStore(store) {
  const line = [];
  const seen = { most: 0, together: [], moments: [] };
  let timer;
  const next = () => {
    timer = undefined;
    const one = line.shift();
    one?.go();
    if (line.length) timer = setTimeout(next, 40);
  };
  const gate = (name) => new Promise((go) => {
    line.push({ name, go });
    seen.moments.push(line.map((one) => one.name));
    if (line.length > seen.most) {
      seen.most = line.length;
      seen.together = line.map((one) => one.name);
    }
    timer ??= setTimeout(next, 40);
  });
  const wrap = (target, path) => new Proxy(target, {
    get(obj, key) {
      const value = Reflect.get(obj, key, obj);
      if (typeof key !== "string") return value;
      if (typeof value === "function") return async (...args) => {
        await gate(`${path}.${key}`);
        return value.apply(obj, args);
      };
      if (value && typeof value === "object" && path === "store" && !Buffer.isBuffer(value)) return wrap(value, `${path}.${key}`);
      return value;
    },
  });
  return { store: wrap(store, "store"), seen, close: () => clearTimeout(timer) };
}

test("a claim's first reads in its runner (its run's row, its launch, the server's sealed secrets) are in flight at once, before its process starts", { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reads" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  const held = heldStore(store);
  t.after(held.close);
  const deps = { store: held.store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  // The process exits as it starts: what is asked here is the runner's reads before it.
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "-e", "process.exit(0)"] })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  await loop.start(claim).catch(() => undefined);
  for (const read of ["store.runs.get", "store.runs.launch", "store.sealedSecrets.all"]) assert.ok(held.seen.together.includes(read), `${read} is in flight with the others: ${JSON.stringify(held.seen.together)}`);
  // The run's own model key (its launch's sealed column) is read beside the claim's keys, never after them.
  assert.ok(held.seen.moments.some((moment) => moment.includes("store.runs.launch") && moment.includes("store.sealedKeys.getMany")), `the run's own key's read is in flight with the claim's keys' read: ${JSON.stringify(held.seen.moments)}`);
});
