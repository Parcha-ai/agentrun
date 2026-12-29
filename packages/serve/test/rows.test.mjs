// The change log behind the timeline cursor, on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChangeClock, RowLog } from "../dist/rows.js";

const row = (id, summary = id, kind = "text_block") => ({ id, timestamp: "2026-10-16T00:00:00.000Z", created_at: "2026-10-16T00:00:00.000Z", kind, summary, agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, text: null });

test("after=N answers the current version of each row changed after N, and the ids dropped after it; 0 resets", () => {
  const log = new RowLog(new ChangeClock());
  log.setState("working/working");
  log.sync([row("a"), row("live")]);
  const first = log.page(0, 100);
  assert.equal(first.reset, true);
  assert.deepEqual(first.rows.map((r) => [r.id, r.seq]), [["a", 0], ["live", 1]]);
  log.sync([row("a", "a changed"), row("b")]);
  const second = log.page(first.next_after, 100);
  assert.equal(second.reset, false);
  assert.deepEqual(second.rows.map((r) => [r.id, r.seq, r.summary]), [["a", 0, "a changed"], ["b", 2, "b"]]);
  assert.deepEqual(second.drop, ["live"]);
  assert.ok(second.next_after > first.next_after);
  const end = log.page(second.next_after, 100);
  assert.deepEqual([end.unchanged, end.rows, end.drop], [true, [], []]);
  log.setState("completed/idle");
  assert.equal(log.page(second.next_after, 100).unchanged, false, "a status change is a change");
});

test("a row id that comes back after a drop is served under a new id and seq, so one id never names two seqs", () => {
  const log = new RowLog(new ChangeClock());
  log.sync([row("x"), row("0:live:text_block")]);
  const before = log.page(0, 100).next_after;
  log.sync([row("x")]);
  log.sync([row("x"), row("y"), row("0:live:text_block", "again")]);
  assert.deepEqual(log.rows().map((r) => [r.id, r.seq]), [["x", 0], ["y", 2], ["0:live:text_block~2", 3]]);
  const page = log.page(before, 100);
  assert.deepEqual(page.drop, ["0:live:text_block"]);
  assert.deepEqual(page.rows.map((r) => r.id), ["y", "0:live:text_block~2"]);
  assert.equal(page.rows.filter((r) => page.drop.includes(r.id)).length, 0, "no id is both dropped and sent in one page, so drop-then-upsert and upsert-then-drop agree");
});

test("a page stops at the limit with has_more, and the next one from its cursor has the rest; a cursor below this process resets", () => {
  const log = new RowLog(new ChangeClock());
  log.sync(["a", "b", "c", "d", "e"].map((id) => row(id)));
  const one = log.page(0, 2);
  assert.deepEqual([one.rows.map((r) => r.id), one.has_more], [["a", "b"], true]);
  const two = log.page(one.next_after, 2);
  assert.deepEqual([two.rows.map((r) => r.id), two.has_more, two.reset], [["c", "d"], true, false]);
  const three = log.page(two.next_after, 2);
  assert.deepEqual([three.rows.map((r) => r.id), three.has_more], [["e"], false]);
  assert.equal(log.page(1, 2).reset, true);
  assert.equal(log.page(Date.now() * 1000 - 10 ** 9, 2).reset, true);
});

test("a cursor another server handed out resets, though it falls inside this server's own numbers", () => {
  // Two servers on one store, both up, read the same run: each numbers the changes it saw.
  const [one, two] = [new ChangeClock(1), new ChangeClock(2)].map((clock) => new RowLog(clock));
  one.sync([row("a")]);
  two.sync([row("a"), row("b"), row("c")]);
  one.sync([row("a"), row("b")]);
  const cursor = one.page(0, 100).next_after;
  two.sync([row("a"), row("b"), row("c"), row("d")]);
  assert.ok(two.base < cursor && cursor < two.last, "the cursor is inside the other server's range");
  const page = two.page(cursor, 100);
  assert.deepEqual([page.reset, page.rows.map((r) => r.id)], [true, ["a", "b", "c", "d"]], "every row, none skipped");
  assert.equal(two.page(page.next_after, 100).unchanged, true, "its own cursor is read as before");
});

test("change numbers stay microseconds since 1970, below the bits a client may keep its own count in", () => {
  const before = Date.now() * 1000;
  const log = new RowLog(new ChangeClock(4095));
  log.sync([row("a")]);
  assert.ok(log.last < 2 ** 51 && Math.abs(log.last - before) < 60 * 10 ** 6, `${log.last} against ${before}`);
});

test("a row `keep` names stays served when the rows no longer hold it; any other missing row is dropped", () => {
  const log = new RowLog(new ChangeClock());
  const row = (id, summary) => ({ id, kind: "user_message", summary, timestamp: "2026-01-01T00:00:00.000Z" });
  log.sync([row("0:1", "one"), row("0:live", "working"), row("0:2", "two")]);
  // A snapshot of a compacted conversation: only the newest row, and the live one ended.
  log.sync([row("0:2", "two")], (id) => id !== "0:live");
  assert.deepEqual(log.rows().map((r) => r.id), ["0:1", "0:2"], "the committed row stays, in its place; the live one is gone");
});

test("the usage row is the timeline's last row: a row served after it, or its own change, moves it to the end", () => {
  const log = new RowLog(new ChangeClock());
  const usage = (summary) => row("1:usage", summary, "usage");
  log.sync([row("u", "You: hi", "user_message"), usage("Cost so far: $0.0001 over 1 model request")]);
  const first = log.page(0, 100);
  log.sync([row("u", "You: hi", "user_message"), row("t", "Wrote a file", "tool_use"), usage("Cost so far: $0.0001 over 1 model request")]);
  assert.deepEqual(log.rows().map((r) => r.id), ["u", "t", "1:usage"], "a row after it: it moves to the end, as it was");
  assert.deepEqual(log.page(first.next_after, 100).rows.map((r) => r.id), ["t", "1:usage"], "its move is a change: a cursor sees its new seq");
  log.sync([row("u", "You: hi", "user_message"), row("t", "Wrote a file", "tool_use"), row("r", "Wrote a file: ok", "tool_result"), usage("Cost so far: $0.0002 over 2 model requests")]);
  assert.deepEqual(log.rows().map((r) => r.id), ["u", "t", "r", "1:usage"]);
  const last = log.rows().at(-1).seq;
  assert.equal(log.sync(log.rows()), false, "nothing new: nothing moves");
  assert.equal(log.rows().at(-1).seq, last);
});

test("the served order is the order the rows come in: a row that now comes after rows first served after it (the learning row after a feedback round or a follow-up) moves after them, so the live log and a fresh read agree", () => {
  const usage = (summary) => row("1:usage", summary, "usage");
  const learned = (summary) => row("learning", summary, "learning");
  const job = [row("1:15", "You: What is six times seven?", "user_message"), row("1:21", "Job answer.", "final_answer")];
  const round = [row("1:27:feedback", "You: Review: answer with the number alone.", "user_message"), row("1:29", "Looking back on this run.", "text_block")];
  const followUp = [row("1:50", "You: and eight times nine?", "user_message"), row("1:52", "72", "final_answer")];
  const ids = (log) => log.rows().map((r) => r.id);
  const fresh = (rows) => { const log = new RowLog(new ChangeClock()); log.sync(rows); return ids(log); };

  const log = new RowLog(new ChangeClock());
  const ended = [...job, usage("Cost: $0.01"), learned("Learned: answer as a number")];
  log.sync(ended);
  assert.deepEqual(ids(log), ["1:15", "1:21", "learning", "1:usage"]);
  const cursor = log.page(0, 100).next_after;

  // A grade's feedback round: its rows come after the job's, and its look-back changes the learning row, which the
  // view adds after every row of the run.
  const graded = [...job, ...round, usage("Cost: $0.02"), learned("Learned: what the reviewer said")];
  log.sync(graded);
  assert.deepEqual(ids(log), ["1:15", "1:21", "1:27:feedback", "1:29", "learning", "1:usage"], "the round's rows, then what it learned");
  assert.deepEqual(ids(log), fresh(graded), "the live log reads as a fresh read of the same rows");
  const page = log.page(cursor, 100);
  assert.deepEqual(page.rows.map((r) => r.id), ["1:27:feedback", "1:29", "learning", "1:usage"], "its move is a change: a cursor sees its new seq");
  assert.ok(page.rows.find((r) => r.id === "learning").seq > page.rows.find((r) => r.id === "1:29").seq);

  // A person's follow-up on the ended run: its rows come before the learning row too, even when the row did not change.
  const followed = [...job, ...round, ...followUp, usage("Cost: $0.03"), learned("Learned: what the reviewer said")];
  log.sync(followed);
  assert.deepEqual(ids(log), ["1:15", "1:21", "1:27:feedback", "1:29", "1:50", "1:52", "learning", "1:usage"]);
  assert.deepEqual(ids(log), fresh(followed));
  assert.equal(log.sync(followed), false, "in order: nothing moves again");
});

test("a full read's re-render of a big run with nothing changed since does no writes: 5,000 rows synced again take no change number and leave every row as it was", () => {
  const clock = new ChangeClock();
  const log = new RowLog(clock);
  const rows = Array.from({ length: 5_000 }, (_, i) => row(`1:${i}`, `step ${i}`));
  log.sync(rows);
  const [changes, last, served] = [clock.current, log.last, log.rows()];
  for (let i = 0; i < 5; i++) assert.equal(log.sync(rows), false, "nothing changed");
  // Each write takes a change number (a row added, changed or dropped): none was taken, and the log's last change stands.
  assert.deepEqual([clock.current - changes, log.last - last], [0, 0], "no writes");
  assert.deepEqual(log.rows(), served, "every row as it was");
  assert.equal(log.page(last, 10).unchanged, true, "a reader at the last change sees nothing new");
});

test("preparing a long diff yields before applying it and keeps cursor, drops and byte accounting intact", async () => {
  const rows = Array.from({ length: 20_000 }, (_, n) => row(String(n)));
  const log = new RowLog(new ChangeClock());
  log.sync([row("gone"), row("0", "old")]);
  const cursor = log.last;
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const prepared = await RowLog.prepare(rows);
  assert.ok(yielded);
  assert.equal(log.last, cursor);
  assert.ok(prepared.apply(log));
  assert.deepEqual(log.page(cursor, rows.length + 1).drop, ["gone"]);
  const bytes = log.bytes;
  assert.equal(log.sync(rows), false);
  assert.equal(log.bytes, bytes);
  assert.equal(prepared.apply(log), false);
});

test("the first timeline page copies rows before publication and numbers a reused build for each log", async () => {
  let copies = 0;
  const rows = [row("a"), row("b"), row("usage", "total", "usage")].map((item) => ({
    ...item,
    get summary() { copies++; return item.summary; },
  }));
  const prepared = await RowLog.prepare(rows, true);
  const first = new RowLog(new ChangeClock());
  const before = copies;
  prepared.apply(first);
  assert.equal(copies, before, "publishing a fresh log reads no summary again");
  assert.deepEqual(first.rows().map((r) => [r.id, r.seq]), [["a", 0], ["b", 1], ["usage", 2]]);
  const second = new RowLog(new ChangeClock());
  second.sync([row("earlier")]);
  prepared.apply(second);
  assert.deepEqual(second.rows().map((r) => [r.id, r.seq]), [["a", 1], ["b", 2], ["usage", 3]]);
  assert.equal(first.rows()[0].seq, 0);
});

test("a first poll overtaken by another build or containing repeated ids matches synchronous publication", async () => {
  const rows = [row("a"), row("a", "updated"), row("b"), row("c")];
  for (const earlier of [[], [row("b"), row("gone")]]) {
    const prepared = await RowLog.prepare(rows, true);
    const log = new RowLog(new ChangeClock());
    const expected = new RowLog(new ChangeClock());
    for (const one of [log, expected]) one.sync(earlier);
    prepared.apply(log);
    expected.sync(rows);
    assert.deepEqual(log.rows(), expected.rows());
    assert.equal(log.bytes, expected.bytes);
  }
});
