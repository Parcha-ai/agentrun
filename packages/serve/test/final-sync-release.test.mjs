// A synced folder's final sync, made before the run's end or park is written (the spec's beforeRelease, under the live
// claim): runner/final-sync.ts. What it answered is said on the run's root when it failed or ran out of time, and on
// the runner's log as one alertable line; the run goes on to its end whatever it answered.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as durable from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { FINAL_SYNC_MAX_MS, FINAL_SYNC_MS, finalSyncRelease, keepOf, registerComputerRelease } from "../dist/runner/final-sync.js";
import { Channel } from "../dist/runner/run-channel.js";
import { computerHere } from "../dist/runner/run-child-deps.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";
import { hostLifecycle } from "../dist/runner/adapter-loop.js";
import { computeMeter } from "../dist/compute-cost.js";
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
const told = (lines) => ({ runId: "run-final", log: (line) => void lines.push(line), redact: (text) => text });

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
  assert.deepEqual(await kept(false, { code: "timeout", late: true }), [{ code: "timeout", timed_out: true, deadline_ms: FINAL_SYNC_MS, provider: "daytona", at: "number" }]);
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

/** A copy that moves every `everyMs` until `forMs`, then lands (or, with `forMs` never, goes on), as a folder's sync does. */
const moving = (t, { everyMs, forMs = Infinity, movesFor = forMs }) => {
  let moves = 0;
  const began = Date.now();
  const ticking = setInterval(() => void (Date.now() - began < movesFor && moves++), everyMs);
  t.after(() => clearInterval(ticking));
  const done = new Promise((resolve) => {
    if (forMs === Infinity) return;
    const landing = setTimeout(() => resolve({ ok: true, value: undefined }), forMs);
    t.after(() => clearTimeout(landing));
  });
  return { provider: "daytona", sync: () => done, copy: () => done, moves: () => moves };
};
const roomOf = (leaving) => {
  const room = { ms: 0, extend: (ms) => void (room.ms += ms), ...(leaving ? { leaving } : {}) };
  return room;
};

test("a copy that still moves at its deadline is let finish: it lands, nothing is said, and the bound it ran under moved by what it took past the deadline", async (t) => {
  const root = await runRoot(t);
  const [lines, room] = [[], roomOf()];
  await finalSyncRelease(moving(t, { everyMs: 20, forMs: 600 }), { ...told(lines), deadlineMs: 200 }, { ms: 5_000 })(root.harness, room);
  assert.deepEqual([await root.said(), lines], [[], []]);
  assert.ok(room.ms > 100 && room.ms < 1_500, `the bound moved by ${room.ms} ms`);
});

test("a copy that moved past its deadline and then stands still is given up a deadline after it last moved, with all it was given left unused", async (t) => {
  const root = await runRoot(t);
  const [lines, room, spare] = [[], roomOf(), { ms: 60_000 }];
  const began = Date.now();
  await finalSyncRelease(moving(t, { everyMs: 20, movesFor: 400 }), { ...told(lines), deadlineMs: 200 }, spare)(root.harness, room);
  assert.ok(Date.now() - began < 5_000, "given up, not held");
  assert.ok(spare.ms > 50_000);
  assert.equal((await root.said())[0].data.code, "timeout");
  assert.equal(lines.filter((line) => line.includes("event=final_sync_failed") && line.includes(" code=timeout ")).length, 1);
});

test("a copy that itself answered `timeout` before its deadline failed: it is not said as one that did not finish in time", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  await finalSyncRelease(computer(() => ({ ok: false, error: { code: "timeout", message: PROVIDER_WORDS } })).finalSync, told(lines))(root.harness);
  const [{ data }] = await root.said();
  assert.deepEqual([data.code, data.timed_out, data.deadline_ms], ["timeout", false, FINAL_SYNC_MS]);
  assert.match(data.words, /final sync failed, so .* may be missing/);
  assert.doesNotMatch(data.words, /did not finish within/);
  assert.equal(folderSyncFailedOf(await root.said()).reason, "failed");
});

test("a copy that never stops moving is given up at the hard limit, and says the time it had", async (t) => {
  const root = await runRoot(t);
  const [lines, room, spare] = [[], roomOf(), { ms: 1_500 }];
  const began = Date.now();
  await finalSyncRelease(moving(t, { everyMs: 20 }), { ...told(lines), deadlineMs: 200 }, spare)(root.harness, room);
  const took = Date.now() - began;
  assert.ok(took >= 1_600 && took < 5_000, `cut after ${took} ms`);
  assert.equal(spare.ms, 0);
  assert.ok(Math.abs(room.ms - 1_500) < 1, "the bound never moved past the limit");
  const [{ data }] = await root.said();
  assert.equal(data.timed_out, true);
  assert.ok(data.deadline_ms >= 1_600, "the time it was waited for, not the first deadline");
});

test("a copy that never stops moving ends 45 s after it began, said as files that may be missing, and its computer's time up to then is booked once", async (t) => {
  const root = await runRoot(t);
  const [lines, booked, spent] = [[], [], []];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  t.mock.method(performance, "now", () => Date.now());
  const paid = { admit: async () => ({}), settle: async (id, usd) => void (usd > 0 && spent.push(id)) };
  const meter = computeMeter({ env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" }, ledger: { paid, judges: () => true }, now: () => Date.now(), every: () => () => {}, booked: async (provider, id, ms) => void booked.push([provider, id, ms]), log: () => {} });
  meter.start("daytona", "sb-1", { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null });
  const life = registered();
  const finalSync = { provider: "daytona", sync: () => new Promise(() => {}), copy: async () => undefined, moves: () => Math.floor(Date.now() / 1_000) };
  registerComputerRelease(life.register, { finalSync, ending: () => meter.ending(), settle: () => meter.stopAll() }, told(lines));
  const window = createReleaseWindow({ releaseBoundMs: 35_000 }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  const began = Date.now();
  let took;
  const end = window.hooksFor(root.harness, "end")().then(() => void (took = Date.now() - began));
  for (let step = 0; step < 240 && took === undefined; step += 1) {
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    if (took === undefined) t.mock.timers.tick(250);
  }
  await end;
  await window.hooksFor(root.harness, "settle")();
  await meter.stopAll();
  assert.ok(took >= 45_000 && took <= 45_500, `ended after ${took} ms`);
  const said = await root.said();
  assert.equal(said.length, 1);
  assert.match(said[0].data.words, /did not finish within 45 s, so files .* may be missing/);
  assert.equal(lines.filter((line) => line.includes("event=final_sync_failed") && line.includes(" code=timeout ")).length, 1);
  assert.equal((await root.entries()).filter((entry) => entry.kind === KINDS.releaseCut).length, 0, "the release was not cut");
  assert.deepEqual(booked, [["daytona", "sb-1", took]], "the whole wait, booked once");
  assert.equal(spent.length, new Set(spent).size);
  assert.equal(spent.length, 2, "its CPU and its memory, once each");
});

/** `finalSync` as a run in a process of its own holds it: the runner's, handed over their channel (run-child-deps.ts
 *  computerHere), where every function answers with a promise of its own. */
async function overChannel(t, finalSync) {
  const [left, right] = duplexPair();
  const [runner, child] = [new Channel(left), new Channel(right)];
  t.after(() => (child.close(), runner.close()));
  runner.expose("held", async () => ({ finalSync }));
  const here = await computerHere(await child.call("held", "computer", []));
  assert.equal(typeof here.finalSync.moves().then, "function", "read across the channel");
  return here.finalSync;
}

test("a copy read over the run's channel that stands still is given up at its deadline, with nothing of the allowance used; one whose count is never answered too", async (t) => {
  for (const moves of [() => 7, () => new Promise(() => {}), () => { throw new Error("gone"); }]) {
    const root = await runRoot(t);
    const [lines, room, spare] = [[], roomOf(), { ms: 20_000 }];
    const still = await overChannel(t, { provider: "daytona", sync: () => new Promise(() => {}), copy: async () => undefined, moves });
    const began = Date.now();
    await finalSyncRelease(still, { ...told(lines), deadlineMs: 400 }, spare)(root.harness, room);
    assert.ok(Date.now() - began < 10_000, "given up, not held");
    assert.deepEqual([spare.ms, room.ms], [20_000, 0]);
    const [{ data }] = await root.said();
    assert.deepEqual([data.code, data.timed_out], ["timeout", true]);
  }
});

test("a copy read over the run's channel that still moves at its deadline is let finish", async (t) => {
  const root = await runRoot(t);
  const [lines, room] = [[], roomOf()];
  await finalSyncRelease(await overChannel(t, moving(t, { everyMs: 20, forMs: 1_500 })), { ...told(lines), deadlineMs: 500 }, { ms: 20_000 })(root.harness, room);
  assert.deepEqual([await root.said(), lines], [[], []]);
  assert.ok(room.ms > 0);
});

test("a copy that left out entries names them on the run's root, across the run's channel and at a park's keep too, cut of the run's secrets, and how many there and on the log, never which; one that left more unsaved says that other files may be missing, with no number", async (t) => {
  const unkept = { named: [{ path: "made-up-secret\\b", dir: false, reason: "name" }], count: 1, entries: 3 };
  const cut = (text) => text.replaceAll("made-up-secret", "[redacted]");
  const shown = 'Not saved in the run\'s folder: "[redacted]\\\\b" (its name holds a backslash: rename or remove it).';
  const over = "The run's folder holds more than can be saved, so 7 files and folders of it were not saved.";
  const [rest, more] = ["The rest is saved.", "Other files written since the last sync may be missing too."];
  const answer = (code, unsaved) => ({ ok: false, error: { code, message: "not saved", unsaved: { paths: [], left: () => true, ...unsaved } } });
  for (const [final, words, leftOut] of [
    [answer("refused", { unkept }), `${shown} ${rest}`, 3],
    [answer("limit", { leftEntries: 7 }), `${over} ${rest}`, 7],
    [answer("limit", { leftEntries: 7, unkept }), `${over} ${shown} ${rest}`, 10],
    [answer("refused", { unkept, paths: ["slow.bin"] }), `${shown} ${more}`, undefined],
    [answer("limit", { leftEntries: 7, paths: ["slow.bin"] }), `${over} ${more}`, undefined],
    [answer("limit", { leftEntries: 7, unkept, paths: ["slow.bin"] }), `${over} ${shown} ${more}`, undefined],
    [{ ok: false, error: { code: "unreachable", message: "the computer is away" } }, "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder.", undefined],
    [{ ok: false, error: { code: "refused", message: "a folder was still changing", changing: true } }, "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder.", undefined],
  ]) {
    const root = await runRoot(t);
    const lines = [];
    await finalSyncRelease(await overChannel(t, { provider: "daytona", sync: async () => final, copy: async () => undefined, moves: () => 1 }), { ...told(lines), redact: cut })(root.harness, roomOf());
    assert.deepEqual((await root.said()).map(({ data }) => [data.words, data.left_out, "left_out" in data]), [[words, leftOut, leftOut !== undefined]]);
    assert.equal(lines.length, 1);
    assert.equal(/ left_out=(\d+)/.exec(lines[0])?.[1], leftOut?.toString());
    assert.equal(/ changing=(\d+)/.exec(lines[0])?.[1], final.error.changing ? "1" : undefined, "only where a folder was still changing");
    assert.ok(!("changing" in (await root.said())[0].data), "on the log alone");
    assert.doesNotMatch(lines[0], /backslash|made-up/);
  }
  const root = await runRoot(t);
  const keep = keepOf({ keeps: "sandbox", keepRow: async () => false, finalSync: { provider: "daytona", lostAtKeep: async () => ({ code: "refused", unkept, leftOut: 3 }) } }, cut);
  assert.equal(await keep(undefined, root.harness), false);
  assert.deepEqual((await root.said()).map(({ data }) => [data.words, data.left_out]), [[`${shown} The rest is saved.`, 3]]);
});

test("a wait on a copy holds no process open once its release has left it", async () => {
  const module = JSON.stringify(new URL("../dist/runner/final-sync.js", import.meta.url).href);
  const script = `const { finalSyncRelease } = await import(${module});
let moves = 0;
void finalSyncRelease({ provider: "daytona", sync: () => new Promise(() => {}), moves: () => (moves += 1) }, { runId: "r", log: () => {}, deadlineMs: 50_000 })({ commit: async () => {} }, { extend: () => {} });
setTimeout(() => console.log("moves", moves > 0), 1_200);`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 40_000 });
  assert.equal(stdout.trim(), "moves true", "the wait was under way");
});

test("one limit a claim: what the copy before a look-back used past its deadline is gone for the final one", async (t) => {
  const root = await runRoot(t);
  const life = registered();
  registerComputerRelease(life.register, { finalSync: moving(t, { everyMs: 20 }) }, { ...told([]), deadlineMs: 100 });
  assert.equal(life.beforeJobEnd.length, 1);
  assert.ok(FINAL_SYNC_MAX_MS > FINAL_SYNC_MS && FINAL_SYNC_MAX_MS <= 45_000);
  // The same allowance, small enough to use up here: two hooks made on one.
  const spare = { ms: 300 };
  const [first, second] = [roomOf(), roomOf()];
  await finalSyncRelease(moving(t, { everyMs: 20 }), { ...told([]), deadlineMs: 100 }, spare)(root.harness, first);
  await finalSyncRelease(moving(t, { everyMs: 20 }), { ...told([]), deadlineMs: 100 }, spare)(root.harness, second);
  assert.ok(Math.abs(first.ms - 300) < 1);
  assert.equal(second.ms, 0);
});

test("the two copies a claim registers share its one allowance: the first uses it up, and the second ends at its own deadline though it moves", async (t) => {
  const root = await runRoot(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  t.mock.method(performance, "now", () => Date.now());
  const life = registered();
  const finalSync = { provider: "daytona", sync: () => new Promise(() => {}), copy: () => new Promise(() => {}), moves: () => Math.floor(Date.now() / 1_000) };
  registerComputerRelease(life.register, { finalSync }, told([]));
  const waited = async (hook) => {
    const [room, began] = [roomOf(), Date.now()];
    let took;
    const over = hook(root.harness, room).then(() => void (took = Date.now() - began));
    for (let step = 0; step < 240 && took === undefined; step += 1) {
      for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      if (took === undefined) t.mock.timers.tick(250);
    }
    await over;
    return { room: room.ms, took };
  };
  const first = await waited(life.beforeJobEnd[0]);
  assert.ok(first.took >= FINAL_SYNC_MAX_MS && first.took <= FINAL_SYNC_MAX_MS + 500, `${first.took} ms`);
  const second = await waited(life.beforeRelease[0]);
  assert.ok(second.took >= FINAL_SYNC_MS && second.took <= FINAL_SYNC_MS + 500, `${second.took} ms`);
  assert.deepEqual([first.room, second.room], [FINAL_SYNC_MAX_MS - FINAL_SYNC_MS, 0]);
});

test("a copy before the look-back that still moves when a stop comes is left to the release's own, and says nothing", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const life = registered();
  registerComputerRelease(life.register, { finalSync: moving(t, { everyMs: 20 }) }, { ...told(lines), deadlineMs: 100 });
  const began = Date.now();
  await life.beforeJobEnd[0](root.harness, roomOf(() => Date.now() - began > 300));
  assert.ok(Date.now() - began < 3_000);
  assert.deepEqual([await root.said(), lines], [[], []]);
});

test("the release's bound moves with a copy that still moves, so the hooks after it run; a close's cut does not move; a hook that stands still is cut at the bound as before", async (t) => {
  const root = await runRoot(t);
  const run = async ({ finalSync, releaseBy }) => {
    const [ran, held] = [[], []];
    const life = registered();
    registerComputerRelease(life.register, { finalSync }, { ...told([]), deadlineMs: 100 });
    life.register.beforeRelease(() => void ran.push("next"));
    const window = createReleaseWindow({ releaseBoundMs: 300, releaseMarginMs: 50, releaseHeld: (ms) => void held.push(ms), ...(releaseBy ? { releaseBy } : {}) }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
    const before = (await root.entries()).filter((entry) => entry.kind === KINDS.releaseCut).length;
    const began = Date.now();
    await window.hooksFor(root.harness)();
    const cuts = (await root.entries()).filter((entry) => entry.kind === KINDS.releaseCut).length - before;
    return { ran, cuts, took: Date.now() - began, held: held.reduce((sum, ms) => sum + ms, 0) };
  };
  const finished = await run({ finalSync: moving(t, { everyMs: 20, forMs: 900 }) });
  assert.deepEqual([finished.ran, finished.cuts], [["next"], 0], "past the bound of 300 ms, and not cut");
  assert.ok(finished.held > 300, "what waits on the process is told");
  const by = Date.now() + 500;
  const closed = await run({ finalSync: moving(t, { everyMs: 20 }), releaseBy: () => by });
  assert.deepEqual([closed.ran, closed.cuts], [[], 1], "the close's window cuts it");
  assert.ok(closed.took < 2_000);
  const stuck = await run({ finalSync: { provider: "daytona", sync: () => new Promise(() => {}), copy: async () => undefined, moves: () => 0 } });
  assert.deepEqual([stuck.ran, stuck.cuts, stuck.held], [["next"], 0, 0], "given up at its deadline, the bound where it was");
});

/** One claim's release on a mock clock, its real limits and a close whose cut comes at `closeMs`. `finalSync(at)` makes the
 *  computer's sync, `at(ms, answer)` a promise settled then; `over` hands it on (a channel). Runs on to `untilMs`. */
async function closedRelease(t, { finalSync, closeMs, untilMs = closeMs + 60_000, over = async (one) => one, after }) {
  const root = await runRoot(t);
  const [lines, held] = [[], []];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  t.mock.method(performance, "now", () => Date.now());
  const began = Date.now();
  const due = [];
  const at = (ms, answer) => new Promise((resolve, reject) => void due.push({ ms, run: () => (answer instanceof Error ? reject(answer) : resolve(answer)) }));
  const life = registered();
  registerComputerRelease(life.register, { finalSync: await over(finalSync(at)) }, told(lines));
  if (after) life.register.beforeRelease(() => after(at));
  const window = createReleaseWindow({ releaseBoundMs: 35_000, releaseBy: () => began + closeMs, releaseHeld: (ms) => void held.push([Date.now() - began, ms]) }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  let took;
  let notesAtEnd;
  const end = window.hooksFor(root.harness)().then(async () => {
    took = Date.now() - began;
    notesAtEnd = (await root.said()).length;
  });
  while (Date.now() - began < untilMs) {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
    for (const one of due.splice(0)) one.ms <= Date.now() - began ? one.run() : due.push(one);
  }
  await end;
  const entries = await root.entries();
  t.mock.timers.reset();
  t.mock.restoreAll();
  return { took, notesAtEnd, held, notes: await root.said(), lines: lines.filter((line) => line.includes("event=final_sync_failed")), kinds: entries.map((entry) => entry.kind).filter((kind) => kind === FOLDER_SYNC_FAILED || kind === KINDS.releaseCut) };
}
const counting = () => Math.floor(Date.now() / 1_000);
const LANDED = { ok: true, value: undefined };
const REFUSED = { ok: false, error: { code: "unavailable", message: PROVIDER_WORDS } };

test("a close that cuts the release while the last copy still moves says on the run, once and before the cut is written, that files may be missing; what the copy answers after is not said", async (t) => {
  for (const over of [undefined, (one) => overChannel(t, one)]) {
    for (const answer of [undefined, LANDED, REFUSED, new Error(PROVIDER_WORDS)]) {
      const name = `${over ? "over the channel" : "in the runner"}, then ${answer === undefined ? "nothing" : answer === LANDED ? "landed" : "failed"}`;
      const run = await closedRelease(t, { closeMs: 20_000, over, finalSync: (at) => ({ provider: "daytona", sync: () => (answer === undefined ? new Promise(() => {}) : at(20_500, answer)), copy: async () => undefined, moves: counting }) });
      assert.deepEqual(run.kinds, [FOLDER_SYNC_FAILED, KINDS.releaseCut], name);
      assert.deepEqual([run.notesAtEnd, run.lines.length], [1, 1], name);
      assert.ok(run.took >= 20_000 && run.took <= 21_000, `${name}: the close is not held, ${run.took} ms`);
      assert.match(run.notes[0].data.words, /did not finish within 20 s, so files .* may be missing/, name);
      assert.deepEqual([run.notes[0].data.code, run.notes[0].data.timed_out], ["timeout", true], name);
      assert.deepEqual(run.held.filter(([ms]) => ms > 21_500), [], `${name}: nothing more is asked for once cut`);
    }
  }
});

test("a close shorter than the copy's own deadline says it too, moving or not", async (t) => {
  for (const moves of [counting, () => 0]) {
    const run = await closedRelease(t, { closeMs: 8_000, finalSync: () => ({ provider: "daytona", sync: () => new Promise(() => {}), copy: async () => undefined, moves }) });
    assert.deepEqual([run.kinds, run.lines.length], [[FOLDER_SYNC_FAILED, KINDS.releaseCut], 1]);
    assert.match(run.notes[0].data.words, /did not finish within 8 s/);
  }
});

test("a copy that landed, or was said, before a close's cut is not said at it", async (t) => {
  const hangs = () => new Promise(() => {});
  const landed = await closedRelease(t, { closeMs: 20_000, after: hangs, finalSync: (at) => ({ provider: "daytona", sync: () => at(17_000, LANDED), copy: async () => undefined, moves: counting }) });
  assert.deepEqual([landed.kinds, landed.lines], [[KINDS.releaseCut], []]);
  const failed = await closedRelease(t, { closeMs: 20_000, after: hangs, finalSync: (at) => ({ provider: "daytona", sync: () => at(17_000, REFUSED), copy: async () => undefined, moves: counting }) });
  assert.deepEqual([failed.kinds, failed.lines.length, failed.notes[0].data.code], [[FOLDER_SYNC_FAILED, KINDS.releaseCut], 1, "unavailable"]);
});

test("a close that comes during the copy before a look-back leaves it to the final one, whose cut says it once", async (t) => {
  const root = await runRoot(t);
  const lines = [];
  const life = registered();
  registerComputerRelease(life.register, { finalSync: moving(t, { everyMs: 20 }) }, { ...told(lines), deadlineMs: 5_000 });
  const began = Date.now();
  await life.beforeJobEnd[0](root.harness, roomOf(() => Date.now() - began > 200));
  assert.equal((await root.said()).length, 0, "left, and not said");
  const by = Date.now() + 500;
  const window = createReleaseWindow({ releaseBoundMs: 5_000, releaseBy: () => by }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  await window.hooksFor(root.harness)();
  assert.deepEqual([(await root.said()).length, lines.length], [1, 1]);
});

test("only the run's end asks its last copy as the last one: a park's and a hand-over's are as they were", async (t) => {
  const root = await runRoot(t);
  const asked = [];
  const life = registered();
  registerComputerRelease(life.register, { finalSync: { provider: "daytona", sync: async (how) => (asked.push(how), LANDED), copy: async () => LANDED } }, told([]));
  const window = () => createReleaseWindow({ releaseBoundMs: 5_000 }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  await window().hooksFor(root.harness)();
  await window().hooksFor(root.harness, "end")();
  assert.deepEqual(asked, [undefined, { last: true }]);
});

test("a file not saved at the copy before the look-back is said by the final sync alone: nothing where that lands, once where it does not", async (t) => {
  const unsaved = { ok: false, error: { code: "refused", message: "f is not saved", unsaved: { paths: ["f"] } } };
  for (const [final, said] of [[LANDED, 0], [unsaved, 1]]) {
    const root = await runRoot(t);
    const lines = [];
    const life = registered();
    registerComputerRelease(life.register, { finalSync: { provider: "daytona", sync: async () => final, copy: async () => unsaved } }, told(lines));
    await life.beforeJobEnd[0](root.harness, roomOf());
    assert.deepEqual([(await root.said()).length, lines.length], [0, 0]);
    await life.beforeRelease[0](root.harness, { ...roomOf(), ending: true });
    assert.deepEqual([(await root.said()).length, lines.length], [said, said]);
  }
});

for (const mode of ["left", "threw", "silent", "close"]) test("the cancel pack keeps its time when ending programs: " + mode, { timeout: 16_000 }, async t => {
  const lines = [], order = [], hooks = [];
  const one = computer(() => { order.push("pack"); return { ok: true, value: undefined }; });
  one.quietBeforePack = async () => {
    order.push("quiet");
    if (mode === "silent") return new Promise(() => {});
    if (mode === "threw") throw new Error("private-program");
    return false;
  };
  const [left, right] = duplexPair();
  const [runner, child] = [new Channel(left), new Channel(right)];
  t.after(() => { child.close(); runner.close(); });
  runner.expose("held", async () => one);
  const here = await computerHere(await child.call("held", "computer", []));
  registerComputerRelease({ beforeRelease: hook => hooks.push(hook), beforeJobEnd() {}, releaseCut() {}, settle() {} },
    here, told(lines), async () => { order.push("background"); });
  let held = 0;
  const began = performance.now();
  for (const hook of hooks) await hook({}, { ending: true, cancelled: true, extend: ms => held += ms,
    left: () => mode === "close" ? FINAL_SYNC_MAX_MS : Infinity });
  assert.deepEqual(order, mode === "close" ? ["pack"] : ["background", "quiet", "pack"]);
  assert.equal(lines.length, mode === "close" ? 0 : 1);
  if (lines.length) {
    assert.match(lines[0], /run run-final/);
    assert.doesNotMatch(lines[0], /private-program/);
  }
  if (mode === "silent") {
    assert.ok(held >= 10_000 && held <= 10_500);
    assert.ok(performance.now() - began < 12_000);
  }
});
