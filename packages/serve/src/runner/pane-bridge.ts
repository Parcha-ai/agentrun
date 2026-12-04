// EXPERIMENTAL (a pane, pane-loop.ts): a pane's tool bridge, on the runner's loopback, between a CLI's tools and the
// agent's sandbox. Each operation is a POST of one JSON body behind the bridge's own token (32 random bytes, in a file of
// the claim's private folder, 0600, which the CLI's tools read and the sandbox never sees): a file's probe, read or write,
// or a command. Each runs in the sandbox as one program over the computer protocol's process calls (pi-box.ts), and its
// answer streams back as JSON lines: `{output}` (base64 bytes, as they come), then `{done}` or `{failed, code?}` (a file's
// failure keeps Node's code). A client gone stops its program (the sandbox's process killed).
//
// Its clients: a pi pane's extension (pi-pane-extension.ts, inside pi), the pane MCP server's file tools (pane-mcp.ts,
// pi's same definitions, for a CLI that takes its tools from MCP), and Claude's shell prefix (pane-sh.ts), whose commands
// are Claude's own Bash calls and are journaled here as such (`call` in the body).
//
// The sandbox is the session's (sharedBox): got when an operation first needs it, kept busy while one runs, and the pane
// in use (`touch`) for as long.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type AttachTouch, BOX_CWD, type CodexBox, type SharedBox } from "./codex-attach.js";
import { BRIDGE_ENV, BRIDGE_TOKEN_ENV } from "./pi-pane-extension.js";
import { KINDS } from "./journal-kinds.js";
import { journalCut, type ToolEvents } from "./pty-events.js";
import { boxExec, boxProbe, boxRead, boxWrite } from "./pi-box.js";

/** Whether `header` is `Bearer <token>`, compared in constant time. */
export function bearerIs(header: unknown, token: string): boolean {
  const given = Buffer.from(typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

export type PaneBridgeOptions = {
  readonly box: SharedBox<CodexBox>;
  /** The claim's private folder: the token's file. */
  readonly dir: string;
  readonly touch?: AttachTouch;
  /** A command's text as the sandbox runs it (a CLI's own working directory linked there first, pane-sh.ts). */
  readonly command?: (command: string) => string;
  /** One journal entry on the run: a command a CLI sends as its own tool call (`call`, pane-sh.ts's "Bash") is journaled
   *  as that call, its command and output redacted (`redact`), its output cut (pty-events.ts journalCut). The other
   *  operations are a client's parts of a call journaled where it is made (the sandbox MCP server's) or kept in the CLI's
   *  own session (pi's), so never here. */
  readonly journal?: (kind: string, data: unknown) => Promise<unknown>;
  readonly redact?: (text: string) => string;
  /** Told of each journaled call as it starts and ends (pty-events.ts). */
  readonly events?: ToolEvents;
};

/** The bridge, listening: where it answers, its token's file, the environment a client reads both from, and its close. */
export type PaneBridge = { readonly url: string; readonly tokenFile: string; readonly env: Readonly<Record<string, string>>; close(): Promise<void> };

type Operation = (body: Record<string, unknown>, output: (data: Buffer) => void, signal: AbortSignal) => Promise<unknown>;

/** A CLI's name for its own call (`call` in an exec's body): "Bash". */
const CALL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
/** The most bytes of a journaled command's output kept for its journal entry (cut again at its characters' bound). */
const KEEP_BYTES = 64 * 1024;

export async function startPaneBridge(opts: PaneBridgeOptions): Promise<PaneBridge> {
  const { box } = opts;
  let calls = 0;
  /** `work` on the sandbox's client, the sandbox busy and the pane in use while it runs. */
  const inBox = async <T>(work: (client: CodexBox["client"]) => Promise<T>): Promise<T> => {
    box.busy();
    opts.touch?.start();
    try {
      return await work((await box.get(() => undefined)).client);
    } finally {
      box.idle();
      opts.touch?.end(Date.now());
    }
  };
  const token = randomBytes(32).toString("base64url");
  const tokenFile = join(opts.dir, "bridge-token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  // Each path's body names a path in the sandbox (absolute, as the tools resolve it in /workspace) or a command.
  const pathOf = (body: Record<string, unknown>) => {
    if (typeof body.path !== "string" || !body.path.startsWith("/")) throw new Error("a file operation takes an absolute path");
    return body.path;
  };
  const operations: Record<string, Operation> = {
    "/probe": (body, _output, signal) => inBox(async (client) => {
      const got = await boxProbe(client, pathOf(body), signal);
      return { readable: got.readable, writable: got.writable, head: got.head.toString("base64") };
    }),
    "/read": (body, output, signal) => inBox((client) => boxRead(client, pathOf(body), output, signal)),
    "/write": (body, _output, signal) => inBox(async (client) => {
      if (typeof body.content !== "string") throw new Error("a write takes the file's content, text");
      await boxWrite(client, pathOf(body), Buffer.from(body.content, "utf8"), signal);
    }),
    "/exec": (body, output, signal) => inBox(async (client) => {
      if (typeof body.command !== "string") throw new Error("exec takes a command");
      const cwd = typeof body.cwd === "string" && body.cwd.startsWith("/") ? body.cwd : BOX_CWD;
      const command = body.command;
      const run = (out: (data: Buffer) => void) => boxExec(client, opts.command ? opts.command(command) : command, cwd, out, signal);
      const name = typeof body.call === "string" && CALL_NAME.test(body.call) ? body.call : undefined;
      if (!name || !opts.journal) return { exitCode: await run(output) };
      // A CLI's own call: journaled, its output kept up to the journal's bound as it streams.
      const redact = opts.redact ?? ((text: string) => text);
      const callId = `bridge-${name}-${Date.now()}-${++calls}`;
      const started = Date.now();
      await opts.journal(KINDS.callStart, { callId, tool: name, input: { command: redact(command), cwd }, replaySafe: false, at: started });
      const told = opts.events?.toolStart(callId, name);
      const kept: Buffer[] = [];
      let size = 0;
      let exitCode: number | null | undefined;
      let failed: string | undefined;
      try {
        exitCode = await run((data) => {
          if (size <= KEEP_BYTES) kept.push(data);
          size += data.length;
          output(data);
        });
      } catch (error) {
        failed = (error as Error)?.message ?? String(error);
        throw error;
      } finally {
        const ok = failed === undefined && exitCode === 0;
        told?.(ok);
        const text = Buffer.concat(kept).toString("utf8") + (failed !== undefined ? `\n${failed}` : "");
        await opts.journal(KINDS.callEnd, { callId, status: ok ? "done" : "failed", output: journalCut(redact(text)), ...(exitCode !== undefined ? { exitCode } : {}), ms: Date.now() - started, at: Date.now() }).catch(() => undefined);
      }
      return { exitCode };
    }),
  };
  const bridge = createServer((req, res) => {
    if (req.method !== "POST" || !bearerIs(req.headers.authorization, token)) return void res.writeHead(req.method !== "POST" ? 405 : 401).end();
    const operation = operations[req.url ?? ""];
    if (!operation) return void res.writeHead(404).end();
    return void bridgeRequest(req, res, operation);
  });
  await new Promise<void>((resolve, reject) => bridge.once("error", reject).listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  return {
    url,
    tokenFile,
    env: { [BRIDGE_ENV]: url, [BRIDGE_TOKEN_ENV]: tokenFile },
    close: () => new Promise<void>((resolve) => {
      bridge.closeAllConnections();
      bridge.close(() => resolve());
    }),
  };
}

/** One call of the bridge's: the request's JSON body, its answer streamed back as JSON lines (`{output}`, base64 bytes as
 *  they come, then `{done}` or `{failed, code?}`, a file's failure keeping Node's code), the sandbox busy and the pane in
 *  use until it ends; a client gone aborts it. */
async function bridgeRequest(req: IncomingMessage, res: ServerResponse, run: Operation): Promise<void> {
  let text = "";
  for await (const chunk of req) text += chunk;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return void res.writeHead(400).end("a JSON object");
  }
  const aborted = new AbortController();
  res.on("close", () => { if (!res.writableFinished) aborted.abort(new Error("the tool call's client went")); });
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  // Each piece of output sent as it comes: a command's output is read as it runs.
  res.socket?.setNoDelay(true);
  const send = (value: unknown) => { if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`); };
  try {
    send({ done: (await run(body, (data) => send({ output: data.toString("base64") }), aborted.signal)) ?? {} });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    send({ failed: (error as Error)?.message ?? String(error), ...(typeof code === "string" ? { code } : {}) });
  }
  res.end();
}
