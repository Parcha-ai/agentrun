// A synced folder's final sync, made before the run's end or park is written (the spec's beforeRelease, under the live
// claim): runner/final-sync.ts. What it answered is said on the run's root when it failed or ran out of time, and on
// the runner's log as one alertable line; the run goes on to its end whatever it answered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as durable from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { FINAL_SYNC_MS, finalSyncRelease, keepOf, registerComputerRelease } from "../dist/runner/final-sync.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";
import { hostLifecycle } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { FOLDER_SYNC_FAILED, timelineOf } from "../dist/timeline/index.js";

/** A run's root over an in-memory journal, its entries read back in order. */
async function runRoot(t) {
  const harness = await durable.Harness.open(new durable.MemoryStorage(), { models: createModels(), registry: durable.createRegistry(), onReport: () => {} }, ctx);
  t.after(() => harness.close(ctx));
  await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
  const entries = async () => (await (await harness.conversation(durable.ROOT_CONVERSATION_ID, ctx)).entries({ order: "ascending" }, 500, undefined, ctx)).items;
  const said = async () => (await entries()).filter((entry) => entry.kind === FOLDER_SYNC_FAILED);
  return { harness, entries, said };
}

/** A synced folder's final sync answering `answer` (a function: called once per sync). */
const computer = (answer) => {
  const calls = [];
  return { calls, finalSync: { provider: "daytona", sync: async () => (calls.push("sync"), answer()) } };
};
const PROVIDER_WORDS = "put \"late.log\": Archil answered with an error (HTTP 503)";
const told = (lines) => ({ runId: "run-final", log: (line) => void lines.push(line) });

test("a final sync that lands says nothing: no entry on the run's root and no log line", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const one = computer(() => ({ ok: true, value: undefined }));
  await finalSyncRelease(one.finalSync, told(lines))(root.harness);
  assert.deepEqual(one.calls, ["sync"]);
  assert.deepEqual(await root.said(), []);
  assert.deepEqual(lines, []);
});

test("a final sync that fails is said once on the run's root, under the claim, and on one alertable log line: the run's id, the provider and the code, never the provider's words", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const one = computer(() => ({ ok: false, error: { code: "unavailable", message: PROVIDER_WORDS } }));
  await finalSyncRelease(one.finalSync, told(lines))(root.harness);
  const said = await root.said();
  assert.equal(said.length, 1, "said once");
  assert.equal(said[0].data.code, "unavailable");
  assert.equal(said[0].data.timed_out, false);
  assert.match(said[0].data.words, /final sync failed.*may be missing/);
  assert.doesNotMatch(JSON.stringify(said[0].data), /Archil|late\.log/, "no provider words on the run's root");
  const alerts = lines.filter((line) => line.includes("event=final_sync_failed"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], / run=run-final provider=daytona level=error code=unavailable /);
  assert.doesNotMatch(alerts[0], /Archil|late\.log/);
  // The run's timeline shows it as the server's row, in its words.
  const rows = timelineOf(await root.entries(), { settled: true }).filter((row) => row.origin === "server");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, said[0].data.words);
});

test("the run's view names the newest final sync that did not land by its reason, in the words its root says: out of time, its computer gone, or any other failure", async (t) => {
  const root = await runRoot(t);
  const release = (answer, deadlineMs) => finalSyncRelease(computer(answer).finalSync, { ...told([]), ...(deadlineMs ? { deadlineMs } : {}) })(root.harness);
  const viewed = async () => folderSyncFailedOf(await root.entries());
  await release(() => ({ ok: true, value: undefined }));
  assert.equal(await viewed(), undefined, "one that lands is not named");
  await release(() => new Promise(() => {}), 50);
  assert.equal((await viewed()).reason, "timeout");
  await release(() => ({ ok: false, error: { code: "gone", message: PROVIDER_WORDS } }));
  assert.equal((await viewed()).reason, "computer_gone");
  await release(() => ({ ok: false, error: { code: "unavailable", message: PROVIDER_WORDS } }));
  assert.deepEqual(await viewed(), { reason: "failed", message: (await root.said()).at(-1).data.words, at: new Date((await root.said()).at(-1).data.at).toISOString() });
  assert.ok(Math.abs(Date.parse((await viewed()).at) - Date.now()) < 60_000, "the time it failed");
  await release(() => ({ ok: true, value: undefined }));
  assert.equal((await viewed()).reason, "failed", "a later one that lands takes none back");
});

test("a final sync that throws is said as a failure, never thrown on to the run's release", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const one = computer(() => { throw new Error(PROVIDER_WORDS); });
  await finalSyncRelease(one.finalSync, told(lines))(root.harness);
  const said = await root.said();
  assert.equal(said.length, 1);
  assert.equal(said[0].data.code, "failed");
  assert.doesNotMatch(JSON.stringify(said[0].data), /Archil/);
});

test("a final sync that does not answer within its deadline is cut there: said on the run's root as timed out, and the hook returns, so it never holds the claim", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const one = computer(() => new Promise(() => {}));
  const began = Date.now();
  await finalSyncRelease(one.finalSync, { ...told(lines), deadlineMs: 100 })(root.harness);
  assert.ok(Date.now() - began < 2_000, "returned at its deadline");
  const said = await root.said();
  assert.equal(said.length, 1);
  assert.equal(said[0].data.timed_out, true);
  assert.equal(said[0].data.code, "timeout");
  assert.equal(said[0].data.deadline_ms, 100);
  assert.match(lines.find((line) => line.includes("event=final_sync_failed")), / code=timeout /);
  assert.ok(FINAL_SYNC_MS > 0 && FINAL_SYNC_MS < 30_000, "the default deadline leaves the release's bound room for its other hooks");
});

test("a final sync whose computer is gone already (its release came first) syncs nothing and says nothing", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const one = computer(() => undefined);
  await finalSyncRelease(one.finalSync, told(lines))(root.harness);
  assert.deepEqual(await root.said(), []);
  assert.deepEqual(lines, []);
});

test("a final sync on a claim lost mid-sync: its failure is refused by the fence like any write, nothing is written, the alert line still stands, and nothing tries again", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  let commits = 0;
  // A fenced journal: the claim was taken while the sync ran, so the run's commit is refused.
  const fenced = { commit: async () => { commits += 1; throw new Error("the run's claim is no longer this runner's (fenced)"); } };
  const one = computer(() => ({ ok: false, error: { code: "fenced", message: "this runner no longer holds the run's claim" } }));
  await assert.rejects(finalSyncRelease(one.finalSync, told(lines))(fenced), /fenced/);
  assert.equal(commits, 1, "one try at the commit, never a second");
  assert.deepEqual(one.calls, ["sync"], "one sync");
  assert.deepEqual(await root.said(), [], "nothing on the run's root");
  assert.equal(lines.filter((line) => line.includes("event=final_sync_failed")).length, 1);
});

test("a hung final sync does not hold the run's release: the hooks after it run, the release returns at the sync's deadline, and no cut of the release is written", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const ran = [];
  const one = computer(() => new Promise(() => {}));
  const life = registered();
  registerComputerRelease(life.register, { finalSync: one.finalSync, settle: async () => void ran.push("settle") }, { ...told(lines), deadlineMs: 100 });
  const window = createReleaseWindow({ releaseBoundMs: 5_000 }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  const began = Date.now();
  await window.hooksFor(root.harness)();
  assert.ok(Date.now() - began < 2_000, "the release went on at the sync's deadline");
  assert.deepEqual(ran, ["settle"], "the computer's time is still booked after it");
  const entries = await root.entries();
  assert.equal(entries.filter((entry) => entry.kind === KINDS.releaseCut).length, 0, "within the release's bound");
  assert.equal(entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED).length, 1);
});

test("the final sync runs before the computer's time is booked, so the booking holds the sync's time", async () => {
  const order = [];
  const life = registered();
  registerComputerRelease(life.register, { finalSync: { provider: "daytona", sync: async () => (order.push("sync"), { ok: true, value: undefined }) }, settle: async () => void order.push("settle") }, told([]));
  for (const hook of life.beforeRelease) await hook({ commit: async () => assert.fail("nothing to say") });
  assert.deepEqual(order, ["sync", "settle"]);
});

test("parity: a computer with no synced folder registers what it did before the final sync moved, its booking alone, and one with nothing to book registers nothing", async () => {
  const booked = [];
  const life = registered();
  const settle = async () => void booked.push("settle");
  registerComputerRelease(life.register, { settle }, told([]));
  assert.deepEqual([life.beforeRelease.length, life.settle.length], [1, 1], "the booking alone, among the release's hooks and as the end's settle");
  await life.beforeRelease[0]({ commit: async () => {} });
  assert.deepEqual(booked, ["settle"]);
  const none = registered();
  registerComputerRelease(none.register, {}, told([]));
  assert.deepEqual([none.beforeRelease, none.settle], [[], []], "nothing at all");
});

test("every run with a synced folder registers its final sync and then its booking, a run that captures a moved project too: the guard on the folder's queue (synced-folder.ts finalGuarded), not a skip, keeps a hung final sync from holding the capture", async () => {
  const life = registered();
  const order = [];
  registerComputerRelease(life.register, { finalSync: { provider: "daytona", sync: async () => (order.push("sync"), { ok: true, value: undefined }) }, settle: async () => void order.push("settle") }, told([]));
  for (const hook of life.beforeRelease) await hook({ commit: async () => {} });
  assert.deepEqual(order, ["sync", "settle"]);
});

test("a park's keep whose own copy of the folder failed or ran out of time is said on the run's root, and keeps nothing; one refused for any other reason, or one that keeps, says nothing", async (t) => {
  const kept = async (keepRow, lostAtKeep) => {
    const root = await runRoot(t);
    const asked = [];
    const keep = keepOf({ keeps: "sandbox", keepRow: async (deadline) => (asked.push(deadline), keepRow), finalSync: { provider: "daytona", lostAtKeep: async () => lostAtKeep } });
    assert.equal(await keep(1_234, root.harness), keepRow);
    assert.deepEqual(asked, [1_234], "asked once, with the deadline");
    return (await root.said()).map(({ data }) => ({ code: data.code, timed_out: data.timed_out, deadline_ms: data.deadline_ms, provider: data.provider, at: typeof data.at }));
  };
  assert.deepEqual(await kept(false, { code: "unavailable" }), [{ code: "unavailable", timed_out: false, deadline_ms: FINAL_SYNC_MS, provider: "daytona", at: "number" }]);
  assert.deepEqual(await kept(false, { code: "timeout" }), [{ code: "timeout", timed_out: true, deadline_ms: FINAL_SYNC_MS, provider: "daytona", at: "number" }]);
  assert.deepEqual(await kept(false, undefined), [], "refused for another reason");
  assert.deepEqual(await kept(true, undefined), [], "kept");
  const root = await runRoot(t);
  assert.equal(await keepOf({ keeps: "desktop", keepRow: async () => false })(undefined, root.harness), false, "a computer with no synced folder");
  assert.deepEqual(await root.said(), []);
  assert.equal(keepOf({ keepRow: async () => true }), undefined, "a computer that keeps nothing has no keep");
});

/** A spec's lifecycle as the loop makes it (adapter-loop.ts hostLifecycle), for registerComputerRelease to fill. */
const registered = () => hostLifecycle();

test("the release's phases: a park's runs the settle where it was registered, before a tool host registered after it; the end's stops the meters first and skips the settle; the settle after the capture books it", async (t) => {
  const root = await runRoot(t);
  const order = [];
  const life = hostLifecycle();
  life.register.settle({ ending: () => void order.push("ending"), settle: async () => void order.push("settle") });
  life.register.beforeRelease(() => void order.push("host"));
  const window = () => createReleaseWindow({ releaseBoundMs: 5_000 }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  await window().hooksFor(root.harness)();
  assert.deepEqual(order.splice(0), ["settle", "host"], "a park, a shutdown, a lost claim: in the order registered");
  await window().hooksFor(root.harness, "end")();
  assert.deepEqual(order.splice(0), ["ending", "host"], "the run's end: the meters stop, the settle is left for after the capture");
  await window().hooksFor(root.harness, "settle")();
  assert.deepEqual(order.splice(0), ["settle"], "after the capture: the settle alone");
});
