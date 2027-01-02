// Uploads in Mode 2 on the runner split's path: a server with its runner apart (--no-runner), and a runner with a data
// directory of its own, sharing only the store. POST /v2/files keeps each file on the server's own uploads disk on
// Archil (agentrun-<server id>-files, made by the first upload), never in the server's data directory. A run started
// with file_ids has them copied into its folder on its agent's disk (work/inputs/<path>) by the server before its row is
// written; its launch says so (files_placed) and names the disk, and the runner, claiming it, finds them there byte for
// byte and reads no upload: it never opens the uploads disk, and its own data directory gets no files folder.
// A copy that fails refuses the start in words, with no run made. A workflow agent's run works in its folder there too:
// its file_ids are placed the same way, and its pdf_pages reads them there and draws its pages beside them, the run's
// files. Over the Archil fakes (a control plane with no port,
// archil-control-fake.mjs archilControlFetch, and an in-memory disk per disk id, fixtures/archil-fake.mjs): nothing
// leaves this process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { agent, answerFlow, client, FAUX, flowAgent, follow, startInProcessRunner, startServe, whenFree, withEnv, writableTree } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings, serverIdOf } = await import("../dist/archil-settings.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { readOwnFolderMark } = await import("../dist/runner/own-folder-mark.js");
const { uploadsDiskName } = await import("../dist/uploads-archil.js");

const REGION = "aws-us-east-1";
const FAKE_ARCHIL = "fake-test-key-archil-up-0001";
const UNSET = ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_SEAL_KEY", "AGENTRUN_UPLOAD_RETENTION"];

/** A server apart from its runner, in Mode 2, and one runner on a data directory of its own. Each side gets its own maker
 *  of a disk's file API over one set of in-memory disks (by disk id), and the runner's records every disk and key it
 *  touches. `more`: the fake decisions both sides take (`fauxJev`), and the runner's `childRuns` (each run a process of
 *  its own). */
async function split(t, more = {}) {
  withEnv(t, { ARCHIL_API_KEY: FAKE_ARCHIL }, ["ARCHIL_API_KEY", ...UNSET]);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "uploads-mode2-"));
  const data = join(dir, "server");
  const runnerData = join(dir, "runner");
  mkdirSync(runnerData);
  const disks = new Map();
  const diskOf = (id) => {
    let disk = disks.get(id);
    if (!disk) {
      disk = new FakeArchilDisk();
      disk.id = id;
      disks.set(id, disk);
    }
    return disk;
  };
  const control = archilControlFetch({ region: REGION });
  const runnerTouched = [];
  /** The runner's view of a disk: each call it makes recorded with the disk's id and the key or prefix it names. */
  const runnerDisk = ({ disk: id }) => {
    const disk = diskOf(id);
    return new Proxy(disk, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args) => {
          runnerTouched.push({ disk: id, op: name, key: typeof args[0] === "string" ? args[0] : (args[0]?.directory ?? JSON.stringify(args[0])) });
          return value.apply(target, args);
        };
      },
    });
  };
  const fauxJev = more.fauxJev ? { fauxJev: more.fauxJev } : {};
  const server = await startServe({ data, port: 0, faux: FAUX, runnerApart: true, mcpLoopback: true, drainTimeout: "5s", archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) }, ...fauxJev });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.();
    await store.close().catch(() => {});
    await server.close();
    await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
  });
  await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  runner = await startInProcessRunner(data, { faux: FAUX, mcpOwn: server.own, ownData: runnerData, archil: { makeDisk: runnerDisk, control: { baseUrl: control.baseUrl, fetch: control.fetch } }, ...fauxJev, ...(more.childRuns ? { childRuns: more.childRuns } : {}) });
  const api = client(server.baseUrl, server.token);
  /** POST /v2/files?path=<path> with `bytes` as the body: the answer's file. */
  const upload = async (path, bytes) => {
    const response = await fetch(`${server.baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", body: bytes, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" } });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return body.file;
  };
  return { api, baseUrl: server.baseUrl, token: server.token, data, runnerData, disks, control, store, runnerTouched, upload, serverId: await serverIdOf(store) };
}

test("Mode 2: a run with file_ids on a runner with its own data finds its files in work/inputs/ byte for byte, placed by the server at its start; the runner reads no upload", { timeout: 120_000 }, async (t) => {
  const { api, baseUrl, token, data, runnerData, disks, control, store, runnerTouched, upload, serverId } = await split(t);
  const plan = Buffer.from("# Plan\n\nStep one.\n");
  const blob = randomBytes(2 * 1024 * 1024 + 17);
  const a = await upload("docs/plan.md", plan);
  const b = await upload("data/blob.bin", blob);
  // The uploads: on the server's own disk, made by the first upload and named for the server; none in its data directory.
  const made = control.requests.filter((one) => one.method === "POST" && one.path === "/api/disks").map((one) => one.body.name);
  assert.deepEqual(made, [uploadsDiskName(serverId)], "the first upload made the uploads disk; the second found it");
  const uploadsDisk = [...control.disks.values()].find((disk) => disk.name === uploadsDiskName(serverId));
  assert.deepEqual(Buffer.from(disks.get(uploadsDisk.id).files.get(`files/${b.file_id}/bytes`)), blob);
  assert.ok(!existsSync(join(data, "files")), "the server keeps no upload in its data directory");
  const listed = await api("GET", "/files");
  assert.deepEqual(listed.body.files.map((file) => file.file_id), [b.file_id, a.file_id], "the list reads the uploads disk");

  const saved = await whenFree(() => api("POST", "/agents", agent("mode2-files", { tools: ["read"] })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const before = runnerTouched.length;
  const started = await whenFree(() => api("POST", "/agents/mode2-files/runs", { input: { content: "Read your inputs." }, file_ids: [a.file_id, b.file_id] }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  // The launch says the files are placed, and names the agent's disk the server placed them on.
  const launch = readLaunchBody((await store.runs.launch(runId)).body);
  assert.equal(launch.filesPlaced, true);
  assert.deepEqual(launch.files, [a.file_id, b.file_id]);
  assert.equal(launch.archilDisk?.kind, "agent");
  const runDisk = disks.get(launch.archilDisk.diskId);
  assert.ok(runDisk, "the run's folder is on its agent's disk");
  assert.notEqual(launch.archilDisk.diskId, uploadsDisk.id);

  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run));
  // The run's folder holds each file at work/inputs/<path>, byte for byte, and its message beside them.
  const key = runKey("mode2-files", runId);
  assert.deepEqual(Buffer.from(runDisk.files.get(`${key}/inputs/docs/plan.md`)), plan);
  assert.deepEqual(Buffer.from(runDisk.files.get(`${key}/inputs/data/blob.bin`)), blob);
  assert.equal(Buffer.from(runDisk.files.get(`${key}/inputs/message.md`)).toString("utf8"), "Read your inputs.");
  // The server reads them back from the run's folder as any run's file.
  const read = await fetch(`${baseUrl}/runs/${runId}/files/inputs/data/blob.bin`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), blob);
  // The runner read no upload: it never opened the uploads disk, and wrote no files folder of its own.
  const runnerCalls = runnerTouched.slice(before);
  assert.ok(runnerCalls.length > 0, "the runner worked on the run's folder");
  assert.deepEqual(runnerCalls.filter((call) => call.disk === uploadsDisk.id), [], `the runner never touched the uploads disk: ${JSON.stringify(runnerCalls.filter((call) => call.disk === uploadsDisk.id))}`);
  assert.deepEqual(runnerCalls.filter((call) => /(^|\/)inputs\/(docs|data)\//.test(call.key) && call.op !== "getRange" && call.op !== "listPage"), [], "nor wrote a file of the run's inputs");
  assert.ok(!existsSync(join(runnerData, "files")), "the runner's data directory has no files folder");
  // A file deleted after the start does not touch the run's copy.
  assert.equal((await api("DELETE", `/files/${a.file_id}`)).status, 204);
  assert.deepEqual(Buffer.from(runDisk.files.get(`${key}/inputs/docs/plan.md`)), plan);
});

test("Mode 2: a start whose files can't be copied into the run's folder is refused in words, with no run made and nothing left in its folder", { timeout: 60_000 }, async (t) => {
  const { api, disks, upload } = await split(t);
  const a = await upload("a.txt", Buffer.from("a"));
  const saved = await whenFree(() => api("POST", "/agents", agent("mode2-refused", { tools: ["read"] })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  // Every write to a run's folder fails, as a disk Archil refuses would.
  const runsBefore = (await api("GET", "/runs?agent=mode2-refused")).body.runs.length;
  const originalPut = FakeArchilDisk.prototype.putObject;
  FakeArchilDisk.prototype.putObject = async function (key, body) {
    if (key.includes("/runs/") && key.includes("/work/inputs/")) {
      const error = new Error("Archil refused the write (a test's)");
      error.status = 403; // Not tried again: a 5xx would be, until the start's limit.
      throw error;
    }
    return originalPut.call(this, key, body);
  };
  t.after(() => void (FakeArchilDisk.prototype.putObject = originalPut));
  const started = await api("POST", "/agents/mode2-refused/runs", { input: { content: "Go." }, file_ids: [a.file_id] });
  assert.equal(started.status, 424, JSON.stringify(started.body));
  assert.match(started.body.error.message, /The run's files could not be copied into its folder, so it was not started/);
  assert.equal((await api("GET", "/runs?agent=mode2-refused")).body.runs.length, runsBefore, "no run was made");
  for (const disk of disks.values()) assert.ok(![...disk.files.keys()].some((key) => key.includes("/work/inputs/")), "nothing is left in a run's inputs");
  // With the disk writing again, the same start is made: the refusal was the copy's alone.
  FakeArchilDisk.prototype.putObject = originalPut;
  const again = await whenFree(() => api("POST", "/agents/mode2-refused/runs", { input: { content: "Go." }, file_ids: [a.file_id] }));
  assert.equal(again.status, 202, JSON.stringify(again.body));
  assert.equal((await api("GET", "/runs?agent=mode2-refused")).body.runs.length, runsBefore + 1);
});

test("Mode 2: two first starts of one inline agent at once place their files together, both under the agent the store keeps, and both runs complete", { timeout: 120_000 }, async (t) => {
  const { api, disks, store, upload } = await split(t);
  const a = await upload("a.txt", Buffer.from("first"));
  const b = await upload("b.txt", Buffer.from("second"));
  // Each run's first input write waits until the other run's has begun too (or 5 s): starts that took turns would not
  // overlap, and the first would wait out the 5 s alone.
  const placing = new Set();
  let both;
  const overlapped = new Promise((resolve) => (both = resolve));
  let waitedAlone = false;
  const originalPut = FakeArchilDisk.prototype.putObject;
  FakeArchilDisk.prototype.putObject = async function (key, bytes) {
    const run = /\/runs\/([^/]+)\/work\/inputs\//.exec(key)?.[1];
    if (run !== undefined && !placing.has(run)) {
      placing.add(run);
      if (placing.size === 2) both();
      else await Promise.race([overlapped, new Promise((resolve) => setTimeout(() => resolve((waitedAlone = true)), 5_000))]);
    }
    return originalPut.call(this, key, bytes);
  };
  t.after(() => void (FakeArchilDisk.prototype.putObject = originalPut));
  const body = (content, fileId) => ({ external: { source: "host", kind: "expert", id: "inline-race", version: 1 }, definition: { name: "Race", description: "Answers.", instructions: "Answer.", skills: [], tools: ["read"] }, input: { content }, file_ids: [fileId] });
  const [one, two] = await Promise.all([api("POST", "/runs", body("One.", a.file_id)), api("POST", "/runs", body("Two.", b.file_id))]);
  assert.equal(one.status, 202, JSON.stringify(one.body));
  assert.equal(two.status, 202, JSON.stringify(two.body));
  const rows = await Promise.all([one, two].map(async (started) => store.runs.get(started.body.run_id)));
  assert.equal(rows[0].agentId, rows[1].agentId, "one agent for the reference");
  assert.equal(waitedAlone, false, "the two starts placed their files at the same time; neither waited for the other");
  for (const [started, file, text] of [[one, "a.txt", "first"], [two, "b.txt", "second"]]) {
    const runId = started.body.run_id;
    const launch = readLaunchBody((await store.runs.launch(runId)).body);
    const placedAt = Buffer.from(disks.get(launch.archilDisk.diskId).files.get(`${runKey(rows[0].agentId, runId)}/inputs/${file}`) ?? "").toString("utf8");
    assert.equal(placedAt, text, "placed under the agent the run is written with");
    await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
    assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  }
});

test("Mode 2: starts at once share the server's copy slots: at most PLACE_COPIES_MAX files are copied into run folders at a time, across every start, and each start's files all land", { timeout: 120_000 }, async (t) => {
  // The limit is the server's, not each start's: its one connection to Archil carries every start's writes.
  const { api, disks, store, upload } = await split(t);
  const { PLACE_COPIES_MAX } = await import("../dist/uploads-archil.js");
  assert.equal(PLACE_COPIES_MAX, 3);
  const ids = { one: [], two: [] };
  for (const [run, list] of Object.entries(ids)) for (let i = 0; i < 5; i++) list.push((await upload(`${run}/f${i}.txt`, Buffer.from(`${run} ${i}`))).file_id);
  const saved = await whenFree(() => api("POST", "/agents", agent("mode2-slots", { tools: ["read"] })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  let inFlight = 0;
  let most = 0;
  const originalPut = FakeArchilDisk.prototype.putObject;
  FakeArchilDisk.prototype.putObject = async function (key, bytes) {
    // A file's copy: its folder's own put (a key ending in "/") holds no bytes and takes no slot.
    if (!/\/runs\/[^/]+\/work\/inputs\/(one|two)\/[^/]+$/.test(key)) return originalPut.call(this, key, bytes);
    most = Math.max(most, ++inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return await originalPut.call(this, key, bytes);
    } finally {
      inFlight--;
    }
  };
  t.after(() => void (FakeArchilDisk.prototype.putObject = originalPut));
  const [one, two] = await Promise.all(["one", "two"].map((run) => api("POST", "/agents/mode2-slots/runs", { input: { content: `Run ${run}.` }, file_ids: ids[run] })));
  assert.equal(one.status, 202, JSON.stringify(one.body));
  assert.equal(two.status, 202, JSON.stringify(two.body));
  assert.equal(most, PLACE_COPIES_MAX, `at most ${PLACE_COPIES_MAX} copies in flight across both starts, and that many used: ${most}`);
  for (const [run, started] of [["one", one], ["two", two]]) {
    const runId = started.body.run_id;
    const launch = readLaunchBody((await store.runs.launch(runId)).body);
    for (let i = 0; i < 5; i++) assert.equal(Buffer.from(disks.get(launch.archilDisk.diskId).files.get(`${runKey("mode2-slots", runId)}/inputs/${run}/f${i}.txt`) ?? "").toString("utf8"), `${run} ${i}`);
  }
});

/** The server's placing alone (no server, no runner) over the Archil fake, every write of a file into a run's folder held
 *  until the test answers it, so nothing here waits on a clock: `copies` holds each write in the order it began.
 *  `start(run, sizes)`: a start of one file per size, its uploads made; it resolves once the start has asked for its copy
 *  slots (or has them), with `placed` (what the placing answers, an error too), `cancel()` and `runOut()` (its time
 *  limit). */
async function heldPlacing(t) {
  const { archilUploads, PLACE_LARGE_OVER_BYTES } = await import("../dist/uploads-archil.js");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "uploads-slots-"));
  const store = await openSqliteStore({ dataDir: dir });
  const copies = [];
  const marked = [];
  const disks = new Map();
  const diskOf = (id) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    const disk = disks.get(id);
    return new Proxy(disk, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        if (name !== "putObject") return value.bind(target);
        return async (key, body) => {
          const copy = /\/runs\/([^/]+)\/work\/inputs\/[^/]+$/.exec(key);
          if (copy) {
            const held = { run: copy[1], large: body.length > PLACE_LARGE_OVER_BYTES, done: false };
            const answered = new Promise((resolve, reject) => (held.answer = (error) => {
              held.done = true;
              if (error) reject(error);
              else resolve();
            }));
            copies.push(held);
            await answered;
          }
          await value.call(target, key, body);
          const mark = /\/runs\/([^/]+)$/.exec(key);
          if (mark && key.startsWith("files/")) marked.push(mark[1]);
        };
      },
    });
  };
  // The time limit of each start's placing, run out by the test: its number is one no other wait here uses.
  const LIMIT_MS = 61_234;
  const limits = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== LIMIT_MS) return timeout(ms);
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  const starts = [];
  const removals = [];
  // Whatever a row leaves held is answered, and every removal ended, before the store closes.
  t.after(async () => {
    let over = false;
    const all = Promise.allSettled(starts).then(() => Promise.allSettled(removals)).then(() => (over = true));
    await until(() => {
      for (const copy of copies) if (!copy.done) copy.answer();
      return over;
    }, "every start ended");
    await all;
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const control = archilControlFetch({ region: REGION });
  const files = archilUploads({ store, sealKey: undefined, env: { ARCHIL_API_KEY: FAKE_ARCHIL }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) }, placeTimeoutMs: LIMIT_MS });
  const uploads = await files.here(true);
  const start = async (run, sizes) => {
    const ids = [];
    for (const [i, size] of sizes.entries()) ids.push((await (await uploads.take(new URLSearchParams({ path: `${run}-${i}` }), "application/octet-stream", [Buffer.alloc(size, 1)])).commit()).file.file_id);
    const cancel = new AbortController();
    const state = { done: false };
    const placed = files.place(run, `agent-${run}`, { input: { content: "x" }, title: "x", place: { mode: "runner" }, files: ids }, { signal: cancel.signal, settling: (removal) => removals.push(removal) })
      .then((answer) => answer, (error) => error)
      .finally(() => (state.done = true));
    const limit = limits.at(-1);
    starts.push(placed);
    await until(() => marked.filter((one) => one === run).length === sizes.length, `${run}'s files are marked`);
    await turns();
    return { placed, state, cancel: () => cancel.abort(new Error("cancelled (a test's)")), runOut: () => limit.abort(new DOMException("out of time", "TimeoutError")) };
  };
  /** The writes of `run`'s files not answered yet. */
  const open = (run) => copies.filter((copy) => copy.run === run && !copy.done);
  /** Every write not answered yet: how many, and how many of them large ones. */
  const unanswered = () => {
    const out = copies.filter((copy) => !copy.done);
    return [out.length, out.filter((copy) => copy.large).length];
  };
  return { start, open, copies, unanswered, small: 10, large: PLACE_LARGE_OVER_BYTES + 1, limitBytes: PLACE_LARGE_OVER_BYTES };
}

/** A few turns of the event loop: whatever waits on nothing but them has happened. */
async function turns() {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Turns of the event loop until `check` holds; `what` fails after 5 s of them. */
async function until(check, what) {
  for (const end = Date.now() + 5_000; !check() && Date.now() < end; ) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check(), what);
}

const placedOk = (answer) => assert.equal(answer.launch?.filesPlaced, true, String(answer));

test("Mode 2 copy slots: with another start's large copies held open, a start's small files are copied and it answers", { timeout: 60_000 }, async (t) => {
  const { start, open, unanswered, small, large, limitBytes } = await heldPlacing(t);
  // Two large starts: one start alone copies only two files at once.
  const big = await start("big", [large, large, large]);
  await start("more", [large, large]);
  assert.deepEqual(unanswered(), [2, 2], "two large copies at once over both, the others wait: the third slot is no large file's");
  // A file of exactly the limit is a small one.
  const quick = await start("quick", [small, limitBytes]);
  for (let i = 0; i < 2; i++) {
    await until(() => open("quick").length === 1, "a small file is copied beside the large ones");
    open("quick")[0].answer();
  }
  placedOk(await quick.placed);
  assert.equal(big.state.done, false);
  assert.deepEqual(unanswered(), [2, 2], "the large copies were held all along");
});

test("Mode 2 copy slots: with small copies coming all the time, a large one still gets its turn, in the order it asked", { timeout: 60_000 }, async (t) => {
  const { start, open, small, large } = await heldPlacing(t);
  // Every slot a small one's, and more small ones asking before and after the large one.
  for (const run of ["s1", "s2", "s3", "s4"]) await start(run, [small]);
  await start("big", [large]);
  await start("s5", [small]);
  open("s1")[0].answer();
  await until(() => open("s4").length === 1, "the one that asked before it goes first");
  assert.equal(open("big").length, 0);
  open("s2")[0].answer();
  await until(() => open("big").length === 1, "then the large one, before the small one that asked after it");
  assert.equal(open("s5").length, 0);
  // Both large slots taken: a third large one is passed by small ones, and takes the slot a large one leaves.
  await start("big2", [large]);
  open("s3")[0].answer();
  await until(() => open("s5").length === 1, "the small one that asked before big2");
  open("s4")[0].answer();
  await until(() => open("big2").length === 1, "the second large one");
  await start("big3", [large]);
  await start("s6", [small]);
  open("s5")[0].answer();
  await until(() => open("s6").length === 1, "a small one passes a large one while two large copies run");
  assert.equal(open("big3").length, 0);
  await start("s7", [small]);
  open("big")[0].answer();
  await until(() => open("big3").length === 1, "the large one that waited takes the slot, not the small one that came after it");
  assert.equal(open("s7").length, 0);
});

test("Mode 2 copy slots: across starts at most PLACE_COPIES_MAX files are copied at a time, at most PLACE_LARGE_COPIES_MAX of them large, and every start's files land", { timeout: 60_000 }, async (t) => {
  const { PLACE_COPIES_MAX, PLACE_LARGE_COPIES_MAX } = await import("../dist/uploads-archil.js");
  assert.deepEqual([PLACE_COPIES_MAX, PLACE_LARGE_COPIES_MAX], [3, 2]);
  const { start, copies, unanswered, small, large } = await heldPlacing(t);
  const all = [];
  for (const run of ["one", "two", "three"]) all.push(await start(run, [large, large, small, small]));
  const most = [0, 0];
  while (all.some((one) => !one.state.done)) {
    await turns();
    unanswered().forEach((count, i) => (most[i] = Math.max(most[i], count)));
    copies.find((copy) => !copy.done)?.answer();
  }
  assert.deepEqual(most, [PLACE_COPIES_MAX, PLACE_LARGE_COPIES_MAX]);
  assert.equal(copies.length, 12);
  for (const one of all) placedOk(await one.placed);
});

test("Mode 2 copy slots: a small copy that hangs until its start's time limit gives its slot back then, its write still unanswered", { timeout: 60_000 }, async (t) => {
  const { start, open, unanswered, small, large } = await heldPlacing(t);
  await start("big", [large, large]);
  const hung = await start("hung", [small]);
  const next = await start("next", [small]);
  assert.equal(open("next").length, 0, "the one slot left is the hung copy's");
  hung.runOut();
  const refused = await hung.placed;
  assert.match(refused.message, /took longer than 61\.234 s/);
  await until(() => open("next").length === 1, "the slot is given back");
  assert.equal(open("hung").length, 1, "its write was never answered");
  open("next")[0].answer();
  placedOk(await next.placed);
  assert.deepEqual(unanswered(), [3, 2]);
});

test("Mode 2 copy slots: a start whose copy fails, or that is cancelled, gives back its slot", { timeout: 60_000 }, async (t) => {
  const { start, open, small, large } = await heldPlacing(t);
  await start("big", [large, large]);
  const failing = await start("failing", [small]);
  const cancelled = await start("cancelled", [small]);
  open("failing")[0].answer(Object.assign(new Error("refused (a test's)"), { status: 403 }));
  assert.equal((await failing.placed).code, "upstream_failed");
  await until(() => open("cancelled").length === 1, "the failed copy's slot");
  const next = await start("next", [small]);
  cancelled.cancel();
  assert.match(String(await cancelled.placed), /cancelled \(a test's\)/);
  await until(() => open("next").length === 1, "the cancelled start's slot");
  open("next")[0].answer();
  placedOk(await next.placed);
  // A large copy that fails gives its slot back too.
  const big2 = await start("big2", [large]);
  assert.equal(open("big2").length, 0);
  open("big")[0].answer(Object.assign(new Error("refused (a test's)"), { status: 403 }));
  await until(() => open("big2").length === 1, "the failed large copy's slot");
  open("big2")[0].answer();
  placedOk(await big2.placed);
});

test("Mode 2 copy slots: of stopped starts at most PLACE_LEFT_MAX small writes are left unanswered without a slot, and a large write keeps its slot until it is answered", { timeout: 60_000 }, async (t) => {
  const { PLACE_LEFT_MAX, PLACE_COPIES_MAX } = await import("../dist/uploads-archil.js");
  assert.equal(PLACE_LEFT_MAX, 2);
  const { start, open, unanswered, small, large } = await heldPlacing(t);
  const big = await start("big", [large, large]);
  const hung = [];
  for (const run of ["h1", "h2", "h3"]) hung.push(await start(run, [small]));
  const next = await start("next", [small]);
  for (const [i, run] of ["h1", "h2", "h3"].entries()) {
    await until(() => open(run).length === 1, `${run} has the slot`);
    hung[i].runOut();
    await hung[i].placed;
    await turns();
  }
  assert.equal(open("next").length, 0, "the third one keeps its slot");
  assert.deepEqual(unanswered(), [PLACE_COPIES_MAX + PLACE_LEFT_MAX, 2], "the most that are ever unanswered at once");
  open("h3")[0].answer();
  await until(() => open("next").length === 1, "and gives it back once answered");
  open("next")[0].answer();
  placedOk(await next.placed);
  // A stopped start's large writes: still in flight, so no other large one starts beside them. The hung small ones are
  // answered first, so the bound on writes left out is not what keeps these slots.
  open("h1")[0].answer();
  open("h2")[0].answer();
  await turns();
  const big2 = await start("big2", [large]);
  big.cancel();
  await big.placed;
  await turns();
  assert.equal(open("big2").length, 0);
  assert.equal(unanswered()[1], 2);
  open("big")[0].answer();
  await until(() => open("big2").length === 1, "its slot, once the write is answered");
  open("big2")[0].answer();
  placedOk(await big2.placed);
});

test("Mode 2 copy slots: a file of unknown size counts as large", async () => {
  const { copySlots } = await import("../dist/uploads-archil.js");
  const copying = copySlots();
  const begun = [];
  const hold = (size, name) => void copying(size, new AbortController().signal, () => new Promise(() => begun.push(name)));
  hold(undefined, "unknown");
  hold(Number.NaN, "not a number");
  hold(-1, "under none");
  hold(0, "empty");
  assert.deepEqual(begun, ["unknown", "not a number", "empty"]);
});

test("Mode 2 retention: a run deleted (its tombstone kept) no longer keeps its uploads, while a run that is there still does", { timeout: 120_000 }, async (t) => {
  const { api, disks, control, store, upload, serverId } = await split(t);
  const { runKeepsUploads, WorkspaceUploads, UPLOADS_KEY, MARK_GRACE_MS } = await import("../dist/uploads-archil.js");
  const { archilWorkspace } = await import("../dist/workspace/archil.js");
  const gone = await upload("gone.txt", Buffer.from("gone"));
  const kept = await upload("kept.txt", Buffer.from("kept"));
  const saved = await whenFree(() => api("POST", "/agents", agent("mode2-retain", { tools: ["read"] })));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const runs = {};
  for (const [name, file] of [["gone", gone], ["kept", kept]]) {
    const started = await whenFree(() => api("POST", "/agents/mode2-retain/runs", { input: { content: "Go." }, file_ids: [file.file_id] }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    runs[name] = started.body.run_id;
    await follow(api, runs[name], ["completed", "failed"], { deadlineMs: 90_000 });
  }
  assert.equal((await api("DELETE", `/runs/${runs.gone}`)).status, 204);
  assert.ok((await store.runs.get(runs.gone))?.purgedAt, "the deleted run's tombstone is in the store");
  const keeps = runKeepsUploads(store);
  assert.equal(await keeps(runs.gone), false, "a deleted run keeps no upload");
  assert.equal(await keeps(runs.kept), true, "a run that is there keeps its uploads");
  assert.equal(await keeps("01a1fb00-0000-7000-8000-000000000000"), false, "nor does a run the store never had");
  // The sweep, past the retention and the marks' grace, deletes the deleted run's upload and keeps the other.
  const uploadsDisk = [...control.disks.values()].find((disk) => disk.name === `agentrun-${serverId}-files`);
  const sweeper = new WorkspaceUploads(archilWorkspace(disks.get(uploadsDisk.id), UPLOADS_KEY));
  const removed = await sweeper.sweep(1, keeps, Date.now() + MARK_GRACE_MS + 60_000);
  assert.deepEqual(removed, [gone.file_id]);
});

test("Mode 2: an inline agent's first start whose copy fails keeps its agent id for the reference, so the retry places under the same disk and makes no second one", { timeout: 120_000 }, async (t) => {
  const { api, control, store, upload } = await split(t);
  const a = await upload("a.txt", Buffer.from("again"));
  const originalPut = FakeArchilDisk.prototype.putObject;
  let refuse = true;
  FakeArchilDisk.prototype.putObject = async function (key, body) {
    if (refuse && key.includes("/work/inputs/")) {
      const error = new Error("Archil refused the write (a test's)");
      error.status = 403; // Not tried again: a 5xx would be, until the start's limit.
      throw error;
    }
    return originalPut.call(this, key, body);
  };
  t.after(() => void (FakeArchilDisk.prototype.putObject = originalPut));
  const body = { external: { source: "host", kind: "expert", id: "inline-retry", version: 1 }, definition: { name: "Retry", description: "Answers.", instructions: "Answer.", skills: [], tools: ["read"] }, input: { content: "Go." }, file_ids: [a.file_id] };
  const agentDisks = () => control.requests.filter((one) => one.method === "POST" && one.path === "/api/disks" && /-i-/.test(one.body?.name ?? "")).map((one) => one.body.name);
  const refused = await api("POST", "/runs", body);
  assert.equal(refused.status, 424, JSON.stringify(refused.body));
  assert.equal(agentDisks().length, 1, "the failed first start made its agent's disk");
  refuse = false;
  const started = await whenFree(() => api("POST", "/runs", body));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(agentDisks(), [agentDisks()[0]], "the retry made no second disk");
  const row = await store.runs.get(started.body.run_id);
  assert.ok(agentDisks()[0].endsWith(`-i-${row.agentId}`), `the agent is written with the id its disk was made for: ${agentDisks()[0]} / ${row.agentId}`);
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
});

/** Fake decisions on a stand-in key (scripts/dwf-smoke/faux-decisions.mjs), each answered in 50 ms. */
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
/** The decision key the fake answers on, a stand-in it never checks, held in a name so no key literal sits beside a key
 *  variable. */
const STAND_IN = "faux-test-placeholder";
function fakeDecisions(t, dir) {
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_MS: "50", AGENTRUN_SMOKE_DECISION_CALLS: join(dir, "calls.jsonl") }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
}

/** A two-page PDF drawn with Ghostscript in `dir`: its bytes. */
function pdf(dir, title) {
  const file = join(dir, "doc.pdf");
  execFileSync("sh", ["-c", `cat > '${file}.ps'`], { input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n72 700 moveto (Page two) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, `${file}.ps`]);
  return readFileSync(file);
}

/** Each document's first page drawn, then judged by its text and that page's image, one document at a time. */
const pagesFlow = {
  v: 2, name: "pages",
  schemas: {
    In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } },
    Pages: { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` read as a whole document, judging by page_1?" } } },
    Out: { type: "object", required: ["count"], properties: { count: { type: "integer" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      {
        node: "map", label: "each", itemsPath: "documents", as: "verdicts", resultPath: "verdict", maxConcurrency: 1,
        body: { node: "chain", steps: [
          { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
          { node: "judge", label: "check", state: { text: "{pages.text}", page: "page_1" }, images: { page_1: "{pages.pages.0.image}" }, out: "Verdict", as: "verdict" },
        ] },
      },
      { node: "code", label: "result", code: "(s) => ({ result: { count: s.verdicts.length } })" },
    ],
  },
};

/**
 * A workflow agent's run with a PDF attached, on the split's Mode 2 server: its file placed in its folder on its agent's
 * disk at its start (the launch says so), read there by pdf_pages, its page drawn beside it, and the run completed. Its
 * files as the server lists and serves them, the page its decision saw among them, and no mount credential asked of
 * Archil's control plane. `more`: split's, and `parks`: the run's cap too small for its decision, so it parks there after
 * drawing its page and is raised, its next claim going on in its folder on the disk, as its journal's mark says.
 */
async function workflowReadsItsFiles(t, { parks = false, ...more } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mode2-flow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  fakeDecisions(t, dir);
  const { api, baseUrl, token, disks, control, store, upload } = await split(t, { fauxJev: FAUX_DECISIONS, ...more });
  const file = await upload("docs/scan.pdf", pdf(dir, "Attached document"));
  assert.equal((await whenFree(() => api("POST", "/agents", flowAgent("mode2-flow", pagesFlow, { tools: ["pdf_pages"] })))).status, 201);
  const started = await whenFree(() => api("POST", "/agents/mode2-flow/runs", { input: { documents: ["inputs/docs/scan.pdf"] }, file_ids: [file.file_id], ...(parks ? { max_cost_usd: 1e-6 } : {}) }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const launch = readLaunchBody((await store.runs.launch(runId)).body);
  assert.equal(launch.filesPlaced, true, "its start placed the file in its folder");
  const runDisk = disks.get(launch.archilDisk.diskId);
  const key = runKey("mode2-flow", runId);
  assert.ok(runDisk.files.has(`${key}/inputs/docs/scan.pdf`), "at work/inputs/<path> on its agent's disk");
  if (parks) {
    for (const end = Date.now() + 60_000; ; ) {
      const view = (await api("GET", `/runs/${runId}`)).body;
      if (view.status === "input_required" && view.pending?.kind === "budget") break;
      assert.ok(!["completed", "failed", "cancelled"].includes(view.status) && Date.now() < end, `the run parks at its decision: ${JSON.stringify({ status: view.status, pending: view.pending, error: view.error })}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok([...runDisk.files.keys()].some((one) => one.startsWith(`${key}/pages/`)), "its page was drawn in its folder before the park");
    const raised = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 100 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
  }
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error ?? run));
  // Its page, drawn from the file in its inputs/, is in its folder on the disk beside it; and its journal says so.
  const pages = [...runDisk.files.keys()].filter((one) => one.startsWith(`${key}/pages/`) && one.endsWith(".png")).map((one) => one.slice(key.length + 1));
  assert.equal(pages.length, 1, `its page is in its folder on the disk: ${JSON.stringify([...runDisk.files.keys()].filter((one) => one.startsWith(key)))}`);
  assert.deepEqual(await readOwnFolderMark(store, runId), { begun: true, marked: true, onDisk: true }, "its first claim marked it on its journal as working in its folder on the disk");
  // The server lists its input and its page, and serves the page its decision saw as a PNG.
  const listed = (await api("GET", `/runs/${runId}/files`)).body.files.map((one) => one.path).sort();
  assert.deepEqual(listed, ["inputs/docs/scan.pdf", pages[0]].sort(), "GET /runs/{id}/files lists its input and its page");
  const graph = (await api("GET", `/runs/${runId}/graph`)).body;
  assert.deepEqual(graph.decisions.flatMap((decision) => decision.images.map((image) => image.ref)), pages, "its decision saw that page");
  const read = await fetch(`${baseUrl}/runs/${runId}/files/${pages[0]}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(read.status, 200);
  assert.equal(Buffer.from(await read.arrayBuffer()).subarray(1, 4).toString(), "PNG", "the page is a PNG");
  assert.deepEqual(control.requests.filter((one) => one.method === "POST" && /^\/api\/disks\/[^/]+\/users$/.test(one.path)), [], "no mount credential was minted: a workflow run has no computer");
  return { api, upload, store, disks, runId };
}

test("Mode 2: a workflow agent's start again from what its run recorded (its input, its file_ids, its cap) is placed and completes, never refused 422", { timeout: 180_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { api, store, disks, runId } = await workflowReadsItsFiles(t);
  const recorded = (await api("GET", `/runs/${runId}`)).body;
  assert.ok(recorded.file_ids?.length === 1, `the run's read serves the file_ids it was started with: ${JSON.stringify(recorded.file_ids)}`);
  // A start from the run's read, shaped as the body the console's Run again builds from one (apps/console/src/lib/needs.ts
  // rerunBody: the read's input whole, its files, its effort and its cap), which is also a start with attachments from the
  // agent's page.
  const cap = recorded.cost?.cap_usd;
  const again = await api("POST", "/agents/mode2-flow/runs", { input: recorded.input, file_ids: recorded.file_ids, ...(recorded.effort ? { effort: recorded.effort } : {}), ...(typeof cap === "number" ? { max_cost_usd: cap } : {}) });
  assert.equal(again.status, 202, `started again, not refused: ${JSON.stringify(again.body)}`);
  const launch = readLaunchBody((await store.runs.launch(again.body.run_id)).body);
  assert.equal(launch.filesPlaced, true, "its start placed the file in the new run's folder");
  const disk = disks.get(launch.archilDisk.diskId);
  const key = runKey("mode2-flow", again.body.run_id);
  assert.ok(disk.files.has(`${key}/inputs/docs/scan.pdf`), "at work/inputs/<path> in the new run's folder");
  await follow(api, again.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const run = (await api("GET", `/runs/${again.body.run_id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error ?? run));
  // pdf_pages read the file placed for it: its page is in the new run's folder, and its decision saw it.
  const pages = [...disk.files.keys()].filter((one) => one.startsWith(`${key}/pages/`) && one.endsWith(".png")).map((one) => one.slice(key.length + 1));
  assert.equal(pages.length, 1, `the new run's page is in its folder: ${JSON.stringify([...disk.files.keys()].filter((one) => one.startsWith(key)))}`);
  const graph = (await api("GET", `/runs/${again.body.run_id}/graph`)).body;
  assert.deepEqual(graph.decisions.flatMap((decision) => decision.images.map((image) => image.ref)), pages, "its decision saw that page");
});

test("Mode 2: a workflow agent's run that names file_ids has them placed in its folder at its start and reads them there: its pages are its files, the page its decision saw answers 200, and nothing is minted", { timeout: 180_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { api, upload, store, disks } = await workflowReadsItsFiles(t);
  // From the other start too: an inline workflow agent's run with file_ids is placed, never refused.
  const file = await upload("docs/plan.md", Buffer.from("# Plan\n\nStep one.\n"));
  const inline = await api("POST", "/runs", { external: { source: "host", kind: "flow", id: "inline-flow", version: 1 }, definition: { name: "Flow", description: "Answers.", workflow: answerFlow() }, input: { question: "Six times seven?" }, file_ids: [file.file_id] });
  assert.equal(inline.status, 202, JSON.stringify(inline.body));
  const launch = readLaunchBody((await store.runs.launch(inline.body.run_id)).body);
  assert.equal(launch.filesPlaced, true);
  const row = await store.runs.get(inline.body.run_id);
  assert.ok(disks.get(launch.archilDisk.diskId).files.has(`${runKey(row.agentId, inline.body.run_id)}/inputs/docs/plan.md`), "the inline run's file is in its folder");
});

test("Mode 2: a workflow run in a process of its own reads its files through its runner's Workspace of its folder, draws its pages there, and mints nothing", { timeout: 180_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const lines = [];
  await workflowReadsItsFiles(t, { childRuns: { log: (line) => void lines.push(line) } });
  assert.ok(lines.some((line) => /child\.spawn/.test(line)), `the run's claim ran in a process of its own: ${lines.slice(0, 20).join("\n")}`);
});

test("Mode 2: a workflow run in a process of its own, parked at its decision after drawing its page and raised, goes on in its folder on the disk and finds its page", { timeout: 180_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const lines = [];
  await workflowReadsItsFiles(t, { parks: true, childRuns: { log: (line) => void lines.push(line) } });
  assert.ok(lines.filter((line) => /child\.spawn/.test(line)).length >= 2, `each claim ran in a process of its own: ${lines.filter((line) => /child\./.test(line)).slice(0, 20).join("\n")}`);
});
