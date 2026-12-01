// A kept browser session past its budget pauses the run (browser-cost.ts). A session kept across a restart of the run's
// process is held from the reopen, and its reserve is held again at one stretch once a charge books the time before
// it: both stay held in full and owed (its provider bills that time whatever the cap says). When the room the budget its
// time draws on has left (the ledger's room, by its provider and the browser tool) does not hold one, the run is paused
// at once, in money's words, so it parks and its session goes with it. One that fits pauses nothing; a run with no cap,
// or a ledger with no room, is unchanged. A browser call keeps its whole hold (what ran and two stretches): one the room
// holds only in part is refused, never sent at a part. Past the budget, a session runs at most the stretch held for it.
// The ledger is a real kernel cap (support.mjs toolLedger), its room the cap less what it spent and holds, answered as a
// run's process gets it, across its channel: a promise (a sync answer, an unknown one and a failed ask are pinned too).
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSpend } from "../dist/browser-cost.js";
import { toolLedger } from "./support.mjs";

const T0 = Date.UTC(2026, 10, 5, 12, 0, 0);
const BROWSERBASE = { usdPerHour: 0.12, minimumS: 60 };
/** One stretch at Browserbase with a 180 s idle window: (60 + 180 + 30) s at $0.12 an hour. */
const STRETCH = 0.009;
const STRETCH_S = 270;
const near = (a, b) => Math.abs(a - b) < 1e-9;

/** A kernel cap of `cap` (none: no cap) with `spent` booked before, and its room (none with `roomless`), answered as
 *  `answers` says: "promise" (across a run's channel), "sync", "nan" (unknown) or "throws". */
async function ledgerOf(cap, spent, { roomless = false, answers = "promise" } = {}) {
  const paid = await toolLedger(cap);
  if (spent) await paid.spend(spent);
  paid.asked = [];
  const left = () => (cap === undefined ? undefined : cap - paid.spentUsd() - paid.heldUsd());
  const room = {
    promise: async () => left(),
    sync: () => left(),
    nan: async () => Number.NaN,
    throws: async () => {
      throw new Error("the run's channel is closed");
    },
  }[answers];
  // The kernel's paid steps answer room of their own: a ledger with none is one without it.
  if (roomless) delete paid.room;
  else paid.room = (request) => (paid.asked.push(request), room());
  return paid;
}

/** `spend` reopened over session ar-kept, charged through T0 and tracked by its custody, at T0 + 900 s. */
async function reopenKept(spend) {
  const docs = { Inventory: "inventory", Sessions: "sessions" };
  await spend.reopened({ snapshot: async (token) => (token === "inventory" ? { rows: { k: { tag: "ar-kept", conversationId: 1 } } } : { sessions: [{ tag: "ar-kept", spent: { chargedThrough: new Date(T0).toISOString() } }] }) }, docs, undefined);
  await spend.ledgerIdle();
}

/** `spend`'s watch, and a charge of ar-kept through now (`seconds` since its last), under no call, committed and seen. */
function charger(spend) {
  let listener;
  spend.watch({ observeCommits: (observer) => ((listener = (publication) => observer.advance(publication)), { detach: () => {} }) });
  return async (seconds, final = false) => {
    const entries = [];
    await spend.onCharge({ conversationId: 1, tag: "ar-kept", provider: "browserbase", at: new Date(Date.now()).toISOString(), seconds, usd: (seconds * 0.12) / 3600, final, state: "priced" }, { appendEntry: async (_, entry) => void entries.push(entry) });
    listener({ seq: 1, changes: entries.map((value) => ({ type: "entry", value })) });
    await spend.ledgerIdle();
  };
}

function spendOn(paid) {
  const paused = [];
  const logs = [];
  const spend = browserSpend("browserbase", BROWSERBASE, 180, async () => {}, (line) => logs.push(line), { paid, pause: async (refusal) => void paused.push(refusal) });
  return { spend, paused, logs };
}

test("a reopen's reserve its budget has room for is held owed and pauses nothing; its room is asked by the browser's provider and tool", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(1, 0.5);
  const { spend, paused, logs } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), STRETCH + 0.03), `its 900 s down and a stretch held: ${paid.heldUsd()}`);
  assert.deepEqual([paused, logs], [[], []]);
  assert.deepEqual(paid.asked, [{ chargedBy: "browserbase", tool: "browser" }]);
});

test("a reopen's reserve past its budget's room is held in full and owed, and the run is paused at once in money's words", async (t) => {
  // $0.095 spent of a $0.10 cap: the reserve from the reopen ($0.039, 900 s down and a stretch) has $0.005 of room.
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.095);
  const { spend, paused, logs } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), 0.039), `held in full, owed: ${paid.heldUsd()}`);
  assert.equal(paused.length, 1, `the run paused: ${JSON.stringify(paused)}`);
  assert.equal(paused[0].code, "spend_cap_reached", "a money pause");
  assert.equal(paused[0].forGood, false, "a raise lets it go on");
  assert.match(paused[0].refuse, /^spend_cap_reached: Browser session ar-kept is open, and the room its budget has left \(\$0\.005\) does not hold its next stretch \(\$0\.039\): the run is out of budget\.$/);
  assert.ok(logs.some((line) => line.includes("event=browser_reserve_past_room") && line.includes("ar-kept")), JSON.stringify(logs));
});

test("a room answered at once (a ledger in the run's own process) pauses the same on a reopen past it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.095, { answers: "sync" });
  const { spend, paused } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), 0.039), `held in full, owed: ${paid.heldUsd()}`);
  assert.equal(paused.length, 1);
  assert.match(paused[0].refuse, /room its budget has left \(\$0\.005\) does not hold its next stretch \(\$0\.039\)/);
});

for (const [answers, words] of [["nan", "unknown"], ["throws", "$0"]]) {
  test(`a room that ${answers === "nan" ? "is unknown (NaN)" : "could not be asked (counted as none)"} holds a reopen's reserve in full and pauses the run`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
    const paid = await ledgerOf(1, 0.5, { answers });
    const { spend, paused } = spendOn(paid);
    await reopenKept(spend);
    assert.ok(near(paid.heldUsd(), 0.039), `held in full, owed: ${paid.heldUsd()}`);
    assert.equal(paused.length, 1, JSON.stringify(paused));
    assert.equal(paused[0].code, "spend_cap_reached");
    assert.ok(paused[0].refuse.includes(`the room its budget has left (${words}) does not hold its next stretch ($0.039)`), paused[0].refuse);
  });
}

test("a kept session's reserve held again past its budget's room (its charge counted) is held in full and owed, and the run paused; past the budget the session books at most that stretch", async (t) => {
  // $0.061 spent of a $0.10 cap: the reopen's $0.039 fits exactly. Its charge (903 s, $0.0301) books the time it held,
  // which leaves $0.0089 of room: the reserve held again at one stretch ($0.009) does not fit.
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.061);
  const { spend, paused } = spendOn(paid);
  await reopenKept(spend);
  assert.deepEqual(paused, [], "the reopen's reserve fits");
  const charge = charger(spend);
  t.mock.timers.tick(3_000);
  await charge(903);
  assert.ok(near(paid.spentUsd(), 0.0911), `the charge booked: ${paid.spentUsd()}`);
  assert.ok(near(paid.heldUsd(), STRETCH), `the reserve held again in full, owed: ${paid.heldUsd()}`);
  assert.equal(paused.length, 1, `the run paused once its room did not hold the stretch: ${JSON.stringify(paused)}`);
  assert.match(paused[0].refuse, /room its budget has left \(\$0\.0089\) does not hold its next stretch \(\$0\.009\)/);
  // Paused, the run parks and its session goes; at the latest pi-browser releases it after its idle window, and the
  // release's charge (its idle window and release, the stretch held for it) is the most it books past the cap.
  t.mock.timers.tick(STRETCH_S * 1000);
  await charge(STRETCH_S, true);
  assert.equal(paid.heldUsd(), 0, "its reserve let go at its release");
  const over = paid.spentUsd() - 0.1;
  assert.ok(over <= STRETCH - 0.0089 + 1e-9, `past the cap by at most the stretch less the room it had: ${over}`);
});

for (const [why, cap, roomless] of [["a run with no cap", undefined, false], ["a ledger with no room", 0.1, true]]) {
  test(`${why}: a kept session's reserves are held owed as before, and nothing pauses`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
    const paid = await ledgerOf(cap, 0.095, { roomless });
    const { spend, paused } = spendOn(paid);
    await reopenKept(spend);
    // A run with no cap holds nothing on its ledger: only that nothing pauses is its to say.
    if (cap !== undefined) assert.ok(near(paid.heldUsd(), 0.039), `held owed: ${paid.heldUsd()}`);
    t.mock.timers.tick(3_000);
    await charger(spend)(903);
    if (cap !== undefined) assert.ok(near(paid.heldUsd(), STRETCH), `held again at one stretch, owed: ${paid.heldUsd()}`);
    assert.deepEqual(paused, []);
  });
}

test("a browser call keeps its whole hold: with room for what ran and one stretch but not two, it is refused unsent and the run paused, never held in part", async (t) => {
  // No session yet: the call's hold is two stretches ($0.018). $0.0865 spent of a $0.10 cap leaves $0.0135: one and a
  // half stretches.
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const paid = await ledgerOf(0.1, 0.0865);
  const { spend, paused } = spendOn(paid);
  let ran = false;
  const tool = spend.capped({ name: "snapshot", execute: async () => ((ran = true), { content: [{ type: "text", text: "seen" }] }) });
  const out = await tool.execute({}, { conversationId: 1, callId: "c1", commit: async () => undefined }, undefined);
  assert.equal(ran, false, "the call is never sent");
  assert.match(JSON.stringify(out), /spend_cap_reached/);
  assert.match(JSON.stringify(out), /could cost up to \$0\.018/, "asked at its whole hold");
  assert.equal(paused.length, 1, "the run paused");
  assert.equal(paid.heldUsd(), 0, "nothing held in part");
});
