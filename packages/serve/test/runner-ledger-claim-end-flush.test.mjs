// A settle the runner's ledger has not written yet when its claim ends (runner-ledger.ts: a settle's write is never
// waited for by the settle). The claim's release (run-child-host.ts heldFor) waits for the ledger's writes before the
// claim is given back, so the run's next claim reads what the last claim settled: a receipt awaiting its report stays
// awaiting through a release, a park, a hand-back and a reclaim. A run its process ends (ended, stopped, failed) has it
// written before the commit of that end, which releases the claim; no other commit waits. The wait is bounded: a write
// that never answers holds the release no longer than the bound, is said on the claim's log, and the next claim counts
// the step at its hold. A claim already superseded has its write refused, the newer claim's row untouched. Real
// ledgers, real store (SQLite, and Postgres with AGENTRUN_TEST_PG_URL).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { agentWithRevision, queued, storeOn } from "./store-helpers.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { launchBody } = await import("../dist/run-launch.js");

const RUN = "run-1";
const A = "source-receipt";
const LEASE_MS = 60_000;
/** The hold of the step whose receipt awaits its report, in USD, and in the ledger's micro-USD. */
const HOLD = 2.6;
const HOLD_MICROS = 2_600_000;
/** How long a held write waits for the next claim before it goes on its own: the hang guard of a fixed release. */
const GUARD_MS = 200;

/** `store` with the ledger's write that `carries` (receipt A awaiting) held until `gate.open()` (or GUARD_MS after it was asked for,
 *  when `guard`): every other call as it is. */
function gatedStore(store, { guard = true, carries = (value) => value.awaiting?.[A] !== undefined } = {}) {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  let asked;
  const reached = new Promise((resolve) => (asked = resolve));
  const carriesA = (value) => typeof value === "object" && value !== null && carries(value);
  // The row is the third argument of a replaceIf (key, stored, row, claim) and the second of a putIfAbsent (key, row, ...).
  const hold = (fn, at) => async (...args) => {
    if (args[0] === runnerLedgerKey(RUN) && carriesA(args[at])) {
      asked();
      if (guard) setTimeout(open, GUARD_MS).unref?.();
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

/** A runner's claim side of run RUN (heldFor) over `store`, its ledger's lines in `lines`; `computerForClaim`, the claim's
 *  computer when the test asks for one. */
function claimSide(t, store, claim, lines, more = {}, computerForClaim = undefined) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ledger-flush-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const deps = { store, sealKey: randomBytes(32), env: {}, data, ...(computerForClaim ? { computerForClaim } : {}) };
  const reads = { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { input: { content: "Work." }, maxCostUsd: 40 }, revision: { kind: "agentic", body: {} }, claimed: {}, ...more };
  return host.heldFor(deps, reads, heldRedactor((text) => text), (line) => lines.push(line));
}

/** Step A admitted at HOLD on `ledger`, then settled with no figure and its receipt awaiting its report: the last paid step
 *  before the claim ends (a media job whose cost is reported later). */
async function settleUnknown(ledger) {
  const paid = ledger.over(undefined);
  await paid.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
  await paid.settle(A, null, { awaitingCharge: { key: A } });
}

/** The ways a claim gives its run back, each to the run's next claim. */
const GIVE_BACKS = {
  release: async (store, claim) => store.release(claim, { state: "queued" }),
  park: async (store, claim, clock) => store.release(claim, { state: "parked", wakeAt: clock.now }),
  handback: async (store, claim) => store.release(claim, { cut: "retry" }),
  reclaim: async (_store, _claim, clock) => { clock.now += LEASE_MS + 1; },
};

for (const [way, giveBack] of Object.entries(GIVE_BACKS)) {
  test(`a receipt settled as its claim ends still awaits its report on the next claim (${way})`, async (t) => {
    const { store, clock } = await storeOn(t);
    await queued(store, RUN);
    const { gated, gate } = gatedStore(store);
    const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
    const lines = [];
    const side = claimSide(t, gated, first, lines);
    await settleUnknown(side.ledger);
    await gate.reached;
    // The claim's end: its release, then the run given back. The settle's write is still held here.
    await side.release();
    await giveBack(store, first, clock);
    const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
    assert.ok(next, "the run is claimed again");
    // The next claim's first step reads the run's ledger; only then may a write the release left behind go on.
    const ledger = runnerLedger(store, next, 40);
    await ledger.spentUsd();
    gate.open();
    const row = await store.settings.get(runnerLedgerKey(RUN));
    assert.equal(row.epoch, next.epoch);
    assert.deepEqual({ awaiting: row.awaiting?.[A]?.usd, settled: row.settled }, { awaiting: HOLD_MICROS, settled: HOLD_MICROS }, "A awaits its report at its hold");
    assert.deepEqual(lines.filter((line) => /could not write|unflushed/.test(line)), []);
  });
}

test("a computer's time its meter settles as the claim's release lets it go is counted by the next claim", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  // The settle's write, its time counted: held until the next claim has read the ledger (or GUARD_MS).
  const { gated, gate } = gatedStore(store, { carries: (value) => value.settled === 500_000 });
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  // The claim's computer: let go by the release, which books its last stretch on the runner's ledger (compute-cost.ts),
  // owed (never refused) and held only for the stretch, then settled at what it ran.
  const computerForClaim = async (_claim, _store, computerDeps) => ({
    release: async () => {
      const paid = computerDeps.compute.ledger.paid;
      await paid.admit({ id: "stretch-1", name: "computer", basis: "estimate", holdUsd: 1, owed: true, hold: true, chargedBy: "computer" });
      await paid.settle("stretch-1", 0.5);
    },
  });
  const side = claimSide(t, gated, first, lines, {}, computerForClaim);
  await side.held.computer({ hadComputer: async () => false });
  await side.release();
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  const spent = await runnerLedger(store, next, 40).spentUsd();
  gate.open();
  assert.equal(spent, 0.5, "the stretch is counted at what it ran, never given back at $0");
});

/** The journal the run's process commits through, as its claim's channel exposes it (journalTarget), the claim's end
 *  commit flushing `side`'s ledger first as the claim wires it; `then`, when given, is awaited after the flush. */
const processJournal = (store, claim, side, boundMs = LEASE_MS, then = undefined) =>
  host.journalTarget(store.journal(claim), heldRedactor((text) => text), () => undefined, undefined, async () => {
    const flushed = await side.ledger.flush(boundMs);
    await then?.();
    return flushed;
  });

/** `store` that tells (`landed`) when a write of the runner's ledger row records A's reported amount has answered. */
function watchReported(store) {
  let told;
  const landed = new Promise((resolve) => (told = resolve));
  const settings = new Proxy(store.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const bound = value.bind(target);
      if (key !== "replaceIf" && key !== "putIfAbsent") return bound;
      const at = key === "replaceIf" ? 2 : 1;
      return async (...args) => {
        const reported = args[0] === runnerLedgerKey(RUN) && args[at]?.awaiting?.[A]?.reported !== undefined;
        try {
          return await bound(...args);
        } finally {
          if (reported) told();
        }
      };
    },
  });
  const watched = new Proxy(store, {
    get(target, key) {
      if (key === "settings") return settings;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { watched, landed };
}

/** `write` committed through `journal` as one batch; rejects with the store's refusal. */
async function commit(journal, write) {
  const { result } = await journal("commit", [[[write]]]);
  assert.equal(result.kind, "stored", JSON.stringify(result));
}

// A run its process ends itself: the commit that lands the final patch clears the run's runner and moves its epoch, before
// the claim's release runs, so the ledger's last settle is written before that commit, under the claim that made it.
for (const state of ["ended", "stopped", "failed"]) {
  test(`a receipt settled before its run's end commit (${state}) is written under the claim before the commit releases it`, async (t) => {
    const { store } = await storeOn(t);
    await queued(store, RUN);
    const { gated, gate } = gatedStore(store);
    const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
    const lines = [];
    const side = claimSide(t, gated, first, lines);
    const journal = processJournal(store, first, side);
    await commit(journal, { type: "conversation", value: { id: 1 } });
    await settleUnknown(side.ledger);
    await gate.reached;
    const end = await journal("mintId", []);
    await journal("stage", [{ run: { state }, effect: end }]);
    await commit(journal, { type: "entry", value: { id: end, conversationId: 1, kind: "message", end: true } });
    assert.equal((await store.runs.get(RUN)).state, state, "the end landed");
    await side.release();
    const row = await store.settings.get(runnerLedgerKey(RUN));
    assert.equal(row?.epoch, first.epoch, "written under the claim that settled it");
    assert.deepEqual({ awaiting: row?.awaiting?.[A]?.usd, settled: row?.settled }, { awaiting: HOLD_MICROS, settled: HOLD_MICROS }, "A awaits its report at its hold");
    assert.deepEqual(lines.filter((line) => /could not write|unflushed/.test(line)), []);
  });
}

// A hang guard: a commit that waited for the held write would never answer.
test("a commit with no final patch staged does not wait for the ledger's writes", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store, { guard: false });
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const side = claimSide(t, gated, first, []);
  const journal = processJournal(store, first, side);
  await commit(journal, { type: "conversation", value: { id: 1 } });
  await settleUnknown(side.ledger);
  await gate.reached;
  const step = await journal("mintId", []);
  await commit(journal, { type: "entry", value: { id: step, conversationId: 1, kind: "message" } });
  assert.equal((await store.settings.get(runnerLedgerKey(RUN)))?.awaiting, undefined, "the settle's write still held: the commit went on without it");
  gate.open();
  assert.equal(await side.ledger.flush(5_000), true);
});

/** A run's process that ends its run itself, through the channel its runner gives it (run-child-host.ts childLoop): it
 *  asks for its computer, whose start settles a paid step on the runner's ledger, then commits its conversation, stages
 *  its end (`state`) and commits the entry that lands it. */
const SELF_ENDING = (state) => `
  import { Socket } from "node:net";
  import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
  const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
  const commit = async (write) => {
    const { result } = await channel.call("journal", "commit", [[[write]]]);
    if (result.kind !== "stored") throw new Error(JSON.stringify(result));
  };
  channel.expose("loop", async (method) => {
    if (method !== "start") return;
    await channel.call("held", "computer", [{ hadComputer: async () => false }]);
    await commit({ type: "conversation", value: { id: 1 } });
    const end = await channel.call("journal", "mintId", []);
    await channel.call("journal", "stage", [{ run: { state: ${JSON.stringify(state)} }, effect: end }]);
    await commit({ type: "entry", value: { id: end, conversationId: 1, kind: "message", end: true } });
    return { state: ${JSON.stringify(state === "stopped" ? "stopped" : "ended")} };
  });
`;

/** The bound of the end commit's flush in the row below: one no other timer of the claim is armed with, so the flush's
 *  own bound (runner-ledger.ts flush) says the end commit is waiting on it. */
const END_FLUSH_MS = 4_321;

// The same end through a real process of the run's own, as a runner starts it: the end commit it makes waits for the
// runner's ledger on the channel the claim wires, so the settle its computer's start made is written under the claim. The
// settle's write is held until that wait has begun (its bound armed), never by a timer: a commit that did not wait lands
// first, and the write it let go after is refused.
test("a run's process that ends its run with a settle in flight has the settle written under its claim before the end commit", { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi", maxCostUsd: 40 }) });
  const { gated, gate } = gatedStore(store, { guard: false });
  t.after(() => gate.open());
  // A flush armed with END_FLUSH_MS lets the held write go, and says whether the run had ended by then.
  const realSetTimeout = globalThis.setTimeout;
  const endedAtFlush = [];
  const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (ms === END_FLUSH_MS) {
      endedAtFlush.push(store.runs.get(RUN).then((run) => run.state));
      gate.open();
    }
    return realSetTimeout(fn, ms, ...rest);
  });
  t.after(() => timers.mock.restore());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  // The claim's computer: its start settles step A with no figure, its receipt awaiting its report, and answers once the
  // settle's write is asked (and held), so the process's end commit comes while that write is in flight.
  const computerForClaim = async (_claim, _store, computerDeps) => {
    const paid = computerDeps.compute.ledger.paid;
    await paid.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
    await paid.settle(A, null, { awaitingCharge: { key: A } });
    await gate.reached;
    return { release: async () => undefined };
  };
  const lines = [];
  const deps = { store: gated, data, sealKey: randomBytes(32), env: {}, computerForClaim };
  const argv = [process.execPath, "--input-type=module", "-e", SELF_ENDING("ended")];
  const loop = host.childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: (line) => lines.push(line), argv })({
    signal: t.signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text), releaseMarginMs: END_FLUSH_MS,
  });
  assert.deepEqual(await loop.start(first), { state: "ended" });
  assert.equal((await store.runs.get(RUN)).state, "ended", "the end landed");
  assert.deepEqual(await Promise.all(endedAtFlush), ["running"], "one flush waited for the write, before the end landed");
  const row = await store.settings.get(runnerLedgerKey(RUN));
  assert.equal(row?.epoch, first.epoch, "written under the claim that settled it");
  assert.deepEqual({ awaiting: row?.awaiting?.[A]?.usd, settled: row?.settled }, { awaiting: HOLD_MICROS, settled: HOLD_MICROS }, "A awaits its report at its hold");
  assert.deepEqual(lines.filter((line) => /could not write|unflushed/.test(line)), []);
});

/** The bound of the end commit's flush in the amend rows below: one the rows never wait out, and no other timer of theirs
 *  is armed with (the kernel's charge waits are 10 s). */
const AMEND_FLUSH_MS = 8_765;

/** The run's process's paid booking as its cap keeps it (runCap), its tool session's records committed through `journal`
 *  (the claim's journal as its channel exposes it) as entries of a session conversation, as the process's sessions append
 *  them (sessions.ts). A runner.charge append waits for `charge.let` when `charge.held`. With `stored` (the run's
 *  entries as its store keeps them), the session is the one they hold, restored as a process on the run's next claim
 *  restores it. */
async function journalCap(journal, stored = undefined) {
  const memory = memorySessionStore();
  let conversation;
  if (stored) {
    conversation = stored.find((entry) => entry.kind === "agentrun.session.key" && entry.data?.key === TOOL_SESSION).data.conversation;
    const kept = stored.filter((entry) => entry.conversationId === conversation).sort((x, y) => Number(x.id) - Number(y.id));
    await (await memory.open(TOOL_SESSION)).append(kept.map(({ id: _id, conversationId: _conversation, ...record }) => record));
  } else {
    await commit(journal, { type: "conversation", value: { id: 1 } });
    conversation = await journal("mintId", []);
    const { result } = await journal("commit", [[[{ type: "conversation", value: { id: conversation } }, { type: "entry", value: { id: await journal("mintId", []), conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } } }]]]);
    assert.equal(result.kind, "stored");
  }
  const charge = { held: false };
  charge.asked = new Promise((resolve) => (charge.reached = resolve));
  charge.lets = new Promise((resolve) => (charge.let = resolve));
  const sessions = {
    read: memory.read,
    keys: memory.keys,
    async open(key) {
      const writer = await memory.open(key);
      return {
        ...writer,
        async append(records) {
          if (charge.held && records.some((record) => record.kind === "runner.charge")) {
            charge.reached();
            await charge.lets;
          }
          const writes = [];
          for (const record of records) writes.push({ type: "entry", value: { id: await journal("mintId", []), conversationId: conversation, ...record } });
          const { result: stored } = await journal("commit", [[writes]]);
          if (stored.kind !== "stored") throw new Error(`the journal refused the session's records: ${JSON.stringify(stored)}`);
          return writer.append(records);
        },
      };
    },
  };
  const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  return { paid, charge, records: () => memory.read(TOOL_SESSION) };
}

// A report's charge amended while the run's process ends its run: the runner's amend waits on the process, whose charge
// record lands only through its own next commit. The end commit's flush does not wait on that amend (it could be the very
// commit the amend's record waits behind), so neither commit waits for the flush's bound. Nor when the amend begins only
// once that flush waits: queued behind a change, its write held until the flush has armed its bound. That change (a
// receipt remembered on step B) is the runner's row, which the flush waits for, and the process's record of it, which the
// flush does not: that record lands before the end commit or is refused under it, and either way the runner keeps the receipt.
/** Run RUN's process ends the run with A's report's charge amended at `price` in `order` (above); answers what each part
 *  answered. */
async function endWithAmendOpen(t, order, price) {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const queuedAmend = order.endsWith("queued");
  // The queued order's change ahead of the amend: a receipt remembered on open step B, its write held.
  const { gated, gate } = gatedStore(store, { guard: false, carries: (value) => value.open?.B?.receipt !== undefined });
  t.after(() => gate.open());
  // The queued order's flush ends once the amend begins, before the amend's price is written (runner-ledger.ts flush):
  // its end commit waits for that write's answer, so the end lands after the committed amount, as in the other orders,
  // and refuses only its delivery. A hang guard, not a wait the row depends on, bounds it.
  const { watched, landed } = watchReported(gated);
  const reportedAnswered = () => Promise.race([landed, new Promise((resolve) => setTimeout(resolve, GUARD_MS * 25).unref?.())]);
  const side = claimSide(t, queuedAmend ? watched : store, first, lines, { ledgerFlushMs: AMEND_FLUSH_MS });
  const journal = processJournal(store, first, side, AMEND_FLUSH_MS, queuedAmend ? reportedAnswered : undefined);
  const cap = await journalCap(journal);
  const booking = side.ledger.over(cap.paid);
  await booking.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await booking.settle(A, null, { awaitingCharge: { key: A } });
  assert.equal(await side.ledger.flush(5_000), true);
  const end = await journal("mintId", []);
  const endCommit = () => journal("commit", [[[{ type: "entry", value: { id: end, conversationId: 1, kind: "message", end: true } }]]]);
  let amended;
  let ended;
  let remembered;
  if (order === "charge first") {
    await journal("stage", [{ run: { state: "ended" }, effect: end }]);
    amended = await booking.amend(A, price);
    assert.equal((await store.runs.get(RUN)).state, "running", "the charge landed before the end");
    ended = await endCommit();
  } else {
    let remembering;
    if (queuedAmend) {
      await booking.admit({ id: "B", name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
      // A refusal notes the run's state as it lands: only the run's end may refuse it.
      remembering = booking.rememberCharge("B", { key: "B" }).then(
        () => ({ written: true }),
        async (error) => ({ written: false, error: String(error?.message ?? error), state: (await store.runs.get(RUN)).state }),
      );
      await gate.reached;
      // The end commit's flush lets the held write go once it waits (its bound armed): only then does the amend begin.
      const realSetTimeout = globalThis.setTimeout;
      const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
        if (ms === AMEND_FLUSH_MS) gate.open();
        return realSetTimeout(fn, ms, ...rest);
      });
      t.after(() => timers.mock.restore());
    }
    cap.charge.held = true;
    const amending = booking.amend(A, price).then((usd) => ({ usd }), (error) => ({ error: String(error?.message ?? error) }));
    if (!queuedAmend) await cap.charge.asked;
    await journal("stage", [{ run: { state: "ended" }, effect: end }]);
    ended = await endCommit();
    remembered = await remembering;
    cap.charge.let();
    amended = await amending;
  }
  return { store, lines, cap, ended, amended, remembered, queuedAmend };
}

for (const order of ["charge first", "end first", "end first, the amend queued"]) {
  test(`an amend open as the run's end is staged holds no commit for the flush's bound (${order})`, { timeout: 60_000 }, async (t) => {
    const { store, lines, cap, ended, amended, remembered, queuedAmend } = await endWithAmendOpen(t, order, () => 1.5);
    assert.equal(ended.result.kind, "stored");
    assert.equal((await store.runs.get(RUN)).state, "ended");
    assert.deepEqual(lines.filter((line) => /unflushed/.test(line)), [], "no commit waited out the flush's bound");
    const usage = await runUsageOverStore(store, RUN);
    /** The kinds of the run's entries as its store keeps them, not the cap's copy. */
    const durable = async () => (await journalEntries(store.readJournal(RUN), BACKGROUND_CONTEXT)).map((entry) => entry.kind);
    if (order === "charge first") {
      assert.equal(amended, 1.5, "the report's charge is delivered");
      assert.deepEqual((await cap.records()).map((record) => record.kind), ["runner.request", "runner.turn", "runner.charge"]);
      assert.ok((await durable()).includes("runner.charge"), "and in the store's journal");
      assert.deepEqual({ usd: usage.total.usd, billable: usage.lines[0].billable }, { usd: 1.5, billable: true }, "and billed");
    } else {
      // The end left the process before the charge could: the charge's commit is refused under the run's end, as it is
      // where the end's commit waits for nothing. What the process does about a charge still to come is its own.
      assert.match(amended.error, /no longer the run's/);
      assert.ok(!(await cap.records()).some((record) => record.kind === "runner.charge"));
      assert.ok(!(await durable()).includes("runner.charge"), "nor in the store's journal");
      assert.deepEqual({ usd: usage.total.usd, absorbed: usage.lines[0].absorbed }, { usd: null, absorbed: "cut_unpriced" });
    }
    if (queuedAmend) {
      if (!remembered.written) {
        assert.match(remembered.error, /no longer the run's/, "the process's record of B's receipt is refused only under the run's end");
        assert.equal(remembered.state, "ended", "and only once the run's end has landed");
      }
      assert.equal((await cap.records()).some((record) => record.kind === "runner.pending"), remembered.written, "and nothing of it is written when refused");
      assert.equal((await durable()).includes("runner.pending"), remembered.written, "nor in the store's journal");
      assert.deepEqual((await store.settings.get(runnerLedgerKey(RUN))).open.B.receipt, { key: "B" }, "the runner keeps B's receipt either way");
    }
  });
}

// A report's charge the run's end refused (above) is delivered by a later report, once: the runner committed its amount
// before the delivery (runner-ledger.ts amend), so the run's next claim delivers that amount without pricing it again, and
// a second report finds nothing awaiting. A claim with no report delivers nothing.
for (const order of ["end first", "end first, the amend queued"]) {
  test(`a report's charge refused under the run's end is delivered once, by a later report on the run's next claim (${order})`, { timeout: 60_000 }, async (t) => {
    let priced = 0;
    const price = () => {
      priced += 1;
      return 1.5;
    };
    const { store, amended } = await endWithAmendOpen(t, order, price);
    assert.match(amended.error, /no longer the run's/);
    assert.equal(priced, 1);
    const charges = async () => (await journalEntries(store.readJournal(RUN), BACKGROUND_CONTEXT)).filter((entry) => entry.kind === "runner.charge").map((entry) => entry.data);
    const ended = await store.settings.get(runnerLedgerKey(RUN));
    assert.equal(ended.awaiting[A].reported, 1.5, "its amount committed before the end refused its delivery");
    assert.deepEqual(await charges(), []);

    /** A claim of the run on `runner`, its process restored from the run's journal as the store keeps it. */
    const claimAgain = async (runner) => {
      const claim = await store.claim(RUN, runner, { leaseMs: LEASE_MS });
      const side = claimSide(t, store, claim, [], { ledgerFlushMs: AMEND_FLUSH_MS });
      const cap = await journalCap(processJournal(store, claim, side, AMEND_FLUSH_MS), await journalEntries(store.readJournal(RUN), BACKGROUND_CONTEXT));
      assert.equal(await side.ledger.flush(5_000), true);
      return { claim, booking: side.ledger.over(cap.paid) };
    };
    await store.runs.reopen(RUN, { kind: "steer", body: { text: "Go on." } });
    const next = await claimAgain("runner-2");
    assert.deepEqual(await charges(), [], "a claim with no report delivers nothing");

    assert.equal(await next.booking.amend(A, price), 1.5, "the next report delivers the committed amount");
    assert.equal(await next.booking.amend(A, price), undefined, "and a second report nothing");
    assert.deepEqual(await charges(), [{ turn: 1, key: A, usd: 1.5 }], "one charge");
    assert.equal(priced, 1, "never priced again");
    const delivered = await store.settings.get(runnerLedgerKey(RUN));
    assert.equal(delivered.awaiting?.[A], undefined);
    // A counted once, at 1.5, as the end left it; the queued order's open step B at its hold once the next claim reads it.
    assert.equal(delivered.settled, ended.settled + (order.endsWith("queued") ? 1_000_000 : 0), "and counted once");

    await store.release(next.claim, { state: "queued" });
    const third = await claimAgain("runner-3");
    assert.equal(await third.booking.amend(A, price), undefined);
    assert.deepEqual(await charges(), [{ turn: 1, key: A, usd: 1.5 }], "nor does a claim after it");
    assert.equal((await store.settings.get(runnerLedgerKey(RUN))).settled, delivered.settled);
  });
}

/** The release margin the end's two waits share in the rows below: no other timer of theirs is armed with it. */
const END_MARGIN_MS = 6_789;

// A run's end waits for its claim's ledger when it asks (LoopDeps.ledgerSettled) and again in its end commit, the two
// sharing one margin of waiting (endLedgerWaits). An amend waiting on the run's process is not waited for by the ask, nor
// the change queued behind it. When the end's reads (its patch, its late stop) outlast the margin and the amend then ends
// through a commit of the process that is not the end's, the queued change's write is asked only then: the end commit's
// wait still has the margin the ask did not use, and the write lands under the claim before the end fences it.
test("a write an amend lets go after the end's ask still has the end's margin at its commit, though the end's reads outlasted it", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  // B's receipt write, held until the end commit's wait arms its bound (below).
  const { gated, gate } = gatedStore(store, { guard: false, carries: (value) => value.open?.B?.receipt !== undefined });
  t.after(() => gate.open());
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: END_MARGIN_MS });
  // The monotonic clock the two waits read: moved by the test alone.
  let clock = 0;
  const waits = host.endLedgerWaits(END_MARGIN_MS, (boundMs) => side.ledger.flush(boundMs), () => clock);
  const journal = host.journalTarget(store.journal(first), heldRedactor((text) => text), () => undefined, undefined, () => waits.forCommit());
  const cap = await journalCap(journal);
  const booking = side.ledger.over(cap.paid);
  await booking.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await booking.settle(A, null, { awaitingCharge: { key: A } });
  await booking.admit({ id: "B", name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
  assert.equal(await side.ledger.flush(5_000), true);
  // A's report amended: the amend waits on the process, its charge record held there.
  cap.charge.held = true;
  const amending = booking.amend(A, () => 1.5).then((usd) => ({ usd }), (error) => ({ error: String(error?.message ?? error) }));
  await cap.charge.asked;
  // B's receipt remembered, its change queued behind the amend.
  const remembering = booking.rememberCharge("B", { key: "B" }).then(() => true, (error) => String(error?.message ?? error));
  // The end's ask: neither the amend nor B behind it is waited for.
  assert.equal(await waits.settled(), true);
  // The end's reads outlast the margin.
  clock += END_MARGIN_MS + 1;
  // The amend's charge lands through the process's commit (not the end's), which lets B's change go: its write is held.
  cap.charge.let();
  assert.deepEqual(await amending, { usd: 1.5 });
  await gate.reached;
  // The end commit's wait lets B's write go once it arms a bound of more than nothing.
  const realSetTimeout = globalThis.setTimeout;
  const bounds = [];
  const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    bounds.push(ms);
    if (ms > 0) gate.open();
    return realSetTimeout(fn, ms, ...rest);
  });
  t.after(() => timers.mock.restore());
  const end = await journal("mintId", []);
  await journal("stage", [{ run: { state: "ended" }, effect: end }]);
  const ended = await journal("commit", [[[{ type: "entry", value: { id: end, conversationId: 1, kind: "message", end: true } }]]]);
  timers.mock.restore();
  assert.deepEqual(lines.filter((line) => /unflushed/.test(line)), [], `the end commit's wait had the margin the ask left: ${JSON.stringify(bounds)}`);
  assert.equal(bounds[0], END_MARGIN_MS, "the ask took none of it, the end's reads none either");
  assert.equal(ended.result.kind, "stored");
  // The runner's row is what the flush waits for: B's receipt is in it, written under the claim before the end fenced it.
  assert.deepEqual((await store.settings.get(runnerLedgerKey(RUN))).open.B.receipt, { key: "B" }, "B's receipt in the runner's row before the end fenced the claim");
  assert.equal((await store.runs.get(RUN)).state, "ended");
  // The process's own record of it the flush does not wait for (as in the queued amend rows above): it lands before the
  // end commit, or is refused under it and nothing of it is written. Either way the runner keeps the receipt.
  const remembered = await remembering;
  if (remembered !== true) assert.match(remembered, /no longer the run's/, "the process's record of B's receipt is refused only under the run's end");
  assert.equal((await cap.records()).some((record) => record.kind === "runner.pending"), remembered === true, "and nothing of it is written when refused");
});

test("an end's commit has what its ask's wait left of the margin, once: a retried commit, or one no ask came before, has the whole margin", async () => {
  let clock = 0;
  const bounds = [];
  /** Each flush takes `takes.shift()` of the clock (0 when none is given); `held`, a flush that has not answered yet. */
  const takes = [];
  let held;
  const waits = host.endLedgerWaits(1_000, async (boundMs) => {
    bounds.push(boundMs);
    if (held) await held;
    clock += takes.shift() ?? 0;
    return true;
  }, () => clock);
  // No ask before it: the whole margin.
  await waits.forCommit();
  // An ask whose wait took 400, then the end's reads 5 000: the commit has 600 of the margin.
  takes.push(400);
  await waits.settled();
  clock += 5_000;
  await waits.forCommit();
  // A retried end commit: the end's share is spent, the margin is whole again.
  await waits.forCommit();
  // An ask cut at the margin: nothing left for its commit.
  takes.push(1_000);
  await waits.settled();
  await waits.forCommit();
  // An ask whose wait has not answered when its commit comes: what has passed since it began is spent.
  let answer;
  held = new Promise((resolve) => (answer = resolve));
  const asking = waits.settled();
  clock += 300;
  held = undefined;
  await waits.forCommit();
  answer();
  await asking;
  assert.deepEqual(bounds, [1_000, 1_000, 600, 1_000, 1_000, 0, 1_000, 700]);
});

// A hang guard: a release that waited with no bound would never answer.
test("a claim's release waits no longer than its bound for a write that never answers: said, and the next claim counts the step at its hold", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store, { guard: false });
  t.after(() => gate.open());
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const side = claimSide(t, gated, first, lines, { ledgerFlushMs: 50 });
  await settleUnknown(side.ledger);
  await gate.reached;
  await side.release();
  assert.equal(lines.filter((line) => line.includes("event=runner_ledger_unflushed")).length, 1, lines.join("\n"));
  await store.release(first, { state: "queued" });
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  assert.equal(await runnerLedger(store, next, 40).spentUsd(), HOLD, "the unsettled step is counted at its hold, never at $0");
  gate.open();
});

test("a superseded claim's release has its write refused, and the newer claim's row is left as it wrote it", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store, { guard: false });
  const first = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const lines = [];
  const side = claimSide(t, gated, first, lines);
  await settleUnknown(side.ledger);
  await gate.reached;
  // The lease runs out and another runner takes the run and books a step of its own.
  clock.now += LEASE_MS + 1;
  const next = await store.claim(RUN, "runner-2", { leaseMs: LEASE_MS });
  const ledger = runnerLedger(store, next, 40);
  await ledger.over(undefined).admit({ id: "B", name: "render", basis: "estimate", holdUsd: 1, chargedBy: "fal", reported: true });
  const newer = await store.settings.get(runnerLedgerKey(RUN));
  gate.open();
  await side.release();
  assert.deepEqual(await store.settings.get(runnerLedgerKey(RUN)), newer, "the newer claim's row is untouched");
  // Refused by the claim fence (the store's words, or the ledger's own when the store has none), and said once the
  // release has waited for it.
  assert.equal(lines.filter((line) => line.includes("could not write a settle")).length, 1, lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("event=runner_ledger_unflushed")), lines.join("\n"));
});

test("a flush with nothing pending arms no timer", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const claim = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const ledger = runnerLedger(store, claim, 40);
  await settleUnknown(ledger);
  assert.equal(await ledger.flush(60_000), true);
  const timers = mock.method(globalThis, "setTimeout");
  t.after(() => timers.mock.restore());
  assert.equal(await ledger.flush(60_000), true);
  assert.equal(timers.mock.callCount(), 0, "no bound armed: the release adds no wait");
});

// Flush waits for every change and write asked so far: a settle not awaited yet, its change still in the ledger's turn and
// its write not asked, is waited for until its write is done. The write is held: the flush is still waiting after a turn
// of the event loop (as a store's answer comes), and returns once the write is let go.
test("a flush waits for a settle asked before it whose change is still in its turn, and for its write", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const { gated, gate } = gatedStore(store, { guard: false });
  t.after(() => gate.open());
  const claim = await store.claim(RUN, "runner-1", { leaseMs: LEASE_MS });
  const ledger = runnerLedger(gated, claim, 40);
  const paid = ledger.over(undefined);
  await paid.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
  assert.equal(await ledger.flush(5_000), true);
  const settling = paid.settle(A, null, { awaitingCharge: { key: A } });
  let flushed;
  const flushing = ledger.flush(LEASE_MS).then((value) => (flushed = value));
  await gate.reached;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushed, undefined, "the flush still waits while the settle's write is held");
  gate.open();
  assert.equal(await flushing, true);
  await settling;
  const row = await store.settings.get(runnerLedgerKey(RUN));
  assert.equal(row?.awaiting?.[A]?.usd, HOLD_MICROS, "the settle asked before the flush is written when the flush returns");
});

// A second ledger on the same claim reads what the first settled once the first is flushed: the read right after an
// unflushed settle is what the claim's release no longer lets the next claim make. The settle as the run's cap hears it
// too (`both`), or on the runner's ledger alone (`ledger`).
for (const second of ["ledger", "both"]) {
  test(`a receipt settled on a flushed ledger awaits its report on a second ledger of the claim (${second})`, async (t) => {
    const { store } = await storeOn(t);
    await queued(store, RUN);
    const claim = await store.claim(RUN, "runner", { leaseMs: LEASE_MS });
    const sessions = memorySessionStore();
    const paid = second === "both" ? await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION)) : undefined;
    const first = runnerLedger(store, claim, 40);
    const booking = first.over(paid);
    await booking.admit({ id: A, name: "render", basis: "estimate", holdUsd: HOLD, chargedBy: "fal", reported: true });
    await booking.settle(A, null, { awaitingCharge: { key: A } });
    assert.equal(await first.flush(5_000), true);
    assert.equal(await runnerLedger(store, claim, 40).spentUsd(), HOLD);
    const row = await store.settings.get(runnerLedgerKey(RUN));
    assert.deepEqual({ awaiting: row.awaiting?.[A]?.usd, settled: row.settled }, { awaiting: HOLD_MICROS, settled: HOLD_MICROS });
  });
}
