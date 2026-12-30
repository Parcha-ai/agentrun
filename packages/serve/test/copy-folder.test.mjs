// A run's folder copied whole into another's (workspace/copy-folder.ts), over a fake of the disk's file API and over folders
// of this machine: every file by its bytes, links as the links they are, empty folders and modes; and what fails the copy.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { clearLocalCopy, copyFolder, FolderNotCopied, localFolderStore } from "../dist/workspace/copy-folder.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { scratch } from "./support.mjs";

const pauseMs = () => 0;
const FROM = "agents/a/runs/one/work";
const TO = "agents/a/runs/two/work";
/** What the folder holds: a file larger than one piece, empty files, an empty folder, an executable, names with spaces and
 *  dots, a link to a file, one to nothing, one that points outside. */
const FILES = { "a.txt": Buffer.from("one"), "deep/er/b b.bin": randomBytes(70_000), "big.bin": randomBytes(17 * 1024 * 1024 + 5), "empty": Buffer.alloc(0), ".git/HEAD": Buffer.from("ref"), "bin/run.sh": Buffer.from("#!/bin/sh\n") };
const LINKS = { "deep/link": "../a.txt", "nowhere": "gone/away", "outside": "../../../../../etc/passwd" };
const MODES = { "bin/run.sh": 0o755, "deep/er/b b.bin": 0o600 };

const FOLDERS = {
  disk: async () => {
    const disk = new FakeArchilDisk();
    disk.pageSize = 1000;
    const store = (key) => archilWorkspace(disk, key).syncStore();
    return { from: store(FROM), to: store(TO), disk };
  },
  "this machine": async (t) => {
    const dir = await scratch(t);
    const [one, two] = [join(dir, "one"), join(dir, "two")];
    await mkdir(one);
    await mkdir(two);
    return { from: localFolderStore(one), to: localFolderStore(two), one, two };
  },
};
async function* once(bytes) { if (bytes.length) yield bytes; }
async function fill(store, files = FILES) {
  for (const [path, bytes] of Object.entries(files)) assert.ok((await store.putStream(path, bytes.length, once(bytes))).ok, path);
  assert.ok((await store.mkdir("nothing/in it")).ok);
  assert.ok((await store.meta({ modes: MODES, links: LINKS })).ok);
}
async function read(store) {
  const meta = await store.readMeta();
  const files = {};
  const dirs = [];
  for await (const { path, type, size } of store.entries()) {
    if (type === "dir") dirs.push(path);
    else {
      const chunks = [];
      for await (const chunk of store.read(path, size)) chunks.push(chunk);
      files[path] = Buffer.concat(chunks).toString("base64");
    }
  }
  return { files, dirs: dirs.sort(), modes: meta?.modes ?? {}, links: meta?.links ?? {} };
}

for (const [where, make] of Object.entries(FOLDERS)) {
  test(`${where}: the copy holds every file by its bytes, its links as links, its empty folders and modes, and the folder it came from is as it was`, async (t) => {
    const { from, to } = await make(t);
    await fill(from);
    const before = await read(from);
    const copied = await copyFolder(from, to, { pauseMs });
    assert.deepEqual([copied.files, copied.links], [6, 3]);
    const after = await read(to);
    assert.deepEqual(after, before);
    assert.deepEqual(after.links, LINKS);
    assert.deepEqual(after.modes, MODES);
    assert.ok(after.dirs.includes("nothing/in it"));
    assert.equal(after.files["big.bin"], FILES["big.bin"].toString("base64"));
    assert.deepEqual(await read(from), before);
  });

  test(`${where}: what stays behind is not copied, and nothing the folder held before is written over`, async (t) => {
    const { from, to } = await make(t);
    await fill(from);
    await to.putStream("inputs/new.txt", 3, once(Buffer.from("new")));
    await from.putStream(".learning/note.md", 1, once(Buffer.from("n")));
    const leave = (path) => path === ".learning" || path.startsWith(".learning/");
    await copyFolder(from, to, { leave, own: new Set(["inputs/", "inputs/new.txt"]), pauseMs });
    const after = await read(to);
    assert.equal(Object.keys(after.files).some((path) => path.startsWith(".learning")), false);
    assert.equal(Buffer.from(after.files["inputs/new.txt"], "base64").toString(), "new");
    await from.putStream("inputs/new.txt", 3, once(Buffer.from("old")));
    await assert.rejects(copyFolder(from, to, { leave, own: new Set(["inputs/", "inputs/new.txt"]), pauseMs }), FolderNotCopied);
    assert.equal(Buffer.from((await read(to)).files["inputs/new.txt"], "base64").toString(), "new");
  });

  test(`${where}: a file that reads back with other bytes is put again, and one that never reads back right fails the copy`, async (t) => {
    const { from, to } = await make(t);
    await fill(from);
    let wrong = 1;
    const spoiled = { ...to, read: async function* (path, size, signal) {
      if (path !== "a.txt" || wrong-- <= 0) return yield* to.read(path, size, signal);
      yield Buffer.from("two");
    } };
    await copyFolder(from, spoiled, { pauseMs });
    assert.deepEqual((await read(to)).files, (await read(from)).files);
    wrong = Infinity;
    await assert.rejects(copyFolder(from, spoiled, { pauseMs }), /did not read back/);
  });

  test(`${where}: a folder that changes while it is copied fails the copy`, async (t) => {
    const { from, to } = await make(t);
    await fill(from);
    let lists = 0;
    const moving = { ...from, entries: async function* () {
      yield* from.entries();
      if (++lists === 2) yield { path: "late.txt", type: "file", size: 1 };
    } };
    await assert.rejects(copyFolder(moving, to, { pauseMs }), /changed while it was copied/);
  });
}

test("a signal that ends the claim ends the copy", async (t) => {
  const { from, to } = await FOLDERS.disk(t);
  await fill(from);
  await assert.rejects(copyFolder(from, to, { pauseMs, signal: AbortSignal.abort(new Error("let go")) }), /let go/);
});

test("this machine: a signal that ends at any moment of the copy ends it with its own reason, and nothing is thrown beside it", async (t) => {
  const { from, to } = await FOLDERS["this machine"](t);
  await fill(from, Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`f${n}`, Buffer.alloc(5000, n)])));
  const beside = [];
  const note = (error) => void beside.push(error.message);
  process.on("uncaughtException", note);
  t.after(() => process.off("uncaughtException", note));
  for (let reads = 1; reads <= 300; reads += 23) {
    const cut = new AbortController();
    let left = reads;
    // Ended right as a read begins, whichever side's it is.
    const cutting = (store) => ({ ...store, read: (path, size, signal) => (--left === 0 && cut.abort(new Error("let go")), store.read(path, size, signal)) });
    await assert.rejects(copyFolder(cutting(from), cutting(to), { pauseMs, signal: cut.signal }), /let go/);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(beside, []);
});

test("this machine: a link in the folder is never followed, and clearing a part copy removes links and leaves what the run was started with", async (t) => {
  const { from, to, one, two } = await FOLDERS["this machine"](t);
  const apart = join(dirname(one), "apart");
  await mkdir(apart);
  await writeFile(join(apart, "secret.txt"), "not the run's");
  await symlink(apart, join(one, "door"));
  await writeFile(join(one, "mine.txt"), "mine");
  await copyFolder(from, to, { pauseMs });
  assert.equal(await readlink(join(two, "door")), apart);
  assert.deepEqual((await readdir(two)).sort(), ["door", "mine.txt"]);

  await mkdir(join(two, "inputs"));
  await writeFile(join(two, "inputs/up.txt"), "up");
  await mkdir(join(two, "shut"));
  await writeFile(join(two, "shut/part"), "p");
  await chmod(join(two, "shut"), 0o500);
  await clearLocalCopy(two, new Set(["inputs/", "inputs/up.txt"]));
  assert.deepEqual(await readdir(two), ["inputs"]);
  assert.equal(await readFile(join(two, "inputs/up.txt"), "utf8"), "up");
  assert.equal(await readFile(join(apart, "secret.txt"), "utf8"), "not the run's");
  assert.ok((await lstat(join(one, "door"))).isSymbolicLink());
});
