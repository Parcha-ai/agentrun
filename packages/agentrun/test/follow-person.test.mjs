// `runs timeline --follow` on a terminal: one line per row for a person, the run's own text unable to drive the
// terminal; piped, the pages as the server sent them. followTimeline runs in this process against a stream it is handed.
import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { followTimeline, rowLine, waitRun } from "../lib/follow.mjs";

const ESC = "\u001b";

/** One server-sent event. */
const sse = (event, data, id) => `event: ${event}\ndata: ${JSON.stringify(data)}\n${id === undefined ? "" : `id: ${id}\n`}\n`;

/** A client whose every timeline request answers the next of `streams` as an event stream, and whose read of the run
 *  (GET /runs/r1) answers `run`, each read counted in `reads`; `out` is what it printed. */
function clientOf(streams, isTTY, run = { run_id: "r1", status: "working", pending: null }) {
  const out = [];
  const err = [];
  const asked = [];
  const reads = [];
  return {
    out,
    err,
    asked,
    reads,
    fetch: async (path, init) => {
      if (!path.includes("/timeline")) {
        reads.push(path);
        return new Response(JSON.stringify(typeof run === "function" ? run() : run), { status: 200, headers: { "content-type": "application/json" } });
      }
      asked.push(init.headers["last-event-id"]);
      const body = streams.shift();
      assert.ok(body !== undefined, "no request past the streams it was given");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    refused: () => assert.fail("nothing is refused here"),
    unreachable: (error) => error,
    io: { stdout: { isTTY, write: (text) => (out.push(String(text)), true) }, stderr: { isTTY: false, write: (text) => (err.push(String(text)), true) } },
  };
}

const row = (fields) => ({
  timestamp: "2026-11-28T12:34:56.789Z",
  created_at: "2026-11-28T12:34:56.789Z",
  summary: null,
  agent_label: null,
  tool_name: null,
  tool_use_id: null,
  tool_status: null,
  tool_input_preview: null,
  tool_result_preview: null,
  tool_result_size_bytes: null,
  text: null,
  ...fields,
});

const page = (fields) => ({ run_id: "r1", status: "working", state: "working", reset: false, rows: [], drop: [], next_after: 0, unchanged: false, has_more: false, final: false, cost: { usd: null, basis: "unpriced" }, ...fields });

const call = row({ id: "a", seq: 1, kind: "tool_use", tool_name: "bash", tool_input_preview: "ls -la" });
const said = row({ id: "b", seq: 2, kind: "text_block", summary: `Done.${ESC}[2J${ESC}]0;owned\u0007\nnext line ‮evil‬`, text: "ignored when there is a summary" });
const result = row({ id: "c", seq: 3, kind: "tool_result", tool_name: "bash", tool_status: null, tool_result_preview: "total 0" });
const usage = row({ id: "d", seq: 4, kind: "usage", summary: "model calls", usage: { usd: 0.01234, requests: 2 }, agent_label: "researcher" });

test("on a terminal each row prints once as a line, again only when it changes; the status when it changes, and on the final page with its cost; a reconnect and a reset print nothing twice", async () => {
  const first = sse("rows", page({ reset: true, rows: [call, said, result] }), "1") + sse("end", { reason: "reconnect" });
  const second =
    sse("rows", page({ reset: true, rows: [call, said, { ...result, tool_status: "failed" }] }), "2") +
    sse("rows", page({ status: "input_required", state: "waiting", rows: [usage] }), "3") +
    sse("rows", page({ status: "completed", state: "idle", rows: [] }), "4") +
    sse("rows", page({ status: "completed", state: "idle", final: true, rows: [], cost: { usd: 0.5, basis: "charge" } }), "5") +
    sse("end", { reason: "terminal" });
  const client = clientOf([first, second], true);
  const code = await followTimeline(client, "/runs/r1/timeline");
  assert.equal(code, 0, client.err.join(""));
  assert.deepEqual(client.asked, [undefined, "1"], "the reconnect resumed after the last event id");
  assert.deepEqual(client.out.join("").split("\n").slice(0, -1), [
    "12:34:56  tool_use  bash  ls -la",
    "12:34:56  text_block  Done. [2J ]0;owned next line evil",
    "12:34:56  tool_result  bash  total 0",
    "          run working",
    "12:34:56  tool_result  bash  failed  total 0",
    "12:34:56  [researcher]  usage  $0.0123  model calls",
    "          run input_required",
    "          run completed",
    "          run completed, $0.5000 (charge)",
  ]);
  assert.ok(!client.out.join("").includes(ESC) && !client.out.join("").includes("‮"), "no escape or bidi override reaches the terminal");
});

test("an upper-bound cost reads as at most, on a usage row and on the final page", async () => {
  assert.equal(rowLine(row({ id: "h", seq: 8, kind: "usage", summary: "model calls", usage: { usd: 0.25, requests: 1, upper_bound: true } })), "12:34:56  usage  at most $0.2500  model calls");
  const stream = sse("rows", page({ status: "completed", final: true, cost: { usd: 0.25, basis: "charge", upper_bound: true } }), "1") + sse("end", { reason: "terminal" });
  const client = clientOf([stream], true);
  assert.equal(await followTimeline(client, "/runs/r1/timeline"), 0);
  assert.equal(client.out.join(""), "          run completed, at most $0.2500 (charge)\n");
});

test("a line is cut at its limit with an ellipsis; a row with no time, summary or text still prints its kind", () => {
  // The joiners are part of the text (Persian, joined emoji); a zero-width space, a direction mark and a tag are not.
  const joined = "\u0645\u06cc\u200c\u0631\u0648\u0645 \u{1f469}\u200d\u{1f4bb}";
  assert.equal(rowLine(row({ id: "j", seq: 9, kind: "final_answer", summary: `${joined} a\u200bb\u200ec\u{e0041}d` })), `12:34:56  final_answer  ${joined} a b c d`);
  const long = rowLine(row({ id: "e", seq: 5, kind: "final_answer", summary: "x".repeat(500) }));
  assert.equal(long.length, 200);
  assert.ok(long.startsWith("12:34:56  final_answer  xxx") && long.endsWith("…"), long);
  assert.equal(rowLine({ id: "f", seq: 6, kind: "waiting" }), "--:--:--  waiting");
  assert.equal(rowLine(row({ id: "g", seq: 7, kind: "thinking", text: "Let me look." })), "12:34:56  thinking  Let me look.", "the text when there is no summary");
});

test("piped, --follow prints each page as the server sent it, one line of JSON each", async () => {
  const pages = [page({ reset: true, rows: [call, said] }), page({ status: "completed", final: true, rows: [result] })];
  const stream = sse("rows", pages[0], "1") + sse("rows", pages[1], "2") + sse("end", { reason: "terminal" });
  const client = clientOf([stream], false);
  assert.equal(await followTimeline(client, "/runs/r1/timeline"), 0);
  assert.deepEqual(client.out.join("").trim().split("\n").map((line) => JSON.parse(line)), pages);
});

// The hosted server's two pauses a person ends: the workspace out of credits (pending kind balance, which ends by
// itself once the workspace is funded) and the run's own spend cap (pending kind budget, raised with raise-cap). The
// open-source server has no balance pause: a run that never pauses so reads no banner.
const BALANCE = { kind: "balance", workspace_id: "ws_test", said: "The workspace is out of credits.", next_action: { type: "person", url: "https://console.example.com/billing", description: "Add credits to the workspace" } };
const BUDGET = { kind: "budget", cap_usd: 0.05, spent_usd: 0.05, suggested_cap_usd: 0.2, console_url: "https://console.example.com/runs/r1" };
const BANNER = "Workspace out of credits — run paused.";
const count = (text, part) => text.split(part).length - 1;

test("--follow on a run paused for funds says so once, with where to add them, stays attached through a dropped connection, and goes on once the run resumes", async () => {
  const first = sse("rows", page({ reset: true, rows: [call] }), "1") + sse("rows", page({ status: "input_required", state: "waiting" }), "2");
  const second =
    sse("rows", page({ status: "input_required", state: "waiting" }), "3") +
    sse("rows", page({ status: "working", rows: [said] }), "4") +
    sse("rows", page({ status: "completed", state: "idle", final: true, rows: [result], cost: { usd: 0.5, basis: "charge" } }), "5") +
    sse("end", { reason: "terminal" });
  let paused = true;
  const client = clientOf([first, second], true, () => (paused ? { run_id: "r1", status: "input_required", pending: BALANCE } : { run_id: "r1", status: "completed", pending: null }));
  const code = await followTimeline(client, "/runs/r1/timeline?after=0");
  paused = false;
  const err = client.err.join("");
  assert.equal(code, 0, err);
  assert.deepEqual(client.asked, [undefined, "2"], "the dropped connection resumed after the last event id");
  assert.equal(count(err, BANNER), 1, `the banner once, not again at the reconnect: ${err}`);
  assert.match(err, /Add funds: https:\/\/console\.example\.com\/billing \(Add credits to the workspace\)/);
  assert.match(err, /Run r1 resumes automatically once the workspace is funded/);
  assert.match(err, /Run r1 resumed\./, "its resume is said");
  assert.ok(client.out.join("").includes("12:34:56  tool_result  bash  total 0"), "the rows after the pause still print");
});

test("--follow on a run paused at its spend cap says what it spent of which cap, the suggested cap and the raise-cap command; piped too, the pages unchanged on stdout", async () => {
  const pages = [page({ status: "input_required", state: "waiting" }), page({ status: "working", rows: [said] }), page({ status: "completed", final: true })];
  const stream = pages.map((one, i) => sse("rows", one, `${i + 1}`)).join("") + sse("end", { reason: "terminal" });
  const client = clientOf([stream], false, { run_id: "r1", status: "input_required", pending: BUDGET });
  assert.equal(await followTimeline(client, "/runs/r1/timeline"), 0);
  assert.deepEqual(client.out.join("").trim().split("\n").map((line) => JSON.parse(line)), pages);
  const err = client.err.join("");
  assert.match(err, /Run r1 is paused at its spend cap: \$0\.05 spent of its \$0\.05 cap\./, err);
  assert.match(err, /agentrun runs raise-cap r1 --max-cost-usd 0\.2/);
  assert.match(err, /https:\/\/console\.example\.com\/runs\/r1/);
  assert.doesNotMatch(err, /out of credits/);
});

test("a run that waits on a question under --follow reads no pause banner: the open-source server's runs never pause for funds", async () => {
  const stream = sse("rows", page({ status: "input_required", state: "waiting" }), "1") + sse("rows", page({ status: "completed", final: true }), "2") + sse("end", { reason: "terminal" });
  const client = clientOf([stream], true, { run_id: "r1", status: "input_required", pending: { kind: "question", question: "Which region?" } });
  assert.equal(await followTimeline(client, "/runs/r1/timeline"), 0);
  assert.equal(client.err.join(""), "");
});

/** Lets the promises and the I/O callbacks in flight run (setImmediate is not mocked). */
const turns = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** Moves the mocked clock `ms` on, 250 ms at a time, letting what each step wakes run; stops early once `done()`. */
async function advance(ms, done) {
  for (let at = 0; at < ms && !done(); at += 250) {
    await turns();
    mock.timers.tick(250);
  }
  await turns();
}

test("--follow stays attached through a 2-minute pause for funds, kept alive by the stream's keepalives, then streams the rest", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  t.after(() => mock.timers.reset());
  let push;
  const body = new ReadableStream({ start: (controller) => (push = (text) => controller.enqueue(new TextEncoder().encode(text))) });
  const client = clientOf([], true, { run_id: "r1", status: "input_required", pending: BALANCE });
  client.fetch = async (path, init) => {
    if (!path.includes("/timeline")) return new Response(JSON.stringify({ run_id: "r1", status: "input_required", pending: BALANCE }), { status: 200, headers: { "content-type": "application/json" } });
    client.asked.push(init.headers["last-event-id"]);
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  let done = false;
  const following = followTimeline(client, "/runs/r1/timeline").finally(() => (done = true));
  push(sse("rows", page({ status: "input_required", state: "waiting" }), "1"));
  for (let second = 0; second < 120; second += 15) {
    await advance(15_000, () => done);
    push(":\n\n");
  }
  assert.equal(done, false, `still attached after 2 minutes: ${client.err.join("")}`);
  assert.deepEqual(client.asked, [undefined], "one connection, never dropped");
  assert.equal(count(client.err.join(""), BANNER), 1);
  push(sse("rows", page({ status: "working", rows: [said] }), "2") + sse("rows", page({ status: "completed", final: true }), "3") + sse("end", { reason: "terminal" }));
  await advance(1_000, () => done);
  assert.equal(await following, 0);
  assert.match(client.err.join(""), /Run r1 resumed\./);
});

test("runs wait on a run paused for funds says so once and keeps waiting through a 2-minute pause, reading the timeline all along, then ends with the run", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  t.after(() => mock.timers.reset());
  let phase = "paused";
  const timelineReads = [];
  const out = [];
  const err = [];
  const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const client = {
    io: { stdout: { isTTY: false, write: (text) => (out.push(String(text)), true) }, stderr: { isTTY: false, write: (text) => (err.push(String(text)), true) } },
    print: (value) => out.push(JSON.stringify(value)),
    refused: () => assert.fail("nothing is refused here"),
    unreachable: (error) => error,
    fetch: async (path) => {
      if (path.includes("/timeline")) {
        timelineReads.push(path);
        if (phase === "paused") return json(page({ status: "input_required", state: "waiting", next_after: 2, unchanged: timelineReads.length > 1, poll_after_ms: 1000 }));
        return json(page({ status: "completed", state: "idle", final: true, next_after: 3, rows: [said] }));
      }
      return json(phase === "paused" ? { run_id: "r1", status: "input_required", pending: BALANCE } : { run_id: "r1", status: "completed", pending: null, result: { final_answer: "42" } });
    },
  };
  let done = false;
  const waiting = waitRun(client, "r1", undefined).finally(() => (done = true));
  await advance(120_000, () => done);
  assert.equal(done, false, `still waiting after 2 minutes paused: ${err.join("")}`);
  assert.ok(timelineReads.length > 10, `it kept reading the timeline (${timelineReads.length} reads)`);
  assert.equal(count(err.join(""), BANNER), 1, err.join(""));
  assert.match(err.join(""), /Add funds: https:\/\/console\.example\.com\/billing/);
  phase = "funded";
  await advance(60_000, () => done);
  assert.equal(await waiting, 0, err.join(""));
  assert.match(err.join(""), /Run r1 resumed\./);
  assert.deepEqual(JSON.parse(out.at(-1)).status, "completed");
});

for (const [kept, words] of [
  [120000, "(the model got 120,000 of 340,000 characters)"],
  [0, "(too long for the model: 340,000 characters, not given)"],
]) {
  test("a long tool result ends with " + words, () => {
    const line = rowLine({ kind: "tool_result", tool_result_preview: "x".repeat(500), tool_result_cut: { kept, whole: 340000 } });
    assert.ok(line.endsWith(" " + words), line);
  });
}
