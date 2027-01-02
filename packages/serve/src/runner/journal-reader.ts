// The kernel's one reader of a run's journal (kernel page: "the journal and the epoch connect every edge"): what a run
// did, its tool calls and its messages, read the same way for every harness, so no harness grades itself. Two sources,
// one output: a pi run's own records (its pi.tool tasks and its pi.user / pi.assistant entries), and a CLI run's
// agentrun.* entries (runner/journal-kinds.ts). A run's stop reason is on its run row (its end commit's summary).
import { reportedTurns } from "@parcha/agentrun-kernel";
import type { Context } from "@earendil-works/chord/context";
import { type MessageOrigin, originOf } from "../timeline/index.js";
import type { ConversationId, ConversationRecord, EntryId, EntryRecord, SubmissionRecord, TaskRecord } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { inReflect, reflectRanges } from "./end-of-run.js";
import { commandRequest } from "./loop.js";
import { type CallEndData, type CallStartData, KINDS, type MessageData, type MessageRole, type SessionKeyData } from "./journal-kinds.js";
// Reads only (JournalReads): a run's live journal (journal(claim)) and the server's read-only view (store.readJournal) both
// satisfy it, so the same reader runs over either. A full Journal is assignable, so the runner's callers are unchanged.
import type { JournalReads } from "../store/store.js";

export interface CallRecord {
  readonly callId: string;
  readonly tool: string;
  /** Whether it may run again after a crash: the call's own flag (a pi tool says so only while it runs). */
  readonly replaySafe?: boolean;
  /** pending: started, not ended (a crash between them, until recovery ends it). */
  readonly status: CallEndData["status"] | "pending";
  readonly startEntry: number;
  readonly endEntry?: number;
}

export interface MessageRecord {
  readonly role: MessageRole;
  readonly text: string;
  readonly entry: number;
  /** The end-of-run turn's (end-of-run.ts reflectRanges), any round's: its message and its answer, never the run's own. */
  readonly learning?: true;
  /** Who wrote a message the person did not type (a trigger's): the Timeline's attribution, as the message carries it. */
  readonly origin?: MessageOrigin;
}

/** What the reader reads: every entry and every task of the run, and its submissions (where its end-of-run turn began:
 *  end-of-run.ts reflectRanges). */
export interface JournalRecords {
  readonly entries: readonly EntryRecord[];
  readonly tasks: readonly TaskRecord<unknown, unknown, unknown>[];
  readonly submissions?: readonly SubmissionRecord[];
  /** Read by a light reader (Store.readJournal's `keep`): what it kept of each end of a call's long input string, in
   *  bytes as stored. Undefined when read whole. */
  readonly keep?: number;
}

const PAGE = 500;
/** pi's kinds, as pi-durable 1.12.0 writes them. */
const PI = { tool: "pi.tool", user: "pi.user", assistant: "pi.assistant" } as const;
/** The diagnostic code pi's recovery puts on the result of a call it interrupted (not run again). */
const INTERRUPTED = "interrupted";

async function scanAll<T>(scan: (cursor: unknown) => Promise<{ items: readonly T[]; next?: unknown }>): Promise<T[]> {
  const items: T[] = [];
  for (let cursor: unknown = undefined; ; ) {
    const page = await scan(cursor);
    items.push(...page.items);
    if (page.next === undefined) return items;
    cursor = page.next;
  }
}

/** The reads of a run's conversations, entries and tasks: a journal's, or those of a commit under way (Tx). */
export type RecordReads = Pick<JournalReads, "scanConversations" | "scanEntries" | "scanTasks">;

/** Every task of the run, in id order. */
export const journalTasks = (journal: Pick<RecordReads, "scanTasks">, context: Context): Promise<TaskRecord<unknown, unknown, unknown>[]> =>
  scanAll<TaskRecord<unknown, unknown, unknown>>((cursor) => journal.scanTasks({ order: "ascending" } as never, PAGE, cursor as never, context) as never);

/** Every entry and task of the run: conversations in id order, each one's entries oldest first; tasks in id order. */
export async function journalRecords(journal: JournalReads, context: Context): Promise<JournalRecords> {
  const entries = await journalEntries(journal, context);
  const tasks = await journalTasks(journal, context);
  const submissions = await journalSubmissions(journal, context);
  return { entries, tasks, submissions, ...(journal.keep !== undefined ? { keep: journal.keep } : {}) };
}

/** The request each message's entry came under, by the entry's id: pi's from its submission, a CLI's from the entry itself. One
 *  taken again after a lost runner, or put back by a stop, is the same request. */
export function requestsOf({ entries, submissions }: Pick<JournalRecords, "entries" | "submissions">): Map<number, string> {
  const requests = new Map<number, string>();
  for (const item of submissions ?? []) if (item.type === "input" && item.entry !== undefined && item.requestId) requests.set(Number(item.entry), item.requestId);
  for (const entry of entries) {
    if (entry.kind !== KINDS.message) continue;
    const data = entry.data as { requestId?: unknown; commandId?: unknown } | null;
    if (typeof data?.requestId === "string") requests.set(Number(entry.id), data.requestId);
    else if (typeof data?.commandId === "number") requests.set(Number(entry.id), commandRequest(data.commandId));
  }
  for (const [id, request] of requests) requests.set(id, request.replace(/(:again)+$/, ""));
  return requests;
}

/** Every submission of the run, oldest first, no entry or task read: where its end-of-run turns began (end-of-run.ts
 *  reflectRanges), for a reader that has its entries already. */
export async function journalSubmissions(journal: JournalReads, context: Context): Promise<SubmissionRecord[]> {
  return scanAll<SubmissionRecord>((cursor) => journal.scanSubmissions({ order: "ascending" } as never, PAGE, cursor as never, context) as never);
}

/** Every entry of the run (the CLI record and pi's entries alike): its conversations and their entries, no task and no
 *  submission read, for a reader of entries alone (an ask, an answer). */
export async function journalEntries(journal: Pick<RecordReads, "scanConversations" | "scanEntries">, context: Context): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  for await (const records of rawConversations(journal, context)) entries.push(...reportedTurns(records));
  return entries;
}

/** The run's conversations, in id order. */
export const journalConversations = (journal: Pick<RecordReads, "scanConversations">, context: Context): Promise<ConversationRecord[]> =>
  scanAll<ConversationRecord>((cursor) => journal.scanConversations({ order: "ascending" } as never, PAGE, cursor as never, context));

/** Keep conversation boundaries, including across pages. A charge only corrects a turn of its own conversation. */
export async function* rawConversations(journal: Pick<RecordReads, "scanConversations" | "scanEntries">, context: Context) {
  for (const conversation of await journalConversations(journal, context)) {
    yield scanAll<EntryRecord>((cursor) => journal.scanEntries({ conversationId: conversation.id as ConversationId, order: "ascending" }, PAGE, cursor as never, context));
  }
}

/** Whether the run's journal holds nothing yet: no entry in any conversation and no submission. At most one row is read
 *  of each, stopping at the first found, so a long journal costs no more to tell than a short one. */
export async function journalEmpty(journal: JournalReads, context: Context): Promise<boolean> {
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanConversations({ order: "ascending" } as never, PAGE, cursor as never, context);
    for (const conversation of page.items) {
      const { items } = await journal.scanEntries({ conversationId: conversation.id as ConversationId, order: "ascending" }, 1, undefined, context);
      if (items.length > 0) return false;
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return (await journal.scanSubmissions({ order: "ascending" } as never, 1, undefined, context)).items.length === 0;
}

/** A page of the newest-first read (newestRootEntryOf). */
const TAIL_PAGE = 50;

/** The newest entry of the run's root (its first conversation, as runner.ts reads it) matching `kinds` and the optional filter, else
 *  undefined (none, or no conversation yet). Read newest first, a page at a time, stopping at the page that holds it:
 *  what it reads grows with the entries after that one, never with the run's whole journal. `since`: none older than the
 *  entry of this id is wanted, so no page past it is read. */
export async function newestRootEntryOf(journal: JournalReads, kinds: readonly string[], context: Context, matches?: (entry: EntryRecord) => boolean, since = 0): Promise<EntryRecord | undefined> {
  const [root] = (await journal.scanConversations({ order: "ascending" } as never, 1, undefined, context)).items;
  if (root === undefined) return undefined;
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanEntries({ conversationId: root.id as ConversationId, order: "descending" }, TAIL_PAGE, cursor as never, context);
    const found = page.items.find((entry) => kinds.includes(entry.kind) && (!matches || matches(entry)));
    if (found !== undefined || page.next === undefined || page.items.some((entry) => entryNumber(entry) <= since)) return found;
    cursor = page.next;
  }
}

/** The id of the newest entry of the run's root, 0 when it has none. */
export async function newestRootEntryId(journal: JournalReads, context: Context): Promise<number> {
  if (!(await journal.conversation(ROOT_CONVERSATION_ID, context))) return 0;
  const { items } = await journal.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "descending" }, 1, undefined, context);
  return items[0] ? entryNumber(items[0]) : 0;
}

/** The entries of the run's root after entry `id`, oldest first; undefined when they are more than one page. */
export async function rootEntriesSince(journal: JournalReads, id: number, context: Context): Promise<readonly EntryRecord[] | undefined> {
  if (!(await journal.conversation(ROOT_CONVERSATION_ID, context))) return [];
  const page = await journal.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending", minEntryId: (id + 1) as unknown as EntryId }, PAGE, undefined, context);
  return page.next === undefined ? page.items : undefined;
}

const entryNumber = (entry: EntryRecord): number => Number(entry.id);
const dataOf = <T>(entry: EntryRecord): T => entry.data as unknown as T;
const asRecords = (from: readonly EntryRecord[] | JournalRecords): JournalRecords => (Array.isArray(from) ? { entries: from, tasks: [] } : (from as JournalRecords));

const sessionsOf = (entries: readonly EntryRecord[]): Set<string> => new Set(entries.filter((entry) => entry.kind === KINDS.sessionKey).map((entry) => String(dataOf<SessionKeyData>(entry).conversation)));

/** The run's own record: every entry but those inside a CLI session's conversation (its resume log), whatever their kind. */
export function recordOf(entries: readonly EntryRecord[]): EntryRecord[] {
  const sessions = sessionsOf(entries);
  return entries.filter((entry) => !sessions.has(String(entry.conversationId)));
}

/** The entries inside the run's CLI sessions' conversations: what recordOf leaves out. */
export function sessionEntriesOf(entries: readonly EntryRecord[]): EntryRecord[] {
  const sessions = sessionsOf(entries);
  return sessions.size === 0 ? [] : entries.filter((entry) => sessions.has(String(entry.conversationId)));
}

type PiToolInput = { kind?: string; assistant?: number; callId?: string };
type PiToolState =
  | { status: "terminal"; outcome: { status: "completed" | "failed" | "aborted"; result?: { entryId?: number } } }
  | { status: string; checkpoint?: { replay?: "safe" | "unsafe" } };
type ModelBlock = { type?: string; id?: string; name?: string; text?: string };

/** A pi tool task as a call: its name from the assistant entry's tool call, its status from the task's state. */
function piCall(task: TaskRecord<unknown, unknown, unknown>, byId: ReadonlyMap<string, EntryRecord>): CallRecord | undefined {
  const input = task.input as PiToolInput;
  if (input?.callId === undefined || input.assistant === undefined) return undefined;
  const assistant = byId.get(String(input.assistant));
  const block = (assistant?.model?.[0] as { content?: ModelBlock[] } | undefined)?.content?.find((part) => part.type === "toolCall" && part.id === input.callId);
  const state = task.state as unknown as PiToolState;
  const start = { callId: input.callId, tool: block?.name ?? "unknown", startEntry: input.assistant };
  if (state.status !== "terminal" || !("outcome" in state)) {
    const replay = "checkpoint" in state ? state.checkpoint?.replay : undefined;
    return { ...start, status: "pending", ...(replay ? { replaySafe: replay === "safe" } : {}) };
  }
  const endId = state.outcome.result?.entryId;
  const result = endId === undefined ? undefined : byId.get(String(endId));
  const interrupted = ((result?.data as { diagnostics?: { code?: string }[] } | undefined)?.diagnostics ?? []).some((each) => each.code === INTERRUPTED);
  const status: CallRecord["status"] = state.outcome.status === "completed" ? "done" : interrupted || state.outcome.status === "aborted" ? "interrupted" : "failed";
  return { ...start, status, ...(endId === undefined ? {} : { endEntry: endId }) };
}

/** The run's tool calls, in the order they started: pi's tool tasks and the CLI record's call starts. */
export function callsOf(from: readonly EntryRecord[] | JournalRecords): CallRecord[] {
  const { entries: all, tasks } = asRecords(from);
  const entries = recordOf(all);
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]));
  const ends = new Map<string, EntryRecord>();
  for (const entry of entries) if (entry.kind === KINDS.callEnd) ends.set(dataOf<CallEndData>(entry).callId, entry);
  const cli = entries
    .filter((entry) => entry.kind === KINDS.callStart)
    .map((entry): CallRecord => {
      const start = dataOf<CallStartData>(entry);
      const end = ends.get(start.callId);
      return {
        callId: start.callId,
        tool: start.tool,
        replaySafe: start.replaySafe,
        status: end ? dataOf<CallEndData>(end).status : "pending",
        startEntry: entryNumber(entry),
        ...(end ? { endEntry: entryNumber(end) } : {}),
      };
    });
  const pi = tasks.filter((task) => task.kind === PI.tool).flatMap((task) => piCall(task, byId) ?? []);
  return [...pi, ...cli].sort((a, b) => a.startEntry - b.startEntry);
}

/** The text of a pi message: a string, or its text blocks joined. */
function piText(entry: EntryRecord): string {
  const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? (content as ModelBlock[]).filter((part) => part.type === "text").map((part) => part.text ?? "").join("") : "";
}

/** The run's messages, oldest first: the CLI record's, and pi's (a pi.user entry a running generation placed is a steer;
 *  a pi.assistant entry with no text, only tool calls, is no message). */
export function messagesOf(from: readonly EntryRecord[] | JournalRecords): MessageRecord[] {
  const out: MessageRecord[] = [];
  const records = asRecords(from);
  // The end-of-run turn's, from the entry its input placed on (the reader's tag, as the server's labelled() reads it).
  const ranges = reflectRanges(records.submissions ?? [], records.entries);
  const turn = (entry: number) => (inReflect(ranges, entry) ? { learning: true as const } : {});
  for (const entry of recordOf(records.entries)) {
    const at = entryNumber(entry);
    if (entry.kind === KINDS.message) {
      const { origin, ...data } = dataOf<MessageData>(entry);
      const known = originOf(origin);
      out.push({ ...data, entry: at, ...(known ? { origin: known } : {}), ...turn(at) });
    } else if (entry.kind === PI.user || entry.kind === KINDS.input) {
      // A pi input under the host's kind carries who wrote it (a trigger's message); pi's own user entry is the person's.
      const known = entry.kind === KINDS.input ? originOf((entry.data as { origin?: unknown } | undefined)?.origin) : undefined;
      out.push({ role: entry.byTaskId === undefined ? "person" : "steer", text: piText(entry), entry: at, ...(known ? { origin: known } : {}), ...turn(at) });
    }
    else if (entry.kind === PI.assistant) {
      const text = piText(entry);
      if (text !== "") out.push({ role: "model", text, entry: at, ...turn(at) });
    }
  }
  return out.sort((a, b) => a.entry - b.entry);
}

export async function calls(journal: JournalReads, context: Context): Promise<CallRecord[]> {
  return callsOf(await journalRecords(journal, context));
}

export async function messages(journal: JournalReads, context: Context): Promise<MessageRecord[]> {
  return messagesOf(await journalRecords(journal, context));
}
