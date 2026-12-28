// The address first. The server's CLI binds its port here, before it loads the rest of the server: on a slow disk (a cold
// start, a loaded machine), loading the server's modules is most of a start, and the store, the harness probes and Docker
// come after it. Until the server takes this socket over (ServeOptions.listener), every request is answered here: the
// server is warming. GET /v2/health says so (503, status "warming", the store "opening"), the API answers 503
// `unavailable` with a Retry-After, and a browser gets a page that reloads itself. GET /v2/live answers 200: the process is
// up, and a start is no reason to restart it (liveness.ts). Only node's own modules load here.
// A server that hands over (AGENTRUN_HANDOFF, handoff.ts) becomes a standby once its start waits for another server's
// owner lock (standBy): GET /v2/health then answers 200, status "standby", so the platform routes to it and lets the old
// server go, and every other request is held, unanswered, until the server takes the socket over and answers it as if it
// had just arrived, or for at most the hold's bound, past which it is answered 503 `unavailable` with a Retry-After.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { statfs } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { acceptsEventStream, acceptsHtml, rawPathOf } from "./http-request.js";
import { LIVE_OK } from "./liveness.js";
import { diskCheck, freeBytesAt, minFreeMibOf } from "./disk-health.js";

export { MIN_FREE_MIB, minFreeMibOf } from "./disk-health.js";

/** The port a server takes when none is named: the first free one from here (cli.ts). */
export const DEFAULT_PORT = 7340;
/** The address a server listens on when none is named: this machine only. */
export const DEFAULT_HOST = "127.0.0.1";
/** How long a warming answer asks its caller to wait before it asks again (Retry-After), and the page's reload. */
export const WARMING_RETRY_S = 2;

/** An inbound X-Request-Id this server adopts as its own: letters, digits, `_` and `-`, at most 64 (a UUID a proxy in front
 *  of it sends, say), so the id a caller sees in the header is the one its error names. */
const CALLER_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The id of request `req`, set as its X-Request-Id and named in its error's `request_id`: the caller's own X-Request-Id
 *  when it sent one, once, that CALLER_REQUEST_ID takes; else a new one, `req_` and 16 hex digits. A header sent twice
 *  (node joins its values into one, `first, second`), or one with any other character, is never adopted. */
export function requestIdOf(req: IncomingMessage): string {
  const sent = req.headers["x-request-id"];
  return typeof sent === "string" && CALLER_REQUEST_ID.test(sent) ? sent : `req_${randomBytes(8).toString("hex")}`;
}

/** `server` listening on `host`, from port `first`; with `nextFreePort`, a taken port passes to the next, up to 99 past
 *  `first`. Each attempt takes off both its handlers when it ends, so a taken port leaves no listener behind. */
export async function listenOn(server: Server, host: string, first: number, nextFreePort: boolean): Promise<void> {
  const last = nextFreePort && first !== 0 ? Math.min(first + 99, 65_535) : first;
  for (let port = first; ; port++) {
    try {
      await new Promise<void>((done, reject) => {
        const onError = (error: Error) => (server.off("listening", onListening), reject(error));
        const onListening = () => (server.off("error", onError), done());
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (port < last) continue;
      throw last > first ? Object.assign(new Error(`every port from ${first} to ${last} on ${host} is taken`), { code: "EADDRINUSE" }) : error;
    }
  }
}

const everyAddress = (host: string) => host === "0.0.0.0" || host === "::";

// A container network's bridge (Docker's, a VM's) is this machine's alone: no other machine reaches it there.
const BRIDGES = /^(docker|br-|veth|virbr|cni|flannel|vmnet|bridge\d)/;

/** Where a server listening on every address (`host` 0.0.0.0 or ::) at `port` is reached from another machine: this
 *  machine's own IPv4 addresses, loopback, link-local and container bridges left out, at most three. None for a server on one address, and
 *  none in a container, whose addresses are its own network's, not the ones its host publishes the port on. None on a
 *  machine that cannot list its addresses: the links are a convenience, never a reason not to start. `container` says
 *  whether this server runs in one (server.ts asks computer's containerSigns; this file loads before the rest of the
 *  server, so it imports node's own modules alone). `interfaces` is the tests'. */
export function elsewhereOf(
  host: string,
  port: number,
  { interfaces = networkInterfaces, container }: { interfaces?: () => ReturnType<typeof networkInterfaces>; container: () => boolean },
): string[] {
  if (!everyAddress(host) || container()) return [];
  let found: ReturnType<typeof networkInterfaces>;
  try {
    found = interfaces();
  } catch {
    return [];
  }
  const addresses = Object.entries(found).filter(([name]) => !BRIDGES.test(name)).flatMap(([, list]) => (list ?? []).filter((one) => one.family === "IPv4" && !one.internal && !one.address.startsWith("169.254.")).map((one) => one.address));
  return [...new Set(addresses)].slice(0, 3).map((address) => `http://${address}:${port}`);
}

/** The URL a listening `server` on `host` is reached at on this machine: an address of every interface at its loopback one. */
export function urlOf(server: Server, host: string): string {
  const shown = everyAddress(host) ? "127.0.0.1" : host;
  return `http://${shown.includes(":") ? `[${shown}]` : shown}:${(server.address() as AddressInfo).port}`;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="${WARMING_RETRY_S}"><meta name="color-scheme" content="light dark"><title>AgentRun is starting</title></head>
<body style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 3rem"><p>AgentRun is starting. This page reloads until it is ready.</p></body></html>
`;

/** How a standby holds requests (standBy): each for at most `ms`, and at most `max` at once; one past `max` is answered
 *  503 at once. At the takeover they are answered `release` at a time (takeOver). */
export type Hold = { readonly ms: number; readonly max: number; readonly release: number };
// `release` is at most the reads load shedding lets one caller have in flight (cli.ts), so the held reads of one caller,
// answered together, are never refused for each other.
/** Whether a released request keeps its place among the `release` answered at a time until its response closes: a read
 *  load shedding counts against its caller (load-shed.ts: a GET or HEAD, not the timeline's event stream or long poll).
 *  Any other request lets the next one go as soon as it is handed over, since nothing counts it in flight: one whose
 *  target is no URL (`//[`, which node's parser takes) too, as the server's handler refuses it at once. */
const counted = (req: IncomingMessage): boolean => {
  if ((req.method !== "GET" && req.method !== "HEAD") || acceptsEventStream(req)) return false;
  const target = URL.parse(req.url ?? "/", "http://x");
  return target !== null && !(Number(target.searchParams.get("wait_ms") ?? 0) > 0);
};
/** How long a request held past its bound is asked to wait before it is sent again (Retry-After, s). */
export const HANDOFF_RETRY_S = 1;
/** A request (or a WebSocket asked for) a standby holds, the async context it came in (`asItself`), and the timer that
 *  answers it at its bound. */
type Held = { readonly req: IncomingMessage; readonly res?: ServerResponse; readonly socket?: Duplex; readonly head?: Buffer; readonly asItself: <T>(work: () => T) => T; timer?: NodeJS.Timeout; done: boolean };
/** A listener's hold: off until standBy, then the requests it holds in the order they came. */
type Holding = { readonly hold: Hold; standby: boolean; readonly held: Held[] };
const holdings = new WeakMap<Server, Holding>();

/** The server's start on `server` waits for another server's owner lock (handoff.ts): from now its health says standby
 *  (200) and it holds requests (Hold). Nothing on a listener made without a hold. */
export function standBy(server: Server): void {
  const holding = holdings.get(server);
  if (holding) holding.standby = true;
}

/** What a client knows a restart by (packages/client, restart-policy.ts): it sends a read, or a write with an
 *  Idempotency-Key, again until the server answers. */
export const RESTARTING = { reason: "server_unavailable" };

/** The answer to a request held past its bound, or one over the hold's room: 503 `unavailable`, retryable, with a
 *  Retry-After. Its body is never read: it is let go. */
function handingOver(req: IncomingMessage, res: ServerResponse): void {
  req.resume();
  if (res.headersSent || res.destroyed) return;
  res.writeHead(503, { "content-type": "application/json", "retry-after": String(HANDOFF_RETRY_S), "cache-control": "no-store", "x-request-id": requestIdOf(req) });
  res.end(JSON.stringify({ error: { code: "unavailable", message: `AgentRun is handing over to a new server. Send the request again in ${HANDOFF_RETRY_S} s.`, retryable: true, details: RESTARTING, request_id: res.getHeader("x-request-id") } }));
}

/** Holds `entry` on `holding`: answered at the hold's bound unless the server takes it over first; let go if its caller
 *  goes away meanwhile. Over the hold's room it is answered at once. */
function holdOn(holding: Holding, entry: Held, answer: () => void): void {
  if (holding.held.length >= holding.hold.max) return answer();
  const drop = () => {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    const at = holding.held.indexOf(entry);
    if (at >= 0) holding.held.splice(at, 1);
  };
  entry.timer = setTimeout(() => {
    if (entry.done) return;
    drop();
    answer();
  }, holding.hold.ms);
  (entry.res ?? entry.socket)!.once("close", drop);
  holding.held.push(entry);
}

/** The warming answer to one request: health, a browser's page, or the API's 503. Nothing in it is the server's: no
 *  token, no data, so it needs no Host check. A standby's (standBy) health says standby, and its other requests are held
 *  (holdOn). */
function warming(data: string, minFreeBytes: number | undefined, holding: () => Holding | undefined) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const path = rawPathOf(req);
    const standby = holding();
    if (standby?.standby && path !== "/v2/live" && path !== "/v2/health") return holdOn(standby, { req, res, asItself: AsyncLocalStorage.snapshot(), done: false }, () => handingOver(req, res));
    res.setHeader("x-request-id", requestIdOf(req));
    res.setHeader("retry-after", String(WARMING_RETRY_S));
    res.setHeader("cache-control", "no-store");
    const json = (body: unknown, status = 503) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    req.resume();
    if (path === "/v2/live") {
      res.removeHeader("retry-after");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(LIVE_OK));
      return;
    }
    if (path === "/v2/health") {
      void freeBytesAt(data, statfs).then((free) => {
        const disk = diskCheck(free, minFreeBytes);
        // A standby is ready to be routed to (its requests are held until it serves), unless its disk is below the floor.
        if (standby?.standby && disk === "ok") {
          res.removeHeader("retry-after");
          return json({ status: "standby", checks: { store: "standby", disk } }, 200);
        }
        json({ status: "warming", checks: { store: "opening", disk } });
      });
      return;
    }
    if (req.method === "GET" && !path.startsWith("/v2/") && acceptsHtml(req)) {
      res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    json({ error: { code: "unavailable", message: `AgentRun is starting: its store is opening. Send the request again in ${WARMING_RETRY_S} s.`, retryable: true, details: RESTARTING, request_id: res.getHeader("x-request-id") } });
  };
}

/** A WebSocket asked for while warming: refused, to be asked again. A standby's is held (holdOn), as a request is. */
function warmingUpgrade(holding: () => Holding | undefined) {
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on("error", () => socket.destroy());
    const refuse = (retryS: number) => socket.end(`HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: ${retryS}\r\nContent-Length: 0\r\n\r\n`);
    const standby = holding();
    if (standby?.standby) return holdOn(standby, { req, socket, head, asItself: AsyncLocalStorage.snapshot(), done: false }, () => refuse(HANDOFF_RETRY_S));
    refuse(WARMING_RETRY_S);
  };
}

/** A server bound on `host` at `port`, answering warming (above) until `takeOver`. Undefined when that port is taken: the
 *  port is then left to the start's own listen, which waits for a server it replaces (a restart, a redeploy) to let go of
 *  the data directory first, and only then takes the port, or passes to the next free one, as it always has. Any other
 *  failure to listen throws. */
export async function listenFirst(o: { host: string; port: number; data: string; env: NodeJS.ProcessEnv; hold?: Hold }): Promise<Server | undefined> {
  const mib = minFreeMibOf(o.env);
  const holding = (): Holding | undefined => holdings.get(server);
  const server: Server = createServer(warming(o.data, mib === undefined ? undefined : mib * 2 ** 20, holding));
  if (o.hold) holdings.set(server, { hold: o.hold, standby: false, held: [] });
  // A request's headers come within 10 s, as the server's own listener has them.
  server.headersTimeout = 10_000;
  server.on("upgrade", warmingUpgrade(holding));
  try {
    await listenOn(server, o.host, o.port, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return undefined;
    throw error;
  }
  return server;
}

/** The server's own handlers on `server` from now on, in place of the warming ones: a request already being answered
 *  finishes as it began. The requests a standby held are answered now, in the order they came, as if each had just
 *  arrived, Hold.release counted reads in flight at a time: all at once, one caller's reads would pass what load shedding
 *  lets a caller have in flight (load-shed.ts) and be refused after their wait. Each keeps its bound until it is answered: one still queued at
 *  its bound gets the 503 a standby gives. A request that arrives while some are still queued takes its place behind
 *  them, with the same bound and room; once none is left, requests go straight to the server's handlers. Health and
 *  liveness are never queued, so a platform's probe is answered within its timeout while the queue drains. */
export function takeOver(server: Server, onRequest: (req: IncomingMessage, res: ServerResponse) => void, onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): void {
  const holding = holdings.get(server);
  holdings.delete(server);
  server.removeAllListeners("request");
  server.removeAllListeners("upgrade");
  if (!holding || holding.held.length === 0) {
    server.on("request", onRequest);
    server.on("upgrade", onUpgrade);
    return;
  }
  holding.standby = false;
  const queue = holding.held;
  let running = 0;
  const next = (): void => {
    while (running < holding.hold.release && queue.length > 0) {
      const entry = queue.shift()!;
      if (entry.done) continue;
      entry.done = true;
      clearTimeout(entry.timer);
      const target = entry.res ?? entry.socket!;
      if (target.destroyed) continue;
      running++;
      let freed = false;
      const free = () => {
        if (freed) return;
        freed = true;
        running--;
        next();
      };
      target.once("close", free);
      // Handed over by the end of another request's answer, which runs in that request's async context: its workspace
      // (workspace-scope.ts) and its caller would be this one's too, unless this one runs in the context it came in.
      entry.asItself(() => (entry.res ? onRequest(entry.req, entry.res) : onUpgrade(entry.req, entry.socket!, entry.head!)));
      // An upgrade (a WebSocket stays open) and a request load shedding does not count let their place go at once.
      if (!entry.res || !counted(entry.req)) free();
    }
  };
  // Behind the queue while it lasts, then straight through.
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const path = rawPathOf(req);
    if (path === "/v2/health" || path === "/v2/live" || (queue.length === 0 && running < holding.hold.release)) return onRequest(req, res);
    holdOn(holding, { req, res, asItself: AsyncLocalStorage.snapshot(), done: false }, () => handingOver(req, res));
    next();
  });
  server.on("upgrade", onUpgrade);
  next();
}
