// The attach point of a pi session (pi.ts, an adapter made with `attach`): clients (a person's pi terminal UI, through the
// run's front) on the run's root conversation, as Claude's hub (@parcha/agentrun-harness-claude attach.ts) serves a
// claude-agent session's. The frames are Claude's envelope (docs/claude-attach.md) carrying pi's own shapes: pi-ai
// messages, and pi's RPC events and commands.
//
// One run is one conversation, whatever the client. A client never drives pi: the adapter loop drives every turn, and the
// hub shows what the conversation holds and hands a client's turn to the run's door.
// - On joining, a client is sent the conversation so far, read from the root's entries a page at a time: its user,
//   assistant and tool result messages, never a system entry (it names the session's tools and instructions) or a row
//   the host keeps for itself (a phase, but for the one that marks a stopped message; a session key, a request's start), the latest HISTORY_MAX bytes of them whole.
// - Then each commit to the conversation, as its watch sees it, goes to every client as pi's events: a run's start and
//   end, each new message once its entry is committed, each tool call's start and result, and the messages waiting for
//   the turn; while a pi assistant answer is being written (`pi.live`), its text blocks stream ahead as `{ live }` frames,
//   and a client that joins meanwhile is sent each block's text so far after its history, then the same pieces. A user
//   message from a trigger or the server also names that kind of origin.
// - A client's `prompt`, `steer` and `follow_up` are the run's next message through the door, its text alone; its `abort`
//   is the door's stop of the run's turn. A native Pi client can also send user_shell and abort_shell, each
//   with its own id. The resulting bashExecution is shared by every terminal, live and on join.
// - The run's background commands alive now (`background`) go to every client when the list changes, and to a new client
//   after its history when there are any: a client counts none from its history until it is told.
// A run whose record the loop keeps (record-attach.ts) is served the same way, its entries read as pi's messages.
// The front redacts every frame the hub sends, and it alone holds the run's secrets: the hub sends what the journal holds,
// cut only of pi's own price of a request and of a provider's opaque signatures.
import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, ConversationWindow, Cursor, EntryId, EntryQuery, EntryRecord, InboxState, LiveState } from "@earendil-works/pi-durable";
import type { AttachDoor } from "../codex-run-front.js";
import { capSaid } from "../cap-terminal.js";
import { LEGACY_CAP_REFUSAL_PREFIX, legacyCapRefusal, requestOutcomeOf } from "../../timeline/legacy-cap-refusal.js";
import { HOST_PHASE } from "../../timeline/index.js";
import { tooLongWords } from "../../too-long.js";
import { KINDS } from "../journal-kinds.js";
import { recordCallRunsOf, recordMessagesOf, recordTurnOf, withInputOrigin } from "./record-attach.js";

type Frame = Record<string, unknown>;

/** A client's end (the front's): each frame the hub sends it. A send that throws loses that frame for that client alone. */
export interface PiAttachClient {
  send(frame: Frame): void;
}

/** A client joined: the frames it sent, handed in by the front, and its close when it goes. */
export interface PiAttached {
  receive(frame: Frame): void;
  close(): void;
}

/** The hub of one session: `attach` joins a client; `background` takes the run's background commands alive now, each
 *  list replacing the last; `close` ends the hub's watch with the session. */
export interface PiAttachHub {
  attach(client: PiAttachClient, door: AttachDoor): PiAttached;
  background(tasks: readonly { task_id: string; description: string }[]): void;
  close(): Promise<void>;
}

/** A client's ack: 1 to 64 of `[A-Za-z0-9_-]`. */
const ACK = /^[A-Za-z0-9_-]{1,64}$/;
/** The most of the conversation a client is sent on joining, in bytes of its JSON as UTF-8: the latest messages whole, the
 *  rest left out (`truncated`). Claude's hub's bound, which the front's frame bound is made for. */
export const HISTORY_MAX = 4 << 20;
/** The most the live frames kept for a client may take while its history is read, in bytes of their JSON: past it, the
 *  client is told the conversation could not be read (it moved on faster than it was read), never sent it with a hole. */
export const KEPT_MAX = 8 << 20;
/** Entries read a page at a time. */
const PAGE = 32;

export const NOT_OFFERED = "agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Esc";
export const NEW_RUN = "agentrun: a new conversation is a new run: start one with agentrun pi";
export const TEXT_ONLY = "agentrun: the run takes text alone from a terminal: no image is sent";
export const UNREAD = "agentrun: the run's conversation could not be read: attach again";
export const EMPTY = "agentrun: an empty message is not sent";

/** pi's commands on its session file, which a run has none of: a new conversation is a new run. */
const SESSION_OPS = new Set(["new_session", "switch_session", "fork", "clone", "get_tree", "navigate_tree", "set_session_name", "export_html"]);
/** A client's turn: the run's next message, whichever it is (the run decides when it goes in). */
const TURNS = new Set(["prompt", "steer", "follow_up"]);
/** The entries a client is shown, each with the role of its messages: pi's user, assistant and tool result entries, and
 *  the host's input entry, which pi places in place of a user entry for a message with an origin: its user message
 *  and the kind of origin alone. */
const SHOWN: ReadonlyMap<string, string> = new Map([["pi.user", "user"], [KINDS.input, "user"], ["pi.assistant", "assistant"], ["pi.tool-result", "toolResult"]]);
/** A content part's opaque provider data, never shown. */
const SIGNATURES = new Set(["textSignature", "thinkingSignature", "thoughtSignature"]);
const COST = new Set(["cost"]);

const isObject = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);
const omit = (value: Frame, keys: ReadonlySet<string>): Frame => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.has(key)));

/** The non-empty text blocks of `pi.live.generation.message`, by index in `content`. Thinking and tool calls are left out. */
function liveTextBlocks(live: LiveState): Map<number, string> {
  const blocks = new Map<number, string>();
  const message = live.generation?.message;
  if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) return blocks;
  for (let at = 0; at < message.content.length; at += 1) {
    const part = message.content[at];
    if (isObject(part) && part.type === "text" && typeof part.text === "string" && part.text.length > 0) blocks.set(at, part.text);
  }
  return blocks;
}

/** Whether `next` extends every text block already sent in `prev` without shrinking or diverging. */
function extendsBlocks(prev: ReadonlyMap<number, string>, next: ReadonlyMap<number, string>): boolean {
  for (const [at, text] of prev) {
    const now = next.get(at);
    if (now === undefined || !now.startsWith(text)) return false;
  }
  return true;
}

/** Identity of the active generation attempt in `pi.live`, or undefined when no generation is active. */
function generationKey(live: LiveState): string | undefined {
  const attempt = live.generation?.attempt;
  if (typeof attempt !== "number") return undefined;
  return `${live.run?.taskId ?? ""}:${live.run?.turns ?? ""}:${attempt}`;
}

/** Whether the run's cap refused `message`'s request: its own mark says so, or, on an older entry that has none, its error
 *  is the cap's words alone or the model proxy's answer with the cap's code. */
function capRefused(message: Frame): boolean {
  const outcome = requestOutcomeOf(message);
  if (message.stopReason !== "error" || outcome === "answer") return false;
  return outcome === "cap" || LEGACY_CAP_REFUSAL_PREFIX.test(String(message.errorMessage)) || legacyCapRefusal(message.errorMessage) !== undefined;
}

/** A message as a client is sent it: pi's own price of its request (`usage.cost`: not what the run is billed) and every
 *  content part's provider signature left out, a cap refusal (capRefused) in the words the other terminals say
 *  (capSaid) and a refusal for its length in plain words (tooLongWords); the rest as pi keeps it. */
function shown(message: Frame): Frame {
  const plain = (capRefused(message) ? capSaid(message.errorMessage) : undefined) ?? tooLongWords(message);
  return Object.fromEntries(Object.entries(plain === undefined ? message : { ...message, errorMessage: plain }).map(([key, value]) => [key, key === "usage" && isObject(value) ? omit(value, COST) : key === "content" && Array.isArray(value) ? value.map((part) => (isObject(part) ? omit(part, SIGNATURES) : part)) : value]));
}

/** The messages of `entry` a client is shown (SHOWN), cut (shown); none of any other kind. The row that tells pi's next
 *  request of a message stopped before its turn began is shown as pi keeps an answer that was stopped, never its words. */
function piMessagesOf(entry: EntryRecord): Frame[] {
  if (entry.kind === HOST_PHASE && entry.model?.length) return [{ role: "assistant", content: [], stopReason: "aborted" }];
  if (entry.kind === KINDS.userShell && isObject(entry.data)) {
    const { id, command, output, exit_code: exitCode } = entry.data;
    return [{ role: "bashExecution", id, command, output, exitCode }];
  }
  const role = SHOWN.get(entry.kind);
  if (role === undefined) return [];
  return ((entry.model ?? []) as readonly unknown[])
    .filter((message): message is Frame => isObject(message) && message.role === role)
    .map((message) => role === "user" ? withInputOrigin(entry, shown(message)) : shown(message));
}

/** The messages waiting for the turn, split by how each goes in (pi's inbox; a write is none). */
function queueOf(inbox: unknown): { steering: string[]; followUp: string[] } {
  const queue = { steering: [] as string[], followUp: [] as string[] };
  for (const item of (inbox as Partial<InboxState> | undefined)?.items ?? []) {
    if (item.mode === "write") continue;
    const content = item.content as unknown;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n") : "";
    (item.mode === "steer" ? queue.steering : queue.followUp).push(text);
  }
  return queue;
}

/** A door's refusal as a client is told it: its words, as an `agentrun:` line, and its server error envelope when it has
 *  one. */
function refusalOf(error: unknown): Frame {
  const text = String((error as Error | undefined)?.message ?? error);
  const envelope = (error as { envelope?: unknown } | undefined)?.envelope;
  return { message: text.startsWith("agentrun:") ? text : `agentrun: ${text}`, ...(isObject(envelope) ? { data: envelope } : {}) };
}

/** A client of the hub: its frames are kept (`kept`, with their size) until its history is sent; `gone` once it left.
 *  `midway`: it joined while an answer was written. */
interface Member {
  readonly client: PiAttachClient;
  kept: Frame[] | undefined;
  keptBytes: number;
  overflowed: boolean;
  gone: boolean;
  midway?: true;
}

/**
 * The hub on `root`, its watch begun now: every client is sent the conversation up to where the watch stands when it
 * joins, and every commit after it. `context` is the session's: its end ends the watch. `window`: the watch's (the
 * default, the newest 50 entries); entries a window drops before the hub has seen them are read from the conversation.
 * `record`: the root holds the loop's record, not pi's entries, of a run on `record.model`.
 */
export async function piAttachHub(root: Conversation, context: Context, window?: ConversationWindow, record?: { readonly model?: string }): Promise<PiAttachHub> {
  const messagesOf = record ? recordMessagesOf : piMessagesOf;
  const watch = await root.watch(context, window);
  const members = new Set<Member>();
  let closed = false;
  /** The run's background commands alive now. */
  let tasks: readonly { task_id: string; description: string }[] = [];
  const tasksFrame = (): Frame => ({ message: { type: "background", tasks } });
  // Where the hub stands: the newest entry it has handed on, whether a run is working, the queue it last sent, the
  // conversation's model, and the tool calls of the round (their arguments, and whether their start went).
  const first = watch.value;
  let last = Math.max(0, ...first.entries.map((entry) => entry.id), first.before ?? 0);
  let running = first.docs["pi.live"]?.run !== undefined;
  let queue = JSON.stringify(queueOf(first.docs["pi.inbox"]));
  const NO_QUEUE = JSON.stringify(queueOf(undefined));
  let model: string | undefined;
  const calls = new Map<string, { name: unknown; args: unknown }>();
  const started = new Set<string>();
  const sizes = new WeakMap<Frame, number>();
  /** The live assistant answer currently streaming, to the clients present when it started and those that joined since. */
  type Streaming = { readonly id: string; readonly key: string; readonly to: Member[]; readonly sent: Map<number, string>; emitted: boolean };
  let streaming: Streaming | undefined;
  let liveSeq = 0;
  /** A generation key already in flight when the hub started or already committed as `pi.assistant`: never streamed. */
  const firstLive = (first.docs["pi.live"] ?? {}) as LiveState;
  let ignoredGen: string | undefined = !record ? generationKey(firstLive) : undefined;
  // Joins and the watch's calls take turns on one line, so a client's history ends exactly where the frames it is sent
  // begin. A failure on it never stops the next.
  let line: Promise<void> = Promise.resolve();
  const onLine = (work: () => unknown): Promise<void> => (line = line.then(work).then(() => undefined, () => undefined));

  /** The tool calls an answer made, by id: a call's start carries its arguments, which pi's live slot does not. */
  const startOf = (callId: string, call: { name: unknown; args: unknown }): Frame => ({ type: "tool_execution_start", toolCallId: callId, toolName: call.name, args: call.args });
  const remember = (message: Frame) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return;
    for (const part of message.content) if (isObject(part) && part.type === "toolCall" && typeof part.id === "string") calls.set(part.id, { name: part.name, args: part.arguments });
  };
  const modelOf = (view: ConversationView) => {
    const id = record ? record.model : (view.docs["pi.agent"] as { model?: { modelId?: unknown } } | undefined)?.model?.modelId;
    model = typeof id === "string" ? id : undefined;
  };
  for (const entry of first.entries) messagesOf(entry).forEach(remember);
  modelOf(first);
  for (const slot of (first.docs["pi.live"] as LiveState | undefined)?.tools ?? []) if (slot.status !== "pending") started.add(slot.callId);

  const deliver = (member: Member, frame: Frame) => {
    try {
      member.client.send(frame);
    } catch {
      // That client loses this frame alone.
    }
  };
  /** A frame for one client: kept until its history is sent, dropped once it has gone. An answer is always kept (its
   *  client waits on it); live frames past KEPT_MAX are dropped, and the client is told (join). */
  const toMember = (member: Member, frame: Frame) => {
    if (member.gone) return;
    if (!member.kept) return deliver(member, frame);
    if (frame.ack === undefined) {
      if (member.overflowed) return;
      let bytes = sizes.get(frame);
      if (bytes === undefined) sizes.set(frame, (bytes = Buffer.byteLength(JSON.stringify(frame))));
      member.keptBytes += bytes;
      if (member.keptBytes > KEPT_MAX) {
        member.overflowed = true;
        member.kept = member.kept.filter((one) => one.ack !== undefined);
        return;
      }
    }
    member.kept.push(frame);
  };

  /** Pages of the root's entries for `query`, every item, in the query's order. */
  const read = async (query: Omit<EntryQuery, "conversationId">, each: (entry: EntryRecord) => boolean | void): Promise<void> => {
    let cursor: Cursor | undefined;
    do {
      const page = await root.entries(query, PAGE, cursor, context);
      for (const entry of page.items) if (each(entry) === false) return;
      cursor = page.next;
    } while (cursor !== undefined);
  };

  // A record says a turn runs by its entries alone: the newest one that opens or ends a turn. Its calls with no end yet
  // are read with it.
  if (record) {
    const since: EntryRecord[] = [];
    await read({ maxEntryId: last as EntryId }, (entry) => {
      const turn = recordTurnOf(entry);
      if (turn) running = turn === "open";
      else since.push(entry);
      return turn === undefined;
    });
    if (running) for (const entry of since.reverse()) {
      for (const message of messagesOf(entry)) message.role === "toolResult" ? calls.delete(String(message.toolCallId)) : remember(message);
      const runs = recordCallRunsOf(entry);
      if (runs !== undefined) started.add(runs);
    }
  }

  /** The conversation up to entry `through`, the latest HISTORY_MAX bytes of it, whole messages, oldest first. A read that
   *  fails is said in the frame: the client is told, never shown an empty conversation as the run's. */
  const history = async (through: number): Promise<{ history: Frame[]; truncated?: true; error?: string }> => {
    const messages: Frame[] = [];
    let bytes = 0;
    let truncated = false;
    try {
      await read({ maxEntryId: through as EntryId }, (entry) => {
        for (const message of messagesOf(entry).reverse()) {
          bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
          if (bytes > HISTORY_MAX) {
            truncated = true;
            return false;
          }
          messages.push(message);
        }
        return true;
      });
    } catch {
      return { history: [], error: UNREAD };
    }
    messages.reverse();
    // A record's result names no tool: its call, before it, does.
    const names = new Map<unknown, unknown>();
    if (record) for (const message of messages) {
      if (message.role === "toolResult") message.toolName = names.get(message.toolCallId) ?? "tool";
      else if (Array.isArray(message.content)) for (const part of message.content) if (isObject(part) && part.type === "toolCall") names.set(part.id, part.name);
    }
    return { history: messages, ...(truncated ? { truncated: true as const } : {}) };
  };

  /** A client joins where the hub stands: its history up to there, the text so far of an answer being written, the
   *  messages waiting for the turn then, and the frames kept for it meanwhile. */
  const join = (member: Member) => {
    if (member.gone || closed) return;
    members.add(member);
    const through = last;
    const open = running;
    const said = model;
    const waiting = queue;
    // A record's history shows a call the same whether it runs or waits on an approval: those that run are said after it.
    const runs = record ? [...calls].filter(([callId]) => started.has(callId)).map(([callId, call]) => startOf(callId, call)) : [];
    // The text so far of an answer being written, one piece for each block from its beginning, so the client's own screen
    // reads it whole. Taken here, on the line, so the pieces kept after these begin where they end.
    const soFar = new Set<Frame>();
    if (streaming) {
      const { id, sent, to } = streaming;
      to.push(member);
      member.midway = true;
      for (const [at, text] of [...sent].sort((a, b) => a[0] - b[0])) {
        const frame: Frame = { live: { id, at, text } };
        soFar.add(frame);
        toMember(member, frame);
      }
    }
    void history(through).then(({ history, truncated, error }) => {
      if (member.gone) return;
      const kept = member.kept ?? [];
      member.kept = undefined;
      // A client whose kept frames outgrew their bound is told the conversation could not be read, and is sent what comes
      // from now on.
      if (member.overflowed) {
        deliver(member, { history: [], open: running, error: UNREAD });
        // Pieces of the answer being written were dropped: no more of it is sent, since the client's screen would read
        // it from the middle of a block.
        const at = streaming?.to.indexOf(member) ?? -1;
        if (at >= 0) streaming!.to.splice(at, 1);
      } else {
        deliver(member, { history, open, ...(said === undefined ? {} : { model: said }), ...(truncated ? { truncated } : {}), ...(error === undefined ? {} : { error }) });
        for (const one of kept) if (soFar.has(one)) deliver(member, one);
        for (const message of runs) deliver(member, { message });
        // The queue goes out only when it changes: a client that joins while messages wait is sent them here.
        if (waiting !== NO_QUEUE) deliver(member, { message: { type: "queue_update", ...JSON.parse(waiting) } });
      }
      for (const one of kept) if (!soFar.has(one)) deliver(member, one);
      if (tasks.length) deliver(member, tasksFrame());
    });
  };

  /** One call of the watch: the commits since the last, as pi's events, to every client. */
  const step = async (view: ConversationView) => {
    if (closed) return;
    // Entries a window dropped before the hub saw them (more than its least size in one folded call) are read back. A read
    // back that fails leaves a hole no later commit fills: every client is told the conversation could not be read, as a
    // client whose kept frames overflowed is, and is sent what comes from now on.
    const missed: EntryRecord[] = [];
    let hole = false;
    if (view.before !== undefined && view.before > last) await read({ minEntryId: (last + 1) as EntryId, maxEntryId: view.before, order: "ascending" }, (entry) => void missed.push(entry)).catch(() => void (hole = true));
    const live = (view.docs["pi.live"] ?? {}) as LiveState;
    if (hole) {
      streaming = undefined;
      ignoredGen = generationKey(live);
      for (const member of members) toMember(member, { history: [], open: running, error: UNREAD });
    }
    const fresh = [...missed, ...view.entries.filter((entry) => entry.id > last)];
    const events: Frame[] = [];
    const clearStreaming = () => {
      if (!streaming) return;
      const current = streaming;
      streaming = undefined;
      if (!current.emitted) return;
      const frame: Frame = { live: { id: current.id, clear: true } };
      for (const member of current.to) toMember(member, frame);
    };
    const resetStreaming = () => {
      if (!streaming) return;
      const current = streaming;
      if (current.emitted) {
        const frame: Frame = { live: { id: current.id, clear: true } };
        for (const member of current.to) toMember(member, frame);
      }
      streaming = { id: `p${++liveSeq}`, key: current.key, to: current.to.filter((member) => !member.gone), sent: new Map(), emitted: false };
    };
    const start = (callId: string) => {
      const call = calls.get(callId);
      if (!call || started.has(callId)) return;
      started.add(callId);
      events.push(startOf(callId, call));
    };
    const settled = (aborted: boolean) => {
      events.push({ type: "agent_settled", ...(aborted ? { aborted: true } : {}) });
      calls.clear();
      started.clear();
    };
    if (!running && live.run) events.push({ type: "agent_start" });
    let committedAssistant = false;
    for (const entry of fresh) {
      last = Math.max(last, entry.id);
      const turn = record && recordTurnOf(entry);
      if (turn === "open" && !running) events.push({ type: "agent_start" });
      for (const message of messagesOf(entry)) {
        if (message.role !== "toolResult") {
          if (message.role === "assistant") committedAssistant = true;
          remember(message);
          events.push({ type: "message_end", message });
          continue;
        }
        // A call's result: its start first when the watch never saw it run (a call that ran between two of its calls).
        const callId = String(message.toolCallId);
        start(callId);
        events.push({ type: "tool_execution_end", toolCallId: callId, toolName: message.toolName ?? calls.get(callId)?.name ?? "tool", result: { content: message.content, ...(isObject(message.details) ? { details: message.details } : {}) }, isError: message.isError === true });
        calls.delete(callId);
      }
      const runs = record && recordCallRunsOf(entry);
      if (runs) start(runs);
      if (turn === "open") running = true;
      else if (turn && running) {
        settled(turn.aborted);
        running = false;
      }
    }
    for (const slot of live.tools ?? []) if (slot.status === "running" || slot.status === "sleeping" || slot.status === "waiting") start(slot.callId);
    const waiting = queueOf(view.docs["pi.inbox"]);
    if (JSON.stringify(waiting) !== queue) {
      queue = JSON.stringify(waiting);
      events.push({ type: "queue_update", ...waiting });
    }
    if (!record) {
      if (committedAssistant) {
        // A client that joined mid-answer and still reads its history is sent an answer that ended once, whole: none of
        // the pieces kept for it, a retried attempt's neither.
        for (const member of members) if (member.midway && member.kept) member.kept = member.kept.filter((one) => one.live === undefined);
        streaming = undefined;
        ignoredGen = generationKey(live);
      }
      if (running && !live.run) {
        clearStreaming();
        ignoredGen = undefined;
        settled(live.runFailure?.reason === "aborted");
      }
      running = live.run !== undefined;
    }
    modelOf(view);
    for (const event of events) {
      const frame = { message: event };
      for (const member of members) toMember(member, frame);
    }
    // Stream text blocks of the active pi generation to the clients present when it began, and to those that join it.
    if (!record && !committedAssistant && live.run !== undefined) {
      const genKey = generationKey(live);
      if (genKey !== ignoredGen) ignoredGen = undefined;
      if (genKey === undefined) {
        clearStreaming();
      } else if (genKey !== ignoredGen) {
        if (streaming && streaming.key !== genKey) clearStreaming();
        if (!streaming) streaming = { id: `p${++liveSeq}`, key: genKey, to: [...members].filter((member) => !member.gone), sent: new Map(), emitted: false };
        const blocks = liveTextBlocks(live);
        if (blocks.size === 0) {
          if (streaming.sent.size > 0) resetStreaming();
        } else {
          if (!extendsBlocks(streaming.sent, blocks)) resetStreaming();
          for (const [at, text] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
            const prev = streaming.sent.get(at) ?? "";
            if (text.length <= prev.length) continue;
            const delta = text.slice(prev.length);
            streaming.sent.set(at, text);
            streaming.emitted = true;
            const frame: Frame = { live: { id: streaming.id, at, text: delta } };
            for (const member of streaming.to) toMember(member, frame);
          }
        }
      }
    }
  };

  watch.start(async (call) => {
    if (call.kind === "value") await onLine(() => step(call.value));
  });

  return {
    attach(client, door) {
      const member: Member = { client, kept: [], keptBytes: 0, overflowed: false, gone: false };
      void onLine(() => join(member));
      // A client's turns go to the door one after another, in the order it sent them. Its stop goes at once: it must reach
      // the turn running now. One stop stops one thing: with no answer from the door that it found it, the turns sent
      // before the stop that the door has not taken yet are stopped too, once taken, as Claude's hub does. If the door
      // refuses them all, no second stop is sent: the turn running then may be another client's. The turns it sends after
      // the stop wait for it.
      let turns: Promise<void> = Promise.resolve();
      let waiting = 0;
      let taken = 0;
      // Only this socket can stop its commands. Leaving the terminal does not stop one.
      const commands = new Map<string, AbortController>();
      return {
        receive(frame) {
          if (member.gone || closed || !isObject(frame)) return;
          // A frame with a bad ack, or with no event, is dropped whole: it is no turn and stops nothing.
          const { ack, event } = frame;
          if ((ack !== undefined && (typeof ack !== "string" || !ACK.test(ack))) || !isObject(event)) return;
          const answer = (refusal?: unknown) => void (ack !== undefined && toMember(member, refusal === undefined ? { ack } : { ack, error: refusalOf(refusal) }));
          const refused = (error: unknown) => answer(error ?? new Error("the message was not sent"));
          const type = event.type as string;
          if (!record && door.shell && (type === "user_shell" || type === "abort_shell")) {
            const request = event.id;
            if (ack === undefined || typeof request !== "string" || !ACK.test(request)) return answer(NOT_OFFERED);
            if (type === "abort_shell") {
              commands.get(request)?.abort();
              return answer();
            }
            if (commands.has(request) || typeof event.command !== "string" || !event.command.trim()) return answer(NOT_OFFERED);
            const id = randomUUID();
            const stop = new AbortController();
            commands.set(request, stop);
            // The server's id identifies this result on every screen. It also identifies the durable write.
            toMember(member, { message: { type: "shell_started", request, id } });
            void door.shell(id, event.command, stop).then((done) => {
              // The shell returns the complete line shown in the terminal, already redacted.
              if ("refused" in done) return toMember(member, { ack, error: { message: done.refused } });
              const { command, output, exitCode } = done.row;
              // The requester sees the result now even if the transcript waits behind an open tool call.
              toMember(member, { message: { type: "shell_result", request, message: { role: "bashExecution", id, command, output, exitCode }, warning: done.warning } });
              answer();
            }, () => answer("The command's result is unknown. Check before repeating it.")).finally(() => commands.delete(request));
            return;
          }
          if (TURNS.has(type)) {
            // A turn is answered: one with no ack is dropped. Its text alone: an image, or any other field, names the
            // client's machine or asks what a run does not take from a terminal.
            if (ack === undefined) return;
            if (typeof event.message !== "string" || Object.keys(event).some((key) => key !== "type" && key !== "message")) return answer(TEXT_ONLY);
            const text = event.message;
            if (text.trim() === "") return answer(EMPTY);
            waiting += 1;
            turns = turns
              .then(() => door.submit(text, randomUUID()))
              .then(() => ((taken += 1), answer()), refused)
              .finally(() => void (waiting -= 1));
            return;
          }
          if (type === "abort") {
            const before = taken;
            // A stop its client was told failed is not tried again behind it: its next one would be a second.
            let found = false;
            const stopped = Promise.resolve().then(() => door.interrupt()).then((did) => ((found = did === true), answer()), (error: unknown) => ((found = true), refused(error)));
            const held = waiting > 0 ? Promise.all([turns, stopped]).then(() => (taken > before && !found ? door.interrupt() : undefined)).catch(() => undefined) : turns;
            turns = Promise.all([held, stopped]).then(() => undefined);
            return;
          }
          answer(SESSION_OPS.has(type) ? NEW_RUN : NOT_OFFERED);
        },
        close() {
          member.gone = true;
          members.delete(member);
        },
      };
    },
    background(list) {
      // The loop's first look says an empty list: no change from none.
      if (!list.length && !tasks.length) return;
      tasks = list.map(({ task_id, description }) => ({ task_id, description }));
      // One still reading its history is sent the list after it (join).
      for (const member of members) if (!member.kept) deliver(member, tasksFrame());
    },
    async close() {
      closed = true;
      for (const member of members) member.gone = true;
      members.clear();
      await watch.stop();
    },
  };
}
