import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import { KINDS } from "../journal-kinds.js";
import { rawConversations } from "../journal-reader.js";
import { commandRequest } from "../loop.js";

type Entries = readonly EntryRecord[];
const COMMAND = new RegExp(`^${commandRequest(0).slice(0, -1)}(\\d+)(?::again)*$`);
type Data = { turn?: unknown; conversation?: unknown; rule?: unknown; role?: unknown; text?: unknown; requestId?: unknown; id?: unknown; kind?: unknown };

/** A CLI's: a message is in an answered request that began after the program was handed it (its kernel.submission) and
 *  answered after the program said the model has it (its entry). Neither place is enough: Claude Code's entry comes once
 *  the request that holds it is out, Codex's before. A request cut with text or a tool call of its answer counts as
 *  answered; a sub-agent's (its request names a conversation of its own, its words and calls are in one) never does. */
function notAnswered(entries: Entries, root: ConversationId): string[] {
  const began = new Map<unknown, number>();
  const answers: { began: number; at: number }[] = [];
  let request: number | undefined;
  entries.forEach(({ kind, data: said, conversationId }, at) => {
    const data = said as Data | undefined;
    if (kind === "runner.request" && data?.conversation === undefined) began.set(data?.turn, (request = at));
    const from = kind === "runner.turn" ? (String(data?.rule ?? "").startsWith("answered") ? began.get(data?.turn) : undefined)
      : conversationId === root && (kind === KINDS.callStart || (kind === KINDS.message && data?.role === "model" && data.text)) ? request : undefined;
    if (from !== undefined) answers.push({ began: from, at });
  });
  const ids = new Set<string>();
  const held = new Set<string>();
  entries.forEach(({ kind, data: said }, at) => {
    const data = said as Data | undefined;
    const id = kind === KINDS.message || kind === KINDS.input ? data?.requestId : kind === "kernel.submission" && data?.kind === "prompt" ? data.id : undefined;
    if (typeof id !== "string") return;
    const handed = data?.role === "steer" ? entries.findLastIndex((one, before) => before < at && one.kind === "kernel.submission" && (one.data as Data).kind === "steer" && (one.data as Data).text === data.text) : -1;
    (answers.some((answer) => answer.at > at && answer.began > handed) ? held : ids).add(id);
  });
  return [...ids].filter((id) => !held.has(id));
}

/** pi's: a message goes into its transcript between requests, so an answer after it held it. */
async function notAnsweredPi(journal: Submissions, conversationId: ConversationId, entries: Entries, context: Context): Promise<string[]> {
  const since = Number(entries.findLast((entry) => entry.conversationId === conversationId && entry.kind === "pi.assistant" && (entry.model ?? []).some((message) => message.role === "assistant" && message.content.length > 0))?.id ?? 0);
  const ids: string[] = [];
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanSubmissions({ conversationId, order: "descending" } as never, 50, cursor as never, context);
    const placed = page.items.filter((one) => one.type === "input" && one.entry !== undefined) as { requestId?: string; entry: unknown }[];
    for (const one of placed) if (one.requestId !== undefined && Number(one.entry) > since) ids.push(one.requestId);
    if (page.next === undefined || placed.some((one) => Number(one.entry) <= since)) return ids;
    cursor = page.next;
  }
}
type Submissions = { scanSubmissions(where: never, limit: number, cursor: never, context: Context): Promise<{ items: readonly SubmissionRecord[]; next?: unknown }> };

const READ: ReadonlySet<string> = new Set([KINDS.turnStart, KINDS.callStart, KINDS.message, KINDS.input, "runner.request", "runner.turn", "kernel.submission", "pi.assistant"]);

/** The entries `unansweredMessages` reads, of every conversation: no tool's output is kept in memory. */
export async function messageEntries(journal: Parameters<typeof rawConversations>[0], context: Context): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  for await (const records of rawConversations(journal, context)) entries.push(...records.filter((entry) => READ.has(entry.kind)));
  return entries;
}

/** The messages sent to the run that it took and no answered request held, for its stopped end to keep
 *  (EndData.unanswered): by their command rows' ids, or by the id their client gave. `all`: every conversation's entries (messageEntries' at least),
 *  for a CLI's requests are in its session's own, beside the run's. */
export async function unansweredMessages(journal: Submissions, conversationId: ConversationId, all: Entries, context: Context): Promise<readonly (number | string)[]> {
  const entries = all.toSorted((a, b) => Number(a.id) - Number(b.id));
  // A CLI's turns are the loop's own entries; pi writes its own.
  const ids = entries.some((entry) => entry.kind === KINDS.turnStart) ? notAnswered(entries, conversationId) : await notAnsweredPi(journal, conversationId, entries, context);
  return ids.map((id) => (COMMAND.test(id) ? Number(COMMAND.exec(id)![1]) : id));
}
