// A run's video of its desktop's or phone's screen (serve/src/computer-record.ts startRecording): a watch of its own, each
// frame acked as it comes, at most RECORDING_LIMITS.fps frames a second piped to one ffmpeg per file, a newer frame
// replacing the one waiting (thinned within the frame rate's bound, dropped while ffmpeg is busy), never a wait. A frame of
// another format ends the file and goes on in the next; the caps, ffmpeg's own end and a screen gone each end it with a
// line on the run's timeline. Every ffmpeg here is a loopback stand-in (a node script) but the playback test's, which
// pipes real frames (the image's ffmpeg check's, docker/frame.png and frame.jpg) through the ffmpeg on this machine's
// PATH, the image's slim one included, and reads the file back with ffprobe.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import { RECORDING_LIMITS, recorderMissing, startRecording } from "../dist/computer-record.js";
import { commandOnPath } from "../dist/host-command.js";
import { helperEnv } from "../dist/helper-env.js";

const dirs = [];
/** Every recording made here, stopped at the end whatever a test left (a live stand-in ffmpeg keeps the process up). */
const recorders = [];
after(async () => {
  await Promise.all(recorders.map((recorder) => recorder.stop("ended")));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-record-")));
  dirs.push(dir);
  return dir;
}

/** A program in ffmpeg's place: `body` run by node, its arguments in process.argv (the file's path last). */
let programs = 0;
function program(dir, body) {
  const path = join(dir, `ffmpeg-${++programs}`);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
/** Writes what it reads to the file, as ffmpeg would its video, and its arguments beside `argsAt`. */
const COPY = (argsAt) => `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(argsAt)}, JSON.stringify(process.argv.slice(2))); process.stdin.pipe(fs.createWriteStream(process.argv.at(-1)));`;
/** Never reads: the encoder that fell behind. */
const STALLED = "setInterval(() => {}, 1000);";
const CRASHES = "process.stdin.once(\"data\", () => process.exit(3));";
const DISK_FULL = "process.stdin.once(\"data\", () => { process.stderr.write(\"av_interleaved_write_frame(): No space left on device\\n\"); process.exit(1); });";

/** The computer's screen, as provider.watch gives it: each watch's handlers and signal, a frame shown to the newest one
 *  (answering how many acks it got back right away), and each watch's close. */
function screen(beforeClose) {
  const watches = [];
  let seq = 0;
  const watch = async (handlers, options) => {
    const one = { handlers, signal: options.signal, closed: false };
    watches.push(one);
    const close = async () => {
      await beforeClose?.();
      one.closed = true;
    };
    return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close } };
  };
  const show = (frame) => {
    let acks = 0;
    watches.at(-1).handlers.frame({ seq: ++seq, ...frame }, () => void (acks += 1));
    return acks;
  };
  return { watch, watches, show };
}

const frame = (format, bytes, width = 1280, height = 720) => ({ format, bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), width, height, frameWidth: width, frameHeight: height });

async function until(check, what, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A recording of `kind` into a fresh recordings folder, its timeline's lines and operator's lines kept. */
function recording({ ffmpeg, kind = "desktop", limits, folder, keep, onSay, beforeClose } = {}) {
  const tv = screen(beforeClose);
  const lines = [];
  const logged = [];
  const at = folder ?? join(scratch(), "recordings");
  const say = (words) => {
    lines.push(words);
    onSay?.(words);
  };
  const recorder = startRecording({ watch: tv.watch, folder: at, tag: "c1", kind, say, ffmpeg, ...(limits ? { limits } : {}), ...(keep ? { keep } : {}), log: (line) => void logged.push(line) });
  recorders.push(recorder);
  return { tv, lines, logged, folder: at, recorder };
}

test("the bounds: at most 10 frames a second, 1280 pixels on the long side, 500 MB or 2 h across a recording's files", () => {
  assert.equal(RECORDING_LIMITS.fps, 10);
  assert.equal(RECORDING_LIMITS.edge, 1280);
  assert.equal(RECORDING_LIMITS.maxBytes, 500 * 1024 * 1024);
  assert.equal(RECORDING_LIMITS.maxMs, 2 * 60 * 60 * 1000);
});

test("ffmpeg missing from the server's PATH is said in words; found on it, nothing is", () => {
  const bin = scratch();
  assert.equal(recorderMissing(""), "ffmpeg isn't installed on this server (no ffmpeg command on PATH)");
  assert.equal(recorderMissing(bin), "ffmpeg isn't installed on this server (no ffmpeg command on PATH)");
  writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\n");
  assert.equal(recorderMissing(bin), "ffmpeg isn't installed on this server (no ffmpeg command on PATH)", "a file that isn't executable is no command");
  chmodSync(join(bin, "ffmpeg"), 0o755);
  assert.equal(recorderMissing(`/nowhere:${bin}`), undefined);
});

test("each frame is acked as it comes; an encoder that falls behind costs frames (dropped, counted), never a wait", async () => {
  const dir = scratch();
  const { tv, recorder, logged } = recording({ ffmpeg: program(dir, STALLED), limits: { settleMs: 200 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  // 1 MB a frame: more than the pipe holds, so ffmpeg never takes the first one.
  const big = frame("jpeg", new Uint8Array(1 << 20));
  assert.equal(tv.show(big), 1, "acked before the show returned");
  await until(() => recorder.facts().files.length === 1, "the file's ffmpeg started");
  await sleep(100);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(tv.show(big), 1, `frame ${i + 2} acked before the show returned`);
    await sleep(5);
  }
  assert.deepEqual(recorder.facts(), { files: ["recordings/c1.mp4"], written: 0, dropped: 19, thinned: 0 }, "the first waits in the slot, each of the 19 after it replaces it");
  const started = Date.now();
  await recorder.stop("ended");
  assert.ok(Date.now() - started < 3_000, "the stop is bounded: ffmpeg that does not finish is killed");
  assert.match(logged.join("\n"), /ffmpeg did not finish recordings\/c1\.mp4 within 200 ms; it was killed/);
  assert.equal(logged.at(-1), "recorded the desktop's screen into recordings/c1.mp4: 0 frames written, 19 dropped while ffmpeg was busy, 0 thinned to 10 a second", "the counts, in the server's log");
  assert.equal(tv.watches[0].closed, true, "the watch let go");
  assert.equal(tv.watches[0].signal.aborted, true);
});

test("ffmpeg starts with a helper program's environment alone: no secret of the server's reaches it, whatever the secret's name", async (t) => {
  // One value under a key-shaped name and one under a plain name the server holds as a secret (its store's URL), both in
  // the server's environment. The record is read by value, so the plain name is caught as surely as the key-shaped one.
  const PLANTED = { FOO_API_KEY: "fake-test-key", AGENTRUN_STORE_URL: "not-a-secret-ffmpeg-store" };
  const was = Object.fromEntries(Object.keys(PLANTED).map((name) => [name, process.env[name]]));
  Object.assign(process.env, PLANTED);
  t.after(() => {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const dir = scratch();
  const envAt = join(dir, "env.json");
  const { tv, recorder } = recording({ ffmpeg: program(dir, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(envAt)}, JSON.stringify(process.env)); process.stdin.pipe(fs.createWriteStream(process.argv.at(-1)));`) });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1, 2, 3, 4]));
  await until(() => recorder.facts().files.length === 1, "the file's ffmpeg started");
  // The stop waits on ffmpeg's end, and it wrote its environment before it read a byte.
  await recorder.stop("ended");
  const seen = JSON.parse(readFileSync(envAt, "utf8"));
  for (const [name, value] of Object.entries(PLANTED)) {
    assert.deepEqual(Object.keys(seen).filter((at) => seen[at] === value), [], `${name}'s value reached ffmpeg`);
  }
  assert.deepEqual(seen, helperEnv(process.env), "ffmpeg gets PATH, the locale and TMPDIR of the server's environment, and nothing else");
});

test("at most 10 frames a second reach ffmpeg: one sooner waits, a newer one replaces it (thinned); the stop writes the newest once more", async () => {
  const dir = scratch();
  const { tv, recorder, folder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))) });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  const started = Date.now();
  for (let i = 0; i < 40; i += 1) {
    tv.show(frame("jpeg", [i, 1, 2, 3, 4, 5, 6, 7]));
    await sleep(10);
  }
  const elapsed = Date.now() - started;
  await sleep(150);
  const facts = recorder.facts();
  assert.ok(facts.written <= Math.ceil(elapsed / 100) + 2, `${facts.written} written in ${elapsed} ms`);
  assert.ok(facts.thinned > 0, "frames within 100 ms of the last one written are thinned");
  assert.equal(facts.written + facts.dropped + facts.thinned, 40, "each frame written or replaced");
  await recorder.stop("released");
  assert.equal(statSync(join(folder, "c1.mp4")).size, (facts.written + 1) * 8, "every frame written reached the file, and the newest once more at the stop");
  assert.deepEqual(lines, ["Recording the desktop's screen into recordings/c1.mp4."], "a stop says nothing more");
  assert.equal(statSync(folder).mode & 0o777, 0o700, "the recordings folder is the server's own");
});

test("the time cap stops it, said on the timeline in words", async () => {
  const dir = scratch();
  const { tv, recorder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), limits: { maxMs: 1_000, checkMs: 50 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  const end = Date.now() + 4_000;
  while (!recorder.facts().ended && Date.now() < end) {
    tv.show(frame("jpeg", [1, 2, 3]));
    await sleep(50);
  }
  assert.equal(recorder.facts().ended, "it reached its cap of 1 s");
  assert.deepEqual(lines, ["Recording the desktop's screen into recordings/c1.mp4.", "The recording of the desktop stopped: it reached its cap of 1 s. recordings/c1.mp4 keeps what was recorded until then."]);
  assert.equal(tv.watches[0].closed, true, "the watch let go");
  assert.equal(tv.show(frame("jpeg", [1])), 1, "a frame after the end is still acked");
  await recorder.stop("ended");
  assert.equal(lines.length, 2, "the stop after says nothing");
});

test("a screen unchanged until the cap still makes a video as long as the recording: the newest frame is written once more at the cap", async () => {
  const dir = scratch();
  const { tv, recorder, folder } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), limits: { maxMs: 300, checkMs: 20 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [7, 7, 7]));
  await until(() => recorder.facts().ended, "the cap");
  await recorder.stop("ended");
  assert.equal(recorder.facts().written, 1);
  assert.deepEqual(readFileSync(join(folder, "c1.mp4")), Buffer.from([7, 7, 7, 7, 7, 7]), "the one frame, and once more at the cap");
});

test("an ffmpeg that took frames and then stopped reading never holds up the stop: the last frame's write and the file's end share one deadline", async () => {
  const dir = scratch();
  // Reads the first 4 MB, then nothing: the first frame's write completes, the stop's repeat of it never does.
  const READS_ONE = "let got = 0; process.stdin.on(\"data\", (chunk) => { got += chunk.length; if (got >= 4 * 1024 * 1024) process.stdin.pause(); }); setInterval(() => {}, 1000);";
  const { tv, recorder, logged } = recording({ ffmpeg: program(dir, READS_ONE), limits: { settleMs: 300 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", new Uint8Array(4 * 1024 * 1024)));
  await until(() => recorder.facts().written === 1, "the first frame taken");
  const started = Date.now();
  await recorder.stop("released");
  const took = Date.now() - started;
  assert.ok(took < 1_500, `the stop took ${took} ms: one 300 ms deadline, then a kill`);
  assert.match(logged.join("\n"), /ffmpeg did not finish recordings\/c1\.mp4 within 300 ms; it was killed/);
});

test("the size cap counts the run's earlier files: a run resumed past it records nothing more, said in words", async () => {
  const dir = scratch();
  const argsAt = join(dir, "args.json");
  const folder = join(scratch(), "recordings");
  mkdirSync(folder);
  writeFileSync(join(folder, "c1.mp4"), new Uint8Array(5_000));
  const { tv, recorder, lines } = recording({ ffmpeg: program(dir, COPY(argsAt)), folder, limits: { maxBytes: 4_096 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().ended, "the cap");
  assert.deepEqual(lines, ["The recording of the desktop stopped: it reached its cap of 4096 bytes."]);
  assert.equal(existsSync(argsAt), false, "no ffmpeg started");
  assert.deepEqual(readdirSync(folder), ["c1.mp4"]);
});

test("the size cap stops it, across its files, said on the timeline in words", async () => {
  const dir = scratch();
  const { tv, recorder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), kind: "phone", limits: { maxBytes: 4_096, checkMs: 50 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  const end = Date.now() + 4_000;
  let format = "png";
  for (let i = 0; !recorder.facts().ended && Date.now() < end; i += 1) {
    // Half way, the phone's frames change format: the bytes of the first file count toward the cap.
    if (i === 3) format = "jpeg";
    tv.show(frame(format, new Uint8Array(1_000)));
    await sleep(120);
  }
  assert.equal(recorder.facts().ended, "it reached its cap of 4096 bytes");
  assert.equal(lines.at(-1), "The recording of the phone stopped: it reached its cap of 4096 bytes. recordings/c1.mp4, recordings/c1-2.mp4 keep what was recorded until then.");
  await recorder.stop("ended");
});

test("ffmpeg's own end (a crash, a full disk) or no ffmpeg at all ends the recording with a line, and nothing throws", async () => {
  const dir = scratch();
  for (const [body, why] of [[CRASHES, "ffmpeg stopped (exit code 3)"], [DISK_FULL, "the disk is full"]]) {
    const { tv, recorder, lines } = recording({ ffmpeg: program(dir, body), kind: "phone" });
    await until(() => tv.watches.length === 1, "the recorder's watch");
    tv.show(frame("png", [1, 2, 3]));
    await until(() => recorder.facts().ended, why);
    assert.equal(recorder.facts().ended, why);
    assert.equal(lines.at(-1), `The recording of the phone stopped: ${why}. recordings/c1.mp4 keeps what was recorded until then.`);
    assert.equal(tv.watches[0].closed, true);
    await recorder.stop("released");
  }
  const { tv, recorder, lines } = recording({ ffmpeg: join(dir, "no-such-ffmpeg") });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().ended, "the missing ffmpeg");
  assert.deepEqual(lines, ["The recording of the desktop stopped: ffmpeg isn't installed on this runner (no ffmpeg command on PATH)."]);
  assert.deepEqual(recorder.facts().files, []);
  await recorder.stop("ended");
});

test("an ffmpeg file without execute permission ends the recording with the spawn error", async () => {
  const ffmpeg = join(scratch(), "ffmpeg");
  writeFileSync(ffmpeg, "#!/usr/bin/env node\n", { mode: 0o600 });
  const { tv, recorder, lines } = recording({ ffmpeg });
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().ended, "ffmpeg refused to start");
  assert.equal(recorder.facts().ended, "ffmpeg could not start (EACCES)");
  assert.deepEqual(lines, ["The recording of the desktop stopped: ffmpeg could not start (EACCES)."]);
  await recorder.stop("ended");
});

test("a file at the recordings folder path ends the recording with the folder error", async () => {
  const folder = join(scratch(), "recordings");
  writeFileSync(folder, "a file");
  const { tv, recorder, lines } = recording({ folder });
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().ended, "the folder error");
  assert.deepEqual(lines, ["The recording of the desktop stopped: its folder could not be made (EEXIST)."]);
  await recorder.stop("ended");
});

test("a local listing error on an existing directory reports file preparation", async (t) => {
  const folder = join(scratch(), "recordings");
  mkdirSync(folder);
  const { tv, recorder, lines } = recording({ folder, kind: "phone" });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  const original = fs.readdir;
  let calls = 0;
  const mock = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path !== folder) return original(path, ...args);
    calls++;
    assert.equal((await fs.stat(path)).isDirectory(), true);
    throw Object.assign(new Error(`denied ${path}`), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    tv.show(frame("jpeg", [1]));
    await until(() => recorder.facts().ended, "the listing failure");
    await recorder.stop("ended");
    assert.equal(calls, 1);
    assert.deepEqual(recorder.facts().files, []);
    assert.deepEqual(readdirSync(folder), []);
    assert.deepEqual(lines, ["The recording of the phone stopped: its next file could not be prepared (EACCES)."]);
    assert.equal(recorder.facts().ended, "its next file could not be prepared (EACCES)");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a stop during a change of format returns once the file before it is finished, and opens no next file", async () => {
  const dir = scratch();
  // Takes 300 ms to finish its file once its input ends, then leaves a mark beside it.
  const SLOW_END = "const fs = require(\"node:fs\"); const out = process.argv.at(-1); process.stdin.pipe(fs.createWriteStream(out)); process.stdin.on(\"end\", () => setTimeout(() => { fs.writeFileSync(`${out}.finished`, \"\"); process.exit(0); }, 300));";
  const { tv, recorder, folder } = recording({ ffmpeg: program(dir, SLOW_END), kind: "phone" });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("png", [1]));
  await until(() => recorder.facts().written === 1, "the first frame written");
  await sleep(150);
  tv.show(frame("jpeg", [2]));
  await recorder.stop("parked");
  assert.equal(existsSync(join(folder, "c1.mp4.finished")), true, "the PNG file's ffmpeg finished before the stop returned");
  assert.deepEqual(recorder.facts().files, ["recordings/c1.mp4"], "no JPEG file opened after the stop");
  assert.deepEqual(readdirSync(folder).sort(), ["c1.mp4", "c1.mp4.finished"]);
});

test("a watch that ends is opened again; one whose computer is gone ends the recording, said in words", async () => {
  const dir = scratch();
  const { tv, recorder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), limits: { rewatchMs: 10 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().files.length === 1, "the file");
  tv.watches[0].handlers.ended({ code: "unreachable", message: "the connection dropped" });
  await until(() => tv.watches.length === 2, "the watch opened again");
  assert.equal(recorder.facts().ended, undefined);
  tv.watches[1].handlers.ended({ code: "gone", message: "no computer c1" });
  await until(() => recorder.facts().ended, "the end");
  assert.equal(lines.at(-1), "The recording of the desktop stopped: the computer is gone. recordings/c1.mp4 keeps what was recorded until then.");
  await recorder.stop("ended");
});

test("the recording says when its screen watch stops answering and cannot reopen", async () => {
  const { tv, recorder, lines } = recording({ limits: { rewatches: 0 } });
  tv.watches[0].handlers.ended({ code: "unreachable", message: "the connection dropped" });
  await until(() => recorder.facts().ended, "the watch ended");
  assert.deepEqual(lines, ["The recording of the desktop stopped: its screen stopped answering."]);
  await recorder.stop("ended");
});

test("a stop from the gone notice keeps the first reason", async () => {
  let joined;
  let reasonDuringStop;
  const { tv, recorder, lines } = recording({ onSay: () => {
    joined = recorder.stop("released");
    reasonDuringStop = recorder.facts().ended;
  } });
  await new Promise(setImmediate);

  tv.watches[0].handlers.ended({ code: "gone", message: "no computer c1" });
  assert.ok(joined, "the notice called stop");
  await joined;
  await recorder.stop("ended");

  assert.deepEqual(lines, ["The recording of the desktop stopped: the computer is gone."]);
  assert.equal(recorder.facts().ended, "the computer is gone");
  assert.equal(reasonDuringStop, "the computer is gone");
});

test("a stop from the abort listener joins the same watch close", async () => {
  const closing = Promise.withResolvers();
  let closes = 0;
  const { tv, recorder } = recording({ beforeClose: () => { closes += 1; return closing.promise; } });
  await new Promise(setImmediate);
  const watch = tv.watches[0];
  const done = [];
  let joined;
  watch.signal.addEventListener("abort", () => {
    joined = recorder.stop("ended").then(() => done.push("joined"));
  }, { once: true });

  const first = recorder.stop("released").then(() => done.push("first"));
  try {
    assert.ok(joined, "the abort listener called stop");
    await new Promise(setImmediate);
    assert.equal(closes, 1);
    assert.deepEqual([...done], [], "both stops wait for watch close");
  } finally {
    closing.resolve();
    await Promise.all([first, joined]);
  }

  assert.equal(watch.closed, true);
  assert.deepEqual(done.sort(), ["first", "joined"]);
});

test("playback: real frames through this machine's ffmpeg make an H.264 file ffprobe reads, frames and a duration, one per image format", async (t) => {
  if (!commandOnPath("ffprobe", process.env.PATH) || !commandOnPath("ffmpeg", process.env.PATH)) return t.skip("ffmpeg or ffprobe isn't on this machine's PATH: the playback check is skipped");
  // A phone's frames: PNG first, then JPEG, 1920x1080 (fitted to 1280x720).
  const { tv, recorder, folder } = recording({ kind: "phone" });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  for (const [format, file, part] of [["png", "frame.png", "recordings/c1.mp4"], ["jpeg", "frame.jpg", "recordings/c1-2.mp4"]]) {
    const bytes = readFileSync(new URL(`../docker/${file}`, import.meta.url));
    for (let i = 1; i <= 8; i += 1) {
      const written = recorder.facts().written;
      tv.show(frame(format, bytes, 1920, 1080));
      // The first JPEG waits for the PNG encoder to finish before it can be written.
      await until(() => {
        const facts = recorder.facts();
        return facts.files.at(-1) === part && facts.written > written;
      }, `frame ${i} written to ${part}`, RECORDING_LIMITS.settleMs + 5_000);
    }
  }
  await recorder.stop("ended");
  assert.equal(recorder.facts().ended, undefined, JSON.stringify(recorder.facts()));
  assert.deepEqual(recorder.facts().files, ["recordings/c1.mp4", "recordings/c1-2.mp4"]);
  for (const name of ["c1.mp4", "c1-2.mp4"]) {
    const probed = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration", "-of", "json", join(folder, name)], { encoding: "utf8" }));
    const [stream] = probed.streams;
    assert.equal(stream.codec_name, "h264", name);
    assert.deepEqual([stream.width, stream.height], [1280, 720], name);
    assert.ok(Number(stream.nb_read_frames) > 0, `${name}: ${stream.nb_read_frames} frames`);
    assert.ok(Number(probed.format.duration) > 0, `${name}: ${probed.format.duration} s`);
  }
});

/** The run's disk as the recorder keeps files on it (RecordInput.keep, Mode 2): `there`, what is on it, by name; each keep
 *  takes the file's bytes and removes it here, as recordings-disk.ts does, or fails with `fails` when set. */
function disk(there = {}) {
  const kept = [];
  const one = {
    there: new Map(Object.entries(there)),
    kept,
    fails: undefined,
    listed: async () => {
      if (one.listFails) throw new Error(one.listFails);
      return [...one.there].map(([name, bytes]) => ({ name, bytes }));
    },
    bytes: () => [...one.there.values()].reduce((sum, bytes) => sum + bytes, 0),
    keep: async (name, path) => {
      if (one.fails) throw new Error(one.fails);
      const bytes = readFileSync(path);
      kept.push({ name, path, bytes });
      one.there.set(name, bytes.length);
      rmSync(path);
    },
  };
  return one;
}

for (const nextPart of ["opens", "fails to open"]) {
  test(`the gone notice lists the parts present when a pending switch ${nextPart}`, async () => {
    const dir = scratch();
    const runDisk = disk();
    const { listed } = runDisk;
    const continueOpening = Promise.withResolvers();
    let listings = 0;
    let opening = false;
    runDisk.listed = async () => {
      if (++listings === 2) {
        opening = true;
        await continueOpening.promise;
        if (nextPart === "fails to open") throw new Error("the second listing failed");
      }
      return listed();
    };
    const notices = [];
    const { tv, recorder } = recording({
      ffmpeg: program(dir, COPY(join(dir, "args.json"))),
      kind: "phone",
      keep: runDisk,
      onSay: (words) => {
        if (words.startsWith("The recording of the phone stopped:")) {
          notices.push({ words, files: recorder.facts().files });
        }
      },
    });
    try {
      await until(() => tv.watches.length === 1, "the recorder's watch");
      tv.show(frame("png", [1]));
      await until(() => recorder.facts().written === 1, "the first frame written");
      tv.show(frame("jpeg", [2]));
      await until(() => opening, "the second part to wait on its listing");
      assert.deepEqual(recorder.facts().files, ["recordings/c1.mp4"]);
      tv.watches[0].handlers.ended({ code: "gone", message: "the phone is gone" });
      assert.equal(recorder.facts().ended, "the computer is gone", "the first reason is published during the switch");
    } finally {
      continueOpening.resolve();
      await recorder.stop("ended");
      await recorder.kept();
    }
    const { ended, files, written } = recorder.facts();
    assert.equal(ended, "the computer is gone");
    assert.deepEqual(files, nextPart === "opens" ? ["recordings/c1.mp4", "recordings/c1-2.mp4"] : ["recordings/c1.mp4"]);
    assert.equal(written, 1);
    assert.equal(notices.length, 1);
    assert.deepEqual(notices[0].files, files, "the notice sees all parts opened before the drain completed");
    assert.equal(notices[0].words, `The recording of the phone stopped: ${ended}. ${notices[0].files.join(", ")} ${files.length === 1 ? "keeps" : "keep"} what was recorded until then.`);
    assert.deepEqual(runDisk.kept.map(({ name, bytes }) => [name, [...bytes]]), [["c1.mp4", [1, 1]]]);
  });
}

test("the gone notice is synchronous once a format switch has finished", async () => {
  const dir = scratch();
  const { tv, recorder, lines } = recording({
    ffmpeg: program(dir, COPY(join(dir, "args.json"))),
    kind: "phone",
  });
  try {
    await until(() => tv.watches.length === 1, "the recorder's watch");
    tv.show(frame("png", [1]));
    await until(() => recorder.facts().written === 1, "the first frame written");
    tv.show(frame("jpeg", [2]));
    await until(() => recorder.facts().written === 2, "the first frame in the new part written");
    tv.watches[0].handlers.ended({ code: "gone", message: "the phone is gone" });
    assert.equal(lines.at(-1), "The recording of the phone stopped: the computer is gone. recordings/c1.mp4, recordings/c1-2.mp4 keep what was recorded until then.");
  } finally {
    await recorder.stop("ended");
  }
});

test("Mode 2: a finished file goes to the run's disk and leaves this machine; kept() resolves once it is there", async () => {
  const dir = scratch();
  const runDisk = disk();
  const { tv, recorder, folder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), keep: runDisk });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1, 2, 3]));
  await until(() => recorder.facts().written === 1, "the frame written");
  assert.deepEqual(runDisk.kept, [], "nothing goes while the file is being written");
  await recorder.stop("released");
  await recorder.kept();
  assert.equal(runDisk.kept.length, 1, "kept once kept() resolves");
  assert.equal(runDisk.kept[0].name, "c1.mp4");
  assert.equal(runDisk.kept[0].path, join(folder, "c1.mp4"));
  assert.deepEqual([...runDisk.kept[0].bytes], [1, 2, 3, 1, 2, 3], "the whole file, the newest frame written once more at the stop");
  assert.deepEqual(readdirSync(folder), [], "and not on this machine any more");
  assert.deepEqual(recorder.facts().files, ["recordings/c1.mp4"]);
  assert.deepEqual(lines, ["Recording the desktop's screen into recordings/c1.mp4."]);
});

test("Mode 2: a change of format keeps the file before it at once, and the recording goes on in the next", async () => {
  const dir = scratch();
  const runDisk = disk();
  const { tv, recorder } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), kind: "phone", keep: runDisk });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("png", [1]));
  await until(() => recorder.facts().written === 1, "the PNG frame written");
  await sleep(120);
  tv.show(frame("jpeg", [2]));
  await until(() => runDisk.kept.length === 1, "the PNG file kept");
  assert.equal(runDisk.kept[0].name, "c1.mp4");
  await until(() => recorder.facts().written === 2, "the JPEG frame written");
  await recorder.stop("ended");
  await recorder.kept();
  assert.deepEqual(runDisk.kept.map((one) => one.name), ["c1.mp4", "c1-2.mp4"]);
});

test("Mode 2: names already on the run's disk are taken, and their bytes count toward the cap", async () => {
  const dir = scratch();
  // A park's file, kept by another runner: this one's first file is the next name.
  const runDisk = disk({ "c1.mp4": 100 });
  const { tv, recorder } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), keep: runDisk });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().files.length === 1, "the file");
  assert.deepEqual(recorder.facts().files, ["recordings/c1-2.mp4"], "c1.mp4 on the disk is never replaced");
  await recorder.stop("ended");
  await recorder.kept();
  assert.deepEqual(runDisk.kept.map((one) => one.name), ["c1-2.mp4"]);

  const argsAt = join(dir, "capped.json");
  const full = recording({ ffmpeg: program(dir, COPY(argsAt)), keep: disk({ "c1.mp4": 5_000 }), limits: { maxBytes: 4_096 } });
  await until(() => full.tv.watches.length === 1, "the recorder's watch");
  full.tv.show(frame("jpeg", [1]));
  await until(() => full.recorder.facts().ended, "the cap");
  assert.deepEqual(full.lines, ["The recording of the desktop stopped: it reached its cap of 4096 bytes."]);
  assert.equal(existsSync(argsAt), false, "no ffmpeg started");
});

/** Waits at an observable boundary until the case explicitly opens it. */
function recordingGate() {
  const entered = Promise.withResolvers();
  const left = Promise.withResolvers();
  return {
    entered: entered.promise,
    release: left.resolve,
    wait: left.promise,
    async hold() {
      entered.resolve();
      await left.promise;
    },
  };
}

/** An encoder that copies real pipe bytes and signals EOF before it exits. */
async function recordingEvents(t, { failUpload = false } = {}) {
  const dir = scratch();
  const runDisk = disk();
  const watchClose = recordingGate();
  const upload = recordingGate();
  const firstFrame = Promise.withResolvers();
  const eof = Promise.withResolvers();
  const drained = Promise.withResolvers();
  const keeps = [];
  let encoder;
  let exitAllowed = false;
  let recorder;
  const control = createServer((socket) => {
    encoder = socket;
    socket.on("error", () => {});
    const messages = createInterface({ input: socket });
    messages.on("line", (line) => {
      if (line === "frame") firstFrame.resolve();
      if (line === "eof") eof.resolve();
    });
    if (exitAllowed) socket.end();
  });
  const allowExit = () => {
    exitAllowed = true;
    encoder?.end();
  };
  t.after(async () => {
    const stopping = recorder?.stop("ended");
    watchClose.release();
    allowExit();
    upload.release();
    await stopping;
    await recorder?.kept();
    if (control.listening) await new Promise((resolve) => control.close(resolve));
  });
  const socketPath = join(dir, "encoder.sock");
  control.listen(socketPath);
  await once(control, "listening");

  const ffmpeg = program(dir, [
    'const fs = require("node:fs");',
    'const path = process.argv.at(-1);',
    'const control = require("node:net").connect(' + JSON.stringify(socketPath) + ');',
    'fs.writeFileSync(path, "");',
    'process.stdin.on("data", (chunk) => {',
    '  fs.appendFileSync(path, chunk);',
    '  control.write("frame\\n");',
    '});',
    'process.stdin.on("end", () => control.write("eof\\n"));',
    'control.on("end", () => { process.stdin.destroy(); control.end(); });',
  ].join("\n"));
  const watched = screen(() => watchClose.hold());
  const watchStarted = Promise.withResolvers();
  const lines = [];
  const logged = [];
  const folder = join(dir, "recordings");
  recorder = startRecording({
    folder, tag: "c1", kind: "desktop", ffmpeg,
    limits: { settleMs: 10_000 },
    watch: async (...args) => {
      const result = await watched.watch(...args);
      watchStarted.resolve();
      return result;
    },
    say: (words) => lines.push(words),
    log: (line) => {
      logged.push(line);
      if (line.startsWith("recorded the desktop's screen")) drained.resolve();
    },
    keep: {
      ...runDisk,
      async keep(name, path) {
        keeps.push(name);
        await upload.hold();
        if (failUpload) throw new Error("the disk answered 503");
        await runDisk.keep(name, path);
      },
    },
  });
  await watchStarted.promise;

  return {
    recorder, lines, logged, folder, keeps, kept: runDisk.kept,
    frames: watched.show, watch: watched.watches[0], watchClose, upload,
    atEof: eof.promise, allowExit, drained: drained.promise,
    async writeFirstFrame() {
      assert.equal(watched.show(frame("jpeg", [1])), 1);
      await firstFrame.promise;
      await new Promise(setImmediate);
      assert.equal(recorder.facts().written, 1);
    },
  };
}

const recordingStateEvents = [
  {
    state: "running",
    name: "writes an acknowledged frame and only waits for already queued keeps",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      await live.recorder.kept();
      assert.deepEqual(live.keeps, []);
      assert.deepEqual(live.recorder.facts(), { files: ["recordings/c1.mp4"], written: 1, dropped: 0, thinned: 0 });
      assert.deepEqual(live.lines, ["Recording the desktop's screen into recordings/c1.mp4."]);
    },
  },
  ...["released", "ended", "parked"].map((why) => ({
    state: "running",
    name: "drains once on " + why + " and leaves the reason empty",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      const stop = live.recorder.stop(why);
      await live.watchClose.entered;
      assert.equal(live.watch.signal.aborted, true);
      assert.equal(live.recorder.facts().ended, undefined);
      await live.atEof;
      live.allowExit();
      live.watchClose.release();
      await stop;
      assert.equal(live.watch.closed, true);
      const start = "Recording the desktop's screen into recordings/c1.mp4.";
      const park = "The recording of the desktop pauses while the run is parked: it goes on in a new file when the run resumes.";
      assert.deepEqual(live.lines, why === "parked" ? [start, park] : [start]);
    },
  })),
  {
    state: "running → stopping",
    name: "the first automatic reason survives a competing watch error and an external stop",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      live.watch.handlers.ended({ code: "gone", message: "the desktop is gone" });
      await live.atEof;
      assert.equal(live.recorder.facts().ended, "the computer is gone");
      live.watch.handlers.ended({ code: "unreachable", message: "a later error" });
      const repeated = live.recorder.stop("parked");
      assert.deepEqual(live.lines, [
        "Recording the desktop's screen into recordings/c1.mp4.",
        "The recording of the desktop stopped: the computer is gone. recordings/c1.mp4 keeps what was recorded until then.",
      ]);
      live.allowExit();
      await repeated;
      assert.equal(live.recorder.facts().ended, "the computer is gone");
    },
  },
  {
    state: "stopping",
    name: "late frames are acked and all stops join both drain boundaries",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      const done = [];
      const first = live.recorder.stop("released").then(() => done.push("first"));
      await live.watchClose.entered;
      const joined = live.recorder.stop("parked").then(() => done.push("joined"));
      live.watch.handlers.ended({ code: "gone", message: "a late notice" });
      assert.equal(live.frames(frame("png", [2])), 1);
      await live.atEof;
      assert.deepEqual(done, []);
      live.watchClose.release();
      await new Promise(setImmediate);
      assert.deepEqual(done, [], "a closed watch alone does not finish the stop");
      live.allowExit();
      await Promise.all([first, joined]);
      assert.deepEqual(done, ["first", "joined"]);
      assert.equal(live.recorder.facts().ended, undefined);
      assert.equal(live.recorder.facts().written, 1);
      assert.deepEqual(live.lines, ["Recording the desktop's screen into recordings/c1.mp4."]);
    },
  },
  {
    state: "stopping",
    name: "kept started during stopping includes the final upload",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      const done = [];
      const stop = live.recorder.stop("released").then(() => done.push("stop"));
      await live.watchClose.entered;
      await live.atEof;
      assert.deepEqual(live.keeps, []);
      const kept = live.recorder.kept().then(() => done.push("kept"));
      await new Promise(setImmediate);
      assert.deepEqual(done, [], "kept cannot finish before the encoder is released and its keep is queued");

      live.allowExit();
      await live.upload.entered;
      assert.deepEqual(live.keeps, ["c1.mp4"]);
      await new Promise(setImmediate);
      assert.deepEqual(done, [], "the stop still waits for watch close");
      live.watchClose.release();
      await stop;
      assert.deepEqual(done, ["stop"], "the upload still holds kept()");
      live.upload.release();
      await kept;
      assert.deepEqual(done, ["stop", "kept"]);
      assert.deepEqual(live.kept.map(({ name, bytes }) => [name, [...bytes]]), [["c1.mp4", [1, 1]]]);
      assert.deepEqual(readdirSync(live.folder), []);
    },
  },
  {
    state: "stopped",
    name: "stop completes with upload pending",
    async run(t) {
      const live = await recordingEvents(t);
      await live.writeFirstFrame();
      let stopDone = false;
      const stop = live.recorder.stop("released").then(() => { stopDone = true; });
      await live.atEof;
      live.allowExit();
      live.watchClose.release();
      await live.upload.entered;
      await live.drained;
      await new Promise(setImmediate);
      assert.equal(stopDone, true, "stop finishes independently of the upload");
      await stop;

      let settled = false;
      const kept = live.recorder.kept().then(() => { settled = true; });
      await live.recorder.stop("ended");
      await live.recorder.stop("parked");
      assert.equal(live.frames(frame("png", [2])), 1);
      await new Promise(setImmediate);
      assert.equal(settled, false, "kept() waits for the upload");
      assert.deepEqual(live.keeps, ["c1.mp4"]);
      assert.deepEqual(live.lines, ["Recording the desktop's screen into recordings/c1.mp4."]);
      live.upload.release();
      await kept;
      assert.deepEqual(live.kept.map(({ name, bytes }) => [name, [...bytes]]), [["c1.mp4", [1, 1]]]);
    },
  },
  {
    state: "stopped",
    name: "a failed upload reports the error once and keeps the local file",
    async run(t) {
      const live = await recordingEvents(t, { failUpload: true });
      await live.writeFirstFrame();
      const stop = live.recorder.stop("ended");
      await live.atEof;
      live.allowExit();
      live.watchClose.release();
      await stop;
      await live.upload.entered;
      live.upload.release();
      await live.recorder.kept();
      await live.recorder.kept();
      assert.equal(live.lines.at(-1), "recordings/c1.mp4 could not be saved to the run's disk, so only this runner has it: the disk answered 503");
      assert.ok(live.logged.includes("recordings/c1.mp4 was not put on the run's disk: the disk answered 503"));
      assert.deepEqual(readdirSync(live.folder), ["c1.mp4"], "the file stays here");
      assert.deepEqual(readFileSync(join(live.folder, "c1.mp4")), Buffer.from([1, 1]));
      assert.deepEqual(live.keeps, ["c1.mp4"]);
      assert.equal(live.lines.filter((line) => line.includes("could not be saved")).length, 1);
    },
  },
  {
    state: "stopped",
    name: "a watch answered after stop is closed once",
    async run(t) {
      const opening = recordingGate();
      let closes = 0;
      let handlers;
      const recorder = startRecording({
        folder: join(scratch(), "recordings"),
        tag: "c1",
        kind: "desktop",
        say: () => {},
        watch: async (into) => {
          handlers = into;
          await opening.hold();
          return { ok: true, value: { close: async () => { closes += 1; } } };
        },
      });
      t.after(async () => {
        opening.release();
        await recorder.stop("ended");
      });
      await opening.entered;
      await recorder.stop("released");
      let acked = false;
      handlers.frame(frame("jpeg", [1]), () => { acked = true; });
      opening.release();
      await new Promise(setImmediate);
      assert.equal(acked, true);
      assert.deepEqual(recorder.facts().files, []);
      await recorder.stop("ended");
      assert.equal(closes, 1);
    },
  },
];

for (const { state, name, run } of recordingStateEvents) {
  test("recording " + state + ": " + name, { timeout: 15_000 }, run);
}

test("Mode 2: names on the run's disk that can't be read stop the recording, so no file is put over one there", async () => {
  const dir = scratch();
  const argsAt = join(dir, "args.json");
  const runDisk = disk({ "c1.mp4": 100 });
  runDisk.listFails = "the disk answered 503";
  const { tv, recorder, lines, logged } = recording({ ffmpeg: program(dir, COPY(argsAt)), keep: runDisk });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().ended, "the end");
  assert.deepEqual(lines, ["The recording of the desktop stopped: the run's disk did not answer, so the names already saved there could not be checked."]);
  assert.ok(logged.includes("the run's kept recordings could not be listed: the disk answered 503"));
  assert.equal(existsSync(argsAt), false, "no ffmpeg started");
  await recorder.kept();
  assert.deepEqual(runDisk.kept, []);
});

test("Mode 2: the cap counts the files the claim's other recordings keep while this one records (a browser's sessions at once)", async () => {
  const dir = scratch();
  const runDisk = disk();
  const { tv, recorder, lines } = recording({ ffmpeg: program(dir, COPY(join(dir, "args.json"))), keep: runDisk, limits: { maxBytes: 4_096, checkMs: 50 } });
  await until(() => tv.watches.length === 1, "the recorder's watch");
  tv.show(frame("jpeg", [1]));
  await until(() => recorder.facts().files.length === 1, "the file");
  // Another session's recording, on the same keep, puts its file on the disk and removes it from this machine.
  runDisk.there.set("other-session.mp4", 5_000);
  await until(() => recorder.facts().ended, "the cap");
  assert.equal(lines.at(-1), "The recording of the desktop stopped: it reached its cap of 4096 bytes. recordings/c1.mp4 keeps what was recorded until then.");
  await recorder.kept();
});
