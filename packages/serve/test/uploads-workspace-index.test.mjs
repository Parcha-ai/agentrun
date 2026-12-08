// Mode 2 keeps every workspace's uploads on one disk per server, so a scoped GET /v2/files that read every file's record
// to find its own made one remote read per file of every workspace: seconds for a server with a few thousand files. Each
// file a scoped request makes is named in its workspace's index, so a scoped list reads its own records alone; files
// made before the index are named by its first pass (index), and until that pass ends a list reads every record as
// before (idsIn answers undefined).
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceUploads } from "../dist/uploads-archil.js";
import { archilWorkspace } from "../dist/workspace/index.js";
import { inWorkspace } from "../dist/workspace-scope.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const DAY = 24 * 60 * 60_000;

function uploadsOn() {
  const disk = new FakeArchilDisk();
  const uploads = new WorkspaceUploads(archilWorkspace(disk, "files"));
  /** A file sent in one call by a request in `workspace` (unscoped when undefined). */
  const send = (workspace, path) => inWorkspace(workspace, async () => (await (await uploads.take(new URLSearchParams({ path }), "text/plain", [Buffer.from(path)])).commit()).file);
  /** How many file records the disk was asked for so far. */
  const recordReads = () => disk.calls.filter((call) => call.op === "getRange" && call.key.endsWith("/file.json")).length;
  /** The disk as a server before the index kept it: every index entry and the whole mark gone. */
  const unindexed = () => {
    for (const key of [...disk.files.keys()]) if (key.startsWith("files/workspaces/")) disk.files.delete(key);
  };
  return { disk, uploads, send, recordReads, unindexed };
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

test("until the index's first pass ends, a list reads every record; the pass names every older scoped file", async () => {
  const { uploads, send, unindexed } = uploadsOn();
  const a = await send("ws-a", "a.txt");
  const b = await send("ws-b", "b.txt");
  await send(undefined, "unscoped.txt");
  unindexed();

  assert.equal(await uploads.idsIn("ws-a"), undefined, "no whole index yet");
  await uploads.index();
  assert.deepEqual(await uploads.idsIn("ws-a"), [a.file_id]);
  assert.deepEqual(await uploads.idsIn("ws-b"), [b.file_id]);
  await uploads.index();
  assert.deepEqual(await uploads.idsIn("ws-a"), [a.file_id], "a second pass changes nothing");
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
