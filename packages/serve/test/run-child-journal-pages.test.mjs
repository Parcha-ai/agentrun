// A run's process reads its journal through the channel to the runner, a page at a time. A page is a count of records, so
// its bytes grow with what the records hold: a long run's resume read its whole journal back in pages of 500 and one page
// came to more than the channel's frame, which failed the run for good. Here every page crosses the real channel: a page
// past half the frame is read again with fewer records until it fits, each record is read exactly once, in order, the
// shrink is logged once a run. One record larger than the frame (or an unpaged read of one) crosses in pieces the run's
// process pulls (big-reads.ts), so a resume reads it back; only one past what a read may carry fails, naming its size.
// A record grows past the frame with no large write of its own: a document is read as its base and every change since,
// so one changed a little at a time comes back whole.
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { Channel, FrameTooLarge } = await import("../dist/runner/run-channel.js");
const { registerRunErrors } = await import("../dist/runner/run-errors.js");
const { pageCapOf, storeCall } = await import("../dist/runner/run-child-host.js");
const { journalReaderOf } = await import("../dist/runner/big-reads.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const FRAME = 64 * 1024;
// Records of uneven sizes, so a page's end lands at no round count, and one past half the frame that still crosses alone.
const sizeOf = (i) => (i === 137 ? 40 * 1024 : 200 + ((i * 137) % 1800));

async function claimed(t, runId = "run-1") {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
  return { store, claim, journal: store.journal(claim) };
}

/** The runner's side and the run's process's side of one channel, the runner answering `store` as a claim's runner does. */
function channelOf(t, store, claim, held = {}) {
  registerRunErrors();
  const [a, b] = duplexPair();
  const runner = new Channel(a, { maxFrame: FRAME });
  const child = new Channel(b, { maxFrame: FRAME });
  const lines = [];
  const log = (line) => void lines.push(line);
  const bound = { claim, agentId: "agent-1", revisionId: "rev-1" };
  const pages = pageCapOf(runner.maxFrame, claim.runId, log, held);
  // What the store was asked, read by read, with the limit each read asked.
  const reads = [];
  const counted = { ...store, readJournal: (runId) => {
    const journal = store.readJournal(runId);
    return new Proxy(journal, { get: (target, key) => (typeof target[key] === "function" && /^scan|^commitsAfter$/.test(String(key)) ? (...args) => (reads.push([key, args[1]]), target[key](...args)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  } };
  runner.expose("store", (method, args) => storeCall(counted, method, args, bound, log, pages));
  t.after(() => {
    pages.close?.();
    runner.close();
    child.close();
  });
  return { runner, child, lines, reads };
}

/** The run's journal as its process reads it (run-child.ts): every read one call to the runner, its answer read whole. */
const readerOf = (child, runId) => journalReaderOf(runId, (read, args) => child.call("store", "readJournal", [runId, read, args]));

/** Every entry of the root conversation, as the run's process reads them at a resume: pages of 500 until no cursor. */
async function readAll(child, runId) {
  const reads = readerOf(child, runId);
  const ids = [];
  let pages = 0;
  for (let cursor; ; ) {
    const page = await reads.scanEntries({ conversationId: ROOT, order: "ascending" }, 500, cursor);
    pages++;
    ids.push(...page.items.map((entry) => entry.data.mark));
    if (page.next === undefined) return { ids, pages };
    cursor = page.next;
  }
}

test("a page of a run's journal past half the channel's frame is read again in fewer records until it fits: every record once, in order, the shrink logged once", async (t) => {
  const { store, claim, journal } = await claimed(t);
  const count = 300;
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  for (let i = 0; i < count; i++) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "message", data: { mark: i, pad: "x".repeat(sizeOf(i)) } } });
  }
  await commitWrites(journal, writes, context);
  const { child, runner, lines, reads } = channelOf(t, store, claim);

  // Twice, as a resume and a takeover each read it whole: the second read is logged no more.
  for (const pass of ["first", "second"]) {
    const { ids, pages } = await readAll(child, claim.runId);
    assert.deepEqual(ids, Array.from({ length: count }, (_, i) => i), `${pass} read: every record once, in order, none skipped across a shorter page`);
    assert.ok(pages > 1, `${pass} read: the journal came back over more than one page`);
  }
  // A page starts near the last that fit, never at the caller's 500 again after its first cut: the store is asked a
  // whole page once.
  const scans = reads.filter(([read]) => read === "scanEntries").map(([, limit]) => limit);
  assert.equal(scans.filter((limit) => limit === 500).length, 1, `one read of a whole page: ${JSON.stringify(scans)}`);
  assert.equal(runner.closed, false);
  const shrunk = lines.filter((line) => line.includes("a page of its journal"));
  assert.equal(shrunk.length, 1, `logged once a run: ${JSON.stringify(lines)}`);
  assert.match(shrunk[0], /^run run-1: a page of its journal \(scanEntries\) of 500 records was \d+ bytes, past the 32768 a page may hold; read again as pages of \d+ \(logged once a run\)$/);
});

test("a run's commits read after a seq are kept within the channel's frame the same way, each commit once", async (t) => {
  const { store, claim, journal } = await claimed(t);
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  const count = 120;
  for (let i = 0; i < count; i++) {
    await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "message", data: { mark: i, pad: "y".repeat(sizeOf(i)) } } }], context);
  }
  const { child, lines } = channelOf(t, store, claim);
  const marks = [];
  for (let after = 0; ; ) {
    const page = await child.call("store", "readJournal", [claim.runId, "commitsAfter", [after, 500]]);
    marks.push(...page.commits.flatMap((commit) => commit.entries.map((entry) => entry.data.mark)));
    if (page.next === undefined) break;
    after = page.next;
  }
  assert.deepEqual(marks, Array.from({ length: count }, (_, i) => i), "every commit once, in order");
  assert.equal(lines.filter((line) => line.includes("(commitsAfter) of 500 records")).length, 1);
});

test("a resume reads back a record larger than the channel's frame, in pieces: every record once, in order, and the channel goes on", async (t) => {
  const { store, claim, journal } = await claimed(t);
  const big = "z".repeat(3 * FRAME + 1024);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  const ids = [];
  for (let i = 0; i < 40; i++) {
    const id = await journal.mintId();
    ids.push(id);
    writes.push({ type: "entry", value: { id, conversationId: ROOT, kind: "message", data: { mark: i, pad: i === 17 ? big : "s".repeat(sizeOf(i)) } } });
  }
  await commitWrites(journal, writes, context);
  const { child, runner } = channelOf(t, store, claim);
  const { ids: marks } = await readAll(child, claim.runId);
  assert.deepEqual(marks, Array.from({ length: 40 }, (_, i) => i), "every record once, in order, the big one among them");
  // The record itself, as the loop rebuilds its conversation from it: every byte.
  const reads = readerOf(child, claim.runId);
  let found;
  for (let cursor; found === undefined; ) {
    const page = await reads.scanEntries({ conversationId: ROOT, order: "ascending" }, 500, cursor);
    found = page.items.find((item) => item.data.mark === 17);
    if (page.next === undefined) break;
    cursor = page.next;
  }
  assert.equal(found?.data.pad, big, "the big record's whole body");
  // An unpaged read of it crosses the same way.
  const stored = await reads.entry(ids[17]);
  assert.equal(stored?.entry.data.pad, big, "entry() of the big record, whole");
  assert.equal(runner.closed, false);
  const first = await reads.scanEntries({ conversationId: ROOT, order: "ascending" }, 1);
  assert.deepEqual(first.items.map((e) => e.data.mark), [0], "a read after it is answered");
});

test("one record past what a read may carry fails its read in words naming its size, and the channel goes on", async (t) => {
  const { store, claim, journal } = await claimed(t);
  const id = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id, conversationId: ROOT, kind: "message", data: { mark: 0, pad: "z".repeat(8 * FRAME) } } },
  ], context);
  const { child, runner } = channelOf(t, store, claim, { max: 4 * FRAME });
  const reads = readerOf(child, claim.runId);
  await assert.rejects(reads.entry(id), (error) => error instanceof FrameTooLarge && /^one record of \d+ bytes is larger than the 262144 a read may carry$/.test(error.message), "names the one record and the cap");
  assert.equal(runner.closed, false);
  assert.equal((await reads.conversation(ROOT))?.id, ROOT, "a read after it is answered");
});

test("a document changed a little at a time reads back past the channel's frame: its commits, each with its whole value", async (t) => {
  const { store, claim, journal } = await claimed(t);
  const doc = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "document.create", record: { id: doc, kind: "test.notes", scope: { kind: "conversation", conversationId: ROOT }, history: "rewindable", fork: "asOf" }, content: { kind: "base", version: 1, value: { text: "start" } } },
  ], context);
  const piece = "y".repeat(FRAME / 4);
  const changes = 12;
  for (let i = 0; i < changes; i++) {
    // Each change a quarter of the frame: every write crosses the channel on its own.
    await commitWrites(journal, [{ type: "document.change", id: doc, content: { kind: "delta", version: 1, ops: [["a", ["text"], piece]] } }], context);
  }
  const { child, runner } = channelOf(t, store, claim);
  const reads = readerOf(child, claim.runId);
  const lengths = [];
  for (let after = 0; ; ) {
    const page = await reads.commitsAfter(after, 500);
    lengths.push(...page.commits.flatMap((commit) => commit.documents.map((one) => one.value.text.length)));
    if (page.next === undefined) break;
    after = page.next;
  }
  assert.deepEqual(lengths, Array.from({ length: changes + 1 }, (_, i) => "start".length + i * piece.length), "each commit's whole value, the last three times the frame");
  assert.equal(runner.closed, false);
});
