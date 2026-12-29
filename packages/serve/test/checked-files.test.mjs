// A mounted run folder's files as the server hands them on (workspace/checked-files.ts): only the bytes of a copy judged
// clean for the values held now, a part and a HEAD included. The values are fake canaries; the folder is in memory.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";

const { fileChecks } = await import("../dist/workspace/checked-files.js");
const { nameSum } = await import("../dist/workspace/folder-values.js");
const { listFiles, sendFile } = await import("../dist/run-files.js");
const { ApiError } = await import("../dist/errors.js");

const KEY = "not-a-secret-canary-checked-files-1";
const LATER = "not-a-secret-canary-checked-files-2";
const MiB = 1024 * 1024;
const sumOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
const empty = () => ({ sums: new Set(), found: new Set(), names: new Set() });
const binary = (size, value, at = 100) => {
  const bytes = randomBytes(size);
  bytes[0] = 0;
  if (value) Buffer.from(value).copy(bytes, at);
  return bytes;
};
const reason = (want) => (error) => {
  assert.ok(error instanceof ApiError, String(error));
  assert.equal((error.extra ?? error.options ?? error).details?.reason, want);
  assert.ok(!error.message.includes(KEY));
  return true;
};

function folderOf(files) {
  const folder = { files: new Map(), reads: [], onRead: undefined, time: 1 };
  folder.put = (name, data) => folder.files.set(name, { data: Buffer.from(data), mtimeMs: folder.time++ });
  for (const [name, data] of Object.entries(files)) folder.put(name, data);
  folder.workspace = {
    read: async (path, { offset = 0, length } = {}) => {
      folder.reads.push(path);
      await folder.onRead?.(path, offset);
      const { data } = folder.files.get(path);
      return data.subarray(offset, length === undefined ? undefined : offset + length);
    },
    list: async (dir) => [...folder.files].filter(([name]) => !name.includes("/") && dir === "").map(([name, { data, mtimeMs }]) => ({ name, kind: "file", size: data.length, mtimeMs })),
    stat: async (path) => folder.files.has(path) ? { kind: "file", size: folder.files.get(path).data.length, mtimeMs: 1 } : undefined,
    grep: async () => ({ matches: [{ path: "a", line: 1, text: KEY }], truncated: false }),
  };
  return folder;
}
function checked(files, options = {}) {
  const folder = folderOf(files);
  const by = { mac: "m1", values: [KEY] };
  const state = { by, list: empty() };
  const checks = fileChecks(options);
  const open = () => checks(folder.workspace, "dsk/run", async () => state.by, async () => state.list);
  return { folder, state, open, ws: open() };
}
async function sent(ws, path, { method = "GET", headers = {} } = {}) {
  const server = createServer((req, res) => sendFile(req, res, new URL(req.url, "http://x"), ws, path, "a test").catch((error) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(error.status ?? 500).end(error.message);
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { method, headers });
    return { status: res.status, length: res.headers.get("content-length"), body: Buffer.from(await res.arrayBuffer()) };
  } finally {
    server.close();
  }
}

test("a clean file is answered whole and in part, and one with a value in no way", async () => {
  const film = binary(3 * MiB);
  const { open, folder } = checked({ "ok.txt": "all is well", "bad.txt": `x ${KEY} y`, film, "bad.bin": binary(3 * MiB, KEY, 2 * MiB) });
  assert.equal((await sent(open(), "ok.txt")).body.toString(), "all is well");
  assert.ok((await sent(open(), "film")).body.equals(film));
  const reads = folder.reads.length;
  const part = await sent(open(), "film", { headers: { range: "bytes=1000-1999" } });
  assert.equal(part.status, 206);
  assert.ok(part.body.equals(film.subarray(1000, 2000)));
  assert.equal(folder.reads.length, reads, "the next part comes from the copy kept");
  for (const name of ["bad.txt", "bad.bin"]) {
    for (const how of [{}, { method: "HEAD" }, { headers: { range: "bytes=0-9" } }]) {
      const got = await sent(open(), name, how);
      assert.equal(got.status, 403);
      assert.ok(how.method === "HEAD" || got.body.toString() === "This file holds a key, so it isn't shown.");
    }
    await assert.rejects(open().read(name, { offset: 0, length: 1 }), reason("holds_key"));
    await assert.rejects(open().fileEntry(name), reason("holds_key"));
  }
  await assert.rejects(open().grep("canary"), /not searched/);
});

test("the bytes sent are the bytes searched, though the file changes under the answer", async () => {
  const clean = binary(6 * MiB);
  const { open, folder } = checked({ f: clean });
  const ws = open();
  await ws.fileEntry("f");
  folder.put("f", binary(6 * MiB, KEY, 5 * MiB));
  await assert.rejects(open().fileEntry("f"), reason("holds_key"));
  const got = Buffer.concat([await ws.read("f", { offset: 0, length: 4 * MiB }), await ws.read("f", { offset: 4 * MiB, length: 2 * MiB })]);
  assert.ok(got.equals(clean));
  const same = checked({ g: "a".repeat(40) }, { keptMs: 1 });
  await same.open().read("g");
  same.folder.files.get("g").data = Buffer.from(KEY.padEnd(40));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(same.open().read("g"), reason("holds_key"));
});

test("a value added since is searched for again, a copy judged before included", async () => {
  const { open, state } = checked({ f: `see ${LATER}` });
  const ws = open();
  await ws.fileEntry("f");
  state.by = { mac: "m2", values: [KEY, LATER] };
  await assert.rejects(ws.read("f", { offset: 0, length: 3 }), reason("holds_key"));
  await assert.rejects(open().fileEntry("f"), reason("holds_key"));
  const during = checked({ f: `see ${LATER}` });
  during.folder.onRead = () => (during.state.by = { mac: "m2", values: [KEY, LATER] });
  await assert.rejects(during.open().read("f"), reason("being_checked"));
});

test("a file over the bound waits for the end's list, unread, and is answered by it", async () => {
  const [big, bad, other] = [binary(2 * MiB), binary(2 * MiB, KEY), binary(2 * MiB)];
  const { open, state, folder } = checked({ big, bad, other }, { spotMax: MiB });
  await assert.rejects(open().fileEntry("big"), reason("being_checked"));
  assert.equal(folder.reads.length, 0);
  state.list = { ...empty(), sums: new Set([sumOf(other)]) };
  assert.equal((await open().fileEntry("other")).size, other.length);
  await assert.rejects(open().fileEntry("big"), reason("being_checked"));
  state.by = { mac: "m1" };
  state.list = { sums: new Set([sumOf(big)]), found: new Set([sumOf(bad)]), names: new Set(["big", "bad", "other"].map(nameSum)) };
  assert.ok((await sent(open(), "big")).body.equals(big));
  await assert.rejects(open().fileEntry("bad"), reason("holds_key"));
  await assert.rejects(open().fileEntry("other"), reason("unchecked"));
});

test("no value, no list, no answer", async () => {
  const { open, state } = checked({ f: "text" });
  state.by = "shut";
  for (const call of [(ws) => ws.read("f"), (ws) => ws.fileEntry("f"), (ws) => ws.list(""), (ws) => ws.stat("f")]) await assert.rejects(call(open()), reason("unchecked"));
  state.by = { mac: "m1" };
  assert.deepEqual(await open().list(""), []);
  await assert.rejects(open().read("f"), /no such file/);
});

test("a name that holds a value is nowhere", async () => {
  const { open, state } = checked({ [`${KEY}.txt`]: "fine", "ok.txt": "fine" });
  const names = async () => (await listFiles(open(), 100)).files.map(({ path }) => path);
  assert.deepEqual(await names(), ["ok.txt"]);
  assert.equal(await open().fileEntry(`${KEY}.txt`), undefined);
  assert.equal(await open().stat(`${KEY}.txt`), undefined);
  await assert.rejects(open().read(`${KEY}.txt`), /no such file/);
  state.by = { mac: "m1" };
  state.list.names.add(nameSum("ok.txt"));
  assert.deepEqual(await names(), ["ok.txt"]);
});

test("copies are bounded in number and in bytes, and let go", async () => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}`, `file ${i}`]));
  const { open } = checked(files, { copiesMax: 2, keptMs: 60 });
  for (const name of Object.keys(files)) assert.equal(Buffer.from(await open().read(name)).toString(), files[name]);
  const [one, two] = [open(), open()];
  await one.fileEntry("f0");
  await two.fileEntry("f1");
  await assert.rejects(open().fileEntry("f2"), reason("busy"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  await open().fileEntry("f2");
  await assert.rejects(one.read("f0", { offset: 0, length: 1 }), /let go/);
  const bytes = checked({ a: "x".repeat(60), b: "y".repeat(60) }, { bytesMax: 100 });
  await bytes.open().fileEntry("a");
  await assert.rejects(bytes.open().fileEntry("b"), reason("busy"));
});

test("an ask waits a while, and the check goes on without it", async () => {
  const { open, folder } = checked({ f: "slow" }, { waitMs: 30 });
  let go;
  folder.onRead = () => new Promise((resolve) => (go = resolve));
  await assert.rejects(open().read("f"), reason("being_checked"));
  go();
  folder.onRead = undefined;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(Buffer.from(await open().read("f")).toString(), "slow");
  assert.equal(folder.reads.length, 1);
});
