// A terminal-UI pane (Claude Code, agy): the CLI runs whole on the runner under the pane's terminal host, and the attach
// WebSocket carries its terminal (the host's wire, PTY_WIRE 1): binary frames are terminal bytes each way; text frames
// are JSON control, `t` naming it: the viewer's `hello` {v, cols, rows, pty, resume?, pick?}, the host's `ready`
// {pty, cols, rows, viewers}, then the screen as it is (one binary frame) and the live stream; `resize`, `ping` {n} from
// the viewer, `pong` {n} and `exit` {code, signal} from the host.
//
// A hello with `events: true` is also sent the session's events, each with `at` on the runner's clock: one `turn`
// {state: "idle" | "busy"} after `ready`, then `model` {id, phase: "start" | "first" | "end", ms?, end?: "answered" |
// "stopped" | "refused"} for each model request (side requests too: a title, a rater), `tool` {id, name, phase: "start" |
// "end", ms?, ok?} for each call that runs in the sandbox (named as journaled: sandbox.read|write|edit|bash, Bash, shell),
// and `turn` busy when work starts and idle {ms} a second after the last of it ends (ms: busy to the last end). They are
// the driver's first signal: time to first token is the model's "first" less the send, a tool's time is its own `ms`, a
// turn ends at idle, an Esc is a model end "stopped". A host that sends none (an older one) leaves the screen.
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
      return ptySession(ws, { Terminal, screen: spec.screen, hello: { events: true, ...hello }, cols, rows, log, openMs });
    },
  };
}

/** The viewer's side of the wire on `ws` (already open), the screen kept in `Terminal`. */
export async function ptySession(ws, { Terminal, screen: marks, hello, cols = 120, rows = 40, log, openMs = 0, readyMs = 30_000 }) {
  ws.binaryType = "arraybuffer";
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  const s = { openMs, frames: 0, bytesIn: 0, bytesOut: 0, lastFrameAt: 0, ready: null, exit: null, closed: false, pongs: new Map(), listeners: new Set(), raw: [], events: [], eventsOn: false };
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
      // The session's events (hello `events: true`), each kept with when it came (`rx`, this clock).
      if (m.t === "turn" || m.t === "model" || m.t === "tool") { s.eventsOn = true; s.events.push({ ...m, rx: at }); }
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
    const evFrom = s.events.length;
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
      // With the session's events: the turn ends at its idle after a busy, once the screen has drawn it.
      const ev = s.eventsOn ? turnOf(s.events.slice(evFrom)) : undefined;
      if (ev?.idle && !busy && now() - s.lastFrameAt > 300 && (!expect || r.firstTextMs !== null || now() - ev.idle.rx > 3000)) { r.end = "idle"; break; }
      // An interrupt line ends the turn too: an Esc can land before a poll ever saw it busy.
      const answered = expect ? r.firstTextMs !== null || r.aborted : (busySeen || answers > answersBefore || r.aborted);
      if (!ev?.busy && answered && !busy && now() - lastBusy > (marks.settleMs ?? 1200) && now() - s.lastFrameAt > 400) { r.turnMs = Math.max(Math.round(lastBusy - began), r.ttftMs ?? 0, r.firstTextMs ?? 0, ...[...seen.values()].map((x) => x.doneMs ?? 0)); r.end = "idle"; break; }
      if (s.closed) { r.end = "socket closed"; break; }
      if (s.exit) { r.end = "cli exited"; break; }
      during?.({ at, screen: screenText }, { began });
    }
    if (!r.end) { r.end = "timeout"; r.turnMs = Math.round(now() - began); }
    if (r.turnMs === null) r.turnMs = Math.round(now() - began);
    r.tools = [...seen.values()].map((x) => ({ name: x.name, ms: x.doneMs === null ? null : x.doneMs - x.startMs, isError: marks.toolError ? marks.toolError.test(x.line) : false, text: x.line, source: "screen" }));
    r.text = answerText(s.lines(), marks, answersBefore);
    const ev = s.eventsOn ? turnOf(s.events.slice(evFrom)) : undefined;
    if (ev?.busy) {
      // The events win where they speak; the screen stays for the answer's text and what they don't carry.
      r.source = "events";
      r.screen = { ttftMs: r.ttftMs, tools: r.tools };
      if (ev.firstRx !== undefined) r.ttftMs = Math.round(ev.firstRx - began);
      if (ev.tools.length) r.tools = ev.tools.map((t) => ({ ...t, text: t.name, source: "events" }));
      if (ev.idle) r.turnMs = ev.idle.ms ?? r.turnMs;
      if (ev.stopped) r.aborted = true;
      if (ev.refused) r.errors.push("a model request was refused");
      r.models = ev.models;
    }
    return r;
  };
  /** Esc (the CLI's interrupt): the time until the kind's interrupted line shows, else until busy is gone. */
  s.abort = async () => {
    const before = marks.interrupted ? s.lines().filter((l) => marks.interrupted.test(l)).length : 0;
    const evFrom = s.events.length;
    const t = now();
    s.type(marks.interrupt ?? "\x1b");
    // With events: the model request ending "stopped" (or the turn going idle); else the screen's interrupted line.
    const stopped = () => s.events.slice(evFrom).find((e) => (e.t === "model" && e.phase === "end" && e.end === "stopped") || (e.t === "turn" && e.state === "idle"));
    const ok = await until(() => (s.eventsOn && stopped()) || (marks.interrupted && s.lines().filter((l) => marks.interrupted.test(l)).length > before) || !marks.busy.test(s.viewport()), 15_000, 50);
    const ev = s.eventsOn ? stopped() : undefined;
    return { ackMs: ok ? Math.round((ev?.rx ?? now()) - t) : null, source: ev ? "events" : "screen", ...(ev ? { end: ev.t === "model" ? ev.end : "idle" } : {}) };
  };
  /** A person's shell command, where the CLI has one (`marks.shell`: the prefix typed first, as Claude Code's `!`). Its
   *  output is only what the command printed: the line is wrapped in two sentinels the shell spells out (printf joins
   *  the token and its word), so neither is in the echoed input, and `shellOutput` reads the lines between them. The
   *  end sentinel starts on a new line of its own, so output with no trailing newline (a file's last line) keeps its
   *  last line; `$?` is expanded before that printf runs, so it is still the command's exit code. */
  s.shell = marks.shell ? async (command, { timeoutMs = 120_000 } = {}) => {
    const token = `qa${Math.random().toString(36).slice(2, 8)}`;
    s.type(marks.shell.prefix);
    await sleep(300);
    const r = await s.prompt(`printf '%s-%s\\n' ${token} begin; ${command}; printf '\\n%s-end-%s\\n' ${token} $?`, { timeoutMs, expect: `${token}-end-` });
    const got = shellOutput(s.lines(), token);
    // The line ran in the sandbox through the bridge: its call's own time where the events carry it.
    const call = r.source === "events" ? r.tools.find((t) => /^(?:shell|Bash)$/.test(t.name)) : undefined;
    return { ms: call?.ms ?? r.firstTextMs ?? r.turnMs, exitCode: got.exitCode, output: got.output, source: call ? "events" : "screen", ...(call ? { tool: call.name } : {}) };
  } : undefined;
  s.conversation = async () => ({ id: s.ready?.pty, viewers: s.ready?.viewers });
  s.close = () => { try { ws.close(); } catch {} };
  return s;
}

/** A wait that never holds the process open (a race's losing side). */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
const until = async (fn, ms, every) => { const end = now() + ms; while (now() < end) { const v = fn(); if (v) return v; await sleep(every); } return null; };

/** One turn read from the session's events (those since the send): busy and idle, the first output, the model requests,
 *  the tool calls paired by id, and whether a request was stopped or refused. Each `rx` is when it came (this clock). */
export function turnOf(events) {
  const busy = events.find((e) => e.t === "turn" && e.state === "busy");
  const idle = busy ? events.find((e) => e.t === "turn" && e.state === "idle" && e.rx >= busy.rx && events.indexOf(e) > events.indexOf(busy)) : undefined;
  const upTo = idle ? events.slice(0, events.indexOf(idle) + 1) : events;
  const first = upTo.find((e) => e.t === "model" && e.phase === "first");
  const ends = upTo.filter((e) => e.t === "model" && e.phase === "end");
  const calls = new Map();
  for (const e of upTo.filter((y) => y.t === "tool")) {
    const c = calls.get(e.id) ?? { id: e.id, name: e.name, ms: null, isError: false };
    if (e.phase === "end") { c.ms = e.ms ?? null; c.isError = e.ok === false; }
    calls.set(e.id, c);
  }
  return {
    busy, idle, firstRx: first?.rx, tools: [...calls.values()],
    models: upTo.filter((e) => e.t === "model" && e.phase === "start").length,
    stopped: ends.some((e) => e.end === "stopped"), refused: ends.some((e) => e.end === "refused"),
  };
}

/** What a sentinel-wrapped shell line printed, read from the screen's lines: the lines after the last one holding the
 *  token (the `begin` sentinel's output, or the echoed input where the CLI folded it away) up to the `end` sentinel's
 *  output, which carries the exit code, and the text before the sentinel on that end line (output with no trailing
 *  newline, where the CLI folded the sentinel's own newline away). Neither sentinel's output is in the echoed input, so
 *  the command as typed is never read as its output. No end line: no output, no exit code. */
export function shellOutput(lines, token) {
  const endRe = new RegExp(`${token}-end-(\\d+)`);
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (endRe.test(lines[i])) { end = i; break; }
  if (end < 0) return { output: "", exitCode: undefined };
  let start = end - 1;
  while (start >= 0 && !lines[start].includes(token)) start--;
  const strip = (l) => l.replace(/^\s*⎿\s?/, "").trim();
  const body = lines.slice(start + 1, end).map(strip).filter(Boolean);
  const m = endRe.exec(lines[end]);
  // The end line's head: the begin sentinel's output, if the CLI drew it on the same line, is not the command's.
  const head = lines[end].slice(0, m.index);
  const begin = head.lastIndexOf(`${token}-begin`);
  const tail = strip(begin >= 0 ? head.slice(begin + `${token}-begin`.length) : head);
  if (tail) body.push(tail);
  return { output: body.join("\n"), exitCode: Number(m[1]) };
}

/** The tool lines on a screen, in order, each with its name (the marker's first group that matched) and whether it is
 *  done: a result line follows it, or the line says so itself (`toolDoneSelf`, a collapsed "Used 2 tools"). */
export function toolLines(lines, marks) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = marks.toolStart.exec(lines[i]);
    if (!m) continue;
    const next = lines.slice(i + 1, i + 1 + (marks.toolDoneWithin ?? 4));
    const name = m.slice(1).find((g) => g !== undefined) ?? "";
    out.push({ name: name.trim(), line: lines[i].trim(), done: Boolean(marks.toolDoneSelf?.test(lines[i])) || next.some((l) => marks.toolDone.test(l)) });
  }
  return out;
}

/** What a screen (its lines) says by a kind's markers: busy, the tool lines, the answers' text, an interrupt. */
export function readScreen(lines, marks) {
  const text = lines.join("\n");
  return {
    busy: marks.busy.test(text),
    ready: marks.ready ? marks.ready.test(text) : undefined,
    tools: toolLines(lines, marks),
    answers: answerText(lines, marks),
    interrupted: marks.interrupted ? lines.some((l) => marks.interrupted.test(l)) : false,
  };
}

/** The text of the answers after the first `skip` answer lines. */
export function answerText(lines, marks, skip = 0) {
  const at = [];
  lines.forEach((l, i) => { if (marks.answer.test(l)) at.push(i); });
  return at.slice(skip).map((i) => lines[i].replace(marks.answer, "").trim()).join("\n");
}
