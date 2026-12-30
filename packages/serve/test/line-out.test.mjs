// Serve's lines to a regular file go out from the thread pool through a bounded queue (line-out.ts): in order, a line
// that does not fit dropped and counted, the count said once there is room, a close's flush bounded, and what is still
// queued written as the process exits, a fatal exit's last line included.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Writable } from "node:stream";
import { test } from "node:test";

const { errRoom, LINE_QUEUE_BYTES, LINES_FLUSH_MS, OUTPUT_ROOM_BYTES, lineWriter, runnerLine, streamWritten } = await import("../dist/line-out.js");

test("line-out loads without importing print, which itself uses line-out", () => {
  const script = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const print = import.meta.resolve("./print.js");
    registerHooks({ load(url, context, nextLoad) {
      assert.notEqual(url, print);
      return nextLoad(url, context);
    } });
    await import("./line-out.js");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL("../dist/", import.meta.url) });
});

/** Writes a test answers itself: each write waits in `pending` until answered; writeSync lands at once. */
function heldWrites() {
  const pending = [];
  const landed = [];
  return {
    pending,
    landed,
    text: () => Buffer.concat(landed).toString(),
    writes: {
      write: (fd, buffer, done) => pending.push({ buffer, done }),
      writeSync: (fd, buffer) => (landed.push(Buffer.from(buffer)), buffer.length),
    },
    /** Answers the oldest write: all of it, `written` bytes of it, or `error`. */
    answer({ written, error } = {}) {
      const { buffer, done } = pending.shift();
      if (error) return done(Object.assign(new Error(error), { code: error }), 0);
      const n = written ?? buffer.length;
      landed.push(Buffer.from(buffer.subarray(0, n)));
      done(null, n);
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("lines go out in order, one write in flight at a time, the queued ones batched behind it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("one");
  out.line("two");
  out.line("three");
  assert.equal(fd.pending.length, 1, "one write in flight");
  fd.answer();
  assert.equal(fd.pending.length, 1, "the two queued behind it go in one write");
  fd.answer();
  assert.equal(fd.text(), "one\ntwo\nthree\n");
  assert.equal(await out.flush(10), true);
});

test("a write that is not answered never holds more than the queue's bound: the lines past it are dropped, and counted once there is room", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 100 });
  for (let i = 0; i < 10; i++) out.line(`line ${i} of ten`);
  // "line 0 of ten\n" is 14 bytes: seven fit in 100, the eighth does not.
  assert.equal(out.dropped, 3, "three lines dropped");
  assert.equal(await out.flush(30), false, "a flush whose writes are not answered gives up at its bound");
  fd.answer();
  fd.answer();
  assert.equal(await out.flush(30), true);
  out.line("after");
  fd.answer();
  const lines = fd.text().trim().split("\n");
  assert.deepEqual(lines.slice(0, 7), Array.from({ length: 7 }, (_, i) => `line ${i} of ten`));
  assert.match(lines[7], /^at=\S+ event=log_lines_dropped lines=3$/, "the count before the next line");
  assert.equal(lines[8], "after");
  assert.equal(out.dropped, 0);
});

test("a write the fd answered in part goes on from where it stopped; EAGAIN tries it again", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("abcdef");
  fd.answer({ written: 2 });
  assert.equal(fd.pending.length, 1, "the rest is written");
  fd.answer({ error: "EAGAIN" });
  for (const end = Date.now() + 20_000; fd.pending.length === 0 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fd.pending.length, 1, "tried again after a wait (waited up to 20 s for the write to be tried again)");
  fd.answer();
  assert.equal(fd.text(), "abcdef\n");
});

test("a fd that is gone (EPIPE) drops what is queued and every line after, and a flush does not wait for it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("one");
  out.line("two");
  fd.answer({ error: "EPIPE" });
  out.line("three");
  await settle();
  assert.equal(fd.pending.length, 0);
  assert.equal(await out.flush(1_000), true);
  assert.equal(fd.text(), "");
});

test("drainSync writes what is queued, its drop count included, leaving the write in flight to the thread pool", () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 14 });
  out.line("first");
  out.line("second");
  out.line("third, too long to fit");
  out.drainSync();
  const lines = fd.text().trim().split("\n");
  assert.equal(lines[0], "second", "the queued line, not the one in flight");
  assert.match(lines[1], /event=log_lines_dropped lines=1$/);
});

/** A process whose stderr is a regular file, writing serve lines its disk never answers from the thread pool, then
 *  ending as `how` says. Returns what the file holds. */
async function exiting(how) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-line-out-"));
  const file = join(dir, "err.log");
  const err = openSync(file, "w");
  const lineOut = new URL("../dist/line-out.js", import.meta.url).href;
  const code = `
    import fs from "node:fs";
    const { errLine } = await import(${JSON.stringify(lineOut)});
    fs.write = () => {};
    errLine("first");
    errLine("the last line before the end");
    ${how}
  `;
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", err], env });
    const exit = await new Promise((resolve) => child.on("exit", resolve));
    return { exit, text: readFileSync(file, "utf8") };
  } finally {
    closeSync(err);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a process.exit still writes the last lines queued for a file", async () => {
  const { exit, text } = await exiting("process.exit(3);");
  assert.equal(exit, 3);
  assert.match(text, /the last line before the end\n/);
});

test("a throw no one catches still writes the last lines queued for a file", async () => {
  const { exit, text } = await exiting("throw new Error('fatal');");
  assert.equal(exit, 1);
  assert.match(text, /the last line before the end\n/);
  assert.match(text, /Error: fatal/);
});

test("a runner's log line is written in the runner's name at info, and the run its writer names goes with it to its record", () => {
  const written = [];
  const write = (...args) => void written.push(args);
  runnerLine("run r1 wrote: at=2026-12-16T00:00:00.000Z event=step run=other step=x ms=1", "r1", write);
  runnerLine("a sweep failed", undefined, write);
  assert.deepEqual(written, [
    ["agentrun-serve runner: run r1 wrote: at=2026-12-16T00:00:00.000Z event=step run=other step=x ms=1", "info", "r1"],
    ["agentrun-serve runner: a sweep failed", "info", undefined],
  ]);
});

test("stderr has no room while a pipe holds LINE_QUEUE_BYTES of its lines unwritten, or a file's queue OUTPUT_ROOM_BYTES, and has room again once it drains", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "err-room-"));
  try {
    const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
    const script = `
      const { errLine, errRoom, LINE_QUEUE_BYTES } = await import(${JSON.stringify(lineOut)});
      const line = "x".repeat(64 * 1024);
      // Until the stream holds the bound unwritten (the kernel's buffer takes some first); a file's lines never reach it.
      for (let n = 0; n < 256 && process.stderr.writableLength < LINE_QUEUE_BYTES; n++) errLine(line, null);
      const waits = errRoom();
      process.stdout.write(waits ? "waits\\n" : "now\\n");
      if (waits) { await waits; process.stdout.write("drained\\n"); }
    `;
    // A pipe nobody reads yet: once its reader reads, the lines drain.
    const piped = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    piped.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("waits") || out.includes("now")) piped.stderr.resume();
    });
    const code = await new Promise((resolve) => piped.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(out, "waits\ndrained\n");
    // A file: its queue holds more than OUTPUT_ROOM_BYTES (the lines past the queue's bound dropped), and is written out.
    const fd = openSync(join(dir, "err"), "w");
    const filed = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", fd] });
    closeSync(fd);
    let fileOut = "";
    filed.stdout.on("data", (chunk) => (fileOut += chunk));
    assert.equal(await new Promise((resolve) => filed.on("close", resolve)), 0);
    assert.equal(fileOut, "waits\ndrained\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A collector on loopback that keeps the body of each log record it is sent over OTLP. A request cut short (its
 *  sender exited while it was sent) is kept as nothing: it is no test's failure, and a record it held is missing. */
async function collector(t) {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("error", () => {});
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let sent = {};
      try {
        sent = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        // Cut short: see above.
      }
      for (const resourceLog of sent.resourceLogs ?? []) for (const scope of resourceLog.scopeLogs ?? []) for (const record of scope.logRecords ?? []) bodies.push({ body: record.body?.stringValue, severity: record.severityText });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { bodies, endpoint: `http://127.0.0.1:${server.address().port}` };
}

/** A process whose stderr is a pipe its reader does not read: a finished run's output, 22,000 lines (more than the
 *  kernel's pipe buffer holds), handed to stderr as a runner hands a run's lines on; then SIGTERM, and the runner's close
 *  as runner/main.ts makes it: flushLines within `boundMs`, then process.exit. Its log records go to `endpoint` over
 *  OTLP (one shipped at its start, as a runner's first line is). The reader starts reading once the child says it is
 *  stopping when `resume`, else only once it exited. With `stuckFile`, its stdout is that regular file and every write
 *  to it never returns (a line is queued for it first). Returns what the child said and every line read. */
async function stoppedWithAPipeUnread({ boundMs, resume, endpoint, stuckFile }) {
  const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
  const script = `
    const { errLine, flushLines, outLine, shipLine } = await import(${JSON.stringify(lineOut)});
    shipLine("started", "info");
    if (${Boolean(stuckFile)}) {
      const fs = (await import("node:fs")).default;
      const write = fs.write;
      fs.write = (fd, ...rest) => (fd === 1 ? undefined : write(fd, ...rest));
      outLine("a line for a file whose write never returns", null);
    }
    for (let n = 0; n < 22000; n++) errLine("line " + String(n).padStart(5, "0") + " " + "x".repeat(84), null);
    process.on("SIGTERM", async () => {
      process.send({ stopping: process.stderr.writableLength });
      const flushed = await flushLines(${boundMs});
      // A stuck file's row exits as a runner's caller does, at once: what it says goes to a file beside the stuck one.
      if (${Boolean(stuckFile)}) {
        (await import("node:fs")).writeFileSync(${JSON.stringify(stuckFile ? stuckFile + ".said" : "")}, JSON.stringify({ flushed }));
        process.exit(0);
      }
      process.send({ flushed }, () => process.exit(0));
    });
    process.send({ queued: process.stderr.writableLength });
    setInterval(() => {}, 1 << 30);
  `;
  // The child's log records go to `endpoint` alone: none of this shell's OpenTelemetry or Sentry settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_") && name !== "AGENTRUN_OTLP_LOGS_ENDPOINT" && name !== "NODE_TEST_CONTEXT"));
  env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `${endpoint}/v1/logs`;
  const out = stuckFile ? openSync(stuckFile, "w") : "ignore";
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", out, "pipe", "ipc"], env });
  if (stuckFile) closeSync(out);
  child.stderr.pause();
  const closed = new Promise((resolve) => child.stderr.on("close", resolve));
  const said = {};
  const chunks = [];
  // A stream paused by hand stays paused when a listener is added: reading starts with resume().
  const read = () => child.stderr.on("data", (chunk) => void chunks.push(chunk)).resume();
  child.on("message", (message) => {
    Object.assign(said, message);
    if ("queued" in message) child.kill("SIGTERM");
    if ("stopping" in message && resume) read();
  });
  const exit = await new Promise((resolve) => child.on("exit", resolve));
  if (!resume) read();
  await closed;
  if (stuckFile) Object.assign(said, JSON.parse(readFileSync(`${stuckFile}.said`, "utf8")));
  // The run's lines, without the notice serve writes as its logs go on ("[otel] logs are on: ...").
  return { exit, said, lines: Buffer.concat(chunks).toString().split("\n").filter((line) => line.startsWith("line ")) };
}

const letGo = (bodies) => bodies.filter(({ body }) => body?.includes("let go"));

test("a runner stopped with its stderr a pipe its reader paused writes every line it took before it exits, once the reader reads within the close's bound", { timeout: 60_000 }, async (t) => {
  const logs = await collector(t);
  const { exit, said, lines } = await stoppedWithAPipeUnread({ boundMs: LINES_FLUSH_MS, resume: true, endpoint: logs.endpoint });
  assert.equal(exit, 0);
  // More than the kernel's pipe buffer was held in the stream when it was stopped: what a process.exit would drop.
  assert.ok(said.queued > 64 * 1024 && said.stopping > 64 * 1024, JSON.stringify(said));
  assert.equal(said.flushed, true);
  assert.equal(lines.length, 22000);
  assert.deepEqual([lines[0].slice(0, 10), lines.at(-1).slice(0, 10)], ["line 00000", "line 21999"]);
  // Nothing was let go, so nothing says so.
  assert.deepEqual(letGo(logs.bodies), []);
});

test("a runner stopped with its stderr a pipe no one reads still exits once the close's bound is over, and says what it let go in a log record", { timeout: 60_000 }, async (t) => {
  const logs = await collector(t);
  const { exit, said, lines } = await stoppedWithAPipeUnread({ boundMs: LINES_FLUSH_MS, resume: false, endpoint: logs.endpoint });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  // Nothing read it, so what the pipe could not take went with the process...
  assert.ok(lines.length < 22000, String(lines.length));
  // ...and the record that says so was sent, though the pipe never had room for a word.
  const notes = letGo(logs.bodies);
  assert.equal(notes.length, 1, JSON.stringify(logs.bodies));
  assert.match(notes[0].body, /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
  // The pipe had three quarters of the bound; the quarter left is the note's, so the close ends within its bound.
  assert.match(notes[0].body, new RegExp(`its reader had not taken them within ${LINES_FLUSH_MS * 0.75} ms`));
  assert.equal(notes[0].severity, "WARN");
});

test("a runner stopped with its stderr a pipe no one reads and its stdout a file whose write never returns still says what it let go, within the close's bound", { timeout: 60_000 }, async (t) => {
  const logs = await collector(t);
  const dir = mkdtempSync(join(tmpdir(), "line-out-stuck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { exit, said } = await stoppedWithAPipeUnread({ boundMs: LINES_FLUSH_MS, resume: false, endpoint: logs.endpoint, stuckFile: join(dir, "out.log") });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  // The file's queue takes its whole bound; the note waits for the pipe's share alone, so it is sent before the exit.
  const notes = letGo(logs.bodies);
  assert.equal(notes.length, 1, JSON.stringify(logs.bodies));
  assert.match(notes[0].body, /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
});

/** A runner's close as runner/main.ts makes it (flushLines within LINES_FLUSH_MS, then process.exit), its stdout and stderr
 *  each a pipe: 22,000 lines (more than the kernel's pipe buffer holds) handed to stderr, and to stdout too when
 *  `stdout` is "held", then SIGTERM. Its log records go to `endpoint` over OTLP, or nowhere when there is none (records
 *  off). Each pipe's reader: "read" reads from the start; "held" reads only once the child exited; "cut" (stderr) reads
 *  until 64 KiB came once the child says it is stopping, then closes its end, a reader that goes away partway through
 *  the close. Returns the exit code, how long the flush took and what it answered, and every line read of each. */
async function closedWithPipes({ stdout, stderr, endpoint, logsEndpoint, file, keepOff, fileDelayMs = 100, logsLoadMs = 0, records = 0, boundMs = LINES_FLUSH_MS }) {
  const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
  // `logsLoadMs`: the logs module (otel/logs.js) loads that much later, so its records wait in line-out's queue meanwhile;
  // `records`: that many records (shipLine, no line on a stream) shipped before the close; `boundMs`: the close's bound.
  // A module in its place that waits that long at its top, then is the real one: an import that waits, never the thread.
  const logsUrl = pathToFileURL(join(import.meta.dirname, "../dist/otel/logs.js")).href;
  const slowLogs = `data:text/javascript,${encodeURIComponent(`await new Promise((resolve) => setTimeout(resolve, ${logsLoadMs})); export * from ${JSON.stringify(logsUrl)};`)}`;
  const script = `
    if (${logsLoadMs > 0}) (await import("node:module")).registerHooks({ resolve: (specifier, context, next) => (specifier === "./otel/logs.js" ? { url: ${JSON.stringify(slowLogs)}, shortCircuit: true } : next(specifier, context)) });
    // Each fd a write of the fd's own was made to (fs.writeSync), said with the flush's answer.
    const fs = (await import("node:fs")).default;
    const wrote = [];
    const writeSync = fs.writeSync;
    fs.writeSync = (fd, ...rest) => (wrote.push(fd), writeSync(fd, ...rest));
    if (${stdout === "file"}) {
      const write = fs.write;
      fs.write = (fd, ...rest) => (fd === 1 ? setTimeout(() => write(fd, ...rest), ${fileDelayMs}) : write(fd, ...rest));
    }
    if (${stdout === "stalled"}) {
      const write = fs.write;
      fs.write = (fd, ...rest) => (fd === 1 ? undefined : write(fd, ...rest));
    }
    const { errLine, flushLines, outLine, shipLine } = await import(${JSON.stringify(lineOut)});
    for (let n = 0; n < ${records}; n++) shipLine("agentrun-serve runner: record " + n, "info");
    for (let n = 0; n < 22000; n++) {
      errLine("line " + String(n).padStart(5, "0") + " " + "x".repeat(84), null);
      if (${stdout === "held"}) outLine("line " + String(n).padStart(5, "0") + " " + "y".repeat(84), null);
    }
    if (${stdout === "stalled"}) outLine("before the close", null);
    process.on("SIGTERM", async () => {
      process.send({ stopping: process.stderr.writableLength });
      const started = Date.now();
      const flushed = await flushLines(${boundMs}, ${JSON.stringify(keepOff ? { keepOff } : {})});
      process.send({ flushed, ms: Date.now() - started, wrote }, () => process.exit(0));
    });
    process.send({ queued: process.stderr.writableLength });
    setInterval(() => {}, 1 << 30);
  `;
  // None of this shell's OpenTelemetry or Sentry settings: records go to `endpoint` alone, or are off.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("SENTRY_") && name !== "AGENTRUN_OTLP_LOGS_ENDPOINT" && name !== "NODE_TEST_CONTEXT"));
  if (endpoint) env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `${endpoint}/v1/logs`;
  if (logsEndpoint) env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = logsEndpoint;
  // "device": stdout is /dev/null, a character device standing in for a terminal; "file": the regular file `file`, each
  // write to it answered `fileDelayMs` late, so a note still in flight at the exit is lost; "stalled": the regular file `file`,
  // its one line before the close a write that never returns (a disk that stalls). `keepOff`: flushLines'.
  const device = stdout === "device" ? openSync("/dev/null", "w") : stdout === "file" || stdout === "stalled" ? openSync(file, "w") : undefined;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", device ?? "pipe", "pipe", "ipc"], env });
  if (device !== undefined) closeSync(device);
  const read = { stdout: [], stderr: [] };
  const reading = (name) => child[name].on("data", (chunk) => void read[name].push(chunk)).resume();
  const closed = Promise.all(["stdout", "stderr"].filter((name) => child[name]).map((name) => new Promise((resolve) => child[name].on("close", resolve))));
  child.stdout?.pause();
  child.stderr.pause();
  if (stdout === "read") reading("stdout");
  const said = {};
  child.on("message", (message) => {
    Object.assign(said, message);
    if ("queued" in message) child.kill("SIGTERM");
    if ("stopping" in message && stderr === "cut") {
      let taken = 0;
      child.stderr.on("data", (chunk) => {
        taken += chunk.length;
        if (taken >= 64 * 1024) child.stderr.destroy();
      });
      child.stderr.resume();
    }
  });
  const exit = await new Promise((resolve) => child.on("exit", resolve));
  if (stdout === "held") reading("stdout");
  if (stderr === "held") reading("stderr");
  await closed;
  const lines = (name) => Buffer.concat(read[name]).toString().split("\n").filter(Boolean);
  return { exit, said, stdout: lines("stdout"), stderr: lines("stderr") };
}

const notes = (lines) => lines.filter((line) => line.startsWith("agentrun-serve runner:"));

test("with records off, a close that lets stderr's held bytes go says so once on stdout, within the close's bound", { timeout: 60_000 }, async () => {
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "held" });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  // Nothing else is on stdout, so the note is the one line its reader got.
  assert.equal(stdout.length, 1, JSON.stringify(stdout));
  assert.match(stdout[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go: its reader had not taken them within 1500 ms/);
  assert.deepEqual(said.wrote, [1]);
});

test("with records off and both stdout and stderr holding bytes at the close, there is nowhere to say it: no note, and the close still ends within its bound", { timeout: 60_000 }, async () => {
  const { exit, said, stdout, stderr } = await closedWithPipes({ stdout: "held", stderr: "held" });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  assert.deepEqual([notes(stdout), notes(stderr)], [[], []]);
  // Each pipe got what its buffer took before the exit, and the rest went with the process.
  assert.ok(stdout.length > 0 && stdout.length < 22000 && stderr.length > 0 && stderr.length < 22000, `${stdout.length} ${stderr.length}`);
});

test("with records off, a reader of stderr that goes away partway through the close is said once on stdout, with the bytes it left", { timeout: 60_000 }, async () => {
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "cut" });
  assert.equal(exit, 0);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  assert.equal(stdout.length, 1, JSON.stringify(stdout));
  assert.match(stdout[0], /^agentrun-serve runner: about \d+ bytes of stderr unwritten at the close are lost: its reader went away before it took them$/);
  const bytes = Number(/about (\d+) bytes/.exec(stdout[0])[1]);
  assert.ok(bytes > 0, stdout[0]);
});

test("with records on, a reader of stderr that goes away partway through the close is said in a log record, and nothing is written to stdout", { timeout: 60_000 }, async (t) => {
  const logs = await collector(t);
  // The reader goes away at once, so the bound is only the most the logs module has to load and send: on a busy machine that
  // can take longer than LINES_FLUSH_MS, and the note then goes to stdout, as it should.
  const { exit, stdout } = await closedWithPipes({ stdout: "read", stderr: "cut", endpoint: logs.endpoint, boundMs: 20_000 });
  assert.equal(exit, 0);
  const lost = logs.bodies.filter(({ body }) => body?.includes("are lost"));
  assert.equal(lost.length, 1, JSON.stringify(logs.bodies));
  assert.match(lost[0].body, /^agentrun-serve runner: about \d+ bytes of stderr unwritten at the close are lost: its reader went away before it took them$/);
  assert.equal(lost[0].severity, "WARN");
  assert.deepEqual(notes(stdout), []);
});

test("with records off and stdout a character device (a terminal's kind), the note is not written there: a write to one can wait, and the close keeps its bound", { timeout: 60_000 }, async () => {
  const { exit, said } = await closedWithPipes({ stdout: "device", stderr: "held" });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  assert.deepEqual(said.wrote, []);
});

test("with records asked for but every endpoint refused, the close's note, the first record, is written to stdout once its module says there is no shipper", { timeout: 60_000 }, async () => {
  // A query in the URL is refused (the key goes to it), so logs end up off only once their module loads, at the note.
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "held", logsEndpoint: "http://127.0.0.1:1/v1/logs?refused=1" });
  assert.equal(exit, 0);
  // No bound on the flush here: the records' module loads at this first record, and its import holds the thread longer
  // than the close's last quarter on a busy host (a runner's first line loads it as the runner starts, not at its close).
  assert.equal(notes(stdout).length, 1, JSON.stringify(stdout));
  assert.match(notes(stdout)[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
  assert.deepEqual(said.wrote, [1]);
});

test("with records off and stdout a regular file, the note goes to its queue and is written before the exit, though the file's write is slow", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "line-out-note-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "out.log");
  const { exit, said } = await closedWithPipes({ stdout: "file", stderr: "held", file });
  assert.equal(exit, 0);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.equal(notes(lines).length, 1, JSON.stringify(lines));
  assert.match(notes(lines)[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
});

test("with records off and stdout a file whose write never returns, the note is not queued behind it: the exit writes nothing to it, and the close ends within its bound", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "line-out-stalled-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "stdout");
  const { exit, said } = await closedWithPipes({ stdout: "stalled", stderr: "held", file });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  // The file's queue takes the whole bound (flushLines), and no more.
  assert.ok(said.ms < LINES_FLUSH_MS + 500, String(said.ms));
  // Queued behind the stalled write, the note would be written at once by the exit (drainSync), on the process's thread.
  assert.equal(readFileSync(file, "utf8"), "");
  assert.deepEqual(said.wrote, []);
});

test("with records on and a collector that never answers, the note's record leaves the file its share: the note is in stdout's file after the exit", { timeout: 60_000 }, async (t) => {
  // Takes each export and never answers it, so the note's record waits out whatever it is given.
  const silent = createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const dir = mkdtempSync(join(tmpdir(), "line-out-silent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "stdout");
  const { exit, said } = await closedWithPipes({ stdout: "file", stderr: "held", file, fileDelayMs: 30, logsEndpoint: `http://127.0.0.1:${silent.address().port}/v1/logs` });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  // No bound asserted: the logs module's first load and the export of 22,000 records hold the event loop, so its timers
  // fire late here (the refused endpoint's row says the same). What it checks is the share the file's write is left.
  const lines = notes(readFileSync(file, "utf8").split("\n"));
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
});

test("with records on and a collector that refuses every export at once, the note's record was never taken: it is written to stdout too", { timeout: 60_000 }, async (t) => {
  const refusing = createServer((req, res) => req.resume().on("end", () => res.writeHead(400).end()));
  await new Promise((resolve) => refusing.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    refusing.closeAllConnections();
    refusing.close();
  });
  // Records before the close load the module during it, so the note's export is answered (refused) within the bound.
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "held", records: 5, logsEndpoint: `http://127.0.0.1:${refusing.address().port}/v1/logs` });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  assert.equal(notes(stdout).length, 1, JSON.stringify(stdout));
  assert.match(notes(stdout)[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
});

test("with records on and the logs module still loading once its queue is full, the note left out of that queue is written to stdout, though the module loads within the bound", { timeout: 60_000 }, async (t) => {
  const logs = await collector(t);
  // A 12 s bound: the note is shipped at its 9 s mark (stderr's share), past the queue's 1,000 records, and the module,
  // 9.8 s late, loads after it and before the bound, so its shipper sends what it had and answers true.
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "held", endpoint: logs.endpoint, logsLoadMs: 9_800, records: 1_100, boundMs: 12_000 });
  assert.equal(exit, 0);
  assert.ok(said.ms < 12_000 + 500, String(said.ms));
  assert.ok(logs.bodies.some(({ body }) => body === "agentrun-serve runner: record 0"), "the module loaded within the bound");
  assert.deepEqual(logs.bodies.filter(({ body }) => body?.includes("unwritten at the close")), []);
  assert.equal(notes(stdout).length, 1, JSON.stringify(stdout));
  assert.match(notes(stdout)[0], /^agentrun-serve runner: up to \d+ bytes of stderr unwritten at the close are let go/);
});

test("a close told to keep its note off stdout (a stdout that carries a report) writes nothing there, with records off and stderr letting bytes go", { timeout: 60_000 }, async () => {
  const { exit, said, stdout } = await closedWithPipes({ stdout: "read", stderr: "held", keepOff: [1] });
  assert.equal(exit, 0);
  assert.equal(said.flushed, false);
  assert.ok(said.ms < LINES_FLUSH_MS, String(said.ms));
  assert.deepEqual(stdout, []);
  assert.deepEqual(said.wrote, []);
});

test("a stream that closes while it holds bytes tells its wait up to how many it held; one that empties, or holds none, tells nothing", async () => {
  const held = () => {
    const pending = [];
    const stream = new Writable({ highWaterMark: 1024 * 1024, write: (chunk, encoding, done) => void pending.push(done) });
    return { stream, pending };
  };
  const told = [];
  const closed = held();
  closed.stream.write("twelve bytes");
  const closing = streamWritten(closed.stream, 10_000, (bytes) => told.push(["closed", bytes]));
  closed.stream.destroy();
  assert.equal(await closing, true);
  const emptied = held();
  emptied.stream.write("a few bytes");
  const emptying = streamWritten(emptied.stream, 10_000, (bytes) => told.push(["emptied", bytes]));
  emptied.pending.shift()();
  assert.equal(await emptying, true);
  assert.equal(await streamWritten(held().stream, 0, (bytes) => told.push(["empty", bytes])), true);
  const gone = held();
  gone.stream.write("already gone");
  gone.stream.destroy();
  assert.equal(await streamWritten(gone.stream, 0, (bytes) => told.push(["gone", bytes])), true);
  assert.deepEqual(told.map(([name]) => name), ["closed", "gone"]);
  assert.equal(told[0][1], 12);
});

test("a stream's buffer is waited for until it is empty though it never says drain, until it closes, or false at the bound", async () => {
  const held = () => {
    const pending = [];
    const stream = new Writable({ highWaterMark: 1024 * 1024, write: (chunk, encoding, done) => void pending.push(done) });
    return { stream, pending };
  };
  // Under its high-water mark: no drain is said when it empties, and the wait still sees it empty.
  const under = held();
  under.stream.write("a few bytes");
  assert.equal(under.stream.writableNeedDrain, false);
  let written;
  const waiting = streamWritten(under.stream, 10_000).then((ok) => (written = ok));
  await settle();
  assert.equal(written, undefined);
  under.pending.shift()();
  assert.equal(await waiting, true);
  // A stream that closes with bytes held: nothing more will be written, so the wait is over.
  const closed = held();
  closed.stream.write("held");
  const closing = streamWritten(closed.stream, 10_000);
  closed.stream.destroy();
  assert.equal(await closing, true);
  // Never written: false once the bound is over, and its listeners gone.
  const never = held();
  never.stream.write("never written");
  assert.equal(await streamWritten(never.stream, 30), false);
  assert.deepEqual(["drain", "close", "error"].map((event) => never.stream.listenerCount(event)), [0, 0, 0]);
  // Empty: true at once.
  assert.equal(await streamWritten(held().stream, 0), true);
});

test("a stream's wait looks again every few ms, so a buffer under its mark that empties ends it long before the bound", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pending = [];
  const stream = new Writable({ highWaterMark: 1024 * 1024, write: (chunk, encoding, done) => void pending.push(done) });
  stream.write("a few bytes");
  let written;
  streamWritten(stream, LINES_FLUSH_MS).then((ok) => (written = ok));
  pending.shift()();
  assert.equal(stream.writableLength, 0);
  // No drain comes for a buffer under its mark: the next look, 10 ms on, is what sees it empty.
  t.mock.timers.tick(10);
  return settle().then(() => assert.equal(written, true));
});

test("writers that wait on one stream share one wait, and its listeners are the one wait's", async () => {
  const pending = [];
  const stream = new Writable({ highWaterMark: 1, write: (chunk, encoding, done) => void pending.push(done) });
  stream.write(Buffer.alloc(LINE_QUEUE_BYTES));
  stream.write(Buffer.alloc(1));
  const first = errRoom(stream);
  assert.ok(first, "no room while the bound is unwritten");
  for (let n = 0; n < 20; n++) assert.equal(errRoom(stream), first, "the same wait for every writer");
  assert.equal(stream.listenerCount("drain"), 1);
  while (pending.length) pending.shift()();
  await first;
  assert.equal(errRoom(stream), undefined, "room once it drains");
  assert.equal(stream.listenerCount("drain"), 0, "its listeners gone with it");
});

test("a file's queue has no room for a writer that can wait from `limit` bytes queued, one wait for every caller, and room once written below it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 100 });
  out.line("x".repeat(9)); // 10 bytes, in flight
  out.line("y".repeat(9)); // 20 queued
  assert.equal(out.room(21), undefined, "room below the limit");
  const wait = out.room(20);
  assert.ok(wait, "none at the limit");
  assert.equal(out.room(20), wait, "the same wait for every caller");
  let roomy = false;
  void wait.then(() => (roomy = true));
  fd.answer();
  await settle();
  assert.equal(roomy, true, "room once fewer than the limit are queued");
  assert.equal(out.room(20), undefined);
  out.line("z".repeat(19));
  const gone = out.room(10);
  assert.ok(gone);
  fd.answer({ error: "EPIPE" });
  await gone;
  assert.equal(out.room(10), undefined, "a fd that is gone never holds a writer");
});

test("a pipe has room below LINE_QUEUE_BYTES unwritten and none from it", () => {
  const at = (writableLength) => errRoom({ writableLength, destroyed: false, once() {}, off() {} });
  assert.equal(at(LINE_QUEUE_BYTES - 1), undefined);
  assert.ok(at(LINE_QUEUE_BYTES));
});

test("with stderr a file, a run's flood of lines waits for the file's queue: the runner's own lines and the run's are all written, none dropped", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "err-flood-"));
  try {
    const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
    const outputLines = pathToFileURL(join(import.meta.dirname, "../dist/runner/output-lines.js")).href;
    // The runner's path for a run's output (run-child-host.ts childLoop): its lines read in turns, each written with
    // runnerLine while errRoom has room; the runner's own lines meanwhile, every millisecond, never waiting.
    const script = `
      import { Readable } from "node:stream";
      const { errRoom, runnerLine } = await import(${JSON.stringify(lineOut)});
      const { eachOutputLine } = await import(${JSON.stringify(outputLines)});
      const LINES = 300_000;
      const chunk = "a\\n".repeat(32 * 1024);
      let sent = 0;
      const flood = new Readable({ read() { this.push(sent < LINES ? chunk : null); sent += 32 * 1024; } });
      let own = 0;
      const said = setInterval(() => runnerLine("own " + own++), 1);
      await eachOutputLine(flood, (head) => runnerLine("run a wrote on stderr: " + head, "a"), () => errRoom());
      clearInterval(said);
      runnerLine("own total " + own);
    `;
    const file = join(dir, "err");
    const fd = openSync(file, "w");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", fd], env });
    closeSync(fd);
    assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 0);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    assert.deepEqual(lines.filter((line) => line.includes("log_lines_dropped")), [], "no line is dropped");
    assert.equal(lines.filter((line) => line === "agentrun-serve runner: run a wrote on stderr: a").length, Math.ceil(300_000 / 32_768) * 32_768);
    const total = Number(lines.at(-1).match(/own total (\d+)$/)?.[1]);
    assert.ok(total > 0, lines.at(-1));
    const own = new Set(lines.filter((line) => /^agentrun-serve runner: own \d+$/.test(line)));
    assert.equal(own.size, total, "every one of the runner's own lines is written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
