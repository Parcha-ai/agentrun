import assert from "node:assert/strict";
import { fakeClock, within } from "./runner-support.mjs";

/** Stop the runner inside a census, batch read or release until the test has driven the renewals there. */
export function pauseAt(t, what) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  // An earlier assertion can fail before this gate is reached. Unblock it before closing the runner.
  t.after(() => resume.resolve());
  return {
    wait: () => {
      entered.resolve();
      return resume.promise;
    },
    async during(check) {
      try {
        await within(entered.promise, what);
        await check();
      } finally {
        resume.resolve();
      }
    },
  };
}

/** The store and runner share lease time. Tick the real runner's renewal interval separately, waiting for each
 *  store answer before moving to the next tick. Polls, I/O and test timeouts still use real time. */
export function leaseTicks(t, runId) {
  const clock = fakeClock();
  const renewEveryMs = 100;
  t.mock.timers.enable({ apis: ["setInterval"] });
  let pending;
  const watch = (store) => {
    const renewMany = store.renewMany.bind(store);
    store.renewMany = (claims, options) => {
      const answer = renewMany(claims, options);
      const index = claims.findIndex((claim) => claim.runId === runId);
      if (index >= 0) pending = { answer, index };
      return answer;
    };
    return store;
  };
  const advance = async (ticks, { afterEnd } = {}) => {
    for (let i = 0; i < ticks; i++) {
      pending = undefined;
      clock.advance(renewEveryMs);
      t.mock.timers.tick(renewEveryMs);
      const result = pending && (await pending.answer)[pending.index];
      if (!afterEnd) assert.equal(result?.kind, "renewed", `renewed on tick ${i + 1}`);
      else assert.equal(pending, undefined, "no renew of the run after its end landed");
    }
  };
  return { options: { clock, renewEveryMs }, watch, advance };
}
