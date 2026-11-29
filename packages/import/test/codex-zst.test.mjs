// Codex compresses its older rollouts to rollout-*.jsonl.zst (Codex 0.172's rollout compression). A compressed rollout is
// the same session as the plain one: read the same on every path (this thread, the read pool's workers, readSession),
// counted once when both files are there for one thread (while Codex compresses it), and a parent found compressed. One
// that does not decompress (cut short, junk after its frame, not zstd at all) is a file that could not be read, never an
// empty session. Synthetic fixtures only.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { readSession } from "../dist/index.js";
import { codexAnswer, codexContext, codexFile, codexMeta, codexTokens, codexUser, openaiUsage, parseHome, tempHome, wrappedHome, writeJsonl } from "./fixtures.mjs";

// UUIDv7 thread ids dated 2026-01-01, as Codex names its rollouts.
const THREAD = "019b76da-a800-7000-8000-0000000000d1";
const OTHER = "019b76da-a800-7000-8000-0000000000d2";
const CHILD = "019b76da-a800-7000-8000-0000000000d3";
const name = (id, t = "00-00-00") => `rollout-2026-01-01T${t}-${id}.jsonl`;
const lines = (id, n = 2, parent) => [
  codexMeta(id, parent), codexContext(1),
  ...Array.from({ length: n }, (_, k) => [codexUser(`Question ${k}.`, 2 + k * 3), codexAnswer(`Answer ${k}.`, 3 + k * 3), codexTokens(openaiUsage(100 * (k + 1), 40, 10), openaiUsage(100 * (k + 1), 40, 10), 4 + k * 3)]).flat(),
];
/** Writes `id`'s rollout plain, then (compressed) replaces it with its .jsonl.zst, Codex's way: the plain file goes. */
async function rollout(home, id, { compressed = false, n, parent, t } = {}) {
  const file = codexFile(home, name(id, t));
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

test("a subagent's parent found compressed: the child's requests count with it, one session", async (t) => {
  const home = await tempHome(t);
  await rollout(home, THREAD, { n: 1, compressed: true });
  await rollout(home, CHILD, { n: 2, parent: THREAD, t: "00-00-05" });
  const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(sessions.length, 1, "the child is the parent's");
  assert.deepEqual([sessions[0].calls, sessions[0].subagents], [3, 1]);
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
