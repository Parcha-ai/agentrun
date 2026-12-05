// The terminal of a pane whose CLI draws its own terminal UI on the runner (lib/pty-pane.mjs), against the runner's real
// terminal host (serve runner/pty-host.ts) running small shell programs under real pseudo-terminals: what is typed
// reaches the CLI and its screen is written here, a resize is the CLI's, Ctrl-] leaves with the CLI running and the
// next attach shows its screen at once, a dropped connection attaches again to the same terminal, one that ended
// meanwhile attaches the pane's latest, the CLI's end ends this, and the round trip is measured.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket } from "ws";
import { startPtyHost } from "../../serve/dist/runner/pty-host.js";
import { ESCAPE, RESTORE, runPtyPane, statsLine } from "../lib/pty-pane.mjs";

const ENV = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };

async function until(check, what, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A terminal of the test's: what is written kept, keys typed with `type`, a size it can change. */
function terminal(columns = 100, rows = 30) {
  let input;
  let resize;
  const t = {
    columns,
    rows,
    written: "",
    started: 0,
    stopped: 0,
    start: (onInput, onResize) => ((input = onInput), (resize = onResize), (t.started += 1)),
    stop: () => void (t.stopped += 1),
    write: (bytes) => void (t.written += Buffer.from(bytes).toString("utf8")),
    type: (text) => input(Buffer.from(text, "utf8")),
    resizeTo: (c, r) => ((t.columns = c), (t.rows = r), resize()),
    sees: (text) => until(() => t.written.includes(text), JSON.stringify(text)),
  };
  return t;
}

async function host(t, script) {
  const h = await startPtyHost({ program: (ask) => ({ file: "/bin/sh", args: ["-c", typeof script === "function" ? script(ask) : script], cwd: "/", env: ENV }) });
  t.after(() => h.stop());
  return h;
}
const urlOf = (h) => `ws://127.0.0.1:${h.port}`;

test("keys reach the CLI and its screen is written here; a resize is the CLI's; Ctrl-] leaves and the terminal is restored", async (t) => {
  const h = await host(t, "while read line; do echo \"got=$line size=$(stty size)\"; done");
  const term = terminal(100, 30);
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: WebSocket, pingMs: 20 });
  term.type("hello\r");
  await term.sees("got=hello size=30 100");
  term.resizeTo(80, 24);
  term.type("again\r");
  await term.sees("got=again size=24 80");
  await until(() => h.terminals()[0]?.cols === 80, "the host's size");
  await new Promise((resolve) => setTimeout(resolve, 100));
  term.type(`after${String.fromCharCode(ESCAPE)}not-sent`);
  const result = await running;
  assert.equal(result.left, "escape");
  assert.equal(term.stopped, 1);
  assert.ok(result.stats.rttMs.length >= 1, "pings were answered");
  assert.ok(result.stats.attachMs.length === 1 && result.stats.attachMs[0] >= 0);
  assert.match(statsLine(result.stats), /^rtt p50 \d+ ms p95 \d+ ms \(\d+ pings\); first screen \d+ ms; 1 attach; \d+ bytes in, \d+ out$/);
  assert.equal(h.terminals().length, 1, "the CLI goes on after this leaves");

  // The next attach is shown the screen at once, and what was typed before the escape reached the CLI; what after did not.
  const next = terminal(80, 24);
  const again = runPtyPane({ url: urlOf(h), token: h.token, terminal: next, WebSocketImpl: WebSocket });
  await next.sees("got=again size=24 80");
  next.type("\r");
  await next.sees("got=after size=24 80");
  assert.ok(!next.written.includes("not-sent"));
  next.type(String.fromCharCode(ESCAPE));
  await again;
  assert.ok(RESTORE.includes("\x1b[?1049l") && RESTORE.includes("\x1b[?2004l"));
});

test("an attach to a pane that is up is one handshake; to one not up, waitUp is asked between tries", async (t) => {
  const h = await host(t, "echo START; exec cat");
  const opened = [];
  // The first two opens find nothing listening (a parked pane's route answers 404 until it is up).
  class NotYet extends WebSocket {
    constructor(url, options) {
      opened.push(url);
      super(opened.length <= 2 ? "ws://127.0.0.1:1" : url, options);
    }
  }
  const waited = [];
  const term = terminal();
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: NotYet, waitUp: async (say) => (waited.push(1), say("waking")) });
  await term.sees("START");
  assert.equal(opened.length, 3);
  assert.equal(waited.length, 2, "asked before each try after the first");
  assert.ok(term.written.includes("[agentrun: waking]"));
  term.type(String.fromCharCode(ESCAPE));
  assert.equal((await running).stats.attaches, 1);

  const direct = [];
  class Counted extends WebSocket {
    constructor(url, options) {
      direct.push(url);
      super(url, options);
    }
  }
  const up = terminal();
  const again = runPtyPane({ url: urlOf(h), token: h.token, terminal: up, WebSocketImpl: Counted, waitUp: async () => assert.fail("waitUp is not asked of a pane that is up") });
  await up.sees("START");
  up.type(String.fromCharCode(ESCAPE));
  await again;
  assert.equal(direct.length, 1);
});

test("a viewer let go (the socket closed under it) attaches again to its own terminal, not the pane's latest", async (t) => {
  const h = await host(t, (ask) => `echo "who=${ask.resume ?? "first"}"; exec cat`);
  const term = terminal();
  let sockets = [];
  class Tracked extends WebSocket {
    constructor(...args) {
      super(...args);
      sockets.push(this);
    }
  }
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: Tracked, waitUp: async () => undefined });
  await term.sees("who=first");
  const mine = h.terminals()[0].id;
  // Another terminal starts and is the pane's latest.
  const other = terminal();
  const second = runPtyPane({ url: urlOf(h), token: h.token, terminal: other, hello: { pty: "new", resume: "conv-2" }, WebSocketImpl: WebSocket });
  await other.sees("who=conv-2");
  sockets[0].terminate();
  // Attached again once its screen came (after the host's ready): keys typed before it are not sent.
  await until(() => sockets.length === 2 && term.written.split("\x1bc").length === 3, "the attach again and its screen");
  term.type("still-mine\r");
  await term.sees("still-mine");
  assert.ok(!term.written.includes("who=conv-2"));
  const viewersOf = (id) => h.terminals().find((x) => x.id === id)?.viewers;
  await until(() => viewersOf(mine) === 1, "one viewer on the first terminal");
  other.type(String.fromCharCode(ESCAPE));
  term.type(String.fromCharCode(ESCAPE));
  await Promise.all([running, second]);
  sockets = [];
});

test("the CLI's end ends this with its code; a run's end ends it too; a refused token fails through waitUp", async (t) => {
  const h = await host(t, "read line; exit 5");
  const term = terminal();
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: WebSocket });
  await until(() => h.terminals().length === 1, "the terminal");
  term.type("\r");
  const result = await running;
  assert.deepEqual(result.exited, { code: 5 });
  assert.equal(term.stopped, 1);

  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const watching = runPtyPane({ url: urlOf(h), token: h.token, terminal: terminal(), WebSocketImpl: WebSocket, ended });
  await until(() => h.terminals().length === 1, "a new terminal");
  end("cancelled");
  assert.equal((await watching).ended, "cancelled");

  const refused = await runPtyPane({ url: urlOf(h), token: "not-the-token", terminal: terminal(), WebSocketImpl: WebSocket, waitUp: async () => { throw new Error("The server refused this CLI's token for the run's session."); } });
  assert.match(refused.failed.message, /refused this CLI's token/);
});

test("leaving while the connection is still opening closes it, and nothing is sent on it when its handshake lands", async () => {
  const made = [];
  // A socket whose handshake lands only when the test says.
  class Slow {
    constructor() {
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      made.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }
  const term = terminal();
  const running = runPtyPane({ url: "ws://127.0.0.1:1", token: "t", terminal: term, WebSocketImpl: Slow });
  await until(() => made.length === 1, "the open");
  term.type(String.fromCharCode(ESCAPE));
  assert.deepEqual((await running).left, "escape");
  assert.equal(made[0].closed, true, "the connection still opening is closed at the leave");
  made[0].readyState = 1;
  made[0].onopen?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(made[0].sent, [], "no hello on a connection opened after the leave");
  assert.equal(made.length, 1, "no new connection after the leave");
});

// Ctrl-] as a terminal sends it once the CLI turned on the kitty keyboard protocol (Claude Code, agy) or xterm's
// modifyOtherKeys: a CSI sequence, not the byte 0x1d. The first is what Rex 1.0.1 sent for Ctrl-] under `CSI > 1 u`.
/** The pane, ended at the test's end whatever happened (a pane that never left would wait on its terminal forever). */
function pane(t, h, term) {
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  t.after(() => end("test over"));
  return runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: WebSocket, pingMs: 20, ended });
}
/** What `running` resolved with, or "still attached" after `ms`. */
const within = (running, ms = 2_000) => Promise.race([running, new Promise((resolve) => setTimeout(() => resolve({ left: "still attached" }), ms))]);

const CTRL_BRACKET = [
  ["kitty, disambiguate (Rex 1.0.1)", "\x1b[93;5u"],
  ["kitty, with the press event", "\x1b[93;5:1u"],
  ["kitty, a repeat", "\x1b[93;5:2u"],
  ["kitty, caps lock on", "\x1b[93;69u"],
  ["kitty, num lock on", "\x1b[93;133u"],
  ["kitty, with the base-layout key", "\x1b[93::93;5u"],
  ["xterm modifyOtherKeys", "\x1b[27;5;93~"],
];

for (const [name, keys] of CTRL_BRACKET) {
  test(`Ctrl-] under the kitty keyboard protocol or modifyOtherKeys leaves too: ${name}`, async (t) => {
    const h = await host(t, "while read line; do echo \"got=$line\"; done");
    const term = terminal();
    const running = pane(t, h, term);
    term.type("before\r");
    await term.sees("got=before");
    term.type(`sent${keys}not-sent\r`);
    assert.equal((await within(running)).left, "escape");
    assert.equal(h.terminals().length, 1, "the CLI goes on after this leaves");
  });
}

test("a release of Ctrl-], a bare ] and Ctrl-Shift-] reach the CLI and do not leave", async (t) => {
  const h = await host(t, "while read line; do printf 'got=%s\\n' \"$line\" | od -An -c | tr -d ' \\n'; echo; done");
  const term = terminal();
  const running = pane(t, h, term);
  let left = false;
  void running.then(() => (left = true));
  for (const keys of ["\x1b[93;5:3u", "\x1b[93u", "\x1b[93;6u", "\x1b[27;6;93~"]) {
    term.type(`k${keys}\r`);
    await term.sees(`got=k033[${keys.slice(2)}`);
    assert.equal(left, false, `${JSON.stringify(keys)} left`);
  }
  term.type(String.fromCharCode(ESCAPE));
  assert.equal((await within(running)).left, "escape");
});

test("Ctrl-] split across reads (over SSH a sequence can arrive in pieces) still leaves", async (t) => {
  for (const pieces of [["\x1b[93;5", "u"], ["\x1b", "[93;5u"], ["\x1b[", "93;5:1u"], ["\x1b[27;5;9", "3~"], ["\x1b[27", ";5;93~"]]) {
    const h = await host(t, "while read line; do echo \"got=$line\"; done");
    const term = terminal();
    const running = pane(t, h, term);
    term.type("before\r");
    await term.sees("got=before");
    for (const piece of pieces) term.type(piece), await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await within(running)).left, "escape", JSON.stringify(pieces));
  }
});

test("a start of a sequence held for a possible Ctrl-] reaches the CLI in order: with what follows, or alone after a moment (a bare Esc)", async (t) => {
  const h = await host(t, "while read line; do printf 'got=%s\\n' \"$line\" | od -An -c | tr -d ' \\n'; echo; done");
  const term = terminal();
  const running = pane(t, h, term);
  term.type("a\x1b[9");
  term.type("x\r");
  await term.sees("got=a033[9x");
  term.type("b\x1b");
  await new Promise((resolve) => setTimeout(resolve, 300));
  term.type("\r");
  await term.sees("got=b033\\n");
  term.type(String.fromCharCode(ESCAPE));
  assert.equal((await within(running)).left, "escape");
});

test("a start of a sequence held while the connection was down is not sent after the attach again, as no key typed then is", async (t) => {
  const h = await host(t, "while read line; do printf 'got=%s\\n' \"$line\" | od -An -c | tr -d ' \\n'; echo; done");
  const term = terminal();
  const sockets = [];
  class Tracked extends WebSocket {
    constructor(...args) {
      super(...args);
      sockets.push(this);
    }
  }
  let end;
  t.after(() => end("test over"));
  // The attach again waits until the test lets it go: the keys below are typed while the connection is down, and the
  // attach lands inside the hold (HOLD_MS), so a held key would be sent on it.
  let letGo;
  const waitUp = () => new Promise((resolve) => (letGo = resolve));
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: Tracked, pingMs: 20, waitUp, ended: new Promise((resolve) => (end = resolve)) });
  term.type("before\r");
  await term.sees("got=before");
  const screens = () => term.written.split("\x1bc").length;
  const before = screens();
  sockets[0].terminate();
  await until(() => letGo, "the drop");
  term.type("Z\x1b");
  letGo();
  // Attached again once its screen came (after the host's ready), and past the hold.
  await until(() => sockets.length === 2 && screens() > before, "the attach again and its screen");
  await new Promise((resolve) => setTimeout(resolve, 150));
  term.type("x\r");
  await term.sees("got=x\\n");
  assert.ok(!term.written.includes("got=033x") && !term.written.includes("got=Z"), "a key typed while down reached the CLI");
  term.type(String.fromCharCode(ESCAPE));
  assert.equal((await within(running)).left, "escape");
});

test("a start of a sequence typed before the first attach is held into it: an arrow split across the first ready arrives whole", async (t) => {
  const h = await host(t, "while read line; do printf 'got=%s\\n' \"$line\" | od -An -c | tr -d ' \\n'; echo; done");
  const term = terminal();
  // Typed just before the host's first ready is handled, so the ready lands inside the hold (HOLD_MS): kept for the
  // first attach.
  let typed = false;
  class TypingAtOpen extends WebSocket {
    set onmessage(handle) {
      super.onmessage = (frame) => {
        if (!typed && typeof frame.data === "string" && JSON.parse(frame.data).t === "ready") typed = true, term.type("q\x1b[");
        handle(frame);
      };
    }
    get onmessage() {
      return super.onmessage;
    }
  }
  let end;
  t.after(() => end("test over"));
  const running = runPtyPane({ url: urlOf(h), token: h.token, terminal: term, WebSocketImpl: TypingAtOpen, pingMs: 20, ended: new Promise((resolve) => (end = resolve)) });
  await until(() => term.written.includes("\x1bc"), "the first screen");
  term.type("A\r");
  await term.sees("got=q033[A\\n");
  term.type(String.fromCharCode(ESCAPE));
  assert.equal((await within(running)).left, "escape");
});
