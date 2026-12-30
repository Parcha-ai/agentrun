// pi's terminal UI on a pi run (docs/pi-attach.md): its screen's rules (claude-run-screen.ts ScreenRules), read by the
// front's one screen code as Claude's are (codex-run-front.ts startRunFront, `screen: "pi"`). The session's hub
// (adapters/pi-attach.ts) speaks Claude's envelope with pi's own shapes inside: pi-ai messages, pi's RPC events and
// commands.
//
// Out, a history of user, assistant and tool result messages, pi's six live events and the run's background commands, each built again from the fields
// its type has, never the hub's event as it is; the message in a message_end or a history goes with every field it has,
// redacted whole on its own, and one the redactor leaves no longer JSON in its shape,
// keeping only what places it. In, a turn (`prompt`, `steer`, `follow_up`, with an ack) of its
// text alone and no longer than the run's door takes, and `abort`; any other command reaches the hub as its name alone,
// to be refused there in its words. The hub bounds neither a client's turns waiting at the door nor a frame's size: the
// screen's code does (askedMax, frameMax), and a turn past the door's bound is refused here, before it waits there.
import { NOT_OFFERED, TEXT_ONLY } from "./adapters/pi-attach.js";
import { CLAUDE_FRAME_MAX, type FrameIn, frameIn, frameOut, type ScreenRules } from "./claude-run-screen.js";

type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);

/** The messages a client is shown, by role: pi-ai's user, assistant and tool result messages. */
const ROLES = new Set(["user", "assistant", "toolResult"]);
/** A client's turns: the run's next message, whichever it is (the run decides when it goes in). */
const TURNS = new Set(["prompt", "steer", "follow_up"]);
/** A command's name as the hub reads it. */
const COMMAND = /^[a-z_]{1,64}$/;
/** The longest turn a client may send, in characters: the run's door's bound on a message (routes/run-commands.ts
 *  MAX_MESSAGE), read here so a longer one never waits at the hub. */
export const PI_TURN_MAX = 20_000;
/** What a client is told of a turn past it, in the door's own words. */
export const TOO_LONG = `agentrun: a message is at most ${PI_TURN_MAX} characters`;

/** A live event as a client is sent it: one of pi's six, or the run's background commands, built again from the fields
 *  its type has (a message one of the roles shown); undefined for any other. */
function live(event: Frame): Frame | undefined {
  const call = typeof event.toolCallId === "string" && typeof event.toolName === "string" ? { toolCallId: event.toolCallId, toolName: event.toolName } : undefined;
  switch (event.type) {
    case "agent_start":
      return { type: "agent_start" };
    case "message_end":
      return isObject(event.message) && ROLES.has(event.message.role as string) ? { type: "message_end", message: event.message } : undefined;
    case "tool_execution_start":
      return call ? { type: "tool_execution_start", ...call, args: isObject(event.args) ? event.args : {} } : undefined;
    case "tool_execution_end": {
      const result = isObject(event.result) && Array.isArray(event.result.content) ? event.result : undefined;
      return call && result ? { type: "tool_execution_end", ...call, result: { content: result.content, ...(isObject(result.details) ? { details: result.details } : {}) }, isError: event.isError === true } : undefined;
    }
    case "queue_update":
      return { type: "queue_update", steering: strings(event.steering), followUp: strings(event.followUp) };
    case "agent_settled":
      return { type: "agent_settled", ...(event.aborted === true ? { aborted: true } : {}) };
    case "background":
      return { type: "background", tasks: Array.isArray(event.tasks) ? event.tasks.filter(isObject).map((one) => ({ task_id: String(one.task_id), description: String(one.description) })) : [] };
    default:
      return undefined;
  }
}

/** A client's command as the hub takes it: a turn with an ack, its text alone and within the door's bound (TEXT_ONLY and
 *  TOO_LONG refused here); `abort`, with an ack or none; any other command with an ack, its name alone (the hub answers
 *  it), refused here when its name is no word. A turn with no ack, and any other command with none, is dropped. */
function take(event: Frame, ack: string | undefined): FrameIn {
  const type = event.type;
  if (typeof type === "string" && TURNS.has(type)) {
    if (ack === undefined) return undefined;
    if (typeof event.message !== "string" || Object.keys(event).some((key) => key !== "type" && key !== "message")) return { refused: ack, words: TEXT_ONLY };
    if (event.message.length > PI_TURN_MAX) return { refused: ack, words: TOO_LONG };
    return { event: { type, message: event.message }, ack };
  }
  if (type === "abort") return { event: { type }, ...(ack !== undefined ? { ack } : {}) };
  if (ack === undefined) return undefined;
  return typeof type === "string" && COMMAND.test(type) ? { event: { type }, ack } : { refused: ack, words: NOT_OFFERED };
}

/** pi's attach frames (adapters/pi-attach.ts, docs/pi-attach.md). A message withheld keeps what places it: its type and
 *  role, a tool call's id and its tool's name, a content part's id, its stop reason and whether it is an error. */
export const PI_SCREEN: ScreenRules = {
  name: "pi-run-front",
  past: (message) => ROLES.has(message.role as string),
  live,
  kept: new Set(["type", "role", "toolCallId", "toolName", "id", "stopReason", "isError"]),
  frameMax: CLAUDE_FRAME_MAX,
  model: true,
  take,
  turns: TURNS,
  refusal: NOT_OFFERED,
};

/** pi's screen out (frameOut by PI_SCREEN). */
export const piFrameOut = (frame: Frame, redact: (text: string) => string, withheld: string, held?: () => readonly string[]): string | undefined => frameOut(frame, PI_SCREEN, redact, withheld, held);
/** pi's screen in (frameIn by PI_SCREEN). */
export const piFrameIn = (data: unknown, binary: boolean): FrameIn => frameIn(data, binary, PI_SCREEN);
