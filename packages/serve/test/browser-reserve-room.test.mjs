// A kept browser session's reserve is owed only within its budget (browser-cost.ts). A session kept across a restart of
// the run's process is held from the reopen, and its reserve is held again at one stretch once a charge books the time
// before it: both are owed (its provider bills that time whatever the cap says) while the room the budget its time draws
// on has left (the ledger's room, by its provider and the browser tool) holds them. Past that room they are asked as a
// new session's reserve is: the cap refuses them in its words, nothing is held past the budget, and the run pauses, so it
// parks rather than running its browser on. A ledger with no room, or a run with no cap, holds them owed as before.
// The ledger is a real kernel cap (support.mjs toolLedger), its room the cap less what it spent and holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSpend } from "../dist/browser-cost.js";
import { toolLedger } from "./support.mjs";

const T0 = Date.UTC(2026, 10, 5, 12, 0, 0);
const BROWSERBASE = { usdPerHour: 0.12, minimumS: 60 };
/** One stretch at Browserbase with a 180 s idle window: (60 + 180 + 30) s at $0.12 an hour. */
const STRETCH = 0.009;
const near = (a, b) => Math.abs(a - b) < 1e-9;

/** A kernel cap of `cap` with `spent` booked before, and its room (none with `roomless`). */
async function ledgerOf(cap, spent, { roomless = false } = {}) {
  const paid = await toolLedger(cap);
  if (spent) await paid.spend(spent);
  if (!roomless) paid.room = (request) => (paid.asked.push(request), cap - paid.spentUsd() - paid.heldUsd());
  paid.asked = [];
  return paid;
}

/** `spend` reopened over session ar-kept, charged through T0 and tracked by its custody, at T0 + 900 s. */
async function reopenKept(spend) {
  const docs = { Inventory: "inventory", Sessions: "sessions" };
  await spend.reopened({ snapshot: async (token) => (token === "inventory" ? { rows: { k: { tag: "ar-kept", conversationId: 1 } } } : { sessions: [{ tag: "ar-kept", spent: { chargedThrough: new Date(T0).toISOString() } }] }) }, docs, undefined);
  await spend.ledgerIdle();
}

/** A charge of ar-kept through now (`seconds` since its last), under no call, committed and seen by `spend`'s watch. */
async function chargeKept(spend, seconds) {
  let listener;
  spend.watch({ observeCommits: (observer) => ((listener = (publication) => observer.advance(publication)), { detach: () => {} }) });
  const entries = [];
  await spend.onCharge({ conversationId: 1, tag: "ar-kept", provider: "browserbase", at: new Date(Date.now()).toISOString(), seconds, usd: (seconds * 0.12) / 3600, final: false, state: "priced" }, { appendEntry: async (_, entry) => void entries.push(entry) });
  listener({ seq: 1, changes: entries.map((value) => ({ type: "entry", value })) });
  await spend.ledgerIdle();
}

function spendOn(paid) {
  const paused = [];
  const logs = [];
  const spend = browserSpend("browserbase", BROWSERBASE, 180, async () => {}, (line) => logs.push(line), { paid, pause: async (refusal) => void paused.push(refusal) });
  return { spend, paused, logs };
}

test("a reopen's reserve its budget has room for is held owed, as before, and its room asked by the browser's provider and tool", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(1, 0.5);
  const { spend, paused } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), STRETCH + 0.03), `its 900 s down and a stretch held: ${paid.heldUsd()}`);
  assert.deepEqual(paused, []);
  assert.deepEqual(paid.asked, [{ chargedBy: "browserbase", tool: "browser" }]);
});

test("a reopen's reserve past its budget's room is not held owed: the cap refuses it in its words, nothing is held past the cap, and the run pauses", async (t) => {
  // $0.095 spent of a $0.10 cap: the reserve from the reopen ($0.039, 900 s down and a stretch) has $0.005 of room.
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.095);
  const { spend, paused, logs } = spendOn(paid);
  await reopenKept(spend);
  assert.equal(paid.heldUsd(), 0, "nothing held past the cap");
  assert.equal(paused.length, 1, `the run paused: ${JSON.stringify(paused)}`);
  assert.equal(paused[0].code, "spend_cap_reached");
  assert.ok(logs.some((line) => line.includes("event=browser_reserve_refused") && line.includes("ar-kept")), JSON.stringify(logs));
});

test("a kept session's reserve held again past its budget's room is refused, nothing held past the cap, and the run paused; the session's next charge asks again", async (t) => {
  // $0.061 spent of a $0.10 cap: the reopen's $0.039 fits exactly. Its charge (903 s, $0.0301) books the time it held,
  // which leaves $0.0089 of room: the reserve held again at one stretch ($0.009) does not fit.
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.061);
  const { spend, paused } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), 0.039), `the reopen's reserve held: ${paid.heldUsd()}`);
  t.mock.timers.tick(3_000);
  await chargeKept(spend, 903);
  assert.ok(near(paid.spentUsd(), 0.0911), `the charge booked: ${paid.spentUsd()}`);
  assert.equal(paid.heldUsd(), 0, `nothing held past the cap: ${paid.heldUsd()}`);
  assert.equal(paused.length, 1, `the run paused: ${JSON.stringify(paused)}`);
  assert.ok(paid.spentUsd() + paid.heldUsd() <= 0.1 + 1e-9, "spent and held within the cap");
});

test("with a ledger that has no room, a kept session's reserves are held owed as before, past the cap, and nothing pauses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 900_000 });
  const paid = await ledgerOf(0.1, 0.095, { roomless: true });
  const { spend, paused } = spendOn(paid);
  await reopenKept(spend);
  assert.ok(near(paid.heldUsd(), 0.039), `held owed past the cap: ${paid.heldUsd()}`);
  t.mock.timers.tick(3_000);
  await chargeKept(spend, 903);
  assert.ok(near(paid.heldUsd(), STRETCH), `held again at one stretch, owed: ${paid.heldUsd()}`);
  assert.deepEqual(paused, []);
});
