// A run's timeline never takes the server's heap: readers of one run share one build of its rows at a time, and the logs
// the reader keeps between reads are held to a budget. A production server ended out of memory (heap 500 MiB to its 1.9 GiB
// limit in 49 s) while a long run's timeline was read for 13.8 s: each reader built every row of the run for itself, and
// every run read since the start kept its log for the process's life.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ChangeClock, RowLog } from "../dist/rows.js";
import { runTimelines } from "../dist/run-reads-over-store.js";

const row = (id, text) => ({ id, kind: "message", agent_label: null, summary: text.slice(0, 40), text });
const working = { status: "working", state: "working", cost: null, poll_after_ms: 1000 };

/** A reader whose builds wait until released, counting how many began and how many run at once. */
function gated(rowsOf) {
  const counts = { began: 0, open: 0, most: 0 };
  const waiting = [];
  const reader = runTimelines({
    context: BACKGROUND_CONTEXT,
    pollMs: 5,
    runView: async () => working,
    timelineRows: (_store, runId) => {
      counts.began++;
      counts.open++;
      counts.most = Math.max(counts.most, counts.open);
      return new Promise((resolve) => waiting.push(() => (counts.open--, resolve(rowsOf(runId)))));
    },
  });
  const release = async () => {
    while (waiting.length === 0) await new Promise((resolve) => setImmediate(resolve));
    waiting.shift()();
  };
  return { reader, counts, release };
}

test("readers of one run share its builds: one at a time, and every reader that came during one shares the next", async () => {
  const { reader, counts, release } = gated(() => [row("e1", "a"), row("e2", "b")]);
  // The first reader's build begins; the four whose views were read before it began share the next one.
  const first = Array.from({ length: 5 }, () => reader.page({}, "run-1", 0, 0, 100));
  await release();
  while (counts.began < 2) await new Promise((resolve) => setImmediate(resolve));
  // Five more arrive while that next build is under way: their views were read after it began, so they share the one after.
  const more = Array.from({ length: 5 }, () => reader.page({}, "run-1", 0, 0, 100));
  await release();
  await release();
  const pages = await Promise.all([...first, ...more]);
  assert.equal(counts.most, 1, "never two builds of the run at once");
  assert.equal(counts.began, 3, `ten readers, ${counts.began} builds`);
  for (const page of pages) assert.deepEqual(page.rows.map((one) => one.id), ["e1", "e2"]);
});

test("another run's build is its own, and a reader after the builds ended builds again", async () => {
  const { reader, counts, release } = gated((runId) => [row(`${runId}-e1`, "a")]);
  const one = reader.page({}, "run-1", 0, 0, 100);
  const two = reader.page({}, "run-2", 0, 0, 100);
  await release();
  await release();
  assert.deepEqual((await one).rows.map((r) => r.id), ["run-1-e1"]);
  assert.deepEqual((await two).rows.map((r) => r.id), ["run-2-e1"]);
  assert.equal(counts.most, 2, "two runs build side by side");
  const later = reader.page({}, "run-1", 0, 0, 100);
  await release();
  await later;
  assert.equal(counts.began, 3);
});

test("a build that throws fails the readers sharing it, and the next reader builds again", async () => {
  let fail = true;
  const reader = runTimelines({
    context: BACKGROUND_CONTEXT,
    runView: async () => working,
    timelineRows: async () => {
      if (fail) throw new Error("store gone");
      return [row("e1", "a")];
    },
  });
  await assert.rejects(reader.page({}, "run-1", 0, 0, 100), /store gone/);
  fail = false;
  assert.deepEqual((await reader.page({}, "run-1", 0, 0, 100)).rows.map((r) => r.id), ["e1"]);
});

test("the logs kept between reads stay within their budget, the one just read always kept; a reader of one let go gets every row again, reset", async () => {
  const big = "x".repeat(4_000);
  const reader = runTimelines({ context: BACKGROUND_CONTEXT, logsBudget: 10_000, runView: async () => working, timelineRows: async (_store, runId) => [row(`${runId}-1`, big), row(`${runId}-2`, big)] });
  const first = await reader.page({}, "run-a", 0, 0, 100);
  assert.equal(first.reset, true);
  assert.equal((await reader.page({}, "run-a", first.next_after, 0, 100)).unchanged, true, "kept: nothing changed since");
  await reader.page({}, "run-b", 0, 0, 100);
  assert.deepEqual(reader.kept.logs, 1, "run-a's log went for run-b's");
  assert.ok(reader.kept.bytes <= 10_000, `${reader.kept.bytes} characters kept`);
  const again = await reader.page({}, "run-a", first.next_after, 0, 100);
  assert.equal(again.reset, true, "a cursor from the log let go answers every row with reset");
  assert.deepEqual(again.rows.map((r) => r.id), ["run-a-1", "run-a-2"]);

  // One run whose rows alone pass the budget is still kept while it is the one read: its reader's cursor holds.
  const huge = runTimelines({ context: BACKGROUND_CONTEXT, logsBudget: 1_000, runView: async () => working, timelineRows: async () => [row("h1", big)] });
  const page = await huge.page({}, "run-h", 0, 0, 100);
  assert.equal((await huge.page({}, "run-h", page.next_after, 0, 100)).unchanged, true);
});

test("a row log keeps a digest of each row, not a second copy of its words, and counts what its rows hold", () => {
  const log = new RowLog(new ChangeClock());
  const words = "y".repeat(100_000);
  log.sync([row("e1", words)]);
  assert.ok(log.bytes >= 100_000 && log.bytes < 101_000, `${log.bytes}`);
  log.sync([row("e1", "short")]);
  assert.ok(log.bytes < 1_000, `a changed row's count is its new one: ${log.bytes}`);
  assert.equal(log.sync([row("e1", "short")]), false, "the same row again is no change");
  const page = log.page(0, 10);
  assert.equal(page.rows[0].text, "short");
});

test("a cursor from before a log was made resets, even from this process", () => {
  const clock = new ChangeClock();
  const earlier = new RowLog(clock);
  earlier.sync([row("e1", "a")]);
  const cursor = earlier.page(0, 10).next_after;
  const later = new RowLog(clock);
  later.sync([row("e1", "a")]);
  assert.equal(later.page(cursor, 10).reset, true);
  assert.equal(later.page(later.page(0, 10).next_after, 10).reset, false);
});

test("a reader whose view lands between one build's end and the start of the next joins that next build, never a third beside it", async () => {
  for (let delay = 0; delay < 24; delay++) {
    const { reader, counts, release } = gated(() => [row("e1", "a")]);
    // A build under way, and a reader whose view was read before it began, waiting for the next one.
    const first = reader.page({}, "run-1", 0, 0, 100);
    while (counts.began < 1) await new Promise((resolve) => setImmediate(resolve));
    const second = reader.page({}, "run-1", 0, 0, 100);
    await Promise.resolve();
    // A third reader whose view resolves `delay` microtasks after the first build ends.
    await release();
    let ticks = delay;
    while (ticks-- > 0) await Promise.resolve();
    const third = reader.page({}, "run-1", 0, 0, 100);
    let settled = false;
    const all = Promise.all([first, second, third]).finally(() => (settled = true));
    while (!settled) {
      if (counts.open > 0) await release();
      else await new Promise((resolve) => setImmediate(resolve));
    }
    await all;
    assert.equal(counts.most, 1, `two builds at once with the third reader ${delay} microtasks after the first build ended`);
  }
});

test("a page that waits on its run's requests in flight while another run's read lets its log go still hands a cursor the next page keeps", async () => {
  const big = "x".repeat(4_000);
  let hold;
  const reader = runTimelines({
    context: BACKGROUND_CONTEXT,
    logsBudget: 10_000,
    runView: async () => working,
    timelineRows: async (_store, runId) => [row(`${runId}-1`, big), row(`${runId}-2`, big)],
    inFlight: async (_store, runId) => {
      if (runId === "run-a" && hold) await hold;
      return [];
    },
  });
  // run-a's log is made, then its next page waits on its in-flight read while run-b's read lets run-a's log go.
  const made = await reader.page({}, "run-a", 0, 0, 100);
  let free;
  hold = new Promise((resolve) => (free = resolve));
  const waiting = reader.page({}, "run-a", made.next_after, 0, 100);
  await new Promise((resolve) => setImmediate(resolve));
  await reader.page({}, "run-b", 0, 0, 100);
  free();
  hold = undefined;
  const page = await waiting;
  const next = await reader.page({}, "run-a", page.next_after, 0, 100);
  assert.equal(next.reset, false, "the cursor the waiting page handed is the kept log's");
  assert.equal(next.unchanged, true);
});
