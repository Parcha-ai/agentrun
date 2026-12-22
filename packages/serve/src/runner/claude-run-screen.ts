// The Claude Code TUI on a claude-agent run (docs/claude-attach.md): the front's side of each of its clients
// (codex-run-front.ts startRunFront, `screen: "claude"`). The session's hub (@parcha/agentrun-run-adapters-claude-agent
// attach.ts) speaks the attach frames to each client; this screens them both ways, as Codex's screen does its JSON-RPC.
//
// Out, the hub's three frames alone (`history`, `message`, `ack`), built again from the fields each has, never sent as
// the hub's object: every message is redacted whole by the run's redactor, each one apart, before any is put beside
// another, so a held value is never found, or made, across two. One the redactor leaves no longer JSON goes in its own
// shape with its words withheld (withheldMessage), so a turn's end still reaches the client; one whose shape would carry
// a held value is dropped. In, a client's `{event, ack}` alone, its event a turn (`user`) or a control request: anything
// else is answered (its ack) or dropped, and never reaches the hub. Each ack is answered once before another under it,
// and at most `askedMax` wait at once.
import { claudeCapWords } from "./cap-terminal.js";
import type { AttachableSession, AttachDoor } from "./codex-run-front.js";
import { type CutAhead, frameQueue } from "./run-front-queue.js";

type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);

/** A client's ack id (the hub's CLIENT_ID). */
const ACK = /^[A-Za-z0-9_-]{1,64}$/;
/** The SDK messages a client is sent live, and those of a history (the hub's). */
const LIVE = new Set(["user", "assistant", "result", "control_response"]);
const PAST = new Set(["user", "assistant"]);
/** The runner's own words as the hub says them (attach.ts notice), live and in a history: no other system message is sent. */
const isNotice = (message: Frame): boolean => message.type === "system" && message.subtype === "informational";
/** The fields a message keeps in its withheld shape: what names and places it, never words of the run's. */
const KEPT = new Set(["type", "subtype", "level", "uuid", "session_id", "parent_tool_use_id", "role", "id", "tool_use_id", "request_id", "stop_reason", "is_error"]);
/** The most one live message may take, as sent: past it, its words are withheld (it is sent in its shape). The hub sends
 *  a history far smaller (HISTORY_MAX), and the front drops a client left this far past twice behind (ATTACH_SEND_MAX). */
export const CLAUDE_FRAME_MAX = 4 << 20;
/** What a client is told in place of a history the run's redactor found a held value across (never in one message). */
export const HISTORY_WITHHELD = "agentrun: the run's conversation was withheld: it carried a value the run holds. Attach again, or read it in the console";

/** A message's JSON, redacted whole, or undefined when the redactor fails on it or leaves it no longer JSON. */
function redactedWhole(value: unknown, redact: (text: string) => string): string | undefined {
  try {
    const text = redact(JSON.stringify(value));
    JSON.parse(text);
    return text;
  } catch {
    return undefined;
  }
}

/** `message` in its own shape with every string but what places it (KEPT) said as `mark`, so the client still sees the
 *  message and where it goes. Undefined when what the shape keeps (its keys, kept strings and numbers, joined and redacted
 *  as one text, so a value split across two is found too) would carry a held value. */
export function withheldMessage(message: Frame, redact: (text: string) => string, mark = "[redacted]"): Frame | undefined {
  const kept: string[] = [];
  const blanked = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key !== undefined && KEPT.has(key) ? (kept.push(value), value) : mark;
    if (typeof value === "number") return kept.push(String(value)), value;
    if (Array.isArray(value)) return value.map((one) => blanked(one));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, one]) => (kept.push(name), [name, blanked(one, name)])));
    return value;
  };
  const shape = blanked(message) as Frame;
  try {
    const said = kept.join("\n");
    if (redact(said) !== said) return undefined;
    const text = JSON.stringify(shape);
    return redact(text) === text ? shape : undefined;
  } catch {
    return undefined;
  }
}

/** One message as a client is sent it: redacted whole, else in its withheld shape, else undefined. */
const shown = (message: Frame, redact: (text: string) => string): Frame | undefined => {
  message = claudeCapWords(message);
  const text = redactedWhole(message, redact);
  return text !== undefined ? (JSON.parse(text) as Frame) : withheldMessage(message, redact);
};

/** A frame of the hub's as a client is sent it (its text), or undefined (dropped): a history, a message, or an ack,
 *  each rebuilt from its own fields and redacted (above). `withheld`: an answer's words in place of ones the redactor
 *  left no longer JSON. */
export function claudeFrameOut(frame: Frame, redact: (text: string) => string, withheld: string): string | undefined {
  if (Array.isArray(frame.history) && typeof frame.open === "boolean") {
    const history = frame.history.flatMap((one) => (isObject(one) && (PAST.has(one.type as string) || isNotice(one)) ? [shown(one, redact)].filter((kept): kept is Frame => kept !== undefined) : []));
    const error = typeof frame.error === "string" ? redactedWhole(frame.error, redact) : undefined;
    const out = JSON.stringify({ history, open: frame.open, ...(frame.truncated === true ? { truncated: true } : {}), ...(typeof frame.error === "string" ? { error: error === undefined ? HISTORY_WITHHELD : (JSON.parse(error) as string) } : {}) });
    // Each message was redacted alone: the history whole is checked once more, and withheld whole when its redaction
    // would change it (a held value across two messages), never sent with one made by putting them side by side.
    try {
      if (redact(out) === out) return out;
    } catch {}
    return JSON.stringify({ history: [], open: frame.open, error: HISTORY_WITHHELD });
  }
  if (isObject(frame.message)) {
    const message = claudeCapWords(frame.message);
    // The run's background commands: rebuilt from its fields, each description redacted as any message is.
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      const tasks = Array.isArray(message.tasks) ? message.tasks.filter(isObject).map((one) => ({ task_id: String(one.task_id), task_type: "local_bash", description: String(one.description) })) : [];
      const text = redactedWhole({ message: { type: "system", subtype: "background_tasks_changed", tasks } }, redact);
      return text ?? JSON.stringify({ message: { type: "system", subtype: "background_tasks_changed", tasks: tasks.map((one) => ({ ...one, description: "[redacted]" })) } });
    }
    if (!LIVE.has(message.type as string) && !isNotice(message)) return undefined;
    const text = redactedWhole({ message }, redact);
    if (text !== undefined && Buffer.byteLength(text) <= CLAUDE_FRAME_MAX) return text;
    // An answer the client waits on goes as an error under its request's id; any other message in its shape.
    const requestId = (message.response as { request_id?: unknown } | undefined)?.request_id;
    if (message.type === "control_response") return typeof requestId === "string" && ACK.test(requestId) ? JSON.stringify({ message: { type: "control_response", response: { subtype: "error", request_id: requestId, error: withheld } } }) : undefined;
    const shape = withheldMessage(message, redact, text === undefined ? "[redacted]" : "[too large to show]");
    return shape ? JSON.stringify({ message: shape }) : undefined;
  }
  if (typeof frame.ack === "string" && ACK.test(frame.ack)) {
    const ack = frame.ack;
    const error = isObject(frame.error) ? frame.error : undefined;
    const out = { ack, ...(error ? { error: { message: typeof error.message === "string" ? error.message : "agentrun: the message was not sent", ...(isObject(error.data) ? { data: error.data } : {}) } } : {}) };
    return redactedWhole(out, redact) ?? JSON.stringify({ ack, error: { message: withheld } });
  }
  return undefined;
}

/** What a client sent, as the hub takes it: `{event, ack}` with its event a turn (with an ack, so it is counted till
 *  answered) or a control request, its ack (when it has one) a client's id; `refused` with the ack to answer for an event the hub takes none of; undefined (dropped) for
 *  anything else. */
export function claudeFrameIn(data: unknown, binary: boolean): { readonly event: Frame; readonly ack?: string } | { readonly refused: string } | undefined {
  let parsed: unknown;
  try {
    parsed = binary ? undefined : JSON.parse(String(data));
  } catch {}
  if (!isObject(parsed) || !isObject(parsed.event)) return undefined;
  const { ack, event } = parsed;
  if (ack !== undefined && (typeof ack !== "string" || !ACK.test(ack))) return undefined;
  if (event.type !== "user" && event.type !== "control_request") return typeof ack === "string" ? { refused: ack } : undefined;
  if (event.type === "user" && ack === undefined) return undefined;
  // A control request names the request the hub answers it under (request_id, a client id): one that names none is never
  // answered, and its ack would hold one of the client's places for good.
  if (event.type === "control_request" && (typeof event.request_id !== "string" || !ACK.test(event.request_id))) return typeof ack === "string" ? { refused: ack } : undefined;
  return { event, ...(typeof ack === "string" ? { ack } : {}) };
}

export interface ClaudeClientOptions {
  readonly session: AttachableSession;
  /** The run's door, bound to the person the server named at this client's attach (the front's). */
  readonly door: AttachDoor;
  readonly redact: (text: string) => string;
  /** `redact`'s cut made off the event loop, for a large frame. Absent: every frame is cut here at once. */
  readonly ahead?: CutAhead;
  /** The most characters that may wait to be sent (run-front-queue.ts), past which `over` is called. */
  readonly sendMax: number;
  readonly over: () => void;
  /** The most acks one client may have unanswered at once. */
  readonly askedMax: number;
  /** An answer's words in place of ones the redactor withheld (the front's WITHHELD_ANSWER). */
  readonly withheld: string;
  /** A frame's text sent to the client: false when its socket is no longer open. */
  readonly send: (text: string) => boolean;
  /** A turn of this client's: the run's idle bound counts from now. */
  readonly used: () => void;
  readonly log?: (line: string) => void;
}

/** A Claude client on the session's hub: what it sends taken in (claudeFrameIn), what the hub sends it screened out
 *  (claudeFrameOut). `receive` never throws; `close` when the client goes. */
export function claudeClient(opts: ClaudeClientOptions): { receive(data: unknown, binary: boolean): void; close(): void } {
  /** This client's acks the hub has not answered yet. */
  const waiting = new Set<string>();
  const refuse = (ack: string, message: string) => void opts.send(JSON.stringify({ ack, error: { message } }));
  const sent = (frame: Frame, text: string | undefined) => {
    if (text === undefined) return void opts.log?.("claude-run-front: a frame the screen does not allow was dropped");
    if (typeof frame.ack === "string") waiting.delete(frame.ack);
    opts.send(text);
  };
  const queue = frameQueue({ redact: opts.redact, ahead: opts.ahead, max: opts.sendMax, over: opts.over, log: opts.log });
  const attached = opts.session.attach({
    send: (frame) => {
      const chars = JSON.stringify(frame).length;
      const out = (redact: ClaudeClientOptions["redact"]) => claudeFrameOut(frame, redact, opts.withheld);
      if (!queue.waits(chars)) return sent(frame, out(opts.redact));
      queue.add(chars, async () => sent(frame, await queue.cut(chars, out)));
    },
  }, opts.door);
  return {
    receive: (data, binary) => {
      const frame = claudeFrameIn(data, binary);
      if (!frame) return void opts.log?.("claude-run-front: a frame that is no attach event was dropped");
      if ("refused" in frame) return refuse(frame.refused, "agentrun: a terminal can send this run its messages and a stop, nothing else");
      const { ack } = frame;
      // The same id again while its first is still waiting (a client sending again): dropped, the first's one answer
      // coming under it. Never refused under that id: the client would take that as the first's answer and send it again
      // under a new id while the first still runs, a second turn.
      if (ack !== undefined && waiting.has(ack)) return void opts.log?.("claude-run-front: a frame under an id still waiting for its answer was dropped");
      if (ack !== undefined && waiting.size >= opts.askedMax) return refuse(ack, `agentrun: ${opts.askedMax} messages from this terminal are still waiting for an answer: send it again once one is answered`);
      if (frame.event.type === "user") opts.used();
      if (ack !== undefined) waiting.add(ack);
      try {
        attached.receive({ event: frame.event, ...(ack !== undefined ? { ack } : {}) });
      } catch (error) {
        opts.log?.(`claude-run-front: a frame was dropped: ${error instanceof Error ? error.name : "failure"}`);
        if (ack !== undefined) (waiting.delete(ack), refuse(ack, "agentrun: the message failed on the run's side and was not sent"));
      }
    },
    close: () => (queue.close(), attached.close()),
  };
}
