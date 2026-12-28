// The terminal of a pane whose CLI draws its own terminal UI on the runner (Claude Code, agy), shown in this terminal:
// the server's attach route pipes this socket to the runner's terminal host (serve runner/pty-host.ts), whose wire this
// speaks. This terminal goes raw, what is typed is sent as it is typed, and what the CLI draws is written as it comes,
// so the CLI's own keys, colours and mouse work as they would were it run here. Nothing of the CLI's is on this machine.
//
// The first frame of an attach is the screen as it is on the runner, so an attach, or one again after a drop, shows the
// CLI where it is at once. A dropped connection is attached again by itself, to the same terminal (keys typed meanwhile
// are not sent: a key pressed into a screen not shown is a guess). Ctrl-] leaves, as telnet's escape: the byte, or the
// CSI form a terminal sends it as once the CLI asked for the kitty keyboard protocol or modifyOtherKeys. The CLI goes on,
// on the runner, for the next attach.
//
// Measured as it runs, said with `stats` at the end: the round trip of a ping each PING_MS (the network and the server's
// proxy, this machine to the runner and back), the time from the socket's open to the screen's first frame, and the
// bytes each way.
import { CLI_USER_AGENT } from "./own.mjs";

/** The wire's version, as the host says it (pty-host.ts PTY_WIRE). */
export const PTY_WIRE = 1;
/** Ctrl-]: leaves. */
export const ESCAPE = 0x1d;
/** Ctrl-] as a terminal sends it once the CLI turned on the kitty keyboard protocol (`CSI 93 ; mods [:event] u`, a press
 *  or a repeat, alternate keys and text allowed) or xterm's modifyOtherKeys (`CSI 27 ; mods ; 93 ~`); and the byte. */
const LEAVE_KEYS = /\x1d|\x1b\[93(?::\d*)*;(\d+)(?::[12])?(?:;[\d:]*)?u|\x1b\[27;(\d+);93~/g;
/** Caps lock and num lock, which a kitty modifier field carries along with Ctrl. */
const LOCKS = 64 | 128;
/** The end of what is typed that may still become a Ctrl-] with the next read: a terminal's sequence can arrive in
 *  pieces (over SSH most of all). */
const LEAVE_START = /\x1b(?:\[(?:9(?:3(?:[:;][\d:;]*)?)?|2(?:7(?:;[\d;]*)?)?)?)?$/;
/** How long that start is held for the rest: then it is the CLI's (an Esc pressed alone is one). */
export const HOLD_MS = 50;
/** Where the first Ctrl-] in `bytes` starts, or -1. Ctrl with another modifier too (Shift, Alt) is the CLI's key. */
export function leaveAt(bytes) {
  for (const match of bytes.toString("latin1").matchAll(LEAVE_KEYS)) {
    const mods = match[1] ?? match[2];
    if (mods === undefined || ((Number(mods) - 1) & ~LOCKS) === 4) return match.index;
  }
  return -1;
}
/** How often a ping is sent: the round trip measured, and the socket kept from an idle timeout on the way. */
export const PING_MS = 2_000;
/** Codes the host closes with. */
const NO_TERMINAL = 4404;
const NORMAL = 1000;

/** How long the stop waits for the terminal's answer to its last query before it lets the terminal go all the same. */
const DRAIN_MS = 200;
/** How long a dropped connection goes unsaid: a run's end found meanwhile explains it, an attach again repaints it. */
const LOST_SAY_MS = 1_000;

/** What a CLI's screen has set in this terminal, read from the bytes written to it, and the leave that undoes it
 *  (`restore`). Read, not assumed: a ?1049l off the alternate screen restores a cursor never saved (the top row), so what
 *  follows lands over the CLI's last frame and the terminal looks frozen on it. agy's conversation and Claude Code draw
 *  on the primary screen; agy's sign-in draws on the alternate one. The kitty keyboard protocol keeps a stack per
 *  screen, so each screen's pushes are popped on it. A full reset (each attach's first frame starts with one) forgets
 *  all of it. */
export function screenModes() {
  let alt;
  let drew;
  let pushes;
  // The CLI's own asks of the terminal's attributes (primary DA, ESC[c), whose answers the stop knows to read past.
  let asked = 0;
  const reset = () => ((alt = false), (drew = false), (pushes = [0, 0]));
  reset();
  // An escape sequence cut by the end of a write, read whole with the next.
  let carry = "";
  const sequence = (seq) => {
    if (seq === "\x1bc") return reset();
    const csi = /^\x1b\[([<=>?]?)([\d;:]*)[ -/]*([@-~])$/.exec(seq);
    if (!csi) return;
    const [, mark, params, final] = csi;
    if (mark === "" && final === "c" && (params === "" || params === "0")) asked += 1;
    if (mark === "?" && (final === "h" || final === "l") && params.split(";").some((p) => p === "1049" || p === "1047" || p === "47")) alt = final === "h";
    else if (final === "u" && mark === ">") pushes[alt ? 1 : 0] += 1;
    else if (final === "u" && mark === "<") pushes[alt ? 1 : 0] = Math.max(0, pushes[alt ? 1 : 0] - (Number(params) || 1));
  };
  return {
    get asked() {
      return asked;
    },
    write(bytes) {
      const s = carry + Buffer.from(bytes).toString("latin1");
      carry = "";
      for (let i = 0; i < s.length; ) {
        const esc = s.indexOf("\x1b", i);
        // Text on the primary screen is a frame drawn there (a control character alone is not).
        if (!alt && /[^\x00-\x1f\x7f]/.test(esc === -1 ? s.slice(i) : s.slice(i, esc))) drew = true;
        if (esc === -1) break;
        const rest = s.slice(esc);
        const seq = rest[1] === "[" ? /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest) : "]P_^X".includes(rest[1] ?? "]") ? /^\x1b[\]P_^X][\s\S]*?(?:\x07|\x1b\\)/.exec(rest) : /^\x1b[ -/]*[0-~]/.exec(rest);
        if (!seq) {
          // Cut by the write's end; a string that long is no sequence of a screen's, and is dropped.
          if (rest.length < 4096) carry = rest;
          break;
        }
        sequence(seq[0]);
        i = esc + seq[0].length;
      }
    },
    /** The bytes that put this terminal back. `cliEnded`: the CLI undid its own screen as it ended, and its cursor is
     *  where it left it; else the leave is mid-frame and the cursor goes below the frame (the last row, a new line). */
    restore({ cliEnded = false } = {}) {
      let out = "\x1b[?2026l";
      if (alt) out += `${pushes[1] ? `\x1b[<${pushes[1]}u` : ""}\x1b[?1049l`;
      if (pushes[0]) out += `\x1b[<${pushes[0]}u`;
      out += "\x1b[>4m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[0m";
      if (!alt && drew && !cliEnded) out += "\x1b[999;1H\r\n";
      return out;
    },
  };
}

/** A terminal of this process's: raw while attached, its size, its keys and its resizes. */
export function processTerminal(stdin = process.stdin, stdout = process.stdout) {
  let onData;
  let onResize;
  const modes = screenModes();
  // The terminal's answers to an attributes ask read while attached (each sent on to the CLI).
  let answered = 0;
  const DA = /\x1b\[\?[\d;]*c/g;
  /** How many whole answers `seen` and `more` hold, and what follows the last (an answer's start cut by the read). */
  const answers = (seen, more) => {
    const text = seen + more;
    return { count: text.match(DA)?.length ?? 0, rest: text.slice(Math.max(text.lastIndexOf("c") + 1, text.length - 64)) };
  };
  let heard = "";
  return {
    get columns() {
      return stdout.columns || 80;
    },
    get rows() {
      return stdout.rows || 24;
    },
    // Each line feed of the CLI's as IND (ESC D): node's raw mode keeps the tty's ONLCR, which would send it as \r\n, and
    // a CLI that moves down a row by line feed and then by columns from where it was (agy streaming a reply) would be
    // drawn that many columns early, over itself. IND is the line feed the CLI meant (its own tty on the runner is raw):
    // down a row, scrolling at the bottom, in the same column; the tty leaves it alone.
    write: (bytes) => (modes.write(bytes), stdout.write(Buffer.from(Buffer.from(bytes).toString("latin1").replaceAll("\n", "\x1bD"), "latin1"))),
    start(input, resize) {
      onData = (chunk) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const read = answers(heard, bytes.toString("latin1"));
        answered += read.count;
        heard = read.rest;
        input(bytes);
      };
      onResize = () => resize();
      stdin.setRawMode?.(true);
      stdin.on("data", onData);
      stdin.resume();
      stdout.on("resize", onResize);
    },
    /** Undoes the CLI's screen, then asks the terminal its attributes (`\x1b[c`) and reads until it answers: a terminal
     *  answers in order, so the answers to the CLI's last queries are read here, not left for the shell to read as typed.
     *  An ask of the CLI's own still unanswered is answered first, in the same words: the reading goes on past each. */
    async stop(how) {
      stdin.off("data", onData);
      stdout.off("resize", onResize);
      stdout.write(`${modes.restore(how)}\x1b[c`);
      let awaited = Math.max(0, modes.asked - answered) + 1;
      await new Promise((resolve) => {
        let seen = heard;
        const done = () => (clearTimeout(timer), stdin.off("data", drain), resolve());
        const drain = (chunk) => {
          const read = answers(seen, Buffer.from(chunk).toString("latin1"));
          awaited -= read.count;
          seen = read.rest;
          if (awaited <= 0) done();
        };
        const timer = setTimeout(done, DRAIN_MS);
        stdin.on("data", drain);
      });
      stdin.setRawMode?.(false);
      stdin.pause();
    },
  };
}

const quantile = (values, q) => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

/** What `stats` says of a session's numbers, one line. */
export function statsLine(stats) {
  const ms = (value) => (value === undefined ? "-" : `${Math.round(value)} ms`);
  return `rtt p50 ${ms(quantile(stats.rttMs, 0.5))} p95 ${ms(quantile(stats.rttMs, 0.95))} (${stats.rttMs.length} pings); first screen ${stats.attachMs.map((value) => ms(value)).join(", ") || "-"}; ${stats.attaches} attach${stats.attaches === 1 ? "" : "es"}; ${stats.bytesIn} bytes in, ${stats.bytesOut} out`;
}

/** The pane's terminal at `url` (the attach route, ws or wss) with `token`, shown on `terminal` until the person leaves
 *  (Ctrl-]), the CLI ends, or `ended` resolves (the run's end). `hello` is the first attach's ask: `{ pty, resume | pick }`
 *  (pty-host.ts). `waitUp(say, signal)` waits until the pane answers (it wakes a parked pane) and throws when it never
 *  will; it is asked only when an open fails, so an attach to a pane that is up is one handshake. Resolves `{ left }`,
 *  `{ exited: { code, signal } }`, `{ ended }` or `{ failed }`, each with `stats`. */
export async function runPtyPane({ url, token, terminal = processTerminal(), hello = {}, waitUp, ended = new Promise(() => {}), WebSocketImpl = globalThis.WebSocket, pingMs = PING_MS, lostSayMs = LOST_SAY_MS, now = () => performance.now() }) {
  const stats = { rttMs: [], attachMs: [], attaches: 0, bytesIn: 0, bytesOut: 0 };
  let finished;
  // Once it has ended nothing more is written: a wait that says its phase late is not shown over the shell.
  let over = false;
  const done = new Promise((resolve) => (finished = (result) => ((over = true), resolve({ ...result, stats }))));
  let socket;
  // The connection being opened, until its handshake lands or fails: closed at a leave.
  let opening;
  let leaving = false;
  // The first attach's ask; then the terminal the host named in its ready, which an attach after a drop asks for.
  let ask = { pty: typeof hello.pty === "string" ? hello.pty : "last", ...(typeof hello.resume === "string" ? { resume: hello.resume } : hello.pick === true ? { pick: true } : {}) };
  // Keys typed before the first attach are sent at it (a person types as the command starts); after a drop they are not.
  let early = [];
  // Between a hello and its ready the host has no terminal for keys: they wait (first attach) or go (after a drop).
  let live = false;
  const pings = new Map();
  let n = 0;
  const off = new AbortController();

  const send = (data) => {
    if (socket?.readyState !== 1) return false;
    socket.send(data);
    return true;
  };
  const size = () => ({ cols: terminal.columns, rows: terminal.rows });
  const status = (text) => over || terminal.write(`\r\n\x1b[0m\x1b[2m[agentrun: ${text}]\x1b[0m\r\n`);
  // A drop not yet said, and when it is said unless an attach again or the end comes first.
  let lost;
  // The host said the terminal asked for is not in the session (its error code no_terminal): the close that follows
  // attaches the pane's latest.
  let gone = false;
  let lostBy;
  const sayLost = () => {
    clearTimeout(lostBy);
    if (lost) status(lost), (lost = undefined);
  };

  const forward = (data) => {
    if (data.length && live && send(data)) stats.bytesOut += data.length;
    else if (data.length && early && early.length < 256) early.push(Buffer.from(data));
  };
  // Where a key typed now goes: this attach, or nowhere (after a drop, until the next ready). Before the first ready a
  // key is kept for the first attach, so it is that attach's.
  const where = () => (live ? stats.attaches : early ? 1 : "nowhere");
  // A start of a sequence that may be a Ctrl-] split across reads, held for the next read or HOLD_MS, and sent only where
  // it was typed: one typed while the connection was down is not sent after the attach again, as no key typed then is.
  let held;
  let heldAt;
  let holding;
  const input = (chunk) => {
    clearTimeout(holding);
    const bytes = held && heldAt === where() ? Buffer.concat([held, chunk]) : chunk;
    held = undefined;
    const escape = leaveAt(bytes);
    if (escape !== -1) return forward(bytes.subarray(0, escape)), finished({ left: "escape" });
    const start = LEAVE_START.exec(bytes.toString("latin1"))?.index ?? -1;
    if (start === -1) return forward(bytes);
    forward(bytes.subarray(0, start));
    held = Buffer.from(bytes.subarray(start));
    heldAt = where();
    holding = setTimeout(() => {
      const late = held;
      held = undefined;
      if (heldAt === where()) forward(late);
    }, HOLD_MS);
  };
  const resize = () => send(JSON.stringify({ t: "resize", ...size() }));

  const open = () =>
    new Promise((resolve) => {
      const ws = new WebSocketImpl(url, { headers: { authorization: `Bearer ${token}`, "user-agent": CLI_USER_AGENT } });
      opening = ws;
      const settle = (value) => {
        if (opening === ws) opening = undefined;
        resolve(value);
      };
      ws.binaryType = "arraybuffer";
      ws.onopen = () => settle(ws);
      ws.onerror = () => settle(undefined);
      ws.onclose = () => settle(undefined);
    });

  const attach = (ws) => {
    socket = ws;
    const opened = now();
    let first = true;
    stats.attaches += 1;
    ws.onmessage = (frame) => {
      if (typeof frame.data !== "string") {
        const bytes = Buffer.from(frame.data);
        stats.bytesIn += bytes.length;
        if (first) stats.attachMs.push(now() - opened), (first = false);
        terminal.write(bytes);
        return;
      }
      let message;
      try {
        message = JSON.parse(frame.data);
      } catch {
        return;
      }
      if (message.t === "ready") {
        ask = { pty: message.pty };
        clearTimeout(lostBy);
        lost = undefined;
        live = true;
        // Sent after the ready, so the CLI has them after the screen it was asked for.
        for (const data of early ?? []) send(data), (stats.bytesOut += data.length);
        early = undefined;
      }
      else if (message.t === "pong" && pings.has(message.n)) stats.rttMs.push(now() - pings.get(message.n)), pings.delete(message.n);
      else if (message.t === "exit") finished({ exited: { code: message.code, ...(message.signal ? { signal: message.signal } : {}) } });
      else if (message.t === "error" && typeof message.message === "string") {
        // The terminal asked for is not in the session (the pane restarted on another runner): said in words, and the
        // close that follows attaches the pane's latest even where a hop between lost the close's code.
        if (message.code === "no_terminal") gone = true;
        status(message.message);
      }
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = undefined;
      live = false;
      pings.clear();
      if (leaving) return;
      // The terminal asked for is gone (it ended while away, or the pane parked and woke): the pane's last, as `agentrun`
      // with no terminal named attaches.
      const ended = event?.code === NO_TERMINAL || gone;
      gone = false;
      if (ended) ask = { pty: "last" };
      early = undefined;
      // Said when the wait says its phase, or after a moment: a run's end (a stop) found meanwhile is said by the
      // command instead, and an attach again at once repaints the screen.
      lost = ended ? "that terminal ended; attaching the pane's latest" : "connection lost; attaching again";
      clearTimeout(lostBy);
      lostBy = setTimeout(sayLost, lostSayMs);
      lostBy.unref?.();
      void connect(true);
    };
    ws.onerror = () => undefined;
    ws.send(JSON.stringify({ t: "hello", v: PTY_WIRE, ...size(), ...ask }));
  };

  const connect = async (again) => {
    for (let delay = 250, tries = 0; !leaving; delay = Math.min(delay * 2, 5_000), tries++) {
      // Up already (the common case): one handshake. Else wait until the route answers (a parked pane wakes), then open.
      if (again || tries > 0) {
        try {
          await waitUp?.((phase) => (sayLost(), status(phase)), off.signal);
        } catch (error) {
          return finished({ failed: error });
        }
        if (leaving) return;
      }
      const ws = await open();
      // A leave while it opened: it is closed, never attached.
      if (leaving) return void ws?.close(NORMAL);
      if (ws) return attach(ws);
      if (tries > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  };

  terminal.start(input, resize);
  const ping = setInterval(() => {
    n += 1;
    if (send(JSON.stringify({ t: "ping", n }))) pings.set(n, now());
  }, pingMs);
  ping.unref?.();
  const signals = ["SIGTERM", "SIGHUP"];
  const onSignal = () => finished({ left: "signal" });
  for (const signal of signals) process.on(signal, onSignal);
  void ended.then((status) => finished({ ended: status }));
  void connect(false);
  const result = await done;
  leaving = true;
  clearTimeout(holding);
  clearTimeout(lostBy);
  off.abort();
  clearInterval(ping);
  for (const signal of signals) process.off(signal, onSignal);
  socket?.close(NORMAL);
  opening?.close(NORMAL);
  await terminal.stop({ cliEnded: Boolean(result.exited) });
  return result;
}
