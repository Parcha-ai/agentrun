// A runs list item of a session in a CLI carries `pane`, as its run read does, so a client says the same of the run in
// both. A kept listing of a resting run that names no pending is built again once when it is not stamped by a build that
// knows `pane`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { createLister } = await import("../dist/run-listing.js");
const { runListRoutes } = await import("../dist/routes/run-list.js");
const { listingOverStore, viewOverStore } = await import("../dist/store-view.js");

const ORIGIN = "http://127.0.0.1:7340";
const DEPS = { origin: ORIGIN, serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

/** One parked run, a session in `pane` when named, and a runs list over it that counts the listings written. */
async function parked(t, pane) {
  const { store } = await storeOn(t, { clock: { now: T0 } });
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1", startedAt: T0 }, { body: { input: { message: "Hi." }, title: "t", place: { mode: "runner" }, ...(pane ? { pane } : {}) } });
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 60_000 }), { state: "parked", summary: "Waiting." });
  let writes = 0;
  const runs = new Proxy(store.runs, {
    get: (target, key) => (key === "putListing" ? (...given) => (writes++, target.putListing(...given)) : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)),
  });
  const watched = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const lister = createLister(watched, () => DEPS, { idleMs: Infinity });
  t.after(() => lister.stop());
  const routes = runListRoutes({
    store: watched, ctx: undefined, lister, viewDepsFor: () => DEPS, serverSecrets: DEPS.serverSecrets,
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  const list = async () => {
    let body = "";
    await routes.listAllRuns({}, { writeHead() {}, end: (text) => void (body = String(text)) }, new URL(`${ORIGIN}/v2/runs`));
    return JSON.parse(body).runs[0];
  };
  /** Keeps the run's listing as a build that knows no `pane` leaves it: without the field, stamped `version` or not at all. */
  const keepEarlier = async (version) => {
    const { pane: _, ...item } = (await listingOverStore(store, "run-1", DEPS)).item;
    const { version: __, ...rest } = await listingOverStore(store, "run-1", DEPS);
    assert.ok(await store.runs.putListing("run-1", await store.runs.listMark("run-1"), { ...rest, item, ...(version === undefined ? {} : { version }) }));
    writes = 0;
  };
  return { list, keepEarlier, read: () => viewOverStore(store, "run-1", DEPS), writes: () => writes };
}

test("a parked pane's list item carries pane, as its run read does", async (t) => {
  const w = await parked(t, "codex");
  const [item, read] = [await w.list(), await w.read()];
  assert.deepEqual([read.status, read.state, read.pending, read.pane], ["input_required", "idle", null, "codex"]);
  assert.deepEqual([item.status, item.state, item.pending, item.pane], ["input_required", "idle", null, "codex"]);
});

for (const version of [undefined, 1]) {
  test(`a resting listing kept without pane, stamped ${version ?? "with no version"}, is built again and carries it`, async (t) => {
    const w = await parked(t, "codex");
    await w.keepEarlier(version);
    assert.equal((await w.list()).pane, "codex");
    assert.equal(w.writes(), 1);
  });
}

test("a resting run that is no pane, listed twice from a listing kept unstamped, is built once", async (t) => {
  const w = await parked(t);
  await w.keepEarlier();
  const first = await w.list();
  assert.deepEqual([first.status, first.state, first.pending, "pane" in first], ["input_required", "idle", null, false]);
  await w.list();
  assert.equal(w.writes(), 1);
});
