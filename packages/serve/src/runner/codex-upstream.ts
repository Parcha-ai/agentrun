// EXPERIMENTAL (codex-front.ts): the one connection to a pane's `codex app-server`, shared by every TUI attached to the
// pane. app-server runs in the pane's jail (codex-attach.ts), which lets it listen on nothing, so it speaks JSON-RPC on
// its stdin and stdout (`--listen stdio://`, one JSON message per line) and has one client for its life: this. Each TUI
// the front lets in is a client of this connection instead, and it does for them what app-server did for each of its
// own connections:
//
// - initialize: sent once, at start, with the capabilities Codex's own TUI asks for (UPSTREAM_INITIALIZE). A TUI's
//   initialize is answered with app-server's answer to that one and changes nothing: no TUI opts the session into
//   anything another hasn't.
// - ids: a TUI's request goes on under an id of this connection's (`c<client>-<n>`), and its answer comes back under the
//   TUI's own id, so two TUIs that both say 1 each get their own answer.
// - threads: a TUI that starts, resumes or forks a thread is subscribed to it, as app-server subscribes the connection
//   that asks. A thread's turn and item events go to its subscribers; app-server's broadcasts (a thread started, its
//   status, name or archive changed, an account or skills change, and any message that names no thread) go to every
//   TUI. A thread no TUI asked for (a sub-agent Codex starts) is every TUI's, as app-server gives it to every connection.
//   A thread that started while a TUI's start, resume or fork is still unanswered waits, its events held, until that
//   answer says whose it is. A thread whose last TUI goes is unsubscribed here too, so app-server may unload it.
// - app-server's own requests (an approval, a question, an elicitation): app-server sends one to every connection on
//   its thread and takes the first answer. Here it goes to exactly one TUI: the thread's subscriber that was used last.
//   Only that TUI's answer goes on, once; any other is dropped. When that TUI goes, or unsubscribes, the request is sent
//   to the thread's next subscriber; with none, it is held for the next TUI that subscribes, for HOLD_MS, and then
//   refused. A refusal is a JSON-RPC error, which app-server reads, for every request it sends, as a decline: a command
//   or a change not approved, an elicitation declined, no permission granted, no answer given. A request that names no
//   thread (a ChatGPT token refresh, an attestation) is refused at once: the session's model key is the runner's.
//   app-server sends a pending request again when a thread is resumed; one already here is not sent twice.
//
// app-server's stdout carries its JSON-RPC alone (its logs go to stderr, which codex-attach.ts logs and never reads as
// protocol). A line that is no JSON-RPC message is logged and dropped, never thrown on.
import type { Readable, Writable } from "node:stream";

export type RequestId = string | number;
export type RpcMessage = Record<string, unknown>;

/** How long a request of app-server's waits for a TUI on its thread before it is refused. */
export const HOLD_MS = 10 * 60_000;
/** The longest line app-server may write: a longer one is dropped, said so (a TUI's own frames are capped the same). */
export const MAX_LINE = 256 << 20;

/** app-server's notifications that it sends to every connection, whichever thread they name. */
export const BROADCAST: readonly string[] = [
  "thread/started",
  "thread/status/changed",
  "thread/archived",
  "thread/unarchived",
  "thread/closed",
  "thread/name/updated",
  "thread/goal/updated",
  "thread/goal/cleared",
  "skills/changed",
  "account/updated",
];

/** The requests that subscribe the TUI that asks to the thread in their answer. */
const SUBSCRIBING = ["thread/start", "thread/resume", "thread/fork"];

/** The one initialize app-server is sent: what Codex's own TUI sends (its client name, the experimental API, a human
 *  approval where Codex asks for one), never a TUI's. */
export function upstreamInitialize(version: string): RpcMessage {
  return {
    clientInfo: { name: "codex-tui", title: null, version },
    capabilities: { experimentalApi: true, requiredHumanApproval: true, mcpServerOpenaiFormElicitation: false, optOutNotificationMethods: [] },
  };
}

/** One TUI's end of the connection. `send` takes a JSON-RPC message the front has already screened. */
export type UpstreamClient = {
  readonly open: boolean;
  send(message: RpcMessage): void;
  close(): void;
};

export type Upstream = {
  /** app-server's answer to the one initialize; rejects when it refused it or ended first. */
  readonly ready: Promise<unknown>;
  /** A TUI joins: `message` gets what is the TUI's, `ended` once when app-server's output ends. */
  attach(handlers: { message(message: RpcMessage): void; ended(reason: string): void }): UpstreamClient;
  /** Every TUI's end, and each request still held, dropped (app-server is being stopped). */
  close(): void;
};

export type UpstreamOptions = {
  /** app-server's stdin and stdout. */
  readonly input: Writable;
  readonly output: Readable;
  /** The pinned Codex's version, as the TUI names its own in initialize. */
  readonly version: string;
  readonly holdMs?: number;
  /** The longest line read (MAX_LINE); smaller in tests. */
  readonly maxLine?: number;
  readonly log?: (line: string) => void;
  /** Each message as app-server can read it: the Codex adapter's `wellFormed`. Text cut by UTF-16 index through an emoji
   *  holds half a character, which JSON.stringify writes as a `\udXXX` escape; app-server refuses a line with one, drops
   *  the whole message and says nothing, so a request sent that way is never answered. */
  readonly wellFormed: <T>(value: T) => T;
};

type Client = {
  readonly no: number;
  readonly handlers: { message(message: RpcMessage): void; ended(reason: string): void };
  readonly subs: Set<string>;
  /** The TUI's requests still unanswered: its own id (keyOf) to the id each went to app-server under. */
  readonly asked: Map<string, string>;
  used: number;
  open: boolean;
  initialized: boolean;
};
type Pending = { readonly client: Client; readonly id: RequestId; readonly method: string };
type Held = { readonly message: RpcMessage; readonly threadId: string; to?: Client; timer?: NodeJS.Timeout };

/** app-server's methods that name an earlier request of the same connection by its id (`params.requestId`). */
export const CANCELS: readonly string[] = ["thread/search/cancel", "thread/search/stream/cancel", "thread/sample/cancel", "userVerification/cancel"];

const INIT_ID = "agentrun-upstream-initialize";
const OWN = "agentrun-upstream-";

/** The thread a message of app-server's is about, when it names one. */
export function threadOf(message: RpcMessage): string | undefined {
  const params = message.params as { threadId?: unknown; conversationId?: unknown; thread?: { id?: unknown } } | undefined;
  const id = params?.threadId ?? params?.conversationId ?? params?.thread?.id;
  return typeof id === "string" ? id : undefined;
}

const isId = (id: unknown): id is RequestId => typeof id === "string" || typeof id === "number";
/** A request id as a key: the string "5" and the number 5 are two ids to app-server. */
const keyOf = (id: RequestId) => JSON.stringify(id);

export function startUpstream(opts: UpstreamOptions): Upstream {
  const { log } = opts;
  const holdMs = opts.holdMs ?? HOLD_MS;
  const maxLine = opts.maxLine ?? MAX_LINE;
  const clients = new Set<Client>();
  const pending = new Map<string, Pending>();
  const held = new Map<string, Held>();
  /** Threads that started while a subscribing request was unanswered, with their events held until it is. */
  const unclaimed = new Map<string, RpcMessage[]>();
  let claims = 0;
  let clientNo = 0;
  let seq = 0;
  let used = 0;
  let ended = false;

  const write = (message: RpcMessage) => {
    if (ended || opts.input.destroyed || !opts.input.writable) return;
    opts.input.write(`${JSON.stringify(opts.wellFormed(message))}\n`);
  };
  const deliver = (client: Client, message: RpcMessage) => {
    if (client.open) client.handlers.message(message);
  };
  const subscribers = (threadId: string) => [...clients].filter((client) => client.subs.has(threadId));

  let initDone: (result: unknown) => void = () => undefined;
  let initFailed: (error: Error) => void = () => undefined;
  const ready = new Promise<unknown>((resolve, reject) => ((initDone = resolve), (initFailed = reject)));
  ready.catch(() => undefined);
  let initResult: unknown;
  ready.then((result) => (initResult = result), () => undefined);

  // A request of app-server's goes to one TUI: the thread's subscriber used last; with none, it waits for one.
  const route = (entry: Held) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    const to = subscribers(entry.threadId).sort((a, b) => b.used - a.used)[0];
    entry.to = to;
    if (to) return deliver(to, entry.message);
    entry.timer = setTimeout(() => refuse(entry, `no TUI was attached to its thread for ${Math.round(holdMs / 1000)} s`), holdMs);
    entry.timer.unref?.();
  };
  const refuse = (entry: Held, why: string) => {
    const key = keyOf(entry.message.id as RequestId);
    if (held.get(key) !== entry) return;
    held.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    log?.(`codex-upstream: app-server's ${String(entry.message.method).slice(0, 80)} refused: ${why}`);
    write({ id: entry.message.id, error: { code: -32000, message: `agentrun: ${why}` } });
  };
  const subscribe = (client: Client, threadId: string) => {
    client.subs.add(threadId);
    const waiting = unclaimed.get(threadId);
    if (waiting) {
      unclaimed.delete(threadId);
      for (const message of waiting) deliver(client, message);
    }
    for (const entry of held.values()) if (entry.threadId === threadId && !entry.to?.open) route(entry);
  };
  // No subscribing request is unanswered: a thread still unclaimed is one no TUI asked for, so every TUI's.
  const settleClaims = () => {
    if (claims > 0) return;
    for (const threadId of [...unclaimed.keys()]) {
      const waiting = unclaimed.get(threadId)!;
      unclaimed.delete(threadId);
      for (const client of clients) client.subs.add(threadId);
      for (const message of waiting) for (const client of clients) deliver(client, message);
      for (const entry of held.values()) if (entry.threadId === threadId && !entry.to?.open) route(entry);
    }
  };
  // A thread no TUI is subscribed to any longer: app-server is told, so it may unload it once idle. Its held requests
  // stay held (a resume subscribes again).
  const leave = (client: Client, threadId: string) => {
    client.subs.delete(threadId);
    for (const entry of held.values()) if (entry.threadId === threadId && entry.to === client) route(entry);
    if (!subscribers(threadId).length) write({ id: `${OWN}${++seq}`, method: "thread/unsubscribe", params: { threadId } });
  };

  const fromApp = (message: RpcMessage) => {
    const { id, method } = message;
    if (typeof method !== "string") {
      if (!isId(id) || !("result" in message || "error" in message)) return void log?.("codex-upstream: app-server wrote a message that is no request, notification or answer: dropped");
      if (id === INIT_ID) {
        if ("error" in message) return initFailed(new Error(`app-server refused the session's initialize: ${JSON.stringify(message.error).slice(0, 300)}`));
        return initDone(message.result);
      }
      if (typeof id === "string" && id.startsWith(OWN)) {
        if ("error" in message) log?.(`codex-upstream: app-server refused ${id}: ${JSON.stringify(message.error).slice(0, 300)}`);
        return;
      }
      const asked = typeof id === "string" ? pending.get(id) : undefined;
      if (!asked) return void log?.(`codex-upstream: an answer to no request of a TUI's (${String(id).slice(0, 80)}): dropped`);
      pending.delete(id as string);
      asked.client.asked.delete(keyOf(asked.id));
      if (SUBSCRIBING.includes(asked.method)) {
        claims -= 1;
        const threadId = (message.result as { thread?: { id?: unknown } } | undefined)?.thread?.id;
        if (typeof threadId === "string") {
          if (asked.client.open) subscribe(asked.client, threadId);
          else {
            unclaimed.delete(threadId);
            if (!subscribers(threadId).length) write({ id: `${OWN}${++seq}`, method: "thread/unsubscribe", params: { threadId } });
          }
        }
      }
      deliver(asked.client, { ...message, id: asked.id });
      return settleClaims();
    }
    if (isId(id)) {
      const key = keyOf(id);
      const known = held.get(key);
      // A resume makes app-server send its thread's pending requests again, under the same ids.
      if (known) return void (known.to?.open ? undefined : route(known));
      const threadId = threadOf(message);
      const entry: Held = { message, threadId: threadId ?? "" };
      held.set(key, entry);
      if (!threadId) return refuse(entry, "a pane's TUI answers only its threads' requests");
      return route(entry);
    }
    if (method === "serverRequest/resolved") {
      const requestId = (message.params as { requestId?: unknown } | undefined)?.requestId;
      const entry = isId(requestId) ? held.get(keyOf(requestId)) : undefined;
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        held.delete(keyOf(requestId as RequestId));
      }
    }
    const threadId = threadOf(message);
    if (method === "thread/started" && threadId && !subscribers(threadId).length && !unclaimed.has(threadId)) {
      if (claims > 0) unclaimed.set(threadId, []);
      else for (const client of clients) client.subs.add(threadId);
    }
    if (!threadId || BROADCAST.includes(method)) {
      for (const client of clients) deliver(client, message);
      return;
    }
    const waiting = unclaimed.get(threadId);
    if (waiting) return void waiting.push(message);
    for (const client of subscribers(threadId)) deliver(client, message);
  };

  // app-server's stdout, line by line. A line too long, or not JSON, is logged and dropped.
  let buffer = "";
  let skipping = false;
  opts.output.setEncoding("utf8");
  opts.output.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      if (!line.trim()) continue;
      if (line.length > maxLine) {
        log?.(`codex-upstream: app-server wrote a line longer than ${maxLine} characters: dropped`);
        continue;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        log?.(`codex-upstream: app-server wrote a line that is no JSON (${line.length} characters): dropped`);
        continue;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        log?.("codex-upstream: app-server wrote JSON that is no JSON-RPC message: dropped");
        continue;
      }
      try {
        fromApp(message as RpcMessage);
      } catch (error) {
        log?.(`codex-upstream: a message of app-server's could not be handled: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      }
    }
    if (buffer.length > maxLine) {
      log?.(`codex-upstream: app-server wrote a line longer than ${maxLine} characters: dropped`);
      buffer = "";
      skipping = true;
    }
  });
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    initFailed(new Error(`app-server ended before it answered the session's initialize (${reason})`));
    for (const entry of held.values()) if (entry.timer) clearTimeout(entry.timer);
    held.clear();
    for (const client of [...clients]) {
      clients.delete(client);
      if (client.open) {
        client.open = false;
        client.handlers.ended(reason);
      }
    }
  };
  opts.output.once("end", () => end("its output ended"));
  opts.output.once("close", () => end("its output closed"));
  opts.output.once("error", (error) => end(`its output failed: ${error.message}`));
  opts.input.on("error", (error) => log?.(`codex-upstream: app-server's input failed: ${error.message}`));

  write({ id: INIT_ID, method: "initialize", params: upstreamInitialize(opts.version) });
  void ready.then(() => write({ method: "initialized" }), () => undefined);

  return {
    ready,
    attach(handlers) {
      const client: Client = { no: ++clientNo, handlers, subs: new Set(), asked: new Map(), used: ++used, open: !ended, initialized: false };
      if (ended) queueMicrotask(() => handlers.ended("app-server has ended"));
      else clients.add(client);
      return {
        get open() {
          return client.open;
        },
        send(message) {
          if (!client.open) return;
          const { id, method } = message;
          if (typeof method !== "string") {
            // An answer to app-server's own request: only from the TUI it was sent to, and only once.
            const entry = isId(id) ? held.get(keyOf(id)) : undefined;
            if (!entry || entry.to !== client) return void log?.(`codex-upstream: a TUI's answer to a request it was not sent (${String(id).slice(0, 80)}): dropped`);
            held.delete(keyOf(id as RequestId));
            if (entry.timer) clearTimeout(entry.timer);
            return write(message);
          }
          if (!isId(id)) {
            // app-server was told `initialized` once, for every TUI.
            if (method !== "initialized") write(message);
            return;
          }
          client.used = ++used;
          if (method === "initialize") {
            if (client.initialized) return deliver(client, { id, error: { code: -32600, message: "Already initialized" } });
            client.initialized = true;
            void ready.then(
              () => deliver(client, { id, result: initResult }),
              (error: Error) => deliver(client, { id, error: { code: -32603, message: `agentrun: ${error.message}` } }),
            );
            return;
          }
          if (method === "thread/unsubscribe") {
            const threadId = (message.params as { threadId?: unknown } | undefined)?.threadId;
            if (typeof threadId !== "string" || !client.subs.has(threadId)) return deliver(client, { id, result: { status: "notSubscribed" } });
            leave(client, threadId);
            return deliver(client, { id, result: { status: "unsubscribed" } });
          }
          const upstreamId = `c${client.no}-${++seq}`;
          pending.set(upstreamId, { client, id, method });
          client.asked.set(keyOf(id), upstreamId);
          if (SUBSCRIBING.includes(method)) claims += 1;
          // A cancel names its request by the TUI's own id: app-server knows it by the id it went on. One this TUI has
          // no open request under names an id no request has, so it cancels nothing (never another TUI's).
          const params = message.params as { requestId?: unknown } | undefined;
          if (CANCELS.includes(method) && params && typeof params === "object" && "requestId" in params) {
            const target = isId(params.requestId) ? client.asked.get(keyOf(params.requestId)) : undefined;
            return write({ ...message, id: upstreamId, params: { ...params, requestId: target ?? `${OWN}none-${++seq}` } });
          }
          write({ ...message, id: upstreamId });
        },
        close() {
          if (!client.open) return;
          client.open = false;
          clients.delete(client);
          for (const threadId of [...client.subs]) leave(client, threadId);
        },
      };
    },
    close() {
      end("the session stopped");
    },
  };
}
