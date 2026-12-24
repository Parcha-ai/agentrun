// A runner's loop held until a supervisor kills it (its heartbeat stale) still names what held it: the stall watch's
// worker writes the line itself while the hold is under way (stall-profile.ts heldFd), since the held thread can't, and a
// SIGKILL leaves the line written. A hold in one native call, which V8's profiler can't sample, is said as
// `profile=unanswered`. One line a hold, at most HELD_LINE_MAX characters: function names, files, lines, counts, ms and
// the open steps' names alone.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const { bytesAtMost, heldLine, HELD_LINE_MAX, HELD_PATH_MAX, startStallProfile } = await import("../dist/stall-profile.js");

const CHILD = fileURLToPath(new URL("./fixtures/stall-held-child.mjs", import.meta.url));

/** The lines child `kind` writes until `done` reads them so, then the child killed with SIGKILL, and its lines after. */
async function killedMidHold(kind, done, ms = 30_000) {
  const child = spawn(process.execPath, [CHILD, kind], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(signal)));
  try {
    for (const end = Date.now() + ms; !done(out.split("\n")) && Date.now() < end; ) await sleep(50);
    // A second line would be written within this wait, were one to come.
    await sleep(1_500);
  } finally {
    child.kill("SIGKILL");
  }
  assert.equal(await exited, "SIGKILL");
  return out.split("\n").filter(Boolean);
}

const profiled = (lines) => lines.filter((line) => / event=runner_stall_profile /.test(line));

test("a hold killed by SIGKILL mid-hold leaves its line: the function that held the loop, the hold so far and the steps open before it", { timeout: 60_000 }, async () => {
  const lines = await killedMidHold("js", (now) => profiled(now).length > 0);
  assert.ok(lines.includes("holding"));
  const said = profiled(lines);
  assert.equal(said.length, 1, `one line a hold: ${JSON.stringify(said)}`);
  const [line] = said;
  assert.match(line, /^at=\S+ event=runner_stall_profile runner=pod-1-r1 started_after_ms=\d+ samples=\d+ top1="\d+% [^"]*stall-held-child\.mjs:\d+[^"]*"/);
  assert.match(line, / still_held=1 held_ms=(\d+) before_steps=run_1:workspace\.write:4096 before_open=1 before_rss_mib=\d+ before_heap_mib=\d+ before_external_mib=\d+ level=warn$/);
  assert.ok(Number(/ held_ms=(\d+)/.exec(line)[1]) >= 1_000, "said while held, a profile's length in");
  assert.ok(line.length <= HELD_LINE_MAX);
});

test("a hold in one native call is said as unanswered, before the kill", { timeout: 60_000 }, async () => {
  const lines = await killedMidHold("native", (now) => profiled(now).length > 0);
  const said = profiled(lines);
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0], /^at=\S+ event=runner_stall_profile runner=pod-1-r1 started_after_ms=\d+ profile=unanswered (?:thread_state=\w+ thread_wait=\S+ thread_syscall=\w+ )?still_held=1 held_ms=\d+ before_steps=run_1:workspace\.write:4096 before_open=1 before_rss_mib=\d+ before_heap_mib=\d+ before_external_mib=\d+ level=warn$/);
});

test("the held line's format: its fields as given, each path cut, the whole line capped", () => {
  const watch = { event: "runner_stall_profile", fields: { runner: "pod-1-r1" } };
  const own = { started_after_ms: 512, samples: 190, top1: `91% ${"f".repeat(1_000)} a.js:1`, top2: "5% g b.js:2" };
  const line = heldLine(watch, own, 10_600.4);
  assert.match(line, /^at=\S+ event=runner_stall_profile runner=pod-1-r1 started_after_ms=512 samples=190 top1="91% f+…" top2="5% g b\.js:2" still_held=1 held_ms=10600 level=warn$/);
  assert.equal(/top1="([^"]*)"/.exec(line)[1].length, HELD_PATH_MAX);
  const many = heldLine(watch, Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`top${i}`, "x".repeat(HELD_PATH_MAX)])), 1);
  assert.ok(Buffer.byteLength(many) <= HELD_LINE_MAX && Buffer.byteLength(many) > HELD_LINE_MAX - 4, `${Buffer.byteLength(many)} bytes`);
  assert.match(many, /… level=warn$/);
});

test("a line cut to the cap counts UTF-8 bytes, cut at a character", () => {
  const line = `at=1 event=runner_stall_profile top1="${"é".repeat(3_000)}" level=warn`;
  const cut = bytesAtMost(line, HELD_LINE_MAX);
  assert.ok(Buffer.byteLength(cut) <= HELD_LINE_MAX, `${Buffer.byteLength(cut)} bytes`);
  assert.ok(Buffer.byteLength(cut) > HELD_LINE_MAX - 4, "cut no shorter than a character needs");
  assert.match(cut, /é… level=warn$/);
  assert.equal(bytesAtMost("short level=warn", HELD_LINE_MAX), "short level=warn");
});

test("a line the worker wrote while the loop was held starts on a line of its own after one cut short, goes to the log exporter once the loop is back, and to no stream again", { timeout: 60_000 }, async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "held-line-")), "out.log");
  const fd = openSync(file, "a");
  t.after(() => closeSync(fd));
  // The stream stopped in the middle of the thread's own line, with room for more.
  writeSync(fd, "a line cut short");
  const written = [];
  const shipped = [];
  const watch = startStallProfile({ write: (line) => written.push(line), shipped: (line) => shipped.push(line), afterMs: 300, forMs: 1_000, everyMs: 60_000, event: "runner_stall_profile", fields: { runner: "pod-1-r1" }, heldFd: fd });
  t.after(() => watch.stop());
  await sleep(1_000);
  const text = "a long tool result ".repeat(2_000);
  for (const end = performance.now() + 3_000; performance.now() < end; ) JSON.stringify([...text].reverse());
  for (const end = Date.now() + 5_000; !shipped.length && Date.now() < end; ) await sleep(50);
  const [cut, ...lines] = readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.equal(cut, "a line cut short");
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], / still_held=1 held_ms=\d+ level=warn$/);
  assert.deepEqual(shipped, lines, "the same line, exported");
  assert.deepEqual(written, [], "never written to the thread's stream again");
});

test("a line that finds its stream full is written once the reader takes more, while the loop is still held, on a line of its own", { timeout: 60_000 }, async (t) => {
  const child = spawn(process.execPath, [CHILD, "full"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  // Nothing read until well past the profile's end: the worker met a full stream by then.
  await sleep(6_000);
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  for (const end = Date.now() + 20_000; !/ event=runner_stall_profile .*\n/.test(out) && Date.now() < end; ) await sleep(50);
  await sleep(500);
  const said = profiled(out.split("\n"));
  assert.equal(said.length, 1, JSON.stringify(said.map((line) => line.slice(0, 200))));
  assert.match(said[0], /^at=\S+ event=runner_stall_profile .* still_held=1 held_ms=\d+ .*level=warn$/);
});

test("a hold that ends while its line waits for room is said by the thread itself, never as still held", { timeout: 60_000, skip: process.platform === "win32" }, async (t) => {
  const pipe = join(mkdtempSync(join(tmpdir(), "held-over-")), "pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  const fd = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
  t.after(() => closeSync(fd));
  const all = Buffer.alloc(65_536, "x");
  let read = "";
  const until = (step) => {
    try {
      while (step() > 0);
    } catch (error) {
      assert.equal(error.code, "EAGAIN");
    }
  };
  const drain = () => until(() => {
    const got = readSync(fd, all);
    read += all.toString("utf8", 0, got);
    return got;
  });
  until(() => writeSync(fd, all));
  until(() => writeSync(fd, "x"));
  const written = [];
  const watch = startStallProfile({ write: (line) => written.push(line), afterMs: 300, forMs: 500, everyMs: 60_000, heldFd: fd });
  t.after(() => watch.stop());
  await sleep(1_000);
  for (const end = performance.now() + 2_500; performance.now() < end; ) JSON.stringify({ a: 1 });
  // The loop's beat first, then room at once: the worker is in its wait between two tries.
  await sleep(1);
  drain();
  for (const end = Date.now() + 5_000; !written.length && Date.now() < end; ) await sleep(50);
  drain();
  assert.doesNotMatch(read, /still_held=1/);
  assert.equal(written.length, 1, JSON.stringify(written));
  assert.match(written[0], /event=server_stall_profile started_after_ms=\d+ samples=\d+ /);
});

test("a write of the line that never comes back holds up no stop", { timeout: 60_000, skip: process.platform === "win32" }, async (t) => {
  const pipe = join(mkdtempSync(join(tmpdir(), "held-full-")), "pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  // One pipe, full: its blocking end is the worker's, so its write waits for as long as nothing is read.
  const blocking = openSync(pipe, constants.O_RDWR);
  const other = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
  const all = Buffer.alloc(65_536, "x");
  const until = (step) => {
    try {
      while (step() > 0);
    } catch (error) {
      assert.equal(error.code, "EAGAIN");
    }
  };
  until(() => writeSync(other, all));
  until(() => writeSync(other, "x"));
  const watch = startStallProfile({ write: () => undefined, afterMs: 300, forMs: 500, everyMs: 60_000, heldFd: blocking });
  let drained;
  const drain = () => (drained ??= setInterval(() => until(() => readSync(other, all)), 50));
  t.after(() => {
    clearInterval(drained);
    closeSync(blocking);
    closeSync(other);
  });
  await sleep(1_000);
  for (const end = performance.now() + 2_500; performance.now() < end; ) JSON.stringify({ a: 1 });
  const began = performance.now();
  const late = setTimeout(drain, 5_500);
  await watch.stop();
  clearTimeout(late);
  const took = performance.now() - began;
  // Room again, so the worker's thread ends before its fds are closed.
  drain();
  await sleep(500);
  assert.ok(took >= 500, `the worker was in its write: stop took ${Math.round(took)} ms`);
  assert.ok(took < 5_000, `${Math.round(took)} ms`);
});
