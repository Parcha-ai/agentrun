// A run's served view, as pure functions over the run's rows (its timeline) and what the store kept, separate from how the
// run is held or read. The server cut feeds these from the one store's readers; before it, runs.ts feeds them from a run's
// in-memory rows. The functions move here unchanged, so the figures and words a person sees do not change: the extraction
// is what the existing view, cost and timeline tests already pin.
//
// The pieces here so far: the cost reads (a run's cost, its paid tools' charges, the cost a view shows, what it has cost so
// far when the total is unknown) and the served row transforms a view applies to the timeline (the over-cap row, the
// paused run's waiting row). All read the same rows the timeline renders.
import { withoutPersonDay } from "./person-day.js";
import { LIVE_TOOL } from "./device-kinds/index.js";
import { approvalCardDigest } from "./approval-card.js";
import { type EntryLike, type TimelineEvent, PAID_CALL_REFUSED, chargedTool, isMessageRow, isPersonShellRow, NOTE_SUFFIX, registerLabel, registerTurnEnding, roundEnd, sameRound, scrubUrls, unlandedOf } from "./timeline/index.js";
import type { RevisionKind } from "./agent-rows.js";
import { CAP_TOLERANCE, FIT_TOLERANCE, roomRefusal, SPEND_CAP_REACHED } from "./cap.js";
import { coveringRaise, overCapFigures, raiseFigure } from "@parcha/agentrun-kernel/kernel/cap";
import type { Turns } from "./turns.js";
import type { RunLimits } from "./run-limits.js";
import type { HostLoginProvider } from "./model-access.js";
import { isTerminalStatus, type RunStatus, type TerminalStatus } from "./run-status.js";
import type { PendingAsk } from "./browser-person.js";
import { APPROVAL_ROW, type ApprovalPrice, type PendingApproval, previewOf } from "./tool-gate.js";
import { type Question, asCalled, copyQuestions, fitQuestions, questionText } from "./questions.js";
import { ASK_TOOL, toolOf } from "./tools.js";
import { LEARNING_LABEL } from "./learning.js";
import { builtinHarness } from "./harness-table.js";
import { cutStrings, redacted, withoutLoopback } from "./key-refusal.js";
import { pointerHash, type signInReads } from "./sign-ins-store.js";
import { MIN_SECRET } from "./redact/secrets.js";
import { bookedCapSpend, costWordsOf, type CostWords, usageParts } from "./runner/metrics.js";
import type { CostParts, RateOf } from "@parcha/agentrun-kernel";

/** The sign-in read surface a run's served view needs: a run's handed-pointer cut reads only `peek` (the agent's saved
 *  pointer) and `forgotten` (its tombstoned ones), over the store (sign-ins-store.ts signInReads). */
export type SignInReader = ReturnType<typeof signInReads>;
import { startsTurn } from "./going-on.js";
import { isUsagePause } from "./runner/loop/turn-messages.js";
import { HOLD_TURN, KINDS, type ChildData } from "./runner/journal-kinds.js";
import { ENDED_WHILE_WAITING, STOPPED_WHILE_WAITING } from "./refusal-words.js";
import { micro } from "./micro.js";
import type { PausedFor } from "./host-pause.js";
import type { ComputerUnavailable } from "./run-failure.js";

export { windDownOf } from "./end-evidence.js";

/** One provider's paid calls the run went on without (PAID_CALL_REFUSED), as the run's view serves them. */
export type PaidCallsRefused = { readonly provider: string; readonly allowance: "none" | "short" | null; readonly calls: number };

/** The paid calls of the agent's own its cap had no room for, on a run no raise will come to, which the run went on
 *  without (PAID_CALL_REFUSED root entries): grouped by who charges for them and what their allowance lacked, in the
 *  order each group was first refused, each call once (a replay is the same call, counted where it was first refused).
 *  `skip`: entries not the job's (its end-of-run turn's), left out. The view's `paid_calls_refused`; never a wind-down
 *  for the cap (windDownOf). */
export function paidCallsRefusedOf(entries: readonly { readonly kind?: string; readonly id?: unknown; readonly data?: unknown }[], skip?: (id: number) => boolean): PaidCallsRefused[] {
  const seen = new Set<string>();
  const groups = new Map<string, { provider: string; allowance: "none" | "short" | null; calls: number }>();
  for (const entry of entries) {
    if (entry.kind !== PAID_CALL_REFUSED || skip?.(Number(entry.id))) continue;
    const data = (entry.data ?? {}) as { call?: unknown; provider?: unknown; allowance?: unknown };
    if (typeof data.call !== "string" || typeof data.provider !== "string" || seen.has(data.call)) continue;
    seen.add(data.call);
    const allowance = data.allowance === "none" || data.allowance === "short" ? data.allowance : null;
    const key = `${data.provider}\0${allowance}`;
    const group = groups.get(key) ?? { provider: data.provider, allowance, calls: 0 };
    group.calls += 1;
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** A final copy of the run's folder that did not land (FOLDER_SYNC_FAILED), as the run's view serves it. */
export type FolderSyncFailed = { readonly reason: "timeout" | "computer_gone" | "failed"; readonly message: string; readonly at: string | null; readonly left_out?: number };

/** The newest turn with a failed copy still outstanding, preferring a lost mount within that turn, in the words
 *  its root says; undefined when every one landed. A later copy that lands takes none back, since the computer that held
 *  the rest is gone, but for one: the same computer, kept at its runner's stop, taken back and saved whole (unlandedOf).
 *  An entry in the end-of-run turn's range counts too: that range runs to the run's end, where the last copy is made, and
 *  the folder is the run's. A copy is made before that turn too, so a run read as ended while it looks back names one that
 *  failed (final-sync.ts registerComputerRelease). `at`: when, so a host whose follow-up reopened the run can tell this turn's from an earlier one's; null on a note written before
 *  notes said it. `left_out`: how many entries that copy left out, where it saved every other one. The view's `folder_sync_failed`; the run's own outcome is unchanged by it. */
export function folderSyncFailedOf(entries: readonly { readonly kind?: string; readonly data?: unknown; readonly conversationId?: number }[]): FolderSyncFailed | undefined {
  const standing = unlandedOf(entries);
  let data = standing.at(-1);
  const loss = standing.findLast(note => note.code === "mount_lost");
  if (loss && loss !== data) {
    // The next input after an end, hold, question, cap stop or usage pause starts
    // a new turn. A release may record the loss after that stop, so track it
    // from before the loss too. The job's look back stays in the same turn.
    const at = entries.findLastIndex(entry => entry.data === loss);
    let ended = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.data === data) {
        data = loss;
        break;
      }
      if (entry.conversationId !== entries[at]?.conversationId || !entry.kind) continue;
      const { kind } = entry;
      const question = kind === KINDS.personAsked && (entry.data as { answered?: boolean } | undefined)?.answered !== true;
      if (kind === KINDS.jobEnd) ended = false;
      else if (kind === KINDS.end || kind === HOLD_TURN || question || kind === KINDS.budget || isUsagePause({ kind, data: entry.data })) ended = true;
      else if (ended && (kind === KINDS.turnStart || startsTurn({ kind, data: entry.data }))) {
        if (i > at) break;
        ended = false;
      }
    }
  }
  if (typeof data?.words !== "string") return undefined;
  return { reason: data.code === "timeout" && data.timed_out !== false ? "timeout" : data.code === "gone" || data.code === "mount_lost" ? "computer_gone" : "failed", message: data.words, at: typeof data.at === "number" ? new Date(data.at).toISOString() : null, ...(typeof data.left_out === "number" ? { left_out: data.left_out } : {}) };
}

/** The run's newest usage row, which carries its cost. */
const usageOf = (rows: readonly TimelineEvent[]) => rows.findLast((r) => r.kind === "usage");

/** The run's cost from its usage row: null when a response's cost is unknown, 0 before any request. */
export const costOf = (rows: readonly TimelineEvent[]): number | null => {
  const usage = usageOf(rows);
  return usage ? (usage.usage?.usd ?? null) : 0;
};

/** The run's cost in its usage row's own words (a bound with its exact part and holds, an unknown cost with what is
 *  known), for a reader that joins it with more charges (costWordsOf over usageParts): undefined before any request
 *  (nothing spent), `{ usd: null }` for a usage row that says nothing. */
export const usageWordsOf = (rows: readonly TimelineEvent[]): NonNullable<TimelineEvent["usage"]> | { usd: null } | undefined => {
  const usage = usageOf(rows);
  return usage ? (usage.usage ?? { usd: null }) : undefined;
};

/** Whether `row` carries a paid tool's charge counted here: `tool`'s alone when given, every other tool's with `others`
 *  (chargedTool: a charge's own `phase` row, or a browser call's row its charges fold into). */
const chargeOf = (row: TimelineEvent, tool: string | undefined, others: boolean): boolean => {
  const charged = chargedTool(row);
  return charged !== undefined && (tool === undefined || (others ? charged !== tool : charged === tool));
};

/** What a run's paid tools charged (`tool`'s alone, when given; every other tool's with `others`), from the same rows its
 *  cost is read from: each charge's line carries it (`usage` on a `phase` row), and a browser call's row what its charges
 *  came to; null when one is unknown. A call still marked, in flight or cut, is no charge here. */
export const toolCostOf = (rows: readonly TimelineEvent[], tool?: string, others = false): number | null =>
  rows.reduce<number | null>((sum, row) => (!chargeOf(row, tool, others) ? sum : sum === null || row.usage!.usd === null ? null : sum + row.usage!.usd), 0);

/** What a run's paid tools are known to have charged (`tool`'s alone, when given; every other tool's with `others`): each
 *  charge's line that names its cost, a charge of unknown cost adding nothing (a browser call's row, what is known of it). */
export const knownToolCostOf = (rows: readonly TimelineEvent[], tool?: string, others = false): number =>
  rows.reduce((sum, row) => (!chargeOf(row, tool, others) ? sum : sum + (row.usage!.usd ?? row.usage!.so_far_usd ?? 0)), 0);

/** A run's cost for its views, in the words its Cost says it (costsofar/1, cutathold/1): its usage row's, joined with a
 *  workflow's booked decisions (`decisions`, their parts; null when they could not be read, which says nothing) by the
 *  one rule (costWordsOf over usageParts), so a bound on the row stays a bound, its exact part apart: any charge of no
 *  known cost makes the cost unknown with the exact charges alone known, never a hold. With no decisions and no usage
 *  row: what the store kept when it carried the run back (`stored`, exact; 0 before any request, unknown when it kept
 *  none). A usage row that says unknown, or says nothing, stays unknown: what the store kept dates from before a
 *  follow-up. */
export function costWordsOfView(rows: readonly TimelineEvent[], stored: number | null | undefined, decisions?: CostParts | null): CostWords {
  const usage = usageOf(rows);
  if (decisions === undefined && !usage) return { usd: stored === undefined ? 0 : stored };
  return costWordsOf([usageParts(usageWordsOf(rows)), ...(decisions !== undefined ? [decisions] : [])]);
}

/** Whether a run's cost (`usd`) is $0 because every model request went to a free model (one whose known price is $0 for
 *  every token): its usage row says so (`free`, from the run's booking). Never for a cost above $0 or unknown. */
export function freeOf(rows: readonly TimelineEvent[], usd: number | null): { free: true } | undefined {
  return usd === 0 && usageOf(rows)?.usage?.free === true ? { free: true } : undefined;
}

/** The row that says a run's booked spend passed its cap, and by how much, after its usage row: a request's cost is
 *  booked once it answers, never clipped. Each request is held at its worst case, so only a cost its admission never
 *  priced passes the cap: one carrying a native web search is held at an allowance, not a bound, and a provider may bill
 *  past its list price. The next request is then refused. `costWords` false: it says it went over, no figure
 *  (TimelineOptions.costWords). */
export function withOverCap(rows: TimelineEvent[], cap: number | undefined, { costWords = true }: { costWords?: boolean } = {}): TimelineEvent[] {
  const at = rows.findLastIndex((row) => row.kind === "usage");
  const usd = rows[at]?.usage?.usd;
  if (cap === undefined || typeof usd !== "number" || usd <= cap + FIT_TOLERANCE) return rows;
  const { usage: _, ...usage } = rows[at]!;
  // What is known spent: a figure that counts a hold (`upper_bound`) is the most it can have cost, its exact part
  // (usageParts) the spend. Past the cap by its exact part: spent, said so; by its holds alone: at most, never "spent".
  const parts = usageParts(rows[at]!.usage);
  const spent = parts?.known ?? usd;
  const atMost = spent <= cap + FIT_TOLERANCE;
  const figures = overCapFigures(atMost ? usd : spent, cap, atMost);
  const summary = !costWords ? (atMost ? "Possibly over the run's cap" : "Over the run's cap")
    : atMost ? `${figures.spent.replace(/^at most/, "At most")} spent, ${figures.over} over the run's cap of ${figures.cap}`
    : `Spent ${figures.spent}, ${figures.over} over the run's cap of ${figures.cap}`;
  const over: TimelineEvent = { ...usage, id: `${usage.id}:over_cap`, kind: "phase", summary, text: null };
  return [...rows.slice(0, at + 1), over, ...rows.slice(at + 1)];
}

/** A text clipped to `max` characters, with an ellipsis where it is cut (runs.ts' clip). */
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const ASKED = "Asked you: ";
/** The question words an `ask_person` call asked, without any choice labels, descriptions, previews, or headers. */
function askedWords(args: Record<string, unknown>): string {
  if (!Array.isArray(args.questions)) return typeof args.question === "string" ? args.question : "";
  const words: string[] = [];
  for (const item of args.questions) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const text = (item as Record<string, unknown>).question;
      if (typeof text === "string" && text.trim()) words.push(text.trim());
    }
  }
  return words.length <= 1 ? (words[0] ?? "") : words.map((text, index) => `${index + 1}. ${text}`).join(" ");
}
// ask_person's label and that it ends its turn: a person's reply is their next message, never a steer (runs.ts). Registered
// here so both the file path and the store-backed view render the call the same, whichever module loads first.
registerLabel(ASK_TOOL, (args) => `${ASKED}${askedWords(args)}`, undefined, { name: "Ask you a question" });
registerTurnEnding(ASK_TOOL);
registerLabel(LIVE_TOOL, () => "Read where the person is", undefined, { name: "Read where you are" });

/** The waiting row of each answered `ask_person` call, which the timeline module does not know, after the last row of the
 *  round that asked (roundEnd): the run waits once the round's other calls have their results (endedOnTurnEndingTool), so none shows
 *  while one still runs. The question comes from the call's row, whose label this module registers. The server fed its rows
 *  through this; the store-backed view feeds the same rows through it, so a run waiting on a question reads the same
 *  pending. */
export function withAsks(rows: readonly TimelineEvent[]): TimelineEvent[] {
  const callKey = (row: TimelineEvent) => JSON.stringify([row.conversation_id, row.round, row.tool_use_id]);
  const uses = new Map<string, TimelineEvent>();
  const calls = new Map<TimelineEvent, TimelineEvent>();
  const updated = new Map<TimelineEvent, TimelineEvent>();
  const after = new Map<number, TimelineEvent[]>();
  for (const row of rows) if (row.kind === "tool_use" && row.tool_name === ASK_TOOL && row.tool_use_id && row.summary?.startsWith(ASKED)) uses.set(callKey(row), row);
  // One round's questions stand in the order it asked them, whichever call ended first.
  const askedAt = (result: TimelineEvent) => rows.findIndex((row) => row.kind === "tool_use" && callKey(row) === callKey(result));
  for (const row of rows.filter((one) => one.kind === "tool_result" && one.tool_name === ASK_TOOL && one.tool_status === "success").sort((a, b) => askedAt(a) - askedAt(b))) {
    const end = roundEnd(rows, row);
    if (end === undefined) continue;
    const use = uses.get(callKey(row));
    const question = use?.summary?.slice(ASKED.length) || "the agent asked you a question";
    const last = rows[end]!;
    const waiting: TimelineEvent = { ...row, ...(last.seq === undefined ? {} : { seq: last.seq }), id: `${row.id}:waiting`, kind: "waiting", summary: `Waiting for you: ${clip(question, 480)}`, text: clip(question, 2000), tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null };
    delete waiting.tool_result_cut;
    after.set(end, [...(after.get(end) ?? []), waiting]);
    if (use) calls.set(waiting, use);
  }
  for (const group of after.values()) {
    if (!group.some(row => calls.get(row)?.questions)) continue;
    // The renderer caches its rows. Fit fresh copies so a later read can have a different cut.
    const parts = group.map(row => {
      const qs = calls.get(row)?.questions;
      return qs?.length ? copyQuestions(qs) : [{ question: row.text!, multiSelect: false }];
    });
    const all = parts.flat();
    fitQuestions(all);
    let first = 0;
    for (const [i, row] of group.entries()) {
      const questions = parts[i]!;
      const text = questionText(questions);
      Object.assign(row, { questions, first, of: all.length, text, summary: `Waiting for you: ${clip(text, 480)}` });
      first += questions.length;
      const use = calls.get(row);
      if (use?.questions) updated.set(use, { ...use, questions, ...(use.tool_input ? { tool_input: { questions: asCalled(questions) } } : {}) });
    }
  }
  return after.size === 0 ? [...rows] : rows.flatMap((row, at) => [updated.get(row) ?? row, ...(after.get(at) ?? [])]);
}

// --- A run's status and what it waits on, as pure functions over the run's rows, its turns and its store entries (its
// approvals and cap marks), with the file-backed facts (a workflow's pause, the browser ask) passed in. The server feeds
// these from its live Run; the store-backed view (viewOverStore) feeds the same functions from a row and the journal, so
// the status and the pending card a person or a model sees stay byte-identical. The functions move here unchanged: the
// extraction is what the existing status, stop-position and view tests already pin. ---

export type Status = RunStatus;
export type State = "working" | "waiting" | "idle";

/** A tool call that waited for a person's approval, as the run's store has it (tool-gate.ts): `resolved` once the run's
 *  process acted on the answer. */
/** `asks_because`: why the gate asked a call its setting allows (its ask's own `because`, never one of the call's arguments). */
/** `child`: the sub-agent that made the call, by the title its harness gave it. */
export type Approval = { id: string; tool: string; call_id: string; args_json: string; asks_because?: string; child?: string; requested_at: string; price?: ApprovalPrice; destructive?: true; resolved?: true };
/** `args_shown`: the call's arguments as the server shows them (shownArgs), which the gate's resume message names. */
/** `by`: "message", a deny a person's message gave while the call waited (Runs.message); "setting", the allow or deny the tool's setting gave an ask that waited (the tool set to allow or deny since it asked). */
/** `superseded`: the answer a stop or a cancel overrode before the run's process acted on it, or the person's allow a deny set since overrode, kept as it was given. */
/** `ended`: a withdrawal by a run that ended (completed or failed) with the call waiting, which nobody stopped. */
export type ApprovalAnswer = { decision: "allow" | "deny" | "canceled" | "withdrawn"; note?: string; answered_at: string; args_shown?: string; by?: "message" | "setting"; superseded?: { decision: string; answered_at: string; note?: string; by?: "message" | "setting" }; ended?: true };
/** A call withdrawn with its run (a cancel, or a stop while it waited): never run, and an answer after is 409. */
export const withdrawn = (answer: ApprovalAnswer | undefined) => answer?.decision === "canceled" || answer?.decision === "withdrawn";

// --- The approvals a store-backed run waits (or waited) on, read from its journal, where the file-backed path read them
// from the run's own store entries (runs.ts noteApprovals). The runner writes an `agentrun.ask` entry for each tool call
// the gate parked the run on, and an `agentrun.answer` entry for the person's answer, taken by the commit that takes the
// approve or deny row. These build the Approval map and the answers the status, pending and moment views read, so the
// card and the answered state a person sees stay the same. An approval is keyed by the call's id throughout (the answer
// command names the call), so the card's id is the call's id. ---

/** An `agentrun.ask` entry's data: the tool call the gate parked for a person, as the runner wrote it. */
type AskEntry = { callId: string; tool: string; conversation?: string; args: unknown; because?: string; requestedAt: string; price?: ApprovalPrice | null; destructive?: true };
/** An ask's price as its card shows it (tool-gate.ts ApprovalPrice); undefined for none, or one of no known shape. */
const priceOfAsk = (price: unknown): ApprovalPrice | undefined => (typeof price === "number" || price === "not metered" || price === "priced by usage" ? price : undefined);
/** An `agentrun.answer` entry's data: the person's answer the runner wrote, or a withdrawal when the run was stopped or
 *  cancelled while the call waited. */
type AnswerEntry = { callId: string; approved?: boolean; decision?: "allow" | "deny" | "withdrawn" | "canceled"; answeredAt?: string; note?: string; by?: "message" | "setting"; superseded?: { decision: string; answeredAt?: string } };
/** The least a journal entry a reader here reads is: its kind and its data. */
type JournalEntry = { id?: unknown; kind?: string; data?: unknown };
const dataOf = <T>(entry: JournalEntry): T => entry.data as T;

/** The tool calls a run waits (or waited) for a person's approval on, from its journal's `agentrun.ask` entries, by the
 *  call's id: a re-ask of the same call keeps the first request, as the gate's park did; one with an answer is resolved,
 *  so the run waits on it no more (the file path's `resolved` once its process acted). The card's id and call id are both
 *  the call's id, and its arguments are kept as JSON (shown cut and redacted by the view), as the file path kept them. */
export function asksOf(entries: readonly JournalEntry[]): Map<string, Approval> {
  const answered = new Set<string>();
  for (const entry of entries) if (entry.kind === KINDS.answer) { const d = dataOf<AnswerEntry>(entry); if (typeof d?.callId === "string") answered.add(d.callId); }
  // The sub-agents a CLI harness started itself, by its id for each: an ask of one's names it by its title.
  const titles = new Map(entries.flatMap((entry) => (entry.kind === KINDS.child ? [[dataOf<ChildData>(entry).id, dataOf<ChildData>(entry).title] as const] : [])));
  const map = new Map<string, Approval>();
  for (const entry of entries) {
    if (entry.kind !== KINDS.ask) continue;
    const d = dataOf<AskEntry>(entry);
    if (typeof d?.callId !== "string" || map.has(d.callId)) continue;
    const price = priceOfAsk(d.price);
    map.set(d.callId, {
      id: d.callId,
      tool: d.tool,
      call_id: d.callId,
      args_json: JSON.stringify(d.args ?? {}) ?? "{}",
      ...(typeof d.because === "string" ? { asks_because: d.because } : {}),
      requested_at: d.requestedAt,
      ...(d.conversation !== undefined && titles.has(d.conversation) ? { child: titles.get(d.conversation)! } : {}),
      ...(price !== undefined ? { price } : {}),
      ...(d.destructive === true ? { destructive: true as const } : {}),
      ...(answered.has(d.callId) ? { resolved: true as const } : {}),
    });
  }
  return map;
}

/** Whether a person's stop of a run stands asked and not yet taken: an agentic run (readRun's kind) still reading running,
 *  with a stop command its runner has neither taken nor refused. The runner cuts the turn first and takes the stop row in
 *  the commit that ends the run stopped, so between the two the run is stopped all the same: its view says so (stopped
 *  pending) and every call still waiting reads withdrawn (answersOf `final`), as the stop's answer endpoint already says
 *  (runs-over-store endBefore: an answer after the stop is 409 withdrawn). */
export function stopAsked(
  view: { kind?: string; state?: string } | null | undefined,
  run: { importedFrom: unknown } | null | undefined,
  commands: readonly { kind: string; takenAt: number | null; refused: string | null }[],
): boolean {
  return view?.state === "running" && view.kind === "agentic" && run?.importedFrom === null &&
    commands.some((command) => command.kind === "stop" && command.takenAt === null && command.refused === null);
}

/** The answers a run got to its asks, from its journal's `agentrun.answer` entries, by the call's id (the key the moment
 *  and the pending views read as run.meta.approvals): a person's allow or deny with any note, or a withdrawal taken when
 *  the run was stopped or cancelled while the call waited. The first answer for a call stands, but for a stop's
 *  withdrawal over an allow the call had not finished on (its `superseded`, as main's stop superseded it): that is the
 *  call's answer, keeping the one it overrode. A call asked about with no answer that the run's journal ENDED after (an
 *  agentrun.end follows its ask) reads withdrawn, whatever the run's state is now: a run that ended never waits on that
 *  call (its end wrote no withdrawal only when its journal would not take it), a reopen of it included; in the words of
 *  the first end after it (a stop's end: stopped; a completed or failed one: `ended`). So does every unanswered call of
 *  a run `final` as stopped or failed (states no reopen leaves), whose end its journal may not hold (written on the run's
 *  row alone). A call asked in the turn going now (no end after it, the run not final) waits. */
export function answersOf(entries: readonly JournalEntry[], { final }: { final?: "stopped" | "failed" } = {}): Record<string, ApprovalAnswer> {
  const out: Record<string, ApprovalAnswer> = {};
  for (const entry of entries) {
    if (entry.kind !== KINDS.answer) continue;
    const d = dataOf<AnswerEntry>(entry);
    if (typeof d?.callId !== "string") continue;
    // The runner writes { callId, approved, note? } (journal-kinds.ts AnswerData): its decision is read from `approved`.
    const decision = d.decision ?? (d.approved === true ? "allow" : d.approved === false ? "deny" : undefined);
    if (decision === undefined) continue;
    const given = out[d.callId];
    if (given && !((decision === "withdrawn" || decision === "canceled") && d.superseded)) continue;
    // The answer it overrode: one given before it, or, for a deny its tool's setting gave over a person's allow taken with
    // it (runner/loop/approval-answers.ts deniedBySetting), the allow its entry keeps.
    const superseded = given ? { superseded: { decision: given.decision, answered_at: given.answered_at, ...(given.note !== undefined ? { note: given.note } : {}), ...(given.by ? { by: given.by } : {}) } } : d.superseded ? { superseded: { decision: d.superseded.decision, answered_at: d.superseded.answeredAt ?? "" } } : {};
    // A deny a person's message gave keeps that it was (`by`): its row reads "Declined by your message"; so does an answer
    // the tool's setting gave (an allow, or a deny set since the call asked).
    out[d.callId] = { decision, ...(d.note !== undefined ? { note: withoutPersonDay(d.note) } : {}), answered_at: d.answeredAt ?? "", ...(decision === "deny" && d.by === "message" ? { by: "message" as const } : (decision === "allow" || decision === "deny") && d.by === "setting" ? { by: "setting" as const } : {}), ...superseded };
  }
  // How the run ended after each entry: the state of the first agentrun.end at or after it, else the final row's.
  let endedAs: string | undefined = final;
  const endsAfter: (string | undefined)[] = [];
  for (let at = entries.length - 1; at >= 0; at--) {
    if (entries[at]!.kind === KINDS.end) endedAs = dataOf<{ state?: string }>(entries[at]!)?.state ?? "ended";
    endsAfter[at] = endedAs;
  }
  entries.forEach((entry, at) => {
    const state = endsAfter[at];
    if (entry.kind !== KINDS.ask || state === undefined) return;
    const { callId } = dataOf<AskEntry>(entry);
    if (typeof callId === "string" && !(callId in out)) out[callId] = { decision: "withdrawn", answered_at: "", ...(state === "stopped" ? {} : { ended: true as const }) };
  });
  return out;
}

/** An `agentrun.budget` entry's data: the pending budget the kernel cap parked the run with (parkOf), and the cap's words
 *  as the run row's summary says them. */
type BudgetEntry = { pending: { kind: "budget"; limit?: "user" | "guard" | "turn" | "run"; ceiling?: number; cap_usd: number; spent_usd?: number; held_usd?: number; needs_usd?: number; fresh_needs_usd?: number; work_needs_usd?: number; least_cap_usd?: number; suggested_cap_usd?: number; allowance?: BudgetAllowance; whole_ask?: true }; words: string; node?: string | null };
/** On a run with allowances, what the refused step could draw (the kernel's PendingAllowance). */
export type BudgetAllowance = { provider: string | null; allowance_left_usd: number | null; pool_left_usd: number };

/** The run's active cap park, from its journal: the last agentrun.budget entry the cap wrote when it parked the run for
 *  room, unless an agentrun.raise after it cleared the pause (the run goes on at the raised cap then). A re-park writes a
 *  fresh budget entry, which a raise before it does not clear, so the last of the two in log order decides. A raise entry
 *  clears the park it names (its `pause`), and only that one, as the runner reads it (raiseStateOf): a retry of an earlier
 *  raise names that raise's pause, and a raise checked against the run while it worked names none, so the park the run
 *  stands at since stays. A turn figure's entry clears a pause at an earlier one that its message went past (`opens`). */
function activeBudget(entries: readonly JournalEntry[]): BudgetEntry | undefined {
  return activePark(entries)?.mark;
}

/** The active cap park and its entry's id: the pause the runner keys a raise's follow-up by (adapter-loop raiseStateOf). */
function activePark(entries: readonly JournalEntry[]): { mark: BudgetEntry; id: string } | undefined {
  let park: { mark: BudgetEntry; id: string } | undefined;
  for (const entry of entries) {
    // An end ends the park, a person's stop among them: a message that opens the run again starts a turn of its own.
    if (entry.kind === KINDS.end) park = undefined;
    if (entry.kind === KINDS.budget) park = { mark: dataOf<BudgetEntry>(entry), id: String(entry.id) };
    else if (entry.kind === KINDS.turnFigure && park && (entry.data as { opens?: unknown } | undefined)?.opens === park.id) park = undefined;
    else if (entry.kind === KINDS.raise && park) {
      const { pause: named, lowers } = (entry.data ?? {}) as { pause?: unknown; lowers?: unknown };
      if (lowers !== undefined || (named !== undefined && String(named) === park.id)) park = undefined;
    }
  }
  return park;
}

/** The cap a stopped run stood paused at as its last turn was ended: a host ends a paused turn so. None once the cap was
 *  raised since. */
export function stoppedAtCapOf(entries: readonly JournalEntry[], { meta }: Pick<RunView, "meta">): { readonly cap_usd: number } | undefined {
  const paused = activeBudget(entries.slice(0, Math.max(0, entries.findLastIndex(({ kind }) => kind === KINDS.end))))?.pending.cap_usd;
  const cap = meta.max_cost_usd ?? paused;
  return paused !== undefined && cap !== undefined && cap <= paused ? { cap_usd: cap } : undefined;
}

/** The committed cancellation phase, shared by the renderer and the timeline cursor. */
export const CANCEL_PHASE_ID = "run:cancelled";

/** The server's row of a run's pause at its cap, and its waiting row while it stands paused: the pause's own words are
 *  its pending budget's `said`, which a client shows once as its banner, so these rows say no more (#1768). */
export const BUDGET_PAUSED = "Paused at the run's cap";
export const BUDGET_WAITING = "Waiting for you to raise the cap";
/** The same two rows for a pause at a turn's figure, which a message goes on past. */
export const TURN_PAUSED = "Paused at what this turn may cost";
export const TURN_WAITING = "Waiting for your message";

/** `rows` with each pause at the run's cap shown (its agentrun.budget entry: the cap refused the next step for room, and
 *  nothing was sent): the server's `phase` row "Paused at the run's cap" (origin server, `paused: true`, its id ending
 *  NOTE_SUFFIX, so no message any turn took) where the pause came in the journal's order, kept as the run's history once
 *  a raise clears it; and, after the pause the run stands at now, its `waiting` row "Waiting for you to raise the cap".
 *  Each new row takes its time from the row before it. `ended`: the run is final (cancelled while paused, say), so it
 *  waits on nothing and shows no waiting row. */
export function withBudgetRows(rows: readonly TimelineEvent[], entries: readonly (JournalEntry & { conversationId?: unknown })[], { ended = false }: { ended?: boolean } = {}): TimelineEvent[] {
  const parks = entries.filter((entry) => entry.kind === KINDS.budget).map((entry) => ({ id: Number(entry.id), conversation: Number(entry.conversationId ?? 1), turn: (entry.data as BudgetEntry | undefined)?.pending?.limit === "turn" }));
  if (parks.length === 0) return [...rows];
  const active = ended ? undefined : activePauseOf(entries);
  const entryOf = (row: TimelineEvent): number => Number(row.id.split(":")[1]);
  const out = [...rows];
  for (const park of parks) {
    // Before the first row of a later entry; else before a trailing usage row, the run's last.
    let at = out.findIndex((row) => entryOf(row) > park.id);
    if (at < 0) at = out.length > 0 && out[out.length - 1]!.kind === "usage" ? out.length - 1 : out.length;
    const base = out[at - 1] ?? out[at];
    const timestamp = base?.timestamp ?? new Date(0).toISOString();
    const row = (id: string, kind: TimelineEvent["kind"], summary: string, more: Partial<TimelineEvent>): TimelineEvent => ({
      id, timestamp, created_at: base?.created_at ?? timestamp, kind, summary, agent_label: null, tool_name: null, tool_use_id: null, tool_status: null,
      tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, text: null, conversation_id: park.conversation,
      ...(base?.seq !== undefined ? { seq: base.seq } : {}), ...more,
    });
    const shown = [row(`${park.conversation}:${park.id}${NOTE_SUFFIX}`, "phase", park.turn ? TURN_PAUSED : BUDGET_PAUSED, { origin: "server", paused: true })];
    const waits = park.turn ? TURN_WAITING : BUDGET_WAITING;
    if (String(park.id) === active) shown.push(row(`${park.conversation}:${park.id}:waiting`, "waiting", waits, { text: waits }));
    out.splice(at, 0, ...shown);
  }
  return out;
}

/** The id of the cap park a run stands at now (its agentrun.budget entry's), or undefined when it is not parked: a raise's
 *  follow-up is sent as `agentrun:raise:<this>` (raiseFollowUpId), so a raise's answer names that message. */
export const activePauseOf = (entries: readonly JournalEntry[]): string | undefined => activePark(entries)?.id;

/** The id a raised run's follow-up turn is sent under: one per pause, so raises of the same pause (a retry, two at once)
 *  name the same message, and the runner's re-claim never sends it twice. */
export const raiseFollowUpId = (pause: string): string => `agentrun:raise:${pause}`;

/** Only a cut in the pause's spend, lowered after the pause, changes its figures. Compare
 *  those bookings at the cap's rates, leaving other spend and outstanding holds alone. */
function releasedAtPause(entries: readonly EntryLike[], pause: number, rates?: () => RateOf | undefined): number {
  const key = (e: EntryLike) => e.conversationId + ":" + (e.data as { turn: number }).turn;
  const cuts = new Map<string, number>();
  for (const e of entries) {
    if (e.kind !== "runner.modelReport" || Number(e.id) <= pause) continue;
    const bound = (e.data as { cutUsd?: number })?.cutUsd;
    if (bound !== undefined) cuts.set(key(e), bound);
  }
  if (!cuts.size) return 0;
  const turns = entries.filter(e => e.kind === "runner.turn" && Number(e.id) < pause && cuts.has(key(e)));
  const lowered = new Set(turns.map(key));
  const requests = entries.filter(e => e.kind === "runner.request" && lowered.has(key(e)));
  const before = turns.map(e => ({ ...e, data: { turn: (e.data as { turn: number }).turn, usd: null,
    cut: true, bookedUsd: cuts.get(key(e)), rule: "cut", atMost: true } }));
  const rate = rates?.();
  const was = bookedCapSpend([...requests, ...before], rate);
  const now = bookedCapSpend([...requests, ...turns], rate);
  return was === null || now === null ? 0 : Math.max(0, was - now);
}

/** The budget card a run parked at its cap shows (pending, kind budget), from its agentrun.budget entry, the same way the
 *  file-backed view built it from the run's pause mark (runs.ts workflowBudgetPending): its cap (the run's launch cap, else
 *  the park's), what it had spent, what it held for steps still running and the least the refused step needs, the raise
 *  offered (recomputed from those by the view's one formula, the holds counted with the spend so it covers them), and the
 *  cap's words at the run's last meaningful row. Undefined when no park is active. */
export function budgetOf(entries: readonly JournalEntry[], run: Pick<RunView, "meta" | "rows" | "updatedAt">, rates?: () => RateOf | undefined): Pending | undefined {
  const park = activePark(entries);
  if (!park) return undefined;
  const { mark } = park;
  const p = { ...mark.pending };
  // A pause at a turn's figure says the turn's own figures, as its park recorded them: no raise of the cap is computed
  // from them.
  if (p.limit === "turn") {
    const { whole_ask: _, ...turn } = p;
    return { ...turn, limit: "turn", said: mark.words, at: meaningful(run.rows)?.timestamp ?? run.updatedAt };
  }
  const cap = run.meta.max_cost_usd ?? p.cap_usd;
  const held = p.held_usd ?? 0;
  const released = releasedAtPause(entries as readonly EntryLike[], Number(park.id), rates);
  if (released > 0 && p.spent_usd !== undefined && p.needs_usd !== undefined) {
    const total = p.spent_usd + held + p.needs_usd;
    p.spent_usd = Math.max(0, p.spent_usd - released);
    // A separate allowance or key can set its own floor. Only recompute a floor set by this cap.
    if (!p.allowance && p.least_cap_usd === raiseFigure(cap, total))
      p.least_cap_usd = raiseFigure(cap, p.spent_usd + held + p.needs_usd);
  }
  const ceiling = p.ceiling ?? Infinity;
  const offer = p.limit !== "guard" && cap < ceiling && (p.least_cap_usd ?? 0) <= ceiling;
  // A park under a ceiling for the cap that sends a cut request whole (whole_ask) offers at least that cap: a raise below
  // it would park the run again. Any other park offers the need's raise alone, as ever.
  const suggested = (spent: number, needs: number): number =>
    p.whole_ask && p.least_cap_usd !== undefined ? coveringRaise(suggestedCap(cap, spent, needs), p.least_cap_usd) : suggestedCap(cap, spent, needs);
  const figures = p.spent_usd !== undefined && p.needs_usd !== undefined
    ? { spent_usd: micro(p.spent_usd), held_usd: micro(held), needs_usd: micro(p.needs_usd), ...(p.fresh_needs_usd === undefined ? {} : { fresh_needs_usd: micro(p.fresh_needs_usd) }), ...(p.work_needs_usd === undefined ? {} : { work_needs_usd: micro(p.work_needs_usd) }), ...(p.least_cap_usd !== undefined ? { least_cap_usd: p.least_cap_usd } : {}), ...(offer ? { suggested_cap_usd: Math.min(ceiling, suggested(p.spent_usd + held, p.needs_usd)) } : {}) }
    : {};
  // On a run with allowances, what the refused step could draw, as the park recorded it; a park written before it was kept
  // has none.
  const allowance = p.allowance ? { allowance: p.allowance } : {};
  // A workflow's pause names the node whose step waits (null when not known); an agentic run's names none.
  return { kind: "budget", ...(p.limit && { limit: p.limit }), cap_usd: cap, ...figures, ...allowance, said: mark.words, at: meaningful(run.rows)?.timestamp ?? run.updatedAt, ...(mark.node !== undefined ? { node: mark.node } : {}) };
}

/** The metadata the status and pending views read from the store projection. */
export type RunViewMeta = {
  max_cost_usd?: number;
  /** The budgets `max_cost_usd` is split into, as they stand (run-limits.ts limitsNowOf); absent for a run without. */
  limits?: RunLimits;
  /** What each allowance of `limits` has paid so far (metrics.ts allowancesUsedOf); absent for a run without `limits`. */
  allowances_used?: readonly { readonly provider: string; readonly usd: number | null }[];
  approvals?: Record<string, ApprovalAnswer>;
  stopped_after?: number;
  /** The stop's end is written: no runner has it left to take. */
  stop_ended?: true;
  /** What stopped it is its team alone (team.ts stoppedByTeam). */
  stopped_by_team?: true;
  /** A Stop pressed at its paired computer stopped it, told then (ms: team.ts stoppedAtComputer). */
  stopped_at_computer?: number;
  /** Its turn broke off by itself (EndData.byItself), and nobody has stopped the run since. Its host's stop leaves it on
   *  a run no wake of its own may open. */
  broke_off?: true;
  /** With `broke_off`: that turn's computer could not be started (EndData.noComputer). */
  no_computer?: true;
  /** Its host paused it, for this (host-pause.ts), and nobody has stopped it since. */
  paused_for?: PausedFor;
};

/** The run fields the status, pending and moment views read, built from the run's row and journal. */
export interface RunView {
  /** A media program takes no user or model turns, including while waiting on a receipt. */
  mediaProgram?: boolean;
  id: string;
  agentId: string;
  /** The harness its revision names, for whether a message steers it mid-turn (momentOf). */
  harness: string;
  /** The provider of the model login its host supplies (its launch's `model_access`); absent for a run on a key. */
  modelLogin?: HostLoginProvider;
  /** It works on a computer that exists already, which its launch names (RunCreate `computer`). */
  existingComputer?: true;
  /** Its launch has the workspace's whole disk (run.oneFileSystem "workspace"). */
  wholeDisk?: true;
  /** Imported history (`agentrun-serve import`): the source it ran in; absent for a run started here. */
  imported?: { source: string; session: string };
  kind: RevisionKind;
  outcome?: Status;
  finishing?: Status;
  cancel: boolean;
  working: boolean;
  /** A runner holds the run's claim now (a running run's live claim): its loop still has the run, between turns too (a
   *  session it holds for its attached clients). */
  held?: boolean;
  submitted: number;
  updatedAt: string;
  rows: readonly TimelineEvent[];
  /** Whether a row is of a sub-agent its CLI harness started itself (store-reads/journal.ts childRow). */
  ofChild?: (row: TimelineEvent) => boolean;
  turns: Pick<Turns, "end" | "open">;
  approvals?: ReadonlyMap<string, Approval>;
  /** What a person answered in a command row the run's runner has neither taken nor refused yet: waited on no more.
   *  `calls`: the calls an approve or a deny names. `raise`: the cap park has a raise. `turnOpened`: a message opened the turn first. An answer taken
   *  is the journal's (`meta.approvals`, the park cleared); a refused one counts as none, and the run waits again. */
  answersSent?: { readonly calls: ReadonlySet<string>; readonly raise: boolean; readonly turnOpened?: boolean };
  /** A message is written to it that its runner has neither taken nor refused yet. */
  messageSent?: true;
  /** Words from the cap park entry, used when `pausedAt` finds no turn refusal. */
  pausedWords?: string;
  /** That park is at what the turn may cost: the moment's `turnPaused`. */
  turnPaused?: true;
  /** The cap park the run stands at (activePauseOf), when the store-backed view knows it: the moment's `pause`. */
  pause?: string;
  /** A pane (runner/pane-loop.ts), whose messages are its session's own and never its rows: where its session stands, by
   *  the run's row and claim. "live": a runner holds it; "parked": nothing used it, an attach wakes it; "waiting": for a
   *  runner's claim. */
  pane?: "live" | "parked" | "waiting";
  /** Parked with nothing to do (idle-pause.ts): a message wakes it. */
  idlePaused?: boolean;
  /** Paused so, and the run's own wakes may open it. */
  takesWakes?: boolean;
  /** A live pane whose session works now: a turn its loop told begun (runner/journal-kinds.ts PANE_TURN) and not yet ended. */
  paneBusy?: boolean;
  meta: RunViewMeta;
}

/** Facts read from the run's row and journal when statusOf reaches the branch that needs them. */
export interface RunFacts {
  /** A workflow run paused at its cap, as its process wrote it (budgetWaiting). */
  budgetWaiting(): boolean;
  /** A workflow run paused (the store-backed view reads it from the run's journal). */
  paused(): boolean;
  /** The ask its agent made for the person in its browser the run waits on (browser-commands.ts browserAsk, over its journal). */
  browserAsk(): PendingAsk | undefined;
  /** The ask its agent made for the person on its desktop or phone the run waits on (computer-commands.ts computerAsk). */
  computerAsk?(): ComputerAsk | undefined;
  /** The run is finishing while its computer remains held. */
  holdFinishing?(): boolean;
}

/** The agent's open ask on its desktop or phone, as the run read shows it. */
export type ComputerAsk = { readonly computer?: "desktop" | "phone"; readonly instruction: string; readonly completion_condition: string; readonly asked_at: string; readonly expires_at: string };

/** Read only on a run's `rows`, which hold no QUIET row (take). */
const shows = (r: TimelineEvent) => r.kind !== "usage" && r.kind !== "phase";
/** The run's newest row that says where it stands: a person's own command (isPersonShellRow) never does, so one run while
 *  the run waits on its question leaves it waiting, and neither does a row of a CLI harness's own sub-agent (`ofChild`). */
export const meaningful = (rows: readonly TimelineEvent[], ofChild?: RunView["ofChild"]) => rows.findLast((r) => shows(r) && !ofChild?.(r) && r.agent_label !== LEARNING_LABEL && !isPersonShellRow(r));

// A run's messages are its message rows (isMessageRow): a person's, and those the server wrote, the message its turn took.
export const usersOf = (rows: readonly TimelineEvent[]) => rows.filter(isMessageRow).length;
export const stopped = (run: Pick<RunView, "meta" | "rows">) => run.meta.stopped_after !== undefined && run.meta.stopped_after === usersOf(run.rows);
/** A turn a person's stop ended, where the run still stands: statusOf's stop read (input_required and idle, by the stop
 *  mark, stopped). The run read, the run list and the run.needs_input webhook all say `pending` kind stopped by this
 *  one test, so they never disagree. A turn its harness ended on its own reads the same pair with no stop mark, and is
 *  not this. */
export const stoppedTurn = (run: Pick<RunView, "meta" | "rows">, read: { status: Status; state: State }): boolean =>
  read.status === "input_required" && read.state === "idle" && stopped(run);

/** The tool call that waits for a person's answer: requested in the run's store, not resolved there, and not answered,
 *  neither in its journal nor by a command its runner has still to take (`answersSent`). */
export const waitingApproval = (run: Pick<RunView, "approvals" | "meta" | "answersSent">): Approval | undefined => [...(run.approvals?.values() ?? [])].find((a) => !a.resolved && !run.meta.approvals?.[a.id] && !run.answersSent?.calls.has(a.id));
/** One answered (allow or deny) whose answer the run's process has not acted on yet. A withdrawal in the journal stands
 *  over an answer still on its way. */
export const actingOn = (run: Pick<RunView, "approvals" | "meta" | "answersSent">) => [...(run.approvals?.values() ?? [])].some((a) => {
  const taken = run.meta.approvals?.[a.id];
  return !a.resolved && (taken ? !withdrawn(taken) : run.answersSent?.calls.has(a.id) === true);
});
/** What is shown of a call's arguments: the whole of them redacted with the run's redactor, then cut (previewOf), so
 *  no cut leaves the head of a held key. An ACP agent's call shows the agent's own arguments (acpOwnArgs), never the
 *  gate's wrapper around them, through the same redactor. */
export const shownArgs = (approval: Pick<Approval, "tool" | "args_json">, redact: (text: string) => string): string => previewOf(redact(acpOwnArgs(approval.tool, approval.args_json) ?? approval.args_json));
/** An ACP agent's own arguments, as JSON: the call the ACP adapter's gate asks about is `acp_<kind>` with
 *  `{ title, kind, input, toolCallId? }`, and `input` is the agent's own ("{}" when it gave none, as Cursor's calls do).
 *  Undefined for any other call, or one whose arguments are not that object. */
const acpOwnArgs = (tool: string, argsJson: string): string | undefined => {
  if (!tool.startsWith("acp_")) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const { input } = args as { input?: unknown };
  return input === undefined || input === null ? "{}" : JSON.stringify(input);
};
/** What an ACP agent's own call does, in its words: the call the ACP adapter's gate asks about is `acp_<kind>` with
 *  `{ title, kind, input, toolCallId? }`, where `input` is the agent's own. Its command where the input names one
 *  (Antigravity's CommandLine, a `command` or `cmd`), its newlines kept; else its title (Cursor's names what it runs).
 *  A call the adapter recorded as another MCP server's (`server`) is named by that server first:
 *  `Calls MCP server "<name>": <words>`, or the server alone. Undefined for any other call, or one whose arguments say
 *  none of these: its row shows its arguments. */
export const acpCallWords = (tool: string, argsJson: string): string | undefined => {
  if (!tool.startsWith("acp_")) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== "object") return undefined;
  const { title, input, server } = args as { title?: unknown; input?: unknown; server?: unknown };
  const given = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);
  const own = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const words = given(own.CommandLine) ?? given(own.command) ?? given(own.cmd) ?? given(title);
  // The other MCP server the adapter recorded for the call (permissionGateCall's `server`), never the agent's own words:
  // first, so no cut hides whose call a person approves.
  const other = given(server);
  if (!other) return words;
  const named = `Calls MCP server ${JSON.stringify(other)}`;
  return words === undefined ? named : `${named}: ${words}`;
};

/** A dollar figure to a millionth, as the timeline's cost.usd is. */
export { micro } from "./micro.js";
/** How many of the refused request's least a run paused at its cap is offered on top of what was taken (suggestedCap). */
export const SUGGESTED_RAISE_FACTOR = 10;
/** The raise a run paused at its cap is offered: what the cap counted as taken plus SUGGESTED_RAISE_FACTOR times the
 *  refused request's least, rounded up to a whole dollar, and always above the cap (the next dollar above it, if not),
 *  so a PATCH with it is a raise. */
export const suggestedCap = (cap: number, spentUsd: number, needsUsd: number): number => {
  // A hair under, so a sum a float puts just past a whole dollar (3.0000000000000004) stays that dollar.
  const up = Math.ceil(spentUsd + SUGGESTED_RAISE_FACTOR * needsUsd - 1e-9);
  // Above the cap as a raise must be (by more than CAP_TOLERANCE, takeRaise), so a PATCH with it is always taken.
  return up > cap + CAP_TOLERANCE ? up : Math.floor(cap + CAP_TOLERANCE) + 1;
};

/** The refusal words when the newest turn ended because its remaining cap could not pay for the next request.
 *  The run stays open and waits for a raise (`input_required`, with a budget card when the journal has a park).
 *  A refusal no cap can fix, such as unknown spend or a missing price, still fails the run (`parkOf`). */
export const pausedAt = (run: RunView, { inFlight = true }: { inFlight?: boolean } = {}): string | undefined => {
  // `inFlight: false`: a message counted but not yet shown does not move the run past its refusal (one that may not
  // answer its person reads the pause through it).
  if (run.kind !== "agentic" || run.cancel || (inFlight && run.submitted > 0) || run.turns.open > 0 || stopped(run)) return undefined;
  const end = run.turns.end();
  if (end?.status !== "failed") return undefined;
  // Current rows decide by their structured field. The words are only presentation after that decision; a real park's
  // budget row supplies its exact sentence, while a stop whose park row was lost gets a safe actionable fallback.
  if ("stop" in end) {
    const stop = end.stop;
    if (stop?.kind !== SPEND_CAP_REACHED || stop.limit !== "usd" || stop.forGood !== false || typeof stop.needsUsd !== "number") return undefined;
    return run.pausedWords ?? "The run's spend cap refused a request; raise the cap to continue.";
  }
  // A row written before `stop` existed has no field to decide from, so its historical exact opening remains its decoder.
  return roomRefusal(end.error);
};

/** What a run waits on, as `pending` says it (one field for every kind; a tool call waiting on approval is another):
 *  the question a waiting run asked, read from its last meaningful row (withAsks' waiting row), the same row its
 *  status reads, never from a scan of its timeline. */
export type Pending = { kind: "question"; question: string; asked_at: string; questions?: Question[]; question_count?: number } | PendingApproval | { kind: "budget"; limit?: "guard" | "user" | "turn" | "run"; cap_usd: number; spent_usd?: number; held_usd?: number; needs_usd?: number; fresh_needs_usd?: number; work_needs_usd?: number; least_cap_usd?: number; suggested_cap_usd?: number; allowance?: BudgetAllowance; said: string; at: string; node?: string | null } | { kind: "browser"; instruction: string; completion_condition: string; asked_at: string; expires_at: string } | { kind: "computer"; computer: "desktop" | "phone"; instruction: string; completion_condition: string; asked_at: string; expires_at: string } | { kind: "stopped"; reason?: string; message?: string; plan_limit?: object; by_team?: true; at_computer?: true; at?: string; broke_off?: true; computer_unavailable?: ComputerUnavailable; pause?: PausedFor; question?: string; asked_at?: string; questions?: Question[]; question_count?: number } | { kind: "model_key_spent"; said: string; at: string } | null;
export const pendingOf = (rows: readonly TimelineEvent[], ofChild?: RunView["ofChild"]): Pending => {
  const last = meaningful(rows, ofChild);
  if (last?.kind !== "waiting") return null;
  // Every question the round asked: the person's next message answers them all.
  const asked = rows.filter((row) => row === last || (row.kind === "waiting" && sameRound(row, last)));
  if (last.questions) {
    const questions = asked.flatMap(row => row.questions ?? []);
    return { kind: "question", questions, question: questionText(questions), asked_at: last.timestamp };
  }
  return { kind: "question", question: asked.map((row) => row.text ?? row.summary ?? "").join("\n\n"), asked_at: last.timestamp };
};
/** The run's pending approval (`pending`, kind approval): the call that waits; else undefined. */
/** A call's approval summary, where its tool has one (tools.ts ToolEntry.approvalSummary) or it is an ACP agent's own call
 *  (its command or title), redacted as its arguments are. */
function summaryOf(approval: Pick<Approval, "tool" | "args_json">, redact: (text: string) => string): { summary?: string } {
  // An ACP agent's own call says what it does in its command or title (acpCallWords), as its timeline row does.
  const acp = acpCallWords(approval.tool, approval.args_json);
  if (acp !== undefined) return { summary: redact(acp) };
  const summarize = toolOf(approval.tool)?.approvalSummary;
  if (!summarize) return {};
  let args: unknown;
  try {
    args = JSON.parse(approval.args_json);
  } catch {
    return {};
  }
  const summary = summarize(args);
  return summary === undefined ? {} : { summary: redact(summary) };
}
export const approvalOf = (run: Pick<RunView, "approvals" | "meta" | "answersSent">, redact: (text: string) => string): PendingApproval | undefined => {
  const waiting = waitingApproval(run);
  return waiting ? { kind: "approval", id: waiting.id, tool: waiting.tool, call_id: waiting.call_id, args_preview: shownArgs(waiting, redact), ...summaryOf(waiting, redact), ...(waiting.asks_because !== undefined ? { asks_because: redact(waiting.asks_because) } : {}), ...(waiting.child !== undefined ? { child: redact(waiting.child) } : {}), requested_at: waiting.requested_at, ...(waiting.price !== undefined ? { price: waiting.price } : {}), ...(waiting.destructive ? { destructive: true as const } : {}) } : undefined;
};
/** A run whose agent asked for the person in its browser waits on their hand-back: what it asked them to do, when it is
 *  done, and when the ask expires. Never the session's tag or the live view's link. The two texts are the model's, so
 *  redacted with the run's redactor (`redact`), as a tool call's arguments are: a held value it echoes never shows. */
export const browserPending = (ask: PendingAsk | undefined, redact: (text: string) => string): Pending | undefined =>
  ask && { kind: "browser", instruction: redact(ask.instruction), completion_condition: redact(ask.completion_condition), asked_at: ask.asked_at, expires_at: ask.expires_at };
/** A run whose agent asked for the person on its desktop or phone waits on their hand-back, the same way: the two texts
 *  are the model's, so redacted. */
export const computerPending = (ask: ComputerAsk | undefined, redact: (text: string) => string): Pending | undefined =>
  ask && { kind: "computer", computer: ask.computer ?? "desktop", instruction: redact(ask.instruction), completion_condition: redact(ask.completion_condition), asked_at: ask.asked_at, expires_at: ask.expires_at };

/** A run's status and state, by the contract's table. */
export function statusOf(run: RunView, facts: RunFacts): { status: Status; state: State } {
  if (run.outcome) return { status: run.outcome, state: "idle" };
  if (run.finishing) return { status: run.finishing, state: "idle" };
  if (run.mediaProgram) return { status: run.working ? "working" : "queued", state: "working" };
  // A pane's status is its session's: live, it works while a turn of its session does and is between turns (working, idle:
  // its person's next message is a follow-up in their TUI) once it ends; parked, it waits for them to attach; before a
  // runner's claim, queued.
  if (run.pane) return run.pane === "live" ? { status: "working", state: run.paneBusy ? "working" : "idle" } : run.pane === "parked" ? { status: "input_required", state: "idle" } : { status: "queued", state: "working" };
  // A paused workflow finishes what is in flight. A workflow parked at its cap waits for a raise.
  const atCap = () => facts.budgetWaiting() && !run.answersSent?.raise && !run.answersSent?.turnOpened;
  if (run.kind === "workflow") return atCap() ? { status: "input_required", state: "waiting" } : facts.paused() ? { status: "paused", state: "idle" } : { status: run.working ? "working" : "queued", state: "working" };
  // Paused with nothing to do (idle-pause.ts): between turns, as it read held for its clients. Never input_required, which
  // a host reads as a run waiting for input it cannot give; `idle_paused` on the run says no runner holds it. A person's stop
  // of it reads as one from its request on, with no runner there yet to end it.
  if (run.idlePaused && run.submitted === 0) return stopped(run) ? { status: "input_required", state: "idle" } : { status: "working", state: "idle" };
  const users = usersOf(run.rows);
  if (run.submitted > 0) return { status: users ? "working" : "queued", state: "working" };
  // No rows is a run not shown yet (adopted, before its first snapshot), or one stopped before its first turn. Rows with no
  // message of the person's are a compaction's (it shows its summary), which can summarize every message of a stop.
  if (!run.rows.length && !run.meta.stop_ended) return { status: "queued", state: "working" };
  if (stopped(run)) return { status: "input_required", state: "idle" };
  if (!users) return { status: "queued", state: "working" };
  // A tool call parked for approval (tool-gate.ts) waits for the person; once answered, its process acts on it.
  if (run.kind === "agentic" && run.submitted === 0 && !run.working) {
    if (waitingApproval(run)) return { status: "input_required", state: "waiting" };
    if (actingOn(run)) return { status: "working", state: "working" };
  }
  // An active agentrun.budget park makes the run wait for a raise, until one is written.
  if (atCap()) return { status: "input_required", state: "waiting" };
  // Every message's turn is over and the newest one's ended interrupted, with no stop of the person's saying so (the
  // harness ended it on its own): the run waits for the person, as after a stop, never working for good. Not while a
  // runner still holds it: a client's interrupt (an attached TUI's Esc) ends the turn alone, and the loop holds the run
  // for its clients as after a completed turn, so it reads as that does, between turns (adapter-loop.ts holdForClients).
  if (run.kind === "agentic" && run.submitted === 0 && !run.held && run.turns.end()?.status === "interrupted") return { status: "input_required", state: "idle" };
  // A cap refusal recorded only in the turn's end also makes the run wait for a raise.
  if (pausedAt(run) !== undefined) return { status: "input_required", state: "waiting" };
  // Its agent asked for the person in its browser (browser-person.ts): its turn is still open, the tool call waiting for
  // the hand-back, and the run waits on the person until they answer or the ask expires.
  if (facts.browserAsk()) return { status: "input_required", state: "waiting" };
  // So does one whose agent asked for them on its desktop or phone (computer_request_handoff).
  if (facts.computerAsk?.()) return { status: "input_required", state: "waiting" };
  if (run.working) return { status: "working", state: "working" };
  if (meaningful(run.rows, run.ofChild)?.kind === "waiting") return { status: "input_required", state: "waiting" };
  return { status: "working", state: "idle" };
}

/** How a tool call's approval was answered, as the run view folds the journal and the command rows: a person's allow or
 *  deny, a withdrawal when the run was stopped, or a cancel with the run. */
export type ApprovalDecision = "allow" | "deny" | "withdrawn" | "canceled";

/** A wait of a run for a person: its kind, absent where it has no name here, and its own mark (RunMoment.waitsFor). */
export type WaitsFor = { readonly kind?: "approval" | "budget" | "browser" | "computer" | "question" | "model_key_spent" | "model_login"; readonly mark: string };

/** A run's live moment, as the run view computes it (statusOf and the predicates above), for the one acceptance decision
 *  each act a run takes (message, stop, raise, approve) makes. The write half (runs-over-store.ts) reads nothing else of
 *  the run's live state; the coarse facts a row holds (its state, its launch cap) it reads from the store itself. The
 *  server builds this from its live Run; the store-backed view builds it from the run's row and journal (momentOverStore),
 *  so the acceptance and words an act answers with stay the same. */
export interface RunMoment {
  /** Last command in this read, for a message that would clear a turn figure. */
  readonly lastCommandId?: number;
  readonly id: string;
  readonly agentId: string;
  readonly kind: "agentic" | "workflow";
  /** The harness its revision names (run.harness): a trigger's message to a run on a plan-billed recipe is refused
   *  (trigger-targets.ts). Absent only where a caller builds a moment by hand. */
  readonly harness?: string;
  /** The provider of the model login its host supplies (run.modelLogin): what brings the run back to a claim waits while a
   *  runner that can't read its launch is there (runner/presence.ts refuseTurnWhileEarlierRunner). */
  readonly modelLogin?: HostLoginProvider;
  /** It works on a computer that exists already (run.existingComputer): waits for the same. */
  readonly existingComputer?: true;
  /** It has the workspace's whole disk: its turns wait for runners that mount it. */
  readonly wholeDisk?: true;
  /** This run can open a turn on command exit even with scheduled wakes off. */
  readonly commandSeconds?: number;
  /** Where an imported run came from (run.imported?.source); absent for a run started here. An imported run takes no act. */
  readonly importedSource?: string;
  /** A cancel is in flight (run.cancel), whether or not its end is written yet. */
  readonly cancelled: boolean;
  /** The run has reached a last state (statusOf: completed, failed or cancelled). */
  readonly terminal: boolean;
  /** Which last state, for the refusal's words (completed, failed or cancelled). */
  readonly terminalKind?: TerminalStatus;
  /** The run stands at a turn its model login stopped (end-evidence.ts loginStopOf), which a follow-up may name. */
  readonly loginStopped?: true;
  /** The run waits since its own model key's budget was spent (`pending` kind model_key_spent). */
  readonly keySpent?: true;
  /** Its host paused it, for this (host-pause.ts): it waits for its person, with no turn open. */
  readonly pausedFor?: PausedFor;
  /** What it waits for, in the order the run read picks its card, and the mark of this one wait: the same at every read, a
   *  new one once a person has answered and it waits again. Absent where it waits for nobody. */
  readonly waitsFor?: WaitsFor;
  /** The message "working" predicate: the run's turn is in flight (queued, working-working, or its agent waits on the
   *  person in its browser), so a message steers it or follows it, never answers. */
  readonly working: boolean;
  /** A message is written to it that no runner has taken or refused yet (RunView.messageSent). */
  readonly messageSent?: true;
  /** The run is held live between turns: an agentic run, not a pane, that a runner holds now (live) and reads working and
   *  idle (statusOf: every turn over, nothing waited on), and not finishing with a held computer, as a Codex run held for
   *  its attached client is. A message the caller names a steer (expect_mode steer, takesAs) is taken as its next turn in
   *  the same run, under its cap: by this claim, or by the run's next claim when this one is released without the run
   *  ending. It never opens the run
   *  again (reopens: false), so one the run ends before taking is refused. A run no runner holds now (released, live
   *  false) is not held and takes no steer, unless it paused with nothing to do (idle-pause.ts): a steer wakes that one. */
  readonly heldIdle?: boolean;
  /** The run waits on a person's answer to a question it asked (input_required and waiting on ask_person): a message
   *  answers it. */
  readonly awaitingAnswer: boolean;
  /** When the question it waits on was asked (`pending.asked_at`, kind question), while that question is what it waits
   *  on (no approval, cap or hand-back before it): what a message's `question_asked_at` is checked against. */
  readonly questionAskedAt?: string;
  /** The same time where this server can't read the run's words too, so its question is withheld: that it asks, and since
   *  when, is none of them. */
  readonly asksSince?: string;
  /** That question's words, as `pending` says them. */
  readonly questionWords?: string;
  readonly questions?: Question[];
  readonly ambiguousQuestion?: true;
  /** The run's harness takes a message mid-turn (pi and every workflow run): else a message to a working run follows the
   *  turn as a new one (follow_up), never a steer it cannot do. */
  readonly steers: boolean;
  /** The run's cap as it stands now (its launch cap folded with any raise rows), or undefined when it is uncapped. */
  readonly maxCostUsd?: number;
  /** A pane's current ceiling, if it has one. raiseCap also checks ceilings on raises still waiting for the runner. */
  readonly paneCeilingUsd?: number;
  /** The budgets that cap is split into, as they stand (RunViewMeta.limits), or undefined for a run started without. */
  readonly limits?: RunLimits;
  /** The run is paused at its cap with no raise written: a message is refused for the same room (raise the cap first).
   *  The pause's words, which the refusal carries; else undefined. */
  readonly pausedWords?: string;
  /** That pause is at what its turn may cost (pending.limit "turn"): a message opens it, and takes it as a follow-up. */
  readonly turnPaused?: true;
  /** The run is paused at its cap (pausedAt), a raise written and not taken yet too: raising the cap resumes it. */
  readonly paused: boolean;
  /** The cap park it stands at (its agentrun.budget entry's id, activePauseOf), when the store knows it: a raise's answer
   *  names the follow-up message the runner sends for it (raiseFollowUpId). */
  readonly pause?: string;
  /** The run has a live process now (a runner holds its claim): a raise's cap holds from its next step, not the one under
   *  way. */
  readonly live: boolean;
  /** A message that may not answer a person (a trigger's) is refused while the run waits on one, before anything else. */
  readonly waitsOnPerson: boolean;
  /** The tool call that waits for approval now, if any (waitingApproval): a person's message declines it. */
  readonly waitingApprovalId?: string;
  /** The tool calls this run has or had waiting for approval, by id (for the not-found refusal). */
  readonly approvalIds?: ReadonlySet<string>;
  /** Those of them its pin marks destructive: an allow of one needs confirm_destructive (runs-over-store.ts approve). */
  readonly destructiveIds?: ReadonlySet<string>;
  /** Each of them by the digest of the card this view shows (approval-card.ts): what an answer records it approved. */
  readonly approvalCards?: ReadonlyMap<string, string>;
  /** What is archived of it, when anything is: its agent, else the run itself. Archiving closes a run: it takes no message
   *  (runs-over-store.ts message). Absent when neither is. */
  readonly archived?: "run" | "agent";
  /** The approvals already answered, by call id, as the run view folds them (for the first-wins refusal and its words). */
  readonly answeredApprovals?: Readonly<Record<string, { readonly decision: ApprovalDecision; readonly ended?: true }>>;
}

/** The digest of approval `one`'s card as this view shows it (approval-card.ts); its arguments' JSON read back, or none. */
function cardDigestOf(one: Approval): string {
  let args: unknown;
  try {
    args = JSON.parse(one.args_json);
  } catch {
    args = one.args_json;
  }
  return approvalCardDigest(one.tool, args);
}

/** A run's live moment, using the same status as its view and whether a runner holds its claim now. */
export function momentOf(run: RunView, facts: RunFacts, live: boolean, canReadQuestion = true): RunMoment {
  const { status, state } = statusOf(run, facts);
  const terminal = isTerminalStatus(status);
  const waiting = waitingApproval(run);
  // The park stands until the runner takes a raise of it (`paused`, which a retry of the raise answers by), but a raise
  // written is the person's answer: no message is refused for that room, and nobody is waited on. A stopped run is as it was.
  // A message that opened the turn first owns its figure. A later raise increases only the run cap.
  const opened = run.answersSent?.turnOpened === true;
  const park = opened ? undefined : pausedAt(run) ?? run.pausedWords;
  const raised = run.answersSent?.raise === true && !stopped(run);
  const pausedWords = raised ? undefined : park;
  const answered = run.meta.approvals;
  // The question pending shows, in the order the run read picks its card (store-view.ts pending): only when nothing
  // before it (an approval, the cap, a hand-back) is what the run waits on.
  const asks = waiting === undefined && park === undefined && facts.browserAsk() === undefined && facts.computerAsk?.() === undefined;
  // One its host paused at its question waits for that answer still.
  const pausedAsking = stoppedTurn(run, { status, state }) && run.meta.paused_for === "question";
  const asked = ((status === "input_required" && state === "waiting") || pausedAsking) && asks ? pendingOf(run.rows, run.ofChild) : null;
  const question = canReadQuestion ? asked : null;
  const lastAsk = question?.kind === "question" ? meaningful(run.rows, run.ofChild) : undefined;
  return {
    id: run.id,
    agentId: run.agentId,
    kind: run.kind,
    harness: run.harness,
    ...(run.modelLogin ? { modelLogin: run.modelLogin } : {}),
    ...(run.existingComputer ? { existingComputer: true as const } : {}),
    ...(run.wholeDisk ? { wholeDisk: true as const } : {}),
    ...(run.imported ? { importedSource: run.imported.source } : {}),
    cancelled: run.cancel,
    terminal,
    ...(terminal ? { terminalKind: status } : {}),
    // The message "working" predicate (runs.ts message): queued, working-working, or its agent waits on the person in its
    // browser (mid-turn, the tool call waiting inside the turn).
    working: status === "queued" || (status === "working" && state === "working") || facts.browserAsk() !== undefined || facts.computerAsk?.() !== undefined,
    ...(run.messageSent ? { messageSent: true as const } : {}),
    heldIdle: run.kind === "agentic" && !run.pane && (live || run.idlePaused === true) && status === "working" && state === "idle" && !facts.holdFinishing?.(),
    awaitingAnswer: (status === "input_required" && state === "waiting") || pausedAsking,
    ...(asked?.kind === "question" ? { asksSince: asked.asked_at } : {}),
    ...(question?.kind === "question" ? { questionAskedAt: question.asked_at, questionWords: question.question } : {}),
    ...(question?.kind === "question" && question.questions ? { questions: question.questions } : {}),
    ...(question?.kind === "question" && run.rows.filter((event) => event.kind === "waiting" && event.timestamp === question.asked_at
      && (!lastAsk || event === lastAsk || !sameRound(event, lastAsk))).length > 1
      ? { ambiguousQuestion: true as const } : {}),
    // Whether its harness takes a message mid-turn (runs.ts steers): every workflow run, and an agentic run whose harness
    // steers (pi).
    steers: run.kind !== "agentic" || (builtinHarness(run.harness)?.steer ?? false),
    ...(run.meta.max_cost_usd !== undefined ? { maxCostUsd: run.meta.max_cost_usd } : {}),
    ...(run.meta.limits !== undefined ? { limits: run.meta.limits } : {}),
    ...(pausedWords !== undefined ? { pausedWords } : {}),
    ...(pausedWords !== undefined && run.turnPaused ? { turnPaused: true as const } : {}),
    paused: park !== undefined,
    ...(park !== undefined && run.pause !== undefined ? { pause: run.pause } : {}),
    live,
    // Whether it waits on a person (runs.ts waitsOnPerson): a parked approval, a pause at its cap (read through a message
    // counted but not shown), or a question its turn ended on.
    waitsOnPerson: run.kind === "agentic" && (waiting !== undefined || (!raised && !opened && pausedAt(run, { inFlight: false }) !== undefined) || (status === "input_required" && state === "waiting")),
    ...(waiting ? { waitingApprovalId: waiting.id } : {}),
    ...(run.approvals ? { approvalIds: new Set(run.approvals.keys()), destructiveIds: new Set([...run.approvals.values()].filter((one) => one.destructive).map((one) => one.id)), approvalCards: new Map([...run.approvals.values()].map((one) => [one.id, cardDigestOf(one)])) } : {}),
    ...(answered ? { answeredApprovals: Object.fromEntries(Object.entries(answered).map(([id, a]) => [id, { decision: a.decision, ...(a.ended ? { ended: true as const } : {}) }])) } : {}),
  };
}

// --- What a run serves of its error, its review and its handed sign-in: the redaction choke point, as pure functions over
// the run's refused values and (for a run read from its row alone) the sign-in reads injected as `signIns`. The server
// passes its own serverSecrets and signIns; the store-backed view passes the same. summaryOfRow is the ONE summary choke
// point: a run whose summary holds a handed pointer serves it cut, and an unreadable handed hash withholds it (rowShown). ---

/** An ended run's words, withheld while this server can't read the sign-in it was handed (load). */
export const WITHHELD_SIGN_IN = "This server can't read the run's browser sign-in (its seal key changed or is missing, or the sign-in is damaged), so nothing the run said is shown.";
/** Why a run is refused at its claim: the browser sign-in it was handed can't be read here (the seal key changed or is
 *  missing, or the sign-in is damaged). */
export const UNREADABLE_SIGN_IN = "This server can't read the run's browser sign-in (its seal key changed or is missing, or the sign-in is damaged): the run was stopped, so nothing it says can show it.";

/** A withheld run's title: a short line that fits the title's length and holds nothing the run said, so a title that
 *  repeats the handed sign-in is never served when this server can't cut it. The full sentence stays in the run's error
 *  and review. */
export const WITHHELD_TITLE = "Withheld: a sign-in this run used can't be read";

/** What a `sign_in_handed` the server did not write (anything but a non-empty array of SHA-256 hashes: a `true` or one
 *  hash an older build wrote, or a damaged value) reads as: some pointer was handed, which one is not known, so the run is
 *  hidden or withheld, never served uncut, and forget waits for it while it goes. */
export const MALFORMED = "malformed";
export type Handed = string[] | typeof MALFORMED;

/** A run's `sign_in_handed` as read from its stored row: undefined when absent (never handed one); the hashes it names;
 *  MALFORMED for any other value. */
export function handedMark(value: unknown): Handed | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length && value.every((hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) return [...new Set(value as string[])];
  return MALFORMED;
}

/** A run's redactor (decision-rows.ts, tool previews): redacted over its refused values. */
export const redactorOf = (values: string[]) => (text: string) => redacted(text, values);
/** What serve shows of a run's error text, for every run kind: no held secret (redacted, key-refusal.ts' one rule) and
 *  no loopback address. */
export const shownOf = (values: string[]) => (text: string) => withoutLoopback(redacted(text, values));
/** A run's error as its view and the run lists serve it: its message, and its detail strings, in `shown`'s terms. */
export const servedRunErrorWith = <E extends { message: string; details?: unknown }>(shown: (text: string) => string, error: E): E => ({ ...error, message: shown(error.message), ...(error.details !== undefined ? { details: cutStrings(error.details, shown) } : {}) });
/** A run's review as its view serves it: its reason (an escalation's own words) in `shown`'s terms, or withheld as its
 *  other words are while the run is hidden (`unshown`), as a list row read from disk withholds it. */
export const servedReviewWith = <R extends { reason: string; kind?: string | null; node?: string | null }>(shown: (text: string) => string, unshown: boolean | undefined, review: R | null): R | null =>
  review && {
    ...review,
    // Every word of it is the run's (its escalate node's kind and label, as the workflow wrote them): cut as the reason is,
    // and withheld with it.
    ...("kind" in review ? { kind: unshown || review.kind == null ? null : shown(review.kind) } : {}),
    ...("node" in review ? { node: unshown || review.node == null ? null : shown(review.node) } : {}),
    reason: unshown ? WITHHELD_SIGN_IN : shown(review.reason),
  } as R;

/** The pointers a run was handed, read back to cut them (sign-ins-store.ts peek and forgotten), by its `sign_in_handed`: none
 *  for a run with no mark (it was never handed one); else, for each hash it names, the live or forgotten pointer whose
 *  SHA-256 it is. `unreadable` when what it was handed can't be read back here: a MALFORMED mark, no vendor browser kept
 *  beside the mark, the sign-ins file can't be read, or any of its hashes matches no pointer that opens (one under another
 *  seal key or none, one forgotten and dropped past MAX_FORGOTTEN, the sign-ins file gone). Fails closed: a marked run is
 *  cut of every pointer it was handed, or withheld, never served uncut. Read anew at each call, so a run's own view,
 *  withheld while its key was missing, is shown once it opens. A run list keeps each row as it was built (store-view.ts
 *  listingOverStore): it may show words cut earlier, while the pointer could be read, and a row built again while it
 *  can't be read is withheld. */
export async function handedPointers(signIns: SignInReader | undefined, agentId: string, browser: string | undefined, handed: Handed | undefined): Promise<{ refs: string[] } | "unreadable"> {
  if (handed === undefined) return { refs: [] };
  if (handed === MALFORMED || !signIns || !browser) return "unreadable";
  const live = await signIns.peek(agentId, browser).catch(() => "unreadable" as const);
  const gone = await signIns.forgotten(agentId, browser).catch(() => "unreadable" as const);
  if (gone === "unreadable") return "unreadable";
  const kept = [...(typeof live === "object" ? [live.ref] : []), ...gone.refs];
  const refs = handed.map((hash) => kept.find((ref) => pointerHash(ref) === hash));
  return refs.every((ref) => ref !== undefined) ? { refs: refs as string[] } : "unreadable";
}

/** shown() for a run this server holds no Run for (an ended one a list reads from its row and journal alone): cut of
 *  every secret this server never shows (serverSecrets) and of what the run was handed of its agent's sign-in
 *  (handedPointers); `withheld` when that can't be read back here, as a load would hide the run. `browser` and `handed`
 *  come from the run's record (its plane's vendor browser and its `sign_in_handed` mark); `damaged` when the record was
 *  there but unreadable, so what it was handed went with it. This is the summary choke point. */
export async function rowShown(deps: { serverSecrets: () => string[]; signIns: SignInReader | undefined }, agentId: string, browser: string | undefined, handed: Handed | undefined, damaged = false): Promise<((text: string) => string) | "withheld"> {
  if (damaged) return "withheld";
  const pointers = await handedPointers(deps.signIns, agentId, browser, handed);
  if (pointers === "unreadable") return "withheld";
  const values = [...deps.serverSecrets(), ...pointers.refs.filter((ref) => ref.length >= MIN_SECRET)];
  return (text) => withoutLoopback(redacted(text, values));
}

/** A call that waited for approval and was declined, once its outcome shows below its approval: its own rows (the call's,
 *  its result's) say only that it was held. A client folds them into the call's step, at the call's place above the
 *  approval row. (One allowed reads as any call that ran, once it ran.) */
export const HELD = "Held for your approval";
/** At most this many code points of a person's note on a row's summary; the record keeps it whole. */
export const NOTE_CHARS = 200;
/** `text` cut to `max` code points, an ellipsis last when cut: a pair of surrogates is never halved. */
export const clipPoints = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : text;
};
/** A person's note as a row's summary shows it: redacted whole with the run's redactor (`redact`), its links' query values
 *  elided (scrubUrls), its first non-empty line, cut to NOTE_CHARS code points. None for an empty note. */
export function noteShown(note: string | undefined, redact: (text: string) => string): string | undefined {
  if (!note?.trim()) return undefined;
  const line = scrubUrls(redact(note)).split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  return line ? clipPoints(line, NOTE_CHARS) : undefined;
}
/** How an allowed call ended: whether it failed by itself, or "interrupted", cut off before it ended (its result row's
 *  `interrupted` mark), which is neither a failure nor a result that went to the agent. */
type CallEnd = boolean | "interrupted";
const endedAs = (end: CallEnd): string => (end === "interrupted" ? ", and was interrupted" : end ? ", and failed" : "");
/** What came of an approval, as its outcome row's summary says it. A deny: "You declined <tool>: <note>" (one colon), or
 *  "You declined <tool>." with none; a declining message adds nothing (it shows as the person's own row). An allow: that it
 *  ran and where its result went, or that it failed or was interrupted (`failed`, CallEnd); a note sent with an allow is
 *  shown nowhere, as on main. */
export function outcomeSays(tool: string, answer: { decision: string; by?: string; note?: string; superseded?: { decision: string } }, failed: CallEnd, redact: (text: string) => string): string {
  if (answer.decision === "deny") {
    if (answer.by === "setting") return `AgentRun: ${deniedSince(tool, answer)}`;
    if (answer.by === "message") return `AgentRun: Your message declined ${tool}.`;
    const note = noteShown(answer.note, redact);
    return note ? `AgentRun: You declined ${tool}: ${note}` : `AgentRun: You declined ${tool}.`;
  }
  const ran = answer.by === "setting" ? "ran, as its setting allows it" : "ran once you allowed it";
  return `AgentRun: ${tool} ${ran}${endedAs(failed) || "; its result went to the agent"}`;
}
/** What a person reads when they open the outcome row: the outcome, then the call's result (`rest`), or the refusal's words.
 *  An empty result says so: "Its result: (no output)", never "Its result:" and nothing; an interrupted call's with none
 *  ends at "was interrupted.". */
export function outcomeShows(tool: string, answer: { decision: string; by?: string; superseded?: { decision: string } }, rest: string, failed: CallEnd): string {
  if (answer.decision === "deny") return `${answer.by === "setting" ? `${deniedSince(tool, answer)}.` : answer.by === "message" ? `Your message declined ${tool}.` : `You declined ${tool}.`}${rest.trim() ? `\n${rest.trim()}` : ""}`;
  const head = `${tool} ${answer.by === "setting" ? "ran, as its setting allows it" : "ran once you allowed it"}${endedAs(failed)}.`;
  if (rest.trim()) return `${head} Its result:\n${rest}`;
  return failed === "interrupted" ? head : `${head} Its result: (no output)`;
}

/** A call refused by a deny its tool's setting gained while it waited (runner/loop/approval-answers.ts deniedBySetting), as its outcome
 *  says it: that the person allowed it first, when they did (the allow the deny overrode). */
const deniedSince = (tool: string, answer: { superseded?: { decision: string } }): string =>
  answer.superseded?.decision === "allow" ? `You allowed ${tool}, but it is now set to deny on this server, so it was not run` : `${tool} was not run: it is now set to deny on this server`;
/** The own rows of a call refused so. */
const DENIED_SINCE = "Not run: its tool is now set to deny on this server";
/** How an allowed call came to run, as its own result row says it beside its outcome. */
const ranAs = (answer: { by?: string }): string => (answer.by === "setting" ? "ran, as its setting allows it" : "ran once you allowed it");

/** A call's own rows (its call's, its result's) before its outcome shows: what came of the approval so far. */
function callSays(answer: ApprovalAnswer | undefined): string {
  if (!answer) return "Not run yet: it waits for your approval";
  if (answer.decision === "canceled") return "Not run: the run was cancelled while it waited";
  if (answer.decision === "withdrawn") return answer.ended ? ENDED_WHILE_WAITING : STOPPED_WHILE_WAITING;
  return "Allowed: it runs now";
}
/** A row without the `refused` mark: it says a call was refused before it ran, so only that call's own tool_result row has it;
 *  the approval, message and outcome rows made from a result keep their own status. */
const unrefused = (row: TimelineEvent): TimelineEvent => {
  const { refused: _refused, ...rest } = row;
  return rest;
};
/** A row made from a call's own row for its approval or for what came of it: without the `refused` mark (unrefused) or
 *  the `interrupted` one, without the mark that its preview is a description, for it has a preview of its own, and without the computer calls the call made, which are its own result row's alone, as a call
 *  that never waited has them (a sum over rows counts each once). */
const madeFrom = (row: TimelineEvent): TimelineEvent => {
  const { computer_calls: _calls, computer_calls_dropped: _dropped, tool_result_cut: _cut, wake: _wake, interrupted: _interrupted, tool_input_described: _described, ...rest } = unrefused(row);
  return rest;
};
/** A synthesized row's id: the approval's own, so a pass over rows this function gave drops and remakes it. */
const approvalRowId = (callId: string) => `approval:${callId}`;

/** The rows of a run whose calls waited for approval, as the runner writes it (store-view.ts): the gate's ask
 *  (agentrun.ask, `asks`) and the person's answer (agentrun.answer, `answers`) are journal entries, and an allowed call runs
 *  in place, so its result row is its real result; a denied one's is the refusal. Each such call reads in order: its call,
 *  then the approval row at the ask's time (above the rows written while it waited), then its result, then, once there
 *  is one, the outcome row (before a result is in, any outcome follows its own rows); its own rows say only that it was
 *  held once the outcome shows below, and before that what came of the approval so far. Arguments and notes go through `redact`, the
 *  run's redactor, before any cut. The rows this function makes are dropped first, so a pass over its own output gives the
 *  same rows. */
export function withApprovalRows(rows: readonly TimelineEvent[], asks: ReadonlyMap<string, Approval>, answers: Readonly<Record<string, ApprovalAnswer>>, redact: (text: string) => string): TimelineEvent[] {
  if (!asks.size) return [...rows];
  const given = rows.filter((row) => !row.id.startsWith("approval:"));
  const byCall = new Map([...asks.values()].map((approval) => [approval.call_id, approval]));
  const owns = (row: TimelineEvent) => (row.kind === "tool_use" || row.kind === "tool_result") && !!row.tool_use_id && byCall.has(row.tool_use_id);
  const lastOf = new Map<string, string>();
  for (const row of given) if (owns(row)) lastOf.set(row.tool_use_id!, row.id);
  // The call's own row the approval row goes below: its call's (the last of its rows that is not its result).
  const callOf = new Map<string, string>();
  for (const row of given) if (owns(row) && row.kind !== "tool_result") callOf.set(row.tool_use_id!, row.id);
  // The result rows of the calls that waited: a Saved row read from such a call's write (pi's `<result>:saved:<n>`) says
  // a file was written that the park never wrote; an allowed call's file is its outcome row's to say, as on main.
  const waitedResults = new Set(given.filter((row) => row.kind === "tool_result" && owns(row)).map((row) => row.id));
  return given.flatMap((row) => {
    const savedBy = row.kind === "phase" ? /^(.*):saved:\d+$/.exec(row.id)?.[1] : undefined;
    if (savedBy !== undefined && waitedResults.has(savedBy)) return [];
    if (!owns(row)) return [row];
    const approval = byCall.get(row.tool_use_id!)!;
    const answer = answers[approval.id];
    const result = given.find((other) => other.kind === "tool_result" && other.tool_use_id === approval.call_id);
    // The outcome shows once there is one: a deny's at once, an allow's when its call's result is in.
    const ran = answer?.decision === "allow" && result !== undefined;
    const outcome = answer?.decision === "deny" || ran;
    // An allowed call that ran reads as any call (its summary, its status), its result row saying too how it came to run;
    // one a deny set since refused says so, one a stop cut reads as cut; any other only that it was held, or what came of
    // its approval so far.
    // Said once: a pass over its own output keeps the words it added.
    const said = ran ? `(${ranAs(answer!)})` : "";
    // A person's stop or cancel withdraws the allow of a call it cuts: that call had begun, so it reads as any cut call. One
    // the stop came before has a refusal for its result, and reads as not run.
    const cut = withdrawn(answer) && answer!.superseded?.decision === "allow" && result?.interrupted === true;
    const own: TimelineEvent = ran ? (row.kind === "tool_result" && !row.summary?.endsWith(said) ? { ...row, summary: row.summary ? `${row.summary} ${said}` : said } : row)
      : cut ? row
      : answer?.decision === "deny" && answer.by === "setting" ? { ...row, summary: DENIED_SINCE }
      : { ...row, summary: outcome ? HELD : callSays(answer), tool_status: null };
    // The approval row sits right below the call's own row, as the ask came at the call: above what came while it waited
    // (a park's keep, a resume's computer ready again) and above its result. A call with only its result row has it above
    // that. The outcome rows go below its last own row.
    const call = callOf.get(approval.call_id);
    const askHere = row.id === (call ?? result?.id);
    const last = lastOf.get(approval.call_id) === row.id;
    if (!askHere && !last) return [own];
    const args = shownArgs(approval, redact);
    // An ACP agent's call reads as what it does (its command or title), not as the gate's JSON around the agent's input.
    const acp = acpCallWords(approval.tool, approval.args_json);
    const words = acp === undefined ? args : previewOf(redact(acp));
    // A served row keeps the place it was first served at (rows.ts). The approval row is served while the call waits, below
    // its call's row, where it stays once the result is in, so it keeps its id. The call's result comes in after the
    // answer (the park writes none), so the outcome rows take a new id once it is there: served anew below the result, as
    // a person reads it.
    const at = result ? `${approvalRowId(approval.call_id)}:after` : approvalRowId(approval.call_id);
    const head = !answer ? "Waiting for your approval" : answer.decision === "canceled" ? "Withdrawn when the run was cancelled" : answer.decision === "withdrawn" ? (answer.ended ? "Withdrawn when the run ended" : "Withdrawn when the run was stopped") : answer.by === "message" ? "Declined by your message" : answer.by === "setting" ? (answer.decision === "deny" ? "Denied by the tool's setting on this server" : "Allowed by the tool's setting") : "Asked your approval";
    // Its time is the ask's (the gate's requestedAt), never the row it was made from.
    const when = approval.requested_at ? { timestamp: approval.requested_at, created_at: approval.requested_at } : {};
    const asked: TimelineEvent = { ...madeFrom(row), ...when, id: approvalRowId(approval.call_id), kind: APPROVAL_ROW as TimelineEvent["kind"], summary: `${head}: ${approval.tool} ${clip(words, 400)}`, text: words, tool_name: approval.tool, tool_status: null, tool_input_preview: clip(args, 500), tool_result_preview: null, tool_result_size_bytes: null };
    const placed = !askHere ? [own] : row.id === call ? [own, asked] : [asked, own];
    if (!last || !outcome) return placed;
    // An interrupted call is told by its result row's mark, whatever its status (null on one the run's end closed).
    const failed: CallEnd = answer!.decision === "allow" && (result?.interrupted ? "interrupted" : result?.tool_status === "failed");
    // The result's words: a tool_result row keeps them as its preview (the renderer's, redacted and cut), its text empty.
    const told: TimelineEvent = { ...madeFrom(result ?? row), id: `${at}:outcome`, kind: "phase", origin: "server", summary: outcomeSays(approval.tool, answer!, failed, redact), text: outcomeShows(approval.tool, answer!, redact(result?.text || result?.tool_result_preview || ""), failed), tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null } as TimelineEvent;
    // A person's message that declined the call (runs-over-store.ts message: a deny carrying their words) is theirs as any
    // message is: its own row, between the approval and what came of it, as main's declineBy kept it.
    if (answer!.decision === "deny" && answer!.by === "message" && answer!.note) {
      const words = redact(answer!.note);
      const { origin: _origin, ...base } = madeFrom(result ?? row);
      const theirs: TimelineEvent = { ...base, id: `${at}:message`, kind: "user_message", summary: clip(`You: ${words.split("\n", 1)[0]}`, 500), text: words, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null };
      return [...placed, theirs, told];
    }
    return [...placed, told];
  });
}
