// A server's start rebuilds the listing of every failed run (run-listing.ts): a failed run's error words name a refused key
// by the server's keys (LISTING_KEYED), and those may have moved while no server ran. On a store of thousands of failed
// runs that is thousands of view builds, each a read snapshot on the store's pool, at every start, a crash loop's too. These
// hold that a start rebuilds them only when what those words read moved since the last start that did: the server's
// secrets or the environment its key is read from.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAUX, startServe } from "./support.mjs";

const { createLister, KEYS_SETTING } = await import("../dist/run-listing.js");
const { withSecrets } = await import("../dist/secrets.js");

/** `failed` failed runs and `ended` ended ones, each with a short journal, none of their listings built. */
async function seed(store, { failed, ended }) {
  await agentWithRevision(store);
  for (let i = 0; i < failed + ended; i++) {
    const id = `run-${String(i).padStart(3, "0")}`;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
    const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
    const journal = store.journal(claim);
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "Go on." }], timestamp: 0 }] } }], BACKGROUND_CONTEXT);
    await store.runs.update(claim, i < failed ? { state: "failed", outcome: null, summary: "The model provider refused the request: 401" } : { state: "ended", costUsd: 0.01 });
  }
}

/** A server start: a new lister over `store` with `deps`, settled. The listings it wrote. */
async function start(t, store, deps) {
  let written = 0;
  const runs = new Proxy(store.runs, { get: (target, key) => (key === "putListing" ? (...args) => target.putListing(...args).then((done) => (done && written++, done)) : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const counted = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const lister = createLister(counted, () => deps, { idleMs: Infinity });
  t.after(() => lister.stop());
  await lister.settled();
  await lister.stop();
  return written;
}

const SEAL = randomBytes(32);
const deps = (env, secrets = ["Zq8VbN3xLmT6pR2wYk9HsD4f"], sealKey = SEAL) => ({ origin: "http://127.0.0.1:7340", serverSecrets: () => secrets, sealKey, keyEnv: () => env });

// A gateway set where AgentRun starts: every refused key a failed run's words name becomes the gateway's (key-refusal.ts
// runKeyOf), so the words move.
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };

test("a start with the same secrets and key environment as the last one rebuilds no failed run's listing; one where either moved rebuilds each failed run's, and no other", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 6, ended: 3 });
  const env = { PATH: "/usr/bin" };
  assert.equal(await start(t, store, deps(env)), 9, "the first start builds every listing");
  assert.equal(await start(t, store, deps({ ...env })), 0, "a restart where nothing those words read moved builds none");
  assert.equal(await start(t, store, deps({ ...env, ...GATEWAY })), 6, "a moved environment rebuilds each failed run's listing");
  assert.equal(await start(t, store, deps({ ...env, ...GATEWAY })), 0, "and the start after it, nothing moved, none");
  assert.equal(await start(t, store, deps({ ...env, ...GATEWAY }, ["Zq8VbN3xLmT6pR2wYk9HsD4f", "Hn7cWq2LpX9mRt4VzK8sB3dJ"])), 6, "a new secret rebuilds each failed run's listing");
  assert.equal(await start(t, store, deps({ ...env, ...GATEWAY }, ["Hn7cWq2LpX9mRt4VzK8sB3dJ", "Zq8VbN3xLmT6pR2wYk9HsD4f"])), 0, "the same secrets in another order are the same secrets");
});

test("a start whose environment moved only where no error word reads (each pod's own HOSTNAME, a deploy's own variables) rebuilds no failed run's listing", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 6, ended: 3 });
  const pod = (name, deploy) => ({ PATH: "/usr/bin", HOSTNAME: name, KUBERNETES_SERVICE_HOST: "10.0.0.1", AGENTRUN_TEST_DEPLOY: deploy });
  assert.equal(await start(t, store, deps(pod("agentrun-7d9f8c6b5-x2k4q", "one"))), 9);
  assert.equal(await start(t, store, deps(pod("agentrun-5c4b7f9d8-m8z1w", "two"))), 0, "a new pod, a new deploy: the words read the same keys, none rebuilt");
});

test("a start whose environment moved only what another harness's error words read (not the default harness's) rebuilds each failed run's listing", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 6, ended: 3 });
  // With only an OpenRouter key, a run on claude-agent (or goose) is refused that key; with Anthropic's own endpoint set
  // beside it, the run is refused Anthropic's key instead. A pi run's words name OpenRouter's key either way.
  const env = { PATH: "/usr/bin", OPENROUTER_API_KEY: "o".repeat(20) };
  assert.equal(await start(t, store, deps(env)), 9);
  assert.equal(await start(t, store, deps({ ...env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9" })), 6, "another harness's refused key moved: each failed run's listing is rebuilt");
});

test("a key saved while the server runs still rebuilds each failed run's listing at once (Lister.keysChanged)", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 4, ended: 2 });
  const env = { AGENTRUN_TEST_SETTING: "one" };
  assert.equal(await start(t, store, deps(env)), 6);
  const lister = createLister(store, () => deps(env), { idleMs: Infinity });
  t.after(() => lister.stop());
  await lister.settled();
  await lister.keysChanged();
  assert.equal((await store.runs.behind({ limit: 100 })).length, 4, "each failed run's listing is behind");
});

test("the row a start keeps holds no secret, no environment value, and no plain hash of them: an HMAC under the seal key, which the store never holds", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 2, ended: 0 });
  // A short secret, the kind a plain hash in the store would give up offline.
  const secret = "hunter22";
  const env = { AGENTRUN_TEST_SETTING: "env-value-7Kq2", PATH: "/usr/bin" };
  await start(t, store, deps(env, [secret]));
  const row = await store.settings.get(KEYS_SETTING);
  assert.equal(typeof row, "string", "the start kept its row");
  const text = JSON.stringify(row);
  for (const value of [secret, env.AGENTRUN_TEST_SETTING, SEAL.toString("hex"), SEAL.toString("base64")]) assert.ok(!text.includes(value), `the row holds no ${value === secret ? "secret" : "value"}`);
  for (const plain of [JSON.stringify([secret]), secret, `${JSON.stringify([secret])}\0${JSON.stringify(Object.entries(env).sort())}`]) assert.notEqual(row, createHash("sha256").update(plain).digest("hex"), "nor a plain hash of what it read");
  // Keyed: another seal key over the same secrets and environment keeps another row, so one start's rebuild is the next's.
  assert.equal(await start(t, store, deps(env, [secret], randomBytes(32))), 2, "a server under another seal key rebuilds each failed run's listing");
  assert.notEqual(await store.settings.get(KEYS_SETTING), row);
});

test("a server with no seal key rebuilds each failed run's listing at every start, as before, and keeps no row", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 3, ended: 1 });
  const env = { AGENTRUN_TEST_SETTING: "one" };
  assert.equal(await start(t, store, { ...deps(env, []), sealKey: undefined }), 4);
  assert.equal(await start(t, store, { ...deps(env, []), sealKey: undefined }), 3);
  assert.equal(await store.settings.get(KEYS_SETTING), undefined);
});

test("a key moved to another name, its value the same, rebuilds each failed run's listing: the server's keys do not enumerate (withSecrets), and the name decides which key a refusal names; the same key turned from saved to the server's own names the same key, and rebuilds none", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 3, ended: 1 });
  const [first, second] = ["OPENAI_API_KEY", "OPENROUTER_API_KEY"];
  for (const name of [first, second]) {
    const was = process.env[name];
    delete process.env[name];
    t.after(() => (was === undefined ? delete process.env[name] : (process.env[name] = was)));
  }
  const value = "Zq8VbN3xLmT6pR2wYk9HsD4fQ";
  const savedUnder = (name) => withSecrets({ PATH: "/usr/bin" }, "all", (asked) => (asked === name ? value : undefined));
  assert.deepEqual(Object.keys(savedUnder(first)), ["PATH"], "the saved key does not enumerate");
  assert.equal(await start(t, store, deps(savedUnder(first), [value])), 4);
  assert.equal(await start(t, store, deps(savedUnder(first), [value])), 0, "the same key saved under the same name: none");
  assert.equal(await start(t, store, deps(savedUnder(second), [value])), 3, "the same value saved under another name: each failed run's");
  process.env[second] = value;
  // A provider's key reads the same in a refusal wherever it was set (key-refusal.ts: its row, set where AgentRun starts
  // or saved in Settings), so the words don't move.
  assert.equal(await start(t, store, deps(withSecrets({ PATH: "/usr/bin" }, "all", () => undefined), [value])), 0, "the same value under the same name, now the server's own: the words name the same key, none");
});

test("each start says once whether it relisted the failed runs' listings and how many rows it marked: a boolean and a count, no value", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await seed(store, { failed: 6, ended: 3 });
  const env = { AGENTRUN_TEST_SETTING: "one" };
  const told = async (d) => {
    const seen = [];
    const lister = createLister(store, () => d, { idleMs: Infinity, relisted: (fields) => seen.push(fields) });
    t.after(() => lister.stop());
    await lister.settled();
    await lister.settled();
    await lister.stop();
    return seen;
  };
  assert.deepEqual(await told(deps(env)), [{ keyed: true, marked: 0 }], "the first start keeps no row yet: it relists, and no listing is built to mark");
  assert.deepEqual(await told(deps(env)), [{ keyed: false, marked: 0 }], "a restart where nothing moved relists none");
  assert.deepEqual(await told(deps({ ...env, ...GATEWAY })), [{ keyed: true, marked: 6 }], "a moved environment marks each failed run's row");
  assert.deepEqual(await told({ ...deps(env), sealKey: undefined }), [{ keyed: true, marked: 6 }], "a server with no seal key relists at every start");
});

test("the server logs the start's relist as run_listing_relist with keyed and marked alone; a restart that moved nothing logs keyed=false", { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-relist-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, "agents");
  const started = async () => {
    const lines = [];
    const server = await startServe({ data, port: 0, faux: FAUX, log: (line) => lines.push(line) });
    try {
      await server.listingSettled();
    } finally {
      await server.close();
    }
    return lines.filter((line) => line.includes("event=run_listing_relist"));
  };
  const fieldsOf = (line) => line.split(" ").filter((part) => !part.startsWith("at=")).sort();
  const first = await started();
  assert.equal(first.length, 1, "one line per start");
  assert.deepEqual(fieldsOf(first[0]), ["event=run_listing_relist", "keyed=true", "marked=0"]);
  const again = await started();
  assert.equal(again.length, 1);
  assert.deepEqual(fieldsOf(again[0]), ["event=run_listing_relist", "keyed=false", "marked=0"]);
});
