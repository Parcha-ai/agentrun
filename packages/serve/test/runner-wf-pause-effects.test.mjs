// A person's pause and a workflow's call nodes and model nodes, at the wrappers the runner's workflow spec puts around them
// (workflow-spec.ts): pauseAtEffects holds a call node before its effect starts, outside the engine's recovery wrapper
// that admits the effect, so a paused call node is never admitted: it hands the pause to the engine and waits at the
// engine's seam until the engine takes it (runPause). parkOnRefusal does not park at a model request made inside a call
// node's effect in flight (an `llm` call's), which the engine has admitted and waits for. A model node counts in flight
// while it runs, until it waits at its next request, so the engine's pause waits for its request in flight. Through the
// real loop: runner-wf-pause.test.mjs and runner-wf-pause-calls.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const spec = await import("../dist/runner/workflow-spec.js");
const fn = (name) => (typeof spec[name] === "function" ? spec[name] : () => assert.fail(`workflow-spec.ts ${name} is not there`));

/** A cap that passes everything through, as identityWorkflowCap does. */
const passing = { node: (f) => f, effect: (f) => f, judge: (f) => f };
/** The loop's hooks with a pause in force or not; `pauses` counts pause() calls. */
const hooksOf = (paused) => {
  const hooks = { pauses: 0, parks: 0, paused: () => paused, pause: () => void (hooks.pauses += 1), park: () => void (hooks.parks += 1) };
  return hooks;
};

/** The engine's pause as a fake DSL driver: its seam waits until `take()`, then throws the pause, as does a hold asked
 *  after it; `holds` counts the holds kept. */
const driverOf = () => {
  const paused = () => Object.assign(new Error("Frozen run paused"), { code: "FROZEN_PAUSED" });
  let take;
  let taken = false;
  const whenTaken = new Promise((resolve) => (take = resolve));
  const driver = {
    holds: 0,
    seam: async () => {
      await whenTaken;
      throw paused();
    },
    hold: () => {
      if (taken) throw paused();
      driver.holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        driver.holds -= 1;
      };
    },
    take: () => {
      taken = true;
      take();
    },
  };
  return driver;
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a call node's effect while a pause is in force: never called, the pause handed to the engine, and it waits at the engine's seam and ends in the engine's pause", async () => {
  const hooks = hooksOf(true);
  const pause = fn("runPause")(hooks);
  const cap = fn("pauseAtEffects")(passing, hooks, { count: 0 }, pause);
  const driver = driverOf();
  cap.opened(driver);
  let called = 0;
  const effect = cap.effect(async () => (called += 1, "ran"));
  let settled = false;
  const running = effect({ signal: new AbortController().signal }).then(() => "resolved", (error) => error.code ?? error.message).finally(() => (settled = true));
  await tick();
  assert.equal(hooks.pauses, 1, "the pause is handed to the engine");
  assert.equal(called, 0, "the effect is never called: the engine never admits it");
  assert.equal(settled, false, "it waits at the engine's seam");
  driver.take();
  assert.equal(await running, "FROZEN_PAUSED", "it ends in the engine's pause");
  assert.equal(called, 0);
});

test("a model node running keeps the engine's pause waiting until it waits at its next request; that request is held unanswered until the claim's Harness has closed, then refused", async () => {
  let paused = false;
  let closeHarness;
  const closed = new Promise((resolve) => (closeHarness = resolve));
  const hooks = { pauses: 0, paused: () => paused, pause: () => ((hooks.pauses += 1), closed), park: () => {} };
  const pause = fn("runPause")(hooks);
  const flight = { count: 0 };
  const before = fn("parkOnRefusal")(async () => undefined, hooks, flight, undefined, pause);
  const cap = fn("pauseAtEffects")(passing, hooks, flight, pause);
  const driver = driverOf();
  cap.opened(driver);
  let goOn;
  const between = new Promise((resolve) => (goOn = resolve));
  let asked;
  const node = cap.running(async () => {
    // Its first request answered, the node goes on to its next one.
    await between;
    asked = before({ model: "m" });
    return asked;
  });
  const running = node();
  await tick();
  assert.equal(driver.holds, 1, "the node running is in flight");
  paused = true;
  goOn();
  await tick();
  assert.equal(hooks.pauses, 1, "its next request hands the pause to the engine");
  assert.equal(driver.holds, 0, "waiting at its request, the node is no longer in flight");
  driver.take();
  let answered = false;
  asked.then(() => (answered = true));
  await tick();
  assert.equal(answered, false, "the request waits unanswered until the Harness has closed");
  closeHarness();
  assert.deepEqual(await running, { refuse: "Paused.", forGood: false }, "then it is refused, never sent");
  assert.equal(driver.holds, 0, "nothing is held after the pause");
});

test("a model node that starts once the engine has taken the pause is refused it, never run", async () => {
  const hooks = hooksOf(false);
  const pause = fn("runPause")(hooks);
  const cap = fn("pauseAtEffects")(passing, hooks, { count: 0 }, pause);
  const driver = driverOf();
  cap.opened(driver);
  driver.take();
  let ran = 0;
  await assert.rejects(cap.running(async () => (ran += 1))(), (error) => error.code === "FROZEN_PAUSED");
  assert.equal(ran, 0);
  assert.equal(driver.holds, 0);
});

/** The engine's pause as the DSL driver keeps it: `stop()` asks for it, and it is taken once nothing is held; its seam
 *  waits while it is asked and not taken, then throws it, as does a hold asked after it. */
const engineOf = () => {
  const paused = () => Object.assign(new Error("Frozen run paused"), { code: "FROZEN_PAUSED" });
  let asked = false;
  let taken = false;
  let holds = 0;
  const waiting = [];
  const take = () => {
    if (!asked || taken || holds > 0) return;
    taken = true;
    for (const wake of waiting.splice(0)) wake();
  };
  return {
    get holds() { return holds; },
    stop: () => { asked = true; take(); },
    seam: async () => {
      while (asked && !taken) await new Promise((resolve) => waiting.push(resolve));
      if (taken) throw paused();
    },
    hold: () => {
      if (taken) throw paused();
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        take();
      };
    },
  };
};

test("a model node whose verify clause's review asks a decision while a pause is due does not hold that pause: the review ends in it", async () => {
  const engine = engineOf();
  const hooks = { pauses: 0, paused: () => true, pause: () => ((hooks.pauses += 1), engine.stop(), Promise.resolve()), park: () => {} };
  const pause = fn("runPause")(hooks);
  const cap = fn("pauseAtEffects")(passing, hooks, { count: 0 }, pause);
  cap.opened(engine);
  // The review's decision, as the engine asks it: through the pause's gate, then the engine's seam.
  const decision = async () => {
    if (pause.due()) await pause.atStep();
    await engine.seam();
    return { accepted: true };
  };
  const node = cap.running(async (params) => params.review({ n: 1 }));
  const reviewed = node({ review: decision }).then(() => "accepted", (error) => error.code ?? error.message);
  const bound = new Promise((resolve) => setTimeout(() => resolve("still waiting: the node holds the pause its review waits for"), 2_000));
  assert.equal(await Promise.race([reviewed, bound]), "FROZEN_PAUSED");
  assert.equal(engine.holds, 0, "nothing is held after the pause");
});

test("with no pause in force the effect runs once, and pause() never fires", async () => {
  const hooks = hooksOf(false);
  let called = 0;
  const effect = fn("pauseAtEffects")(passing, hooks, { count: 0 }).effect(async () => (called += 1, "ran"));
  assert.equal(await effect({ signal: new AbortController().signal }), "ran");
  assert.equal(called, 1);
  assert.equal(hooks.pauses, 0);
});

test("a model request inside a call node's effect in flight is sent, not parked, though a pause arrived; one outside an effect parks", async () => {
  let paused = false;
  const hooks = { pauses: 0, paused: () => paused, pause: () => void (hooks.pauses += 1), park: () => {} };
  const flight = { count: 0 };
  const before = fn("parkOnRefusal")(async () => undefined, hooks, flight);
  const effect = fn("pauseAtEffects")(passing, hooks, flight).effect(async () => {
    // The pause lands while the call node's effect runs, and its `llm` request is asked next.
    paused = true;
    return before({ model: "m" });
  });
  const inside = await effect({ signal: new AbortController().signal });
  assert.equal(inside, undefined, "the in-flight effect's request is let through");
  assert.equal(hooks.pauses, 0, "no park inside the effect");
  const outside = await before({ model: "m" });
  assert.ok(outside && "refuse" in outside, `a model node's request parks: ${JSON.stringify(outside)}`);
  assert.equal(hooks.pauses, 1);
});
