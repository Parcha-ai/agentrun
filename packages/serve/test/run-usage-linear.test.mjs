// A run's usage lines (run-usage.ts usageLinesOf) cost work in proportion to its journal and its claims, never to their
// product. A long run claimed many times has a line per attempt for each model and charger; reading every entry again for
// each line held the server's one thread for tens of seconds on such a run, and every other request waited behind it.
// The work is counted as reads of the entries' and claims' fields (deterministic, unlike a timer), and the lines are
// worked out by hand from how the journal is built.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptTags, usageLinesOf } from "../dist/run-usage.js";

/** Each field read of `value`, counted in `reads`. */
function counted(value, reads) {
  return new Proxy(value, {
    get(target, key, receiver) {
      reads.count += 1;
      return Reflect.get(target, key, receiver);
    },
  });
}

/** A run whose one turn was claimed `attempts` times (each claim the attempt after a lapsed lease). Each claim's part of the journal: `requests` model
 *  requests on one model, `calls` paid calls charged by one of `chargers` chargers (claim k's is `charger-<k mod
 *  chargers>`), and `chatter` other entries (the messages a long run writes, most of its journal). */
function claimedRun({ attempts, requests, calls, chargers, chatter }) {
  const entries = [];
  const rows = [];
  let id = 0;
  const e = (conversationId, kind, data) => entries.push({ id: String(++id), conversationId, kind, data });
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 });
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 });
  let modelTurn = 0;
  let paidTurn = 0;
  for (let k = 1; k <= attempts; k++) {
    rows.push({ runId: "run_1", epoch: 2 * k, turn: 1, attempt: k, cause: k === 1 ? null : "lease_lapse", cut: null, runner: "a", from: k === 1 ? "queued" : "running", journalFrom: id + 1, claimedAt: 1_000 * k });
    for (let n = 0; n < chatter; n++) e(1, "agentrun.message", { role: "assistant", text: `step ${n}` });
    for (let n = 0; n < requests; n++) {
      modelTurn += 1;
      e(7, "runner.request", { turn: modelTurn, model: "anthropic/claude-sonnet-5-5" });
      e(7, "runner.turn", { turn: modelTurn, usd: 0.01, bookedUsd: 0.01, tableUsd: 0.01, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, rule: "answered" });
    }
    for (let n = 0; n < calls; n++) {
      paidTurn += 1;
      e(9, "runner.request", { turn: paidTurn, model: "paid:monid:faux/person/enrich", paid: true, charged_by: `charger-${k % chargers}` });
      e(9, "runner.turn", { turn: paidTurn, usd: 0.05, bookedUsd: 0.05, rule: "answered" });
    }
  }
  return { entries, rows };
}

/** usageLinesOf over a claimed run, with its field reads per entry and claim. */
function readsOf(shape) {
  const { entries, rows } = claimedRun(shape);
  const reads = { count: 0 };
  const watched = entries.map((one) => counted(one, reads));
  const claims = rows.map((one) => counted(one, reads));
  const read = usageLinesOf(watched, undefined, new Map(), { rows: [], at: 0 }, claims, watched);
  return { ...read, perEntry: reads.count / (entries.length + rows.length) };
}

test("a run claimed 120 times with paid calls from 4 chargers: its lines read each entry and claim as often as a run claimed 12 times does, not once per line", () => {
  const shape = { attempts: 120, requests: 5, calls: 2, chargers: 4, chatter: 20 };
  const { lines, total, perEntry } = readsOf(shape);

  // Each claim: one tokens line (5 requests of 110 tokens, $0.05) and one tools line for its charger (2 calls, $0.10).
  const expected = [];
  for (let k = 1; k <= shape.attempts; k++) {
    expected.push(`tokens/anthropic/claude-sonnet-5-5/${k}/5/550/0.05`);
    expected.push(`tools/charger-${k % shape.chargers}/${k}/2/2/0.1`);
  }
  const said = (one) => `${one.meter}/${one.model ?? one.charged_by}/${one.attempt}/${one.meter === "tokens" ? one.requests : one.quantity}/${one.quantity}/${Math.round(one.usd * 1e6) / 1e6}`;
  assert.deepEqual(lines.map(said).sort(), expected.sort(), "a line per claim for its model and one for its charger");
  assert.ok(lines.every((one) => one.billable), "every claim's work is the task's");
  // 120 x (5 x $0.01 + 2 x $0.05)
  assert.equal(Math.round(total.usd * 1e6), 18_000_000, "the join of every charge");

  // The same run claimed 12 times: a tenth of the journal and of the lines. Work in proportion to the journal reads each
  // entry as often in both; work per line reads each about ten times as often in the longer one.
  const { lines: fewer, perEntry: base } = readsOf({ ...shape, attempts: 12 });
  assert.equal(fewer.length, 24);
  assert.ok(perEntry <= 1.25 * base, `${perEntry.toFixed(1)} field reads per entry and claim with ${lines.length} lines, against ${base.toFixed(1)} with ${fewer.length}: the work grows with lines x entries`);
});

test("a claim is found by the documented rule however the claims' first entries are ordered: the last claim (by epoch) at or below an entry, the last made at or before a time", () => {
  const row = (epoch, attempt, journalFrom, claimedAt, from = "running") => ({ runId: "run_1", epoch, turn: epoch, attempt, cause: null, cut: null, runner: "a", from, journalFrom, claimedAt });
  // Epoch 3's first entry (20) is below epoch 2's (50), and so is its claim time.
  const tags = attemptTags([row(3, 3, 20, 2_000), row(1, 1, 1, 1_000, "queued"), row(2, 2, 50, 5_000)]);
  assert.equal(tags.atEntry(10).attempt, 1, "only epoch 1 starts at or below 10");
  assert.equal(tags.atEntry(30).attempt, 3, "epochs 1 and 3 start at or below 30: the later epoch");
  assert.equal(tags.atEntry(60).attempt, 3, "all three start at or below 60: epoch 3 is the last");
  assert.equal(tags.atEntry(0).attempt, 1, "before every claim, the run's first claim (taken from queued)");
  assert.equal(tags.atTime(1_500).attempt, 1);
  assert.equal(tags.atTime(3_000).attempt, 3, "epochs 1 and 3 were made by 3000");
  assert.equal(tags.atTime(9_000).attempt, 3);
  assert.equal(tags.atEntry("not a number").attempt, 3, "an entry with no number: the last claim by epoch");
  // A turn worked again: epoch 4 took turn 7 over as its attempt 2, so what epoch 2 (its attempt 1) left unfinished is redone.
  const redo = attemptTags([{ ...row(2, 1, 1, 1_000, "queued"), turn: 7 }, { ...row(4, 2, 40, 2_000), turn: 7 }, { ...row(6, 1, 80, 3_000), turn: 8 }]);
  assert.deepEqual(redo.redoneAt(10), { attempt: 1, billable: false }, "epoch 4 redid its turn");
  assert.deepEqual(redo.redoneAt(50), { attempt: 2, billable: true }, "no claim redid turn 7 after epoch 4");
  assert.deepEqual(redo.redoneAt(90), { attempt: 1, billable: true }, "turn 8 was never worked again");
});

test("a browser charge outside the read whose ref two bookings name (a charge booked twice) counts its seconds once", () => {
  let id = 0;
  const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
  const charge = { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "s1", at: "2026-11-19T09:55:00.000Z", final: true };
  const booking = (turn) => [
    e(9, "runner.request", { turn, model: "paid:browser", paid: true, tool: "browser", charged_by: "browserbase", tag: "s1", ref: "browser:s1@2026-11-19T09:55:00.000Z/final" }),
    e(9, "runner.turn", { turn, usd: 0.01, bookedUsd: 0.01, rule: "answered" }),
  ];
  const keys = [e(1, "agentrun.session.key", { key: "harness", conversation: 7 }), e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 })];
  // The charge's record sits in a range the read leaves out; both bookings are in it.
  const left = [e(1, "agentrun.browser_charged", charge)];
  const job = [...keys, ...booking(1), ...booking(2)];
  const { lines } = usageLinesOf(job, undefined, new Map(), { rows: [], at: 0 }, [], [...keys, ...left, ...job.slice(2)]);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.deepEqual(browser.map((one) => one.quantity), [600], JSON.stringify(browser));
});
