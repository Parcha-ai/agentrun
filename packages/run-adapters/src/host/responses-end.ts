// How an OpenAI Responses answer ended, read the same way by every harness whose model proxy passes one (codex, opencode):
// its terminal response, and whether the provider stopped it (its content filter, or a safety policy). Written for AgentRun.
import { PROVIDER_REFUSAL_CODES } from "../types.js";

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The object starting at `text[start]` (a `{`), as JSON text, or undefined when it does not close in `text`. Strings are
 *  skipped whole, so a brace inside one is not counted. */
function objectAt(text: string, start: number): string | undefined {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\"") {
      for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/**
 * Whether the provider stopped the answer on its content filter: the stream's terminal event (or a whole body) is an
 * `incomplete` response whose `incomplete_details.reason` is `content_filter`, or a `failed` response whose `error.code` is
 * one of PROVIDER_REFUSAL_CODES (the kernel's). Read by parsing each `data:` line on its own, as a policy reads the usage, never by matching
 * text; an answer cut at its output limit (`max_output_tokens`), or failed for any other reason, is not one.
 *
 * The terminal event carries the whole response (its output, encrypted reasoning included), so its line can be longer
 * than the proxy keeps of an answer; then the proxy's start of that line is read. The response's fields come in a fixed
 * order, `id`, `object`, `created_at`, `status`, `background`, `error`, `incomplete_details`, then `instructions`, the
 * tools and the output (OpenAI's; a LiteLLM gateway's, `id`, `created_at`, `incomplete_details`, ..., `output`, keeps it
 * ahead of the output too), so `incomplete_details` is near the line's start. It is read only on a line that is the event's
 * own: one the SSE `event: response.incomplete` names (OpenAI's API), or whose data says `"type":"response.incomplete"`
 * before its `"response":{` (a gateway that sends each event as its data alone: LiteLLM), as the first
 * `"incomplete_details":{` after `"response":{` (one JSON object), whatever the JSON's spacing. A `response.failed` event's
 * line is read the same way, its `"error":{` (which comes before the output, as `incomplete_details` does).
 */
export function responsesFiltered(text: string, lineStarts: readonly string[] = []): boolean {
  const end = responsesEnd(text, lineStarts);
  if (!isPlain(end)) return false;
  if (end.status === "incomplete") return isPlain(end.incomplete_details) && end.incomplete_details.reason === "content_filter";
  return end.status === "failed" && isPlain(end.error) && typeof end.error.code === "string" && PROVIDER_REFUSAL_CODES.includes(end.error.code);
}

/** A provider's error answer that is its refusal of the request (PROVIDER_REFUSAL_CODES, as its error's `code`): a 400
 *  whose JSON body's `error.code` is one, as OpenAI answers a request its safety policies refuse before it streams. Read
 *  from the code, never the words. */
export function providerRefusalOf(status: number, body: string): boolean {
  if (status !== 400) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const code = isPlain(parsed) && isPlain(parsed.error) ? parsed.error.code : undefined;
  return typeof code === "string" && PROVIDER_REFUSAL_CODES.includes(code);
}

/** The response a Responses answer ends with: its stream's terminal event's (`response.completed`, `response.incomplete`
 *  or `response.failed`), a whole body's, or a kept line start's (`responsesFiltered`). `byName`: a kept start an `event:`
 *  line names is the stop's too (else only its data's type). */
export function responsesEnd(text: string, lineStarts: readonly string[], byName = true): unknown {
  let end = terminalResponse(text.split("\n"), false, byName);
  if (end === undefined) {
    const whole = text.trimStart();
    if (whole.startsWith("{")) {
      try {
        const body = JSON.parse(whole) as unknown;
        if (isPlain(body) && body.object === "response") end = body;
      } catch {}
    }
  }
  return end ?? terminalResponse(lineStarts, true, byName);
}

/** The events an answer's end is read from: the paid ends, and `response.failed` (a safety refusal). */
const STOP_END = new Set(["response.completed", "response.incomplete", "response.failed"]);

/** The response of the last terminal event in `lines` (`responsesFiltered`), each `data:` line parsed on its own; with `starts`,
 *  the lines are kept starts, and one that is a `response.incomplete` or `response.failed` event's (by its name when
 *  `byName`, or its data's type ahead of its response) is read from its start. */
function terminalResponse(lines: readonly string[], starts: boolean, byName = true): unknown {
  let end: unknown;
  let named: string | undefined;
  for (const line of lines) {
    if (line.startsWith("event:")) {
      const name = line.slice(6).trim();
      named = byName && STOP_START.has(name) ? name : undefined;
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    const kind = named ?? [...STOP_START.keys()].find((type) => ownType(data, type));
    named = undefined;
    if (!data.startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(data);
      if (isPlain(event) && typeof event.type === "string" && STOP_END.has(event.type)) end = event.response;
    } catch {
      // A line the window cut (skipped), or a kept start the event's name says is the stop's.
      if (starts && kind !== undefined) end = startOfResponse(data, kind) ?? end;
    }
  }
  return end;
}

const RESPONSE_KEY = /"response"\s*:\s*\{/;
/** The stop events a kept start is read for, each with its `type` as it reads in the data, the response's status it
 *  stands for, and the field of the response that says why (the first such object after `"response":{`). */
const STOP_START = new Map([
  ["response.incomplete", { type: /"type"\s*:\s*"response\.incomplete"/, status: "incomplete", field: "incomplete_details", key: /"incomplete_details"\s*:\s*\{/ }],
  ["response.failed", { type: /"type"\s*:\s*"response\.failed"/, status: "failed", field: "error", key: /"error"\s*:\s*\{/ }],
]);

/** Whether a kept start's data is the event `type`'s own: its `type` says so ahead of its `response` (a quote of it in an
 *  answer's text is escaped, so it never reads as one). */
function ownType(data: string, type: string): boolean {
  const at = data.search(STOP_START.get(type)!.type);
  const response = data.search(RESPONSE_KEY);
  return at >= 0 && (response < 0 || at < response);
}

/** The status and the why (`incomplete_details`, or `error`) of the response a stop event's line starts with
 *  (`responsesFiltered`), or undefined when the line's kept start does not hold them. */
function startOfResponse(data: string, kind: string): Record<string, unknown> | undefined {
  const stop = STOP_START.get(kind)!;
  const response = data.search(RESPONSE_KEY);
  if (response < 0) return undefined;
  const found = stop.key.exec(data.slice(response));
  if (!found) return undefined;
  const json = objectAt(data, response + found.index + found[0].length - 1);
  if (json === undefined) return undefined;
  try {
    return { status: stop.status, [stop.field]: JSON.parse(json) as unknown };
  } catch {
    return undefined;
  }
}
