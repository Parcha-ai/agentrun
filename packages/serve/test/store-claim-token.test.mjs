// A claim's token (runs.claim_token_hash): written in the claim's own transaction when claimMany is given one hash per run
// it may claim, and held only while the run's epoch, runner and lease are the claim's (Runs.claimTokenHeld). Every other
// claim, a release and the run's end clear it, so a token never outlives the claim it was minted with. On SQLite, and on
// Postgres with AGENTRUN_TEST_PG_URL (npm run test:pg).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";

const hash = (token) => createHash("sha256").update(token).digest("hex");

test("claimMany writes each run's token hash in pick order, and claimTokenHeld holds only for that claim: its run, its epoch, its runner, its token, inside its lease", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store, "run-a");
  clock.now += 1;
  await queued(store, "run-b");
  const [a, b] = await store.runs.claimMany("runner-1", 2, { leaseMs: 30_000, tokenHashes: [hash("ta"), hash("tb")] });
  assert.deepEqual([a.runId, b.runId], ["run-a", "run-b"], "oldest first");
  assert.equal(await store.runs.claimTokenHeld(a, hash("ta")), true);
  assert.equal(await store.runs.claimTokenHeld(b, hash("tb")), true);
  assert.equal(await store.runs.claimTokenHeld(a, hash("tb")), false, "another run's token");
  assert.equal(await store.runs.claimTokenHeld({ ...a, epoch: a.epoch - 1 }, hash("ta")), false, "another epoch");
  assert.equal(await store.runs.claimTokenHeld({ ...a, runner: "runner-2" }, hash("ta")), false, "another runner");
  clock.now += 30_001;
  assert.equal(await store.runs.claimTokenHeld(a, hash("ta")), false, "past its lease");
  assert.equal(await store.runs.claimTokenHeld(a, hash("ta"), { revive: true }), true, "a revive reads no lease, the run still running");
});

test("a claim with no token (a runner on the store), a release and the run's end each clear the token", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store, "run-a");
  const [first] = await store.runs.claimMany("runner-1", 1, { tokenHashes: [hash("t1")] });
  assert.equal(await store.runs.claimTokenHeld(first, hash("t1")), true);
  await store.release(first);
  assert.equal(await store.runs.claimTokenHeld(first, hash("t1"), { revive: true }), false, "released");
  // Claimed again by a runner on the store (no token): the earlier token is gone from the row, so even a claim that came
  // back to the same epoch number under the same runner would hold nothing with it.
  const second = await store.claim("run-a", "runner-1");
  assert.ok(second);
  assert.equal(await store.runs.claimTokenHeld(second, hash("t1")), false, "a claim made with no token holds none");
  clock.now += 31_000;
  const [third] = await store.runs.claimMany("runner-1", 1, { tokenHashes: [hash("t3")] });
  assert.ok(third && third.epoch > second.epoch, "taken over after the lease ran out");
  assert.equal(await store.runs.claimTokenHeld(third, hash("t3")), true);
  await store.runs.update(third, { state: "ended", summary: "done" });
  assert.equal(await store.runs.claimTokenHeld({ ...third, epoch: third.epoch + 1, runner: "runner-1" }, hash("t3"), { revive: true }), false, "the run's end clears it");
});

test("claimMany refuses token hashes that are not one per run it may claim", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-a");
  await assert.rejects(store.runs.claimMany("runner-1", 2, { tokenHashes: [hash("only-one")] }), TypeError);
  assert.equal((await store.runs.get("run-a")).state, "queued", "nothing claimed");
});
