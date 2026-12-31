import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { drivingGates, epochOf, handsOn, isHeld, isHolding } from "../core/driving.js";
import type { LiveView } from "../core/host.js";
import { CLOSE_CODES, encodeFrame, LIMITS, parseClientMessage, type ClientMessage, type DrivingGate, type DrivingGates, type HoldEnd, type ServerMessage, type Stream, type StreamFactory, type StreamHandlers, type ViewerAssets } from "./protocol.js";
import { openStream } from "./stream.js";
import { newToken, newViewerId, tokenMatches } from "./token.js";
import { viewerAssets } from "./viewer.js";
import { acceptWebSocket, type WsConn } from "./ws.js";

/** Where sub-agents have tabs, the view stays on the tab a person acted on for this long after their last input, while
 *  their viewer is there: the agents do not wait for that, only for the driving window. */
const STAYS_MS = 60_000;
const CHANGED_MS = 1_000;
/** Where the live view's own server listens with no `listen`: this machine alone. */
const LOOPBACK_HOST = "127.0.0.1"; // key-gate: loopback-rule the default, this machine alone

export type LiveViewOptions = {
  /** The one origin allowed to frame the viewer (`frame-ancestors`). Null: none. Required, so the choice is never a default. */
  hostOrigin: string | null;
  /** Where the host mounts `handle` and `upgrade`, e.g. `https://host.example/live`. Its origin is the viewer's own origin, which an upgrade's Origin
   *  header must equal. Absent: the live view starts its own server on 127.0.0.1 (never 0.0.0.0), on an ephemeral port, at the first `open`. */
  baseUrl?: string;
  /** With no `baseUrl`: the address its own server listens on, and the host the viewer's link names, for a host whose
   *  viewer is reached from another machine (its own proxy, never a person's browser directly). Absent: loopback for
   *  both. A host that listens off loopback gives `admit` too. `fd`, in place of `bind`: a socket already listening that
   *  this process was handed (its parent made it, and knows its address), served as it is; the link names `host` and
   *  that socket's own port. The process listens on it once: a later live view given the same `fd` takes it over from
   *  the one before (whose links then answer 404), and a close leaves it listening, answering 404, for the next. */
  listen?: { readonly bind: string; readonly host: string } | { readonly fd: number; readonly host: string };
  /** Asked of every page request and upgrade before anything else is read of it: false is a 403. The host's own check
   *  that the request comes from its own proxy (a signed header, say). Absent: every request is asked only what it is
   *  asked today. */
  admit?: (req: IncomingMessage) => boolean;
  /** The screencast and input (stream.ts); the default is the package's own. A test passes a fake. */
  stream?: StreamFactory;
  /** The person/model mutex. Absent, the package's own process-wide registry (`drivingGates`, core/driving.ts), the one the toolset's model calls use, so a
   *  host passes nothing and person and model still never interleave. An override must be the SAME registry the toolset is given (`gates` on
   *  `createBrowserExtension`), or the two sides do not see each other:
   *  ```ts
   *  const gates = createDrivingGates({ idleMs: 5_000 });
   *  createLiveView({ hostOrigin, gates });
   *  createBrowserExtension({ ..., gates });
   *  ``` */
  gates?: DrivingGates;
  /** The viewer page (viewer.ts); the default is the package's own. */
  viewer?: ViewerAssets;
  /** The viewer watches and never drives: every input, navigation and dialog answer it sends is dropped here, before the browser (`held read_only`), not
   *  only hidden by the page, and it is told so (`ready` carries `readOnly: true`). A watching viewer holds no turn and keeps no session from its idle
   *  release (it never sets `viewing`). */
  readOnly?: boolean;
  /** The viewer drives only while it holds the browser. Its `take` asks the host first (`take`, which may refuse in its own words, a spend cap with
   *  no room for the person's time, shown to the viewer as `take_refused`), then moves the session's driving gate into the person's sticky hold
   *  (DrivingGate.take: until the viewer's `give`, the gate's idle window with no input, its away window with no viewer, or the session's end),
   *  and the host's `end` is called once when the hold ends, with why. Outside a hold every input, navigation and dialog answer is dropped here,
   *  before the browser (`held not_taken`), whatever the page does. A watching viewer keeps no session from its idle release, as a read-only one
   *  does; a held one is kept by its hold. Ignored with `readOnly`. */
  takeOver?: { take(tag: string): Promise<{ refused: string } | TakeAnswer> };
  /** How long a connection may stay silent before its hello, and how many may wait for one. */
  helloTimeoutMs?: number;
  maxPending?: number;
};

/** What the host answers a take that it allows: `end` once the hold ends (with why), `started` as it goes live (at once, or
 *  once the agent's call under way returns), and `cancel` when no hold started after all (the session released, the viewer
 *  gone, or the browser held already), instead of `end`. */
export type TakeAnswer = { end(why: HoldEnd): void; started?(): void; cancel?(): void };

export type LiveViewHost = {
  /** Serves the viewer page and its two static files; true when the request was this host's (mounted at `baseUrl`'s path), false when it was not. */
  handle(req: IncomingMessage, res: ServerResponse): boolean;
  /** Takes a WebSocket upgrade for a viewer; true when the request was this host's. A bad Origin or an unknown path id is refused here. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** The viewer's URL for one session, with its token in the fragment. Idempotent per tag: the same URL until `release`. Only the host receives it (its
   *  `onSession`, and a handoff's `request`), never the model. Nothing starts until a viewer authenticates. `connect` opens the
   *  browser's socket, for one `cdpUrl` alone does not reach (StreamFactory). */
  open(tag: string, cdpUrl: string, connect?: () => WebSocket): Promise<LiveView>;
  /** The view `open` gave for a tag, or null: for a caller that must not start anything (`liveViewProvider` asks before it attaches). */
  known(tag: string): LiveView | null;
  /** True while a person is driving this session (viewer input within the gate's idle window). */
  driving(tag: string): boolean;
  /** The host watches the session's screen with or without a viewer (serve's run video): one screencast per session, the
   *  viewer's and the watchers' alike, never a second. Each frame reaches `watcher.frame` and is acked by the viewer's send,
   *  or at once with none; `ended` once if the browser's socket ends unasked (a release ends the watch with no call). The
   *  answer stops watching; null when the session has no view. */
  watch(tag: string, watcher: Watcher): (() => void) | null;
  /** Which tabs the session's screen may be of, when its browser's tabs belong to different callers (BrowserProvider.liveViewShows).
   *  Told again when that changes; kept until the tag's release. */
  shows(tag: string, shows: NonNullable<StreamHandlers["shows"]>): void;
  /** The token is dead, the viewer's socket closed, the stream and the gate ended. Idempotent. */
  release(tag: string): Promise<void>;
  /** What the host holds, for diagnostics and tests: the sessions with a viewer URL and the opens in flight. Neither grows with the sessions it once released. */
  tracked(): { sessions: number; opening: number };
  /** Releases every session and stops the server it started, if any. */
  close(): Promise<void>;
};

const ID = /^[A-Za-z0-9_-]{22}$/;
/** A viewer that cannot take frames as fast as they come drops them: past this many unsent bytes a frame is acknowledged unsent. */
const SLOW_VIEWER_BYTES = 512 * 1024;
/** Input messages are tiny: a whole message, fragments included, over this ends the connection (1009). */
const MAX_MESSAGE_BYTES = 64 * 1024;

/** While a person's command runs, their driving turn is renewed this often (the gate's window is 3 s by default). */
const KEEP_DRIVING_MS = 1_000;
/** Messages a viewer may have waiting behind the browser command that is running; the rest are dropped with `held busy`, and a viewer that keeps doing it is closed. */
const MAX_QUEUED_INPUT = 32;
/** A viewer whose messages the protocol does not know: one is dropped with a notice, and past this many within the window the connection is closed. */
const MAX_BAD_MESSAGES = 20;
const BAD_WINDOW_MS = 10_000;

/** A message waiting its turn behind the browser command that is running: `message` is replaced while it waits when a later message of the same kind supersedes it. */
/** `epoch`: the driving gate's when the message arrived; one delivered after the browser changed hands is dropped. */
type Queued = { message: Exclude<ClientMessage, { type: "hello" | "take" | "give" }>; started: boolean; epoch: number; came: number };
type Viewer = { conn: WsConn; stream: Stream; gate: DrivingGate; unsubscribe: () => void; chain: Promise<void>; bad: number[]; queued: number; tail: Queued | null };
/** A host's watch of a session's frames (LiveViewHost.watch). */
export type Watcher = { frame(jpeg: Buffer, page: { w: number; h: number }): void; ended(): void };
/** What the session's stream last said, while it is open: a viewer that joins a stream already running (a watcher's) is
 *  told it, since the browser sends a frame only when the page changes. */
type Shown = { page?: ServerMessage; dialog?: ServerMessage; frame?: { jpeg: Buffer; page: { w: number; h: number } } };
/** `stream`: the session's one screencast, open while a viewer or a watcher has it. */
type Entry = { tag: string; id: string; token: string; cdpUrl: string; connect: (() => WebSocket) | undefined; view: LiveView | null; released: boolean; viewer: Viewer | null; pending: Set<WsConn>; taking?: boolean; stream: Stream | null; watchers: Set<Watcher>; shown: Shown; /** The page a stream of this session followed last. */ last?: string; /** Until when the view stays for the viewer's sake (STAYS_MS), and what looks again then. */ stays?: { page: string | undefined; until: number; timer: NodeJS.Timeout }; /** Lets go of the gate the stream listens on. */ unhear?: () => void };

/** A live view's requests and upgrades: false is not this view's. */
type Routes = { handle(req: IncomingMessage, res: ServerResponse): boolean; upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean };
/** A listening socket this process was handed (`listen.fd`): one server on it for the process's life, since a descriptor
 *  is listened on once, serving the live view that took it last (`route`; none: every request is a 404). */
type HandedSocket = { readonly server: Server; readonly port: number; route: Routes | null };
const handedSockets = new Map<number, Promise<HandedSocket>>();

const handedSocket = (fd: number): Promise<HandedSocket> => {
  const known = handedSockets.get(fd);
  if (known) return known;
  const made = new Promise<HandedSocket>((resolve, reject) => {
    let at: HandedSocket | undefined;
    const s = createServer((req, res) => { if (!at?.route?.handle(req, res)) { res.writeHead(404, { "Content-Length": 0 }); res.end(); } });
    s.on("upgrade", (req, socket, head) => { if (!at?.route?.upgrade(req, socket, head)) socket.destroy(); });
    s.once("error", reject);
    s.listen({ fd }, () => {
      s.unref();
      at = { server: s, port: (s.address() as AddressInfo).port, route: null };
      resolve(at);
    });
  });
  handedSockets.set(fd, made);
  // A socket that could not be listened on is asked again by the next view, not refused from memory.
  made.catch(() => { if (handedSockets.get(fd) === made) handedSockets.delete(fd); });
  return made;
};

export function createLiveView(options: LiveViewOptions): LiveViewHost {
  const takeOver = options.readOnly ? undefined : options.takeOver;
  const helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
  const maxPending = options.maxPending ?? 8;
  const byTag = new Map<string, Entry>();
  const byId = new Map<string, Entry>();
  /** By tag, which tabs may be shown: said before or after the tag's view is opened. */
  const showing = new Map<string, Parameters<LiveViewHost["shows"]>[1]>();
  const mounted = options.baseUrl ? new URL(options.baseUrl) : null;
  let origin = mounted?.origin ?? null;
  const prefix = mounted ? mounted.pathname.replace(/\/+$/, "") : "";
  let server: Server | null = null;
  /** The handed socket this view took (`listen.fd`), while it holds it. */
  let handed: HandedSocket | null = null;
  let starting: Promise<void> | null = null;
  let closed = false;
  /** The opens waiting for the server, by tag: a `release` or a `close` that comes meanwhile marks them cancelled, and each open takes its own mark off when it ends, so
   *  nothing is kept for a tag that has no open in flight. */
  const opening = new Map<string, Set<{ cancelled: boolean }>>();

  const send = (conn: WsConn, message: ServerMessage): void => { conn.send(JSON.stringify(message)); };
  const refuse = (conn: WsConn, reason: "unauthorized" | "viewer_in_use" | "released" | "bad_message"): void => { send(conn, { type: "refused", reason }); conn.close(CLOSE_CODES[reason], reason); };

  /** The request's path, or null when its target cannot be read as one (`//[`): such a request is nobody's, so it is not this host's and nothing is thrown into the
   *  listener of the server that mounts it. */
  const pathOf = (req: IncomingMessage): string | null => { try { return new URL(req.url ?? "/", "http://placeholder").pathname; } catch { return null; } };

  /** The path after the mount, or null when the request is not under it ("/mount/liveness" is not under "/mount/live"). */
  const relative = (pathname: string): string | null => {
    if (!pathname.startsWith(prefix)) return null;
    const rest = pathname.slice(prefix.length);
    return rest.startsWith("/") ? rest : null;
  };
  const wsOrigin = (): string => (origin ?? "").replace(/^http/, "ws");
  const securityHeaders = (): Record<string, string> => ({
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ${wsOrigin()}; base-uri 'none'; form-action 'none'; frame-ancestors ${options.hostOrigin ?? "'none'"}`,
  });

  const handle = (req: IncomingMessage, res: ServerResponse): boolean => {
    const path = pathOf(req);
    const rel = path === null ? null : relative(path);
    if (rel === null) return false;
    const page = /^\/v\/([^/]+)$/.exec(rel);
    const upgradeRoute = /^\/v\/([^/]+)\/ws$/.exec(rel);
    if (!page && !upgradeRoute && rel !== "/viewer.js" && rel !== "/viewer.css") return false;
    if (options.admit && !options.admit(req)) {
      res.writeHead(403, { ...securityHeaders(), "Content-Length": 0 });
      res.end();
      return true;
    }
    const reply = (status: number, type: string, body: string): true => { res.writeHead(status, { ...securityHeaders(), "Content-Type": type, "Content-Length": Buffer.byteLength(body) }); res.end(req.method === "HEAD" ? undefined : body); return true; };
    if (req.method !== "GET" && req.method !== "HEAD") return reply(405, "text/plain", "method not allowed");
    if (upgradeRoute) return reply(426, "text/plain", "upgrade required");
    const viewer = options.viewer ?? viewerAssets;
    if (rel === "/viewer.js") return reply(200, "text/javascript; charset=utf-8", viewer.js);
    if (rel === "/viewer.css") return reply(200, "text/css; charset=utf-8", viewer.css);
    const entry = ID.test(page![1]!) ? byId.get(page![1]!) : undefined;
    if (!entry || entry.released) return reply(404, "text/plain", "not found");
    return reply(200, "text/html; charset=utf-8", viewer.html);
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const path = pathOf(req);
    const rel = path === null ? null : relative(path);
    const match = rel === null ? null : /^\/v\/([^/]+)\/ws$/.exec(rel);
    if (!match) return false;
    const deny = (status: string): true => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); return true; };
    // A browser always sends its page's origin on a WebSocket; another tab's script cannot forge it. Anything but the viewer's own is refused.
    if (origin === null || req.headers.origin !== origin) return deny("403 Forbidden");
    if (options.admit && !options.admit(req)) return deny("403 Forbidden");
    const entry = ID.test(match[1]!) ? byId.get(match[1]!) : undefined;
    if (!entry || entry.released) return deny("404 Not Found");
    if (entry.pending.size >= maxPending) return deny("503 Service Unavailable");
    const conn = acceptWebSocket(req, socket, head, { maxPayload: MAX_MESSAGE_BYTES });
    if (!conn) return true;
    entry.pending.add(conn);
    // The slot is freed when the connection is cut off, not when its socket finishes closing: a viewer arriving at that moment must not be counted out.
    const timer = setTimeout(() => { if (entry.pending.delete(conn)) refuse(conn, "unauthorized"); }, helloTimeoutMs);
    timer.unref();
    conn.onClose = () => { clearTimeout(timer); entry.pending.delete(conn); if (entry.viewer?.conn === conn) endViewer(entry); };
    conn.onMessage = (data, binary) => {
      if (entry.viewer?.conn === conn) { onViewerMessage(entry, entry.viewer, data, binary); return; }
      if (!entry.pending.has(conn)) return;
      clearTimeout(timer);
      onHello(entry, conn, data, binary);
    };
    return true;
  };

  /** The first message of a connection, and the only one that is read before the token is proven. */
  const onHello = (entry: Entry, conn: WsConn, data: string | Buffer, binary: boolean): void => {
    entry.pending.delete(conn);
    const message: ClientMessage | null = binary || typeof data !== "string" ? null : parseClientMessage(data);
    if (message?.type !== "hello" || !tokenMatches(entry.token, message.token) || entry.released) return refuse(conn, "unauthorized");
    // One authenticated viewer per session, told so, and the first is never replaced.
    if (entry.viewer) return refuse(conn, "viewer_in_use");
    let viewer: Viewer;
    const running = entry.stream !== null;
    try {
      const gate = (options.gates ?? drivingGates)(entry.tag);
      viewer = { conn, stream: streamOf(entry), gate, unsubscribe: gate.onChange((drive) => send(conn, { type: "status", drive })), chain: Promise.resolve(), bad: [], queued: 0, tail: null };
    } catch { conn.close(1011, "unavailable"); return; }
    entry.viewer = viewer;
    // A person who sits still with the viewer open is still using the session: custody does not release it on its own while this is set. A read-only viewer
    // only watches, so it keeps nothing open; a take-over viewer keeps it only by its hold, and its presence keeps the hold from its away window.
    if (takeOver) viewer.gate.setPresent?.(true);
    else if (!options.readOnly) viewer.gate.setViewing(true);
    send(conn, { type: "ready", drive: viewer.gate.state(), ...(options.readOnly ? { readOnly: true as const } : takeOver ? { takeOver: true as const, held: isHolding(viewer.gate) } : {}) });
    // Joining a watcher's stream: what it last said, its newest frame too (already acked).
    if (!running) return;
    const { page, dialog, frame } = entry.shown;
    for (const said of [page, dialog]) if (said) send(conn, said);
    if (frame) conn.send(encodeFrame(frame.jpeg, frame.page.w, frame.page.h));
  };

  /** The session's one stream, opened at its first viewer or watcher: each frame to every watcher, then to the viewer,
   *  whose send acks it (or at once, with no viewer or a slow one); the rest to the viewer alone. Kept in `shown` while it is
   *  open, for a viewer that joins later. */
  const streamOf = (entry: Entry): Stream => {
    if (entry.stream) return entry.stream;
    const stream = (entry.stream = (options.stream ?? openStream)(entry.cdpUrl, handlersOf(entry), ...(entry.connect ? [entry.connect] as const : [])));
    // Once a person's hands come off the browser, the stream looks again for the page to show.
    entry.unhear = (options.gates ?? drivingGates)(entry.tag).onChange(() => entry.stream?.refresh?.());
    return stream;
  };
  const unheard = (entry: Entry): void => {
    entry.unhear?.();
    delete entry.unhear;
  };
  const handlersOf = (entry: Entry): StreamHandlers => ({
    frame(jpeg, page, ack) {
      for (const watcher of entry.watchers) try { watcher.frame(jpeg, page); } catch { /* a watcher's failure never holds the frame's ack */ }
      entry.shown.frame = { jpeg, page };
      const conn = entry.viewer?.conn;
      if (!conn || conn.closed || conn.buffered > SLOW_VIEWER_BYTES) { ack(); return; }
      if (!conn.send(encodeFrame(jpeg, page.w, page.h), ack)) ack();
    },
    page: (page) => tell(entry, "page", { type: "page", url: page.url, title: page.title }),
    noPage: () => {
      // The closed tab's picture goes with it: a viewer that joins now is told no page, and shown none.
      delete entry.shown.frame;
      tell(entry, "page", { type: "no_page" });
    },
    dialog: (dialog) => tell(entry, "dialog", dialog ? { type: "dialog", ...dialog } : { type: "dialog_closed" }),
    shows: (pages) => showing.get(entry.tag)?.(pages),
    hands: () => handsOn(options.gates ?? drivingGates, entry.tag) !== null,
    kept: () => (entry.stays !== undefined && Date.now() < entry.stays.until ? entry.stays.page : undefined),
    last: () => entry.last,
    following: (targetId) => { entry.last = targetId; },
    closed: () => {
      const conn = entry.viewer?.conn;
      unheard(entry);
      entry.stream = null;
      entry.shown = {};
      if (conn) { send(conn, { type: "ended", reason: "browser_closed" }); conn.close(CLOSE_CODES.browser_closed, "browser_closed"); }
      const watchers = [...entry.watchers];
      entry.watchers.clear();
      for (const watcher of watchers) try { watcher.ended(); } catch { /* each watcher is told */ }
    },
  });
  const tell = (entry: Entry, key: "page" | "dialog", message: ServerMessage): void => {
    entry.shown[key] = message;
    if (entry.viewer) send(entry.viewer.conn, message);
  };
  /** The stream ends once neither a viewer nor a watcher has it. */
  const unused = (entry: Entry): void => {
    if (entry.viewer || entry.watchers.size > 0 || !entry.stream) return;
    const stream = entry.stream;
    unheard(entry);
    entry.stream = null;
    entry.shown = {};
    try { stream.close(); } catch { /* the stream is gone either way */ }
  };

  const onViewerMessage = (entry: Entry, viewer: Viewer, data: string | Buffer, binary: boolean): void => {
    const message = binary || typeof data !== "string" ? null : parseClientMessage(data);
    // A message the protocol does not know, and one dropped because too many are waiting, are the same kind of excess: a viewer that keeps sending either is closed.
    const excess = (reason: "bad_message" | "busy" | "read_only"): void => {
      const now = Date.now();
      viewer.bad = [...viewer.bad.filter((at) => now - at < BAD_WINDOW_MS), now];
      if (viewer.bad.length > MAX_BAD_MESSAGES) { refuse(viewer.conn, "bad_message"); return; }
      send(viewer.conn, { type: "held", reason });
    };
    if (!message || message.type === "hello") { excess("bad_message"); return; }
    // A read-only viewer's input never reaches the browser, whatever its page does: dropped here, and one that keeps sending it is closed as any excess is.
    if (options.readOnly) { excess("read_only"); return; }
    if (message.type === "take" || message.type === "give") { if (takeOver) hands(entry, viewer, message.type); else excess("bad_message"); return; }
    // A take-over viewer drives only while it holds the browser: anything else is dropped here, before the browser. A hover is not worth a notice.
    if (takeOver && !isHeld(viewer.gate)) { if (!(message.type === "mouse" && message.action === "move")) send(viewer.conn, { type: "held", reason: "not_taken" }); return; }
    // While a model call is in flight the input is dropped, not queued: a keystroke replayed after the model moved the page is worse than a lost one.
    if (viewer.gate.input() === "agent_acting") { send(viewer.conn, { type: "held", reason: "agent_acting" }); return; }
    // Mouse moves and scrolls arrive once per animation frame, so a slow browser command is always followed by a run of them. A run is combined into its last waiting
    // message (the latest position; the scroll summed) instead of queued one by one: nothing grows, order against presses and keys is kept (only the LAST waiting
    // message is ever merged into), and ordinary dragging is never counted as abuse.
    // A message is merged only into one that arrived while the same hands held the browser.
    const epoch = epochOf(viewer.gate);
    const waiting = viewer.tail && viewer.tail.epoch === epoch ? viewer.tail : null;
    if (waiting && !waiting.started && message.type === "mouse" && message.action === "move" && waiting.message.type === "mouse" && waiting.message.action === "move") { waiting.message = message; return; }
    // Scrolls are summed only when they were made at the same point with the same modifiers: two scrolls over different controls (or one with Control held, a zoom) are two.
    if (waiting && !waiting.started && message.type === "wheel" && waiting.message.type === "wheel" && waiting.message.x === message.x && waiting.message.y === message.y && (waiting.message.modifiers ?? 0) === (message.modifiers ?? 0)) {
      const clamp = (n: number): number => Math.max(-LIMITS.wheel, Math.min(LIMITS.wheel, n));
      waiting.message = { ...message, deltaX: clamp(waiting.message.deltaX + message.deltaX), deltaY: clamp(waiting.message.deltaY + message.deltaY) };
      return;
    }
    if (viewer.queued >= MAX_QUEUED_INPUT) {
      // A move that does not fit is superseded by the next one a frame later: dropping it is not misbehaviour.
      if (message.type === "mouse" && message.action === "move") return;
      excess("busy");
      return;
    }
    const item: Queued = { message, started: false, epoch, came: Date.now() };
    viewer.tail = item;
    viewer.queued += 1;
    viewer.chain = viewer.chain.then(async () => {
      item.started = true;
      if (viewer.tail === item) viewer.tail = null;
      const message = item.message;
      if (entry.viewer !== viewer) { viewer.queued -= 1; return; }
      // The hold may have ended while the message waited (handed back, idle, the agent's ask answered), or the browser changed
      // hands and came back (a new hold, a page the message was not made for): it is not delivered.
      if (takeOver && (!isHolding(viewer.gate) || epochOf(viewer.gate) !== item.epoch)) { send(viewer.conn, { type: "held", reason: "not_taken" }); viewer.queued -= 1; return; }
      // Messages wait their turn behind a slow command, so the gate is asked again at delivery: the model may have taken the browser since the message arrived.
      if (viewer.gate.input() === "agent_acting") { send(viewer.conn, { type: "held", reason: "agent_acting" }); viewer.queued -= 1; return; }
      // A click or a key on its way as the view changed tab was meant for the page before. (A move or a scroll is not.)
      const aimed = !(message.type === "wheel" || (message.type === "mouse" && message.action === "move"));
      if (aimed && (viewer.stream.changedAt?.() ?? -Infinity) > item.came - CHANGED_MS) { viewer.queued -= 1; return; }
      clearTimeout(entry.stays?.timer);
      const timer = setTimeout(() => entry.stream?.refresh?.(), STAYS_MS);
      timer.unref();
      entry.stays = { page: entry.last, until: Date.now() + STAYS_MS, timer };
      // The gate knows the command runs: a hand-back meanwhile wakes the agent only once it returns (or is let go, `live` false from then on).
      const command = viewer.gate.command?.();
      const live = (): boolean => command?.live() ?? true;
      // The person's turn must not lapse while their own command runs (a navigation can take seconds, the window is 3 s): it is renewed until the
      // command returns, or until the gate lets it go after a hand-back (`live` false): past that a renewal would open a new turn for the person
      // once the agent's call returns, refusing the agent's calls after they handed the browser back.
      const keep = setInterval(() => { if (live()) viewer.gate.input(); else clearInterval(keep); }, KEEP_DRIVING_MS);
      keep.unref();
      try {
        if (message.type === "nav") await viewer.stream.nav(message, live);
        else if (message.type === "dialog") await viewer.stream.dialog(message);
        else await viewer.stream.input(message);
      } catch (error) { send(viewer.conn, { type: "held", reason: (error as { reason?: unknown })?.reason === "bad_message" ? "bad_message" : "no_page" }); }
      finally { clearInterval(keep); command?.done(); viewer.queued -= 1; }
    });
  };

  /** A take-over viewer's `take` or `give`. A take asks the host first (one at a time), and the hold then starts on the session's gate; however the
   *  hold ends, the host's `end` is called and the viewer of the moment is told. */
  const hands = (entry: Entry, viewer: Viewer, what: "take" | "give"): void => {
    const gate = viewer.gate;
    if (what === "give") { gate.give?.("given"); return; }
    if (isHolding(gate)) { send(viewer.conn, { type: "hold", held: true }); return; }
    // Taken already, waiting for the agent's call to return.
    if (isHeld(gate)) { send(viewer.conn, { type: "held", reason: "taking" }); return; }
    // One take at a time is asked of the host: a second one meanwhile is told so.
    if (entry.taking) { send(viewer.conn, { type: "held", reason: "taking" }); return; }
    entry.taking = true;
    void takeOver!.take(entry.tag).then((answer) => {
      entry.taking = false;
      if ("refused" in answer) { if (entry.viewer === viewer) send(viewer.conn, { type: "take_refused", message: answer.refused }); return; }
      const ended = (why: HoldEnd, message?: string): void => {
        try { answer.end(why); } catch { /* the host's own bookkeeping cannot keep the hold */ }
        if (entry.viewer) send(entry.viewer.conn, { type: "hold", held: false, reason: why, ...(message ? { message } : {}) });
      };
      // A session released, or a viewer gone, while the host answered: no hold starts, and the host lets go of what it took for one.
      // The host, and the viewer of the moment, are told the hold is live: at once, or once the agent's call under way returns.
      const started = (): void => {
        try { answer.started?.(); } catch { /* the host's own bookkeeping cannot keep the hold */ }
        if (entry.viewer) send(entry.viewer.conn, { type: "hold", held: true });
      };
      // No hold starts (the session released, the viewer gone, or the browser held already when the host answered): the host
      // lets go of what it took for one, and the viewer still there is told its take was refused.
      const cancel = (): void => {
        try { (answer.cancel ?? (() => answer.end("released")))(); } catch { /* as above */ }
      };
      if (entry.released || entry.viewer !== viewer) return cancel();
      const holder = (options.gates ?? drivingGates)(entry.tag);
      // A registry from before holds has no take: it can never hand the browser over, which "held already" would not say.
      if (typeof holder.take !== "function") {
        cancel();
        send(viewer.conn, { type: "take_refused", message: "This browser can't be handed over from the live view." });
      } else if (!holder.take(ended, started)) {
        cancel();
        send(viewer.conn, { type: "take_refused", message: "The browser could not be handed to you: it is held already. Try again in a moment." });
      }
    }, () => {
      entry.taking = false;
      if (entry.viewer === viewer) send(viewer.conn, { type: "take_refused", message: "The browser could not be handed to you. Try again." });
    });
  };

  const endViewer = (entry: Entry): void => {
    const viewer = entry.viewer;
    if (!viewer) return;
    entry.viewer = null;
    clearTimeout(entry.stays?.timer);
    delete entry.stays;
    viewer.unsubscribe();
    if (takeOver) viewer.gate.setPresent?.(false);
    else if (!options.readOnly) viewer.gate.setViewing(false);
    unused(entry);
    // A watcher keeps the stream: with the viewer gone, it looks again.
    entry.stream?.refresh?.();
  };

  const routes: Routes = { handle: (req, res) => handle(req, res), upgrade: (req, socket, head) => upgrade(req, socket, head) };

  const ensureServer = (): Promise<void> => {
    if (mounted || origin) return Promise.resolve();
    const given = options.listen;
    if (given && "fd" in given) {
      starting ??= handedSocket(given.fd).then((socket) => {
        // A close that came while the socket was being listened on leaves it to the next view.
        if (closed) return;
        socket.route = routes;
        handed = socket;
        origin = `http://${given.host}:${socket.port}`;
      });
      return starting;
    }
    starting ??= new Promise<void>((resolve, reject) => {
      const s = createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404, { "Content-Length": 0 }); res.end(); } });
      s.on("upgrade", (req, socket, head) => { if (!upgrade(req, socket, head)) socket.destroy(); });
      s.once("error", reject);
      // Loopback unless the host names another address (`listen`, with its `admit`): the host that wants more mounts the
      // handler on its own server.
      const at = given ?? { bind: LOOPBACK_HOST, host: LOOPBACK_HOST };
      s.listen(0, at.bind, () => { s.unref(); server = s; origin = `http://${at.host}:${(s.address() as AddressInfo).port}`; resolve(); });
    });
    return starting;
  };

  const release = async (tag: string): Promise<void> => {
    for (const mark of opening.get(tag) ?? []) mark.cancelled = true;
    showing.delete(tag);
    const entry = byTag.get(tag);
    if (!entry) return;
    byTag.delete(tag);
    byId.delete(entry.id);
    entry.released = true;
    for (const conn of [...entry.pending, ...(entry.viewer ? [entry.viewer.conn] : [])]) { send(conn, { type: "ended", reason: "released" }); conn.close(CLOSE_CODES.released, "released"); }
    entry.pending.clear();
    const viewer = entry.viewer;
    endViewer(entry);
    // Its watchers stop with no call: the host that released it ends what it watches for.
    entry.watchers.clear();
    unused(entry);
    // The gate is the session's, so it ends with it even when no viewer ever took it.
    (options.gates ?? drivingGates)(tag).end();
    void viewer;
  };

  return {
    handle,
    upgrade,
    async open(tag, cdpUrl, connect) {
      if (closed) throw new Error("the live view is closed");
      const known = byTag.get(tag);
      if (known?.view) return known.view;
      const mark = { cancelled: false };
      const marks = opening.get(tag) ?? new Set<{ cancelled: boolean }>();
      marks.add(mark);
      opening.set(tag, marks);
      try {
        await ensureServer();
        // A close or a release that came while the server was starting is not undone by the open that was waiting for it.
        if (closed || mark.cancelled) throw new Error("the live view was closed, or the session released, while its viewer was being opened");
      } finally {
        marks.delete(mark);
        if (marks.size === 0 && opening.get(tag) === marks) opening.delete(tag);
      }
      const raced = byTag.get(tag);
      if (raced?.view) return raced.view;
      const entry: Entry = { tag, id: newViewerId(), token: newToken(), cdpUrl, connect, view: null, released: false, viewer: null, pending: new Set(), stream: null, watchers: new Set(), shown: {} };
      const url = `${origin}${prefix}/v/${entry.id}#t=${entry.token}`;
      entry.view = { fullscreen: url, framed: url, pages: [] };
      byTag.set(tag, entry);
      byId.set(entry.id, entry);
      return entry.view;
    },
    known: (tag) => { const entry = byTag.get(tag); return entry && !entry.released ? entry.view : null; },
    driving: (tag) => { const entry = byTag.get(tag); if (!entry) return false; const gate = (options.gates ?? drivingGates)(tag); return isHeld(gate) || (!!entry.viewer && gate.state() === "person"); },
    watch(tag, watcher) {
      const entry = byTag.get(tag);
      if (!entry || entry.released) return null;
      entry.watchers.add(watcher);
      try { streamOf(entry); } catch { entry.watchers.delete(watcher); return null; }
      return () => { if (entry.watchers.delete(watcher)) unused(entry); };
    },
    shows(tag, shows) {
      showing.set(tag, shows);
      byTag.get(tag)?.stream?.refresh?.();
    },
    tracked: () => ({ sessions: byTag.size, opening: [...opening.values()].reduce((n, marks) => n + marks.size, 0) }),
    release,
    async close() {
      closed = true;
      for (const marks of opening.values()) for (const mark of marks) mark.cancelled = true;
      // An open that is starting the server finishes (and is refused) before the server is looked for: nothing is left listening.
      if (starting) await starting.catch(() => undefined);
      for (const tag of [...byTag.keys()]) await release(tag);
      // A handed socket stays listening for the process's next view; this view's requests on it go, if it still holds it.
      const socket = handed;
      handed = null;
      if (socket && socket.route === routes) {
        socket.route = null;
        socket.server.closeAllConnections();
      }
      const s = server;
      server = null;
      if (s) await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
    },
  };
}
