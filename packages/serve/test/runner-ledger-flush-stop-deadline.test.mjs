// The claim's ledger flush in a runner's close (run-child-host.ts heldFor, LoopDeps.stopBy). A cut release books what it
// could not let go within the release's margin, and the claim's release then waits for its ledger's writes. In a close
// both share one deadline, the end of the close's window (stopBy), past which the claim is no longer renewed: the flush
// waits until then, never past it, however much of the margin the cut's booking took. A write that cannot land by then
// is said on the claim's log, and the next claim counts its step at its hold. With nothing pending the flush adds no
// wait, and outside a close it keeps its margin. Real ledgers, real store (SQLite, and Postgres with
// AGENTRUN_TEST_PG_URL).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { ProcessClose } from "../dist/runner/process-close.js";
import { runnerReserveMs } from "../dist/runner/runner.js";
import { RELEASE_MARGIN_MS } from "../dist/runner/loop-contract.js";
import { queued, storeOn } from "./store-helpers.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");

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

test("the close's stop gives the claim's ledger flush the end of its window, the deadline a cut release's booking shares", () => {
  const close = new ProcessClose();
  assert.equal(close.stopBy, undefined, "none before the stop begins");
  close.begin();
  const stopBy = close.beginStop(1_000, 2_000, LEASE_MS, 5_000, 30_000, 5_000);
  assert.equal(close.stopBy, stopBy);
  assert.equal(close.releaseBy, stopBy - runnerReserveMs(5_000, 5_000), "the release is still cut its reserve before it");
});

test("a claim's loop hands its release the close's end when its runner closes, and the release's margin always", () => {
  const stopBy = () => 1_234;
  assert.deepEqual(host.claimFlushBounds({ releaseMarginMs: 2_000, stopBy }), { ledgerFlushMs: 2_000, ledgerFlushBy: stopBy });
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
  let stopBy;
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: 10 * HANG_MS, ledgerFlushBy: () => stopBy });
  await settleUnknown(side.ledger);
  await gate.reached;
  const LEFT_MS = 300;
  stopBy = Date.now() + LEFT_MS;
  await guarded(side.release(), "the release");
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.ok(boundOf(unflushed(lines)[0]) <= LEFT_MS, `waited what was left of the window, not the margin: ${unflushed(lines)[0]}`);
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  assert.equal(await runnerLedger(store, next, 40).spentUsd(), HOLD, "the unsettled step is counted at its hold, never at $0");
});

test("in a close, a write slower than the release's margin that lands inside the window is waited for: the next claim reads it", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store);
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const MARGIN_MS = 20;
  const stopBy = Date.now() + 10 * HANG_MS;
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: MARGIN_MS, ledgerFlushBy: () => stopBy });
  await settleUnknown(side.ledger);
  await gate.reached;
  const released = side.release();
  let done = false;
  void released.then(() => (done = true));
  // Past the margin, the release still waits for the write.
  await new Promise((resolve) => setTimeout(resolve, 10 * MARGIN_MS));
  assert.equal(done, false, "the release waits for the write past the margin, inside the window");
  gate.open();
  await guarded(released, "the release");
  assert.deepEqual(unflushed(lines), [], lines.join("\n"));
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  assert.ok((await store.settings.get(runnerLedgerKey(RUN))).awaiting?.[A], "A awaits its report on the row the next claim reads");
  assert.equal(await runnerLedger(store, next, 40).spentUsd(), HOLD, "the step's settle landed before the run was given back");
});

test("in a close, a release with nothing pending is not held toward the window's end", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const side = claimSide(t, store, first, lines, { ledgerFlushBy: () => Date.now() + 100 * HANG_MS });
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
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: MARGIN_MS, ledgerFlushBy: () => undefined });
  await settleUnknown(side.ledger);
  await gate.reached;
  await guarded(side.release(), "the release");
  assert.equal(unflushed(lines).length, 1, lines.join("\n"));
  assert.equal(boundOf(unflushed(lines)[0]), MARGIN_MS);
});
