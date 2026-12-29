// OpenCode's transcript rewrite for a resumed run. OpenCode's transcript is the session's sync events, mirrored into the
// session's records and given back to OpenCode with /sync/replay when its process starts again. A call OpenCode started
// and never ended (its tool part still pending or running) is a dangling call. The resume's shared decision settles each
// one through the kernel's tool bridge first, under the call's own id: a call with no intent goes gate, intent, run,
// result; a call with an intent is never run again. This file only writes the outcome the bridge answered into the
// transcript, as OpenCode records a call's end itself: the tool part's state completed with its output (or an error with
// its words), then its message completed. Each is a new event after the last; nothing before it changes. OpenCode then
// starts again on the rewritten transcript, and the call reads as ended.
import { createHash } from "node:crypto";

/** One of the session's sync events, as /sync/history gives it and /sync/replay takes it back. */
export type SyncEvent = { readonly id: string; readonly aggregate_id: string; readonly seq: number; readonly type: string; readonly data: Record<string, unknown> };

/** A call OpenCode started and never ended: its own call id, the host's tool name and the arguments the model gave. */
export type DanglingCall = { readonly callId: string; readonly tool: string; readonly args: unknown };

/** The bridge's answer for a call: its text, and whether it failed (or was interrupted). */
export type CallOutcome = { readonly text: string; readonly isError: boolean };

/** OpenCode names the host's tools by its one MCP server's name: `hands_<tool>`. */
const PREFIX = "hands_";
const PART = "message.part.updated.1";
const MESSAGE = "message.updated.1";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type ToolPart = Record<string, unknown> & { callID: string; tool: string; messageID: string; state: Record<string, unknown> };
const toolPartOf = (event: SyncEvent): ToolPart | undefined => {
  const part = event.type === PART ? event.data.part : undefined;
  return isPlain(part) && part.type === "tool" && typeof part.callID === "string" && isPlain(part.state) ? (part as ToolPart) : undefined;
};

/** Each tool part's newest state, by call id, in the order the calls were first seen. */
function lastParts(events: readonly SyncEvent[]): Map<string, { readonly part: ToolPart; readonly event: SyncEvent }> {
  const parts = new Map<string, { part: ToolPart; event: SyncEvent }>();
  for (const event of events) {
    const part = toolPartOf(event);
    if (part) parts.set(part.callID, { part, event });
  }
  return parts;
}

const ended = (part: ToolPart) => part.state.status === "completed" || part.state.status === "error";

/** One of the session's messages, as OpenCode lists it: its info and its parts. */
type Message = { readonly id: string; readonly info: Record<string, unknown>; readonly parts: readonly Record<string, unknown>[] };

const messagesOf = (listed: readonly unknown[]): Message[] =>
  listed.filter(isPlain).flatMap((m) => (isPlain(m.info) && typeof m.info.id === "string" ? [{ id: m.info.id, info: m.info, parts: Array.isArray(m.parts) ? m.parts.filter(isPlain) : [] }] : []));

/** The session's messages as its events tell them, in the order they were first seen. */
function toldBy(events: readonly SyncEvent[]): Message[] {
  const infos = new Map<string, Record<string, unknown>>();
  const parts = new Map<string, Map<unknown, Record<string, unknown>>>();
  for (const event of events) {
    const { info, part } = event.data;
    if (event.type === MESSAGE && isPlain(info) && typeof info.id === "string") infos.set(info.id, info);
    if (event.type === PART && isPlain(part) && typeof part.messageID === "string") {
      if (!parts.has(part.messageID)) parts.set(part.messageID, new Map());
      parts.get(part.messageID)!.set(part.id, part);
    }
  }
  return [...infos].map(([id, info]) => ({ id, info, parts: [...(parts.get(id)?.values() ?? [])] }));
}

const asksForSummary = ({ info, parts }: Message) => info.role === "user" && parts.some((part) => part.type === "compaction");

/** Whether the user message at `at` is OpenCode's own, around a summary: its request for one, its word to go on after it,
 *  or its copy of the person's question when that question was what outgrew the window (it follows the summary directly). */
export function ownMessage(messages: readonly { readonly info?: unknown; readonly parts?: unknown }[], at: number): boolean {
  const parts = messages[at]?.parts;
  const before = messages[at - 1]?.info;
  return (isPlain(before) && before.summary === true)
    || (Array.isArray(parts) && parts.length > 0 && parts.every((part) => isPlain(part) && (part.type === "compaction" || part.synthetic === true)));
}

/** Whether a summary came whole: it finished, with text, before the model's output limit and without an error. */
const whole = ({ info, parts }: Message): boolean =>
  typeof info.finish === "string" && info.finish !== "length" && !info.error && parts.some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim() !== "");

/** Whether OpenCode was ever asked to summarise this conversation. */
export const askedForSummary = (events: readonly SyncEvent[]): boolean =>
  events.some((event) => event.type === PART && isPlain(event.data.part) && event.data.part.type === "compaction");

/** The most summaries of a turn paid for because a request was refused for length. Past them the provider takes less than
 *  the window the session runs at, or one result does not fit, and OpenCode would sum up again and again. */
const SUMMARIES_FOR_LENGTH = 2;

/** Why the turn of the prompt `promptID` ends before OpenCode's next request: `answered`, the info of the answer that ended
 *  it, which a summary is now asked for over; `unwritten`, a summary that finished cut or empty, which OpenCode would go on
 *  from as if it held the conversation; or `refused`, how many summaries this turn has already had because a request was
 *  refused for length. Undefined while the model may go on. */
export function stopAtSummary(events: readonly SyncEvent[], promptID: string): { answered: Record<string, unknown> } | { unwritten: "cut" | "empty" } | { refused: number } | undefined {
  if (!askedForSummary(events)) return undefined;
  const messages = toldBy(events);
  const prompt = messages.findIndex(({ id }) => id === promptID);
  const requests = prompt < 0 ? [] : messages.flatMap((message, at) => (at > prompt && asksForSummary(message) ? [at] : []));
  const at = requests.at(-1);
  if (at === undefined) return undefined;
  const written = messages.slice(at + 1).find(({ info }) => info.summary === true && typeof info.finish === "string");
  if (written) return whole(written) || written.info.error ? undefined : { unwritten: written.info.finish === "length" ? "cut" : "empty" };
  const last = messages[at - 1]!.info;
  if (last.role === "assistant" && last.summary !== true && !last.error && typeof last.finish === "string" && last.finish !== "tool-calls") return { answered: last };
  const forLength = (request: number) => messages[request]!.parts.some((part) => part.type === "compaction" && part.overflow === true);
  const refused = requests.filter(forLength).length - 1;
  return forLength(at) && refused >= SUMMARIES_FOR_LENGTH ? { refused } : undefined;
}

/** The messages of each summary that was asked for and never came whole (it failed, was stopped, came cut or empty, or its
 *  process ended), OpenCode's word to go on after it included, newest first. OpenCode starts the conversation at the
 *  newest request for a summary, whether or not one was written, so with these left in place the model loses everything
 *  before them. */
export function unfinishedSummaries(listed: readonly unknown[]): string[] {
  const messages = messagesOf(listed);
  return messages
    .flatMap((request, at) => {
      if (!asksForSummary(request)) return [];
      const written = messages.filter(({ info }) => info.role === "assistant" && info.summary === true && info.parentID === request.id);
      if (written.some(whole)) return [];
      const after = messages.findIndex(({ info }, i) => i > at && info.role === "user");
      const next = after > 0 && !asksForSummary(messages[after]!) && ownMessage(messages, after) ? messages[after] : undefined;
      const goOn = next ? messages.filter(({ id, info }) => id === next.id || info.parentID === next.id) : [];
      return [request, ...written, ...goOn].map(({ id }) => id);
    })
    .reverse();
}

/** The calls OpenCode started and never ended, in the order it started them. */
export function danglingCalls(events: readonly SyncEvent[]): DanglingCall[] {
  return [...lastParts(events).values()]
    .filter(({ part }) => !ended(part))
    .map(({ part }) => ({ callId: part.callID, tool: part.tool.startsWith(PREFIX) ? part.tool.slice(PREFIX.length) : part.tool, args: part.state.input ?? {} }));
}

/** An event id in OpenCode's own format (`evt_` + 12 hex of the time + 14 base62), its random part from `seed`. */
function eventId(seed: string, now: number): string {
  const hex = (BigInt(now) * 0x1000n & 0xffffffffffffn).toString(16).padStart(12, "0");
  const bytes = createHash("sha256").update(seed).digest();
  let tail = "";
  for (let i = 0; i < 14; i++) tail += BASE62[bytes[i]! % 62];
  return `evt_${hex}${tail}`;
}

/** `events` with the dangling call `callId` given `outcome`: its tool part ended (completed with the output, or an error
 *  with the words), then its message completed, as two new events after the last. Throws when the call does not
 *  dangle: an ended call is never rewritten. */
export function settleCall(events: readonly SyncEvent[], callId: string, outcome: CallOutcome, now = Date.now()): SyncEvent[] {
  const found = lastParts(events).get(callId);
  if (!found || ended(found.part)) throw new Error(`OpenCode's transcript has no call ${callId} that it started and never ended`);
  const { part, event } = found;
  const sid = event.aggregate_id;
  const seq = Math.max(...events.filter((e) => e.aggregate_id === sid).map((e) => e.seq)) + 1;
  const start = isPlain(part.state.time) ? part.state.time.start : now;
  const input = part.state.input ?? {};
  const state = outcome.isError
    ? { status: "error", input, error: outcome.text, time: { start, end: now } }
    : { status: "completed", input, output: outcome.text, title: "", metadata: {}, time: { start, end: now } };
  const settledPart: SyncEvent = {
    id: eventId(`${sid}:${callId}:part`, now),
    aggregate_id: sid,
    seq,
    type: PART,
    data: { ...event.data, part: { ...part, state }, time: now },
  };
  // Its message, as OpenCode last recorded it, completed: a message that ended on a call ends with tool-calls.
  const message = [...events].reverse().find((e) => e.type === MESSAGE && isPlain(e.data.info) && e.data.info.id === part.messageID);
  if (!message || !isPlain(message.data.info)) return [...events, settledPart];
  const info = message.data.info;
  const settledMessage: SyncEvent = {
    id: eventId(`${sid}:${callId}:message`, now),
    aggregate_id: sid,
    seq: seq + 1,
    type: MESSAGE,
    data: { ...message.data, info: { ...info, time: { ...(isPlain(info.time) ? info.time : {}), completed: now }, finish: "tool-calls" } },
  };
  return [...events, settledPart, settledMessage];
}
