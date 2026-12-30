// pi through the adapter, parked at its cap and raised, its runner lost before the raise's follow-up turn is done: the
// next claim sends the follow-up once and the run ends with it answered. Mirrors serve cap-raise.test.mjs:201 ("a raise
// taken, then the server killed before its follow-up went: the next server sends it, once, and the run completes") and
// :368 ("a raise whose follow-up's process came up, then its server was killed before the follow-up went: the next server
// sends it to that process, once").
//
// The first runner's journal stops at a named write and never returns from it, so the loss lands at that exact point:
// (a) the follow-up's submission, after the raise entry's commit took the row and resumed the pause; (b) the first
// commit after that submission landed (the follow-up's request record, before the request leaves). The runner is then
// killed and a second one claims the run once the stores' clock is moved past the first's claim.
//
// Every runner holds a lease no stall of a loaded machine outlasts (STEADY): the first runner loses the run by the test's
// kill alone. On a short real lease a stall between a request's record and its send lost the first runner its own claim;
// it took the run again and booked that request cut (its record landed, so it may have left), then sent it once more:
// a second cut booking, and on a cap's records a second hold, that these cases would read as the property failing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, quiet, rootEntries, SONNET, sleep, STEADY } from "./adapter-pi-cap-support.mjs";

after(closeOpenSessions);
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");

const CAP = 0.01;
const RAISED = 5;
const FOLLOW_UP = cap.followUpOf(RAISED).text;
/** Whether `row` rests in `state`: let go by its runner, or, parked, with its claim run out before its runner let it go.
 *  The store claims a parked run either way (sqlite store.ts: parked AND (runner IS NULL OR claimed_until < now)), so a
 *  raise still wakes it. */
const resting = (row, state) => row.state === state && (row.runner === null || (state === "parked" && typeof row.claimedUntil === "number" && row.claimedUntil < Date.now()));
const isFollowUp = (write) => write.type === "submission" && String(write.value?.requestId ?? "").startsWith("agentrun:raise:");

/** The server's store and two runners' stores in `dir`, all on one clock: real time plus `clock.skewMs`, so a case runs
 *  a killed runner's claim out by moving the stores' now past its until (`runOut`), never by waiting on a real lease. */
async function openStores(dir) {
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const stores = [await openSqliteStore({ dataDir: dir, role: "runner", now }), await openSqliteStore({ dataDir: dir, role: "runner", now })];
  return { server, stores, runOut: () => void (clock.skewMs += STEADY.leaseMs * 2) };
}

/** `promise`, or a failure naming `what` once `ms` pass: a wait on an event that never comes fails here, not at the
 *  suite's timeout. */
async function within(promise, what, ms = 20_000) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`not within ${ms} ms: ${what}`)), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `journal` whose commits stop for good at `point`: "submission" stops the follow-up's own commit, "after" every commit
 *  once that one landed. `stopped` resolves when it stops; `release()` lets the held commit fail, at the test's end. */
function stoppingAt(point) {
  let said = () => {};
  const stopped = new Promise((resolve) => (said = resolve));
  let fail = () => {};
  const held = new Promise((_, reject) => (fail = reject));
  held.catch(() => undefined);
  let landed = false;
  const wrap = (journal) =>
    new Proxy(journal, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
        return async (batches, receive, context) => {
          const followUp = batches.some((batch) => batch.some(isFollowUp));
          if ((point === "submission" && followUp) || (point === "after" && landed)) {
            said();
            return held;
          }
          const result = await value.call(target, batches, receive, context);
          if (followUp) landed = true;
          return result;
        };
      },
    });
  return { wrap, stopped, release: () => fail(new Error("the test ended")) };
}

/** `move`: the run's cap is split and the shared budget is spent, and a move of the unused allowance wakes it, its cap as
 *  it was. `meanwhile(server)`: what lands between the first runner's loss and the next claim. */
const SPLIT = { capUsd: 1.0001, allowances: [{ provider: "anthropic", usd: 0.0001 }, { provider: "openai", usd: 1 }] };
async function crashedRaise(t, point, { short = false, move = false, meanwhile } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-raise-crash-"));
  const { server, stores, runOut } = await openStores(dir);
  const runners = [];
  const stop = stoppingAt(point);
  t.after(async () => {
    stop.release();
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Raise crash" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  let capUsd = move ? SPLIT.capUsd : CAP;
  const sent = [];
  const script = [{ say: "done" }];
  const spec = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
  const runCap = { get capUsd() { return capUsd; }, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const loop = createAdapterLoop(async (claim, run) => ({
    ...(await spec(claim, run)),
    cap: runCap,
    runCap: move ? { capUsd: () => capUsd, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances: () => SPLIT.allowances } : { capUsd: () => capUsd, modelOf: () => SONNET },
  }), { restartLimit: MAX_RESTARTS });
  // The first runner's journal stops at the point; the second's is the store's own.
  const first = (deps) => loop({ ...deps, journal: (claim) => stop.wrap(deps.journal(claim)) });
  runners.push(startRunner({ store: stores[0], createLoop: first, name: "runner-a", ...STEADY }));
  const settled = async (state, ms = 20_000) => {
    const from = Date.now();
    for (;;) {
      const row = await server.runs.get("run-1");
      if (resting(row, state)) return row;
      // A final state other than the one waited for fails at once; the one waited for waits for its release too.
      if ((row.state !== state && ["ended", "stopped", "failed"].includes(row.state)) || Date.now() - from > ms) throw new Error(`not ${state} within ${ms} ms: ${JSON.stringify(row)}; ${sent.length} requests sent`);
      await sleep(20);
    }
  };
  await settled("parked");
  assert.equal(sent.length, 0, "the refused request never reached the provider");
  // `short`: above the cap, below the request's least cap: it resumes the run, and the follow-up's request is refused.
  const [budget] = await rootEntries(stores[0], "agentrun.budget");
  const to = short ? Number(((CAP + budget.pending.least_cap_usd) / 2).toFixed(6)) : RAISED;
  if (!move) capUsd = to;
  const raise = await sendCommand(server, "run-1", move ? { kind: "move", body: { id: "m-1", from: "openai", usd: 1 } } : { kind: "raise", body: { capUsd: to } });
  await within(stop.stopped, `the first runner's journal to stop at ${point}`);
  // The run moves from the first runner to the second by the first's loss alone: killed, its claim run out on the
  // stores' clock. A claim lost while its follow-up's request was out would have that request sent once more by the
  // claim that took it (the lost one booked cut): that path is its own case below, forced, never left to the clock.
  runners[0].kill();
  await meanwhile?.(server);
  runOut();
  runners.push(startRunner({ store: stores[1], createLoop: loop, name: "runner-b", ...STEADY }));
  const row = await settled(short ? "parked" : "ended").catch(async (error) => {
    throw new Error(`${error.message}; raises ${JSON.stringify(await rootEntries(stores[1], "agentrun.raise"))}`);
  });
  return { row, sent, server, raise, to, store: stores[1] };
}

const followUpsIn = (body) => JSON.stringify(body.messages ?? []).split(FOLLOW_UP).length - 1;

for (const [point, words] of [["submission", "before its follow-up's submission landed"], ["after", "after its follow-up's submission landed, before that turn's request left"]]) {
  test(`a raised run whose runner is lost ${words}: the next claim sends the follow-up once, and the run ends with it answered`, async (t) => {
    const w = await crashedRaise(t, point);
    assert.equal(w.row.summary, null, `ended with no words: ${JSON.stringify(w.row)}`);
    const followUps = w.sent.filter((body) => followUpsIn(body) > 0);
    assert.equal(followUps.length, 1, `one follow-up request reached the provider: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
    assert.equal(followUpsIn(followUps[0]), 1, `the follow-up is in the conversation once: ${JSON.stringify(followUps[0].messages)}`);
    const taken = (await w.server.commands("run-1", w.raise.id - 1)).find((command) => command.id === w.raise.id);
    assert.ok(taken.takenAt !== null && taken.refused === null, `the raise row is taken, not refused: ${JSON.stringify(taken)}`);
    const raises = await rootEntries(w.store, "agentrun.raise");
    assert.deepEqual(raises.map((data) => [data.capUsd, data.takes]), [[RAISED, [w.raise.id]]], "one raise entry, never a second");
  });
}

// The same loss with a move of the run's budgets in the raise's place, and with a raise landing before the next claim.
for (const [point, raised] of [["submission", false], ["after", false], ["submission", true]]) {
  test(`a move taken whose runner is lost at the follow-up's ${point}${raised ? ", a raise landing before the next claim" : ""}: moved once, told once, and the run ends`, async (t) => {
    const to = 1.5;
    const w = await crashedRaise(t, point, { move: true, ...(raised ? { meanwhile: (server) => sendCommand(server, "run-1", { kind: "raise", body: { capUsd: to } }) } : {}) });
    const told = w.sent.map((body) => JSON.stringify(body.messages ?? []).split("continue the task").length - 1);
    assert.deepEqual(told, [1], `one request, the run told once: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
    const raises = await rootEntries(w.store, "agentrun.raise");
    assert.deepEqual(raises.map((data) => [data.capUsd, data.moves]), [[SPLIT.capUsd, [{ id: "m-1", from: "openai", usd: 1 }]], ...(raised ? [[to, undefined]] : [])]);
    assert.deepEqual(raises[0].allowances, [{ provider: "anthropic", usd: 0.0001 }, { provider: "openai", usd: 0 }]);
  });
}

// A follow-up whose request is out when its runner is lost: that request may have been billed, so it is booked cut (its
// hold and its bound) and the next claim sends the follow-up's request again. Two requests reach the provider, both on
// the run's books, and the follow-up is in the conversation once. Forced by events: the provider holds the first
// follow-up request until the first runner is gone and the second has sent its own.
test("a raised run whose runner is lost while its follow-up's request is out: that request is booked cut, the next claim sends it once more, and the run ends", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-adapter-raise-lost-request-"));
  const { server, stores, runOut } = await openStores(dir);
  const runners = [];
  let release = () => {};
  const held = new Promise((resolve) => (release = resolve));
  t.after(async () => {
    release();
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Raise lost request" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  let capUsd = CAP;
  const sent = [];
  const script = [{ say: "done" }];
  const origin = scriptedOrigin(script, sent);
  let followUpOut = () => {};
  const out = new Promise((resolve) => (followUpOut = resolve));
  let first = true;
  // The provider: the first follow-up request is held (its runner is lost meanwhile), every other answered at once.
  const fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (first && followUpsIn(body) > 0) {
      first = false;
      sent.push(body);
      followUpOut();
      await held;
      throw new Error("the provider's connection went with its runner");
    }
    return origin(url, init);
  };
  const spec = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch });
  const parkRule = { get capUsd() { return capUsd; }, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), cap: parkRule, runCap: { capUsd: () => capUsd, modelOf: () => SONNET } }), { restartLimit: MAX_RESTARTS });
  runners.push(startRunner({ store: stores[0], createLoop: loop, name: "runner-a", ...STEADY }));
  const settled = async (state, ms = 20_000) => {
    const from = Date.now();
    for (;;) {
      const row = await server.runs.get("run-1");
      if (resting(row, state)) return row;
      if ((row.state !== state && ["ended", "stopped", "failed"].includes(row.state)) || Date.now() - from > ms) throw new Error(`not ${state} within ${ms} ms: ${JSON.stringify(row)}; ${sent.length} requests sent`);
      await sleep(20);
    }
  };
  await settled("parked");
  capUsd = RAISED;
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: RAISED } });
  // The first runner's follow-up request is out (held at the provider): the runner is lost there, by the kill alone.
  await within(out, "the first runner's follow-up request to reach the provider");
  runners[0].kill();
  runOut();
  runners.push(startRunner({ store: stores[1], createLoop: loop, name: "runner-b", ...STEADY }));
  // The first runner is gone but alive in-process (kill stops nothing): its request answers only once the second runner
  // holds the run, so whatever it books then is a stale claim's, which the store's fence refuses (the claim's epoch, in the
  // booking's own transaction). The lost request is booked once, by the claim that holds the run.
  for (const from = Date.now(); (await server.runs.get("run-1")).runner !== "runner-b"; await sleep(20)) {
    if (Date.now() - from > 20_000) throw new Error("the second runner did not take the run within 20 s");
  }
  release();
  const row = await settled("ended");
  assert.equal(row.summary, null, `ended with no words: ${JSON.stringify(row)}`);
  const followUps = sent.filter((body) => followUpsIn(body) > 0);
  assert.equal(followUps.length, 2, `the lost request and the next claim's, no more: ${JSON.stringify(sent.map((body) => body.messages))}`);
  for (const body of followUps) assert.equal(followUpsIn(body), 1, `the follow-up is in the conversation once: ${JSON.stringify(body.messages)}`);
  // On the run's books: the lost request booked cut, at its hold (its worst case), beside the one that was answered.
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const now = await stores[1].runs.get("run-1");
  const reader = await Harness.open(stores[1].journal({ runId: "run-1", runner: "test-reader", epoch: now.epoch, until: 0, from: now.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const records = await journalSessions(reader, ctx, stores[1]).read("root");
    const turns = records.filter((r) => r.kind === "runner.turn").map((r) => r.data);
    assert.equal(turns.filter((data) => data.cut === true).length, 1, `the lost request booked cut: ${JSON.stringify(records.map((r) => [r.kind, r.data]))}`);
    assert.equal(records.filter((r) => r.kind === "runner.request").length, turns.length, `every request booked: ${JSON.stringify(records.map((r) => [r.kind, r.data]))}`);
  } finally {
    await reader.close(ctx);
  }
});

// Mirrors kernel-cap-park "a parked run's next step stays refused until the cap is raised, then goes", across a lost
// runner: the run's end is the follow-up turn's, never the first input's.
test("a raise short of the need whose runner is lost after its follow-up's submission landed: the next claim's follow-up is refused, and the run parks again with a fresh pending budget, never ended", async (t) => {
  const w = await crashedRaise(t, "after", { short: true });
  assert.equal(w.sent.length, 0, `no request reached the provider: ${JSON.stringify(w.sent.map((body) => body.messages))}`);
  const budgets = await rootEntries(w.store, "agentrun.budget");
  assert.equal(budgets.length, 2, `parked again on a fresh budget: ${JSON.stringify(budgets)}`);
  assert.ok(budgets[1].pending.cap_usd === w.to, `the fresh budget is at the raised cap ${w.to}: ${JSON.stringify(budgets[1].pending)}`);
});
