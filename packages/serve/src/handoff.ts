// A server that hands the store over to the server replacing it, on Postgres (AGENTRUN_HANDOFF=1). A platform that rolls
// one instance at a time starts the new server beside the old one and stops the old one once the new one reads as ready.
// The store's owner lock lets one server serve, so the new server cannot be ready by serving. Instead:
//
// - The new server loads and starts up to its store's open, then waits for the owner lock as a standby
//   (store/postgres/connection.ts waitAsStandby). From then its GET /v2/health answers 200, status "standby", and every
//   other request it gets is held, unanswered (listen-first.ts standBy), for at most `holdMs`.
// - The old server, asked to stop (SIGTERM), drains (HttpDrain.drain): its health answers 503 "draining", so it leaves
//   the rotation, and it says on its owner lock's session that it drains. For `lingerMs` it serves as before, every
//   answer closing its connection, so a caller's next request opens a new one, which the platform routes to the new
//   server. Once a standby waits (or `standbyWaitMs` later), it stops accepting connections, answers any further request
//   on an open one 503 with a Retry-After (never started, so safe to send again), ends its event streams, waits up to
//   `drainMs` for the requests it already accepted, and then stops as before: the owner lock goes with its store.
// - The standby takes the lock the moment it is let go, finishes its start and answers the requests it held, in order.
//   An old server that hangs in its drain is ended by the standby `takeoverAfterMs` after it said it drains.
//
// With AGENTRUN_HANDOFF off (the default) nothing here runs: a stop closes every connection at once, and a new server
// answers 503 "warming" while it waits for the lock, as before. On SQLite the switch is refused at the start.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { rawPathOf } from "./http-request.js";
import { HANDOFF_RETRY_S, requestIdOf, RESTARTING } from "./listen-first.js";

/** The handoff's switch. */
export const HANDOFF_ENV = "AGENTRUN_HANDOFF";

/** How a server hands over, each bound in ms. */
export type HandoffSettings = {
  /** How long a standby holds a request before it answers it 503 (AGENTRUN_HANDOFF_HOLD). */
  readonly holdMs: number;
  /** How many requests a standby holds at once; one more is answered 503 at once. */
  readonly holdMax: number;
  /** How many held requests the new owner answers at a time (listen-first.ts takeOver): load shedding's reads for one
   *  caller (load-shed.ts DEFAULT_SHED.callerReads), so one caller's held reads are never refused for each other. */
  readonly holdRelease: number;
  /** How long a draining server keeps serving after it leaves the rotation, so callers routed to it meanwhile are
   *  answered (AGENTRUN_HANDOFF_LINGER). */
  readonly lingerMs: number;
  /** How long after the linger a draining server keeps serving while no standby waits (AGENTRUN_HANDOFF_STANDBY_WAIT). */
  readonly standbyWaitMs: number;
  /** How long a draining server waits for the requests it accepted to be answered (AGENTRUN_HANDOFF_DRAIN). */
  readonly drainMs: number;
  /** How long after the owner said it drains a standby ends its lock session (AGENTRUN_HANDOFF_TAKEOVER). */
  readonly takeoverAfterMs: number;
};

export const HANDOFF_DEFAULTS: HandoffSettings = { holdMs: 15_000, holdMax: 1_000, holdRelease: 4, lingerMs: 2_000, standbyWaitMs: 10_000, drainMs: 10_000, takeoverAfterMs: 30_000 };

/** The bounds' environment variables, by setting. */
const BOUNDS = {
  holdMs: "AGENTRUN_HANDOFF_HOLD",
  lingerMs: "AGENTRUN_HANDOFF_LINGER",
  standbyWaitMs: "AGENTRUN_HANDOFF_STANDBY_WAIT",
  drainMs: "AGENTRUN_HANDOFF_DRAIN",
  takeoverAfterMs: "AGENTRUN_HANDOFF_TAKEOVER",
} as const;

/** `8s`, `500ms` or `1m` in ms; undefined for anything else. */
function durationOf(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text.trim());
  return m ? Math.round(Number(m[1]) * { ms: 1, s: 1_000, m: 60_000 }[m[2] as "ms" | "s" | "m"]) : undefined;
}

/** The handoff `env` asks for: undefined while AGENTRUN_HANDOFF is off (unset, empty, 0 or false). A value of the switch
 *  or a bound that cannot be read, or a takeover bound not above the drain's whole length (a standby would end an owner
 *  still draining in time), is refused in words (a TypeError). */
export function handoffSettingsOf(env: NodeJS.ProcessEnv): HandoffSettings | undefined {
  const on = env[HANDOFF_ENV]?.trim().toLowerCase() ?? "";
  if (on === "" || on === "0" || on === "false") return undefined;
  if (on !== "1" && on !== "true") throw new TypeError(`${HANDOFF_ENV} is 1 (a new server stands by and takes the store over as the old one hands it over) or 0 (the old server stops before the new one serves), not ${JSON.stringify(env[HANDOFF_ENV])}`);
  const settings: Record<string, number> = { ...HANDOFF_DEFAULTS };
  for (const [key, name] of Object.entries(BOUNDS)) {
    const given = env[name]?.trim();
    if (!given) continue;
    const ms = durationOf(given);
    if (ms === undefined) throw new TypeError(`${name} is a duration such as 10s, 500ms or 1m, not ${JSON.stringify(env[name])}`);
    settings[key] = ms;
  }
  const read = settings as HandoffSettings;
  const draining = read.lingerMs + read.standbyWaitMs + read.drainMs;
  if (read.takeoverAfterMs <= draining) {
    throw new TypeError(`${BOUNDS.takeoverAfterMs} (${read.takeoverAfterMs} ms) must be longer than a whole drain: ${BOUNDS.lingerMs}, ${BOUNDS.standbyWaitMs} and ${BOUNDS.drainMs} together (${draining} ms), or a standby would end a server still draining in time`);
  }
  return read;
}

/** How long a drain may take at most, which a stop's deadline adds to its own (stop-signals.ts). */
export const drainBoundMs = (settings: HandoffSettings): number => settings.lingerMs + settings.standbyWaitMs + settings.drainMs;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How often a draining server reads again whether a standby waits, and whether its requests are answered (ms). */
const DRAIN_POLL_MS = 25;
const STANDBY_POLL_MS = 250;

/** Answers once this process has read what its sockets had received by now. A connection counts as idle until its next
 *  request is read, so closing the idle ones sooner would drop, unanswered, a request that is already here. Two turns of
 *  the event loop: the first may be past its reads. */
const unread = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

/** What a drain needs of the store: Store.handoff. */
export type DrainStore = { markDraining(): Promise<void>; standbyWaiting(): Promise<boolean> };

/** The old server's side of a handoff: wraps its request and upgrade handlers (request, upgrade), so it can drain them
 *  (drain) when asked to stop. */
export class HttpDrain {
  #phase: "serving" | "lingering" | "closing" = "serving";
  /** The disk's check for health while draining, as health has it (disk-health.ts). */
  readonly #disk: () => Promise<"ok" | "below_floor" | "cannot_check">;

  constructor(disk: () => Promise<"ok" | "below_floor" | "cannot_check">) {
    this.#disk = disk;
  }
  /** The requests being answered now, by their response. */
  readonly #open = new Map<ServerResponse, IncomingMessage>();

  /** Whether this server drains (asked to stop): its health then answers 503 "draining". */
  get draining(): boolean {
    return this.#phase !== "serving";
  }

  /** `handler`, as a drain sees it: each request counted until its answer ends. While draining, every answer closes its
   *  connection and health says draining; once the drain closes, a new request is answered 503 unstarted. */
  request(handler: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      if (this.#phase !== "serving") {
        res.setHeader("connection", "close");
        if (rawPathOf(req) === "/v2/health") {
          void this.#disk().catch(() => "cannot_check" as const).then((disk) => answer(req, res, { status: "draining", checks: { store: "draining", disk } }, false));
          return;
        }
        if (this.#phase === "closing") return answer(req, res, { error: { code: "unavailable", message: `This AgentRun server is handing over to a new one, and did not start the request. Send it again in ${HANDOFF_RETRY_S} s.`, retryable: true, details: RESTARTING } }, true);
      }
      this.#open.set(res, req);
      res.once("close", () => this.#open.delete(res));
      handler(req, res);
    };
  }

  /** `handler` for WebSockets: refused, to be asked again, once the drain closes. */
  upgrade(handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
    return (req, socket, head) => {
      if (this.#phase !== "closing") return handler(req, socket, head);
      socket.on("error", () => socket.destroy());
      socket.end(`HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: ${HANDOFF_RETRY_S}\r\nContent-Length: 0\r\n\r\n`);
    };
  }

  /** Drains `server` for its handoff (the module's comment): once. Answers when the requests it accepted are answered, or
   *  at the drain's bound; the stop that follows closes what is left, and lets the owner lock go. `say` hears each step. */
  async drain({ server, store, shared = false, settings, say }: { server: Server; store: DrainStore | undefined; shared?: boolean; settings: HandoffSettings; say: (line: string) => void }): Promise<void> {
    if (this.#phase !== "serving") return;
    this.#phase = "lingering";
    await store?.markDraining();
    say(`draining: serving ${Math.round(settings.lingerMs / 1000)} s more while it leaves the rotation, then handing over`);
    await sleep(settings.lingerMs);
    const standbyUntil = Date.now() + settings.standbyWaitMs;
    let standby = (await store?.standbyWaiting()) ?? false;
    while (!standby && Date.now() < standbyUntil) {
      await sleep(STANDBY_POLL_MS);
      standby = (await store?.standbyWaiting()) ?? false;
    }
    say(standby ? (shared ? "draining: another server serves the store; stopping" : "draining: a standby waits; handing over") : `draining: no ${shared ? "other server" : "standby"} waited within ${Math.round(settings.standbyWaitMs / 1000)} s; stopping`);
    await unread();
    this.#phase = "closing";
    server.close();
    server.closeIdleConnections();
    // An event stream a caller reads (GET, text/event-stream) never ends by itself: ended now, and its caller reconnects,
    // to the next server. Every other request is waited for.
    for (const [res, req] of this.#open) if (req.method === "GET" && res.headersSent && String(res.getHeader("content-type") ?? "").includes("text/event-stream")) res.end();
    const until = Date.now() + settings.drainMs;
    while (this.#open.size > 0 && Date.now() < until) await sleep(DRAIN_POLL_MS);
    say(this.#open.size === 0 ? "draining: every accepted request was answered" : `draining: ${this.#open.size} accepted ${this.#open.size === 1 ? "request was" : "requests were"} still open after ${Math.round(settings.drainMs / 1000)} s and will be cut`);
  }
}

/** A drain's own answer: health's (200 never: a draining server is not ready) or the 503 to a request it did not start. */
function answer(req: IncomingMessage, res: ServerResponse, body: unknown, retry: boolean): void {
  req.resume();
  if (res.headersSent || res.destroyed) return;
  const id = requestIdOf(req);
  res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", "x-request-id": id, ...(retry ? { "retry-after": String(HANDOFF_RETRY_S) } : {}) });
  const withId = retry ? { error: { ...(body as { error: object }).error, request_id: id } } : body;
  res.end(JSON.stringify(withId));
}
