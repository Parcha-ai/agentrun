import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createPersonWait } from "../dist/runner/loop/person-wait.js";

function claim(seams = {}) {
  const log = [];
  const lapse = Promise.withResolvers();
  const personWait = ["a", "b"].map(name => async (_, id, since) => {
    log.push([name, id, since]);
    // As the browser's: one that was dropped has nothing left to confirm.
    let dropped = false;
    return { lapsed: lapse.promise, confirmed: () => void (dropped || log.push("confirm " + name)), drop: () => void ((dropped = true), log.push("drop " + name)) };
  });
  const mark = { kind: "agentrun.person.asked", data: { callId: "q", inClaim: true, at: 0 } };
  const live = {
    options: {}, leftForNextTurn: false, specNow: { lifecycle: { personWait } }, root: { id: 1 }, context: {},
    session: { async turnEnd() { return "answered"; } },
    gate: { async expect() {}, journal: { async scanEntries() { return { items: [mark] }; } } },
    now: () => 99, settlePlacing: async () => {}, stillPlacing: () => undefined, answerHeld: () => undefined, parkingOnAsk() { log.push("park"); }, ...seams,
  };
  const { endWait, waitInClaim } = createPersonWait(live);
  return { live, endWait, start: () => waitInClaim({ async commit() {} }, "q"), lapse, log };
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

/** An answer whose placing begins once the run has waited for the ones on their way, and ends at `land`. */
function placedAtRest() {
  const placing = Promise.withResolvers();
  let state = "none";
  return {
    seams: {
      settlePlacing: async () => void queueMicrotask(() => (state = "placing")),
      stillPlacing: () => (state === "placing" ? placing.promise : undefined),
      answerHeld: () => (state === "there" ? async () => "answered" : undefined),
    },
    land: (placed) => ((state = placed ? "there" : "none"), placing.resolve()),
  };
}
for (const [name, personWait] of [["no host", []], ["a host that holds nothing", [async () => undefined]], ["a host that lets go", undefined]]) {
  test(`an answer whose placing does not end as the run comes to rest, ${name}: the run does not rest, and its claim ends`, async (t) => {
    const alive = setTimeout(() => {}, 10_000);
    t.after(() => clearTimeout(alive));
    const { seams } = placedAtRest();
    const { live, start, lapse, log } = claim(seams);
    live.specNow.placingMs = 20;
    if (personWait) live.specNow.lifecycle.personWait = personWait;
    const waited = await start();
    lapse.resolve("gone");
    assert.equal(await waited.next, "unplaced");
    assert.deepEqual(log.filter((one) => typeof one === "string"), []);
  });
  for (const placed of [true, false]) {
    test(`an answer that is being placed as the run comes to rest, ${name}, ${placed ? "placed: its turn is the next" : "refused: the run rests"}`, async () => {
      const { seams, land } = placedAtRest();
      const { live, start, lapse, log } = claim(seams);
      if (personWait) live.specNow.lifecycle.personWait = personWait;
      const waited = await start();
      assert.ok(waited, "the run does not rest before the answer has landed");
      lapse.resolve("gone");
      await drain();
      assert.ok(!log.includes("park"));
      land(placed);
      assert.equal(await waited.next, placed ? "answered" : "lapsed");
      assert.equal(log.includes("park"), !placed);
      // A host that let go is told the run rests, and only then.
      assert.deepEqual(log.filter((one) => String(one).startsWith("confirm")), placed || personWait ? [] : ["confirm a", "confirm b"]);
      assert.deepEqual([live.reopen, live.waitTurn, live.endWaitNow], [undefined, undefined, undefined]);
    });
  }
}
