// A run whose end made no census (none within censusMs, or one that failed) writes "unscanned" in the place of the
// secrets it erased, and its files are withheld from a cut read after it. That marker is recoverable: it holds a keyed
// MAC of each value the end erased (never a value) and the census before it (run-census.ts CensusMarker). Two paths
// count the files again and write the census in the marker's place: the runner's one retry in the background, with the
// values it opened before the end erased them; and an operator's `agentrun-serve recensus` (recensusRun), with the values
// handed again. A continued run's next end leaves the marker. Each is written only while the
// launch still holds that exact marker and no sealed secrets (Runs.recensus). Over a real store and the Archil fake (a
// Mode 2 run, as in the incident this answers); nothing leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import * as censusModule from "../dist/run-census.js";
import { censusOf, heldMac, isCensusMarker, markerOver, newTally, pathMac, recensusRun, recensusValues, runCensus } from "../dist/run-census.js";
import { runCutValues } from "../dist/run-cut.js";
import { readRunFile } from "../dist/run-reads-over-store.js";
import { recensusMain } from "../dist/recensus-command.js";
import { forgetCount } from "../dist/run-count-left.js";
import { checkedFile } from "../dist/run-file-checked.js";
import { keyEnded, keySum, sha256Of } from "../dist/run-keys-ended.js";
import { startRunner } from "../dist/runner/runner.js";
import { metricLine } from "../dist/runner/runner-metrics.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { writeRecensus } from "../dist/store/sqlite/run-launch.js";
import { CENSUS_UNSCANNED } from "../dist/store/store.js";
import { serverRunWorkspace } from "../dist/workspace/server-run-workspace.js";
import { folderMarks, runFolderMounted } from "../dist/workspace/folder-mounted.js";
import { runKey } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fauxLoops, STEADY_LEASE, sleep } from "./runner-support.mjs";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const TOOL_KEY = "fake-recensus-tool-value-0123456789";
const OTHER_KEY = "fake-recensus-other-value-9876543210";
const THIRD_KEY = "fake-recensus-third-value-5647382910";
const ARCHIL_KEY = "fake-recensus-archil-account-key";
const SETTINGS = { region: "aws-us-east-1", s3Url: "https://s3.archil.example" };
const DISK = "dsk-0000000000000fb2";
const ENV = { ARCHIL_API_KEY: ARCHIL_KEY, AGENTRUN_ARCHIL_REGION: SETTINGS.region, AGENTRUN_ARCHIL_S3_URL: SETTINGS.s3Url };
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 50 };
const NOTES = `key ${TOOL_KEY} end\n`;

/** A loop that throws at its start: the runner ends the run failed itself (endRun), census first. */
const failingLoop = () => ({
  start: async () => {
    throw new Error("the loop failed");
  },
  command: async () => ({ refused: "not in this test" }),
  stop: async () => {},
});

/** A Mode 2 store with run-1 handed TOOL_KEY, its folder on the Archil fake holding notes.md that names it. `disk.fail`
 *  (a count of list calls to fail), `disk.delayMs` (the next list call held that long) and `disk.readFail` (a count of
 *  reads to fail) stand for an Archil slow or down. */
async function mode2Run(t) {
  const { store, dir, file } = await storeOn(t);
  await agentWithRevision(store);
  await saveArchilSettings(store, SETTINGS);
  await storeAgentDisk(store, "agent-1", { diskId: DISK });
  const sealKey = randomBytes(32);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Answer." } }, sealed: sealRunLaunch(sealKey, "run-1", { keys: { TOOL_KEY } }) });
  const fake = new FakeArchilDisk();
  const root = runKey("agent-1", "run-1");
  fake.dirs.add(root);
  fake.files.set(`${root}/notes.md`, Buffer.from(NOTES));
  const gate = { fail: 0, delayMs: 0, readFail: 0 };
  const disk = new Proxy(fake, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "getRange") {
        return async (...args) => {
          if (gate.readFail > 0) {
            gate.readFail -= 1;
            throw Object.assign(new Error("not-a-secret-archil-read-down"), { code: "EIO" });
          }
          return value.apply(target, args);
        };
      }
      if (property !== "listPage") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        if (gate.delayMs) {
          const ms = gate.delayMs;
          gate.delayMs = 0;
          await sleep(ms);
        }
        if (gate.fail > 0) {
          gate.fail -= 1;
          throw Object.assign(new Error("not-a-secret-archil-down notes.md"), { code: "EIO" });
        }
        return value.apply(target, args);
      };
    },
  });
  // The server's log of Archil's own words, which the cut read's and the census's workspace say, kept off the test's.
  const options = { data: dir, sealKey, env: ENV, makeDisk: () => disk, log: () => {} };
  return { store, dir, file, sealKey, gate, disk: fake, options, census: runCensus(store, options) };
}

/** Runs run-1 to its end on a runner under `census` (censusMs `censusMs`), and the runner's events, collected until
 *  `done(events)` holds (5 s at most). `completes`: its loop ends it completed (a journal commit carries its end), else
 *  its loop throws and the runner ends it failed. The runner is closed before it answers. */
async function endRun(t, run, { censusMs, done, completes = false }) {
  const { store, census } = run;
  const events = [];
  // One faux loop per run across its turns: a continued run's next turn goes on the conversation its first turn rooted.
  const createLoop = completes ? (run.loops ??= fauxLoops({ turns: 1 })).createLoop : failingLoop;
  const runner = startRunner({ store, createLoop, name: "runner-a", census, censusMs, onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => runner.close());
  const until = Date.now() + 5_000;
  while (Date.now() < until && !done(events)) await sleep(20);
  assert.ok(done(events), `the events came: ${JSON.stringify(events.map((event) => event.type))}`);
  // Closed once its events are in, so a later runner of the test is the one that claims the run next.
  await runner.close();
  return events;
}

/** Waits for run-1's turn to have ended completed (its state "ended"): the census event comes before the end's write. */
async function turnEnded(run) {
  for (const until = Date.now() + 5_000; Date.now() < until && (await run.store.runs.get("run-1")).state !== "ended"; ) await sleep(20);
  assert.equal((await run.store.runs.get("run-1")).state, "ended", "the turn ended completed");
}

/** A cut read of run-1's `path` (GET /v2/runs/{id}/files/{path}?cut=run), through the route's own reader: [status, text or
 *  error code]. */
async function cutRead({ store, sealKey, options }, path) {
  const deps = {
    withheld: async () => false,
    runWorkspace: (_, runId) => serverRunWorkspace(store, runId, options),
    cutValues: (_, runId) => runCutValues({ serverSecrets: () => [], sealKey }, store, runId),
    runFacts: async () => undefined,
    context: BACKGROUND_CONTEXT,
    sealKey,
  };
  const res = { status: undefined, body: undefined, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  try {
    await readRunFile(store, "run-1", path, { method: "GET" }, res, new URL(`http://server.test/runs/run-1/files/${path}?cut=run`), deps);
    return [res.status, Buffer.from(res.body).toString("utf8")];
  } catch (error) {
    return [error.status ?? 500, error.code];
  }
}

/** run-1's `path` as a mounted run's file is sent: [status, text or error code, the retry's wait]. */
async function sentRead({ store, sealKey, options }, path) {
  try {
    const sent = await checkedFile(store, "run-1", await serverRunWorkspace(store, "run-1", options), path, { sealKey, cutValues: (runId) => runCutValues({ serverSecrets: () => [], sealKey }, store, runId) });
    return [200, Buffer.from(await sent.read(path)).toString("utf8")];
  } catch (error) {
    return [error.status ?? 500, error.code, error.headers?.["retry-after"]];
  }
}

test("files checked as read, 27", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const counted = (events) => events.some((event) => event.type === "census" || event.type === "census-failed");
  const turn = async (keys, files) => {
    if (keys) await run.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } }, { launchSealed: sealRunLaunch(run.sealKey, "run-1", { keys }) });
    for (const [path, text] of Object.entries(files)) run.disk.files.set(`${runKey("agent-1", "run-1")}/${path}`, Buffer.from(text));
    await endRun(t, run, { completes: true, censusMs: 5_000, done: counted });
    await turnEnded(run);
  };
  const gone = (...values) => keyEnded(run.store, "run-1", values.map((value) => keySum(run.sealKey, "run-1", sha256Of(value))));
  await turn(undefined, {});
  await turn({ TOOL_KEY: OTHER_KEY }, { "second.md": `both ${OTHER_KEY}\n` });
  await turn({ TOOL_KEY: THIRD_KEY }, { "third.md": "third\n" });
  const texts = { "notes.md": "key [redacted] end\n", "second.md": "both [redacted]\n", "third.md": "third\n" };
  const shown = async () => Object.fromEntries(await Promise.all(Object.keys(texts).map(async (path) => [path, [await cutRead(run, path), await sentRead(run, path)]])));
  const sent = (path) => [[200, texts[path]], [200, texts[path]]];
  const checking = [[503, "unavailable"], [503, "unavailable", "5"]];
  assert.deepEqual(await shown(), { "notes.md": sent("notes.md"), "second.md": checking, "third.md": checking });
  const row = await run.store.runs.launchWithCensus("run-1");
  assert.equal(row.census.includes(TOOL_KEY), false);
  const { soon } = JSON.parse(row.census);
  assert.ok(soon > Date.now() && soon < Date.now() + 3_600_000);
  t.mock.method(Date, "now", () => soon + 1);
  assert.deepEqual((await shown())["second.md"], [[403, "forbidden"], [403, "forbidden", undefined]]);
  await gone(TOOL_KEY);
  assert.deepEqual(await shown(), { "notes.md": sent("notes.md"), "second.md": sent("second.md"), "third.md": [[403, "forbidden"], [403, "forbidden", undefined]] });
  await gone(OTHER_KEY);
  await gone(OTHER_KEY);
  assert.deepEqual(await shown(), { "notes.md": sent("notes.md"), "second.md": sent("second.md"), "third.md": sent("third.md") });
});

/** The fields of a metric line (print.ts logLine: `at=<ISO> event=<name> key=value ...`), its time left out. */
const fields = (line) => Object.fromEntries(line.split(" ").slice(1).map((pair) => pair.split("=")));

test("an end whose census fails writes a recoverable marker, and the runner's one retry writes the census in its place: a cut read is 200 again", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  run.gate.fail = 1;
  const events = await endRun(t, run, { censusMs: 5_000, done: (events) => events.some((event) => (event.type === "census" && event.retry) || event.type === "census-retry-failed") });
  const failed = events.find((event) => event.type === "census-failed");
  assert.equal(failed.cause, "UNAVAILABLE", "a backend that fails is UNAVAILABLE, never its message");
  const line = fields(metricLine("runner-a", failed));
  assert.deepEqual(Object.keys(line), ["event", "runner", "run", "cause", "ms", "files", "bytes", "level"], "the failure line keeps its name and fields, ms, files and bytes after them, and its level last");
  assert.equal(line.event, "runner_census_failed");
  assert.match(line.ms, /^\d+$/);
  const retried = events.find((event) => event.type === "census" && event.retry);
  assert.ok(retried, JSON.stringify(events.filter((event) => event.type.startsWith("census"))));
  assert.deepEqual({ ...fields(metricLine("runner-a", retried)), ms: "N" }, { event: "runner_census", runner: "runner-a", run: "run-1", ms: "N", files: "1", bytes: String(Buffer.byteLength(NOTES)), capped: "0", retry: "1" });

  const launch = await run.store.runs.launchWithCensus("run-1");
  assert.equal(launch.sealed, null, "its end erased what it was handed");
  const census = JSON.parse(launch.census);
  assert.ok(census.files[pathMac(run.sealKey, "notes.md")], `a real census in the marker's place: ${launch.census}`);
  assert.equal(launch.census.includes(TOOL_KEY), false, "no secret in the census");
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"], "the cut read answers again, cut where the key sat");
  const said = JSON.stringify(events);
  assert.equal(said.includes("not-a-secret-archil-down") || said.includes(TOOL_KEY), false, "no error message, path or key in any event");
});

test("an end whose census runs out of time leaves it going: the retry takes its answer within its own budget, with no second walk", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  run.gate.delayMs = 700;
  const events = await endRun(t, run, { censusMs: 500, done: (events) => events.some((event) => (event.type === "census" && event.retry) || event.type === "census-retry-failed") });
  const failed = events.find((event) => event.type === "census-failed");
  assert.equal(failed.cause, "timeout");
  // The wait, give or take a timer's jitter: Node's 500 ms timer can fire a fraction of a ms early by performance.now(),
  // which the line rounds (499 seen under a loaded full run).
  assert.ok(failed.ms >= 495, `the failure line's ms is the wait: ${failed.ms}`);
  const retried = events.find((event) => event.type === "census" && event.retry);
  assert.ok(retried, JSON.stringify(events.filter((event) => event.type.startsWith("census"))));
  assert.equal(retried.files, 1);
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

test("the retry has its own bound, longer than the end's wait: a count still going past twice censusMs is written", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  // The listing alone takes four times the end's wait: the end gives up at 300 ms, and the retry is still within its own.
  run.gate.delayMs = 1_200;
  const events = await endRun(t, run, { censusMs: 300, done: (events) => events.some((event) => (event.type === "census" && event.retry) || event.type === "census-retry-failed") });
  assert.equal(events.find((event) => event.type === "census-failed").cause, "timeout");
  assert.equal(events.find((event) => event.type === "census-retry-failed"), undefined, "the retry did not run out of time");
  const retried = events.find((event) => event.type === "census" && event.retry);
  assert.ok(retried, JSON.stringify(events.filter((event) => event.type.startsWith("census"))));
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

test("a census made at the end says ms, files, bytes and capped=0 on its line, and no retry", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  const events = await endRun(t, run, { censusMs: 5_000, done: (events) => events.some((event) => event.type === "ended" || event.type === "census") });
  await sleep(200);
  const made = events.filter((event) => event.type === "census");
  assert.equal(made.length, 1);
  assert.deepEqual({ ...fields(metricLine("runner-a", made[0])), ms: "N" }, { event: "runner_census", runner: "runner-a", run: "run-1", ms: "N", files: "1", bytes: String(Buffer.byteLength(NOTES)), capped: "0" });
  assert.equal(events.some((event) => event.type === "census-failed"), false);
});

test("a census whose walk a cap cut short says capped=1; one that fails says how far it got", () => {
  assert.equal(fields(metricLine("r", { type: "census", runId: "run-1", ms: 12, files: 2000, bytes: 9, capped: true })).capped, "1");
  assert.deepEqual(fields(metricLine("r", { type: "census-failed", runId: "run-1", cause: "timeout", ms: 60000, files: 812, bytes: 40960 })), { event: "runner_census_failed", runner: "r", run: "run-1", cause: "timeout", ms: "60000", files: "812", bytes: "40960", level: "warn" });
  assert.deepEqual(fields(metricLine("r", { type: "census-retry-failed", runId: "run-1", cause: "moved", ms: 5, files: 1, bytes: 2 })), { event: "runner_census_retry_failed", runner: "r", run: "run-1", cause: "moved", ms: "5", files: "1", bytes: "2", level: "warn" });
});

/** Run-1 completed with the marker and no census: its end's count and its one retry both failed (Archil down for both). */
async function endedUnscanned(t) {
  const run = await mode2Run(t);
  run.gate.fail = 2;
  const events = await endRun(t, run, { completes: true, censusMs: 5_000, done: (events) => events.some((event) => event.type === "census-retry-failed") });
  assert.equal(events.find((event) => event.type === "census-retry-failed").cause, "UNAVAILABLE");
  const launch = await run.store.runs.launchWithCensus("run-1");
  assert.equal(launch.sealed, null);
  assert.ok(isCensusMarker(launch.census), `the marker: ${launch.census}`);
  assert.equal(launch.census.includes(TOOL_KEY), false, "the marker holds no value");
  assert.ok(JSON.parse(launch.census).held.includes(heldMac(run.sealKey, TOOL_KEY)), "the marker holds the key's keyed MAC");
  assert.deepEqual(await cutRead(run, "notes.md"), [403, "forbidden"], "withheld under the marker");
  return run;
}

test("an operator's re-census with the values the run was handed writes its census in the marker's place; one short of them is refused", { timeout: 30_000 }, async (t) => {
  const run = await endedUnscanned(t);
  const before = (await run.store.runs.launchWithCensus("run-1")).census;
  const short = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { OTHER_KEY } })), run.options);
  assert.equal(short.refused, "uncovered", JSON.stringify(short));
  assert.equal((await run.store.runs.launchWithCensus("run-1")).census, before, "nothing written");
  const none = await recensusRun(run.store, "run-1", [], run.options);
  assert.equal(none.refused, "uncovered");
  const wrongSeal = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY } })), { ...run.options, sealKey: randomBytes(32) });
  assert.equal(wrongSeal.refused, "uncovered", "another seal key matches no MAC");

  const done = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY }, values: [OTHER_KEY] })), run.options);
  assert.equal(done.written, true, JSON.stringify(done));
  assert.deepEqual([done.tally.files, done.tally.bytes, done.tally.capped], [1, Buffer.byteLength(NOTES), false]);
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
  const again = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY } })), run.options);
  assert.equal(again.refused, "counted", "a run with a census is not counted again");
});

test("an operator's re-census refuses a run it can't count: not there, not ended, holding secrets, the bare marker, no census", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  const values = recensusValues(JSON.stringify({ keys: { TOOL_KEY } }));
  assert.equal((await recensusRun(run.store, "run-9", values, run.options)).refused, "not_found");
  assert.equal((await recensusRun(run.store, "run-1", values, run.options)).refused, "not_ended", "queued: its own end counts it");
  const ended = await endedUnscanned(t);
  const marker = (await ended.store.runs.launchWithCensus("run-1")).census;
  // A message to it seals secrets again: its next end counts.
  await ended.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } }, { launchSealed: sealRunLaunch(ended.sealKey, "run-1", { keys: { TOOL_KEY } }) });
  assert.equal((await recensusRun(ended.store, "run-1", values, ended.options)).refused, "not_ended");
  assert.equal(await ended.store.runs.recensus("run-1", JSON.stringify({ v: 1, files: {} }), { json: marker }), "moved", "the store refuses it too: the launch holds sealed secrets");
  assert.equal(recensusValues("[1]"), undefined, "a list is no values");
  assert.equal(recensusValues(JSON.stringify({ values: [1] })), undefined, "values are text");
});

test("an operator's re-census whose write is slower than its time waits for the write and reports what it did", { timeout: 30_000 }, async (t) => {
  const run = await endedUnscanned(t);
  const runs = run.store.runs;
  // The store's write held past the count's deadline (a database waiting on another writer): the write still lands, so
  // the command must say "written", never "Nothing was written".
  const slow = new Proxy(runs, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "recensus") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        await sleep(800);
        return value.apply(target, args);
      };
    },
  });
  const store = new Proxy(run.store, { get: (target, property) => (property === "runs" ? slow : Reflect.get(target, property, target)) });
  const done = await recensusRun(store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY } })), { ...run.options, ms: 400 });
  assert.equal(done.written, true, JSON.stringify(done));
  assert.ok(!isCensusMarker((await runs.launchWithCensus("run-1")).census), "the census is in the marker's place");
});

test("a census's tally counts what it read: a read that fails adds no file and no bytes", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  const workspace = await serverRunWorkspace(run.store, "run-1", run.options);
  run.gate.readFail = 1;
  const failed = newTally();
  await censusOf(workspace, [TOOL_KEY], run.sealKey, failed);
  assert.deepEqual(failed, { files: 0, bytes: 0, capped: false });
  const read = newTally();
  await censusOf(workspace, [TOOL_KEY], run.sealKey, read);
  assert.deepEqual(read, { files: 1, bytes: Buffer.byteLength(NOTES), capped: false });
});

test("the store writes a census over a marker only while the launch holds that exact marker and no sealed secrets", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const sealKey = randomBytes(32);
  const sealed = sealRunLaunch(sealKey, "run-1", { keys: { TOOL_KEY } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {}, sealed });
  const marker = markerOver(null, [TOOL_KEY], sealKey);
  const census = JSON.stringify({ v: 1, files: {} });
  assert.equal(await store.runs.recensus("run-1", census, { json: marker, sealed }), "waiting", "the end that writes the marker has not landed");
  assert.equal(await store.runs.recensus("run-1", census, { json: marker }), "moved");
  assert.equal(await store.runs.recensus("run-9", census, { json: marker, sealed }), "moved", "no such run");
  assert.equal((await store.runs.launchWithCensus("run-1")).census, null, "nothing written");
});

// On Postgres each of the store's two statements reads the newest commits, so an end can land between them. The write is
// driven here over a connection that lands it exactly there, on either database.
for (const [lands, first, then] of [
  ["the marker", "waiting", "written"],
  ["another census", "moved", "moved"],
])
  test(`an end that lands ${lands} between the store's two looks: the count's write is ${first}, and the next try ${then}`, async (t) => {
    const { store, file } = await storeOn(t);
    await agentWithRevision(store);
    const sealKey = randomBytes(32);
    const sealed = sealRunLaunch(sealKey, "run-1", { keys: { TOOL_KEY } });
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {}, sealed });
    const marker = markerOver(null, [TOOL_KEY], sealKey);
    const landed = lands === "the marker" ? marker : JSON.stringify({ v: 1, files: {}, partial: true });
    const census = JSON.stringify({ v: 1, files: {} });
    const db = await raw(file);
    t.after(() => db.close());
    let looks = 0;
    const tx = {
      get: async (sql, ...params) => {
        const row = await db.get(sql, ...params);
        if (++looks === 1) await db.run("UPDATE run_launch SET census = ?, sealed = NULL WHERE run_id = ?", landed, "run-1");
        return row;
      },
    };
    assert.equal(await writeRecensus(tx, "run-1", census, { json: marker, sealed }), first);
    assert.equal(looks, 2, "the end landed between the two");
    assert.equal(await store.runs.recensus("run-1", census, { json: marker, sealed }), then);
    assert.equal((await store.runs.launchWithCensus("run-1")).census, then === "written" ? census : landed);
  });

test("markerOver keeps the last census and every value no census counted since; a bare marker keeps nothing to recover", () => {
  const sealKey = randomBytes(32);
  const first = markerOver(null, [TOOL_KEY], sealKey);
  assert.deepEqual(JSON.parse(first), { unscanned: 1, held: [heldMac(sealKey, TOOL_KEY)], prior: null });
  const census = { v: 1, files: { [pathMac(sealKey, "a.txt")]: { mac: "0".repeat(64), cut: [] } } };
  assert.equal(JSON.parse(markerOver(JSON.stringify(census), [TOOL_KEY], sealKey)).prior.files[pathMac(sealKey, "a.txt")].mac, "0".repeat(64));
  const second = JSON.parse(markerOver(first, [OTHER_KEY], sealKey));
  assert.deepEqual(second.held, [heldMac(sealKey, TOOL_KEY), heldMac(sealKey, OTHER_KEY)].sort(), "a second end's marker over the first holds both");
  assert.equal(markerOver(CENSUS_UNSCANNED, [TOOL_KEY], sealKey), undefined, "over the bare marker: the bare marker again");
  const locked = markerOver(first, [OTHER_KEY], sealKey, { lock: true });
  assert.equal(JSON.parse(locked).locked, 1);
  assert.equal(JSON.parse(markerOver(locked, [TOOL_KEY], sealKey)).locked, 1, "a locked marker stays locked");
  assert.equal(isCensusMarker(locked), true);
  assert.equal(isCensusMarker(JSON.stringify({ ...JSON.parse(locked), locked: true })), false, "a lock that is not 1 is no marker this build reads");
  assert.equal(first.includes(TOOL_KEY), false);
});

test("a continued run whose earlier end left the marker is not counted at its next end, though its message hands the same values: the marker stays, not locked, and an operator counts it", { timeout: 60_000 }, async (t) => {
  const run = await endedUnscanned(t);
  run.disk.files.set(`${runKey("agent-1", "run-1")}/other.txt`, Buffer.from(`other ${OTHER_KEY}\n`));
  for (const text of ["Go on.", "And on."]) {
    await run.store.runs.reopen("run-1", { kind: "steer", body: { text } }, { launchSealed: sealRunLaunch(run.sealKey, "run-1", { keys: { TOOL_KEY } }) });
    const events = await endRun(t, run, { completes: true, censusMs: 5_000, done: (events) => events.some((event) => event.type === "census" || event.type === "census-failed") });
    assert.deepEqual(events.filter((event) => event.type.startsWith("census")).map((event) => [event.type, event.cause]), [["census-failed", "uncounted"]], "no census and no retry");
    await turnEnded(run);
    const { census } = await run.store.runs.launchWithCensus("run-1");
    assert.deepEqual(JSON.parse(census), { unscanned: 1, held: [heldMac(run.sealKey, TOOL_KEY)], prior: null });
    for (const path of ["notes.md", "other.txt"]) assert.deepEqual(await cutRead(run, path), [403, "forbidden"], path);
  }
  const done = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY }, values: [OTHER_KEY] })), run.options);
  assert.equal(done.written, true, JSON.stringify(done));
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
  assert.deepEqual(await cutRead(run, "other.txt"), [200, "other [redacted]\n"]);
});

test("a continued run whose message hands other values than the marker held writes the marker again, holding both and locked, and says why; a later message can't count it, even with the right values: only an operator can", { timeout: 60_000 }, async (t) => {
  const run = await endedUnscanned(t);
  await run.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } }, { launchSealed: sealRunLaunch(run.sealKey, "run-1", { keys: { OTHER_KEY } }) });
  const events = await endRun(t, run, { completes: true, censusMs: 5_000, done: (events) => events.some((event) => event.type === "census" || event.type === "census-failed") });
  const failed = events.find((event) => event.type === "census-failed");
  assert.equal(failed?.cause, "uncovered", JSON.stringify(events.filter((event) => event.type.startsWith("census"))));
  const launch = await run.store.runs.launchWithCensus("run-1");
  assert.deepEqual(JSON.parse(launch.census).held, [heldMac(run.sealKey, TOOL_KEY), heldMac(run.sealKey, OTHER_KEY)].sort());
  assert.equal(JSON.parse(launch.census).locked, 1, "a message whose values didn't cover the marker locks it");
  assert.deepEqual(await cutRead(run, "notes.md"), [403, "forbidden"]);
  // The census event comes before the end's write lands: the next message waits for the run to have ended.
  await turnEnded(run);
  // A message that now hands every value the marker holds (a guess that would be right) is refused before its values are
  // compared: the run's files stay withheld, so a message's outcome says nothing of what the run was handed.
  await run.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on again." } }, { launchSealed: sealRunLaunch(run.sealKey, "run-1", { keys: { TOOL_KEY, OTHER_KEY } }) });
  const again = await endRun(t, run, { completes: true, censusMs: 5_000, done: (events) => events.some((event) => event.type === "census" || event.type === "census-failed") });
  assert.equal(again.find((event) => event.type === "census-failed")?.cause, "locked", JSON.stringify(again.filter((event) => event.type.startsWith("census"))));
  assert.equal(again.some((event) => event.type === "census"), false, "no census, no retry");
  await turnEnded(run);
  const relocked = JSON.parse((await run.store.runs.launchWithCensus("run-1")).census);
  assert.equal(relocked.locked, 1, "still locked");
  assert.deepEqual(await cutRead(run, "notes.md"), [403, "forbidden"]);
  // An operator's re-census with both values counts it.
  const done = await recensusRun(run.store, "run-1", recensusValues(JSON.stringify({ keys: { TOOL_KEY, OTHER_KEY } })), run.options);
  assert.equal(done.written, true, JSON.stringify(done));
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

test("agentrun-serve recensus counts a run again from stdin's values and prints counts only; it refuses short values and an unknown run", { timeout: 30_000, skip: onPostgres && "the command opens the data directory's SQLite store" }, async (t) => {
  const run = await endedUnscanned(t);
  const env = { ...ENV, AGENTRUN_SEAL_KEY: run.sealKey.toString("base64") };
  const call = async (argv, input) => {
    const out = [];
    const err = [];
    const code = await recensusMain(argv, "usage: agentrun-serve recensus RUN", { out: (line) => out.push(line), err: (line) => err.push(line), input: async () => input, env, makeDisk: run.options.makeDisk });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  assert.equal((await call(["run-1", "--data", run.dir], "not json")).code, 2);
  assert.equal((await call(["run-9", "--data", run.dir], "{}")).code, 2);
  const short = await call(["run-1", "--data", run.dir], JSON.stringify({ keys: { OTHER_KEY } }));
  assert.equal(short.code, 1);
  assert.match(short.err, /not every value the run was handed/);
  const done = await call(["run-1", "--data", run.dir], JSON.stringify({ keys: { TOOL_KEY } }));
  assert.equal(done.code, 0, done.err);
  assert.deepEqual({ ...fields(done.out), ms: "N" }, { event: "recensus", run: "run-1", ms: "N", files: "1", bytes: String(Buffer.byteLength(NOTES)), capped: "0" });
  assert.equal(`${done.out}${done.err}${short.err}`.includes(TOOL_KEY), false, "no value said");
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

/** Run-1's `path` as its files are read (GET /v2/runs/{id}/files/{path}): [status, bytes sent]. */
async function sizeRead({ store, sealKey, options }, path) {
  const deps = {
    withheld: async () => false, mounted: () => runFolderMounted(store, "run-1"), sealKey, search: async () => false,
    runWorkspace: (_, runId) => serverRunWorkspace(store, runId, options),
    cutValues: (_, runId) => runCutValues({ serverSecrets: () => [], sealKey }, store, runId),
  };
  let size = 0;
  const res = { writeHead(status) { this.status = status; }, write(chunk) { size += chunk.length; return true; }, end(chunk) { size += chunk?.length ?? 0; }, destroy() {} };
  await readRunFile(store, "run-1", path, { method: "GET", headers: {} }, res, new URL("http://x/"), deps);
  return [res.status, size];
}

test("files checked as read, 28", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, sealKey, options } = run;
  await store.settings.put("run-folder:run-1", { by: "computer" });
  const root = runKey("agent-1", "run-1");
  const video = Buffer.alloc(200 * 1024 * 1024);
  const holds = Buffer.concat([Buffer.alloc(65 * 1024 * 1024), Buffer.from(TOOL_KEY)]);
  options.makeDisk().files.set(`${root}/a.mp4`, video);
  options.makeDisk().files.set(`${root}/b.mp4`, holds);
  options.makeDisk().files.set(`${root}/c.png`, Buffer.from([0, 1, 2]));
  run.census = runCensus(store, { ...options, others: async (bytes, values) => values.some((value) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes(value)) });
  const censuses = (events) => events.filter((event) => event.type === "census");
  const events = await endRun(t, run, { censusMs: 20_000, done: (all) => censuses(all).length === 3 });
  assert.deepEqual(censuses(events).map(({ files, retry }) => [files, retry]), [[1, undefined], [1, true], [2, true]]);
  const read = (path) => sizeRead(run, path);
  assert.deepEqual(await read("a.mp4"), [200, video.length]);
  assert.deepEqual(await read("c.png"), [200, 3]);
  await assert.rejects(read("b.mp4"), { code: "forbidden" });
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

test("files checked as read, 29", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options } = run;
  await store.settings.put("run-folder:run-1", { by: "computer" });
  options.makeDisk().files.set(`${runKey("agent-1", "run-1")}/c.png`, Buffer.from([0, 1, 2]));
  let go;
  const held = new Promise((resolve) => (go = resolve));
  run.census = runCensus(store, { ...options, others: async () => (await held, false) });
  const began = performance.now();
  const ended = endRun(t, run, { censusMs: 20_000, done: (all) => all.some((event) => event.type === "census") });
  for (const until = Date.now() + 5_000; Date.now() < until && (await store.runs.get("run-1")).state !== "failed"; ) await sleep(20);
  assert.equal((await store.runs.get("run-1")).state, "failed");
  assert.ok(performance.now() - began < 6_000);
  await assert.rejects(sizeRead(run, "c.png"), (error) => error.code === "unavailable" && Number(error.headers["retry-after"]) > 0);
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
  await sleep(200);
  go();
  await ended;
  assert.deepEqual(await sizeRead(run, "c.png"), [200, 3]);
});

test("files checked as read, 30", () => {
  const sealKey = randomBytes(32);
  const at = Date.now();
  assert.equal(censusModule.countingYet(JSON.stringify({ v: 1, files: {}, later: at + 1_000 }), "a.png", sealKey, at), true);
  assert.equal(censusModule.countingYet(JSON.stringify({ v: 1, files: {}, later: at - 1 }), "a.png", sealKey, at), false);
  assert.equal(censusModule.countingYet(JSON.stringify({ v: 1, files: {} }), "a.png", sealKey, at), false);
  assert.equal(censusModule.countingYet(JSON.stringify({ v: 1, files: { [pathMac(sealKey, "a.png")]: { mac: "0", cut: [] } }, later: at + 1_000 }), "a.png", sealKey, at), false);
  assert.equal(censusModule.countingYet("unscanned", "a.png", sealKey, at), false);
});

test("files checked as read, 31", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  const sealKey = randomBytes(32);
  const [sealed, again] = [TOOL_KEY, OTHER_KEY].map((key) => sealRunLaunch(sealKey, "run-1", { keys: { key } }));
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {}, sealed });
  const [first, whole] = [{ later: 1 }, {}].map((more) => JSON.stringify({ v: 1, files: {}, ...more }));
  const over = { json: first, sealed, follows: true };
  assert.equal(await store.runs.recensus("run-1", whole, over), "waiting");
  const db = await raw(file);
  t.after(() => db.close());
  await db.run("UPDATE run_launch SET census = ?, sealed = ? WHERE run_id = ?", first, again, "run-1");
  assert.equal(await store.runs.recensus("run-1", whole, { json: first, sealed }), "moved");
  assert.equal(await store.runs.recensus("run-1", whole, over), "written");
  const now = await store.runs.launchWithCensus("run-1");
  assert.deepEqual([now.census, Buffer.from(now.sealed).equals(Buffer.from(again))], [whole, true]);
  assert.equal(await store.runs.recensus("run-1", first, over), "moved");
});

test("files checked as read, 32", { timeout: 30_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options, sealKey } = run;
  const { startedAt } = await store.runs.get("run-1");
  await folderMarks(store.settings, "run-0", 1, () => startedAt - 60_000).opened();
  await store.computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: "made-1", kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt });
  options.makeDisk().files.set(`${runKey("agent-1", "run-1")}/a.mp4`, Buffer.alloc(5 * 1024 * 1024));
  run.census = async (runId) => {
    const { sealed } = await store.runs.launchWithCensus(runId);
    return { json: JSON.stringify(await censusOf(await serverRunWorkspace(store, runId, options), [TOOL_KEY], sealKey)), sealed };
  };
  await endRun(t, run, { censusMs: 5_000, done: (all) => all.some((event) => event.type === "ended" || event.type === "census") });
  assert.notEqual((await store.runs.launchWithCensus("run-1")).census, null);
  assert.deepEqual(await sizeRead(run, "a.mp4"), [200, 5 * 1024 * 1024]);
});

/** Run-1 of `run`, mounted, with c.png beside its text, ended by runner-a whose search never answers, and that runner
 *  gone as at a crash. Its count is kept: the row, as stored. */
async function diedCounting(t, run, others = () => new Promise(() => {})) {
  const { store, options } = run;
  await store.settings.put("run-folder:run-1", { by: "computer" });
  options.makeDisk().files.set(`${runKey("agent-1", "run-1")}/c.png`, Buffer.from([0, 1, 2]));
  const runner = startRunner({ store, createLoop: failingLoop, name: "runner-a", census: runCensus(store, { ...options, others }), censusMs: 5_000, countSweepMs: 100, ...TIMING });
  for (const until = Date.now() + 8_000; Date.now() < until && (await store.runs.get("run-1")).state !== "failed"; ) await sleep(20);
  assert.equal((await store.runs.get("run-1")).state, "failed");
  runner.kill();
  const kept = await store.settings.get("run-count:run-1");
  assert.equal((await store.runs.launchWithCensus("run-1")).sealed, null);
  assert.ok(kept?.sealed);
  assert.equal(JSON.stringify(kept).includes(TOOL_KEY), false);
  return kept;
}

const erased = async (store) => {
  for (const until = Date.now() + 8_000; Date.now() < until && (await store.settings.get("run-count:run-1")) !== undefined; ) await sleep(20);
  assert.equal(await store.settings.get("run-count:run-1"), undefined);
};

test("files checked as read, 33", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options } = run;
  const kept = await diedCounting(t, run);
  assert.ok(kept.until <= Date.now() + 300_000);
  await assert.rejects(sizeRead(run, "c.png"), { code: "unavailable" });
  let searchedFor;
  const other = startRunner({ store, createLoop: failingLoop, name: "runner-b", census: runCensus(store, { ...options, others: async (_, values) => ((searchedFor = values), false) }), countSweepMs: 100, ...TIMING });
  t.after(() => other.close());
  await erased(store);
  assert.ok(searchedFor.includes(TOOL_KEY));
  assert.deepEqual(await sizeRead(run, "c.png"), [200, 3]);
  assert.deepEqual(await cutRead(run, "notes.md"), [200, "key [redacted] end\n"]);
});

test("files checked as read, 34", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options } = run;
  await diedCounting(t, run);
  let go;
  let counting = false;
  const held = new Promise((resolve) => (go = resolve));
  const events = [];
  const other = startRunner({ store, createLoop: failingLoop, name: "runner-b", census: runCensus(store, { ...options, others: async () => ((counting = true), await held, false) }), countSweepMs: 100, onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => other.close());
  for (const until = Date.now() + 8_000; Date.now() < until && !counting; ) await sleep(20);
  assert.ok(counting);
  await forgetCount(store.settings, "run-1");
  await sleep(500);
  assert.equal(await store.settings.get("run-count:run-1"), undefined);
  await store.runs.purge("run-1", { meters: { tools: 0, tokens: 0, browser: { usd: 0, seconds: 0 }, others: 0, known: { tokens: 0, browser: 0, others: 0 } }, spend: { usd: 0, basis: "list" }, learning: { state: "dropped", reason: null } });
  const rows = async () => (await store.settings.all({ prefix: "" })).filter(({ key, value }) => `${key} ${JSON.stringify(value)}`.includes("run-count")).length;
  go();
  const failed = () => events.find((event) => event.type === "census-retry-failed");
  for (const until = Date.now() + 8_000; Date.now() < until && !failed(); ) await sleep(20);
  assert.equal(failed()?.cause, "moved", JSON.stringify(events.map((event) => event.type)));
  assert.equal(events.some((event) => event.type === "census"), false);
  await sleep(500);
  assert.equal(await rows(), 0);
  await assert.rejects(store.runs.launchWithCensus("run-1"), { name: "StoreLaunchMissing" });
  assert.notEqual((await store.runs.get("run-1")).purgedAt, null);
});

test("files checked as read, 35", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options } = run;
  const kept = await diedCounting(t, run);
  const past = Date.now() - 1;
  await store.settings.put("run-count:run-1", { ...kept, until: past });
  const { census } = await store.runs.launchWithCensus("run-1");
  assert.equal(await store.runs.recensus("run-1", JSON.stringify({ ...JSON.parse(census), later: past }), { json: census }), "written");
  let searched = false;
  const other = startRunner({ store, createLoop: failingLoop, name: "runner-b", census: runCensus(store, { ...options, others: async () => ((searched = true), false) }), countSweepMs: 100, ...TIMING });
  t.after(() => other.close());
  await erased(store);
  assert.equal(searched, false);
  await assert.rejects(sizeRead(run, "c.png"), (error) => error.code === "forbidden" && /[Aa]sk the agent to write it again/.test(error.message));
});

test("files checked as read, 36", { timeout: 60_000 }, async (t) => {
  const run = await mode2Run(t);
  const { store, options } = run;
  await store.settings.put("run-folder:run-1", { by: "computer" });
  options.makeDisk().files.set(`${runKey("agent-1", "run-1")}/c.png`, Buffer.from([0, 1, 2]));
  let go;
  const held = new Promise((resolve) => (go = resolve));
  const first = startRunner({ store, createLoop: failingLoop, name: "runner-a", census: runCensus(store, { ...options, others: async () => (await held, false) }), censusMs: 5_000, countSweepMs: 200, ...TIMING });
  t.after(() => first.close());
  for (const until = Date.now() + 8_000; Date.now() < until && (await store.runs.get("run-1")).state !== "failed"; ) await sleep(20);
  let taken = false;
  const other = startRunner({ store, createLoop: failingLoop, name: "runner-b", census: runCensus(store, { ...options, others: async () => ((taken = true), false) }), countSweepMs: 200, ...TIMING });
  t.after(() => other.close());
  await sleep(1_500);
  assert.ok(await store.settings.get("run-count:run-1"));
  assert.equal(taken, false);
  go();
  await erased(store);
  assert.deepEqual(await sizeRead(run, "c.png"), [200, 3]);
});

test("files checked as read, 37", { timeout: 60_000 }, async (t) => {
  for (const taker of ["the same runner", "another"]) {
    const run = await mode2Run(t);
    const { store, options, sealKey } = run;
    const files = options.makeDisk().files;
    const root = runKey("agent-1", "run-1");
    let go;
    const held = new Promise((resolve) => (go = resolve));
    const census = runCensus(store, { ...options, others: async () => (await held, false) });
    let events;
    if (taker === "another") await diedCounting(t, run);
    else {
      await store.settings.put("run-folder:run-1", { by: "computer" });
      files.set(`${root}/c.png`, Buffer.from([0, 1, 2]));
      run.census = census;
      events = endRun(t, run, { censusMs: 5_000, done: (all) => all.some((event) => event.type === "census" && event.retry) });
      for (const until = Date.now() + 5_000; Date.now() < until && (await store.runs.get("run-1")).state !== "failed"; ) await sleep(20);
    }
    files.set(`${root}/late.png`, Buffer.alloc(9, 1));
    const db = await raw(run.file);
    await db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", sealRunLaunch(sealKey, "run-1", { keys: { OTHER_KEY } }), "run-1");
    await db.close();
    await assert.rejects(sizeRead(run, "late.png"), { code: "unavailable" }, taker);
    go();
    const other = taker === "another" ? startRunner({ store, createLoop: failingLoop, name: "runner-b", census, countSweepMs: 100, ...TIMING }) : undefined;
    await events;
    await erased(store);
    await other?.close();
    assert.deepEqual(await sizeRead(run, "c.png"), [200, 3], taker);
    await assert.rejects(sizeRead(run, "late.png"), { code: "forbidden" }, taker);
    const own = await runCensus(store, { ...options, others: async () => false })("run-1", Object.assign(newTally(), {}));
    assert.equal(censusModule.censusEntry(own.json, "late.png", sealKey), undefined, taker);
  }
});
