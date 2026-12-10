// A forked Codex rollout: the parent's history it copies in is the parent's, counted once, where the parent's file is
// read; the fork keeps its own id whatever session_meta it copies after its own.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { appendFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parseHome, READERS, readSession } from "../dist/index.js";
import { at, codexAnswer, codexContext, codexUser, jsonl, openaiUsage, tempHome, writeJsonl } from "./fixtures.mjs";

// UUIDv7 ids dated 2026-01-01, as Codex names its threads.
const PARENT = "019b76da-a800-7000-8000-00000000000a";
const FORK = "019b76da-a800-7000-8000-00000000000b";
const CHILD = "019b76da-a800-7000-8000-00000000000c";
const rollout = (home, id) => join(home, ".codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
const meta = (id, i, extra = {}) => ({ type: "session_meta", timestamp: at(i), payload: { id, cwd: "/work/fixture", model_provider: "openai", ...extra } });
const tokens = (last, total, i) => ({ type: "event_msg", timestamp: at(i), payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } } });
const spawned = (parent) => ({ parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } });

// The parent's three requests, each a turn of its own: [last, total] as its token_counts write them.
const USES = [openaiUsage(100, 40, 10), openaiUsage(200, 150, 20), openaiUsage(300, 250, 30)];
const running = (uses) => uses.reduce((totals, use) => [...totals, totals.length ? openaiUsage(totals.at(-1).input_tokens + use.input_tokens, totals.at(-1).cached_input_tokens + use.cached_input_tokens, totals.at(-1).output_tokens + use.output_tokens) : use], []);
const TOTALS = running(USES);
/** Turn k of a history (1-based), from second `i`: its context, prompt, answer and token_count. */
const turn = (k, last, total, i) => [codexContext(i), codexUser(`Question ${k}.`, i + 1), codexAnswer(`Answer ${k}.`, i + 2), tokens(last, total, i + 3)];
const parentLines = () => [meta(PARENT, 0), ...USES.flatMap((use, k) => turn(k + 1, use, TOTALS[k], 1 + k * 4))];
/** The parent's history as a fork copies it in: every line after its session_meta, stamped at the fork's time. */
const replayed = (from = 0, i = 21) => parentLines().slice(1 + from * 4).map((line) => ({ ...line, timestamp: at(i) }));
/** The fork's own turn: totals go on from the copied history's. */
const OWN = openaiUsage(7, 0, 3);
const ownTurn = (i = 30) => turn(9, OWN, openaiUsage(TOTALS.at(-1).input_tokens + 7, TOTALS.at(-1).cached_input_tokens, TOTALS.at(-1).output_tokens + 3), i);
// Uncached input, as normalizeUsage counts it: input less cached.
const PARENT_TOKENS = { input: 60 + 50 + 50, output: 60, cacheRead: 440, cacheWrite: 0, cacheWrite1h: 0 };

test("a user fork (Codex 0.145) copies the parent's token_counts: they count once, in the parent", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
  const sessions = await parseHome(home, { sources: ["codex"] });
  const byId = new Map(sessions.map((line) => [line.id, line]));
  assert.deepEqual([...byId.keys()].sort(), [PARENT, FORK]);
  assert.deepEqual(byId.get(PARENT).tokens, PARENT_TOKENS);
  assert.equal(byId.get(PARENT).calls, 3);
  assert.deepEqual(byId.get(FORK).tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
  assert.equal(byId.get(FORK).calls, 1);
  // The fork's transcript is its own: the copied turns are copies, and its first prompt is the one asked in it.
  const fork = await readSession(rollout(home, FORK), "codex");
  assert.equal(fork.firstPrompt, "Question 9.");
  assert.deepEqual(fork.turns.filter((t) => t.role === "user").map((t) => t.text), ["Question 9."]);
  assert.equal(fork.startedAt, at(20), "its own session_meta, not a copied line");
});

test("a spawned subagent (Codex 0.130) copies the parent's token_counts: its parent's session counts them once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, CHILD), [meta(CHILD, 20, { forked_from_id: PARENT, ...spawned(PARENT) }), ...replayed(), ...ownTurn()]);
  const sessions = await parseHome(home, { sources: ["codex"] });
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].tokens, { ...PARENT_TOKENS, input: PARENT_TOKENS.input + 7, output: PARENT_TOKENS.output + 3 });
  assert.equal(sessions[0].calls, 4);
  assert.equal(sessions[0].subagents, 1);
});

test("a spawned subagent (Codex 0.145) whose copy opens with a token_count of a total alone: the copy still counts once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  // The copy opens on the parent's compacted history: a token_count whose last usage is only a total_tokens, no request.
  const opening = tokens({ ...openaiUsage(0, 0, 0), total_tokens: 999 }, openaiUsage(1, 0, 0), 21);
  await writeJsonl(rollout(home, CHILD), [meta(CHILD, 20, { forked_from_id: PARENT, ...spawned(PARENT) }), { type: "compacted", timestamp: at(21), payload: { message: "" } }, opening, ...replayed(), ...ownTurn()]);
  const sessions = await parseHome(home, { sources: ["codex"] });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].calls, 4);
  assert.deepEqual(sessions[0].tokens, { ...PARENT_TOKENS, input: PARENT_TOKENS.input + 7, output: PARENT_TOKENS.output + 3 });
});

test("a fork of a parent that compacted copies only the history kept: that suffix counts once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(1), ...ownTurn()]);
  const fork = (await parseHome(home, { sources: ["codex"] })).find((line) => line.id === FORK);
  assert.deepEqual(fork.tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
  assert.equal(fork.calls, 1);
});

test("only the parent's history from before the fork is matched; usage that is no copy of it is the fork's own", async (t) => {
  const home = await tempHome(t);
  // The parent went on after the fork: its third request is after the fork's time, so no copy of it.
  await writeJsonl(rollout(home, PARENT), [meta(PARENT, 0), ...USES.flatMap((use, k) => turn(k + 1, use, TOTALS[k], k === 2 ? 40 : 1 + k * 4))]);
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed().slice(0, 8), ...turn(3, USES[2], TOTALS[2], 30)]);
  const fork = (await parseHome(home, { sources: ["codex"] })).find((line) => line.id === FORK);
  assert.equal(fork.calls, 1, "the third request's usage is the fork's own: the parent wrote its own later");
  assert.deepEqual(fork.tokens, { input: 50, output: 30, cacheRead: 250, cacheWrite: 0, cacheWrite1h: 0 });
});

test("a fork whose parent's rollout is not under the home counts its usage, as there is nothing to match it against", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
  const [fork] = await parseHome(home, { sources: ["codex"] });
  assert.equal(fork.calls, 4);
});

test("a fork that copies its parent's session_meta after its own keeps its own id (Codex 0.154)", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, CHILD), [meta(CHILD, 20, { forked_from_id: PARENT, ...spawned(PARENT) }), meta(PARENT, 20), ...ownTurn()]);
  await writeJsonl(rollout(home, FORK), [meta(FORK, 21, { forked_from_id: PARENT }), meta(PARENT, 21, { cwd: "/work/elsewhere" }), ...ownTurn(31)]);
  const child = await readSession(rollout(home, CHILD), "codex");
  assert.deepEqual([child.id, child.child, child.parent], [CHILD, true, PARENT]);
  const fork = await readSession(rollout(home, FORK), "codex");
  assert.deepEqual([fork.id, fork.child, fork.cwd], [FORK, false, "/work/fixture"]);
  // So a user fork is a session of its own, not a part of its parent's.
  const ids = (await parseHome(home, { sources: ["codex"] })).map((line) => line.id).sort();
  assert.deepEqual(ids, [PARENT, FORK]);
});

test("a fork whose parent is in archived_sessions counts its usage: the import reads no rollout there, so nothing else counts it", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(join(home, ".codex", "archived_sessions", `rollout-2026-01-01T00-00-00-${PARENT}.jsonl`), parentLines());
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
  const [fork] = await parseHome(home, { sources: ["codex"] });
  assert.equal(fork.id, FORK);
  assert.equal(fork.calls, 4);
});

test("a fork read while its copy is still being written: the next read finds the whole copy, as a read of the whole file does", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  const lines = [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()];
  const file = await writeJsonl(rollout(home, FORK), lines.slice(0, 5));
  const first = await READERS.codex.read({ file });
  await appendFile(file, jsonl(lines.slice(5)));
  const next = await READERS.codex.read({ file }, first.cursor);
  const whole = await READERS.codex.read({ file });
  assert.equal(whole.sessions[0].requests.length, 1, "the fork's own request alone");
  assert.equal(next.sessions[0].requests.length, whole.sessions[0].requests.length);
  assert.deepEqual(next.sessions[0].session.tokens ?? null, whole.sessions[0].session.tokens ?? null);
});

test("forks whose parent is in no sessions directory walk the sessions tree once per import, not once each", async (t) => {
  const home = await tempHome(t);
  const sessions = join(home, ".codex", "sessions");
  // A parent that is not UUIDv7 has no day to look in first: its forks go straight to the walk, which finds nothing.
  const gone = "4b1d0c2e-1f3a-4c5d-8e6f-00000000000d";
  const fork = (id, own = ownTurn()) => [meta(id, 20, { forked_from_id: gone }), ...replayed(), ...own];
  const fs = createRequire(import.meta.url)("node:fs/promises");
  const walks = async (forks) => {
    await writeJsonl(rollout(home, FORK), fork(FORK));
    if (forks === 2) await writeJsonl(rollout(home, CHILD.replace(/c$/, "e")), fork(CHILD.replace(/c$/, "e"), ownTurn2()));
    const readdir = t.mock.method(fs, "readdir");
    syncBuiltinESMExports();
    try {
      // One thread: the mock sees this thread's listings, not a read pool's workers'.
      const lines = await parseHome(home, { sources: ["codex"], threads: 1 });
      // Nothing to match: the first fork counts the copy; the second, a sibling with the same copy, its own request.
      assert.deepEqual(lines.map((line) => line.calls), [4, 1].slice(0, forks));
      return readdir.mock.calls.filter((call) => call.arguments[0] === sessions).length;
    } finally {
      readdir.mock.restore();
      syncBuiltinESMExports();
    }
  };
  const one = await walks(1);
  assert.ok(one > 0, "the walk is seen");
  assert.equal(await walks(2), one, "a second fork of the same missing parent lists the sessions directory no more");
});

test("a parent the walk found that is gone by a later read of the same import is missing to that read, not an error", async (t) => {
  const home = await tempHome(t);
  // No UUIDv7, so it is found by the walk, whose index the import's reads share (lookups).
  const old = "4b1d0c2e-1f3a-4c5d-8e6f-00000000000f";
  const parent = await writeJsonl(rollout(home, old), [meta(old, 0), ...parentLines().slice(1)]);
  const forkOf = (id) => [meta(id, 20, { forked_from_id: old }), ...replayed(), ...ownTurn()];
  const sibling = CHILD.replace(/c$/, "e");
  const first = await writeJsonl(rollout(home, FORK), forkOf(FORK));
  const second = await writeJsonl(rollout(home, sibling), forkOf(sibling));
  const lookups = new Map();
  const requests = async (file) => (await READERS.codex.read({ file }, undefined, { lookups })).sessions[0].requests.length;
  assert.equal(await requests(first), 1, "the parent is there: the copy is its, the fork's own request alone");
  // Archived or deleted between the two reads.
  await rm(parent);
  assert.equal(await requests(second), 4, "the parent is gone: the fork's copy is the only count of that history");
});

// Through parseHome with a state, as the import goes on from its cursors: home.ts shares one `seen` across a source's
// files and passes, so a fork read again from its start must come out as a fresh pass of the whole home does.
const totals = (lines) => lines.map(({ id, calls, tokens, cost }) => ({ id, calls, tokens, cost })).sort((a, b) => (a.id < b.id ? -1 : 1));
const pass = (home, state) => parseHome(home, { sources: ["codex"], catalog: false, ...(state ? { state } : {}) });

test("parseHome with a state: a fork whose copy was still open when the last pass ended, and has grown since, totals as a fresh pass", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  const lines = [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()];
  const file = await writeJsonl(rollout(home, FORK), lines.slice(0, 5));
  const state = {};
  await pass(home, state);
  await appendFile(file, jsonl(lines.slice(5)));
  const again = await pass(home, state);
  assert.deepEqual(totals(again), totals(await pass(home)));
  assert.equal(totals(again).find((line) => line.id === FORK).calls, 1, "the fork's own request alone");
});

/** How many times the line reader reads `file` during a pass with `state`: each of its reads opens the file once
 *  (lines.ts readLines), whoever asked for it, so a read made inside the Codex reader counts as one parseHome made. */
async function readsOf(t, home, state, file) {
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const open = fsp.open;
  let reads = 0;
  const mocked = t.mock.method(fsp, "open", function (path, ...args) {
    if (path === file && /\breadLines\b/.test(new Error().stack ?? "")) reads += 1;
    return open.call(this, path, ...args);
  });
  syncBuiltinESMExports();
  try {
    return { out: await pass(home, state), reads };
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const how of ["a new file in its place", "truncated and written again"]) {
  test(`parseHome with a state: a fork rewritten in place (${how}) totals as a fresh pass, read from its start no more than any rollout`, async (t) => {
    // Rewritten to the same length, its own request's usage changed: the bytes before the cursor's offset are not
    // what they were, so the line reader starts over.
    const ownAgain = openaiUsage(9, 0, 4);
    const rewritten = (head) => jsonl([head, ...replayed(), ...turn(9, ownAgain, openaiUsage(TOTALS.at(-1).input_tokens + 9, TOTALS.at(-1).cached_input_tokens, TOTALS.at(-1).output_tokens + 4), 30)]);
    const rewrite = async (file, text) => {
      if (how === "a new file in its place") {
        await writeFile(`${file}.new`, text);
        await rename(`${file}.new`, file);
      } else await writeFile(file, text);
    };
    const scenario = async (head) => {
      const home = await tempHome(t);
      await writeJsonl(rollout(home, PARENT), parentLines());
      const file = await writeJsonl(rollout(home, head.payload.id), [head, ...replayed(), ...ownTurn()]);
      const state = {};
      await pass(home, state);
      const text = rewritten(head);
      assert.equal(Buffer.byteLength(text), (await stat(file)).size, "the same length");
      await rewrite(file, text);
      const { out, reads } = await readsOf(t, home, state, file);
      return { again: totals(out), fresh: totals(await pass(home)), reads };
    };
    const fork = await scenario(meta(FORK, 20, { forked_from_id: PARENT }));
    assert.deepEqual(fork.again, fork.fresh);
    assert.equal(fork.again.find((line) => line.id === FORK).calls, 1, "the fork's own request alone, as rewritten");
    assert.deepEqual(fork.again.find((line) => line.id === FORK).tokens, { input: 9, output: 4, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    // A rollout that is no fork, rewritten the same way: what any reader that starts over costs.
    const plain = await scenario(meta(CHILD.replace(/c$/, "f"), 20));
    assert.ok(plain.reads > 0, "the probe sees the reads");
    assert.equal(fork.reads, plain.reads, "a fork that starts over is read as often as any rollout that does");
  });
}

test("a fork rewritten in place, read from its cursor, starts over with its copy found: as a read of the whole file", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  const head = meta(FORK, 20, { forked_from_id: PARENT });
  const file = await writeJsonl(rollout(home, FORK), [head, ...replayed(), ...ownTurn()]);
  const { cursor } = await READERS.codex.read({ file });
  // A new file in its place: the cursor's inode is gone.
  await writeFile(`${file}.new`, jsonl([head, ...replayed(), ...ownTurn(), ...turn(10, OWN, openaiUsage(TOTALS.at(-1).input_tokens + 14, TOTALS.at(-1).cached_input_tokens, TOTALS.at(-1).output_tokens + 6), 40)]));
  await rename(`${file}.new`, file);
  const next = await READERS.codex.read({ file }, cursor);
  assert.equal(next.resumed, false);
  assert.equal(next.sessions[0].requests.length, (await READERS.codex.read({ file })).sessions[0].requests.length);
  assert.equal(next.sessions[0].requests.length, 2, "the fork's two own requests, the copy left to the parent");
});

test("parseHome with a state: a fork's parent restored, or removed, between passes totals as a fresh pass", async (t) => {
  for (const how of ["restored", "removed"]) {
    const home = await tempHome(t);
    const parent = rollout(home, PARENT);
    if (how === "removed") await writeJsonl(parent, parentLines());
    await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
    const state = {};
    await pass(home, state);
    // The fork unchanged; its parent back from an archive, or archived.
    if (how === "restored") await writeJsonl(parent, parentLines());
    else await rm(parent);
    const again = await pass(home, state);
    assert.deepEqual(totals(again), totals(await pass(home)), how);
    assert.equal(totals(again).find((line) => line.id === FORK).calls, how === "restored" ? 1 : 4, `${how}: the copy counts in one place`);
  }
});

test("a fork's parent with a line longer than the read's maxLine ends the read with LineTooLong, before the line is parsed", async (t) => {
  const home = await tempHome(t);
  const [head, ...rest] = parentLines();
  const long = { timestamp: at(0), type: "event_msg", payload: { type: "agent_reasoning", text: "x".repeat(8_000) } };
  await writeJsonl(rollout(home, PARENT), [head, long, ...rest]);
  const file = await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
  await assert.rejects(READERS.codex.read({ file }, undefined, { maxLine: 4_000 }), { name: "LineTooLong" });
  // With no bound (parseHome's own thread), the parent is read and the copy is its.
  assert.equal((await READERS.codex.read({ file })).sessions[0].requests.length, 1);
});

test("a fork read with a chain from a plain read's cursor starts over with its copy found: as a chain read of the whole file", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  const file = await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...replayed(), ...ownTurn()]);
  const { cursor } = await READERS.codex.read({ file });
  const next = await READERS.codex.read({ file }, cursor, { chain: true });
  assert.equal(next.resumed, false, "a cursor read with no chain does not go on as a chain read");
  const whole = await READERS.codex.read({ file }, undefined, { chain: true });
  assert.equal(next.sessions[0].requests.length, whole.sessions[0].requests.length);
  assert.equal(next.sessions[0].requests.length, 1, "the fork's own request, the copy left to the parent");
  assert.ok(next.sessions[0].session.chain?.length > 0, "the chain kept");
});

// Codex 0.152 stamps a thread's records with its id: a thread_settings_applied (or token_usage_record) naming the fork's
// own thread is the end of its copy, and usage after a marker naming another thread, up to that end, is copied too.
const settings = (thread, i) => ({ type: "event_msg", timestamp: at(i), payload: { type: "thread_settings_applied", thread_id: thread } });
/** A 0.152 parent: its records stamped with its thread, as the fork copies them in. */
const stampedParent = () => [meta(PARENT, 0), settings(PARENT, 0), ...parentLines().slice(1)];
/** A usage in the copy that the parent's rollout does not hold (written after the parent's rollout was read). */
const FOREIGN = openaiUsage(50, 0, 5);
const foreignFork = () => [
  meta(FORK, 20, { forked_from_id: PARENT }),
  ...stampedParent().slice(1).map((line) => ({ ...line, timestamp: at(21) })),
  ...turn(5, FOREIGN, openaiUsage(TOTALS.at(-1).input_tokens + 50, TOTALS.at(-1).cached_input_tokens, TOTALS.at(-1).output_tokens + 5), 22),
  settings(FORK, 26),
  ...ownTurn(),
];
const callsOf = async (home, id) => (await parseHome(home, { sources: ["codex"], catalog: false })).find((line) => line.id === id)?.calls;

test("a thread-stamped fork (Codex 0.152): usage after a marker naming another thread, up to its own, is a copy when its parent is read", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), stampedParent());
  await writeJsonl(rollout(home, FORK), foreignFork());
  assert.equal(await callsOf(home, FORK), 1, "the fork's own request: all before its marker, after the parent's, is copied");
  assert.equal(await callsOf(home, PARENT), 3);
});

test("a thread-stamped fork (Codex 0.152) whose parent is archived, or missing, counts what it copied: nothing else counts it", async (t) => {
  for (const where of ["archived", "missing"]) {
    const home = await tempHome(t);
    if (where === "archived") await writeJsonl(join(home, ".codex", "archived_sessions", `rollout-2026-01-01T00-00-00-${PARENT}.jsonl`), stampedParent());
    await writeJsonl(rollout(home, FORK), foreignFork());
    assert.equal(await callsOf(home, FORK), 5, `${where}: the parent's three, the one after the foreign marker and its own`);
  }
});

test("a thread-stamped fork (Codex 0.152): its own marker ends the copy, so usage after it equal to the parent's next is its own", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), stampedParent());
  // Two of the parent's turns copied, then its own marker, then a turn whose usage happens to equal the parent's third.
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: PARENT }), ...stampedParent().slice(1, 10).map((line) => ({ ...line, timestamp: at(21) })), settings(FORK, 25), ...turn(9, USES[2], TOTALS[2], 30)]);
  const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
  const fork = sessions.find((line) => line.id === FORK);
  assert.equal(fork.calls, 1);
  assert.deepEqual(fork.tokens, { input: 50, output: 30, cacheRead: 250, cacheWrite: 0, cacheWrite1h: 0 });
});

// A fork of a fork can copy history its direct parent's rollout never wrote: a subagent of a subagent (Codex
// 0.144–0.153, paginated) copies the root thread's, which the root's rollout holds. That copy is the root's, counted
// once, where the root's rollout is read.
const MID = "019b76da-a800-7000-8000-00000000000d";
/** A subagent spawned by the root whose rollout holds its own request alone: none of the root's history. */
const MID_OWN = openaiUsage(11, 0, 2);
const midLines = (extra = spawned(PARENT)) => [meta(MID, 10, { forked_from_id: PARENT, ...extra }), ...turn(7, MID_OWN, MID_OWN, 11)];

test("a subagent of a subagent copies the root's history its parent never wrote: the root's session counts it once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, MID), midLines());
  await writeJsonl(rollout(home, CHILD), [meta(CHILD, 20, { forked_from_id: MID, ...spawned(MID) }), ...replayed(), ...ownTurn()]);
  const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].calls, 3 + 1 + 1, "the root's three, the middle subagent's own and the grandchild's own");
  assert.deepEqual(sessions[0].tokens, { ...PARENT_TOKENS, input: PARENT_TOKENS.input + 11 + 7, output: PARENT_TOKENS.output + 2 + 3 });
});

test("a user fork of a fork copies the root's history: the fork of the fork counts its own request alone", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, MID), midLines({}));
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: MID }), ...replayed(), ...ownTurn()]);
  const byId = new Map((await parseHome(home, { sources: ["codex"], catalog: false })).map((line) => [line.id, line]));
  assert.equal(byId.get(PARENT).calls, 3);
  assert.equal(byId.get(MID).calls, 1);
  assert.equal(byId.get(FORK).calls, 1, "its own request: the copy is the root's");
  assert.deepEqual(byId.get(FORK).tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

test("a fork of a fork whose root's rollout is not under the home counts the copy: nothing else counts it", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, MID), midLines({}));
  await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: MID }), ...replayed(), ...ownTurn()]);
  const fork = (await parseHome(home, { sources: ["codex"], catalog: false })).find((line) => line.id === FORK);
  assert.equal(fork.calls, 4);
});

test("parseHome with a state: a fork of a fork whose root is restored, or removed, between passes totals as a fresh pass", async (t) => {
  for (const how of ["restored", "removed"]) {
    const home = await tempHome(t);
    const root = rollout(home, PARENT);
    if (how === "removed") await writeJsonl(root, parentLines());
    await writeJsonl(rollout(home, MID), midLines({}));
    await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: MID }), ...replayed(), ...ownTurn()]);
    const state = {};
    await pass(home, state);
    if (how === "restored") await writeJsonl(root, parentLines());
    else await rm(root);
    const again = await pass(home, state);
    assert.deepEqual(totals(again), totals(await pass(home)), how);
    assert.equal(totals(again).find((line) => line.id === FORK).calls, how === "restored" ? 1 : 4, `${how}: the copy counts in one place`);
  }
});

test("a fork's cursor from before reads looked past its parent is read again from its start: a root's copy counts once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rollout(home, PARENT), parentLines());
  await writeJsonl(rollout(home, MID), midLines({}));
  const file = await writeJsonl(rollout(home, FORK), [meta(FORK, 20, { forked_from_id: MID }), ...replayed(), ...ownTurn()]);
  const { cursor } = await READERS.codex.read({ file });
  assert.deepEqual(cursor.state.own.looked.up?.map((a) => a.parent), [PARENT], "the root looked for past the parent");
  // As an earlier version wrote it: the parent alone.
  delete cursor.state.own.looked.up;
  const next = await READERS.codex.read({ file }, cursor);
  assert.equal(next.resumed, false);
  assert.equal(next.sessions[0].requests.length, 1, "the fork's own request, the copy left to the root");
  // A cursor that looked up the chain goes on from where it ended.
  assert.notEqual((await READERS.codex.read({ file }, next.cursor)).resumed, false);
});

test("sibling forks under a chain of ancestors read each ancestor's rollout once between them, the root's too", async (t) => {
  const home = await tempHome(t);
  const root = await writeJsonl(rollout(home, PARENT), parentLines());
  // Six ancestors over each sibling: the root, then five subagents each spawned by the one before, none holding the
  // root's history.
  const chain = [1, 2, 3, 4, 5].map((k) => `019b76da-a800-7000-8000-${String(100 + k).padStart(12, "0")}`);
  for (const [k, id] of chain.entries()) {
    const above = k ? chain[k - 1] : PARENT;
    await writeJsonl(rollout(home, id), [meta(id, 10 + k, { forked_from_id: above, ...spawned(above) }), ...turn(7, MID_OWN, MID_OWN, 11 + k)]);
  }
  const siblings = [CHILD, CHILD.replace(/c$/, "e")];
  const files = [];
  for (const id of siblings) files.push(await writeJsonl(rollout(home, id), [meta(id, 20, { forked_from_id: chain.at(-1), ...spawned(chain.at(-1)) }), ...replayed(), ...ownTurn()]));
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const open = fsp.open;
  let reads = 0;
  const mocked = t.mock.method(fsp, "open", function (path, ...args) {
    if (path === root && /\busagesOf\b/.test(new Error().stack ?? "")) reads += 1;
    return open.call(this, path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const lookups = new Map();
    for (const file of files) assert.equal((await READERS.codex.read({ file }, undefined, { lookups })).sessions[0].requests.length, 1, "the copy is the root's");
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(reads, 1, "the second sibling finds the root's usages kept");
});

// Siblings sharing a copy their parent never wrote (Codex 0.144–0.153): each copy is the only record on disk but the
// other's. A copied request counts once per root thread across rollouts, in the earliest rollout (the import's order is
// the rollouts' paths, which start with their time); the same usage under another root is another request.
const rolloutAt = (home, id, time) => join(home, ".codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T${time}-${id}.jsonl`);
const SIBLING = "019b76da-a800-7000-8000-00000000000e";
/** A parent whose rollout holds its own request alone, none of the history its subagents copy. */
const P_OWN = openaiUsage(13, 0, 1);
const pagedParent = () => [meta(PARENT, 0), ...turn(1, P_OWN, P_OWN, 1)];
const OWN2 = openaiUsage(9, 0, 4);
const ownTurn2 = (i = 31) => turn(9, OWN2, openaiUsage(TOTALS.at(-1).input_tokens + 9, TOTALS.at(-1).cached_input_tokens, TOTALS.at(-1).output_tokens + 4), i);
const sibling = (id, parent, extra, i, own) => [meta(id, i, { forked_from_id: parent, ...extra }), ...replayed(0, i + 1), ...own];

test("subagent siblings that copy the same history their parent never wrote: the root's session counts it once", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), sibling(CHILD, PARENT, spawned(PARENT), 20, ownTurn()));
  await writeJsonl(rolloutAt(home, SIBLING, "00-00-02"), sibling(SIBLING, PARENT, spawned(PARENT), 21, ownTurn2()));
  const sessions = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].calls, 1 + 3 + 1 + 1, "the parent's own, the shared history once, and each sibling's own");
  assert.deepEqual(sessions[0].tokens, { input: 13 + PARENT_TOKENS.input + 7 + 9, output: 1 + PARENT_TOKENS.output + 3 + 4, cacheRead: PARENT_TOKENS.cacheRead, cacheWrite: 0, cacheWrite1h: 0 });
});

test("user forks that copy the same history their parent never wrote: the earliest fork keeps it, whatever its id", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  // The later fork has the smaller id: the rollout's time, not its id, says which is earliest.
  await writeJsonl(rolloutAt(home, FORK, "00-00-05"), sibling(FORK, PARENT, {}, 21, ownTurn2()));
  await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), sibling(CHILD, PARENT, {}, 20, ownTurn()));
  const byId = new Map((await parseHome(home, { sources: ["codex"], catalog: false })).map((line) => [line.id, line]));
  assert.equal(byId.get(PARENT).calls, 1);
  assert.equal(byId.get(CHILD).calls, 4, "the earliest copy and its own request");
  assert.equal(byId.get(FORK).calls, 1, "its own request alone");
  assert.deepEqual(byId.get(FORK).tokens, { input: 9, output: 4, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

test("forks under different roots that hold the same usage each count it: a request is the same only under one root", async (t) => {
  const home = await tempHome(t);
  const other = "019b76da-a800-7000-8000-0000000000ff";
  await writeJsonl(rolloutAt(home, FORK, "00-00-01"), sibling(FORK, PARENT, {}, 20, ownTurn()));
  await writeJsonl(rolloutAt(home, CHILD, "00-00-02"), sibling(CHILD, other, {}, 21, ownTurn2()));
  const byId = new Map((await parseHome(home, { sources: ["codex"], catalog: false })).map((line) => [line.id, line]));
  assert.deepEqual([byId.get(FORK).calls, byId.get(CHILD).calls], [4, 4]);
});

test("parseHome with a state: an earlier sibling written after a later one was read totals as a fresh pass", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  await writeJsonl(rolloutAt(home, FORK, "00-00-05"), sibling(FORK, PARENT, {}, 21, ownTurn2()));
  const state = {};
  assert.equal(totals(await pass(home, state)).find((line) => line.id === FORK).calls, 4, "alone, the copy is its");
  await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), sibling(CHILD, PARENT, {}, 20, ownTurn()));
  const again = totals(await pass(home, state));
  assert.deepEqual(again, totals(await pass(home)));
  assert.deepEqual([again.find((line) => line.id === CHILD).calls, again.find((line) => line.id === FORK).calls], [4, 1]);
});

test("a fork's cursor from before forks shared copies with their siblings is read again from its start", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  const file = await writeJsonl(rolloutAt(home, FORK, "00-00-05"), sibling(FORK, PARENT, {}, 21, ownTurn2()));
  const { cursor } = await READERS.codex.read({ file });
  assert.ok(cursor.state.own.replay?.root, "a fork's read keeps its copy's state, with its root");
  // As the versions before wrote it: no replay where no ancestor's copy was found, else one with no root.
  for (const old of [null, { skip: [[0, 1]], until: 0, seen: 3, open: false }]) {
    const stale = structuredClone(cursor);
    stale.state.own.replay = old;
    assert.equal((await READERS.codex.read({ file }, stale)).resumed, false, JSON.stringify(old));
  }
  assert.notEqual((await READERS.codex.read({ file }, cursor)).resumed, false, "a cursor of this version goes on");
});

test("siblings that copy their parent's first request, which its rollout holds, and the history after it, which it does not: that history counts once", async (t) => {
  const home = await tempHome(t);
  // The parent's rollout holds its first request alone; both subagents copy all three, then make one of their own.
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), parentLines().slice(0, 5));
  await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), sibling(CHILD, PARENT, spawned(PARENT), 20, ownTurn()));
  await writeJsonl(rolloutAt(home, SIBLING, "00-00-02"), sibling(SIBLING, PARENT, spawned(PARENT), 21, ownTurn2()));
  const [session] = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(session.calls, 1 + 2 + 1 + 1, "the parent's first, the two after it once, and each sibling's own");
});

/** Lines with Codex's rate limits on each token_count, as read at `percent`. */
const limited = (lines, percent) => lines.map((line) => (line.payload?.type === "token_count" ? { ...line, payload: { ...line.payload, rate_limits: { primary: { used_percent: percent, window_minutes: 300 }, secondary: null } } } : line));

test("siblings whose counts are alike but whose rate limits differ made their requests apart: each counts its own", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), limited(sibling(CHILD, PARENT, spawned(PARENT), 20, ownTurn()), 10));
  await writeJsonl(rolloutAt(home, SIBLING, "00-00-02"), limited(sibling(SIBLING, PARENT, spawned(PARENT), 21, ownTurn2()), 11));
  const [session] = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(session.calls, 1 + 4 + 4);
});

test("a shared copy with its rate limits counts once, in a totals read and in a read of the turns", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(rolloutAt(home, PARENT, "00-00-00"), pagedParent());
  // The copy repeats the rate limits it was written with; each sibling's own request was read at its own.
  const copied = (id, i, own, percent) => [...limited(sibling(id, PARENT, spawned(PARENT), i, []), 10), ...limited(own, percent)];
  const first = await writeJsonl(rolloutAt(home, CHILD, "00-00-01"), copied(CHILD, 20, ownTurn(), 20));
  const second = await writeJsonl(rolloutAt(home, SIBLING, "00-00-02"), copied(SIBLING, 21, ownTurn2(), 21));
  const [session] = await parseHome(home, { sources: ["codex"], catalog: false });
  assert.equal(session.calls, 1 + 3 + 1 + 1);
  const seen = new Set();
  const requests = async (file) => (await READERS.codex.read({ file }, undefined, { seen })).sessions[0].requests.length;
  assert.deepEqual([await requests(first), await requests(second)], [4, 1]);
});
