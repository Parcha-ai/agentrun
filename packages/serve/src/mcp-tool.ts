// What the MCP endpoint's tools are made of (mcp.ts, mcp-computers.ts): a tool's shape, the route call it makes in process
// with the caller's token, a route's answer as a tool's result, and the checks of a tool's arguments.
import { isObject, type Json } from "./validate.js";

/** The most a route's answer may hold here; a file is read up to MAX_TEXT. */
export const MAX_ANSWER = 4 << 20;
/** The most of a file `runs_files` returns as text: a client's tool output is short (Claude Code's is about 25k tokens). */
export const MAX_TEXT = 64 << 10;

/** One route call in process. `agentless`: a POST /runs that makes a computer held with no agent (in-process.ts
 *  AGENTLESS), which only a route's own call carries (the held computers' start), never an MCP tool's. */
export type Call = { method: "GET" | "POST" | "PUT" | "DELETE"; path: string; query?: Json; body?: Json; headers?: Record<string, string>; agentless?: true };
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
 *  tool begins no more work for an answer no one reads. */
export type Context = { call: (call: Call, limit?: number) => Promise<Answered>; tool: (name: string, args: Json) => Promise<Json>; client: Json; origin: string; version: string; requestId: string; timing?: McpTiming; signal?: AbortSignal };
/** A tool. `prepare`: its arguments as it runs with them, made before it runs, so its words past the answer time
 *  (`late`) name what it was given (computers_start's idempotency_key, one it made). `late`: how to read what it did,
 *  said when it did not answer in time. */
export type Tool = { name: string; title: string; description: string; inputSchema: Json; outputSchema?: Json; annotations: Json; run: (args: Json, context: Context) => Promise<Json>; prepare?: (args: Json) => Json; late?: (args: Json) => string };

/** A tool that did not answer within `answerMs`: an error result naming it, that its work may still be going, and how
 *  to read what it did. */
export function lateResult(tool: Tool, args: Json, answerMs: number, requestId: string): Json {
  const how = tool.late?.(args) ?? `Call ${tool.name} again, or read what it changed with the tool that reads it.`;
  const message = `${tool.name} did not answer within ${answerMs / 1000} s, under the 60 s a client such as Claude Code cuts a silent tool call at; its work may still be going. ${how}`;
  return ownResult({ error: { code: "still_working", message, retryable: true, request_id: requestId } }, true);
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

export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
export const RUN_ID = { type: "string", description: "The run's id." };
