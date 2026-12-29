// The one way a CDP socket is opened from an AttachTarget: its dial URL with its headers (a relay's capability) when it has
// them, its driver URL otherwise. A dial's address and headers carry credentials, so no error names more than the host,
// a dial whose credential ends (`expiresAt`) is closed at that moment, and one with a limit (`maxMessageBytes`) takes no
// message past it.
import { randomUUID } from "node:crypto";
import type { AttachTarget } from "./host.js";

/** What a CDP socket is opened from. */
export type Dialable = Pick<AttachTarget, "sdkCdpUrl" | "dial">;

export const dialUrl = (target: Dialable): string => target.dial?.url ?? target.sdkCdpUrl;

/** A driver URL no browser can dial, for a target whose browser has no URL of its own (a relay that needs a header the
 *  browser cannot send). Unique per call, so a binding keyed on one never catches another session's socket; a driver
 *  refuses such a target by this marker, never by guessing from its headers. */
const PLACEHOLDER = "ws://127.0.0.1:1/no-browser-url/";
export const placeholderUrl = (id: string): string => `${PLACEHOLDER}${encodeURIComponent(id)}/${randomUUID()}`;
export const isPlaceholder = (url: string): boolean => typeof url === "string" && url.startsWith(PLACEHOLDER);

/** A URL's host, for messages: never its path, query or userinfo. */
function hostOf(url: string): string {
  try { return new URL(url).host || "an unnamed host"; } catch { return "an unreadable address"; }
}

/** What Node's WebSocket reads of the dispatcher it is given: how it sends the upgrade, and what it takes back. */
type Dispatcher = { dispatch(options: object, handler: object): boolean; readonly webSocketOptions?: object };
/** Where Node's own fetch and WebSocket find the process's dispatcher, a host's outbound proxy included. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
/** The most frames one message may come in, undici's own default: a dispatcher that names none has no bound. */
const MAX_FRAGMENTS = 131_072;

/** The process's dispatcher with a limit on what one socket receives, which undici reads there and nowhere else: it
 *  refuses a frame by the length its header gives, and counts a message's frames and its inflated bytes. The process's
 *  own is looked up at each dial, so an outbound proxy installed since still carries the socket. `read` tells whether the
 *  socket asked for the limit. */
function limited(maxMessageBytes: number): { dispatcher: Dispatcher; read(): boolean } {
  // Node puts its dispatcher in place as it loads its WebSocket.
  void globalThis.WebSocket;
  const base = (globalThis as unknown as Record<symbol, Dispatcher | undefined>)[GLOBAL_DISPATCHER];
  if (typeof base?.dispatch !== "function") throw new Error("this process has no dispatcher to limit");
  let read = false;
  return {
    dispatcher: {
      dispatch: (options, handler) => base.dispatch(options, handler),
      get webSocketOptions() { read = true; return { maxFragments: MAX_FRAGMENTS, maxPayloadSize: maxMessageBytes }; },
    },
    read: () => read,
  };
}

/** Opens a CDP socket on `target`. One with neither headers nor a limit is a plain `new WebSocket(url)`. */
export function openDial(target: Dialable): WebSocket {
  const url = dialUrl(target);
  const expiresAt = target.dial?.expiresAt;
  if (expiresAt !== undefined && !(expiresAt > Date.now())) throw new Error(`the CDP dial to ${hostOf(url)} has expired`);
  const headers = target.dial?.headers;
  const maxMessageBytes = target.dial?.maxMessageBytes;
  // undici reads 0 as no limit, so a limit that is not one is refused, never dropped.
  if (maxMessageBytes !== undefined && !(Number.isSafeInteger(maxMessageBytes) && maxMessageBytes > 0)) throw new Error(`the CDP dial to ${hostOf(url)} has a message limit that is not a positive whole number of bytes`);
  let limit: ReturnType<typeof limited> | undefined;
  let socket: WebSocket;
  try {
    limit = maxMessageBytes === undefined ? undefined : limited(maxMessageBytes);
    // Node's WebSocket (undici) takes its headers and its dispatcher in an init object.
    socket = headers || limit
      ? new (WebSocket as unknown as new (url: string, init: object) => WebSocket)(url, { ...(headers ? { headers: { ...headers } } : {}), ...(limit ? { dispatcher: limit.dispatcher } : {}) })
      : new WebSocket(url);
  } catch {
    throw new Error(`the CDP socket to ${hostOf(url)} could not be opened`);
  }
  // The socket reads its limit as it opens. A WebSocket that never asked for it would take a message of any size, so it
  // is closed before a caller, whose own listener runs after this one, sends on it.
  if (limit) socket.addEventListener("open", () => { if (!limit.read()) socket.close(); }, { once: true });
  if (expiresAt !== undefined) {
    const deadline = setTimeout(() => socket.close(), Math.max(0, expiresAt - Date.now()));
    deadline.unref?.();
    socket.addEventListener("close", () => clearTimeout(deadline), { once: true });
  }
  return socket;
}
