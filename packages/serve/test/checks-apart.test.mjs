// A big file's check for what the runner keeps secret runs in a process of its own beside the runner, one at a time over
// all its runs (workspace/checks-apart.ts): another run's small file goes through meanwhile, runs take turns, a check
// starts only with room in the container and is ended when that room is gone, before any run is ended for memory, and a
// check that gives no whole answer refuses the write. The values are made up; no network.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const { heldRedactorOf } = await import("../dist/runner/redact.js");
const { heldCutTime, heldCutMs, heldFilesWorkspace, heldFolderStore, HELD_LATE_WORDS, HELD_UNSERVED_WORDS } = await import("../dist/workspace/held-files.js");
const { APART_BYTES, apartWith, endCheckApart, sharedMemory, machineMemory } = await import("../dist/workspace/checks-apart.js");
const { heldCutAnswer } = await import("../dist/workspace/held-cut-worker.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { memoryEnder } = await import("../dist/runner/memory-pressure.js");

const CANARY = "not-a-secret-canary-apart-1";
const HELD = "not-a-secret-canary-apart-2";
const MIB = 1024 * 1024;
const REAL = { ...apartWith };
const FAKE = () => pathToFileURL(join(import.meta.dirname, "fixtures/check-apart-process.mjs"));
/** A container at `pct` of a 1000 MiB limit. */
const at = (pct) => ({ usedBytes: pct * 10 * MIB, limitBytes: 1000 * MIB });
let pct = 10;

beforeEach(() => {
  pct = 10;
  Object.assign(apartWith, REAL, { memory: () => at(pct) });
  heldCutTime.ms = heldCutMs;
});

/** A run's folder, its writes checked. */
function run() {
  const dir = mkdtempSync(join(tmpdir(), "checks-apart-"));
  const ws = heldFilesWorkspace(localWorkspace(dir), heldRedactorOf([CANARY], [HELD]));
  return { write: (name, data) => ws.write(name, data), has: (name) => existsSync(join(dir, name)), read: (name) => readFileSync(join(dir, name), "utf8") };
}
/** A big file that tells the test's process what to do. */
const telling = (ask) => `${JSON.stringify(ask)}\n${"x".repeat(APART_BYTES)}`;
const words = "line of plain words, nothing kept in it\n";
const unserved = (error) => error.code === "REFUSED" && error.message.includes(HELD_UNSERVED_WORDS);

test("while a big file of one run is checked, another run's small file is checked and lands, and the big one lands after", { timeout: 120_000 }, async () => {
  const [a, b] = [run(), run()];
  // The small files' worker is up first: its own start is no wait behind the big one.
  await b.write("first.txt", words.repeat(2_500));
  let bigDone = false;
  const big = a.write("big.txt", words.repeat(Math.ceil((8 * MIB) / words.length))).then(() => (bigDone = true));
  await b.write("small.txt", words.repeat(2_500));
  assert.equal(bigDone, false, "the small file did not wait for the big one");
  assert.ok(b.has("small.txt"));
  await big;
  assert.ok(a.has("big.txt"));
});

test("the check apart is the same check: a big text has its values cut in place, and a big file that is not text is refused for one", { timeout: 120_000 }, async () => {
  const a = run();
  const plain = words.repeat(Math.ceil((2 * MIB) / words.length));
  await a.write("cut.txt", `${plain}${CANARY}\n${plain}${HELD}\n`);
  assert.equal(a.read("cut.txt"), `${plain}[redacted]\n${plain}[redacted]\n`);
  const bytes = Buffer.alloc(2 * MIB);
  bytes.write(HELD, MIB);
  await assert.rejects(a.write("held.bin", bytes), (error) => error.code === "REFUSED" && !error.message.includes(HELD_UNSERVED_WORDS));
  assert.equal(a.has("held.bin"), false);
});

/** The check's process as it is started (checks-apart.ts), `flags` its own; `ask` one job's answer, the next message. */
function started(t, flags = []) {
  const child = fork(fileURLToPath(REAL.file()), [], { execArgv: flags, env: {}, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  return child;
}
const SPEC = { base: [CANARY], held: [HELD] };

test("the check's process loads the check alone: of packages the kernel's, and of this one no model, provider, harness or store", { timeout: 60_000 }, async (t) => {
  const child = started(t, ["--import", pathToFileURL(join(import.meta.dirname, "fixtures/loads-told.mjs")).href]);
  const told = [];
  child.on("message", (message) => message.loaded && told.push(message.loaded));
  // One of each kind, a value in it, so what a check loads as it goes is counted too.
  for (const job of [{ kind: "data", data: `${words}${CANARY}` }, { kind: "data", data: Buffer.from(`\0${HELD}`) }, { kind: "holds", bytes: Buffer.from(HELD) }]) {
    child.send({ id: 1, spec: SPEC, ...job });
    const before = told.length;
    while (told.length === before) await once(child, "message");
  }
  const files = told.at(-1).map((url) => fileURLToPath(url));
  const serve = join(import.meta.dirname, "../dist/");
  const own = files.filter((file) => file.startsWith(serve)).map((file) => file.slice(serve.length));
  assert.ok(own.includes("workspace/held-cut-worker.js"));
  assert.deepEqual(own.filter((file) => /^(store|model|provider|harness|key-refusal|chatgpt-plan\.)|^runner\/loop|^workspace\/(?!held-cut)/.test(file)), []);
  const others = files.filter((file) => !file.startsWith(serve) && !file.endsWith("/fixtures/loads-told.mjs"));
  assert.deepEqual(others.filter((file) => !/\/(run-adapters|agentrun-kernel)\/dist\//.test(file)), [], "no package but the kernel");
});

test("the check's process answers as the same check does in the runner, where everything is loaded: each form of a value, across a piece's edge and at the end, and none", { timeout: 120_000 }, async (t) => {
  const child = started(t);
  const size = 64 * 1024;
  const forms = [(v) => v, (v) => Buffer.from(v).toString("base64"), (v) => Buffer.from(v).toString("hex"), (v) => [...Buffer.from(v)].map((one) => `%${one.toString(16)}`).join(""), (v) => Buffer.from(v, "utf16le")];
  const seen = new Set();
  const same = async (job) => {
    child.send({ id: 1, spec: SPEC, ...job });
    const [answer] = await once(child, "message");
    const here = heldCutAnswer({ id: 1, spec: SPEC, ...job });
    const plain = (one) => (one.data instanceof Uint8Array ? { ...one, data: Buffer.from(one.data).toString("latin1") } : one);
    assert.deepEqual(plain(answer), plain(here));
    seen.add("holds" in here ? `holds ${here.holds}` : Object.keys(here).at(-1));
  };
  for (const form of forms) {
    const value = Buffer.from(form(CANARY));
    for (const at of [0, 8192 - 5, size - value.length]) {
      for (const text of [true, false]) {
        const data = Buffer.from(words.repeat(Math.ceil(size / words.length)).slice(0, size));
        if (!text) data[size / 2] = 0;
        value.copy(data, at);
        await same({ kind: "data", data });
        await same({ kind: "holds", bytes: data });
      }
    }
  }
  await same({ kind: "data", data: Buffer.from(words.repeat(1_000)) });
  await same({ kind: "holds", bytes: Buffer.from(words.repeat(1_000)) });
  await same({ kind: "data", data: 7 });
  assert.deepEqual([...seen].sort(), ["data", "failed", "holds false", "holds true", "refused", "same"]);
});

test("one check at a time, and runs take turns: a run with many big files does not go first with all of them", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const [a, b] = [run(), run()];
  const landed = [];
  let now = 0;
  const one = (of, name) => of.write(name, telling({ ms: 150 })).then(() => landed.push(name));
  const began = Date.now();
  await Promise.all([one(a, "a1"), one(a, "a2"), one(a, "a3"), one(b, "b1"), one(b, "b2")]);
  now = Date.now() - began;
  assert.deepEqual(landed, ["a1", "b1", "a2", "b2", "a3"]);
  assert.ok(now >= 5 * 150, `one after another, not together: ${now} ms`);
});

test("eight big files saved at once take longer than one check may: each has its own time from its start, and all land", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  heldCutTime.ms = () => 1_500;
  const store = heldFolderStore({ put: async () => ({ ok: true, value: undefined }) }, heldRedactorOf([CANARY], [HELD]));
  const began = Date.now();
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => store.put(`big-${i}.txt`, Buffer.from(telling({ ms: 300 })))));
  assert.ok(Date.now() - began > 1_500 * 1.5, "together longer than one check's limit");
  assert.deepEqual(got.map((one) => one.ok), Array(8).fill(true), JSON.stringify(got));
});

test("a check waits for room in the container and runs once there is", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  pct = 85;
  const a = run();
  let done = false;
  const big = a.write("big.txt", telling({})).then(() => (done = true));
  await wait(600);
  assert.equal(done, false, "not started at the mark");
  await run().write("small.txt", words.repeat(2_500));
  pct = 84;
  await big;
  assert.ok(a.has("big.txt"));
});

test("with no room before its deadline a check is refused in words, and nothing is written", { timeout: 60_000 }, async () => {
  Object.assign(apartWith, { file: FAKE, waitMs: 500 });
  pct = 92;
  const a = run();
  await assert.rejects(a.write("big.txt", telling({})), unserved);
  assert.equal(a.has("big.txt"), false);
});

test("a check that takes the container to the mark is ended and refused; a second run's small file lands and the next big one is checked", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const [a, b] = [run(), run()];
  const big = assert.rejects(a.write("big.txt", telling({ do: "hang" })), unserved);
  await wait(300);
  pct = 85;
  await big;
  assert.equal(a.has("big.txt"), false);
  await b.write("small.txt", words.repeat(2_500));
  pct = 40;
  await b.write("next.txt", telling({}));
  assert.ok(b.has("small.txt") && b.has("next.txt"));
});

test("at the runner's end for memory the check is ended before any run: both runs go on, and one is ended only if the memory stays", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const ended = [];
  const runs = ["one", "two"].map((runId, i) => ({ runId, processes: () => ({ root: 100 + i }), end: async () => (ended.push(runId), "failed") }));
  const procs = () => [100, 101].map((pid) => ({ pid, ppid: 1, pgid: pid, uid: 1000, memBytes: 300 * MIB }));
  let full = 95;
  const ender = memoryEnder({ read: () => at(full), before: endCheckApart, runs: () => runs, procs, mem: (row) => row.memBytes, write: () => {}, runner: "runner-1" });
  const a = run();
  const big = assert.rejects(a.write("big.txt", telling({ do: "hang" })), unserved);
  await wait(200);
  await ender.check();
  assert.deepEqual(ended, [], "the check went, no run");
  await ender.check();
  assert.deepEqual(ended, [], "none either while its process is still going");
  await big;
  full = 60;
  await wait(300);
  await ender.check();
  assert.deepEqual(ended, [], "both runs go on");
  full = 95;
  await ender.check();
  assert.equal(ended.length, 1, "memory no check holds is a run's again");
});

test("the process is handed the values and the file over its channel alone: none in its arguments or environment, and nothing of the runner's environment", { timeout: 60_000 }, async (t) => {
  apartWith.file = FAKE;
  process.env.CHECK_APART_TEST = "not-a-secret-of-the-runner";
  t.after(() => delete process.env.CHECK_APART_TEST);
  const a = run();
  await a.write("started.txt", telling({ do: "started" }));
  const text = a.read("started.txt");
  const got = JSON.parse(text);
  for (const value of [CANARY, HELD, "not-a-secret-of-the-runner"]) assert.ok(!text.includes(value));
  assert.equal(got.argv.length, 2, "node and its file");
  assert.deepEqual(got.execArgv, []);
  assert.deepEqual(Object.keys(got.env).filter((name) => !name.startsWith("NODE_CHANNEL_")), []);
});

test("a check whose process dies, or that gives less than a whole answer, refuses the write: never read as nothing found", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const a = run();
  await assert.rejects(a.write("died.txt", telling({ do: "die" })), unserved);
  assert.equal(a.has("died.txt"), false);
  for (const [at, reply] of [{}, { id: 1 }, { same: false }, { same: "true" }, { data: 7 }, { data: null }, { holds: false }, { failed: "Error" }, [], "same", 0, null].entries()) {
    await assert.rejects(a.write(`half-${at}.txt`, telling({ do: "reply", reply })), unserved, JSON.stringify(reply));
    assert.equal(a.has(`half-${at}.txt`), false);
  }
  await a.write("whole.txt", telling({}));
  assert.ok(a.has("whole.txt"));
});

test("the memory a check shares is its container's where that has a limit of its own, else the machine's", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const machine = { usedBytes: 9000 * MIB, limitBytes: 10_000 * MIB };
  assert.deepEqual(sharedMemory(at(40), undefined), at(40));
  if (process.platform === "linux") assert.ok(machineMemory().limitBytes > 0, "a machine with no container limit has one here");
  // The machine full of what others hold: a file lands beside a container's own limit, and waits where there is none.
  apartWith.memory = () => sharedMemory(at(40), machine);
  const a = run();
  await a.write("limited.txt", telling({}));
  assert.ok(a.has("limited.txt"));
  heldCutTime.ms = () => 1_500;
  for (const container of [undefined, { usedBytes: 0, limitBytes: machine.limitBytes }, { usedBytes: 0, limitBytes: 2 * machine.limitBytes }]) {
    assert.equal(sharedMemory(container, machine), machine);
    apartWith.memory = () => sharedMemory(container, machine);
    let done = false;
    const big = a.write("unlimited.txt", telling({})).finally(() => (done = true));
    await wait(300);
    assert.equal(done, false, "it waits");
    await big;
  }
});

test("on a runner that stays between the two marks a file is checked once it has waited half its time, and lands with no run ended", { timeout: 60_000 }, async () => {
  heldCutTime.ms = () => 20_000;
  pct = 88;
  const ended = [];
  const runs = ["one", "two"].map((runId, i) => ({ runId, processes: () => ({ root: 100 + i }), end: async () => (ended.push(runId), "failed") }));
  const procs = () => [100, 101].map((pid) => ({ pid, ppid: 1, pgid: pid, uid: 1000, memBytes: 300 * MIB }));
  const ender = memoryEnder({ read: () => at(pct), before: endCheckApart, runs: () => runs, procs, mem: (row) => row.memBytes, write: () => {}, runner: "runner-1" });
  const every = setInterval(() => void ender.check(), 100);
  try {
    const a = run();
    const began = Date.now();
    await a.write("big.txt", words.repeat(Math.ceil((2 * MIB) / words.length)));
    assert.ok(a.has("big.txt"));
    assert.ok(Date.now() - began >= 10_000, "room was waited for first");
    assert.deepEqual(ended, []);
    // One started so is ended at the runner's end, before any run.
    apartWith.file = FAKE;
    heldCutTime.ms = () => 2_000;
    const late = assert.rejects(a.write("late.txt", telling({ do: "hang" })), (error) => unserved(error) && Date.now() < soon);
    const soon = Date.now() + 1_900;
    await wait(1_400);
    pct = 92;
    await late;
    assert.deepEqual(ended, []);
  } finally {
    clearInterval(every);
  }
});

test("a check whose process can't be started refuses the write, and the next one is still checked: never let through unchecked", { timeout: 60_000 }, async () => {
  const a = run();
  // A file that isn't there: the process ends at once. An address that is no file: none is started at all.
  for (const [name, url] of [["gone.txt", pathToFileURL(join(import.meta.dirname, "fixtures/no-such-process.mjs"))], ["none.txt", new URL("https://example.invalid/check.mjs")]]) {
    apartWith.file = () => url;
    await assert.rejects(a.write(name, telling({})), unserved, name);
    assert.equal(a.has(name), false);
  }
  apartWith.file = FAKE;
  await a.write("next.txt", telling({}));
  assert.ok(a.has("next.txt"));
});

test("a run that grows past the runner's end for memory while a check is going, faster than the check's own reading: the check goes first, and no run is ended", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  // The check's own reading never sees the jump; the runner's does.
  const ended = [];
  let [grown, check] = [30, 20];
  const runs = ["one", "two"].map((runId, i) => ({ runId, processes: () => ({ root: 100 + i }), end: async () => (ended.push(runId), "failed") }));
  const procs = () => [grown, 25].map((mib, i) => ({ pid: 100 + i, ppid: 1, pgid: 100 + i, uid: 1000, memBytes: mib * 10 * MIB }));
  const ender = memoryEnder({ read: () => at(grown + 25 + check), before: endCheckApart, runs: () => runs, procs, mem: (row) => row.memBytes, write: () => {}, runner: "runner-1" });
  const a = run();
  const big = assert.rejects(a.write("big.txt", telling({ do: "hang" })), unserved);
  await wait(200);
  await ender.check();
  assert.equal(await Promise.race([big.then(() => "ended"), wait(100, "going")]), "going", "below the mark the check goes on");
  grown = 50;
  await ender.check();
  await big;
  check = 0;
  await wait(200);
  await ender.check();
  assert.deepEqual(ended, [], "the run that grew and the other both go on");
  assert.equal(a.has("big.txt"), false);
});

test("a sync's big file whose check ran out of its own time, or started at once and ran out of memory, is refused until it changes; one that waited for its turn or for room is sent again", { timeout: 60_000 }, async () => {
  apartWith.file = FAKE;
  const synced = () => heldFolderStore({ put: async () => ({ ok: true, value: undefined }) }, heldRedactorOf([CANARY], [HELD]));
  const put = (ask) => synced().put("big.txt", Buffer.from(telling(ask)));
  const refused = (got, late) => {
    assert.equal(got.ok, false);
    assert.equal(got.error.untilChanged, late ? true : undefined, got.error.message);
    assert.ok(got.error.message.includes(late ? HELD_LATE_WORDS : HELD_UNSERVED_WORDS), got.error.message);
  };
  heldCutTime.ms = () => 600;
  apartWith.waitMs = 300;
  const [first, second] = [put({ do: "hang" }), put({ do: "hang" })];
  refused(await second, false);
  refused(await first, true);
  pct = 92;
  refused(await put({}), false);
  pct = 10;
  apartWith.waitMs = REAL.waitMs;
  const [quick, waited] = [put({ ms: 200 }), put({ do: "hang" })];
  assert.equal((await quick).ok, true);
  refused(await waited, true);
  heldCutTime.ms = heldCutMs;
  const short = put({ do: "hang" });
  await wait(300);
  pct = 85;
  refused(await short, true);
  pct = 10;
  refused(await put({ do: "die" }), false);
  assert.equal((await put({})).ok, true);
});

test("a sync says how many large files were checked, their bytes, how long the checks ran and how long they waited for their turn; small ones are not counted", async () => {
  const { syncOf } = await import("../dist/workspace/synced-folder.js");
  const { stepMarks } = await import("../dist/step-marks.js");
  const { stepMarksOf } = await import("../scripts/run-steps.mjs");
  const { heldFolderStore } = await import("../dist/workspace/held-files.js");
  const { heldRedactorOf } = await import("../dist/runner/redact.js");
  const ok = { ok: true, value: undefined };
  const store = heldFolderStore({ put: async () => ok }, heldRedactorOf(["not-a-secret-canary-tally"], []));
  const sizes = [APART_BYTES + 1, APART_BYTES + 2, 1000];
  const lines = [];
  const sync = syncOf({ folder: { async sync() {
    const put = await Promise.all(sizes.map((size, i) => store.put(`f${i}`, Buffer.alloc(size, 0x61))));
    assert.ok(put.every((one) => one.ok), JSON.stringify(put));
    return { ok: true, value: { put: put.length, mkdir: 0, removed: 0, meta: false } };
  } } }, stepMarks("run_a", (line) => void lines.push(line)));
  assert.equal((await sync()).ok, true);
  const { fields } = stepMarksOf(lines.join("\n"))[0];
  assert.deepEqual([fields.checks, fields.check_bytes], ["2", String(2 * APART_BYTES + 3)], JSON.stringify(fields));
  assert.ok(Number(fields.check_ms) > 0);
  assert.ok(Number(fields.check_wait_ms) > 0, "one at a time: the second waited for the first");
});

test("a check that never got its turn is told by its wait alone, not as a file or bytes checked", async () => {
  const { checkApart } = await import("../dist/workspace/checks-apart.js");
  const { SyncTally, syncTally } = await import("../dist/workspace/sync-tally.js");
  pct = 100;
  apartWith.waitMs = 150;
  const tally = new SyncTally();
  await assert.rejects(syncTally.run(tally, () => checkApart({}, {}, APART_BYTES + 1, 60_000, (why) => new Error(why))), /its turn did not come within 150 ms/);
  const { checks, check_bytes, check_ms, check_wait_ms } = tally.fields();
  assert.deepEqual([checks, check_bytes, check_ms], [0, 0, 0]);
  assert.ok(check_wait_ms >= 140, `${check_wait_ms} ms`);
});
