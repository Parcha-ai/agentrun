// The owner watches a run's browser live, and takes it over (browser-person.ts). The run's process runs pi-browser's own
// viewer (createLiveView, take-over) on an ephemeral loopback port of its own, for every provider: the vendors' own live-view URLs never leave that process.
// As each session launches, the run's runner hands its viewer to the server through the store, under the run's claim (a
// row of that session's own, its token sealed): the port, the viewer's path id, its token, the session's tag and when.
// No file holds it: on the runner the run's folder is its workspace, which the agent and the run's file list reach. Its
// own row goes when the session is released, and the token dies with it (pi-browser kills it then); a session's release
// never touches another's row, so an old session's release that crosses a new one's launch (a relaunch) leaves the new
// one handed over.
//
// The server reads the newest for the owner alone (GET /v2/runs/{id}/browser, and GET /v2/runs/{id}/computer, the computer
// family's, the browser as kind browser there) and answers the viewer under the run's path (/v2/runs/{id}/browser/live/*,
// and /v2/runs/{id}/computer/live/*, one route for both). The viewer's code (its page, script and style) is always this server's own, the files of
// the pi-browser it has installed, never anything a run's port answers: a run's port only ever carries the viewer's
// WebSocket, data and no code, proxied to that port alone and only from this server's own origin. The page is served
// under a CSP whose frame-ancestors is 'self' (the console's own origin). The token is never in a record, a timeline row, a run's view, its files (work/ alone is served), the model's
// context, a home, an export or an archive: only its sealed row and the owner's answer hold it.
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, createServer as createListener } from "node:net";
import type { Duplex } from "node:stream";
import { dialHost, isLiveHost, liveProofHeaders, type LiveReach } from "./live-reach.js";
import { sealColumn, sealedAt, unsealColumn } from "./store/seal.js";
import type { Claim, LiveViewerRow, Store, ViewerKind } from "./store/store.js";

/** What the run's process hands the server for one session's viewer; `at`, when (the newest is the one shown). `kind`, the
 *  computer it views, as the store's row says it. */
export type LiveHandover = { port: number; id: string; token: string; tag: string; at?: number; kind?: ViewerKind; host?: string };
/** The computer kinds a store row may name. */
const VIEWER_KINDS: readonly string[] = ["browser", "desktop", "phone"] satisfies ViewerKind[];

/** Where the run's own viewer listens: its process's loopback address alone. */
const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule the one address the run process viewer listens on
/** The host a viewer on loopback names in its link (LOOPBACK). */
export const VIEWER_LOOPBACK = LOOPBACK;
/** pi-browser's viewer path id and token. */
const VIEWER_ID = /^[A-Za-z0-9_-]{22}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const TAG = /^[A-Za-z0-9._:-]{1,200}$/;

/** The viewer `fullscreen` URL pi-browser's live view gives (an http URL on the loopback address, /v/<id>#t=<token>) for session `tag`, as
 *  a hand-over; undefined for any other shape (a vendor's own URL never is one). */
export function handoverOf(fullscreen: string, tag: string, liveHost?: string): LiveHandover | undefined {
  let url: URL;
  try {
    url = new URL(fullscreen);
  } catch {
    return undefined;
  }
  const id = /^\/v\/([^/]+)$/.exec(url.pathname)?.[1];
  const token = new URLSearchParams(url.hash.slice(1)).get("t") ?? "";
  const port = Number(url.port);
  // Loopback, or the runner's own live host when it is on another host than its server (live-reach.ts): no other.
  const remote = liveHost !== undefined && url.hostname === liveHost;
  if (url.protocol !== "http:" || (url.hostname !== LOOPBACK && !remote) || !Number.isInteger(port) || port < 1 || port > 65_535 || !id || !VIEWER_ID.test(id) || !TOKEN.test(token) || !TAG.test(tag)) return undefined;
  return { port, id, token, tag, ...(remote ? { host: liveHost } : {}) };
}

/** The variable that tells a run's own process which descriptor holds its viewer's listening socket: its runner made the
 *  socket, on loopback or on its live address, and handed it down at the process's start (run-child-host.ts). */
export const VIEWER_FD_ENV = "AGENTRUN_VIEWER_FD";

/** The descriptor `env` names (VIEWER_FD_ENV) for the viewer's listening socket, in a run's own process; else undefined. */
export function handedViewerFd(env: NodeJS.ProcessEnv): number | undefined {
  const said = env[VIEWER_FD_ENV];
  return said !== undefined && /^[1-9]\d{0,3}$/.test(said) ? Number(said) : undefined;
}

/** Where a runner's own listener for a run's viewer answers: its port, and its live host when it is on another host than
 *  its server (none: loopback). */
export type ViewerListener = { readonly port: number; readonly host?: string };

/** A listening socket on `bind`, on a port the system picks, for a run's own process to serve its viewer on: its
 *  descriptor `fd` (handed to the process at its start), its `port`, and `close()`, which lets go of this process's own
 *  copy (once the run's process holds it, so only the viewer takes its connections; one this process took first is
 *  closed). Undefined where the platform names no descriptor for it. */
export async function openViewerListener(bind: string): Promise<{ readonly fd: number; readonly port: number; close(): void } | undefined> {
  const server = createListener((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bind, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  // Node names no public accessor for a listening socket's descriptor; its handle's is the one spawn's stdio takes.
  const fd = (server as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    server.close();
    return undefined;
  }
  let closed = false;
  return {
    fd,
    port: (server.address() as AddressInfo).port,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
    },
  };
}

/** A run's process's hand-over as its runner writes it: the session's tag, the viewer's path id and its token are all the
 *  process says ("this session's viewer is ready"). The port and host are `at`'s, the listener the runner made and handed
 *  the process, whatever the process named: a run's process never chooses where the server connects. Undefined for a
 *  hand-over whose tag, id or token is not one. */
export function handoverAt(said: unknown, at: ViewerListener): LiveHandover | undefined {
  const { tag, id, token } = (said ?? {}) as { tag?: unknown; id?: unknown; token?: unknown };
  if (typeof tag !== "string" || !TAG.test(tag) || typeof id !== "string" || !VIEWER_ID.test(id) || typeof token !== "string" || !TOKEN.test(token)) return undefined;
  return { tag, id, token, port: at.port, ...(at.host !== undefined ? { host: at.host } : {}) };
}

/** The store's live viewers (store.liveViewers: put and drop under the runner's claim, of() for the server) carry the
 *  hand-over across processes, once serve and the runner share only the store. The token is never plaintext there: the
 *  runner seals it under the seal key it holds, and the server opens it for the owner's answer alone. */
export type LiveViewerStore = Pick<Store, "liveViewers">;

/** The runner hands session `handover.tag`'s viewer over, under `claim`, its token sealed under `sealKey`: false when the
 *  claim is stale and nothing was written. The time is the store's. */
export async function putLiveViewer(store: LiveViewerStore, sealKey: Buffer, claim: Claim, handover: LiveHandover): Promise<boolean> {
  if (!TAG.test(handover.tag)) throw new Error("a hand-over's tag is not a session's tag");
  const { tag, port, id, token, host } = handover;
  // Every viewer this file hands over is the browser kind: pi-browser's own viewer. Other computer kinds (desktop, phone)
  // get their own hand-over; the store's viewer table carries the kind so the kinds never collide on a shared tag.
  return store.liveViewers.put(claim, { kind: "browser", tag, ...(host !== undefined ? { host } : {}), port, id, sealed: sealColumn(sealKey, sealedAt.liveViewer(claim.runId, "browser", tag), token) });
}

/** Drop only the matching viewer under this claim. */
export async function dropLiveViewer(store: LiveViewerStore, claim: Claim, { tag, id }: ViewerReceipt): Promise<void> {
  await store.liveViewers.drop(claim, "browser", tag, id);
}

/** Run `runId`'s row as one hand-over, checked as the files were (a viewer's path id, a session's tag, a port, a time), its
 *  token opened and checked; undefined for anything else, a seal that does not open among them (never a throw). */
function handoverOfRow(sealKey: Buffer, runId: string, row: Partial<LiveViewerRow>): LiveHandover | undefined {
  if (!(typeof row.kind === "string" && VIEWER_KINDS.includes(row.kind) && Number.isInteger(row.port) && row.port! > 0 && row.port! < 65_536 && VIEWER_ID.test(String(row.id)) && typeof row.tag === "string" && TAG.test(row.tag) && Number.isFinite(row.at) && row.sealed instanceof Uint8Array)) return undefined;
  // A host that is no host name or address names no viewer.
  if (row.host !== undefined && !isLiveHost(row.host)) return undefined;
  let token: string;
  try {
    token = unsealColumn(sealKey, sealedAt.liveViewer(runId, row.kind!, row.tag), row.sealed).toString("utf8");
  } catch {
    return undefined;
  }
  return TOKEN.test(token) ? { kind: row.kind!, port: row.port!, id: row.id!, token, tag: row.tag, at: row.at!, ...(row.host !== undefined ? { host: row.host } : {}) } : undefined;
}

/** Run `runId`'s viewers, of every computer kind, as its live claim handed them over, newest first, each with its kind and
 *  its token opened with `sealKey` under that kind; a row that is not a hand-over is left out. */
export async function readLiveViewers(store: LiveViewerStore, sealKey: Buffer, runId: string): Promise<LiveHandover[]> {
  const found = (await store.liveViewers.of(runId)).flatMap((row) => handoverOfRow(sealKey, runId, row) ?? []);
  return found.sort((a, b) => b.at! - a.at! || b.tag.localeCompare(a.tag));
}
/** Run `runId`'s newest viewer, or undefined. */
export const liveViewer = async (store: LiveViewerStore, sealKey: Buffer, runId: string): Promise<LiveHandover | undefined> => (await readLiveViewers(store, sealKey, runId))[0];
/** Run `runId`'s viewer whose path id is `id`, or undefined. */
export const liveViewerById = async (store: LiveViewerStore, sealKey: Buffer, runId: string, id: string): Promise<LiveHandover | undefined> =>
  (await readLiveViewers(store, sealKey, runId)).find((handover) => handover.id === id);

/** The two addresses a run's viewer answers under: the computer family's, one for every kind, and the browser's own. */
export type LiveFamily = "computer" | "browser";
/** Whether `family`'s address reaches `handover`'s viewer: the computer family's (/computer/live) is one address for every
 *  computer kind, the browser among them (GET /computer names a browser's viewer there, and the console opens only that
 *  link); the browser's own (/browser/live) reaches a browser's viewer alone. */
export const familyReaches = (family: LiveFamily, handover: LiveHandover): boolean => family === "computer" || (handover.kind ?? "browser") === "browser";

/** Where the viewer answers through the server, for run `runId`, under `family`'s address: the owner's link, its token in
 *  the fragment. */
export const viewerLink = (runId: string, handover: LiveHandover, family: LiveFamily = "browser"): string => `/v2/runs/${encodeURIComponent(runId)}/${family}/live/v/${handover.id}#t=${handover.token}`;

/** The run's viewer answers at its port for this session: its page is there (200), not released (404). Bounded: a dead
 *  process's port answers nothing, or another listener's 404. A viewer on a runner on another host (its row's host) is
 *  asked only when `reach` counts that host among this server's runners', with the proxy's proof; else it does not
 *  answer, and nothing is dialled (live-reach.ts). */
export function viewerAnswers(handover: LiveHandover, reach?: LiveReach, ms = 1_000): Promise<boolean> {
  const host = dialHost(handover.host, reach);
  if (host === undefined) return Promise.resolve(false);
  return new Promise((resolve) => {
    const headers = reach ? liveProofHeaders(reach, handover.id) : {};
    const req = httpRequest({ host, port: handover.port, method: "HEAD", path: `/v/${handover.id}`, timeout: ms, headers }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

/** The newest viewer of run `runId` its runner put over the store whose port answers (`answers`, viewerAnswers), among the
 *  kinds `family`'s address reaches (familyReaches: every kind under the computer family, a browser's alone under the
 *  browser's); undefined when none does. */
export async function answeringViewer(store: LiveViewerStore, sealKey: Buffer, runId: string, answers: (handover: LiveHandover) => Promise<boolean>, family: LiveFamily = "computer"): Promise<LiveHandover | undefined> {
  for (const handover of await readLiveViewers(store, sealKey, runId)) if (familyReaches(family, handover) && (await answers(handover))) return handover;
  return undefined;
}

/** The owner's link to run `runId`'s viewer as the server reads it over the store, under the browser's own address
 *  (/browser/live): the newest its runner put whose port answers (`answers`, viewerAnswers), as `{ viewer }`; undefined
 *  when none does. What run-reads-over-store's runBrowserState takes as its `liveViewer` dep. */
export async function liveViewerLink(store: LiveViewerStore, sealKey: Buffer, runId: string, answers: (handover: LiveHandover) => Promise<boolean> = viewerAnswers): Promise<{ viewer: string } | undefined> {
  const handover = await answeringViewer(store, sealKey, runId, answers, "browser");
  return handover && { viewer: viewerLink(runId, handover, "browser") };
}

/** The same viewer for GET /computer: its link under the computer family's address (/computer/live), with its computer's
 *  kind, the row's. */
export async function computerViewerLink(store: LiveViewerStore, sealKey: Buffer, runId: string, answers: (handover: LiveHandover) => Promise<boolean> = viewerAnswers): Promise<{ kind: ViewerKind; viewer: string } | undefined> {
  const handover = await answeringViewer(store, sealKey, runId, answers);
  return handover && { kind: handover.kind ?? "browser", viewer: viewerLink(runId, handover, "computer") };
}

export type ViewerReceipt = { readonly tag: string; readonly id: string };
export type ViewerPublication = LiveHandover & { readonly resourceId: string };
export type ViewerSeam = { put(handover: ViewerPublication): Promise<boolean>; drop(receipt: ViewerReceipt): Promise<void> };

type Publication = ViewerReceipt & {
  resourceId: string;
  pending: Promise<unknown>;
  outcome: "none" | "written" | "uncertain";
  dropping?: Promise<void>;
};

/** The publications owned by this host or connection, including puts that have yet to be acknowledged. */
export function viewerPublications(seam: ViewerSeam | undefined) {
  const byReceipt = new Map<string, Publication>();
  const keyOf = ({ tag, id }: ViewerReceipt) => JSON.stringify([tag, id]);
  let closed = false;
  const drop = async (receipt: ViewerReceipt) => {
    const key = keyOf(receipt);
    const entry = byReceipt.get(key);
    if (!entry) return;
    entry.dropping ??= (async () => {
      await entry.pending.catch(() => undefined);
      if (entry.outcome !== "none") await seam?.drop({ tag: entry.tag, id: entry.id });
      byReceipt.delete(key);
    })();
    try {
      await entry.dropping;
    } finally {
      delete entry.dropping;
    }
  };
  return {
    async put(handover: ViewerPublication): Promise<boolean> {
      if (!seam || closed) return false;
      const { id, tag, resourceId } = handover;
      const key = keyOf(handover);
      const entry: Publication = byReceipt.get(key) ?? { id, tag, resourceId, pending: Promise.resolve(), outcome: "none" };
      if (entry.resourceId !== resourceId || entry.dropping) return false;
      byReceipt.set(key, entry);
      const pending = entry.pending.catch(() => undefined).then(async () => {
        try {
          const written = await seam.put(handover);
          if (written) entry.outcome = "written";
          return written;
        } catch (error) {
          // The Store may have committed the put before the acknowledgement failed. Keep its exact close receipt.
          entry.outcome = "uncertain";
          throw error;
        }
      });
      entry.pending = pending;
      try {
        return await pending;
      } finally {
        if (entry.pending === pending && entry.outcome === "none" && !entry.dropping) byReceipt.delete(key);
      }
    },
    drop,
    async ended(tag: string, resourceId: string): Promise<void> {
      await Promise.all([...byReceipt.values()].filter((entry) => entry.tag === tag && entry.resourceId === resourceId).map(drop));
    },
    async released(): Promise<void> {
      closed = true;
      await Promise.all([...byReceipt.values()].map(drop));
    },
  };
}

/** Publish a browser's view with its resource and retire only the publications that viewed the released resource. */
export function sessionHandovers(seam: ViewerSeam | undefined, liveHost?: string) {
  const publications = viewerPublications(seam);
  const reopened = async (tag: string, resourceId: string | null, fullscreen: string | null | undefined): Promise<void> => {
    const handover = fullscreen ? handoverOf(fullscreen, tag, liveHost) : undefined;
    if (handover && resourceId !== null) await publications.put({ ...handover, resourceId });
  };
  return {
    changed: async ({ session, liveView }: { session: { tag: string; resourceId: string | null }; liveView: { fullscreen: string } | null }, change: string): Promise<void> => {
      if (change !== "released") return reopened(session.tag, session.resourceId, liveView?.fullscreen);
      if (session.resourceId !== null) await publications.ended(session.tag, session.resourceId);
    },
    reopened,
    released: publications.released,
  };
}

/** The viewer's page and files under the run's path ("/v/<id>", "/viewer.js", "/viewer.css"): this server's own copy of
 *  pi-browser's viewer, never the run's port's answer, under this route's own CSP, framed by this server's own origin alone.
 *  The page reads the viewer's id from its path and its token from the fragment, as pi-browser's own does. */
export const LIVE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const LIVE_REST = /^\/(v\/[A-Za-z0-9_-]{22}|viewer\.js|viewer\.css|computer-viewer\.js|computer-viewer\.css)$/;
export const liveRest = (rest: string): boolean => LIVE_REST.test(rest);

/** The viewer run `runId`'s live route serves at `rest`, read over the store: a viewer's page ("/v/<id>") by its own path
 *  id, the viewer's files while the run has one open (its newest); undefined at any other address, or with none open (the
 *  route's 404). The WebSocket's upgrade reads liveViewerById with the id in its path. */
export async function liveViewerFor(store: LiveViewerStore, sealKey: Buffer, runId: string, rest: string): Promise<LiveHandover | undefined> {
  if (!liveRest(rest)) return undefined;
  const viewer = /^\/v\/([A-Za-z0-9_-]{22})$/.exec(rest)?.[1];
  return viewer ? liveViewerById(store, sealKey, runId, viewer) : liveViewer(store, sealKey, runId);
}

/** `page`: whose page a viewer's path ("/v/<id>") serves, the browser's (pi-browser's viewer) or a desktop's or phone's
 *  (computer-viewer.ts); each page's two files are under names of their own. */
export async function serveViewerFile(req: IncomingMessage, res: ServerResponse, rest: string, page: "browser" | "computer" = "browser"): Promise<void> {
  const { viewerAssets: browser } = await import("@parcha/pi-browser/live-view");
  const { computerViewerAssets: computer } = await import("./computer-viewer.js");
  const assets = rest.startsWith("/computer-viewer.") || (rest.startsWith("/v/") && page === "computer") ? computer : browser;
  const [type, body] = rest.endsWith(".js") ? ["text/javascript; charset=utf-8", assets.js] : rest.endsWith(".css") ? ["text/css; charset=utf-8", assets.css] : ["text/html; charset=utf-8", assets.html];
  res.writeHead(200, { "content-type": type, "content-length": Buffer.byteLength(body), "content-security-policy": LIVE_CSP, "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(req.method === "HEAD" ? undefined : body);
}

/** How often an open viewer's session is checked again. A reset-password run in another process and a cookie past its end
 *  are seen by no call in this one, so a viewer they end closes within this. */
export const LIVE_RECHECK_MS = 2_000;

/** The viewers' sockets open now, each with the check of what let it in: the owner's sessions, or on an API-only server
 *  the viewer credential's run not ended (viewer-credential.ts), read from the store. A socket whose check no longer holds,
 *  or fails, is destroyed, which takes its way to the run with it (proxyLiveUpgrade): at once on `recheck()` (a sign-out or
 *  a password set in this process; a store read as soon as it answers), else within LIVE_RECHECK_MS. A socket has one
 *  store read in flight at most: a slow store is not asked again for it until that read answers. The timer runs only
 *  while a viewer is open. */
export class OpenViewers {
  private readonly open = new Map<Duplex, () => boolean | Promise<boolean>>();
  /** The sockets whose store read is in flight. */
  private readonly reading = new Set<Duplex>();
  private timer: NodeJS.Timeout | undefined;

  watch(socket: Duplex, admitted: () => boolean | Promise<boolean>): void {
    this.open.set(socket, admitted);
    socket.once("close", () => this.drop(socket));
    this.timer ??= setInterval(() => this.recheck(), LIVE_RECHECK_MS).unref();
  }

  recheck(): void {
    for (const [socket, admitted] of this.open) {
      if (this.reading.has(socket)) continue;
      const holds = admitted();
      if (holds === false) this.end(socket);
      else if (holds !== true) {
        this.reading.add(socket);
        holds.then((still) => still || this.end(socket), () => this.end(socket)).finally(() => this.reading.delete(socket));
      }
    }
  }

  /** The server closes: every viewer goes. */
  close(): void {
    for (const socket of this.open.keys()) this.end(socket);
  }

  private end(socket: Duplex): void {
    socket.destroy();
    this.drop(socket);
  }

  private drop(socket: Duplex): void {
    this.open.delete(socket);
    if (this.open.size === 0 && this.timer) (clearInterval(this.timer), (this.timer = undefined));
  }
}

/** The viewer's WebSocket to the run's port: the request line and the handshake's own headers, the Host and Origin the
 *  run's viewer takes (its own), and nothing else of the owner's (no cookie); then both ways, unread. */
/** Once piping starts, the viewer's socket carries the run's WebSocket stream: nothing is ever written into it after that,
 *  an error only ends it. `onPiping` hears when that starts (the server's own failure handling then destroys, never writes).
 *  A viewer on a runner on another host is dialled only when `reach` counts that host among this server's runners', with
 *  the proxy's proof; else the answer is 404 and nothing is dialled (live-reach.ts). */
export function proxyLiveUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, handover: LiveHandover, rest: string, onPiping?: () => void, reach?: LiveReach): void {
  const key = String(req.headers["sec-websocket-key"] ?? "");
  const version = String(req.headers["sec-websocket-version"] ?? "");
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || version !== "13") return void socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  const host = dialHost(handover.host, reach);
  if (host === undefined) return void socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  const proof = reach ? Object.entries(liveProofHeaders(reach, handover.id)).map(([name, value]) => `${name}: ${value}\r\n`).join("") : "";
  const upstream = connect({ host, port: handover.port });
  let piping = false;
  const end = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.once("connect", () => {
    const own = `${host}:${handover.port}`;
    upstream.write(`GET ${rest} HTTP/1.1\r\nHost: ${own}\r\nOrigin: http://${own}\r\n${proof}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    if (head.length) upstream.write(head);
    piping = true;
    onPiping?.();
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on("error", () => {
    // Before piping, the viewer is still waiting for its upgrade's answer: a 502 is that answer. After, it is mid-stream.
    if (piping) socket.destroy();
    else if (socket.writable) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    upstream.destroy();
  });
  socket.on("error", end);
  // A WebSocket is never half open: either side ending ends both, so a run's port that never closes its side keeps
  // neither socket open.
  socket.once("end", end);
  upstream.once("end", end);
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
}
