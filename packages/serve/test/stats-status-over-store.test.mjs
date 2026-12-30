// GET /v2/stats counts a run in flight by its status alone (store-view.ts statusOverStore), which must read what the run's
// own view reads (viewOverStore): above all a run cancelled before any runner claimed it, whose journal is still empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { statusOverStore, viewOverStore } = await import("../dist/store-view.js");

/** `store` with each journal scan's page limit noted in `limits`. */
function noting(store, limits) {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "readJournal") {
        return (...args) => new Proxy(target.readJournal(...args), {
          get(journal, name) {
            const value = journal[name];
            if (typeof value !== "function") return value;
            return (...scan) => { if (String(name).startsWith("scan")) limits.push([name, scan[1]]); return value.apply(journal, scan); };
          },
        });
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function same(store, id, deps, expected) {
  const view = await viewOverStore(store, id, deps);
  assert.equal(view.status, expected, `${id}'s view`);
  assert.equal(await statusOverStore(store, id, deps), expected, `${id}'s status alone`);
}

test("a run's status alone is its view's: queued, cancelled or stopped before its first claim, and ended", async (t) => {
  const { store, clock } = await storeOn(t);
  const deps = { origin: "https://run.test", serverSecrets: () => [], now: () => clock.now };
  await agentWithRevision(store);
  for (const id of ["r-queued", "r-cancel", "r-stop", "r-cancelled", "r-stopped", "r-done"]) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });

  await store.command("r-cancel", { kind: "cancel", body: {} });
  await store.command("r-stop", { kind: "stop", body: {} });
  for (const [id, patch] of [["r-cancelled", { state: "stopped", outcome: "cancelled" }], ["r-stopped", { state: "stopped", outcome: "stopped" }], ["r-done", { state: "ended", outcome: "completed" }]]) {
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    await store.runs.update(claim, patch);
  }

  await same(store, "r-queued", deps, "queued");
  await same(store, "r-cancel", deps, "cancelled");
  await same(store, "r-cancelled", deps, "cancelled");
  await same(store, "r-stopped", deps, "input_required");
  await same(store, "r-done", deps, "completed");
  assert.equal(await statusOverStore(store, "r-stop", deps), (await viewOverStore(store, "r-stop", deps)).status, "a stop asked before its first claim");
  assert.equal(await statusOverStore(store, "r-none", deps), undefined, "no such run");
});

test("a queued run's status reads no whole page of its journal", async (t) => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "r-queued", agentId: "agent-1", revisionId: "rev-1" });
  const limits = [];
  assert.equal(await statusOverStore(noting(store, limits), "r-queued", { origin: "https://run.test", serverSecrets: () => [], now: () => clock.now }), "queued");
  for (const [name, limit] of limits) if (name !== "scanConversations") assert.equal(limit, 1, `${name} reads one row`);
  assert.ok(!limits.some(([name]) => name === "scanTasks"), "no task is read");
});

test("a cancel asked leaves the run's kept listing behind, so the stats read its status afresh", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "r-cancel", agentId: "agent-1", revisionId: "rev-1" });
  const mark = await store.runs.listMark("r-cancel");
  assert.equal(await store.runs.putListing("r-cancel", mark, { item: { status: "queued" }, cut: "c", status: "queued", live: false, until: null, flags: 0 }), true);
  const behind = async () => (await store.runs.listings(["r-cancel"]))[0].behind;
  assert.equal(await behind(), false, "the listing just written is current");
  await store.command("r-cancel", { kind: "cancel", body: {} });
  assert.equal(await behind(), true, "the cancel leaves it behind");
});
