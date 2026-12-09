// Mode 2 keeps every workspace's uploads on one disk per server, so a scoped GET /v2/files that read every file's record
// to find its own made one remote read per file of every workspace: seconds for a server with a few thousand files. Each
// file is named in the workspaces' index, so a scoped list reads its own records alone. A process trusts the index only
// once it made it whole (index): every file with no name (made before the index, or by an older server that keeps none,
// as after a rollback) is named then, its record alone read; until that ends a list reads every record as before
// (idsIn answers undefined).
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceUploads } from "../dist/uploads-archil.js";
import { archilWorkspace } from "../dist/workspace/index.js";
import { inWorkspace } from "../dist/workspace-scope.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const DAY = 24 * 60 * 60_000;

/** A server process's store of `disk`'s uploads: its own turns, as a process has them (archilUploads turnsOf). */
const processOn = (disk) => new WorkspaceUploads(archilWorkspace(disk, "files"), new Map());

function uploadsOn() {
  const disk = new FakeArchilDisk();
  const uploads = processOn(disk);
  /** A file sent in one call by a request in `workspace` (unscoped when undefined), through `store`. */
  const send = (workspace, path, store = uploads) => inWorkspace(workspace, async () => (await (await store.take(new URLSearchParams({ path }), "text/plain", [Buffer.from(path)])).commit()).file);
  /** How many file records the disk was asked for so far. */
  const recordReads = () => disk.calls.filter((call) => call.op === "getRange" && call.key.endsWith("/file.json")).length;
  /** File `id`'s names in the index gone, as a server that keeps no index leaves its files. */
  const unnamed = (id) => {
    for (const key of [...disk.files.keys()]) if (key.startsWith("files/workspaces/") && key.endsWith(`/${id}`)) disk.files.delete(key);
  };
  return { disk, uploads, send, recordReads, unnamed };
}

const newestFirst = (files) => files.map((file) => file.file_id).sort().reverse();

test("a workspace's files are listed from its index, reading no other workspace's record", async () => {
  const { uploads, send, recordReads } = uploadsOn();
  const mine = [];
  for (let n = 0; n < 3; n++) mine.push(await send("ws-a", `a/${n}.txt`));
  for (let n = 0; n < 40; n++) await send("ws-b", `b/${n}.txt`);
  await send(undefined, "unscoped.txt");
  await uploads.index();

  const before = recordReads();
  assert.deepEqual(await uploads.idsIn("ws-a"), newestFirst(mine));
  assert.equal(recordReads() - before, 0, "the ids come from the index alone");
  assert.equal((await uploads.idsIn("ws-b")).length, 40);
  assert.deepEqual(await uploads.idsIn("ws-none"), []);
});

test("a process trusts the index only once it made it whole, reading the records of unnamed files alone", async () => {
  const { disk, uploads, send, recordReads, unnamed } = uploadsOn();
  for (let n = 0; n < 20; n++) await send("ws-b", `b/${n}.txt`);
  const old = await send("ws-a", "made-before-the-index.txt");
  const plain = await send(undefined, "unscoped-before-the-index.txt");
  unnamed(old.file_id);
  unnamed(plain.file_id);

  const next = processOn(disk);
  assert.equal(await next.idsIn("ws-a"), undefined, "a new process lists by every record until its pass ends");
  const before = recordReads();
  await next.index();
  assert.equal(recordReads() - before, 2, "only the two unnamed files' records are read");
  assert.deepEqual(await next.idsIn("ws-a"), [old.file_id]);
  assert.equal((await next.idsIn("ws-b")).length, 20);

  const again = recordReads();
  await next.index();
  assert.equal(recordReads(), again, "a second pass in the same process reads nothing");
  assert.equal(await uploads.idsIn("ws-a"), undefined, "a process that made no pass of its own still lists by every record");
});

test("a file an older server made after a rollback is listed once the upgraded server's pass ends", async () => {
  const { disk, uploads, send, unnamed } = uploadsOn();
  const a = await send("ws-a", "a.txt");
  await uploads.index();
  // A rollback: an older server, which keeps no index, takes an upload in ws-a.
  const during = await send("ws-a", "during-rollback.txt");
  unnamed(during.file_id);

  const upgraded = processOn(disk);
  assert.equal(await upgraded.idsIn("ws-a"), undefined);
  await upgraded.index();
  assert.deepEqual(await upgraded.idsIn("ws-a"), newestFirst([a, during]));
});

test("a file made, reserved, deleted or swept keeps its workspace's index in step", async () => {
  const { uploads, send } = uploadsOn();
  await uploads.index();
  const a = await send("ws-a", "a.txt");
  const reserved = await inWorkspace("ws-a", () => uploads.reserve({ path: "later.bin", size_bytes: 4, content_type: "application/octet-stream" }));
  assert.deepEqual(await uploads.idsIn("ws-a"), newestFirst([a, reserved.file]));

  await inWorkspace("ws-a", () => uploads.remove(a.file_id));
  assert.deepEqual(await uploads.idsIn("ws-a"), [reserved.file.file_id], "a deleted file leaves the index");

  const swept = await uploads.sweep(DAY, async () => false, Date.now() + 2 * DAY);
  assert.deepEqual(swept, [reserved.file.file_id]);
  assert.deepEqual(await uploads.idsIn("ws-a"), [], "a swept file leaves the index");
});

test("a name left in the index for a file that is gone reads as no file", async () => {
  const { disk, uploads, send } = uploadsOn();
  await uploads.index();
  const a = await send("ws-a", "a.txt");
  disk.files.delete(`files/${a.file_id}/file.json`);
  assert.deepEqual(await uploads.idsIn("ws-a"), [a.file_id], "the name is still there");
  assert.equal(await inWorkspace("ws-a", () => uploads.get(a.file_id)), null, "and its record reads as none");
});

test("the index's folder is never listed as a file, so an unscoped page is never short", async () => {
  const { uploads, send } = uploadsOn();
  const a = await send("ws-a", "a.txt");
  const b = await send(undefined, "b.txt");
  await uploads.index();
  assert.deepEqual(await uploads.ids(), newestFirst([a, b]));
});

test("while a new process's pass runs, a scoped list reads its own names and the files the pass found unnamed alone", async () => {
  const { disk, uploads, send, recordReads, unnamed } = uploadsOn();
  const mine = await send("ws-a", "a.txt");
  for (let n = 0; n < 30; n++) await send("ws-b", `b/${n}.txt`);
  await uploads.index();
  // A rollback: an older server takes one upload in ws-a and one in ws-b, naming neither.
  const during = await send("ws-a", "during-rollback.txt");
  const other = await send("ws-b", "other-during-rollback.txt");
  unnamed(during.file_id);
  unnamed(other.file_id);

  const next = processOn(disk);
  let release;
  disk.hold = new Promise((resolve) => (release = resolve));
  const pass = next.index();
  try {
    const before = recordReads();
    // The pass names the unnamed files; their names wait on the disk, so it has not ended.
    assert.deepEqual(await next.idsIn("ws-a"), newestFirst([mine, during, other]), "its own names and the unnamed files'");
    assert.equal(recordReads(), before + 2, "the unnamed files' records alone, read by the pass, not 33");
  } finally {
    disk.hold = undefined;
    release();
  }
  await pass;
  assert.deepEqual(await next.idsIn("ws-a"), newestFirst([mine, during]));
});

test("a restarted process whose index has no unnamed file trusts it once its folders are listed, reading no record", async () => {
  const { disk, uploads, send, recordReads } = uploadsOn();
  const mine = await send("ws-a", "a.txt");
  for (let n = 0; n < 30; n++) await send(`ws-${n}`, `b/${n}.txt`);
  await uploads.index();

  const next = processOn(disk);
  const before = recordReads();
  const pass = next.index();
  assert.deepEqual(await next.idsIn("ws-a"), [mine.file_id], "a list waits on the folders' listing, not on every record");
  await pass;
  assert.equal(recordReads(), before, "neither the pass nor the list read a record");
});

test("a pass whose listing fails leaves lists reading every record, and the next pass is tried again", async () => {
  const { disk, uploads, send } = uploadsOn();
  await send("ws-a", "a.txt");
  await uploads.index();

  const next = processOn(disk);
  disk.listPage = async () => { throw new Error("list failed"); };
  await assert.rejects(next.index());
  delete disk.listPage;
  assert.equal(await next.idsIn("ws-a"), undefined, "a failed pass is never trusted");
  await next.index();
  assert.equal((await next.idsIn("ws-a")).length, 1);
});
