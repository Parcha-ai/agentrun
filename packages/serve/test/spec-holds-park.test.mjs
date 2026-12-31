// A park keeps the run's desktop, phone or sandbox for its resume (SpecHolds.release `parked`), except one this claim's
// gate turned off for the rest of the run (RunGate.computerOff): no later claim of the run attaches it, so a keep would
// only bill it for KEEP_MS. It is let go at the park as at the run's end, its Archil mount credential revoked. Each part
// is a fake the test reads, so there is no sleep.
import assert from "node:assert/strict";
import test from "node:test";
import { SpecHolds, specBuilt } from "../dist/runner/spec-holds.js";

/** The parts a claim with a desktop holds, each recording what was asked of it. */
function held(off) {
  const asked = [];
  const holds = new SpecHolds();
  holds.hold({
    tools: { end: async () => void asked.push("tools") },
    computer: { keeps: "desktop", park: async (cause) => (asked.push(`park ${cause}`), true), release: async () => void asked.push("release") },
    archil: { revoke: async () => void asked.push("revoke") },
    computerOff: () => off.now,
  });
  return { holds, asked };
}

test("a park of a claim whose gate turned the desktop off lets it go, its mount credential revoked, and keeps nothing", async () => {
  const off = { now: false };
  const { holds, asked } = held(off);
  // The gate turns the desktop off mid-claim (a deny of its tools); the run then parks on another tool's approval.
  off.now = true;
  assert.deepEqual(await holds.release({ parked: "approval" }), { kind: "released" });
  assert.deepEqual(asked, ["tools", "release", "revoke"], "no keep: the tools ended, the desktop let go, its credential revoked");
});

test("a park of a claim whose desktop is on keeps it, as before: no tools' end, no revoke", async () => {
  const { holds, asked } = held({ now: false });
  assert.deepEqual(await holds.release({ parked: "approval" }), { kind: "kept" });
  assert.deepEqual(asked, ["park approval", "release"]);
});

// A park or a lost claim that ends up keeping nothing lets the computer go itself: it is handed the step to run first.
for (const [what, how, lost] of [["park", { parked: "shutdown" }, undefined], ["leave", undefined, () => true]]) {
  test(`a ${what} that keeps nothing runs the step before it lets the computer go: the tools end, then the checkout's removal, each once`, async () => {
    const asked = [];
    const holds = new SpecHolds();
    const keepsNothing = async (beforeLetGo) => {
      await beforeLetGo();
      asked.push("let go");
      return false;
    };
    holds.hold({
      tools: { end: async () => void asked.push("tools") },
      checkout: { end: async () => void asked.push("checkout") },
      computer: { keeps: "sandbox", park: async (_cause, beforeLetGo) => keepsNothing(beforeLetGo), leave: keepsNothing, release: async () => void asked.push("release") },
      ...(lost ? { lost } : {}),
    });
    assert.deepEqual(await holds.release(how), { kind: "released" });
    assert.deepEqual(asked, ["tools", "checkout", "let go", "release"]);
  });
}

// The step is waited for 5 s at most. What the tools' end answers past that changes nothing.
for (const [what, how, lost] of [["park", { parked: "shutdown" }, undefined], ["leave", undefined, () => true]]) {
  test(`a ${what}'s step is given up after 5 s: a later failure of the tools' end says nothing and sweeps nothing, and the checkout's removal comes once, after the computer`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const asked = [], lines = [];
    let sweep, fail, stepFailed;
    const holds = new SpecHolds();
    holds.logTo((line) => void lines.push(line));
    const keepsNothing = async (beforeLetGo) => {
      await beforeLetGo().catch((error) => void (stepFailed = error.message));
      asked.push("let go");
      return false;
    };
    holds.hold({
      tools: { end: (options) => (asked.push("tools"), (sweep = options.sweep), new Promise((_, reject) => void (fail = reject))) },
      stillHolds: () => true,
      checkout: { end: async () => void asked.push("checkout") },
      computer: { keeps: "sandbox", park: async (_cause, beforeLetGo) => keepsNothing(beforeLetGo), leave: keepsNothing, release: async () => void asked.push("release") },
      ...(lost ? { lost } : {}),
    });
    let outcome;
    void holds.release(how).then((answer) => void (outcome = answer));
    await turn();
    t.mock.timers.tick(4_999);
    await turn();
    assert.deepEqual(asked, ["tools"]);
    t.mock.timers.tick(1);
    await turn();
    assert.deepEqual([outcome, asked], [{ kind: "released" }, ["tools", "let go", "checkout", "release"]]);
    assert.match(stepFailed, /did not end within 5 s/);
    assert.equal(await sweep(), false);
    fail(new Error("the connection was cut"));
    await turn();
    assert.deepEqual([asked.length, lines], [4, []]);
  });
}

// A computer that may not be kept asks no park or leave: the same step runs before its release, which is handed it.
for (const [what, how, part] of [
  ["a shutdown of a run with a pull request's checkout", { parked: "shutdown" }, {}],
  ["a park of a computer the run turned off", { parked: "approval" }, { computerOff: () => true }],
  ["a lost claim of a computer the run turned off", undefined, { computerOff: () => true, lost: () => true }],
]) {
  test(`${what} waits for the step 5 s: its calls are cut, its late failure says nothing, and the checkout's removal comes once, after the computer`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const asked = [], lines = [];
    let sweep, givenUp, fail, stepFailed;
    const holds = new SpecHolds();
    holds.logTo((line) => void lines.push(line));
    holds.hold({
      tools: { end: (options) => (asked.push("tools"), ({ sweep, givenUp } = options), new Promise((_, reject) => void (fail = reject))) },
      stillHolds: () => true,
      checkout: { needsNewComputer: true, end: async () => void asked.push("checkout") },
      computer: {
        keeps: "sandbox",
        park: async () => (asked.push("park"), true),
        leave: async () => (asked.push("leave"), true),
        release: async (_why, beforeLetGo) => {
          await beforeLetGo().catch((error) => void (stepFailed = error));
          asked.push("release");
        },
      },
      ...part,
    });
    let outcome;
    void holds.release(how).then((answer) => void (outcome = answer));
    await turn();
    t.mock.timers.tick(4_999);
    await turn();
    assert.deepEqual([asked, givenUp?.aborted === true], [["tools"], false]);
    t.mock.timers.tick(1);
    await turn();
    assert.deepEqual([outcome, asked, givenUp?.aborted === true], [{ kind: "released" }, ["tools", "release", "checkout"], true]);
    assert.match(stepFailed.message, /did not end within 5 s/);
    assert.equal(await sweep(), false);
    fail(new Error("the call was aborted"));
    await turn();
    assert.deepEqual([asked.length, lines], [3, []]);
  });
}

// A computer no park keeps (a paired one) takes no step at its release: one line says the step was given up all the same.
for (const [what, how, part] of [
  ["a shutdown of a run with a pull request's checkout", { parked: "shutdown" }, {}],
  ["a park of a computer the run turned off", { parked: "approval" }, { computerOff: () => true }],
  ["a shutdown of a run with no pull request's checkout, its computer on", { parked: "shutdown" }, { checkout: { end: async () => {} } }],
  ["a park of a run with no pull request's checkout, its computer on", { parked: "approval" }, { checkout: { end: async () => {} } }],
  ["a lost claim of a run with no pull request's checkout, its computer on", undefined, { checkout: { end: async () => {} }, lost: () => true }],
]) {
  test(`${what}, on a computer no park keeps: the step is waited for 5 s, one line says so, and the computer is let go`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const asked = [], lines = [];
    const holds = new SpecHolds();
    holds.logTo((line) => void lines.push(line));
    holds.hold({
      tools: { end: () => (asked.push("tools"), new Promise(() => {})) },
      stillHolds: () => true,
      computer: { computer: {}, release: async () => void asked.push("release") },
      ...part,
      checkout: { ...(part.checkout ? {} : { needsNewComputer: true }), end: async () => void asked.push("checkout") },
    });
    let outcome;
    void holds.release(how).then((answer) => void (outcome = answer));
    await turn();
    t.mock.timers.tick(4_999);
    await turn();
    assert.deepEqual(asked, ["tools"]);
    t.mock.timers.tick(1);
    await turn();
    assert.deepEqual([outcome, asked], [{ kind: "released" }, ["tools", "release", "checkout"]]);
    assert.deepEqual(lines, ["the run's tools and checkout did not end within 5 s"]);
  });
}

test("a shutdown of a run with a pull request's checkout and no computer waits for its removal, however long it takes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const asked = [], lines = [];
  let removed, outcome;
  const holds = new SpecHolds();
  holds.logTo((line) => void lines.push(line));
  holds.hold({
    tools: { end: async () => void asked.push("tools") },
    checkout: { needsNewComputer: true, end: () => (asked.push("checkout"), new Promise((resolve) => void (removed = resolve))) },
    computer: { release: async () => void asked.push("release") },
  });
  void holds.release({ parked: "shutdown" }).then((answer) => void (outcome = answer));
  await turn();
  t.mock.timers.tick(60_000);
  await turn();
  assert.deepEqual([outcome, asked, lines], [undefined, ["tools", "checkout"], []]);
  removed();
  await turn();
  assert.deepEqual([outcome, asked, lines], [{ kind: "released" }, ["tools", "checkout", "release"], []]);
});

test("a run's own end waits for the tools' end of a computer the run turned off, however long it takes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const asked = [];
  let ended, givenUp, outcome;
  const holds = new SpecHolds();
  holds.hold({
    tools: { end: (options) => ((givenUp = options.givenUp), new Promise((resolve) => void (ended = resolve))) },
    computer: { keeps: "desktop", release: async () => void asked.push("release") },
    computerOff: () => true,
  });
  void holds.release().then((answer) => void (outcome = answer));
  await turn();
  t.mock.timers.tick(60_000);
  await turn();
  assert.deepEqual([outcome, asked, givenUp?.aborted === true], [undefined, [], false]);
  ended();
  await turn();
  assert.deepEqual([outcome, asked], [{ kind: "released" }, ["release"]]);
});

/** A park that keeps nothing, with a tools' end that says whether the computer answered it, and the close's cut. */
function letGo({ unanswered, cut = new AbortController(), end } = {}) {
  const asked = [], lines = [], said = [];
  const holds = new SpecHolds();
  holds.logTo((line) => void lines.push(line));
  holds.hold({
    tools: { end: end ?? (async () => void asked.push("tools")), unanswered: () => unanswered },
    letGoCut: () => cut.signal,
    letGoAskMs: () => 500,
    stillHolds: () => true,
    checkout: { end: async () => void asked.push("checkout") },
    computer: {
      keeps: "sandbox",
      park: async (_cause, beforeLetGo) => {
        said.push(await beforeLetGo().catch((error) => error));
        asked.push("let go");
        return false;
      },
      release: async () => void asked.push("release"),
    },
  });
  return { holds, asked, lines, said, cut };
}

const NOT_AGAIN = /^the run's end got no answer from its computer, so it is not asked to end the run's tools again: whether they ended is not known$/;
for (const [why, given, line, found] of [
  ["whose silence the run's end found", { unanswered: "silent" }, NOT_AGAIN, { silent: true, askMs: 500 }],
  ["whose answer to the run's end a close cut off", { unanswered: "cut" }, NOT_AGAIN, { askMs: 500 }],
  ["with no time left before the close's cut", { cut: AbortSignal.abort() }, /^no time is left before the close's cut to end the run's tools on its computer: whether they ended is not known$/, { askMs: 500 }],
]) {
  test(`a computer ${why} is not asked to end the run's tools, one line says so, and the checkout's removal comes once, after it`, async () => {
    const run = letGo(given.cut ? { cut: { signal: given.cut } } : given);
    assert.deepEqual(await run.holds.release({ parked: "shutdown" }), { kind: "released" });
    assert.deepEqual(run.asked, ["let go", "checkout", "release"]);
    assert.deepEqual(run.said, [found]);
    assert.equal(run.lines.length, 1, run.lines.join("\n"));
    assert.match(run.lines[0], line);
  });
}

test("a close that cuts the step while it waits gives the tools' end up: its calls are cut, its late failure says nothing", { timeout: 5_000 }, async () => {
  let cutSeen, fail, sweep;
  const run = letGo({ end: (options) => ((sweep = options.sweep), (cutSeen = options.cut), new Promise((_, reject) => void (fail = reject))) });
  const released = run.holds.release({ parked: "shutdown" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(run.asked, []);
  run.cut.abort();
  assert.deepEqual(await released, { kind: "released" });
  assert.equal(cutSeen, run.cut.signal);
  assert.match(run.said[0].message, /did not end before the close's cut$/);
  assert.deepEqual(run.said[0].found, { askMs: 500 }, "a cut of ours is no word of the computer");
  assert.equal(await sweep(), false);
  fail(new Error("the call was aborted"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([run.asked, run.lines], [["let go", "checkout", "release"], []]);
});

test("a fulfilled computer release reports success even when it returns a value", async () => {
  const holds = new SpecHolds();
  const lines = [];
  holds.logTo((line) => lines.push(line));
  holds.hold({ computer: { release: async () => ({ kind: "failed", reason: "a fulfillment value" }) } });
  const outcome = await holds.release();
  holds.reportRelease(outcome);
  assert.deepEqual({ outcome, lines }, { outcome: { kind: "released" }, lines: [] });
});

test("a failed computer release returns its outcome after other cleanup, and callers report it once", async () => {
  const holds = new SpecHolds();
  const done = [], lines = [];
  holds.logTo((line) => lines.push(line));
  holds.hold({
    computer: { release: async () => { done.push("release"); throw new Error("vendor did not confirm"); } },
    archil: { revoke: async () => void done.push("revoke") },
    ws: { end: async () => void done.push("workspace") },
  });
  const pending = holds.release();
  assert.strictEqual(holds.release(), pending);
  const outcome = await pending;
  assert.deepEqual(outcome, { kind: "failed", reason: "vendor did not confirm" });
  assert.deepEqual(done, ["release", "revoke", "workspace"]);
  assert.deepEqual(lines, [], "the caller has not reported the outcome yet");
  holds.reportRelease(outcome);
  holds.reportRelease(await holds.release());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /event=claim_computer_release_failed .*vendor did not confirm/);
});

test("a failed spec build reports the computer release outcome and throws its original error", async () => {
  const error = new Error("spec build failed");
  const lines = [];
  await assert.rejects(specBuilt(async (holds) => {
    holds.logTo((line) => lines.push(line));
    holds.hold({ computer: { release: async () => { throw new Error("vendor did not confirm"); } } });
    throw error;
  }), (caught) => caught === error);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /event=claim_computer_release_failed .*vendor did not confirm/);
});

test("at the run's end a computer kept for files its last save left stays, its mount credential with it; else it is let go as at any end", async () => {
  for (const [keeps, kind, after] of [[true, "kept", []], [false, "released", ["revoke"]]]) {
    const asked = [];
    const holds = new SpecHolds();
    holds.hold({
      computer: { keeps: "sandbox", park: async () => (asked.push("park"), true), parkUnsaved: async () => (asked.push("parkUnsaved"), keeps), release: async () => void asked.push("release") },
      archil: { revoke: async () => void asked.push("revoke") },
    });
    assert.deepEqual(await holds.release(), { kind });
    assert.deepEqual(asked, ["parkUnsaved", "release", ...after]);
  }
});

test("a computer that could not be kept at the run's end is let go, and the log says so", async () => {
  const lines = [];
  const asked = [];
  const holds = new SpecHolds();
  holds.logTo((line) => lines.push(line));
  holds.hold({ computer: { keeps: "sandbox", parkUnsaved: async () => { throw new Error("no answer"); }, release: async () => void asked.push("release") } });
  assert.deepEqual(await holds.release(), { kind: "released" });
  assert.deepEqual(asked, ["release"]);
  assert.match(lines.join("\n"), /could not be kept for its files: no answer/);
});

/** A shutdown, or with `how.lost` a lost claim, whose tools' end never answers, so the step is given up and the
 *  checkout's removal (`end`) is tried once the computer is gone. `how.computer`: what the run holds, a computer no park
 *  keeps unless given. */
async function triedAgain(t, how, end, held = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const run = { asked: [], lines: [], outcome: undefined, turn };
  const holds = new SpecHolds();
  holds.logTo((line) => void run.lines.push(line));
  holds.hold({
    tools: { end: () => new Promise(() => {}) },
    stillHolds: () => true,
    checkout: { end: () => (run.asked.push("checkout"), end()) },
    computer: how.computer?.(run) ?? { computer: {}, release: async () => void run.asked.push("release") },
    ...(how.lost ? { lost: () => true } : {}),
    ...held,
  });
  void holds.release(how.lost ? undefined : { parked: "shutdown" }).then((answer) => void (run.outcome = answer));
  await turn();
  t.mock.timers.tick(5_000);
  await turn();
  return run;
}
const GIVEN_UP = "the run's tools and checkout did not end within 5 s";

/** A park, or a leave, that finds it keeps nothing: it runs the step itself and lets the computer go. */
const keepsNothing = (run) => {
  const letGo = async (beforeLetGo) => {
    await beforeLetGo().catch((error) => void run.lines.push(error.message));
    run.asked.push("let go");
    return false;
  };
  return { keeps: "sandbox", park: async (_cause, beforeLetGo) => letGo(beforeLetGo), leave: letGo, release: async () => void run.asked.push("release") };
};

for (const [where, how, before] of [
  ["a computer no park keeps", {}, ["release"]],
  ["a park that keeps nothing", { computer: keepsNothing }, ["let go"]],
  ["a leave that keeps nothing", { computer: keepsNothing, lost: true }, ["let go"]],
]) {
  const asked = [...before, "checkout"];
  const all = before[0] === "release" ? asked : [...asked, "release"];
  for (const [what, held, ms] of [["", {}, 5_000], [" in a closing runner", { letGoAskMs: () => 700 }, 700]]) {
    test(`${where}: the checkout's removal tried again${what}: one that does not end holds the release ${ms} ms at most, and one line says it may have stayed`, async (t) => {
      let fail;
      const run = await triedAgain(t, how, () => new Promise((_, reject) => void (fail = reject)), held);
      t.mock.timers.tick(ms - 1);
      await run.turn();
      assert.deepEqual([run.outcome, run.asked], [undefined, asked]);
      t.mock.timers.tick(1);
      await run.turn();
      assert.deepEqual([run.outcome, run.asked], [{ kind: "released" }, all]);
      fail(new Error("too late"));
      await run.turn();
      assert.deepEqual(run.lines, [GIVEN_UP, `the run's checkout stayed in its folder: its removal did not end within ${ms / 1000} s`]);
    });
  }

  test(`${where}: the checkout's removal tried again and failing: one line says the folder stayed, with why`, async (t) => {
    const run = await triedAgain(t, how, async () => { throw new Error("the folder is held"); });
    assert.deepEqual([run.outcome, run.asked, run.lines], [{ kind: "released" }, all, [GIVEN_UP, "the run's checkout stayed in its folder: the folder is held"]]);
  });

  test(`${where}: the checkout's removal is not tried again where the claim no longer holds the run: its next claim may be there`, async (t) => {
    const run = await triedAgain(t, how, async () => {}, { stillHolds: () => false });
    assert.deepEqual([run.outcome, run.asked, run.lines], [{ kind: "released" }, all.filter((one) => one !== "checkout"), [GIVEN_UP]]);
  });
}
