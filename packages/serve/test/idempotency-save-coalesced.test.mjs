// The kept answers' file (.idempotency.json) is written whole. Keyed requests that arrive while one write runs share the
// one write queued behind it, so N requests at once cost two writes, not N. On Postgres the store holds every answer and
// the file is kept only for a rollback, so a request's answer does not wait for the file at all.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { createIdempotency } from "../dist/idempotency.js";
import { scratch } from "./support.mjs";

const N = 8;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const request = (key) => ({ headers: { "idempotency-key": key } });
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** A map that already holds `size` answers, as a busy server's does. */
const busyMap = (size) => new Map(Array.from({ length: size }, (_, n) => [`/files\nold-${n}`, {
  fingerprint: sha256(`old-${n}`), at: Date.now(), answer: { status: 201, body: { id: `file_${n}`, name: `old-${n}.pdf`, size: 1024 }, headers: {} },
}]));

/** Each write of `keptFile`'s staging file, counted, and held until `release()`. */
function holdWrites(t, keptFile) {
  const writeFile = fs.writeFile;
  let open;
  const held = new Promise((resolve) => (open = resolve));
  const writes = [];
  t.mock.method(fs, "writeFile", async (path, ...rest) => {
    if (path !== `${keptFile}.partial`) return writeFile(path, ...rest);
    writes.push(JSON.parse(rest[0]).entries.length);
    await held;
    return writeFile(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { writes, release: () => open() };
}

const deps = (idempotency, keptFile, replays) => ({
  idempotency, keptFile, fingerprintOf: sha256, settings: undefined,
  beforeKeep: () => undefined, keyAtWorkAt: () => undefined, linkOrigin: () => "", runOfOrigin: async () => undefined, readRun: async () => undefined,
  ...(replays ? { replays } : {}),
});

const upload = (n) => async () => ({ status: 201, body: { id: `file_new_${n}`, name: `new-${n}.pdf` } });

test("keyed requests that arrive while the kept answers' file is being written share one write, not one write each", async (t) => {
  const keptFile = join(await scratch(t), ".idempotency.json");
  const idempotency = busyMap(2_000);
  const { writes, release } = holdWrites(t, keptFile);
  const keys = createIdempotency(deps(idempotency, keptFile));
  const answers = Array.from({ length: N }, (_, n) => keys.idempotent(request(`new-${n}`), "/files", { name: `new-${n}.pdf` }, upload(n)));
  // Every request has done its work and asked for a save while the first write is still held.
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(writes.length, 1, "one write runs; the rest wait");
  release();
  const done = await Promise.all(answers);
  assert.deepEqual(done.map((one) => one.status), Array(N).fill(201));
  await keys.keepSettled();
  assert.ok(writes.length <= 2, `${N} requests at once wrote the file ${writes.length} times`);
  // The last write holds every answer: the old ones and each new one.
  assert.equal(writes.at(-1), 2_000 + N);
  const file = JSON.parse(await fs.readFile(keptFile, "utf8"));
  assert.equal(file.entries.length, 2_000 + N);
  for (let n = 0; n < N; n++) assert.ok(file.entries.some(([slot]) => slot === `/files\nnew-${n}`), `new-${n} is in the file`);
  // A retry replays from the map, with no work and no new write.
  const writesBefore = writes.length;
  const again = await keys.idempotent(request("new-3"), "/files", { name: "new-3.pdf" }, () => assert.fail("a replay does no work"));
  assert.equal(again.headers["idempotent-replayed"], "true");
  assert.equal(writes.length, writesBefore);
});

test("on Postgres a keyed request answers without waiting for the kept answers' file, and the file still gets every answer", async (t) => {
  const keptFile = join(await scratch(t), ".idempotency.json");
  const idempotency = busyMap(2_000);
  const { writes, release } = holdWrites(t, keptFile);
  const stored = new Map();
  const records = {
    take: async (row) => ({ taken: true, owner: `owner-${row}` }),
    answer: async (row, _owner, { answer }) => (stored.set(row, answer), "kept"),
    renew: async () => true, release: async () => undefined, sweep: async () => 0,
  };
  const keys = createIdempotency(deps(idempotency, keptFile, { records, leaseMs: 30_000 }));
  const answers = Promise.all(Array.from({ length: N }, (_, n) => keys.idempotent(request(`new-${n}`), "/files", { name: `new-${n}.pdf` }, upload(n))));
  // The file's write is held for the whole of this wait: every request must answer anyway.
  const outcome = await Promise.race([answers, new Promise((resolve) => setTimeout(() => resolve("waiting on the file"), 2_000))]);
  assert.notEqual(outcome, "waiting on the file", "the requests waited on the file's write");
  assert.deepEqual(outcome.map((one) => one.status), Array(N).fill(201));
  assert.equal(stored.size, N, "the store kept every answer");
  assert.equal(writes.length, 1, "one write runs; the rest wait behind it");
  release();
  await keys.keepSettled();
  assert.ok(writes.length <= 2, `${N} requests wrote the file ${writes.length} times`);
  const file = JSON.parse(await fs.readFile(keptFile, "utf8"));
  assert.equal(file.entries.length, 2_000 + N, "the file a rollback reads holds every answer");
});

test("on Postgres an answer the store refused to keep waits for the file, its only record past a crash", async (t) => {
  const keptFile = join(await scratch(t), ".idempotency.json");
  const { writes, release } = holdWrites(t, keptFile);
  const records = {
    take: async (row) => ({ taken: true, owner: `owner-${row}` }),
    answer: async () => { throw new Error("store unavailable"); },
    renew: async () => true, release: async () => undefined, sweep: async () => 0,
  };
  const keys = createIdempotency(deps(busyMap(10), keptFile, { records, leaseMs: 30_000 }));
  const stderr = t.mock.method(process.stderr, "write", () => true);
  let answered = false;
  const answer = keys.idempotent(request("refused"), "/files", { name: "refused.pdf" }, upload(0)).then((one) => ((answered = true), one));
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(writes.length, 1, "the file's write started");
  assert.equal(answered, false, "the request waits for the file while the store holds no answer");
  release();
  assert.equal((await answer).status, 201);
  stderr.mock.restore();
  const file = JSON.parse(await fs.readFile(keptFile, "utf8"));
  assert.ok(file.entries.some(([slot]) => slot === "/files\nrefused"), "the file holds the answer");
});

test("a failed write rejects the callers that shared it, and the next write starts clean and holds every answer", async (t) => {
  const keptFile = join(await scratch(t), ".idempotency.json");
  const idempotency = busyMap(3);
  const keys = createIdempotency(deps(idempotency, keptFile));
  const writeFile = fs.writeFile;
  let fail = true;
  t.mock.method(fs, "writeFile", async (path, ...rest) => {
    if (path === `${keptFile}.partial` && fail) throw new Error("disk full");
    return writeFile(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const shared = [keys.keep(), keys.keep()];
  for (const one of shared) await assert.rejects(one, /disk full/);
  fail = false;
  idempotency.set("/files\nlater", { fingerprint: "f", at: Date.now(), answer: { status: 201, body: {}, headers: {} } });
  await keys.keep();
  assert.equal(JSON.parse(await fs.readFile(keptFile, "utf8")).entries.length, 4);
});
