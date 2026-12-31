// EXPERIMENTAL (codex-attach.ts): the front of a pane's Codex session, between the server's attach proxy and
// `codex app-server`. app-server runs on the runner, so the front offers a TUI only the methods a TUI needs, each screened
// (codex-front-methods.ts), and refuses every other. It answers two itself, the TUI's own commands: a person's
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
// Each thread the TUI starts is given its rollout at once: the front appends an item of type `other` to it
// (`thread/inject_items`), which Codex keeps out of the model's input and out of the rollout's history. Codex writes a
// thread's rollout only at its first message, and the TUI resumes its thread each time its connection comes back (a
// network drop, a server restart). A thread with no rollout can't be resumed ("no rollout found"), so without this the TUI
// paused a conversation it had opened and not yet written in, as unavailable, until it was relaunched.
//
// One answer is narrowed: the model list (`model/list`, /model's picker) names the session's model alone, with no
// upgrade to offer. The run's model proxy sends every request on the run's model, so another one picked there would be
// shown and never used.
//
// Who may connect: the caller whose bearer is the session's token (the server's attach proxy puts it in place of the
// person's own, agent-attach.ts), checked here in constant time; any other is refused 401 before a WebSocket opens.
// app-server listens on nothing (it runs in the pane's jail, on its stdin and stdout), so the front is the one check.
// Every TUI let in shares app-server's one connection (codex-upstream.ts), each screened here first, the same way.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { shellLimit, type ShellBudget } from "./shell-budget.js";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { PANE_NOTIFICATIONS, screen } from "./codex-front-methods.js";
import type { RpcMessage, Upstream, UpstreamClient } from "./codex-upstream.js";

/** A command for the run's computer: its argv, folder, time, the environment it adds, the bytes kept of each stream, and
 *  the signal that stops it there (a person's interrupt of their own `!command`). */
export type FrontCommand = { readonly argv: readonly string[]; readonly cwd: string; readonly timeoutMs: number; readonly env?: Readonly<Record<string, string>>; readonly maxOutput?: number; readonly signal?: AbortSignal };
export type FrontRun = (command: FrontCommand) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/** A dispatched command whose result could not be confirmed or returned to this session. */
export class CommandOutcomeUnknown extends Error {
  constructor() {
    super("The command may have run in the box. Check its effects before retrying.");
  }
}

const commandFailure = (error: unknown) => error instanceof CommandOutcomeUnknown
  ? `agentrun: ${error.message}`
  : `agentrun: the command did not run in the box: ${(error as Error).message}`;

export type CodexFrontOptions = {
  readonly shellBudget?: ShellBudget;
  /** app-server's one connection (codex-upstream.ts), which every TUI let in shares. */
  readonly upstream: Upstream;
  /** The session's token: a caller is let in only on `Authorization: Bearer <token>`. */
  readonly token: string;
  /** Where the front listens (the runner's live bind, loopback otherwise). */
  readonly bind: string;
  /** Runs a command in the run's computer: its exit, its streams, and whether its time ran out. */
  readonly run: FrontRun;
  /** The session's model, by its id in Codex's list: the one model/list answers with. Absent: the list as it is. */
  readonly model?: string;
  /** The box's folder: a thread's folder when app-server never said it, and the one folder a TUI may name. */
  readonly cwd: string;
  /** Codex's home on the runner (CODEX_HOME): a TUI may name Codex's own skills and this session's threads in it. */
  readonly home?: string;
  /** The session's activity clock (codex-attach.ts): a connected TUI is an attach, a running command is work. */
  readonly clock?: { readonly attach: { start(): void; end(at: number): void }; readonly work: { start(): void; end(at: number): void } };
  readonly log?: (line: string) => void;
};

export type CodexFront = { readonly port: number; close(end?: SessionEnd): Promise<void> };

/** What a session's attached clients are told as it stops, in a WebSocket close frame. */
export type SessionEnd = { readonly code: number; readonly reason: string };
/** The run ended (a person's stop or cancel): the client has nothing to attach to again. */
export const RUN_ENDED: SessionEnd = { code: 1000, reason: "the run ended" };
/** The session stopped while its run goes on (it parked, its runner stopped): a client may attach again. */
export const SESSION_GONE: SessionEnd = { code: 1001, reason: "the session stopped" };
/** The run paused with nothing to do (idle-pause.ts): a client attaches again when a person asks it to, or once a
 *  message has woken the run. */
export const RUN_PAUSED: SessionEnd = { code: 1000, reason: "the run is paused" };
/** How long a client told the session's end has to answer its close frame before it is dropped. */
export const END_GRACE_MS = 1_000;

/** Each client told the session's `end` in a close frame, then dropped once it answers or END_GRACE_MS passes. A frame is
 *  data to every hop between (the server's attach proxy, a TLS edge), passed on at once, where an edge may hold a bare
 *  TCP close for seconds: the client sees the end as it happens. */
export async function endClients(clients: Iterable<WebSocket>, end: SessionEnd = SESSION_GONE): Promise<void> {
  await Promise.all([...clients].map((client) => new Promise<void>((resolve) => {
    if (client.readyState === WebSocket.CLOSED) return resolve();
    const timer = setTimeout(() => (client.terminate(), resolve()), END_GRACE_MS);
    client.once("close", () => (clearTimeout(timer), resolve()));
    if (client.readyState === WebSocket.OPEN) client.close(end.code, end.reason);
  })));
}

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
/** A person's command as Codex shows one: `/bin/bash -c` and the command, quoted. */
const shown = (command: string) => `/bin/bash -c ${quoted(command)}`;

/** A person's command's output as its record keeps it: its first RECORD_CHARS, and how much more there was. */
export function recordOutput(output: string): string {
  // Cut at a whole character: one unit fewer when the cut would split a surrogate pair (an emoji), whose first half alone
  // would make the record one app-server refuses.
  const end = RECORD_CHARS - (/[\uD800-\uDBFF]/.test(output[RECORD_CHARS - 1] ?? "") && /[\uDC00-\uDFFF]/.test(output[RECORD_CHARS] ?? "") ? 1 : 0);
  return output.length > RECORD_CHARS ? `${output.slice(0, end)}\n[... ${output.length - end} more characters not kept]` : output;
}

/** What the model is given after a person's command: Codex's own record of one. */
export function userShellRecord(command: string, exitCode: number | null | undefined, ms: number, output: string): string {
  const kept = recordOutput(output);
  return `<user_shell_command>\n<command>\n${command}\n</command>\n<result>\nExit code: ${exitCode === undefined ? "unknown" : exitCode ?? "none (ended by a signal)"}\nDuration: ${(ms / 1000).toFixed(4)} seconds\nOutput:\n${kept}\n</result>\n</user_shell_command>`;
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

/** A close frame's reason: at most 123 bytes of UTF-8 (RFC 6455; ws throws past it), cut at a character. */
export const closeReason = (text: string): string => {
  let out = text;
  while (Buffer.byteLength(out) > 123) out = [...out].slice(0, -1).join("");
  return out;
};

export async function startCodexFront(opts: CodexFrontOptions): Promise<CodexFront> {
  const { log } = opts;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 << 20 });
  const sockets = new Set<WebSocket>();
  /** The attached TUIs, told the session's end at its close (endClients). */
  const clients = new Set<WebSocket>();
  /** A person's `!command`s running, by the turn the front made for each: an interrupt of that turn (from any attached
   *  TUI) stops the command in the sandbox, since app-server, which never saw the turn, could not. */
  const shells = new Map<string, AbortController>();
  const http = createServer((_req, res) => res.writeHead(426, { connection: "close" }).end());
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = digest(`Bearer ${opts.token}`);
  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const given = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (!timingSafeEqual(digest(given), expected)) {
      // Said without the header: a near miss of the token is the token.
      log?.(`codex-front: refused a caller ${given ? "with another bearer" : "with no bearer"} (401)`);
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      sockets.add(client);
      clients.add(client);
      pump(client);
    });
  });

  function pump(client: WebSocket): void {
    const cwds = new Map<string, string>();
    /** The ids of the TUI's model/list and thread/start requests still unanswered. */
    const lists = new Set<unknown>();
    const starts = new Set<unknown>();
    let own = 0;
    const toClient = (message: unknown) => client.readyState === WebSocket.OPEN && client.send(JSON.stringify(message));
    opts.clock?.attach.start();
    let gone = false;
    const settle = () => {
      if (!gone) {
        gone = true;
        opts.clock?.attach.end(Date.now());
      }
      sockets.delete(client);
      clients.delete(client);
      upstream.close();
    };
    // The TUI's end leaves app-server's connection to the others; app-server's end closes every TUI's, said why.
    const upstream: UpstreamClient = opts.upstream.attach({
      message: (message) => fromUpstream(message),
      ended: (reason) => {
        settle();
        if (client.readyState === WebSocket.OPEN) client.close(1011, closeReason(`app-server ended: ${reason}`));
        else client.terminate();
      },
    });
    client.on("close", settle).on("error", () => (settle(), client.terminate()));

    function fromUpstream(message: RpcMessage): void {
      if (typeof message.id === "string" && message.id.startsWith(OWN)) {
        if (message.error) log?.(`codex-front: app-server refused the front's ${message.id}: ${JSON.stringify(message.error).slice(0, 300)}`);
        return;
      }
      // A thread's folder, from whichever of app-server's messages names the thread (thread/started, a start's or a
      // resume's answer).
      const thread = ((message.params as { thread?: unknown } | undefined)?.thread ?? (message.result as { thread?: unknown } | undefined)?.thread) as { id?: unknown; cwd?: unknown; environments?: { cwd?: unknown }[] } | undefined;
      const cwd = thread?.environments?.[0]?.cwd ?? thread?.cwd;
      if (typeof thread?.id === "string" && typeof cwd === "string") cwds.set(thread.id, cwd);
      // The thread the TUI started gets its rollout before the TUI learns its id, so whatever the TUI sends about it
      // comes after; app-server's answer to the item is the front's own.
      // An answer (no method): app-server's own requests have ids of their own, which may equal a TUI's.
      const answer = message.method === undefined && message.id !== undefined;
      if (answer && starts.delete(message.id) && typeof thread?.id === "string" && upstream.open) {
        upstream.send({ id: `${OWN}${++own}`, method: "thread/inject_items", params: { threadId: thread.id, items: [{ type: "other" }] } });
      }
      if (answer && lists.delete(message.id)) {
        const result = message.result as { data?: unknown } | undefined;
        const ours = Array.isArray(result?.data) ? (result.data as Record<string, unknown>[]).filter((entry) => entry.model === opts.model || entry.id === opts.model) : [];
        if (ours.length) return void toClient({ ...message, result: { ...result, data: ours.map((entry) => ({ ...entry, isDefault: true, upgrade: null, upgradeInfo: null, availabilityNux: null })), nextCursor: null } });
      }
      toClient(message);
    }

    // Deny by default (codex-front-methods.ts): a request goes on only as its method's rule screens it, a notification only
    // when it is one app-server is sent, and a reply to app-server's own request (an approval, an answer) as it is. Each
    // goes as the front read it, written again, so app-server reads the params that were screened and nothing else.
    const toUpstream = (message: RpcMessage) => upstream.send(message);
    client.on("message", (data, binary) => {
      const message = binary ? undefined : parse(data);
      if (!message) return void log?.("codex-front: a TUI frame that is no JSON-RPC message was dropped");
      const { id, method } = message;
      if (typeof method !== "string") {
        if (id !== undefined && id !== null && ("result" in message || "error" in message)) toUpstream({ id, ...("error" in message ? { error: message.error } : { result: message.result }) });
        else log?.("codex-front: a TUI message with no method that answers nothing was dropped");
        return;
      }
      if (id === undefined || id === null) {
        if (PANE_NOTIFICATIONS.includes(method)) toUpstream(message);
        else log?.(`codex-front: the TUI's ${method.slice(0, 80)} notification is not offered in a pane: dropped`);
        return;
      }
      // A rule that throws on a shape it never expected refuses that request: this callback runs on the runner, where an
      // exception left uncaught ends the process and every run it holds.
      let screened: ReturnType<typeof screen>;
      try {
        screened = screen(method, message.params, { root: opts.cwd, ...(opts.home ? { home: opts.home } : {}) });
      } catch (error) {
        log?.(`codex-front: the TUI's ${method.slice(0, 80)} could not be screened, refused: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
        return void toClient({ id, error: { code: -32602, message: `agentrun: ${method.slice(0, 80)}'s params could not be read` } });
      }
      if (screened === "front") {
        if (method === "thread/shellCommand") void userShell(id, (message.params ?? {}) as { threadId?: unknown; command?: unknown; timeoutMs?: unknown });
        else void viewCommand(id, (message.params ?? {}) as ExecParams);
        return;
      }
      if ("refuse" in screened) {
        log?.(`codex-front: refused the TUI's ${method.slice(0, 80)}: ${screened.refuse.message}`);
        return void toClient({ id, error: screened.refuse });
      }
      const interrupted = method === "turn/interrupt" ? shells.get(String((screened.params as { turnId?: unknown } | undefined)?.turnId)) : undefined;
      if (interrupted) {
        interrupted.abort();
        return void toClient({ id, result: {} });
      }
      if (screened.dropped?.length) log?.(`codex-front: the TUI's ${method} went without ${screened.dropped.join(", ").slice(0, 400)}`);
      if (method === "model/list" && opts.model) lists.add(id);
      if (method === "thread/start") starts.add(id);
      toUpstream({ ...message, params: screened.params });
    });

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
      opts.clock?.work.start();
      const stop = new AbortController();
      shells.set(turnId, stop);
      let exitCode: number | null | undefined;
      let output = "";
      let ran = false;
      try {
        const limit = opts.shellBudget && await shellLimit(opts.shellBudget, stop.signal);
        if (limit) output = `${limit}\n`;
        else {
          ran = true;
          const result = await opts.run({ argv: ["bash", "-c", command], cwd, timeoutMs, signal: stop.signal });
          const both = `${result.stdout}${result.stderr}`;
          exitCode = result.exitCode;
          output = result.timedOut ? `${both}${both.endsWith("\n") || !both ? "" : "\n"}[timed out after ${Math.round(timeoutMs / 1000)} s]\n` : both;
        }
      } catch (error) {
        output = stop.signal.aborted
          ? ran ? "[interrupted: the command was stopped in the box]\n" : "[interrupted: the command was stopped before it began]\n"
          : `${commandFailure(error)}\n`;
      } finally {
        shells.delete(turnId);
        opts.clock?.work.end(Date.now());
      }
      const status = stop.signal.aborted ? "interrupted" : "completed";
      const completedAt = Date.now();
      if (output) toClient({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId, delta: output }, emittedAtMs: Date.now() });
      toClient({ method: "item/completed", params: { item: { ...item, status: exitCode === 0 ? "completed" : "failed", aggregatedOutput: output, exitCode: exitCode ?? null, durationMs: completedAt - startedAt, startedAtMs: startedAt, completedAtMs: completedAt }, threadId, turnId, contentTokenCount: null, completedAtMs: completedAt }, emittedAtMs: Date.now() });
      toClient({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } }, emittedAtMs: Date.now() });
      toClient({ method: "turn/completed", params: { threadId, turn: turn(status, completedAt) }, emittedAtMs: Date.now() });
      if (!ran) return;
      if (upstream.open) {
        const text = userShellRecord(command, exitCode, completedAt - startedAt, output);
        upstream.send({ id: `${OWN}${++own}`, method: "thread/inject_items", params: { threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] } });
      }
      if (exitCode === undefined) log?.("codex-front: no confirmed result for a person's command");
      else log?.(`codex-front: a person's command ran in the box (exit ${exitCode ?? "signal"}, ${completedAt - startedAt} ms)`);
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
      opts.clock?.work.start();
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
        toClient({ id, error: { code: -32603, message: commandFailure(error) } });
      } finally {
        opts.clock?.work.end(Date.now());
      }
    }
  }

  await new Promise<void>((resolve, reject) => (http.once("error", reject), http.listen(0, opts.bind, () => resolve())));
  return {
    port: (http.address() as AddressInfo).port,
    close: async (end = SESSION_GONE) => {
      await endClients(clients, end);
      for (const socket of sockets) socket.terminate();
      for (const stop of shells.values()) stop.abort();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
