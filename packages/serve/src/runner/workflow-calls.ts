// A run's learned workflow calls, each from its own record: the learned_workflow tool keeps one entry beside each call
// it ends (learned-nodes.ts LEARNED_NODES: the workflow, its digest, who called it, how it ended, the nodes that ran),
// whoever called it, the platform before the agent's first turn (WORKFLOW_FIRST_CALL) or the agent itself. A run's
// metrics keep the calls as `workflow_calls` (workflow-first.ts pathMetrics), which the ledger row and the money rule
// read: a run the platform served first counts on that workflow's served side alone, one only the agent called on the
// side of each workflow it ran (workflow-first.ts costLineOf), and a call refused before any node ran on none.
import { type WorkflowCall, type WorkflowCallOutcome, WORKFLOW_CALLERS, type WorkflowCaller } from "../learning-cost.js";
import { LEARNED_ALLOWED, LEARNED_NODES, learnedCallEntries } from "../learned-nodes.js";
import type { EntryLike } from "../timeline/index.js";
import { type CallStartData, KINDS } from "./journal-kinds.js";
import { callCostOf, callTurnsOf } from "./metrics.js";
import { WORKFLOW_FIRST, WORKFLOW_FIRST_CALL } from "./workflow-first.js";

type CallRecord = { readonly call?: unknown; readonly workflow?: unknown; readonly digest?: unknown; readonly caller?: unknown; readonly ended?: unknown; readonly refused?: unknown; readonly draft?: unknown };
const dataOf = (entry: EntryLike) => (entry.data ?? {}) as CallRecord;
const callIdOf = (entry: EntryLike): string | undefined => {
  const id = (entry.data as { callId?: unknown } | undefined)?.callId;
  return typeof id === "string" ? id : undefined;
};

/** How a call's record says it ended (LearnedEnded) in WorkflowCall's words: none said is a call stopped or thrown. */
const outcomeOf = (ended: unknown): WorkflowCallOutcome => (ended === "complete" ? "answered" : ended === "escalated" ? "handed_back" : "failed");

/** Whether call `id` is `callId` itself or a call nested in it (`callId/...`). */
const within = (id: string, callId: string) => id === callId || id.startsWith(`${callId}/`);

/** The toolCall ids a pi answer (`pi.assistant`, its message the entry's model[0]) asked for: pi keeps no call start of
 *  a tool the model called, only the answer that asked for it and the tool result after. */
const piCallsOf = (entry: EntryLike): string[] => {
  if (entry.kind !== "pi.assistant") return [];
  const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content.flatMap((block: { type?: unknown; id?: unknown }) => (block?.type === "toolCall" && typeof block.id === "string" ? [block.id] : [])) : [];
};
const piResultOf = (entry: EntryLike): string | undefined => {
  const id = entry.kind === "pi.tool-result" ? (entry.model?.[0] as { toolCallId?: unknown } | undefined)?.toolCallId : undefined;
  return typeof id === "string" ? id : undefined;
};

/** On pi, the toolCalls that hold conversation `conversation`: the subagent call whose result names it
 *  (`details.conversationId`), and the one that holds that call's conversation, up to the root. */
function piHoldersOf(entries: readonly EntryLike[], conversation: unknown): Set<string> {
  const parents = new Map<string, { conversation: string; call: string }>();
  for (const entry of entries) {
    const call = piResultOf(entry);
    const child = (entry.model?.[0] as { details?: { conversationId?: unknown } } | undefined)?.details?.conversationId;
    if (call !== undefined && child !== undefined && child !== null) parents.set(String(child), { conversation: String(entry.conversationId), call });
  }
  const holders = new Set<string>();
  const seen = new Set<string>();
  for (let at = String(conversation); parents.has(at) && !seen.has(at); at = parents.get(at)!.conversation) {
    seen.add(at);
    holders.add(parents.get(at)!.call);
  }
  return holders;
}

/** On pi, whether call `callId`'s window (`from`, the answer that asked for it, to `to`) is another conversation's too:
 *  a toolCall still open at its start that does not hold its conversation (piHoldersOf: a sibling subagent, or a tool its
 *  parent runs beside the subagent), or another conversation asking a tool or taking a result inside it. The host work
 *  of such a tool lands in the window under a host label, as the call's own nodes do, so the window can't be told apart.
 *  A toolCall closes at its result, or at its conversation's next answer (its turn was cut before the result came: pi
 *  takes every result of a turn before it answers again), so an aborted one holds no later window open. */
function piShared(entries: readonly EntryLike[], from: number, to: number): boolean {
  const own = String(entries[from]!.conversationId);
  const holders = piHoldersOf(entries, own);
  // Each open toolCall, by the conversation that asked for it.
  const open = new Map<string, string>();
  for (let at = 0; at <= from; at++) {
    const entry = entries[at]!;
    if (entry.kind === "pi.assistant") for (const [id, by] of open) if (by === String(entry.conversationId)) open.delete(id);
    if (at === from) break;
    for (const id of piCallsOf(entry)) open.set(id, String(entry.conversationId));
    const done = piResultOf(entry);
    if (done !== undefined) open.delete(done);
  }
  if ([...open.keys()].some((id) => !holders.has(id))) return true;
  for (let at = from + 1; at <= to; at++) {
    const entry = entries[at]!;
    if (String(entry.conversationId) !== own && (piCallsOf(entry).length > 0 || piResultOf(entry) !== undefined)) return true;
  }
  return false;
}

/** Call `callId`'s window in `entries`, from its start (its call start entry, or on pi the answer that asked for it) to
 *  the later of its end (its call end, or pi's tool result) and its record (`recordAt`); none when the window is not its
 *  alone: no start, a pi answer that asked for another call beside it, another conversation's tool at work in it on pi
 *  (piShared: a sibling subagent's), or another call (none of its own) started within it or still open at its start (a
 *  nesting tool's, or the call it runs inside, is its own). */
function callWindowOf(entries: readonly EntryLike[], callId: string, recordAt: number): { from: number; to: number } | undefined {
  const started = entries.findIndex((entry) => entry.kind === KINDS.callStart && callIdOf(entry) === callId);
  const asked = started < 0 ? entries.findIndex((entry) => piCallsOf(entry).includes(callId)) : -1;
  const from = started >= 0 ? started : asked;
  if (from < 0 || from > recordAt) return undefined;
  if (asked >= 0 && piCallsOf(entries[asked]!).length > 1) return undefined;
  const start = (started >= 0 ? entries[from]!.data : {}) as CallStartData;
  const to = Math.max(recordAt, entries.findLastIndex((entry) => (entry.kind === KINDS.callEnd && callIdOf(entry) === callId) || piResultOf(entry) === callId));
  if (asked >= 0 && piShared(entries, from, to)) return undefined;
  // A call that holds this one (a nesting tool's: its id a prefix of this one's, or the harness's own call it runs in).
  const holds = (id: string) => callId.startsWith(`${id}/`) || start.parent === id || start.parentCallId === id;
  const open = new Set<string>();
  for (let at = 0; at < from; at++) {
    const entry = entries[at]!;
    const id = callIdOf(entry);
    if (id === undefined) continue;
    if (entry.kind === KINDS.callStart) open.add(id);
    else if (entry.kind === KINDS.callEnd) open.delete(id);
  }
  if ([...open].some((id) => !holds(id))) return undefined;
  for (let at = from + 1; at <= to; at++) {
    const entry = entries[at]!;
    const id = callIdOf(entry);
    if (entry.kind === KINDS.callStart && id !== undefined && !within(id, callId)) return undefined;
  }
  return { from, to };
}

/** What call `callId` booked (runner/metrics.ts callCostOf) over its window (callWindowOf); null with none. Never a
 *  guess: a cost that can't be told apart is unknown. */
function callUsdOf(entries: readonly EntryLike[], callId: string, recordAt: number): number | null {
  const window = callWindowOf(entries, callId, recordAt);
  return window ? callCostOf(entries, callId, window.from, window.to) : null;
}

/** Whether anything was booked under call `callId` (runner/metrics.ts callTurnsOf): a request named under it, or one of
 *  host work in its window while that window is its alone, never the harness's own side request there. */
function bookedUnder(entries: readonly EntryLike[], callId: string, recordAt: number): boolean {
  const window = callWindowOf(entries, callId, recordAt);
  return callTurnsOf(entries, callId, window?.from ?? -1, window?.to ?? -1).size > 0;
}

/** The attempts of an agent's learned_workflow call `callId` its gate let go (each allow mark, LEARNED_ALLOWED) that no
 *  refused record of it closed. A mark is closed by the call's next record before its next mark when that record is
 *  `refused` (refused at runLearned's check: it ran nothing); a record that says it ran, a next mark first (a crash cut
 *  the attempt before it kept a record) or none at all leaves it open: that attempt may have run and spent. `open`:
 *  any is. `cut`: the newest is open with no record after it, so what it spent lies past every record's window. The
 *  marks need no window, so this holds where a sibling call shares the call's window and its model nodes' spend, booked
 *  under a host label and no call id, can't be told for its own. */
function openAttempts(entries: readonly EntryLike[], callId: string): { open: boolean; cut: boolean } {
  let open = false;
  let pending = false;
  for (const entry of entries) {
    if (dataOf(entry).call !== callId) continue;
    if (entry.kind === LEARNED_ALLOWED) {
      open ||= pending;
      pending = true;
    } else if (entry.kind === LEARNED_NODES && pending) {
      open ||= dataOf(entry).refused !== true;
      pending = false;
    }
  }
  return { open: open || pending, cut: pending };
}

/** The agent's learned_workflow calls its gate let go (LEARNED_ALLOWED) with no record of the call kept at all (no
 *  LEARNED_NODES entry, a refusal included), each once, by its first mark: `failed`, its $ unknown, with that mark's index
 *  in `entries` (`at`), where it sits among the recorded calls. Only a mark that names the workflow and its digest
 *  (adapter-loop.ts learnedEntry) is one. */
function cutBeforeRecord(entries: readonly EntryLike[]): { at: number; call: WorkflowCall }[] {
  const recorded = new Set(entries.flatMap((entry) => (entry.kind === LEARNED_NODES && typeof dataOf(entry).call === "string" ? [dataOf(entry).call as string] : [])));
  const cut = new Map<string, { at: number; call: WorkflowCall }>();
  entries.forEach((entry, at) => {
    if (entry.kind !== LEARNED_ALLOWED) return;
    const { call, workflow, digest } = dataOf(entry);
    if (typeof call !== "string" || recorded.has(call) || cut.has(call) || typeof workflow !== "string" || typeof digest !== "string") return;
    cut.set(call, { at, call: { workflow, digest, caller: "agent", outcome: "failed", usd: null } });
  });
  return [...cut.values()];
}

/** Each learned workflow call run `entries` show (every conversation's, in log order: store-reads/journal.ts runEntries),
 *  in the order the calls first kept a record, from the record that counts for each (a call run again after a park or a
 *  crash keeps one each time: learnedCallEntries): its workflow, digest and caller, how it ended, and what it booked (callUsdOf). The
 *  platform's call ends as the run's WORKFLOW_FIRST entry says (its answer shaped, or taken back to the agent); one a
 *  crash cut before its record was kept is that entry's alone, its cost unknown. A call its record says was refused
 *  before any node ran (`refused`) is `refused`, whoever called it, and booked $0, while nothing was booked under its
 *  call id (bookedUnder) and every attempt of it its gate let go was closed by a refusal (openAttempts); one an attempt
 *  ran or spent under (a crash cut it, and its rerun was refused: at its gate, at runLearned's check of its call nodes'
 *  tools, or the platform's at serveFirst) is `failed`, at what it booked (callUsdOf: null on a shared or unpriced
 *  window, and null for an attempt cut past its record). A record that names no digest or caller is left out. An agent's
 *  call let go and cut before it kept any record (cutBeforeRecord) is one too, by its mark's place among them: `failed`,
 *  its $ unknown. */
export function workflowCallsOf(entries: readonly EntryLike[]): WorkflowCall[] {
  // The record that counts for each call (learned-nodes.ts learnedCallEntries): a rerun refused before any node ran leaves
  // the attempt that ran standing, as the call's timeline row does.
  const newest = new Map([...learnedCallEntries(entries)].filter(([, at]) => {
    const data = dataOf(entries[at]!);
    return typeof data.workflow === "string" && typeof data.digest === "string" && WORKFLOW_CALLERS.includes(data.caller as WorkflowCaller);
  }));
  const served = entries.findLast((entry) => entry.kind === WORKFLOW_FIRST && ["answered", "handed_back"].includes(String((entry.data as { outcome?: unknown } | undefined)?.outcome)))?.data as { workflow?: unknown; digest?: unknown; outcome: "answered" | "handed_back" } | undefined;
  // Where each recorded call sits in the journal: its first record (learnedCallEntries lists the calls in that order).
  const firstRecord = new Map<string, number>();
  entries.forEach((entry, index) => {
    const call = dataOf(entry).call;
    if (entry.kind === LEARNED_NODES && typeof call === "string" && !firstRecord.has(call)) firstRecord.set(call, index);
  });
  const recorded = [...newest].map(([call, at]): { at: number; call: WorkflowCall } => {
    const data = dataOf(entries[at]!);
    // Refused before any node ran (its record's `refused`) with nothing booked under its id and every attempt its gate let
    // go closed by a refusal: it ran nothing, whatever the run did after. Refused with something booked, or with an
    // attempt left open (openAttempts): that attempt ran and may have spent, so it failed.
    const attempts = data.refused === true ? openAttempts(entries, call) : { open: false, cut: false };
    const refused = data.refused === true && !bookedUnder(entries, call, at) && !attempts.open;
    const outcome = refused ? "refused" : data.refused === true ? "failed" : call === WORKFLOW_FIRST_CALL && served ? served.outcome : outcomeOf(data.ended);
    // A refused call ran nothing: its $ is 0, never a shared window's unknown (two denied calls in one pi answer). One an
    // attempt cut past its record failed at a cost its record's window can't hold: unknown.
    const usd = refused ? 0 : attempts.cut ? null : callUsdOf(entries, call, at);
    // An agent's call of an unchecked draft keeps its record's `draft` (learned-workflow.ts), what agentRun reads to count
    // a run the draft answered alone as the agent's own.
    const draft = data.draft === true && data.caller === "agent" ? { draft: true as const } : {};
    return { at: firstRecord.get(call) ?? at, call: { workflow: data.workflow as string, digest: data.digest as string, caller: data.caller as WorkflowCaller, outcome, usd, ...draft } };
  });
  // An agent's call its gate let go (its allow mark) that a crash cut before it kept any record, and that was never issued
  // again: it may have run nodes and spent, so it is no call the run can leave out. It failed, at a cost no record's
  // window holds: unknown. A mark from before marks named their workflow (only `call`) can't name it, and is left out.
  // In journal order with the recorded calls, so a reader of the run's last call (runPathOverStore) reads the one made last.
  const calls = [...recorded, ...cutBeforeRecord(entries)].sort((a, b) => a.at - b.at).map(({ call }) => call);
  if (served && !newest.has(WORKFLOW_FIRST_CALL) && typeof served.workflow === "string" && typeof served.digest === "string") {
    calls.unshift({ workflow: served.workflow, digest: served.digest, caller: "platform", outcome: served.outcome, usd: null });
  }
  return calls;
}
