// EXPERIMENTAL (runner/pty-host.ts): the terminal host of a pane whose CLI draws its own terminal UI on the runner.
// Real pseudo-terminals running small shell programs: the bearer on the upgrade, the hello and its ready, the screen at
// an attach, keystrokes and their echo, the size (the latest active viewer's), a terminal's end, terminals by id, a
// viewer that falls behind, and the stop.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { test } from "node:test";
import { WebSocket } from "ws";
import { PTY_WIRE, startPtyHost } from "../dist/runner/pty-host.js";

const ENV = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
const sh = (script) => ({ file: "/bin/sh", args: ["-c", script], cwd: "/", env: ENV });

/** Whether `pid` is gone: no such process, or one that ended and waits to be reaped (an orphan's reaper may lag). */
function gone(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").startsWith("Z");
  } catch {
    return true;
  }
}

async function host(t, script, extra = {}) {
  const asks = [];
  const h = await startPtyHost({ program: async (ask) => (asks.push(ask), sh(typeof script === "function" ? await script(ask) : script)), ...extra });
  t.after(() => h.stop());
  return { h, asks };
}

/** A viewer: its frames as they come (control parsed, terminal bytes as one growing string), and waits on either. */
async function viewer(h, hello = {}, token = h.token) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${token}` } });
  const v = { ws, controls: [], screen: "", frames: 0, closed: undefined, waiters: [] };
  const settle = () => (v.waiters = v.waiters.filter((w) => !w()));
  ws.on("message", (data, binary) => {
    if (binary) {
      const text = data.toString("utf8");
      if (v.frames === 0) v.firstFrame = text;
      v.screen += text;
      v.frames += 1;
    } else v.controls.push(JSON.parse(data.toString("utf8")));
    settle();
  });
  ws.on("close", (code, reason) => ((v.closed = { code, reason: reason.toString() }), settle()));
  v.until = (check, what, ms = 5_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}; screen ${JSON.stringify(v.screen.slice(-300))}, controls ${JSON.stringify(v.controls)}`)), ms);
      const w = () => {
        const value = check(v);
        if (!value) return false;
        clearTimeout(timer);
        resolve(value);
        return true;
      };
      if (!w()) v.waiters.push(w);
    });
  v.control = (t) => v.until((s) => s.controls.find((c) => c.t === t), `a ${t} frame`);
  v.sees = (text) => v.until((s) => s.screen.includes(text), JSON.stringify(text));
  v.type = (text) => ws.send(Buffer.from(text, "utf8"), { binary: true });
  v.say = (message) => ws.send(JSON.stringify(message));
  await once(ws, "open");
  v.say({ t: "hello", v: PTY_WIRE, cols: 100, rows: 30, ...hello });
  return v;
}

test("an upgrade without the host's bearer is refused; with it, hello is answered ready and the screen, then keystrokes echo", async (t) => {
  const { h } = await host(t, "echo HELLO-FROM-THE-CLI; exec cat");
  const refused = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: "Bearer not-the-token" } });
  const [error] = await once(refused, "error");
  assert.match(error.message, /401/);
  assert.equal(h.terminals().length, 0, "a refused upgrade starts nothing");

  const v = await viewer(h);
  const ready = await v.control("ready");
  assert.deepEqual({ ...ready, pty: typeof ready.pty }, { t: "ready", v: PTY_WIRE, pty: "string", cols: 100, rows: 30, viewers: 1 });
  await v.sees("HELLO-FROM-THE-CLI");
  assert.ok(v.screen.startsWith("\x1bc"), "the first frame resets the viewer's terminal before drawing the screen");
  v.type("typed-by-a-person\r");
  await v.sees("typed-by-a-person");
  const stats = h.stats();
  assert.equal(stats.terminals, 1);
  assert.ok(stats.bytesIn >= "typed-by-a-person\r".length);
  assert.ok(stats.echoMs.length >= 1 && stats.echoMs.every((ms) => ms >= 0 && ms <= 1_000), `echo samples ${stats.echoMs}`);
  assert.equal(stats.attachMs.length, 1);
});

test("a second viewer is sent the screen as it is in its first frame, then both are sent the same live bytes", async (t) => {
  const { h } = await host(t, "printf 'line one\\nline two\\n'; exec cat");
  const a = await viewer(h);
  await a.sees("line two");
  a.type("before-b\r");
  // Twice: the terminal's echo, then cat's line. b attaches after both, so the screen it is sent holds all of it.
  await a.until((s) => s.screen.split("before-b").length > 2, "before-b, echoed and then cat's");
  const b = await viewer(h);
  const ready = await b.control("ready");
  assert.equal(ready.viewers, 2);
  assert.equal(ready.pty, (await a.control("ready")).pty, "\"last\" is the terminal already running");
  await b.sees("before-b");
  assert.equal(b.frames, 1, "the screen came in one frame");
  assert.match(b.screen, /line one[\s\S]*line two[\s\S]*before-b/);
  b.type("from-b\r");
  await a.sees("from-b");
  await b.sees("from-b");
  assert.equal(h.terminals().length, 1);
});

async function pauseRenderer(t) {
  const { default: xterm } = await import("@xterm/headless");
  const write = xterm.Terminal.prototype.write;
  const delayed = [];
  let hold = false;
  t.mock.method(xterm.Terminal.prototype, "write", function (data, callback) {
    if (hold) delayed.push(() => write.call(this, data, callback));
    else write.call(this, data, callback);
  });
  const release = () => {
    hold = false;
    for (const pending of delayed.splice(0)) pending();
  };
  t.after(release);
  return { pause: () => { hold = true; }, release };
}

test("an attaching viewer receives output before and during its snapshot once, in order", { timeout: 30_000 }, async (t) => {
  const renderer = await pauseRenderer(t);
  let viewers = 0;
  const second = Promise.withResolvers();
  const { h } = await host(t, "stty -echo; printf 'START\\n'; exec cat", {
    touch: { start: () => { if (++viewers === 2) second.resolve(); }, end: () => {} },
  });
  const a = await viewer(h);
  await a.sees("START");
  renderer.pause();
  a.type("before-b\r");
  await a.sees("before-b");

  const b = await viewer(h);
  await second.promise;
  a.type("during-cut\r");
  await a.sees("during-cut");
  renderer.release();

  await b.control("ready");
  await b.sees("during-cut");
  assert.match(b.firstFrame, /before-b/);
  assert.doesNotMatch(b.firstFrame, /during-cut/);
  assert.deepEqual(b.screen.match(/before-b|during-cut/g), ["before-b", "during-cut"]);
  a.type("after-cut\r");
  await b.sees("after-cut");
  assert.deepEqual(b.screen.match(/before-b|during-cut|after-cut/g), ["before-b", "during-cut", "after-cut"]);
});

test("a terminal ending during attach sends the snapshot and buffered output before exit", { timeout: 30_000 }, async (t) => {
  const renderer = await pauseRenderer(t);
  let viewers = 0;
  const attached = Promise.withResolvers();
  const { h } = await host(t, "stty -echo; printf 'START\\n'; IFS= read -r line; printf '%s\\n' \"$line\"; exit 3", {
    touch: { start: () => { if (++viewers === 2) attached.resolve(); }, end: () => {} },
  });
  const a = await viewer(h);
  await a.sees("START");
  renderer.pause();
  const b = await viewer(h);
  await attached.promise;
  a.type("final line\r");
  assert.deepEqual(await a.control("exit"), { t: "exit", code: 3 });
  renderer.release();

  await b.control("ready");
  await b.sees("final line");
  assert.deepEqual(await b.control("exit"), { t: "exit", code: 3 });
  assert.ok(b.firstFrame.startsWith("\x1bc"));
  assert.doesNotMatch(b.firstFrame, /final line/);
  assert.equal(b.screen.match(/final line/g)?.length, 1);
  assert.deepEqual(b.controls.map(({ t }) => t), ["ready", "exit"]);
});

test("output over the replay limit drops the attaching viewer and keeps the terminal live", { timeout: 30_000 }, async (t) => {
  const renderer = await pauseRenderer(t);
  let viewers = 0;
  const attached = Promise.withResolvers();
  const { h } = await host(t, "stty -echo; printf 'START\\n'; exec cat", {
    viewerBufferMax: 128,
    touch: { start: () => { if (++viewers === 2) attached.resolve(); }, end: () => {} },
  });
  const a = await viewer(h);
  const terminal = (await a.control("ready")).pty;
  await a.sees("START");
  renderer.pause();
  const b = await viewer(h);
  await attached.promise;
  const output = "overflow-".repeat(48);
  a.type(`${output}\r`);
  await a.sees(output);
  await b.until((s) => s.closed, "the viewer over the replay limit to close");
  renderer.release();

  a.type("still-live\r");
  await a.sees("still-live");
  const c = await viewer(h);
  assert.equal((await c.control("ready")).pty, terminal);
  assert.equal(h.stats().dropped, 1);
  assert.equal(b.frames, 0);
  assert.deepEqual(b.controls, []);
});

test("the terminal takes the size of its latest active viewer, and the CLI is told", async (t) => {
  const { h } = await host(t, "while read line; do echo \"size=$(stty size)\"; done");
  const a = await viewer(h, { cols: 100, rows: 30 });
  await a.control("ready");
  a.type("\r");
  await a.sees("size=30 100");
  a.say({ t: "resize", cols: 90, rows: 25 });
  a.type("\r");
  await a.sees("size=25 90");
  const b = await viewer(h, { cols: 70, rows: 20 });
  await b.control("ready");
  b.type("\r");
  await b.sees("size=20 70");
  a.type("\r");
  await a.until((s) => s.screen.split("size=25 90").length > 2, "a's size again, once a typed");
  assert.deepEqual(h.terminals().map(({ cols, rows }) => ({ cols, rows })), [{ cols: 90, rows: 25 }]);
  a.say({ t: "resize", cols: 1, rows: 99_999 });
  a.say({ t: "ping", n: 7 });
  assert.deepEqual(await a.control("pong"), { t: "pong", n: 7 });
  assert.deepEqual(h.terminals().map(({ cols, rows }) => ({ cols, rows })), [{ cols: 90, rows: 25 }], "a size no terminal can be is ignored");
});

test("a CLI's end is told to its viewers, who are let go; the next attach starts a new terminal", async (t) => {
  const { h } = await host(t, "read line; exit 3");
  const a = await viewer(h);
  const first = (await a.control("ready")).pty;
  a.type("\r");
  assert.deepEqual(await a.control("exit"), { t: "exit", code: 3 });
  await a.until((s) => s.closed, "the close");
  assert.equal(a.closed.code, 1000);
  assert.equal(h.terminals().length, 0);
  const b = await viewer(h);
  assert.notEqual((await b.control("ready")).pty, first);
  assert.equal(h.stats().exited, 1);
});

test("terminals by id: new starts another with the asked resume, an id attaches to that one, an unknown id is refused", async (t) => {
  const { h, asks } = await host(t, (ask) => `echo "resume=${ask.resume ?? "none"}"; exec cat`);
  const a = await viewer(h);
  const one = (await a.control("ready")).pty;
  await a.sees("resume=none");
  const b = await viewer(h, { pty: "new", resume: "conv-42" });
  const two = (await b.control("ready")).pty;
  await b.sees("resume=conv-42");
  assert.notEqual(one, two);
  assert.deepEqual(asks, [{ continue: true }, { resume: "conv-42" }]);
  const c = await viewer(h, { pty: one });
  assert.equal((await c.control("ready")).pty, one);
  await c.sees("resume=none");
  assert.ok(!c.screen.includes("conv-42"));
  const d = await viewer(h, { pty: "t999" });
  const missing = await d.control("error");
  assert.match(missing.message, /no terminal t999/);
  assert.equal(missing.code, "no_terminal", "said in a form a client reads where the close's code is lost");
  await d.until((s) => s.closed, "the close");
  assert.equal(d.closed.code, 4404);
  const e = await viewer(h, { pty: "new", resume: "$(rm -rf /)" });
  await e.control("ready");
  assert.deepEqual(asks.at(-1), {}, "a resume that is not an id is not passed on");
  assert.deepEqual(h.terminals().map((x) => x.resume ?? null).sort(), ["conv-42", null, null].sort());
});

test("viewers asking for the last terminal at once, with none running, share the one their asks start", async (t) => {
  const { h, asks } = await host(t, "exec cat");
  const vs = await Promise.all([viewer(h), viewer(h), viewer(h)]);
  const ptys = await Promise.all(vs.map(async (v) => (await v.control("ready")).pty));
  assert.equal(new Set(ptys).size, 1);
  assert.equal(asks.length, 1);
});

test("a viewer whose socket falls behind by more than the bound is let go, and the terminal runs on", async (t) => {
  const { h } = await host(t, "read line; while :; do echo 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz; done", { viewerBufferMax: 64 * 1024 });
  const slow = await viewer(h);
  await slow.control("ready");
  slow.ws._socket.pause();
  slow.type("\r");
  const deadline = Date.now() + 10_000;
  while (h.stats().dropped === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.stats().dropped, 1);
  assert.equal(h.terminals().length, 1, "the terminal runs on");
  const next = await viewer(h);
  await next.control("ready");
  await next.sees("0123456789abcdef");
});

test("an account stop failure reaches the pane loop and still closes the viewer", async (t) => {
  const h = await startPtyHost({
    program: async () => sh("echo READY; exec sleep 30"),
    stopProcesses: async () => { throw new Error("account stop failed"); },
  });
  const v = await viewer(h);
  await v.until((s) => s.screen.includes("READY"), "the terminal started");
  await assert.rejects(h.stop(), /account stop failed/);
  await v.until((s) => s.closed, "the viewer closed");
});

test("the stop ends a CLI that ignores TERM, and what it started, with KILL; lets every viewer go; and listens no more", async (t) => {
  const { h } = await host(t, "trap '' TERM; sleep 300 & echo \"CHILD=$!.\"; while :; do sleep 1; done");
  const v = await viewer(h);
  const child = Number((await v.until((s) => /CHILD=(\d+)\./.exec(s.screen), "the child's pid"))[1]);
  const pid = h.terminals()[0].pid;
  const started = Date.now();
  await h.stop();
  assert.ok(Date.now() - started < 6_000);
  assert.equal(h.terminals().length, 0);
  for (const ended of [pid, child]) {
    const by = Date.now() + 2_000;
    while (!gone(ended) && Date.now() < by) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(gone(ended), `pid ${ended} still runs`);
  }
  await v.until((s) => s.closed, "the close");
  const late = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${h.token}` } });
  const [error] = await once(late, "error");
  assert.match(error.message, /ECONNREFUSED/);
});

test("a CLI the stop ends is not told as its end: its viewers are let go as the session stops (1001, no exit), so a client attaches again to the pane that goes on", async (t) => {
  const { h } = await host(t, "echo UP; exec cat");
  const v = await viewer(h);
  await v.sees("UP");
  await h.stop();
  await v.until((s) => s.closed, "the close");
  assert.deepEqual(v.controls.filter((c) => c.t === "exit"), [], "no exit frame: the conversation did not end");
  assert.equal(v.closed.code, 1001);
  assert.equal(h.stats().exited, 1);
});

test("what a CLI the stop ends writes as it goes (its own farewell, a resume command of its own) is not sent to its viewers", async (t) => {
  const { h } = await host(t, "trap 'echo FAREWELL-resume-with-c; exit 0' TERM; echo UP; while :; do sleep 0.05; done");
  const v = await viewer(h);
  await v.sees("UP");
  await h.stop();
  await v.until((s) => s.closed, "the close");
  assert.equal(v.closed.code, 1001);
  assert.ok(!v.screen.includes("FAREWELL"), JSON.stringify(v.screen.slice(-200)));
});

test("what a new terminal's program is asked: `last` with none running goes on with the CLI's latest conversation; `new` starts one; `pick` asks the CLI's own picker; a resume names one", async (t) => {
  const { h, asks } = await host(t, "echo UP; exec cat");
  const first = await viewer(h);
  await first.sees("UP");
  const fresh = await viewer(h, { pty: "new" });
  await fresh.sees("UP");
  const picker = await viewer(h, { pty: "new", pick: true });
  await picker.sees("UP");
  const named = await viewer(h, { pty: "new", resume: "conv-9" });
  await named.sees("UP");
  const again = await viewer(h);
  await again.control("ready");
  assert.deepEqual(asks, [{ continue: true }, {}, { pick: true }, { resume: "conv-9" }], "a `last` with a terminal running attaches it, asking nothing");
  for (const v of [first, fresh, picker, named, again]) v.ws.close();
});

test("a text frame that is no JSON object (null, a number, a list) is ignored, and the viewer and its host go on", async (t) => {
  const { h } = await host(t, "echo up; exec cat");
  const v = await viewer(h);
  await v.control("ready");
  for (const frame of ["null", "7", "[]", '"hello"']) v.ws.send(frame);
  v.say({ t: "ping", n: 1 });
  assert.equal((await v.until((s) => s.controls.find((c) => c.t === "pong"), "the pong")).n, 1);
  v.type("still\r");
  await v.sees("still");
});

test("a socket's hello is taken once: more hellos while its terminal starts start nothing more", async (t) => {
  const { h, asks } = await host(t, async () => (await new Promise((resolve) => setTimeout(resolve, 200)), "exec cat"));
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${h.token}` } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  for (let n = 0; n < 3; n++) ws.send(JSON.stringify({ t: "hello", v: PTY_WIRE, pty: "new", cols: 80, rows: 24 }));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(asks.length, 1, "one terminal asked for");
  assert.equal(h.terminals().length, 1);
});

test("a terminal's id is its host's own: a host started after another never answers the first's ids", async (t) => {
  const { h: first } = await host(t, "exec cat");
  const a = await viewer(first);
  const id = (await a.control("ready")).pty;
  const { h: second } = await host(t, "exec cat");
  const b = await viewer(second);
  assert.notEqual((await b.control("ready")).pty, id, "the second host's first terminal has another id");
  const c = await viewer(second, { pty: id });
  assert.match((await c.control("error")).message, /no terminal/);
});

test("a stop while a terminal is starting ends that terminal too, when its start lands", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { h } = await host(t, async () => (await gate, "echo started; exec sleep 300"));
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${h.token}` } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ t: "hello", v: PTY_WIRE, pty: "new", cols: 80, rows: 24 }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stopped = h.stop();
  release();
  await stopped;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(h.terminals(), [], "no terminal outlives the stop");
});

test("a mask of what the CLI draws: a value written in two pieces is *s for a viewer as it comes and in the screen a later viewer attaches to", async (t) => {
  const { streamMask } = await import("../dist/onepassword/screen-mask.js");
  const value = `tok_${randomBytes(12).toString("hex")}`;
  const { h } = await host(t, `printf 'A %s' '${value.slice(0, 10)}'; sleep 0.3; printf '%s B\\n' '${value.slice(10)}'; echo DRAWN; exec cat`, { mask: () => streamMask(() => [value]) });
  const first = await viewer(h);
  await first.sees("DRAWN");
  assert.match(first.screen, new RegExp(`A \\*{${value.length}} B`));
  assert.equal(first.screen.includes(value.slice(0, 10)) || first.screen.includes(value.slice(10)), false, "no piece of it");
  // The kept screen parses what it is written as it can: a viewer that attaches before it caught up is sent the screen
  // as it was, so attach again until the snapshot has it all.
  let later;
  for (const deadline = Date.now() + 15_000; ; ) {
    later = await viewer(h);
    const whole = await later.until((v) => v.screen.includes("DRAWN"), "DRAWN", 1_500).then(() => true, () => false);
    if (whole) break;
    later.ws.close();
    if (Date.now() > deadline) throw new Error(`the kept screen never had it all: ${JSON.stringify(later.screen)}`);
  }
  assert.match(later.screen, new RegExp(`A \\*{${value.length}} B`), "the kept screen is the masked one");
  assert.equal(later.screen.includes(value.slice(0, 10)), false);
});

/** `promise`'s value, or `late` once `ms` pass: the timer is cleared either way, so nothing is left waiting on it. */
function within(promise, ms, late) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms, late)))]).finally(() => clearTimeout(timer));
}

/** What the host answers `request`, written raw on a socket of its own: the bytes it sent, and whether it closed the
 *  socket within `ms`. */
async function rawAsk(port, request, ms = 2_000) {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  await once(socket, "connect");
  let text = "";
  socket.on("data", (data) => (text += data.toString("latin1")));
  socket.write(request);
  const closed = await within(once(socket, "close").then(() => true), ms, false);
  socket.destroy();
  return { status: text.split("\r\n")[0], closed };
}

test("the bearer gates the upgrade: one wrong or missing is refused 401 and its socket closed, a plain request is 426 and starts nothing, the bearer's viewer attaches", async (t) => {
  const { h, asks } = await host(t, "echo GATED-CLI; exec cat");
  const upgrade = (authorization) => ["GET / HTTP/1.1", "Host: 127.0.0.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13", ...(authorization ? [`Authorization: ${authorization}`] : []), "", ""].join("\r\n");
  for (const authorization of ["Bearer not-the-token", `Bearer ${h.token}x`, h.token, undefined]) {
    assert.deepEqual(await rawAsk(h.port, upgrade(authorization)), { status: "HTTP/1.1 401 Unauthorized", closed: true }, `an upgrade with ${authorization === undefined ? "no bearer" : "a wrong one"}`);
  }
  const plain = await rawAsk(h.port, ["GET / HTTP/1.1", "Host: 127.0.0.1", `Authorization: Bearer ${h.token}`, "Connection: close", "", ""].join("\r\n"));
  assert.deepEqual(plain, { status: "HTTP/1.1 426 Upgrade Required", closed: true });
  assert.deepEqual([h.terminals().length, asks.length], [0, 0], "nothing refused or plain started a terminal");
  const v = await viewer(h);
  await v.control("ready");
  await v.sees("GATED-CLI");
  assert.equal(h.terminals().length, 1);
});

test("the stop closes a connection that never asked to upgrade, and is not held open by it", async (t) => {
  const { h } = await host(t, "echo up; exec cat");
  const held = connect(h.port, "127.0.0.1");
  held.on("error", () => undefined);
  t.after(() => held.destroy());
  await once(held, "connect");
  const closedByHost = once(held, "close").then(() => "closed");
  const result = await within(h.stop().then(() => "stopped"), 2_000, "still stopping");
  const closed = await within(closedByHost, 500, "open");
  held.destroy();
  assert.deepEqual([result, closed], ["stopped", "closed"]);
});
