// A paused run goes on once the row that answers it is taken. The commit that takes the row is the last that needs it:
// from then on nothing untaken is left to wake the run, so a store write that fails next hands the run back running, to
// be resumed from its journal, never parked again with nobody to wake it. One that fails every time ends the run failed,
// in words, so what was put into it can be settled.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { cap, quiet, rootEntries, SONNET } from "./adapter-pi-cap-support.mjs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { commandRow, queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { suiteTools, MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { StoreDeadline } = await import("../dist/store/index.js");
after(closeOpenSessions);

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, resumeBackoffMs: 50, interruptBackoffMs: 20 };

/** `inner` (a runner's store) whose journals pass the store's deadline (a fault a retry can mend) at the first commit after
 *  the one that writes a `taking` entry, and at every one after it with `every`; none without `taking`. `thrown` counts them. */
function faultyAfter(inner, taking, every) {
  const seen = { thrown: 0, taken: false };
  const journal = (claim) => new Proxy(inner.journal(claim), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (batches, ...rest) => {
        if (seen.taken && (every || seen.thrown === 0)) {
          seen.thrown += 1;
          throw new StoreDeadline(8_000);
        }
        const takes = taking !== undefined && JSON.stringify(batches, (_key, one) => (typeof one === "bigint" ? String(one) : one)).includes(`"${taking}"`);
        const result = await value.call(target, batches, ...rest);
        if (takes) seen.taken = true;
        return result;
      };
    },
  });
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === "journal") return journal;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store, seen };
}

/** A run paused on `loop`, its store faulty once what `taking` names is written. */
async function pausedRun(t, loop, taking, { every = false } = {}) {
  const s = await stores();
  const { store, seen } = faultyAfter(s.runners[0], taking, every);
  const events = [];
  const runner = startRunner({ store, createLoop: loop, name: "r1", ...TIMING, onEvent: (event) => events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
  });
  await queue(s.server, "run-1");
  const at = (states, what) => until(async () => {
    const row = await s.server.runs.get("run-1");
    return states.includes(row.state) && row.runner === null && row;
  }, what, 20_000, async () => JSON.stringify([await s.server.runs.get("run-1"), seen]));
  await at(["parked"], "the run pauses");
  const send = async (command) => (await sendCommand(s.server, "run-1", command)).id;
  /** The run at rest, paused, once `answered`: read once more a while later, so a claim to come shows. */
  const pausedAgain = async (what, answered) => {
    await until(async () => (await at(["parked"], what)) && (await answered()), what, 20_000, async () => JSON.stringify([await s.server.runs.get("run-1"), await s.server.commands("run-1", 0), seen]));
    await new Promise((done) => setTimeout(done, 1_000));
    return at(["parked"], what);
  };
  return { send, pausedAgain, seen, events, server: s.server, store: s.runners[0], row: (id) => commandRow(s.server, "run-1", id), over: () => at(["ended", "failed", "stopped"], "the run goes on to an end") };
}

/** `pausedRun`, then the row `send` writes, to the run's end. */
async function resumed(t, loop, taking, send, options) {
  const run = await pausedRun(t, loop, taking, options);
  const id = await run.send(await send(run));
  const row = await run.over();
  return { ...run, row, command: await run.row(id) };
}

/** A run paused at its cap before its first request; a raise to $5 lets it go on. */
function atItsCap(sent, followUpOf = cap.followUpOf) {
  const CAP = 0.01;
  const script = [{ say: "done" }];
  const spec = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
  return createAdapterLoop(async (claim, run) => ({
    ...(await spec(claim, run)),
    cap: { capUsd: CAP, park: (refusal, capNow = CAP) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf },
    runCap: { capUsd: () => CAP, modelOf: () => SONNET },
  }), { restartLimit: MAX_RESTARTS });
}
const raise = () => ({ kind: "raise", body: { capUsd: 5 } });

const once = (sent) => assert.deepEqual(sent.map((body) => JSON.stringify(body.messages).split("continue the task").length - 1), [1], "one request, its follow-up in it once");

test("a raise is taken and the next write fails: the run goes on by itself, told once", { timeout: 60_000 }, async (t) => {
  const sent = [];
  const { row, command, store, seen, events } = await resumed(t, atItsCap(sent), "agentrun.raise", raise);
  assert.equal(seen.thrown, 1);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.ok(command.takenAt !== null && command.refused === null, JSON.stringify(command));
  once(sent);
  assert.deepEqual((await rootEntries(store, "agentrun.raise")).map((data) => data.capUsd), [5], "one raise");
  assert.equal(events.filter((event) => event.type === "handed-back").length, 1);
});

test("a raise is taken and the loop then throws on its own: the run is tried again and goes on, told once", { timeout: 60_000 }, async (t) => {
  const sent = [];
  let thrown = 0;
  const loop = atItsCap(sent, (usd) => {
    if (thrown++ === 0) throw new Error("the follow-up could not be made");
    return cap.followUpOf(usd);
  });
  const { row } = await resumed(t, loop, undefined, raise);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.ok(thrown > 1);
  once(sent);
});

/** A run paused for the approval of its one call. */
function atItsApproval() {
  const { tools, ran } = suiteTools();
  const sent = [];
  const script = [{ call: "asked", args: { to: "ops@example.com" } }, { say: "done" }];
  return { ran, sent, loop: createAdapterLoop(piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent) }), { restartLimit: MAX_RESTARTS }) };
}
const asks = async (server) => {
  const { epoch, state } = await server.runs.get("run-1");
  const { entries } = await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch, until: 0, from: state }), BACKGROUND_CONTEXT);
  return entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data.callId);
};
const allow = async ({ server }) => ({ kind: "approve", body: { approval: (await asks(server))[0] } });

test("an answer is taken and the next write fails: the run goes on by itself, its call made once", { timeout: 60_000 }, async (t) => {
  const { loop, ran } = atItsApproval();
  const { row, command, seen } = await resumed(t, loop, "agentrun.answer", allow);
  assert.equal(seen.thrown, 1);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.ok(command.takenAt !== null && command.refused === null, JSON.stringify(command));
  assert.equal(ran.asked, 1);
});

test("a raise is taken and every write after it fails: the run ends failed, never paused with nobody to wake it, and costs what it had spent before the raise", { timeout: 60_000 }, async (t) => {
  // A run that paid $0.285 of its $0.30 for a call and paused at the step after it.
  const CAP = 0.3;
  const [sent, asked] = [[], []];
  const script = [{ call: "lookup" }, { say: "done" }];
  const loop = createAdapterLoop(async (claim, run) => {
    const lookup = { name: "lookup", replaySafe: false, run: async () => {
      await run.ledger.paid.admit({ id: "one", name: "search", holdUsd: 0.285, basis: "one search" });
      await run.ledger.paid.settle("one", 0.285);
      return "looked up";
    } };
    return {
      ...(await piAdapterSpec({ script, tools: { lookup }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run)),
      cap: { capUsd: CAP, park: (refusal, capNow = CAP) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => CAP, modelOf: () => SONNET, judged: (request) => void asked.push(request.spentUsd) },
    };
  }, { restartLimit: MAX_RESTARTS });
  const run = await pausedRun(t, loop, "agentrun.raise", { every: true });
  const before = asked.at(-1);
  assert.ok(before >= 0.285 && sent.length === 1, JSON.stringify([asked, sent.length]));
  await run.send(raise());
  const row = await run.over();
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.ok(row.summary, "it says why");
  assert.ok(run.seen.thrown > 1 && run.seen.thrown < 20, `tried again, and not for ever: ${run.seen.thrown}`);
  assert.equal(sent.length, 1, "no request after the raise");
  assert.equal(row.costUsd?.toFixed(9), before.toFixed(9), JSON.stringify(row));
});

test("a raise too small for the step is taken and the next write fails: the run rests at the raised cap with nothing sent, and a larger raise goes on", { timeout: 60_000 }, async (t) => {
  const sent = [];
  const run = await pausedRun(t, atItsCap(sent), "agentrun.raise");
  const id = await run.send({ kind: "raise", body: { capUsd: 0.0101 } });
  const rest = await run.pausedAgain("the run pauses at the raised cap", async () => (await run.row(id)).takenAt !== null);
  assert.equal(run.seen.thrown, 1);
  assert.equal((await run.row(id)).refused, null);
  assert.equal(sent.length, 0, "no request goes out");
  // As without the fault (adapter-pi-cap-raise.test.mjs): the raise answered the first pause, and the step refused under it
  // is a pause of its own, at the raised cap.
  const budgets = await rootEntries(run.store, "agentrun.budget");
  assert.deepEqual(budgets.map(({ pending }) => pending.cap_usd), [0.01, 0.0101]);
  assert.equal(rest.summary, budgets[1].words);
  await run.send(raise());
  assert.equal((await run.over()).state, "ended");
  assert.equal(sent.length, 1);
  assert.equal(JSON.stringify(sent[0].messages).split("raised to $5").length - 1, 1, "told of the larger raise once");
});

test("a message is sent to a run at its cap and a write fails: the run rests at the same pause with nothing sent, and a raise goes on with the message", { timeout: 60_000 }, async (t) => {
  const sent = [];
  const WORDS = "And name the file two.md";
  const run = await pausedRun(t, atItsCap(sent), WORDS);
  const [before] = await rootEntries(run.store, "agentrun.budget");
  await run.send({ kind: "steer", body: { text: WORDS } });
  // A raise that raises nothing brings the run to a claim, which is handed the message too.
  const refused = await run.send({ kind: "raise", body: { capUsd: 0.005 } });
  await until(() => run.seen.thrown === 1, "the write after the message is taken fails", 20_000);
  const rest = await run.pausedAgain("the run rests at its cap", async () => (await run.row(refused)).refused !== null);
  assert.deepEqual([(await rootEntries(run.store, "agentrun.budget")).length, rest.summary, sent.length], [1, before.words, 0], JSON.stringify([rest, run.seen]));
  await run.send(raise());
  assert.equal((await run.over()).state, "ended");
  // The message, then the raise's follow-up, each told once.
  const last = JSON.stringify(sent.at(-1)?.messages);
  assert.deepEqual([WORDS, "continue the task"].map((words) => last.split(words).length - 1), [1, 1], last);
});

// Its row is left untaken for the answer's turn: a message never answers an approval. The first is handed to a claim, whose
// write after it fails; the second wakes nobody.
for (const [whose, more, thrown] of [["a message", {}, 1], ["a message that answers nothing", { answers: false }, 0]]) {
  test(`${whose} is sent while an approval is open${thrown ? " and a write fails" : ""}: the run rests at the same approval, its call not made, and the answer goes on`, { timeout: 60_000 }, async (t) => {
    const { loop, ran, sent } = atItsApproval();
    const WORDS = "And name the file two.md";
    const run = await pausedRun(t, loop, WORDS);
    const [ask] = await asks(run.server);
    const { summary } = await run.server.runs.get("run-1");
    const requests = sent.length;
    const id = await run.send({ kind: "steer", body: { text: WORDS, ...more } });
    const from = Date.now();
    const rest = await run.pausedAgain("the run rests at its approval", async () => (await run.row(id)).takenAt !== null || Date.now() - from > 2_000);
    assert.deepEqual([ran.asked, sent.length, [...new Set(await asks(run.server))]], [0, requests, [ask]], JSON.stringify([await run.row(id), run.seen]));
    assert.deepEqual([run.seen.thrown, (await run.row(id)).takenAt, rest.summary], [thrown, null, summary]);
    await run.send(await allow(run));
    assert.equal((await run.over()).state, "ended");
    assert.equal(ran.asked, 1);
    await until(async () => (await run.row(id)).takenAt !== null, "the message is taken", 20_000);
    assert.equal((await run.row(id)).refused, null);
  });
}
