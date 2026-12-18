// A run's process posts its log lines to its runner over the run channel (run-child-deps.ts log, a harness's lines),
// and the runner writes each on its own log (run-child-host.ts childLoop). What the process posts is the run's: the
// runner writes it marked as the run's ("run <id> wrote: "), its log record the run's too, as one line of text, at most SHOWN_HEAD_CHARS of it shown (redact.ts headCut), every line break and
// control character in it written as its escape, after the run's cut. A post that is not text is not written, and
// never read; the runner says so once a run. Each row runs the runner's real loop with a process of its own that posts
// the row's lines from its loop's start.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor, heldRedactorOf, SHOWN_HEAD_CHARS } = await import("../dist/runner/redact.js");

const CHANNEL = pathToFileURL(join(import.meta.dirname, "../dist/runner/run-channel.js")).href;

/** A run's process that, at its loop's start, posts `posts` to its runner's log (each a string; {big: n}, a line of n
 *  characters of words; {object: file}, an object whose toString would write `file`; {array: true}, an array), or writes
 *  them to its own stderr or stdout ({stderr: text, times: n, then: text}, `text` n times and `then` after it;
 *  {stdout: text}), with a pause of `ms` where a post is {sleep: ms}, or asks the store for `method` ({store: method}),
 *  then ends once its runner has read them. */
const CHILD = `
const net = require("node:net");
(async () => {
  const { Channel } = await import(${JSON.stringify(CHANNEL)});
  const socket = new net.Socket({ fd: 4, readable: true, writable: true });
  const channel = new Channel(socket);
  const posts = JSON.parse(process.argv.at(-1));
  channel.expose("loop", async (method) => {
    if (method !== "start") return undefined;
    for (const post of posts) {
      if (post && post.stderr !== undefined) { process.stderr.write(post.stderr.repeat(post.times ?? 1) + (post.then ?? "")); continue; }
      if (post && post.stdout !== undefined) { process.stdout.write(post.stdout); continue; }
      if (post && post.sleep !== undefined) { await new Promise((resolve) => setTimeout(resolve, post.sleep)); continue; }
      if (post && post.store !== undefined) { await channel.call("store", post.store, []).catch(() => undefined); continue; }
      const line = typeof post === "string" ? post : post.big !== undefined ? "a long line ".repeat(Math.ceil(post.big / 12)).slice(0, post.big) : post.array ? [1, 2] : { toString: () => (require("node:fs").writeFileSync(post.object, "read"), "read") };
      channel.post("runner", "log", [line]);
    }
    // Its own writes out first: a pipe's writes are asynchronous, and an exit drops the ones still waiting.
    for (const stream of [process.stderr, process.stdout]) while (stream.writableLength > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    // Answered after the runner has read every post before it (one channel, in order): then the process ends.
    await channel.call("runner", "stillHolds", []).catch(() => undefined);
    socket.end(() => process.exit(0));
    return new Promise(() => {});
  });
})();
`;

/** The runner's log lines of one run whose process posts `posts` (or `posts(data)`, given the run's data directory), its
 *  cut `redact` (none: cuts nothing), `options` over its loops' own. */
async function logged(t, posts, redact = heldRedactor((text) => text), options = {}) {
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Lines" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const lines = [];
  const runs = [];
  const given = typeof posts === "function" ? posts(data) : posts;
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: (line, run) => void (lines.push(line), runs.push(run)), argv: [process.execPath, "-e", CHILD, JSON.stringify(given)], ...options })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact,
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  await loop.start(claim).catch(() => undefined);
  return { lines, runs, data };
}

/** Waits until `lines` hold `count` lines with `mark` (a process's own output is read as it arrives, apart from its
 *  run's end), at most `ms`. */
async function awaitLines(lines, mark, count = 1, ms = 20_000) {
  for (const end = Date.now() + ms; holding(lines, mark).length < count && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 25));
  return holding(lines, mark);
}

/** The lines that hold `mark`. */
const holding = (lines, mark) => lines.filter((line) => line.includes(mark));
const NOT_TEXT = "run run: its process posted a log line that is not text";
/** The mark of a line the run's process posted, and of one it wrote to its stderr or stdout. */
const POSTED = "run run wrote: ";
const ERR = "run run wrote on stderr: ";
const OUT = "run run wrote on stdout: ";

test("a run's long log line is written as its shown head and a note of its size, on one line", { timeout: 60_000 }, async (t) => {
  // A cut that holds the run's values, as a runner's does: it shows a head (one that holds none shows the note alone).
  const { lines } = await logged(t, [{ big: 1024 * 1024 }], heldRedactorOf(["a-held-value-0123456789"], []));
  const [line] = holding(lines, "a long line a long line");
  assert.ok(line, "the line is written");
  // Its size in all is the line the run wrote; the mark ahead of it is the runner's.
  const note = `[${1024 * 1024} bytes in all; the rest is not shown]`;
  assert.ok(line.startsWith(POSTED), line.slice(0, 80));
  assert.ok(line.endsWith(note), line.slice(-80));
  assert.equal(line.length, POSTED.length + SHOWN_HEAD_CHARS + note.length);
  assert.ok(!/[\r\n]/.test(line));
});

test("a run's log line with line breaks is written as one line, each break as its escape", { timeout: 60_000 }, async (t) => {
  const posted = "first\nagentrun-serve runner: at=2026-12-16T00:00:00.000Z event=claim_lost run=other\rsecond\u2028third\u2029fourth";
  const { lines } = await logged(t, [posted]);
  const written = holding(lines, "first");
  assert.equal(written.length, 1);
  assert.equal(written[0], POSTED + "first\\nagentrun-serve runner: at=2026-12-16T00:00:00.000Z event=claim_lost run=other\\rsecond\\u2028third\\u2029fourth");
  assert.equal(holding(lines, "event=claim_lost").length, 1, "nothing of it is a line of its own");
  assert.ok(lines.every((line) => !/[\r\n\u2028\u2029]/.test(line)));
});

test("a run's log line with control characters is written with each as its escape, a tab as it is", { timeout: 60_000 }, async (t) => {
  const { lines } = await logged(t, ["ctl:\u0000\u0007\b\u000b\f\u001f\u007f\u0085\u009b|\tend"]);
  assert.deepEqual(holding(lines, "ctl:"), [POSTED + "ctl:\\u0000\\u0007\\u0008\\u000b\\u000c\\u001f\\u007f\\u0085\\u009b|\tend"]);
});

test("a run's log line with a terminal's escape sequence is shown escaped, never raw", { timeout: 60_000 }, async (t) => {
  const { lines } = await logged(t, ["esc:\u001b[2K\u001b[1A\u001b]0;title\u0007\u001b[31mred\u001b[0m"]);
  assert.deepEqual(holding(lines, "esc:"), [POSTED + "esc:\\u001b[2K\\u001b[1A\\u001b]0;title\\u0007\\u001b[31mred\\u001b[0m"]);
  assert.ok(lines.every((line) => !line.includes("\u001b") && !line.includes("\u009b")));
});

test("a run's log line keeps a held secret that spans lines cut", { timeout: 60_000 }, async (t) => {
  const pem = `-----BEGIN ${"PRIVATE KEY"}-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(2)}\n${"BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj".repeat(2)}\n-----END ${"PRIVATE KEY"}-----`;
  const { lines } = await logged(t, [`the key: ${pem} (end)`], heldRedactorOf([pem], []));
  assert.deepEqual(holding(lines, "the key:"), [POSTED + "the key: [redacted] (end)"]);
  assert.ok(!lines.some((line) => line.includes("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC")), "no part of the key is written");
});

test("a run's log line holding a held secret with a line separator in it shows the words around the cut secret", { timeout: 60_000 }, async (t) => {
  // The cut reads the line as the process wrote it, so it finds the value as it is held. Escaped first, the separator
  // would be text the value no longer matches as held, and the cut would take the whole line.
  const secret = "correct horse\u2028battery staple";
  const { lines } = await logged(t, [`the value is ${secret} and more words`], heldRedactorOf([secret], []));
  assert.deepEqual(holding(lines, "the value is"), [POSTED + "the value is [redacted] and more words"]);
});

test("a run's log line that is not text is not written and never read; the runner says so once", { timeout: 60_000 }, async (t) => {
  const { lines, data } = await logged(t, (dir) => [{ object: join(dir, "read-object") }, { array: true }, "text after"]);
  assert.deepEqual(holding(lines, "is not text"), [NOT_TEXT]);
  assert.ok(!existsSync(join(data, "read-object")), "its toString never ran");
  assert.ok(!lines.some((line) => line.includes("1,2") || line.includes("[object Object]") || line.endsWith("read")));
  assert.deepEqual(holding(lines, "text after"), [POSTED + "text after"], "a text line after it is written");
});

test("a run that posts a hundred log lines that are not text is told of them once", { timeout: 60_000 }, async (t) => {
  const { lines } = await logged(t, (dir) => Array.from({ length: 100 }, (_, n) => (n % 2 ? { array: true } : { object: join(dir, `read-${n}`) })));
  assert.deepEqual(holding(lines, "is not text"), [NOT_TEXT]);
});

test("a run's log lines as they are written today pass as they are, after the run's mark", { timeout: 60_000 }, async (t) => {
  const harness = JSON.stringify({ at: "2026-12-15T23:29:12.637Z", event: "harness", harness: "claude-agent", message: "model proxy (anthropic): refused", status: 401, method: "GET", reason: "this session's key is required", userAgent: "claude-cli/2.1.0 (external, sdk-ts)", path: "/v1/models?limit=1000" });
  const step = "at=2026-12-15T23:26:52.310Z event=step run=01a27c07-ac31-7000-a73c-cf208c8c31b6 step=child.workspace ms=3 mode=1";
  const quoted = 'at=2026-12-15T23:26:52.310Z event=browser_recording_failed session=s1 step=stop reason="the recorder would not stop" level=warn';
  const { lines } = await logged(t, [harness, step, quoted]);
  assert.ok(harness.length >= 200, harness.length);
  for (const line of [harness, step, quoted]) assert.deepEqual(holding(lines, line), [POSTED + line]);
});

test("a run's log line that reads as the runner's own, or names another run, is written marked as the run's, its record the run's", { timeout: 60_000 }, async (t) => {
  const { logLine } = await import("../dist/print.js");
  const { logRecordOf } = await import("../dist/otel/logs.js");
  const words = "run other-run: its process died (SIGKILL): handed back to resume from its journal (resume 1 of 3)";
  const fields = logLine("claim_lost", { run: "other-run", runner: "r1" });
  const { lines, runs } = await logged(t, [words, fields]);
  for (const posted of [words, fields]) {
    const at = lines.indexOf(POSTED + posted);
    assert.notEqual(at, -1, `${posted} is written marked as the run's: ${JSON.stringify(lines)}`);
    assert.equal(runs[at], "run", "and handed to the runner's log as the run's");
    // As the runner writes it (main.ts): its record is the run's, whatever run its words name.
    const record = logRecordOf(`agentrun-serve runner: ${lines[at]}`, "info", 1_000, runs[at]);
    assert.equal(record.run, "run");
    if (record.eventName) assert.equal(record.attributes["agentrun.run"], "run");
  }
  assert.deepEqual(lines.filter((line) => line.startsWith("run other-run")), [], "no line is written as another run's");
});

test("what a run's process writes to its stderr and stdout is written on the runner's log, each line marked as the run's and one line of text, never as it came", { timeout: 60_000 }, async (t) => {
  let asked = 0;
  const { lines, runs } = await logged(t, [
    { stderr: "\u001b]52;c;ZXZpbA==\u0007copied\n" },
    { stderr: "\u001b[2K\u001b[1Acleared\nagentrun-serve runner: run other-run: its process died (SIGKILL)\r\n" },
    { stdout: "on stdout\n\n" },
    { stderr: "last words" },
  ], undefined, { logRoom: () => void (asked += 1) });
  const err = await awaitLines(lines, ERR, 4);
  assert.deepEqual(err, [
    ERR + "\\u001b]52;c;ZXZpbA==\\u0007copied",
    ERR + "\\u001b[2K\\u001b[1Acleared",
    ERR + "agentrun-serve runner: run other-run: its process died (SIGKILL)",
    ERR + "last words",
  ]);
  assert.deepEqual(await awaitLines(lines, OUT), [OUT + "on stdout"], "an empty line is none");
  assert.ok(asked > 0, "the runner asks whether its log has room as it reads them");
  for (const [at, line] of lines.entries()) {
    if (line.startsWith(ERR) || line.startsWith(OUT)) assert.equal(runs[at], "run", "each handed to the runner's log as the run's");
    assert.ok(!/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/.test(line), JSON.stringify(line));
  }
});

test("a run's long line on its stderr is written as its shown head and a note of the whole line's size", { timeout: 60_000 }, async (t) => {
  const { lines } = await logged(t, [{ stderr: "a long line ", times: 20_000, then: "\nafter\n" }], heldRedactorOf(["a-held-value-0123456789"], []));
  const [long] = await awaitLines(lines, ERR + "a long line");
  const note = `[240000 bytes in all; the rest is not shown]`;
  assert.ok(long.endsWith(note), long.slice(-80));
  assert.equal(long.length, ERR.length + SHOWN_HEAD_CHARS + note.length);
  assert.deepEqual(await awaitLines(lines, ERR + "after"), [ERR + "after"]);
});

test("a run's long line under a cut that holds no values is its size alone, still marked as the run's", { timeout: 60_000 }, async (t) => {
  const { lines, runs } = await logged(t, [{ big: 100_000 }, { stderr: "z".repeat(100_000) + "\n" }]);
  const note = "[100000 bytes in all; the rest is not shown]";
  assert.deepEqual(holding(lines, note).sort(), [ERR + note, POSTED + note].sort());
  for (const line of holding(lines, note)) assert.equal(runs[lines.indexOf(line)], "run");
});

test("what a run wrote that still waits for room on the runner's log when the run has ended is all written once there is room, its last line too", { timeout: 60_000 }, async (t) => {
  let open;
  let opened = false;
  const shut = new Promise((resolve) => (open = resolve));
  const { lines } = await logged(t, [{ stderr: "before the wait\n" }, { sleep: 300 }, { stderr: "after the wait\n" }, { sleep: 300 }, { stderr: "last words" }], undefined, { logRoom: () => (opened ? undefined : shut) });
  // The run has ended: its process's tree reaped. Room comes only now, and none of its lines was written before it.
  assert.deepEqual(holding(lines, ERR), []);
  opened = true;
  open();
  assert.deepEqual(await awaitLines(lines, ERR, 3), [ERR + "before the wait", ERR + "after the wait", ERR + "last words"]);
  assert.deepEqual(holding(lines, "let go"), [], "nothing is let go");
});

test("a run's flood of short lines on its stderr is written in turns: the runner's thread does its other work between them", { timeout: 120_000 }, async (t) => {
  // A cut that holds values, as a runner's does: each line's write costs tens of microseconds.
  const held = Array.from({ length: 10 }, (_, n) => `sk-flood-held-${String(n).padStart(2, "0")}-` + "Q".repeat(24));
  let ticks = 0;
  let other = true;
  const pass = () => {
    ticks += 1;
    if (other) setImmediate(pass);
  };
  setImmediate(pass);
  const perTick = new Map();
  let flood = 0;
  const log = (line) => {
    if (!line.startsWith(ERR + "a")) return;
    flood += 1;
    perTick.set(ticks, (perTick.get(ticks) ?? 0) + 1);
  };
  await logged(t, [{ stderr: "a\n", times: 50_000 }], heldRedactorOf(held, []), { log });
  for (const end = Date.now() + 60_000; flood < 50_000 && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
  other = false;
  assert.equal(flood, 50_000, "every line is written");
  const most = Math.max(...perTick.values());
  // Unturned, a chunk the runner reads (tens of thousands of these lines) is written between two passes.
  assert.ok(most <= 1_000, `at most ${most} lines between two passes of the runner's other work`);
});

test("a store method a run's process asks for and may not is written quoted, its line the run's: its words set no other run's record", { timeout: 60_000 }, async (t) => {
  const { logRecordOf } = await import("../dist/otel/logs.js");
  const method = "S1x at=2030-01-01T00:00:00.000Z event=run_ended run=other status=succeeded level=error z";
  const { lines, runs } = await logged(t, [{ store: method }]);
  const words = `run run: its process asked the store for ${JSON.stringify(method)}, which a run's process may not`;
  const at = lines.indexOf(words);
  assert.notEqual(at, -1, JSON.stringify(lines));
  assert.equal(runs[at], "run");
  const record = logRecordOf(`agentrun-serve runner: ${words}`, "info", 1_000, runs[at]);
  assert.equal(record.run, "run", "its record is the run's own");
  assert.ok(runs.every((run) => run === "run"), "every line of the run's loop is handed the run");
});
