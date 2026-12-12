// The runner's side of its renew keeper (renew-keeper.ts), with a keeper of the test's own: the runner tells it the claims
// it holds (a claim taken, each renew tick, a claim lost), and a loss deadline that fires on time while the keeper renewed
// within the lease sends one renew before it lets go, as a late deadline does (runner.ts revive): the store decides.
// Without a renew from the keeper, a deadline on time loses the claim as before (runner-late-deadline.test.mjs).
//
// One clock for all of it (fakeClock): the store's and the runner's claim deadline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores, until } from "./runner-support.mjs";

const LEASE_MS = 60_000;
const MARGIN_MS = 5_000;
// The renew tick is wall-clock: long here, so no renew runs but the ones a deadline sends.
const TIMING = { leaseMs: LEASE_MS, stopMarginMs: MARGIN_MS, renewEveryMs: 20_000, pollMs: 20, commandPollMs: 20 };
const WAIT_MS = 10_000;

/** A keeper of the test's own: what it was told, and whether it says it renewed. */
function testKeeper(renewed) {
  const told = [];
  return { told, hold: (claims) => told.push(claims.map((claim) => `${claim.runId}@${claim.epoch}`)), renewedWithin: () => renewed, close: async () => {} };
}

async function claimed(t, keeper) {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const base = observed(opened.runners[0], record);
  const store = { ...base, leaseClock: opened.runners[0].leaseClock, renewMany: (claims, options) => (renews.push(options?.revive ? "revive" : "renew"), base.renewMany(claims, options)) };
  await queue(opened.server, "run-1");
  const events = [];
  const runner = startRunner({ store, createLoop: fauxLoops({ turns: 10_000, turnMs: 20 }).createLoop, name: "runner-a", clock, keeper, onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => runner.close());
  await until(() => record.commits.some((commit) => commit.epoch === 1), "the loop commits under its claim", WAIT_MS);
  return { clock, opened, events, renews, claimedUntil: (await opened.server.runs.get("run-1")).claimedUntil };
}

const lost = (events) => events.filter((event) => event.type === "claim-lost");
const revived = (events) => events.filter((event) => event.type === "claim-revived");

test("the runner tells its keeper each claim it takes and each it loses", async (t) => {
  const keeper = testKeeper(false);
  const { clock, events, claimedUntil } = await claimed(t, keeper);
  assert.deepEqual(keeper.told.at(-1), ["run-1@1"], "told run-1 once claimed");
  clock.advance(claimedUntil - MARGIN_MS - clock.now());
  await until(() => lost(events).length > 0, "lost on time", WAIT_MS);
  assert.deepEqual(keeper.told.at(-1), [], "told it holds nothing once the claim is lost");
});

test("a deadline on time, while the keeper renewed within the lease, renews once and keeps the claim", async (t) => {
  const keeper = testKeeper(true);
  const { clock, opened, events, renews, claimedUntil } = await claimed(t, keeper);
  clock.advance(claimedUntil - MARGIN_MS - clock.now());
  await until(() => revived(events).length > 0 || lost(events).length > 0, "the deadline is settled", WAIT_MS);
  assert.deepEqual(lost(events), [], "not lost");
  assert.deepEqual(renews, ["revive"], "one renew, sent at once");
  assert.equal(revived(events)[0].lateMs, 0, "on time");
  assert.equal((await opened.server.runs.get("run-1")).epoch, 1);
});

test("a deadline on time, with no renew from the keeper, loses the claim with no renew", async (t) => {
  const keeper = testKeeper(false);
  const { clock, events, renews, claimedUntil } = await claimed(t, keeper);
  clock.advance(claimedUntil - MARGIN_MS - clock.now());
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "lost on time", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.deepEqual(renews, [], "no renew");
});
