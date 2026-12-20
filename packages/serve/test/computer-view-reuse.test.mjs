// A computer an earlier claim kept at a park, or a lost claim left, carries whether its Archil mount has the view of the
// workspace's disk at /ws (run-view.ts), and a claim takes it back only with the same view (computer-for-claim.ts
// reattach): a resumed run never keeps a /ws its claim no longer gives, nor misses one it does. Here the records: the kept
// row's view read back as written (and refused anywhere but an Archil mount), and a left computer's match.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keptOf } from "../dist/workspace/computer-kept.js";
import { leftToRemove } from "../dist/workspace/run-computer-event.js";

const ROW = { provider: "archil", kind: "sandbox", id: "c1", name: "box-1", epoch: 1, until: 2_000_000_000_000, started: 1, folder: "archil", disk: "dsk-0000000000000003" };

test("a kept row's view: read back as written, true alone and only beside an Archil mount; a row without it reads as before", () => {
  assert.deepEqual(keptOf({ ...ROW, view: true }), { ...ROW, view: true });
  assert.deepEqual(keptOf(ROW), ROW);
  for (const view of [false, "true", 1]) assert.equal(keptOf({ ...ROW, view }), undefined, `view ${JSON.stringify(view)}`);
  assert.equal(keptOf({ ...ROW, folder: "sync", view: true }), undefined, "a synced folder has no view");
  assert.deepEqual(Object.keys(keptOf({ ...ROW, view: true })), ["provider", "kind", "id", "name", "epoch", "until", "started", "folder", "view", "disk"], "in the order its row is written, so a compare-and-set reads the same text");
});

test("a left computer is taken back only by a claim whose view is its own: one with /ws by no claim without it, one without by no claim with it", () => {
  const holder = { runner: "runner-1", incarnation: "i-1" };
  const claim = { runId: "r1", server: "s", startedAt: 1, epoch: 2 };
  const entry = (view) => ({ entry: { runId: "r1", server: "s", startedAt: 1, holder, epoch: 1, provider: "archil", kind: "sandbox", id: "c1", name: "box-1", folder: "archil", ...(view ? { view: true } : {}), drop: async () => {} } });
  const take = (held, view) => leftToRemove(held, { type: "take", claim, holder, match: { provider: "archil", kind: "sandbox", folder: "archil", ...(view ? { view: true } : {}) } });
  const viewed = entry(true);
  const plain = entry(false);
  assert.equal(take(viewed, true), viewed);
  assert.equal(take(plain, false), plain);
  assert.equal(take(viewed, false), undefined, "the view lost: never taken back");
  assert.equal(take(plain, true), undefined, "the view gained: a new computer mounts it");
});
