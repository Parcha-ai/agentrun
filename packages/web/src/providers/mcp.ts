// The MCP client the keyless backends share: one tool call is one exchange over streamable HTTP. No key and no header
// beyond the transport's own is sent, and an answer is read only to a cap.
import { retryAfterMs } from "../search.js";

/** The MCP revision this client speaks; the server answers the one it takes. */
export const PROTOCOL = "2025-06-18";
const ACCEPT = "application/json, text/event-stream";
/** The most of an answer read; the rest is never read. */
export const MAX_BYTES = 1 << 20;

/** What a free web search answers at its free limit. A backend's own words (a sign-up link, a key in its URL) mean
 *  nothing to a person here, so they are never passed on; a product names its own way past the limit in Words. */
export const RATE_LIMITED = "Free web search is rate-limited right now. Try again in a minute.";
/** The words a caller gives in place of web's own. */
export type Words = { rateLimited?: string };

type Rpc = { result?: Record<string, unknown>; error?: { message?: unknown } };

/** One tool call's outcome: a non-2xx `status`, an `error` (JSON-RPC, or no initialize), else its `result`. */
export type Called = { status: number; retryAfterS?: number; step: "initialize" | "the call" } | { error: string; rpc: boolean } | { result: Record<string, unknown> | undefined };
/** A bounded call's outcome, or `over` when its answer ran past the bound unread. */
export type Bounded = Called | { over: number };

function retryAfterOf(response: Response): number | undefined {
  const ms = retryAfterMs(response.headers.get("retry-after") ?? undefined, Date.now());
  return ms === undefined ? undefined : Math.max(0, Math.ceil(ms / 1_000));
}

/** `ms` of waiting that `signal` ends, rejecting with its reason. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });

/** A body read to at most `max` bytes: past them, its first bytes with `cut`, else undefined. */
async function bodyText(response: Response, max: number, cut: boolean): Promise<string | undefined> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (cut ? size >= max : size > max) {
      await reader.cancel().catch(() => undefined);
      return cut ? Buffer.concat(chunks).subarray(0, max).toString("utf8") : undefined;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The JSON-RPC answer to `id`, from JSON or an event stream; "over" past `max`. */
async function answerOf(response: Response, id: number, max?: number): Promise<Rpc | "over" | undefined> {
  const text = await bodyText(response, max ?? MAX_BYTES, max === undefined);
  if (text === undefined) return "over";
  const messages = /event-stream/i.test(response.headers.get("content-type") ?? "")
    ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim())
    : [text];
  for (const message of messages) {
    try {
      const parsed = JSON.parse(message) as Rpc & { id?: unknown };
      if (parsed.id === id) return parsed;
    } catch {}
  }
  return undefined;
}

/** A tool result's text blocks, joined by lines; empty when it has none. */
export const textBlocks = (result: Record<string, unknown> | undefined): string =>
  (Array.isArray(result?.content) ? (result.content as { type?: unknown; text?: unknown }[]) : []).flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");

/** The tool `name` called once on the MCP server at `endpoint`. A failure to reach the server throws. */
export async function callTool(endpoint: string, dial: typeof fetch, deadline: AbortSignal, name: string, args: Record<string, unknown>): Promise<Called>;
export async function callTool(endpoint: string, dial: typeof fetch, deadline: AbortSignal, name: string, args: Record<string, unknown>, maxBytes: number): Promise<Bounded>;
export async function callTool(endpoint: string, dial: typeof fetch, deadline: AbortSignal, name: string, args: Record<string, unknown>, maxBytes?: number): Promise<Bounded> {
  let session: string | undefined;
  const post = (body: Record<string, unknown>) =>
    dial(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT, "mcp-protocol-version": PROTOCOL, ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      signal: deadline,
    });
  const refused = async (response: Response, step: "initialize" | "the call"): Promise<Called | undefined> => {
    if (response.ok) return undefined;
    await response.body?.cancel().catch(() => undefined);
    const retryAfterS = retryAfterOf(response);
    return { status: response.status, step, ...(retryAfterS === undefined ? {} : { retryAfterS }) };
  };
  const opened = await post({ id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "agentrun-web", version: "1" } } });
  const failed = await refused(opened, "initialize");
  if (failed) return failed;
  session = opened.headers.get("mcp-session-id") ?? undefined;
  const hello = await answerOf(opened, 1);
  if (hello === "over" || !hello?.result) return { error: "", rpc: false };
  const ready = await post({ method: "notifications/initialized" });
  await ready.body?.cancel().catch(() => undefined);
  const called = await post({ id: 2, method: "tools/call", params: { name, arguments: args } });
  const late = await refused(called, "the call");
  if (late) return late;
  const answer = await answerOf(called, 2, maxBytes);
  if (answer === "over") return { over: maxBytes as number };
  if (answer?.error) return { error: typeof answer.error.message === "string" ? answer.error.message : "", rpc: true };
  return { result: answer?.result };
}
