// Files of a run whose folder was mounted, as they are read (run-file-checked.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { censusDigest, censusOf, fileMac, pathMac } from "../dist/run-census.js";
import { searchHeld } from "../dist/run-file-checked.js";
import { readRunFile } from "../dist/run-reads-over-store.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { readOnlyWorkspace } from "../dist/workspace/server-run-workspace.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const ROOT = "agents/a/runs/r/work";
const HELD = "held-value-0123456789abcdef";
const MIB = 1024 * 1024;
const PIECE = 4 * MIB;
const sealKey = Buffer.alloc(32, 7);
/** Bytes that are no text (a NUL first), with no held value. */
const binary = (size) => Buffer.concat([Buffer.from([0]), randomBytes(size - 1)]);

function setup(files, { mounted = true, census, values = [HELD], ...rest } = {}) {
  const disk = new FakeArchilDisk();
  for (const dir of ["agents", "agents/a", "agents/a/runs", "agents/a/runs/r", ROOT]) disk.dirs.add(dir);
  const put = (path, bytes) => disk.files.set(`${ROOT}/${path}`, Buffer.from(bytes));
  for (const [path, bytes] of Object.entries(files)) put(path, bytes);
  const workspace = readOnlyWorkspace(archilWorkspace(disk, ROOT));
  const store = { runs: { launchWithCensus: async () => ({ census: census ?? null }), get: async () => ({ state: "ended" }) } };
  const deps = {
    sealKey, withheld: async () => false, runWorkspace: async () => workspace, mounted: async () => mounted,
    cutValues: async () => ({ values, ...(census === undefined ? {} : { censusDigest: censusDigest(census) }) }), ...rest,
  };
  const read = async (path, { method = "GET", range, query = "" } = {}) => {
    const chunks = [];
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
      end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
      destroy() { this.destroyed = true; },
    };
    await readRunFile(store, "r", path, { method, headers: range ? { range } : {} }, res, new URL(`http://x/${query}`), deps);
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks), destroyed: res.destroyed === true };
  };
  return { disk, put, read, workspace, reads: () => disk.calls.filter((call) => call.op === "getRange").length };
}

test("files checked as read, 1", async () => {
  const { read } = setup({ "a.txt": `before ${HELD} after\n` });
  const want = "before [redacted] after\n";
  const whole = await read("a.txt");
  assert.deepEqual([whole.status, whole.body.toString(), whole.headers["content-length"]], [200, want, want.length]);
  const part = await read("a.txt", { range: "bytes=7-16" });
  assert.deepEqual([part.status, part.body.toString(), part.headers["content-range"]], [206, "[redacted]", `bytes 7-16/${want.length}`]);
  const head = await read("a.txt", { method: "HEAD" });
  assert.deepEqual([head.status, head.body.length, head.headers["content-length"]], [200, 0, want.length]);
});

test("files checked as read, 2", async () => {
  const { put, read } = setup({ "a.txt": HELD.slice(0, 10) });
  put("a.txt", HELD.slice(0, 10) + HELD.slice(10));
  assert.equal((await read("a.txt")).body.toString(), "[redacted]");
});

test("files checked as read, 3", async () => {
  for (const bytes of [Buffer.concat([binary(400), Buffer.from(HELD), binary(400)]), Buffer.concat([binary(400), Buffer.from(HELD, "utf16le")])]) {
    const { read } = setup({ "a.png": bytes });
    await assert.rejects(read("a.png"), (error) => error.code === "forbidden" && !error.message.includes(HELD) && error.message.length > 20);
    await assert.rejects(read("a.png", { range: "bytes=0-9" }), { code: "forbidden" });
    await assert.rejects(read("a.png", { method: "HEAD" }), { code: "forbidden" });
  }
});

test("files checked as read, 4", { timeout: 60_000 }, async () => {
  const across = binary(PIECE + MIB);
  across.write(HELD, PIECE - 11, "latin1");
  await assert.rejects(setup({ "a.bin": across }).read("a.bin"), { code: "forbidden" });
  const long = Buffer.from("an ordinary line\n".repeat(30_000) + HELD);
  await assert.rejects(setup({ "a.log": long }).read("a.log"), { code: "forbidden" });
});

test("files checked as read, 5", { timeout: 60_000 }, async () => {
  const bytes = binary(2 * PIECE + 100);
  let searched = 0;
  const { read, disk } = setup({ "a.mp4": bytes }, { search: async () => (searched++, false) });
  const whole = await read("a.mp4");
  assert.equal(whole.status, 200);
  assert.ok(whole.body.equals(bytes));
  assert.ok(disk.calls.filter((call) => call.op === "getRange").every((call) => (([from, to]) => to - from < PIECE)(call.range.slice("bytes=".length).split("-").map(Number))));
  const first = searched;
  assert.equal(first, 3);
  const part = await read("a.mp4", { range: `bytes=${PIECE - 5}-${PIECE + 4}` });
  assert.equal(part.status, 206);
  assert.ok(part.body.equals(bytes.subarray(PIECE - 5, PIECE + 5)));
  assert.equal(searched, first);
});

test("files checked as read, 6", { timeout: 60_000 }, async () => {
  const bytes = binary(PIECE + 100);
  const { read, put } = setup({ "a.mp4": bytes });
  assert.equal((await read("a.mp4")).status, 200);
  const changed = Buffer.from(bytes);
  changed.write(HELD, 50, "latin1");
  put("a.mp4", changed);
  await assert.rejects(read("a.mp4", { range: "bytes=40-90" }), (error) => ["unavailable", "forbidden"].includes(error.code));
  await assert.rejects(read("a.mp4", { range: "bytes=40-90" }), { code: "forbidden" });
});

test("files checked as read, 7", async () => {
  const bytes = binary(300);
  let fail = true;
  const { read } = setup({ "a.png": bytes, "a.txt": "words" }, { search: async () => { if (fail) throw new Error("gone"); return false; }, cutHeld: async (text) => { if (fail) throw new Error("gone"); return text; } });
  for (const path of ["a.png", "a.txt"]) await assert.rejects(read(path), (error) => error.code === "unavailable" && error.status === 503 && /read it again/.test(error.message) && Number(error.headers["retry-after"]) > 0);
  fail = false;
  assert.ok((await read("a.png")).body.equals(bytes));
  assert.equal((await read("a.txt")).body.toString(), "words");

  let done;
  const slow = setup({ "a.png": bytes }, { checkMs: 30, search: () => new Promise((resolve) => (done = () => resolve(false))) });
  await assert.rejects(slow.read("a.png"), { code: "unavailable" });
  done();
  await new Promise((resolve) => setTimeout(resolve, 20));
  setTimeout(() => done(), 5);
  assert.ok((await slow.read("a.png")).body.equals(bytes));
});

test("files checked as read, 8", async () => {
  const text = `x ${HELD} y`;
  const png = binary(500);
  const counted = (path, bytes, cut) => [pathMac(sealKey, path), { mac: fileMac(sealKey, Buffer.from(bytes)), cut }];
  const census = JSON.stringify({ v: 1, files: Object.fromEntries([counted("a.txt", text, [[2, 2 + HELD.length]]), counted("a.png", png, []), counted("b.png", png, "whole"), counted("d.png", "other", [])]) });
  const { read } = setup({ "a.txt": text, "a.png": png, "b.png": png, "c.png": png, "c.txt": "words", "d.png": png }, { census, values: [] });
  assert.equal((await read("a.txt")).body.toString(), "x [redacted] y");
  assert.ok((await read("a.png")).body.equals(png));
  for (const path of ["b.png", "c.png", "c.txt", "d.png"]) await assert.rejects(read(path), (error) => error.code === "forbidden" && !/raw/i.test(error.message), path);
});

test("files checked as read, 9", async () => {
  const { read } = setup({ "a.png": binary(50), "a.txt": "words" }, { cutValues: async () => "unreadable" });
  for (const path of ["a.png", "a.txt"]) await assert.rejects(read(path), { code: "forbidden" });
});

test("files checked as read, 10", async () => {
  let values = [];
  const { read } = setup({ "a.png": Buffer.concat([binary(50), Buffer.from(HELD)]) }, { cutValues: async () => { const now = values; values = [HELD]; return { values: now }; } });
  await assert.rejects(read("a.png"), { code: "forbidden" });
});

test("files checked as read, 11", async () => {
  const text = `before ${HELD} after\n`;
  const png = Buffer.concat([binary(100), Buffer.from(HELD)]);
  const never = async () => assert.fail("searched");
  const { read, reads } = setup({ "a.txt": text, "a.png": png }, { mounted: false, search: never, cutHeld: never, cutValues: never });
  assert.equal((await read("a.txt")).body.toString(), text);
  assert.ok((await read("a.png")).body.equals(png));
  const part = await read("a.png", { range: "bytes=1-3" });
  assert.deepEqual([part.status, part.headers["content-range"], part.headers["content-type"]], [206, `bytes 1-3/${png.length}`, "image/png"]);
  const before = reads();
  assert.equal((await read("a.png", { method: "HEAD" })).headers["content-length"], png.length);
  assert.equal(reads(), before);
});

test("files checked as read, 12", async () => {
  const files = { "a.html": "<p>words</p>", "a.txt": "words", "a.png": binary(700), "empty.txt": "", "data.zip": binary(90) };
  const [checked, plain] = [setup(files), setup(files, { mounted: false })];
  for (const path of Object.keys(files)) {
    for (const ask of [{}, { method: "HEAD" }, { query: "?download=1" }, ...(files[path].length ? [{ range: "bytes=1-3" }, { range: "bytes=-2" }] : [])]) {
      assert.deepEqual(await checked.read(path, ask), await plain.read(path, ask), `${path} ${JSON.stringify(ask)}`);
    }
  }
  for (const one of [checked, plain]) {
    await assert.rejects(one.read("none.txt"), { code: "not_found" });
    await assert.rejects(one.read("a.txt", { range: "bytes=99-" }), { code: "range_not_satisfiable" });
  }
});

test("files checked as read, 13", { timeout: 60_000 }, async () => {
  const [png, bad, long] = [binary(500), Buffer.concat([binary(500), Buffer.from(HELD)]), Buffer.from("an ordinary line\n".repeat(30_000))];
  const files = { "a.txt": `x ${HELD}`, "a.png": png, "bad.png": bad, "a.log": long };
  const { workspace } = setup(files);
  const plain = await censusOf(workspace, [HELD], sealKey);
  assert.deepEqual(Object.keys(plain.files), [pathMac(sealKey, "a.txt")]);
  const census = JSON.stringify(await censusOf(workspace, [HELD], sealKey, undefined, { others: searchHeld }));
  assert.ok(!census.includes(HELD));
  const { read, put } = setup(files, { census, values: [] });
  assert.equal((await read("a.txt")).body.toString(), "x [redacted]");
  assert.ok((await read("a.png")).body.equals(png));
  assert.ok((await read("a.log")).body.equals(long));
  await assert.rejects(read("bad.png"), { code: "forbidden" });
  put("a.png", binary(500));
  await assert.rejects(read("a.png"), { code: "forbidden" });
});

test("files checked as read, 14", { timeout: 60_000 }, async () => {
  const { workspace } = setup({ "a.txt": "words", "a.png": binary(500), "b.png": binary(600) });
  const text = [pathMac(sealKey, "a.txt")];
  const failed = await censusOf(workspace, [HELD], sealKey, undefined, { others: async () => { throw new Error("gone"); } });
  assert.deepEqual([Object.keys(failed.files), failed.partial], [text, true]);
  const late = await censusOf(workspace, [HELD], sealKey, undefined, { others: () => new Promise(() => {}), othersMs: 40 });
  assert.deepEqual([Object.keys(late.files), late.partial], [text, true]);
});

test("files checked as read, 15", { timeout: 60_000 }, async () => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`${at}.png`, binary(300 + at)]));
  let now = 0;
  let most = 0;
  const { read } = setup(files, { search: async () => { most = Math.max(most, ++now); await new Promise((resolve) => setTimeout(resolve, 5)); now--; return false; } });
  const sent = await Promise.all(Object.keys(files).map((path) => read(path)));
  assert.ok(sent.every(({ status, body }, at) => status === 200 && body.equals(files[`${at}.png`])));
  assert.ok(most <= 4);

  const open = [];
  const stuck = setup(files, { checkMs: 40, search: () => new Promise((resolve) => open.push(() => resolve(false))) });
  const ended = await Promise.allSettled(Object.keys(files).map((path) => stuck.read(path)));
  assert.ok(ended.every(({ reason }) => reason?.code === "unavailable" && Number(reason.headers["retry-after"]) > 0));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(open.length, 4);
  for (const done of open) done();
});

test("files checked as read, 16", async () => {
  const text = `x ${HELD} y`;
  const png = binary(500);
  const census = JSON.stringify({ v: 1, files: { [pathMac(sealKey, "a.txt")]: { mac: fileMac(sealKey, Buffer.from(text)), cut: [[0, 1]] }, [pathMac(sealKey, "w.txt")]: { mac: fileMac(sealKey, Buffer.from("w")), cut: "whole" } } });
  const files = { "a.txt": text, "w.txt": "w", "b.txt": text, "c.png": png, "d.png": Buffer.concat([png, Buffer.from(HELD)]), "e.txt": "words" };
  for (const count of [census, "unscanned"]) {
    const { read } = setup(files, { census: count, mounted: "before" });
    assert.equal((await read("b.txt")).body.toString(), "x [redacted] y");
    assert.equal((await read("e.txt")).body.toString(), "words");
    assert.ok((await read("c.png")).body.equals(png));
    await assert.rejects(read("d.png"), { code: "forbidden" });
    assert.equal((await read("a.txt")).body.toString(), count === census ? "[redacted] [redacted] y" : "x [redacted] y");
    assert.equal((await read("w.txt")).body.toString(), count === census ? "[redacted]" : "w");
  }
  await assert.rejects(setup(files, { mounted: "before", census, cutValues: async () => "unreadable" }).read("e.txt"), { code: "forbidden" });
});
