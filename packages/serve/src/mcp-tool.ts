// What the MCP endpoint's tools are made of (mcp.ts, mcp-computers.ts, mcp-disks.ts): a tool's shape, the route call it makes in process
// with the caller's token, a route's answer as a tool's result, and the checks of a tool's arguments.
import { randomUUID } from "node:crypto";
import type { AgentlessStart } from "./in-process.js";
import { isObject, type Json } from "./validate.js";

/** The most a route's answer may hold here; a file is read up to MAX_TEXT. */
export const MAX_ANSWER = 4 << 20;
/** The most of a file `runs_files` or `disks_read` returns as text: a client's tool output is short (Claude Code's is about 25k tokens). */
export const MAX_TEXT = 64 << 10;

/** One route call in process. `raw`: a body of bytes in place of `body`'s JSON (a push's tar). `agentless`: a POST
 *  /runs built by a route of this server (in-process.ts AGENTLESS), a held computer or a media program. Only a
 *  route's own call carries it, never an MCP tool's. */
export type Call = { method: "GET" | "POST" | "PUT" | "DELETE"; path: string; query?: Json; body?: Json; raw?: Buffer; headers?: Record<string, string>; agentless?: AgentlessStart };
/** A route's answer as it would have gone out. `tooBig`: cut off at the limit, `bytes` holding what came before. */
export type Answered = { status: number; headers: Record<string, string>; bytes: Buffer; tooBig: boolean };
/** How long the endpoint lets a call go on, so none stays silent for the 60 s a stock Claude Code cuts a tool call at
 *  (unless its MCP_TOOL_TIMEOUT raises that). `answerMs`: every tools/call and tasks/* answers by then, a tool past it in
 *  words (lateResult). `startMs`: computers_start answers `starting` once its start outlives this. `stepMs`: the longest
 *  one step of a start takes (a provider let go is read for its end up to 15 s), so no step begins that would end past
 *  startMs. A test's server shortens them (serve's mcpTiming). */
export type McpTiming = { readonly answerMs: number; readonly startMs: number; readonly stepMs: number };
export const MCP_TIMING: McpTiming = { answerMs: 55_000, startMs: 50_000, stepMs: 16_000 };

/** What a tool or an extension's method works with: a route's answer, as the caller; another tool's result, as the
 *  caller would get it; and the caller's client capabilities (2026-07-28; none for an older client). `timing`: the
 *  endpoint's (MCP_TIMING when absent); `signal`: aborted once the endpoint answered the call past its answer time, so a
 *  tool begins no more work for an answer no one reads. `schema`: the hash of the endpoint's tools/list (mcp.ts
 *  schemaOf), which whoami says. */
export type Context = { shared?: () => Promise<boolean>; call: (call: Call, limit?: number) => Promise<Answered>; tool: (name: string, args: Json) => Promise<Json>; client: Json; origin: string; version: string; requestId: string; timing?: McpTiming; signal?: AbortSignal; schema?: string };
/** A tool. `keyed`: its route takes an Idempotency-Key, which it sends from its idempotency_key argument; the endpoint
 *  makes one (withKey) before it runs when none was given, and the words are what a call again under that key does (it
 *  answers the first call's work, done once). `late`: what to read to learn what it did, said when it did not answer in
 *  time; a write tool has it. `docs`: what a model needs only once it uses the tool, kept out of tools/list and answered
 *  by computers_search (mcp-code.ts) with the tool's declaration. */
export type Tool = { name: string; title: string; description: string; inputSchema: Json; outputSchema?: Json; annotations: Json; run: (args: Json, context: Context) => Promise<Json>; keyed?: string; late?: (args: Json) => string; docs?: string };

/** Tools can return the route's error envelope on any call. Some clients validate refusals too. */
const REFUSAL = { type: "object", required: ["error"], properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" } } } } };
export const output = (...shapes: Json[]): Json => ({ type: "object", anyOf: [...shapes, REFUSAL] });

/** The most characters of an Idempotency-Key the routes take (server.ts keyOf). */
const MAX_KEY = 255;
/** A keyed tool's arguments as it runs with them: an idempotency_key made (mcp-<uuid>) when none was given, so a call
 *  past the answer time can be made again under it. */
export const withKey = (args: Json): Json => (args.idempotency_key === undefined ? { ...args, idempotency_key: `mcp-${randomUUID()}` } : args);
/** The Idempotency-Key a keyed tool sends: its idempotency_key, 1 to `max` characters; none when it has none. */
export function keyHeader(args: Json, max = MAX_KEY): Record<string, string> {
  const key = args.idempotency_key;
  if (key === undefined) return {};
  if (typeof key !== "string" || key === "" || key.length > max) throw new ArgumentError("idempotency_key", "wrong_type", `idempotency_key is 1 to ${max} characters`);
  return { "idempotency-key": key };
}
/** A keyed tool's idempotency_key in its input schema; `again`: what a call again under it does. */
export const keyInput = (again: string, max = MAX_KEY): Json => ({
  type: "string", minLength: 1, maxLength: max,
  description: `Optional: a key of yours for this call, kept a day; one is made (mcp-<uuid>) when you give none, and a call past the answer time answers it. A call again with the same key and the same arguments ${again} (the route's Idempotency-Key).`,
});

/** A tool that did not answer within `answerMs`: an error result naming it, that its work may still be going, and how
 *  to learn what it did. Only a read, or a keyed tool under its key, is retryable: a write called again may do its work
 *  twice (start a second run), so a write's words say what to read, and a keyed tool's add the call again under its key,
 *  which the answer carries. */
export function lateResult(tool: Tool, args: Json, answerMs: number, requestId: string): Json {
  const reads = tool.annotations.readOnlyHint === true;
  const key = tool.keyed !== undefined && typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  const again = key === undefined ? "" : `Call ${tool.name} again with the same arguments and idempotency_key ${JSON.stringify(key)}: ${tool.keyed}. `;
  const read = tool.late?.(args) ?? (reads ? `Call ${tool.name} again.` : "Read what it changed with the tool that reads it before you do it again.");
  const message = `${tool.name} did not answer within ${answerMs / 1000} s, under the 60 s a client such as Claude Code cuts a silent tool call at; its work may still be going. ${again}${read}`;
  return ownResult({ error: { code: "still_working", message, retryable: reads || key !== undefined, request_id: requestId, ...(key === undefined ? {} : { idempotency_key: key }) } }, true);
}

/** `work`'s value, or `late()`'s once `ms` pass first; `work` goes on, and a failure of its after that is dropped. */
export async function within<T>(work: Promise<T>, ms: number, late: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late()), ms);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** An argument the tool cannot take: answered as the routes answer a body they refuse (422, by field). */
export class ArgumentError extends Error {
  constructor(readonly field: string, readonly reason: string, message: string) {
    super(message);
  }
}
export const text = (args: Json, name: string): string => {
  const value = args[name];
  if (typeof value !== "string" || !value) throw new ArgumentError(name, value === undefined ? "missing" : "wrong_type", `${name} is a non-empty string`);
  return value;
};
export const optionalText = (args: Json, name: string): string | undefined => (args[name] === undefined ? undefined : text(args, name));
export const id = encodeURIComponent;
export const pick = (args: Json, keys: string[]): Json => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
export const without = (args: Json, keys: string[]): Json => Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));

/** A route's JSON answer as a tool's result: the body as structured content and, for a client without it, as text; a
 *  refusal (4xx, 5xx) as an error result holding the route's error envelope. */
export function resultOf(answer: Answered): Json {
  if (answer.tooBig) return { content: [{ type: "text", text: `The answer is over ${MAX_ANSWER >> 20} MiB.` }], isError: true };
  const refused = answer.status >= 400;
  const parsed = answer.bytes.length ? (JSON.parse(answer.bytes.toString("utf8")) as unknown) : {};
  const body = isObject(parsed) ? parsed : { value: parsed };
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, ...(refused ? { isError: true } : {}) };
}
/** A tool's own answer, not a route's: `body` as its structured content and its text, an error result when `refused`. */
export const ownResult = (body: Json, refused = false): Json => ({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, ...(refused ? { isError: true } : {}) });
export const json = (answer: Answered): Json => JSON.parse(answer.bytes.toString("utf8")) as Json;
/** A tool that is one route: its answer is the tool's. */
export const routed = (build: (args: Json) => Call) => async (args: Json, context: Context) => resultOf(await context.call(build(args)));

/** One file as runs_files and disks_read answer it. A run's file carries its run_id too. */
export function fileSchema(extra: Json = {}): Json {
  const properties = {
    ...extra, path: { type: "string" }, content_type: { type: "string" }, size_bytes: { type: "integer", minimum: 0 }, url: { type: "string" },
    truncated: { type: "boolean", description: "The text was cut; read the rest at url." }, text: { type: ["string", "null"], description: "The file's text; null for a binary file." },
  };
  return { type: "object", required: Object.keys(properties), properties };
}

/** Read the route up to MAX_TEXT, with the URL for the whole file even when its text fits. */
export async function fileResult(context: Context, route: string, path: string, extra: Json = {}): Promise<Json> {
  const answer = await context.call({ method: "GET", path: route }, MAX_TEXT);
  if (answer.status >= 400) return resultOf(answer);
  const type = (answer.headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim();
  const size = Number(answer.headers["content-length"] ?? answer.bytes.length);
  const url = `${context.origin}/v2${route}`;
  const textual = type.startsWith("text/") || type === "application/json" || type === "application/x-ndjson";
  const file = { ...extra, path, content_type: type, size_bytes: size, url, truncated: textual && answer.tooBig, text: textual ? answer.bytes.toString("utf8") : null };
  const shown = textual ? `${file.text}${file.truncated ? `\n\n[cut at ${MAX_TEXT >> 10} KiB of ${size} bytes: read the rest at ${url}]` : ""}` : `A ${type} file of ${size} bytes: download it from ${url} with the token.`;
  return { content: [{ type: "text", text: shown }], structuredContent: file };
}

export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
export const RUN_ID = { type: "string", description: "The run's id." };
