import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { leftToWakes, startsTurn } from "../going-on.js";
import { inLogOrder } from "../store-reads/journal.js";
import { REQUEST_STARTED } from "../timeline/index.js";
import type { Command, Journal } from "./loop-contract.js";
import { commandRequest } from "./loop.js";
import { journalEntries, journalSubmissions, requestsOf } from "./journal-reader.js";
import { KINDS } from "./journal-kinds.js";

const messageId = (command: Command) => {
  const id = (command.body as { message_id?: unknown } | null)?.message_id;
  return typeof id === "string" ? id : null;
};

/** Read the turn before booking or writing anything. The first request after
 *  the preceding end identifies the opener even when more messages followed.
 *  Before placement its command still waits at the head of the queue. */
export async function lostTurn(journal: Journal, commands: readonly Command[], count: number) {
  const entries = await journalEntries(journal, BACKGROUND_CONTEXT);
  const root = entries.filter(entry => entry.conversationId === ROOT_CONVERSATION_ID);
  const last = root.findLastIndex(entry => entry.kind === KINDS.end);
  const turn = root.slice(last + 1);
  const submissions = await journalSubmissions(journal, BACKGROUND_CONTEXT);
  const requests = requestsOf({ entries: turn, submissions });
  const messages = commands.filter(row => row.kind === "steer" && row.refused === null);
  const byRequest = new Map<string, Command>();
  for (const row of messages) {
    byRequest.set(commandRequest(row.id), row);
    const id = messageId(row);
    if (id) byRequest.set(id, row);
  }
  const since = Number(root[last]?.id ?? 0);
  const inputs = submissions.filter(one => one.type === "input" && one.conversationId === ROOT_CONVERSATION_ID && Number(one.id) > since);
  const opening = turn.find(entry => startsTurn(entry) || entry.kind === KINDS.messageSending);
  const data = opening?.data as { requestId?: string; commandId?: number } | undefined;
  const request = opening ? requests.get(Number(opening.id)) ?? data?.requestId ?? (data?.commandId ? commandRequest(data.commandId) : undefined)
    : inputs[0]?.requestId;
  const commandOf = (id?: string) => id ? byRequest.get(id.replace(/(:again)+$/, "")) : undefined;
  const opener = request ? commandOf(request) : !opening ? messages.find(row => row.takenAt === null) : undefined;
  const id = opener ? messageId(opener) : null;

  // A CLI may use its own id. Drop the prompt, even if the program had not
  // recorded it yet. A steer can be acknowledged after the request that
  // took it began (Claude Code), so compare its submission with that request.
  const log = inLogOrder(entries.filter(entry => Number(entry.id) > since));
  const prompt = log.find(entry => entry.kind === "kernel.submission" && (entry.data as { kind?: string })?.kind === "prompt");
  const lostInput = (prompt?.data as { id?: string } | undefined)?.id ?? request ?? (opener && commandRequest(opener.id));
  const sent = log.findLast(entry => (entry.conversationId === ROOT_CONVERSATION_ID && entry.kind === REQUEST_STARTED) ||
    entry.kind === "runner.request" && entry.conversationId === prompt?.conversationId &&
    (entry.data as { conversation?: unknown })?.conversation === undefined);
  const unread = new Set<number>();
  const handed = new Map<number, number>();
  for (const entry of log) {
    if (entry.kind !== "kernel.submission") continue;
    const data = entry.data as { kind?: string; id?: string };
    const row = commandOf(data.id);
    if (data.kind === "steer" && row && row !== opener) {
      handed.set(row.id, Number(entry.id));
      if (row.takenAt === null && Number(entry.id) > Number(sent?.id ?? 0)) unread.add(row.id);
    }
  }
  for (const one of inputs) {
    const row = commandOf(one.requestId);
    if (row && row !== opener && one.status === "queued") unread.add(row.id);
  }
  for (const entry of turn) {
    if (!startsTurn(entry)) continue;
    const row = commandOf(requests.get(Number(entry.id)) ?? (entry.data as { requestId?: string })?.requestId);
    if (!row || row === opener || row.takenAt === null) continue;
    if ((handed.get(row.id) ?? Number(entry.id)) > Number(sent?.id ?? 0)) unread.add(row.id);
  }
  // A message can lose all its claims before its first entry. Count its
  // origin just as the placed message would be counted by lastPersonsWord.
  const history = !turn.some(startsTurn) && opener ? [...root, { kind: KINDS.message, data: { role: "person", origin: (opener.body as { origin?: unknown })?.origin } }] : root;
  const times = count === 1 ? "once" : `${count} times in a row`;
  const summary = `This turn lost its runner ${times}. Send a message to continue.`;
  const end = leftToWakes({
    state: "stopped", outcome: "stopped", byItself: true, runnerLost: true,
    summary,
    ...(lostInput ? { lostInput } : {}),
  }, history);
  return {
    end: { ...end, state: "stopped" as const, outcome: "stopped" as const, summary: end.summary ?? summary },
    id, unread: [...unread], take: opener?.takenAt === null ? [opener.id] : [],
    open: turn.findLastIndex(e => e.kind === KINDS.turnStart) > turn.findLastIndex(e => e.kind === KINDS.turnEnd),
  };
}

export type LostTurn = Awaited<ReturnType<typeof lostTurn>>;
