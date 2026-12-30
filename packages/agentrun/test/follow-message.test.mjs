// `runs message --wait` and `runs wait --message` against a server that takes a follow-up (202) but goes on answering
// the ended run, its old answer final, for its first reads after it, before the follow-up's turn starts: each prints the
// new turn's answer, never the old one. Also the turn that waits on a person, --timeout, and `runs wait` and
// `runs message` without the new flags, as they were. A message the run refused, or a run that failed after it, ends both
// waits. And `runs message` against a server that refuses the message for
// now (`retryable: true`) or closes the connection before its answer: the same message is sent again, and taken once.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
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
 *  further each. A view's `read` is what else the run's read holds, or a function that says it at each read. `restart`: the server restarted after the 202, so its first read starts over and every place is numbered
 *  anew, below the places it answered before (where its usage row had moved far down). `replayed`: the message went
 *  before this command (an Idempotency-Key retried), so every read answers as after it, and the POST answers the first
 *  202 with `idempotent-replayed: true`. `answers`: what the first POSTs get in place of the 202, `{ status, body }` (a
 *  refusal, the message not taken), `{ drop: true }` (the message taken, then the connection closed with no answer) or
 *  `{ hold: true }` (taken, and never answered); a key whose message was taken is answered as a replay. `slow`: how long the
 *  first timeline read after the message waits for its answer, in ms. `runReads`: how many reads of the run are answered,
 *  each later one a 503. `requests` lists what was asked, `messages` each POST's key and
 *  body, `taken` the key of every message the run got. */
async function hosted(t, views, { stale = 3, reset = false, restart = false, replayed = false, answers = [], slow = 0, runReads = Infinity } = {}) {
  const requests = [];
  const messages = [];
  const taken = [];
  let sent = replayed;
  let reads = 0;
  const now = () => (sent ? views[Math.max(replayed ? 1 : 0, Math.min(reads - stale, views.length - 1))] : views[0]);
  // Before a restart, the places run far past the rows: the run's usage row moved to the end many times.
  const placed = (r) => (restart && reads === 0 ? { ...r, seq: r.seq + 100 } : r);
  const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createServer(async (req, res) => {
    if (!req.url.startsWith(`${prefix}/v2/`)) return void res.writeHead(404).end();
    const url = new URL(req.url.slice(prefix.length + 3), "http://host");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method === "POST" && url.pathname === "/runs/r1/messages") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      return void req.on("end", () => {
        const key = req.headers["idempotency-key"];
        const answer = answers[messages.length];
        messages.push({ key, body: Buffer.concat(chunks).toString("utf8") });
        if (answer?.status !== undefined) return void json(res, answer.status, answer.body);
        const again = replayed || (key !== undefined && taken.includes(key));
        if (!again) taken.push(key);
        sent = true;
        if (answer?.drop) return void req.socket.destroy();
        if (answer?.hold) return;
        res.writeHead(202, { "content-type": "application/json", ...(again ? { "idempotent-replayed": "true" } : {}) }).end(JSON.stringify({ run_id: "r1", message_id: MESSAGE_ID, mode: "follow_up", status: "completed", state: "idle", poll_after_ms: 1000 }));
      });
    }
    if (url.pathname === "/runs/r1/timeline") {
      if (sent && (!replayed || requests.some((r) => r.startsWith("POST")))) reads += 1;
      if (slow && reads === 1) await pause(slow);
      const at = now();
      const after = Number(url.searchParams.get("after") ?? "0");
      const all = after === 0 || after > at.cursor || ((reset || restart) && sent && reads === 1);
      const rows = at.rows.filter((r) => all || r.at > after).map(({ at: _, ...r }) => placed(r));
      return void json(res, 200, { run_id: "r1", status: at.status, state: at.state, reset: all, rows, drop: [], next_after: at.cursor, unchanged: !all && rows.length === 0, has_more: false, final: at.final, cost: { usd: null, basis: "unpriced" }, poll_after_ms: 10 });
    }
    if (url.pathname === "/runs/r1") {
      if (requests.filter((r) => r === "GET /runs/r1").length > runReads) return void json(res, 503, { error: { code: "unavailable", retryable: true } });
      const at = now();
      return void json(res, 200, { run_id: "r1", status: at.status, state: at.state, result: at.answer === null ? null : { final_answer: at.answer }, pending: at.pending, ...(typeof at.read === "function" ? at.read() : at.read) });
    }
    json(res, 404, { error: { code: "not_found" } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, requests, messages, taken };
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
const REASON = "The run was stopped before this message was taken, so it did not run. Send it again.";
const REFUSED_AT = "2026-11-28T12:00:10.000Z";
/** The run read's list of the messages it refused, each at `at`. */
const refusals = (ids, at = REFUSED_AT) => ({ refused_messages: ids.map((message_id) => ({ message_id, reason: REASON, refused_at: at })) });
const REFUSED_LINE = `Run r1 refused message ${MESSAGE_ID}: ${REASON} No answer to it is printed; \`agentrun runs get r1\` prints the run as it is.\n`;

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

test("a replayed message the server cannot place is never given an answer: a refused one exits 6 with its reason alone, a later message's answer is said to be that, and with neither the wait says why it goes on", { timeout: 60_000 }, async (t) => {
  const [, , done] = answered("1:16");
  const refusing = await hosted(t, Array(2).fill({ ...done, read: { after_message_id: null, ...refusals([MESSAGE_ID]) } }), { replayed: true, stale: 0 });
  const refused = await run(refusing.base, ...RETRY, "10");
  assert.deepEqual([refused.code, refused.out, refused.err], [6, "", REPLAY_LINE + REFUSED_LINE], "said as any refused message is");

  const named = { ...done, rows: done.rows.map((r) => (r.id === "1:16" ? { ...r, id: `1:${MESSAGE_ID}` } : r)), read: { after_message_id: "cont_later" } };
  const later = await retried(t, [named]);
  assert.equal(later.code, 0, later.err);
  assert.match(later.err, /cannot tell which answer is this message's/);

  const unknown = await retried(t, [{ ...done, read: { after_message_id: "cont_other" } }], "2");
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /does not say whether this message's turn is over[^]*is still completed after/);
  assert.equal(unknown.err.match(/does not say whether/g).length, 1, "said once");
});

const SEND_AND_WAIT = ["runs", "message", "r1", "--content", "And again?", "--wait", "--timeout"];
const WAIT_FOR_IT = ["runs", "wait", "r1", "--message", MESSAGE_ID, "--timeout"];
/** A run against each way to wait for one message: `runs message --wait`, and `runs wait --message` after a send. */
async function bothWaits(t, views, seconds = "10", options = {}) {
  const got = {};
  for (const [name, args] of Object.entries({ "message --wait": SEND_AND_WAIT, "wait --message": WAIT_FOR_IT })) {
    const server = await hosted(t, views, options);
    if (args === WAIT_FOR_IT) assert.equal((await run(server.base, ...SEND)).code, 0);
    const began = Date.now();
    const done = await run(server.base, ...args, seconds);
    got[name] = { code: done.code, out: done.out, err: done.err, took: Date.now() - began, sent: server.messages.length };
  }
  return got;
}
/** A time `ms` after this moment, by the clock the server's answers carry too. */
const fromNow = (ms) => new Date(Date.now() + ms).toISOString();

test("a message the run refused ends both waits at once: its reason on stderr, exit 6, no answer printed", { timeout: 60_000 }, async (t) => {
  const [old, working, done] = answered("0:e9");
  const other = { ...done, rows: old.rows, read: refusals([MESSAGE_ID]) };
  const cases = {
    "sent to an ended run": [old, { ...old, read: refusals([MESSAGE_ID]) }],
    "sent to a working run, which went on to its own answer": [{ ...working, rows: old.rows }, { ...working, rows: old.rows }, other],
    "sent to a run a terminal keeps open": [{ ...old, status: "working", final: false }, { ...old, status: "working", final: false, read: refusals([MESSAGE_ID]) }],
    "refused beside a later message's answer": [old, working, { ...done, read: { after_message_id: "cont_later", ...refusals([MESSAGE_ID]) } }],
  };
  await Promise.all(Object.entries(cases).map(async ([name, views]) => {
    for (const [wait, got] of Object.entries(await bothWaits(t, views, "10", { stale: 0 }))) {
      assert.deepEqual([got.code, got.out, got.err], [6, "", REFUSED_LINE], `${name}, ${wait}`);
      assert.ok(got.took < 6_000, `${name}, ${wait}: at once, not ${got.took} ms`);
    }
  }));
  // With nothing new on the timeline to say it, the run itself is read once in a few pages, not at each: a wait has few
  // reads a minute, and needs them to see the turn start.
  const server = await hosted(t, [old, { ...old, read: refusals([MESSAGE_ID]) }], { stale: 0 });
  assert.equal((await run(server.base, ...SEND_AND_WAIT, "10")).code, 6);
  const [, , ...reads] = server.requests.map((r) => (r.includes("/timeline") ? "page" : "run"));
  assert.deepEqual(reads, ["page", "page", "page", "page", "run", "run"]);
});

test("--timeout: a refusal first seen as the time is up ends both waits as one seen before it: its reason on stderr, exit 6, nothing printed; another message's refusal does not", { timeout: 60_000 }, async (t) => {
  const [old, working] = answered("0:e9");
  // The run works on, on another message's turn, so the wait does not read the run itself before its time is up.
  const busy = { ...working, rows: old.rows };
  const waits = (read, first = busy, options = {}) => bothWaits(t, [first, { ...first, read }], "5", { stale: 0, ...options });
  const [late, unread, other] = await Promise.all([
    waits(refusals([MESSAGE_ID])),
    // The one read that is answered lists the refusal, and none after it is, the last one at the time-out among them.
    waits(refusals([MESSAGE_ID]), old, { runReads: 1 }),
    waits(refusals(["cont_other"])),
  ]);
  for (const [name, both] of Object.entries({ "read at the time-out": late, "read before it, then no more": unread })) {
    for (const [wait, got] of Object.entries(both)) {
      assert.deepEqual([got.code, got.out, got.err], [6, "", REFUSED_LINE], `${name}, ${wait}`);
      assert.ok(got.took >= 4_900, `${name}, ${wait}: at the time-out, not after ${got.took} ms`);
    }
  }
  for (const [wait, got] of Object.entries(other)) {
    assert.deepEqual([got.code, JSON.parse(got.out).status], [1, "working"], wait);
    assert.match(got.err, /^Run r1 is still working after [\d.]+ s; it goes on: wait again with `agentrun runs wait r1 --message cont_7f3a`\.\n$/, wait);
  }
});

test("two messages, the first refused and the second answered: the wait for the second prints its answer as ever, the wait for the first says it was refused", { timeout: 60_000 }, async (t) => {
  const [old, working, done] = answered("0:e9");
  const ended = { ended_at: "2026-11-28T12:00:20.000Z" };
  const views = [old, working, { ...done, read: { ...ended, ...refusals(["cont_first"]) } }];
  for (const [wait, got] of Object.entries(await bothWaits(t, views))) {
    assert.deepEqual([got.code, JSON.parse(got.out).result.final_answer, got.err], [0, "New answer.", ""], wait);
  }
  const server = await hosted(t, [views[2], views[2]]);
  const first = await run(server.base, "runs", "wait", "r1", "--message", "cont_first", "--timeout", "10");
  assert.deepEqual([first.code, first.out], [6, ""], first.err);
  const plain = await run(server.base, "runs", "wait", "r1");
  assert.deepEqual([plain.code, printed(plain).result.final_answer, plain.err], [0, "New answer.", ""], "the answer is newer than the refusal: runs wait is as it was");
});

test("a run that already failed before the message still reads failed right after it: both waits go on to the new answer, and nothing is sent twice", { timeout: 90_000 }, async (t) => {
  const [old, working, done] = answered("0:e9");
  for (const status of ["failed", "cancelled"]) {
    // Its end is a moment old, or, on a server that gives no time, not said.
    for (const ended_at of [fromNow(-400), null]) {
      const before = { ...old, status, answer: null, read: { ended_at } };
      for (const [wait, got] of Object.entries(await bothWaits(t, [before, working, done], "30"))) {
        assert.deepEqual([got.code, got.out && JSON.parse(got.out).result.final_answer, got.sent], [0, "New answer.", 1], `${status} ${ended_at}, ${wait}: ${got.err}`);
      }
    }
  }
});

test("a run that failed or was cancelled after the message ends both waits, exit 1, though no row names the message", { timeout: 90_000 }, async (t) => {
  const [old, working] = answered("0:e9");
  const later = () => ({ ended_at: fromNow(30_000) });
  const starts = { "from completed": old, "from working": { ...working, rows: old.rows }, "from an earlier failure": { ...old, status: "failed", answer: null, read: { ended_at: "2026-11-28T12:00:00.000Z" } } };
  for (const status of ["failed", "cancelled"]) {
    // Its new turn's end put a row on the timeline, which names no message.
    const end = { ...old, status, answer: null, cursor: old.cursor + 1, rows: [...old.rows, { ...row("run:r1:end", old.cursor + 1, "error", "The turn did not run."), at: old.cursor + 1 }] };
    for (const [from, start] of Object.entries(starts)) {
      for (const [wait, got] of Object.entries(await bothWaits(t, [start, { ...end, read: later }], "10", { stale: 1 }))) {
        assert.deepEqual([got.code, JSON.parse(got.out).status], [1, status], `${from}, ${wait}: ${got.err}`);
        assert.doesNotMatch(got.err, /is still/, `${from}, ${wait}`);
        assert.ok(got.took < 6_000, `${from}, ${wait}: at once, not ${got.took} ms`);
      }
    }
  }
});

test("a run that failed after it took the message, before the wait's first read was answered, ends runs message --wait", { timeout: 60_000 }, async (t) => {
  const [old, working] = answered("0:e9");
  let end;
  // Its end is 1.5 s after the message, the first read's answer 3 s after it.
  const read = () => ({ ended_at: (end ??= fromNow(-1500)) });
  const server = await hosted(t, [{ ...working, rows: old.rows }, { ...old, status: "failed", answer: null, read }], { stale: 0, slow: 3000 });
  const done = await run(server.base, ...SEND_AND_WAIT, "15");
  assert.deepEqual([done.code, JSON.parse(done.out).status, server.messages.length], [1, "failed", 1], done.err);
  assert.doesNotMatch(done.err, /is still/);
});

test("a failed end that may be older than the message never ends the wait: it says so once and goes on to --timeout", { timeout: 60_000 }, async (t) => {
  const [old] = answered("0:e9");
  const failed = { ...old, status: "failed", answer: null, read: { ended_at: "2026-11-28T12:00:00.000Z" } };
  for (const [wait, got] of Object.entries(await bothWaits(t, [failed, failed], "2"))) {
    assert.equal(got.code, 1, wait);
    assert.match(got.err, /^Run r1 is failed, but the server does not say whether this message's turn is over[^\n]*\nRun r1 is still failed after [\d.]+ s; [^\n]*\n$/, wait);
  }
});

test("runs wait alone: a message refused after the run's answer is said on stderr with its reason, exit 6, the answer printed as ever", { timeout: 60_000 }, async (t) => {
  const [old] = answered("0:e9");
  const wait = async (read, view = old) => {
    const server = await hosted(t, [{ ...view, read }]);
    return run(server.base, "runs", "wait", "r1", "--timeout", "10");
  };
  const ended_at = "2026-11-28T12:00:05.000Z";
  const plain = await wait({ ended_at });
  assert.deepEqual([plain.code, plain.err], [0, ""]);
  const line = (id) => `Run r1 refused message ${id} after the answer printed here: ${REASON}\n`;
  for (const at of [REFUSED_AT, ended_at]) {
    const got = await wait({ ended_at, ...refusals([MESSAGE_ID, "cont_next"], at) });
    assert.deepEqual([got.code, got.err], [6, line(MESSAGE_ID) + line("cont_next")]);
    const { refused_messages: listed, ...rest } = printed(got);
    assert.deepEqual([rest, listed.length], [printed(plain), 2], "the run as it is");
  }
  // No refusal newer than the answer: as it was, whatever the server lists.
  for (const read of [{ ended_at, refused_messages: [] }, { ended_at, ...refusals([MESSAGE_ID], "2026-11-28T12:00:01.000Z") }, { ended_at: null, ...refusals([MESSAGE_ID]) }]) {
    const got = await wait(read);
    assert.deepEqual([got.code, got.err, printed(got).result.final_answer], [0, "", "Old answer."], JSON.stringify(read));
  }
  // A run that failed or waits on a person keeps its own exit code.
  const failed = await wait({ ended_at, ...refusals([MESSAGE_ID]) }, { ...old, status: "failed", answer: null });
  assert.deepEqual([failed.code, failed.err], [1, `Run r1 refused message ${MESSAGE_ID} once it ended: ${REASON}\n`]);
  const waiting = await wait({ ended_at: null, ...refusals([MESSAGE_ID]) }, { ...old, status: "input_required", final: false, answer: null, pending: { kind: "stopped" } });
  assert.equal(waiting.code, 8, waiting.err);
});

/** The refusal in the seconds after a turn ends, naming the wait before the message is sent again. */
const TURN_ENDING = (retryAfterMs) => ({ status: 503, body: { error: { code: "unavailable", message: "The run's turn is still ending. Send the message again in a moment.", retryable: true, retry_after_ms: retryAfterMs, details: { reason: "turn_ending" } } } });
/** Node's flag for a clock 100 times the wall's (FAST_CLOCK_SPEED), its first wait ending FAST_CLOCK_SUSPEND_MS late. */
const FAST_CLOCK = new URL("../../client/test/fast-clock-preload.mjs", import.meta.url).href;
const SEND = ["runs", "message", "r1", "--content", "And again?"];
const waitLines = (result) => result.err.split("\n").filter((line) => /sending it again in [\d.]+ s with the same Idempotency-Key\.$/.test(line));
/** Every POST carried one key and one body; that key. */
function oneMessage(server, tries) {
  assert.equal(server.messages.length, tries, "the tries sent");
  const [first] = server.messages;
  assert.ok(first.key, "a key was sent");
  assert.deepEqual(JSON.parse(first.body), { content: "And again?" });
  for (const message of server.messages) assert.deepEqual(message, first, "the same key and body each time");
  assert.deepEqual(server.taken, [first.key], "the run got one message");
  return first.key;
}

test("runs message refused twice as retryable, then taken: one message, the same key and body three times, a line on stderr per wait, exit 0", { timeout: 60_000 }, async (t) => {
  const inProgress = { status: 409, body: { error: { code: "idempotency_in_progress", message: "the first request with this Idempotency-Key is still in flight", retry_after_ms: 300 } } };
  const server = await hosted(t, answered("0:e9"), { answers: [TURN_ENDING(700), inProgress] });
  const sent = await run(server.base, ...SEND);
  assert.equal(sent.code, 0, sent.err);
  assert.equal(printed(sent).message_id, MESSAGE_ID, "stdout is the message's answer");
  assert.match(oneMessage(server, 3), /^[0-9a-f-]{36}$/, "a key made for the command");
  const lines = waitLines(sent);
  assert.equal(lines.length, 2, sent.err);
  assert.match(lines[0], /503 turn_ending.* 0\.7 s /, "why, and the wait the refusal names");
  assert.match(lines[1], /409 idempotency_in_progress.* 1 s /, "the backoff, over a shorter named wait");
});

test("runs message whose connection closed before the answer is sent again under the same key, and the run gets it once", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { answers: [{ drop: true }] });
  const sent = await run(server.base, ...SEND);
  assert.equal(sent.code, 0, sent.err);
  assert.equal(printed(sent).message_id, MESSAGE_ID);
  oneMessage(server, 2);
  assert.match(waitLines(sent)[0] ?? "", /connection closed before the server answered/, sent.err);
});

test("runs message refused without retryable: true is sent once and exits 1 with the server's error alone", { timeout: 60_000 }, async (t) => {
  const refusal = { status: 409, body: { error: { code: "not_continuable", message: "The run takes no message.", retryable: false, retry_after_ms: 100 } } };
  const server = await hosted(t, answered("0:e9"), { answers: [refusal] });
  const sent = await run(server.base, ...SEND);
  assert.equal(sent.code, 1, sent.err);
  assert.equal(server.messages.length, 1);
  assert.deepEqual(JSON.parse(sent.err), refusal.body, "nothing beside the refusal");
  assert.equal(sent.out, "");
});

test("runs message refused with a wait longer than the 120 s left is sent once: the refusal is printed at once, exit 1", { timeout: 60_000 }, async (t) => {
  const refusal = TURN_ENDING(121_000);
  const server = await hosted(t, answered("0:e9"), { answers: [refusal] });
  const began = Date.now();
  const sent = await run(server.base, ...SEND);
  assert.equal(sent.code, 1, sent.err);
  assert.ok(Date.now() - began < 10_000, "at once");
  assert.equal(server.messages.length, 1);
  assert.deepEqual(JSON.parse(sent.err), refusal.body, "nothing beside the refusal");
});

test("runs message --wait whose --timeout ends before the message's answer names the key it was sent under", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { answers: [{ hold: true }] });
  const sent = await run(server.base, ...SEND, "--wait", "--timeout", "1");
  assert.equal(sent.code, 1, sent.err);
  const key = oneMessage(server, 1);
  assert.match(sent.err, /^The server did not answer the message within [\d.]+ s; it may have taken it: look for it with `agentrun runs timeline r1`, or send it again with --idempotency-key \S+ so that the run gets it once\.\n$/);
  assert.ok(sent.err.includes(`--idempotency-key ${key} `), sent.err);
});

test("runs message whose wait ends past the 120 s (the process was suspended) sends nothing more: the refusal, exit 1", { timeout: 60_000 }, async (t) => {
  const refusal = TURN_ENDING(5_000);
  const server = await hosted(t, answered("0:e9"), { answers: [refusal] });
  const sent = await cli({ ...ENV, NODE_OPTIONS: `--import=${FAST_CLOCK}`, FAST_CLOCK_SPEED: "100", FAST_CLOCK_SUSPEND_MS: "200000" }, [...SEND, "--base-url", server.base], { timeout: 30_000 });
  assert.equal(sent.code, 1, sent.err);
  assert.equal(server.messages.length, 1, "no try was sent after the window ended");
  assert.equal(waitLines(sent).length, 1, sent.err);
  assert.ok(sent.err.includes("turn_ending"), sent.err);
});

test("runs message --idempotency-key sends that key on every try", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { answers: [TURN_ENDING(100)] });
  const sent = await run(server.base, ...SEND, "--idempotency-key", "k-given-1");
  assert.equal(sent.code, 0, sent.err);
  assert.equal(oneMessage(server, 2), "k-given-1");
});

test("runs message whose connection closed, then refused for good: the refusal, then that the run may have the message, and the key", { timeout: 60_000 }, async (t) => {
  const refusal = { status: 409, body: { error: { code: "not_continuable", message: "The run takes no message.", retryable: false } } };
  const server = await hosted(t, answered("0:e9"), { answers: [{ drop: true }, refusal] });
  const sent = await run(server.base, ...SEND);
  assert.equal(sent.code, 1, sent.err);
  const key = oneMessage(server, 2);
  const lines = sent.err.trim().split("\n");
  assert.match(lines.at(-1), /the run may have the message already/, sent.err);
  assert.ok(lines.at(-1).includes(`--idempotency-key ${key}`), sent.err);
  assert.ok(sent.err.includes("not_continuable"), sent.err);
});

test("runs message makes no key for a message a trigger's firing keys, nor for one that asks what an earlier one became", { timeout: 60_000 }, async (t) => {
  for (const body of [{ content: "Go on.", trigger_firing: { trigger_id: "trg_1", firing_id: "fir_1" } }, { content: "Go on.", expect_mode: "steer", resolve_only: true }]) {
    const server = await hosted(t, answered("0:e9"), { answers: [TURN_ENDING(100)] });
    const sent = await run(server.base, "runs", "message", "r1", "--body", JSON.stringify(body));
    assert.equal(sent.code, 0, sent.err);
    assert.equal(server.messages.length, 2, "sent again all the same");
    for (const message of server.messages) assert.deepEqual({ key: message.key, body: JSON.parse(message.body) }, { key: undefined, body });
    assert.match(sent.err, /sending it again in [\d.]+ s with the same body\.$/m);
  }
});

test("runs message --wait sends a refused or unanswered message again too, then prints its own turn's answer", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t, answered("0:e9"), { answers: [TURN_ENDING(100), { drop: true }] });
  const waited = await run(server.base, ...SEND, "--wait", "--timeout", "20");
  assert.equal(waited.code, 0, waited.err);
  assert.equal(printed(waited).result.final_answer, "New answer.");
  oneMessage(server, 3);
  assert.doesNotMatch(waited.err, /Idempotent-Replayed/, "the replay is of this command's own message");
});
