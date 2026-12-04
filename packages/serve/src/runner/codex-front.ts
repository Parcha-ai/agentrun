// EXPERIMENTAL (codex-attach.ts): the front of a pane's Codex session, between the server's attach proxy and
// `codex app-server`. Every JSON-RPC message passes through it unchanged but two, the TUI's own commands: a person's
// `!command` (`thread/shellCommand`) and the commands its views run (`command/exec`: /diff's git, for one).
//
// Codex runs both only in its `local` environment, which is this runner's own shell, and the session has none
// (`include_local = false`): every command runs in the run's computer. Without the front, app-server refuses them: the
// TUI exits on a `!command`, and /diff says it failed. The front answers each the way Codex would have, from the box.
// A `!command` runs in the thread's folder, and the TUI is sent Codex's own notifications for a person's shell command
// (a turn holding one `commandExecution` item, source `userShell`). The model is then given the same record Codex keeps
// for one (`<user_shell_command>`, through `thread/inject_items`), so its next turn knows what was run and what it said.
// A `command/exec` runs as asked (its argv, folder, environment, time and output bounds) and is answered with its exit
// and streams; one that streams its output or takes input (a terminal) is refused, said so.
//
// A resume app-server refuses because the thread has no rollout yet (no message was sent in it) is answered with a
// thread started in its place, with the params the TUI started that one with, and a list of such a thread's turns, which
// app-server refuses too, with none, as is a list of the items of a thread the front started (which app-server does not
// offer), until a turn starts in it. The TUI resumes its thread, then lists its turns, each time its connection comes
// back (after a network drop or a server restart), and without these it pauses an empty conversation as unavailable
// until it is relaunched.
//
// One answer is narrowed: the model list (`model/list`, /model's picker) names the session's model alone, with no
// upgrade to offer. The run's model proxy sends every request on the run's model, so another one picked there would be
// shown and never used.
//
// The front makes no decision of its own about who may connect. Each connection is opened to app-server with the
// caller's own Authorization header, and app-server's refusal (its capability token) is passed back as it is.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";

/** A command for the run's computer: its argv, folder, time, the environment it adds, and the bytes kept of each stream. */
export type FrontCommand = { readonly argv: readonly string[]; readonly cwd: string; readonly timeoutMs: number; readonly env?: Readonly<Record<string, string>>; readonly maxOutput?: number };
export type FrontRun = (command: FrontCommand) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export type CodexFrontOptions = {
  /** app-server's loopback port. */
  readonly upstream: number;
  /** Where the front listens (the runner's live bind, loopback otherwise). */
  readonly bind: string;
  /** Runs a command in the run's computer: its exit, its streams, and whether its time ran out. */
  readonly run: FrontRun;
  /** The session's model, by its id in Codex's list: the one model/list answers with. Absent: the list as it is. */
  readonly model?: string;
  /** A thread's folder when app-server never said it (the box's). */
  readonly cwd: string;
  /** The pane's activity count: a connected TUI and a running command each keep the pane up. */
  readonly touch?: { start(): void; end(at: number): void };
  readonly log?: (line: string) => void;
};

export type CodexFront = { readonly port: number; close(): Promise<void> };

/** The longest a person's command runs, unless its request asks for less: it is cut there, as Codex cuts one. */
export const SHELL_MS = 30 * 60_000;
/** A view's command (`command/exec`) with no time of its own: app-server's default. */
export const EXEC_MS = 10_000;

/** Of a command's output, at most this much goes back into the thread for the model (the TUI is shown all of it). */
export const RECORD_CHARS = 10_000;
/** The id prefix of the front's own requests to app-server, whose answers never reach the TUI. */
const OWN = "agentrun-front-";

/** A word as Codex quotes one (Rust's shlex), which its TUI reads a person's command back out of: run by run, each as it
 *  is when every character is safe bare, else in single quotes when it holds no `'` or `\\`, else in double quotes
 *  (holding no `$` or `` ` ``, its `"` and `\\` escaped). */
export function quoted(word: string): string {
  let out = "";
  for (let rest = word; rest; ) {
    let fits = 7; // 1 bare, 2 single-quoted, 4 double-quoted
    let at = 0;
    for (; at < rest.length; at++) {
      const c = rest[at]!;
      let next = fits;
      if (!/[A-Za-z0-9+\-./:@\],_%]/.test(c)) next &= ~1;
      if (c === "'" || c === "\\") next &= ~2;
      if (c === "$" || c === "`") next &= ~4;
      if (!next) break;
      fits = next;
    }
    const run = rest.slice(0, at);
    rest = rest.slice(at);
    out += fits & 1 ? run : fits & 2 ? `'${run}'` : `"${run.replace(/["\\]/g, "\\$&")}"`;
  }
  return out || "''";
}
/** A person's command as Codex shows one: `/bin/bash -lc` and the command, quoted. */
const shown = (command: string) => `/bin/bash -lc ${quoted(command)}`;

/** What the model is given after a person's command: Codex's own record of one. */
export function userShellRecord(command: string, exitCode: number | null, ms: number, output: string): string {
  const kept = output.length > RECORD_CHARS ? `${output.slice(0, RECORD_CHARS)}\n[... ${output.length - RECORD_CHARS} more characters not kept]` : output;
  return `<user_shell_command>\n<command>\n${command}\n</command>\n<result>\nExit code: ${exitCode ?? "none (ended by a signal)"}\nDuration: ${(ms / 1000).toFixed(4)} seconds\nOutput:\n${kept}\n</result>\n</user_shell_command>`;
}

/** `command/exec`'s params, as the TUI sends them (app-server's CommandExecParams). */
type ExecParams = {
  command?: unknown;
  cwd?: unknown;
  env?: Record<string, string | null> | null;
  timeoutMs?: unknown;
  disableTimeout?: boolean;
  outputBytesCap?: unknown;
  disableOutputCap?: boolean;
  tty?: boolean;
  streamStdin?: boolean;
  streamStdoutStderr?: boolean;
};

const parse = (data: RawData): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(data.toString()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

export async function startCodexFront(opts: CodexFrontOptions): Promise<CodexFront> {
  const { log } = opts;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 << 20 });
  const sockets = new Set<WebSocket>();
  /** Each thread the TUI started, by its id: the params it was started with, for a fresh one in its place. */
  const starts = new Map<string, Record<string, unknown>>();
  /** The threads the front started in place of one the TUI resumed, while no turn has started in them: no items yet. */
  const blank = new Set<string>();
  const http = createServer((_req, res) => res.writeHead(426, { connection: "close" }).end());
  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const headers: Record<string, string> = {};
    if (typeof req.headers.authorization === "string") headers.authorization = req.headers.authorization;
    const upstream = new WebSocket(`ws://127.0.0.1:${opts.upstream}`, { headers, perMessageDeflate: false, maxPayload: 256 << 20 });
    upstream.once("unexpected-response", (_request, response) => {
      socket.end(`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      upstream.terminate();
    });
    upstream.once("error", () => socket.destroy());
    upstream.once("open", () => {
      wss.handleUpgrade(req, socket, head, (client) => {
        sockets.add(client).add(upstream);
        pump(client, upstream);
      });
    });
  });

  function pump(client: WebSocket, upstream: WebSocket): void {
    const cwds = new Map<string, string>();
    /** The ids of the TUI's model/list requests still unanswered. */
    const lists = new Set<unknown>();
    /** The TUI's thread/start and thread/resume requests still unanswered: a start's params, a resume's thread. */
    const starting = new Map<unknown, Record<string, unknown>>();
    const resuming = new Map<unknown, string>();
    /** The TUI's thread/turns/list requests still unanswered. */
    const turnLists = new Set<unknown>();
    /** The front's own requests to app-server whose answers it waits for. */
    const mine = new Map<string, (message: Record<string, unknown>) => void>();
    let own = 0;
    const toClient = (message: unknown) => client.readyState === WebSocket.OPEN && client.send(JSON.stringify(message));
    opts.touch?.start();
    let gone = false;
    const settle = () => {
      if (!gone) {
        gone = true;
        opts.touch?.end(Date.now());
      }
      sockets.delete(client);
      sockets.delete(upstream);
    };
    const drop = () => {
      settle();
      client.terminate();
      upstream.terminate();
    };
    // A close is passed on with its code, so app-server reads the TUI's quit as a close and not a reset (and the TUI
    // app-server's); a side dropped without one (1006) drops the other.
    const passOn = (to: WebSocket) => (code: number, reason: Buffer) => {
      settle();
      if (code === 1006 || code === 1015) return drop();
      if (to.readyState === WebSocket.OPEN) to.close(code === 1005 ? undefined : code, code === 1005 ? undefined : reason);
    };
    client.on("close", passOn(upstream)).on("error", drop);
    upstream.on("close", passOn(client)).on("error", drop);

    upstream.on("message", (data, binary) => {
      if (!binary) {
        const message = parse(data);
        if (typeof message?.id === "string" && message.id.startsWith(OWN)) {
          const waiter = mine.get(message.id);
          if (waiter) return void (mine.delete(message.id), waiter(message));
          if (message.error) log?.(`codex-front: app-server refused the front's ${message.id}: ${JSON.stringify(message.error).slice(0, 300)}`);
          return;
        }
        if (message && message.id !== undefined && starting.has(message.id)) {
          const id = (message.result as { thread?: { id?: unknown } } | undefined)?.thread?.id;
          if (typeof id === "string") starts.set(id, starting.get(message.id)!);
          starting.delete(message.id);
        }
        if (message && message.id !== undefined && resuming.has(message.id)) {
          const threadId = resuming.get(message.id)!;
          resuming.delete(message.id);
          const error = message.error as { message?: unknown } | undefined;
          // A thread with no message yet has no rollout to resume from, so the TUI's resume after its connection came
          // back (a network drop, a server restart) fails, and the TUI pauses the conversation. Nothing was in it: the
          // TUI goes on in a fresh one, started as that one was.
          if (typeof error?.message === "string" && /^no rollout found for thread id /.test(error.message)) return void fresh(message.id, threadId, message);
        }
        // The turns of a thread with no message yet, which app-server refuses to list (the TUI asks right after a
        // resume, and pauses the conversation on the refusal): none.
        if (message && message.id !== undefined && turnLists.delete(message.id)) {
          const error = message.error as { message?: unknown } | undefined;
          if (typeof error?.message === "string" && / is not materialized yet; thread\/turns\/list is unavailable before first user message$/.test(error.message)) return void toClient({ id: message.id, result: { data: [], nextCursor: null, backwardsCursor: null } });
        }
        // A thread's folder, from whichever of app-server's messages names the thread (thread/started, a start's or a
        // resume's answer).
        const thread = ((message?.params as { thread?: unknown } | undefined)?.thread ?? (message?.result as { thread?: unknown } | undefined)?.thread) as { id?: unknown; cwd?: unknown; environments?: { cwd?: unknown }[] } | undefined;
        const cwd = thread?.environments?.[0]?.cwd ?? thread?.cwd;
        if (typeof thread?.id === "string" && typeof cwd === "string") cwds.set(thread.id, cwd);
        if (message && message.id !== undefined && lists.delete(message.id)) {
          const result = message.result as { data?: unknown } | undefined;
          const ours = Array.isArray(result?.data) ? (result.data as Record<string, unknown>[]).filter((entry) => entry.model === opts.model || entry.id === opts.model) : [];
          if (ours.length) return void toClient({ ...message, result: { ...result, data: ours.map((entry) => ({ ...entry, isDefault: true, upgrade: null, upgradeInfo: null, availabilityNux: null })), nextCursor: null } });
        }
      }
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
    });

    client.on("message", (data, binary) => {
      const message = binary ? undefined : parse(data);
      if (message?.method === "thread/shellCommand" && message.id !== undefined) {
        void userShell(message.id, (message.params ?? {}) as { threadId?: unknown; command?: unknown; timeoutMs?: unknown });
        return;
      }
      if (message?.method === "model/list" && message.id !== undefined && opts.model) lists.add(message.id);
      if (message?.method === "thread/start" && message.id !== undefined) starting.set(message.id, (message.params ?? {}) as Record<string, unknown>);
      const resumed = (message?.params as { threadId?: unknown } | undefined)?.threadId;
      if (message?.method === "thread/resume" && message.id !== undefined && typeof resumed === "string") resuming.set(message.id, resumed);
      if (message?.method === "thread/turns/list" && message.id !== undefined) turnLists.add(message.id);
      if (message?.method === "turn/start" && typeof resumed === "string") blank.delete(resumed);
      // The items of a thread the front started in place of another, which the TUI lists after a server restart (its
      // read of the old thread failed) and app-server does not offer ("not supported yet"): none, until a turn starts.
      if (message?.method === "thread/items/list" && message.id !== undefined && typeof resumed === "string" && blank.has(resumed)) return void toClient({ id: message.id, result: { data: [], nextCursor: null, backwardsCursor: null } });
      if (message?.method === "command/exec" && message.id !== undefined) {
        void viewCommand(message.id, (message.params ?? {}) as ExecParams);
        return;
      }

      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
    });

    /** The answer to the TUI's resume of `threadId`, which app-server refused (`refused`): a thread started in its place. */
    function fresh(id: unknown, threadId: string, refused: Record<string, unknown>): void {
      if (upstream.readyState !== WebSocket.OPEN) return;
      const ownId = `${OWN}${++own}`;
      const params = starts.get(threadId) ?? { cwd: cwds.get(threadId) ?? opts.cwd };
      mine.set(ownId, (answer) => {
        const thread = (answer.result as { thread?: { id?: unknown } } | undefined)?.thread?.id;
        if (typeof thread !== "string") return void toClient(refused);
        starts.set(thread, params);
        blank.add(thread);
        log?.(`codex-front: thread ${threadId} had no rollout to resume (no message yet); the TUI goes on in ${thread}`);
        toClient({ ...answer, id });
      });
      upstream.send(JSON.stringify({ id: ownId, method: "thread/start", params }));
    }

    async function userShell(id: unknown, params: { threadId?: unknown; command?: unknown; timeoutMs?: unknown }): Promise<void> {
      const { threadId, command } = params;
      if (typeof threadId !== "string" || typeof command !== "string" || !command.trim()) {
        toClient({ id, error: { code: -32602, message: "thread/shellCommand takes a threadId and a command" } });
        return;
      }
      const timeoutMs = typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.min(params.timeoutMs, SHELL_MS) : SHELL_MS;
      const cwd = cwds.get(threadId) ?? opts.cwd;
      const turnId = randomUUID();
      const itemId = randomUUID();
      const startedAt = Date.now();
      const item = { type: "commandExecution", id: itemId, pluginId: null, scriptPath: null, command: shown(command), cwd, processId: null, source: "userShell", commandActions: [{ type: "unknown", command }] };
      const turn = (status: string, completedAt: number | null) => ({ id: turnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status, error: null, startedAt: Math.floor(startedAt / 1000), completedAt: completedAt === null ? null : Math.floor(completedAt / 1000), durationMs: completedAt === null ? null : completedAt - startedAt });
      toClient({ id, result: {} });
      toClient({ method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: [] } }, emittedAtMs: Date.now() });
      toClient({ method: "turn/started", params: { threadId, turn: turn("inProgress", null) }, emittedAtMs: Date.now() });
      toClient({ method: "item/started", params: { item: { ...item, status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null, startedAtMs: startedAt, completedAtMs: null }, threadId, turnId, startedAtMs: startedAt }, emittedAtMs: Date.now() });
      opts.touch?.start();
      let exitCode: number | null = null;
      let output = "";
      try {
        const ran = await opts.run({ argv: ["bash", "-lc", command], cwd, timeoutMs });
        const both = `${ran.stdout}${ran.stderr}`;
        exitCode = ran.exitCode;
        output = ran.timedOut ? `${both}${both.endsWith("\n") || !both ? "" : "\n"}[timed out after ${Math.round(timeoutMs / 1000)} s]\n` : both;
      } catch (error) {
        output = `agentrun: the command did not run in the box: ${(error as Error).message}\n`;
      } finally {
        opts.touch?.end(Date.now());
      }
      const completedAt = Date.now();
      if (output) toClient({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId, delta: output }, emittedAtMs: Date.now() });
      toClient({ method: "item/completed", params: { item: { ...item, status: exitCode === 0 ? "completed" : "failed", aggregatedOutput: output, exitCode, durationMs: completedAt - startedAt, startedAtMs: startedAt, completedAtMs: completedAt }, threadId, turnId, contentTokenCount: null, completedAtMs: completedAt }, emittedAtMs: Date.now() });
      toClient({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } }, emittedAtMs: Date.now() });
      toClient({ method: "turn/completed", params: { threadId, turn: turn("completed", completedAt) }, emittedAtMs: Date.now() });
      if (upstream.readyState === WebSocket.OPEN) {
        const text = userShellRecord(command, exitCode, completedAt - startedAt, output);
        upstream.send(JSON.stringify({ id: `${OWN}${++own}`, method: "thread/inject_items", params: { threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] } }));
      }
      log?.(`codex-front: a person's command ran in the box (exit ${exitCode ?? "signal"}, ${completedAt - startedAt} ms)`);
    }

    async function viewCommand(id: unknown, params: ExecParams): Promise<void> {
      const refuse = (message: string): void => void toClient({ id, error: { code: -32602, message } });
      const argv = params.command;
      if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === "string")) return refuse("command/exec takes a command: a non-empty argv");
      // A terminal, or a command whose output streams or that takes input, needs a process kept open here: not offered.
      if (params.tty || params.streamStdin || params.streamStdoutStderr) return refuse("command/exec on an AgentRun session runs a command to its end: no terminal, streamed output or input");
      const unset = Object.entries(params.env ?? {}).filter(([, value]) => value === null).map(([key]) => key);
      const env = Object.fromEntries(Object.entries(params.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      const timeoutMs = params.disableTimeout ? SHELL_MS : typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.min(params.timeoutMs, SHELL_MS) : EXEC_MS;
      opts.touch?.start();
      try {
        const ran = await opts.run({
          argv: unset.length ? ["env", ...unset.flatMap((key) => ["-u", key]), ...argv] : argv,
          cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : opts.cwd,
          timeoutMs,
          ...(Object.keys(env).length ? { env } : {}),
          ...(!params.disableOutputCap && typeof params.outputBytesCap === "number" && params.outputBytesCap > 0 ? { maxOutput: params.outputBytesCap } : {}),
        });
        // A command its time cut ends as a shell says one a timeout killed (124); one a signal ended, as 128 + 9.
        toClient({ id, result: { exitCode: ran.timedOut ? 124 : (ran.exitCode ?? 137), stdout: ran.stdout, stderr: ran.stderr } });
      } catch (error) {
        toClient({ id, error: { code: -32603, message: `agentrun: the command did not run in the box: ${(error as Error).message}` } });
      } finally {
        opts.touch?.end(Date.now());
      }
    }
  }

  await new Promise<void>((resolve, reject) => (http.once("error", reject), http.listen(0, opts.bind, () => resolve())));
  return {
    port: (http.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
