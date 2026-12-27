// The {"$spoken": "<request_id>"} marker of a fake MCP server's fixture (template-eval.ts): where a result holds it, the
// fake answers with character timestamps that spell the text an earlier call of the same run sent, so a fixture's voice
// job speaks what the run wrote, not what the fixture's author guessed. A result with no marker is answered as written.
import { isObject, type Json } from "./validate.js";

/** The seconds each character is spoken for: a fixed pace, so the same text always gets the same timestamps. */
const CHARACTER_SECONDS = 0.075;

/** A text block's text as JSON, or undefined when it is none (a fixture's prose, say). */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `value` with each object that holds $spoken replaced by what `fill` makes of it, given its place; the same value, not
 *  a copy, when it holds none. A text block's text is read as JSON, as the tools that answer JSON in a text send it. */
function mapSpoken(value: unknown, at: string, fill: (marker: Json, at: string) => unknown): unknown {
  if (Array.isArray(value)) {
    const next = value.map((item, i) => mapSpoken(item, `${at}[${i}]`, fill));
    return next.some((item, i) => item !== value[i]) ? next : value;
  }
  if (!isObject(value)) return value;
  if (Object.hasOwn(value, "$spoken")) return fill(value, at);
  const next = Object.entries(value).map(([key, field]) => {
    if (key !== "text" || value.type !== "text" || typeof field !== "string") return [key, mapSpoken(field, `${at}.${key}`, fill)] as const;
    const json = field.includes('"$spoken"') ? parsed(field) : undefined;
    const filled = mapSpoken(json, `${at}.${key}`, fill);
    return [key, filled === json ? field : JSON.stringify(filled)] as const;
  });
  return next.some(([key, field]) => field !== value[key]) ? Object.fromEntries(next) : value;
}

/** Why each marker of a fixture's `result` is of a wrong form, by its place: read when the case is, not at the call. */
export function spokenProblems(result: Json, at: string): string[] {
  const problems: string[] = [];
  mapSpoken(result, at, (marker, place) => {
    const others = Object.keys(marker).filter((name) => name !== "$spoken");
    if (others.length) problems.push(`${place}: a {"$spoken": ...} value holds no other key, and this one holds ${others.join(", ")}`);
    else if (typeof marker.$spoken !== "string" || !marker.$spoken) problems.push(`${place}: $spoken is the request id of a job the run submits, a string that is not empty`);
    return marker;
  });
  return problems;
}

/** The timestamps of a voice that speaks `text`: a chunk for each word with the space after it, its characters with
 *  their start and end times, one after the other. The chunks' characters joined are `text`. */
function timestampsOf(text: string): Json[] {
  let n = 0;
  const time = (count: number) => Math.round(count * CHARACTER_SECONDS * 1000) / 1000;
  return (text.match(/\S+\s*|\s+/g) ?? []).map((word) => {
    const characters = [...word], from = n;
    n += characters.length;
    return {
      characters,
      character_start_times_seconds: characters.map((_, i) => time(from + i)),
      character_end_times_seconds: characters.map((_, i) => time(from + i + 1)),
    };
  });
}

/** `answer`, the fake's to a call with `args`, with its markers filled from `texts`: the run's texts by request id, to
 *  which a call that sends `input.text` and is answered a `request_id` adds its own first. An id with no text there is
 *  an error that names it, never empty timestamps. */
export function spokenAnswer(answer: Json, args: Json, texts: Map<string, string>, who: string): Json {
  if (isObject(args.input) && typeof args.input.text === "string" && args.input.text) {
    const blocks = Array.isArray(answer.content) ? answer.content : [];
    for (const body of [answer.structuredContent, ...blocks.map((block) => (isObject(block) && typeof block.text === "string" ? parsed(block.text) : undefined))]) {
      if (isObject(body) && typeof body.request_id === "string") texts.set(body.request_id, args.input.text);
    }
  }
  let missing: string | undefined;
  const filled = mapSpoken(answer, "", (marker) => {
    const text = texts.get(marker.$spoken as string);
    if (text === undefined) missing ??= marker.$spoken as string;
    return timestampsOf(text ?? "");
  }) as Json;
  if (missing === undefined) return filled;
  return { isError: true, content: [{ type: "text", text: `${who}: its answer speaks the text of request id ${JSON.stringify(missing)}, and no earlier call of this run sent an input.text under that id.` }] };
}
