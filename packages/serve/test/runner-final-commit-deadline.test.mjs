import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores, within } from "./runner-support.mjs";

test("a fenced renewal awaiting the final write's reply cannot revive at a late deadline", async () => {
  const clock = fakeClock();
  const timing = { leaseMs: 60_000, stopMarginMs: 5_000, renewEveryMs: 25, pollMs: 20 };
  const { server, runners: [raw] } = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const base = observed(raw, record);
  const finalReply = Promise.withResolvers();
  const fenced = Promise.withResolvers();
  let revivals = 0;
  let endStored = false;
  const store = {
    ...base,
    journal(claim) {
      return new Proxy(base.journal(claim), {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
          return async (...args) => {
            const result = await value.apply(target, args);
            if (!endStored && record.ops.includes("ended run-1")) {
              endStored = true;
              await finalReply.promise;
            }
            return result;
          };
        },
      });
    },
    async renewMany(claims, options) {
      if (options.revive) revivals += 1;
      const results = await base.renewMany(claims, options);
      if (endStored && results.some((result) => result.kind === "fenced")) fenced.resolve();
      return results;
    },
  };
  await queue(server, "run-1");
  const losses = [];
  const { createLoop } = fauxLoops({ turns: 0 });
  const runner = startRunner({
    store, createLoop, name: "runner-a", clock, ...timing,
    onEvent: (event) => { if (event.type === "claim-lost") losses.push(event.why); },
  });
  try {
    await within(fenced.promise, "the renewal is fenced while the final reply is held");
    await nextTurn();
    assert.deepEqual(losses, [], "the commit still has the remainder of the lease to confirm its end");
    clock.advance(timing.leaseMs + 30_000);
    assert.deepEqual(losses, ["fenced"], "the existing deadline stops the claim");
    assert.equal(revivals, 0);
  } finally {
    finalReply.resolve();
    await runner.close();
  }
});
