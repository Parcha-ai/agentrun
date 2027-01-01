// The session's host tools as an MCP server on the loopback interface, for the ACP agent's MCP client. Copied from
// OpenCode's (packages/serve/src/harness-opencode/host/mcp.ts), not shared. Written for AgentRun.
//
// An ACP agent reaches a tool that is not its own only through MCP. The adapter gives it this one server, `agentrun`, on
// session/new, so the model is offered the host's tools under the agent's own name for an MCP tool (Goose's
// `agentrun__<name>`, Cursor's `agentrun-<name>: <name>`). The transport is MCP's streamable HTTP, the subset an agent's
// client uses (an agent that takes MCP over stdio only reaches it through the adapter's bridge, mcp-stdio.ts):
//  - `POST /mcp` with one JSON-RPC message and the session's own key as a bearer token (compared in constant time):
//    `initialize`, `ping` and `tools/list` are answered as JSON, a notification gets 202, and `tools/call` is answered as
//    an event stream that carries a progress notification every `progressMs` while the call runs, then its result. A call
//    may wait on a person (`ask_person`) far longer than an MCP client's request timeout, and a client that honours
//    progress resets that timeout on each notification.
//  - `GET /mcp` (a stream of the server's own notifications, which this server never sends) is 405, as the
//    specification allows; any other path or method is 404.
// The server never runs a tool itself: `call` does, through the kernel's tool bridge, so each call is an effect whose
// intent is durable before it runs. A client that goes away before the answer aborts the call's signal.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sameKey, wellFormedJson } from "@parcha/agentrun-kernel/host";
import { CLIENT_GONE } from "@parcha/agentrun-kernel/kernel";

/** A tool as the MCP server lists it. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A call's answer, as the bridge gives it. */
export interface McpAnswer {
  text: string;
  isError: boolean;
  images?: readonly { mimeType: string; data: string }[];
}

export interface McpServerOptions {
  tools: readonly McpTool[];
  /** The key the agent sends (`Authorization: Bearer <key>`). */
  key: string;
  /** Run one call: the host tool's own name, the arguments the agent sent, and a signal that aborts when the client goes. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpAnswer>;
  /** How often a running call reports progress. Default 15 s. */
  progressMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface McpServer {
  /** The endpoint: `/mcp` on the loopback interface, on the port the system chose. */
  readonly url: string;
  /** Waits, at most `ms`, for the calls under way to settle (a host tool's own run, whatever became of its client):
   *  true when none is left. */
  settle(ms: number): Promise<boolean>;
  /** Stops the server: the calls under way are aborted, then waited for, at most CLOSE_SETTLE_MS, so none outlives the
   *  drive that started it unless it ignores its abort that long. One still running then is let go: its timer stopped,
   *  no longer counted by settle(), and its answer, if it ever comes, written nowhere. */
  close(): Promise<void>;
}

/** How long close() waits for the calls it aborted to settle. */
export const CLOSE_SETTLE_MS = 5_000;

/** The MCP protocol versions this server speaks; a client's own is answered in kind when it is one of them. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 8 * 1024 * 1024;
/** Where the server listens and the agent connects to it: this machine only, on the port the system chose. */
const ADDRESS = "http://127.0.0.1/mcp"; // key-gate: loopback-rule the MCP server of the ACP adapter listens here and the agent connects here, 127.0.0.1 only

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function json(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) return void res.writeHead(status).end();
  const text = wellFormedJson(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}

const error = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function bodyOf(req: IncomingMessage): Promise<string | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Start the server on the loopback interface, on a port of the system's choosing. */
export async function startMcpServer(options: McpServerOptions): Promise<McpServer> {
  if (!options.key) throw new Error("acp: the MCP server needs the session's key");
  const tools = options.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  const known = new Set(tools.map((t) => t.name));
  const progressMs = options.progressMs ?? 15_000;
  // Each call under way: its abort, and what stops its progress timer.
  const open = new Set<{ controller: AbortController; release: () => void }>();
  // Each call's own run (options.call), until it settles: what settle() and close() wait for.
  const running = new Set<Promise<unknown>>();
  const settle = async (ms: number): Promise<boolean> => {
    if (running.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([Promise.allSettled([...running]).then(() => true), new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
    clearTimeout(timer);
    return done && running.size === 0;
  };
  let closed = false;

  const server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      options.log?.("acp: the MCP server failed a request", { error: String((err as Error)?.message ?? err).slice(0, 200) });
      if (!res.headersSent) json(res, 500, error(null, -32603, "internal error"));
      else res.end();
    });
  });

  // An idle connection stays open until close(): Node closes one after 6 s by default, and an agent whose model took that
  // long sends its next call on it just then. The call is lost unread, and the agent (Muse 1.5.1, now and then) tells its
  // model that the tool failed.
  server.keepAliveTimeout = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/mcp") return json(res, 404);
    const auth = String(req.headers.authorization ?? "");
    if (!sameKey(auth.startsWith("Bearer ") ? auth.slice(7) : "", options.key)) return json(res, 401);
    if (req.method === "GET") return void res.writeHead(405, { allow: "POST" }).end();
    if (req.method === "DELETE") return json(res, 200);
    if (req.method !== "POST") return json(res, 404);
    if (closed) return json(res, 503);
    const text = await bodyOf(req);
    if (text === undefined) return json(res, 413, error(null, -32600, "the request is too large"));
    let message: Message;
    try {
      message = JSON.parse(text) as Message;
    } catch {
      return json(res, 400, error(null, -32700, "the body is not JSON"));
    }
    if (!isPlain(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      // A response or a batch: this server sends no requests and takes one message at a time.
      return json(res, 400, error(isPlain(message) ? message.id : null, -32600, "one JSON-RPC request or notification at a time"));
    }
    const { id, method } = message;
    const params = isPlain(message.params) ? message.params : {};
    if (id === undefined) return json(res, 202);
    switch (method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = VERSIONS.includes(asked) ? asked : VERSIONS[1];
        return json(res, 200, { jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "agentrun", version: "1" } } });
      }
      case "ping":
        return json(res, 200, { jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return json(res, 200, { jsonrpc: "2.0", id, result: { tools } });
      case "tools/call":
        return call(id, params, req, res);
      default:
        return json(res, 200, error(id, -32601, `no method ${method.slice(0, 80)}`));
    }
  }

  async function call(id: unknown, params: Record<string, unknown>, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const name = typeof params.name === "string" ? params.name : "";
    if (!known.has(name)) return json(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `tool ${JSON.stringify(name.slice(0, 80))} isn't granted to this agent` }], isError: true } });
    const args = isPlain(params.arguments) ? params.arguments : {};
    const meta = isPlain(params._meta) ? params._meta : {};
    const token = typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;
    // Its progress stops, and nothing more is written, once its client is gone or the server has let it go. The call
    // itself still runs until it settles (`running`), so the drive's settle waits for its real outcome.
    let gone = false;
    const release = () => {
      gone = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const entry = { controller, release };
    open.add(entry);
    // The client going away (its abort, its process ending) stops the call; a finished answer does not.
    let answered = false;
    res.on("close", () => {
      release();
      if (!answered) controller.abort(new Error(CLIENT_GONE));
    });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (body: unknown) => void (gone || res.write(`event: message\ndata: ${wellFormedJson(JSON.stringify(body))}\n\n`));
    let progress = 0;
    if (token !== undefined) timer = setInterval(() => {
      progress += 1;
      send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress } });
    }, progressMs);
    try {
      const work = options.call(name, args, controller.signal);
      running.add(work);
      void work.then(() => running.delete(work), () => running.delete(work));
      const answer = await work;
      const content: unknown[] = [{ type: "text", text: answer.text }, ...(answer.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }))];
      answered = true;
      send({ jsonrpc: "2.0", id, result: { content, isError: answer.isError } });
    } catch (err) {
      answered = true;
      // The drive is stopping (an interrupt, a halt): the call has no answer the log holds, so none is given.
      send(error(id, -32603, String((err as Error)?.message ?? err).slice(0, 500)));
    } finally {
      // A call the server let go (close()) settles here to nothing: its entry is gone, and so is its response.
      const ended = gone;
      release();
      open.delete(entry);
      if (!ended) res.end();
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, new URL(ADDRESS).hostname, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("acp: the MCP server has no port");
  const url = new URL(ADDRESS);
  url.port = String(address.port);
  return {
    url: url.href,
    settle,
    async close() {
      if (closed) return;
      closed = true;
      for (const { controller } of open) controller.abort(new Error("the session's MCP server closed"));
      if (!(await settle(CLOSE_SETTLE_MS))) options.log?.("acp: a host tool call was still running when the MCP server closed", { running: running.size });
      // Past the window, a call that ignores its abort is let go: nothing of it stays live in this process.
      for (const { release } of open) release();
      open.clear();
      running.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
