// The attach point of a Claude Agent session: clients (a person's stock `claude` terminal UI, through its host's socket) on the
// session's conversation. Written for AgentRun.
//
// One run is one conversation, whatever the client. A client never reaches the CLI: the harness drives every turn, and
// the hub only shows what the session holds and hands a client's turn to the host's door.
// - On joining, a client is sent the conversation so far, read from the journal's transcript (the session's record of
//   what the CLI wrote), as the Agent SDK's messages. No drive needs to run for that.
// - Then each message a drive's CLI emits goes to every client: each turn's user message (whoever sent it), the model's
//   blocks, tool results, and each turn's result. Never a system message (it names the runner's folders and config).
// - The text of an answer still being written goes ahead of it in pieces (`live`), to the clients that were there when
//   it began, so a TUI draws it as it comes, as it does with a local loop. The whole message follows in their place.
// - A client's `user` event is the run's next message, through the host's door (the console's own way in), under the
//   client's id. Its `interrupt` is the host's stop of the run's turn. Its `stop_task` stops a listed sub-agent through the SDK
//   or a background command through the host's door. Its `file_suggestions` (what follows `@`) is answered with names of the
//   run's files, where the door lists them, and `get_workspace_diff` with its read of the changes.
//   `get_context_usage` and `list_models` are answered
//   (the context by the run's program, the run's one model). Every other control request is refused in words.
// - A question the host holds the session on (no park, so no line closes) is told each client as a frame of its own
//   (`question`), and the result of the turn cut at it is no error.
// The host applies the run's redactor to every frame it sends a client: the CLI's messages come as it wrote them, and
// only the host holds the run's secrets. The frames are the ones docs/claude-attach.md lists.
import { randomUUID } from 'node:crypto';
import { isStoppedAnswer, withoutHostNotes } from '@parcha/agentrun-kernel/process';
import { joinedUuids, type TranscriptLine } from './store.js';
import { uuidFrom } from './ids.js';
import { NO_SUCH_COMMAND } from '@parcha/agentrun-kernel/kernel';

export type Frame = Record<string, unknown>;

/** A client's end: the host sends each frame on (its WebSocket), redacted. A send that throws loses that frame for that
 *  client alone. */
export interface AttachClient {
  send(frame: Frame): void;
}

/** The host's door for a client: the run's own ways in, the same a console's message and stop take. */
export interface AttachDoor {
  /** A client's turn: queue `text` as the run's next message under `id`. Resolves once queued; a rejection is the
   *  client's answer (its `error`, and the host's error envelope as `envelope` when it has one). A rejection marked
   *  `mayHaveReached: true` is a failure after which the turn may still have reached the run: a stop sent while the
   *  door held it goes to it as to a taken one. `again`: the client says it sent this turn under this id before and had
   *  no answer: the door queues it only if the first was not. `caller` is the host's to fill. `asked`: the client's
   *  `question_asked_at`, when it sent one: the question its words answer, null for none. The door refuses words that name
   *  another than the run waits on. */
  submit(text: string, id: string, caller?: undefined, again?: boolean, asked?: string | null): Promise<void>;
  /** The question the run waits on now, and when it was asked; undefined when it waits on none. Absent: a client is told
   *  no question. */
  question?(): Promise<{ readonly text: string; readonly asked_at: string } | undefined>;
  /** The answers a person stopped while they were written, oldest first, off the run's record: each one's text, and the
   *  submission its turn began with. Absent, or a read that fails: a history names none. */
  stopped?(signal?: AbortSignal): Promise<readonly { readonly submission: string; readonly text: string }[]>;
  /** A client's stop: the run's turn stopped, as a person's stop-turn does. Resolves true when it found what it stops: the
   *  turn running, or a client's message whose turn has not begun, which is then never asked of the model. */
  interrupt(): Promise<boolean | void>;
  /** A client's stop of one background command, by the id the terminal's list names it by. Resolves once it has ended;
   *  a rejection is the client's answer. Absent: a client is told to ask the agent. */
  stopTask?(id: string): Promise<void>;
  /** The names of the run's files that answer what a client typed after `@`: paths from the run's folder (`cwd`), a
   *  folder's ending in `/`. Absent: a client is told the run does not offer it. */
  files?(query: string): Promise<{ readonly suggestions: readonly { readonly path: string }[]; readonly cwd: string }>;
  /** The run's checkout changes for /diff, already redacted. Undefined when there is no checkout to read; it rejects when
   *  the read of one failed. */
  diff?(): Promise<Frame | undefined>;
}

/** A client joined: the host hands it each frame the client sent, and closes it when the client goes. */
export interface Attached {
  receive(frame: Frame): void;
  close(): void;
}

/** What the harness tells the hub while it drives (ClaudeCodeHarnessOptions.attach). */
export interface AttachTap {
  /** Stop one listed sub-agent through the current drive's CLI. */
  stopAgent?: ((id: string) => Promise<void>) | undefined;
  /** A message of the drive's CLI, or a user message the drive sent it (`submission`: the id of the first submission it
   *  carries; `carried`: the ids of all of them). */
  message(message: Frame, submission?: string, carried?: readonly string[]): void;
  /** The turn goes on past a result of the CLI's: its sub-agents still work. */
  turnGoesOn(): void;
  /** Whether the turn may go on past the result just sent: a sub-agent works, or the CLI has the answer of one still to
   *  hand on. The harness says so with the result, and takes it back once it knows. */
  mayGoOn?: boolean;
  /** A turn was stopped or ended with no result from the CLI: clients get one (ClaudeAttachHub.turnEnded). */
  turnEnded(): void;
  /** Words of the harness's own for the person (a summary that failed): every client is sent them as a notice. */
  said(words: string): void;
  /** What the run's program says fills the context, or the last it said: a client's `get_context_usage`. */
  context?: (() => Promise<unknown>) | undefined;
}

/** The one `_meta` key of an MCP answer of ours that a client is sent: an edit's hunks (HostTool `hunks`), which the
 *  CLI never shows its model. It hands them on live in the message's `tool_use_result`, and writes them into the
 *  transcript line's `mcpMeta`. */
export const EDIT_HUNKS_META = 'agentrun/editHunks';

/** A client's ack or request id. A turn's id is kept only as a UUID (as a TUI makes one), so the user message comes back
 *  under it, live and in the history; else the hub makes one. */
export const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most of the conversation a client is sent on joining, in bytes of its JSON as UTF-8: the latest messages whole,
 *  the rest left out (`truncated`). The host redacts all of it before the client sees any, so it is held to what that
 *  takes seconds for. */
export const HISTORY_MAX = 128 << 10;
/** The longest tool result a history holds, in characters of its JSON: a longer one is said as its size (shortResults),
 *  never cut, so no piece of a value the host's redaction looks for is left. */
export const HISTORY_RESULT_MAX = 4_000;
/** How long a history waits for the run's record of its stopped answers: past it, it goes without them. */
export const STOPPED_WAIT_MS = 5_000;
/** How many of the ids sent live or taken by a client's turn the hub keeps, to refuse a client's turn under one of them
 *  (the journal has them a moment later). */
const WIRE_KEPT = 4096;
/** The latest messages sent live the hub keeps, in bytes, for a client that joins before the journal holds them. */
const RECENT_MAX = 1 << 20;
/** The SDK message types a client is sent. */
const SHOWN = new Set(['user', 'assistant', 'result']);

export const STOP_TASK_REFUSED = 'agentrun: ask the agent to stop it';
export const NOT_OFFERED = 'agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Esc';
const CONTEXT_LATER = "agentrun: the run has nothing to count right now. Ask again after its next answer";
const MODEL_KEPT = 'agentrun: this run keeps the model it was started with. For another one, start another run';
export const TEXT_ONLY = 'agentrun: the run takes text alone from a terminal: no image or file is sent';
export const COMPACT_REFUSED = 'agentrun: the run shortens its conversation by itself when it gets long, so /compact does nothing here. Nothing was sent';
export const MCP_REFUSED = "agentrun: the run's tools are set on its agent, so /mcp does nothing here. Nothing was sent";
export const AGENTS_REFUSED = 'agentrun: /agents does nothing here. Nothing was sent';

/** The session's side of the hub: its transcript as the journal holds it, whether a turn runs, and the ids it holds. */
export interface AttachSource {
  /** The transcript's lines, and each user line's submission id where the session knows it (uuidFrom of the id). */
  history(): Promise<{ lines: readonly TranscriptLine[]; submissionOf(uuid: string): string | undefined }>;
  /** A turn is running now. */
  open(): boolean;
  /** The session already holds a submission, or a transcript line, with this id: a client's repeated id is replaced, so
   *  no turn is sent under an id another client already has for another message. */
  used(id: string): boolean;
  /** The run's model, the one entry of a client's model list. */
  model?: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** Each submission's id by the uuid of the user line that carries it: its own message's, or the recovery message that
 *  placed it after a lost runner (harness.ts send). A submission has at most one of the two (lostPrompts). A submission's
 *  own line wins over another's recovery line under the same uuid (an id that is another's `note:` form). */
export const submissionsByUuid = (ids: readonly string[]): Map<string, string> => new Map([...ids.map((id): [string, string] => [uuidFrom(`note:${id}`), id]), ...ids.map((id): [string, string] => [uuidFrom(id), id])]);

/** What the drive's live frame names for a recovery message that carries no person's prompt: the runner's own words. (One
 *  that carries a prompt is shown under that prompt's id, as the person typed it.) */
export const NOTE = 'note:';
/** The ids the runner gives its own messages ("agentrun:continue", "agentrun:background-ended:1"). Not "agentrun:input" and
 *  "agentrun:command:N": a person's words go in under those. */
export const RUNNER_ID = /^agentrun:(?!input$|command:)/;
const fromRunner = (submission: string | undefined): boolean => submission !== undefined && (submission === NOTE || RUNNER_ID.test(submission));

/** A message of the runner's (a recovery's "Continue.", its nudge, a background process's end) or words of the harness's own
 *  (AttachTap.said) as a client is shown it: a notice from agentrun, never a prompt the person typed. */
function notice(uuid: unknown, content: unknown, sessionId: unknown, level: 'info' | 'notice' = 'info'): Frame {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((block) => ((block as { type?: unknown; text?: unknown })?.type === 'text' ? String((block as { text?: unknown }).text) : '')).join('\n') : '';
  return { type: 'system', subtype: 'informational', level, content: text, uuid, session_id: sessionId };
}

/** The id a person's message was first sent under, for one sent again after its turn failed (`ID:UUID`, adapter.ts send).
 *  The runner's own keep theirs: each of those is a notice of its own. */
const sentAs = (submission: string): string => (RUNNER_ID.test(submission) ? submission : submission.replace(/:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, ''));
/** A user message's id on the wire: its submission's id when that is a client's (a UUID, as a TUI makes), so the TUI
 *  that typed it finds its own prompt by it, live and on rejoining; else the transcript's own, for one sent again the one it
 *  had the first time. */
const wireId = (uuid: unknown, submission: string | undefined): unknown => {
  const first = submission && sentAs(submission);
  return !first ? uuid : UUID.test(first) ? first : first === submission ? uuid : uuidFrom(first);
};

const INTERRUPTED_RESULT = '[Request interrupted by user for tool use]';

/** A user line whose one tool_result carries our stop text (resume.ts resultLine): in the terminal's own form for an
 *  interrupted call, so a client joining later draws it as "Interrupted" rather than an error. The line itself stays. */
function interruptedCall(message: unknown): { message: Frame; tool_result_meta: Frame[] } | undefined {
  const inner = message as { content?: unknown } | undefined;
  if (!Array.isArray(inner?.content) || inner.content.length !== 1) return undefined;
  const [block] = inner.content as Frame[];
  if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return undefined;
  const body = block.content;
  const text = typeof body === 'string' ? body : Array.isArray(body) && body.length === 1 && (body[0] as Frame)?.type === 'text' ? (body[0] as Frame).text : undefined;
  if (!isStoppedAnswer(text)) return undefined;
  return { message: { ...inner, content: [{ ...block, content: INTERRUPTED_RESULT }] }, tool_result_meta: [{ id: block.tool_use_id, non_execution_kind: 'cancelled' }] };
}

const timestampOf = (value: unknown): { timestamp: string } | Record<string, never> => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? { timestamp: value } : {});

/** A transcript line as the SDK's message, or undefined for a line no client is shown: only the main thread's user and
 *  assistant lines (no sidechain, no meta line, no other attachment, queue, cost or summary line). A message taken
 *  mid-turn is a `queued_command` attachment naming the user message it was: it is shown as that message. */
export function lineMessage(line: TranscriptLine, submissionOf: (uuid: string) => string | undefined): Frame | undefined {
  const l = line as TranscriptLine & { isSidechain?: unknown; isMeta?: unknown; message?: unknown; sessionId?: unknown; timestamp?: unknown; toolUseResult?: unknown; mcpMeta?: { _meta?: Frame }; attachment?: { type?: unknown; prompt?: unknown; source_uuid?: unknown; isMeta?: unknown } };
  if (l.isSidechain === true || l.isMeta === true) return undefined;
  const at = timestampOf(l.timestamp);
  const queued = l.type === 'attachment' ? l.attachment : undefined;
  if (queued?.type === 'queued_command' && queued.isMeta !== true && typeof queued.source_uuid === 'string' && (typeof queued.prompt === 'string' || Array.isArray(queued.prompt))) {
    if (fromRunner(submissionOf(queued.source_uuid))) return { ...notice(queued.source_uuid, queued.prompt, l.sessionId), ...at };
    return { type: 'user', message: { role: 'user', content: queued.prompt }, uuid: wireId(queued.source_uuid, submissionOf(queued.source_uuid)), session_id: l.sessionId, parent_tool_use_id: null, ...at };
  }
  if ((l.type !== 'user' && l.type !== 'assistant') || !l.message || typeof l.uuid !== 'string') return undefined;
  const content = withoutHostNotes((l.message as { content?: unknown }).content);
  if (l.type === 'user' && l.toolUseResult === undefined && fromRunner(submissionOf(l.uuid))) return { ...notice(l.uuid, content, l.sessionId), ...at };
  const stopped = l.type === 'user' ? interruptedCall(l.message) : undefined;
  // As the CLI says it live. Nothing else of `mcpMeta` goes to a client.
  const hunks = l.mcpMeta?._meta?.[EDIT_HUNKS_META];
  const result = hunks === undefined ? l.toolUseResult : { content: l.toolUseResult, _meta: { [EDIT_HUNKS_META]: hunks } };
  return {
    type: l.type,
    message: stopped ? stopped.message : l.type === 'user' ? { ...l.message, content } : l.message,
    uuid: l.type === 'user' ? wireId(l.uuid, submissionOf(l.uuid)) : l.uuid,
    session_id: l.sessionId,
    parent_tool_use_id: null,
    ...at,
    ...(result === undefined ? {} : { tool_use_result: result }),
    ...(stopped ? { tool_result_meta: stopped.tool_result_meta } : {}),
  };
}

/** What a history says in place of a text too long for it. */
const omitted = (size: number): string => `[${size} characters, not shown again here: read them in the console]`;

const wireBytes = (message: Frame): number => Buffer.byteLength(JSON.stringify(message)) + 1;

/** `value` with each string past HISTORY_RESULT_MAX, in its lists and objects too, as its size. */
function shortValue(value: unknown): unknown {
  if (typeof value === 'string') return value.length > HISTORY_RESULT_MAX ? omitted(value.length) : value;
  if (Array.isArray(value)) return value.map(shortValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, shortValue(one)]));
  return value;
}

/** Where a block of a message holds its text. */
const TEXT_FIELD = new Map<unknown, string>([['text', 'text'], ['thinking', 'thinking'], ['tool_use', 'input']]);

/** A message that alone is past HISTORY_MAX, its long texts as their size: it, and what came before it, can be sent. */
function shortLarge(message: Frame): Frame {
  const inner = message.message as { content?: unknown } | undefined;
  const content = Array.isArray(inner?.content)
    ? (inner.content as Frame[]).map((block) => {
        const field = TEXT_FIELD.get(block?.type);
        return field ? { ...block, [field]: shortValue(block[field]) } : block;
      })
    : shortValue(inner?.content);
  return { ...message, message: { ...inner, content } };
}

const bytesTogether = (message: Frame, under: Stopped[]): number => under.reduce((all, answer) => all + wireBytes(answer as unknown as Frame), wireBytes(message));

/** `message` and the stopped answers under it, which a history holds together or not at all, for the `room` it has left:
 *  where they are past it, the message's long texts as their size, else the answers as theirs, else both. A message with no
 *  such answer has its long texts so only where it alone is past HISTORY_MAX. No text is cut. */
function shortTogether(message: Frame, under: Stopped[], room: number): [Frame, Stopped[]] {
  if (bytesTogether(message, under) <= (under.length > 0 ? room : HISTORY_MAX)) return [message, under];
  const short = shortLarge(message);
  if (under.length === 0 || bytesTogether(short, under) <= room) return [short, under];
  const sizes = under.map((answer) => {
    const size = omitted(answer.text.length);
    return size.length < answer.text.length ? { ...answer, text: size } : answer;
  });
  return [bytesTogether(message, sizes) <= room ? message : short, sizes];
}

/** `message` as a history holds it: each tool result past HISTORY_RESULT_MAX as its size, with the CLI's own copy of it. */
function shortResults(message: Frame): Frame {
  const inner = message.message as { content?: unknown } | undefined;
  if (message.type !== 'user' || !Array.isArray(inner?.content)) return message;
  // An edit's hunks are held to their own bound where they are made: here the result's content alone is measured.
  const own = message.tool_use_result as { content?: unknown; _meta?: Frame } | undefined;
  let cut = JSON.stringify((own?._meta?.[EDIT_HUNKS_META] ? own.content : own) ?? null).length > HISTORY_RESULT_MAX;
  const content = (inner.content as Frame[]).map((block) => {
    const size = block?.type === 'tool_result' ? JSON.stringify(block.content ?? '').length : 0;
    if (size <= HISTORY_RESULT_MAX) return block;
    cut = true;
    return { ...block, content: omitted(size) };
  });
  if (!cut) return message;
  const { tool_use_result: _result, ...rest } = message;
  return { ...rest, message: { ...inner, content } };
}

/** A history's message with what places it in a turn: the submissions its line carries, and whether it was taken into a
 *  turn that was running (a `queued_command`), so it began none. */
interface Past {
  message: Frame;
  readonly submissions: readonly string[];
  readonly taken: boolean;
}

/** An answer a person stopped, as a history names it: the message its turn began with, what was written and not sent whole,
 *  the messages taken into that turn, which stand above it, and its place: how many of the history's messages come before
 *  it. */
export interface Stopped {
  readonly id: unknown;
  readonly text: string;
  readonly steered?: readonly unknown[];
  readonly place: number;
}

const blocksOf = (message: Frame): Frame[] => {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Frame[]) : [];
};

/** `answers` as a history of `past` names them, by the index of the message each turn began with. One whose turn's message
 *  is not there is left out. What the turn holds whole since its last call or message taken is no part of the stopped
 *  text: it is drawn from its own message. */
function stoppedIn(past: readonly Past[], answers: readonly { readonly submission: string; readonly text: string }[]): Map<number, Stopped[]> {
  const out = new Map<number, Stopped[]>();
  const calls = (message: Frame) => blocksOf(message).some((block) => block?.type === 'tool_use' || block?.type === 'tool_result');
  for (const { submission, text } of answers) {
    const at = past.findLastIndex((one) => one.submissions.includes(submission));
    if (at < 0) continue;
    const steered: unknown[] = [];
    let whole: string[] = [];
    let next = at + 1;
    for (; next < past.length; next += 1) {
      const { message, taken } = past[next]!;
      if (taken) {
        steered.push(message.uuid);
        whole = [];
      } else if (calls(message)) whole = [];
      else if (message.type !== 'assistant') break;
      if (message.type === 'assistant') {
        // A call ends what was written before it, in its own message too.
        for (const block of blocksOf(message)) {
          if (block?.type === 'tool_use') whole = [];
          else if (block?.type === 'text' && typeof block.text === 'string') whole.push(block.text);
        }
      }
    }
    let rest = text;
    for (const one of whole) if (rest.startsWith(one)) rest = rest.slice(one.length);
    if (rest.trim()) out.set(at, [...(out.get(at) ?? []), { id: past[at]!.message.uuid, text: rest, ...(steered.length > 0 ? { steered } : {}), place: next }]);
  }
  return out;
}

/** A drive's message as a client is sent it, or undefined: the main thread's alone, as the history has it (a sub-agent's
 *  message names its parent call). A result keeps its turn's facts but no cost: the CLI's own estimate is not what the
 *  run is billed. */
export function liveMessage(message: Frame, submission?: string): Frame | undefined {
  if (typeof message.type !== 'string' || !SHOWN.has(message.type)) return undefined;
  if (message.parent_tool_use_id !== undefined && message.parent_tool_use_id !== null) return undefined;
  if (message.type === 'user') return fromRunner(submission) ? notice(message.uuid, (message.message as { content?: unknown } | undefined)?.content, message.session_id) : { ...message, uuid: wireId(message.uuid, submission) };
  if (message.type === 'result') {
    const { total_cost_usd: _cost, modelUsage: _models, model_usage_since_last_result: _since, ...rest } = message;
    return { ...rest, total_cost_usd: 0 };
  }
  return message;
}

/** A turn's text from a `user` event's content: a string, or text blocks alone (an image or a file names the client's
 *  machine, not the run's). */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) throw new Error(TEXT_ONLY);
  return content
    .map((block) => {
      const one = block as { type?: unknown; text?: unknown };
      if (one?.type !== 'text' || typeof one.text !== 'string') throw new Error(TEXT_ONLY);
      return one.text;
    })
    .join('\n');
}

/** The words that answer a terminal command the run does not carry out, or undefined for a message. Only the whole text
 *  counts, the space around it cut: `/mcp`, `/agents`, `/compact`, or `/compact` with words on its line. */
function commandRefusal(text: string): string | undefined {
  const whole = text.trim();
  if (whole === '/mcp') return MCP_REFUSED;
  if (whole === '/agents') return AGENTS_REFUSED;
  return /^\/compact(?: .+)?$/.test(whole) ? COMPACT_REFUSED : undefined;
}

const plain = (from: unknown, keys: string[]) => Object.fromEntries(keys.map((key) => [key, (from as Record<string, unknown>)[key]] as const).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)));
/** How full the context is, by kind, for a client's `/context`. Made of these fields alone, never the program's object:
 *  that one also names files, tools and servers, and a later program's may name more. */
function fullness(usage: unknown, model: string | undefined) {
  const { categories, gridRows } = usage as { categories: unknown[]; gridRows: unknown[][] };
  const sums = plain(usage, ['totalTokens', 'maxTokens', 'rawMaxTokens', 'percentage', 'autoCompactThreshold', 'isAutoCompactEnabled']);
  if (typeof sums.totalTokens !== 'number' || typeof sums.maxTokens !== 'number') throw new Error('not a count');
  return {
    ...sums,
    model,
    categories: categories.map((row) => plain(row, ['id', 'name', 'tokens', 'color', 'kind', 'isDeferred'])),
    gridRows: gridRows.map((row) => row.map((square) => plain(square, ['color', 'isFilled', 'categoryName', 'tokens', 'percentage', 'squareFullness']))),
    memoryFiles: [], mcpTools: [], agents: [], apiUsage: null,
  };
}

/** A refusal in words for the client, whole: the host redacts the frame, and a cut made before that could leave part of a
 *  held value it would no longer find. */
const said = (error: unknown): string => {
  const text = String((error as Error)?.message ?? error);
  return text.startsWith('agentrun:') ? text : `agentrun: ${text}`;
};

/** The frame that says a turn of the main conversation has begun. A terminal of before passes it over. */
const STARTS: Frame = { live: { starts: true } };

/** A model's title, on one line in a terminal notice. */
export function agentTitle(id: string, title?: string): string {
  const line = title?.replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, ' ').trim() || id;
  return '"' + Array.from(line).slice(0, 80).join('') + '"';
}

export class ClaudeAttachHub implements AttachTap {
  stopAgent?: AttachTap['stopAgent'];
  context?: (() => Promise<unknown>) | undefined;
  /** Clients sent their history, to whom each live message goes. */
  private readonly live = new Set<AttachClient>();
  /** Clients whose history is being read: the frames for them meanwhile are kept, and sent after it, a message only if the
   *  history does not hold it. */
  private readonly joining = new Map<AttachClient, Frame[]>();
  /** The ids of the latest messages sent live and of the turns clients sent, oldest first. */
  private readonly wire = new Set<unknown>();
  /** The latest user and assistant messages sent live (RECENT_MAX bytes), oldest first, with their sizes and the
   *  submissions they carry. */
  private recent: { message: Frame; bytes: number; carried: readonly string[] }[] = [];
  private recentBytes = 0;
  /** Where the drive's turn stands for clients: none yet, one running whose result they have not been sent, or its result
   *  sent (after which, for its clients, no turn runs, though the drive may still be winding one down). */
  private last: 'none' | 'turn' | 'result' = 'none';
  mayGoOn = false;
  /** Whether the clients have been sent something of the turn that runs which their terminals draw as work: its start, or
   *  words of its answer. */
  private atWork = false;
  /** The answer the model is writing now, and the clients that were here when it began: one that joins in its middle is
   *  sent it whole once it ends. */
  private writing: { readonly id: string; readonly clients: readonly AttachClient[] } | undefined;
  /** The session id of the last message sent live. */
  private sessionId: unknown;
  private readonly doors = new Map<AttachClient, AttachDoor>();
  /** The question the session is held on, a new object for each; undefined once a turn begins. */
  private held: object | undefined;
  /** A turn was stopped at its question, and none has begun since: a result is no error. */
  private cut = false;
  /** The ids its clients know each message sent to the CLI by, under the uuid it was sent with, until the CLI takes it. */
  private readonly sent = new Map<unknown, unknown[]>();
  /** Those of the messages the CLI took since its last answer: the next one names them, so that a TUI draws them there. */
  private taken: unknown[] = [];
  /** The background commands and the sub-agents at work now, as the terminal's list of tasks is filled (always sent, an
   *  empty list too). */
  private commands: Frame[] = [];
  private readonly agents = new Map<string, { task_id: string; task_type: string; description: string }>();
  private get tasks(): Frame {
    return { type: 'system', subtype: 'background_tasks_changed', tasks: [...this.commands, ...this.agents.values()] };
  }
  /** A notice kept for the rest of this session (said with `keep`): sent once to each client that joins later, too. */
  private heldNotice: Frame | undefined;

  constructor(private readonly source: AttachSource) {}

  /** The end of the session's turn is sent and nothing of a next one: for the clients none runs, though the drive may not be
   *  done with it. Never while the turn may go on with its sub-agents. */
  get rested(): boolean {
    return this.last === 'result' && !this.mayGoOn;
  }

  /** How many clients are attached. */
  get size(): number {
    return this.live.size + this.joining.size;
  }

  message(message: Frame, submission?: string, ids: readonly string[] = []): void {
    const carried = ids.map(sentAs);
    // The CLI stamps its own ids on a turn's first answer alone, and says by this frame when it takes each message.
    if (message.type === 'command_lifecycle') {
      const ids = this.sent.get(message.command_uuid);
      if (message.state === 'started' || message.state === 'cancelled') this.sent.delete(message.command_uuid);
      if (message.state !== 'started' || !ids) return;
      this.taken.push(...ids);
      // One it took once a turn had ended begins the next.
      return this.begins();
    }
    if (message.type === 'stream_event') return this.streamed(message);
    let shown = liveMessage(message, submission);
    if (!shown) return;
    if (shown.type === 'user' && submission !== undefined && !fromRunner(submission)) this.sent.set(message.uuid, [...new Set([shown.uuid, ...carried.filter((id) => UUID.test(id))])]);
    if (shown.type === 'assistant') {
      const { user_message_uuid: _own, user_message_uuids: _all, ...rest } = shown;
      shown = this.taken.length > 0 ? { ...rest, user_message_uuid: this.taken.at(-1), user_message_uuids: this.taken } : rest;
      this.taken = [];
    }
    if (shown.type === 'result' && this.cut) {
      const { errors: _errors, ...rest } = shown;
      shown = { ...rest, subtype: 'success', is_error: false, result: '' };
    }
    this.take(shown.uuid);
    this.last = shown.type === 'result' ? 'result' : 'turn';
    // A message that came in, drawn as a prompt or as a notice (fromRunner), leaves it as it is.
    if (shown.type === 'assistant' || shown.type === 'result') this.atWork = shown.type === 'assistant';
    // Of an answer a stop or a refusal cut, nothing more is sent.
    if (shown.type === 'result') this.writing = undefined;
    this.sessionId = shown.session_id;
    // Prompts a stop left unread are sent again, in one message: it takes their place for a client that joins later, as in
    // the history. The clients here drew them the first time.
    const before = this.recent.filter((one) => one.carried.some((id) => carried.includes(id)));
    const drawn = carried.length > 0 && carried.every((id) => before.some((one) => one.carried.includes(id)));
    if (before.length > 0) {
      this.recent = this.recent.filter((one) => !before.includes(one));
      for (const one of before) this.recentBytes -= one.bytes;
    }
    if (shown.type !== 'result') {
      const bytes = Buffer.byteLength(JSON.stringify(shown));
      this.recent.push({ message: shown, bytes, carried });
      this.recentBytes += bytes;
      while (this.recent.length > 1 && this.recentBytes > RECENT_MAX) this.recentBytes -= this.recent.shift()!.bytes;
    }
    if (drawn) return;
    for (const kept of this.joining.values()) kept.push({ message: shown });
    for (const client of this.live) this.deliver(client, { message: shown });
  }

  /** One event of the main thread's answer as the model writes it: its text goes on as a piece. No thinking and no call's
   *  input: a client is sent those whole. */
  private streamed(message: Frame): void {
    if (message.parent_tool_use_id !== undefined && message.parent_tool_use_id !== null) return;
    const event = message.event as { type?: unknown; index?: unknown; message?: { id?: unknown }; delta?: { type?: unknown; text?: unknown } } | undefined;
    if (event?.type === 'message_start') this.begins();
    if (event?.type === 'message_start') this.writing = typeof event.message?.id === 'string' ? { id: event.message.id, clients: [...this.live] } : undefined;
    if (!this.writing || event?.type !== 'content_block_delta' || event.delta?.type !== 'text_delta') return;
    for (const client of this.writing.clients) if (this.live.has(client)) this.deliver(client, { live: { id: this.writing.id, at: event.index, text: event.delta.text } });
  }

  /** The run's background commands now: each list replaces the last, for every client and for each that joins later. */
  background(tasks: readonly { task_id: string; description: string }[]): void {
    this.commands = tasks.map((one) => ({ task_id: one.task_id, task_type: 'local_bash', description: one.description }));
    this.told();
  }

  /** A sub-agent started, rests or changed (the kernel's ChildEvent): the terminal lists each while it works. */
  child(event: { id: string; title?: string; state: string }): void {
    if (event.state === 'running') this.agents.set(event.id, { task_id: event.id, task_type: 'local_agent', description: event.title ?? event.id });
    else this.agents.delete(event.id);
    this.told();
  }

  private told(): void {
    for (const client of this.live) this.deliver(client, { message: this.tasks });
  }

  /** The drive started a turn: its clients see the run at work, and one that joins reads it as running, before its first
   *  message is sent. */
  turnStarted(): void {
    this.begins();
  }

  /** A client that joins now joins a running turn, though the CLI gave the main conversation's result. That one rests, so
   *  no terminal is shown at work for it. */
  turnGoesOn(): void {
    this.last = 'turn';
  }

  /** A turn of the main conversation begins. A terminal shows work, and sends a stop, only from an answer's first words on:
   *  its clients are told of the turn before that, once. */
  private begins(): void {
    this.last = 'turn';
    this.held = undefined;
    this.cut = false;
    if (this.atWork) return;
    this.atWork = true;
    for (const client of this.live) this.deliver(client, STARTS);
  }

  /** A late tool result looks like a new turn to the terminal. Restore rest only if no new turn has started. */
  callsStopped(lines: readonly TranscriptLine[]): void {
    const rested = this.last === 'result' || (this.last === 'none' && !this.source.open());
    for (const line of lines) {
      const message = lineMessage(line, () => undefined);
      if (message) this.message(message);
    }
    if (rested) this.turnEnded();
  }

  /** The host is about to stop the running turn at its question to the person. */
  cutAtQuestion(): void {
    this.cut = true;
  }

  /** The host holds the session on that question: each client is told it, and each that joins while it is held, once
   *  `recorded` settles (a read of the run finds the question from then on). */
  questionHeld(recorded?: Promise<unknown>): void {
    const held = (this.held = {});
    void Promise.resolve(recorded).then(() => {
      if (this.held === held) for (const client of this.live) this.ask(client);
    });
  }

  /** Tells one client the held question as its door reads it, unless a turn has begun meanwhile. */
  private ask(client: AttachClient): void {
    const held = this.held;
    const door = this.doors.get(client);
    if (!held || !door?.question) return;
    void door.question().then(
      (question) => void (question && this.held === held && this.reply(client, { question })),
      (error) => this.source.log?.('claude attach: the question could not be read', { error: String((error as Error)?.message ?? error).slice(0, 200) }),
    );
  }

  /** The drive's turn ended. Clients not sent its result (a stop, a CLI that could not be started again, a turn that
   *  failed before its first message) get one of their own, as the CLI ends a turn: a TUI waits for one. It carries no
   *  error text of the host's. */
  turnEnded(): void {
    // None works past the session's turn: one a stop cut never said its end.
    const count = this.agents.size;
    const names = [...this.agents.values()].slice(0, 5).map((agent) => agentTitle(agent.task_id, agent.description));
    if (count > 0) {
      this.agents.clear();
      this.told();
    }
    if (this.last === 'turn') this.message({ type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 0, duration_api_ms: 0, num_turns: 0, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [], errors: [], uuid: randomUUID(), session_id: this.sessionId, parent_tool_use_id: null });
    if (count === 1) this.said(`The agent ${names[0]} was stopped with the turn. Ask for it to go on if you still want it.`);
    if (count > 1) {
      const more = count > names.length ? ` and ${count - names.length} more` : '';
      this.said(`These agents were stopped with the turn: ${names.join(', ')}${more}. Ask for them to go on if you still want them.`);
    }
  }

  said(words: string, options?: { readonly keep?: boolean }): void {
    if (options?.keep && this.heldNotice) return;
    const message = notice(randomUUID(), words, this.sessionId, 'notice');
    if (options?.keep) this.heldNotice = message;
    for (const kept of this.joining.values()) kept.push({ message });
    for (const client of this.live) this.deliver(client, { message });
  }

  private take(id: unknown): void {
    this.wire.add(id);
    if (this.wire.size > WIRE_KEPT) this.wire.delete(this.wire.values().next().value);
  }

  /** A frame for one client: kept until its history is sent, dropped once it has gone. */
  private reply(client: AttachClient, frame: Frame): void {
    const kept = this.joining.get(client);
    if (kept) kept.push(frame);
    else if (this.live.has(client)) this.deliver(client, frame);
  }

  private deliver(client: AttachClient, frame: Frame): void {
    try {
      client.send(frame);
    } catch (error) {
      this.source.log?.('claude attach: a client could not be sent a frame', { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }

  /** A client joins: it is sent the conversation, then each live message; its events go through `door`. */
  join(client: AttachClient, door: AttachDoor): Attached {
    let open = true;
    // A client's turns go to the door one after another, in the order it sent them. Its stop goes at once: a door may take
    // a turn only once the running one ends, and the stop must reach that one. One stop stops one thing: with no answer
    // from the door that it found it, the turns sent before the stop that the door has not taken yet are stopped too, once
    // taken. If the door refuses them all, that second stop is not sent: the turn running then may be another client's,
    // started after this stop. A failure that may still have reached the run (`mayHaveReached`) is no refusal: its stop
    // still goes. The turns it sends after the stop wait for it: a door refuses a turn while a stop winds the running one
    // down.
    let turns: Promise<void> = Promise.resolve();
    let waiting = 0;
    let taken = 0;
    const logged = (done: Promise<void>) => done.catch((error) => this.source.log?.('claude attach: a client event failed', { error: String((error as Error)?.message ?? error).slice(0, 200) }));
    // The latest messages sent live go too unless the history holds them: the journal may not have them yet.
    this.joining.set(client, this.recent.map((one) => ({ message: one.message })));
    this.doors.set(client, door);
    void this.history(door).then(({ frame, had }) => {
      const kept = this.joining.get(client);
      this.joining.delete(client);
      if (!open || !kept) return;
      // `questions`: a held question is told here, and a turn's `question_asked_at` is checked.
      this.deliver(client, door.question ? { ...frame, questions: true } : frame);
      // A message the history already holds (written while it was read) goes once.
      for (const one of kept) if (!(one.message && had.has((one.message as Frame).uuid))) this.deliver(client, one);
      // After the history, always: the terminal fills its list of background commands from it alone.
      this.deliver(client, { message: this.tasks });
      if (this.heldNotice && !kept.some((one) => one.message === this.heldNotice)) this.deliver(client, { message: this.heldNotice });
      if (this.atWork) this.deliver(client, STARTS);
      this.live.add(client);
      this.ask(client);
    });
    return {
      receive: (frame) => {
        if (!open || !frame || typeof frame !== 'object' || Array.isArray(frame)) return;
        // A frame with a bad ack, or with no event, is dropped whole: it is no turn and stops nothing.
        const ack = frame.ack;
        if (ack !== undefined && (typeof ack !== 'string' || !CLIENT_ID.test(ack))) return;
        const event = frame.event as Frame | undefined;
        if (!event || typeof event !== 'object' || Array.isArray(event)) return;
        if (event.type === 'user') {
          waiting += 1;
          turns = logged(turns.then(() => this.answer(client, door, frame)).then((took) => void (took && (taken += 1))).finally(() => void (waiting -= 1)));
          return;
        }
        const request = event.type === 'control_request' ? (event as { request_id?: unknown; request?: { subtype?: unknown } }) : undefined;
        if (request?.request?.subtype !== 'interrupt' || typeof request.request_id !== 'string' || !CLIENT_ID.test(request.request_id)) return void logged(this.answer(client, door, frame).then(() => undefined));
        const before = taken;
        let found = false;
        // A turn that came in the same read as its stop is with the door first.
        const answered = logged(Promise.resolve().then(() => this.answer(client, door, frame)).then((did) => void (found = did)));
        const held = waiting > 0 ? logged(Promise.all([turns, answered]).then(async () => void (taken > before && !found && (await door.interrupt())))) : turns;
        turns = Promise.all([held, answered]).then(() => undefined);
      },
      close: () => {
        open = false;
        this.joining.delete(client);
        this.live.delete(client);
        this.doors.delete(client);
      },
    };
  }

  /** The run's stopped answers as its door reads them, none where the read fails or takes too long. */
  private async stoppedAnswers(door: AttachDoor): Promise<readonly { readonly submission: string; readonly text: string }[]> {
    if (!door.stopped) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Aborted once the wait is over: the read asks for nothing more.
    const gave = new AbortController();
    const over = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => (gave.abort(), reject(new Error('timed out'))), STOPPED_WAIT_MS)));
    try {
      return await Promise.race([door.stopped(gave.signal), over]);
    } catch (error) {
      this.source.log?.('claude attach: the stopped answers could not be read', { error: String((error as Error)?.message ?? error).slice(0, 200) });
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** The conversation so far, the latest HISTORY_MAX bytes of it, whole messages, with the answers a person stopped in the
   *  turns it shows. A read that fails is said in the frame: the client is told, never shown an empty conversation as the
   *  run's. */
  private async history(door: AttachDoor): Promise<{ frame: Frame; had: Set<unknown> }> {
    const open = this.source.open() && this.last !== 'result';
    try {
      const [{ lines, submissionOf }, answers] = await Promise.all([this.source.history(), this.stoppedAnswers(door)]);
      const past = lines.flatMap((line): Past[] => {
        const message = lineMessage(line, submissionOf);
        if (!message) return [];
        const queued = line.type === 'attachment' ? (line.attachment as { source_uuid?: string }).source_uuid : undefined;
        const submissions = [queued ?? line.uuid, ...joinedUuids(line)].flatMap((uuid) => (uuid ? [submissionOf(uuid) ?? []].flat() : []));
        return [{ message: shortResults(message), submissions, taken: queued !== undefined }];
      });
      const stopped = stoppedIn(past, answers);
      let bytes = 0;
      let from = past.length;
      while (from > 0) {
        const at = from - 1;
        const one = past[at]!;
        const [message, under] = shortTogether(one.message, stopped.get(at) ?? [], HISTORY_MAX - bytes);
        one.message = message;
        if (under.length > 0) stopped.set(at, under);
        if ((bytes += bytesTogether(message, under)) > HISTORY_MAX) break;
        from = at;
      }
      const messages = past.map((one) => one.message);
      const named = [...stopped].filter(([at]) => at >= from).sort(([one], [other]) => one - other).flatMap(([, under]) => under.map((answer) => ({ ...answer, place: answer.place - from })));
      const joined = lines.flatMap(joinedUuids).map((uuid) => wireId(uuid, submissionOf(uuid)));
      // `again`: a second sending of a turn is taken (the door's submit).
      return { frame: { history: messages.slice(from), ...(named.length > 0 ? { stopped: named } : {}), open, again: true, ...(from > 0 ? { truncated: true } : {}) }, had: new Set([...messages.map((one) => one.uuid), ...joined]) };
    } catch (error) {
      this.source.log?.('claude attach: the history could not be read', { error: String((error as Error)?.message ?? error).slice(0, 200) });
      return { frame: { history: [], open, error: "agentrun: the run's conversation could not be read: attach again" }, had: new Set() };
    }
  }

  /** A frame receive() let in: its ack, when it has one, a client id, and its event an object. */
  /** Answers one frame of a client's; true when it was a turn the door took, or one it failed that may still have
   *  reached the run, or a stop that found what it stops (AttachDoor.interrupt). */
  private async answer(client: AttachClient, door: AttachDoor, frame: Frame): Promise<boolean> {
    const ack = frame.ack as string | undefined;
    const event = frame.event as Frame;
    const done = (error?: unknown) => {
      if (ack === undefined) return;
      const envelope = (error as { envelope?: unknown } | undefined)?.envelope;
      this.reply(client, error === undefined ? { ack } : { ack, error: { message: said(error), ...(envelope && typeof envelope === 'object' ? { data: envelope } : {}) } });
    };
    if (event.type === 'user') {
      try {
        const text = textOf((event.message as { content?: unknown } | undefined)?.content);
        const refusal = commandRefusal(text);
        if (refusal !== undefined) throw new Error(refusal);
        const given = event.uuid;
        // A second sending keeps its id: the door answers for it.
        const again = frame.again === true && typeof given === 'string' && UUID.test(given);
        const id = typeof given === 'string' && UUID.test(given) && (again || (!this.wire.has(given) && !this.source.used(given))) ? given : randomUUID();
        // Taken before the door answers: another client's turn under the same id gets one of its own.
        this.take(id);
        const asked = frame.question_asked_at;
        if (typeof asked === 'string' || asked === null) await door.submit(text, id, undefined, again, asked);
        else await (again ? door.submit(text, id, undefined, true) : door.submit(text, id));
        done();
        return true;
      } catch (error) {
        done(error);
        // It may not have heard the question it was refused for.
        if (frame.question_asked_at !== undefined) this.ask(client);
        return (error as { mayHaveReached?: unknown } | null)?.mayHaveReached === true;
      }
    }
    if (event.type === 'control_request') {
      const requestId = event.request_id;
      if (typeof requestId !== 'string' || !CLIENT_ID.test(requestId)) return false;
      const request = event.request as { subtype?: unknown; detail?: unknown } | undefined;
      const subtype = request?.subtype;
      const reply = (error?: string, response?: unknown) => this.reply(client, { message: { type: 'control_response', response: error === undefined ? { subtype: 'success', request_id: requestId, ...(response === undefined ? {} : { response }) } : { subtype: 'error', request_id: requestId, error } } });
      // With a `detail` it is `/memory`'s: refused, as the program's list names no memory file (the run reads CLAUDE.md itself).
      if (subtype === 'get_context_usage' && request?.detail === undefined) {
        // Not waited for: the client's next request (a stop) goes at once.
        void (this.context?.() ?? Promise.reject(new Error('no program to ask')))
          .then((usage) => reply(undefined, fullness(usage, this.source.model)), () => reply(CONTEXT_LATER))
          .catch(() => reply(NOT_OFFERED)).then(done);
        return false;
      }
      if (subtype === 'get_workspace_diff') {
        // Like suggestions, this never queues a turn or delays an interrupt. Let the terminal explain an absent checkout
        // or a failed read, after which it asks again.
        void Promise.resolve()
          .then(() => door.diff?.())
          .then((diff) => (diff ? { diff } : { diff: null, noDiffReason: 'no-repository' }), () => ({ diff: null, noDiffReason: 'diff-failed' }))
          .then((answer) => reply(undefined, answer))
          .then(() => done());
        return false;
      }
      if (subtype === 'file_suggestions' && door.files) {
        const query = (request as { query?: unknown }).query;
        // Not waited for, as above. A list that fails is an empty one: the terminal draws no error for it.
        void Promise.resolve()
          .then(() => door.files!(typeof query === 'string' ? query : ''))
          .then((found) => reply(undefined, found), () => reply(undefined, { suggestions: [] }))
          .then(() => done());
        return false;
      }
      if (subtype === 'list_models' && this.source.model) return (reply(undefined, { models: [{ value: this.source.model, displayName: this.source.model, description: "The run's model. For another one, start another run" }] }), done(), false);
      if (subtype === 'set_model') return (reply(MODEL_KEPT), done(), false);
      if (subtype !== 'interrupt' && subtype !== 'stop_task') return (reply(NOT_OFFERED), done(), false);
      const task = (request as { task_id?: unknown }).task_id;
      try {
        let found;
        if (subtype === 'interrupt') found = await door.interrupt();
        else if (typeof task === 'string' && this.agents.has(task)) {
          if (!this.stopAgent) return (reply(STOP_TASK_REFUSED), done(), false);
          await this.stopAgent(task);
        } else {
          if (!door.stopTask) return (reply(STOP_TASK_REFUSED), done(), false);
          if (typeof task !== 'string' || !/^[1-9][0-9]{0,8}$/.test(task)) return (reply(NO_SUCH_COMMAND), done(), false);
          await door.stopTask(task);
        }
        reply();
        done();
        return found === true;
      } catch (error) {
        reply(said(error));
        done(error);
        // Its client was told that it failed: it is not tried again behind it, for its next one would be a second.
        return subtype === 'interrupt';
      }
    }
    // A control_response (an answer to a run's ask) is for a later version: dropped, as any other frame is.
    return false;
  }
}
