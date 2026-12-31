// The reads the server made from a run's own database, now from A's journal (store.readJournal): a run's entries in log
// order, its timeline (the renderer unchanged), and what was said to it (its hearing). The old path read each run's
// its own database file ("SELECT record FROM entries ORDER BY id") and fed the same pure renderer; these read the one store instead.
// The renderer and the hearing keep their words; only where the entries come from changes.
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { visitRows } from "../rows.js";
import type { Context } from "@earendil-works/chord/context";
import type { EntryLike, SideSpend, TimelineEvent, TimelineOptions } from "../timeline/index.js";
import { CALL_ENDED_WITH_RUN, CALL_INTERRUPTED, CALL_REFUSED, CALL_RESULT_CHARS, CALL_STOPPED, CAPS, endedOnTurnEndingTool, FEEDBACK_SUFFIX, isFeedbackRow, isMessageRow, MODEL_REQUEST_UNSENT, questionAsked, resultCut, timelineOfYielding, TOOL_COST, toolCallWords, usageWords } from "../timeline/index.js";
import { KERNEL_RECORDS } from "@parcha/agentrun-kernel/kernel";
import { boundKey } from "@parcha/agentrun-kernel/process";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { wireName } from "../catalog.js";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { Hearing } from "../heard.js";
import { heldNumber, redactedAnswer, redactionWindow } from "../key-refusal.js";
import { coveredEdges, edgesIn } from "../runner/redact.js";
import { MIN_SECRET } from "../redact/secrets.js";
import { type HeldApart, heldApart, type MadeAt } from "../token-made.js";
import { askedWhether, readChars, type RowCutAsk, rowCutRead } from "../row-cut.js";
import { cutRowsOffLoop, inlineRoom, ROW_CUT_INLINE_CHARS } from "../row-cut-pool.js";
import { LEARNED_NODES_MAX, learnedCallEntries } from "../learned-nodes.js";
import { type ComputerCallRecord, computerCallsOf, shownName } from "../computer-calls.js";
import { labelled, type Reflect, reflects } from "../reflect-range.js";
import { reflectRanges } from "../runner/end-of-run.js";
import { journalEntries, journalRecords, recordOf } from "../runner/journal-reader.js";
import { joinedAnswers } from "../runner/output-continuation.js";
import { type ChildData, endedAnswer, KINDS } from "../runner/journal-kinds.js";
import { bookedSpend, cliModelWorked, costIsBooked, costWordsOf, extraBatchItems, openRequestsOf, withoutOpenRequests } from "../runner/metrics.js";
import type { JournalReadOptions, RunRow, Store } from "../store/store.js";
import { LIGHT_STRING_KEEP, lightKeepOf } from "../store/journal/light-record.js";
import { costOfRun } from "./runs.js";
import { mcpNameOf, mcpToolName } from "../tool-names.js";
import { withTooLongWords } from "../too-long.js";
import { STOPPED_BEFORE_FINISHED } from "../refusal-words.js";
import { Turns } from "../turns.js";
import { ByteLru } from "../byte-lru.js";
import { PANE_STATE, ROLLOUT } from "../runner/pane-rollout.js";
import { forgetPaneTranscripts, paneStoresAhead, withPaneTranscripts } from "./pane-transcript.js";
import { mediaJobsOf, mediaShaped, withMediaJobs } from "./media-jobs.js";

/** How a reader that never needs a call's input whole and cuts no held value from what it reads (a run's spend: it reads
 *  no input at all) reads a run's journal (Store.readJournal): light, each long string of a call's input read as its two
 *  ends, LIGHT_STRING_KEEP bytes each (store/journal/light-record.ts). A reader that cuts held values reads by
 *  lightJournalOf instead. So a GET of a run whose tools wrote big files reads in time that follows its calls, not the
 *  bytes they wrote. One object, so a read-ahead keys the reads it makes and the build's alike. */
export const LIGHT_JOURNAL: JournalReadOptions = { light: true, keep: LIGHT_STRING_KEEP, withoutState: true };

/** How any other reader on the server reads a run's journal: every record as written, but for the state its harness keeps
 *  to go on from, which stays in the database (store/journal/state-record.ts). A reader that resumes the run never does. */
export const SERVED_JOURNAL: JournalReadOptions = { withoutState: true };

/** How a reader that cuts `values` from what it shows (a run's view, by the run's cut: run-cut.ts runCutValues) and never
 *  shows a call's input whole reads a run's journal: light, each end of a long string of a call's input sized for the
 *  longest of `values` (lightKeepOf), so each end holds whole every value a whole read would cut there. SERVED_JOURNAL (no
 *  string cut) when the cut can't be read or holds no value. */
export function lightJournalOf(cut: { readonly values: readonly string[] } | "unreadable"): JournalReadOptions {
  const keep = cut === "unreadable" ? undefined : lightKeepOf(cut.values);
  return keep === undefined ? SERVED_JOURNAL : { light: true, keep, withoutState: true };
}

/** A run's entries from the one store, in log order (by id across every conversation), as the old "SELECT record FROM
 *  entries ORDER BY id" read them for a settled run. A run with no journal reads as none. `options`: Store.readJournal's
 *  (LIGHT_JOURNAL for a reader that needs no call's input whole and cuts no held value). */
export async function runEntries(store: Store, runId: string, context: Context, options?: JournalReadOptions): Promise<EntryLike[]> {
  return inLogOrder(await journalEntries(store.readJournal(runId, options ?? SERVED_JOURNAL), context));
}

/** `entries` (a journal read's, conversation by conversation) in log order: by id across every conversation. */
export const inLogOrder = (entries: readonly unknown[]): EntryLike[] => (entries as EntryLike[]).slice().sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0));

/** Where a run's end-of-run turn is in its journal, as the server's Reflect names it for labelled(): its newest round's
 *  `after`, the entry before its input, and `until`, the run's end entry once written; `earlier`, each earlier round's (a
 *  follow-up opened the run again after it). Undefined for a run that asked none. */
export async function runReflect(store: Store, runId: string, context: Context): Promise<Pick<Reflect, "after" | "until" | "earlier"> | undefined> {
  return reflectOf(await journalRecords(store.readJournal(runId, SERVED_JOURNAL), context));
}

type Records = Awaited<ReturnType<typeof journalRecords>>;

/** runReflect over records already read. */
export function reflectOf(records: Pick<Records, "entries" | "submissions">): Pick<Reflect, "after" | "until" | "earlier"> | undefined {
  const ranges = reflectRanges(records.submissions ?? [], records.entries);
  const newest = ranges.at(-1);
  if (newest === undefined) return undefined;
  const earlier = ranges.slice(0, -1).flatMap(({ from, until }) => (until === undefined ? [] : [{ after: from - 1, until }]));
  return { after: newest.from - 1, ...(newest.until !== undefined ? { until: newest.until } : {}), ...(earlier.length ? { earlier } : {}) };
}

/** A run's sub-agents a CLI harness started itself, by the harness's id for each: the entries that say its start and its
 *  newest facts, and the last thing it said since its newest work began (`since`). */
type Child = { first: EntryLike; last: EntryLike; facts: ChildData; said: string; since: EntryLike };
export function childrenOf(entries: readonly EntryLike[]): Map<string, Child> {
  const children = new Map<string, Child>();
  for (const entry of entries) {
    if (entry.kind !== KINDS.child) continue;
    const facts = entry.data as ChildData;
    const before = children.get(facts.id);
    children.set(facts.id, { first: before?.first ?? entry, last: entry, facts, said: "", since: facts.state === "running" && before?.facts.state !== "running" ? entry : before?.since ?? entry });
  }
  const at = new Map([...children.values()].map((child) => [child.facts.conversation, child]));
  if (at.size) for (const entry of entries) {
    const child = entry.kind === KINDS.message ? at.get(entry.conversationId ?? 0) : undefined;
    if (child && (entry.id ?? 0) >= (child.since.id ?? 0)) child.said = String((entry.data as { text?: unknown }).text ?? "");
  }
  return children;
}

/** Whether a row is of a sub-agent a CLI harness started itself: its call, its rest, or a row of its own conversation. */
export function childRow(entries: readonly EntryLike[]): (row: TimelineEvent) => boolean {
  const children = childrenOf(entries);
  const conversations = new Set([...children.values()].map((child) => child.facts.conversation));
  return (row) => children.has(row.tool_use_id ?? "") || conversations.has(row.conversation_id ?? 0);
}

/** A sub-agent's record as pi's own `subagent` call is kept, on the conversation of the one that started it: a call under
 *  the sub-agent's id, whose result is its last words once it rests (an error when its work failed), or that it was cut off. */
function childShaped(entry: EntryLike, { first, last, facts, said }: Child, children: ReadonlyMap<string, Child>): EntryLike[] {
  const { id, title, model, effort, state, failed, conversation, stopped } = facts;
  const on = { ...entry, conversationId: (facts.parent && children.get(facts.parent)?.facts.conversation) || entry.conversationId! };
  const at = (entry.data as ChildData).at;
  const timestamp = at === undefined ? {} : { timestamp: at };
  const call = { ...on, kind: "pi.assistant", recordedCall: true as const, spawns: conversation, model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id, name: "subagent", arguments: { task: title ?? id, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } }], ...timestamp }] };
  const result = { ...on, ...(entry === first ? { id: undefined } : {}), kind: "pi.tool-result", spawns: conversation, model: [{ role: "tool", toolCallId: id, content: state === "idle" ? said || (failed ? "It ended before it answered." : "") : stopped ? STOPPED_BEFORE_FINISHED : endedAnswer("", { status: "interrupted" }).text, details: state === "idle" ? { conversationId: conversation } : { [CALL_INTERRUPTED]: true, ...(stopped ? { [CALL_STOPPED]: true } : {}) }, ...(state !== "idle" || failed ? { isError: true } : {}), ...timestamp }] };
  return [...(entry === first ? [call] : []), ...(entry === last && state !== "running" ? [result] : [])];
}

/** The CLI record (a harness whose own records are resume log only, record "loop": runner/loop/cli-record.ts openCliRecord) as the
 *  pi-shaped entries the timeline renderer reads: a model message is an assistant turn, a person message a user turn, and a
 *  tool call its assistant tool-call and its result. So a claude-agent / codex / opencode run reads the same rows, words
 *  and final answer as a pi run of the same conversation. A run's own pi entries and its end-of-run turn (already model
 *  shaped) pass through unchanged, so a pi run is untouched. */
export function piShaped(entries: readonly EntryLike[]): EntryLike[] {
  // The bridge commits the bound in the session conversation, separately from the loop's call end.
  // Step ids are local to a session. The visible record identifies calls across the run by call id.
  const starts = new Map<string, string>();
  const cuts = new Map<string, unknown>();
  const nested = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === KINDS.callStart) {
      // A script receives these results itself, including Codex calls with no slash in their id.
      const call = entry.data as { parent?: string; callId?: string } | undefined;
      if (call?.parent && call.callId) nested.add(call.callId);
    }
    if (entry.kind !== KERNEL_RECORDS.start && entry.kind !== KERNEL_RECORDS.end) continue;
    const data = entry.data as { stepId?: string; name?: string; key?: string; status?: string; output?: unknown } | undefined;
    if (!data?.stepId) continue;
    const step = entry.conversationId + ":" + data.stepId;
    if (entry.kind === KERNEL_RECORDS.start && data.name === "bound" && data.key) starts.set(step, data.key);
    if (entry.kind === KERNEL_RECORDS.end && data.status === "completed") {
      const key = starts.get(step);
      if (key) cuts.set(key, data.output);
    }
  }
  const children = childrenOf(entries);
  return entries.flatMap((entry) => {
    const data = (entry.data ?? {}) as Record<string, unknown>;
    if (entry.kind === KINDS.child) return childShaped(entry, children.get((entry.data as ChildData).id)!, children);
    // When the record's entry was written (`at`), as pi's own message carries its timestamp: the Timeline dates the row by it.
    const timestamp = typeof data.at === "number" ? { timestamp: data.at } : {};
    if (entry.kind === KINDS.message) {
      const text = typeof data.text === "string" ? data.text : "";
      // The person's message, and one they steered into a turn in flight (claude-agent's), as pi writes both: a user turn.
      if (data.role === "person" || data.role === "steer") return { ...entry, kind: "pi.user", model: [{ role: "user", content: text, ...timestamp }] };
      // A model turn's text; its stop reason is the answer's (a cut at the output limit reads "length", as pi's does).
      const stopReason = data.stopReason === "length" ? "length" : "stop";
      return { ...entry, kind: "pi.assistant", model: [{ role: "assistant", stopReason, content: [{ type: "text", text }], ...(typeof data.outputTokens === "number" ? { usage: { output: data.outputTokens } } : {}), ...timestamp }] };
    }
    // The end-of-run turn's answer, as the CLI record keeps it (runner/loop/cli-record.ts answered): a model turn that ended, so the
    // timeline shows it as pi's end-of-run turn shows its own (labelled then marks it the learning's).
    if (entry.kind === KINDS.endOfRunTurn && data.role === "model") {
      const text = typeof data.text === "string" ? data.text : "";
      return { ...entry, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }] };
    }
    // A call: shown as a model's call, never counted as a model request (the booking counts those: bookedUsage).
    if (entry.kind === KINDS.callStart) {
      return { ...entry, kind: "pi.assistant", recordedCall: true, ...(typeof data.request === "number" ? { recordedRound: data.request } : {}), ...(typeof data.parent === "string" ? { parentCall: data.parent } : {}), model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: String(data.callId ?? ""), name: String(data.tool ?? "tool"), arguments: data.input ?? {} }], ...timestamp }] };
    }
    if (entry.kind === KINDS.callEnd) {
      // A call that did not finish done is an error result, as a failed pi tool call is; its output is the result's text. One
      // a crash cut, written with no output, reads in the words its model was given (endedAnswer: the kernel's interrupted
      // text), as pi's own interrupted result does, never an empty failure.
      const failed = data.status !== undefined && data.status !== "done";
      const content = data.output === undefined && data.status === "interrupted" ? (data.stopped === true ? STOPPED_BEFORE_FINISHED : endedAnswer("", { status: "interrupted" }).text) : (data.output ?? "");
      // One refused before it ran (its gate's deny, a person's, an approval the run ended without) carries pi's refusal
      // mark, so its rows read refused, as pi's do, never as a call that ran and failed.
      const refused = data.status === "refused" ? { details: { [CALL_REFUSED]: true } } : {};
      // One the run's end closed, nothing having ended it (`withRun`), carries that mark: it reads interrupted with no
      // outcome, never as a call that failed.
      // Any other cut off before it ended (a stop while it ran, a crash) carries its own: failed, and by no fault of its own.
      const cut = data.status === "interrupted" ? { details: { [data.withRun === true ? CALL_ENDED_WITH_RUN : CALL_INTERRUPTED]: true, ...(data.stopped === true ? { [CALL_STOPPED]: true } : {}) } } : {};
      const callId = String(data.callId ?? "");
      const lengths = !nested.has(callId) && !callId.includes("/") && resultCut(cuts.get(boundKey(callId)));
      return { ...entry, kind: "pi.tool-result", model: [{ role: "tool", toolCallId: callId, content, ...(lengths ? { details: { agentrunResultCut: lengths } } : {}), ...(failed ? { isError: true } : {}), ...refused, ...cut, ...timestamp }] };
    }
    return entry;
  });
}

/** The paid tool charges a run booked, read back from its paid-tools session (the kernel cap's TOOL_SESSION) as the
 *  TOOL_COST entries the timeline renders, which the file-backed path had on the run's root (the paid-call ledger). Each
 *  paid request's runner.request names its tool (its model "paid:<name>") and the call it ran under (`call`, written by the
 *  cap so the view puts the charge under that call); its runner.turn carries the cost: a charge at what it charged, $0
 *  included, or of an unknown amount when it says none (null), as main's TOOL_COST renders it. Not metered (main's
 *  TOOL_UNMETERED) is a tool with no price set, which books no paid record on the runner, so none is read here. A hold
 *  given back unused shows nothing. Each charge is placed right after its call's result, joined by `call`, as the ledger
 *  wrote it there. A run with no paid-tools session reads unchanged. */
export function withPaidCosts(entries: readonly EntryLike[]): EntryLike[] {
  const session = entries.find((e) => e.kind === KINDS.sessionKey && (e.data as { key?: unknown } | undefined)?.key === TOOL_SESSION);
  const conv = session ? (session.data as { conversation?: unknown }).conversation : undefined;
  if (typeof conv !== "number") return [...entries];
  // Each paid request's tool and the call it ran under, by its turn; then each turn's cost, paired by turn.
  // Its tool: the one the request names (`tool`: a browser step's "browser", which the renderer folds into its call's row
  // with its session `tag`, as main's browser charge), else its paid name.
  const named = new Map<number, { tool: string; own?: true; call?: string; chargedBy?: string; tag?: string }>();
  for (const e of entries) {
    if (e.conversationId !== conv || e.kind !== RUNNER_RECORDS.request) continue;
    const d = (e.data ?? {}) as { turn?: number; model?: string; call?: string; charged_by?: string; tool?: string; tag?: string };
    // A single submit's receipt marker is internal. Display its paid name or the calling tool.
    const tool = d.tool === "fal.submit_job.single" || d.tool === "fal.submit_jobs.single" ? undefined : d.tool;
    if (typeof d.turn === "number" && typeof d.model === "string" && d.model.startsWith("paid:")) named.set(d.turn, { ...(typeof tool === "string" && tool ? { tool, own: true as const } : { tool: d.model.slice("paid:".length) }), ...(typeof d.call === "string" ? { call: d.call } : {}), ...(typeof d.charged_by === "string" && d.charged_by ? { chargedBy: d.charged_by } : {}), ...(typeof d.tag === "string" && d.tag ? { tag: d.tag } : {}) });
  }
  const charges: { turn: number; tool: string; own?: true; call?: string; chargedBy?: string; tag?: string; usd: number | null }[] = [];
  for (const e of entries) {
    if (e.conversationId !== conv || e.kind !== RUNNER_RECORDS.turn) continue;
    const d = (e.data ?? {}) as { turn?: number; usd?: number | null; givenBack?: boolean };
    const req = typeof d.turn === "number" ? named.get(d.turn) : undefined;
    // Three outcomes, as main's records keep them apart: a hold given back unused (nothing sent) shows no row; a request
    // that ran is a charge at what it charged, $0 included (main's TOOL_COST of usd 0, a Parallel 4xx); one whose charge
    // is unknown (null) is a charge of an unknown amount (main's TOOL_COST with no usd).
    if (!req || d.givenBack === true) continue;
    charges.push({ ...req, turn: d.turn as number, usd: typeof d.usd === "number" && Number.isFinite(d.usd) && d.usd >= 0 ? d.usd : null });
  }
  if (!charges.length) return [...entries];
  // The tool each call ran, by its id, from the model's answers (a CLI run's record shaped as pi's: piShaped).
  const toolOfCall = new Map<string, string>();
  for (const e of entries) {
    if (e.kind !== "pi.assistant") continue;
    for (const message of (e.model ?? []) as { content?: unknown }[]) {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        const call = part as { type?: unknown; id?: unknown; name?: unknown };
        if (call.type === "toolCall" && typeof call.id === "string" && typeof call.name === "string") toolOfCall.set(call.id, call.name);
      }
    }
  }
  const out = [...entries];
  for (const charge of charges) {
    // Who charged: the request's own charged_by, which the cap writes as main's charge label names it (parallel, monid, an
    // MCP server, a browser vendor).
    const by = charge.chargedBy;
    const at = charge.call === undefined ? -1 : out.findIndex((e) => e.kind === "pi.tool-result" && String((e.model?.[0] as { toolCallId?: unknown } | undefined)?.toolCallId ?? "") === charge.call);
    // Named for its call's tool where the request names none of its own: by what was paid for where that is the tool
    // itself (an MCP tool's catalog name, whose wire name the call carries), else by the call's tool (web_fetch, for
    // Parallel's extract). A request that names its tool (a browser step's "browser") keeps it.
    const called = !charge.own && charge.call !== undefined ? toolOfCall.get(charge.call) : undefined;
    const tool = called !== undefined && wireName(charge.tool) !== called ? called : charge.tool;
    const data = { tool, ...(by ? { charged_by: by } : {}), ...(charge.call ? { call: charge.call } : {}), ...(charge.tag ? { tag: charge.tag } : {}), ...(charge.usd !== null ? { usd: charge.usd } : {}) };
    const entry = { conversationId: at >= 0 ? out[at]!.conversationId : conv, kind: TOOL_COST, data, id: `paid:${charge.call ?? charge.tool}#${charge.turn}` } as unknown as EntryLike;
    out.splice(at >= 0 ? at + 1 : out.length, 0, entry);
  }
  return out;
}

/** Whether `entries` are a CLI harness's record (its loop's calls and messages). A nested call's (`<callId>/<key>`, a
 *  script's or tools_call's) is the record of whichever harness made the call it nests in: on pi, the loop keeps it
 *  beside pi's own record (adapter-loop.ts nestedGate), so it makes no run a CLI's. */
export const isCliRecord = (entries: readonly EntryLike[]): boolean =>
  entries.some((entry) => entry.kind === KINDS.message || ((entry.kind === KINDS.callStart || entry.kind === KINDS.callEnd) && !String((entry.data as { callId?: unknown } | undefined)?.callId ?? "").includes("/")));

/** The call a run's turn ended on waiting for a person (timeline endedOnTurnEndingTool), over its root's entries as the
 *  run keeps them: a CLI harness's record read as pi's (piShaped), as its Timeline and its view read it, so the runner's
 *  loop parks a CLI run on exactly the question the view calls waiting, as it does a pi run.
 *  A sub-agent that starts or rests after the question is no step of that turn's. */
export const turnEndedOnAsk = (entries: readonly EntryLike[]): string | undefined => endedOnTurnEndingTool(asShown(entries));
const asShown = (entries: readonly EntryLike[], cliBefore = false): readonly EntryLike[] => (cliBefore || isCliRecord(entries) ? piShaped(entries.filter((entry) => entry.kind !== KINDS.child)) : entries);

/** The question a run's turn stands at, its other calls through or not (timeline questionAsked), read as turnEndedOnAsk.
 *  For a suffix, `cliBefore` carries the CLI evidence from the omitted entries. */
export const turnStandsAtAsk = (entries: readonly EntryLike[], cliBefore = false): ReturnType<typeof questionAsked> => questionAsked(asShown(entries, cliBefore));

/** The question a CLI's open turn already asked, by its call, or undefined: the one it stands at (turnStandsAtAsk), whether
 *  the calls beside it are through or not, where the record names the request it was asked in. The loop cuts the turn there
 *  (TurnCut), also in the claim that takes the turn over. */
export function askedInOpenTurn(entries: readonly EntryLike[]): string | undefined {
  const callId = turnStandsAtAsk(entries)?.callId;
  const asked = entries.some((entry) => entry.kind === KINDS.callStart && (entry.data as { callId: string; request?: number }).callId === callId && (entry.data as { request?: number }).request !== undefined);
  return asked ? callId : undefined;
}

/** The round a CLI's open turn stands in, for the claim that takes the turn over: the program's last main request, by its
 *  turn in the booking, and the question it already asked (askedInOpenTurn). A question whose runner was gone before its
 *  end was written has none yet: the program's resume runs it again, and it cuts the turn as it ends (TurnCut). Undefined
 *  where the record names no request, or something was said after its calls. */
export function openRound(entries: readonly EntryLike[]): { request: number; asked?: string } | undefined {
  const requestOf = (entry: EntryLike) => (entry.kind === KINDS.callStart ? (entry.data as { request?: number }).request : undefined);
  const at = entries.findLastIndex((entry) => requestOf(entry) !== undefined);
  if (at < 0) return undefined;
  const request = requestOf(entries[at]!)!;
  const asked = askedInOpenTurn(entries);
  if (asked !== undefined) return { request, asked };
  return entries.slice(at + 1).some((entry) => entry.kind === KINDS.message) ? undefined : { request };
}

/** A path as run `runId`'s rows name it: one in the run's own folder by its name there (`hello.md`), as the run's files are
 *  listed, one under `cwd`, where its harness works, by its name there, any other as given. */
const inWorkspace = (runId: string, cwd = "") => (path: string): string => {
  const own = `/runs/${runId}/work/`;
  // A relative one is written from the agent's folder, which the run's own is in.
  const from = path.startsWith("/") ? path : `/${path.replace(/^(?:\.\/)+/, "")}`;
  const at = from.indexOf(own);
  if ((path.startsWith("/") ? at >= 0 : at === 0) && from.length > at + own.length) return from.slice(at + own.length);
  const root = cwd.replace(/\/+$/, "");
  return root && path.startsWith(`${root}/`) && path.length > root.length + 1 ? path.slice(root.length + 1) : path;
};

/** A grade's feedback round's words (runner/feedback-round.ts, KINDS.feedback) as the reviewer's message: a host's
 *  user entry, which the Timeline shows and pi never reads (the entry on the journal carries no model message). */
export function withFeedback(entries: readonly EntryLike[]): EntryLike[] {
  return entries.map((entry) => {
    if (entry.kind !== KINDS.feedback) return entry;
    const data = (entry.data ?? {}) as { text?: unknown; at?: unknown };
    return { ...entry, model: [{ role: "user", content: typeof data.text === "string" ? data.text : "", ...(typeof data.at === "number" ? { timestamp: data.at } : {}) }] } as EntryLike;
  });
}

/** `rows` (rendered over `entries`) with each grade's words' row (withFeedback's: the row of a FEEDBACK entry) marked
 *  FEEDBACK_SUFFIX: shown as the reviewer's message, and never a message a turn of the job's took (isMessageRow passes
 *  over it), so no reader of the rows (the answer, the path, the messages a stop stands after) reads a grade as one. */
function feedbackMarked(rows: readonly TimelineEvent[], entries: readonly EntryLike[]): TimelineEvent[] {
  const words = new Set(entries.filter((entry) => entry.kind === KINDS.feedback && entry.id !== undefined).map((entry) => `:${entry.id}`));
  if (!words.size) return [...rows];
  return rows.map((row) => (row.kind === "user_message" && words.has(row.id.slice(row.id.lastIndexOf(":"))) ? { ...row, id: `${row.id}${FEEDBACK_SUFFIX}` } : row));
}

/** The job's turns: a run's timeline `rows` (runTimeline's) with every grade's feedback round left out, from its words'
 *  row (FEEDBACK_SUFFIX) up to the run's next message. A round asks the agent no turn of the job's, so what the job did is
 *  what is left (a follow-up's turns, a person's, included). The one view every reader of what the job's turns said
 *  reads (the answer, the path, nothing new, a run's trace). */
export function withoutFeedbackRounds<Row extends { readonly id: string; readonly kind: string; readonly origin?: string }>(rows: readonly Row[]): Row[] {
  let inRound = false;
  return rows.filter((row) => {
    if (isFeedbackRow(row)) inRound = true;
    else if (isMessageRow(row)) inRound = false;
    return !inRound;
  });
}

/** The same live bookings feed the cost block and the timeline. Fall back to
 *  answers before the first model booking unless a cut left a request out. */
export function inFlightEntries(entries: readonly EntryLike[], cut: boolean) {
  if (costIsBooked(entries, isCliRecord(entries))) return undefined;
  const settled = withoutOpenRequests(entries, cut);
  return bookedSpend(settled, "model").requests || (cut && openRequestsOf(entries)) ? settled : undefined;
}

/** A run's timeline rows, the renderer (timelineOf) unchanged, over the one store's entries, with a CLI harness's record
 *  rendered as its pi-shaped entries (piShaped) and its paid tool charges read back from the paid-tools session
 *  (withPaidCosts). A run whose record carries no per-request cost (a CLI harness's, a workflow's: metrics.ts
 *  costIsBooked) has the usage row the renderer folds from its model turns put in its booking's words (bookedUsage): its
 *  model requests at what the run's model proxy booked them at, and its paid tool calls at what they charged, as a pi
 *  run's usage row counts them; its decisions' rows and cost come from their receipts (decision-rows.ts withDecisions),
 *  once. The end-of-run turn's rows are labelled as the server labels them (reflect-range.ts labelled). Its journal is
 *  read once: `given`, the run's records as its caller read them (a view that says more of the same entries, its cost's
 *  `plan` among them, so both are of one read), else here. */
export async function runTimeline(store: Store, runId: string, context: Context, options: TimelineOptions = {}, given?: Records, held = valuesOf(options)): Promise<TimelineEvent[]> {
  const records = given ?? (await journalRecords(store.readJournal(runId, SERVED_JOURNAL), context));
  const entries = inLogOrder(records.entries);
  // A pane's run shows the conversation its CLI wrote, read from the transcript (or agy's stores) mirrored into its
  // journal (pane-transcript.ts), among the journal's own rows; its cost is its booking's, as a CLI harness's is.
  const pane = entries.some((entry) => entry.kind === ROLLOUT || entry.kind === PANE_STATE) ? await paneOf(store, runId) : undefined;
  const shown = pane === undefined ? entries : await withPaneTranscripts(store, runId, entries, pane);
  const cli = isCliRecord(shown);
  const reflect = reflectOf(records) as Reflect | undefined;
  // A CLI names a file by its absolute path under its working directory (CallStartData.cwd): the rows name it by its
  // name in the workspace, never a path on the runner's machine. Its arguments, as the harness sent them, stay.
  const cwd = cli && !options.path ? entries.find((entry) => entry.kind === KINDS.callStart && typeof (entry.data as { cwd?: unknown } | undefined)?.cwd === "string")?.data as { cwd: string } | undefined : undefined;
  // A run whose newest turn a stop or a cancel cut reads it over (run-view.ts statusOf: input_required) from the moment pi
  // settles that turn's message aborted, before the runner books what the abort cut (its request's end mark comes once the
  // session's proxy sees its upstream end). Its cost reads that turn the same way, the request it cut a charge with no
  // price, never one in flight: never the known sum as its cost while the run reads stopped.
  // A pi run's side calls join its usage row's count and cost in the renderer, by the rule its answers are counted by
  // (sideOf); a run whose cost is its booking's (costIsBooked) has its usage row from that booking (bookedUsage).
  const booked = costIsBooked(entries, cli) || pane !== undefined;
  const side = booked ? undefined : sideOf(entries);
  // A sub-agent's rows say whose they are, in words no label of the server's own is (the title is its model's).
  const labels = new Map([...childrenOf(shown).values()].map(({ facts }) => [facts.conversation, `Sub-agent: ${options.redact?.(facts.title ?? facts.id) ?? facts.title ?? facts.id}`]));
  const read = { ...options, ...(labels.size ? { agentLabel: (conv: number) => labels.get(conv) } : {}), ...(options.path ? {} : { path: inWorkspace(runId, cwd?.cwd) }), ...(!options.settled && turnCutOf(records, reflect) ? { turnCut: true } : {}), ...(side ? { side } : {}) };
  // Shaped on pi too: its own entries pass through as they are, and the calls its tools nested (on the loop's record) read
  // as a CLI's calls do. A grade's feedback round's words read as the reviewer's message (withFeedback), marked as no
  // message of the job's (feedbackMarked).
  // Rendered once per journal, cut and options (rendersKept): an unchanged run read again (a Timeline's one-second tick,
  // its view's) takes the rows it rendered last, never renders them again.
  const render = async (catalog?: ReadonlyMap<string, string>) => {
    const asked = catalog ? { ...read, catalog } : read;
    // Rows rendered from a light read (a call's long input strings cut) are kept apart from a whole read's, and from one
    // that kept another length of each end.
    const slot = renderSlotOf(store, options, asked, cwd?.cwd, records.keep);
    const at = slot && journalRevisionOf(entries);
    const kept = slot && rendersKept.get(store.origin)?.get(slot.key);
    if (kept && kept.at === at) return [...kept.rows];
    const make = async () => {
      timelineRenders.seen?.(runId);
      // A media program's jobs, each read as one call from what its run journals (media-jobs.ts): none on any other run.
      // Read here, once a render, so the rows kept carry them: what they're read from (the journal, its meters and its end)
      // and the cut their model goes through are the memo's key, and a read that takes kept rows reads no job again.
      const jobs = mediaJobsOf(shown);
      const said = withTooLongWords(withPaidCosts(withFeedback(joinedAnswers(piShaped(mediaShaped(coveredSeams(shown, held, !asked.settled), jobs))))));
      return cutsSettled(asked, async (cut) => withMediaJobs(feedbackMarked(await timelineOfYielding(said, cut), entries), shown, jobs, cut.redact));
    };
    if (!slot || at === undefined) return make();
    // Join only work eligible for the same memo entry, including the purge generation. Later passes
    // may replace elements of the array, so each reader takes its own copy.
    let pending = rendering.get(store.origin);
    if (!pending) rendering.set(store.origin, (pending = new Map()));
    const other = pending.get(slot.key);
    if (other && other.at === at && other.since === slot.since) return [...await other.rows];
    const rows = make().then(async (made) => {
      const cost = await renderCost(slot.key, at, made);
      if (pending.get(slot.key)?.rows === rows && servedSince(store) === slot.since) {
        let cache = rendersKept.get(store.origin);
        if (!cache) rendersKept.set(store.origin, (cache = new ByteLru(() => renderBudget.bytes, (_, entry) => entry.cost)));
        cache.set(slot.key, { at, rows: made, cost });
      }
      return made;
    });
    pending.set(slot.key, { at, since: slot.since, rows });
    try {
      return await rows;
    } finally {
      if (pending.get(slot.key)?.rows === rows) pending.delete(slot.key);
    }
  };
  const first = await render();
  const catalog = await runCatalog(store, runId, first);
  // An MCP tool whose `mcp__<server>__<tool>` is too long is called by its hashed wire name, which reads as no tool's own:
  // the run's rows are rendered again with those names' catalog names, so each is labelled by its own.
  const hashed = hashedMcp(catalog?.values() ?? []);
  const rendered = hashed.size ? await render(hashed) : first;
  const run = await store.runs.get(runId);
  const live = !booked && !options.settled && run?.state === "running" && !run.importedFrom && (!reflect || reflect.until !== undefined)
    ? inFlightEntries(entries, read.turnCut === true) : undefined;
  const priced = booked || live ? bookedUsage(rendered, live ?? entries, options, entries, run?.startedAt) : withFreeUsage(rendered, entries, options);
  // An imported run's usage row says the cost its run reads (costOfRun), never a sum of its transcript's unpriced requests.
  const rows = run?.importedFrom ? importedUsage(priced, run, options) : priced;
  return labelled(reflect, withComputerCalls(withLearnedNodes(await datedRows(store, runId, catalogNamed(rows, catalog)), entries, options.redact), entries, options.redact));
}

/** The reads runTimeline makes beside run `runId`'s journal (`entries`) for a pane whose conversation is kept in stores
 *  (pane-transcript.ts paneStoresAhead), made in a read-ahead. */
export async function paneReadsAhead(store: Store, runId: string, entries: readonly Pick<EntryLike, "id" | "kind" | "data">[]): Promise<void> {
  if (entries.some((entry) => entry.kind === PANE_STATE)) await paneStoresAhead(store, runId, entries, await paneOf(store, runId));
}

/** The CLI of run `runId`'s pane, as its launch names it; undefined for a run that is no pane, or whose launch is gone. */
async function paneOf(store: Store, runId: string): Promise<string | undefined> {
  const launch = await store.runs.launch(runId).catch(() => undefined);
  const pane = (launch?.body as { pane?: unknown } | undefined)?.pane;
  return typeof pane === "string" ? pane : undefined;
}

/** An imported run's `rows` with its usage row in its run's cost (store-reads/runs.ts costOfRun): what its source
 *  recorded, else the catalog's estimate the import kept beside it, else unknown. The renderer's row sums the transcript's
 *  requests, which a source that priced the session as a whole (Claude Code) or not at all (Codex) left unpriced, so it
 *  read "$0 known, 4 not priced" beside a run whose cost is known. The catalog's estimate (the source recorded none, its
 *  stored cost null) is said as one, "$0.0016 est.", as the run's cost reads in the console; a recorded cost is said
 *  exact. A row that already says the run's recorded cost, or a free model's $0, is kept. */
function importedUsage(rows: readonly TimelineEvent[], run: Pick<RunRow, "costUsd" | "metrics">, options: TimelineOptions): TimelineEvent[] {
  const usd = costOfRun(run);
  const estimated = run.costUsd === null && usd !== null;
  const at = rows.findLastIndex((row) => row.kind === "usage");
  const row = rows[at];
  const requests = row?.usage?.requests;
  if (!row?.usage || typeof requests !== "number") return [...rows];
  if (row.usage.usd === usd && row.usage.so_far_usd === undefined && (!estimated || row.usage.free === true)) return [...rows];
  const spent = usd === null ? "unknown" : `${usd === 0 ? "$0" : `$${usd.toFixed(4)}`}${estimated ? " est." : ""}`;
  const notMetered = row.usage.not_metered ?? 0;
  const summary = usageWords(options, spent, `${requests} model request${requests === 1 ? "" : "s"}${toolCallWords(0, notMetered)}`);
  const usage = { usd, requests, ...(notMetered ? { not_metered: notMetered } : {}) };
  return rows.map((each, i) => (i === at ? { ...row, summary, usage } : each));
}

/** The run's MCP tools and monid endpoints by the wire name its harness called each (catalog.ts wireName of each pinned
 *  tool), read from the run's pins by lookup, never parsed back; undefined when no row names one by a wire name. */
async function runCatalog(store: Store, runId: string, rows: readonly TimelineEvent[]): Promise<ReadonlyMap<string, string> | undefined> {
  if (!rows.some((row) => row.tool_name !== null && /^(?:mcp|monid)_/.test(row.tool_name))) return undefined;
  const run = await store.runs.get(runId);
  const pinned = await pinnedMcp(store, runId);
  const monid = Object.keys((run && (await store.agents.revision(run.revisionId)))?.monidPin ?? {});
  return new Map([...pinned, ...monid].map((name) => [wireName(name), name]));
}

/** The catalog names (`mcp:<server>/<tool>`) of the MCP tools the run pinned, from its pin. */
const pinnedMcp = async (store: Store, runId: string): Promise<string[]> =>
  Object.entries((await store.mcp.pin(runId))?.body ?? {}).flatMap(([server, one]) => ((one as { tools?: { name: string }[] }).tools ?? []).map((tool) => mcpToolName(server, tool.name)));

/** Of `names` (catalog names), each MCP tool whose `mcp__<server>__<tool>` is too long, by the hashed wire name its harness
 *  calls it (catalog.ts wireName): a name that reads as no tool of its own, so a reader names its calls by the catalog name. */
const hashedMcp = (names: Iterable<string>): Map<string, string> =>
  new Map([...names].flatMap((name): [string, string][] => {
    const mcp = mcpNameOf(name);
    return mcp !== undefined && wireName(name) !== `mcp__${mcp.server}__${mcp.tool}` ? [[wireName(name), name]] : [];
  }));

/** The run's MCP tools called by a hashed wire name, by that name (hashedMcp over its pin): what its end's metrics count
 *  each one's calls under its catalog name by (runner/metrics.ts runMetrics's `catalog`), as its timeline names them. */
export const hashedMcpOf = async (store: Store, runId: string): Promise<ReadonlyMap<string, string>> => hashedMcp(await pinnedMcp(store, runId));

/** `rows` with each tool row of an MCP tool or a monid endpoint named as its settings and its notices name it, by catalog
 *  name (`mcp:<server>/<tool>`, from the run's `catalog`), never the wire name the harness called it by, so one call reads
 *  one way. A row of any other tool is as it was. */
const catalogNamed = (rows: TimelineEvent[], catalog: ReadonlyMap<string, string> | undefined): TimelineEvent[] =>
  catalog ? rows.map((row) => (row.tool_name !== null && catalog.has(row.tool_name) ? { ...row, tool_name: catalog.get(row.tool_name)! } : row)) : rows;

/** Whether the run's newest turn is over, cut (turns.ts: no message of the run's open, the newest one's end interrupted),
 *  its end-of-run turn's entries apart, as the run's view reads its status. */
export function turnCutOf(records: Pick<Records, "entries" | "submissions">, reflect = reflectOf(records) as Reflect | undefined): boolean {
  const turns = new Turns();
  turns.note(recordOf(records.entries), records.submissions ?? [], reflect ? (id: number) => reflects(reflect, id) : undefined);
  return turns.cut;
}

/** `rows` with each tool call's result row carrying the computer protocol calls it made (`computer_calls`, and
 *  `computer_calls_dropped` past the record's bound), from the COMPUTER_CALLS entry the adapter loop kept beside the call
 *  (computer-calls.ts), joined by the call's id. A record holds no typed or set value and no answer's bytes; the names of
 *  the elements its steps acted on (words on the screen) go through `redact` when given (the run's cut), as every text a
 *  row shows, whole, and are cut for the row after (shownName). Rows of a run whose tools made none are as they were. */
function withComputerCalls(rows: TimelineEvent[], entries: readonly EntryLike[], redact?: (text: string) => string): TimelineEvent[] {
  const made = computerCallsOf(entries);
  if (!made.size) return rows;
  const cut = (calls: readonly ComputerCallRecord[]) =>
    calls.map((call) => (call.steps?.some((step) => step.on?.name) ? { ...call, steps: call.steps.map((step) => (step.on?.name ? { ...step, on: { ...step.on, name: shownName(step.on.name, redact) } } : step)) } : call));
  return rows.map((row) => {
    const kept = row.kind === "tool_result" && row.tool_use_id ? made.get(row.tool_use_id) : undefined;
    return kept ? { ...row, computer_calls: cut(kept.calls), ...(kept.dropped > 0 ? { computer_calls_dropped: kept.dropped } : {}) } : row;
  });
}

/** `rows` with each learned_workflow call's result row carrying the nodes its workflow ran (`learned_nodes`), from the
 *  LEARNED_NODES entry that counts for the call (learned-nodes.ts learnedCallEntries: a rerun refused before any node ran
 *  leaves the attempt before it showing), joined by the call's id: each label through `redact` when given (the run's cut),
 *  as every text a row shows; never a node's error text. Rows of a run that ran none are as they were. */
function withLearnedNodes(rows: TimelineEvent[], entries: readonly EntryLike[], redact?: (text: string) => string): TimelineEvent[] {
  const traces = new Map<string, NonNullable<TimelineEvent["learned_nodes"]>>();
  const said = (text: string) => (redact ? redact(text) : text);
  for (const [call, index] of learnedCallEntries(entries)) {
    const data = (entries[index]!.data ?? {}) as { nodes?: unknown };
    if (!Array.isArray(data.nodes)) continue;
    traces.set(call, data.nodes.slice(0, LEARNED_NODES_MAX).flatMap((node) => {
      const one = (node ?? {}) as { label?: unknown; kind?: unknown; status?: unknown; duration_ms?: unknown; model?: unknown; tier?: unknown };
      if (typeof one.label !== "string" || typeof one.status !== "string") return [];
      // A model node's model and tier, each through the run's cut as the label is.
      return [{ label: said(one.label), kind: String(one.kind ?? ""), status: one.status, duration_ms: typeof one.duration_ms === "number" ? one.duration_ms : 0,
        ...(typeof one.model === "string" ? { model: said(one.model) } : {}), ...(typeof one.tier === "string" ? { tier: said(one.tier) } : {}) }];
    }));
  }
  if (!traces.size) return rows;
  return rows.map((row) => (row.kind === "tool_result" && row.tool_use_id && traces.has(row.tool_use_id) ? { ...row, learned_nodes: traces.get(row.tool_use_id)! } : row));
}

/** A usage row's cost when every model request went to a free model (its known price $0 for every token): $0, and why. */
export const FREE_COST = "$0 · free model";

/** A pi run's side calls, for its usage row: the requests its session booked that no answer of pi's carries (a learned
 *  workflow's nodes, a request on another model: runner/metrics.ts bookedSpend "side"), their count and their cost's
 *  parts, which the renderer joins to the answers it counts by the one rule (timeline SideSpend). None: undefined. */
function sideOf(entries: readonly EntryLike[]): SideSpend | undefined {
  const side = bookedSpend(entries, "side");
  return side.requests ? { requests: side.requests, known: side.known, bounded: side.bounded, atMost: side.atMost, unpriced: side.unpriced } : undefined;
}

/** A pi run's `rows` whose every request its booking marked free (bookedSpend's `free`) and that cost $0: its usage row
 *  says why (FREE_COST), unless its words say no cost (TimelineOptions.costWords). Any other is as rendered. */
function withFreeUsage(rows: readonly TimelineEvent[], entries: readonly EntryLike[], options: TimelineOptions): TimelineEvent[] {
  const at = rows.findLastIndex((row) => row.kind === "usage");
  const row = rows[at];
  if (!row || row.usage?.usd !== 0 || bookedSpend(entries, "model").free !== true) return [...rows];
  const summary = options.costWords === false ? row.summary : (row.summary ?? "").replace(/^([^:]+): .+? over /, `$1: ${FREE_COST} over `);
  return rows.map((each, i) => (i === at ? { ...row, summary, usage: { ...row.usage!, free: true as const } } : each));
}

/** A live, CLI or workflow run's `rows` with its usage row in its booking's words (runner/metrics.ts bookedSpend over every
 *  session of the run but its decisions'): its model requests and its paid tool calls, their sum (unknown while one's cost is, with what is known so far,
 *  costsofar/1), in the renderer's words (`Cost` once ended, else `Cost so far`). The renderer's own row is replaced in
 *  place; a run that booked a request and rendered none gets one at the end. One that booked none keeps its rows, with no
 *  usage row, unless it is a CLI run whose model worked with none booked (metrics.ts cliModelWorked: its requests went
 *  past its model proxy): its usage row says its cost is unknown, its model's work one charge with no price, so its view,
 *  live or ended, reads unknown, never $0. */
function bookedUsage(rows: readonly TimelineEvent[], entries: readonly EntryLike[], options: TimelineOptions, sent = entries, startedAt?: number): TimelineEvent[] {
  const nativeAggregate = entries.some(entry => entry.kind === 'runner.request' && (entry.data as {aggregate?:boolean})?.aggregate);
  const model = bookedSpend(entries, "model");
  const paid = bookedSpend(entries, "paid");
  const at = rows.findIndex((row) => row.kind === "usage");
  const kept = rows.filter((row) => row.kind !== "usage");
  const unbooked = !model.requests && isCliRecord(entries) && cliModelWorked(entries);
  if (!model.requests && !paid.requests && !unbooked) {
    // A run whose cap refused its first request (its park at the cap, an agentrun.budget entry), or whose model proxy
    // refused a request unsent (MODEL_REQUEST_UNSENT), says it sent none, as a pi run's usage line does: never a request
    // it did not make, and never silence about why nothing ran.
    if (!entries.some((entry) => entry.kind === KINDS.budget || entry.kind === MODEL_REQUEST_UNSENT) || kept.length === 0) return kept;
    const { tool_result_cut: _cut, wake: _wake, ...last } = kept[kept.length - 1]!;
    return [...kept, { ...last, id: `${last.conversation_id ?? 0}:usage`, kind: "usage", summary: "no model request sent", agent_label: null, text: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, usage: { usd: 0, requests: 0 } }];
  }
  // Its model requests' and paid tool calls' parts, joined by the kernel's one rule (costWordsOf): a cut request at its
  // hold keeps its bound on a known sum ("at most"), and joins no known part of an unknown one.
  const cost = costWordsOf([model, paid], unbooked ? 1 : 0);
  const usd = cost.usd;
  // Pending requests count as sent and prevent an all-free label. Their holds never add spend.
  const sentModel = sent === entries ? model : bookedSpend(sent, "model");
  const free = usd === 0 && sentModel.free === true;
  const dollars = (value: number) => (value === 0 ? "$0" : `$${value.toFixed(4)}`);
  const spent = free ? FREE_COST : usd !== null ? `${cost.upper_bound ? "at most " : ""}${dollars(usd)}` : `${dollars(cost.so_far_usd ?? 0)} known, ${cost.unpriced ?? 0} not priced,`;
  // Its tool calls with no price as the renderer counted them from the journal (TOOL_UNMETERED), as on a pi run's row.
  const notMetered = at >= 0 ? (rows[at]!.usage?.not_metered ?? 0) : 0;
  const calls = toolCallWords(paid.requests - extraBatchItems(entries), notMetered);
  const requests = sentModel.requests;
  const summary = nativeAggregate
    // "… not priced," ends in the comma that reads before " over …"; before "; " it takes none.
    ? usageWords(options, spent.replace(/,$/, ""), `native model request count unavailable${calls}`, "; ")
    : unbooked
    ? usageWords(options, "unknown", `its model's requests were not metered${calls}`, ", ")
    : usageWords(options, spent, `${requests} model request${requests === 1 ? "" : "s"}${calls}`);
  // Its so-far figures whenever the words say them: while the cost is unknown, and beside a bound (its exact part and holds).
  const usage = { usd, requests: nativeAggregate ? null : requests, ...(cost.so_far_usd !== undefined && cost.unpriced !== undefined ? { so_far_usd: cost.so_far_usd, unpriced: cost.unpriced } : {}), ...(notMetered ? { not_metered: notMetered } : {}), ...(free ? { free: true as const } : {}), ...(cost.upper_bound ? { upper_bound: true as const } : {}) };
  const last = rows[rows.length - 1];
  const start = !last && startedAt !== undefined ? new Date(startedAt).toISOString() : undefined;
  const base: TimelineEvent = at >= 0 ? rows[at]! : {
    ...(start ? { timestamp: start, created_at: start } : {}),
    ...last!, id: `${last?.conversation_id ?? 0}:usage`, agent_label: null, text: null,
    tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null,
  };
  // A synthetic usage row shares the preceding row's time, never its message origin.
  if (at < 0) {
    delete base.origin;
    delete base.trigger;
    delete base.tool_result_cut;
    delete base.wake;
  }
  const row: TimelineEvent = { ...base, kind: "usage", summary, usage };
  const out = [...kept];
  out.splice(at >= 0 ? at : out.length, 0, row);
  return out;
}

/** `rows` with none dated 1970: a row the renderer found no time for (an entry of a CLI record written before its entries
 *  carried `at`; the store's entry rows keep no write time of their own) reads the run's start, the earliest time it can
 *  have, never epoch 0. Every other row is as the renderer dated it. */
async function datedRows(store: Store, runId: string, rows: TimelineEvent[]): Promise<TimelineEvent[]> {
  if (!rows.some((row) => Date.parse(row.timestamp) === 0)) return rows;
  const run = await store.runs.get(runId);
  if (!run) return rows;
  const started = new Date(run.startedAt).toISOString();
  return rows.map((row) => (Date.parse(row.timestamp) === 0 ? { ...row, timestamp: started, created_at: started } : row));
}

/** How a reader serves an answer whole: its redactor over the whole text (key-refusal.ts redactedAnswer with the run's
 *  values), the same made off the event loop when the answer is long, and a key for those values (their digest), so an
 *  answer is read once per held value set. */
export type WholeAnswer = { readonly serve: (text: string) => string; readonly serveLong?: (text: string) => Promise<string>; readonly key: string };
/** The WholeAnswer of a run whose served words are cut of `values` (run-cut.ts runCutValues); made on this thread alone
 *  when the run is `withheld`, whose view is served whatever the worker does. */
export const wholeAnswerFor = (values: readonly string[], withheld = false): WholeAnswer => ({
  serve: (text) => redactedAnswer(text, values),
  ...(withheld ? {} : { serveLong: async (text: string) => {
    if (text.length <= ROW_CUT_INLINE_CHARS) return redactedAnswer(text, values);
    let served = "[redacted]";
    await cutRowsOffLoop([{ how: "answer", text }], values, (_, cut) => { served = cut as string; });
    return served;
  } }),
  key: createHash("sha256").update(JSON.stringify([...values].sort())).digest("hex"),
});

/** What each store's readers last served of a cut answer row, by run, row and held value set: a console polls a run's
 *  view and its Timeline, and an answer a run was made to write can be large (main's runs.ts servedOnce). A row is an
 *  entry's, whose words never change. Kept by store, bounded in bytes (answerBudget), the least recently used first:
 *  every reader of a store reads its runs in turn, so a bound by count would drop each run's answer before it came
 *  round again once more runs were read than it counted. */
const answersServed = new WeakMap<Store, ByteLru<string>>();

/** How many times the readers of each store were told to forget a run's text (forgetServedAnswers). A read takes it
 *  before it reads anything (servedSince) and keeps what it made only while it is the same, so a read begun before a
 *  purge, which may still hold the purged run's text, never puts that text back once the purge dropped it. */
const forgetsOf = new WeakMap<Store, number>();
export const servedSince = (store: Store): number => forgetsOf.get(store.origin) ?? 0;

/** Run `runId`'s answer rows dropped from what the readers of `store` last served (wholeAnswers), its texts from what
 *  they last cut (rowCutsOnce), and a pane's sessions read from its transcripts (pane-transcript.ts): a purged or deleted run's text kept in no memory of this process (store-view.ts
 *  forgetServed). Counted (servedSince), so no read begun before it keeps what it read. The answer keys it dropped. */
export function forgetServedAnswers(store: Store, runId: string): string[] {
  forgetsOf.set(store.origin, servedSince(store) + 1);
  const kept = answersServed.get(store.origin);
  const dropped = [...(kept?.keys() ?? [])].filter((key) => key.startsWith(`${runId}\0`));
  for (const key of dropped) kept!.delete(key);
  forgetCuts(store.origin, runId);
  const renders = rendersKept.get(store.origin);
  for (const key of [...(renders?.keys() ?? [])]) if (key.startsWith(`${runId}\0`)) renders!.delete(key);
  forgetPaneTranscripts(store, runId);
  return dropped;
}

/** What each store's readers last cut of a run's texts, by run and the digest of its whole cut (run-cut.ts RunCut): every
 *  held value, in the order the reader was handed them (redacted takes them in that order, so a set read in another
 *  order is cut again, never served a cut made of another order), and its census mode (its censusDigest, "none", or
 *  "unreadable"), so a value saved or a census written since is a new set and every text is cut again (the values'
 *  JSON escapes a lone surrogate as written, so values that differ only in one are two sets). By the digest of the part each cut reads, of
 *  its UTF-16 units as written (as UTF-8 every lone surrogate is the one replacement character, and two texts that
 *  differ only in one would share a slot), what the row's redactor made of it (key-refusal.ts
 *  redacted) or whether it is withheld whole (withheldWhole). A reader that follows a run (a console's live Timeline,
 *  its view polled) reads its rows once per change, each read renders every row from the journal again, and an entry's
 *  words never change: so each text is cut once per held value set, not once per read, and a run of n turns costs the
 *  redactor n turns of work, not n². Kept by digest: no text the run wrote is kept, only what a reader is shown of it,
 *  and that as a copy of its own (cutCopy): the redactor's output is a V8 slice of the raw text, which would keep the
 *  whole text (a tool output of megabytes, and any held value in it past the cut's window) alive with it.
 *
 *  Bounded in bytes, per store: each kept text costs CUT_ENTRY plus 2 bytes per UTF-16 unit of its slot and of what was
 *  made of it, each kept run and value set its own entry (setCost), and once a store's texts cost more than their bound (cutBudget) the least recently used go first (the run and value set
 *  read or written longest ago, its text read or written longest ago first). A text that alone costs more than the bound is
 *  not kept. Bounded by bytes alone, never by a count of runs: every reader of a store (a request, the run lister, a
 *  webhook follower) reads its runs in turn, and a bound of n runs would drop each run's cuts before it came round again
 *  once more than n were read, so every read would cut every text again. So the worst case is the bound
 *  (AGENTRUN_CUT_CACHE_MB, CUT_CACHE_MIB by default) of kept cuts per open store (a server opens one), whatever a run
 *  wrote: a made text is at most redacted's head (SHOWN plus 6 times the longest held value, and 16), most rows far
 *  less, and a run of 60 web searches keeps about 280 KB. */
type CutsOf = { readonly sets: Map<string, CutSet>; bytes: number };
/** One kept run and value set: its texts, and what the set was (CutFacts), so its cuts can be carried (carryCuts). */
type CutSet = { readonly texts: Map<string, KeptCut>; readonly facts: CutFacts; bytes: number };
/** What was made of a text, undefined for one to be cut again under this set (carryCuts); when the text was first read; and
 *  whether nothing of it was cut (key-refusal.ts CutRead). */
type KeptCut = { readonly made: string | boolean | undefined; readonly readAt: number; readonly whole: boolean; readonly chars: number };
/** A value set as kept: its census mode, how much of a text its cuts read, the digest of its lasting values in their order,
 *  and each short-lived one's digest with when it was made (token-made.ts); never a value. */
type CutFacts = HeldApart & { readonly mode: string; readonly preview: number };
const cutsKept = new WeakMap<Store, CutsOf>();
/** The cut memo's bound when AGENTRUN_CUT_CACHE_MB does not say, in MiB: a run of 60 web searches of five results each
 *  keeps about 300 KiB (scripts/cut-memo-bench.mjs), so 128 MiB keeps about 440 such runs, read in turn, each cut once. */
export const CUT_CACHE_MIB = 128;
/** The most AGENTRUN_CUT_CACHE_MB sets, in MiB: a larger value reads as this. */
export const MAX_CUT_CACHE_MIB = 4096;
/** The cut memo's bound in bytes from `env`: AGENTRUN_CUT_CACHE_MB in MiB (a fraction allowed), clamped to 0 (keep
 *  nothing) through MAX_CUT_CACHE_MIB; unset, empty or not a number, CUT_CACHE_MIB. */
export function cutCacheBytesOf(env: NodeJS.ProcessEnv): number {
  const said = env.AGENTRUN_CUT_CACHE_MB?.trim();
  const mib = said ? Number(said) : Number.NaN;
  const clamped = Number.isNaN(mib) ? CUT_CACHE_MIB : Math.min(Math.max(mib, 0), MAX_CUT_CACHE_MIB);
  return Math.floor(clamped * 1024 * 1024);
}
/** The bound in force, read from this process's environment at start (cutCacheBytesOf): a test sets a smaller one to
 *  see the oldest go. */
export const cutBudget = { bytes: cutCacheBytesOf(process.env) };
/** The bound of each whole-answer memo (answersServed here, store-view.ts keptOnce): an eighth of the cut memo's, read
 *  at start. A served answer costs 2 bytes per UTF-16 unit of it and of its key, and CUT_ENTRY. */
export const answerBudget = { bytes: Math.floor(cutBudget.bytes / 8) };
/** What one kept text costs beyond its characters: the Map entry and the boolean or string header, as counted. */
export const CUT_ENTRY = 64;
/** What one kept run and value set costs beyond its texts: its Map entry, its own Map of texts and its record, as
 *  counted, and 2 bytes per UTF-16 unit of its key. Charged while the set is kept, so many sets of few texts are bounded
 *  too. */
const CUT_SET_ENTRY = 256;
const setCost = (set: string, facts: CutFacts): number => CUT_SET_ENTRY + 2 * set.length + DIGEST_ENTRY * facts.tokens.size;
/** What a kept cut's own record costs, and one token's digest, as counted. */
const KEPT_CUT = 32;
const DIGEST_ENTRY = 128;
const cutCost = (slot: string, made: string | boolean | undefined): number => CUT_ENTRY + KEPT_CUT + 2 * (slot.length + (typeof made === "string" ? made.length : 0));
/** A cut as kept: a string copied into one of its own, unit for unit (lone surrogates as written), so it holds no
 *  reference to the text it was sliced from; a boolean as it is. */
const cutCopy = <T extends string | boolean>(made: T): T => (typeof made === "string" ? (Buffer.from(made, "utf16le").toString("utf16le") as T) : made);

/** Run `runId`'s value sets dropped from what the readers of store `origin` last cut (cutsKept). */
function forgetCuts(origin: Store, runId: string): void {
  const cuts = cutsKept.get(origin);
  if (!cuts) return;
  for (const [set, kept] of [...cuts.sets]) {
    if (!set.startsWith(`${runId}\0`)) continue;
    cuts.sets.delete(set);
    cuts.bytes -= kept.bytes;
  }
}

/** A run's cut as a reader holds it (run-cut.ts runCutValues): its held values and the census its files are cut by, or
 *  "unreadable" (its rows withheld, read under no values). */
export type RowCut = { readonly values: readonly string[]; readonly censusDigest?: string; readonly madeAt?: MadeAt } | "unreadable";

/** The row redactor (`redact`), the whole-text check (`holds`), a web call's (`webHolds`) and the held-number check (`held`) of run `runId`'s rows
 *  under its `cut` (run-cut.ts runCutValues), as a reader's TimelineOptions takes them: each text cut once per cut, its values in their order and its
 *  census mode (cutsKept), what was cut kept only while no run's text was forgotten since `since` (servedSince, taken
 *  before the read began). */
export function rowCutsOnce(store: Store, runId: string, cut: RowCut, since: number): Pick<Cutters, "redact" | "holds" | "webHolds" | "held"> {
  const { redact, holds, webHolds, held } = cuttersOnce(store, runId, cut, since);
  return { redact, holds, webHolds, held };
}

/** rowCutsOnce, with `calls` beside them for a read that shows each call whole (TimelineOptions.calls): its output and
 *  each string of its arguments, to CALL_RESULT_CHARS, cut once per cut and length left too, so a reader that follows a
 *  run's calls cuts only what an earlier read had not. */
export function callCutsOnce(store: Store, runId: string, cut: RowCut, since: number): Cutters {
  return cuttersOnce(store, runId, cut, since);
}

/** The held values `options`' rows are cut of (cuttersOnce); none for any other redactor, whose caller names them. */
const valuesOf = (options: TimelineOptions): readonly string[] => (options.redact && cutOfRedactor.get(options.redact)?.values) ?? [];
type Said = { readonly role: string; readonly content: readonly ({ readonly type?: string; readonly [field: string]: unknown } | null)[] };
const isAnswer = (message: unknown): message is Said => (message as Said | null)?.role === "assistant" && Array.isArray((message as Said).content);

/** `entry` with each text an agent says in it (`field`: spoken words or thinking) as `each` gives it: a CLI record's
 *  message, or the blocks of the assistant messages pi keeps. */
function mapSaid<T extends EntryLike>(entry: T, field: "text" | "thinking", each: (text: string) => string): T {
  if (entry.kind === KINDS.message) {
    const { role, text } = (entry.data ?? {}) as { role?: unknown; text?: unknown };
    return field === "text" && role === "model" && typeof text === "string" ? { ...entry, data: { ...(entry.data as object), text: each(text) } } : entry;
  }
  if (!Array.isArray(entry.model) || !entry.model.some(isAnswer)) return entry;
  const model = (entry.model as unknown[]).map((message) =>
    isAnswer(message) ? { ...message, content: message.content.map((one) => (one?.type === field && typeof one[field] === "string" ? { ...one, [field]: each(one[field]) } : one)) } : message);
  return { ...entry, model };
}

/** coveredEdges, read only where a value can run over an edge (`runsOver`, edgesIn): a long conversation has thousands of
 *  texts, and next to none of them end inside a word of a held value. `more`: the last of them may be gone on with. */
export function coveredRuns(texts: readonly string[], held: readonly string[], runsOver: (before: string, after: string) => boolean, more: boolean): string[] | undefined {
  let out: string[] | undefined;
  let run: number[] = [];
  const read = (last = false): void => {
    const covered = run.length > 1 ? coveredEdges(run.map((at) => texts[at]!), held, last) : undefined;
    if (covered) for (const [n, at] of run.entries()) (out ??= [...texts])[at] = covered[n]!;
  };
  for (const [at, text] of texts.entries()) {
    // Nothing is said in an empty one: a value runs over it as if it were not there.
    if (!text) continue;
    if (run.length && !runsOver(texts[run.at(-1)!]!, text)) read(), (run = []);
    run.push(at);
  }
  read(more);
  return out;
}

/** `entries` with the texts an agent says in one conversation read as one for each of `values` (coveredEdges), each
 *  conversation by itself, and spoken words and thinking each by themselves. `more`: the run is not over, so a value its
 *  texts end in the beginning of may be gone on with (coveredEdges). An entry nothing is covered in is the very one given. */
export function coveredSeams<T extends EntryLike>(entries: readonly T[], values: readonly string[], more = false): readonly T[] {
  const held = values.filter((value) => value.length >= MIN_SECRET);
  if (!held.length) return entries;
  const runsOver = edgesIn(held);
  let out: T[] | undefined;
  for (const field of ["text", "thinking"] as const) {
    const conversations = new Map<number, { at: number; texts: string[] }[]>();
    entries.forEach((entry, at) => {
      const texts: string[] = [];
      mapSaid(entry, field, (text) => (texts.push(text), text));
      if (!texts.length) return;
      const id = entry.conversationId ?? 0;
      const own = conversations.get(id);
      if (own) own.push({ at, texts });
      else conversations.set(id, [{ at, texts }]);
    });
    for (const own of conversations.values()) {
      const covered = coveredRuns(own.flatMap(({ texts }) => texts), held, runsOver, more);
      if (!covered) continue;
      let next = 0;
      for (const { at, texts } of own) {
        const now = covered.slice(next, (next += texts.length));
        if (now.every((text, n) => text === texts[n])) continue;
        let n = 0;
        out ??= [...entries];
        out[at] = mapSaid(out[at]!, field, () => now[n++]!);
      }
    }
  }
  return out ?? entries;
}

/** A run's redactors as TimelineOptions takes them. */
type Cutters = Required<Pick<TimelineOptions, "redact" | "holds" | "webHolds" | "held" | "calls">>;

/** The cutters whose every text is answered by `cutOf`. */
function cuttersOf(values: readonly string[], cutOf: (ask: RowCutAsk) => string | boolean): Cutters {
  // One extra unit distinguishes a complete text from a longer one that redacted clips at the same window.
  // Only the preview has this bound. A held value anywhere in the text can change holds.
  const preview = redactionWindow(values) + 1;
  const held = (value: number | bigint) => heldNumber(value, values);
  return {
    redact: (text) => cutOf({ how: "redact", text: text.slice(0, preview) }) as string,
    holds: (text) => cutOf({ how: "holds", text }) as boolean,
    webHolds: (tool, text) => cutOf({ how: "web", tool, text }) as boolean,
    held,
    calls: {
      result: CALL_RESULT_CHARS,
      redact: (text) => cutOf({ how: "call", text, shown: CALL_RESULT_CHARS }) as string,
      input: (text, shown) => cutOf({ how: "input", text, shown }) as string,
      held,
    },
  };
}

function cuttersOnce(store: Store, runId: string, cut: RowCut, since: number): Cutters {
  const values = cut === "unreadable" ? [] : cut.values;
  const mode = cut === "unreadable" ? "unreadable" : (cut.censusDigest ?? "none");
  const set = `${runId}\0${createHash("sha256").update(JSON.stringify([mode, values])).digest("hex")}`;
  const facts = factsOf(mode, values, cut === "unreadable" ? undefined : cut.madeAt);
  if (cut !== "unreadable") carryCuts(store, runId, set, since, facts);
  // Each names the set it cuts by (cutOfRedactor), so a render by these alone is kept under that set (rendersKept) and
  // sends its long texts to the worker (cutsSettled). A withheld run's are cut here, under no values: nothing of them is
  // shown, and its view is served whatever the worker does.
  const named: NamedCut = { store, set, facts, since, values, here: cut === "unreadable" };
  const cutters = cuttersOf(values, (ask) => {
    const slot = slotOf(ask);
    const kept = cutKept(store.origin, set, slot);
    if (kept !== undefined) return kept;
    const { made, whole } = rowCutRead(ask, values);
    keepCut(named, slot, ask, made, whole);
    return made;
  });
  for (const cutter of [cutters.redact, cutters.holds, cutters.webHolds, cutters.held, cutters.calls.redact!]) cutOfRedactor.set(cutter, named);
  return cutters;
}

/** A kept cut's slot: which cut it is, and the digest of the text it read. A web call's tool is not in it: both tools'
 *  outputs are read alike (web-calls.ts webHeld). */
const slotOf = (ask: RowCutAsk): string => `${ask.how}${"shown" in ask ? ` ${ask.shown}` : ""}\0${createHash("sha256").update(ask.text, "utf16le").digest("base64")}`;

/** What is kept for `slot` of `set`, now the most recently used, its set and itself. */
function cutKept(origin: Store, set: string, slot: string): string | boolean | undefined {
  const held = cutsKept.get(origin);
  const heldSet = held?.sets.get(set);
  const kept = heldSet?.texts.get(slot);
  if (kept?.made === undefined) return undefined;
  held!.sets.delete(set);
  held!.sets.set(set, heldSet!);
  heldSet!.texts.delete(slot);
  heldSet!.texts.set(slot, kept);
  return kept.made;
}

/** The facts of a set of `values`, read once and only when a set is opened or carried to. */
function factsOf(mode: string, values: readonly string[], madeAt: MadeAt = () => undefined): () => CutFacts {
  let facts: CutFacts | undefined;
  return () => (facts ??= { mode, preview: redactionWindow(values) + 1, ...heldApart(values, madeAt) });
}

/** The cuts run `runId` has under the set it was last read by, moved to `set` where they are the same under it, so a token
 *  made or gone while the run works does not have every text of it cut again. A cut moves only when
 *  - nothing was cut of its text (`whole`): no value of the old set and no shape stands in it, so a token that is gone
 *    changes nothing;
 *  - where the two sets read previews of other lengths (their longest values differ), its text is shorter than both, so
 *    each reads all of it;
 *  - and every token `set` holds beside the old set's was made after the text was read (token-made.ts), so none can stand
 *    in it.
 *  Any other text is cut again, and keeps the time it was first read: tokens made one after another would else each find
 *  every text just read. So is every text where a lasting value was saved, changed or removed (any whose time is not
 *  known), and where the census is another. */
function carryCuts(store: Store, runId: string, set: string, since: number, factsNow: () => CutFacts): void {
  const cuts = cutsKept.get(store.origin);
  if (!cuts || cuts.sets.has(set) || servedSince(store) !== since) return;
  // The most recently read is the last in the map.
  const last = [...cuts.sets].findLast(([key]) => key.startsWith(`${runId}\0`));
  if (!last) return;
  const [from, old] = last;
  const facts = factsNow();
  if (old.facts.mode !== facts.mode || old.facts.lasting !== facts.lasting) return;
  const preview = old.facts.preview === facts.preview ? Number.POSITIVE_INFINITY : Math.min(old.facts.preview, facts.preview);
  let before = Number.POSITIVE_INFINITY;
  for (const [token, madeAt] of facts.tokens) if (!old.facts.tokens.has(token)) before = Math.min(before, madeAt);
  const next: CutSet = { texts: new Map(), facts, bytes: setCost(set, facts) };
  for (const [slot, kept] of old.texts) {
    const now = kept.whole && kept.readAt < before && kept.chars < preview ? kept : { ...kept, made: undefined, whole: false };
    next.texts.set(slot, now);
    next.bytes += cutCost(slot, now.made);
  }
  cuts.sets.delete(from);
  cuts.sets.set(set, next);
  cuts.bytes += next.bytes - old.bytes;
  withinBudget(cuts);
}

/** `made` of `ask` kept for `slot` of the named set, unless a run's text was forgotten since its `since` or it alone costs
 *  more than the bound. */
function keepCut({ store, set, facts, since }: NamedCut, slot: string, ask: RowCutAsk, made: string | boolean, whole: boolean): void {
  const origin = store.origin;
  const cost = cutCost(slot, made);
  // A set not kept yet costs its own entry too (setCost).
  const opened = cutsKept.get(origin)?.sets.has(set) ? 0 : setCost(set, facts());
  if (servedSince(store) !== since || cost + opened > cutBudget.bytes) return;
  const keep = cutCopy(made);
  let cuts = cutsKept.get(origin);
  if (!cuts) cutsKept.set(origin, (cuts = { sets: new Map(), bytes: 0 }));
  const texts = cuts.sets.get(set) ?? { texts: new Map<string, KeptCut>(), facts: facts(), bytes: opened };
  cuts.sets.delete(set);
  cuts.sets.set(set, texts);
  // Two reads that cut one text at once keep it once.
  const before = texts.texts.get(slot);
  const freedBefore = before === undefined ? 0 : cutCost(slot, before.made);
  texts.texts.delete(slot);
  texts.texts.set(slot, { made: keep, readAt: before?.readAt ?? Date.now(), whole, chars: ask.how === "redact" ? ask.text.length : 0 });
  texts.bytes += cost - freedBefore;
  cuts.bytes += cost - freedBefore + opened;
  withinBudget(cuts);
}

/** The cuts read longest ago dropped until `cuts` is within its bound. */
function withinBudget(cuts: CutsOf): void {
  // The least recently used go first: the set read or written longest ago, its oldest texts (this set is the newest),
  // and a set left empty with them, its own entry's cost given back.
  for (const [oldSet, old] of cuts.sets) {
    if (cuts.bytes <= cutBudget.bytes) break;
    for (const [oldSlot, oldMade] of old.texts) {
      if (cuts.bytes <= cutBudget.bytes) break;
      const freed = cutCost(oldSlot, oldMade.made);
      old.texts.delete(oldSlot);
      old.bytes -= freed;
      cuts.bytes -= freed;
    }
    if (old.texts.size === 0) {
      cuts.sets.delete(oldSet);
      cuts.bytes -= old.bytes;
    }
  }
}

/** The texts being cut in the worker for each store's readers, by set and slot: a second read of a text waits for the
 *  first's cut, never asks for its own. */
const cutting = new WeakMap<Store, Map<string, Promise<string | boolean>>>();

/** `make(options)`'s rows, its long texts cut off the event loop when `options`' redactors are one set's of cuttersOnce;
 *  any other options' as `make` gives them. A text not kept is cut here while there is room in this turn of the loop
 *  (row-cut-pool.ts inlineRoom); past it, it is noted, and answered for this pass alone by a stand-in that holds none of
 *  it (standIn). A pass that used a stand-in is dropped whole. The noted texts are cut in the worker and `make` runs
 *  again with them, until a pass used none: only that pass's rows are given. A cut the worker refuses is thrown
 *  (RowCutUnserved), so nothing uncut is ever in a row. `make` must be pure; each pass answers at least one more of the
 *  texts the rows are made of, so the passes end. */
async function cutsSettled<T>(options: TimelineOptions, make: (options: TimelineOptions) => Promise<T>): Promise<T> {
  const named = options.redact && cutOfRedactor.get(options.redact);
  const ours = (cutter: object | undefined) => cutter !== undefined && cutOfRedactor.get(cutter) === named;
  if (!named || named.here || !ours(options.holds) || (options.webHolds && !ours(options.webHolds)) || !ours(options.held) || (options.calls && !ours(options.calls.redact))) return make(options);
  const { store, set, values } = named;
  // What the worker made for these rows, whether or not it could be kept for the next read too.
  const answers = new Map<string, string | boolean>();
  for (;;) {
    const missing = new Map<string, RowCutAsk>();
    const { redact, holds, webHolds, held, calls } = cuttersOf(values, (ask) => {
      const slot = slotOf(ask);
      const known = answers.get(slot) ?? cutKept(store.origin, set, slot);
      if (known !== undefined) return known;
      if (inlineRoom(readChars(ask))) {
        const { made, whole } = rowCutRead(ask, values);
        keepCut(named, slot, ask, made, whole);
        return made;
      }
      missing.set(slot, ask);
      return standIn(ask);
    });
    const made = await make({ ...options, redact, holds, webHolds, held, questionRedact: calls.redact, ...(options.calls ? { calls: { ...calls, ...(options.calls.noOutput ? { noOutput: true } : {}) } } : {}) });
    if (!missing.size) return made;
    await cutMissing(named, missing, answers);
  }
}

/** What a text not cut yet reads as in a pass that is dropped: nothing of the text, as long as its cut most often is, so
 *  the pass asks for the texts after it at the lengths the last pass will (timeline.ts inputShown shares its room in
 *  order). */
const standIn = (ask: RowCutAsk): string | boolean =>
  askedWhether(ask) ? false : "x".repeat(Math.min(ask.text.length, "shown" in ask ? ask.shown + 1 : ask.text.length));

/** Each of `missing` cut in the worker, or taken from the read already waiting for it, into `answers` and kept. */
async function cutMissing(named: NamedCut, missing: ReadonlyMap<string, RowCutAsk>, answers: Map<string, string | boolean>): Promise<void> {
  const { store, set, since, values } = named;
  let under = cutting.get(store.origin);
  if (!under) cutting.set(store.origin, (under = new Map()));
  const theirs: Promise<unknown>[] = [];
  const mine = new Map<RowCutAsk, { slot: string; resolve: (cut: string | boolean) => void; reject: (error: unknown) => void }>();
  for (const [slot, ask] of missing) {
    const key = `${since}\0${set}\0${slot}`;
    const other = under.get(key);
    if (other) {
      theirs.push(other.then((cut) => answers.set(slot, cut)));
      continue;
    }
    const waited = new Promise<string | boolean>((resolve, reject) => mine.set(ask, { slot, resolve, reject }));
    const over = () => void (under.get(key) === waited && under.delete(key));
    waited.then(over, over);
    under.set(key, waited);
  }
  const own = cutRowsOffLoop([...mine.keys()], values, (ask, made, whole) => {
    const { slot, resolve } = mine.get(ask)!;
    keepCut(named, slot, ask, made, whole);
    // As kept: a copy that holds no reference to the text it was cut from.
    const copy = cutCopy(made);
    answers.set(slot, copy);
    resolve(copy);
  }).catch((error: unknown) => {
    // The reads waiting for one of these are refused with it; one already told stays told.
    for (const { reject } of mine.values()) reject(error);
    throw error;
  });
  await Promise.all([own, ...theirs]);
}

/** The value set (rowCutsOnce's `set`: the run and its whole cut's digest) and the `since` each of rowCutsOnce's redactors
 *  was made for, by the function: a render's options name the set they cut by only through these, never a caller's own. */
type NamedCut = { readonly store: Store; readonly set: string; readonly facts: () => CutFacts; readonly since: number; readonly values: readonly string[]; readonly here: boolean };
const cutOfRedactor = new WeakMap<object, NamedCut>();

/** What each store's readers last rendered of a run's rows (runTimeline's render, its rows before the passes after it),
 *  one slot per run, cut and options: the journal revision it was rendered at (journalRevisionOf) and its rows. A read
 *  of the same journal under the same cut and options takes them; any new entry, a value saved or rotated since or a
 *  census written (a new set, rowCutsOnce), or other options render again. Kept only for a render whose redactor and
 *  whole-text check are rowCutsOnce's, of one set, with no other function among its options (a caller's own redactor, a
 *  `calls` read's, labels, a live redactor: never kept), so the Whole, rendered with no redactor, is never kept. Dropped
 *  with the run's other texts (forgetServedAnswers), and kept only while no run's text was forgotten since the read that
 *  made its cut began. Each row kept is frozen: a pass after the render makes new rows, never writes into these. */
const rendersKept = new WeakMap<Store, ByteLru<{ readonly at: string; readonly rows: readonly TimelineEvent[]; readonly cost: number }>>();
const rendering = new WeakMap<Store, Map<string, { at: string; since: number; rows: Promise<TimelineEvent[]> }>>();
/** The bound of the render memo (rendersKept): half the cut memo's, read at start. */
export const renderBudget = { bytes: Math.floor(cutBudget.bytes / 2) };
/** What one kept row costs beyond its strings: the object and its numbers and flags, as counted. */
const RENDER_ROW = 128;
/** 2 bytes per UTF-16 unit of every string `value` holds at any depth, its objects' keys among them: a row's own fields
 *  and its nested ones (its usage, a call's arguments, a trigger), however long a writer made them. */
function stringBytesOf(value: unknown): number {
  if (typeof value === "string") return 2 * value.length;
  if (value === null || typeof value !== "object") return 0;
  let sum = 0;
  if (Array.isArray(value)) for (const item of value) sum += stringBytesOf(item);
  else for (const [key, item] of Object.entries(value)) sum += 2 * key.length + stringBytesOf(item);
  return sum;
}

/** The journal revision `entries` (a run's, in log order) are at: how many, the last id, and a hash of every id in order.
 *  A journal only grows, so a read with any entry more or other reads another revision. */
export function journalRevisionOf(entries: readonly EntryLike[]): string {
  let hash = entries.length | 0;
  for (const entry of entries) hash = (Math.imul(hash, 31) + (Number(entry.id ?? 0) | 0)) | 0;
  return `${entries.length}:${String(entries.at(-1)?.id ?? "")}:${hash}`;
}

/** The render memo's slot for a render with `asked` (runTimeline's options, `given` the caller's): its cut's set and
 *  options, or undefined when it is not kept (rendersKept). */
function renderSlotOf(store: Store, given: TimelineOptions, asked: TimelineOptions, cwd: string | undefined, keep: number | undefined): { readonly key: string; readonly since: number } | undefined {
  const cut = given.redact && cutOfRedactor.get(given.redact);
  if (!cut || !given.holds || cutOfRedactor.get(given.holds) !== cut || (given.webHolds && cutOfRedactor.get(given.webHolds) !== cut) || !given.held || cutOfRedactor.get(given.held) !== cut) return undefined;
  for (const [name, value] of Object.entries(asked)) {
    if (name === "redact" || name === "holds" || name === "webHolds" || name === "held" || ((name === "path" || name === "agentLabel") && !given[name])) continue;
    if (typeof value === "function" || name === "calls" || name === "labels") return undefined;
  }
  if (servedSince(store) !== cut.since) return undefined;
  const plain = JSON.stringify(asked, (name, value: unknown) => (value instanceof Map ? [...value] : value));
  return { key: `${cut.set}\0${cwd ?? ""}\0${plain}${keep !== undefined ? `\0light ${keep}` : ""}`, since: cut.since };
}

/** For tests: the render memo's slots for `store` now (rendersKept), each key's run first. */
export function rendersKeptOf(store: Store): { bytes: number; keys: string[] } {
  const kept = rendersKept.get(store.origin);
  return { bytes: kept?.bytes ?? 0, keys: [...(kept?.keys() ?? [])] };
}

/** Freeze and count in short slices before publishing. Insertion and eviction use the finished total. */
async function renderCost(key: string, at: string, rows: readonly TimelineEvent[]): Promise<number> {
  let cost = 2 * (key.length + at.length);
  await visitRows(rows, (row) => {
    Object.freeze(row);
    cost += RENDER_ROW + stringBytesOf(row);
  });
  return cost;
}

/** What the readers of `store` keep of their cuts now: the bytes counted (cutBudget bounds it), the texts and the sets, and
 *  each kept text (its set, its slot and what was made of it), so a test can read that nothing a run wrote is kept. */
export function cutsKeptOf(store: Store): { bytes: number; texts: number; sets: number; kept: { set: string; slot: string; made: string | boolean }[] } {
  const cuts = cutsKept.get(store.origin);
  const kept = [...(cuts?.sets ?? [])].flatMap(([set, of]) => [...of.texts].flatMap(([slot, { made }]) => (made === undefined ? [] : [{ set, slot, made }])));
  return { bytes: cuts?.bytes ?? 0, texts: kept.length, sets: cuts?.sets.size ?? 0, kept };
}

/** For tests: told each time a run's timeline is rendered (runTimeline), with the run's id; never for rows its render
 *  memo gave (rendersKept). */
export const timelineRenders: { seen?: (runId: string) => void } = {};

/** Refused: a Whole served, logged or turned into text. */
export class WholeRefused extends Error {
  constructor(how: string) {
    super(`a run's whole timeline is never ${how}: it is unredacted; serve its rows through the run's redactor`);
    this.name = "WholeRefused";
  }
}

/** A run's timeline rendered whole: settled as asked, no text cap and no redactor, so every held value and secret the run
 *  wrote is in it. It is never served or logged: JSON, text and inspection of it throw (WholeRefused), and it is no row
 *  list to the type checker. Two readers take from it, each through its own redactor or schema: answerOfWhole (a
 *  structured answer's raw text) and wholeAnswers (a cut final answer's text, served through `whole.serve`). */
export class Whole {
  readonly #rows: readonly TimelineEvent[];
  /** Each id's last row's text, indexed in one pass the first time a text is asked for. */
  #textById: Map<string, string | null> | undefined;
  constructor(rows: readonly TimelineEvent[]) {
    this.#rows = rows;
  }
  /** The text of row `id` (its last row of that id), else undefined (no such row) or null (no text). */
  textOf(id: string): string | null | undefined {
    if (!this.#textById) {
      this.#textById = new Map();
      for (const row of this.#rows) this.#textById.set(row.id, row.text);
    }
    return this.#textById.get(id);
  }
  /** The rows to `read`, a reader that gives back no row of them. */
  readWith<T extends string | null>(read: (rows: readonly TimelineEvent[]) => T): T {
    return read(this.#rows);
  }
  toJSON(): never {
    throw new WholeRefused("serialized");
  }
  toString(): never {
    throw new WholeRefused("made text");
  }
  [Symbol.toPrimitive](): never {
    throw new WholeRefused("made text");
  }
  [inspect.custom](): never {
    throw new WholeRefused("logged");
  }
}

/** How a view renders its run's Whole, once per rendering asked (settled or not, text caps): `wholeOf(options)` renders it
 *  over `records` (the records the view read, so the journal is read once) the first time those options are asked for,
 *  and gives the same Whole after. Nothing is rendered until a reader asks. */
export type WholeOf = (options: Pick<TimelineOptions, "settled" | "caps" | "redact">) => Promise<Whole>;
export function wholeOfRecords(store: Store, runId: string, context: Context, records?: Records): WholeOf {
  const made = new Map<string, Promise<Whole>>();
  return (options) => {
    const read = { settled: options.settled, caps: { ...options.caps, text: Number.POSITIVE_INFINITY } };
    // By the held values its texts are covered for (coveredSeams): with none, every reader's is the same one.
    const held = valuesOf(options);
    const key = JSON.stringify([options.settled ?? "unset", read.caps, held.length ? cutOfRedactor.get(options.redact!)!.set : ""]);
    let whole = made.get(key);
    if (!whole) made.set(key, (whole = runTimeline(store, runId, context, read, records, held).then((rows) => new Whole(rows))));
    return whole;
  };
}

/** The answers being cut for each store's readers, by run, row, held value set and `since`: a second view of an answer
 *  waits for the first's cut, never asks for its own. */
const answering = new WeakMap<Store, Map<string, Promise<string>>>();
function answerOnce(origin: Store, key: string, cut: () => Promise<string>): Promise<string> {
  let under = answering.get(origin);
  if (!under) answering.set(origin, (under = new Map()));
  let made = under.get(key);
  if (!made) under.set(key, (made = cut().finally(() => under.delete(key))));
  return made;
}

/** The rows an agent's spoken words are read in. */
const SPOKEN: ReadonlySet<string> = new Set(["text_block", "final_answer"]);

/** `rows` (runTimeline's, rendered with `options`) with each final answer whole, as main served a run's answer: the renderer
 *  cuts a row's text at CAPS.text, and its redactor (`options.redact`, key-refusal.ts redacted) reads only the head a row
 *  shows and cuts the rest, ending what it cut in "..." (short of the cap when it replaced a held value there), or giving
 *  "[redacted]" alone when all it read was redacted. A final answer row at the cap, ending so or reading so is read again
 *  from the journal, settled as the rows were, with no text cap and none
 *  of the rows' redactor, the same row by its id (its entry's), and given through `whole.serve`, which reads every byte
 *  of it and never cuts. Every other row is as it was. What it read is kept only while no run's text was forgotten since
 *  `since` (servedSince, taken before the read began). */
export async function wholeAnswers(store: Store, runId: string, context: Context, rows: TimelineEvent[], options: TimelineOptions, whole: WholeAnswer, since: number, wholeOf: WholeOf = wholeOfRecords(store, runId, context)): Promise<TimelineEvent[]> {
  // The rows' redactor gives exactly "[redacted]" for a text whose head it read was all held or secret-shaped values: the
  // rest of the answer is past what it read, so that row is read again too.
  const cut = (row: TimelineEvent) => row.kind === "final_answer" && row.text !== null && (row.text.length >= CAPS.text || row.text.endsWith("...") || row.text === "[redacted]");
  if (!rows.some(cut)) return rows;
  // Kept by the store a snapshot was taken of: each snapshot's own store is a new object, and would never hit.
  let kept = answersServed.get(store.origin);
  if (!kept) answersServed.set(store.origin, (kept = new ByteLru<string>(() => answerBudget.bytes, (key, served) => CUT_ENTRY + 2 * (key.length + served.length))));
  const keyOf = (row: TimelineEvent) => `${runId}\0${row.id}\0${whole.key}${options.settled ? "" : "\0working"}`;
  // An answer's words never change, but what its conversation says next may go on with its end (coveredSeams): one kept
  // before that was said is read again.
  const runsOver = edgesIn(valuesOf(options));
  const wentOn = (at: number, served: string): boolean => {
    const next = rows.find((row, n) => n > at && SPOKEN.has(row.kind) && row.conversation_id === rows[at]!.conversation_id && row.text)?.text;
    return next !== undefined && next !== null && !served.endsWith("[redacted]") && (next.startsWith("[redacted]") || runsOver(served, next));
  };
  let uncut: Whole | undefined;
  const out: TimelineEvent[] = [];
  for (const [at, row] of rows.entries()) {
    if (!cut(row)) {
      out.push(row);
      continue;
    }
    const key = keyOf(row);
    let served = kept.get(key);
    if (served === undefined || wentOn(at, served)) {
      uncut ??= await wholeOf(options);
      const text = uncut.textOf(row.id);
      if (text === undefined || text === null) {
        out.push(row);
        continue;
      }
      served = whole.serveLong ? await answerOnce(store.origin, `${since}\0${key}\0${createHash("sha256").update(text, "utf16le").digest("base64")}`, () => whole.serveLong!(text)) : whole.serve(text);
      if (servedSince(store) === since) kept.set(key, served);
    }
    out.push({ ...row, text: served });
  }
  return out;
}

/** What was said to a run (its hearing), from the one store's entries, as runs.ts noteTurns fed it from the stream: each
 *  user entry noted in log order, its origin read by the same matcher. */
export async function runHearing(store: Store, runId: string, context: Context): Promise<Hearing> {
  const hearing = new Hearing();
  for (const entry of await runEntries(store, runId, context)) hearing.note(entry);
  return hearing;
}
