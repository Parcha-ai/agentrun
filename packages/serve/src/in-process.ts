// A route of this server called in process, as the caller's own request would call it: the MCP endpoint's tools
// (mcp.ts), held computers and media programs each call the /v2 routes this way, with the caller's
// Authorization, Host and scheme, so a route checks and answers exactly as it does over HTTP and its refusal is theirs.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { answerOf, logged } from "./agents.js";
import type { Agentless } from "./computer-held.js";
import { captureFault, routeTag } from "./sentry.js";
import { type Answered, type Call, MAX_ANSWER } from "./mcp-tool.js";

export type AgentlessStart = Agentless | { readonly media: true };

/** On a request made here, never one off the wire: a held computer or a server-built media run.
 *  A symbol, so no client's header or body can say it. Set only on a route's own in-process request
 *  (Call.agentless), never on an MCP tool's. */
export const AGENTLESS: unique symbol = Symbol("agentrun.agentless");
/** The `external.source` of a held computer's inline run (computers-held.ts attemptBody). */
export const HELD_SOURCE = "computers";
export const MEDIA_SOURCE = "media";
/** Every `external.source` this server's own in-process starts use. A scoped request may not name one
 *  (routes/run-create.ts): a workspace that took such a reference first would own the server's shared agent. */
export const SERVER_SOURCES: ReadonlySet<string> = new Set([HELD_SOURCE, MEDIA_SOURCE]);

/** A tool read omits the computer a run keeps for itself. */
export const MCP_CALL = Symbol("agentrun.mcp-call");

/** On a route's own call in process (`where` "request"), never one off the wire or an MCP tool's: the call is part of the
 *  request that made it, so load shedding (load-shed.ts) counts that request alone, not its calls again. */
export const ROUTE_CALL: unique symbol = Symbol("agentrun.route-call");

/** Whether `req` is a route's own call in process (ROUTE_CALL). */
export const routeCall = (req: IncomingMessage): boolean => (req as IncomingMessage & { [ROUTE_CALL]?: true })[ROUTE_CALL] === true;

/** The server-built start carried by this in-process request, where it has one. */
export const agentlessCall = (req: IncomingMessage): AgentlessStart | undefined => (req as IncomingMessage & { [AGENTLESS]?: AgentlessStart })[AGENTLESS];

/** A media start has its own replay namespace, even inside the same workspace. */
export const inlinePath = (req: IncomingMessage): string => {
  const start = agentlessCall(req);
  return start && "media" in start ? "/runs/media" : "/runs";
};

/** A route of this server: server.ts's `route`, which throws ApiError for a refusal. */
export type Route = (req: IncomingMessage, res: ServerResponse, url: URL, path: string) => Promise<void>;
/** One route call in process, its answer captured up to `limit` bytes. */
export type Dispatch = (call: Call, limit?: number) => Promise<Answered>;

/** A route's answer, captured: its status, headers and bytes up to `limit`. A route that writes past it is cut off
 *  there (`tooBig`): a file stream stops. */
class Answer extends Writable {
  status = 200;
  headers: Record<string, string> = {};
  headersSent = false;
  private tooBig = false;
  private size = 0;
  private readonly chunks: Buffer[] = [];
  readonly settled: Promise<void>;
  constructor(private readonly limit: number, private readonly requestId: string) {
    super();
    this.settled = new Promise((done) => (this.once("finish", done), this.once("close", done)));
    // The cut-off is this stream's own error: whoever pipes into it sees it, and nothing else is told.
    this.on("error", () => undefined);
  }
  writeHead(status: number, headers: Record<string, string | number> = {}): this {
    this.status = status;
    this.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    this.headersSent = true;
    return this;
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, next: (error?: Error | null) => void): void {
    const room = this.limit - this.size;
    this.size += chunk.length;
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, Math.max(0, room)));
      this.tooBig = true;
      return next(new Error("over the answer limit"));
    }
    this.chunks.push(chunk);
    next();
  }
  /** A header of the answer; X-Request-Id is the caller's, so a route that calls others in process (computers-held.ts)
   *  answers their refusals under it. */
  getHeader(name: string): string | undefined {
    return name.toLowerCase() === "x-request-id" ? this.requestId : this.headers[name.toLowerCase()];
  }
  answered(): Answered {
    return { status: this.status, headers: this.headers, bytes: Buffer.concat(this.chunks), tooBig: this.tooBig };
  }
}

/** The caller's headers each call carries: its credential, and its Host and scheme (so a link in the answer is at the
 *  address the caller reached). An MCP tool's calls carry its token alone, as /mcp takes no session; a route's own
 *  carry the owner's session too (its cookie, and the Origin and Sec-Fetch-Site the page's requests are checked by), so
 *  a route the console calls calls the others as the console. */
const CARRIED = {
  mcp: ["authorization", "host", "x-forwarded-proto"],
  request: ["authorization", "cookie", "origin", "sec-fetch-site", "host", "x-forwarded-proto"],
} as const;

/** Calls of `route` made as `caller`: each a synthetic request with the caller's own credential (CARRIED) into a
 *  response that captures what the route writes. A refusal is the route's error envelope, as it would have gone out,
 *  under the caller's `requestId`. `where` names the caller in a fault's log line and its Sentry issue: "mcp" for a
 *  tool's call, "request" for a route's own. */
export function inProcess(route: Route, caller: IncomingMessage, requestId: string, where: "mcp" | "request"): Dispatch {
  const from = Object.fromEntries(CARRIED[where].flatMap((name) => (caller.headers[name] === undefined ? [] : [[name, String(caller.headers[name])]])));
  return async (call, limit = MAX_ANSWER) => {
    const search = new URLSearchParams(Object.entries(call.query ?? {}).map(([k, v]) => [k, String(v)]));
    const target = `/v2${call.path}${search.size ? `?${search}` : ""}`;
    const body = call.raw !== undefined ? [call.raw] : call.body === undefined ? [] : [Buffer.from(JSON.stringify(call.body))];
    const type = call.raw !== undefined ? { "content-type": "application/octet-stream" } : call.body === undefined ? {} : { "content-type": "application/json" };
    const headers = { ...from, accept: "application/json", ...type, ...call.headers };
    const req = Object.assign(Readable.from(body), { method: call.method, url: target, headers, ...(where === "request" ? { [ROUTE_CALL]: true } : { [MCP_CALL]: true }), ...(call.agentless && where === "request" ? { [AGENTLESS]: call.agentless } : {}) }) as unknown as IncomingMessage;
    const res = new Answer(limit, requestId);
    try {
      await route(req, res as unknown as ServerResponse, new URL(target, "http://serve"), call.path);
      if (!res.writableEnded && !res.destroyed) throw new Error(`${call.method} ${target} gave no answer`);
      await res.settled;
    } catch (error) {
      // Closed, as a socket's response is once its request fails: what waits on its close (a read's place in flight,
      // load-shed.ts) is let go.
      res.destroy();
      // The same answer the HTTP route gives (answerOf): a store busy or past a write's deadline is home_busy, never 500.
      const known = answerOf(error);
      if (logged(error)) {
        process.stderr.write(`agentrun-serve: ${where}: ${(error as Error)?.stack ?? String(error)}\n`);
        // A Sentry issue too, with SENTRY_DSN set (sentry.ts), when its answer is a 5xx, as the HTTP route's.
        if (known.status >= 500) void captureFault(error, { where, tags: { method: call.method, route: routeTag(target), request_id: requestId } });
      }
      return { status: known.status, headers: { "content-type": "application/json" }, bytes: Buffer.from(JSON.stringify(known.body(requestId))), tooBig: false };
    }
    return res.answered();
  };
}
