// A run's capacity slots (capacity-slots.ts) on a real store: each live computer and browser session of an account is one
// settings row taken with putIfAbsent under the account's prefix and limit. A row stays live while its run is claimed, a
// park keeps its computer, or a person holds its browser; a take that finds its account full first lets go of the rows
// nothing holds. Accounts (a workspace, a fetch group) never share a count, whatever their names. The launch field's shape
// and the claim backoff are checked here too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";

const slots = await import("../dist/capacity-slots.js");
const { launchBody } = await import("../dist/run-launch.js");
const { keptKeyOf, KEPT_DELETE_MS } = await import("../dist/workspace/computer-kept.js");

const LEASE = { leaseMs: 30_000 };
const WS = slots.slotScope({ name: "acme", by: "workspace" });

/** The slot store over `store`, judged at the test's clock. */
const over = (store, clock) => ({ settings: store.settings, runs: store.runs, now: () => clock.now });

/** `ids` queued and each claimed by runner-a: their claims. */
async function claimed(store, ids) {
  const claims = [];
  for (const id of ids) {
    await queued(store, id);
    claims.push(await store.claim(id, "runner-a", LEASE));
  }
  return claims;
}

const take = (slotStore, runId, computers = 4, scope = WS) => slots.takeComputerSlot(slotStore, { scope, runId, capacity: { computers } });

test("under computers 4, four claimed runs of one workspace take a slot and the fifth finds it full; once one's claim is released, the fifth takes the slot it frees", async (t) => {
  const { store, clock } = await storeOn(t);
  const claims = await claimed(store, ["run-1", "run-2", "run-3", "run-4", "run-5"]);
  const at = over(store, clock);
  for (const id of ["run-1", "run-2", "run-3", "run-4"]) assert.equal(await take(at, id), "taken", id);
  assert.equal(await take(at, "run-5"), "full", "the fifth is over the limit");
  assert.equal((await store.settings.all({ prefix: slots.computerSlotPrefix(WS) })).length, 4, "nothing written for it");
  await store.release(claims[0], {});
  assert.equal(await take(at, "run-5"), "taken", "run-1's row, no longer held, is let go and the fifth takes its place");
  const runs = (await store.settings.all({ prefix: slots.computerSlotPrefix(WS) })).map((row) => row.value.run).sort();
  assert.deepEqual(runs, ["run-2", "run-3", "run-4", "run-5"]);
});

test("a run that takes its slot again finds its own row, even with its account at the limit", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1", "run-2"]);
  const at = over(store, clock);
  assert.equal(await take(at, "run-1", 2), "taken");
  assert.equal(await take(at, "run-2", 2), "taken");
  assert.equal(await take(at, "run-1", 2), "held", "its own row: never refused for itself");
});

test("a claim whose lease ran out holds nothing: its row is let go for a run that needs it", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1", "run-2"]);
  const at = over(store, clock);
  assert.equal(await take(at, "run-1", 1), "taken");
  assert.equal(await take(at, "run-2", 1), "full", "run-1 is claimed");
  clock.now += LEASE.leaseMs + 1;
  assert.equal(await take(at, "run-2", 1), "taken", "run-1's lease ran out (its runner is gone): the slot is free");
});

test("a park's kept computer keeps its run's slot live after its claim is released, until its keep and the delete's grace pass", async (t) => {
  const { store, clock } = await storeOn(t);
  const [first] = await claimed(store, ["run-1", "run-2"]);
  const at = over(store, clock);
  assert.equal(await take(at, "run-1", 1), "taken");
  await store.settings.put(keptKeyOf("run-1"), { provider: "faux-desktop", kind: "desktop", id: "m-1", name: "m-1", epoch: first.epoch, until: clock.now + 60_000 });
  await store.release(first, { state: "parked" });
  assert.equal(await take(at, "run-2", 1), "full", "the kept computer still counts");
  clock.now += 60_000 + KEPT_DELETE_MS + 1;
  await store.claim("run-2", "runner-a", LEASE).catch(() => undefined);
  assert.equal(await take(at, "run-2", 1), "taken", "past its keep and the delete's grace, it frees");
});

test("an ended keep frees the slot at once", async (t) => {
  const { store, clock } = await storeOn(t);
  const [first] = await claimed(store, ["run-1", "run-2"]);
  const at = over(store, clock);
  assert.equal(await take(at, "run-1", 1), "taken");
  await store.settings.put(keptKeyOf("run-1"), { provider: "faux-desktop", kind: "desktop", id: "m-1", name: "m-1", epoch: first.epoch, until: clock.now + 60_000, ended: true });
  await store.release(first, { state: "parked" });
  assert.equal(await take(at, "run-2", 1), "taken");
});

test("a person's hold of a run's browser keeps its session's slot live after the claim is released", async (t) => {
  const { store, clock } = await storeOn(t);
  const [first] = await claimed(store, ["run-1", "run-2"]);
  const at = over(store, clock);
  const capacity = { browsers: 1 };
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-1", tag: "s1", capacity }), true);
  await store.settings.put("browser_hold:run-1", { session: "sess-1", at: new Date(clock.now).toISOString() });
  await store.release(first, { state: "parked" });
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-2", tag: "s1", capacity }), false, "held by a person: still counted");
  await store.settings.remove("browser_hold:run-1");
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-2", tag: "s1", capacity }), true, "the hold given back, it frees");
});

test("a fetch group and the workspace of its name are one account, as web_fetch's budgets count them; a name that starts with another's is an account of its own", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1", "run-2", "run-3", "run-4"]);
  const at = over(store, clock);
  const group = slots.slotScope({ name: "acme", by: "group" });
  const longer = slots.slotScope({ name: "acme:x", by: "workspace" });
  const plain = slots.slotScope({ name: "acmex", by: "workspace" });
  assert.equal(group, WS);
  assert.equal(await take(at, "run-1", 1, WS), "taken");
  assert.equal(await take(at, "run-2", 1, group), "full", "the group of the workspace's name counts with it");
  assert.equal(await take(at, "run-3", 1, longer), "taken", "a workspace whose name starts with the first's and a colon counts apart");
  assert.equal(await take(at, "run-4", 1, plain), "taken", "and one whose name merely starts with it");
  assert.equal(slots.slotScope(null), null);
});

test("a run in no account, or a launch with no computer limit, takes no slot: nothing is written", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1"]);
  const at = over(store, clock);
  assert.equal(await slots.takeComputerSlot(at, { scope: null, runId: "run-1", capacity: { computers: 1 } }), "free");
  assert.equal(await slots.takeComputerSlot(at, { scope: WS, runId: "run-1", capacity: { browsers: 2 } }), "free");
  assert.equal(await slots.takeComputerSlot(at, { scope: WS, runId: "run-1", capacity: undefined }), "free");
  assert.deepEqual(await store.settings.all({ prefix: "capacity:" }), []);
});

test("settleRunSlots lets go of the released run's own rows only: never another run's, even one whose id starts with its", async (t) => {
  const { store, clock } = await storeOn(t);
  const [r1, r10] = await claimed(store, ["r1", "r10"]);
  const at = over(store, clock);
  const capacity = { computers: 4, browsers: 4, browsersPerRun: 2 };
  for (const runId of ["r1", "r10"]) {
    assert.equal(await take(at, runId), "taken");
    assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId, tag: "s1", capacity }), true);
  }
  // Both released: r10's rows are no longer held either, but they are r10's release's to let go, not r1's.
  await store.release(r1, {});
  await store.release(r10, {});
  await slots.settleRunSlots(at, "r1", WS);
  const left = (await store.settings.all({ prefix: "capacity:" })).map((row) => row.key).sort();
  assert.ok(left.every((key) => key.includes("r10")), JSON.stringify(left));
  assert.equal(left.length, 3, "r10's computer, its account browser and its own browser rows stay");
});

test("a run's own browser limit: past it the open is refused, and the account slot it took for it is let go again", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1"]);
  const at = over(store, clock);
  const capacity = { browsers: 4, browsersPerRun: 1 };
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-1", tag: "s1", capacity }), true);
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-1", tag: "s2", capacity }), false, "its own limit is 1");
  assert.deepEqual((await store.settings.all({ prefix: slots.browserSlotPrefix(WS) })).map((row) => row.key), [slots.browserSlotKey(WS, "run-1", "s1")], "s2's account slot let go");
  await slots.freeBrowserSlots(at, { scope: WS, runId: "run-1", tag: "s1" });
  assert.equal(await slots.takeBrowserSlots(at, { scope: WS, runId: "run-1", tag: "s2", capacity }), true, "s1 closed: s2 opens");
});

/** The slot store over `store` whose insert of run `runId`'s own browser slots throws, as a store that is away does; the
 *  account's go through. */
const refusingOwn = (store, clock, runId) => ({
  ...over(store, clock),
  settings: new Proxy(store.settings, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "putIfAbsent") return async (rowKey, ...rest) => (rowKey.startsWith(slots.runBrowserPrefix(runId)) ? Promise.reject(new Error("the database is away")) : value.call(target, rowKey, ...rest));
      return typeof value === "function" ? value.bind(target) : value;
    },
  }),
});

test("a run's own slot that can't be taken (the store away) opens nothing, and the account slot taken for it is let go again", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1"]);
  const capacity = { browsers: 4, browsersPerRun: 1 };
  await assert.rejects(slots.takeBrowserSlots(refusingOwn(store, clock, "run-1"), { scope: WS, runId: "run-1", tag: "s1", capacity }), /the database is away/);
  assert.deepEqual(await store.settings.all({ prefix: "capacity:" }), [], "no slot left behind for a session the vendor was never asked for");
});

test("a run's own slot that can't be taken leaves an account slot the session already held in place", async (t) => {
  const { store, clock } = await storeOn(t);
  await claimed(store, ["run-1"]);
  const capacity = { browsers: 4, browsersPerRun: 1 };
  assert.equal(await slots.takeBrowserSlots(over(store, clock), { scope: WS, runId: "run-1", tag: "s1", capacity: { browsers: 4 } }), true);
  await assert.rejects(slots.takeBrowserSlots(refusingOwn(store, clock, "run-1"), { scope: WS, runId: "run-1", tag: "s1", capacity }), /the database is away/);
  assert.deepEqual((await store.settings.all({ prefix: "capacity:" })).map((row) => row.key), [slots.browserSlotKey(WS, "run-1", "s1")], "the take that failed took none of it");
});

test("a batch's capacities are one read of the launches' capacity and place members and each run's account: a run whose launch names none is absent, a corrupt one comes back as it is", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "seed");
  const made = async (id, row, body) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", ...row }, { body });
  const ZERO = { computers: 5, browsers: 4 };
  await made("in-ws", { workspace: "team:t-1" }, launchBody({ input: {}, title: "t", place: { mode: "runner" }, capacity: ZERO }));
  await made("in-group", { fetchGroup: "team:t-1" }, launchBody({ input: {}, title: "t", place: { mode: "runner" }, capacity: { browsersPerRun: 2 } }));
  await made("in-both", { workspace: "team:t-2", fetchGroup: "team:t-9" }, launchBody({ input: {}, title: "t", place: { mode: "runner" }, capacity: ZERO }));
  await made("alone", {}, launchBody({ input: {}, title: "t", place: { mode: "runner" }, capacity: ZERO }));
  await made("uncapped", { workspace: "team:t-1" }, launchBody({ input: {}, title: "t", place: { mode: "runner" } }));
  await made("corrupt", { workspace: "team:t-1" }, { ...launchBody({ input: {}, title: "t", place: { mode: "runner" } }), capacity: "five" });
  const read = await store.runs.launchCapacities(["in-ws", "in-group", "in-both", "alone", "uncapped", "corrupt", "no-such-run"]);
  assert.deepEqual([...read.keys()].sort(), ["alone", "corrupt", "in-both", "in-group", "in-ws"]);
  assert.deepEqual(read.get("in-ws"), { capacity: ZERO, place: { mode: "runner" }, scope: { name: "team:t-1", by: "workspace" } });
  assert.deepEqual(read.get("in-group"), { capacity: { browsers_per_run: 2 }, place: { mode: "runner" }, scope: { name: "team:t-1", by: "group" } });
  assert.deepEqual(read.get("in-both").scope, { name: "team:t-2", by: "workspace" }, "a workspace wins over a group, as fetchScope reads it");
  assert.equal(read.get("alone").scope, null);
  assert.equal(read.get("corrupt").capacity, "five");
  assert.deepEqual(slots.readCapacity(read.get("corrupt").capacity), { computers: 1, browsers: 1 }, "read as the tightest");
  assert.equal((await store.runs.launchCapacities([])).size, 0);
});

test("the claim backoff: 5 s, doubling with each give-back in a row, at most 30 s, less up to a fifth at random", () => {
  assert.equal(slots.capacityBackoffMs(1, () => 0), 5_000);
  assert.equal(slots.capacityBackoffMs(2, () => 0), 10_000);
  assert.equal(slots.capacityBackoffMs(3, () => 0), 20_000);
  assert.equal(slots.capacityBackoffMs(4, () => 0), 30_000);
  assert.equal(slots.capacityBackoffMs(500, () => 0), 30_000);
  assert.equal(slots.capacityBackoffMs(1, () => 1), 4_000);
  assert.equal(slots.capacityBackoffMs(9, () => 1), 24_000);
  for (let n = 1; n < 20; n++) {
    const ms = slots.capacityBackoffMs(n);
    assert.ok(ms >= 4_000 && ms <= 30_000, `${n}: ${ms}`);
  }
});

test("the launch field: an object of whole numbers 1 to 10000, at least one, nothing else; a corrupt stored one reads as the tightest", () => {
  assert.deepEqual(slots.capacityIssues(undefined), []);
  assert.deepEqual(slots.capacityIssues({ computers: 5, browsers: 4 }), []);
  assert.deepEqual(slots.capacityIssues({ browsers_per_run: 1 }), []);
  for (const bad of [null, 5, "5", [], {}, { computers: 0 }, { computers: 1.5 }, { computers: 10_001 }, { computers: "5" }, { gpus: 1 }]) {
    assert.ok(slots.capacityIssues(bad).length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(slots.capacityOfBody({ computers: 5, browsers: 4, browsers_per_run: 2 }), { computers: 5, browsers: 4, browsersPerRun: 2 });
  assert.deepEqual(slots.capacityBody({ computers: 5, browsersPerRun: 2 }), { computers: 5, browsers_per_run: 2 });
  assert.deepEqual(slots.readCapacity({ computers: 5, browsers: 4 }), { computers: 5, browsers: 4 });
  assert.equal(slots.readCapacity(undefined), undefined);
  assert.equal(slots.readCapacity(null), undefined);
  assert.deepEqual(slots.readCapacity("five"), { computers: 1, browsers: 1 });
  assert.deepEqual(slots.readCapacity({ computers: -3, browsers: 4 }), { computers: 1, browsers: 4 });
  assert.deepEqual(slots.readCapacity({}), { computers: 1, browsers: 1 });
});
