// A Mode 2 run's screen recordings on its Archil disk (serve/src/recordings-disk.ts): the runner puts each finished file
// there with its facts and removes it from its own machine (diskRecordings), and a server apart from that runner lists them
// for the run view (keptRecordingsOn, keptRecordingsReader, run-recordings.ts recordingsOf) and serves them on the files
// route (recordingsOnBoth), recordings only. Over the Archil fake and temp folders; nothing leaves this machine.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { diskRecordings, KEPT_READ_MS, keptRecordingsOn, keptRecordingsReader, recordingsOnBoth } from "../dist/recordings-disk.js";
import { recordingsOf, recordingsWorkspace } from "../dist/run-recordings.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { readOnlyWorkspace, recordingsKey } from "../dist/workspace/index.js";
import { WorkspaceError } from "../dist/workspace/workspace.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-rec-disk-"));
  dirs.push(dir);
  return dir;
};

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const u32 = (...ns) => {
  const bytes = Buffer.alloc(4 * ns.length);
  ns.forEach((n, i) => bytes.writeUInt32BE(n, 4 * i));
  return bytes;
};
const full = (version, flags) => u32(((version << 24) | flags) >>> 0);
const u64 = (n) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(n));
  return bytes;
};
const MP4_EPOCH_S = 2_082_844_800;
/** A finished fragmented MP4 as ffmpeg writes one (run-recordings.test.mjs has the same): `fragments`, each fragment's
 *  sample durations in ms; `created` (ms) the start its header says; `padding` bytes of media after it. */
function fmp4(fragments, { created, padding = 0 } = {}) {
  const mvhd = created === undefined ? [] : [box("mvhd", full(0, 0), u32(MP4_EPOCH_S + Math.floor(created / 1000), MP4_EPOCH_S + Math.floor(created / 1000), 1000, 0), Buffer.alloc(80))];
  const moov = box("moov", ...mvhd, box("trak", box("mdia", box("mdhd", full(0, 0), u32(0, 0, 1000, 0, 0)))), box("mvex", box("trex", full(0, 0), u32(1, 1, 0, 0, 0))));
  const parts = [box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1")), moov];
  let at = 0;
  for (const samples of fragments) {
    const trun = box("trun", full(0, 0x301), u32(samples.length, 0), u32(...samples.flatMap((d) => [d, 4])));
    parts.push(box("moof", box("traf", box("tfhd", full(0, 0x20000), u32(1)), box("tfdt", full(1, 0), u64(at)), trun)), box("mdat", Buffer.alloc(4 * samples.length + padding, 7)));
    at += samples.reduce((a, b) => a + b, 0);
  }
  parts.push(box("mfra", u32(16), box("mfro", full(0, 0), u32(16))));
  return Buffer.concat(parts);
}

const AGENT = "agent-1";
const RUN = "run-1";
const KEY = recordingsKey(AGENT, RUN);

test("the run's recordings on its disk sit beside its folder, never in work/", () => {
  assert.match(KEY, /^agents\/agent-1-[0-9a-f]{16}\/runs\/run-1\/recordings$/);
});

test("keep puts the finished file and its facts on the run's disk, then removes it here; listed reads the files there", async () => {
  const disk = new FakeArchilDisk();
  const folder = tempDir();
  const created = Date.UTC(2026, 11, 3, 19, 27, 0);
  const video = fmp4([[1000, 1000], [500]], { created });
  // Above one 8 MiB part too: put in parts as it is read, never held whole.
  const big = fmp4([[2000]], { created: created + 60_000, padding: 9 * 1024 * 1024 });
  writeFileSync(join(folder, "c1.mp4"), video);
  writeFileSync(join(folder, "c1-2.mp4"), big);
  const kept = diskRecordings(() => disk, AGENT, RUN);
  assert.deepEqual(await kept.listed(), [], "nothing there before the first file");
  await kept.keep("c1.mp4", join(folder, "c1.mp4"));
  await kept.keep("c1-2.mp4", join(folder, "c1-2.mp4"));
  assert.deepEqual(Buffer.from(disk.files.get(`${KEY}/c1.mp4`)), video);
  assert.deepEqual(Buffer.from(disk.files.get(`${KEY}/c1-2.mp4`)), big);
  assert.ok(disk.calls.some((call) => call.op === "createUpload"), "the big one went in parts");
  const facts = JSON.parse(Buffer.from(disk.files.get(`${KEY}/c1.mp4.json`)).toString());
  assert.equal(facts.v, 1);
  assert.equal(facts.seconds, 2.5);
  assert.equal(facts.created, created);
  assert.equal(existsSync(join(folder, "c1.mp4")), false, "removed from this machine");
  assert.equal(existsSync(join(folder, "c1-2.mp4")), false);
  assert.deepEqual((await kept.listed()).sort((a, b) => a.name.localeCompare(b.name)), [{ name: "c1-2.mp4", bytes: big.length }, { name: "c1.mp4", bytes: video.length }], "the videos, not their facts");
  assert.equal(kept.bytes(), big.length + video.length, "the bytes there, for the cap");
  const another = diskRecordings(() => disk, AGENT, RUN);
  assert.equal(another.bytes(), 0, "a keep that has neither listed nor kept knows of none");
  await another.listed();
  assert.equal(another.bytes(), big.length + video.length);
});

test("a file that can't be put on the disk stays here, and keep says why", async () => {
  const disk = new FakeArchilDisk();
  disk.gone = { region: "aws-us-east-1", words: "no such disk" };
  const folder = tempDir();
  writeFileSync(join(folder, "c1.mp4"), fmp4([[1000]]));
  await assert.rejects(diskRecordings(() => disk, AGENT, RUN).keep("c1.mp4", join(folder, "c1.mp4")));
  assert.equal(existsSync(join(folder, "c1.mp4")), true);
});

test("the server lists what the runner kept, beside this machine's files: the disk's finished, in the order recorded", async () => {
  const disk = new FakeArchilDisk();
  const runner = tempDir();
  const t0 = Date.UTC(2026, 11, 3, 19, 0, 0);
  // Two computers, the later-named first: c9's file was kept, then c1's; c1 records on in c1-2 on this machine.
  writeFileSync(join(runner, "c9.mp4"), fmp4([[3000]], { created: t0 }));
  writeFileSync(join(runner, "c1.mp4"), fmp4([[1000]], { created: t0 + 5_000 }));
  const keep = diskRecordings(() => disk, AGENT, RUN);
  await keep.keep("c9.mp4", join(runner, "c9.mp4"));
  await keep.keep("c1.mp4", join(runner, "c1.mp4"));
  // The server's machine: the runner beside it still writing c1-2.
  const here = tempDir();
  writeFileSync(join(here, "c1-2.mp4"), fmp4([[700]], { created: t0 + 9_000 }));
  // A facts file gone: listed with 0 seconds.
  disk.files.set(`${KEY}/c5.mp4`, Buffer.from("no facts"));
  const view = readOnlyWorkspace(archilWorkspace(disk, KEY));
  const kept = await keptRecordingsOn(view);
  assert.deepEqual(kept.find((one) => one.name === "c5.mp4"), { name: "c5.mp4", bytes: 8, seconds: 0, created: 0, made: 0 });
  disk.files.delete(`${KEY}/c5.mp4`);
  const listed = await recordingsOf(here, null, await keptRecordingsOn(view));
  assert.deepEqual(listed.map(({ path, computer, seconds, finished }) => ({ path, computer, seconds, finished })), [
    { path: "recordings/c9.mp4", computer: "c9", seconds: 3, finished: true },
    { path: "recordings/c1.mp4", computer: "c1", seconds: 1, finished: true },
    // A later file of c1 on this machine, its first on the disk: one series.
    { path: "recordings/c1-2.mp4", computer: "c1", seconds: 0.7, finished: true },
  ]);
  assert.deepEqual(await recordingsOf(join(here, "none"), null, []), [], "neither has any: nothing recorded");
});

test("the files route serves a recording from this machine, else from the disk; facts files and other names are not there", async () => {
  const disk = new FakeArchilDisk();
  disk.files.set(`${KEY}/c1.mp4`, Buffer.from("disk-c1"));
  disk.files.set(`${KEY}/c1.mp4.json`, Buffer.from("{\"v\":1}"));
  disk.files.set(`${KEY}/c2.mp4`, Buffer.from("disk-c2"));
  const onDisk = readOnlyWorkspace(archilWorkspace(disk, KEY));
  const folder = tempDir();
  mkdirSync(join(folder, "rec"));
  writeFileSync(join(folder, "rec", "c2.mp4"), "here-c2");
  writeFileSync(join(folder, "rec", "c3.mp4"), "here-c3");
  const both = recordingsOnBoth(await recordingsWorkspace(join(folder, "rec")), onDisk);
  assert.equal(Buffer.from(await both.read("c1.mp4")).toString(), "disk-c1");
  assert.equal(Buffer.from(await both.read("c2.mp4")).toString(), "here-c2", "this machine's over the disk's");
  assert.equal(Buffer.from(await both.read("c3.mp4", { offset: 5, length: 2 })).toString(), "c3");
  assert.deepEqual((await both.list("")).map((one) => one.name).sort(), ["c1.mp4", "c2.mp4", "c3.mp4"]);
  await assert.rejects(both.read("c1.mp4.json"), (error) => error.code === "NOT_FOUND");
  assert.equal(await both.stat("c1.mp4.json"), undefined);
  await assert.rejects(both.write("c4.mp4", "x"), (error) => error.code === "REFUSED", "read-only");
  const diskOnly = recordingsOnBoth(null, onDisk);
  assert.deepEqual((await diskOnly.list("")).map((one) => one.name).sort(), ["c1.mp4", "c2.mp4"]);
  assert.equal(recordingsOnBoth(null, null), null);
});

test("the run view's read of the disk: none for a run whose computer does not record, kept a while, and none when the disk fails", async () => {
  const disk = new FakeArchilDisk();
  disk.files.set(`${KEY}/c1.mp4`, Buffer.from("video"));
  disk.files.set(`${KEY}/c1.mp4.json`, Buffer.from(JSON.stringify({ v: 1, seconds: 4.5, created: 1, made: 2 })));
  const opened = [];
  const logged = [];
  let clock = 1_000_000;
  let fails = false;
  const open = async (runId) => {
    opened.push(runId);
    if (fails) throw new Error("Archil did not answer");
    return readOnlyWorkspace(archilWorkspace(disk, KEY));
  };
  const read = keptRecordingsReader(async (runId) => runId !== "run-quiet", open, (line) => void logged.push(line), () => clock);
  assert.deepEqual(await read("run-quiet"), []);
  assert.deepEqual(opened, [], "a run whose computer does not record never reaches its disk");
  assert.deepEqual(await read(RUN), [{ name: "c1.mp4", bytes: 5, seconds: 4.5, created: 1, made: 2 }]);
  await read(RUN);
  assert.deepEqual(opened, [RUN], "read again within the window: not listed again");
  clock += KEPT_READ_MS;
  fails = true;
  assert.deepEqual(await read(RUN), [], "a disk that fails is none: the view never fails for it");
  assert.match(logged.join("\n"), /run run-1's recordings on its disk could not be listed: Archil did not answer/);
  fails = false;
  assert.equal((await read(RUN)).length, 1, "a failed read is not kept");
});

test("the disk is asked for at the first call, never when the keep is made: a run's own process refuses to answer it", async () => {
  let asked = 0;
  const kept = diskRecordings(() => {
    asked += 1;
    throw new Error("a Mode 2 run's disk is its runner's, not its own process's");
  }, AGENT, RUN);
  assert.equal(asked, 0);
  await assert.rejects(kept.listed(), /its runner's/);
  assert.equal(asked, 1);
});

test("a file this machine's runner moves to the disk between the look and the read is read from the disk", async () => {
  const disk = new FakeArchilDisk();
  disk.files.set(`${KEY}/c1.mp4`, Buffer.from("disk-c1"));
  const moved = readOnlyWorkspace({
    stat: async () => ({ kind: "file", size: 7, mtimeMs: 0 }),
    list: async () => [{ name: "c1.mp4", kind: "file", size: 7, mtimeMs: 0 }],
    read: async (path) => { throw new WorkspaceError("NOT_FOUND", "not there", { path }); },
    grep: async () => ({ matches: [] }),
  });
  const both = recordingsOnBoth(moved, readOnlyWorkspace(archilWorkspace(disk, KEY)));
  assert.equal(Buffer.from(await both.read("c1.mp4")).toString(), "disk-c1");
});

test("What the server keeps for an agent lies in a folder of its own.", async () => {
  const disk = new FakeArchilDisk(), path = join(tempDir(), "c1.mp4");
  const kept = diskRecordings(() => disk, AGENT, RUN, undefined, true);
  writeFileSync(path, fmp4([[1000]]));
  await kept.keep("c1.mp4", path);
  assert.ok(disk.files.has("server/" + KEY + "/c1.mp4"));
  assert.ok(disk.files.has("server/" + KEY + "/c1.mp4.json"));
  assert.equal([...disk.files.keys()].some(key => key.startsWith(KEY)), false);
});
