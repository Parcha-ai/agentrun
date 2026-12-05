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

/** Undoes what a CLI's screen may have left set in this terminal: the alternate screen, a hidden cursor, mouse
 *  reporting, bracketed paste, focus events, the kitty keyboard protocol and colours. */
export const RESTORE = "\x1b[?1049l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[<u\x1b[0m";

/** A terminal of this process's: raw while attached, its size, its keys and its resizes. */
export function processTerminal(stdin = process.stdin, stdout = process.stdout) {
  let onData;
  let onResize;
  return {
    get columns() {
      return stdout.columns || 80;
    },
    get rows() {
      return stdout.rows || 24;
    },
    write: (bytes) => stdout.write(bytes),
    start(input, resize) {
      onData = (chunk) => input(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      onResize = () => resize();
      stdin.setRawMode?.(true);
      stdin.on("data", onData);
      stdin.resume();
      stdout.on("resize", onResize);
    },
    stop() {
      stdin.off("data", onData);
      stdout.off("resize", onResize);
      stdin.setRawMode?.(false);
      stdin.pause();
      stdout.write(RESTORE);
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
export async function runPtyPane({ url, token, terminal = processTerminal(), hello = {}, waitUp, ended = new Promise(() => {}), WebSocketImpl = globalThis.WebSocket, pingMs = PING_MS, now = () => performance.now() }) {
  const stats = { rttMs: [], attachMs: [], attaches: 0, bytesIn: 0, bytesOut: 0 };
  let finished;
  const done = new Promise((resolve) => (finished = (result) => resolve({ ...result, stats })));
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
  const status = (text) => terminal.write(`\r\n\x1b[0m\x1b[2m[agentrun: ${text}]\x1b[0m\r\n`);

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
      const ws = new WebSocketImpl(url, { headers: { authorization: `Bearer ${token}` } });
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
        live = true;
        // Sent after the ready, so the CLI has them after the screen it was asked for.
        for (const data of early ?? []) send(data), (stats.bytesOut += data.length);
        early = undefined;
      }
      else if (message.t === "pong" && pings.has(message.n)) stats.rttMs.push(now() - pings.get(message.n)), pings.delete(message.n);
      else if (message.t === "exit") finished({ exited: { code: message.code, ...(message.signal ? { signal: message.signal } : {}) } });
      else if (message.t === "error" && typeof message.message === "string") status(message.message);
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = undefined;
      live = false;
      pings.clear();
      if (leaving) return;
      // The terminal asked for is gone (it ended while away, or the pane parked and woke): the pane's last, as `agentrun`
      // with no terminal named attaches.
      if (event?.code === NO_TERMINAL) ask = { pty: "last" };
      early = undefined;
      status(event?.code === NO_TERMINAL ? "that terminal ended; attaching the pane's latest" : "connection lost; attaching again");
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
          await waitUp?.((phase) => status(phase), off.signal);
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
  off.abort();
  clearInterval(ping);
  for (const signal of signals) process.off(signal, onSignal);
  socket?.close(NORMAL);
  opening?.close(NORMAL);
  terminal.stop();
  return result;
}
