// pi through the adapter, parked at its cap (agentrun.budget), then raised: what a raise does is the kernel's rule
// (checkRaise, takeRaises, followUpOf in run-adapters/src/kernel/cap/park.ts), as on main. Raises taken together resume
// the run once, at the latest cap, with one follow-up turn in the server's words; a raise the rule refuses is refused in
// its words and the run stays parked; a raise above the cap but still short of the request's need resumes it, and the
// next request, refused at the new figures, parks it again with a fresh pending budget. Each test names the main test it
// mirrors. The spec gives the launch's cap and nothing more, as the run's spec does (adapter-run-spec.ts): a raise is the
// raise row alone, and the cap the run is held to after it is the loop's to keep, from its raise entries.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, quiet, rootEntries, SONNET, sleep, STEADY } from "./adapter-pi-cap-support.mjs";

after(closeOpenSessions);
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");

const CAP = 0.01;
const FOLLOW_UP = (usd) => cap.followUpOf(usd, true).text;
/** The bound on a wait for a runner's own event: it caps the wait, it never orders anything. */
const EVENT_WAIT_MS = 30_000;

/** `event`, or a failure naming `what` once EVENT_WAIT_MS passes without it: a loop that fails before it gets there fails
 *  the case in words, never hangs it. */
async function reached(event, what) {
  let timer;
  try {
    return await Promise.race([event, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`not within ${EVENT_WAIT_MS} ms: ${what}`)), EVENT_WAIT_MS)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** One pi run on the adapter loop under its launch's cap (`capUsd`, default CAP), its spec's figure fixed as the run's
 *  spec's is: `raise(usd)` only writes the raise row. The runner runs until `stopRunner()`, and a new one until the test
 *  ends: raises sent between them meet the run unclaimed. `first`: the first runner's own store and journal hooks and
 *  lease (startOne's options). */
async function cappedRun(t, script, first = {}, { capUsd = CAP, failSend } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-raise-"));
  // The stores' clock: real time plus `clock.skewMs`, so a case runs a lost claim out by moving the store's now past its
  // until, never by waiting for a short real lease.
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openStore(dir, "server", now);
  const store = await openStore(dir, "runner", now);
  const runners = [];
  // A stuck runner's commits that never land are let go once the case is over, before its close: a loop still waiting
  // on one would hold that close to the end of its claim (the lease less its margin, 55 s), after every assertion.
  const releases = [];
  t.after(async () => {
    for (const release of releases) release();
    for (const runner of runners) await runner.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Raise" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const sent = [];
  const spec = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
  // The cap's rules as the run's spec hands them to the loop (which imports no cap): the launch's figure, its park at the
  // cap the loop holds the run to when it parks, its raise check and follow-up.
  const specCapRule = { capUsd, park: (refusal, capNow = capUsd) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const loop = createAdapterLoop(async (claim, run) => ({
    ...failing(await spec(claim, run), failSend),
    cap: specCapRule,
    runCap: { capUsd: () => capUsd, modelOf: () => SONNET },
  }), { restartLimit: MAX_RESTARTS });
  // A lease no stall of a loaded machine outlasts: the run moves between runners here by its park's release, never by a
  // lease that ran out, and a claim lost and retaken would hand the resume to a loop these tests do not count.
  // `storeOf`, `journalOf`, `timing`: a runner's own store and journal hooks, and its lease.
  // `loopOf`: the loop as the runner sees it (a test's view of its commands). `release`: lets go what a hook holds
  // (neverLands), once the case is over.
  const startOne = ({ storeOf = (s) => s, journalOf, timing = STEADY, loopOf = (l) => l, release } = {}) => {
    if (release) releases.push(release);
    const createLoop = (deps) => loopOf(loop(journalOf ? { ...deps, journal: (claim) => journalOf(deps.journal(claim)) } : deps));
    runners.push(startRunner({ store: storeOf(store), createLoop, name: `runner-${runners.length}`, ...timing }));
    return `runner-${runners.length - 1}`;
  };
  startOne(first);
  const settled = async (state, ms = 20_000) => {
    const from = Date.now();
    for (;;) {
      const row = await server.runs.get("run-1");
      if (row.state === state && row.runner === null) return row;
      if (Date.now() - from > ms) throw new Error(`not ${state} within ${ms} ms: ${JSON.stringify(row)}`);
      await sleep(20);
    }
  };
  /** A person's raise: the raise row, all the server writes (runs-over-store raiseCap). */
  const raise = (usd) => sendCommand(server, "run-1", { kind: "raise", body: { capUsd: usd } });
  /** The run once a claim has let it go (no runner) in one of `states`, not before `ms`. */
  const settledIn = async (states, ms = 20_000) => {
    const from = Date.now();
    for (;;) {
      const row = await server.runs.get("run-1");
      if (states.includes(row.state) && row.runner === null) return row;
      if (Date.now() - from > ms) throw new Error(`not in ${states.join("/")} within ${ms} ms: ${JSON.stringify(row)}`);
      await sleep(20);
    }
  };
  /** The store's now moved past every claim's until (the steady lease): a claim whose runner was lost is claimable. */
  const runOut = () => void (clock.skewMs += STEADY.leaseMs * 2);
  return { server, store, sent, settled, settledIn, raise, stopRunner: () => runners.at(-1).close(), startOne, runOut };
}

/** `spec` with its session refusing to send words holding `failSend`. */
function failing(spec, failSend) {
  if (!failSend) return spec;
  const open = async (...args) => {
    const session = await spec.adapter.open(...args);
    const send = (content, options) => (content.includes(failSend) ? Promise.reject(new Error("not sent")) : session.send(content, options));
    return new Proxy(session, { get: (target, key) => (key === "send" ? send : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  };
  return { ...spec, adapter: { ...spec.adapter, open } };
}

async function openStore(dir, role, now) {
  const { openSqliteStore } = await import("../dist/store/index.js");
  return openSqliteStore({ dataDir: dir, role, now });
}

const followUpsSent = (sent, usd) => sent.filter((body) => JSON.stringify(body.messages ?? []).includes(FOLLOW_UP(usd))).length;
const commandOf = async (server, id) => (await server.commands("run-1", id - 1)).find((row) => row.id === id);

/** Waits for `done()` to hold, failing in `what`'s words after `ms`. */
const until = async (done, what, ms = 20_000) => {
  for (const from = Date.now(); !(await done()); await sleep(20)) if (Date.now() - from > ms) throw new Error(`not within ${ms} ms: ${what}`);
};

/** How long a loaded machine's runner is slow, once `on()`: twice the sleep two cases once read the run after. */
const SLOW_MS = STEADY.pollMs * 20;
/** A runner on a loaded machine, from `on()` on: each claim and each journal commit waits SLOW_MS before it reaches the
 *  store. A case ordered by the run's own events reads the same either way; one ordered by a sleep reads the run early. */
const loaded = () => {
  let slow = false;
  const later = () => (slow ? sleep(SLOW_MS) : Promise.resolve());
  const delayed = (target, value) => async (...args) => (await later(), value.apply(target, args));
  const storeOf = (store) => {
    const runs = new Proxy(store.runs, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === "claimMany") return delayed(target, value);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return new Proxy(store, {
      get(target, key) {
        if (key === "runs") return runs;
        const value = Reflect.get(target, key, target);
        if (key === "claim") return delayed(target, value);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const journalOf = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === "commit") return delayed(target, value);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return { hooks: { storeOf, journalOf }, on: () => void (slow = true) };
};

// Mirrors kernel-cap-park "a parked run raised goes on: one follow-up in the server's words, under the new cap" and
// serve cap-raise.test.mjs:53 ("a run paused at its cap, its cap raised, goes on: one follow-up turn in the server's
// words runs under the new cap and completes").
test("a run parked at its cap, raised, goes on: one follow-up turn in the server's words, under the new cap, and it ends", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }]);
  await w.settled("parked");
  assert.equal(w.sent.length, 0, "the refused request never reached the provider");
  const row = await w.raise(5);
  const ended = await w.settled("ended");
  assert.equal(ended.summary, null);
  assert.equal(followUpsSent(w.sent, 5), 1, `one follow-up in the server's words: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  const taken = await commandOf(w.server, row.id);
  assert.ok(taken.takenAt !== null && taken.refused === null, `the raise row is taken, not refused: ${JSON.stringify(taken)}`);
  const raises = await rootEntries(w.store, "agentrun.raise");
  assert.deepEqual(raises.map((data) => [data.capUsd, data.takes]), [[5, [row.id]]], "one raise entry, taking its row");
});

for (const [name, words] of [["alone", ["BOOM"]], ["before another", ["BOOM", "second words"]]]) {
  test(`a waiting message whose send fails as the raise opens the turn, ${name}: the run asks the model for the next words or the raise's line, and the failed one is said refused`, async (t) => {
    const w = await cappedRun(t, [{ say: "done" }, { say: "again" }, { say: "more" }], {}, { failSend: "BOOM" });
    await w.settled("parked");
    await w.stopRunner();
    const rows = [];
    for (const text of words) rows.push(await sendCommand(w.server, "run-1", { kind: "steer", body: { text } }));
    const raise = await w.raise(5);
    w.startOne();
    await until(async () => (await commandOf(w.server, rows[0].id)).refused !== null, "the failed message said refused");
    // The refused message opens the run once more, on a claim whose send fails too: how the run ends is that claim's.
    await w.settledIn(["ended", "failed"]);
    const first = JSON.stringify(w.sent[0].messages);
    assert.deepEqual([first.includes("The cap was raised"), first.includes("second words")], [words.length === 1, words.length === 2], first);
    if (rows[1]) assert.equal((await commandOf(w.server, rows[1].id)).refused, null);
    assert.deepEqual((await rootEntries(w.store, "agentrun.raise")).map((data) => data.takes), [[raise.id]], "the raise taken once");
  });
}

// Mirrors kernel-cap-park "two raises before the run is claimed resume once, at the later cap" and serve
// cap-raise.test.mjs:353 ("two raises of a paused run before its let-go process is gone resume it once, at the later cap").
test("two raises of a parked run, taken together, resume it once, at the later cap", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }]);
  await w.settled("parked");
  await w.stopRunner();
  const one = await w.raise(3);
  const two = await w.raise(5);
  w.startOne();
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, 5), 1, "one follow-up, at the later cap");
  assert.equal(followUpsSent(w.sent, 3), 0, "none at the earlier one");
  for (const row of [one, two]) {
    const taken = await commandOf(w.server, row.id);
    assert.ok(taken.takenAt !== null && taken.refused === null, `raise ${row.id} taken, not refused: ${JSON.stringify(taken)}`);
  }
  const raises = await rootEntries(w.store, "agentrun.raise");
  assert.deepEqual(raises.map((data) => [data.capUsd, data.takes]), [[5, [one.id, two.id]]], "one raise entry for both");
});

// Mirrors kernel-cap-park "a raise is checked: a number above the run's cap; none for a run with no cap or an ended run"
// and serve cap-raise.test.mjs:71 ("a raise is checked: only above the run's own cap…").
/** `store` with every renew refused, as a store that stays busy: its runner's claim runs out at its lease. */
const renewsRefused = (store) =>
  new Proxy(store, {
    get(target, key) {
      if (key === "renew" || key === "renewMany") return () => Promise.reject(new Error("the store stayed busy"));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

/** A commit that never lands while the case runs: `release()`, once the case is over, refuses it (the store went away). */
const neverLands = () => {
  let release = () => {};
  const released = new Promise((resolve) => (release = resolve));
  return { hang: () => released.then(() => Promise.reject(new Error("the case is over: the store went away"))), release };
};

/** A journal hook whose commit of a raise entry never lands (a claim lost before its raise entry did): `reached` resolves
 *  once that commit is asked for. */
const raiseEntryNeverLands = () => {
  const { hang, release } = neverLands();
  let told = () => {};
  const reached = new Promise((resolve) => (told = resolve));
  const journalOf = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return (batches, ...rest) => {
          if (!batches.flat().some((write) => write.type === "entry" && write.value?.kind === "agentrun.raise")) return value.call(target, batches, ...rest);
          told();
          return hang();
        };
      },
    });
  return { journalOf, reached, release };
};

test("a raised run whose resumed claim is lost before its raise entry lands resumes on the next claim: one follow-up at the later cap, never ended without it", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }]);
  await w.settled("parked");
  await w.stopRunner();
  await w.raise(3);
  await w.raise(5);
  // The resuming runner's renews are refused and its raise entry never lands: once it is stuck there, its claim runs out
  // (the store's clock moved past its until), and the run is left running with its pause unanswered and both raise rows
  // untaken. Ordered by that event, never by a short real lease.
  const stuck = raiseEntryNeverLands();
  w.startOne({ storeOf: renewsRefused, journalOf: stuck.journalOf, release: stuck.release });
  await reached(stuck.reached, "the resuming runner asks to commit its raise entry");
  w.runOut();
  // The next runner claims it once that lease ran out: from "running", its pause still unanswered.
  w.startOne();
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, 5), 1, `one follow-up, at the later cap: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  assert.equal(followUpsSent(w.sent, 3), 0, "none at the earlier one");
});

/** A runner starved at its park: its store claims once, and once its journal is asked to commit a budget entry, that
 *  commit never lands and its renews are refused from then on, so its claim runs out after everything before the park
 *  landed and before the park did (an order of events, no timing), and it never claims again. */
const starvedAtPark = () => {
  const { hang, release } = neverLands();
  let starved = false;
  let told = () => {};
  const reached = new Promise((resolve) => (told = resolve));
  const journalOf = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return (batches, ...rest) => {
          if (!batches.flat().some((write) => write.type === "entry" && write.value?.kind === "agentrun.budget")) return value.call(target, batches, ...rest);
          starved = true;
          told();
          return hang();
        };
      },
    });
  // `reached`: once the park's commit is asked for (the starved point), for the case to run the claim out from there.
  return { hooks: { storeOf: (store) => claimsOnce(store, () => starved), journalOf, release }, reached };
};

/** `store` that claims once, its renews refused once `starved()` says so. */
const claimsOnce = (store, starved) => {
  let claimed = false;
  const runs = new Proxy(store.runs, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "claimable") return (...args) => (claimed ? Promise.resolve([]) : value.apply(target, args));
      if (key === "claimMany") {
        return async (...args) => {
          if (claimed) return [];
          const claims = await value.apply(target, args);
          if (claims.length) claimed = true;
          return claims;
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(store, {
    get(target, key) {
      if (key === "runs") return runs;
      if ((key === "renew" || key === "renewMany") && starved()) return () => Promise.reject(new Error("the store stayed busy"));
      if (key === "claim") {
        return async (...args) => {
          if (claimed) return null;
          const claim = await target.claim(...args);
          if (claim) claimed = true;
          return claim;
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

test("a run refused at its cap whose claim is lost before its park lands is parked on the next claim with the cap's figures, never failed, and a raise goes on", async (t) => {
  // The first runner is refused at the cap; its park never lands, its renews are refused from then and it claims no
  // more: its claim runs out after the refusal and before the park.
  // Once it is starved at the park, its claim runs out (the store's clock moved past its until): ordered by that event,
  // never by a short real lease.
  const starved = starvedAtPark();
  const w = await cappedRun(t, [{ say: "done" }], starved.hooks);
  await reached(starved.reached, "the first runner asks to commit its park (the budget entry)");
  w.runOut();
  // The next runner claims it once that lease ran out, from "running".
  w.startOne();
  const row = await w.settled("parked").catch(async (error) => {
    throw new Error(`${error.message}; budget entries: ${JSON.stringify(await rootEntries(w.server, "agentrun.budget"))}`);
  });
  const budgets = await rootEntries(w.server, "agentrun.budget");
  assert.equal(budgets.length, 1, `one pause: ${JSON.stringify(budgets)}`);
  const [budget] = budgets;
  assert.equal(budget.pending.kind, "budget");
  assert.equal(budget.pending.cap_usd, CAP, "at the run's cap");
  assert.ok(budget.pending.least_cap_usd > CAP, `the least cap that sends the request is above the cap: ${JSON.stringify(budget)}`);
  assert.ok(budget.words, `the pause carries the cap's words: ${JSON.stringify(budget)}`);
  assert.equal(row.summary, budget.words, "the row says the cap's words");
  assert.equal(w.sent.length, 0, "the refused request never reached the provider");
  // A raise resumes it: one follow-up at the new cap, and it ends.
  await w.stopRunner();
  await w.raise(5);
  w.startOne();
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, 5), 1, "one follow-up, at the raised cap");
});

test("a raise that reaches the loop once its pause is journaled, before the run is parked, resumes the run: one follow-up at the raised cap, never left parked", async (t) => {
  // Ordered by events, no timing: the pause's commit lands, then returns only once the raise sent after it has had its
  // outcome from the loop, so the raise is decided while this claim still runs, before pi hears of the refusal. (The
  // bound fails a raise the loop never decides; it never orders anything.)
  let pauseLanded = () => {};
  const paused = new Promise((resolve) => (pauseLanded = resolve));
  let raiseDecided = () => {};
  const decided = new Promise((resolve) => (raiseDecided = resolve));
  const outcomes = [];
  const journalOf = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (batches, ...rest) => {
          const result = await value.call(target, batches, ...rest);
          if (batches.flat().some((write) => write.type === "entry" && write.value?.kind === "agentrun.budget")) {
            pauseLanded();
            let timer;
            await Promise.race([decided, new Promise((resolve) => (timer = setTimeout(resolve, 15_000)))]);
            clearTimeout(timer);
          }
          return result;
        };
      },
    });
  const loopOf = (loop) => {
    const command = loop.command.bind(loop);
    loop.command = async (row) => {
      const outcome = await command(row);
      if (row.kind === "raise") {
        outcomes.push(outcome);
        raiseDecided();
      }
      return outcome;
    };
    return loop;
  };
  const w = await cappedRun(t, [{ say: "done" }], { journalOf, loopOf });
  await paused;
  await w.raise(5);
  const row = await w.settled("ended", 30_000).catch(async (error) => {
    throw new Error(`${error.message}; the raise's outcome in that claim: ${JSON.stringify(outcomes)}`);
  });
  assert.equal(row.state, "ended");
  assert.equal(followUpsSent(w.sent, 5), 1, `one follow-up, at the raised cap: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
});

test("a raise not above the run's cap is refused in the rule's words, and the run stays parked", async (t) => {
  const load = loaded();
  const w = await cappedRun(t, [{ say: "done" }], load.hooks);
  await w.settled("parked");
  load.on();
  const row = await w.raise(CAP);
  // The raise claims the run (running) to be refused: the case reads it once that claim has let it go again, ordered by
  // the raise row's take and the run's release, never by a sleep.
  await until(async () => (await commandOf(w.server, row.id))?.takenAt != null, "the raise taken");
  const refused = await commandOf(w.server, row.id);
  assert.equal(refused.refused, cap.checkRaise({ capUsd: CAP }, CAP).refused, `refused in checkRaise's words: ${JSON.stringify(refused)}`);
  const parked = await w.settled("parked");
  const budgets = await rootEntries(w.store, "agentrun.budget");
  assert.deepEqual(budgets.map((budget) => budget.pending.cap_usd), budgets.map(() => CAP), `still parked at the launch's cap: ${JSON.stringify(budgets)}`);
  assert.equal(parked.summary, budgets.at(-1).words);
  assert.equal(followUpsSent(w.sent, CAP), 0, "no follow-up");
  assert.equal(w.sent.length, 0, "no request reached the provider");
});

// Mirrors kernel-cap-park "a parked run's next step stays refused until the cap is raised, then goes": a raise above the
// cap but short of the request's need resumes the run, and the cap refuses that request again, at the new figures.
test("a raise above the cap but short of the request's need resumes the run once, and it parks again with a fresh pending budget", async (t) => {
  const load = loaded();
  const w = await cappedRun(t, [{ say: "done" }], load.hooks);
  await w.settled("parked");
  load.on();
  const [first] = await rootEntries(w.store, "agentrun.budget");
  const short = Number(((CAP + first.pending.least_cap_usd) / 2).toFixed(6));
  assert.ok(short > CAP && short < first.pending.least_cap_usd, `a raise between the cap and the least cap: ${short}`);
  const raised = await w.raise(short);
  // Parked again once the raise is taken and the resumed claim has let the run go: before the take it is still parked at
  // its first park.
  await until(async () => (await commandOf(w.server, raised.id))?.takenAt != null, "the raise taken");
  const again = await w.settled("parked");
  const budgets = await rootEntries(w.store, "agentrun.budget");
  assert.equal(budgets.length, 2, `parked again with a fresh budget entry: ${JSON.stringify(budgets)}`);
  assert.equal(budgets[1].pending.cap_usd, short, "at the raised cap");
  assert.equal(again.summary, budgets[1].words);
  assert.equal(w.sent.length, 0, "no request reached the provider");
});

// A message can land while the run parks, before its claim is released. No message resumes a run at its cap.
test("a message sent as the run parks at its cap does not wake it: it stays parked with no claim, and after the raise the message is answered", async (t) => {
  let told;
  const w = await cappedRun(t, [{ say: "done" }, { say: "answered" }], {
    storeOf: (store) => new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "release") return typeof value === "function" ? value.bind(target) : value;
        return async (...args) => {
          told ??= await sendCommand(w.server, "run-1", { kind: "steer", body: { text: "one more thing", message_id: "m1" } });
          return value.apply(target, args);
        };
      },
    }),
  });
  const parked = await w.settled("parked");
  assert.ok(told, "the message landed as it parked");
  await sleep(STEADY.pollMs * 20);
  assert.equal((await w.server.runs.get("run-1")).epoch, parked.epoch, "never claimed again");
  assert.equal((await commandOf(w.server, told.id)).takenAt, null, "the message waits");
  await w.raise(1);
  await until(async () => (await commandOf(w.server, told.id)).takenAt !== null, "the message taken");
  assert.equal((await w.settledIn(["ended", "failed"])).state, "ended");
  assert.ok(w.sent.some((body) => JSON.stringify(body.messages).includes("one more thing")), "the message reached the model");
  assert.equal((await rootEntries(w.store, "agentrun.budget")).length, 1, "parked once");
});

// The cap a raised run is held to is the raise's, at every admission, model requests included: the spec's figure is the
// launch's, and the raise row is all the server writes.
test("a run refused at its cap, parked and raised, is held to the raised cap: its next model request is admitted, never refused at the launch's cap", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }], {}, { capUsd: 0.0001 });
  await w.settled("parked");
  assert.equal(w.sent.length, 0, "the refused request never reached the provider");
  const raised = await w.raise(1);
  // The raise row taken (its takenAt), read from the store's command rows: never the journal while a claim writes it.
  await until(async () => (await commandOf(w.server, raised.id))?.takenAt != null, "the raise taken");
  const row = await w.settledIn(["ended", "parked", "failed"]);
  const budgets = await rootEntries(w.server, "agentrun.budget");
  assert.deepEqual(budgets.map((budget) => budget.pending.cap_usd), [0.0001], "parked once, at the launch's cap, never again after the raise");
  assert.equal(followUpsSent(w.sent, 1), 1, `the follow-up's request reached the provider, admitted under $1: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  assert.equal(row.state, "ended", JSON.stringify(row));
});

/** A runner lost once its raise entry has landed: its store claims once, and after the raise entry's commit no commit of
 *  its lands and its renews are refused, so it is stuck after the raise was taken and before the resumed turn sent
 *  anything (an order of events, no timing), and it claims no more. `reached`: once its next commit is asked for. */
const lostAfterRaise = () => {
  const { hang, release } = neverLands();
  let lost = false;
  let told = () => {};
  const reached = new Promise((resolve) => (told = resolve));
  const journalOf = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (batches, ...rest) => {
          if (lost) {
            told();
            return hang();
          }
          const result = await value.call(target, batches, ...rest);
          if (batches.flat().some((write) => write.type === "entry" && write.value?.kind === "agentrun.raise")) lost = true;
          return result;
        };
      },
    });
  return { hooks: { storeOf: (store) => claimsOnce(store, () => lost), journalOf, release }, reached };
};

test("a raised run taken over by another runner after its raise entry landed is held to the raised cap there: its next model request is admitted", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }], {}, { capUsd: 0.0001 });
  await w.settled("parked");
  await w.stopRunner();
  await w.raise(1);
  // The resuming runner takes the raise (its entry lands) and is stuck before its follow-up is sent; its claim then runs
  // out (the store's clock moved past its until), ordered by that event, never by a short real lease.
  const lost = lostAfterRaise();
  w.startOne(lost.hooks);
  await reached(lost.reached, "the resuming runner asks to commit after its raise entry landed");
  assert.equal((await rootEntries(w.server, "agentrun.raise")).length, 1, "the raise entry landed");
  assert.equal(w.sent.length, 0, "nothing sent before the takeover");
  w.runOut();
  // The next runner claims it once that lease ran out, from "running": its cap is read from the run's raise entry.
  w.startOne();
  const row = await w.settledIn(["ended", "parked", "failed"], 30_000);
  const budgets = await rootEntries(w.server, "agentrun.budget");
  assert.deepEqual(budgets.map((budget) => budget.pending.cap_usd), [0.0001], "parked once, at the launch's cap, never again on the new claim");
  assert.equal(followUpsSent(w.sent, 1), 1, `the follow-up's request reached the provider, admitted under $1: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  assert.equal(row.state, "ended", JSON.stringify(row));
});

// A raise the cap's rule refuses leaves the run's pause as it was: no second agentrun.budget entry at the same cap (and so
// no second "Paused at the run's cap" row on its timeline), the row parked again in the pause's words, and a later raise
// that covers the need resumes that same pause, once.
test("a refused raise leaves the run's budget entries as they were: one pause, parked in its words, and a later raise resumes it", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }]);
  const parked = await w.settled("parked");
  const [pause] = await rootEntries(w.store, "agentrun.budget");
  const refused = await w.raise(CAP);
  await until(async () => (await commandOf(w.server, refused.id))?.takenAt != null, "the refused raise taken");
  assert.equal((await commandOf(w.server, refused.id)).refused, cap.checkRaise({ capUsd: CAP }, CAP).refused);
  const again = await w.settled("parked");
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), [pause], "the refused raise wrote no budget entry");
  assert.equal(again.summary, parked.summary, "parked again in the pause's words");
  assert.equal(again.summary, pause.words);
  const raised = await w.raise(pause.pending.suggested_cap_usd);
  await until(async () => (await commandOf(w.server, raised.id))?.takenAt != null, "the covering raise taken");
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, pause.pending.suggested_cap_usd), 1, `one follow-up, at the covering cap: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), [pause], "one pause in the run's life");
});

test("a retry of the raise that resumed a run, sent once it parked again, takes its row and leaves the new pause standing: no third budget entry, and a covering raise resumes it", async (t) => {
  const w = await cappedRun(t, [{ say: "done" }]);
  await w.settled("parked");
  const [first] = await rootEntries(w.store, "agentrun.budget");
  const short = Number(((CAP + first.pending.least_cap_usd) / 2).toFixed(6));
  const raised = await w.raise(short);
  await until(async () => (await commandOf(w.server, raised.id))?.takenAt != null, "the short raise taken");
  await w.settled("parked");
  const budgets = await rootEntries(w.store, "agentrun.budget");
  assert.equal(budgets.length, 2, `parked again at the raised cap: ${JSON.stringify(budgets)}`);
  const second = budgets[1];
  // The same raise again (as a client's retry that reached the store): the cap's rule calls it a retry.
  assert.ok("retry" in cap.checkRaise({ capUsd: short, lastRaise: { to: short } }, short), "the cap's rule reads it as a retry");
  const retry = await w.raise(short);
  await until(async () => (await commandOf(w.server, retry.id))?.takenAt != null, "the retry answered");
  const again = await w.settled("parked");
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), budgets, "the retry wrote no budget entry");
  assert.equal(again.summary, second.words, "parked in the second pause's words");
  const covering = await w.raise(second.pending.suggested_cap_usd);
  await until(async () => (await commandOf(w.server, covering.id))?.takenAt != null, "the covering raise taken");
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, second.pending.suggested_cap_usd), 1, "resumed once, with one follow-up");
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), budgets, "two pauses in the run's life");
});

test("a covering raise that reaches a claim while it takes a retry of the raise that resumed the run waits for the run's next claim, which resumes it: never taken by the claim that parks again", async (t) => {
  // From the retry on, the claim's raise entry commit (the retry's) is held until the covering raise has reached the
  // loop and the event loop has turned once after: the claim is between reading whether a raise resumes the run and its
  // park, and the covering raise has been answered or has gone on to its own commit, queued behind the held one.
  let armed = false;
  let held = () => {};
  const holding = new Promise((resolve) => (held = resolve));
  let open = () => {};
  const opened = new Promise((resolve) => (open = resolve));
  let answer = () => {};
  const answered = new Promise((resolve) => (answer = resolve));
  let enter = () => {};
  const entered = new Promise((resolve) => (enter = resolve));
  let raiseCommits = 0;
  let covers;
  const bound = (target, value) => (typeof value === "function" ? value.bind(target) : value);
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return bound(target, value);
      return async (batches, ...rest) => {
        if (armed && batches.flat().some((write) => write.type === "entry" && write.value?.kind === "agentrun.raise")) {
          raiseCommits += 1;
          if (raiseCommits === 1) {
            held();
            await opened;
          }
        }
        return value.call(target, batches, ...rest);
      };
    },
  });
  const loopOf = (loop) => new Proxy(loop, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "command") return bound(target, value);
      return async (command) => {
        if (command.kind === "raise" && command.body?.capUsd === covers) enter();
        const out = await value.call(target, command);
        if (command.kind === "raise" && command.body?.capUsd === covers) answer(out);
        return out;
      };
    },
  });
  const w = await cappedRun(t, [{ say: "done" }], { journalOf, loopOf, release: () => open() });
  await w.settled("parked");
  const [first] = await rootEntries(w.store, "agentrun.budget");
  const short = Number(((CAP + first.pending.least_cap_usd) / 2).toFixed(6));
  const raised = await w.raise(short);
  await until(async () => (await commandOf(w.server, raised.id))?.takenAt != null, "the short raise taken");
  await w.settled("parked");
  const budgets = await rootEntries(w.store, "agentrun.budget");
  assert.equal(budgets.length, 2, `parked again at the raised cap: ${JSON.stringify(budgets)}`);
  covers = budgets[1].pending.suggested_cap_usd;
  armed = true;
  await w.raise(short);
  await reached(holding, "the retry's claim commits its raise entry");
  const covering = await w.raise(covers);
  await reached(entered, "the covering raise reaches the claim");
  await new Promise((resolve) => setImmediate(resolve));
  armed = false;
  open();
  const outcome = await reached(answered, "the covering raise is answered");
  assert.ok("later" in outcome, `the covering raise waits for the run's next claim: ${JSON.stringify(outcome)}`);
  await until(async () => (await commandOf(w.server, covering.id))?.takenAt != null, "the covering raise taken by the next claim");
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, covers), 1, "resumed once, with one follow-up");
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), budgets, "two pauses in the run's life");
});

test("a covering raise that reaches a claim parking the run again (a refused raise woke it) waits for the run's next claim, which resumes it: never taken by the claim that parks", async (t) => {
  // From the refused raise's refusal on, the claim's journal reads wait until the covering raise is answered: the claim is
  // between that refusal and its park, where a slow park (a computer kept) leaves it.
  let armed = false;
  let held = () => {};
  const holding = new Promise((resolve) => (held = resolve));
  let open = () => {};
  const opened = new Promise((resolve) => (open = resolve));
  let answer = () => {};
  const answered = new Promise((resolve) => (answer = resolve));
  let covers;
  const bound = (target, value) => (typeof value === "function" ? value.bind(target) : value);
  const storeOf = (store) => new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "take") return bound(target, value);
      return async (claim, id, outcome, ...rest) => {
        const out = await value.call(target, claim, id, outcome, ...rest);
        if (outcome === "refused") armed = true;
        return out;
      };
    },
  });
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "scanEntries") return bound(target, value);
      return async (...args) => {
        if (armed) {
          held();
          await opened;
        }
        return value.apply(target, args);
      };
    },
  });
  const loopOf = (loop) => new Proxy(loop, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "command") return bound(target, value);
      return async (command) => {
        const out = await value.call(target, command);
        if (command.kind === "raise" && command.body?.capUsd === covers) answer(out);
        return out;
      };
    },
  });
  const w = await cappedRun(t, [{ say: "done" }], { storeOf, journalOf, loopOf, release: () => open() });
  await w.settled("parked");
  const [pause] = await rootEntries(w.store, "agentrun.budget");
  covers = pause.pending.suggested_cap_usd;
  await w.raise(CAP);
  await reached(holding, "the refused raise's claim reaches its park");
  const covering = await w.raise(covers);
  const outcome = await reached(answered, "the covering raise is answered");
  armed = false;
  open();
  assert.ok("later" in outcome, `the covering raise waits for the run's next claim: ${JSON.stringify(outcome)}`);
  await until(async () => (await commandOf(w.server, covering.id))?.takenAt != null, "the covering raise taken by the next claim");
  await w.settled("ended");
  assert.equal(followUpsSent(w.sent, covers), 1, "resumed once, with one follow-up");
  assert.deepEqual(await rootEntries(w.store, "agentrun.budget"), [pause], "one pause in the run's life");
});
