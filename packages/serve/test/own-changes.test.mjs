// What a copied computer that comes back brings in, drops and keeps twice (workspace/own-changes.ts), by three listings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fail, ok } from "@parcha/agentrun-computer";
import { backOf, besideName, nothingHad, ownChangesStore } from "../dist/workspace/own-changes.js";

const file = (mtimeMs, size = 1) => ({ type: "file", size, mtimeMs, mode: 0o644 });
const dir = { type: "dir", size: 0, mtimeMs: 1, mode: 0o755 };
const on = (version, type = "file") => ({ type, version });
const map = (entries) => new Map(Object.entries(entries));
const known = map({
  d: { here: dir, disk: on("", "dir") },
  "d/same": { here: file(1), disk: on("a") },
  "d/mine": { here: file(1), disk: on("a") },
  "d/theirs": { here: file(1), disk: on("a") },
  "d/both": { here: file(1), disk: on("a") },
});

test("an entry others changed comes in, one the run changed stays its own, and one that both changed stands twice", () => {
  const here = map({ d: { ...dir, mtimeMs: 9 }, "d/same": file(1), "d/mine": file(2), "d/theirs": file(1), "d/both": file(2), "d/new-here": file(3), "d/twice": file(3) });
  const disk = map({ d: on("", "dir"), "d/same": on("a"), "d/mine": on("a"), "d/theirs": on("b"), "d/both": on("b"), "d/new-there": on("c"), "d/twice": on("c") });
  assert.deepEqual(backOf(known, here, disk), { bring: ["d/new-there", "d/theirs"], drop: [], both: ["d/both", "d/twice"] });
});

test("what others deleted goes, unless the run changed it; what the run deleted comes back only where others changed it", () => {
  const here = map({ d: dir, "d/same": file(1), "d/mine": file(2) });
  const disk = map({ d: on("", "dir"), "d/both": on("b"), "d/theirs": on("a") });
  assert.deepEqual(backOf(known, here, disk), { bring: ["d/both"], drop: ["d/same"], both: [] });
});

test("a folder others deleted goes with what was in it, and stays where the run put a file into it", () => {
  const here = map({ d: dir, "d/same": file(1), "d/mine": file(1), "d/theirs": file(1), "d/both": file(1) });
  assert.deepEqual(backOf(known, here, map({})).drop, ["d/both", "d/mine", "d/same", "d/theirs", "d"]);
  assert.equal(backOf(known, map({ ...Object.fromEntries(here), "d/new": file(5) }), map({})).drop.includes("d"), false);
});

test("with nothing known, nothing is dropped, and an entry on both sides stands twice", () => {
  assert.deepEqual(backOf(map({}), map({ a: file(1), b: file(1) }), map({ b: on("x"), c: on("y") })), { bring: ["c"], drop: [], both: ["b"] });
});

test("the run's version gets a free name beside the other, its ending kept", () => {
  assert.equal(besideName("d/plan.md", () => false), "d/plan (this run's).md");
  assert.equal(besideName("d/plan.md", (path) => path === "d/plan (this run's).md"), "d/plan (this run's 2).md");
});

/** A disk in memory that others write to as well. */
function disk(files, meta = { modes: {}, links: {} }) {
  const at = new Map(Object.entries(files).map(([path, body]) => [path, Buffer.from(body)]));
  const one = { at, meta };
  one.store = {
    async *entries() { for (const [path, body] of at) yield { path, type: "file", size: body.length }; },
    async *read(path, size) { if (!at.has(path)) throw new Error("gone"); yield at.get(path).subarray(0, size); },
    readMeta: async () => structuredClone(one.meta),
    put: async (path, body) => (at.set(path, Buffer.from(body)), ok(undefined)),
    mkdir: async () => ok(undefined),
    remove: async (path) => (at.delete(path), ok(undefined)),
    meta: async (next) => ((one.meta = structuredClone(next)), one.beside?.(), ok(undefined)),
  };
  one.own = (had) => ownChangesStore(one.store, had, {
    look: async (path) => (at.has(path) ? { size: at.get(path).length, mark: one.markOf?.(path) } : undefined),
    create: async (path, body) => !at.has(path) && (at.set(path, Buffer.from(body)), true),
    empty: async (path) => ![...at.keys()].some((key) => key.startsWith(`${path}/`)),
    isGone: (error) => error.message === "gone",
  });
  one.bytes = () => Object.fromEntries([...at].map(([path, body]) => [path, body.toString()]));
  return one;
}
const readAll = async (store, path) => { for await (const _ of store.read(path, 100)); };

test("a file is deleted only while the disk has the bytes the run knew, one rewritten in place at the same size included", async () => {
  const on = disk({ mine: "one", theirs: "one", grown: "one", put: "old" });
  const own = on.own(nothingHad());
  for (const path of ["mine", "theirs", "grown", "put"]) await readAll(own, path);
  await own.put("put", Buffer.from("new"));
  on.at.set("theirs", Buffer.from("two"));
  on.at.set("grown", Buffer.from("one more"));
  for (const path of ["mine", "theirs", "grown", "put", "never-known"]) assert.equal((await own.remove(path, "file")).ok, true, path);
  assert.deepEqual(on.bytes(), { theirs: "two", grown: "one more" });
});

test("a folder that holds another's file stays", async () => {
  const removed = [];
  const on = disk({ "full/theirs": "x" });
  on.store.remove = async (path) => (removed.push(path), ok(undefined));
  const own = on.own(nothingHad());
  await own.remove("full", "dir");
  await own.remove("empty", "dir");
  assert.deepEqual(removed, ["empty"]);
});

test("a disk that can't be read deletes nothing, and the delete is made again at the next save", async () => {
  const on = disk({ mine: "one" });
  const own = on.own(nothingHad());
  await readAll(own, "mine");
  const { read } = on.store;
  on.store.read = async function* () { throw new Error("no answer"); };
  assert.equal((await own.remove("mine", "file")).ok, false);
  assert.deepEqual(on.bytes(), { mine: "one" });
  on.store.read = read;
  assert.equal((await own.remove("mine", "file")).ok, true);
  assert.deepEqual(on.bytes(), {});
});

test("of the modes and links only the run's own changes are written, and once more where a write beside them took them out", async () => {
  const on = disk({}, { modes: { "run.sh": 0o755, theirs: 0o700 }, links: { old: "a" } });
  const had = nothingHad();
  had.meta = { modes: { "run.sh": 0o755 }, links: { old: "a" } };
  const own = on.own(had);
  on.beside = () => { on.beside = undefined; on.meta = { modes: { theirs: 0o700 }, links: { old: "a", other: "b" } }; };
  assert.equal((await own.meta({ modes: {}, links: { mine: "c" } })).ok, true);
  assert.deepEqual(on.meta, { modes: { theirs: 0o700 }, links: { mine: "c", other: "b" } });
});

test("a save over another run's version keeps that one beside it, a new file of the same name too, and the same bytes once", async () => {
  const on = disk({ "d/both.md": "one", same: "one", gone: "one" });
  const own = on.own(nothingHad());
  for (const path of ["d/both.md", "same", "gone"]) await readAll(own, path);
  on.at.set("d/both.md", Buffer.from("two"));
  on.at.set("same", Buffer.from("mine"));
  on.at.delete("gone");
  on.at.set("new", Buffer.from("theirs"));
  on.at.set("new-alike", Buffer.from("mine"));
  for (const path of ["d/both.md", "same", "gone", "new", "new-alike", "alone"]) assert.equal((await own.put(path, Buffer.from("mine"))).ok, true, path);
  const beside = { "d/both (another run's).md": "two", "new (another run's)": "theirs" };
  assert.deepEqual(on.bytes(), { "d/both.md": "mine", same: "mine", gone: "mine", new: "mine", "new-alike": "mine", alone: "mine", ...beside });
  for (let n = 0; n < 10; n++) assert.equal((await own.put("new", Buffer.from(`mine ${n}`))).ok, true);
  assert.deepEqual(on.bytes(), { "d/both.md": "mine", same: "mine", gone: "mine", new: "mine 9", "new-alike": "mine", alone: "mine", ...beside });
  on.at.set("new", Buffer.from("theirs again"));
  await own.put("new", Buffer.from("mine"));
  assert.equal(on.at.get("new (another run's 2)").toString(), "theirs again");
});

test("a small file rewritten in place, its size and the listing's word for it as they were, stands beside the one the run saves", async () => {
  const on = disk({ a: "one" });
  on.markOf = () => "as it was";
  const had = nothingHad();
  const own = on.own(had);
  await readAll(own, "a");
  had.files.set("a", { ...had.files.get("a"), mark: "as it was" });
  on.at.set("a", Buffer.from("two"));
  assert.equal((await own.put("a", Buffer.from("mine"))).ok, true);
  assert.deepEqual(on.bytes(), { a: "mine", "a (another run's)": "two" });
});

test("where the other version can't be kept, nothing is saved over it", async () => {
  const on = disk({ a: "one" });
  const own = on.own(nothingHad());
  await readAll(own, "a");
  on.at.set("a", Buffer.from("two"));
  const { put } = on.store;
  on.store.put = async (path, body) => (path === "a" ? put(path, body) : fail("limit", "full"));
  assert.equal((await own.put("a", Buffer.from("mine"))).error.code, "limit");
  assert.deepEqual(on.bytes(), { a: "two" });
});

test("where the run's own is not saved after the other was kept, the next save keeps no second copy", async () => {
  const on = disk({ a: "one" });
  const own = on.own(nothingHad());
  await readAll(own, "a");
  on.at.set("a", Buffer.from("two"));
  const { put } = on.store;
  on.store.put = async (path, body) => (path === "a" ? fail("refused", "not now") : put(path, body));
  assert.equal((await own.put("a", Buffer.from("mine"))).ok, false);
  on.store.put = put;
  assert.equal((await own.put("a", Buffer.from("mine"))).ok, true);
  assert.deepEqual(on.bytes(), { a: "mine", "a (another run's)": "two" });
});

test("a large file's own later saves read nothing of it, and one another run changed is kept beside it, as one file where both are alike", async () => {
  const on = disk({});
  const big = (fill) => Buffer.alloc(300 * 1024, fill);
  let time = 0;
  const times = new Map();
  const { set } = on.at;
  on.at.set = (path, body) => (times.set(path, ++time), set.call(on.at, path, body));
  on.markOf = (path) => `m${times.get(path)}`;
  on.store.putStream = async (path, _size, chunks) => {
    const parts = [];
    for await (const chunk of chunks) parts.push(chunk);
    on.at.set(path, Buffer.concat(parts));
    return ok(undefined);
  };
  const reads = [];
  const { read } = on.store;
  on.store.read = (path, size) => (reads.push(path), read(path, size));
  const own = on.own(nothingHad());
  const save = async (fill) => assert.equal((await own.putStream("big", 300 * 1024, (async function* () { yield big(fill); })())).ok, true);
  for (const fill of ["a", "b", "c"]) await save(fill);
  assert.deepEqual([reads, [...on.at.keys()]], [[], ["big"]]);
  on.at.set("big", big("x"));
  await save("d");
  on.at.set("big", big("e"));
  await save("e");
  assert.deepEqual([...on.at].map(([path, body]) => [path, body.toString("utf8", 0, 1)]), [["big", "e"], ["big (another run's)", "x"]]);
});
