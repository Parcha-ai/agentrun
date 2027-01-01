// A run's Timeline as the store path serves it: its journal's rows (store-reads/journal.ts runTimeline) shown by the run's
// one cut (run-cut.ts) the way main's served view showed them (runs.ts show): every row cut of the cut set in the
// renderer (timelineOf's redact, so a cut never leaves a key's head); each call that waited for approval in order;
// a workflow's decision rows among them by time, each
// shown through the same set (decision-rows.ts withDecisions); and each error row read as the run's error is (main's
// servedError): a refused key in plain words (key-refusal.ts keyRefusal), else the provider's words in the error's one
// rule (shownOf: no held value, no loopback address); and its learning row once its learning ended (main's withLearning).
// A run whose hand can't be read back here serves no row. A trigger's row names the trigger as it is now (main's
// servedTriggerRow): its name read by its id from the store at each read, never one the run's launch froze, cut as the
// row's words are; a trigger gone keeps the id the journal wrote.
import type { Context } from "@earendil-works/chord/context";
import { sameRound, TRIGGER_LABELS, type TimelineEvent } from "./timeline/index.js";
import { textOf } from "./heard.js";
import { withoutPersonDay } from "./person-day.js";
import { shownMessage } from "./timeline/timeline.js";
import { isMessageRow, originOf } from "./timeline/origin.js";
import { ASK_TOOL } from "./tools.js";
import type { Offer } from "./questions.js";
import { bookingEntries, type TimelineBookings } from "./in-flight.js";
import { outsideSnapshot, readAheadSaid } from "./read-ahead.js";
import { withDecisions } from "./decision-rows.js";
import { currentLearning, holdsForOk, type ItemStatus, type Learning, secretsShown } from "./learning.js";
import { withDroppedWork, withLearning } from "./learning-run.js";
import { droppedWorkOf, learningChildrenOf } from "./learning-work.js";
import { runLearningEnd } from "./store-reads/learning.js";
import { RowCutUnserved } from "./row-cut-pool.js";
import { widestForm } from "./held-form.js";
import { runCutValues, runErrorWordsOf, underCut } from "./run-cut.js";
import type { MadeAt } from "./token-made.js";
import { answersOf, asksOf, CANCEL_PHASE_ID, type SignInReader, shownOf, stopAsked, withApprovalRows, withAsks, withBudgetRows, withOverCap } from "./run-view.js";
import { offeredTo, offersLive } from "./device-answers.js";
import { launchNow } from "./given-untold.js";
import { launchOf } from "./handed-values.js";
import { capNowOf, type EndData, KINDS, figuresFor } from "./runner/journal-kinds.js";
import { redactedOutputWhole } from "./key-refusal.js";
import { commandRequest } from "./runner/loop.js";
import { type JournalRecords, journalRecords, requestsOf } from "./runner/journal-reader.js";
import { decisionsOverStore } from "./store-reads/decisions.js";
import { runKindAndState } from "./store-reads/runs.js";
import { callCutsOnce, piShaped, runTimeline, servedSince, wholeAnswerFor, wholeAnswers, paneReadsAhead, SERVED_JOURNAL } from "./store-reads/journal.js";
import { FINAL_STATES, type Command, type Store } from "./store/store.js";

export type ServedTimelineDeps = {
  readonly serverSecrets: () => string[];
  /** When a short-lived one of them was made (token-made.ts). */
  readonly madeAt?: MadeAt;
  readonly signIns?: SignInReader;
  /** The server's seal key (ViewDeps.sealKey). */
  readonly sealKey: Buffer | undefined;
  /** The environment a run's model key is read from, with the keys a person saved (withSecrets, as main's plainKey). */
  readonly keyEnv: () => NodeJS.ProcessEnv;
  /** Each learned item's status on an agent's newest learning save (learning-routes.ts statusesOf): what a run held for
   *  its owner's OK reads as it stands there. None: as the merge wrote it. */
  readonly statuses?: (agentId: string) => Promise<ReadonlyMap<string, ItemStatus> | undefined>;
  /** False: no row's words say a cost; its usage alone carries it (TimelineOptions.costWords). */
  readonly costWords?: boolean;
  /** TimelineOptions.deviceAnswers. */
  readonly deviceAnswers?: readonly Offer[];
};

/** The last read of each run's rows asked of a store's readers and not over yet, by run (inTurn). */
const reading = new WeakMap<Store, Map<string, { readonly read: Promise<unknown>; readonly calls: boolean }>>();
/** `read` made once the read of run `runId`'s rows asked before it is over, so one read of a run at a time holds its
 *  journal and its render, however many are asked. It begins after the one before it ended, so its rows are as new as its
 *  own call. One the worker refused (RowCutUnserved) refuses those waiting too: each would wait as long for the same cut. But a
 *  read of the rows alone is made after a refused one of each call whole (`calls`): it cuts less, and may need none of
 *  what was refused. */
function inTurn<T>(store: Store, runId: string, calls: boolean, read: () => Promise<T>): Promise<T> {
  const of = store.origin ?? store;
  let runs = reading.get(of);
  if (!runs) reading.set(of, (runs = new Map()));
  const before = runs.get(runId);
  const mine = before ? before.read.then(read, (error: unknown) => { if (error instanceof RowCutUnserved && (calls || !before.calls)) throw error; return read(); }) : read();
  runs.set(runId, { read: mine, calls });
  const over = () => void (runs.get(runId)?.read === mine && runs.delete(runId));
  mine.then(over, over);
  return mine;
}

/** Run `runId`'s Timeline rows as served: cut by its one cut set, its decision rows among them, its error rows in the
 *  run's error's words; none for a run withheld. `calls`: each call's arguments whole and its output whole to
 *  CALL_RESULT_CHARS too (TimelineOptions.calls), through the same cut, for a reader that grades the run; `"inputs"`, the
 *  arguments alone. */
export function servedTimelineRows(deps: ServedTimelineDeps, store: Store, runId: string, context: Context, calls: boolean | "inputs" = false, bookings?: (read: TimelineBookings) => void): Promise<TimelineEvent[]> {
  return inTurn(store, runId, calls !== false, () => timelineRowsNow(deps, store, runId, context, calls, bookings));
}

/** A row that is a message to the run: a person's, or a trigger's (its row is a phase). */
const isMessage = (row: TimelineEvent): boolean => isMessageRow(row) && (row.kind === "user_message" || row.origin === "trigger");

/** Each message with what its command and its place say of it: the answers picked, linked by the command request, never by
 *  message text (two identical messages can have different answers); and `of`, on each that follows questions asked as a
 *  list (afterChoices) and on each sent with answers, whether or not those can be shown. A message taken again after a
 *  lost runner is the same message, so it says the same. What the server wrote after a person's words for the agent
 *  (`added`) is not theirs, and their row is without it. */
function withQuestionAnswers(rows: TimelineEvent[], commands: readonly Command[], records: JournalRecords, values: readonly string[], redact: (text: string) => string) {
  const { marked, asked } = afterChoices(rows);
  const byRequest = new Map<string, { places: number; shown: TimelineEvent["answers"] }>();
  const addedTo = new Map<string, { words: string; added: string }>();
  for (const command of commands) {
    const { text, added } = (command.body ?? {}) as { text?: unknown; added?: unknown };
    if (command.kind === "steer" && typeof added === "string" && typeof text === "string" && text.endsWith(added)) addedTo.set(commandRequest(command.id), { words: redact(text.slice(0, -added.length).trim()), added });
    const answers = (command.body as { answers?: unknown } | null)?.answers;
    if (command.kind !== "steer" || command.refused !== null || command.takenAt === null || !Array.isArray(answers)) continue;
    const shown = redactedOutputWhole(answers, values);
    // Each place was checked against the question when the message was written.
    const places = answers.reduce((most: number, one: { question?: unknown } | null) => Math.max(most, Number(one?.question) + 1 || 1), 1);
    byRequest.set(commandRequest(command.id), { places, shown: Array.isArray(shown) ? shown : undefined });
  }
  if (!byRequest.size && !marked.size && !addedTo.size) return rows;
  const requests = requestsOf(records);
  const requestOf = (row: TimelineEvent) => requests.get(Number(row.id.split(":")[1]));
  const ofRequest = new Map<string, number>();
  for (const [row, of] of marked) {
    const request = requestOf(row);
    if (request !== undefined) ofRequest.set(request, of);
  }
  // What stands after the server's line (the names of files), out of the whole message: the row's own cut may have taken it.
  const namesAfter = (row: TimelineEvent, { words, added }: { words: string; added: string }): string => {
    const entry = records.entries.find(one => `${one.conversationId}:${one.id}` === row.id);
    // As its row was read: a CLI harness keeps a message in a shape of its own.
    const [shaped] = entry ? piShaped([entry as never]) : [];
    const whole = withoutPersonDay(redact(textOf(shaped?.model?.[0])));
    return whole.startsWith(words + added) ? whole.slice(words.length + added.length) : "";
  };
  return rows.map(served => {
    if (!isMessage(served)) return served;
    const request = requestOf(served);
    const added = request === undefined ? undefined : addedTo.get(request);
    const row = !added || served.text === null ? served : { ...served, text: shownMessage(added.words + namesAfter(served, added)) };
    const sent = request === undefined ? undefined : byRequest.get(request);
    const of = marked.get(served) ?? (request === undefined ? undefined : ofRequest.get(request)) ?? (sent && (asked.get(served) ?? sent.places));
    return of === undefined ? row : { ...row, ...(sent?.shown ? { answers: sent.shown } : {}), of };
  });
}

/** What an agent does next: a row of these after its question says it went on. */
const WENT_ON: ReadonlySet<TimelineEvent["kind"]> = new Set(["thinking", "text_block", "tool_use", "final_answer"]);

/** `marked`: the messages that stand after questions asked as a list and before the agent went on, each with how many
 *  questions the round asked. By place in the whole timeline, so it holds whichever way a message came and whatever the
 *  server knew when it was written. The question's own call opens it, so a message sent while another call of the round
 *  still runs is there too; so does its waiting row, for a program that called on from a script before the round ended.
 *  Words or a call of the asking conversation in another round close it. A row that names no round (a program's words
 *  beside its call) does so only once a message came: until then the run still waits.
 *  `asked`: each message's newest such list before it, open or not. */
function afterChoices(rows: readonly TimelineEvent[]): { marked: Map<TimelineEvent, number>; asked: Map<TimelineEvent, number> } {
  const marked = new Map<TimelineEvent, number>();
  const asked = new Map<TimelineEvent, number>();
  let open: { at: TimelineEvent; uses: TimelineEvent[]; of?: number; answered: boolean } | undefined;
  let newest: number | undefined;
  for (const row of rows) {
    const mine = open !== undefined && row.conversation_id === open.at.conversation_id;
    if (isMessage(row)) {
      if (newest !== undefined) asked.set(row, newest);
      const of = open && mine ? open.of ?? choicesOf(open.uses) : undefined;
      if (of === undefined) continue;
      marked.set(row, of);
      open!.answered = true;
    } else if (row.kind === "waiting" && row.of !== undefined) {
      open = { at: row, uses: [], of: row.of, answered: false };
      newest = row.of;
    } else if (row.kind === "tool_result" && open && mine && row.tool_status === "failed") {
      open.uses = open.uses.filter((use) => use.tool_use_id !== row.tool_use_id);
    } else if (WENT_ON.has(row.kind)) {
      const beside = open !== undefined && mine && sameRound(open.at, row);
      if (open && mine && !beside && (open.answered || row.round !== undefined)) open = undefined;
      if (row.kind === "tool_use" && row.tool_name === ASK_TOOL) {
        if (open && beside) open.uses.push(row);
        else open = { at: row, uses: [row], answered: false };
        newest = choicesOf(open.uses) ?? newest;
      }
    }
  }
  return { marked, asked };
}

/** How many questions a round's calls ask, when one of them asks as a list. The waiting row's own rule (withAsks): choices
 *  that could not be used are left out of a question, and it is asked as a list all the same. */
const choicesOf = (uses: readonly TimelineEvent[]): number | undefined =>
  uses.some((use) => use.questions?.length) ? uses.reduce((sum, use) => sum + (use.questions?.length || 1), 0) : undefined;

async function timelineRowsNow(deps: ServedTimelineDeps, store: Store, runId: string, context: Context, calls: boolean | "inputs", bookings?: (read: TimelineBookings) => void): Promise<TimelineEvent[]> {
  // The run's rows, its decisions, its learning end and the triggers' names, all read in one snapshot of the store (one
  // moment, whatever the run's runner writes meanwhile): a row from before an answer never sits beside one from after it.
  // The snapshot makes the reads alone (timelineReadsAhead) and commits; the rows render after it, over the reads it kept
  // (read-ahead.ts outsideSnapshot), so no transaction is open while a long run's rows render. A read it did not make
  // builds them again inside one snapshot, said on a read_ahead_missed line (reader=timeline).
  // They are rendered under the run's cut, which is read before the snapshot and again after it (underCut): the cut only
  // grows, so a cut that is the same after holds every value saved before the rows were read. Its whole answers are kept
  // only while no run's text was forgotten since it began (servedSince: a purge it overtook).
  const since = servedSince(store);
  const read = await underCut(() => runCutValues(deps, store, runId), async (cut) => {
    if (cut === "unreadable") return undefined;
    const { values } = cut;
    // Each text cut once per held value set (callCutsOnce): a reader that follows the run cuts only what an earlier read had not.
    const { redact, holds, webHolds, held, calls: wholeCalls } = callCutsOnce(store, runId, cut, since);
    return { values, redact, ...(await outsideSnapshot(store, (snapshot) => timelineReadsAhead(snapshot, runId, context, !!bookings), async (snapshot) => {
      // The rows a person reads: each call that waited for approval in order (held, your approval, what came of it), its
      // arguments and the person's notes through the cut (run-view.ts withApprovalRows), as main's served Timeline read them.
      // A call asked before an end in the journal reads withdrawn in that end's words; a stopped or failed run's (states no
      // reopen leaves) whose journal holds no end, by its row (answersOf `final`).
      const run = await snapshot.runs.get(runId);
      const ended = run ? FINAL_STATES.includes(run.state) : false;
      const records = await journalRecords(snapshot.readJournal(runId, SERVED_JOURNAL), context);
      // A question the agent asked (ask_person) and waits on: its waiting row after the call's result (run-view.ts withAsks), as
      // the run's view carries it and main's served Timeline did, so the console's "The agent asks" box reads that question,
      // never an earlier wait's words.
      // Its final answer whole, as the run's view serves it (store-reads/journal.ts wholeAnswers): a row's cut is no answer's.
      // A run that ended is read settled, as its view reads it: nothing of it is in flight, so a request it left unanswered
      // is a cost unknown, never one still running; its usage row says its cost, never what it has cost so far.
      // Over is not final: an agentic run a person stopped is final in the store but reads running in its view (readRun: its
      // turn is over, the run can go on), and its usage row says what it has cost so far there, so here too. Its kind and
      // state alone: the rows read no spend (a running run's is its whole journal's).
      const view = await runKindAndState(snapshot, runId);
      // And every call still waiting once a stop is asked and not yet taken, as the run's view reads it (stopAsked).
      const commands = await snapshot.commands(runId, 0);
      const final = run?.state === "stopped" || run?.state === "failed" ? run.state
        : stopAsked(view, run, commands) ? "stopped" as const : undefined;
      // A call's arguments, or a web call's output, split across two strings are withheld whole in every read, with calls
      // or without (TimelineOptions.holds).
      const costWords = deps.costWords !== false;
      const launch = await launchOf(snapshot, runId);
      const options = { ...(offersLive(launch) ? { live: true } : {}), redact, holds, webHolds, held, settled: ended, ended: view ? view.state !== "running" : false, ...(costWords ? {} : { costWords }), deviceAnswers: offeredTo(deps.deviceAnswers, launch && (await launchNow(snapshot, runId, launch, process.env))), ...(calls ? { calls: calls === "inputs" ? { ...wholeCalls, noOutput: true as const } : wholeCalls } : {}) };
      const timeline = await wholeAnswers(snapshot, runId, context, await runTimeline(snapshot, runId, context, options), options, wholeAnswerFor(values), since);
      // A run whose booked spend passed its cap says so, by how much, after its usage row (run-view.ts withOverCap, as main's
      // served Timeline did): at the cap as it stands (a raise taken counts, capNowOf).
      const capNow = capNowOf(launch?.maxCostUsd, records.entries);
      const overCap = capNow === undefined ? timeline : withOverCap(timeline, capNow, { costWords });
      // Each pause at its cap shown as the server's row, and the one it stands at now as its waiting row (withBudgetRows).
      const capped = withBudgetRows(overCap, figuresFor(commands)(records.entries) as never, { ended });
      const rows = withApprovalRows(withQuestionAnswers(withAsks(capped), commands, records, values, redact), asksOf(records.entries), answersOf(records.entries, { final }), redact);
      // A workflow's decisions: their rows among the model nodes' by time, each text shown through the cut set, with as many
      // characters held back from a text stored cut as a held value takes in its widest form (main's decisionShown).
      const receipts = await decisionsOverStore(snapshot, runId, context).catch(() => null);
      const decisionShown = { redact, hold: widestForm(values) };
      const own = receipts === null || receipts.length ? withDecisions(rows, receipts, decisionShown, { ended, costWords }) : rows;
      // Cancelling at a question can end the run without another journal entry. Give followers a new row at the
      // committed end. A stop can later become a cancellation in place (cancelStopped). Only new ends record
      // the phase, so reading an older journal after upgrade leaves its timeline unchanged.
      const stopped = run?.outcome === "cancelled" ? records.entries.findLast((entry) => entry.kind === KINDS.end)?.data as EndData | undefined : undefined;
      if (stopped?.cancelPhase && run && run.endedAt !== null) {
        const timestamp = new Date(run.endedAt).toISOString();
        own.push({
          id: CANCEL_PHASE_ID, timestamp, created_at: timestamp, kind: "phase", origin: "server", summary: "Run cancelled",
          agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null,
          tool_result_preview: null, tool_result_size_bytes: null, text: null,
        });
      }
      // The run's learning end, once its learning merged or dropped (runLearningEnd), and each piece of its learning work
      // that dropped before it started (learning-work.ts: its cap left too little for it).
      const end = await runLearningEnd(snapshot, runId);
      const dropped = droppedWorkOf(await learningChildrenOf(snapshot.settings, runId));
      // Each trigger the rows name, read once for this read: its name now, or none for one gone.
      const names = new Map<string, string | undefined>();
      for (const row of own) if (row.trigger && !names.has(row.trigger.id)) names.set(row.trigger.id, (await snapshot.triggers.get(row.trigger.id))?.name);
      const activity = bookings && run && !ended ? await snapshot.runs.timelineActivity(runId) : undefined;
      return { run, own, end, dropped, names, booked: activity && { activity, since, entries: bookingEntries(records.entries) } };
    }, readAheadSaid("timeline", runId))) };
  });
  if (!read) return [];
  if (read.booked) bookings?.(read.booked);
  const { values, redact, run, own, end, dropped, names } = read;
  // An error row reads as the run's error does (run-cut.ts runErrorWordsOf, main's errorWords): a refused key in plain
  // words, else no held value and no loopback address. Read after the snapshot, through the server's own handles (the
  // agent's sign-ins), which the snapshot's connection would hold up.
  const workflow = (await runKindAndState(store, runId))?.kind === "workflow";
  const words = await runErrorWordsOf(deps, store, runId, { workflow });
  if (words === "unreadable") return [];
  // The run's learning row (learning-run.ts withLearning, main's row): what the end held for the owner's OK read as the run's
  // view reads it (on its agent's folder's main), its words cut by the same set.
  const learning = end ? (holdsForOk(end as Learning) && run && deps.statuses ? currentLearning(end as Learning, await deps.statuses(run.agentId)) : (end as Learning)) : undefined;
  const learned = withDroppedWork(withLearning(own, learning, secretsShown(values)), dropped);
  // A refused key's plain words are its summary and its text alike; any other error keeps each in the one rule.
  const shown = shownOf(values);
  return learned.map((row) => {
    if (row.trigger) return named(row, names.get(row.trigger.id), redact);
    if (row.kind !== "error") return row;
    const said = row.text ? words(row.text) : undefined;
    if (said !== undefined && said !== shown(row.text!)) return { ...row, summary: said, text: said };
    return { ...row, ...(row.summary ? { summary: shown(row.summary) } : {}), ...(said !== undefined ? { text: said } : {}) };
  });
}

/** The reads servedTimelineRows' rows are built over, made in the snapshot: the run's row and its revision (its kind and
 *  state, no spend), its journal (read once; runTimeline and wholeAnswers read it again by the same calls, which find it
 *  kept), its command rows, its catalog's pins (runTimeline's runCatalog), its launch and whether it is on a disk by now,
 *  its decisions, its learning end and learning work, and each trigger its journal names (a firing's own origin, or a
 *  marker's). Reads and their decoding alone: no row is rendered here. */
async function timelineReadsAhead(store: Store, runId: string, context: Context, bookings: boolean): Promise<void> {
  const run = await store.runs.get(runId);
  if (bookings && run && !FINAL_STATES.includes(run.state)) await store.runs.timelineActivity(runId);
  const records = await journalRecords(store.readJournal(runId, SERVED_JOURNAL), context);
  await paneReadsAhead(store, runId, records.entries);
  await runKindAndState(store, runId);
  await store.commands(runId, 0);
  await store.mcp.pin(runId);
  if (run) await store.agents.revision(run.revisionId);
  const launch = await launchOf(store, runId);
  if (launch) await launchNow(store, runId, launch, process.env);
  await decisionsOverStore(store, runId, context).catch(() => null);
  await runLearningEnd(store, runId);
  await learningChildrenOf(store.settings, runId);
  const triggers = new Set<string>();
  for (const entry of records.entries) {
    const origin = originOf((entry.data as { origin?: unknown } | undefined)?.origin);
    if (origin?.kind === "trigger") triggers.add(origin.trigger_id);
  }
  for (const id of triggers) await store.triggers.get(id);
}

/** A trigger's row as served: "<label> <its name>: <its first line>", the name on its trigger too, for a trigger that has
 *  one now (`given`, read by its id), cut by the run's redactor first (a key pasted into a trigger's name never shows)
 *  and on one line; as the journal wrote it, "<label> <its id>: …", for one that is gone. */
function named(row: TimelineEvent, given: string | undefined, redact: (text: string) => string): TimelineEvent {
  const { id, source } = row.trigger!;
  const name = given === undefined ? undefined : redact(given).replace(/\s+/g, " ").trim();
  const label = TRIGGER_LABELS[source];
  const written = `${label} ${id}: `;
  return name && row.summary?.startsWith(written) ? { ...row, summary: `${label} ${name}: ${row.summary.slice(written.length)}`, trigger: { ...row.trigger!, name } } : row;
}
