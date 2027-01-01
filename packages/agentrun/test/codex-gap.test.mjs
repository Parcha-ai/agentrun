// `agentrun codex` while the run's session is away. Codex 0.172 gives its own reconnect one budget and then never tries
// again (codex-rs tui app/reconnect.rs), so the CLI holds the TUI's connection until the session is back. The Codex here
// gives up as that one does, its budget scaled down.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { setImmediate as turn, setTimeout as sleep } from "node:timers/promises";
import { codexGaps, NOT_SENT, redialMs, roundMs, SAY_AWAY, SAY_BACK, UNCONFIRMED, wholeFrames } from "../lib/codex-gap.mjs";
import { messagePost, NO_ANSWER, serversClose, STILL_ENDING, waitsFor } from "../lib/codex.mjs";
import { cli, onTerminal, scratch as scratchOf } from "./support.mjs";

const TOKEN = "cli-test-token-0123456789";
const BUDGET_MS = 1_500;

/** Codex as a client of `--remote`: initialize, resume, and after its socket closes, attempts for BUDGET_MS in all, then
 *  never again. What it saw goes to LOG. SEND: a turn/start sent once resumed. SAY: one for each of INPUTS then; GO: it
 *  leaves this long after the first of them is answered as refused, or was typed (GO_TYPED). On the notice of a gap: ENTER sends a
 *  turn/start, ANSWER answers a question the server asked, QUIT leaves. AT: at the first notice that begins so, a turn/start
 *  for each of INPUTS. */
const GIVING_UP_CODEX = `#!/usr/bin/env node
import { connect } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.172.0");
  process.exit(0);
}
const sock = args[args.indexOf("--remote") + 1].slice("unix://".length);
// Started anew after a pause, it writes beside the first one's log.
const file = existsSync(process.env.LOG) ? process.env.LOG + ".woken" : process.env.LOG;
const log = [];
const save = () => writeFileSync(file, JSON.stringify(log));
const note = (event) => (log.push(event), save());
let deadline;
let asked;
let resumes = 0;
let over = false;
const done = () => (over || (over = true, note({ done: true }), setTimeout(() => process.exit(0), 300)));
function dial() {
  const c = connect(sock);
  let buf = Buffer.alloc(0);
  let head = true;
  let open = false;
  const send = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    const n = body.length;
    const key = Buffer.from([1, 2, 3, 4]);
    const header = n < 126 ? Buffer.from([0x81, 0x80 | n]) : Buffer.from([0x81, 0xfe, n >> 8, n & 0xff]);
    c.write(Buffer.concat([header, key, Buffer.from(body.map((byte, i) => byte ^ key[i & 3]))]));
  };
  const type = (n, input) => send({ id: "words" + n, method: "turn/start", params: { threadId: "t1", clientUserMessageId: "mine-" + n, input } });
  const on = (message) => {
    if (process.env.RETYPE && message.error && ["words0", "words1"].includes(message.id)) {
      type(message.id === "words0" ? 1 : 2, JSON.parse(process.env.INPUTS)[0]);
    }
    note({ got: message });
    if (process.env.GO && message.id === "words0" && message.error) setTimeout(() => process.exit(0), Number(process.env.GO));
    if (message.id === "init") send({ id: "resume", method: "thread/resume", params: { threadId: "t1" } });
    if (message.id === "resume") {
      open = true;
      resumes += 1;
      // As the real one does to title a conversation: an ephemeral thread beside the one on screen.
      send({ id: "side", method: "thread/start", params: { ephemeral: true } });
      deadline = undefined;
      if (resumes === 1 && process.env.SLOW) (c.pause(), setTimeout(() => c.resume(), 1_200));
      if (resumes === 1 && process.env.TYPE) {
        let n = 0;
        const typing = setInterval(() => (c.destroyed ? clearInterval(typing) : send({ id: "typed" + n++, method: "thread/list", params: {} })), 50);
        typing.unref();
      }
      if (resumes === 1 && process.env.SAY) for (const [n, input] of JSON.parse(process.env.INPUTS).entries()) type(n, input);
      if (resumes === 1 && process.env.GO_TYPED) setTimeout(() => process.exit(0), Number(process.env.GO_TYPED));
      if (resumes === 1 && process.env.SEND) send({ id: "first", method: "turn/start", params: {} });
      if (log.some((event) => event.closed) || file !== process.env.LOG) setTimeout(done, 2_500);
    }
    if (message.method === "item/tool/requestUserInput") {
      asked = message.id;
      if (process.env.EMPTY_PICKER) send({ id: asked, result: { answers: {} } });
    }
    if (message.method === "modelProvider/authRecoveryStarted" && message.params.threadId === "t1") {
      if (process.env.ANSWER && asked !== undefined) send({ id: asked, result: { answers: {} } });
      if (process.env.AT && message.params.message.startsWith(process.env.AT) && !log.some((event) => event.typed)) {
        note({ typed: true });
        for (const [n, input] of JSON.parse(process.env.INPUTS).entries()) type(n, input);
        if (process.env.LEAVE) setTimeout(() => process.exit(0), 300);
      }
      if (process.env.ENTER) send({ id: "enter", method: "turn/start", params: {} });
      if (process.env.QUIT) setTimeout(() => process.exit(0), 100);
    }
  };
  c.on("connect", () => c.write("GET / HTTP/1.1\\r\\nHost: localhost\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"));
  c.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (head) {
      const end = buf.indexOf("\\r\\n\\r\\n");
      if (end < 0) return;
      buf = buf.subarray(end + 4);
      head = false;
      send({ id: "init", method: "initialize", params: {} });
    }
    for (;;) {
      if (buf.length < 2) return;
      let n = buf[1] & 0x7f;
      let at = 2;
      if (n === 126) {
        if (buf.length < 4) return;
        n = buf.readUInt16BE(2);
        at = 4;
      }
      if (buf.length < at + n) return;
      const op = buf[0] & 0x0f;
      const payload = buf.subarray(at, at + n);
      buf = buf.subarray(at + n);
      if (op === 1) on(JSON.parse(payload));
      if (op === 8) c.end();
    }
  });
  c.on("error", () => {});
  c.on("close", () => {
    note({ closed: true, open });
    deadline ??= Date.now() + ${BUDGET_MS};
    if (Date.now() < deadline) return setTimeout(dial, 100);
    note({ gaveUp: true });
    setTimeout(() => process.exit(3), 100);
  });
}
dial();
setTimeout(() => process.exit(4), Number(process.env.STAY_MS ?? 30_000));
`;

const serverFrame = (op, payload) => Buffer.concat([payload.length < 126 ? Buffer.from([0x80 | op, payload.length]) : Buffer.from([0x80 | op, 126, payload.length >> 8, payload.length & 0xff]), payload]);
const closeFrame = (code, reason) => serverFrame(8, Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)]));

/** A server whose session is up, goes away `dropAfterMs` after the TUI's thread/resume (`drop`: how), is away (404) for
 *  `awayMs`, then is up again. `then`: what an upgrade gets while it is away, in place of the 404 ({ status, message }).
 *  `readAway`: the run's read while it is away, or that of the nth such read. `silent`: methods it never answers. `ask`: a question it asks the TUI.
 *  `paused`: from the drop the run is paused idle, its read saying so and its attach not up, until an attach that asks to
 *  wake it. `take(n, post)`: the answer to the nth message posted ({ status, body, afterMs }; undefined: the connection drops), a 202
 *  bringing the session back, but for one marked `away`. `sends`: the error each turn/start is refused with while the session is up for the first time,
 *  a warning in its words before it, as a session refuses one; it goes away `dropAfterMs` after the first, or, `held`, once
 *  a message is posted, the run reading stopped all the while, as one that holds its computer does (`tookAtFirst`: the first does, answered or not). `refused(n, over)`: the `refused_messages` of its nth read, `over` once the session went. */
async function standIn(t, { dropAfterMs = 300, awayMs = 4_000, drop = "close", then, readAway, silent = [], ask = false, dropBeforeResume = false, paused = false, pings, flood, refused, take, tookAtFirst = false, sends, held = false, tells = [] } = {}) {
  const seen = { turns: [], upgrades: [], requests: [], answers: [], whilePaused: [], posts: [], postedAt: [], droppedAt: undefined, reads: 0, readsAway: 0 };
  let woken = false;
  const parked = () => paused && droppedAt !== undefined && !woken;
  let droppedAt;
  let took = false;
  const away = () => droppedAt !== undefined && !took && Date.now() - droppedAt < awayMs;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/runs/run-7" && held && seen.turns.length && droppedAt === undefined) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(STOPPED.body));
    if (req.method === "GET" && req.url === "/v2/runs/run-7") {
      const read = (away() && (typeof readAway === "function" ? readAway(++seen.readsAway) : readAway)) || { status: 200, body: { run_id: "run-7", status: "working", ...(parked() ? { state: "idle", idle_paused: true } : {}), ...(refused ? { refused_messages: refused(++seen.reads, droppedAt !== undefined) } : {}) } };
      return res.writeHead(read.status, { "content-type": "application/json" }).end(JSON.stringify(read.body));
    }
    if (req.method === "POST" && req.url === "/v2/runs/run-7/messages") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      return void req.on("end", () => {
        seen.posts.push({ key: req.headers["idempotency-key"], ...JSON.parse(body) });
        seen.postedAt.push(Date.now());
        const answer = take(seen.posts.length, seen.posts.at(-1));
        took = tookAtFirst || (answer?.status === 202 && !answer.away);
        if (held && took) setTimeout(() => seen.go(), 1_500);
        if (!answer) return req.socket.destroy();
        setTimeout(() => res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body ?? { run_id: "run-7", message_id: "m-1" })), answer.afterMs ?? 0).unref();
      });
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization, at: Date.now() });
    socket.on("error", () => {});
    if (parked()) {
      const wake = req.headers["agentrun-wake"] !== undefined;
      seen.whilePaused.push(wake ? "wake" : "dial");
      if (!wake) return socket.end("HTTP/1.1 404 No\r\nContent-Length: 0\r\n\r\n");
      woken = true;
    }
    if (away()) {
      const status = then?.status ?? 404;
      const body = then?.message ? JSON.stringify({ error: { code: "refused", message: then.message } }) : "";
      return socket.end(`HTTP/1.1 ${status} No\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    const send = (message) => socket.writable && socket.write(serverFrame(1, Buffer.from(JSON.stringify(message))));
    const go = () => {
      seen.droppedAt = droppedAt = Date.now();
      // `drop`: the session's own close (1001, "the session stopped"), the connection lost with no close, or a close that is
      // the TUI's to have ({ code, reason }).
      if (drop === "close") socket.end(closeFrame(1001, "the session stopped"));
      else if (drop === "lost") socket.destroy();
      else if (drop === "silent") return;
      else socket.end(closeFrame(drop.code, drop.reason));
    };
    const read = wholeFrames({
      pass: () => {},
      close: () => socket.end(),
      frame: ({ op, payload }) => {
        if (op !== 1) return;
        const message = JSON.parse(payload);
        if (message.method === undefined) return void seen.answers.push(message);
        seen.requests.push(message.method);
        if (dropBeforeResume && message.method === "thread/resume" && droppedAt === undefined) return go();
        if (silent.includes(message.method)) return;
        if (message.method === "turn/start") seen.turns.push(message.params.clientUserMessageId);
        if (sends && message.method === "turn/start" && droppedAt === undefined) {
          seen.go = go;
          if (seen.turns.length === 1 && !held) setTimeout(go, dropAfterMs);
          send({ method: "warning", params: { threadId: "t1", message: sends.message } });
          return send({ id: message.id, error: sends });
        }
        const thread = { "thread/resume": { id: "t1" }, "thread/start": { id: "side", ephemeral: true } }[message.method];
        send({ id: message.id, result: thread ? { thread } : {} });
        if (message.method === "thread/resume" && droppedAt === undefined) {
          for (const one of tells) send(one);
          if (ask) send({ id: "q1", method: "item/tool/requestUserInput", params: {} });
          // `flood`: binary frames, after the first pings, that the TUI does not read (it is slow), so the link's own reading is held back.
          if (flood) setTimeout(() => { for (let n = 0; n < flood; n++) socket.write(serverFrame(2, Buffer.alloc(60_000))); }, 300);
          if (pings && droppedAt === undefined) {
            // `pings.count` pings `pings.everyMs` apart (none: a server that never pings); then `go` runs as `drop` says.
            let sent = 0;
            const beat = setInterval(() => (sent++ < pings.count && socket.writable ? socket.write(serverFrame(9, Buffer.alloc(0))) : clearInterval(beat)), pings.everyMs);
            socket.once("close", () => clearInterval(beat));
          }
          if (!sends) setTimeout(go, dropAfterMs);
        }
      },
    });
    socket.on("data", read);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

async function attach(t, name, options, codexEnv = {}) {
  const { dir, env } = scratchOf(name);
  for (const key of ["CODEX_HOME", "AGENTRUN_CODEX_HOME", "CODEX_BIN"]) delete env[key];
  env.XDG_CACHE_HOME = join(dir, ".cache");
  const codex = join(dir, "codex.mjs");
  writeFileSync(codex, GIVING_UP_CODEX);
  chmodSync(codex, 0o755);
  const { seen, base } = await standIn(t, options);
  const log = join(dir, "log.json");
  const started = Date.now();
  const out = await cli(onTerminal({ ...env, ...codexEnv, AGENTRUN_API_KEY: TOKEN, LOG: log }), ["codex", "--run", "run-7", "--base-url", base, "--codex", codex], { cwd: dir, ...(options.input ? { input: options.input } : {}) });
  const events = existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : [];
  const got = events.filter((event) => event.got).map((event) => event.got);
  const woken = existsSync(`${log}.woken`) ? JSON.parse(readFileSync(`${log}.woken`, "utf8")) : undefined;
  return { out, seen, events, got, woken, ms: Date.now() - started, notices: got.filter((message) => message.method?.startsWith("modelProvider/authRecovery")).map((message) => message.params.message), answer: (id) => got.find((message) => message.id === id) };
}

for (const drop of ["close", "lost"]) {
  test(`a session away longer than Codex tries for (${drop === "close" ? "closed with 1001" : "the connection lost"}): the TUI's connection is held, said once, and Codex comes back by itself; a message typed meanwhile goes back to its box`, { timeout: 60_000 }, async (t) => {
    const { out, seen, events, notices, answer } = await attach(t, `gap-${drop}`, { drop }, { ENTER: "1" });
    assert.ok(!events.some((event) => event.gaveUp), "Codex's own tries never ran out");
    assert.equal(out.code, 0, out.err);
    assert.deepEqual(notices, [SAY_AWAY, SAY_BACK]);
    assert.deepEqual(answer("enter")?.error, { code: -32600, message: NOT_SENT });
    assert.ok(!seen.requests.includes("turn/start"), "never sent, then or after");
    assert.equal(events.filter((event) => event.got?.id === "resume").length, 2, "resumed again once back");
    assert.equal(events.filter((event) => event.closed).length, 1, "Codex saw one close: the one the CLI made once the session was back");
    assert.ok(seen.upgrades.every((dial) => dial.authorization === `Bearer ${TOKEN}` && dial.url === "/v2/runs/run-7/attach/codex"), "each dial on the CLI's token, at the run's route");
  });
}

// A line that dies without a word sends no close. The server pings; the CLI drops a link that has pinged and then gone
// silent for the limit, and the usual redial follows. The limit here is short.
const SILENT = { AGENTRUN_LINE_SILENT_MS: "600" };
const ENDED = { code: 1000, reason: "the run ended" };
// The record of a run whose end is written. Without it the CLI reads a run its server closed as ended for 5 s more.
const CANCELLED = { status: 200, body: { run_id: "run-7", status: "cancelled" } };
// A session away for long enough that the CLI's first dial (250 to 500 ms after the drop) finds it away, with room for a
// busy computer; for the rows that are not about how long it is away.
const AWAY_BRIEFLY_MS = 2_000;

for (const [name, typing] of [["", false], [", the person typing all the while", true]])
  test(`a line that pings and goes silent without closing${name}: one redial, the TUI told and back, its draft kept`, { timeout: 60_000 }, async (t) => {
    const [{ out, seen, events, notices }, lost] = await Promise.all([
      attach(t, `silent-${typing}`, { drop: "silent", awayMs: 0, dropAfterMs: 400, pings: { count: 3, everyMs: 100 }, silent: ["thread/list"] }, { ...SILENT, ...(typing ? { TYPE: "1" } : {}) }),
      attach(t, "silent-baseline", { drop: "lost", awayMs: 0, dropAfterMs: 400 }),
    ]);
    assert.equal(out.code, 0, out.err);
    assert.equal(seen.upgrades.length, lost.seen.upgrades.length, "one redial, no burst: as many dials as a plain drop makes");
    assert.deepEqual(notices, [SAY_AWAY, SAY_BACK]);
    assert.equal(events.filter((event) => event.got?.id === "resume").length, 2);
  });

for (const [name, pings, dropAfterMs] of [["pings and no other traffic for longer than the limit", { count: Infinity, everyMs: 100 }, 2_000], ["no ping ever", undefined, 2_000]])
  test(`${name}: the link is not cut`, { timeout: 60_000 }, async (t) => {
    const { out, seen, notices } = await attach(t, `kept-${name.split(" ")[0]}`, { drop: ENDED, awayMs: 60_000, readAway: CANCELLED, dropAfterMs, pings }, SILENT);
    assert.equal(out.code, 0, out.err);
    assert.equal(seen.upgrades.length, 2, "the start's probe and the TUI's connection: no more");
    assert.deepEqual(notices, []);
  });

test("a request the server had when the connection dropped is answered as unconfirmed, and sent once", { timeout: 60_000 }, async (t) => {
  const { out, seen, answer } = await attach(t, "gap-inflight", { awayMs: 0, silent: ["turn/start"] }, { SEND: "1" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(answer("first")?.error, { code: -32603, message: UNCONFIRMED });
  assert.equal(seen.requests.filter((method) => method === "turn/start").length, 1);
});

test("a TUI that reads slowly holds the link's reading back: that is not silence, and the link is not cut", { timeout: 60_000 }, async (t) => {
  const { out, seen, notices, events } = await attach(t, "slow-tui", { drop: ENDED, awayMs: 60_000, readAway: CANCELLED, dropAfterMs: 2_500, pings: { count: Infinity, everyMs: 100 }, flood: 500 }, { ...SILENT, SLOW: "1" });
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.upgrades.length, 2, "the start's probe and the TUI's connection: no more");
  assert.deepEqual(notices, []);
});

test("a request out when the line dies silently is answered as unconfirmed, and never sent again", { timeout: 60_000 }, async (t) => {
  const { out, seen, answer } = await attach(t, "silent-inflight", { drop: "silent", awayMs: 0, dropAfterMs: 400, pings: { count: 3, everyMs: 100 }, silent: ["turn/start"] }, { ...SILENT, SEND: "1" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(answer("first")?.error, { code: -32603, message: UNCONFIRMED });
  assert.equal(seen.requests.filter((method) => method === "turn/start").length, 1);
});

test("a question of the server's answered while the session is away goes nowhere, and nothing waits on it", { timeout: 60_000 }, async (t) => {
  const { out, seen } = await attach(t, "gap-question", { ask: true, awayMs: AWAY_BRIEFLY_MS }, { ANSWER: "1" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.answers, []);
});

test("a drop before the TUI has its conversation closes it as it did, for Codex's own tries", { timeout: 60_000 }, async (t) => {
  const { events, notices } = await attach(t, "gap-early", { dropBeforeResume: true, awayMs: 500 });
  assert.deepEqual(notices, []);
  assert.equal(events.find((event) => event.closed)?.open, false);
});

test("Codex quit while the session is away: the command ends, and dials no more", { timeout: 60_000 }, async (t) => {
  const { out, seen, ms } = await attach(t, "gap-quit", { awayMs: 60_000 }, { QUIT: "1" });
  assert.equal(out.code, 0, out.err);
  assert.ok(ms < 10_000, `ended in ${ms} ms`);
  const dials = seen.upgrades.length;
  await sleep(2_500);
  assert.equal(seen.upgrades.length, dials);
});

test("a run whose session closes before its end is written is read until it is: its end and the message it did not take are said after Codex", { timeout: 60_000 }, async (t) => {
  const of = (status, refused_messages) => ({ status: 200, body: { run_id: "run-7", status, refused_messages } });
  const readAway = (n) => (n <= 3 ? of("working") : of("cancelled", [{ message_id: "m-3", reason: "The run was cancelled, so it did not run.", refused_at: "2026-12-24T05:00:00Z" }]));
  const { out, seen } = await attach(t, "gap-end-late", { drop: ENDED, awayMs: 60_000, dropAfterMs: 1_500, readAway });
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.readsAway, 4);
  assert.match(out.err, /^agentrun: message m-3 to this run: The run was cancelled, so it did not run\.$/m);
  assert.match(out.err, /agentrun codex: run run-7 ended \(cancelled\)/);
});

const words = (text) => [{ type: "text", text, text_elements: [] }];
const ASKED_AT = "2026-12-24T05:00:00.000Z";
const ASKS = { status: 200, body: { run_id: "run-7", status: "input_required", pending: { kind: "question", question: "Which colour?", asked_at: ASKED_AT } } };
const PAUSED_ASKS = { status: 200, body: { ...ASKS.body, pending: { ...ASKS.body.pending, kind: "stopped", pause: "question" } } };
const DONE = { status: 200, body: { run_id: "run-7", status: "completed" } };
const TOOK = { status: 202 };
const SAY_ASKS = "The run asks: Which colour? Your next message here is the answer.";
const SAY_DONE = "The run is finished. Your next message here goes on with it.";

test("a run its host paused at its question waits for that answer, and is not a stopped one", () => {
  for (const stays of [false, true]) assert.deepEqual(waitsFor(PAUSED_ASKS.body, stays), waitsFor(ASKS.body, stays));
  assert.equal(waitsFor({ ...ASKS.body, pending: { kind: "stopped" } }, true).words, "The run was stopped. Your next message here goes on with it.");
});

test("a message the run did not take goes back into its box with the run's words; one with a picture is not sent", { timeout: 60_000 }, async (t) => {
  const refusal = { status: 409, body: { error: { code: "question_moved_on", message: "The run asks something else now." } } };
  const no = await attach(t, "waits-refused", { awayMs: AWAY_BRIEFLY_MS, readAway: ASKS, take: () => refusal }, { AT: SAY_ASKS, INPUTS: JSON.stringify([words("red"), [{ type: "localImage", path: "/a.png" }]]) });
  assert.equal(no.seen.posts.length, 1, "a picture is not sent");
  assert.deepEqual(no.answer("words0").error, { code: -32600, message: "Not sent: The run asks something else now." });
  assert.equal(no.answer("words1").error.code, -32600);
});

const QUESTION_TOLD = { method: "item/completed", params: { threadId: "t1", turnId: "u1", item: { type: "agentMessage", id: "call_1", text: "Which colour?", agentrunAsked: true } } };
for (const [name, tells, line] of [
  ["was shown the question as the agent's message: it is not said again", [QUESTION_TOLD], "Your next message here is the answer."],
  ["was shown an earlier question, a turn since: the run's question is said", [QUESTION_TOLD, { method: "turn/started", params: { threadId: "t1", turn: { id: "u2" } } }], SAY_ASKS],
])
  test(`a terminal whose session closes at a question, having ${name.replace(/^was/, "been")}`, { timeout: 60_000 }, async (t) => {
    const { notices } = await attach(t, `told-${tells.length}`, { tells, awayMs: AWAY_BRIEFLY_MS, readAway: ASKS }, { STAY_MS: "4000" });
    assert.deepEqual(notices.filter((notice) => notice !== SAY_AWAY && notice !== SAY_BACK), [line]);
  });

test("leaving the picker empty for a question already on screen gives just the reminder", { timeout: 60_000 }, async (t) => {
  const { askedWords, questionsOf } = await import("../../serve/dist/questions.js");
  const { pendingOf } = await import("../../serve/dist/run-view.js");
  const args = { questions: [{ question: "Which size?", options: [{ label: "Small" }, { label: "Large" }] }] };
  const item = { ...QUESTION_TOLD.params.item, text: askedWords(args) };
  const pending = pendingOf([{ kind: "waiting", timestamp: ASKED_AT, questions: questionsOf(args) }]);
  assert.match(pending.question, /Small.*Large/);
  const tells = [{ ...QUESTION_TOLD, params: { ...QUESTION_TOLD.params, item } }];
  const readAway = { ...ASKS, body: { ...ASKS.body, pending } };
  const { notices, got, seen } = await attach(t, "shown-choices", { tells, awayMs: AWAY_BRIEFLY_MS, readAway }, { STAY_MS: "4000", EMPTY_PICKER: "1" });
  assert.equal(got.filter((message) => message.method === "item/tool/requestUserInput").length, 1);
  assert.deepEqual(seen.answers, []);
  assert.deepEqual(seen.posts, []);
  assert.deepEqual(notices.filter((notice) => notice !== SAY_AWAY && notice !== SAY_BACK), ["Your next message here is the answer."]);
});

const nextQuestion = (question, id, at = "2026-12-24T05:01:00.000Z") => ({
  status: 200,
  body: { ...ASKS.body, pending: { kind: "question", question, id, asked_at: at } },
});

for (const [name, tells, readAway, expected] of [
  ["answered elsewhere while disconnected", [QUESTION_TOLD], nextQuestion("Which size? [Small, Large]"), ["The run asks: Which size? [Small, Large] Your next message here is the answer."]],
  ["same words with a different item id", [QUESTION_TOLD], nextQuestion("Which colour?", "call_2"), [SAY_ASKS]],
  ["same words asked again without an item id", [QUESTION_TOLD], (n) => n === 1 ? ASKS : nextQuestion("Which colour?"), ["Your next message here is the answer.", SAY_ASKS]],
  ["same words asked during the gap before the first read", [QUESTION_TOLD], (n) => n === 1 ? nextQuestion("Which colour?", undefined, new Date().toISOString()) : undefined, [SAY_ASKS]],
  ["shown in a thread read with the same item id", [{ id: "read", result: { thread: { turns: [{ items: [QUESTION_TOLD.params.item] }] } } }], nextQuestion("Which colour?", "call_1"), ["Your next message here is the answer."]],
  ["never shown", [], ASKS, [SAY_ASKS]],
]) {
  test(`question after disconnect: ${name}`, { timeout: 60_000 }, async (t) => {
    const { notices } = await attach(t, "next-question", { tells, awayMs: AWAY_BRIEFLY_MS, readAway }, { STAY_MS: "4000" });
    assert.deepEqual(notices.filter((notice) => notice !== SAY_AWAY && notice !== SAY_BACK), expected);
  });
}

const busy = (retry_after_ms) => ({ status: 503, body: { error: { code: "unavailable", message: "The server is busy.", retryable: true, retry_after_ms } } });

test("a message the server can't take yet goes back into its box at once, with the server's words and when to send it again", { timeout: 60_000 }, async (t) => {
  const { seen, answer } = await attach(t, "waits-busy", { awayMs: AWAY_BRIEFLY_MS, readAway: ASKS, take: () => busy(200) }, { AT: SAY_ASKS, INPUTS: JSON.stringify([words("red")]) });
  assert.equal(seen.posts.length, 1);
  assert.deepEqual(answer("words0").error, { code: -32600, message: "Not sent: The server is busy. Send it again in about 1 s." });
});

test("a refusal for now is one try and \"Not sent\", in seconds or minutes; after a try with no answer, or while the first is still at work, it says nothing of the message", async () => {
  const target = { base: "http://127.0.0.1:1/v2", token: TOKEN };
  const typed = async (...answers) => {
    let tries = 0;
    const request = async (client) => {
      const answer = answers[tries++];
      if (!answer) throw new Error("lost");
      return { code: client.refused({ status: answer.status, headers: { get: () => answer.after ?? null } }, Buffer.from(JSON.stringify(answer.body))) };
    };
    const why = await messagePost({ cli: { clientOf: () => ({}), request }, target, io: {}, runId: "run-7", againMs: 1 })("red", { at: ASKED_AT }, "k1");
    return [tries, why.words];
  };
  const refusal = (status, code, fields) => ({ status, body: { error: { code, message: "Busy.", retryable: true, ...fields } } });
  assert.deepEqual(await typed({ ...refusal(503, "unavailable"), after: "89" }), [1, "Not sent: Busy. Send it again in about 89 s."]);
  assert.deepEqual(await typed(refusal(429, "rate_limited", { retry_after_ms: 90_000 })), [1, "Not sent: Busy. Send it again in about 2 min."]);
  assert.deepEqual(await typed(refusal(503, "unavailable", { retry_after_ms: 20 * 60_000 })), [1, "Not sent: Busy. Send it again in about 20 min."]);
  const later = refusal(503, "unavailable", { retry_after_ms: 200 });
  const working = refusal(409, "idempotency_in_progress", { retry_after_ms: 200 });
  for (const answers of [[undefined, later, later], [working, working, working]]) assert.match((await typed(...answers))[1], /^Not confirmed/);
});

const limited = (retry_after_ms) => ({ status: 429, body: { error: { code: "rate_limited", message: "Busy.", retryable: true, retry_after_ms } } });

for (const refusal of [limited, busy]) {
  for (const wait of [20_000, undefined]) {
    const { status, body } = refusal(wait);
    test(`a message not confirmed and typed again stays not confirmed after a ${status} ${wait ? "with" : "without"} a wait`, async () => {
      const keys = [];
      const request = async (client, { headers }) => {
        keys.push(headers["idempotency-key"]);
        if (keys.length <= 3) throw new Error("lost");
        return { code: client.refused({ status, headers: { get: () => null } }, Buffer.from(JSON.stringify(body))) };
      };
      const post = messagePost({ cli: { clientOf: () => ({}), request }, target: {}, io: {}, runId: "run-7", againMs: 1 });
      const first = await post("red", { at: ASKED_AT }, "k1");
      assert.equal(first.unsure, true);
      assert.match(first.words, /^Not confirmed/);
      assert.equal(keys.length, 3);
      const why = await post("red", { at: ASKED_AT }, "k1");
      assert.equal(why.unsure, true);
      assert.equal(why.words, wait ? first.words + " The server can't take it yet: wait about 20 s first." : first.words);
      assert.deepEqual(keys, Array(wait ? 4 : 6).fill("k1"));
    });
  }
}

test("the terminal keeps one key through lost replies, a rate limit and acceptance", { timeout: 60_000 }, async (t) => {
  const take = (n) => n <= 3 ? undefined : n === 4 ? limited(20_000) : TOOK;
  const { seen, answer } = await attach(t, "waits-limited", { awayMs: 60_000, readAway: ASKS, take }, { AT: SAY_ASKS, INPUTS: JSON.stringify([words("red")]), RETYPE: "1" });
  const keys = seen.posts.map(({ key }) => key);
  assert.ok(keys[0]);
  assert.deepEqual(keys, Array(5).fill(keys[0]));
  assert.match(answer("words1").error.message, /^Not confirmed/);
  assert.ok(answer("words2").result.turn.id);
});

test("a message not confirmed and typed again stays not confirmed when the server then says not yet with a 503", async () => {
  const answers = [];
  const request = async (client) => {
    const answer = answers.shift();
    if (!answer) throw new Error("lost");
    return { code: client.refused({ status: 503, headers: { get: () => null } }, Buffer.from(JSON.stringify(answer))) };
  };
  const post = messagePost({ cli: { clientOf: () => ({}), request }, target: { base: "http://127.0.0.1:1/v2", token: TOKEN }, io: {}, runId: "run-7", againMs: 1 });
  assert.equal((await post("red", { at: ASKED_AT }, "k1")).unsure, true);
  answers.push(...Array(3).fill({ error: { code: "unavailable", message: "Busy.", retryable: true, retry_after_ms: 200 } }));
  const why = await post("red", { at: ASKED_AT }, "k1");
  assert.deepEqual([why.words.slice(0, 13), why.unsure], ["Not confirmed", true]);
});

test("a message is refused only on an answer that says so: with none, a fault, or its first send still at work, it goes again under its key, then reads as not confirmed", async () => {
  const target = { base: "http://127.0.0.1:1/v2", token: TOKEN };
  const typed = async (...answers) => {
    const keys = [];
    const request = async (client, { headers }) => {
      const answer = answers[keys.push(headers["idempotency-key"]) - 1];
      if (!answer) throw new Error("lost");
      return answer === TOOK ? { bytes: Buffer.from("{}") } : { code: client.refused({ status: answer[0], headers: { get: () => null } }, Buffer.from(JSON.stringify({ error: { code: answer[1], message: "words" } }))) };
    };
    const why = await messagePost({ cli: { clientOf: () => ({}), request }, target, io: {}, runId: "run-7", againMs: 1 })("red", { at: ASKED_AT }, "k1");
    assert.ok(keys.every((key) => key === "k1"));
    return [keys.length, why?.words.slice(0, 13), why?.unsure];
  };
  const working = [409, "idempotency_in_progress"];
  assert.deepEqual(await typed(undefined, working, TOOK), [3, undefined, undefined]);
  for (const answer of [undefined, working, [503, "unavailable"], [408, "timeout"]]) assert.deepEqual(await typed(answer, answer, answer), [3, "Not confirmed", true], String(answer));
  const limited = [429, "rate_limited"];
  assert.deepEqual(await typed(limited), [1, "Not sent: wor", undefined]);
  assert.deepEqual(await typed(undefined, limited, limited), [3, "Not confirmed", true]);
  assert.deepEqual(await typed(undefined, [409, "question_moved_on"]), [2, "Not sent: wor", undefined]);
});

test("a message not confirmed goes under its key when it is typed again, until the session is back or an answer settles it", { timeout: 60_000 }, async () => {
  const keys = [];
  const answers = [{ words: "Not confirmed", unsure: true }, { words: "Not sent" }, { words: "Not confirmed", unsure: true }, undefined];
  let up = false;
  const gaps = codexGaps({ dialSession: async () => (up ? "up" : { words: SAY_DONE, takes: { ended: true } }), post: async (_text, _takes, key) => (keys.push(key), answers[keys.length - 1]), over: () => false, random: () => 0 });
  const masked = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    return Buffer.concat([Buffer.from([0x81, ...(body.length < 126 ? [0x80 | body.length] : [0x80 | 126, body.length >> 8, body.length & 0xff]), 0, 0, 0, 0]), body]);
  };
  const attached = async () => {
    const local = new PassThrough();
    const remote = new PassThrough();
    const link = gaps.link(local, remote);
    const tui = (id, method, params = {}) => link.fromClient(masked({ id, method, params }));
    tui("resume", "thread/resume");
    link.fromServer(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
    link.fromServer(serverFrame(1, Buffer.from(JSON.stringify({ id: "resume", result: { thread: { id: "t1" } } }))));
    link.fromServer(closeFrame(1001, "the session stopped"));
    while (!gaps.waits()) await sleep(10);
    return { local, link, type: async () => { const n = keys.length; tui(`w${n}`, "turn/start", { threadId: "t1", input: words("go on") }); while (keys.length === n) await sleep(5); await sleep(20); } };
  };
  const first = await attached();
  for (let n = 0; n < 3; n++) await first.type();
  assert.equal(keys[0], keys[1], "not confirmed: the same key");
  assert.notEqual(keys[1], keys[2], "refused: settled");
  up = true;
  while (!first.local.destroyed) await sleep(10);
  first.link.gone();
  up = false;
  const next = await attached();
  await next.type();
  assert.notEqual(keys[2], keys[3], "the session was back: a new message");
  next.link.gone();
});

const STOPPED = { status: 200, body: { run_id: "run-7", status: "input_required", pending: { kind: "stopped" } } };
const OVER_WORDS = "agentrun: the run ended before it took this message, so it was not sent. Send it again";
/** A session's refusal of a message once its run has ended, or a stop of it is asked. */
const RUN_OVER = { code: -32000, message: OVER_WORDS, data: { error: { code: "precondition_failed", message: OVER_WORDS, details: { reason: "mode_not_expected", mode: "follow_up" } } } };
const ENDS = { code: 1000, reason: "the run ended" };
const BEHIND = "Not sent: your message before this one was not. Send that one first.";
const ENDING = "agentrun: the run is still ending. Your message is in, and goes on once the run has ended; a computer that is held has to be released first.";
const heard = (got) => got.map((message) => message.method).filter((method) => method === "warning");

for (const [name, readAway] of [["stopped", STOPPED], ["completed", DONE]]) {
  test(`a message refused because the run was ${name}: sent to the run once its connection has closed, once, under the id Codex gave it, and never told to Codex as refused`, { timeout: 60_000 }, async (t) => {
    const { out, seen, got, answer } = await attach(t, `over-${name}`, { sends: RUN_OVER, dropAfterMs: 1_000, drop: ENDS, awayMs: 60_000, readAway, take: () => TOOK }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]) });
    assert.equal(out.code, 0, out.err);
    assert.deepEqual(seen.posts, [{ key: "mine-0", content: "go on", expect_mode: "follow_up" }]);
    assert.ok(seen.postedAt[0] >= seen.droppedAt, "nothing before the connection closed");
    assert.ok(answer("words0")?.result?.turn.id, JSON.stringify(answer("words0")));
    assert.equal(got.find((message) => message.method === "item/completed")?.params.item.clientId, "mine-0", "said back, so Codex keeps none to send");
    assert.deepEqual(heard(got), [], "no warning that says to send it again");
    assert.deepEqual(seen.turns, ["mine-0"], "nothing twice after the reconnect");
    assert.ok(got.filter((message) => message.id === "resume").length === 2, "Codex is back on the run");
  });
}

test("a message refused for the run's end whose reply is lost goes again under the same id", { timeout: 60_000 }, async (t) => {
  const { seen, answer } = await attach(t, "over-lost", { sends: RUN_OVER, dropAfterMs: 300, drop: ENDS, awayMs: 60_000, readAway: STOPPED, take: (n) => (n === 1 ? undefined : TOOK) }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]) });
  assert.deepEqual(seen.posts.map(({ key }) => key), ["mine-0", "mine-0"]);
  assert.ok(answer("words0")?.result?.turn.id);
});

test("a message refused for the run's end that the run does not take after it: back in its box with the run's own sentence, and the terminal stays at the stopped run", { timeout: 60_000 }, async (t) => {
  const broke = { status: 402, body: { error: { code: "budget_reached", message: "The workspace has no credit left." } } };
  const { out, seen, answer, notices } = await attach(t, "over-refused", { sends: RUN_OVER, dropAfterMs: 300, drop: ENDS, awayMs: 60_000, readAway: STOPPED, take: () => broke }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]), GO: "7000" });
  assert.equal(seen.posts.length, 1);
  assert.deepEqual(answer("words0").error, { code: -32600, message: "Not sent: The workspace has no credit left." });
  assert.deepEqual(notices, ["The run was stopped. Your next message here goes on with it."]);
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /run run-7 ended \(stopped\)[^\n]*\n {2}To go on with it: agentrun codex --run run-7/);
});

test("a message refused for any other reason is told to Codex as it came, and nothing is sent for it", { timeout: 60_000 }, async (t) => {
  const others = [{ code: -32000, message: "agentrun: the check refused it", data: { error: { code: "precondition_failed", message: "no", details: { reason: "question_not_pending" } } } }, { code: -32000, message: OVER_WORDS }];
  await Promise.all(others.map(async (sends, n) => {
    const { seen, got, answer } = await attach(t, `over-other-${n}`, { sends, dropAfterMs: 500, drop: ENDS, awayMs: 60_000, readAway: DONE, take: () => TOOK }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]), GO: "2500" });
    assert.deepEqual(answer("words0").error, sends);
    assert.deepEqual(heard(got), ["warning"]);
    assert.deepEqual(seen.posts, []);
  }));
});

test("several messages refused for the run's end go to the run each once, in the order typed", { timeout: 60_000 }, async (t) => {
  const { seen, got, answer } = await attach(t, "over-queue", { sends: RUN_OVER, dropAfterMs: 500, drop: ENDS, awayMs: 60_000, readAway: STOPPED, take: () => TOOK }, { SAY: "1", INPUTS: JSON.stringify([words("one"), words("two"), words("three")]) });
  assert.deepEqual(seen.posts, ["one", "two", "three"].map((content, n) => ({ key: `mine-${n}`, content, expect_mode: "follow_up" })));
  assert.ok(seen.postedAt[0] >= seen.droppedAt, "nothing before the connection closed");
  for (const id of ["words0", "words1", "words2"]) assert.ok(answer(id)?.result?.turn.id, id);
  assert.deepEqual(got.filter((message) => message.method === "item/completed").map((message) => message.params.item.clientId), ["mine-0", "mine-1", "mine-2"]);
  assert.equal(seen.turns.length, 3, "nothing twice after the reconnect");
});

test("several messages refused for the run's end, the first not taken after it: that one and those behind it back in the box, none sent out of turn", { timeout: 60_000 }, async (t) => {
  const broke = { status: 402, body: { error: { code: "budget_reached", message: "The workspace has no credit left." } } };
  const { seen, answer } = await attach(t, "over-queue-refused", { sends: RUN_OVER, dropAfterMs: 300, drop: ENDS, awayMs: 60_000, readAway: STOPPED, take: () => broke }, { SAY: "1", INPUTS: JSON.stringify([words("one"), words("two")]), GO: "3000" });
  assert.deepEqual(seen.posts.map(({ content }) => content), ["one"]);
  assert.deepEqual([answer("words0").error.message, answer("words1").error.message], ["Not sent: The workspace has no credit left.", BEHIND]);
});

/** What a run answers its messages with, by the server's rules: `reads()` is what it takes a message as now (`answer` while it
 *  waits for one), `closing()` whether it takes no steer. `written`: each message it has, as what. A key names one request:
 *  a refused steer's is settled as never written (its refusal, said again, names no
 *  mode), a refused follow_up's is free. */
function ruled(reads, { closing = () => false } = {}) {
  const written = [];
  const keys = new Map();
  const refuses = (mode) => ({ status: 412, body: { error: { code: "precondition_failed", message: "Not sent.", details: { reason: "mode_not_expected", mode } } } });
  const take = ({ key, ...body }) => {
    const said = JSON.stringify(body);
    const first = keys.get(key);
    if (first && first.said !== said) return { status: 409, body: { error: { code: "idempotency_mismatch", message: "Another request had this key." } } };
    if (first) return first.answer;
    const mode = reads(written);
    const expected = body.expect_mode;
    const no = expected && expected !== mode ? refuses(mode) : expected === "steer" && closing() ? refuses("follow_up") : undefined;
    if (!no) written.push([body.content, mode]);
    if (!no || expected === "steer") keys.set(key, { said, answer: no ? refuses() : TOOK });
    return no ?? TOOK;
  };
  return { written, take };
}

for (const [name, pending, says] of [
  ["asks a question", ASKS.body.pending, SAY_ASKS],
  ["waits for an approval", { kind: "approval", tool: "bash" }, "The run waits for your approval of bash in the console."],
]) test(`three messages refused for the run's end, and the run, back with the first, ${name}: the others go back into the box, never sent as the answer`, { timeout: 60_000 }, async (t) => {
  const run = ruled((written) => (written.length ? "answer" : "follow_up"));
  const { answer, notices } = await attach(t, `over-then-${pending.kind}`, { sends: RUN_OVER, dropAfterMs: 300, drop: ENDS, awayMs: 60_000, readAway: () => (run.written.length ? { status: 200, body: { ...ASKS.body, pending } } : STOPPED), take: (_n, post) => ({ ...run.take(post), away: true }) }, { SAY: "1", INPUTS: JSON.stringify([words("one"), words("two"), words("three")]), GO_TYPED: "5000" });
  assert.deepEqual(run.written, [["one", "follow_up"]]);
  assert.ok(answer("words0")?.result?.turn.id);
  assert.deepEqual([answer("words1").error, answer("words2").error], [NO_ANSWER, BEHIND].map((message) => ({ code: -32600, message })));
  assert.deepEqual(notices, [says], "what it waits for is said, never that it was stopped");
});

test("a question shown before the run ended, and the run, back with the message it was sent then, asks it again: it is said in full, though this machine's clock is a minute ahead of the server's", { timeout: 60_000 }, async (t) => {
  const run = ruled((written) => (written.length ? "answer" : "follow_up"));
  let again;
  const asks = () => (again ??= { status: 200, body: { ...ASKS.body, pending: { ...ASKS.body.pending, asked_at: new Date(Date.now() - 60_000).toISOString() } } });
  const { answer, notices } = await attach(t, "over-shown", { tells: [QUESTION_TOLD], sends: RUN_OVER, dropAfterMs: 300, drop: ENDS, awayMs: 60_000, readAway: () => (run.written.length ? asks() : STOPPED), take: (_n, post) => ({ ...run.take(post), away: true }) }, { SAY: "1", INPUTS: JSON.stringify([words("one")]), GO_TYPED: "5000" });
  assert.ok(answer("words0")?.result?.turn.id);
  assert.deepEqual(notices, [SAY_ASKS]);
});

/** `messagePost` on a run that answers by `run.take`; `lost(n)`: whether the nth answer never comes. Also `posts`, all it was sent. */
function posting(run, lost = () => false) {
  const posts = [];
  const request = async (client, { headers, body }) => {
    posts.push({ key: headers["idempotency-key"], ...JSON.parse(body) });
    const answer = run.take(posts.at(-1));
    if (lost(posts.length)) throw new Error("lost");
    return answer.status === 202 ? { bytes: Buffer.from("{}") } : { code: client.refused({ status: answer.status, headers: { get: () => null } }, Buffer.from(JSON.stringify(answer.body))) };
  };
  const target = { base: "http://127.0.0.1:1/v2", token: TOKEN };
  return { posts, post: messagePost({ cli: { clientOf: () => ({}), request }, target, io: {}, runId: "run-7", againMs: 1 }) };
}
const atWork = (written) => (written.length ? "steer" : "follow_up");
const sentAs = (posts) => posts.map(({ key, expect_mode }) => [key, expect_mode]);

test("messages meant for a run that had ended: the first goes on with it, and the next, the run at work by then, into that turn under its own key", async () => {
  const run = ruled(atWork);
  const { posts, post } = posting(run);
  for (const key of ["a", "b"]) assert.equal(await post(key, { next: true }, key), undefined);
  assert.deepEqual(run.written, [["a", "follow_up"], ["b", "steer"]]);
  assert.deepEqual(sentAs(posts), [["a", "follow_up"], ["b", "follow_up"], ["b", "steer"]]);
});

test("a message a run still ending takes in no way yet: said so, nothing written, and never sent without a mode", async () => {
  const run = ruled(atWork, { closing: () => true });
  const { posts, post } = posting(run);
  assert.equal(await post("a", { next: true }, "a"), undefined);
  assert.deepEqual(await post("b", { next: true }, "b"), { words: STILL_ENDING, ending: true });
  assert.deepEqual(run.written, [["a", "follow_up"]]);
  assert.deepEqual(sentAs(posts), [["a", "follow_up"], ["b", "follow_up"], ["b", "steer"]]);
});

test("whichever answer is lost, a message meant for a run that had ended is written once", async () => {
  for (let gone = 1; gone <= 5; gone++) {
    const run = ruled(atWork);
    const { post } = posting(run, (n) => n === gone);
    for (const key of ["a", "b"]) assert.equal(await post(key, { next: true }, key), undefined, `answer ${gone}`);
    assert.deepEqual(run.written, [["a", "follow_up"], ["b", "steer"]], `answer ${gone}`);
  }
  // Not confirmed, then typed again as the next message of a finished run: the same request, under its key.
  const run = ruled(atWork);
  let away = true;
  const { posts, post } = posting(run, () => away && run.written.length === 2);
  await post("a", { next: true }, "a");
  assert.equal((await post("b", { next: true }, "b")).unsure, true);
  away = false;
  assert.equal(await post("b", { ended: "completed" }, "b"), undefined);
  assert.deepEqual([run.written.length, posts.at(-1)], [2, posts.at(-2)]);
});

/** Messages `a`, `b` and `c` refused on a run whose end waits, the connection up: `state.closing` until it has ended, `state.reads`
 *  what it reads as from then on, `state.up` whether its session is. `lost`: posting's. `found`:
 *  what the run is found as with the connection closed. */
function stillEnding({ lost, roundWait = () => 60, found = { words: SAY_DONE, takes: { ended: "stopped" } } } = {}) {
  const state = { closing: true, up: false };
  const run = ruled((written) => (written.length ? (state.reads ?? "steer") : "follow_up"), { closing: () => state.closing });
  const { posts, post } = posting(run, lost);
  const one = terminal({ keptMs: 20, roundWait, dialSession: async () => (state.up ? "up" : found), atEnd: async () => true, post });
  for (const id of ["a", "b", "c"]) one.type(id, id), one.refuse(id);
  return { ...one, state, run, posts, of: (id) => posts.filter(({ content }) => content === id) };
}

test("a run still ending: the message behind the one it has waits, sent again in rounds, each under a key of its own, and goes once when the run takes it, those behind it in order", async () => {
  const { state, run, of, posts, answer, link } = stillEnding();
  await settled(() => of("b").length >= 5);
  assert.deepEqual([run.written, answer("b"), answer("c"), of("c")], [[["a", "follow_up"]], undefined, undefined, []]);
  assert.deepEqual(sentAs(of("b")).slice(0, 4), [["mine-b", "follow_up"], ["mine-b", "steer"], ["mine-b-2", "follow_up"], ["mine-b-2", "steer"]]);
  state.closing = false;
  await settled(() => answer("c"));
  assert.deepEqual(run.written.map(([content]) => content), ["a", "b", "c"]);
  assert.ok(answer("b").result && answer("c").result);
  assert.ok(posts.every(({ expect_mode }) => expect_mode));
  const { length } = posts;
  await sleep(200);
  assert.equal(posts.length, length, "no round after it is in");
  link.gone();
});

test("a run still ending whose connection closes: the message that waits goes then, without its round's wait", async () => {
  const { state, run, of, answer, local, link } = stillEnding({ roundWait: () => 60_000 });
  await settled(() => of("b").length === 2);
  Object.assign(state, { closing: false, up: true });
  link.fromServer(closeFrame(1000, "the run ended"));
  await settled(() => local.destroyed);
  assert.deepEqual(run.written, [["a", "follow_up"], ["b", "steer"], ["c", "steer"]]);
  assert.ok(answer("b").result && answer("c").result, "told before Codex reconnects");
  link.gone();
});

test("a run still ending by the last round, once its connection closed: the message goes back into its box, those behind it too", async () => {
  const { of, answer, link, run } = stillEnding({ roundWait: () => 60_000 });
  await settled(() => of("b").length === 2);
  link.fromServer(closeFrame(1000, "the run ended"));
  await settled(() => answer("c"));
  assert.deepEqual(["b", "c"].map((id) => answer(id).error.message), [STILL_ENDING, BEHIND]);
  assert.deepEqual([run.written.length, of("b").length], [1, 4]);
  link.gone();
});

for (const [name, then, said] of [
  ["it is back, and the message that waited goes once", { up: true }, undefined],
  ["it asks a question, and the message that waited goes back into its box", { reads: "answer" }, NO_ANSWER],
]) test(`a run still ending, its connection lost and its read still at work: the rounds go on; then ${name}`, async () => {
  const { state, run, posts, of, answer, link } = stillEnding({ found: "away" });
  await settled(() => of("b").length >= 2);
  link.dropped();
  const { length } = of("b");
  await settled(() => of("b").length >= length + 4);
  assert.ok(of("b").length >= length + 4, "rounds with the connection closed");
  assert.deepEqual([run.written, answer("b")], [[["a", "follow_up"]], undefined]);
  Object.assign(state, { closing: false, ...then });
  await settled(() => answer("c"));
  assert.equal(answer("b").error?.message, said);
  assert.deepEqual(run.written.map(([content]) => content), said ? ["a"] : ["a", "b", "c"]);
  assert.ok(posts.every(({ expect_mode }) => expect_mode));
  link.gone();
});

for (const closed of [false, true]) test(`a run still ending that comes back with a question${closed ? ", its connection closed" : ""}: the message that waited goes back into its box, and the question still stands`, async () => {
  const { state, run, of, answer, link, posts } = stillEnding();
  await settled(() => of("b").length >= 2);
  Object.assign(state, { closing: false, reads: "answer", up: closed });
  if (closed) link.fromServer(closeFrame(1000, "the run ended"));
  await settled(() => answer("c"));
  assert.deepEqual(["b", "c"].map((id) => answer(id).error.message), [NO_ANSWER, BEHIND]);
  assert.deepEqual(run.written, [["a", "follow_up"]]);
  const { length } = posts;
  await sleep(200);
  assert.equal(posts.length, length, "not tried again");
  link.gone();
});

test("a steer whose answer is lost in the second round goes again under that round's key, the same request, and is written once", async () => {
  let state;
  const one = stillEnding({ lost: (n) => {
    // The 4th and 5th are the second round's (a, then b twice): its steer is taken, its answer lost.
    if (n === 4) state.closing = false;
    return n === 5;
  } });
  state = one.state;
  await settled(() => one.answer("b"));
  assert.ok(one.answer("b").result);
  assert.deepEqual(one.run.written.filter(([content]) => content === "b"), [["b", "steer"]]);
  const sent = one.of("b");
  assert.deepEqual(sentAs(sent), [["mine-b", "follow_up"], ["mine-b", "steer"], ["mine-b-2", "follow_up"], ["mine-b-2", "steer"], ["mine-b-2", "steer"]]);
  assert.deepEqual(sent.at(-1), sent.at(-2));
  one.link.gone();
});

test("Codex left while a message waits for a run still ending: it is not sent again, and said with its words", async () => {
  const { of, link, gaps, posts } = stillEnding();
  await settled(() => of("b").length === 2);
  link.gone();
  assert.equal(await gaps.left(), ["b", "c"].map((id) => `Not sent: the run had ended before it. It read: ${id}`).join(" "));
  const { length } = posts;
  await sleep(200);
  assert.equal(posts.length, length);
});

test("the rounds for a run still ending are a handful of requests a minute, however long it takes", () => {
  const at = [0];
  for (let n = 1; at.at(-1) < 120 * 60_000; n++) at.push(at.at(-1) + roundMs(n));
  for (const from of at) assert.ok(2 * at.filter((time) => time >= from && time < from + 60_000).length <= 6, `from ${from} ms`);
  assert.ok(2 * at.length <= 260, `${2 * at.length} requests in two hours`);
});

test("a message meant for a run that had ended is never written as an answer, and is not tried again", async () => {
  const run = ruled(() => "answer");
  const { posts, post } = posting(run);
  assert.deepEqual(await post("a", { next: true }, "a"), { words: NO_ANSWER, moved: true });
  assert.deepEqual([run.written, posts.length], [[], 1]);
});

test("Codex left with a message refused for the run's end not yet sent on: it is not sent, and said with its words after Codex", { timeout: 60_000 }, async (t) => {
  const { out, seen } = await attach(t, "over-left", { sends: RUN_OVER, dropAfterMs: 60_000, drop: ENDS, take: () => TOOK }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]), GO_TYPED: "1000" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.posts, []);
  assert.match(out.err, /agentrun codex: your last message: Not sent: the run had ended before it\. It read: go on\n/);
});

test("a stopped run whose end waits (its computer held): the message goes with the connection still up, once, within 30 s, and Codex is told when it goes on", { timeout: 90_000 }, async (t) => {
  const { out, seen, got, answer, notices } = await attach(t, "over-held", { sends: RUN_OVER, held: true, drop: ENDS, awayMs: 60_000, take: () => TOOK }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]), STAY_MS: "60000" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.posts, [{ key: "mine-0", content: "go on", expect_mode: "follow_up" }]);
  assert.ok(seen.postedAt[0] < seen.droppedAt, "the connection was up");
  assert.ok(answer("words0")?.result?.turn.id);
  assert.equal(notices[0], ENDING);
  assert.equal(got.find((message) => message.method === "turn/completed")?.params.turn.id, answer("words0").result.turn.id, "no turn shown at work");
  assert.deepEqual(seen.turns, ["mine-0"], "nothing twice after the reconnect");
});

test("the connection lost while the run still ends, which reads as at work with no session: the message goes all the same, once, and does not wait for the end", { timeout: 90_000 }, async (t) => {
  // The session stays away after it takes the message. If it came back at once, a dial could find it before the answer is read,
  // and the end would rightly go unsaid.
  const { out, seen, answer, notices } = await attach(t, "over-lost", { sends: RUN_OVER, dropAfterMs: 1_000, drop: "lost", awayMs: 15_000, take: () => ({ ...TOOK, away: true }) }, { SAY: "1", INPUTS: JSON.stringify([words("go on")]), STAY_MS: "60000" });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.posts, [{ key: "mine-0", content: "go on", expect_mode: "follow_up" }]);
  assert.ok(seen.postedAt[0] - seen.droppedAt < 15_000, `${seen.postedAt[0] - seen.droppedAt} ms after the connection was lost`);
  assert.ok(answer("words0")?.result?.turn.id);
  assert.deepEqual(notices.slice(0, 2), [SAY_AWAY, ENDING]);
  assert.deepEqual(seen.turns, ["mine-0"], "nothing twice after the reconnect");
});

/** One terminal's gaps on two streams: what Codex sends (`tui`), what the session sends (`session`), all Codex got (`got`). */
function terminal(options) {
  const gaps = codexGaps({ over: () => false, random: () => 0, ...options });
  const local = new PassThrough();
  const got = [];
  const remote = new PassThrough();
  const link = gaps.link(local, remote);
  // The handshake's answer comes first, in a chunk of its own.
  local.once("data", () => local.on("data", wholeFrames({ pass: () => {}, close: () => {}, frame: ({ payload }) => got.push(JSON.parse(payload)) })));
  const tui = (id, method, params, result) => {
    const body = Buffer.from(JSON.stringify({ id, method, params, result }));
    link.fromClient(Buffer.concat([Buffer.from([0x81, ...(body.length < 126 ? [0x80 | body.length] : [0x80 | 126, body.length >> 8, body.length & 0xff]), 0, 0, 0, 0]), body]));
  };
  const session = (message) => link.fromServer(serverFrame(1, Buffer.from(JSON.stringify(message))));
  tui("resume", "thread/resume", {});
  link.fromServer(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
  session({ id: "resume", result: { thread: { id: "t1" } } });
  const type = (id, text, { method = "turn/start", threadId = "t1" } = {}) => tui(id, method, { threadId, clientUserMessageId: `mine-${id}`, input: words(text), ...(method === "turn/steer" ? { expectedTurnId: "turn-1" } : {}) });
  return { gaps, link, local, remote, got, session, tui, type, answer: (id) => got.find((message) => message.id === id), refuse: (id) => session({ id, error: RUN_OVER }) };
}
const settled = async (done) => {
  for (let n = 0; n < 400 && !done(); n++) await sleep(10);
  await sleep(50);
};
/** Waits up to 20 s for `done()`, and fails saying what was `missing`. */
const until = async (done, missing) => {
  for (const end = Date.now() + 20_000; !done(); await sleep(10)) assert.ok(Date.now() < end, `not within 20 s: ${missing}`);
};

const colour = { question: "Which colour?", options: [{ label: "Red", description: "Warm\ncolour" }, { label: "Blue" }] };
const size = { header: "Size", question: "Which size?", options: [{ label: "Small" }, { label: "Extra  large" }] };
const choiceWait = (questions, asked_at = ASKED_AT) => waitsFor({ ...ASKS.body, pending: { ...ASKS.body.pending, questions, asked_at } });
const pickers = (got) => got.filter((message) => message.method === "item/tool/requestUserInput");

async function atQuestion(t, { found = choiceWait([colour]), next = found, take = () => TOOK, lost } = {}) {
  const { post, posts } = posting({ take }, lost);
  let dials = 0;
  const one = terminal({ post, dialSession: async () => (++dials === 1 ? found : next) });
  t.after(() => one.link.gone());
  one.link.dropped();
  await until(() => dials, "the first dial");
  const reply = (answers, id = pickers(one.got)[0].id) => one.tui(id, undefined, undefined, { answers });
  return { ...one, posts, reply, again: () => until(() => dials >= 2, "the next dial") };
}

for (const [name, found, line = SAY_ASKS] of [
  ["a question without options", choiceWait([{ question: "Why?" }])],
  ["a mix of choices and free text", choiceWait([colour, { question: "Why?" }])],
  ["a multiple selection", choiceWait([{ ...colour, multiSelect: true }])],
  ["a label reserved for the picker's last row", choiceWait([{ ...colour, options: [{ label: "Red" }, { label: "None of the above" }] }])],
  ["a server that sends only the question's words", waitsFor(ASKS.body)],
  ["a finished run", waitsFor(DONE.body), SAY_DONE],
]) test(`${name} gives the prompt for typing`, async (t) => {
  const { got } = await atQuestion(t, { found });
  assert.deepEqual(pickers(got), []);
  assert.equal(got.at(-1).params.message, line);
});

test("successive reads of one question open one blocking picker with descriptions", async (t) => {
  const { got, again } = await atQuestion(t);
  await again();
  assert.equal(pickers(got).length, 1);
  const [{ id, params }] = pickers(got);
  assert.ok(id && params.itemId && params.turnId);
  assert.equal(params.threadId, "t1");
  assert.equal(params.isBlocking, true);
  assert.deepEqual(params.questions, [{
    id: "0", header: "", question: "Which colour?", isOther: true, isSecret: false,
    options: [{ label: "Red", description: "Warm colour" }, { label: "Blue", description: "" }],
  }]);
  assert.equal(got.some((message) => message.params?.message === SAY_ASKS), false);
});

for (const [name, answers, expected] of [
  ["a pick", ["Red"], { picked: ["Red"] }],
  ["a pick with a note", ["Blue", "user_note: sky"], { picked: ["Blue"], note: "sky" }],
  ["words of your own", ["None of the above", "user_note: Green"], { text: "Green" }],
]) test(`the picker posts ${name} to the run and keeps it off the session socket`, async (t) => {
  const { got, remote, reply, posts, gaps } = await atQuestion(t);
  assert.equal(pickers(got).length, 1);
  const before = remote.readableLength;
  reply({ 0: { answers } });
  await gaps.left();
  assert.equal(remote.readableLength, before);
  assert.ok(posts[0].key);
  assert.deepEqual(posts, [{ key: posts[0].key, question_asked_at: ASKED_AT, answers: [{ question: 0, ...expected }] }]);
});

test("leaving out the first question keeps the second question's place and original label", async (t) => {
  const { got, reply, gaps, posts } = await atQuestion(t, { found: choiceWait([colour, size]) });
  const second = pickers(got)[0].params.questions[1];
  assert.deepEqual([second.id, second.header, second.options[1].label], ["1", "Size", "Extra large"]);
  reply({ 0: { answers: [] }, 1: { answers: ["Extra large"] } });
  await gaps.left();
  assert.deepEqual(posts[0].answers, [{ question: 1, picked: ["Extra  large"] }]);
});

for (const how of ["Esc", "an empty list", "None of the above"]) test(`${how} leaves the question open for a typed answer`, async (t) => {
  const { got, tui, answer, type, reply, posts, gaps } = await atQuestion(t);
  assert.equal(pickers(got).length, 1);
  if (how === "Esc") {
    tui("esc", "turn/interrupt", { threadId: "t1", turnId: "" });
    assert.deepEqual(answer("esc"), { id: "esc", result: {} });
  } else reply({ 0: { answers: how === "an empty list" ? [] : [how] } });
  assert.equal(got.at(-1).params.message, SAY_ASKS);
  assert.deepEqual(posts, []);
  type("words", "Green");
  await gaps.left();
  assert.deepEqual(posts, [{ key: posts[0].key, question_asked_at: ASKED_AT, content: "Green" }]);
});

for (const [name, next] of [
  ["goes on", "up"], ["finishes", waitsFor(DONE.body)], ["pauses", "over"],
  ["asks again", choiceWait([colour], "2026-12-24T05:01:00.000Z")],
]) test(`when the run ${name} the picker closes first and a late answer goes nowhere`, async (t) => {
  const { got, reply, posts, again } = await atQuestion(t, { next });
  const [picker] = pickers(got);
  assert.ok(picker);
  await again();
  assert.deepEqual(got[got.indexOf(picker) + 1], { method: "serverRequest/resolved", params: { threadId: "t1", requestId: picker.id } });
  reply({ 0: { answers: ["Red"] } }, picker.id);
  assert.deepEqual(posts, []);
  if (name === "asks again") assert.notEqual(pickers(got)[1].id, picker.id);
});

test("a read that fails leaves the picker open, and the pick made in it is posted", async (t) => {
  const { got, reply, posts, again, gaps } = await atQuestion(t, { next: "away" });
  await again();
  await sleep(50);
  assert.equal(got.some((message) => message.method === "serverRequest/resolved"), false);
  reply({ 0: { answers: ["Red"] } });
  await gaps.left();
  assert.deepEqual(posts.map(({ answers }) => answers), [[{ question: 0, picked: ["Red"] }]]);
});

test("a refused pick shows the reason and accepts a typed answer", async (t) => {
  const take = ({ answers }) => answers ? { status: 422, body: { error: { message: "Choose again." } } } : TOOK;
  const { got, reply, type, gaps, posts } = await atQuestion(t, { take });
  reply({ 0: { answers: ["Red"] } });
  await gaps.left();
  assert.ok(got.some((message) => message.params?.message === "Not sent: Choose again."));
  type("retry", "Blue");
  await gaps.left();
  assert.equal(posts[1].content, "Blue");
});

test("a pick with a lost reply goes again under the same key, one message at a time", async (t) => {
  const { reply, type, answer, posts, gaps } = await atQuestion(t, { lost: (n) => n === 1 });
  reply({ 0: { answers: ["Red"] } });
  type("second", "Blue");
  assert.equal(answer("second").error.message, NOT_SENT);
  await gaps.left();
  assert.equal(posts.length, 2);
  assert.ok(posts[0].key);
  assert.deepEqual(posts[1], posts[0]);
});

test("two terminals on a run that ended: only the one whose message was refused sends it", async () => {
  let up = false;
  const posts = [];
  const at = () => terminal({ dialSession: async () => (up ? "up" : { words: SAY_DONE, takes: { ended: "stopped" } }), atEnd: async () => true, post: async (text, _takes, key) => void (posts.push([text, key]), (up = true)) });
  const [mine, other] = [at(), at()];
  mine.type("a", "go on");
  mine.refuse("a");
  assert.deepEqual([mine.gaps.stays(), other.gaps.stays()], [true, false]);
  for (const one of [mine, other]) one.link.fromServer(closeFrame(1000, "the run ended"));
  await settled(() => mine.local.destroyed && other.local.destroyed);
  assert.deepEqual(posts, [["go on", "mine-a"]]);
  for (const one of [mine, other]) one.link.gone();
});

test("a message steered into the turn that was stopped goes the same way, and its request is answered with that turn", async () => {
  const posts = [];
  const { link, type, refuse, answer, got } = terminal({ dialSession: async () => (posts.length ? "up" : { words: SAY_DONE, takes: { ended: "stopped" } }), post: async (text, _takes, key) => void posts.push([text, key]) });
  type("a", "and this", { method: "turn/steer" });
  refuse("a");
  link.fromServer(closeFrame(1001, "the session stopped"));
  await settled(() => answer("a"));
  assert.deepEqual(posts, [["and this", "mine-a"]]);
  assert.deepEqual(answer("a").result, { turnId: "turn-1" });
  assert.equal(got.some((message) => message.method === "turn/started"), false);
  link.gone();
});

test("a message taken into the turn whose question is still open, the line dropped then: the question is not lost, and is said in full though it was shown (twice is all right)", async () => {
  const { link, type, session, refuse, answer, got } = terminal({ keptMs: 20, dialSession: async () => waitsFor(ASKS.body), post: async () => undefined });
  session(QUESTION_TOLD);
  type("a", "and this", { method: "turn/steer" });
  refuse("a");
  await settled(() => answer("a"));
  assert.ok(answer("a").result);
  link.dropped();
  const said = () => got.filter((message) => message.params?.message === SAY_ASKS).length;
  await settled(said);
  assert.deepEqual([got.filter((message) => message.params?.item?.agentrunAsked).length, said()], [1, 1]);
  link.gone();
});

test("a turn of a thread of Codex's own refused for the run's end is told to Codex as it came: it is no message of a person's", async () => {
  const posts = [];
  const { link, type, refuse, answer } = terminal({ keptMs: 10, dialSession: async () => "away", post: async (text) => void posts.push(text) });
  type("title", "Write a title", { threadId: "t-title" });
  refuse("title");
  await until(() => answer("title"), "Codex is answered for its own turn");
  assert.deepEqual(answer("title").error, RUN_OVER);
  // Shows that nothing is posted: a message kept by mistake goes after keptMs.
  await sleep(100);
  assert.deepEqual(posts, []);
  link.gone();
});

test("a run that asks a question by the time a refused message could go: the message is no answer to it, and goes back into its box", async () => {
  const posts = [];
  const { link, type, refuse, answer } = terminal({ keptMs: 100, dialSession: async () => ({ words: SAY_ASKS, takes: { at: ASKED_AT } }), post: async (text) => void posts.push(text) });
  type("a", "go on");
  refuse("a");
  link.fromServer(closeFrame(1001, "the session stopped"));
  await settled(() => answer("a"));
  assert.deepEqual(answer("a").error, { code: -32600, message: `Not sent: ${SAY_ASKS}` });
  assert.deepEqual(posts, []);
  link.gone();
});

test("with the connection still up: messages refused go on their own after a moment, each once and in order, and it is said once; with Codex gone meanwhile the rest are said, never sent", async () => {
  const posts = [];
  let go;
  const one = terminal({ keptMs: 50, dialSession: async () => "away", post: async (text, _takes, key) => (posts.push([text, key]), text === "third" ? new Promise((resolve) => (go = resolve)) : undefined) });
  for (const [id, text] of [["a", "first"], ["b", "second"]]) one.type(id, text), one.refuse(id);
  await settled(() => one.answer("b"));
  assert.deepEqual(posts, [["first", "mine-a"], ["second", "mine-b"]]);
  assert.equal(one.got.filter((message) => message.params?.message === ENDING).length, 1);
  for (const [id, text] of [["c", "third"], ["d", "fourth"]]) one.type(id, text), one.refuse(id);
  await settled(() => go);
  one.link.gone();
  go({ words: "Not confirmed" });
  assert.equal(await one.gaps.left(), "Not confirmed Not sent: the run had ended before it. It read: fourth");
  assert.equal(posts.length, 3);
});

test("with the connection still up: a run that asks something by the time a message goes gets none as the answer", async () => {
  const run = ruled((written) => (written.length ? "answer" : "follow_up"));
  const { link, type, refuse, answer } = terminal({ keptMs: 50, dialSession: async () => "away", post: posting(run).post });
  for (const id of ["a", "b", "c"]) type(id, id), refuse(id);
  await settled(() => answer("c"));
  assert.deepEqual(run.written, [["a", "follow_up"]]);
  assert.deepEqual(["b", "c"].map((id) => answer(id).error.message), [NO_ANSWER, BEHIND]);
  link.gone();
});

for (const [name, reads, back, written] of [
  ["held at a question", "answer", NO_ANSWER, []],
  ["at work", "steer", undefined, [["go on", "steer"]]],
]) test(`a run somebody else let go on, its session up and ${name}, before a refused message went: ${back ? "the message goes back into its box, never sent as the answer" : "the message goes into its turn"}`, async () => {
  const run = ruled(() => reads);
  const { link, local, type, refuse, answer } = terminal({ dialSession: async () => "up", post: posting(run).post });
  type("a", "go on");
  refuse("a");
  link.fromServer(closeFrame(1001, "the session stopped"));
  await settled(() => local.destroyed);
  assert.deepEqual(run.written, written);
  assert.equal(answer("a").error?.message, back, "told before Codex reconnects");
  assert.equal(local.destroyed, true);
  link.gone();
});

test("with the connection still up: a message the run does not take goes back into its box; once one is in, the next is not kept waiting", async () => {
  const posts = [];
  const answers = [{ words: "Not sent: no credit left." }, undefined, undefined];
  const { link, type, refuse, answer, got } = terminal({ keptMs: 200, dialSession: async () => "away", post: async (text, _takes, key) => (posts.push([text, key, Date.now()]), answers[posts.length - 1]) });
  for (const id of ["a", "b", "c"]) {
    type(id, "go on");
    const at = Date.now();
    refuse(id);
    await settled(() => answer(id));
    assert.ok(id === "c" ? posts.at(-1)[2] - at < 150 : posts.at(-1)[2] - at >= 190, `${id}: ${posts.at(-1)[2] - at} ms`);
  }
  assert.deepEqual(answer("a").error, { code: -32600, message: "Not sent: no credit left." });
  assert.deepEqual(posts.map(([, key]) => key), ["mine-a", "mine-b", "mine-c"]);
  assert.equal(got.filter((message) => message.params?.message === ENDING).length, 2);
  link.gone();
});

test("a session's warning while a message is out reaches Codex, held no longer than the frame behind it or a moment", async () => {
  const { link, type, session, got } = terminal({ dialSession: async () => "away" });
  const warning = (message) => ({ method: "warning", params: { threadId: "t1", message } });
  type("a", "go on");
  session(warning("first"));
  session({ method: "turn/started", params: {} });
  // Nothing between the session and Codex is timed: one turn of the event loop is enough.
  await turn();
  assert.deepEqual(got.slice(1).map((message) => message.method), ["warning", "turn/started"], "the frame behind a warning takes it along at once");
  session(warning("second"));
  // Timers of one event loop fire in the order they are due: on a slow machine too, this one comes after the warning's.
  let moment = false;
  const timer = setTimeout(() => (moment = true), 400);
  await until(() => moment || got.at(-1).params.message === "second", "a warning with no frame behind it, or the end of its moment");
  clearTimeout(timer);
  assert.equal(got.at(-1).params.message, "second", "a warning with no frame behind it reaches Codex within a moment");
  link.gone();
});

test("a message whose reply is lost, the session back meanwhile: sent again under its key and said back before Codex reconnects, so it is not sent to the session too", { timeout: 60_000 }, async (t) => {
  const { out, seen, got, events } = await attach(t, "waits-lost", { awayMs: 60_000, readAway: ASKS, take: (n) => (n === 1 ? undefined : TOOK), tookAtFirst: true }, { AT: SAY_ASKS, INPUTS: JSON.stringify([words("red it is")]) });
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.posts.length, 2);
  assert.equal(seen.posts[0].key, seen.posts[1].key);
  assert.equal(got.find((message) => message.method === "item/completed")?.params.item.clientId, "mine-0");
  assert.ok(events.findIndex((event) => event.got?.method === "item/completed") < events.findIndex((event) => event.closed), "said back on the connection it was typed on");
  assert.equal(seen.requests.filter((method) => method === "turn/start").length, 0);
});

test("Codex left with a message on its way: the send under way gets a moment for its answer and there is no other; one the run may not have is said after Codex", { timeout: 90_000 }, async (t) => {
  const moved = { status: 409, body: { error: { code: "question_moved_on", message: "The run asks something else now." } }, afterMs: 1_000 };
  const cases = [
    ["no answer", { status: 202, afterMs: 60_000 }, /agentrun codex: your last message: Not confirmed: no answer came/],
    ["lost", undefined, /your last message: Not confirmed/],
    ["refused late", moved, /your last message: Not sent: The run asks something else now\./],
    ["taken late", { status: 202, afterMs: 1_000 }, undefined],
  ];
  await Promise.all(cases.map(async ([name, answer, said]) => {
    const { out, seen, ms } = await attach(t, `left-${name.replaceAll(" ", "-")}`, { awayMs: 60_000, readAway: ASKS, take: () => answer }, { AT: SAY_ASKS, INPUTS: JSON.stringify([words("red it is")]), LEAVE: "1" });
    assert.equal(out.code, 0, `${name}: ${out.err}`);
    assert.equal(seen.posts.length, 1, `${name}: sent once`);
    if (said) assert.match(out.err, said, name);
    else assert.doesNotMatch(out.err, /your last message/, name);
    assert.ok(ms < 15_000, `${name}: ${ms} ms`);
  }));
});

test("a run that waits for a yes: the TUI is told where, and a message typed is not sent; left while the run is finished, it is told as ended", { timeout: 60_000 }, async (t) => {
  const yes = { status: 200, body: { run_id: "run-7", status: "input_required", pending: { kind: "approval", id: "c1", tool: "write" } } };
  const say = "The run waits for your approval of write in the console.";
  const waits = await attach(t, "waits-yes", { awayMs: AWAY_BRIEFLY_MS, readAway: yes, take: () => TOOK }, { AT: say, INPUTS: JSON.stringify([words("do it")]) });
  assert.deepEqual([waits.seen.posts, waits.answer("words0").error.message], [[], `Not sent: ${say}`]);
  const left = await attach(t, "waits-left", { drop: ENDED, awayMs: 60_000, readAway: DONE }, { QUIT: "1" });
  assert.equal(left.out.code, 0);
  assert.match(left.out.err, /run run-7 ended \(completed\).*\n {2}To go on with it: agentrun codex --run run-7/);
});

/** The last lines of a run stopped at its cap: the raise, and the attach. */
const AT_CAP = /agentrun codex: run run-7 is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 5 --base-url \S+, then attach again\n {2}To attach again: agentrun codex --run run-7/;

test("a run over, gone, at its cap or refused while its session is away: the TUI is closed and it is said, at once", { timeout: 120_000 }, async (t) => {
  const cases = [
    ["ended", { readAway: { status: 200, body: { run_id: "run-7", status: "cancelled" } } }, 0, /agentrun codex: run run-7 ended \(cancelled\): its Codex session with it/],
    ["not found", { readAway: { status: 404, body: { error: { code: "not_found", message: "no run" } } } }, 1, /agentrun codex: Run run-7 was not found\./],
    ["at its cap", { readAway: { status: 200, body: { run_id: "run-7", status: "input_required", pending: { kind: "budget", cap_usd: 1, suggested_cap_usd: 5 } } } }, 1, AT_CAP],
    ["forbidden", { then: { status: 403, message: "Only the run's owner can attach to it." } }, 1, /agentrun codex: Only the run's owner can attach to it\./],
    ["signed out", { then: { status: 401 } }, 1, /agentrun codex: The server refused this CLI's token/],
    ["gone", { then: { status: 410, message: "The run is gone." } }, 1, /agentrun codex: The run is gone\./],
  ];
  for (const [name, options, code, said] of cases) {
    const { out, ms, events, notices } = await attach(t, `gap-${name.replaceAll(" ", "-")}`, { awayMs: 60_000, ...options });
    assert.equal(out.code, code, `${name}: ${out.err}`);
    assert.match(out.err, said, name);
    assert.deepEqual(notices, [SAY_AWAY], name);
    // An end only the record says is found by a watching read, one every 15 s.
    assert.ok(ms < (name === "ended" ? 20_000 : 12_000), `${name}: ${ms} ms`);
    assert.ok(!events.some((event) => event.gaveUp), name);
  }
});

test("the server's close for the run's end, or a refusal, closes the TUI as it did: it is never said to be reconnecting", { timeout: 60_000 }, async (t) => {
  const atCap = { status: 200, body: { run_id: "run-7", status: "input_required", pending: { kind: "budget", cap_usd: 1, suggested_cap_usd: 5 } } };
  for (const [name, drop, code, said, readAway] of [
    ["run ended", { code: 1000, reason: "the run ended" }, 0, /agentrun codex: run run-7 ended/],
    ["stopped at its cap", { code: 1000, reason: "the run ended" }, 1, AT_CAP, atCap],
    ["refused", { code: 4403, reason: "Only the run's owner can attach to it." }, 1, /agentrun codex: Only the run's owner can attach to it\./],
  ]) {
    const { out, notices } = await attach(t, `close-${name.replaceAll(" ", "-")}`, { drop, readAway, awayMs: 60_000 });
    assert.equal(out.code, code, `${name}: ${out.err}`);
    assert.match(out.err, said, name);
    assert.deepEqual(notices, [], name);
  }
});

// These rows spend their time on the CLI's own clocks (a read of the run every 15 s, the redials), each with a stand-in,
// a folder and a socket of its own: they run beside each other.
describe("rows that only wait", { concurrency: true }, () => {
  test("a message the run did not take is said in Codex once, by its id, and one read as the run ends is said after; nothing is sent again", { timeout: 90_000 }, async (t) => {
    const one = (id) => ({ message_id: id, reason: `The run was stopped, so ${id} did not run.`, refused_at: "2026-12-24T05:00:00Z" });
    const refused = (n, over) => [one("before"), ...(n > 1 ? [one("m-1")] : []), ...(over ? [one("m-2")] : [])];
    const { out, seen, notices } = await attach(t, "gap-refused", { drop: ENDED, awayMs: 60_000, dropAfterMs: 31_500, refused }, { STAY_MS: "50000" });
    assert.equal(out.code, 0, out.err);
    assert.ok(seen.reads > 3, "read more than once after it was listed");
    assert.deepEqual(notices, ["agentrun: message m-1 to this run: The run was stopped, so m-1 did not run."]);
    assert.match(out.err, /^agentrun: message m-2 to this run: The run was stopped, so m-2 did not run\.$/m);
    assert.doesNotMatch(out.err, /m-1|before/);
    assert.ok(!seen.requests.includes("turn/start"));
  });

  for (const [name, readAway, drop, notice, at] of [["asks a question", ASKS, "close", SAY_ASKS, ASKED_AT], ["was paused at its question by its host", PAUSED_ASKS, ENDED, SAY_ASKS, ASKED_AT], ["is finished", DONE, ENDED, SAY_DONE, undefined]])
    test(`a run that ${name}: the TUI stays and is told, and the next message typed is handed to the run once, said back as sent`, { timeout: 60_000 }, async (t) => {
      const { out, seen, notices, got, events } = await attach(t, `waits-${name.split(" ")[0]}`, { drop, awayMs: 60_000, readAway, take: () => TOOK }, { AT: notice, INPUTS: JSON.stringify([words("red it is")]) });
      assert.equal(out.code, 0, out.err);
      const [{ key, ...post }, ...more] = seen.posts;
      assert.deepEqual([post, more], [{ content: "red it is", ...(at ? { question_asked_at: at } : {}) }, []]);
      assert.ok(key, "under a key of its own");
      assert.deepEqual(notices, drop === ENDED ? [notice, SAY_BACK] : [SAY_AWAY, notice, SAY_BACK]);
      const back = got.find((message) => message.method === "item/completed")?.params;
      assert.deepEqual([back.item.type, back.item.clientId, back.threadId], ["userMessage", "mine-0", "t1"], "a message not said back is queued again by Codex");
      assert.equal(got.find((message) => message.id === "words0").result.turn.id, back.turnId);
      assert.equal(events.filter((event) => event.got?.id === "resume").length, 2, "the session again");
      assert.equal(seen.requests.filter((method) => method === "turn/start").length, 0, "and not sent to the session too");
    });

  for (const [name, drop] of [["by the server's close for it", { code: 1000, reason: "the run is paused" }], ["while its connection was lost", "lost"]])
    test(`a run that paused idle, ${name}, is told as paused: nothing dials it awake, and Enter starts the TUI again`, { timeout: 60_000 }, async (t) => {
      const { out, seen, notices, woken } = await attach(t, `gap-paused-${typeof drop === "string" ? drop : "close"}`, { drop, paused: true, awayMs: 0, input: "\n" });
      assert.equal(out.code, 0, out.err);
      assert.match(out.err, /is paused after 10 minutes with nothing to do\. A message wakes it\.\n  Press Enter/);
      assert.equal(seen.whilePaused.filter((how) => how === "wake").length, 1, "Enter's alone");
      if (drop !== "lost") assert.deepEqual([seen.whilePaused, notices], [["wake"], []]);
      else assert.deepEqual(notices, [SAY_AWAY]);
      assert.ok(woken.some((event) => event.got?.id === "resume"), "the TUI again, on its conversation");
      assert.deepEqual(woken.filter((event) => event.got?.method?.startsWith("modelProvider/")), [], "told nothing of the gap before it");
    });
});

test("dials of a session that is away spread out to 8 s apart, each with its own share of chance", () => {
  const waits = (random) => Array.from({ length: 8 }, (_, n) => redialMs(n, () => random));
  assert.deepEqual(waits(0), [250, 500, 1_000, 2_000, 4_000, 4_000, 4_000, 4_000]);
  assert.deepEqual(waits(1), [500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000]);
});

test("frames are read and passed on however the bytes are cut; a close is held back; other bytes pass untouched", () => {
  const read = (chunks) => {
    const out = { passed: [], frames: [], closes: [] };
    const frames = wholeFrames({ pass: (bytes) => out.passed.push(Buffer.from(bytes)), frame: ({ payload }) => out.frames.push(payload.toString()), close: (_, payload) => out.closes.push(payload.readUInt16BE(0)) });
    for (const chunk of chunks) frames(chunk);
    return { ...out, passed: Buffer.concat(out.passed) };
  };
  const text = serverFrame(1, Buffer.from("x".repeat(200)));
  const whole = Buffer.concat([text, closeFrame(1001, "the session stopped"), text]);
  for (const chunks of [[whole], [...whole].map((byte) => Buffer.from([byte]))]) {
    const out = read(chunks);
    assert.deepEqual(out.passed, Buffer.concat([text, text]));
    assert.deepEqual(out.frames, ["x".repeat(200), "x".repeat(200)]);
    assert.deepEqual(out.closes, [1001]);
  }
  assert.equal(read([Buffer.from("hello")]).passed.toString(), "hello");
});

test("with `whole`, a frame is passed only once it is whole, however the bytes are cut; one too long to hold passes as it comes", () => {
  const text = serverFrame(1, Buffer.from("x".repeat(200)));
  const passed = [];
  const closes = [];
  const frames = wholeFrames({ whole: true, pass: (bytes) => passed.push(Buffer.from(bytes)), frame: () => {}, close: (raw) => closes.push(raw) });
  for (const byte of Buffer.concat([text, serverFrame(9, Buffer.alloc(0)), closeFrame(1001, "the session stopped"), text.subarray(0, 100)])) frames(Buffer.from([byte]));
  assert.deepEqual(passed, [text, serverFrame(9, Buffer.alloc(0))]);
  assert.deepEqual(closes, [closeFrame(1001, "the session stopped")]);
  assert.equal(frames.partial(), false, "nothing passed stops part way");
  frames(text.subarray(100));
  assert.deepEqual(passed.at(-1), text);
  const long = Buffer.from([0x81, 127, 0, 0, 0, 0, 0x04, 0, 0, 0, 1, 2, 3]);
  frames(long);
  assert.deepEqual(passed.at(-2), long.subarray(0, 10));
  assert.deepEqual(passed.at(-1), long.subarray(10));
  assert.equal(frames.partial(), true);
});

test("a connection lost part way through a message is a gap like any other: the TUI has whole messages only, is told, and the session is dialed", async () => {
  let dials = 0;
  const local = new PassThrough();
  const remote = new PassThrough();
  const got = [];
  local.on("data", (chunk) => got.push(chunk));
  const link = codexGaps({ dialSession: async () => (dials++, "away"), over: () => false, random: () => 0 }).link(local, remote);
  const ask = Buffer.from(JSON.stringify({ id: 1, method: "thread/resume" }));
  link.fromClient(Buffer.concat([Buffer.from([0x81, 0x80 | ask.length, 0, 0, 0, 0]), ask]));
  const hello = Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n");
  const answer = serverFrame(1, Buffer.from(JSON.stringify({ id: 1, result: { thread: { id: "t1" } } })));
  link.fromServer(Buffer.concat([hello, answer, serverFrame(1, Buffer.from("x".repeat(200))).subarray(0, 90)]));
  link.dropped();
  await sleep(600);
  link.gone();
  assert.equal(local.destroyed, false);
  assert.ok(dials > 0, "it was dialing");
  const said = serverFrame(1, Buffer.from(JSON.stringify({ method: "modelProvider/authRecoveryStarted", params: { threadId: "t1", turnId: "agentrun", provider: "agentrun", message: SAY_AWAY } })));
  assert.deepEqual(Buffer.concat(got), Buffer.concat([hello, answer, said]));
});

test("a TUI that leaves while the session is away stops its own dials, whatever else the command still has open", async (t) => {
  let dials = 0;
  const local = new PassThrough();
  const remote = new PassThrough();
  const link = codexGaps({ dialSession: async () => (dials++, "away"), over: () => false, random: () => 0 }).link(local, remote);
  const ask = Buffer.from(JSON.stringify({ id: 1, method: "thread/resume" }));
  link.fromClient(Buffer.concat([Buffer.from([0x81, 0x80 | ask.length, 0, 0, 0, 0]), ask]));
  link.fromServer(Buffer.concat([Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"), serverFrame(1, Buffer.from(JSON.stringify({ id: 1, result: { thread: { id: "t1" } } })))]));
  t.after(() => link.gone());
  link.dropped();
  await until(() => dials > 0, "the TUI dials the session that is away");
  link.gone();
  const dialed = dials;
  await sleep(1_500);
  assert.equal(dials, dialed);
});

test("the server's own closes (run paused, refused) are handed to the TUI and never dialed; any other close is a gap", async () => {
  for (const [code, reason, held] of [[1000, "the run is paused"], [4403, "no"], [1001, "the session stopped", true], [1000, "", true]]) {
    let dials = 0;
    const local = new PassThrough();
    const remote = new PassThrough();
    const got = [];
    local.on("data", (chunk) => got.push(chunk));
    const link = codexGaps({ dialSession: async () => (dials++, "away"), over: serversClose, random: () => 0 }).link(local, remote);
    const ask = Buffer.from(JSON.stringify({ id: 1, method: "thread/resume" }));
    link.fromClient(Buffer.concat([Buffer.from([0x81, 0x80 | ask.length, 0, 0, 0, 0]), ask]));
    const answer = serverFrame(1, Buffer.from(JSON.stringify({ id: 1, result: { thread: { id: "t1" } } })));
    link.fromServer(Buffer.concat([Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"), answer]));
    link.fromServer(closeFrame(code, reason));
    await sleep(600);
    link.gone();
    const handed = Buffer.concat(got).includes(closeFrame(code, reason));
    assert.deepEqual([handed, dials > 0], held ? [false, true] : [true, false], `${code} ${reason}`);
  }
});
