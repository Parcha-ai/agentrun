// `runs message --wait` and `runs wait --message` against a server that takes a follow-up (202) but goes on answering
// the ended run, its old answer final, for its first reads after it, before the follow-up's turn starts: each prints the
// new turn's answer, never the old one. Also the turn that waits on a person, --timeout, and `runs wait` and
// `runs message` without the new flags, as they were.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { cli, keptEnv } from "./support.mjs";

const ENV = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key" };
const MESSAGE_ID = "cont_7f3a";

const row = (id, seq, kind, summary) => ({
  id, seq, kind, summary, timestamp: "2026-11-28T12:00:00.000Z", created_at: "2026-11-28T12:00:00.000Z", agent_label: null,
  tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, text: summary,
});

/** The run as the server holds it at a moment: its rows (each with `at`, the change that wrote it), its cursor, status. */
const view = (cursor, rows, fields) => ({ cursor, rows, state: "idle", final: false, pending: null, answer: null, ...fields });

/** A run that completed with the old answer, then took a follow-up whose turn answers anew. `newId` is the follow-up's
 *  row id. */
function answered(newId) {
  const old = [row("0:e1", 1, "user_message", "You: What is the answer?"), row("0:e2", 2, "final_answer", "Old answer."), row("0:e3", 3, "usage", "model calls")].map((r) => ({ ...r, at: 5 }));
  const theirs = { ...row(newId, 4, "user_message", "You: And again?"), at: 15 };
  return [
    view(10, old, { status: "completed", final: true, answer: "Old answer." }),
    view(20, [...old, theirs], { status: "working", state: "working" }),
    view(30, [...old, theirs, { ...row("0:e10", 5, "final_answer", "New answer."), at: 25 }, { ...row("0:e11", 6, "usage", "model calls"), at: 25 }], { status: "completed", final: true, answer: "New answer." }),
  ];
}

/** A run that asked its person a question, then took their answer, whose turn asks another. */
function asking() {
  const old = [row("0:e1", 1, "user_message", "You: Ask me which region."), row("0:e2", 2, "tool_use", "ask_person")].map((r) => ({ ...r, at: 5 }));
  const theirs = { ...row("0:e9", 3, "user_message", "You: Europe"), at: 15 };
  const waiting = { state: "waiting", status: "input_required" };
  return [
    view(10, old, { ...waiting, pending: { kind: "question", question: "Which region?" } }),
    view(20, [...old, theirs], { status: "working", state: "working" }),
    view(30, [...old, theirs, { ...row("0:e10", 4, "tool_use", "ask_person"), at: 25 }], { ...waiting, pending: { kind: "question", question: "Which country?" } }),
  ];
}

/** A loopback server holding `views`: before a message it answers the first; after the message's 202, its first `stale`
 *  timeline reads still answer the first (the first of them all over again, `reset: true`, when `reset`), then each
 *  read the next view, the last one kept: a `stale` of 0 answers the second view at the first read, one below 0 a view
 *  further each. A view's `read` is what else the run's read holds. `restart`: the server restarted after the 202, so its first read starts over and every place is numbered
 *  anew, below the places it answered before (where its usage row had moved far down). `replayed`: the message went
 *  before this command (an Idempotency-Key retried), so every read answers as after it, and the POST answers the first
 *  202 with `idempotent-replayed: true`. `requests` lists what was asked. */
async function hosted(t, views, { stale = 3, reset = false, restart = false, replayed = false } = {}) {
  const requests = [];
  let sent = replayed;
  let reads = 0;
  const now = () => (sent ? views[Math.max(replayed ? 1 : 0, Math.min(reads - stale, views.length - 1))] : views[0]);
  // Before a restart, the places run far past the rows: the run's usage row moved to the end many times.
  const placed = (r) => (restart && reads === 0 ? { ...r, seq: r.seq + 100 } : r);
  const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    const url = new URL(req.url.slice(prefix.length + 3), "http://host");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method === "POST" && url.pathname === "/runs/r1/messages") {
      sent = true;
      return void req.resume().on("end", () => res.writeHead(202, { "content-type": "application/json", ...(replayed ? { "idempotent-replayed": "true" } : {}) }).end(JSON.stringify({ run_id: "r1", message_id: MESSAGE_ID, mode: "follow_up", status: "completed", state: "idle", poll_after_ms: 1000 })));
    }
    if (url.pathname === "/runs/r1/timeline") {
      if (sent && (!replayed || requests.some((r) => r.startsWith("POST")))) reads += 1;
      const at = now();
      const after = Number(url.searchParams.get("after") ?? "0");
      const all = after === 0 || after > at.cursor || ((reset || restart) && sent && reads === 1);
      const rows = at.rows.filter((r) => all || r.at > after).map(({ at: _, ...r }) => placed(r));
      return void json(res, 200, { run_id: "r1", status: at.status, state: at.state, reset: all, rows, drop: [], next_after: at.cursor, unchanged: !all && rows.length === 0, has_more: false, final: at.final, cost: { usd: null, basis: "unpriced" }, poll_after_ms: 10 });
    }
    if (url.pathname === "/runs/r1") {
      const at = now();
      return void json(res, 200, { run_id: "r1", status: at.status, state: at.state, result: at.answer === null ? null : { final_answer: at.answer }, pending: at.pending, ...at.read });
    }
    json(res, 404, { error: { code: "not_found" } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, requests };
}

const run = (base, ...args) => cli(ENV, [...args, "--base-url", base], { timeout: 30_000 });
const printed = (result) => {
  assert.equal(result.out.trim().split("\n").length, 1, `one JSON document: ${result.out}`);
  return result.json();
};

test("runs message --wait reads the timeline first, sends the message, then prints the new turn's answer, never the old one the server goes on answering", { timeout: 60_000 }, async (t) => {
  // Stale reads after the 202; the same with the first of them starting over (`reset`); and none, the message's turn
  // already ended at the first read (a server that runs the turn at once), its row carrying another id.
  for (const options of [{}, { reset: true }, { stale: -5 }]) {
    const server = await hosted(t, answered("0:e9"), options);
    const waited = await run(server.base, "runs", "message", "r1", "--content", "And again?", "--wait", "--timeout", "10");
    assert.equal(waited.code, 0, waited.err);
    const got = printed(waited);
    assert.deepEqual([got.status, got.result.final_answer], ["completed", "New answer."], JSON.stringify(options));
    assert.equal(waited.err, "");
    assert.deepEqual(server.requests.slice(0, 2), ["GET /runs/r1/timeline?after=0&wait_ms=0", "POST /runs/r1/messages"], "the timeline read before the message is sent");
    const reads = server.requests.slice(2).filter((r) => r.startsWith("GET /runs/r1/timeline")).length;
    assert.ok(options.stale === undefined ? reads >= 4 : reads === 1, `it read past the stale answers, and no further: ${server.requests.join(", ")}`);
  }
});

test("runs wait --message waits for that message's turn: right after runs message, it prints the new answer where runs wait alone prints the old", { timeout: 60_000 }, async (t) => {
  const plain = await hosted(t, answered("0:e9"));
  assert.equal((await run(plain.base, "runs", "message", "r1", "--content", "And again?")).code, 0);
  const early = await run(plain.base, "runs", "wait", "r1");
  assert.equal(early.code, 0, early.err);
  assert.equal(printed(early).result.final_answer, "Old answer.", "runs wait alone ends on the ended run, as it did");

  const server = await hosted(t, answered("0:e9"));
  const sent = await run(server.base, "runs", "message", "r1", "--content", "And again?");
  assert.deepEqual([sent.code, sent.json().message_id], [0, MESSAGE_ID], "without --wait, runs message prints the server's answer");
  assert.deepEqual(server.requests, ["POST /runs/r1/messages"], "and reads nothing else");
  const waited = await run(server.base, "runs", "wait", "r1", "--message", MESSAGE_ID);
  assert.equal(waited.code, 0, waited.err);
  assert.deepEqual([printed(waited).status, printed(waited).result.final_answer], ["completed", "New answer."]);
});

test("runs wait --message: a row that carries the message's id is its turn, an ended one too; with no such row, a run already working waits for the turn it is on", { timeout: 60_000 }, async (t) => {
  // The turn already ended when the wait starts: its row names the message, so it is that turn, printed at once.
  const named = await hosted(t, answered(`0:${MESSAGE_ID}`), { stale: -5 });
  assert.equal((await run(named.base, "runs", "message", "r1", "--content", "And again?")).code, 0);
  const done = await run(named.base, "runs", "wait", "r1", "--message", MESSAGE_ID, "--timeout", "5");
  assert.equal(done.code, 0, done.err);
  assert.equal(printed(done).result.final_answer, "New answer.");

  // The run is on the message's turn when the wait starts (its row names another id): the turn it is on.
  const working = await hosted(t, answered("0:e9"), { stale: 0 });
  assert.equal((await run(working.base, "runs", "message", "r1", "--content", "And again?")).code, 0);
  const went = await run(working.base, "runs", "wait", "r1", "--message", MESSAGE_ID, "--timeout", "5");
  assert.equal(went.code, 0, went.err);
  assert.equal(printed(went).result.final_answer, "New answer.");

  // The run ended when the wait starts and no row names the message: the wait is for the next message's turn, and
  // --timeout ends it, the run printed as it is.
  const ended = await hosted(t, answered("0:e9"), { stale: -5 });
  assert.equal((await run(ended.base, "runs", "message", "r1", "--content", "And again?")).code, 0);
  const late = await run(ended.base, "runs", "wait", "r1", "--message", "another", "--timeout", "1");
  assert.equal(late.code, 1, late.err);
  assert.match(late.err, /^Run r1 is still completed after 1 s; it goes on: wait again with `agentrun runs wait r1 --message another`\.\n$/);
});

test("a turn that waits on a person: runs message --wait and runs wait --message exit 8 with the new question, never the one the message answered", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, asking());
  const waited = await run(server.base, "runs", "message", "r1", "--content", "Europe", "--wait");
  assert.equal(waited.code, 8, waited.err);
  assert.deepEqual([printed(waited).status, printed(waited).pending.question], ["input_required", "Which country?"]);
  assert.equal(waited.err, "Run r1 asked a question: answer it with `agentrun runs message r1 --content TEXT`, then `agentrun runs wait r1`.\n");

  const again = await hosted(t, asking());
  assert.equal((await run(again.base, "runs", "message", "r1", "--content", "Europe")).code, 0);
  const asked = await run(again.base, "runs", "wait", "r1", "--message", MESSAGE_ID);
  assert.equal(asked.code, 8, asked.err);
  assert.equal(printed(asked).pending.question, "Which country?");
});

test("--timeout: a message whose turn never shows ends the wait on time, exit 1, the run as it is and how to wait again for that message", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { stale: Infinity });
  for (const args of [["runs", "message", "r1", "--content", "And again?", "--wait", "--timeout", "1"], ["runs", "wait", "r1", "--message", MESSAGE_ID, "--timeout", "1"]]) {
    const began = Date.now();
    const waited = await run(server.base, ...args);
    const took = Date.now() - began;
    assert.equal(waited.code, 1, waited.err);
    assert.ok(took < 3_500, `the wait ended about its timeout, not ${took} ms`);
    assert.equal(printed(waited).result.final_answer, "Old answer.", "the run as it is");
    // runs message --wait has what is left of --timeout once the message is sent, as runs start --wait has.
    assert.match(waited.err, /^Run r1 is still completed after [\d.]+ s; it goes on: wait again with `agentrun runs wait r1 --message cont_7f3a`\.\n$/);
  }
});

test("the flags: runs message --help and runs wait --help name them; --timeout goes with --wait, --message takes an id; a refused first read sends nothing", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"));
  const message = await run(server.base, "runs", "message", "--help");
  assert.match(message.out, /--wait +then wait for this message's turn/);
  assert.match(message.out, /--timeout SECONDS +with --wait: stop waiting after this long, exit 1/);
  assert.match((await run(server.base, "runs", "wait", "--help")).out, /--message MESSAGE_ID +wait for that message's turn/);
  assert.equal((await run(server.base, "runs", "message", "r1", "--content", "x", "--timeout", "1")).code, 2, "--timeout goes with --wait");
  assert.equal((await run(server.base, "runs", "wait", "r1", "--message", "")).code, 2, "an empty message id is refused");
  assert.deepEqual(server.requests, [], "nothing was sent");

  const missing = await run(server.base, "runs", "message", "r2", "--content", "x", "--wait");
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.err).error.code, "not_found");
  assert.deepEqual(server.requests, ["GET /runs/r2/timeline?after=0&wait_ms=0"], "the message is sent only once the timeline is read");
});

test("runs message --wait after a server restart: its places numbered anew below the mark, the message's row is told apart by its id", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { restart: true });
  const waited = await run(server.base, "runs", "message", "r1", "--content", "And again?", "--wait", "--timeout", "10");
  assert.equal(waited.code, 0, waited.err);
  assert.deepEqual([printed(waited).status, printed(waited).result.final_answer], ["completed", "New answer."]);
  assert.equal(waited.err, "");
});

test("runs message --wait retried under its Idempotency-Key: the replayed message, already on the timeline, is waited for as runs wait --message waits", { timeout: 60_000 }, async (t) => {
  // Its turn is going at the first read: the turn it is on is the message's, and its answer is printed.
  const going = await hosted(t, answered("0:e9"), { replayed: true, stale: 0 });
  const waited = await run(going.base, "runs", "message", "r1", "--content", "And again?", "--idempotency-key", "k-1", "--wait", "--timeout", "10");
  assert.equal(waited.code, 0, waited.err);
  assert.deepEqual([printed(waited).status, printed(waited).result.final_answer], ["completed", "New answer."]);
  assert.match(waited.err, /^The server answered this --idempotency-key with the message sent before \(Idempotent-Replayed\): waiting for its turn as `agentrun runs wait r1 --message` does\.\n$/);
  // Its turn already ended, on a server whose rows carry no message id: the gap runs wait --message has, ended by --timeout.
  const ended = await hosted(t, answered("0:e9"), { replayed: true, stale: -5 });
  const late = await run(ended.base, "runs", "message", "r1", "--content", "And again?", "--idempotency-key", "k-1", "--wait", "--timeout", "2");
  assert.equal(late.code, 1, late.err);
  assert.match(late.err, /wait again with `agentrun runs wait r1 --message cont_7f3a`/);
  // A row that carries the id is found though its turn ended.
  const carried = await hosted(t, answered(`0:${MESSAGE_ID}`), { replayed: true, stale: -5 });
  const found = await run(carried.base, "runs", "message", "r1", "--content", "And again?", "--idempotency-key", "k-1", "--wait", "--timeout", "10");
  assert.equal(found.code, 0, found.err);
  assert.equal(printed(found).result.final_answer, "New answer.");
});

/** A run a terminal keeps open between turns: it reads working and idle with the turn's answer as its result, takes a
 *  follow-up, works, and holds again with the new answer. With `quiet`, a server that serves no result between turns. */
function attached(newId, { quiet = false } = {}) {
  const old = [row("0:e1", 1, "user_message", "You: What is the answer?"), row("0:e2", 2, "final_answer", "Old answer.")].map((r) => ({ ...r, at: 5 }));
  const theirs = { ...row(newId, 3, "user_message", "You: And again?"), at: 15 };
  const idle = { status: "working", state: "idle" };
  return [
    view(10, old, { ...idle, answer: quiet ? null : "Old answer." }),
    view(20, [...old, theirs], { status: "working", state: "working" }),
    view(30, [...old, theirs, { ...row("0:e10", 4, "final_answer", "New answer."), at: 25 }], { ...idle, answer: quiet ? null : "New answer." }),
  ];
}

test("runs wait returns 0 with the answer of a turn that ended on a run a terminal keeps open, and says on stderr that the run stays open", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, attached("0:e9"));
  const waited = await run(server.base, "runs", "wait", "r1", "--timeout", "10");
  assert.equal(waited.code, 0, waited.err);
  const got = printed(waited);
  assert.deepEqual([got.status, got.state, got.result.final_answer], ["working", "idle", "Old answer."]);
  assert.match(waited.err, /ended its turn and stays open for its attached terminal/);
});

test("runs message --wait on a run a terminal keeps open waits for its own message's turn, never the held answer before it", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, attached("0:e9"));
  const waited = await run(server.base, "runs", "message", "r1", "--content", "And again?", "--wait", "--timeout", "10");
  assert.equal(waited.code, 0, waited.err);
  const got = printed(waited);
  assert.deepEqual([got.status, got.result.final_answer], ["working", "New answer."]);
  assert.match(waited.err, /stays open for its attached terminal/);
});

test("runs wait --message after that message's turn ended on a run a terminal keeps open returns its answer at once, though no row names the message", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, attached("0:e9"), { stale: -5 });
  assert.equal((await run(server.base, "runs", "message", "r1", "--content", "And again?")).code, 0);
  const waited = await run(server.base, "runs", "wait", "r1", "--message", MESSAGE_ID, "--timeout", "5");
  assert.equal(waited.code, 0, waited.err);
  assert.equal(printed(waited).result.final_answer, "New answer.");
});

test("a run that reads working and idle with a null result goes on waiting to the timeout, as it did", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, attached("0:e9", { quiet: true }));
  const waited = await run(server.base, "runs", "wait", "r1", "--timeout", "2");
  assert.equal(waited.code, 1, waited.err);
  assert.match(waited.err, /still working after 2 s/);
});

test("runs wait started while the run works on a client's new turn does not return the held answer before it", { timeout: 60_000 }, async (t) => {
  // The server's view once the next turn started: working and working, the result null again.
  const [, working] = attached("0:e9");
  const server = await hosted(t, [working, working, working], { stale: -5 });
  const waited = await run(server.base, "runs", "wait", "r1", "--timeout", "2");
  assert.equal(waited.code, 1, waited.err);
  assert.equal(waited.out.includes("Old answer."), false);
});

const RETRY = ["runs", "message", "r1", "--content", "And again?", "--idempotency-key", "k-1", "--wait", "--timeout"];
const REPLAY_LINE = "The server answered this --idempotency-key with the message sent before (Idempotent-Replayed): waiting for its turn as `agentrun runs wait r1 --message` does.\n";
/** The retried send against a server whose reads answer `views` from the first on, no row naming the message: its exit
 *  code, stdout and stderr past the replay's line, how long it took and what it asked. */
async function retried(t, views, seconds = "10") {
  const server = await hosted(t, [views[0], ...views], { replayed: true, stale: 0 });
  const began = Date.now();
  const done = await run(server.base, ...RETRY, seconds);
  assert.ok(done.err.startsWith(REPLAY_LINE), done.err);
  return { code: done.code, run: printed(done), err: done.err.slice(REPLAY_LINE.length), took: Date.now() - began, requests: server.requests };
}
const NAMED = { after_message_id: MESSAGE_ID };

test("a replayed message whose turn is over, no row naming it: the run's after_message_id names it, so the wait ends at once with the run's own exit code", { timeout: 60_000 }, async (t) => {
  const [old, , done] = answered("1:16");
  const ends = {
    ended: [{ ...done, read: NAMED }, 0],
    idle: [{ ...asking()[2], read: NAMED }, 8],
    stopped: [{ ...done, status: "input_required", final: false, answer: null, pending: { kind: "stopped" }, read: NAMED }, 8],
    failed: [{ ...done, status: "failed", answer: null, read: NAMED }, 1],
    cancelled: [{ ...done, status: "cancelled", answer: null, read: NAMED }, 1],
    // These take no message, so one that took this message is past its turn on a server that names none, too.
    "failed, no message named": [{ ...done, status: "failed", answer: null }, 1],
    "cancelled, no message named": [{ ...done, status: "cancelled", answer: null }, 1],
  };
  for (const [name, [end, code]] of Object.entries(ends)) {
    const got = await retried(t, [end]);
    assert.deepEqual([got.code, got.run.status], [code, end.status], `${name}: ${got.err}`);
    assert.doesNotMatch(got.err, /is still/, name);
    assert.ok(got.took < 6_000, `${name}: at once, not ${got.took} ms`);
    if (name === "ended") assert.deepEqual([got.run.result.final_answer, got.err], ["New answer.", ""]);
    if (name.endsWith("no message named")) assert.match(got.err, /cannot tell which answer is this message's/);
  }
  assert.equal(old.answer, "Old answer.");
});

test("a replayed message whose turn has not started or is going on is waited for: the ended run before it never counts", { timeout: 60_000 }, async (t) => {
  const [old, working, done] = answered("1:16");
  const after = [{ ...working, read: NAMED }, { ...done, read: NAMED }];
  const cases = { "going on": after };
  for (const before of [{}, { after_message_id: null }, { after_message_id: "cont_older" }]) cases[JSON.stringify(before)] = [{ ...old, read: before }, { ...old, read: before }, ...after];
  for (const [name, views] of Object.entries(cases)) {
    const got = await retried(t, views, "20");
    assert.deepEqual([got.code, got.run.result.final_answer], [0, "New answer."], `${name}: ${got.err}`);
    if (name !== "going on") assert.match(got.err, /does not say whether this message's turn is over/, name);
  }
});

test("a replayed message the server cannot place is never given an answer: a refused one exits 1, a later message's answer is said to be that, and with neither the wait says why it goes on", { timeout: 60_000 }, async (t) => {
  const [, , done] = answered("1:16");
  const refused = await retried(t, [{ ...done, read: { after_message_id: null, refused_messages: [{ message_id: MESSAGE_ID, reason: "stopped", refused_at: "2026-11-28T12:00:00.000Z" }] } }]);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /refused this message.*not its answer/);
  assert.ok(refused.took < 6_000);

  const named = { ...done, rows: done.rows.map((r) => (r.id === "1:16" ? { ...r, id: `1:${MESSAGE_ID}` } : r)), read: { after_message_id: "cont_later" } };
  const later = await retried(t, [named]);
  assert.equal(later.code, 0, later.err);
  assert.match(later.err, /cannot tell which answer is this message's/);

  const unknown = await retried(t, [{ ...done, read: { after_message_id: "cont_other" } }], "2");
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /does not say whether this message's turn is over[^]*is still completed after/);
  assert.equal(unknown.err.match(/does not say whether/g).length, 1, "said once");
});
