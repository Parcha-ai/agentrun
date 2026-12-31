// The Claude Code TUI on a claude-agent run (docs/claude-attach.md): the front's side of each of its clients
// (codex-run-front.ts startRunFront, `screen: "claude"`). The session's hub (@parcha/agentrun-run-adapters-claude-agent
// attach.ts) speaks the attach frames to each client; this screens them both ways, as Codex's screen does its JSON-RPC.
//
// Out, the hub's frames alone (`history`, `message`, `live`, `ack`), built again from the fields each has, never sent as
// the hub's object: every message is redacted whole by the run's redactor, each one apart, before any is put beside
// another, so a held value is never found, or made, across two. The text of an answer still being written (`live`) goes
// by live-answer.ts, which holds back what may be the beginning of a value or a key. A message the redactor leaves no
// longer JSON goes in its own shape with its words withheld (withheldMessage), so a turn's end still reaches the client;
// one whose shape would carry a held value is dropped. In, a client's `{event, ack}` alone, its event a turn (`user`) or
// a control request: anything else is answered (its ack) or dropped, and never reaches the hub. Each ack is answered
// once before another under it, and at most `askedMax` wait at once.
//
// What a screen lets through is data (ScreenRules): Claude's here (CLAUDE_SCREEN), pi's in pi-run-screen.ts, each read
// by this one code, so pi's terminal UI on a pi run (the same envelope, pi's shapes inside) is screened as Claude's is.
import { claudeCapWords } from "./cap-terminal.js";
import type { AttachableSession, AttachDoor } from "./codex-run-front.js";
import { LIVE_HELD_MAX, liveBlocks, stoppedText } from "./live-answer.js";
import { coveredAcross, messageRecords } from "./redact.js";
import { type CutAhead, frameQueue } from "./run-front-queue.js";

type Frame = Record<string, unknown>;

const isObject = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);

/** A client's ack id (the hub's CLIENT_ID). */
const ACK = /^[A-Za-z0-9_-]{1,64}$/;
/** The SDK messages a client is sent live (the hub's). */
const LIVE = new Set(["user", "assistant", "result", "control_response"]);
/** The runner's own words as the hub says them (attach.ts notice), live and in a history: no other system message is sent. */
const isNotice = (message: Frame): boolean => message.type === "system" && message.subtype === "informational";
/** The run's background commands, as the hub says them live. */
const isBackground = (message: Frame): boolean => message.type === "system" && message.subtype === "background_tasks_changed";
/** The fields a message keeps in its withheld shape: what names and places it, never words of the run's. */
const KEPT = new Set(["type", "subtype", "level", "uuid", "session_id", "parent_tool_use_id", "role", "id", "tool_use_id", "request_id", "stop_reason", "is_error"]);
/** The most one live message may take, as sent: past it, its words are withheld (it is sent in its shape). The hub sends
 *  a history far smaller (HISTORY_MAX), and the front drops a client left this far past twice behind (ATTACH_SEND_MAX). */
export const CLAUDE_FRAME_MAX = 4 << 20;
/** What a client is told in place of a history the run's redactor found a held value across (never in one message). */
export const HISTORY_WITHHELD = "agentrun: the run's conversation was withheld: it carried a value the run holds. Attach again, or read it in the console";

/** What a client's frame is as its hub takes it: its event (with its ack, when it has one, and the question it names, on a
 *  screen that carries them), an ack to answer with a
 *  refusal (`words`, else the screen's `refusal`), or undefined (dropped). */
export type FrameIn = { readonly event: Frame; readonly ack?: string; readonly again?: true; readonly question_asked_at?: string | null } | { readonly refused: string; readonly words?: string } | undefined;

/** What one screen lets through, both ways: its hub's frames, as data its one code (frameOut, frameIn, screenClient)
 *  reads. */
export interface ScreenRules {
  /** What its log lines are said under. */
  readonly name: string;
  /** Whether a history keeps this message. */
  readonly past: (message: Frame) => boolean;
  /** A history's message in the words a client reads (`live` says its own). */
  readonly words?: (message: Frame) => Frame;
  /** A live message as a client is sent it, built again from its own fields; undefined for one never sent. */
  readonly live: (message: Frame) => Frame | undefined;
  /** A live message's own shape when the redactor fails on it, in place of the one `kept` makes; undefined: that one. */
  readonly shape?: (message: Frame) => Frame | undefined;
  /** The fields a message keeps in its withheld shape. */
  readonly kept: ReadonlySet<string>;
  /** The most one live message may take, as sent. */
  readonly frameMax: number;
  /** The live message a client waits on (Claude's `control_response`): one that cannot be sent goes as an error under its
   *  request's id. */
  readonly answer?: string;
  /** Its hub tells a question the session is held on (`question`, and `questions` on a history), and a client's turn
   *  names the one it answers (`question_asked_at`): Claude's. */
  readonly question?: true;
  /** A history names the answers a person stopped (`stopped`): Claude's. */
  readonly stopped?: true;
  /** A history says its conversation's model (pi's terminal UI shows it). */
  readonly model?: true;
  /** A message that holds a file's lines, each a string of its own, without them where the redactor would cut something
   *  that runs over more than one: string by string it is not found. */
  readonly lines?: (message: Frame, redact: (text: string) => string) => Frame;
  /** A client's event (an object) as its hub takes it, its ack (a client's id) or none (frameIn's answer). */
  readonly take: (event: Frame, ack: string | undefined) => FrameIn;
  /** The events that are a client's turn: the run's idle bound counts from each. */
  readonly turns: ReadonlySet<string>;
  /** What a client is told of an event refused with no words of its own. */
  readonly refusal: string;
}

/** An edit's result, without its hunks (`agentrun/editHunks`: lines of the file, those around the edit too) where the
 *  redactor would cut something that runs over more than one line of the file as it was, or as it is now. */
function editLines(message: Frame, redact: (text: string) => string): Frame {
  const result = isObject(message.tool_use_result) ? message.tool_use_result : undefined;
  const hunks = isObject(result?._meta) ? result._meta["agentrun/editHunks"] : undefined;
  if (!Array.isArray(hunks)) return message;
  const whole = hunks.every((hunk) => {
    const lines = (isObject(hunk) && Array.isArray(hunk.lines) ? hunk.lines : []).map(String);
    return ["-", "+"].every((side) => {
      const text = lines.filter((line) => line[0] === " " || line[0] === side).map((line) => line.slice(1));
      return redact(text.join("\n")) === text.map(redact).join("\n");
    });
  });
  if (whole) return message;
  const { _meta: _lines, ...rest } = result!;
  return { ...message, tool_use_result: rest };
}

/** Claude Code's attach frames (the Agent SDK's messages): a history's user and assistant messages and the runner's notices;
 *  live, those, the run's background commands, each turn's result and an answer to a client's control request; in, a turn (`user`, with an ack) or a control request that
 *  names the request the hub answers it under. */
export const CLAUDE_SCREEN: ScreenRules = {
  name: "claude-run-front",
  past: (message) => message.type === "user" || message.type === "assistant" || isNotice(message),
  words: claudeCapWords,
  // The run's background commands and sub-agents: rebuilt from their fields, each description redacted as any message is.
  live: (message) => {
    if (isBackground(message)) return { type: "system", subtype: "background_tasks_changed", tasks: Array.isArray(message.tasks) ? message.tasks.filter(isObject).map((one) => ({ task_id: String(one.task_id), task_type: one.task_type === "local_agent" ? "local_agent" : "local_bash", description: String(one.description) })) : [] };
    return LIVE.has(message.type as string) || isNotice(message) ? claudeCapWords(message) : undefined;
  },
  lines: editLines,
  shape: (message) => (isBackground(message) ? { ...message, tasks: (message.tasks as Frame[]).map((one) => ({ ...one, description: "[redacted]" })) } : undefined),
  kept: KEPT,
  frameMax: CLAUDE_FRAME_MAX,
  answer: "control_response",
  question: true,
  stopped: true,
  take: (event, ack) => {
    if (event.type !== "user" && event.type !== "control_request") return typeof ack === "string" ? { refused: ack } : undefined;
    if (event.type === "user" && ack === undefined) return undefined;
    // A control request names the request the hub answers it under (request_id, a client id): one that names none is never
    // answered, and its ack would hold one of the client's places for good.
    if (event.type === "control_request" && (typeof event.request_id !== "string" || !ACK.test(event.request_id))) return typeof ack === "string" ? { refused: ack } : undefined;
    return { event, ...(typeof ack === "string" ? { ack } : {}) };
  },
  turns: new Set(["user"]),
  refusal: "agentrun: a terminal can send this run its messages and a stop, nothing else",
};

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

/** `message` in its own shape with every string but what places it (`kept`, Claude's by default) said as `mark`, so the
 *  client still sees the message and where it goes. Undefined when what the shape keeps (its keys, kept strings and
 *  numbers, joined and redacted as one text, so a value split across two is found too) would carry a held value. */
export function withheldMessage(message: Frame, redact: (text: string) => string, mark = "[redacted]", kept: ReadonlySet<string> = KEPT): Frame | undefined {
  const said: string[] = [];
  const blanked = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key !== undefined && kept.has(key) ? (said.push(value), value) : mark;
    if (typeof value === "number") return said.push(String(value)), value;
    if (Array.isArray(value)) return value.map((one) => blanked(one));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, one]) => (said.push(name), [name, blanked(one, name)])));
    return value;
  };
  const shape = blanked(message) as Frame;
  try {
    const words = said.join("\n");
    if (redact(words) !== words) return undefined;
    const text = JSON.stringify(shape);
    return redact(text) === text ? shape : undefined;
  } catch {
    return undefined;
  }
}

/** One message as a client is sent it: redacted whole, else in its withheld shape, else undefined. */
const shown = (message: Frame, redact: (text: string) => string, kept: ReadonlySet<string>): Frame | undefined => {
  const text = redactedWhole(message, redact);
  return text !== undefined ? (JSON.parse(text) as Frame) : withheldMessage(message, redact, "[redacted]", kept);
};

/** `frame`, a history, with its messages and the answers a person stopped, each of these in its place among them, read as
 *  one by `records` (redact.ts messageRecords): a value that goes on from one of them into the next is covered in both, and
 *  so is one an answer was stopped in. An answer that names no place among them is left out. */
function historyRead(frame: Frame, history: readonly unknown[], records: ReturnType<typeof messageRecords>): Frame {
  const stopped = (Array.isArray(frame.stopped) ? frame.stopped : []).filter((one): one is Frame & { text: string } => isObject(one) && typeof one.text === "string");
  const list: unknown[] = [];
  const answers = new Map<number, Frame>();
  // Read as said by whoever said the message above it, or the first one below where none is (redact.ts speakerOf).
  const saidBy = (one: unknown): Frame | undefined => (isObject(one) && isObject(one.message) && one.message.role === "assistant" ? one.message : undefined);
  let id = saidBy(history.find(saidBy))?.id;
  for (let n = 0; n <= history.length; n += 1) {
    for (const one of stopped) if (one.place === n) answers.set(list.push({ message: { id, role: "assistant", content: [{ type: "text", text: one.text }] } }) - 1, one);
    if (n === history.length) break;
    const message = saidBy(history[n]);
    if (message) id = message.id;
    list.push(history[n]);
  }
  const read = records(list, new Set(answers.keys()));
  const textAt = (at: number) => (read[at] as { message: { content: [{ text: string }] } }).message.content[0].text;
  return { ...frame, history: read.filter((_, at) => !answers.has(at)), stopped: [...answers].map(([at, one]) => ({ ...one, text: textAt(at) })) };
}

/** A history's stopped answers, each rebuilt from its fields and redacted whole, without the end a value of `held` had
 *  begun in (live-answer.ts stoppedText). One nothing is left of is dropped, and all are where `held` is not
 *  there to tell. One the redactor leaves no longer JSON has its text withheld, or is dropped where its ids would carry a
 *  held value. */
function stoppedShown(stopped: unknown, redact: (text: string) => string, held?: () => readonly string[]): Frame[] {
  if (!held) return [];
  return (Array.isArray(stopped) ? stopped : []).filter(isObject).flatMap(({ id, text: said, steered }) => {
    if (typeof id !== "string" || typeof said !== "string") return [];
    const taken = Array.isArray(steered) ? { steered: steered.filter((one): one is string => typeof one === "string") } : {};
    const text = stoppedText(redact(said), held());
    if (!text.trim()) return [];
    const whole = redactedWhole({ id, text, ...taken }, redact);
    if (whole !== undefined) return [JSON.parse(whole) as Frame];
    const bare = redactedWhole({ id, text: "[redacted]", ...taken }, redact);
    return bare !== undefined ? [JSON.parse(bare) as Frame] : [];
  });
}

/** A frame of the hub's as a client is sent it (its text), or undefined (dropped): a history, a message, or an ack,
 *  each rebuilt from its own fields and redacted (above), by `rules`. `withheld`: an answer's words in place of ones the
 *  redactor left no longer JSON. `held`: the values `redact` cuts, each covered also where a message says it over several
 *  of its text blocks (coveredAcross), which its JSON never holds as one text. */
export function frameOut(frame: Frame, rules: ScreenRules, redact: (text: string) => string, withheld: string, held?: () => readonly string[]): string | undefined {
  const lined = (message: Frame): Frame => {
    const covered = held ? coveredAcross(message, held) : message;
    return rules.lines?.(covered, redact) ?? covered;
  };
  if (Array.isArray(frame.history) && typeof frame.open === "boolean") {
    const history = frame.history.flatMap((one) => (isObject(one) && rules.past(one) ? [shown(lined(rules.words?.(one) ?? one), redact, rules.kept)].filter((kept): kept is Frame => kept !== undefined) : []));
    const model = rules.model && typeof frame.model === "string" ? redactedWhole(frame.model, redact) : undefined;
    const error = typeof frame.error === "string" ? redactedWhole(frame.error, redact) : undefined;
    const stopped = rules.stopped ? stoppedShown(frame.stopped, redact, held) : [];
    const out = JSON.stringify({ history, ...(stopped.length > 0 ? { stopped } : {}), open: frame.open, ...(model !== undefined ? { model: JSON.parse(model) as string } : {}), ...(frame.again === true ? { again: true } : {}), ...(frame.truncated === true ? { truncated: true } : {}), ...(rules.question && frame.questions === true ? { questions: true } : {}), ...(typeof frame.error === "string" ? { error: error === undefined ? HISTORY_WITHHELD : (JSON.parse(error) as string) } : {}) });
    // Each message was redacted alone: the history whole is checked once more, and withheld whole when its redaction
    // would change it (a held value across two messages), never sent with one made by putting them side by side.
    try {
      if (redact(out) === out) return out;
    } catch {}
    return JSON.stringify({ history: [], open: frame.open, error: HISTORY_WITHHELD });
  }
  if (isObject(frame.message)) {
    const live = rules.live(frame.message);
    if (!live) return undefined;
    const message = lined(live);
    const text = redactedWhole({ message }, redact);
    if (text !== undefined && Buffer.byteLength(text) <= rules.frameMax) return text;
    const own = text === undefined ? rules.shape?.(message) : undefined;
    if (own) return JSON.stringify({ message: own });
    // An answer the client waits on goes as an error under its request's id; any other message in its shape.
    if (rules.answer !== undefined && message.type === rules.answer) {
      const requestId = (message.response as { request_id?: unknown } | undefined)?.request_id;
      return typeof requestId === "string" && ACK.test(requestId) ? JSON.stringify({ message: { type: rules.answer, response: { subtype: "error", request_id: requestId, error: withheld } } }) : undefined;
    }
    const shape = withheldMessage(message, redact, text === undefined ? "[redacted]" : "[too large to show]", rules.kept);
    return shape ? JSON.stringify({ message: shape }) : undefined;
  }
  if (rules.question && isObject(frame.question) && typeof frame.question.text === "string" && typeof frame.question.asked_at === "string") {
    const { text, asked_at } = frame.question;
    return redactedWhole({ question: { text, asked_at } }, redact) ?? JSON.stringify({ question: { text: "[redacted]", asked_at } });
  }
  if (typeof frame.ack === "string" && ACK.test(frame.ack)) {
    const ack = frame.ack;
    const error = isObject(frame.error) ? frame.error : undefined;
    const out = { ack, ...(error ? { error: { message: typeof error.message === "string" ? error.message : "agentrun: the message was not sent", ...(isObject(error.data) ? { data: error.data } : {}) } } : {}) };
    return redactedWhole(out, redact) ?? JSON.stringify({ ack, error: { message: withheld } });
  }
  return undefined;
}

/** Claude's screen out (frameOut by CLAUDE_SCREEN). */
export const claudeFrameOut = (frame: Frame, redact: (text: string) => string, withheld: string, held?: () => readonly string[]): string | undefined => frameOut(frame, CLAUDE_SCREEN, redact, withheld, held);

/** What a client sent, as its hub takes it by `rules` (ScreenRules.take): `{event, ack}` with its ack (when it has one)
 *  a client's id; undefined (dropped) for anything that is no such object. */
export function frameIn(data: unknown, binary: boolean, rules: ScreenRules): FrameIn {
  let parsed: unknown;
  try {
    parsed = binary ? undefined : JSON.parse(String(data));
  } catch {}
  if (!isObject(parsed) || !isObject(parsed.event)) return undefined;
  const { ack, event } = parsed;
  if (ack !== undefined && (typeof ack !== "string" || !ACK.test(ack))) return undefined;
  const taken = rules.take(event, ack as string | undefined);
  if (!taken || !("event" in taken)) return taken;
  const asked = parsed.question_asked_at;
  return { ...taken, ...(parsed.again === true ? { again: true as const } : {}), ...(rules.question && (typeof asked === "string" || asked === null) ? { question_asked_at: asked } : {}) };
}

/** Claude's screen in (frameIn by CLAUDE_SCREEN): its event a turn (with an ack, so it is counted till answered) or a
 *  control request; `refused` with the ack to answer for an event the hub takes none of. */
export const claudeFrameIn = (data: unknown, binary: boolean): FrameIn => frameIn(data, binary, CLAUDE_SCREEN);

/** The pieces of the answer being written, as one client is sent them: each of its blocks of text as it may be shown
 *  by now (liveBlocks); what is held back of the last one is dropped, as the whole message follows. A clear drops the
 *  answer's held-back text and goes through only when a piece of that answer was already sent. */
function pieces(redact: (text: string) => string, held: () => readonly string[]): { sent(piece: unknown, before?: string): string[]; whole(message: unknown): void } {
  let id = "";
  let sent = false;
  let shown = liveBlocks(redact, held);
  /** A message went out whole: the pieces of its blocks so far are over. */
  const whole = (message: unknown): void => {
    if (id && isObject(message) && isObject(message.message) && message.message.id === id) shown.whole();
  };
  const pieceOut = (piece: unknown, before = ""): string[] => {
    if (!isObject(piece) || typeof piece.id !== "string" || !ACK.test(piece.id)) return [];
    if (piece.clear === true) {
      if (id !== piece.id) return [];
      const had = sent;
      id = "";
      sent = false;
      shown = liveBlocks(redact, held);
      return had ? [JSON.stringify({ live: { id: piece.id, clear: true } })] : [];
    }
    if (typeof piece.at !== "number" || !Number.isSafeInteger(piece.at) || typeof piece.text !== "string") return [];
    if (id !== piece.id) (id = piece.id), (sent = false), (shown = liveBlocks(redact, held, before));
    const out = shown.more(piece.at, piece.text);
    if (out.length) sent = true;
    return out.map(({ at, text }) => JSON.stringify({ live: { id, at, text } }));
  };
  return { sent: pieceOut, whole };
}

/** A turn begins: the hub's one other live frame, with nothing of the run in it. */
const STARTS = JSON.stringify({ live: { starts: true } });

export interface ClaudeClientOptions {
  readonly session: AttachableSession;
  /** The run's door, bound to the person the server named at this client's attach (the front's). */
  readonly door: AttachDoor;
  readonly redact: (text: string) => string;
  /** The values `redact` cuts, read as an answer's text comes. Absent: no answer is sent before it is whole. */
  readonly held?: () => readonly string[];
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

/** A client on the session's hub, screened by `rules`: what it sends taken in (frameIn), what the hub sends it screened
 *  out (frameOut). `receive` never throws; `close` when the client goes. */
export function screenClient(opts: ClaudeClientOptions & { readonly rules: ScreenRules }): { receive(data: unknown, binary: boolean): void; close(): void } {
  const { rules } = opts;
  /** This client's acks the hub has not answered yet. */
  const waiting = new Set<string>();
  const refuse = (ack: string, message: string) => void opts.send(JSON.stringify({ ack, error: { message } }));
  const sent = (frame: Frame, text: string | undefined) => {
    if (text === undefined) return void opts.log?.(`${rules.name}: a frame the screen does not allow was dropped`);
    if (typeof frame.ack === "string") waiting.delete(frame.ack);
    piece?.whole(frame.message);
    opts.send(text);
  };
  const queue = frameQueue({ redact: opts.redact, ahead: opts.ahead, max: opts.sendMax, over: opts.over, log: opts.log });
  const piece = opts.held ? pieces(opts.redact, opts.held) : undefined;
  // A message in several records (Claude Code's) is read as one, in the order the hub sends them: in the history all of
  // it, then from what went before.
  const records = opts.held ? messageRecords(opts.held, ["text", "thinking"]) : undefined;
  /** The answer being written, and the end of what it said since a message of it came whole. */
  let writing = { id: undefined as unknown, text: "" };
  /** Notes what `frame` says of an answer, as it comes. One that is stopped or refused never comes whole, but was said: once
   *  another begins it is read before that, so a value it was stopped in is covered where the next goes on with it. */
  const noted = (frame: Frame): void => {
    const live = isObject(frame.live) && typeof frame.live.text === "string" ? frame.live : undefined;
    const whole = isObject(frame.message) && isObject(frame.message.message) && frame.message.message.role === "assistant" ? frame.message.message : undefined;
    if (!live && !whole) return;
    const id = (live ?? whole)!.id;
    if (id !== writing.id) {
      if (writing.text) records!([{ message: { id: writing.id, role: "assistant", content: [{ type: "text", text: writing.text }] } }]);
      writing = { id, text: "" };
    }
    writing.text = live ? (writing.text + (live.text as string)).slice(-LIVE_HELD_MAX) : "";
  };
  const joined = (frame: Frame): Frame => {
    if (!records) return frame;
    noted(frame);
    if (Array.isArray(frame.history)) return rules.stopped ? historyRead(frame, frame.history, records) : { ...frame, history: records(frame.history) };
    return isObject(frame.message) ? { ...frame, message: records([frame.message])[0] } : frame;
  };
  const attached = opts.session.attach({
    send: (given) => {
      const frame = joined(given);
      const chars = JSON.stringify(frame).length;
      if ("live" in frame) {
        // Read now, not when its turn comes: what was said by then may be more.
        const before = records?.end();
        const live = () => { for (const text of isObject(frame.live) && frame.live.starts === true ? [STARTS] : (piece?.sent(frame.live, before) ?? [])) opts.send(text); };
        return queue.waits(chars) ? queue.add(chars, async () => live()) : live();
      }
      const out = (redact: ClaudeClientOptions["redact"]) => frameOut(frame, rules, redact, opts.withheld, opts.held);
      if (!queue.waits(chars)) return sent(frame, out(opts.redact));
      queue.add(chars, async () => sent(frame, await queue.cut(chars, out)));
    },
  }, opts.door);
  return {
    receive: (data, binary) => {
      const frame = frameIn(data, binary, rules);
      if (!frame) return void opts.log?.(`${rules.name}: a frame that is no attach event was dropped`);
      if ("refused" in frame) return refuse(frame.refused, frame.words ?? rules.refusal);
      const { ack } = frame;
      // The same id again while its first is still waiting (a client sending again): dropped, the first's one answer
      // coming under it. Never refused under that id: the client would take that as the first's answer and send it again
      // under a new id while the first still runs, a second turn.
      if (ack !== undefined && waiting.has(ack)) return void opts.log?.(`${rules.name}: a frame under an id still waiting for its answer was dropped`);
      if (ack !== undefined && waiting.size >= opts.askedMax) return refuse(ack, `agentrun: ${opts.askedMax} messages from this terminal are still waiting for an answer: send it again once one is answered`);
      if (rules.turns.has(frame.event.type as string)) opts.used();
      if (ack !== undefined) waiting.add(ack);
      try {
        attached.receive({ event: frame.event, ...(ack !== undefined ? { ack } : {}), ...(frame.again ? { again: true } : {}), ...(frame.question_asked_at !== undefined ? { question_asked_at: frame.question_asked_at } : {}) });
      } catch (error) {
        opts.log?.(`${rules.name}: a frame was dropped: ${error instanceof Error ? error.name : "failure"}`);
        if (ack !== undefined) (waiting.delete(ack), refuse(ack, "agentrun: the message failed on the run's side and was not sent"));
      }
    },
    close: () => (queue.close(), attached.close()),
  };
}

/** A Claude client on the session's hub (screenClient by CLAUDE_SCREEN). */
export const claudeClient = (opts: ClaudeClientOptions): { receive(data: unknown, binary: boolean): void; close(): void } => screenClient({ ...opts, rules: CLAUDE_SCREEN });
