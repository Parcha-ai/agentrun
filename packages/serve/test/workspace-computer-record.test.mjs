// A run's video of its computer's screen at its claim (serve/src/workspace/computer-for-claim.ts with computer-record.ts):
// recorded only where the agent's setting says computer.record: true, through a watch of the recorder's own (beside the
// live view's, or with no viewer at all), from the claim's attach until its release, the run's end or its park; the claim
// that resumes a parked run goes on in a new file. The recordings folder is beside the run's work/ folder, never in it.
// Every provider is a loopback fake that keeps its computers across claims, and ffmpeg is a stand-in that writes what it
// reads to its file.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { recordingsFolder, runFolder } from "../dist/workspace/paths.js";
import { memoryIntervals } from "./memory-intervals.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-claim-record-")));
  dirs.push(dir);
  return dir;
}

/** The store parts the claim reads, its settings shared by every claim (one server's store). */
function memoryStore() {
  const keys = new Map();
  const rows = new Map();
  return {
    runs: { get: async (id) => ({ id, state: "parked" }), workspace: async () => null, heldAt: async () => undefined, list: async () => [] },
    agents: { revision: async () => undefined },
    settings: {
      get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
      put: async (key, value) => void rows.set(key, structuredClone(value)),
      putIfAbsent: async (key, value) => structuredClone(rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value)),
      replaceIf: async (key, was, value) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && (rows.set(key, structuredClone(value)), true),
      removeIf: async (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && rows.delete(key),
      remove: async (key) => void rows.delete(key),
      all: async (filter) => [...rows].filter(([key]) => !filter?.prefix || key.startsWith(filter.prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async (name) => void keys.delete(name), all: async () => [...keys].map(([name]) => ({ name })), clock: async () => Date.now() },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
  };
}

/** A vendor's account, its computers kept across claims, and each watch of their screens: its handlers, signal and close. */
function vendor(root, groups, machine) {
  const computers = new Map();
  const watches = [];
  const computer = fakeComputer(root);
  let made = 0;
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "none" })) };
    },
    async create(spec) {
      const id = `c${++made}`;
      computers.set(id, { id, labels: { ...spec.labels } });
      return { ok: true, value: { id, name: id } };
    },
    async connect({ id }) {
      const os = machine === "android" ? { os: "android", osVersion: "15" } : { os: "linux" };
      return { ok: true, value: { client: computer.client, hello: { version: "0", ...os, kind: machine, arch: "amd64", groups }, close: async () => {} } };
    },
    async attach({ id }) {
      return computers.has(id) ? { ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none" } } } : { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
    },
    async watch(ref, handlers, options) {
      const one = { id: ref.id, handlers, signal: options.signal, closed: false };
      watches.push(one);
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => void (one.closed = true) } };
    },
    async release(ref, how) {
      if (how === "delete") computers.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, watches };
}

const DESKTOP = { kind: "desktop", provider: "e2b" };
const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys"];
const PHONE_GROUPS = ["screen", "input.touch", "input.keys", "apps", "ui"];

/** One server: its store, a vendor's account, the run's recordings folder and its timeline's lines, and its claims of
 *  run-1 under `setting`, each recorded through a stand-in ffmpeg. */
async function server({ setting, groups = DESKTOP_GROUPS, machine = "linux", keys = { E2B_API_KEY: "fake-test-key" } }) {
  const data = scratch();
  const root = runFolder(data, "a1", "run-1");
  mkdirSync(root, { recursive: true });
  const store = memoryStore();
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(keys)) await putSealedKey(store, sealKey, name, value);
  const account = vendor(root, groups, machine);
  const ffmpeg = join(data, "ffmpeg");
  writeFileSync(ffmpeg, "#!/usr/bin/env node\nprocess.stdin.pipe(require(\"node:fs\").createWriteStream(process.argv.at(-1)));\n");
  chmodSync(ffmpeg, 0o755);
  const folder = recordingsFolder(data, "a1", "run-1");
  const lines = [];
  const providers = Object.fromEntries(["e2b", "phone-harness"].map((id) => [id, () => account.provider]));
  const deps = { mode: 1, kinds: KINDS, sealKey, providers, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), workspace: localWorkspace(root), revokeMount: async () => {}, inheritMount: () => {}, recordings: { folder, say: (words) => void lines.push(words), ffmpeg } };
  const claim = (epoch, extra = {}) => computerForClaim({ runId: "run-1", epoch, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: setting }, store, { ...deps, check: { readBackOf, epoch }, ...extra });
  return { data, root, folder, lines, account, claim, store };
}

let seq = 0;
/** A frame shown to `watch`, answering whether it was acked before the show returned. */
const show = (watch, byte, format = "jpeg") => {
  let acked = false;
  watch.handlers.frame({ seq: ++seq, format, bytes: new Uint8Array([byte, byte]), width: 1280, height: 720, frameWidth: 1280, frameHeight: 720 }, () => void (acked = true));
  return acked;
};

async function until(check, what, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

test("the recordings folder is beside the run's work/ folder, never in it", () => {
  const data = "/data";
  const work = runFolder(data, "a1", "run-1");
  const recordings = recordingsFolder(data, "a1", "run-1");
  assert.match(work, /^\/data\/disk\/agents\/a1-[0-9a-f]+\/runs\/run-1\/work$/);
  assert.equal(recordings, join(dirname(work), "recordings"), "the same run's folder holds both");
  assert.ok(relative(work, recordings).startsWith(".."), "not under work/");
});

test("off by default: a desktop or a phone whose setting says no record (or record: false) is never watched for it, and nothing is written", async () => {
  for (const [setting, extra] of [[DESKTOP, {}], [{ ...DESKTOP, record: false }, {}], [{ kind: "phone", provider: "phone-harness" }, { groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } }]]) {
    const one = await server({ setting, ...extra });
    const claimed = await one.claim(3);
    assert.equal(claimed.computer.kind, setting.kind);
    await sleep(50);
    assert.deepEqual(one.account.watches, [], `${JSON.stringify(setting)}: no viewer, no recorder, no watch`);
    await claimed.release();
    assert.equal(existsSync(one.folder), false, "no recordings folder");
    assert.deepEqual(one.lines, []);
  }
});

test("on: the attached desktop is recorded through a watch of its own, with no viewer open, until its release; nothing after", async () => {
  const one = await server({ setting: { ...DESKTOP, record: true } });
  const claimed = await one.claim(3);
  await until(() => one.account.watches.length === 1, "the recorder's watch");
  const [watch] = one.account.watches;
  assert.equal(watch.id, "c1", "the claim's computer");
  assert.equal(show(watch, 1), true, "acked as it came");
  await until(() => existsSync(join(one.folder, "c1.mp4")), "the file");
  await sleep(150);
  show(watch, 2);
  await sleep(150);
  await claimed.release();
  assert.equal(watch.closed, true, "the release lets the watch go");
  assert.equal(watch.signal.aborted, true);
  const size = statSync(join(one.folder, "c1.mp4")).size;
  assert.equal(size, 6, "the two frames, and the newest once more at the stop");
  assert.equal(show(watch, 3), true, "a frame after the release is acked");
  await sleep(150);
  assert.equal(statSync(join(one.folder, "c1.mp4")).size, size, "and not written");
  assert.deepEqual(one.lines, ["Recording the desktop's screen into recordings/c1.mp4."]);
  assert.deepEqual(readdirSync(one.root), [], "nothing in the run's work/ folder");
});

test("with a viewer open the recorder has a watch of its own: the viewer's acks are the viewer's, and a viewer that never acks stops nothing", async () => {
  const one = await server({ setting: { ...DESKTOP, record: true } });
  const openComputerView = async (args) => {
    // The viewer's watch: it takes the first frame and never acks it.
    await args.watch({ frame() {}, ended() {} }, { signal: new AbortController().signal });
    return { ok: true, view: { close: () => {} } };
  };
  const claimed = await one.claim(3, { openComputerView });
  await until(() => one.account.watches.length === 2, "the viewer's watch and the recorder's");
  const [viewer, recorder] = one.account.watches;
  assert.notEqual(viewer.handlers, recorder.handlers, "two watches, each its own handlers");
  assert.equal(show(viewer, 9), false, "the viewer holds its frame unacked");
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(show(recorder, i), true);
    await sleep(150);
  }
  await claimed.release();
  assert.equal(statSync(join(one.folder, "c1.mp4")).size, 8, "the recorder's three frames and the newest once more, whatever the viewer did");
});

test("a park pauses it, said on the timeline; the claim that resumes the run records the same computer into the next file; the release stops it", async () => {
  const one = await server({ setting: { kind: "phone", provider: "phone-harness", record: true }, groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } });
  const first = await one.claim(3);
  await until(() => one.account.watches.length === 1, "the recorder's watch");
  show(one.account.watches[0], 1, "png");
  await until(() => existsSync(join(one.folder, "c1.mp4")), "the first file");
  assert.equal(await first.park("approval"), true, "kept");
  assert.equal(one.account.watches[0].closed, true, "the park lets the recorder's watch go");
  show(one.account.watches[0], 2, "png");
  await sleep(150);
  const parked = statSync(join(one.folder, "c1.mp4")).size;
  await first.release();

  const resumed = await one.claim(5, { hadComputer: async () => true });
  await until(() => one.account.watches.length === 2, "the resumed claim's recorder watch");
  assert.equal(one.account.watches[1].id, "c1", "the same phone");
  show(one.account.watches[1], 3, "png");
  await until(() => existsSync(join(one.folder, "c1-2.mp4")), "the next file");
  await resumed.release();
  assert.equal(one.account.watches[1].closed, true, "the release lets it go");
  assert.equal(statSync(join(one.folder, "c1.mp4")).size, parked, "nothing reached the first file after the park");
  assert.deepEqual(one.lines, [
    "Recording the phone's screen into recordings/c1.mp4.",
    "The recording of the phone pauses while the run is parked: it goes on in a new file when the run resumes.",
    "Recording the phone's screen into recordings/c1-2.mp4.",
  ]);
});

/** The run's disk (Mode 2's RecordInput.keep) whose every keep waits on `land()`: the files it was handed, in order. */
function heldDisk() {
  let land;
  const landed = new Promise((resolve) => (land = resolve));
  const kept = [];
  return { kept, land, keep: { listed: async () => [], bytes: () => 0, keep: async (name) => { await landed; kept.push(name); } } };
}

test("Mode 2: release drains the watch before letting the computer go, and waits for the upload after", async () => {
  const one = await server({ setting: { ...DESKTOP, record: true } });
  const runDisk = heldDisk();
  const closing = Promise.withResolvers();
  let closeStarted = false;
  let releases = 0;
  const { provider } = one.account;
  const { watch, release } = provider;
  provider.watch = async (...args) => {
    const opened = await watch(...args);
    return { ...opened, value: { ...opened.value, close: async () => {
      closeStarted = true;
      await closing.promise;
      await opened.value.close();
    } } };
  };
  provider.release = async (...args) => {
    const result = await release(...args);
    releases += 1;
    return result;
  };
  const claimed = await one.claim(3, { recordings: { folder: one.folder, say: (words) => void one.lines.push(words), ffmpeg: join(one.data, "ffmpeg"), keep: runDisk.keep } });
  await until(() => one.account.watches.length === 1, "the recorder's watch");
  assert.equal(claimed.held.hold.take(), true);
  show(one.account.watches[0], 1);
  await until(() => existsSync(join(one.folder, "c1.mp4")), "the file");

  let returned = false;
  const releasing = claimed.release().then(() => { returned = true; });
  try {
    await until(() => closeStarted, "the recorder to begin closing its watch");
    assert.equal(claimed.held.hold.state(), "person");
    assert.equal(releases, 0, "provider release waits for the watch");
    closing.resolve();
    await until(() => releases === 1, "provider release while the upload is held");

    assert.equal(one.account.watches[0].closed, true);
    assert.equal(claimed.held.hold.state(), "agent");
    assert.equal(returned, false, "the release waits for the upload");
    assert.deepEqual(runDisk.kept, []);
  } finally {
    closing.resolve();
    runDisk.land();
    await releasing;
  }
  assert.deepEqual(runDisk.kept, ["c1.mp4"]);
});

test("Mode 2: a park returns only once its recording's file is on the run's disk, so the claim never lets its disk go first", async () => {
  const one = await server({ setting: { kind: "phone", provider: "phone-harness", record: true }, groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } });
  const runDisk = heldDisk();
  const first = await one.claim(3, { recordings: { folder: one.folder, say: (words) => void one.lines.push(words), ffmpeg: join(one.data, "ffmpeg"), keep: runDisk.keep } });
  await until(() => one.account.watches.length === 1, "the recorder's watch");
  show(one.account.watches[0], 1, "png");
  await until(() => existsSync(join(one.folder, "c1.mp4")), "the file");
  let parked = false;
  const parking = first.park("approval").then((kept) => { parked = true; return kept; });
  await sleep(200);
  assert.equal(parked, false, "the park waits for the upload");
  runDisk.land();
  assert.equal(await parking, true, "kept");
  assert.deepEqual(runDisk.kept, ["c1.mp4"]);
  await first.release();
});

const START = Date.parse("2026-12-10T10:00:00Z");
const BOOKED_MS = 45_000;
const HOLD_USD = 0.0084;
const SETTLED_USD = 0.00126;

/** A priced claim and the calls that cross the recorder, vendor and ledger boundaries. */
async function pricedRecording({ switching = false, holdClose = false } = {}) {
  const one = await server({ setting: { ...DESKTOP, record: true } });
  const intervals = memoryIntervals();
  one.store.computerIntervals = intervals;
  const { provider } = one.account;
  const { create, release, watch } = provider;
  const events = [];
  const admits = [];
  const settles = [];
  const uploads = [];
  const openNext = Promise.withResolvers();
  const closeWatch = Promise.withResolvers();
  const land = Promise.withResolvers();
  let now = START;
  let listings = 0;
  provider.create = async (spec) => {
    const made = await create(spec);
    events.push(["create", made.value.id]);
    return made;
  };
  provider.watch = async (...args) => {
    const opened = await watch(...args);
    events.push(["watch", args[0].id]);
    return { ...opened, value: { ...opened.value, close: async () => {
      events.push(["close-watch"]);
      if (holdClose) await closeWatch.promise;
      await opened.value.close();
      events.push(["watch-closed"]);
    } } };
  };
  provider.release = async (ref, how) => {
    events.push(["release", ref.id, how, claimed.held.hold.state(), one.account.watches[0].closed]);
    return release(ref, how);
  };
  const ledger = { paid: {
    admit: async (request) => {
      admits.push(request);
      events.push(["admit", request.id]);
      return {};
    },
    settle: async (id, usd, options) => {
      settles.push([id, usd, options?.givenBack === true]);
      events.push(["settle", id]);
      return usd;
    },
  } };
  const keep = {
    listed: async () => {
      if (++listings === 2) {
        events.push(["second-listing"]);
        await openNext.promise;
        events.push(["second-listed"]);
      }
      return [];
    },
    bytes: () => 0,
    keep: async (name, path) => {
      uploads.push([name, [...readFileSync(path)]]);
      // Hold the upload in the switch cases so the release and booking can be observed before it lands.
      if (switching) await land.promise;
    },
  };
  const claimed = await one.claim(1, {
    now: () => now,
    spec: () => ({ image: "test", cpus: 2, memoryMb: 4096, lifetimeMs: 60_000, network: "none" }),
    compute: { ledger, env: {
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.00001",
      AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.000002",
    }, every: () => () => {} },
    recordings: {
      folder: one.folder, ffmpeg: join(one.data, "ffmpeg"), keep,
      say: (words) => {
        one.lines.push(words);
        events.push(["notice", words]);
      },
    },
  });
  return {
    ...one, claimed, events, openNext, closeWatch, land, uploads,
    timeToStop: () => { now += BOOKED_MS; },
    booked: () => intervals.forRun("run-1"),
    trace: async () => ({
      events, admits, settles, uploads,
      intervals: await intervals.forRun("run-1"),
      hold: claimed.held.hold.state(),
      files: readdirSync(one.folder).sort(),
    }),
  };
}

function assertPricedStop({ admits, settles, intervals, hold, uploads }, parked) {
  const held = admits.filter((request) => request.hold);
  assert.deepEqual(held.map(({ id, holdUsd }) => [id, holdUsd]), [
    ["compute:e2b#hold-1", HOLD_USD], ["compute:e2b#hold-2", HOLD_USD],
  ]);
  const returned = settles.filter(([, , givenBack]) => givenBack);
  assert.deepEqual(returned, [["compute:e2b#hold-1", 0, true], ["compute:e2b#hold-2", 0, true]]);
  assert.equal(settles.reduce((sum, [, usd]) => sum + usd, 0), SETTLED_USD);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].bookedMs, BOOKED_MS);
  assert.equal(intervals[0].startedAt, START);
  assert.equal(intervals[0].endedAt, parked ? null : START + BOOKED_MS);
  assert.equal(intervals[0].kept, parked);
  assert.equal(hold, "agent");
  assert.deepEqual(uploads, [["c1.mp4", [3, 3, 3, 3]]], "only the first part contains frames to keep");
}

for (const stop of ["released", "ended", "parked", "gone"]) {
  test(`a priced recording keeps its custody and booking on ${stop}`, async () => {
    const one = await pricedRecording();
    const { claimed, events } = one;
    await until(() => one.account.watches.length === 1, "the recorder's watch");
    assert.equal(claimed.held.hold.take(), true);
    const [watch] = one.account.watches;
    show(watch, 3);
    await until(() => statSync(join(one.folder, "c1.mp4"), { throwIfNoEntry: false })?.size === 2, "the first frame encoded");
    one.timeToStop();
    if (stop === "parked") {
      assert.equal(await claimed.park(), true);
      assert.equal(watch.closed, true);
    } else {
      if (stop === "gone") watch.handlers.ended({ code: "gone", message: "gone" });
      await claimed.release(stop === "gone" ? "released" : stop);
    }
    const trace = await one.trace();
    assertPricedStop(trace, stop === "parked");
    assert.deepEqual(events.filter(([event]) => event === "release"), stop === "parked" ? [] : [
      ["release", "c1", "delete", "agent", stop !== "gone"],
    ]);
    assert.deepEqual(trace.files, ["c1.mp4"]);
    assert.deepEqual(one.lines, [
      "Recording the desktop's screen into recordings/c1.mp4.",
      ...(stop === "parked" ? ["The recording of the desktop pauses while the run is parked: it goes on in a new file when the run resumes."] : []),
      ...(stop === "gone" ? ["The recording of the desktop stopped: the computer is gone. recordings/c1.mp4 keeps what was recorded until then."] : []),
    ]);
  });
}

for (const [stop, watchFirst] of [["release", false], ["release", true], ["gone", false]]) {
  const order = stop === "gone" ? "" : watchFirst ? " with the watch closing first" : " with the switch finishing first";
  test(`a priced recording drains a pending switch on ${stop} before release and books before upload${order}`, async (t) => {
    const one = await pricedRecording({ switching: true, holdClose: stop === "release" });
    const { claimed, events, openNext, closeWatch, land, uploads } = one;
    // A failed assertion must also let the recorder, the watch and the upload finish.
    t.after(async () => {
      openNext.resolve();
      closeWatch.resolve();
      land.resolve();
      await claimed.release();
    });
    const seen = (event) => events.some(([name]) => name === event);
    await until(() => one.account.watches.length === 1, "the recorder's watch");
    assert.equal(claimed.held.hold.take(), true);
    const [watch] = one.account.watches;
    show(watch, 3, "png");
    await until(() => statSync(join(one.folder, "c1.mp4"), { throwIfNoEntry: false })?.size === 2, "the first frame encoded");
    show(watch, 4);
    await until(() => seen("second-listing"), "the second listing to block");
    await until(() => uploads.length === 1, "the first upload to block");
    one.timeToStop();
    if (stop === "gone") watch.handlers.ended({ code: "gone", message: "gone" });
    let returned = false;
    const releasing = claimed.release().then(() => { returned = true; });
    try {
      if (stop === "release") await until(() => seen("close-watch"), "the watch close to block");
      assert.equal(claimed.held.hold.state(), "person");
      assert.equal(seen("release"), false, "provider release waits for the pending switch");
      if (watchFirst) {
        closeWatch.resolve();
        await until(() => seen("watch-closed"), "the watch to close while the switch is held");
        assert.equal(claimed.held.hold.state(), "person", "closing the watch alone leaves the hold in place");
        assert.equal(seen("release"), false, "closing the watch alone does not release the provider");
      }
      openNext.resolve();
      await until(() => one.lines.some((line) => line.includes("the recording goes on in recordings/c1-2.mp4")), "the next file opened");
      if (stop === "release" && !watchFirst) {
        assert.equal(claimed.held.hold.state(), "person");
        assert.equal(seen("release"), false, "provider release waits for the watch");
      }
      closeWatch.resolve();
      await until(() => events.filter(([event]) => event === "settle").length === 4, "booking while upload is held");
      assert.deepEqual((await one.booked()).map(({ bookedMs }) => bookedMs), [BOOKED_MS], "the booked interval lands while the upload is held");
      assert.equal(claimed.held.hold.state(), "agent");
      assert.equal(returned, false, "the release waits for the upload");
    } finally {
      openNext.resolve();
      closeWatch.resolve();
      land.resolve();
      await releasing;
    }
    const trace = await one.trace();
    assertPricedStop(trace, false);
    assert.deepEqual(events.filter(([event]) => event === "release"), [["release", "c1", "delete", "agent", stop === "release"]]);
    assert.deepEqual(trace.files, ["c1-2.mp4", "c1.mp4"]);
    const lines = [
      "Recording the desktop's screen into recordings/c1.mp4.",
      "The desktop's frames changed from PNG to JPEG: the recording goes on in recordings/c1-2.mp4.",
    ];
    if (stop === "gone") lines.push("The recording of the desktop stopped: the computer is gone. recordings/c1.mp4, recordings/c1-2.mp4 keep what was recorded until then.");
    assert.deepEqual(one.lines, lines);
  });
}
// Played once more on this commit.
