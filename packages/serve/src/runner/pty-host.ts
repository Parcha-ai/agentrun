// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the terminal host of a pane whose CLI draws its own terminal UI here
// on the runner (Claude Code, agy), for a person's terminal to show from wherever they are, through the server's attach
// route (agent-attach.ts), which pipes the bytes unread.
//
// Codex and pi split their loop from their screen: a TUI on the person's machine speaks their protocol to the session.
// A CLI that does not is run here whole, under a pseudo-terminal, and what crosses the wire is that terminal: its output
// bytes to the person, their keystrokes back. The person's machine needs no copy of the CLI, at no version: `agentrun`
// puts its terminal in raw mode and pipes. One host runs any number of terminals, one per conversation (a CLI process
// each), and any number of viewers on each.
//
// The wire, one WebSocket per viewer, on loopback (or the runner's live host) behind a capability token minted here
// (32 random bytes), checked as a bearer on the upgrade as app-server checks Codex's:
//   - binary frames are terminal bytes: the CLI's output to the viewer, the viewer's input to the CLI;
//   - text frames are JSON control, `t` naming it. The viewer's first frame is `hello` {v, cols, rows, pty?, resume?}:
//     `pty` "new" (a new conversation), "last" (the terminal used last, else a new one that goes on with the CLI's latest
//     conversation; the default) or a terminal's id; `resume` a conversation id of the CLI's own, or `pick` (true) for
//     its own picker, for the program of a new terminal. The host answers `ready`
//     {pty, cols, rows, viewers}, then the screen as it is now (one binary frame), then the live stream. Later:
//     `resize` {cols, rows} and `ping` {n} from the viewer; `pong` {n} and `exit` {code, signal} (the CLI ended on its
//     own) from the host. A CLI the host's stop ends is no `exit`: its viewers are closed 1001 and attach again.
//
// The screen at an attach comes from a headless terminal fed every byte the CLI wrote (@xterm/headless, serialized), so
// a viewer who attaches sees the screen in one frame, as tmux and mosh redraw, without waiting for the CLI to repaint.
// The headless terminal never answers the CLI: a terminal query (the CLI asking the terminal's colours or its keyboard
// protocol) is answered by the viewer's own terminal, through the stream, as a local terminal would answer it.
//
// The terminal's size is the latest active viewer's (the one that last attached, typed or resized), as tmux's `latest`
// window size; the others are sent the same bytes. A viewer with more than `viewerBufferMax` bytes waiting for its replay
// or queued on its socket is let go. It attaches again and is sent the current screen.
//
// A viewer attached keeps the pane in use (`touch`), as Codex's TUI does; the CLI's own output does not (a TUI may
// animate at its prompt forever). A turn that runs while nobody watches keeps the pane up through its model requests.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

/** The wire's version, said in `hello` and `ready`. */
export const PTY_WIRE = 1;
/** Where the host listens unless the runner names its live host. */
const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule the one address the host listens on when no live host is named
/** A new terminal's size when its first viewer says none that reads. */
const DEFAULT_SIZE = { cols: 120, rows: 40 };
/** The lines of scrollback the headless terminal keeps for a viewer's first frame. */
export const SCROLLBACK = 1_000;
/** The most unsent bytes a viewer may have waiting for a replay or queued on its socket. */
export const VIEWER_BUFFER_MAX = 1024 * 1024;
/** How long a viewer has to say hello. */
const HELLO_MS = 10_000;
/** How long a CLI has to end after its TERM at the stop, before its KILL. */
const KILL_MS = 3_000;
/** An input→output latency longer than this is not a keystroke's echo (the CLI was busy, or said nothing). */
const ECHO_WINDOW_MS = 1_000;

/** What a terminal runs: the CLI, its arguments, where and with what environment (nothing of the runner's is added). */
export type PtyProgram = { readonly file: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> };
/** What a new terminal's program is asked: a conversation of the CLI's own to resume; the CLI's latest to go on with
 *  (`continue`: a viewer asked for the pane's last terminal and none runs, as after a park); or the CLI's own picker of
 *  its conversations (`pick`). None: a new conversation. */
export type PtyAsk = { readonly resume?: string; readonly continue?: true; readonly pick?: true };

/** A process under a pseudo-terminal, as node-pty's IPty is. */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (end: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
export type PtySpawn = (program: PtyProgram, size: { cols: number; rows: number }) => PtyProcess | Promise<PtyProcess>;

/** The pane's activity count (codex-attach.ts AttachTouch). */
export type PtyTouch = { start(): void; end(at: number): void };

export type PtyHostOptions = {
  /** Stop every process of the assigned account once no more terminals can start. */
  readonly stopProcesses?: () => Promise<void>;
  /** The program of a new terminal, for what its first viewer asked. */
  readonly program: (ask: PtyAsk) => PtyProgram | Promise<PtyProgram>;
  /** Where the host listens: loopback unless the runner is reached on its live host (live-reach.ts). */
  readonly bind?: string;
  readonly touch?: PtyTouch;
  /** Told each terminal's process as soon as it is spawned, before this process takes any connection from it (its pid:
   *  the program's, or that of the wrapper that runs it). */
  readonly spawned?: (pid: number) => void;
  readonly log?: (line: string) => void;
  /** For tests: the token (else minted), the spawn (else node-pty's), the bounds. */
  readonly token?: string;
  readonly spawn?: PtySpawn;
  readonly scrollback?: number;
  readonly viewerBufferMax?: number;
  /** A mask of what each terminal's CLI draws, made for each terminal (screen-mask.ts streamMask): applied before the
   *  kept screen or any viewer gets a byte. None: drawn as written. */
  readonly mask?: () => (chunk: string) => string;
};

/** One terminal, as the host lists it. */
export type PtyView = { readonly id: string; readonly pid: number; readonly cols: number; readonly rows: number; readonly viewers: number; readonly lastUsed: number; readonly resume?: string };

/** What the host measured: per terminal and in all. `echoMs` are input→next-output times on this machine (the CLI's own
 *  time to draw a keystroke), the last of them kept; `attachMs` the time from a viewer's hello to its first frame sent. */
export type PtyStats = {
  readonly terminals: number;
  readonly viewers: number;
  readonly spawned: number;
  readonly exited: number;
  readonly dropped: number;
  readonly bytesOut: number;
  readonly bytesIn: number;
  readonly echoMs: readonly number[];
  readonly attachMs: readonly number[];
  readonly snapshotBytes: readonly number[];
};

export type PtyHost = {
  readonly port: number;
  readonly token: string;
  terminals(): readonly PtyView[];
  stats(): PtyStats;
  /** Every terminal's CLI ended (TERM, then KILL) and every viewer let go. */
  stop(): Promise<void>;
};

/** The most samples kept of each latency. */
const SAMPLES = 512;
const keep = (into: number[], value: number) => {
  into.push(value);
  if (into.length > SAMPLES) into.splice(0, into.length - SAMPLES);
};

/** node-pty's spawn, loaded at the first terminal (a server that runs no such pane loads no native module). */
const nodePty: PtySpawn = async (program, size) => {
  const pty = await import("@lydell/node-pty");
  return pty.spawn(program.file, [...program.args], { name: program.env.TERM ?? "xterm-256color", cols: size.cols, rows: size.rows, cwd: program.cwd, env: { ...program.env } }) as unknown as PtyProcess;
};

type Headless = {
  write(data: string): void;
  afterWrites(ready: () => void): void;
  resize(cols: number, rows: number): void;
  serialize(): string;
  dispose(): void;
};
/** A headless terminal of `size`, its screen serializable (@xterm/headless and its serialize addon, both CommonJS). */
async function headless(size: { cols: number; rows: number }, scrollback: number): Promise<Headless> {
  const { default: xterm } = await import("@xterm/headless");
  const { default: serializer } = await import("@xterm/addon-serialize");
  const term = new xterm.Terminal({ cols: size.cols, rows: size.rows, scrollback, allowProposedApi: true });
  const serialize = new serializer.SerializeAddon();
  term.loadAddon(serialize as never);
  return {
    write: (data) => term.write(data),
    afterWrites: (ready) => term.write("", ready),
    resize: (cols, rows) => term.resize(cols, rows),
    serialize: () => serialize.serialize(),
    dispose: () => term.dispose(),
  };
}

/** A size from a viewer's frame, each side kept to what a terminal can be. */
function sizeOf(value: { cols?: unknown; rows?: unknown } | undefined): { cols: number; rows: number } | undefined {
  const cols = Number(value?.cols);
  const rows = Number(value?.rows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 1000) return undefined;
  return { cols, rows };
}

type Replay = { readonly chunks: Buffer[]; bytes: number };
type Viewer = {
  readonly ws: WebSocket;
  readonly decoder: StringDecoder;
  size: { cols: number; rows: number };
  replay?: Replay;
};
type Terminal = {
  readonly id: string;
  readonly proc: PtyProcess;
  readonly screen: Headless;
  readonly viewers: Set<Viewer>;
  readonly resume?: string;
  size: { cols: number; rows: number };
  lastUsed: number;
  inputAt?: number;
  ended?: { code: number; signal?: number };
};

export async function startPtyHost(opts: PtyHostOptions): Promise<PtyHost> {
  const { log } = opts;
  const token = opts.token ?? randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const spawn = opts.spawn ?? nodePty;
  const scrollback = opts.scrollback ?? SCROLLBACK;
  const bufferMax = opts.viewerBufferMax ?? VIEWER_BUFFER_MAX;
  const terms = new Map<string, Terminal>();
  const counts = { spawned: 0, exited: 0, dropped: 0, bytesOut: 0, bytesIn: 0 };
  const echoMs: number[] = [];
  const attachMs: number[] = [];
  const snapshotBytes: number[] = [];
  let stopping = false;
  let made = 0;
  // A terminal's id is this host's own: a client that kept an id from an earlier host of the session never attaches to
  // another conversation by it.
  const hostId = randomBytes(4).toString("hex");
  // Terminals being started: the stop waits for each and ends it with the rest.
  const starting = new Set<Promise<unknown>>();

  const drop = (viewer: Viewer, t: Terminal | undefined, bytes: number) => {
    counts.dropped += 1;
    log?.(`pty-host: a viewer of terminal ${t?.id ?? "?"} fell ${bytes} bytes behind and was let go`);
    viewer.ws.terminate();
  };
  const send = (viewer: Viewer, data: string | Buffer, t: Terminal | undefined) => {
    if (viewer.ws.readyState !== viewer.ws.OPEN) return;
    viewer.ws.send(data, { binary: typeof data !== "string" });
    if (viewer.ws.bufferedAmount > bufferMax) drop(viewer, t, viewer.ws.bufferedAmount);
  };
  const sendLive = (viewer: Viewer, data: Buffer, t: Terminal) => {
    const replay = viewer.replay;
    if (!replay) return send(viewer, data, t);
    if (viewer.ws.readyState !== viewer.ws.OPEN) return;
    replay.bytes += data.length;
    if (replay.bytes > bufferMax) return drop(viewer, t, replay.bytes);
    replay.chunks.push(data);
  };
  const control = (viewer: Viewer, message: Record<string, unknown>, t?: Terminal) => send(viewer, JSON.stringify(message), t);

  /** The terminal takes `size` (its latest active viewer's), the CLI told by the resize. */
  const fit = (t: Terminal, size: { cols: number; rows: number }) => {
    if (t.ended || (size.cols === t.size.cols && size.rows === t.size.rows)) return;
    t.size = size;
    t.screen.resize(size.cols, size.rows);
    t.proc.resize(size.cols, size.rows);
  };

  const open = (ask: PtyAsk, size: { cols: number; rows: number }): Promise<Terminal> => {
    if (stopping) return Promise.reject(new Error("the session is stopping"));
    const started = start(ask, size);
    const held = started.catch(() => undefined);
    starting.add(held);
    void held.finally(() => starting.delete(held));
    return started;
  };

  const start = async (ask: PtyAsk, size: { cols: number; rows: number }): Promise<Terminal> => {
    const program = await opts.program(ask);
    const env = { TERM: "xterm-256color", COLORTERM: "truecolor", ...program.env };
    // The screen first: the CLI's first bytes are read on a later turn of the event loop, by the listener set below.
    const screen = await headless(size, scrollback);
    let proc: PtyProcess;
    try {
      proc = await spawn({ ...program, env }, size);
    } catch (error) {
      screen.dispose();
      throw error;
    }
    opts.spawned?.(proc.pid);
    const id = `t${++made}-${hostId}`;
    const t: Terminal = { id, proc, screen, viewers: new Set(), size, lastUsed: Date.now(), ...(ask.resume ? { resume: ask.resume } : {}) };
    counts.spawned += 1;
    terms.set(id, t);
    const masked = opts.mask?.();
    proc.onData((written) => {
      const data = masked ? masked(written) : written;
      // All of it held or taken by the mask (the jail's head, a value not yet whole): nothing drawn yet.
      if (!data) return;
      const at = Date.now();
      if (t.inputAt !== undefined) {
        const ms = at - t.inputAt;
        if (ms <= ECHO_WINDOW_MS) keep(echoMs, ms);
        t.inputAt = undefined;
      }
      screen.write(data);
      // What a CLI the stop ends writes as it goes (agy's "Resume with -c … agy --conversation=…", a command of the
      // runner's, not the person's) is no screen of the session that goes on: its viewers are let go without it.
      if (stopping) return;
      const bytes = Buffer.from(data, "utf8");
      counts.bytesOut += bytes.length * t.viewers.size;
      for (const viewer of t.viewers) sendLive(viewer, bytes, t);
    });
    proc.onExit(({ exitCode, signal }) => {
      t.ended = { code: exitCode, ...(signal ? { signal } : {}) };
      counts.exited += 1;
      terms.delete(id);
      log?.(`pty-host: terminal ${id}'s CLI ended (${signal ? `signal ${signal}` : `exit ${exitCode}`})`);
      const closeViewer = (viewer: Viewer) => {
        // A CLI the stop ended (the pane parking, the runner restarting) is not its conversation's end: its viewers
        // are let go as the session stops, with no `exit`, and a client attaches again to the pane that goes on.
        if (stopping) {
          viewer.ws.close(1001, "the session is stopping");
          return;
        }
        control(viewer, { t: "exit", code: exitCode, ...(signal ? { signal } : {}) }, t);
        viewer.ws.close(1000, "the CLI ended");
      };
      const replaying: Viewer[] = [];
      for (const viewer of t.viewers) {
        if (!stopping && viewer.replay) replaying.push(viewer);
        else closeViewer(viewer);
      }
      const finish = () => {
        for (const viewer of replaying) closeViewer(viewer);
        screen.dispose();
      };
      // Let a snapshot already in the write queue reach its viewer before the exit frame.
      if (replaying.length) screen.afterWrites(finish);
      else finish();
    });
    log?.(`pty-host: terminal ${id} runs ${program.file} (pid ${proc.pid}) at ${size.cols}x${size.rows}`);
    return t;
  };

  /** A terminal's CLI and everything it started: each terminal is a session of its own (node-pty's setsid), its CLI the
   *  leader of its process group, so the group is signalled (a CLI's shells and tools with it), else the CLI alone. */
  const signal = (t: Terminal, name: "SIGTERM" | "SIGKILL") => {
    try {
      process.kill(-t.proc.pid, name);
    } catch {
      try {
        t.proc.kill(name);
      } catch {}
    }
  };

  const last = () => [...terms.values()].sort((a, b) => b.lastUsed - a.lastUsed)[0];
  // Viewers who ask for "last" while no terminal runs share the one their asks start, never one each.
  let opening: Promise<Terminal> | undefined;
  const lastOrNew = (size: { cols: number; rows: number }): Promise<Terminal> => {
    const found = last();
    if (found) return Promise.resolve(found);
    opening ??= open({ continue: true }, size).finally(() => (opening = undefined));
    return opening;
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, verifyClient: ({ req }: { req: IncomingMessage }) => {
    const given = Buffer.from(String(req.headers.authorization ?? ""));
    return given.length === expected.length && timingSafeEqual(given, expected);
  } });
  // The host's own HTTP server, so its stop can close a connection that never asked to upgrade: a server ws makes
  // itself waits on such a connection for as long as the far end keeps it open, and the stop with it.
  const front = createServer((_req, res) => {
    const body = STATUS_CODES[426]!;
    res.writeHead(426, { "content-length": body.length, "content-type": "text/plain" }).end(body);
  });
  front.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req)));
  await new Promise<void>((resolve, reject) => front.once("error", reject).listen(0, opts.bind ?? LOOPBACK, () => resolve()));
  // An error once it listens (an accept that fails) is logged, and never thrown out of the runner for want of a listener.
  front.on("error", (error) => log?.(`pty-host: the terminal host's server failed: ${error.message}`));
  const port = (front.address() as AddressInfo).port;

  wss.on("connection", (ws) => {
    const viewer: Viewer = { ws, decoder: new StringDecoder("utf8"), size: DEFAULT_SIZE };
    let t: Terminal | undefined;
    let helloed = false;
    let touched = false;
    const helloBy = setTimeout(() => ws.close(4400, "no hello"), HELLO_MS);
    helloBy.unref?.();
    ws.on("close", () => {
      clearTimeout(helloBy);
      t?.viewers.delete(viewer);
      delete viewer.replay;
      if (touched) opts.touch?.end(Date.now());
    });
    ws.on("error", () => ws.terminate());
    ws.on("message", (data: RawData, binary: boolean) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (binary) {
        if (!t || t.ended) return;
        counts.bytesIn += bytes.length;
        const text = viewer.decoder.write(bytes);
        if (!text) return;
        const at = Date.now();
        t.inputAt ??= at;
        t.lastUsed = at;
        fit(t, viewer.size);
        t.proc.write(text);
        return;
      }
      let message: { t?: unknown; n?: unknown; pty?: unknown; resume?: unknown; pick?: unknown; cols?: unknown; rows?: unknown; v?: unknown };
      try {
        message = JSON.parse(bytes.toString("utf8"));
      } catch {
        return;
      }
      // Only an object is a message: null, a number, a string or a list is ignored.
      if (typeof message !== "object" || message === null || Array.isArray(message)) return;
      if (message.t === "ping") return control(viewer, { t: "pong", n: message.n ?? null }, t);
      if (message.t === "resize") {
        const size = sizeOf(message);
        if (!size || !t) return;
        viewer.size = size;
        t.lastUsed = Date.now();
        return fit(t, size);
      }
      // One hello a socket: one more while its terminal starts starts nothing.
      if (message.t !== "hello" || helloed) return;
      helloed = true;
      clearTimeout(helloBy);
      const asked = Date.now();
      viewer.size = sizeOf(message) ?? DEFAULT_SIZE;
      const which = typeof message.pty === "string" ? message.pty : "last";
      const resume = typeof message.resume === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(message.resume) ? message.resume : undefined;
      const attachFailed = (error: unknown) => {
        log?.(`pty-host: an attach failed: ${(error as Error)?.message ?? String(error)}`);
        control(viewer, { t: "error", message: "the terminal could not be started" });
        ws.close(1011, "the terminal could not be started");
      };
      void (async () => {
        if (stopping) return ws.close(1001, "the session is stopping");
        let chosen: Terminal | undefined;
        if (resume || which === "new") chosen = await open(resume ? { resume } : message.pick === true ? { pick: true } : {}, viewer.size);
        else if (which === "last") chosen = await lastOrNew(viewer.size);
        else chosen = terms.get(which);
        if (!chosen) {
          // `code` says it in a form a client reads even where a hop between drops the close code (4404).
          control(viewer, { t: "error", code: "no_terminal", message: `no terminal ${which} in this session` });
          return ws.close(4404, "no such terminal");
        }
        if (ws.readyState !== ws.OPEN) return;
        if (chosen.ended) {
          control(viewer, { t: "exit", code: chosen.ended.code, ...(chosen.ended.signal ? { signal: chosen.ended.signal } : {}) });
          return ws.close(1000, "the CLI ended");
        }
        const terminal = chosen;
        t = terminal;
        terminal.lastUsed = Date.now();
        fit(terminal, viewer.size);
        viewer.replay = { chunks: [], bytes: 0 };
        terminal.viewers.add(viewer);
        touched = true;
        // Serialize inside this write callback, before xterm parses later writes. Live chunks read after the cut
        // wait in the viewer's replay buffer until its snapshot has been sent.
        terminal.screen.afterWrites(() => {
          const replay = viewer.replay;
          if (!replay || stopping || ws.readyState !== ws.OPEN) return;
          try {
            const frame = Buffer.from(`\x1bc${terminal.screen.serialize()}`, "utf8");
            control(viewer, { t: "ready", v: PTY_WIRE, pty: terminal.id, cols: terminal.size.cols, rows: terminal.size.rows, viewers: terminal.viewers.size }, terminal);
            keep(snapshotBytes, frame.length);
            send(viewer, frame, terminal);
            keep(attachMs, Date.now() - asked);
            for (const chunk of replay.chunks) send(viewer, chunk, terminal);
            delete viewer.replay;
          } catch (error) {
            attachFailed(error);
          }
        });
        opts.touch?.start();
      })().catch(attachFailed);
    });
  });

  return {
    port,
    token,
    terminals: () => [...terms.values()].map((t) => ({ id: t.id, pid: t.proc.pid, cols: t.size.cols, rows: t.size.rows, viewers: t.viewers.size, lastUsed: t.lastUsed, ...(t.resume ? { resume: t.resume } : {}) })),
    stats: () => ({ terminals: terms.size, viewers: [...terms.values()].reduce((n, t) => n + t.viewers.size, 0), ...counts, echoMs: [...echoMs], attachMs: [...attachMs], snapshotBytes: [...snapshotBytes] }),
    stop: async () => {
      stopping = true;
      // A terminal still starting is in `terms` once its start lands, and ends with the rest.
      await Promise.all([...starting]);
      const ending = [...terms.values()].map((t) => new Promise<void>((resolve) => {
        if (t.ended) return resolve();
        t.proc.onExit(() => resolve());
        signal(t, "SIGTERM");
        if (opts.stopProcesses) {
          setTimeout(resolve, KILL_MS).unref?.();
          return;
        }
        setTimeout(() => {
          signal(t, "SIGKILL");
          // A process KILLed is gone; its exit is read on a later turn. Not waited for past a second more.
          setTimeout(resolve, 1_000).unref?.();
        }, KILL_MS).unref?.();
      }));
      try {
        await opts.stopProcesses?.();
        await Promise.all(ending);
      } finally {
        terms.clear();
        for (const client of wss.clients) client.terminate();
        front.closeAllConnections();
        await Promise.all([new Promise<void>((resolve) => wss.close(() => resolve())), new Promise<void>((resolve) => front.close(() => resolve()))]);
      }
    },
  };
}
