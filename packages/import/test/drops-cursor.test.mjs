// A totals read whose caller drops its cursor (parseHome with no state) makes no copy of its counts for that cursor: the
// copy, trimmed to the requests, is as large as the counts, and on a file of a million requests it was some 70 MB made
// only to be dropped. A read whose cursor is kept (a state) keeps it as before, trimmed, and either cursor reads on alike.
// Nor does it copy its whole state for that cursor when the file's last line has no newline yet: that copy (the state as
// it was before the line, the file's own request index and counts with it) was held beside the live state, the largest
// file's peak, for a cursor parseHome then dropped. Home totals wait for a newline.
import assert from "node:assert/strict";
import { appendFile, stat, utimes } from "node:fs/promises";
import { test } from "node:test";
import { READERS, readSession } from "../dist/index.js";
import { anthropicUsage, at, claudeAnswer, claudeFile, claudeUser, codexAnswer, codexContext, codexFile, codexMeta, codexTokens, codexUser, jsonl, openaiUsage, parseHome, tempHome, writeJsonl } from "./fixtures.mjs";

const claude = READERS["claude-code"];
const STRIDE = 7;
// The option is the package's own (src/internal.ts), keyed by a symbol no caller's ReadOptions can name. Loaded so, a
// build from before it still runs the tests below (the first one then fails, as it should).
const { DROPS_CURSOR, REQUIRE_NEWLINE } = await import("../dist/internal.js").catch(() => ({}));
const dropping = DROPS_CURSOR === undefined ? {} : { [DROPS_CURSOR]: true };

/** One session file of `n` requests, each a user line and its answer. */
const records = (n, from = 0) =>
  Array.from({ length: n }, (_, k) => {
    const i = from + k;
    return [
      claudeUser({ uuid: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, text: "Go.", i: 2 * i }),
      claudeAnswer({ uuid: `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`, msg: `msg_${i}`, req: `req_${i}`, usage: anthropicUsage(10 + i, 5), i: 2 * i + 1 }),
    ];
  }).flat();

/** Claude Code's reader, each read's options and result noted. */
function spying() {
  const reads = [];
  const reader = {
    ...claude,
    read: async (locator, cursor, options) => {
      const result = await claude.read(locator, cursor, options);
      reads.push({ options, result });
      return result;
    },
  };
  return { reads, readers: { ...READERS, "claude-code": reader } };
}

test("parseHome with no state makes no copy of a read's counts for the cursor it drops", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), records(100));
  const { reads, readers } = spying();
  const [session] = await parseHome(home, { sources: ["claude-code"], readers, catalog: false });
  assert.equal(session.calls, 100);
  assert.equal(reads.length, 1);
  const [{ result }] = reads;
  const counts = result.sessions[0].counts;
  assert.equal(counts.n, 100);
  assert.ok(counts.model.length > counts.n, "the read's counts have room to grow (a trimmed copy would have none)");
  assert.equal(result.cursor.state.counts, counts, "the dropped cursor holds the read's own counts, no copy of them");
});

test("parseHome with a state keeps each cursor as before: its counts a copy trimmed to the requests", async (t) => {
  const home = await tempHome(t);
  const file = await writeJsonl(claudeFile(home), records(100));
  const { reads, readers } = spying();
  const state = {};
  await parseHome(home, { sources: ["claude-code"], readers, catalog: false, state });
  const [{ result }] = reads;
  const kept = state.sources["claude-code"].cursors.get(file);
  assert.equal(kept, result.cursor);
  const { counts } = kept.state;
  assert.notEqual(counts, result.sessions[0].counts);
  assert.deepEqual([counts.n, counts.model.length, counts.values.length, counts.has.length], [100, 100, 100 * STRIDE, 100]);
  // The same cursor a read with the reader's defaults gives, as before this change.
  const plain = await claude.read({ file }, undefined, { turns: false, totals: true, seen: new Set() });
  assert.deepEqual(kept, plain.cursor);
});

test("a dropped cursor and a kept one read on from the same place to the same result", async (t) => {
  const home = await tempHome(t);
  const file = await writeJsonl(claudeFile(home), records(40));
  const options = { turns: false, totals: true };
  const dropped = await claude.read({ file }, undefined, { ...options, ...dropping });
  const kept = await claude.read({ file }, undefined, options);
  if (DROPS_CURSOR !== undefined) assert.equal(dropped.cursor.state.counts, dropped.sessions[0].counts, "the dropped cursor is the untrimmed one");
  assert.equal(dropped.cursor.offset, kept.cursor.offset);
  assert.equal(dropped.cursor.mark, kept.cursor.mark);
  await appendFile(file, jsonl(records(25, 40)));
  const fromDropped = await claude.read({ file }, dropped.cursor, options);
  const fromKept = await claude.read({ file }, kept.cursor, options);
  assert.ok(fromDropped.resumed && fromKept.resumed);
  assert.equal(fromKept.read, fromDropped.read);
  const totals = ({ sessions: [{ session, counts }] }) => ({ session, n: counts.n, values: [...counts.values.subarray(0, counts.n * STRIDE)], model: [...counts.model.subarray(0, counts.n)], has: [...counts.has.subarray(0, counts.n)] });
  assert.deepEqual(totals(fromDropped), totals(fromKept));
  assert.equal(fromKept.sessions[0].counts.n, 65);
});

test("the option is no caller's: the package exports it nowhere, and a ReadOptions naming it keeps the trimmed copy", async (t) => {
  const exported = await import("../dist/index.js");
  assert.ok(!Object.keys(exported).some((name) => /drops|internal/i.test(name)));
  await assert.rejects(import("@parcha/agentrun-import/dist/internal.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  const file = await writeJsonl(claudeFile(await tempHome(t)), records(10));
  const result = await claude.read({ file }, undefined, { turns: false, totals: true, dropsCursor: true });
  assert.notEqual(result.cursor.state.counts, result.sessions[0].counts);
  assert.equal(result.cursor.state.counts.model.length, 10);
});

const SESSION = "00000000-0000-4000-8000-0000000000c1";
const COPY = "00000000-0000-4000-8000-0000000000c2";
const opening = [
  claudeUser({ uuid: "u1", text: "Fixture question.", i: 0, session: SESSION }),
  claudeAnswer({ uuid: "a1", msg: "msg_1", req: "req_1", usage: anthropicUsage(10, 5), i: 1, session: SESSION }),
];
// The last line: whole JSON, no newline after it yet.
const last = claudeAnswer({ uuid: "a2", msg: "msg_2", req: "req_2", usage: anthropicUsage(4, 7), i: 2, session: SESSION });

/** A home of one session whose file's last line has no newline, and a second file that copies that line's record. */
async function unfinished(t, { prefix = opening, tail = last, withCopy = true } = {}) {
  const dir = await tempHome(t);
  const file = await writeJsonl(claudeFile(dir, SESSION), prefix);
  await appendFile(file, JSON.stringify(tail));
  await utimes(file, 1000, 1000);
  const copy = claudeFile(dir, COPY);
  if (withCopy) {
    await writeJsonl(copy, [{ ...tail, sessionId: COPY }, claudeUser({ uuid: "u3", text: "Another.", i: 3, session: COPY })]);
    await utimes(copy, 2000, 2000);
  }
  return { dir, file, copy };
}

/** `run` with every structuredClone of a read's state counted. */
async function clonesIn(run) {
  const real = globalThis.structuredClone;
  let clones = 0;
  globalThis.structuredClone = (value, options) => {
    if (value && typeof value === "object" && "session" in value && "own" in value) clones += 1;
    return real(value, options);
  };
  try {
    return { result: await run(), clones };
  } finally {
    globalThis.structuredClone = real;
  }
}

test("parseHome without a state copies no read's state for the cursor it drops, and totals as a pass with a state", async (t) => {
  const { dir } = await unfinished(t);
  const { result: fresh, clones } = await clonesIn(() => parseHome(dir, { sources: ["claude-code"], catalog: false, threads: 1 }));
  assert.equal(clones, 0, "no copy of a read's state");
  const { result: kept, clones: keptClones } = await clonesIn(() => parseHome(dir, { sources: ["claude-code"], catalog: false, threads: 1, state: {} }));
  assert.equal(keptClones, 0, "the ignored suffix needs no cursor copy");
  assert.deepEqual(fresh, kept);
  assert.equal(fresh.find(({ id }) => id === SESSION).tokens.output, 5, "home totals wait for the last line's newline");
});

const tailOnly = { prefix: [opening[0]], tail: { ...last, message: { ...last.message, usage: anthropicUsage(10, 7) } } };
const options = { sources: ["claude-code"], catalog: false };
const usage = (rows) => rows.map(({ id, calls, tokens }) => [id, calls, tokens.input, tokens.output]).sort(([a], [b]) => a.localeCompare(b));

test("an unterminated answer counts only from its newline-terminated copy", async (t) => {
  const { dir, file, copy } = await unfinished(t, tailOnly);
  const state = {};
  const prefixBytes = Buffer.byteLength(jsonl(tailOnly.prefix));
  const tailBytes = Buffer.byteLength(JSON.stringify(tailOnly.tail));
  const copyBytes = (await stat(copy)).size;
  const offsets = () => [file, copy].map((path) => state.sources["claude-code"].cursors.get(path).offset);
  const before = [[SESSION, 0, 0, 0], [COPY, 1, 10, 7]];

  await t.test("serial", async () => assert.deepEqual(usage(await parseHome(dir, { ...options, threads: 1 })), before));
  await t.test("pool", async () => assert.deepEqual(usage(await parseHome(dir, { ...options, threads: 2 })), before));
  await t.test("saved state", async () => {
    const first = await parseHome(dir, { ...options, state });
    assert.deepEqual(offsets(), [prefixBytes, copyBytes], "both cursors reach their last newline");
    assert.deepEqual(usage(first), before);
    assert.deepEqual(usage(await parseHome(dir, { ...options, state })), before);
    assert.deepEqual(offsets(), [prefixBytes, copyBytes], "neither cursor moves on an unchanged read");
    assert.equal(state.read, tailBytes, "the warm scan reads only the unfinished suffix");

    await appendFile(file, "\n");
    await utimes(file, 1000, 1000);
    const sealed = await parseHome(dir, { ...options, state });
    assert.deepEqual(usage(sealed), [[SESSION, 1, 10, 7], [COPY, 0, 0, 0]]);
    assert.deepEqual(usage(sealed), usage(await parseHome(dir, options)));
    assert.deepEqual(offsets(), [prefixBytes + tailBytes + 1, copyBytes]);
  });
});

test("an unterminated answer with no copy first counts when its newline arrives", async (t) => {
  const { dir, file } = await unfinished(t, { ...tailOnly, withCopy: false });
  const state = {};
  assert.deepEqual(usage(await parseHome(dir, { ...options, state })), [[SESSION, 0, 0, 0]]);
  await appendFile(file, "\n");
  assert.deepEqual(usage(await parseHome(dir, { ...options, state })), [[SESSION, 1, 10, 7]]);
});

for (const kind of ["plain", "thread-stamped", "thread-stamped with an intermediate ancestor"]) test(`a ${kind} Codex fork counts its sealed copy while an ancestor's usage record is unsealed`, async (t) => {
  const stamped = kind !== "plain";
  const dir = await tempHome(t);
  const parent = "019b76da-a800-7000-8000-00000000000a";
  const fork = "019b76da-a800-7000-8000-00000000000b";
  const rollout = (id) => codexFile(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const marker = (thread, i) => ({ type: "event_msg", timestamp: at(i), payload: { type: "thread_settings_applied", thread_id: thread } });
  const prior = stamped ? 5 : 0;
  const prefix = stamped ? [codexContext(1), codexUser("Earlier."), codexAnswer("Earlier answer."), codexTokens(openaiUsage(4, 0, 5), openaiUsage(4, 0, 5))] : [];
  const turn = [...prefix, codexContext(5), codexUser("Example.", 6), codexAnswer("Answer.", 7)];
  const counted = codexTokens(openaiUsage(10, 0, 7), openaiUsage(stamped ? 14 : 10, 0, prior + 7), 8);
  const file = await writeJsonl(rollout(parent), [codexMeta(parent), ...turn]);
  await appendFile(file, JSON.stringify(counted));
  const intermediate = "019b76da-a800-7000-8000-00000000000c";
  const ancestor = kind === "thread-stamped with an intermediate ancestor" ? intermediate : parent;
  if (ancestor === intermediate) {
    const meta = codexMeta(intermediate);
    const bridge = await writeJsonl(rollout(intermediate), [{ ...meta, timestamp: at(9), payload: { ...meta.payload, forked_from_id: parent } }]);
    await utimes(bridge, 1500, 1500);
  }
  const opened = codexMeta(fork);
  const child = await writeJsonl(rollout(fork), [
    { ...opened, timestamp: at(10), payload: { ...opened.payload, forked_from_id: ancestor } },
    ...(stamped ? [marker(parent, 11)] : []),
    ...[...turn, counted].map((record) => ({ ...record, timestamp: at(11) })),
    ...(stamped ? [marker(fork, 12)] : []),
    codexUser("Another.", 13),
  ]);
  await utimes(file, 1000, 1000);
  await utimes(child, 2000, 2000);
  const state = {};
  const opts = { sources: ["codex"], catalog: false };
  const output = (rows) => [parent, fork].map((id) => rows.find((row) => row.id === id)?.tokens.output ?? 0);

  const direct = await readSession(file, "codex");
  assert.equal(direct.turns.at(-1).usage.output, 7, "a direct read still previews its final record");
  const directFork = await readSession(child, "codex");
  assert.equal(directFork.turns.reduce((sum, turn) => sum + (turn.usage?.output ?? 0), 0), 0, "direct fork matching can use the preview");
  const legacy = {
    ...READERS.codex,
    read: (locator, cursor, options) => READERS.codex.read(locator, cursor, { ...options, [REQUIRE_NEWLINE]: false }),
  };
  assert.deepEqual(output(await parseHome(dir, { ...opts, state, readers: { codex: legacy } })), [prior + 7, 0]);
  assert.deepEqual(output(await parseHome(dir, { ...opts, state })), [prior, 7], "a saved preview match is recomputed");
  assert.deepEqual(output(await parseHome(dir, { ...opts, state })), [prior, 7]);
  assert.deepEqual(output(await parseHome(dir, { ...opts, threads: 2 })), [prior, 7]);
  await appendFile(file, "\n");
  await utimes(file, 1000, 1000);
  assert.deepEqual(output(await parseHome(dir, { ...opts, state })), [prior + 7, 0]);
  assert.deepEqual(output(await parseHome(dir, opts)), [prior + 7, 0]);
});

test("a read with dropsCursor: the same sessions, no copy of its state", async (t) => {
  const { file } = await unfinished(t);
  const options = { turns: false, totals: true };
  const { result: dropped, clones } = await clonesIn(() => claude.read({ file }, undefined, { ...options, ...dropping }));
  assert.equal(clones, 0);
  const { result: whole } = await clonesIn(() => claude.read({ file }, undefined, options));
  assert.deepEqual(dropped.sessions, whole.sessions);
  assert.equal(dropped.read, whole.read);
  assert.equal(whole.cursor.offset, dropped.cursor.offset, "the cursor's offset is before the last line either way");
  // readSession drops its cursor too.
  const { result: session, clones: sessionClones } = await clonesIn(() => readSession(file, "claude-code"));
  assert.equal(sessionClones, 0, "readSession copies no read's state");
  assert.deepEqual(session.turns.at(-1).usage, { input: 4, output: 7, cacheRead: 0, cacheWrite: 0 }, "the last line is read");
});
