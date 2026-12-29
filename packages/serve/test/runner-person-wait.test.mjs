import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createPersonWait } from "../dist/runner/loop/person-wait.js";

function claim() {
  const log = [];
  const lapse = Promise.withResolvers();
  const personWait = ["a", "b"].map(name => async (_, id, since) => {
    log.push([name, id, since]);
    return { lapsed: lapse.promise, confirmed: () => log.push("confirm " + name), drop: () => log.push("drop " + name) };
  });
  const mark = { kind: "agentrun.person.asked", data: { callId: "q", inClaim: true, at: 0 } };
  const live = {
    options: {}, leftForNextTurn: false, specNow: { lifecycle: { personWait } }, root: { id: 1 }, context: {},
    session: { async turnEnd() { return "answered"; } },
    gate: { journal: { async scanEntries() { return { items: [mark] }; } } },
    now: () => 99, settlePlacing: async () => ({}), answerHeld: () => undefined, parkingOnAsk() { log.push("park"); },
  };
  const { endWait, waitInClaim } = createPersonWait(live);
  return { live, endWait, start: () => waitInClaim({}, "q"), lapse, log };
}

for (const cause of ["lapse", "cut"]) {
  for (const placed of [true, false]) {
    test(cause + " during " + (placed ? "successful" : "refused") + " placement waits for the result", async () => {
      const { live, start, lapse, log, endWait } = claim();
      const { next } = await start();
      const mine = live.waitTurn;
      assert.equal(claim().live.waitTurn, undefined);
      assert.equal(mine, live.reopen);
      const send = Promise.withResolvers();
      mine.sent = send.promise;
      mine.placed();
      if (cause === "lapse") lapse.resolve("gone");
      else live.endWaitNow();
      await drain();
      assert.deepEqual(log, [["a", "q", 0], ["b", "q", 0]]);
      if (placed) send.resolve();
      else send.reject(new Error("refused"));
      assert.equal(await next, placed ? "answered" : "lapsed");
      const confirmed = !placed && cause === "lapse" ? ["confirm a", "confirm b"] : [];
      assert.deepEqual(log.slice(2), [...confirmed, ...(placed ? [] : ["park"]), "drop a", "drop b"]);
      assert.deepEqual([live.reopen, live.waitTurn, live.endWaitNow], [undefined, undefined, undefined]);
      live.waitTurn = {};
      endWait(mine);
      assert.ok(live.waitTurn);
      endWait(live.waitTurn);
      assert.equal(live.waitTurn, undefined);
    });
  }
}
