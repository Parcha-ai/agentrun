// A person's time in a run's browser (an owner's take-over, the agent's held ask: browser-person.ts, through browserSpend's
// personTime) and the time it leaves carried until the session's next charge (carry) book on the runner's one ledger when
// browserSpend is given it (ledger.paid), as main books them through its cap: the person's time held up front at the
// provider's price, refused in the cap's words when the cap has no room, and carried time held until a charge books it, so
// a later claim still counts what was held.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { BROWSER_CHARGED, browserSpend } from "../dist/browser-cost.js";
import { personHands } from "../dist/browser-person.js";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const T0 = Date.parse("2026-11-09T05:00:00Z");
/** Browserbase at $0.12 an hour (its 60 s minimum, a 180 s idle window). */
const PRICE = { usdPerHour: 0.12, minimumS: 60 };
const usdOf = (seconds) => (PRICE.usdPerHour * seconds) / 3600;
/** To the millionth of a dollar up, as browser-cost.ts holds a person's time. */
const microUsd = (usd) => Math.ceil(Math.round(usd * 1e12) / 1e6) / 1e6;
const claimOn = async (store, capUsd = 1) => cap.runCap({ sessions: store, capUsd: () => capUsd, now: () => T0, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION));
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** A run's browser on its ledger over `store` (under `capUsd`), with its commits published to its watch as the claim's
 *  Harness publishes them: `commit(data)` lands one browser charge. Its booking (`paid`) is the claim's, or `over` it. */
async function browserOn(store, capUsd = 1, over = (paid) => paid) {
  const paid = over(await claimOn(store, capUsd));
  const spend = browserSpend("browserbase", PRICE, 180, async () => {}, () => {}, { paid });
  let listener;
  spend.watch({ observeCommits: (given) => void (listener = given), closed: new Promise(() => {}) });
  const commit = (data) => listener.advance({ changes: [{ type: "entry", value: { kind: BROWSER_CHARGED, data: { tool: "browser", charged_by: "browserbase", call: null, seconds: 0, tag: "s1", conversation: 1, at: new Date().toISOString(), final: false, ...data } } }] });
  return { spend, paid, commit };
}

test("a take-over's fifteen minutes are held on the run's one ledger while it runs: a hold, never spent; a claim lost meanwhile gives it back, and the session's charge books the time once", async () => {
  const store = memorySessionStore();
  const { spend, paid } = await browserOn(store);
  const hold = await spend.personTime("your time in the browser", 900, { pauses: false, tag: "s1", from: T0 });
  assert.equal("refused" in hold, false, `held: ${JSON.stringify(hold)}`);
  near(paid.heldUsd(), microUsd(usdOf(900)), "held on this claim's ledger");
  near(paid.spentUsd(), 0, "a hold, never spent");
  // The claim is lost with the hold open: the next claim gives it back, and the time it held is the session's to charge.
  const next = await browserOn(store);
  near(next.paid.spentUsd(), 0, "the next claim gives the lost claim's hold back");
  next.commit({ usd: 0.03, seconds: 900, final: true });
  await next.spend.ledgerIdle?.();
  near((await claimOn(store)).spentUsd(), 0.03, "the session's charge books the person's time, once");
});

test("a take-over past the cap is refused in the cap's words, and holds nothing", async () => {
  const store = memorySessionStore();
  const spend = browserSpend("browserbase", PRICE, 180, async () => {}, () => {}, { paid: await claimOn(store, 0.01) });
  const hold = await spend.personTime("your time in the browser", 900, { pauses: false, tag: "s1", from: T0 });
  assert.ok("refused" in hold, `refused: ${JSON.stringify(hold)}`);
  assert.match(hold.refused, /the next step, your time in the browser, could cost up to \$0\.03/, "main's paid-call words, naming it");
  near((await claimOn(store)).spentUsd(), 0, "nothing held");
});

test("on the run's one ledger a session's charge is spent and its reserve only held", async () => {
  const store = memorySessionStore();
  const { spend, paid, commit } = await browserOn(store);
  // The session's first charge, as its commit publishes it (watch): booked on the ledger, its reserve held from here.
  commit({ call: "c1", usd: 0.0003, seconds: 9 });
  await spend.ledgerIdle?.();
  near(paid.spentUsd(), 0.0003, "its charge is spent on the ledger");
  near(paid.heldUsd(), spend.stretch, "its reserve is held there");
  near((await claimOn(store)).spentUsd(), 0.0003, "a later claim counts the charge, and gives the lost claim's reserve back");
  const turns = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === "runner.turn").map((r) => r.data);
  assert.ok(turns.some((d) => d.givenBack === true && d.usd === 0), `the reserve is given back, never a $0 charge: ${JSON.stringify(turns)}`);
});

test("a person's time carried after it ended is held until a charge books it; a claim lost meanwhile gives it back", async () => {
  const store = memorySessionStore();
  const { spend, paid } = await browserOn(store);
  spend.carry("s1", 120);
  await spend.ledgerIdle?.();
  const carried = paid.heldUsd();
  assert.ok(carried > 0 && carried <= microUsd(usdOf(120)) + 1e-9, `held on this claim, at most its two minutes: ${carried}`);
  near((await claimOn(store)).spentUsd(), 0, "a hold: the next claim gives it back");
});

test("a session's last charge books its time, a person's included: their time that ends after it holds nothing more", async () => {
  const store = memorySessionStore();
  const { spend, paid, commit } = await browserOn(store);
  commit({ usd: 0.004, seconds: 120, final: true });
  spend.carry("s1", 120);
  await spend.ledgerIdle();
  near(paid.spentUsd(), 0.004, "the last charge, once");
  near(paid.heldUsd(), 0, "nothing beside it");
});

test("a session's last charge the ledger could not book: the person's time is held on this claim, and the next claim books the charge once, with nothing left held", async () => {
  const store = memorySessionStore();
  const { spend, paid, commit } = await browserOn(store, 1, (claim) => ({
    ...claim,
    admit: (request) => (request.name === "this browser session's time" ? Promise.reject(new Error("the ledger's store is away")) : claim.admit(request)),
  }));
  const charge = { usd: 0.004, seconds: 120, final: true, at: new Date().toISOString() };
  commit(charge);
  spend.carry("s1", 120);
  await spend.ledgerIdle();
  near(paid.spentUsd(), 0, "the charge is not booked");
  assert.ok(paid.heldUsd() > 0.0039 && paid.heldUsd() <= 0.004 + 1e-9, `the two minutes are held: ${paid.heldUsd()}`);
  // The next claim's reopen books what the run's root says was charged.
  const next = await browserOn(store);
  const root = { entries: async () => ({ items: [{ kind: BROWSER_CHARGED, data: { tool: "browser", charged_by: "browserbase", call: null, tag: "s1", conversation: 1, ...charge } }] }) };
  await next.spend.reopened({ snapshot: async () => ({ rows: {} }), conversation: async () => root }, { Inventory: "inventory", Sessions: "sessions" }, {});
  await next.spend.ledgerIdle();
  near(next.paid.spentUsd(), 0.004, "the next claim books it, once");
  near(next.paid.heldUsd(), 0, "nothing is left held");
});

test("a session's last charge the ledger admitted but could not settle: the charge's step stays held once at its full amount, and the person's time that ends after it holds nothing beside it", async () => {
  const store = memorySessionStore();
  const admitted = [];
  let chargeId;
  const { spend, paid, commit } = await browserOn(store, 1, (claim) => ({
    ...claim,
    admit: (request) => {
      admitted.push({ name: request.name, holdUsd: request.holdUsd });
      if (request.name === "this browser session's time") chargeId = request.id;
      return claim.admit(request);
    },
    settle: (id, usd, options) => (id === chargeId ? Promise.reject(new Error("the ledger's store is away")) : claim.settle(id, usd, options)),
  }));
  const charge = { usd: 0.004, seconds: 120, final: true, at: new Date().toISOString() };
  commit(charge);
  spend.carry("s1", 120);
  await spend.ledgerIdle();
  near(paid.spentUsd(), 0, "the charge could not settle");
  near(paid.heldUsd(), 0.004, "the charge's step stays held at its full amount, with nothing held beside it");
  assert.deepEqual(admitted, [{ name: "this browser session's time", holdUsd: 0.004 }], "only the charge's own step was admitted, at its full amount");
  const requests = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === "runner.request");
  assert.equal(requests.length, 1, `one step on the ledger: ${requests.length}`);
});

test("a run that ends in a person's take-over alone, with no question open, whose last charge the ledger could not book: the next claim books it once from the journal, and nothing is left held", async (t) => {
  const store = memorySessionStore();
  const { spend, paid, commit } = await browserOn(store, 1, (claim) => ({
    ...claim,
    admit: (request) => (request.name === "this browser session's time" ? Promise.reject(new Error("the ledger's store is away")) : claim.admit(request)),
  }));
  let now = Date.now() - 120_000;
  const person = personHands({
    gates: () => ({ give: () => false }),
    personTime: spend.personTime,
    carry: spend.carry,
    note: async () => {},
    redact: (text) => text,
    asks: async () => [],
    answered: async () => undefined,
    now: () => now,
    pollMs: 60_000,
  });
  t.after(() => person.close());
  const take = await person.take("s1");
  assert.equal("refused" in take, false, `held: ${JSON.stringify(take)}`);
  take.started();
  now += 120_000;
  const charge = { usd: 0.004, seconds: 120, final: true, at: new Date(now).toISOString() };
  commit(charge);
  await spend.ledgerIdle();
  person.close();
  await spend.ledgerIdle();
  near(paid.spentUsd(), 0, "the charge is not booked");
  assert.ok(paid.heldUsd() > 0.0039 && paid.heldUsd() <= 0.004 + 1e-9, `the carried take-over time is held on this claim: ${paid.heldUsd()}`);
  // The next claim's reopen books what the run's root says was charged.
  const next = await browserOn(store);
  const root = { entries: async () => ({ items: [{ kind: BROWSER_CHARGED, data: { tool: "browser", charged_by: "browserbase", call: null, tag: "s1", conversation: 1, ...charge } }] }) };
  await next.spend.reopened({ snapshot: async () => ({ rows: {} }), conversation: async () => root }, { Inventory: "inventory", Sessions: "sessions" }, {});
  await next.spend.ledgerIdle();
  near(next.paid.spentUsd(), 0.004, "the next claim books it, once");
  near(next.paid.heldUsd(), 0, "nothing is left held");
});

// Money its provider is already owed, run outside any call, is held on the ledger however the run's spend stands (owed:
// never asked of the cap's rule, as main's keepHold): a session still open at a reopen, and a person's time that ran.
test("past the run's cap, a session held from a reopen and a person's carried time are still held on the ledger (owed)", async () => {
  const store = memorySessionStore();
  // A $0.001 cap: one stretch ($0.009) of either does not fit, so a refusable hold would be refused.
  const { spend, paid } = await browserOn(store, 0.001);
  const docs = { Inventory: "inventory", Sessions: "sessions" };
  const harness = { snapshot: async (doc) => (doc === docs.Inventory ? { rows: { s1: { tag: "s1", conversationId: 1, state: "kept", resourceId: "bb-1" } } } : { sessions: [{ tag: "s1", spent: { chargedThrough: new Date().toISOString() } }] }) };
  await spend.reopened(harness, docs, {});
  await spend.ledgerIdle?.();
  const reopened = paid.heldUsd();
  assert.ok(reopened >= spend.stretch - 1e-9, `the reopen's reserve is held past the cap: ${reopened}`);
  // Another session's person time (the reopened one's is in its reserve since its last charge already).
  spend.carry("s2", 120);
  await spend.ledgerIdle?.();
  assert.ok(paid.heldUsd() > reopened, `the carried time is held too: ${paid.heldUsd()}, after ${reopened}`);
});
