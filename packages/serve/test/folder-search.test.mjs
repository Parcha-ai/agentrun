// A folder on a disk read back and searched for the values the runner's redactor holds (workspace/folder-search.ts): each
// file known by the SHA-256 of the bytes searched, one not known clean searched by the rule writes are
// checked by, and `through` false unless every listed file was read whole and checked. The values are fake canaries; the
// disk is the Archil fake; no network.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

const { heldRedactorOf } = await import("../dist/runner/redact.js");
const { searchFolder } = await import("../dist/workspace/folder-search.js");
const { heldCutTime, HELD_INLINE_BYTES } = await import("../dist/workspace/held-files.js");
const { APART_BYTES } = await import("../dist/workspace/checks-apart.js");
const { FakeArchilDisk, FakeDiskError } = await import("./fixtures/archil-fake.mjs");

const CANARY = "not-a-secret-canary-folder-search-1";
const ROOT = "agents/a/runs/r/work";
const redactor = () => heldRedactorOf([CANARY], []);
const sumOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keyOf = (name) => `${ROOT}/${name}`;
const namesOf = (entries) => entries.map(({ key }) => key.slice(ROOT.length + 1)).sort();
const whys = (got) => Object.fromEntries(got.unread.map(({ key, why }) => [key.slice(ROOT.length + 1), why]));

function diskOf(files) {
  const disk = new FakeArchilDisk();
  for (const [name, data] of Object.entries(files)) disk.files.set(keyOf(name), Buffer.from(data));
  return disk;
}
const search = (disk, more = {}) => searchFolder({ disk, prefix: ROOT, redact: redactor(), clean: new Set(), ...more });
/** `disk` with each file's stream made by `stream(key, chunks, range)`. */
const streaming = (disk, stream) => ({
  listPage: (prefix, options) => disk.listPage(prefix, options),
  getRangeStream: (key, range, signal) => stream(key, disk.getRangeStream(key, range), range, signal),
});
/** Bytes that are not text, `size` long, with `value` at `at` when given. */
function binary(size, value, at = 100) {
  const bytes = randomBytes(size);
  bytes[0] = 0;
  if (value !== undefined) Buffer.from(value).copy(bytes, at);
  return bytes;
}
const LARGE = APART_BYTES + 300_000;

test("every file is searched whatever its name or folder, and a path that holds a value is found", async () => {
  const names = [".env", ".git/objects/ab", "node_modules/p/index.js", "line\nbreak", "back\\slash", "né/文.bin"];
  const disk = diskOf({
    ...Object.fromEntries(names.map((name) => [name, `key=${CANARY} in ${name}`])),
    "empty": "",
    "clean.txt": "nothing to see",
    [`out/${CANARY}.txt`]: "a clean file at such a path",
  });
  disk.dirs.add(keyOf("nothing-in-it"));
  disk.dirs.add(keyOf(`dir-${CANARY}`));
  disk.files.set(`${ROOT}-beside/other`, Buffer.from(CANARY));
  const got = await search(disk);
  assert.equal(got.through, true);
  assert.deepEqual(got.unread, []);
  assert.deepEqual(namesOf(got.found), [...names, `out/${CANARY}.txt`, `dir-${CANARY}/`].sort());
  assert.deepEqual([...got.clean].sort(), [sumOf(""), sumOf("nothing to see")].sort());
  assert.equal(got.files, 9);
});

test("a value in UTF-16 or base64 in a file that is not text is found, whatever the file's length", async () => {
  const forms = { utf16le: Buffer.from(CANARY, "utf16le"), utf16be: Buffer.from(CANARY, "utf16le").swap16(), base64: Buffer.from(CANARY).toString("base64") };
  const files = {};
  for (const [form, value] of Object.entries(forms)) {
    for (const [length, size] of Object.entries({ short: 2_000, middle: HELD_INLINE_BYTES * 2, long: LARGE })) files[`${form}-${length}`] = binary(size, value, size - 500);
  }
  const got = await search(diskOf(files));
  assert.deepEqual(namesOf(got.found), Object.keys(files).sort());
  assert.equal(got.through, true);
  assert.equal(got.clean.size, 0);
});

test("a value split between two chunks or two searched pieces of a long file is found", async () => {
  const chunked = 64 * 1024 - 10;
  const got = await search(diskOf({ chunks: binary(LARGE, CANARY, chunked), pieces: binary(LARGE, CANARY, APART_BYTES - 10) }));
  assert.deepEqual(namesOf(got.found), ["chunks", "pieces"]);
});

test("a file's sum is of the bytes that were searched, whatever another read of it gives", async () => {
  // Each read of the file gives other bytes: a short file is read once, a long one summed first and then searched.
  for (const [size, wanted] of [[1_000, 1], [LARGE, 2]]) {
    for (const holds of [false, true]) {
      const reads = [];
      const got = await search(streaming(diskOf({ f: binary(size) }), async function* () {
        const sent = binary(size, holds && reads.length === wanted - 1 ? CANARY : undefined);
        reads.push(sent);
        yield sent;
      }));
      assert.equal(reads.length, wanted);
      const sum = sumOf(reads.at(-1));
      assert.deepEqual([[...got.clean], got.found], holds ? [[], [{ key: keyOf("f"), sum }]] : [[sum], []]);
      assert.deepEqual([got.bytes, got.searchedBytes], [size, size]);
    }
  }
});

test("a file whose sum is handed in clean is read once and not searched, and only the sums of files now there are handed back", async () => {
  for (const data of [binary(HELD_INLINE_BYTES * 2), binary(LARGE)]) {
    let reads = 0;
    const got = await search(streaming(diskOf({ f: data }), (key, chunks) => (reads++, chunks)), { clean: new Set([sumOf(data), sumOf("gone since")]) });
    assert.deepEqual([reads, got.through, got.searchedBytes, got.bytes], [1, true, 0, data.length]);
    assert.deepEqual([...got.clean], [sumOf(data)]);
    const { found, searchedBytes, clean } = await search(diskOf({ f: data }), { holds: new Set([sumOf(data)]) });
    assert.deepEqual([found.length, searchedBytes, clean.size], [1, 0, 0]);
  }
});

test("equal files are searched once and all get the answer", async () => {
  for (const size of [HELD_INLINE_BYTES * 2, LARGE]) {
    const [found, passed] = [binary(size, CANARY), binary(size)];
    const got = await search(diskOf({ a: found, b: found, c: passed, d: passed }));
    assert.equal(got.searchedBytes, found.length + passed.length);
    assert.deepEqual(got.found, ["a", "b"].map((name) => ({ key: keyOf(name), sum: sumOf(found) })));
    assert.deepEqual([...got.clean], [sumOf(passed)]);
  }
});

test("a file not read whole at its listed length is unread and the search is not through", async () => {
  const disk = diskOf({ broken: "0123456789", gone: "0123456789", longer: "0123456789", shorter: "0123456789", "long-longer": binary(LARGE), ok: "fine", grew: "0123456789", shrank: "0123456789" });
  disk.files.set(keyOf("link"), Buffer.from("x"));
  disk.links.set(keyOf("link"), "elsewhere");
  const list = disk.listPage.bind(disk);
  // Changed on the disk itself once it was listed.
  disk.listPage = async (...a) => {
    const page = await list(...a);
    if (page.next === undefined) {
      disk.files.set(keyOf("grew"), Buffer.from("0123456789+"));
      disk.files.set(keyOf("shrank"), Buffer.from("012345678"));
    }
    return page;
  };
  const got = await search(streaming(disk, async function* (key, chunks) {
    const name = key.slice(ROOT.length + 1);
    if (name === "gone") throw new FakeDiskError(404, "NoSuchKey", key);
    for await (const chunk of chunks) {
      if (name === "shorter") yield chunk.subarray(1);
      else yield chunk;
      if (name === "broken") throw new Error(`the connection broke while ${key} was read`);
      if (name.endsWith("longer")) yield Buffer.from("+");
    }
  }));
  assert.equal(got.through, false);
  assert.deepEqual(whys(got), { broken: "read", gone: "gone", link: "link", longer: "changed", shorter: "changed", "long-longer": "changed", grew: "changed", shrank: "changed" });
  assert.deepEqual([...got.clean], [sumOf("fine")]);
});

test("a check not made in time leaves its file unread", { timeout: 60_000 }, async (t) => {
  const { ms } = heldCutTime;
  t.after(() => void (heldCutTime.ms = ms));
  heldCutTime.ms = () => 0;
  const got = await search(diskOf({ middle: binary(APART_BYTES), long: binary(LARGE) }));
  assert.equal(got.through, false);
  assert.deepEqual(Object.keys(whys(got)).sort(), ["long", "middle"]);
  for (const why of Object.values(whys(got))) assert.match(why, /^(late|unserved)$/);
  assert.equal(got.clean.size, 0);
});

test("a listing that fails or repeats a page throws, in words with no path", async () => {
  const listings = [
    async (prefix) => { throw new Error(`403 listing ${prefix}${CANARY}`); },
    async () => ({ objects: [], commonPrefixes: [], next: "again" }),
  ];
  for (const listPage of listings) {
    await assert.rejects(search({ listPage }), (error) => /folder to search/.test(error.message) && !error.message.includes(ROOT) && error.cause === undefined);
  }
});

test("an abort while files are read leaves them unread, and one while listing throws", async () => {
  for (const size of [10, LARGE]) {
    const disk = diskOf({ a: binary(size), b: binary(size) });
    const stop = new AbortController();
    const got = await search(streaming(disk, async function* (key, chunks) {
      for await (const chunk of chunks) {
        stop.abort();
        yield chunk;
      }
    }), { signal: stop.signal });
    assert.equal(got.through, false);
    assert.deepEqual(whys(got), { a: "aborted", b: "aborted" });
  }
  await assert.rejects(search(diskOf({ a: "a" }), { signal: AbortSignal.abort() }), /aborted/);
});

test("reads are limited, and long files are read one at a time", async () => {
  const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`s${i}`, `file ${i}`]));
  for (let i = 0; i < 3; i++) files[`l${i}`] = binary(LARGE);
  let open = 0;
  let longOpen = 0;
  const seen = { open: 0, long: 0 };
  const got = await search(streaming(diskOf(files), async function* (key, chunks) {
    const long = key.includes("/l");
    seen.open = Math.max(seen.open, ++open);
    if (long) seen.long = Math.max(seen.long, ++longOpen);
    await new Promise((resolve) => setImmediate(resolve));
    yield* chunks;
    open--;
    if (long) longOpen--;
  }));
  assert.equal(got.through, true);
  assert.deepEqual(seen, { open: 32, long: 1 });
});
