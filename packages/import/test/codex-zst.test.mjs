// Codex compresses its older rollouts to rollout-*.jsonl.zst (Codex 0.172's rollout compression). A compressed rollout is
// the same session as the plain one: read the same on every path (this thread, the read pool's workers, readSession),
// counted once when both files are there for one thread (while Codex compresses it), and a parent found compressed. One
// that does not decompress (cut short, junk after its frame, not zstd at all) is a file that could not be read, never an
// empty session. Synthetic fixtures only.
import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { readSession } from "../dist/index.js";
import { codex } from "../dist/readers/codex.js";
import { openSession } from "../dist/session-file.js";
import { at, codexAnswer, codexContext, codexFile, codexMeta, codexTokens, codexUser, openaiUsage, parseHome, tempHome, wrappedHome, writeJsonl } from "./fixtures.mjs";

// UUIDv7 thread ids dated 2026-01-01, as Codex names its rollouts.
const THREAD = "019b76da-a800-7000-8000-0000000000d1";
const OTHER = "019b76da-a800-7000-8000-0000000000d2";
const CHILD = "019b76da-a800-7000-8000-0000000000d3";
const FORK = "019b76da-a800-7000-8000-0000000000d4";
const name = (id, t = "00-00-00") => `rollout-2026-01-01T${t}-${id}.jsonl`;
const lines = (id, n = 2, parent) => [
  codexMeta(id, parent), codexContext(1),
  ...Array.from({ length: n }, (_, k) => [codexUser(`Question ${k}.`, 2 + k * 3), codexAnswer(`Answer ${k}.`, 3 + k * 3), codexTokens(openaiUsage(100 * (k + 1), 40, 10), openaiUsage(100 * (k + 1), 40, 10), 4 + k * 3)]).flat(),
];
/** Writes `id`'s rollout plain, then (compressed) replaces it with its .jsonl.zst, Codex's way: the plain file goes. */
async function rollout(home, id, { compressed = false, n, parent, t, day } = {}) {
  const file = day ? join(home, ".codex", "sessions", ...day.split("/"), name(id, t)) : codexFile(home, name(id, t));
  await writeJsonl(file, lines(id, n, parent));
  if (!compressed) return file;
  await writeFile(`${file}.zst`, zstdCompressSync(await readFile(file)));
  await rm(file);
  return `${file}.zst`;
}
const plainOf = ({ key: _key, file: _file, ...session }) => session;
const year = ({ sessions, turns, requests, tokens, days, activeMs }) => ({ sessions, turns, requests, tokens, days, activeMs });

test("a rollout Codex compressed reads as the same session as its plain rollout, on this thread and on the read pool's workers", async (t) => {
  const plain = await tempHome(t);
  const packed = await tempHome(t);
  await rollout(plain, THREAD, { n: 3 });
  await rollout(packed, THREAD, { n: 3, compressed: true });
  const want = await parseHome(plain, { sources: ["codex"], catalog: false });
  assert.equal(want.length, 1);
  assert.deepEqual([want[0].turns, want[0].calls, want[0].tokens.input], [3, 3, 480], "the fixture's own numbers (uncached input)");
  for (const threads of [1, 2]) {
    const failures = [];
    const got = await parseHome(packed, { sources: ["codex"], catalog: false, threads, failures });
    assert.deepEqual(failures, [], `threads ${threads}: read, not failed`);
    assert.deepEqual(got.map(plainOf), want.map(plainOf), `threads ${threads}: the same session`);
  }
  assert.deepEqual(year(await wrappedHome(packed, 2026, { catalog: false })), year(await wrappedHome(plain, 2026, { catalog: false })), "Wrapped's year is the same");
  const file = codexFile(packed, name(THREAD)) + ".zst";
  const read = await readSession(file, "codex");
  assert.deepEqual([read.id, read.users, read.firstPrompt, read.turns.length], [THREAD, 3, "Question 0.", 6]);
});

test("both files for one thread, as while Codex compresses it, count it once: the plain rollout, Codex's to write", async (t) => {
  const home = await tempHome(t);
  const plain = await rollout(home, THREAD, { n: 2 });
  await writeFile(`${plain}.zst`, zstdCompressSync(await readFile(plain)));
  await rollout(home, OTHER, { n: 1, compressed: true, t: "00-00-01" });
  const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.deepEqual(sessions.map((s) => [s.file.endsWith(".zst"), s.calls]).sort(), [[false, 2], [true, 1]], "the pair once, as its plain file; the other compressed");
  const wrapped = await wrappedHome(home, 2026, { catalog: false });
  assert.deepEqual([wrapped.sessions, wrapped.requests], [2, 3]);
});

test("a subagent's parent found compressed, on its thread's date or (the sessions walked) elsewhere: the child's requests count with it, one session", async (t) => {
  for (const day of [undefined, "2026/02/01"]) {
    const home = await tempHome(t);
    await rollout(home, THREAD, { n: 1, compressed: true, day });
    await rollout(home, CHILD, { n: 2, parent: THREAD, t: "00-00-05" });
    const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
    assert.equal(sessions.length, 1, `parent in ${day ?? "its date's directory"}: the child is the parent's`);
    assert.deepEqual([sessions[0].calls, sessions[0].subagents], [3, 1]);
  }
});

test("a fork whose parent Codex compressed, on its thread's date or elsewhere: the history it copied counts once, as with the parent plain", async (t) => {
  const uses = [openaiUsage(100, 40, 10), openaiUsage(200, 150, 20), openaiUsage(300, 250, 30)];
  const totals = [openaiUsage(100, 40, 10), openaiUsage(300, 190, 30), openaiUsage(600, 440, 60)];
  const parent = [codexMeta(THREAD), ...uses.flatMap((use, k) => [codexContext(1 + k * 4), codexUser(`Question ${k}.`, 2 + k * 4), codexAnswer(`Answer ${k}.`, 3 + k * 4), codexTokens(use, totals[k], 4 + k * 4)])];
  const fork = [
    { type: "session_meta", timestamp: at(20), payload: { id: FORK, cwd: "/work/fixture", model_provider: "openai", forked_from_id: THREAD } },
    ...parent.slice(1).map((line) => ({ ...line, timestamp: at(21) })),
    codexContext(30), codexUser("Own question.", 31), codexAnswer("Own answer.", 32), codexTokens(openaiUsage(7, 0, 7), openaiUsage(607, 440, 67), 33),
  ];
  const home = async (compressed, day) => {
    const dir = await tempHome(t);
    const file = join(dir, ".codex", "sessions", ...day.split("/"), name(THREAD));
    await writeJsonl(file, parent);
    if (compressed) {
      await writeFile(`${file}.zst`, zstdCompressSync(await readFile(file)));
      await rm(file);
    }
    await writeJsonl(codexFile(dir, name(FORK, "00-00-20")), fork);
    return dir;
  };
  for (const day of ["2026/01/01", "2026/02/01"]) {
    const byId = (sessions) => sessions.map(plainOf).sort((a, b) => a.id.localeCompare(b.id));
    const want = byId(await parseHome(await home(false, day), { sources: ["codex"], catalog: false }));
    assert.deepEqual(want.map((s) => [s.id, s.calls]).sort(), [[THREAD, 3], [FORK, 1]].sort(), "the fork's own request alone, plain");
    const got = byId(await parseHome(await home(true, day), { sources: ["codex"], catalog: false }));
    assert.deepEqual(got, want, `parent compressed in ${day}: the same`);
  }
});

test("a rollout whose session_meta names no thread takes its id from its name, the same compressed", async (t) => {
  const home = await tempHome(t);
  const file = await rollout(home, THREAD, { n: 1 });
  const [meta, ...rest] = lines(THREAD, 1);
  const { id: _id, ...payload } = meta.payload;
  await writeJsonl(file, [{ ...meta, payload }, ...rest]);
  await writeFile(`${file}.zst`, zstdCompressSync(await readFile(file)));
  const plain = await readSession(file, "codex");
  assert.equal(plain.id, name(THREAD).slice(0, -".jsonl".length));
  assert.equal((await readSession(`${file}.zst`, "codex")).id, plain.id);
  assert.equal(codex.idOf({ file: `${file}.zst` }), codex.idOf({ file }));
});

test("a rollout longer than one decompressed chunk reads the same compressed: reads that cross chunks, a fork's first line among them", async (t) => {
  const plain = await tempHome(t);
  const packed = await tempHome(t);
  const long = (id) => [codexMeta(id), codexContext(1), ...Array.from({ length: 3 }, (_, k) => [codexUser(`Question ${k} ${"x".repeat(300_000)}`, 2 + k * 3), codexAnswer(`Answer ${k}.`, 3 + k * 3), codexTokens(openaiUsage(100 * (k + 1), 40, 10), openaiUsage(100 * (k + 1), 40, 10), 4 + k * 3)]).flat()];
  for (const home of [plain, packed]) await writeJsonl(codexFile(home, name(THREAD)), long(THREAD));
  const file = codexFile(packed, name(THREAD));
  await writeFile(`${file}.zst`, zstdCompressSync(await readFile(file)));
  await rm(file);
  const want = (await parseHome(plain, { sources: ["codex"], catalog: false })).map(plainOf);
  assert.deepEqual(want.map((s) => s.calls), [3]);
  for (const threads of [1, 2]) assert.deepEqual((await parseHome(packed, { sources: ["codex"], catalog: false, threads })).map(plainOf), want, `threads ${threads}`);
  const read = await readSession(`${file}.zst`, "codex");
  assert.deepEqual([read.id, read.users], [THREAD, 3]);
});

test("a compressed file's read at any position gives the bytes the plain file has there, across decompressed chunks and back, the file mid-read", async (t) => {
  const home = await tempHome(t);
  const plain = join(home, "bytes.jsonl");
  // Incompressible, so the compressed file is still being read when a read goes back and the pass starts over.
  const bytes = randomBytes(8 * 2 ** 20);
  await writeFile(plain, bytes);
  await writeFile(`${plain}.zst`, zstdCompressSync(bytes));
  const handle = await openSession(`${plain}.zst`);
  try {
    assert.equal((await handle.stat()).size, bytes.length);
    for (const [position, length] of [[256 * 1024 - 500, 1000], [0, 64], [3 * 2 ** 20, 200_000], [100, 300_000], [5 * 2 ** 20, 1000], [10, 64], [bytes.length - 10, 64], [0, 64]]) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      assert.deepEqual(buffer.subarray(0, bytesRead), bytes.subarray(position, position + length), `${length} at ${position}`);
    }
  } finally {
    await handle.close();
  }
});

test("a compressed rollout's size, as the import's size caps read it, is what it decompresses to; one that does not decompress keeps its file's", async (t) => {
  const home = await tempHome(t);
  const plain = await rollout(home, THREAD, { n: 3 });
  const bytes = await readFile(plain);
  await writeFile(`${plain}.zst`, zstdCompressSync(bytes));
  const { mtimeMs } = await stat(`${plain}.zst`);
  assert.deepEqual(await codex.stat({ file: `${plain}.zst` }), { bytes: bytes.length, mtimeMs });
  assert.deepEqual(await codex.stat({ file: plain }), { bytes: bytes.length, mtimeMs: (await stat(plain)).mtimeMs });
  await writeFile(`${plain}.zst`, Buffer.from("not zstd"));
  assert.equal((await codex.stat({ file: `${plain}.zst` })).bytes, 8);
  assert.equal(await codex.stat({ file: `${plain}.gone.zst` }), null);
});

test("a compressed rollout that decompresses past its cap (a file built to inflate) is unread, on this thread and the read pool's; the rest is read", async (t) => {
  for (const threads of [1, 2]) {
    const home = await tempHome(t);
    await rollout(home, THREAD, { n: 2 });
    const bad = `${codexFile(home, name(OTHER, "00-00-01"))}.zst`;
    // 70 MiB of a session's first line and empty lines, a few KB compressed: past the cap's 64 MiB floor.
    const bytes = Buffer.alloc(70 * 2 ** 20, 10);
    Buffer.from(`${JSON.stringify(codexMeta(OTHER))}\n`).copy(bytes);
    await writeFile(bad, zstdCompressSync(bytes));
    const failures = [];
    const sessions = await parseHome(home, { sources: ["codex"], catalog: false, threads, failures });
    assert.deepEqual(failures.map(({ file, source }) => [file, source]), [[bad, "codex"]], `threads ${threads}: one file unread`);
    assert.deepEqual(sessions.map((s) => s.calls), [2], `threads ${threads}: the other rollout read`);
  }
});

test("a compressed rollout that does not decompress (cut short, junk after its frame, not zstd) is unread, never an empty session; the rest is read", async (t) => {
  for (const [kind, spoil] of [
    ["cut short", (bytes) => bytes.subarray(0, Math.floor(bytes.length / 2))],
    ["junk after its frame", (bytes) => Buffer.concat([bytes, Buffer.from("junk")])],
    ["not zstd", () => Buffer.from(`${JSON.stringify(codexMeta(OTHER))}\n`)],
  ]) {
    const home = await tempHome(t);
    await rollout(home, THREAD, { n: 2 });
    const bad = await rollout(home, OTHER, { n: 1, compressed: true, t: "00-00-01" });
    await writeFile(bad, spoil(await readFile(bad)));
    const failures = [];
    const sessions = await parseHome(home, { sources: ["codex"], catalog: false, failures });
    assert.deepEqual(failures.map(({ file, source }) => [file, source]), [[bad, "codex"]], `${kind}: one file unread`);
    assert.deepEqual(sessions.map((s) => s.calls), [2], `${kind}: the other rollout read, no empty session for this one`);
    await assert.rejects(parseHome(home, { sources: ["codex"], catalog: false }), (error) => error.failures?.length === 1, `${kind}: with no failures list, a throw`);
  }
});
