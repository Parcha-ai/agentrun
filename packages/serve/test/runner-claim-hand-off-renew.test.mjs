// A claim a batch took sits in the runner's end-only set while the batch reads its rows (claimMore), and the runner's
// renews move its lease on there (renewAll). When the batch hands the claim to its hold, the hold takes the renewed claim
// and reckons its deadline from that renew. A renew still on its way at the hand-off was dropped: the hold took the
// older claim, and the renew's answer landed on an entry nothing read again, so the loop ran on the older lease until its
// own next renew. The hand-off now waits for a renew of that claim already out, then takes its answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { fauxLoops, queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

/** `store` with the methods in `over` in place of its own, every other one its own. */
const overriding = (store, over) => new Proxy(store, {
  get(target, name) {
    if (Object.hasOwn(over, name)) return over[name];
    const value = Reflect.get(target, name);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

/** A promise and the function that settles it. */
const gate = () => {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return { opened, open };
};

test("a renew of a batch's claim still out at its hand-off is waited for: the loop starts under the claim that renew returned", { timeout: 60_000 }, async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  // Ordered by gates, never by sleeps: the batch's read of its rows finishes only once a renew of its claim is out, with
  // the claim still in the end-only set; that renew's answer is held until the runner creates the run's loop (after its
  // hand-off) or, when the hand-off waits for the answer and so creates nothing, until a fallback lets it go. While it is
  // held, no other renew of the claim goes out (renewAll leaves an entry still renewing), so no later lease can land.
  const renewOut = gate();
  const renewAnswer = gate();
  let firstClaim;
  let heldBack;
  const runs = overriding(store.runs, {
    claimMany: async (...args) => {
      const claims = await store.runs.claimMany(...args);
      if (claims.length > 0 && firstClaim === undefined) firstClaim = claims[0];
      return claims;
    },
  });
  const watched = overriding(store, {
    runs,
    commandsOf: async (...args) => {
      await renewOut.opened;
      return store.commandsOf(...args);
    },
    renewMany: async (claims, options) => {
      const mine = firstClaim ? claims.findIndex((claim) => claim.runId === firstClaim.runId && claim.epoch === firstClaim.epoch) : -1;
      const results = await store.renewMany(claims, options);
      if (heldBack === undefined && mine >= 0) {
        heldBack = results[mine];
        renewOut.open();
        await renewAnswer.opened;
      }
      return results;
    },
  });
  const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
  const createLoop = (deps) => {
    renewAnswer.open();
    return faux.createLoop(deps);
  };
  const fallback = setTimeout(() => renewAnswer.open(), 1_500);
  t.after(() => clearTimeout(fallback));
  const runner = startRunner({ store: watched, createLoop, name: "runner-a", ...STEADY_LEASE, renewEveryMs: 40, pollMs: 20, commandPollMs: 30, onEvent: () => {} });
  t.after(() => runner.close());
  await queue(server, "run-1");
  const loop = await until(() => faux.loops[0]?.claim && faux.loops[0], "the run's loop started");
  assert.ok(firstClaim, "the batch claimed the run");
  assert.ok(heldBack && heldBack.kind === "renewed", `a renew of the batch's claim went out while it was read: ${JSON.stringify(heldBack)}`);
  assert.ok(heldBack.until > firstClaim.until, "that renew moved the lease on");
  assert.equal(loop.claim.until, heldBack.until, `the loop started under the renewed claim (until ${heldBack.until}), not the batch's first (until ${firstClaim.until})`);
});
