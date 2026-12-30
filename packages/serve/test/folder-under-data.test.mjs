// A run's folder on the server's own disk is reached from the data folder name by name, no link followed: by the claim, the
// reads, the copy a run starts with and the delete (workspace/local.ts `under`, copy-folder.ts); and the recordings an
// earlier version kept beside it are taken to a place of their own (recordings-moved.ts).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { clearLocalCopy, localFolderStore } from "../dist/workspace/copy-folder.js";
import { localWorkspace, removeFolderHeld } from "../dist/workspace/index.js";
import { agentFolder, recordingsFolder, runFolder } from "../dist/workspace/paths.js";
import { moveRecordings } from "../dist/workspace/recordings-moved.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { serve } from "./support.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A data folder with run r1's folder in it, and a folder of somebody else's. */
function here() {
  const top = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-under-")));
  dirs.push(top);
  const data = join(top, "data");
  const folder = runFolder(data, "helper", "r1");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "mine.txt"), "mine");
  const other = join(top, "other");
  mkdirSync(join(other, "work"), { recursive: true });
  writeFileSync(join(other, "theirs.txt"), "theirs");
  writeFileSync(join(other, "work", "theirs.txt"), "theirs");
  return { data, folder, other };
}
const untouched = (other) => {
  assert.deepEqual(readdirSync(other).sort(), ["theirs.txt", "work"]);
  assert.deepEqual(readdirSync(join(other, "work")), ["theirs.txt"]);
  assert.equal(readFileSync(join(other, "work", "theirs.txt"), "utf8"), "theirs");
};
/** `at` moved aside and a link to `to` put in its place. */
const swap = (at, to) => {
  renameSync(at, `${at}.aside`);
  symlinkSync(to, at);
};

/** What each road does with the run's folder, the store aside. */
const ROADS = {
  "a list": ({ data, folder }) => localWorkspace(folder, { under: data }).list(""),
  "a read": ({ data, folder }) => localWorkspace(folder, { under: data }).read("theirs.txt"),
  "a write": ({ data, folder }) => localWorkspace(folder, { under: data }).write("new.txt", "x"),
  "a mount": ({ data, folder }) => localWorkspace(folder, { under: data }).mountSpec(),
  "a claim": ({ data }) => openRunWorkspace({ mode: 1, agentId: "helper", runId: "r1", data, log: () => {} }),
  "a copy from it": async ({ data, folder }) => { for await (const entry of localFolderStore(folder, data).entries()) assert.fail(`listed ${entry.path}`); },
  "a copy's clearing": ({ data, folder }) => clearLocalCopy(folder, new Set(), data),
};

for (const [what, place, to] of [["the run's folder", (folder) => folder, "work"], ["the folder above it", dirname, ""], ["the folder of the agent's runs", (folder) => dirname(dirname(folder)), ""]]) {
  for (const [road, go] of Object.entries(ROADS)) {
    test(`${road} follows no link in place of ${what}`, async () => {
      const one = here();
      swap(place(one.folder), join(one.other, to));
      await assert.rejects(async () => go(one), (error) => error.code === "ESCAPE" || error.name === "LinkedFolder" || /symbolic link/.test(error.message));
      untouched(one.other);
    });
  }
  test(`a delete follows no link in place of ${what}`, async () => {
    const one = here();
    swap(place(one.folder), join(one.other, to));
    await removeFolderHeld(dirname(one.folder), one.data).catch(() => {});
    untouched(one.other);
  });
}

test("the folders on the way need only be ones this user may enter, not list", { skip: process.getuid?.() === 0 || process.platform !== "linux" }, async () => {
  const one = here();
  const way = [one.data, join(one.data, "disk"), join(one.data, "disk", "agents"), dirname(dirname(dirname(one.folder))), dirname(dirname(one.folder))];
  for (const at of way) chmodSync(at, 0o311);
  try {
    const { workspace } = await openRunWorkspace({ mode: 1, agentId: "helper", runId: "r1", data: one.data, log: () => {} });
    await workspace.write("new.txt", "x");
    assert.deepEqual((await workspace.list("")).map(({ name }) => name).sort(), ["mine.txt", "new.txt"]);
  } finally {
    for (const at of way) chmodSync(at, 0o700);
  }
});

for (const procFd of [undefined, false]) {
  test(`a search reads the run's own files, never those of the folder above${procFd === false ? ", as off Linux too" : ""}`, async () => {
    const one = here();
    mkdirSync(join(one.folder, "sub"));
    writeFileSync(join(one.folder, "sub", "mine.txt"), "mine");
    for (const above of [one.data, join(one.data, "sub")]) {
      mkdirSync(above, { recursive: true });
      writeFileSync(join(above, "mine.txt"), "mine, says the folder above");
    }
    const work = localWorkspace(one.folder, { under: one.data, ...(procFd === undefined ? {} : { procFd }) });
    const found = async (path) => (await work.grep("mine", path === undefined ? {} : { path })).matches.map(({ path, text }) => [path, text]);
    assert.deepEqual(await found(), [["mine.txt", "mine"], ["sub/mine.txt", "mine"]]);
    assert.deepEqual(await found("sub"), [["sub/mine.txt", "mine"]]);
    assert.deepEqual(await found("sub/mine.txt"), [["sub/mine.txt", "mine"]]);
  });
}

test("a workspace open while a link takes the place of its folder reads and writes nothing through it", async () => {
  const one = here();
  const work = localWorkspace(one.folder, { under: one.data });
  assert.equal(Buffer.from(await work.read("mine.txt")).toString(), "mine");
  swap(dirname(one.folder), one.other);
  await assert.rejects(work.read("theirs.txt"), { code: "ESCAPE" });
  await assert.rejects(work.write("new.txt", "x"), { code: "ESCAPE" });
  untouched(one.other);
});

test("a copy into a run's folder writes through no link that takes the place of a folder in it", async () => {
  const one = here();
  const to = localFolderStore(one.folder, one.data);
  assert.equal((await to.putStream("docs/a.txt", 1, [Buffer.from("a")])).ok, true);
  assert.equal(readFileSync(join(one.folder, "docs", "a.txt"), "utf8"), "a");
  swap(join(one.folder, "docs"), one.other);
  assert.equal((await to.putStream("docs/b.txt", 1, [Buffer.from("b")])).ok, false);
  assert.equal((await to.mkdir("docs/sub")).ok, false);
  untouched(one.other);
});

test("recordings an earlier version kept beside a run's folder are moved once; a link is left, and a folder of that name made later is the agent's", async () => {
  const one = here();
  const beside = (run) => join(dirname(runFolder(one.data, "helper", run)), "recordings");
  mkdirSync(beside("r1"), { recursive: true });
  writeFileSync(join(beside("r1"), "c1.mp4"), "video");
  mkdirSync(dirname(beside("r2")), { recursive: true });
  symlinkSync(one.other, beside("r2"));
  const lines = [];
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.deepEqual(lines, []);
  assert.equal(readFileSync(join(recordingsFolder(one.data, "helper", "r1"), "c1.mp4"), "utf8"), "video");
  assert.equal(existsSync(beside("r1")), false);
  assert.equal(statSync(join(one.data, "recordings")).mode & 0o077, 0, "the server's user alone enters them");
  assert.equal(existsSync(recordingsFolder(one.data, "helper", "r2")), false);
  untouched(one.other);
  assert.ok(!recordingsFolder(one.data, "helper", "r1").startsWith(agentFolder(one.data, "helper")));
  mkdirSync(beside("r3"), { recursive: true });
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.equal(existsSync(beside("r3")), true, "moved once, at the first start");
});

test("a move of the recordings that could not end goes on at the next start", async () => {
  const one = here();
  const beside = join(dirname(one.folder), "recordings");
  mkdirSync(beside);
  writeFileSync(join(beside, "c1.mp4"), "video");
  // Something stands in the way: the place it goes to is a file.
  const place = recordingsFolder(one.data, "helper", "r1");
  mkdirSync(dirname(place), { recursive: true });
  writeFileSync(place, "other");
  const lines = [];
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.equal(existsSync(join(beside, "c1.mp4")), true);
  rmSync(place);
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.equal(readFileSync(join(place, "c1.mp4"), "utf8"), "video");
  assert.equal(lines.length, 1);
});

test("recordings on another file system are copied whole, then removed where they were; a copy cut short starts again", async () => {
  const one = here();
  const beside = join(dirname(one.folder), "recordings");
  mkdirSync(beside);
  writeFileSync(join(beside, "c1.mp4"), "video");
  writeFileSync(join(beside, "c1-2.mp4"), "more");
  const place = recordingsFolder(one.data, "helper", "r1");
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, ".part"), "vi");
  const lines = [];
  await moveRecordings(one.data, (line) => lines.push(line), async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); });
  assert.deepEqual(lines, []);
  assert.deepEqual(readdirSync(place).sort(), ["c1-2.mp4", "c1.mp4"]);
  assert.deepEqual(["c1.mp4", "c1-2.mp4"].map((name) => readFileSync(join(place, name), "utf8")), ["video", "more"]);
  assert.equal(existsSync(beside), false);
});

test("a run that has recordings in both places keeps them all: none is written over, and one that was moved already is there once", async () => {
  const one = here();
  const beside = join(dirname(one.folder), "recordings");
  const place = recordingsFolder(one.data, "helper", "r1");
  mkdirSync(beside);
  mkdirSync(place, { recursive: true });
  for (const [name, words] of [["c1.mp4", "first"], ["c1-2.mp4", "second"], ["c2.mp4", "same"], ["c3.mp4", "alone"]]) writeFileSync(join(beside, name), words);
  for (const [name, words] of [["c1.mp4", "newer"], ["c2.mp4", "same"]]) writeFileSync(join(place, name), words);
  const lines = [];
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.deepEqual(lines, []);
  assert.deepEqual(Object.fromEntries(readdirSync(place).sort().map((name) => [name, readFileSync(join(place, name), "utf8")])), { "c1-2.mp4": "first", "c1-3.mp4": "second", "c1.mp4": "newer", "c2.mp4": "same", "c3.mp4": "alone" });
  assert.equal(existsSync(beside), false);
  // It came to its end: the next start doesn't look again.
  mkdirSync(beside);
  await moveRecordings(one.data, (line) => lines.push(line));
  assert.equal(existsSync(beside), true);
});

test("a start that fails on the recordings' place holds nothing: the next one, in the same process, serves", async (t) => {
  const { data } = here();
  writeFileSync(join(data, "recordings"), "no folder");
  await assert.rejects(serve(t, { data }), { code: "EEXIST" });
  rmSync(join(data, "recordings"));
  const { api } = await serve(t, { data });
  assert.equal((await api("GET", "/agents")).status, 200);
});
