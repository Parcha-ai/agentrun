// The claim's ledger flush in a runner's close (run-child-host.ts heldFor, LoopDeps.stopLeftMs). A cut release books what it
// could not let go within the release's margin, and the claim's release then waits for its ledger's writes. In a close
// both share one deadline, the end of the close's window (stopBy), past which the claim is no longer renewed: the flush
// keeps its margin but ends there, never past it, however much of the margin the cut's booking took. A write that cannot
// land by then is said on the claim's log, and the next claim counts its step at its hold. Never longer than its margin:
// a release early in the close leaves the rest of the window to the claim's hand-back. With nothing pending the flush
// adds no wait, and outside a close it keeps its margin. What is left of the window is read on the monotonic clock the
// runner's own wait for its end runs on, so a wall clock stepped forward ends neither early. Real ledgers, real store
// (SQLite, and Postgres with AGENTRUN_TEST_PG_URL).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { monotonicAt, ProcessClose } from "../dist/runner/process-close.js";
import { runnerReserveMs } from "../dist/runner/runner.js";
import { RELEASE_MARGIN_MS } from "../dist/runner/loop-contract.js";
import { agentWithRevision, queued, storeOn } from "./store-helpers.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { launchBody } = await import("../dist/run-launch.js");

const RUN = "run-1";
const A = "source-receipt";
const LEASE_MS = 60_000;
const HOLD = 2.6;
/** A hang guard: a release that waits past it waited with no bound. */
const HANG_MS = 20_000;

/** `store` with the ledger's write that carries receipt A held until `gate.open()`: every other call as it is. */
function gatedStore(store) {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  let asked;
  const reached = new Promise((resolve) => (asked = resolve));
  const carriesA = (value) => typeof value === "object" && value !== null && value.awaiting?.[A] !== undefined;
  // The row is the third argument of a replaceIf (key, stored, row, claim) and the second of a putIfAbsent (key, row, ...).
  const hold = (fn, at) => async (...args) => {
    if (args[0] === runnerLedgerKey(RUN) && carriesA(args[at])) {
      asked();
      await opened;
    }
    return fn(...args);
  };
  const settings = new Proxy(store.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const bound = value.bind(target);
      return key === "replaceIf" ? hold(bound, 2) : key === "putIfAbsent" ? hold(bound, 1) : bound;
    },
  });
  const gated = new Proxy(store, {
    get(target, key) {
      if (key === "settings") return settings;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { gated, gate: { open: () => open(), reached } };
}

/** A runner's claim side of run RUN (heldFor) over `store`, its ledger's lines in `lines`. */
function claimSide(t, store, claim, lines, more = {}) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ledger-stop-flush-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const deps = { store, sealKey: randomBytes(32), env: {}, data };
  const reads = { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { input: { content: "Work." }, maxCostUsd: 40 }, revision: { kind: "agentic", body: {} }, claimed: {}, ...more };
  return host.heldFor(deps, reads, heldRedactor((text) => text), (line) => lines.push(line));
}

/** Step A admitted at HOLD on `ledger`, then settled with no figure and its receipt awaiting its report. */
async function settleUnknown(ledger) {
  const paid = ledger.over(undefined);
  await paid.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
  await paid.settle(A, null, { awaitingCharge: { key: A } });
}

/** `promise`, or a failure once HANG_MS passed. */
async function guarded(promise, what) {
  let timer;
  const hang = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: still waiting after ${HANG_MS} ms`)), HANG_MS)));
  try {
    return await Promise.race([promise, hang]);
  } finally {
    clearTimeout(timer);
  }
}

const unflushed = (lines) => lines.filter((line) => line.includes("event=runner_ledger_unflushed"));
const boundOf = (line) => Number(/bound_ms=(\d+)/.exec(line)?.[1]);

test("the close's stop gives the claim's ledger flush what is left of its window, on a clock no wall-clock step moves", (t) => {
  let mono = 50_000;
  const close = new ProcessClose(() => mono);
  assert.equal(close.stopLeftMs(), undefined, "none before the stop begins");
  close.begin();
  t.mock.method(Date, "now", () => 7_000);
  const stopBy = close.beginStop(1_000, 2_000, LEASE_MS, 5_000, 30_000, 5_000);
  assert.equal(close.stopLeftMs(), stopBy - 7_000);
  assert.equal(close.releaseBy, stopBy - runnerReserveMs(5_000, 5_000), "the release is still cut its reserve before it");
  mono += 100;
  Date.now.mock.mockImplementation(() => 7_000 + 60_000);
  assert.equal(close.stopLeftMs(), stopBy - 7_000 - 100, "the monotonic time passed counts; the wall clock's step does not");
});

// The loops' release is cut its reserve before the window's end (releaseBy), on the same monotonic window: read onto
// the wall clock as it reads each time, so the cut stays the same time before the runner's wait for that end, whatever
// a wall-clock step does after the stop began. With no step it is the fixed cut.
for (const [stepMs, words] of [[-60_000, "back 60 s"], [0, "not at all"], [2_000, "forward 2 s"], [8_000, "forward 8 s"]]) {
  test(`the close's release cut, read with the wall clock stepped ${words} after the stop began, stays its reserve before the window's end`, (t) => {
    let mono = 50_000;
    const close = new ProcessClose(() => mono);
    assert.equal(close.releaseByNow(), undefined, "none before the stop begins");
    close.begin();
    t.mock.method(Date, "now", () => 7_000);
    const stopBy = close.beginStop(1_000, 2_000, LEASE_MS, 5_000, 30_000, 5_000);
    const reserve = runnerReserveMs(5_000, 5_000);
    assert.equal(close.releaseByNow(), close.releaseBy, "unstepped, the fixed cut");
    mono += 100;
    Date.now.mock.mockImplementation(() => 7_000 + 100 + stepMs);
    assert.equal(close.releaseByNow() - Date.now(), stopBy - reserve - 7_000 - 100, "what is left before the cut counts the monotonic time passed alone");
    assert.equal(close.stopLeftMs() - (close.releaseByNow() - Date.now()), reserve, "the cut stays its reserve before the window's end");
    if (stepMs === 0) assert.equal(close.releaseByNow(), close.releaseBy, "and with no step, at the same instant as the fixed cut");
  });
}

test("a run's process keeps its runner's release cut on its own monotonic clock from when it was said", (t) => {
  let mono = 10_000;
  t.mock.method(Date, "now", () => 1_000_000);
  const releaseBy = monotonicAt(1_005_000, () => mono);
  assert.equal(releaseBy(), 1_005_000, "said and read at once: as said");
  mono += 300;
  Date.now.mock.mockImplementation(() => 1_000_300 - 60_000);
  assert.equal(releaseBy() - Date.now(), 4_700, "a wall clock stepped back: the cut is still 4.7 s away");
  Date.now.mock.mockImplementation(() => 1_000_300 + 2_000);
  assert.equal(releaseBy() - Date.now(), 4_700, "stepped forward: still 4.7 s away");
});

// The close's cut said to a run's process still starting (run-child-host.ts closing, sayClosing): read as it is said,
// since the process keeps it on its own monotonic clock from then (monotonicAt). A wall clock stepped while the process
// starts leaves what the process is told the same time before the window's end; read as the close began, a step back
// would leave the process's cut past its runner's kill.
for (const [stepMs, words] of [[-8_000, "back 8 s"], [0, "not at all"], [2_000, "forward 2 s"]]) {
  test(`the close's cut said to a run's process that came up with the wall clock stepped ${words} is the cut as read when said`, async (t) => {
    let mono = 50_000;
    const close = new ProcessClose(() => mono);
    close.begin();
    t.mock.method(Date, "now", () => 7_000);
    const stopBy = close.beginStop(1_000, 2_000, LEASE_MS, 5_000, 30_000, 5_000);
    const reserve = runnerReserveMs(5_000, 5_000);
    const up = Promise.withResolvers();
    const said = [];
    const saying = host.sayClosing(up.promise, () => close.releaseByNow(), (by) => said.push({ by, now: Date.now(), read: close.releaseByNow() }));
    await Promise.resolve();
    assert.deepEqual(said, [], "nothing is said before the process is up");
    mono += 100;
    Date.now.mock.mockImplementation(() => 7_000 + 100 + stepMs);
    up.resolve();
    await saying;
    assert.equal(said.length, 1);
    assert.equal(said[0].by, said[0].read, "the cut as read when it is said");
    assert.equal(said[0].by - said[0].now, stopBy - reserve - 7_000 - 100, "what is left before the cut counts the monotonic time passed alone");
    if (stepMs === 0) assert.equal(said[0].by, close.releaseBy, "with no step, the fixed cut");
  });
}

test("a claim's loop hands its release the close's end when its runner closes, and the release's margin always", () => {
  const stopLeftMs = () => 1_234;
  assert.deepEqual(host.claimFlushBounds({ releaseMarginMs: 2_000, stopLeftMs }), { ledgerFlushMs: 2_000, ledgerFlushLeftMs: stopLeftMs });
  assert.deepEqual(host.claimFlushBounds({}), { ledgerFlushMs: RELEASE_MARGIN_MS }, "no close's end: the margin alone");
});

// The cut's booking took most of the release's margin: what is left of the close's window is far less than a fixed
// margin from the flush's start, which would run past the window's end.
test("in a close, a write that cannot land by the window's end holds the release no later than that end: said with what was left, and the next claim counts the step at its hold", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  let stopAt;
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: 10 * HANG_MS, ledgerFlushLeftMs: () => (stopAt === undefined ? undefined : stopAt - performance.now()) });
  await settleUnknown(side.ledger);
  await gate.reached;
  const LEFT_MS = 300;
  stopAt = performance.now() + LEFT_MS;
  await guarded(side.release(), "the release");
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.ok(boundOf(unflushed(lines)[0]) <= LEFT_MS, `waited what was left of the window, not the margin: ${unflushed(lines)[0]}`);
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  assert.equal(await runnerLedger(store, next, 40).spentUsd(), HOLD, "the unsettled step is counted at its hold, never at $0");
});

// A release that comes early in the close (no cut, the window's end far off) leaves the rest of the window to the claim's
// hand-back after its flush (runner.ts close gives up the claims at stopBy): its flush keeps the release's margin, never
// waiting toward the window's end.
test("in a close, a release with the window's end still far off waits no longer than the release's margin for a write that never answers", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const MARGIN_MS = 50;
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: MARGIN_MS, ledgerFlushLeftMs: () => 100 * HANG_MS });
  await settleUnknown(side.ledger);
  await gate.reached;
  await guarded(side.release(), "the release");
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.equal(boundOf(unflushed(lines)[0]), MARGIN_MS, "the margin, not the window's rest");
});

test("in a close, a release with nothing pending is not held toward the window's end", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const side = claimSide(t, store, first, lines, { ledgerFlushLeftMs: () => 100 * HANG_MS });
  await settleUnknown(side.ledger);
  assert.equal(await side.ledger.flush(LEASE_MS), true, "every write has landed");
  await guarded(side.release(), "the release");
  assert.deepEqual(unflushed(lines), [], lines.join("\n"));
});

test("outside a close (no window's end yet), the claim's flush keeps the release's margin", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const MARGIN_MS = 50;
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: MARGIN_MS, ledgerFlushLeftMs: () => undefined });
  await settleUnknown(side.ledger);
  await gate.reached;
  await guarded(side.release(), "the release");
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.equal(boundOf(unflushed(lines)[0]), MARGIN_MS);
});

/** A run's process that asks for its computer (whose start settles a paid step on the runner's ledger), then hands its
 *  run back, as one its runner's close stopped does: its claim's release (run-child-host.ts childLoop) follows. */
const HANDS_BACK = `
  import { Socket } from "node:net";
  import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
  const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
  channel.expose("loop", async (method) => {
    if (method !== "start") return;
    await channel.call("held", "computer", [{ hadComputer: async () => false }]);
    return { state: "interrupted" };
  });
`;

// The same bound through the claim's loop as a runner builds it (childLoops, its LoopDeps carrying the close's stopBy as
// runner.ts wires it from its ProcessClose), with a real process of the run's own: the loop hands its claim's release the
// close's end, so a write that cannot land holds the release no later than that end. The release's margin here is far
// past the window and the default margin, so a loop that handed its release the margin alone waits one or the other.
test("in a runner's close, a run's process's claim is released by the close's end, never its margin, for a write that cannot land", { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi", maxCostUsd: 40 }) });
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const MARGIN_MS = 9_876;
  const WINDOW_MS = 300;
  assert.ok(WINDOW_MS < RELEASE_MARGIN_MS && RELEASE_MARGIN_MS < MARGIN_MS);
  const close = new ProcessClose();
  let stopBy;
  // The claim's computer: its start settles step A with no figure, its receipt awaiting its report, and once that write is
  // asked (and held for good) the runner's close begins with WINDOW_MS left of its window (its claim's lease nearly run).
  const computerForClaim = async (_claim, _store, computerDeps) => {
    const paid = computerDeps.compute.ledger.paid;
    await paid.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
    await paid.settle(A, null, { awaitingCharge: { key: A } });
    await gate.reached;
    const now = Date.now(), STOP_MARGIN_MS = 5_000;
    close.begin();
    stopBy = close.beginStop(now - 3_600_000, now - LEASE_MS + STOP_MARGIN_MS + WINDOW_MS, LEASE_MS, STOP_MARGIN_MS, 30_000, MARGIN_MS);
    assert.equal(stopBy, now + WINDOW_MS);
    return { release: async () => undefined };
  };
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const deps = { store: gated, data, sealKey: randomBytes(32), env: {}, computerForClaim };
  const argv = [process.execPath, "--input-type=module", "-e", HANDS_BACK];
  const loop = host.childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: (line) => lines.push(line), argv })({
    signal: t.signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
    releaseMarginMs: MARGIN_MS, stopLeftMs: () => close.stopLeftMs(),
  });
  const end = await guarded(loop.start(first), "the claim's loop");
  assert.equal(end.state, "interrupted", "handed back");
  assert.notEqual(stopBy, undefined, "the close began");
  assert.ok(unflushed(lines).length >= 1, lines.join("\n"));
  for (const line of unflushed(lines)) assert.ok(boundOf(line) <= WINDOW_MS, `waited what was left of the window, not a margin: ${line}`);
  assert.equal((await store.settings.get(runnerLedgerKey(RUN)))?.awaiting?.[A], undefined, "the held write never landed");
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  assert.equal(await runnerLedger(store, next, 40).spentUsd(), HOLD, "the unsettled step is counted at its hold, never at $0");
});

/** A claim's loop deps in a runner's close, as runner.ts wires them from its ProcessClose: the release's margin, and what
 *  is left of the close's window. */
const closingDeps = (close, releaseMarginMs) => ({ releaseMarginMs, stopLeftMs: () => close.stopLeftMs() });

// The runner waits for the close's window to end on a timer armed when the stop begins, which a step of the wall clock
// after it (an NTP step) never moves: the claim's flush reads what is left of the window on the same clock, so the step
// neither ends the flush at once nor lets the claim be handed back over a write still in flight.
test("in a close, a wall clock stepped forward after the stop begins does not cut the claim's flush short", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const MARGIN_MS = 400;
  const WINDOW_MS = 10_000;
  const close = new ProcessClose();
  close.begin();
  const now = Date.now(), STOP_MARGIN_MS = 5_000;
  close.beginStop(now - 3_600_000, now - LEASE_MS + STOP_MARGIN_MS + WINDOW_MS, LEASE_MS, STOP_MARGIN_MS, 30_000, MARGIN_MS);
  const lines = [];
  const side = claimSide(t, gated, first, lines, host.claimFlushBounds(closingDeps(close, MARGIN_MS)));
  await settleUnknown(side.ledger);
  await gate.reached;
  const wall = Date.now.bind(Date);
  t.mock.method(Date, "now", () => wall() + 60_000);
  await guarded(side.release(), "the release");
  t.mock.restoreAll();
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.equal(boundOf(unflushed(lines)[0]), MARGIN_MS, "the margin, the window's rest still past it: the step cut nothing");
});
