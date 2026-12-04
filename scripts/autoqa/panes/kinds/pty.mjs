// A terminal-UI pane (Claude Code, agy): the CLI runs whole on the runner under the pane's terminal host, and the attach
// WebSocket carries its terminal (the host's wire, PTY_WIRE 1): binary frames are terminal bytes each way; text frames
// are JSON control, `t` naming it: the viewer's `hello` {v, cols, rows, pty, resume?, pick?}, the host's `ready`
// {pty, cols, rows, viewers}, then the screen as it is (one binary frame) and the live stream; `resize`, `ping` {n} from
// the viewer, `pong` {n} and `exit` {code, signal} from the host.
//
// The harness keeps the screen in a headless terminal (@xterm/headless, the same the host serializes with) and reads it
// as text. What the CLI's screen means (an answer, a tool call, a turn running, an interrupt) is each kind's `screen`
// markers: a kind whose markers were never checked against its live CLI says so (`calibrated: false`), and the checks
// read from its screen are warnings until they are.
import { now, opened, sleep } from "../lib/core.mjs";

export const PTY_WIRE = 1;
let xterm;
/** @xterm/headless, from AUTOQA_XTERM (a path or a specifier) or the package's own resolution; undefined when absent. */
export async function loadXterm() {
  if (xterm !== undefined) return xterm;
  try {
    const mod = await import(process.env.AUTOQA_XTERM ?? "@xterm/headless");
    xterm = mod.Terminal ?? mod.default?.Terminal ?? null;
  } catch { xterm = null; }
  return xterm;
}

/** A pty kind's driver from its spec: name, pane (the run's `pane` and the attach route's segment), word (the CLI's
 *  command), screen markers, caps, tools, tui. */
export function ptyKind(spec) {
  return {
    ...spec,
    attach: spec.pane,
    harness: spec.harness ?? spec.pane,
    async available() { return (await loadXterm()) ? true : "no @xterm/headless to read the screen with (set AUTOQA_XTERM)"; },
    async open(c, runId, { hello = { pty: "new" }, cols = 120, rows = 40, log } = {}) {
      const Terminal = await loadXterm();
      if (!Terminal) throw new Error("no @xterm/headless (AUTOQA_XTERM)");
      const ws = c.socket(runId, this.attach);
      const openMs = await opened(ws);
      return ptySession(ws, { Terminal, screen: spec.screen, hello, cols, rows, log, openMs });
    },
  };
}

/** The viewer's side of the wire on `ws` (already open), the screen kept in `Terminal`. */
export async function ptySession(ws, { Terminal, screen: marks, hello, cols = 120, rows = 40, log, openMs = 0, readyMs = 30_000 }) {
  ws.binaryType = "arraybuffer";
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  const s = { openMs, frames: 0, bytesIn: 0, bytesOut: 0, lastFrameAt: 0, ready: null, exit: null, closed: false, pongs: new Map(), listeners: new Set(), raw: [] };
  const write = (bytes) => new Promise((resolve) => term.write(bytes, resolve));
  let firstFrame;
  const gotFirst = new Promise((resolve) => (firstFrame = resolve));
  let readied;
  const gotReady = new Promise((resolve) => (readied = resolve));
  const t0 = now();
  ws.onmessage = async (frame) => {
    const at = now();
    if (typeof frame.data === "string") {
      let m;
      try { m = JSON.parse(frame.data); } catch { return; }
      log?.({ dir: "in", control: m });
      s.raw.push({ at: Math.round(at - t0), control: m });
      if (m.t === "ready") { s.ready = m; s.readyMs = Math.round(at - t0); readied(m); }
      if (m.t === "pong") s.pongs.get(m.n)?.(at);
      if (m.t === "exit") s.exit = m;
      for (const l of [...s.listeners]) l({ control: m, at });
      return;
    }
    const bytes = new Uint8Array(frame.data);
    s.frames++;
    s.bytesIn += bytes.length;
    s.lastFrameAt = at;
    if (s.raw.length < 4000) s.raw.push({ at: Math.round(at - t0), b64: Buffer.from(bytes).toString("base64") });
    await write(bytes);
    if (s.frames === 1) { s.firstFrameMs = Math.round(now() - t0); firstFrame(); }
    for (const l of [...s.listeners]) l({ bytes: bytes.length, at });
  };
  ws.onclose = (e) => { s.closed = true; s.closeCode = e?.code; for (const l of [...s.listeners]) l({ closed: true, at: now() }); firstFrame(); readied(null); };
  const control = (m) => { ws.send(JSON.stringify(m)); log?.({ dir: "out", control: m }); };
  control({ t: "hello", v: PTY_WIRE, cols, rows, ...hello });
  await Promise.race([gotReady, pause(readyMs)]);
  await Promise.race([gotFirst, pause(5000)]);
  s.firstMs = s.firstFrameMs ?? null;

  /** The whole buffer (scrollback and screen) as lines of text. */
  s.lines = () => {
    const b = term.buffer.active;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? "");
    while (out.length && out[out.length - 1] === "") out.pop();
    return out;
  };
  s.text = () => s.lines().join("\n");
  /** The visible screen alone. */
  s.viewport = () => { const b = term.buffer.active; const out = []; for (let i = b.viewportY; i < b.viewportY + term.rows; i++) out.push(b.getLine(i)?.translateToString(true) ?? ""); return out.join("\n"); };
  s.type = (text) => { const bytes = Buffer.from(text, "utf8"); s.bytesOut += bytes.length; ws.send(bytes); };
  s.resize = (c, r) => { term.resize(c, r); control({ t: "resize", cols: c, rows: r }); };
  s.ping = async () => { const n = Math.floor(Math.random() * 1e9); const t = now(); const back = new Promise((resolve) => s.pongs.set(n, resolve)); control({ t: "ping", n }); const at = await Promise.race([back, pause(5000).then(() => null)]); s.pongs.delete(n); return at ? Math.round(at - t) : null; };
  /** The time from one key to the next frame (the CLI's echo through the wire): types `key`, then `undo`. */
  s.echo = async (key = "x", undo = "\x7f") => { const before = s.frames; const t = now(); s.type(key); const ok = await until(() => s.frames > before, 3000, 5); const ms = ok ? Math.round(s.lastFrameAt - t) : null; s.type(undo); await sleep(200); return ms; };
  s.waitFor = (test, ms) => until(() => test(s.text()), ms, 100);
  s.quietFor = async (ms, max = 30_000) => { const end = now() + max; while (now() < end) { if (now() - s.lastFrameAt >= ms) return true; await sleep(50); } return false; };
  s.count = (needle) => s.text().split(needle).length - 1;

  /** A prompt typed and sent, timed from the screen: ttft (the first answer line), the turn (busy gone, quiet), tools
   *  (each tool line and its result line, by the kind's markers). `expect`: a token the answer holds. */
  s.prompt = async (message, { timeoutMs = 240_000, expect, during } = {}) => {
    const r = { ttftMs: null, firstTextMs: null, turnMs: null, tools: [], text: "", errors: [], aborted: false, source: "screen" };
    s.type(message);
    await sleep(marks.submitDelayMs ?? 300);
    // Counted with the message typed (its echo in the input line), before it is sent.
    const answersBefore = s.lines().filter((l) => marks.answer.test(l)).length;
    const expectBefore = expect ? s.count(expect) : 0;
    const toolsBefore = toolLines(s.lines(), marks).length;
    const interruptsBefore = marks.interrupted ? s.lines().filter((l) => marks.interrupted.test(l)).length : 0;
    const began = now();
    s.type(marks.submit ?? "\r");
    const seen = new Map();
    let busySeen = false;
    let lastBusy = began;
    const end = began + timeoutMs;
    while (now() < end) {
      await sleep(100);
      const at = Math.round(now() - began);
      const lines = s.lines();
      const screenText = lines.join("\n");
      const busy = marks.busy.test(s.viewport());
      if (busy) { busySeen = true; lastBusy = now(); }
      const answers = lines.filter((l) => marks.answer.test(l)).length;
      if (r.ttftMs === null && answers > answersBefore) r.ttftMs = at;
      if (expect && r.firstTextMs === null && s.count(expect) > expectBefore) r.firstTextMs = at;
      const tl = toolLines(lines, marks).slice(toolsBefore);
      tl.forEach((t, i) => {
        if (!seen.has(i)) seen.set(i, { name: t.name, line: t.line, startMs: at, doneMs: null });
        const x = seen.get(i);
        if (x.doneMs === null && t.done) x.doneMs = at;
      });
      if (marks.interrupted && lines.filter((l) => marks.interrupted.test(l)).length > interruptsBefore) r.aborted = true;
      const answered = expect ? r.firstTextMs !== null : (busySeen || answers > answersBefore);
      if (answered && !busy && now() - lastBusy > (marks.settleMs ?? 1200) && now() - s.lastFrameAt > 400) { r.turnMs = Math.max(Math.round(lastBusy - began), r.ttftMs ?? 0, r.firstTextMs ?? 0, ...[...seen.values()].map((x) => x.doneMs ?? 0)); r.end = "idle"; break; }
      if (s.closed) { r.end = "socket closed"; break; }
      if (s.exit) { r.end = "cli exited"; break; }
      during?.({ at, screen: screenText }, { began });
    }
    if (!r.end) { r.end = "timeout"; r.turnMs = Math.round(now() - began); }
    if (r.turnMs === null) r.turnMs = Math.round(now() - began);
    r.tools = [...seen.values()].map((x) => ({ name: x.name, ms: x.doneMs === null ? null : x.doneMs - x.startMs, isError: marks.toolError ? marks.toolError.test(x.line) : false, text: x.line, source: "screen" }));
    r.text = answerText(s.lines(), marks, answersBefore);
    return r;
  };
  /** Esc (the CLI's interrupt): the time until the kind's interrupted line shows, else until busy is gone. */
  s.abort = async () => {
    const before = marks.interrupted ? s.lines().filter((l) => marks.interrupted.test(l)).length : 0;
    const t = now();
    s.type(marks.interrupt ?? "\x1b");
    const ok = await until(() => (marks.interrupted && s.lines().filter((l) => marks.interrupted.test(l)).length > before) || !marks.busy.test(s.viewport()), 15_000, 50);
    return { ackMs: ok ? Math.round(now() - t) : null };
  };
  /** A person's shell command, where the CLI has one (`marks.shell`: the prefix typed first, as Claude Code's `!`). */
  s.shell = marks.shell ? async (command, { timeoutMs = 120_000 } = {}) => {
    const token = `qa${Math.random().toString(36).slice(2, 8)}`;
    s.type(marks.shell.prefix);
    await sleep(300);
    const r = await s.prompt(`${command}; echo ${token}-$?`, { timeoutMs, expect: `${token}-` });
    const m = new RegExp(`${token}-(\\d+)`).exec(s.text());
    return { ms: r.firstTextMs ?? r.turnMs, exitCode: m ? Number(m[1]) : undefined, output: s.text().split("\n").slice(-30).join("\n"), source: "screen" };
  } : undefined;
  s.conversation = async () => ({ id: s.ready?.pty, viewers: s.ready?.viewers });
  s.close = () => { try { ws.close(); } catch {} };
  return s;
}

/** A wait that never holds the process open (a race's losing side). */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
const until = async (fn, ms, every) => { const end = now() + ms; while (now() < end) { const v = fn(); if (v) return v; await sleep(every); } return null; };

/** The tool lines on a screen, in order, each with its name and whether a result line follows it. */
export function toolLines(lines, marks) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = marks.toolStart.exec(lines[i]);
    if (!m) continue;
    const next = lines.slice(i + 1, i + 1 + (marks.toolDoneWithin ?? 4));
    out.push({ name: m[1].trim(), line: lines[i].trim(), done: next.some((l) => marks.toolDone.test(l)) });
  }
  return out;
}

/** The text of the answers after the first `skip` answer lines. */
export function answerText(lines, marks, skip = 0) {
  const at = [];
  lines.forEach((l, i) => { if (marks.answer.test(l)) at.push(i); });
  return at.slice(skip).map((i) => lines[i].replace(marks.answer, "").trim()).join("\n");
}
