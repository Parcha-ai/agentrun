import { ADAPTER_API, IMPORTED_API } from "../message-api.js";
import { withoutPersonDay } from "../person-day.js";
import { USER_DENIED_OPENING } from "../refusal-words.js";
import { LIVE_TOOL } from "../device-kinds/index.js";
import { type Answer, type Offer, type Question, asCalled, questionsOf, withoutServerLines } from "../questions.js";
import { sandboxEvent, type SandboxEvent } from "./sandbox.js";
import { legacyCapRefusal, proxyAnswerOf, requestOutcomeOf } from "./legacy-cap-refusal.js";
import { BROWSER_OPENERS, BROWSER_STEPS, callFailed, endsTurn, failedWith, inputPreview, isCatalogTool, labelOf, outcomeOf, resultFieldsOf, type ResultFields, runningLabelOf, refusedLabel, savedPaths, saysFailure, type LabelFn, type ToolResultView } from "./labels.js";
import { answerField, cut, firstLine, firstSentence, json, obj, saidSummary, scrubbedCut, scrubUrls, str, utf8Bytes, type Obj } from "./util.js";
import { BESIDE_SUFFIX, COMPUTER_NOTE, isMessageRow, isPersonShellRow, NOTE_SUFFIX, originMatcher, SERVER_REASONS, TRIGGER_LABELS, type TriggerSource } from "./origin.js";
import type { ComputerCallRow } from "./computer.js";
import { type FailureCause, isFailureCause } from "../runner/failure-cause.js";
import { isWebCall, webHeld, webShownOf, webWithin } from "./web-calls.js";
import { moveRequestUsage, usageRead, type Clamp, type RequestCostEvent, type RequestPrice, type RequestUsageState, type Tokens, type UsageRead } from "./request-usage.js";

/** The bridge records its limit too. Only the lengths of the original text belong on the timeline. */
export function resultCut(value: unknown): TimelineEvent["tool_result_cut"] {
  const { kept, whole } = obj(value) ?? {};
  return typeof kept === "number" && Number.isSafeInteger(kept) && kept >= 0 &&
    typeof whole === "number" && Number.isSafeInteger(whole) && whole > kept ? { kept, whole } : undefined;
}

export type TimelineKind =
  | "thinking" | "text_block" | "tool_use" | "tool_result" | "phase"
  | "subagent_started" | "subagent_progress" | "subagent_completed" | "final_answer" | "error"
  | "user_message" | "waiting" | "usage"
  /** A workflow decision: a judge's answers or a route's branch (serve's decision rows). */
  | "decision"
  /** Where a run's learning ended: merged or dropped (serve's learning row). */
  | "learning"
  /** A tool call that waited for a person's approval, after its result's row (serve's tool gate). */
  | "tool_approval_requested";

/** What a `phase` row says it is (`TimelineEvent.phase`). */
/** The ones a host's own step says itself, kept beside its words (HOST_PHASE's `tells`). */
const HOST_STEPS = ["computer_starting", "computer_ready", "computer_kept", "computer_replaced", "computer_replaced_folder_kept", "computer_held"] as const;
export type HostStep = (typeof HOST_STEPS)[number];
const isHostStep = (tells: unknown): tells is HostStep => (HOST_STEPS as readonly unknown[]).includes(tells);
export const PHASES = ["runner_claimed", "turn_lost", "model_note", ...HOST_STEPS, "computer_replaced_note", "cap_near", "free_limit_near", "browsers_released", "browsers_unreleased", "folder_sync_failed", "folder_sync_landed", ...SERVER_REASONS, "approval_declined"] as const;

/** The public `TimelineEvent` (its 13 base fields) plus the open additions, all optional. */
export type TimelineEvent = ResultFields & {
  id: string;
  timestamp: string;
  created_at: string;
  kind: TimelineKind;
  summary: string | null;
  agent_label: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  tool_status: "success" | "failed" | null;
  tool_input_preview: string | null;
  /** The preview is what the agent says of the call (its `description`), not what it ran or read. */
  tool_input_described?: true;
  tool_result_preview: string | null;
  tool_result_size_bytes: number | null;
  /** Original characters kept for the model and total before AgentRun cut the result. External cuts are unknown. */
  tool_result_cut?: { kept: number; whole: number };
  text: string | null;
  sandbox?: SandboxEvent;
  /** Log order inside the run; a page sorts by it, never by time. */
  seq?: number;
  conversation_id?: number;
  /** The assistant entry whose calls these are. */
  round?: number;
  /** A nested call's caller, or a subagent's spawning call. */
  parent_tool_use_id?: string;
  /** The browser session a hand-over is about, as a tag; never a URL. */
  session?: string;
  /** The file a "Saved" phase row is about. */
  path?: string;
  /** `server` on the row of a message the server wrote into the run, `trigger` on a trigger's (origin.ts): a `phase` row,
   *  which counts, as a person's `user_message` does, as the message its turn took (`isMessageRow`). */
  origin?: "server" | "trigger";
  /** `user_shell` on the `tool_use` and `tool_result` rows of a person's own command in the run's computer (USER_SHELL):
   *  theirs, not the model's, and never a message the run took. */
  source?: "user_shell";
  /** On a trigger's row (`origin: "trigger"`) alone: its trigger, from the message's origin, so a client labels the row
   *  by its source without reading its summary. `name`, the trigger's name as it is now, is serve's to add (this
   *  projector writes its id): the one the summary shows, so a client drops exactly that prefix, colons and all. */
  trigger?: { id: string; source: TriggerSource; owner: boolean; name?: string };
  /** `true` on the server's `phase` row of a spend cap's refusal for room (serve), "Paused at the run's cap", origin
   *  server and its id ending NOTE_SUFFIX: the request was not sent and the run paused for a raise; a pause, never a
   *  failure, whether the run waits on its cap now or was raised since. */
  paused?: true;
  /** On the `error` row of the turn a CLI harness's run failed in, the class of its failure, as the run's own error says it. */
  reason?: FailureCause;
  /** `true` on a `phase` row that is a turn's error: what a harness reported as one, on a run or sub-agent that went on. */
  turn_error?: true;
  /** On a `phase` row, what it tells, for the ones a client needs to know without reading the summary: `runner_claimed`,
   *  a runner took the run up, never which runner; `model_note`, the server told the run's model where its computer
   *  reaches or where the run's files are, or that a person stopped a background command there, which asks nothing of a
   *  person; `computer_starting`, the run's computer is being made or connected to; `computer_ready`, it is there, and
   *  nothing was lost with one before it; `computer_kept`,
   *  it is there, the one kept while the run waited; `computer_replaced`, it is there in place of an earlier one, whose
   *  contents are not on it (`computer_replaced_folder_kept`: the run's folder is); `computer_held`, the run pauses and
   *  its computer is kept for it. The server's notes (`origin` `server`): `computer_replaced_note`, the model was told of
   *  the replacement its computer's own row says; `cap_near` and `free_limit_near`, it was told to finish near the run's
   *  spend cap or its free-request limit; `browsers_released`, browsers a create left running were let go, and
   *  `browsers_unreleased`, not all of them: one could not be, or its create still runs;
   *  `folder_sync_failed`, the last copy of the run's files did not land; `folder_sync_landed`, the files such a copy left
   *  are saved now. The server's messages: why it wrote one
   *  (origin.ts ServerReason, and `approval_declined`). */
  phase?: (typeof PHASES)[number];
  /** `true` on the `tool_result` row of a call refused before it ran (its host's mark, CALL_REFUSED: a gate's deny, a
   *  person's, a call held for an approval the run ended or stopped without): it never ran, so it never failed, though
   *  `tool_status` stays `failed` (it did not do its work). A client shows it apart from a call that ran and failed. Also
   *  on a script's (codemode) or a tools_call's row that stopped at such a call (its host tool answered `refused`). */
  refused?: true;
  /** `true` on the `tool_result` row of a call that was cut off before it ended: by a stop or a cancel of the run, or
   *  because the process running it ended. It may have done none or part of its work, and it did not fail by itself, though
   *  `tool_status` stays `failed` (null on one the run's end closed). Never on a call that ended with an error of its own.
   *  Also `true` on a `final_answer` row whose turn ended `interrupted` (stopped while the model was writing, read from
   *  `agentrun.turn.end` or `adapter.turn_end`, never from text appearance), never on a completed turn, a host refusal
   *  (`stop`), or a turn cut at the model's output limit (`result.cut`). */
  interrupted?: true;
  /** `true` on an `interrupted` `tool_result` row that a stop or a cancel of the run cut. Never on one a lost process, a
   *  restart or a limit of the run's own cut, nor on a row written before this was kept. */
  stopped?: true;
  /** On the usage row, the run's cost. On a paid tool's charge row (a `phase` naming the tool), that charge alone. On a
   *  browser call's `tool_use` row, every browser charge booked under that call (BROWSER_CHARGE): its session's time
   *  since its last charge, and its release's when it was the session's last call. `requests` is 0 on all but the usage
   *  row. `so_far_usd` and `unpriced` (costsofar/1): while `usd` is null, the sum of every charge whose cost is known, and how
   *  many charges have no known cost (model requests cut, stopped, still pending or with no price, and paid tool calls
   *  charged an unknown amount or cut). Beside `upper_bound`, the sum of the charges' own figures (never a hold) and how
   *  many requests `usd` counts at their hold. Absent when `usd` is known and exact. `free`, on the usage row: its $0 is
   *  because every model request went to a free model (one whose known price is $0 for every token), each booked so;
   *  absent otherwise. `upper_bound`, on the usage row: `usd` counts a request cut with no answer at what was held for it,
   *  the most it can have cost, so the run cost at most `usd`; absent otherwise. A reader that joins this row with more
   *  charges takes it apart by those figures (serve's usageParts), never `usd` as spend. */
  usage?: { usd: number | null; requests: number | null; so_far_usd?: number; unpriced?: number; not_metered?: number; free?: true; upper_bound?: true };
  /** On a learned workflow call's `tool_result` row (learned_workflow): each of the workflow's nodes that ran, as the
   *  workflow DSL ended it, in order (store-reads/journal.ts withLearnedNodes). This projector writes none. */
  learned_nodes?: { label: string; kind: string; status: string; duration_ms: number; model?: string; tier?: string }[];
  /** On a tool call's `tool_result` row: each computer protocol call the tool made, in order (serve's computer-calls.ts):
   *  its method, when it started, the app it named, whether it answered, its ms, its error's code, and for ui.act each
   *  step's kind, the element it acted on (role and name, as the run's observes showed it), a key step's chord, a nav
   *  step's place, its route and readback. Never a typed or set value or an answer's bytes. `computer_calls_dropped`
   *  counts the calls past the record's bound. This projector writes none (store-reads/journal.ts withComputerCalls). */
  computer_calls?: readonly ComputerCallRow[];
  computer_calls_dropped?: number;
  /** On a `tool_use` row of a timeline read with `calls` (TimelineOptions): the call's arguments, each string as
   *  `calls.input` makes it of the arguments as the call came (else as the rows show them), its names and values
   *  together cut at `calls.result` characters (inputShown), the bound its output has (a grader reads a long write whole: an issue body, a note, a
   *  posted digest). Absent when `holds` withholds them whole. */
  tool_input?: Obj;
  questions?: Question[];
  answers?: Answer[];
  first?: number;
  of?: number;
  /** On a `tool_result` row of a timeline read with `calls`: the call's output whole to `calls.result` characters (its
   *  head past that), as `calls.redact` makes it, its URLs' query values elided as the preview's are; a web call's every
   *  url, its long texts cut to fit (CALL_RESULT_CHARS). */
  tool_result_text?: string | null;
  /** On a media program's `media.run` call's `tool_use` row alone: the job it is, read from the run's journal
   *  (store-reads/media-jobs.ts withMediaJobs). This projector writes none. */
  media_job?: MediaJobRow;
};

/** A media program's paid job as its run's rows say it (store-reads/media-jobs.ts). `index`: its place among the program's
 *  calls (1 for the first, whatever kind; a gap is a call that made no job). `status`: `running` while the run is live and
 *  the job open; `completed`, its answer recorded; `refused`, no job was made (the cap's room, the gateway's refusal); `failed`,
 *  fal refused its input; `stopped`, the run was stopped or cancelled while it was open; `unknown`, the run ended with no
 *  record of how it went. `reason`: the host's named kind, only where a persisted entry names it. `outputs`: a completed
 *  job's output files, counted. `meter` and `runner_metered_usd`: the runner's own accounting of its charge, never a bill. */
export type MediaJobRow = {
  index: number;
  model: string;
  status: "running" | "completed" | "refused" | "failed" | "stopped" | "unknown";
  reason?: string;
  outputs?: number;
  meter: "metered" | "pending" | "unknown" | "none";
  runner_metered_usd?: number;
};

/** A pi conversation entry as stored: `pi.assistant`, `pi.tool-result`, a host's own kind. */
export type EntryLike = { /** The request whose answer holds a call the loop's record kept: its calls are one round. */ recordedRound?: number; kind: string; id?: number; conversationId?: number; model?: readonly Obj[]; data?: unknown; /** A call the loop's record kept, shaped as a model's answer (store-reads/journal.ts piShaped): shown as one, never a model request. */ recordedCall?: true; /** The call of the harness's own a recorded call ran inside (CallStartData.parent: Codex's code-mode `exec`). */ parentCall?: string; /** A recorded call that started a sub-agent, and its result: its conversation, whose rows are under the call from its start. It is no step of the turn it stands in. */ spawns?: number };
/** The call a nested call (the kernel's NestedCalls: a script's, tools_call's) was made in, read off its id
 *  (`<callId>/<key>`); undefined for a call the model made itself. */
export const nestingCallOf = (callId: string): string | undefined => {
  const at = callId.lastIndexOf("/");
  return at > 0 ? callId.slice(0, at) : undefined;
};
/** A pi `AgentEvent`, as `watchEvents` yields it and `GET /events` serves it. */
export type AgentEventLike = { type: string; [key: string]: unknown };

/** The base caps, so a row is the same on both sides. `thinking` cuts the first sentence of a thinking summary. */
export const CAPS = { summary: 500, preview: 500, text: 2000, thinking: 100 };

/** A person's message as its `user_message` row's text shows it: without the server's lines to the agent
 *  (withoutServerLines), trimmed, then cut at `max` (CAPS.text). The one rule
 *  every such row is made by, so a reader that pairs a row with the message it came from (runner/learning-end.ts
 *  messagesOf) reads the message's text by it, never by a rule of its own. */
export const shownMessage = (text: string, max: number = CAPS.text): string => cut(withoutPersonDay(withoutServerLines(text)).trim(), max);
/** The most of a call's output a read for a grader shows (`calls`, tool_result_text): most of what a grader's whole
 *  prompt takes (template-eval.ts GRADER_PROMPT_MAX), so a grader judges what the run read, not a head of it; the grader's own
 *  fit (fitCalls) shares that room among the calls. The run's redaction reads it in pieces of an answer's size
 *  (key-refusal.ts redactedCall), so a long head costs no more a pass than a short one. Past it, a tool's output's head; a
 *  web call's is not its head: a
 *  web_search's every result keeps its url, title and published date, and a web_fetch its url and title, their snippets
 *  and page text cut to fit (web-calls.ts), past this only when its urls alone pass it. */
export const CALL_RESULT_CHARS = 120_000;

/** The most rows a `calls=whole` timeline page holds, and its default: each row's result, or the names, values and
 *  brackets of its call's arguments together (tool_input, inputShown), may be CALL_RESULT_CHARS long. */
export const CALLS_PAGE_ROWS = 100;

/** A host's marks of a model request: as it leaves (written before it does), and as its stream ends aborted. A request
 *  that answered or failed has a `pi.assistant` entry; one aborted before its first content has none; a start with no
 *  end and no entry is in flight when it is the latest, unless the run is settled, and was cut by a crash when a later
 *  one followed it or the run settled without it. A cut request's cost is unknown. */
export const REQUEST_STARTED = "agentrun.request_started";
/** An end with `unsent: true` withdraws its start: the request was refused after its mark, and never left. One with
 *  `atMostUsd` was booked at its hold, the most it can have cost; one with `usd` (a request our side stopped part way) at
 *  that figure, its cost. Either prices the request's stopped answer, written before or after it. */
export const REQUEST_ENDED = "agentrun.request_ended";
/** What a request with no `pi.assistant` entry of its own cost (a side request, marked with a `request` label: pi's
 *  compaction summary, `"compaction"`, or a tool's own model request, such as a web search's): `usd`, or null when
 *  unknown. It closes that request, as an entry closes a generation's. `failed`: the request failed, and its counts are
 *  taken as they are, as a failed answer's are. */
export const REQUEST_COST = "agentrun.request_cost";
/** A request the host refused before it left (the run was cancelled): pi answers it with an error entry, which is not a
 *  request and not a failure to show, so the timeline skips the error entry that answers each refusal. */
export const REQUEST_REFUSED = "agentrun.request_refused";
/** A model request of a pane's CLI that the session's model proxy refused before it was sent (its policy's refusal,
 *  ModelProxyOptions.onRefused): `{ status, message, at }`, the status and words its client was answered. It reached no
 *  provider, so nothing bills it. The CLI writes its own error for it in its transcript; the first error after this mark
 *  that carries its words is that refusal's row: not sent, costing nothing, no request. Another error keeps its own note. */
export const MODEL_REQUEST_UNSENT = "agentrun.model_request_unsent";
/** The key a host sets in a tool result's `details` (which only a reader of the result sees, never the model) when the
 *  call was refused before it ran (a gate's deny, a person's): `{ [CALL_REFUSED]: true }`. Its rows read as refused, the
 *  call in plain words ("Refused: write deny.md"), never as a call that ran and failed ("Wrote deny.md failed"). */
export const CALL_REFUSED = "agentrun.refused";
/** The key a host sets in a tool result's `details` when nothing ended the call and the run's end closed it (a harness's
 *  call that only nests calls, open when the run stopped: Codex's `exec`): `{ [CALL_ENDED_WITH_RUN]: true }`. It has no
 *  outcome, so its row reads interrupted with no status (`tool_status` null), never failed. */
export const CALL_ENDED_WITH_RUN = "agentrun.ended-with-run";
/** The key a host sets in a tool result's `details` when the call was cut off before it ended (a CLI's call whose record
 *  ends `interrupted`): `{ [CALL_INTERRUPTED]: true }`. pi says it by a diagnostic's code instead (CUT_CODES). */
export const CALL_INTERRUPTED = "agentrun.interrupted";
/** The key a host sets beside CALL_INTERRUPTED or CALL_ENDED_WITH_RUN when a stop or a cancel of the run is what cut the
 *  call: `{ [CALL_STOPPED]: true }`. pi says it by its `aborted` diagnostic instead. */
export const CALL_STOPPED = "agentrun.stopped";
/** pi-durable's diagnostic codes of a call cut off before it ended: an abort (a stop, a cancel), or its process gone. */
const CUT_CODES = new Set<unknown>(["aborted", "interrupted", "abandoned", "restart_limit"]);
const cutBy = (diagnostics: unknown) => Array.isArray(diagnostics) && diagnostics.some((diagnostic) => CUT_CODES.has(obj(diagnostic)?.code));
/** Whether a result is a call's refusal before it ran: an error its host marked so in its details (CALL_REFUSED),
 *  read by that field, never by its words. */
const refused = (view: { isError: boolean; details?: unknown }) => view.isError && obj(view.details)?.[CALL_REFUSED] === true;
/** Whether a result is the run's end closing a call nothing ended (CALL_ENDED_WITH_RUN): no outcome, read by that field. */
const endedWithRun = (view: { isError: boolean; details?: unknown }) => view.isError && obj(view.details)?.[CALL_ENDED_WITH_RUN] === true;

/** The code of the model proxy's answer once a ChatGPT plan's limit is reached (the kernel's PLAN_LIMIT_CODE): its words
 *  are the run's error as they are. */
const PLAN_LIMIT_CODE = "plan_limit_reached";
/** The code of the model proxy's answer to a request it stopped because the provider sent nothing for its stall bound (the
 *  kernel's MODEL_STALLED): its words are the run's error as they are. */
const MODEL_STALLED_CODE = "model_stalled";
/** The code of the model proxy's answer to a request whose provider refused its model (the kernel's MODEL_REFUSED): its
 *  words, which name the model and never carry the provider's body, are the run's error as they are. */
const MODEL_REFUSED_CODE = "model_refused";
/** The code of the model proxy's answer to a request its provider refused on a safety policy (the kernel's
 *  providerRefusalOf): its words are the kernel's CONTENT_FILTERED, which the run's end reads as moderated. */
const CONTENT_FILTER_CODE = "content_filter";

/** Written right after an answer whose cost was not in when it was written (a harness's proxy books a response after
 *  answering it): that answer's cost is still to come, as a REQUEST_COST_LATE. Until it comes the cost is unknown. */
export const REQUEST_COST_PENDING = "agentrun.request_cost_pending";
/** The cost (`usd`, or null when unknown) of an answer written earlier with its cost pending: it closes one pending cost
 *  and adds to the run's cost. It is not a request of its own: the answer already counted that. */
export const REQUEST_COST_LATE = "agentrun.request_cost_late";
/** What a paid tool's call charged, written apart from any request as the tool reports it: `tool` and `charged_by` name
 *  it, `usd` is the charge, or null when the call may have charged and did not say how much. It adds to the run's cost,
 *  which is then unknown on a null, and shows as a row of its own; it is no model request. The usage row counts paid
 *  tool calls by `call`: a call that books several charges (a browser call, and its session's release under it) is one
 *  paid tool call, and one charge not priced when any of them is unknown. A browser charge (BROWSER_CHARGE) shows on its
 *  call's row instead. */
export const TOOL_COST = "agentrun.tool_cost";
/** The `tool` of a browser session's charge (serve's browser-cost.ts: `call`, the call it ran under, or for a release the
 *  session's last call; `tag`, the session; `conversation`, the browser's conversation). It makes no row: it folds into
 *  that call's `tool_use` row, as its `usage`, else into the last browser call charged for its session, else into its
 *  conversation's last browser call; only a charge with none of these (its calls compacted away) keeps a row of its own.
 *  A charge booked after the row was shown (a release after the answer) changes that row, by its id. */
export const BROWSER_CHARGE = "browser";
/** The tool whose charge a row carries, for a host that sums a run's paid tools from its rows: a charge row's tool (a
 *  `phase` with `usage`), `browser` for a browser step's call row (`tool_name` in BROWSER_STEPS) with its folded charges;
 *  undefined for any other row: another tool's call row, whatever it carries, and the usage row. */
export const chargedTool = (row: TimelineEvent): string | undefined =>
  !row.usage ? undefined : row.kind === "phase" ? (row.tool_name ?? undefined) : row.kind === "tool_use" && row.tool_name !== null && BROWSER_STEPS.has(row.tool_name) ? BROWSER_CHARGE : undefined;
/** The spend cap's wrap-up (serve's cap.ts): the run's model was told once, near its cap, to finish (`words`, what it was
 *  told after the note's "AgentRun server note:" label). A row of its own, the server's ("AgentRun: …", labelled once);
 *  no request, no cost. */
export const CAP_WRAPUP = "agentrun.cap_wrapup";
/** A dollar cap's wrap-up row with no cost words (TimelineOptions.costWords): what it says in place of the told amount. */
export const CAP_WRAPUP_UNPRICED = "Near this run's spend cap; the model was told to wrap up.";
/** A tool call the spend cap's wrap-up refused (serve's wrap-up.ts, the runner's gate): `callId` and the cap it was
 *  refused under (`capUsd`), on the run's root. The call's own refused row is its result's; this one is data only, for the
 *  run's view (`stopped_for`, `budget_refused_calls`): no row, no request, no cost. A call refused twice (a replay) is
 *  one call. */
export const CAP_REFUSED = "agentrun.cap_refused";
/** A paid call of the agent's own that the run's cap had no room for, on a run its host never raises (`raises` "never",
 *  paid-calls.ts paidStep): answered to the agent in words, and the run went on without it. On the run's root: the call
 *  (`call`), who charges for it (`provider`), and what its allowance lacked (`allowance`: "none" when the run has no
 *  allowance for it, "short" when its allowance had too little left, null when no allowance was in it, only the run's
 *  budget). Data only, for the run's view (`paid_calls_refused`): no row, no request, no cost, and no wind-down for the
 *  cap (`stopped_for` and `budget_refused_calls` never count it). A call refused twice (a replay) is one call. */
export const PAID_CALL_REFUSED = "agentrun.paid_call_refused";
/** The run's claim, letting the run go, released the browsers of the run's labels that no claim held (serve's
 *  browser-cost.ts unheld): `words` say how many and which, and any it could not release. A row of its own, the server's,
 *  as the wrap-up's; no request, no cost (each one's time is its BROWSER_CHARGED). */
export const BROWSERS_UNHELD = "agentrun.browsers_unheld";
/** The run's synced folder's final sync, made before its end or park was written (serve's runner/final-sync.ts), failed or
 *  did not finish within its deadline: `words` say writes since the last sync may be missing, `code` why (`timeout`
 *  past its deadline, `deadline_ms`), `timed_out` (false where the copy itself answered `timeout`), `at` when (ms),
 *  `left_out` how many entries it left out, only where it saved every other one.
 *  Never the provider's words. A row of its own, the server's, as the wrap-up's; no request, no cost. */
export const FOLDER_SYNC_FAILED = "agentrun.folder_sync_failed";
/** What a FOLDER_SYNC_FAILED said may be missing is saved: the run's next claim took back the same `computer` (both name it
 *  by its id) and saved its folder whole. A row of its own, the server's, with no request and no cost. */
export const FOLDER_SYNC_LANDED = "agentrun.folder_sync_landed";
/** The data of each FOLDER_SYNC_FAILED of a run's `entries` that still stands: no FOLDER_SYNC_LANDED of its computer came
 *  after it. One that names no computer stands for good. */
export function unlandedOf(entries: readonly { readonly kind?: string; readonly data?: unknown }[]): Obj[] {
  let standing: Obj[] = [];
  for (const entry of entries) {
    const data = obj(entry.data);
    if (!data) continue;
    if (entry.kind === FOLDER_SYNC_FAILED) standing.push(data);
    else if (entry.kind === FOLDER_SYNC_LANDED && typeof data.computer === "string") standing = standing.filter((note) => note.computer !== data.computer);
  }
  return standing;
}
/** A tool call with no price, run outside the run's cost and its cap (an MCP tool its owner set no price for): `tool`,
 *  `charged_by` and `call` name it. It shows as a row of its own, "not metered", and the usage row counts it
 *  (`not_metered`); it is no charge and never makes the cost unknown. */
export const TOOL_UNMETERED = "agentrun.tool_unmetered";
/** A paid tool's call marked before it is sent (`call`, and `heldUsd`, the most it is held to charge): the TOOL_COST of
 *  the same `call` settles it. Unsettled, it is in flight while the run is; once the run is settled it was cut (a crash),
 *  and the cost is unknown, as for a cut model request: what it charged no one knows, and its held figure is the cap's
 *  bound (serve's cap.ts), never a charge. */
export const TOOL_STARTED = "agentrun.tool_started";
/** Written right before a `pi.assistant` that continues the answer before it: a call that answer asked for, written once
 *  the answer's own entry was already in (a harness reports each call as it runs it, and its host writes an answer at its
 *  first call's end). It shows as that answer's, and is no request: no count, no cost, no tokens. */
export const REQUEST_CONTINUED = "agentrun.request_continued";
/** A host's own step, in its words (`summary`), such as a box waiting for its image: one `phase` row with that summary,
 *  cut at CAPS.summary, at `at` (ms) when the host gave the time it happened, else at the time of the log before it. Its
 *  `tells` (HostStep), when it has one, is the row's `phase`. No request, no cost; one without a summary shows nothing. */
export const HOST_PHASE = "agentrun.phase";
/** The tool a stretch of the run's computer time is booked under (cap.ts COMPUTE_TOOL), one charge for each priced
 *  resource: in the run's cost, and no tool call of the run's. */
export const COMPUTE_CHARGE = "compute";
/** A person's `!command` that ran in the run's computer (runner/codex-run-front.ts shellRow): `command` and `output` as the
 *  model's record of it has them, already cut by the run's redactor, `exit_code` (a number; null when a signal ended it;
 *  absent when not known), `duration_ms` and `at` (ms). A `tool_use` row and its `tool_result` row, `source` user_shell,
 *  named as the person's: neither a message nor a turn, and no tool call of the model's. One with no command shows nothing. */
export const USER_SHELL = "agentrun.user_shell";
/** A secret granted to the run, or refused it, from the operator's vault (onepassword/resolve.ts SecretAudit): `name` (the
 *  slot: a header's or a variable's name), `to` (where it went: `mcp:<server>`, `exec`, `tool`), `source`, `outcome`, and a
 *  refusal's `reason`. Never the value, never the reference. One `phase` row: "Granted NAME from 1Password (to)", or
 *  "Refused NAME (to): reason". No request, no cost. */
export const SECRET_AUDIT = "agentrun.secret";
const COMPACTION = "compaction";
const isCompaction = (entry: EntryLike) => obj(entry.data)?.request === COMPACTION;
/** Whether `entry` is pi's compaction entry answering its summary request, the one rule both journal counters read (this
 *  timeline's meter, cap.ts openFigures): a summary request that left marked as a generation is answered by pi's
 *  pi.compaction entry, since pi stores no answer for it; one a host marked as a side request (`request: "compaction"`)
 *  is closed by its own cost entry, never by that entry. Fed every entry in the journal's order, `sideSummaries` counting
 *  the side summary requests since pi's last compaction entry, which are its own. */
export function compactionAnswers(entry: EntryLike, sideSummaries: { count: number }): boolean {
  if (entry.kind === REQUEST_STARTED && isCompaction(entry)) sideSummaries.count += 1;
  return entry.kind === "pi.compaction" && finishCompaction(sideSummaries);
}
const finishCompaction = (sideSummaries: { count: number }): boolean => {
  if (sideSummaries.count === 0) return true;
  sideSummaries.count = 0;
  return false;
};
/** A side request's mark: its `request` is a label (a generation's, a harness's request number, is not). */
const isSide = (entry: EntryLike) => typeof obj(entry.data)?.request === "string";
const unsent = (entry: EntryLike) => obj(entry.data)?.unsent === true;
/** A tool result an abort wrote (pi-durable's `aborted` diagnostic): the call was cut by a stop or a cancel, which ended
 *  its turn, not failed on its own. */
const abortedCall = (entry: EntryLike) => {
  const diagnostics = obj(entry.data)?.diagnostics;
  return Array.isArray(diagnostics) && diagnostics.some((diagnostic) => obj(diagnostic)?.code === "aborted");
};

/** Written on the root as a run's process opens to go on with a run its last process left unfinished: `after` is `crash`
 *  (that process died holding the run), `server_stop` (it drained as the server stopped) or `runner_lost` (a runner took
 *  the run over once the runner holding it, named by `runner`, let its lease run out), `generation` the new process's,
 *  `at` when it opened. A phase row of its own, at that time; no request. */
export const RUN_RESUMED = "agentrun.run_resumed";
/** The end of a turn on another harness (claude-agent, codex), written on a run's root by serve as the turn's last entry:
 *  `{ key, status, ... }`. No row. The turn is over, so the next message is the person's next one, never a steer, even
 *  when the turn's last entry was a tool's result (a stop that came after it, before the next model request). */
export const TURN_END = "adapter.turn_end";
/** The end of a turn on a loop-recorded harness (codex, claude-agent, ACP harnesses, opencode, and module harnesses;
 *  runner/journal-kinds.ts KINDS.turnEnd): `{ status, stop, cut?, ... }`. No row of its own; marks the open turn's
 *  partial `final_answer` row `interrupted: true` when `status === "interrupted"` with no host refusal (`stop`) and no
 *  output-limit cut (`cut: "length"`). */
export const LOOP_TURN_END = "agentrun.turn.end";
/** The run's end (runner/journal-kinds.ts KINDS.end). One a stop or a cancel made (`stopped`) marks `stopped` the calls an
 *  abort cut since the end before. */
const RUN_END = "agentrun.end";

/** Requests a run's booking holds beside its entries (a pi run's side requests, which no answer of pi's carries: a learned
 *  workflow's nodes, a request on another model): how many, and their cost's parts as the kernel's CostParts counts them
 *  (`known` their own figures, `bounded`/`atMost` cut ones at their hold, `unpriced` those with none). */
export type SideSpend = { readonly requests: number; readonly known: number; readonly bounded: number; readonly atMost: number; readonly unpriced: number };

const UNSAID = { text: "", isError: false, details: undefined };
export type TimelineOptions = {
  /** Requests booked beside the entries (SideSpend), joined to the usage row's count and cost by its one rule. */
  side?: SideSpend;
  /** For a reader that says no "at most" (GET /usage's meters, cap.ts meterFiguresFrom): a request cut and booked at its
   *  hold counts on the usage row as a cost no one knows, so its `usd` is null, `so_far_usd` the exact charges alone and
   *  the hold among the `unpriced`, never an `upper_bound` figure that would read as spend. */
  holdsUnpriced?: boolean;
  /** For entries and events that carry no conversation id. */
  conversationId?: number;
  agentLabel?: (conversationId: number) => string | null | undefined;
  /** Labels for this call only; `registerLabel` adds them for every call. */
  labels?: Record<string, LabelFn>;
  /** A catalog tool's catalog name (`mcp:<server>/<tool>`), by the wire name its harness called it: its rows are
   *  labelled by the catalog name, a long one's hashed wire name never read as a tool's own. */
  catalog?: ReadonlyMap<string, string>;
  caps?: Partial<typeof CAPS>;
  /** Nothing is running: a call with no result is interrupted. */
  settled?: boolean;
  /** The run's newest turn is over, cut by a stop or a cancel, while its process may live on: nothing of that turn is in
   *  flight, so the usage row counts a request marked with no answer or end, and a paid call marked with no charge, as
   *  cut, as a settled read counts them. The marks the runner writes once it has booked what the abort cut can land after
   *  the turn reads over; they change nothing then. Its rows are as they are. */
  turnCut?: boolean;
  /** The run has ended (completed, failed, cancelled): its usage row says its cost ("Cost: …"), never what it has cost
   *  "so far". A run settled and not ended (paused, its process let go) keeps "Cost so far". */
  ended?: boolean;
  /** false: a billing row's words say no cost (usageWords, toolCostWords), for a host in front that prices the run
   *  itself (AGENTRUN_NO_COST_WORDS); its `usage` is the same. Default true. */
  costWords?: boolean;
  /** The clock for retry and poll waits; live only. */
  now?: () => number;
  /** How a row names a file path a call gave (`path`, `file_path`) or saved: a host's name for it, such as one relative
   *  to its workspace. The entries, the call's arguments and its input preview, are not changed. Default: as given. */
  path?: (path: string) => string;
  /** What a row shows, made safe by the host before the row is cut (its secrets taken out): an error row's summary and
   *  text; a tool's whole output and its details before its label, summary and preview are taken from them; each string
   *  of a call's arguments where the call is first seen; a thinking block and a text block whole once settled. So a cut
   *  never falls inside what it takes out. Default: as given. */
  redact?: (text: string) => string;
  /** A choice preview can be longer than a row's text. */
  questionRedact?: (text: string) => string;
  /** What a question may want from the person's device: any other `wants` a call names is left out. Default: none. */
  deviceAnswers?: readonly Offer[];
  /** The run has the tool that reads a shared place: a result with no name and no call yet may be its, and shows no text. */
  live?: boolean;
  /** What a thinking or text block shows while it streams, given all of it that has streamed so far: the host's redacted
   *  prefix of it. A key whose head has streamed but not its tail cannot be found yet, and one a stream wraps is found
   *  only in the whole, so the host redacts the whole stream and holds back a tail as long as a key can take; the
   *  settled row replaces the live one whole when the block ends. Default: `redact` over the whole stream, with its
   *  trailing word held back until whitespace follows it or the block ends. A host that knows its held values should pass
   *  this for the full protection: a key a stream wraps with only part of its tail streamed is covered by a held-back
   *  tail as long as a key, not by the word holdback. */
  redactLive?: (text: string) => string;
  /** Whether a text holds a held value no cut in place takes (key-refusal.ts withheldWhole, whose join view reads a
   *  JSON text's strings joined, property names among them). Read in every read, with `calls` or without, before any
   *  row shows what it reads: a call's arguments, each string of which `redact` reads on its own, are read with it as
   *  their JSON (argsOf), and a web call's output as it came (web-calls.ts webHeld). A value split across two of their
   *  strings, or across a property name and its value, which `redact` and `calls.redact` never read side by side,
   *  withholds them whole: the call's rows read it as one with no arguments, or its output's preview, summary and a
   *  `calls` read's text read "[redacted]". Default: none withheld. */
  holds?: (text: string) => boolean;
  /** `holds`' answer for a web call's output (web-calls.ts webHeld), for a host that keeps it by the output: asked in
   *  place of each view webHeld reads. Asked of a web call alone, and only beside `holds`. */
  webHolds?: (tool: string, text: string) => boolean;
  /** Whether a number in a call's arguments shows a held value (a key that is all digits): where a row shows the arguments
   *  as they are (a catalog tool's input preview, a `calls` read's `tool_input` when `calls.held` is not given), such a
   *  number reads "[redacted]". Default: none held. */
  held?: (value: number | bigint) => boolean;
  /** For a reader that grades the run (a template eval): each `tool_use` row carries its call's arguments whole
   *  (`tool_input`), and each `tool_result` row the head of its output to `result` characters (`tool_result_text`; a
   *  web call's every url, each of its strings redacted on its own), made safe by `redact`, a redactor that reads that
   *  far (the rows' own `redact` stops at the head a row shows).
   *  Without `redact`, the rows' own. `input`: each string of a call's arguments as `tool_input` shows it, read from the
   *  arguments as the call came, its head of `shown` characters made safe (the caller cuts it there). The rows' own
   *  `redact` stops at the head a row shows, so without `input`, `tool_input` reads the arguments as the rows show them,
   *  each string no longer than that head. Arguments `holds` withholds whole have no `tool_input` either way: it reads
   *  them as the call came. `held`: whether a number in the arguments shows a held value (a key that is all digits);
   *  such a number is shown as "[redacted]". `noOutput`: the arguments alone, for a reader of what the calls were asked:
   *  no `tool_result_text`, whose cut is most of what such a read costs. */
  calls?: { result: number; noOutput?: true; redact?: (text: string) => string; input?: (text: string, shown: number) => string; held?: (value: number | bigint) => boolean };
};

/** A tool's calls in a run, and how many failed. */
export type ToolMetrics = { calls: number; errors: number };
/** What a run's entries say it used (`runMetricsOf`). Tokens as pi counts them: `input` is the input neither read from
 *  nor written to the cache, so the whole input is `input + cacheRead + cacheWrite`. */
export type RunMetrics = {
  input: number; cacheRead: number; cacheWrite: number; output: number;
  /** Model requests, as the usage row of a run that ended counts them. */
  requests: number;
  /** Of `requests`, those whose tokens are unknown: in no sum. A request cut before its end, a usage with no input or
   *  output count, and one that reports no input at all (a writer's zeros for a request it did not measure). */
  unmetered: number;
  /** Requests by `provider/model`; `model` is the one with the most (the first seen of a tie), absent when none names one. */
  models: Record<string, number>; model?: string;
  /** By tool name. A call with no result was interrupted: it counts as failed. */
  tools: Record<string, ToolMetrics>;
};
/** How runMetricsOf keeps the names a run's entries hold, which a model writes and may make up: each is one the agent
 *  store takes (non-empty, at most `max` UTF-16 units, no lone surrogate), the same name always the same key. A longer
 *  one is cut to its first `max - 1` units and "…". A run keeps its `kept` busiest tools and models (the first seen of a
 *  tie); the rest are summed under `otherTools` or `otherModels`, and a tool result with no name counts under
 *  `unnamedTool`. Those three start with one "…", and no entry's name does: one that starts with "…" gets another. */
export const METRIC_NAMES = Object.freeze({ max: 256, kept: 100, otherTools: "…other tools", otherModels: "…other models", unnamedTool: "…unnamed tool" });
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** A name from an entry, non-empty, as runMetricsOf keeps it (METRIC_NAMES). */
function metricName(name: string): string {
  const whole = (name.startsWith("…") ? `…${name}` : name).replace(LONE_SURROGATE, "\uFFFD");
  if (whole.length <= METRIC_NAMES.max) return whole;
  const kept = whole.slice(0, METRIC_NAMES.max - 1);
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}
/** `counts` as a record of its METRIC_NAMES.kept busiest names (the first seen of a tie), the rest summed under `other`. */
function keepBusiest<T>(counts: Map<string, T>, size: (value: T) => number, sum: (a: T, b: T) => T, other: string): Record<string, T> {
  if (counts.size <= METRIC_NAMES.kept) return Object.fromEntries(counts);
  const ranked = [...counts].sort(([, a], [, b]) => size(b) - size(a));
  return Object.fromEntries([...ranked.slice(0, METRIC_NAMES.kept), [other, ranked.slice(METRIC_NAMES.kept).map(([, value]) => value).reduce(sum)]]);
}
const tokenCount = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
/** A usage's tokens: undefined unless it has an input and an output count (a cache count it omits is 0), and unless it
 *  has some input. A request that reached a model always sent some, so a usage with none is a writer's zeros for a
 *  request it did not measure (an imported transcript's, a harness answer's written with no booking): unknown, never 0.
 *  `failed`: a failed request's counts are taken as they are, as its cost is; so are a `folded` usage's (an imported
 *  request whose tokens its source counted in a later request of the session). */
function tokensOf(usage: unknown, failed = false): Tokens | undefined {
  const u = obj(usage);
  const [input, output, cacheRead, cacheWrite] = [tokenCount(u?.input), tokenCount(u?.output), u?.cacheRead === undefined ? 0 : tokenCount(u.cacheRead), u?.cacheWrite === undefined ? 0 : tokenCount(u.cacheWrite)];
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
  return failed || u?.folded === true || input + cacheRead + cacheWrite > 0 ? { input, cacheRead, cacheWrite, output } : undefined;
}

const costFigure = (usd: unknown): number | undefined => typeof usd === "number" && Number.isFinite(usd) ? usd : undefined;
const endFigure = (usd: unknown): number | undefined => typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;

/** A run's model requests as its entries mark them: how many, what they cost and the tokens they used. The usage row
 *  and runMetricsOf count through it. `push` says what an entry was: an answer (a `pi.assistant` that is a request), a
 *  continuation of the answer before it (shown with it, not a request), a mark (a request's mark or cost, or pi's answer
 *  to a request that never left: nothing to show), or neither. */
function createMeter() {
  let requests = 0;
  // The run's cost: the known sum, the costs no one knows, and the costs written as pending, still to come (each with
  // whether its answer's tokens were unknown: its late cost's usage then stands in for them).
  let known = 0;
  let unknown = 0;
  // Paid tool calls whose charges are in the cost (TOOL_COST), each once however many it booked (paidCallOf), and calls
  // with no price, run outside it (TOOL_UNMETERED). The run's computer time (COMPUTE_CHARGE) is in the cost and is no
  // call: counted apart, only so a run whose cost is that time alone still has its usage row.
  const paidCalls = new Set<string>();
  let computeCharges = 0;
  // Group unknown charges by call except for independently booked jobs in a batch.
  const unpricedCalls = new Set<string>();
  // The call each browser session was last charged under (BROWSER_CHARGE's `tag`): a charge of it with no call of its
  // own, a release after the run's last call, is that call's.
  const sessionCall = new Map<string, string>();
  let notMetered = 0;
  /** The paid call a TOOL_COST is for: its `call`; a browser charge with none (a release a reopened process made), the
   *  call its session was last charged under; else a call of its own, as an older entry with no `call` is. */
  const paidCallOf = (call: string | undefined, tag: string | undefined): string => {
    if (call && tag) sessionCall.set(tag, call);
    return call ?? (tag ? sessionCall.get(tag) : undefined) ?? `#${(unplaced += 1)}`;
  };
  // Charges that name no call the run can place: each a call of its own.
  let unplaced = 0;
  // Paid tool calls marked and not yet settled, by call.
  const held = new Set<string>();
  const pending: boolean[] = [];
  const addCost = (cost: number | undefined) => (cost === undefined ? (unknown += 1) : (known += cost));
  let marked = 0;
  let current: RequestUsageState = { kind: "idle" };
  let refused = 0;
  // Requests a host's spend cap refused (a start mark of their own, `capRefused`), still to be answered by pi's error
  // entry: never sent, so no request, no cost and no figure. A request started after one means its entry never came.
  let capRefusals = 0;
  // Whether the cap refused one: a run with no request but that refusal says so on its usage line.
  let refusedAny = false;
  // Requests the session's model proxy refused unsent (MODEL_REQUEST_UNSENT), each with its status and words, still to
  // be answered by the CLI's error that carries them; and the one the latest such error answered.
  const proxyUnsent: { status: number | undefined; words: string }[] = [];
  let lastProxyUnsent: { status: number | undefined; words: string } | undefined;
  // What the cap limited the latest generation request's output to, when it did (its start mark's `clamp`).
  let lastClamp: Clamp | undefined;
  // Continuations of an answer still to come (REQUEST_CONTINUED): each next pi.assistant shows and is not counted.
  let continued = 0;
  // Answers to marked requests: those after the first mark (a request is marked before it leaves, so before its
  // answer). Earlier answers are a run's from before requests were marked.
  let answered = 0;
  // Marked requests that ended with no answer on a free model (their end mark's `free`: booked a known $0), never a cost
  // unknown: one counted once the next request leaves with no answer between (pi tried it again), and whether the latest
  // end was one (its answer, an error's entry, may still come).
  let freeUnanswered = 0;
  // Marked requests cut with no answer and booked at their hold (their end mark's `atMostUsd`, runner.ts CUT_AT_HOLD):
  // counted at that figure, the most each can have cost, never a cost unknown; and the latest end's figure while its
  // request is still the newest (the next request's mark counts it).
  let atMostUnanswered = 0;
  let atMostKnown = 0;
  // Marked requests our side stopped part way with no answer, booked at what streamed (their end mark's `usd`, runner.ts
  // STOPPED_RULE): that figure is their cost, known; and the latest end's figure while its request is still the newest.
  let stoppedUnanswered = 0;
  let stoppedKnown = 0;
  // Stopped answers (pi's `aborted` entry) priced by their request's end mark, before or after it: at its hold, how many
  // and their sum, counted as holds are; a figure that is no hold joins the known cost.
  let abortedHolds = 0;
  let abortedHeld = 0;
  // Ends with no answer yet still the newest request's: what an end mark or a summary may close.
  const unanswered = () => marked - answered - freeUnanswered - atMostUnanswered - stoppedUnanswered;
  const currentPrice = (): RequestPrice | undefined => current.kind === "ended" ? current.price : undefined;
  // Whether the latest answer's cost was counted unknown (a cut answer's): a free end mark written after it makes it $0.
  let lastUnknown = false;
  // Side requests (compactions, a tool's own requests), apart: one may run beside a generation. Each closes with its
  // cost, or with an end when aborted.
  let compactions = 0;
  let compacting = 0;
  // Compaction summaries a host marked as side requests since pi's last pi.compaction entry: that entry is theirs.
  const sideSummaries = { count: 0 };
  // How many are in flight: two side requests (a turn's parallel searches) may be.
  let sidesOpen = 0;
  const tokens: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  // Requests whose tokens are unknown, and whether the latest answer's were.
  let unmetered = 0;
  let lastUnmetered = false;
  const addTokens = (counted: Tokens | undefined) => {
    if (!counted) return void (unmetered += 1);
    for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) tokens[key] += counted[key];
  };
  const models = new Map<string, number>();

  function decode(entry: EntryLike): RequestCostEvent | undefined {
    const message = entry.model?.[0];
    const data = obj(entry.data);
    if (entry.kind === "pi.assistant" && message) {
      if (entry.recordedCall || data?.mirrors !== undefined) return { kind: "recorded_call" };
      const error = message.stopReason === "error";
      const usd = costFigure(obj(obj(message.usage)?.cost)?.total);
      if (error && refused > 0) return { kind: "refusal_answer", category: "unsent" };
      if (error && proxyUnsent.length > 0) {
        const said = str(message.errorMessage) ?? "";
        const at = proxyUnsent.findIndex((one) => one.words !== "" && said.includes(one.words));
        if (at >= 0) return { kind: "proxy_unsent_answer", at };
      }
      if (continued > 0) return { kind: "continued" };
      if (error && capRefusals > 0) return { kind: "refusal_answer", category: "cap" };
      if (error) {
        const outcome = requestOutcomeOf(message);
        if (outcome === "cap" || (outcome === "legacy" && legacyCapRefusal(message.errorMessage) === "proxy_cap")) {
          return { kind: "refusal_answer", category: "proxy_cap" };
        }
        // Pi records a closed admission as an ordinary error answer. A request that reached a provider has a
        // start mark, even if that provider copies the proxy's entire reply. A withdrawn start counts as none.
        if (marked <= answered && !usd && message.api !== ADAPTER_API && message.api !== IMPORTED_API) {
          const proxy = proxyAnswerOf(message.errorMessage);
          if (proxy?.code === undefined && (
            proxy?.message === "refused before it was sent: the run ended before the request could be sent" ||
            proxy?.message === "refused before it was sent: the run parked before the request could be sent"
          )) return { kind: "refusal_answer", category: "closed" };
        }
      }
      const aborted = message.stopReason === "aborted";
      const name = str(message.model);
      const provider = str(message.provider);
      return {
        kind: "assistant_answer", aborted,
        usd,
        tokens: aborted ? undefined : tokensOf(message.usage, error),
        model: name ? metricName(provider ? `${provider}/${name}` : name) : undefined,
      };
    }
    switch (entry.kind) {
      case REQUEST_REFUSED: return { kind: "refusal_mark", category: "unsent" };
      case MODEL_REQUEST_UNSENT: {
        const status = typeof data?.status === "number" && Number.isInteger(data.status) ? data.status : undefined;
        return { kind: "proxy_unsent_mark", status, words: (str(data?.message) ?? "").trim() };
      }
      case REQUEST_CONTINUED: return { kind: "continuation_mark" };
      case "pi.compaction": return { kind: "compaction" };
      case REQUEST_STARTED:
        if (isSide(entry)) return { kind: "side_start", summary: isCompaction(entry) };
        return data?.capRefused === true ? { kind: "refusal_mark", category: "cap" } : { kind: "model_start", clamp: clampOf(data?.clamp) };
      case REQUEST_ENDED: {
        const withdrew = unsent(entry);
        if (isSide(entry)) return { kind: "side_end", unsent: withdrew };
        const atMost = endFigure(data?.atMostUsd);
        const stopped = endFigure(data?.usd);
        const price: RequestPrice = data?.free === true ? { kind: "free" } : atMost !== undefined ? { kind: "bounded", usd: atMost } : stopped !== undefined ? { kind: "exact", usd: stopped } : { kind: "unknown" };
        return { kind: "model_end", unsent: withdrew, price };
      }
      case REQUEST_COST: return { kind: "side_cost", usd: costFigure(data?.usd), tokens: tokensOf(data?.usage, data?.failed === true) };
      case TOOL_STARTED: return { kind: "paid_hold", call: str(data?.call) };
      case TOOL_COST: return { kind: "paid_cost", call: str(data?.call), tag: data?.tool === BROWSER_CHARGE ? str(data.tag) : undefined, usd: costFigure(data?.usd), perJob: data?.tool === "fal.submit_jobs", compute: data?.tool === COMPUTE_CHARGE };
      case TOOL_UNMETERED: return { kind: "unmetered_tool" };
      case REQUEST_COST_PENDING: return { kind: "pending_price" };
      case REQUEST_COST_LATE: return { kind: "late_price", usd: costFigure(data?.usd), tokens: tokensOf(data?.usage) };
      default: return undefined;
    }
  }

  function apply(event: RequestCostEvent) {
    switch (event.kind) {
      case "recorded_call": return "call";
      case "refusal_mark":
        if (event.category === "cap") capRefusals += 1;
        else refused += 1;
        break;
      case "refusal_answer":
        if (event.category === "closed") return "mark";
        if (event.category === "unsent") refused -= 1;
        else {
          refusedAny = true;
          if (event.category === "cap") {
            capRefusals -= 1;
            return "refusal";
          }
        }
        break;
      case "proxy_unsent_mark":
        proxyUnsent.push({ status: event.status, words: event.words });
        break;
      case "proxy_unsent_answer":
        // Never sent: no request, no cost; the run's usage line says $0 when it holds nothing else.
        lastProxyUnsent = proxyUnsent.splice(event.at, 1)[0];
        refusedAny = true;
        return "unsent";
      case "continuation_mark":
        continued += 1;
        break;
      case "continued":
        continued -= 1;
        return "continued";
      case "compaction": {
        // A generation summary counts at no cost of its own. A side summary closes through its cost entry.
        const price = currentPrice();
        if (finishCompaction(sideSummaries) && unanswered() - (price && price.kind !== "unknown" ? 1 : 0) > 0) {
          requests += 1;
          answered += 1;
          addTokens(undefined);
        }
        return undefined;
      }
      case "side_start":
        if (event.summary) sideSummaries.count += 1;
        compacting += 1;
        sidesOpen += 1;
        break;
      case "side_end":
        if (event.unsent) compacting -= 1;
        sidesOpen = Math.max(0, sidesOpen - 1);
        break;
      case "side_cost":
        compactions += 1;
        sidesOpen = Math.max(0, sidesOpen - 1);
        addCost(event.usd);
        addTokens(event.tokens);
        break;
      case "paid_hold":
        held.add(event.call ?? `#${held.size}`);
        break;
      case "paid_cost": {
        held.delete(event.call ?? "");
        const call = paidCallOf(event.call, event.tag);
        if (event.compute) computeCharges += 1;
        else paidCalls.add(call);
        if (event.usd !== undefined) known += event.usd;
        else if (event.perJob) unknown += 1;
        else if (!unpricedCalls.has(call)) {
          unpricedCalls.add(call);
          unknown += 1;
        }
        return "charge";
      }
      case "unmetered_tool":
        notMetered += 1;
        return "unmetered";
      case "pending_price":
        if (unknown > 0) {
          unknown -= 1;
          pending.push(lastUnmetered);
        }
        lastUnknown = false;
        break;
      case "late_price":
        if (pending.shift() && event.tokens) {
          unmetered -= 1;
          addTokens(event.tokens);
        }
        addCost(event.usd);
        break;
      case "model_start": {
        capRefusals = 0;
        const price = currentPrice();
        if (price?.kind === "free") freeUnanswered += 1;
        if (price?.kind === "bounded") (atMostUnanswered += 1), (atMostKnown += price.usd);
        if (price?.kind === "exact") (stoppedUnanswered += 1), (stoppedKnown += price.usd);
        lastUnknown = false;
        marked += 1;
        current = moveRequestUsage(current, { kind: "start" });
        lastClamp = event.clamp;
        break;
      }
      case "model_end": {
        const { price } = event;
        if (event.unsent) marked -= 1;
        if (unanswered() > 0) current = moveRequestUsage(current, { kind: "end", price });
        else current = moveRequestUsage(current, { kind: "answer" });
        // An end stored after its cut answer supplies the price that answer lacked.
        if (unanswered() <= 0 && lastUnknown && price.kind !== "unknown") {
          unknown -= 1;
          lastUnknown = false;
          if (price.kind === "bounded") (abortedHolds += 1), (abortedHeld += price.usd);
          if (price.kind === "exact") known += price.usd;
        }
        break;
      }
      case "assistant_answer": {
        requests += 1;
        if (marked > 0) answered += 1;
        const price = currentPrice();
        current = moveRequestUsage(current, { kind: "answer" });
        if (event.model) models.set(event.model, (models.get(event.model) ?? 0) + 1);
        // A stopped answer takes the price of its end mark. An ordinary answer carries its own cost.
        const before = unknown;
        if (event.aborted && price?.kind === "bounded") (abortedHolds += 1), (abortedHeld += price.usd);
        else addCost(price?.kind === "free" ? 0 : event.aborted ? (price?.kind === "exact" ? price.usd : undefined) : event.usd);
        lastUnknown = marked > 0 && unknown > before;
        lastUnmetered = !event.tokens;
        addTokens(event.tokens);
        return "answer";
      }
      default: {
        const unknownEvent: never = event;
        throw new Error(`unknown request cost event: ${String((unknownEvent as { kind?: unknown }).kind)}`);
      }
    }
    return "mark";
  }

  function push(entry: EntryLike) {
    const event = decode(entry);
    return event && apply(event);
  }

  /** The usage row's count and cost; undefined while there is nothing to count. `settled`: nothing is running. While the
   *  cost is unknown, `so_far_usd` is the sum of the charges whose cost is known and `unpriced` how many have none: each
   *  cost no one knows (an answer or summary with none, a stopped request's with no figure on its end, a paid tool charge), each still pending, each
   *  request cut before any answer, and each paid tool call a settled run never settled. A request cut and booked at its
   *  hold (its end mark's `atMostUsd`) counts at that figure, the most it can have cost, kept apart from the exact
   *  charges by the kernel's rule (costOfParts): with every charge counted the cost is their sum, `upper_bound`, with the
   *  exact charges as `so_far_usd` and the holds as `unpriced` beside it; with one
   *  of no known cost, the hold is a ceiling that bounds nothing, so it joins no `so_far_usd` and counts as `unpriced`.
   *  `beside`: requests booked beside the entries (a pi run's side requests, TimelineOptions.side), joined by that rule. */
  function usage(read: UsageRead, beside?: SideSpend, holdsUnpriced = false): { usd: number | null; requests: number; charges: number; compute?: number; so_far_usd?: number; unpriced?: number; not_metered?: number; upper_bound?: true } | undefined {
    // A request marked as it left with no entry for it, other than one still in flight: counted, at a cost no one knows.
    // One in flight alone makes no row yet, so the row appears where it did before requests were marked.
    // A settled run has nothing in flight: its last request with no entry, or its open compaction, was cut by the
    // process that ended.
    const settled = read.kind !== "estimate";
    const open = current.kind === "open" && !settled ? 1 : 0;
    // Those on a free model ended at a known $0, and those cut and booked at their hold at that figure: counted, never cut.
    const price = currentPrice();
    const free = freeUnanswered + (price?.kind === "free" ? 1 : 0);
    const atMost = atMostUnanswered + (price?.kind === "bounded" ? 1 : 0);
    const stopped = stoppedUnanswered + (price?.kind === "exact" ? 1 : 0);
    const cut = marked - open - free - atMost - stopped > answered || compacting - (settled ? 0 : sidesOpen) > compactions;
    // A paid tool call cut by a crash: its charge is unknown, so the cost is.
    const cutCalls = settled ? held.size : 0;
    const unmetered = notMetered ? { not_metered: notMetered } : {};
    const sides = beside?.requests ?? 0;
    if (!requests && !free && !atMost && !stopped && !compactions && !cut && !paidCalls.size && !computeCharges && !cutCalls && !sides) return refusedAny || notMetered ? { usd: 0, requests: 0, charges: 0, ...unmetered } : undefined;
    const count = requests + Math.max(0, marked - answered) + Math.max(compactions, compacting) + sides;
    // The parts: the exact charges, the holds of cut requests (and how many), and the charges of no known cost.
    const exact = known + stoppedKnown + (price?.kind === "exact" ? price.usd : 0) + (beside?.known ?? 0);
    const bounded = atMostKnown + (price?.kind === "bounded" ? price.usd : 0) + abortedHeld + (beside?.bounded ?? 0);
    const holds = atMost + abortedHolds + (beside?.atMost ?? 0);
    const unpriced = unknown + pending.length + Math.max(0, marked - open - free - atMost - stopped - answered) + Math.max(0, compacting - (settled ? 0 : sidesOpen) - compactions) + cutCalls + (beside?.unpriced ?? 0);
    const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
    const charges = paidCalls.size + cutCalls;
    // The run's computer time: in the cost, no call, and still a cost the row says (never "no model request sent").
    const compute = computeCharges ? { compute: computeCharges } : {};
    // A reader that says no "at most" (TimelineOptions.holdsUnpriced) reads a hold as a cost no one knows.
    if (unpriced > 0 || (holdsUnpriced && holds > 0)) return { usd: null, requests: count, charges, ...compute, so_far_usd: round(exact), unpriced: unpriced + holds, ...unmetered };
    // A bound says its exact part and how many holds it counts beside it, so a reader that joins this row with more
    // charges (serve's costWordsOf over usageParts) never takes the hold for spend.
    return { usd: round(exact + bounded), requests: count, charges, ...compute, ...(holds > 0 ? { so_far_usd: round(exact), unpriced: holds, upper_bound: true as const } : {}), ...unmetered };
  }

  // A workflow's decision requests (Jev, Parallel), from its receipts: requests of their own, beside its entries'.
  let decided = 0;
  function decide(row: DecisionLike): void {
    decided += 1;
    const name = str(row.model);
    if (name) {
      const key = metricName(str(row.provider) ? `${str(row.provider)}/${name}` : name);
      models.set(key, (models.get(key) ?? 0) + 1);
    }
    // A cancelled request's tokens are unknown, as an aborted answer's are; so are those of one whose spend its driver's
    // state keeps, which no record here holds.
    const u = obj(row.usage);
    addTokens(row.status === "cancelled" || row.driver_spend === true || !u ? undefined : tokensOf({ input: u.input_tokens, output: u.output_tokens }, row.status === "failed"));
  }

  /** The counts of a run that ended: a request it cut has unknown tokens. */
  function settled(): Omit<RunMetrics, "tools"> {
    const all = (usage({ kind: "settled" })?.requests ?? 0) + decided;
    const cut = Math.max(0, marked - answered) + Math.max(0, compacting - compactions);
    let model: string | undefined;
    for (const [key, n] of models) if (model === undefined || n > models.get(model)!) model = key;
    const kept = keepBusiest(models, (n) => n, (a, b) => a + b, METRIC_NAMES.otherModels);
    return { ...tokens, requests: all, unmetered: Math.min(all, unmetered + cut), models: kept, ...(model !== undefined ? { model } : {}) };
  }

  return { push, decide, usage, clamp: () => lastClamp, unsent: () => lastProxyUnsent, settled };
}

type OpenCall = { conv: number; name: string; args: Obj; round?: number; use: TimelineEvent; done: boolean };

const TAG = /^[\w.-]{1,64}$/;
const blocksOf = (message: Obj | undefined): Obj[] => {
  const content = message?.content;
  return Array.isArray(content) ? content.flatMap((block): Obj[] => { const one = obj(block); return one ? [one] : []; }) : typeof content === "string" ? [{ type: "text", text: content }] : [];
};
const textOf = (message: Obj | undefined, type = "text", field = "text") =>
  blocksOf(message).filter((block) => block.type === type).map((block) => str(block[field]) ?? "").join("\n").trim();
/** Every string a row shows goes through here: a URL keeps its origin, path and query keys, then the text is cut. */
const clean = (text: string, max: number) => scrubbedCut(text, max);
/** A call's arguments as `tool_input` carries them, at most `budget` characters a row, taken in order: each property
 *  name as `redact` makes it, as only this field shows them, each string as `read` makes it of the head it is given,
 *  each number, boolean or null as its text (a number `held` names as "[redacted]"), and each array or object its two
 *  brackets. Every name and value costs at least one character. The name or string that reaches the budget is cut
 *  there, and a number, boolean or null that would pass it shows as "..."; an array or object then ends with one "..."
 *  (an item, or a "..." name), and a value reached past it shows as "...", unread, however much it holds. So a row's
 *  names, values and brackets come to at most `budget` characters, past which only a "..." for the value it stopped in
 *  and one for each array or object still open, whatever its call holds. An object two of whose names come out the
 *  same is withheld whole, as "[redacted]", never one value merged over the other. */
const inputShown = (args: unknown, budget: number, read: (text: string, shown: number) => string, redact: (text: string) => string = (text) => text, held: (value: number | bigint) => boolean = () => false): unknown => {
  let left = budget;
  const spend = (size: number) => (left -= Math.max(1, size));
  // A number, boolean or null shows whole or as "...": a cut one would read as another value.
  const scalar = (out: unknown): unknown => {
    const text = String(out);
    if (text.length > left) {
      left = 0;
      return "...";
    }
    spend(text.length);
    return out;
  };
  const shown = (value: unknown): unknown => {
    if (left <= 3) return "...";
    if (typeof value === "string") {
      const text = cut(read(value, left), left);
      spend(text.length);
      return text;
    }
    if (typeof value === "number" || typeof value === "bigint") return scalar(held(value) ? "[redacted]" : value);
    if (Array.isArray(value)) {
      spend(2);
      const out: unknown[] = [];
      for (const item of value) {
        if (left <= 3) return [...out, "..."];
        out.push(shown(item));
      }
      return out;
    }
    if (!value || typeof value !== "object") return scalar(value);
    spend(2);
    const entries: (readonly [string, unknown])[] = [];
    let ended = false;
    for (const [key, item] of Object.entries(value)) {
      if (left <= 3) {
        ended = true;
        break;
      }
      const name = cut(redact(key), left);
      spend(name.length);
      entries.push([name, shown(item)]);
    }
    if (new Set(entries.map(([key]) => key)).size !== entries.length) return "[redacted]";
    const out = Object.fromEntries(entries);
    if (ended && !Object.hasOwn(out, "...")) out["..."] = "...";
    return out;
  };
  return shown(args);
};
/** The rows that show words as a person or the agent wrote them: cut, never scrubbed. */
const WHOLE: ReadonlySet<TimelineKind> = new Set(["user_message", "text_block", "final_answer"]);
/** An error's whole text as the host's `redact` makes it, before its first line becomes a summary or either is cut, so
 *  neither keeps part of what the whole text's redaction takes out. */
const redactOf = (options: TimelineOptions) => (text: string): string => (options.redact ? options.redact(text) : text);
const dollars = (usd: number) => (usd === 0 ? "$0" : `$${usd.toFixed(4)}`);

/** What a host's spend cap limited a request's output to (its start mark's `clamp`): the tokens, what was left of the
 *  cap for it, and the cap. */
function clampOf(value: unknown): Clamp | undefined {
  const clamp = obj(value);
  const [tokens, leftUsd, capUsd] = [clamp?.tokens, clamp?.leftUsd, clamp?.capUsd];
  const amount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return Number.isSafeInteger(tokens) && (tokens as number) > 0 && amount(leftUsd) && amount(capUsd) ? { tokens: tokens as number, leftUsd, capUsd } : undefined;
}
/** An amount in words: two decimals, or as many as it takes (up to six) to show it. */
function amount(usd: number): string {
  for (let digits = 2; digits < 6; digits++) if (Number(usd.toFixed(digits)) === Number(usd.toFixed(6))) return `$${usd.toFixed(digits)}`;
  return `$${usd.toFixed(6)}`;
}
/** What a reply the cap's clamp cut short says; with no cost words (TimelineOptions.costWords), no amount. */
const clampSaid = (clamp: Clamp, costWords: boolean) => `The reply stopped at ${clamp.tokens.toLocaleString("en-US")} tokens: all that ${costWords ? `the ${amount(clamp.leftUsd)} left of the run's ${amount(clamp.capUsd)} cap` : "was left of the run's cap"} could buy.`;
/** The message of a result that is only the harness's diagnostics block (`<harness>`, then `[error] …` lines), as a
 *  call that threw or named a tool its run does not offer answers: its first error's, else its first line's, without
 *  the severity. Undefined for any other text, whose own first line says what happened. */
function diagnosticOf(text: string): string | undefined {
  const lines = text.trim().split("\n").map((line) => line.trim());
  if (lines[0] !== "<harness>") return undefined;
  const end = lines.indexOf("</harness>");
  const inner = lines.slice(1, end < 0 ? undefined : end).filter(Boolean);
  const said = inner.map((line) => /^\[(\w+)\]\s*(.*)$/.exec(line)).filter((match): match is RegExpExecArray => match !== null);
  const first = said.find((match) => match[1] === "error") ?? said[0];
  return first ? (first[2] ?? "") : (inner[0] ?? "");
}

/** Pi appends its diagnostics after the tool's output. Only unwrap a complete final block backed by the
 *  journal's diagnostics. A tool can print the same tags itself. Take every displayed word from the redacted text. */
function piResultPreview(text: string, diagnostics: unknown): string {
  if (!Array.isArray(diagnostics) || !text.endsWith("\n</harness>")) return text;
  const start = text.lastIndexOf("<harness>\n");
  if (start < 0 || (start > 0 && text[start - 1] !== "\n")) return text;
  const message = diagnosticOf(text.slice(start));
  if (!message || !diagnostics.some((item) => obj(item)?.message === message)) return text;
  return text.slice(0, start) + message;
}

/** A browser call that waited for the person to hand the browser back (pi-browser's `waited_for_person_ms` in its
 *  result's details) says so first, and for how long: its row spans the person's take-over, and without it the call
 *  reads as the agent acting while the person had the browser. "then <what it did>" only for a call that succeeded: one
 *  that failed after its wait reads "Waited for you 11 s: <its label> failed: …", never as having acted. */
const WAITED_FOR_PERSON = "waited_for_person_ms";
/** A browser act the person's take made stale (pi-browser's `page_changed_while_held` in its result's details): the person
 *  drove the page while the call waited, so the call did nothing and the agent takes a new look. Its rows say so in these
 *  words, neutral, never as a failure. */
const PAGE_CHANGED_WHILE_HELD = "page_changed_while_held";
export const PAGE_CHANGED_ROW = "The page changed while you had the browser; the agent takes a new look";
const pageChanged = (tool: string, result: { details?: unknown } | undefined): boolean => BROWSER_STEPS.has(tool) && obj(result?.details)?.[PAGE_CHANGED_WHILE_HELD] === true;
const waitedFirst = (tool: string, result: ToolResultView | undefined, said: string): string => {
  const ms = obj(result?.details)?.[WAITED_FOR_PERSON];
  if (!BROWSER_STEPS.has(tool) || typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return said;
  const long = ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`;
  if (callFailed(tool, result!)) return `Waited for you ${long}: ${said}`;
  return `Waited for you ${long}, then ${said.charAt(0).toLowerCase()}${said.slice(1)}`;
};

/** What a server's note is, by its entry's kind and the marks its writer left (runner/adapter-loop.ts). Where the computer
 *  reaches, where its files are, a command a person stopped, and a cap told before anything has a price are words for the model alone. A replaced
 *  computer's note has no mark. */
function notePhase(kind: string, data: Obj | undefined): (typeof PHASES)[number] | undefined {
  if (kind === FOLDER_SYNC_FAILED) return "folder_sync_failed";
  if (kind === FOLDER_SYNC_LANDED) return "folder_sync_landed";
  if (kind === BROWSERS_UNHELD) {
    const some = (left: unknown) => Array.isArray(left) && left.length > 0;
    return some(data?.failed) || some(data?.creating) ? "browsers_unreleased" : "browsers_released";
  }
  if (kind === COMPUTER_NOTE) return data?.reach === true || data?.files === true || data?.stopped !== undefined ? "model_note" : "computer_replaced_note";
  if (data?.nonePriced === true) return "model_note";
  return data?.capUsd !== undefined ? "cap_near" : data?.freeLimit !== undefined ? "free_limit_near" : undefined;
}

/** One place turns entries into rows, whether they come from a released store or from live events. */
function createProjector(options: TimelineOptions) {
  const redactedWhy = redactOf(options);
  const caps = { ...CAPS, ...options.caps };
  /** A call's arguments as its rows name them: its file path as the host names it (`options.path`). */
  const shown = (args: Obj): Obj => {
    if (!options.path) return args;
    const named = (value: unknown) => (typeof value === "string" && value ? options.path!(value) : value);
    return "path" in args || "file_path" in args ? { ...args, ...("path" in args ? { path: named(args.path) } : {}), ...("file_path" in args ? { file_path: named(args.file_path) } : {}) } : args;
  };
  /** The name a call's label reads its tool by: its catalog name when the run has one for it (options.catalog). */
  const labelled = (tool: string): string => options.catalog?.get(tool) ?? tool;
  const label = (tool: string, args: Obj, result?: ToolResultView) => (pageChanged(tool, result) ? PAGE_CHANGED_ROW : waitedFirst(tool, result, labelOf(labelled(tool), shown(args), result, options.labels)));
  const seen = new Set<string>();
  const calls = new Map<string, OpenCall>();
  // Results stored before their call (a harness bridge once wrote a result before the answer holding its call), by
  // `conversation:id`: the call, when it comes, takes its result and is done.
  const early = new Map<string, { row: TimelineEvent; view: ToolResultView; shown: ToolResultView }>();
  const previous = new Map<number, string>();
  // Whether a tool of the conversation's latest round ended the turn, or a turn's end (TURN_END) came after it: then
  // the turn is over, and what comes next is the person's next message, not a steer. `endedRound`: that tool's round.
  const ended = new Map<number, boolean>();
  const endedRound = new Map<number, number>();
  // The round of the calls the loop's record kept, by `conversation:request`: its first call's entry.
  const recordedRounds = new Map<string, number>();
  // Conversations whose turn an abort cut since their latest tool round (a stop, a cancel): an aborted tool, or a model
  // request that had left and was aborted. That turn is over too, so the next message comes in a new turn, never a steer.
  const cutTurns = new Set<number>();
  const systems = new Set<number>();
  const browsers = new Set<number>();
  // Browser charges (BROWSER_CHARGE), folded into their call's row: what each row's charges sum to, the call each session
  // was last charged under, and each conversation's latest browser call.
  const folded = new Map<TimelineEvent, { known: number; unpriced: boolean }>();
  const sessionCalls = new Map<string, OpenCall>();
  const browserCalls = new Map<number, OpenCall>();
  const children = new Map<number, string>();
  const rows: TimelineEvent[] = [];
  let seq = 0;
  let stamp = 0;
  let root: number | undefined;
  let current = options.conversationId ?? 0;
  const meter = createMeter();
  // Each conversation's latest answer, by entry id: a continuation's calls show under it.
  const answers = new Map<number, number | undefined>();
  // Per conversation, the text answer that ended its request, until its turn shows whether it was the last thing said: a
  // later answer, or a continuation, with text or a call makes it a text_block (a harness's commentary before a tool of
  // its own, which its host never sees as a call); a person's message settles it. A later answer of the same turn, an
  // empty one too, takes its place, so the earlier one is a text_block then.
  const provisional = new Map<number, TimelineEvent>();
  // Per conversation, the open turn's latest final_answer row and whether the model's output limit cut it: cleared when
  // the turn continues, ends (LOOP_TURN_END / TURN_END), or the next user/origin input starts, so only a partial answer
  // kept on an interrupted turn is marked `interrupted: true`.
  const turnAnswer = new Map<number, { row: TimelineEvent; cut: boolean }>();
  /** Which user entries the server wrote (origin.ts): each shows as the server's, never as the person's. */
  const origins = originMatcher();

  function make(kind: TimelineKind, conv: number, id: string, fields: Partial<TimelineEvent> = {}): TimelineEvent {
    const timestamp = new Date(stamp).toISOString();
    const next = seq++;
    const row: TimelineEvent = {
      id, timestamp, created_at: timestamp, kind, summary: null, agent_label: options.agentLabel?.(conv) ?? null,
      tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null,
      tool_result_size_bytes: null, text: null, conversation_id: conv, ...fields, seq: fields.seq ?? next,
    };
    const parent = fields.parent_tool_use_id ?? children.get(conv);
    if (parent !== undefined) row.parent_tool_use_id = parent;
    if (kind === "error" && options.redact) {
      if (row.summary !== null) row.summary = options.redact(row.summary);
      if (row.text !== null) row.text = options.redact(row.text);
    }
    // A person's own message and the agent's own words (its text, its answer) show as written, their held keys redacted
    // (readMessage): a URL in them keeps its fragment and query values. scrubUrls is for the URLs of what the model read
    // (a tool's result, a page's title, a call's arguments) and for its thinking.
    const whole = WHOLE.has(kind);
    if (row.summary !== null) row.summary = whole ? cut(row.summary, caps.summary) : clean(row.summary, caps.summary);
    if (row.tool_input_preview !== null) row.tool_input_preview = clean(row.tool_input_preview, caps.preview);
    if (row.tool_result_preview !== null) row.tool_result_preview = clean(row.tool_result_preview, caps.preview);
    if (row.text !== null) row.text = whole ? cut(row.text, caps.text) : clean(row.text, caps.text);
    for (const key of ["round", "parent_tool_use_id", "session", "path", "usage", "origin", "source"] as const) if (row[key] === undefined) delete row[key];
    return row;
  }

  // A workflow read's text belongs to the model. Keep it out of previews, full call views and trace spans.
  const viewOf = (message: Obj): ToolResultView => {
    const bytes = obj(message.details)?.workflowReadBytes;
    return { text: typeof bytes === "number" ? `${bytes} bytes` : textOf(message), details: message.details, isError: message.isError === true };
  };
  /** Text as the host's `redact` makes it (as given without one). */
  const redactText = (text: string): string => (options.redact && text ? options.redact(text) : text);
  /** A value (a call's arguments, a result's details) with each of its strings as the host's `redact` makes it, so a
   *  label, a preview or an answer taken from it holds none of what redaction takes out. */
  const redactValue = (value: unknown): unknown => {
    if (!options.redact) return value;
    if (typeof value === "string") return redactText(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]));
    return value;
  };
  /** The arguments of calls a read withholds whole (argsOf). */
  const withheldArgs = new WeakSet<Obj>();
  /** A call's arguments as its rows may show them: redacted once, where the call is first seen (redactValue). Arguments
   *  whose JSON holds a held value no cut in place takes (`holds`: split across two of their
   *  strings, or across a property name and its value, which redactValue reads one at a time) are withheld whole, in a
   *  read with calls or without: the call's rows read it as one with no arguments, its preview is "[redacted]" and its
   *  `tool_input` is left out. */
  const argsOf = (args: Obj): Obj => {
    if (argsHeld(args)) {
      const none: Obj = {};
      withheldArgs.add(none);
      return none;
    }
    return options.redact ? (redactValue(args) as Obj) : args;
  };
  /** Whether the read withholds `args` whole (argsOf); arguments that cannot be read as JSON are. */
  const argsHeld = (args: Obj): boolean => {
    if (!options.holds) return false;
    try {
      return options.holds(JSON.stringify(args));
    } catch {
      return true;
    }
  };
  /** An outcome's words as the summary shows them: its verdict (`failed:`, `refused:`) as read, and only what follows it
   *  redacted, so a redaction that takes the whole detail still leaves the verdict, as the row's status says. */
  const saidOf = (text: string): string => {
    const verdict = /^(\w+): /.exec(text);
    return verdict ? `${verdict[1]}: ${scrubUrls(firstLine(redactText(text.slice(verdict[0].length))))}` : scrubUrls(firstLine(redactText(text)));
  };
  /** A result as its rows show it: its whole output redacted once, or "[redacted]" when it is withheld whole (`withheld`),
   *  which its label, summary and preview are all taken from (resultRow); its details and error flag as they came. */
  const shownOf = (tool: string, view: ToolResultView): ToolResultView =>
    withheld(tool, view.text) ? { ...view, text: "[redacted]", details: redactValue(view.details) }
    : options.redact ? { ...view, text: view.text ? options.redact(view.text) : view.text, details: redactValue(view.details) } : view;
  /** What a finished sub-agent's row says of its reply: its `answer` where it is one (answerField), else its first words
   *  (saidSummary). The answer is taken from the whole reply as it came (`view`), since a host's `redact` may clip what it
   *  returns (`shown`) and a clipped reply no longer parses; it is then redacted itself, which also reads what JSON escapes
   *  hid. A reply withheld whole stays so. */
  const doneSaid = (view: ToolResultView, shown: ToolResultView): string => {
    const answer = shown.text === "[redacted]" ? undefined : answerField(view.text);
    return scrubUrls(answer === undefined ? redactText(saidSummary(shown.text)) : firstLine(redactText(answer)));
  };
  /** Whether a call of `tool`'s output is withheld whole before any row shows it: a web call's output, read as it came
   *  through `holds` (TimelineOptions.holds, web-calls.ts webHeld). */
  const withheld = (tool: string, text: string): boolean => (options.holds && text && isWebCall(tool) ? (options.webHolds?.(tool, text) ?? webHeld(tool, text, options.holds)) : false);
  const failure = (text: string) => scrubUrls(firstLine(str(json(text)?.message) ?? diagnosticOf(text) ?? text)) || "no detail";
  /** A call's name on its rows: a refused one's in plain words (refusedLabel), else its label. */
  const nameFor = (tool: string, args: Obj, view: ToolResultView, result: ToolResultView) => (refused(view) ? refusedLabel(labelled(tool), shown(args)) : label(tool, args, result));
  /** The tools each codemode call's script has called so far, each once in first-call order. */
  const scriptCalls = new Map<TimelineEvent, string[]>();
  /** A call nested under a codemode call names its tool in that call's preview (`tools.web_search, tools.web_fetch`):
   *  the row shows what the script did, read from the calls it made, never from its text, which can hold what a computer
   *  act types. Returns the script's row when its preview changed. */
  const scriptCalled = (conv: number, parent: string, name: string): TimelineEvent | undefined => {
    const script = calls.get(`${conv}:${parent}`);
    if (script?.name !== "codemode" || script.use.tool_input_preview === "[redacted]") return undefined;
    const called = scriptCalls.get(script.use) ?? [];
    if (called.includes(name)) return undefined;
    called.push(name);
    scriptCalls.set(script.use, called);
    script.use.tool_input_preview = cut(called.map((tool) => `tools.${tool}`).join(", "), caps.preview);
    delete script.use.tool_input_described;
    return script.use;
  };
  /** The `tool_use` row of a call, its result not in yet: its summary (as a call at work reads) and preview from `args`, as its rows show them (argsOf), and a `calls`
   *  read's `tool_input` from `raw`, the arguments as the call came; `fields` is what differs between a stored call and
   *  a nested one. */
  const useRow = (conv: number, rowId: string, callId: string, name: string, args: Obj, raw: Obj, fields: Partial<TimelineEvent>) => {
    if (name === "ask_person" && raw.questions !== undefined && !withheldArgs.has(args)) {
      const questions = questionsOf(raw, text => scrubUrls((options.questionRedact ?? redactText)(text)), options.deviceAnswers);
      const input = questions.length ? { questions } : {};
      return make("tool_use", conv, rowId, { summary: runningLabelOf(labelled(name), input, options.labels),
        tool_name: name, tool_use_id: callId, ...input, ...(options.calls ? { tool_input: questions.length ? { questions: asCalled(questions) } : {} } : {}), ...fields });
    }
    return make("tool_use", conv, rowId, { summary: runningLabelOf(labelled(name), shown(args), options.labels), tool_name: name, tool_use_id: callId, tool_input_preview: previewOf(name, args), ...(described(name, args) && { tool_input_described: true as const }), ...inputOf(args, raw), ...fields });
  };
  /** Whether the preview is what the agent says of the command or code beside it. Alone, or on a tool that is another's (a catalog's, or
   *  a pane's `<server>.<tool>`), a `description` is an argument like any other: a ticket's text. */
  const described = (name: string, args: Obj): boolean => !withheldArgs.has(args) && !!str(args.description) && !!(str(args.command) ?? str(args.code))
    && !isCatalogTool(labelled(name)) && !labelled(name).includes(".");
  /** A call's input preview from `args`, as its rows show them (argsOf): "[redacted]" for arguments argsOf withholds whole;
   *  else the value of the first key a preview reads (inputPreview); else, for a catalog tool's call (an MCP server's,
   *  monid's), whose arguments are its own, the arguments as compact JSON, `{}` for none, read as a `calls` read's
   *  `tool_input` reads them (inputShown: each name through `redact`, a number `held` names as "[redacted]") to the
   *  preview's bound, which make() cuts it at. A built-in tool's call with none of those keys has none: what a computer
   *  act types is never shown. */
  const previewOf = (name: string, args: Obj): string | null => {
    if (withheldArgs.has(args)) return "[redacted]";
    const known = inputPreview(args, caps.preview);
    if (known !== null || !isCatalogTool(labelled(name))) return known;
    return JSON.stringify(inputShown(args, caps.preview, (text) => text, redactText, options.held ?? options.calls?.held));
  };
  /** A `calls` read's `tool_input` (inputShown), at most `calls.result` characters of names and values a row: the raw arguments
   *  through `calls.input`, else the arguments as the rows show them. None when the arguments themselves are withheld:
   *  argsOf reads `raw` whole through `holds`, so a value split across two of the raw strings withholds both. */
  const inputOf = (args: Obj, raw: Obj): { tool_input?: Obj } => {
    if (!options.calls || withheldArgs.has(args)) return {};
    const { result, input, held = options.held } = options.calls;
    const shown = obj(input ? inputShown(raw, result, input, options.redact, held) : inputShown(args, result, (text) => text, options.redact, held));
    return shown ? { tool_input: shown } : {};
  };
  /** A call's output as a `calls` read shows it (tool_result_text): redacted by its redactor, else the rows' own, then its
   *  URLs' query values elided, cut at `calls.result`; a web call's every url whole, only its long texts cut
   *  (web-calls.ts). Every secret check reads the text as it came, never as shown: elided, a URL's query and userinfo are
   *  cut apart, and a held value in one no longer reads as itself. The served redactor (redactedCall) elides each piece it
   *  read after redacting it, so what it returns is already as shown and the elision here changes nothing in it. */
  const wholeRedact = options.calls?.redact ?? options.redact;
  const callShown = (text: string) => scrubUrls(wholeRedact ? wholeRedact(text) : text);
  const resultText = (tool: string, text: string): string | null => {
    if (!text) return null;
    if (withheld(tool, text)) return "[redacted]";
    const web = webShownOf(tool, text, callShown);
    return web ? webWithin(web, options.calls!.result) : cut(callShown(text), options.calls!.result);
  };
  /** The `tool_result` row of a finished call, named `named`; `parent` is a nested call's caller. */
  /** A call that returned but whose result says it did not do its work (a refused fetch) reads as that, failed. Its
   *  outcome is read once, for the summary and the status both. */
  /** A tool's output, like an error, can carry a key its provider echoed. What its rows show of it (the call's label, the
   *  result's summary and preview) comes from `shown`, its whole text as the host's `redact` makes it (shownOf, once per
   *  result), before any of it is taken or cut, so none keeps a piece of a key. Whether it failed, and why, is read from
   *  the output as it came (`view`), as its status is; only the words the summary shows of that are redacted. */
  const resultRow = (conv: number, rowId: string, tool: { name: string; callId: string | null; round?: number }, named: string, view: { text: string; isError: boolean; details?: unknown }, shown: { text: string }, parent?: string, cut = false, preview = shown.text) => {
    // Where the person is now is the model's to read: no reader of the run is shown it (live-place-tool.ts).
    if (labelled(tool.name) === LIVE_TOOL && !view.isError) {
      shown = { text: "Shown to the agent alone." };
      preview = shown.text;
      view = { isError: false, text: shown.text };
    }
    // A refusal repeats what the person wrote with their "no", with the day the agent alone is told (person-day.ts). A
    // call's own output is never touched: its words are not the person's.
    if (refused(view) || (view.isError && view.text.startsWith(USER_DENIED_OPENING))) {
      [view, shown, preview] = [{ ...view, text: withoutPersonDay(view.text) }, { text: withoutPersonDay(shown.text) }, withoutPersonDay(preview)];
    }
    const outcome = outcomeOf(tool.name, view);
    // The words the summary shows of it, read from the whole output as redacted (`shown`), never from the output as it
    // came: an outcome that takes the output apart (a learned workflow's lines, joined) could split a held value the
    // whole text's redaction finds into pieces the summary's own redaction no longer would (#2452). Whether it failed
    // is still read from the output as it came: one whose redacted output gives no words reads failed with no detail, never
    // ok, and never the detail as it came.
    const worded = shown.text === view.text ? outcome : outcomeOf(tool.name, { ...view, text: shown.text });
    // A call refused before it ran is named refused already (refusedLabel), and a computer step's label says it could not
    // (saysFailure, asked of an error alone, with the text its label read): its row says why, never that it failed.
    // Made only for a call that failed: a successful one's output (megabytes, a page or a file) is never read for it.
    const failedSummary = () => refused(view) || (view.isError && saysFailure(tool.name, { text: shown.text, details: view.details, isError: true })) ? `${named}: ${failure(shown.text)}` : `${named} failed: ${failure(shown.text)}`;
    // One the run's end closed has no outcome, so no status. It and any other cut off before it ended read interrupted,
    // as a call with no result does (interrupt): never failed, whatever it had put out by then.
    const unended = endedWithRun(view);
    const interrupted = view.isError && !refused(view) && (cut || unended || obj(view.details)?.[CALL_INTERRUPTED] === true);
    const bytes = obj(view.details)?.workflowReadBytes;
    const lengths = resultCut(obj(view.details)?.agentrunResultCut);
    const row = make("tool_result", conv, rowId, {
      summary: interrupted ? `${named} interrupted` : !view.isError && pageChanged(tool.name, view) ? PAGE_CHANGED_ROW : view.isError ? failedSummary() : worded ? `${named}: ${saidOf(worded.text)}` : outcome?.failed ? `${named}: failed` : `${named}: ok`, tool_name: tool.name, tool_use_id: tool.callId,
      tool_status: unended ? null : failedWith(view, outcome) ? "failed" : "success", tool_result_preview: preview ? scrubbedCut(preview, caps.preview) : null,
      tool_result_size_bytes: typeof bytes === "number" ? bytes : utf8Bytes(view.text), round: tool.round, parent_tool_use_id: parent, ...(refused(view) ? { refused: true as const } : {}),
      ...(interrupted ? { interrupted: true as const } : {}),
      ...(interrupted && obj(view.details)?.[CALL_STOPPED] === true ? { stopped: true as const } : {}),
      ...(lengths ? { tool_result_cut: lengths } : {}),
      ...(options.calls && !options.calls.noOutput ? { tool_result_text: resultText(tool.name, view.text) } : {}),
    });
    if (row.tool_status === "success" && row.tool_result_preview && row.tool_result_preview !== "[redacted]") {
      Object.assign(row, resultFieldsOf(labelled(tool.name), shown.text));
    }
    return row;
  };

  /** The call a browser charge belongs to (BROWSER_CHARGE): the one it names, else its session's last charged call, else
   *  its conversation's latest browser call. Only a browser step's call (BROWSER_STEPS), so every row a charge folds into
   *  is one chargedTool names the browser's. Undefined when none is in these rows. */
  function browserCallOf(data: Obj | undefined): OpenCall | undefined {
    const [id, tag] = [str(data?.call), str(data?.tag)];
    const conv = typeof data?.conversation === "number" ? data.conversation : undefined;
    const found = id ? ((conv === undefined ? undefined : calls.get(`${conv}:${id}`)) ?? [...calls.values()].find((call) => call.use.tool_use_id === id)) : undefined;
    const named = found && BROWSER_STEPS.has(found.name) ? found : undefined;
    const call = named ?? (tag ? sessionCalls.get(tag) : undefined) ?? (conv === undefined ? undefined : browserCalls.get(conv));
    if (call && tag) sessionCalls.set(tag, call);
    return call;
  }

  /** Adds a browser charge (`usd`, null when unknown) to the `usage` of its call's row, which is returned. The row is one
   *  call, so a charge with no price makes it one not priced (`unpriced: 1`) however many it booked, as the usage row
   *  counts a paid call once. */
  function foldCharge(row: TimelineEvent, usd: number | null): TimelineEvent {
    const sum = folded.get(row) ?? { known: 0, unpriced: false };
    if (usd === null) sum.unpriced = true;
    else sum.known += usd;
    folded.set(row, sum);
    const known = Math.round(sum.known * 1e12) / 1e12;
    row.usage = sum.unpriced ? { usd: null, requests: 0, so_far_usd: known, unpriced: 1 } : { usd: known, requests: 0 };
    return row;
  }

  /** The rows of pi's calls an abort cut since its model was last asked (REQUEST_STARTED) or the run last ended
   *  (RUN_END): the ones the next end may mark. */
  const abortedRows: TimelineEvent[] = [];

  /** A call that spawned a conversation: its rows, and the child's, now name it as their parent. */
  function adopt(conv: number, child: number, callId: string, args: Obj, fallback: string): TimelineEvent[] {
    if (children.has(child) || child === conv) return [];
    children.set(child, callId);
    const patched = rows.filter((row) => row.conversation_id === child);
    for (const row of patched) row.parent_tool_use_id ??= callId;
    const task = str(args.task) ?? str(args.prompt) ?? str(args.description) ?? fallback;
    const started = make("subagent_started", conv, `${conv}:sub:${callId}`, { summary: `Subagent: ${firstLine(task)}`, tool_use_id: callId });
    rows.push(started);
    return [...patched, started];
  }

  function push(entry: EntryLike): TimelineEvent[] {
    const conv = entry.conversationId ?? options.conversationId ?? 0;
    if (entry.id !== undefined) {
      const key = `${conv}:${entry.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
    }
    root ??= conv;
    current = conv;
    const message = entry.model?.[0];
    const origin = origins({ ...entry, conversationId: conv });
    const at = message?.timestamp;
    if (typeof at === "number" && Math.abs(at) <= 8.64e15) stamp = at;
    const base = `${conv}:${entry.id ?? seq}`;
    const out: TimelineEvent[] = [];
    const add = (row: TimelineEvent) => { rows.push(row); out.push(row); };
    const touch = (row: TimelineEvent) => { if (!out.includes(row)) out.push(row); };

    // A run that asks its model is at work again: what was cut before is not this stretch's end to mark. Not at the row
    // naming a claim's runner, nor at RUN_RESUMED: a runner that takes its own run back writes neither. A claim that
    // only writes the end of a waiting stop asks nothing, so what that stop cut keeps its mark.
    if (entry.kind === REQUEST_STARTED && !isSide(entry)) abortedRows.length = 0;
    // The wrap-up's refusal of a call, kept for the run's view: its result row is the call's own.
    if (entry.kind === CAP_REFUSED) return out;
    // A paid call the run went on without, kept for the run's view: its result row is the call's own.
    if (entry.kind === PAID_CALL_REFUSED) return out;
    if (entry.kind === CAP_WRAPUP || entry.kind === COMPUTER_NOTE || entry.kind === BROWSERS_UNHELD || entry.kind === FOLDER_SYNC_FAILED || entry.kind === FOLDER_SYNC_LANDED) {
      // What the run's model was told near its cap, or after its computer was replaced: the server's row (`origin:
      // "server"`, in the words of its other rows), no request, no cost, and no message any turn took (its id ends in
      // NOTE_SUFFIX, which isMessageRow passes over). A dollar cap's note (it names `capUsd`) with no cost words says
      // the run neared its cap, no amount; the model was told the note as written.
      const data = obj(entry.data);
      const told = str(data?.words);
      const words = told && entry.kind === CAP_WRAPUP && data?.capUsd !== undefined && options.costWords === false ? CAP_WRAPUP_UNPRICED : told;
      const phase = notePhase(entry.kind, data);
      if (words) add(make("phase", conv, `${base}${NOTE_SUFFIX}`, { summary: `AgentRun: ${words}`, text: words, origin: "server", ...(phase ? { phase } : {}) }));
      return out;
    }
    const metered = meter.push(entry);
    if (metered === "mark") {
      // A request's mark or cost, or pi's answer to a request that never left: counted, nothing to show.
    } else if (metered === "refusal" && message) {
      // A request the run's cap refused, never sent: no request. Its text is the error as written (a host reads its code
      // from it), its summary the cap's own words, after the code ("Not sent: ...").
      const why = redactedWhy(str(message.errorMessage) ?? "spend_cap_reached: Not sent: the run's spend cap refused the request.");
      // A run its computer's start stopped (paid-calls.ts stopRun) is refused in that end's words, whose code leads them
      // (computer_unavailable: ...): the row says the words, its text keeps the code.
      const words = why.replace(/^spend_cap_reached(?: \([^)]*\))?: /, "").replace(/^computer_unavailable: /, "");
      add(make("error", conv, base, { summary: firstLine(words.startsWith("Not sent:") ? words : `Not sent: ${words}`), text: why }));
    } else if (metered === "unsent" && message) {
      // A request the session's model proxy refused before it went out: the CLI's error for it is that refusal, said as
      // one, never a failure a provider may still bill.
      const refusal = meter.unsent();
      const words = redactedWhy(refusal?.words || (str(message.errorMessage) ?? ""));
      const head = "Not sent: the runner refused this model request before it went out, so it costs nothing";
      const said = refusal?.status === undefined ? words : `${refusal.status}: ${words}`;
      add(make("error", conv, base, { summary: `${head} (${cut(firstLine(said), Math.max(0, caps.summary - head.length - 3))})`, text: redactedWhy(str(message.errorMessage) ?? words) }));
    } else if (metered === "charge") {
      // A paid tool's charge: counted in the cost, and shown on a line of its own, or a browser's on its call's row.
      const data = obj(entry.data);
      const [tool, by, usd] = [str(data?.tool) ?? "a tool", str(data?.charged_by) ?? "its provider", data?.usd];
      const amount = typeof usd === "number" && Number.isFinite(usd) ? dollars(usd) : "an unknown amount";
      // Its `usage` is the charge alone (no request): a host sums a run's paid tools from the same rows as its cost.
      const charge = typeof usd === "number" && Number.isFinite(usd) ? usd : null;
      const call = tool === BROWSER_CHARGE ? browserCallOf(data) : undefined;
      if (call) touch(foldCharge(call.use, charge));
      else add(make("phase", conv, base, { summary: toolCostWords(options, by, amount, tool), tool_name: tool, tool_use_id: str(data?.call) ?? null, usage: { usd: charge, requests: 0 } }));
    } else if (metered === "unmetered") {
      // A call with no price: shown, never counted in the cost.
      const data = obj(entry.data);
      const tool = str(data?.tool) ?? "a tool";
      add(make("phase", conv, base, { summary: `Not metered: ${tool} has no price set, so it is outside the run's cost`, tool_name: tool, tool_use_id: str(data?.call) ?? null }));
    } else if ((metered === "answer" || metered === "call" || metered === "continued") && message) {
      const asked = entry.recordedRound === undefined ? undefined : `${conv}:${entry.recordedRound}`;
      const round = metered === "continued" && answers.has(conv) ? answers.get(conv) : asked === undefined ? entry.id : (recordedRounds.get(asked) ?? entry.id);
      if (asked !== undefined && round !== undefined) recordedRounds.set(asked, round);
      if (metered !== "continued") answers.set(conv, entry.id);
      if (message.stopReason === "error") {
        // A ChatGPT plan's limit reached, a request stopped for its provider's silence, one whose model its provider
        // refused, or one it refused on a safety policy (the model proxy's own answer, by its code), reads in its own
        // words alone.
        const proxied = proxyAnswerOf(message.errorMessage);
        const own = proxied?.code === PLAN_LIMIT_CODE || proxied?.code === MODEL_STALLED_CODE || proxied?.code === MODEL_REFUSED_CODE || proxied?.code === CONTENT_FILTER_CODE ? proxied.message : undefined;
        // The server may hand a refusal in a person's words beside the provider's (too-long.ts withTooLongWords).
        const why = redactedWhy(own || (str(message.shownError) ?? str(message.errorMessage) ?? "unknown error"));
        // One with no price of its own (a provider's refusal sends none) is a cost unknown, never $0: the provider may
        // still bill it (run-adapters answeredUnpriced). Its row says so, as the usage row counts it "not priced".
        const priced = Number.isFinite(obj(obj(message.usage)?.cost)?.total);
        // The note is ours, so it stays whole: only the provider's words give way when the summary's cap (make) would cut it.
        const [head, note] = ["Model request failed: ", priced ? "" : UNPRICED_FAILURE];
        add(make("error", conv, base, { summary: `${head}${cut(firstLine(why), Math.max(0, caps.summary - head.length - note.length))}${note}`, text: why,
          ...(isFailureCause(message.agentrunFailureCause) ? { reason: message.agentrunFailureCause } : {}) }));
      } else if (message.stopReason !== "aborted") {
        const blocks = blocksOf(message);
        const settled = provisional.get(conv);
        if (settled && (textOf(message) || blocks.some((block) => block.type === "toolCall"))) {
          settled.kind = "text_block";
          touch(settled);
          provisional.delete(conv);
          turnAnswer.delete(conv);
        }
        const first = (type: string) => blocks.findIndex((block) => block.type === type);
        const thinking = scrubUrls(redactText(textOf(message, "thinking", "thinking")));
        if (thinking) add(make("thinking", conv, `${base}:${first("thinking")}`, { summary: `Thinking: ${cut(firstSentence(thinking), caps.thinking)}`, text: thinking }));
        const text = redactText(textOf(message));
        // A text the model's output limit cut is the answer its run ends on, unfinished (the run's read says so, result.cut),
        // so it is the turn's answer as a finished one is: what audits, learning and a workflow's hand-back read.
        const final = (message.stopReason === "stop" || (message.stopReason === "length" && text !== "")) && !blocks.some((block) => block.type === "toolCall");
        // A final stop's text block is its answer even when empty: the model ended its turn on purpose, with nothing to
        // say. A message with no text block (a request the adapter bridge writes without content) shows none.
        // An answer its turn goes on from is a text_block (provisional, below), an empty one too.
        if (text || (final && first("text") >= 0)) {
          const row = make(final ? "final_answer" : "text_block", conv, `${base}:${first("text")}`, { summary: saidSummary(text), text });
          add(row);
          if (final) {
            const earlier = provisional.get(conv);
            if (earlier) {
              earlier.kind = "text_block";
              touch(earlier);
            }
            provisional.set(conv, row);
            turnAnswer.set(conv, { row, cut: message.stopReason === "length" });
          }
        }
        // A reply that stopped at the output its request's cap limited it to says so, with the numbers.
        const clamp = metered === "answer" && message.stopReason === "length" ? meter.clamp() : undefined;
        if (clamp) add(make("phase", conv, `${base}:clamp`, { summary: clampSaid(clamp, options.costWords !== false) }));
        const structuredAsk = blocks.some(b => b.type === "toolCall" && b.name === "ask_person" && obj(b.arguments)?.questions !== undefined);
        blocks.forEach((block, index) => {
          const [id, name] = [str(block.id), str(block.name)];
          if (block.type !== "toolCall" || !id || !name) return;
          const input = obj(block.arguments) ?? {};
          const raw = name !== "ask_person" ? input : {
            ...(typeof input.question === "string" ? { question: input.question } : {}),
            ...(structuredAsk ? { questions: input.questions ?? [] } : {}),
          };
          const args = argsOf(raw);
          if (BROWSER_OPENERS.has(name) && !browsers.has(conv)) {
            browsers.add(conv);
            add(make("phase", conv, `${base}:${index}:session`, { summary: "A live browser session started" }));
          }
          // A call the loop's record kept for a tool that nests (a script's, tools_call's) sits under that tool's call; one
          // made inside a call of the harness's own (Codex's `exec`) under that call, which its record names. SDK calls keep
          // their validated explicit parent.
          const nesting = (entry.recordedCall ? (entry.parentCall ?? nestingCallOf(id)) : undefined) ?? str(obj(entry.data)?.parentCallId);
          const use = useRow(conv, `${base}:${index}`, id, name, args, raw, { round, ...(nesting ? { parent_tool_use_id: nesting } : {}) });
          const callArgs = name === "ask_person" && raw.questions !== undefined && !withheldArgs.has(args)
            ? (use.questions ? { questions: use.questions } : {})
            : args;
          const before = early.get(`${conv}:${id}`);
          const opened: OpenCall = { conv, name, args: callArgs, round, use, done: before !== undefined };
          calls.set(`${conv}:${id}`, opened);
          if (BROWSER_STEPS.has(name)) browserCalls.set(conv, opened);
          add(use);
          if (entry.spawns !== undefined) for (const row of adopt(conv, entry.spawns, id, args, name)) touch(row);
          const script = nesting ? scriptCalled(conv, nesting, name) : undefined;
          if (script) touch(script);
          // Its result came first: it is this call's, so it reads with the call's label and sits right after it.
          if (before) {
            early.delete(`${conv}:${id}`);
            const named = nameFor(name, callArgs, before.view, before.shown);
            use.summary = clean(named, caps.summary);
            const fresh = resultRow(conv, before.row.id, { name, callId: id, round }, named, before.view, before.shown);
            if (fresh.wake) before.row.wake = fresh.wake;
            else delete before.row.wake;
            // One stored without a name was made as any tool's, or with no text (options.live): it is made whole again, so a
            // place's shows none and any other's shows its own.
            if ((options.live && !before.view.isError) || labelled(name) === LIVE_TOOL) Object.assign(before.row, fresh);
            Object.assign(before.row, { summary: fresh.summary, tool_name: fresh.tool_name, tool_status: fresh.tool_status, seq: (use.seq ?? 0) + 0.5, ...(round === undefined ? {} : { round }), ...(fresh.refused ? { refused: true as const } : {}) });
            rows.splice(rows.indexOf(before.row), 1);
            rows.splice(rows.indexOf(use) + 1, 0, before.row);
            touch(before.row);
          }
        });
      }
    } else if (entry.kind === "pi.tool-result" && message) {
      const id = str(message.toolCallId) ?? "";
      const call = calls.get(`${conv}:${id}`);
      const name = call?.name ?? str(message.toolName) ?? "tool";
      const view = viewOf(message);
      const shown = shownOf(name, view);
      // A call that failed ended nothing: the agent goes on after it, so a message then is still a steer.
      // One that ended the turn ended it for its whole round, whichever of the round's calls came first.
      if (entry.spawns === undefined) {
        const ends = endsTurn(name) && !view.isError;
        if (ends && call?.round !== undefined) endedRound.set(conv, call.round);
        ended.set(conv, ends || (ended.get(conv) === true && call?.round !== undefined && endedRound.get(conv) === call.round));
      }
      // One an abort cut did end the turn. A round's results come in as its calls end, so one that ended before the abort
      // comes first and never clears it.
      if (abortedCall(entry)) cutTurns.add(conv);
      else if (entry.spawns === undefined) cutTurns.delete(conv);
      const args = call?.args ?? {};
      const named = nameFor(name, args, view, shown);
      if (call) {
        call.done = true;
        call.use.summary = clean(named, caps.summary);
        touch(call.use);
      }
      const diagnostics = obj(entry.data)?.diagnostics;
      const nameless = options.live === true && !call && str(message.toolName) === undefined && !view.isError;
      const [label, seen, told] = nameless ? [nameFor(name, args, UNSAID, UNSAID), UNSAID, UNSAID] : [named, view, shown];
      const preview = view.isError && !refused(view) ? piResultPreview(shown.text, diagnostics) : told.text;
      const row = resultRow(conv, base, { name, callId: id || null, round: call?.round }, label, seen, told, call?.use.parent_tool_use_id, cutBy(diagnostics), preview);
      if (row.interrupted && abortedCall(entry)) abortedRows.push(row);
      if (!call && id) early.set(`${conv}:${id}`, { row, view, shown });
      add(row);
      if (!view.isError) {
        const answer = str(args.answer);
        if (name === "submit" && answer !== undefined) add(make("final_answer", conv, `${base}:answer`, { summary: saidSummary(answer), text: answer }));
        if (name === "request_sign_in") {
          const reason = str(args.reason);
          add(make("waiting", conv, `${base}:waiting`, { summary: `Waiting for you: ${reason ? firstLine(reason) : "sign in on the live browser"}` }));
        }
        if (name === "browser_release") {
          browsers.delete(conv);
          add(make("phase", conv, `${base}:phase`, { summary: "Released the browser session" }));
        }
        savedPaths(name, args, view).map((file) => (options.path ? options.path(file) : file)).forEach((file, index) => add(make("phase", conv, `${base}:saved:${index}`, { summary: `Saved ${file}`, path: file })));
        const child = obj(message.details)?.conversationId;
        if (typeof child === "number") {
          for (const row of adopt(conv, child, id, args, named)) touch(row);
          // A call answered as its child started (`details.spawnOnly`: a spawn whose child runs beside its parent) says
          // nothing of the child's end: no completion here.
          if (obj(message.details)?.spawnOnly !== true) add(make("subagent_completed", conv, `${conv}:done:${id}`, { summary: `Subagent done: ${doneSaid(view, shown)}`, tool_use_id: id }));
        }
      }
    } else if (entry.kind === RUN_END) {
      if (obj(entry.data)?.stopped === true) for (const row of abortedRows) {
        row.stopped = true;
        touch(row);
      }
      abortedRows.length = 0;
    } else if (entry.kind === "pi.system") {
      if (systems.has(conv)) add(make("phase", conv, base, { summary: "Tools changed" }));
      systems.add(conv);
    } else if (entry.kind === "pi.reset") {
      // The new context and a summary of the older one are words from the run: redacted by the host, before any cut.
      add(make("phase", conv, base, { summary: "Context reset", text: redactText(textOf(message)) || null }));
    } else if (entry.kind === "pi.compaction") {
      add(make("phase", conv, base, { summary: "Summarized older context", text: redactText(textOf(message)) || null }));
    } else if (entry.kind === HOST_PHASE) {
      // Stamp a phase with the host's time even if the next model request already began.
      const at = obj(entry.data)?.at;
      if (typeof at === "number" && Math.abs(at) <= 8.64e15) stamp = at;
      if (obj(entry.data)?.offloadSaved) savedPaths("offload", {}, { text: "", details: entry.data, isError: false }).forEach((saved, i) => {
        const path = options.path ? options.path(saved) : saved;
        add(make("phase", conv, base + ":saved:" + i, { summary: "Saved " + path, path, tool_use_id: str(obj(entry.data)?.callId) }));
      });
      const summary = str(obj(entry.data)?.summary);
      // A step can carry a harness's own words (a notice): redacted as an answer is, before the first line is taken of it.
      // A step that is a turn's error says so: a reader of `error` rows alone would pass it by.
      const sandbox = sandboxEvent(obj(entry.data)?.sandbox);
      // Only the row naming a claim's runner keeps a `runner` beside its words (runner/adapter-loop.ts claimedByEntry).
      const claimed = typeof obj(entry.data)?.runner === "string";
      const tells = obj(entry.data)?.tells;
      if (summary) add(make("phase", conv, base, { summary: firstLine(redactText(summary)), ...(obj(entry.data)?.turnError === true ? { turn_error: true as const } : {}), ...(claimed ? { phase: "runner_claimed" as const } : tells === "turn_lost" || isHostStep(tells) ? { phase: tells } : {}), ...(sandbox ? { sandbox } : {}) }));
    } else if (entry.kind === USER_SHELL) {
      // A person's command and its output, as the model's record has them: redacted by the host once more before any cut,
      // as a person's message is. Its rows are a call's pair, the person's, so a client shows it as a command that ran.
      const data = obj(entry.data);
      if (typeof data?.at === "number" && Math.abs(data.at) <= 8.64e15) stamp = data.at;
      const command = redactText(str(data?.command) ?? "");
      if (command) {
        const output = redactText(str(data?.output) ?? "");
        const exit = typeof data?.exit_code === "number" ? data.exit_code : data?.exit_code === null ? null : undefined;
        const ran = `You ran \`${cut(scrubUrls(firstLine(command)), 60)}\``;
        const callId = `user-shell:${base}`;
        // A read with its calls (`calls`) carries the command as the model's bash call's arguments and the output as its
        // result, the same shapes (inputOf, resultText): a share's export reads the call's context from them
        // (share-context.ts callContexts), so a credential file's or a dump command's output is cut as one dump, as the
        // model's own call of it is.
        const args = { command };
        // Its entry is written as it ended (`at`): the call row shows when it started (`duration_ms` before), its result when
        // it ended, so a client reads how long it ran.
        const ended = stamp;
        const ms = typeof data?.duration_ms === "number" && Number.isFinite(data.duration_ms) && data.duration_ms >= 0 ? data.duration_ms : 0;
        stamp = ended - ms;
        add(make("tool_use", conv, base, { summary: ran, tool_name: "bash", tool_use_id: callId, tool_input_preview: command, source: "user_shell", ...inputOf(args, args) }));
        stamp = ended;
        add(make("tool_result", conv, `${base}:result`, {
          summary: exit === 0 ? ran : `${ran}: ${exit === null ? "ended by a signal" : exit === undefined ? "its end is not known" : `exit ${exit}`}`,
          tool_name: "bash", tool_use_id: callId, tool_status: exit === 0 ? "success" : "failed",
          tool_result_preview: output || null, tool_result_size_bytes: utf8Bytes(output), source: "user_shell",
          ...(options.calls && !options.calls.noOutput ? { tool_result_text: resultText("bash", output) } : {}),
        }));
      }
    } else if (entry.kind === SECRET_AUDIT) {
      const data = obj(entry.data);
      if (typeof data?.at === "number" && Math.abs(data.at) <= 8.64e15) stamp = data.at;
      const name = firstLine(str(data?.name) ?? "").slice(0, 128);
      const to = firstLine(str(data?.to) ?? "").slice(0, 128);
      const vault = str(data?.source) !== "1password" ? "the vault" : "1Password";
      if (name && data?.outcome === "granted") add(make("phase", conv, base, { summary: `Granted ${name} from ${vault}${to ? ` (${to})` : ""}` }));
      else if (name && data?.outcome === "refused") add(make("phase", conv, base, { summary: `Refused ${name}${to ? ` (${to})` : ""}: ${firstLine(str(data?.reason) ?? "no reason given")}` }));
    } else if (entry.kind === RUN_RESUMED) {
      const data = obj(entry.data);
      if (typeof data?.at === "number" && Math.abs(data.at) <= 8.64e15) stamp = data.at;
      // `runner_lost`: another runner (or the same one, its claim lost) took the run over once its runner's lease ran out.
      const lostRunner = data?.after === "runner_lost" ? firstLine(str(data?.runner) ?? "").slice(0, 100) : undefined;
      const summary = data?.after === "crash" ? "Resumed after a crash" : lostRunner !== undefined ? `Resumed after its runner${lostRunner ? ` (${lostRunner})` : ""} was lost` : "Resumed after the server stopped";
      add(make("phase", conv, base, { summary }));
    } else if (entry.kind === "agent.handover") {
      const data = obj(entry.data);
      const [state, tag] = [str(data?.state), str(data?.session)];
      // The model's words (what it asks the person to do), so redacted as its call's arguments are: a held value it echoes
      // never shows.
      const reason = str(data?.reason) && redactText(str(data?.reason)!);
      const session = tag && TAG.test(tag) ? tag : undefined;
      // An answer that names its ask (`id`: the person's hand-back, a cancel, an expiry) is the hand-over's record: the
      // run's process writes that action's own row, so this entry shows none. A done naming its session alone is a sign-in.
      const answersAsk = state !== "waiting" && typeof data?.id === "string";
      if (state === "waiting") add(make("waiting", conv, base, { summary: `Waiting for you: ${reason ? firstLine(reason) : "sign in on the live browser"}`, session }));
      else if (state === "done" && !answersAsk) add(make("user_message", conv, base, { summary: "You signed in", session }));
      else if (state === "declined" && !answersAsk) add(make("user_message", conv, base, { summary: "You declined to sign in", session }));
    } else if (origin) {
      // A message the server wrote (a raised cap's follow-up, an approval's resume): the model reads it as it reads any,
      // and the row says it is the server's. Its whole text is redacted as a person's is (a resume's later lines hold the
      // call's result, where a held key can be), then its first line is taken, scrubbed and cut as a phase's. No `path`:
      // a phase row with one folds into the tool row before it.
      const text = withoutPersonDay(redactText(textOf(message)));
      // A person's message that declined the call: their words are the message the turn took, a row of theirs under a
      // person's rules, with the entry's own id; the server's resume beside it is the server's (`origin: "server"`) but
      // not a message (an id of its own, BESIDE_SUFFIX, which isMessageRow passes over). Any other: the server's row is
      // that message, with the entry's id and `origin: "server"`. A trigger's message: "<its source's label> <its id>: …"
      // (TRIGGER_LABELS; serve names the trigger as it is now), `origin: "trigger"`, never the person's.
      if (origin.kind === "trigger") add(make("phase", conv, base, { summary: `${TRIGGER_LABELS[origin.source]} ${origin.trigger_id}: ${firstLine(text)}`, text, origin: "trigger", trigger: { id: origin.trigger_id, source: origin.source, owner: origin.owner } }));
      else if (origin.reason === "approval_declined") {
        const said = withoutPersonDay(redactText(origin.said.trim()));
        add(make("phase", conv, `${base}${BESIDE_SUFFIX}`, { summary: `AgentRun: ${firstLine(text)}`, text, origin: "server", phase: origin.reason }));
        add(make("user_message", conv, base, { summary: `You: ${firstLine(said)}`, text: shownMessage(said, caps.text) }));
      } else add(make("phase", conv, base, { summary: `AgentRun: ${firstLine(text)}`, text, origin: "server", phase: origin.reason }));
      // A CLI may have recovered several times internally. Once its last
      // fragment moves into a continuation, earlier texts are provisional.
      const earlier = provisional.get(conv);
      if (earlier && origin.kind === "server" && origin.reason === "output_continue") {
        earlier.kind = "text_block";
        touch(earlier);
      }
      provisional.delete(conv);
      turnAnswer.delete(conv);
    } else if (message?.role === "user" && (entry.kind === "pi.user" || !entry.kind.startsWith("pi."))) {
      const author = str(obj(entry.data)?.author);
      const steer = previous.get(conv) === "pi.tool-result" && !ended.get(conv) && !cutTurns.has(conv);
      // A person can paste a held key: their row shows it redacted, as the host's `redact` makes it. The entry, which the
      // model reads, keeps what they typed.
      const text = withoutPersonDay(redactText(textOf(message)));
      add(make("user_message", conv, base, { summary: `${author ?? "You"}${steer ? " (steer)" : ""}: ${firstLine(text)}`, text: shownMessage(text, caps.text) }));
      provisional.delete(conv);
      turnAnswer.delete(conv);
    }
    if (entry.spawns === undefined && ["pi.user", "pi.assistant", "pi.tool-result"].includes(entry.kind)) previous.set(conv, entry.kind);
    // A model request an abort cut after the round: its end mark is written only for an aborted request (not a withdrawn
    // one, nor a compaction's). The turn it would have gone on with is over.
    else if (entry.kind === REQUEST_ENDED && !unsent(entry) && !isCompaction(entry)) cutTurns.add(conv);
    else if (entry.kind === LOOP_TURN_END || entry.kind === TURN_END) {
      const data = obj(entry.data);
      const answer = turnAnswer.get(conv);
      if (answer && !answer.cut && data?.status === "interrupted" && !data.stop && data.cut !== "length") {
        answer.row.interrupted = true;
        touch(answer.row);
        provisional.delete(conv);
      }
      turnAnswer.delete(conv);
      if (entry.kind === TURN_END) ended.set(conv, true);
    }
    return out;
  }

  /** A nested call: seen live only, since pi drops its result when the caller settles. */
  function nested(conv: number, id: string, parent: string, name: string, raw: Obj): TimelineEvent {
    const args = argsOf(raw);
    const round = calls.get(`${conv}:${parent}`)?.round;
    const use = useRow(conv, `${conv}:n:${id}`, id, name, args, raw, { round, parent_tool_use_id: parent });
    calls.set(`${conv}:${id}`, { conv, name, args, round, use, done: false });
    rows.push(use);
    scriptCalled(conv, parent, name);
    return use;
  }

  function nestedEnd(conv: number, id: string, parent: string | undefined, result: Obj): TimelineEvent[] {
    const call = calls.get(`${conv}:${id}`);
    if (!call) return [];
    const output = result.structuredOutput;
    const diagnostic = Array.isArray(result.diagnostics) ? str(obj(result.diagnostics[0])?.message) : undefined;
    const text = typeof output === "string" ? output : output !== undefined ? JSON.stringify(output) : (diagnostic ?? "");
    const failed = result.isError === true;
    const view: ToolResultView = { text, details: result.details, isError: failed };
    const shown = shownOf(call.name, view);
    const named = nameFor(call.name, call.args, view, shown);
    call.done = true;
    call.use.summary = clean(named, caps.summary);
    const row = resultRow(conv, `${conv}:n:${id}:result`, { name: call.name, callId: id, round: call.round }, named, view, shown, parent, cutBy(result.diagnostics));
    rows.push(row);
    return [call.use, row];
  }

  /** A call with no result that will never get one. Its row takes the call's place, right after it, whenever the
   *  interruption is found: at this turn's end, or at a later process's (a call a stop or a crash cut off, which the next
   *  process resumes past) or a settled read. What came after the call, such as that process's answer, stays after it. */
  function interrupt(call: OpenCall, id: string): TimelineEvent[] {
    call.done = true;
    // Nothing is at work any more: the call's row says what it was, as one with a result does.
    const named = label(call.name, call.args);
    call.use.summary = clean(named, caps.summary);
    const row = make("tool_result", call.conv, `${call.conv}:interrupted:${id}`, {
      summary: `${named} interrupted`, tool_name: call.name, tool_use_id: id, tool_status: "failed", interrupted: true, round: call.round,
      parent_tool_use_id: call.use.parent_tool_use_id, seq: call.use.seq,
    });
    const at = rows.indexOf(call.use);
    rows.splice(at < 0 ? rows.length : at + 1, 0, row);
    return [call.use, row];
  }

  function open(conv?: number): Array<[string, OpenCall]> {
    return [...calls].filter(([, call]) => (conv === undefined || call.conv === conv) && !call.done).map(([key, call]) => [key.slice(key.indexOf(":") + 1), call]);
  }

  /** The usage row. `nothingInFlight`: read as a settled run is, a request marked with no answer being cut, for a host that
   *  knows its turn is over while its process lives on (a stopped turn). */
  function usage(nothingInFlight = false): TimelineEvent | undefined {
    const counted = meter.usage(usageRead(options.settled === true, nothingInFlight), options.side, options.holdsUnpriced === true);
    if (!counted || root === undefined) return undefined;
    const { usd, requests, charges, compute, so_far_usd, unpriced, not_metered, upper_bound } = counted;
    const paid = toolCallWords(charges, not_metered);
    // A cost that counts a cut request at its hold is the most the run can have cost: said so.
    const spent = usd !== null ? `${upper_bound ? "at most " : ""}${dollars(usd)}` : so_far_usd !== undefined && unpriced !== undefined ? `${dollars(so_far_usd)} known, ${unpriced} not priced,` : "unknown";
    return make("usage", root, `${root}:usage`, {
      // A run whose only request its cap refused sent none, and says so; otherwise what is known so far (costsofar/1).
      summary: requests === 0 && !charges && !compute ? "no model request sent" : usageWords(options, spent, `${requests} model request${requests === 1 ? "" : "s"}${paid}`),
      // The contract's TimelineUsage and its costsofar/1 fields, while the cost is unknown: no other of the meter's reaches it.
      usage: { usd, requests, ...(so_far_usd !== undefined && unpriced !== undefined ? { so_far_usd, unpriced } : {}), ...(not_metered ? { not_metered } : {}), ...(upper_bound ? { upper_bound } : {}) },
    });
  }

  return {
    push, nested, nestedEnd, interrupt, open, usage,
    call: (conv: number, id: string) => calls.get(`${conv}:${id}`),
    adoptLive: (conv: number, id: string, child: number) => {
      const call = calls.get(`${conv}:${id}`);
      return call ? adopt(conv, child, id, call.args, call.use.summary ?? "") : [];
    },
    live: (kind: TimelineKind, id: string, fields: Partial<TimelineEvent>) => make(kind, current, id, fields),
    rows: () => rows,
    conv: () => current,
  };
}

/** The usage row's label: a run that has ended says its cost, one still going (or paused) what it has cost so far. */
export const COST_SO_FAR = "Cost so far";
export const COST_ENDED = "Cost";
export const costLabel = (ended: boolean): string => (ended ? COST_ENDED : COST_SO_FAR);
/** A usage row's words: its cost after its label, then `joint` and what it counted ("Cost: $0.0040 over 2 model
 *  requests"); with `costWords` false, what it counted alone ("2 model requests"). */
export const usageWords = (options: Pick<TimelineOptions, "ended" | "costWords">, spent: string, counted: string, joint = " over "): string =>
  options.costWords === false ? counted : `${costLabel(options.ended === true)}: ${spent}${joint}${counted}`;
/** A paid tool's charge row's words: who charged what for which tool; with `costWords` false, the tool and who charged. */
export const toolCostWords = (options: Pick<TimelineOptions, "costWords">, by: string, amount: string, tool: string): string =>
  options.costWords === false ? `${tool} via ${by}` : `Tool cost: ${by} charged ${amount} for ${tool}`;
/** What a failed model request's row adds when no price came back for it. */
const UNPRICED_FAILURE = " (its cost is unknown: the provider sent no price and may still bill it)";
/** The usage row's words after its model requests: its metered tool calls (`charges`: each books a charge, which
 *  says nothing of its price: a host may price it at nothing) and its tool calls with no meter (`notMetered`), each
 *  said only when there is one, the same on every harness (store-reads/journal.ts bookedUsage). */
export const toolCallWords = (charges: number, notMetered = 0): string =>
  `${charges ? ` and ${charges} metered tool call${charges === 1 ? "" : "s"}` : ""}${notMetered ? `; ${notMetered} tool call${notMetered === 1 ? "" : "s"} not metered` : ""}`;
/** `row` as an ended run's: a usage row made while it ran ("Cost so far: …") says its cost ("Cost: …"); any other row as
 *  it is. For a host that keeps rows read before the run ended. */
export function endedUsage<T extends { kind: string; summary?: string | null }>(row: T): T {
  const head = `${COST_SO_FAR}: `;
  return row.kind === "usage" && typeof row.summary === "string" && row.summary.startsWith(head) ? { ...row, summary: `${COST_ENDED}: ${row.summary.slice(head.length)}` } : row;
}

/** Rows of a stored conversation, in log order. Pure: the same entries give the same rows. */
export function timelineOf(entries: readonly EntryLike[], options: TimelineOptions = {}): TimelineEvent[] {
  const projector = createProjector(options);
  for (const entry of entries) projector.push(entry);
  if (options.settled) for (const [id, call] of projector.open()) projector.interrupt(call, id);
  const usage = projector.usage(options.turnCut === true);
  return usage ? [...projector.rows(), usage] : [...projector.rows()];
}

/** How many entries timelineOfYielding renders between yields to the event loop. */
export const TIMELINE_YIELD_EVERY = 256;
/** The longest timelineOfYielding renders before it yields to the event loop (ms), however few entries that took: a run
 *  whose entries are long (pages of tool output, each cut and redacted) takes far more than this for TIMELINE_YIELD_EVERY. */
export const TIMELINE_YIELD_MS = 20;

/** timelineOf, the same rows, letting the event loop run every `every` entries, and sooner once it rendered for
 *  TIMELINE_YIELD_MS: a long run's rows rendered outside a store snapshot cost its own request time, never every other
 *  request's. */
export async function timelineOfYielding(entries: readonly EntryLike[], options: TimelineOptions = {}, every = TIMELINE_YIELD_EVERY): Promise<TimelineEvent[]> {
  const projector = createProjector(options);
  let since = 0;
  let from = performance.now();
  for (const entry of entries) {
    projector.push(entry);
    if (++since >= every || performance.now() - from >= TIMELINE_YIELD_MS) {
      since = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
      from = performance.now();
    }
  }
  if (options.settled) for (const [id, call] of projector.open()) projector.interrupt(call, id);
  const usage = projector.usage(options.turnCut === true);
  return usage ? [...projector.rows(), usage] : [...projector.rows()];
}

/** Whether two rows are of one round: one answer's calls, in one conversation. */
export const sameRound = (a: Pick<TimelineEvent, "round" | "conversation_id">, b: Pick<TimelineEvent, "round" | "conversation_id">): boolean =>
  a.round !== undefined && a.round === b.round && a.conversation_id === b.conversation_id;

/** The round of `result` (a turn-ending call's result row) in `rows`: `end`, its last row, once each of its calls has a
 *  result, undefined while one has none (`open`, those); `script`, whether the call `result` was made in (a program's
 *  script) has none yet.
 *  A question asked from a script: the program may ask its model again while that script's calls still run (the script given
 *  back unfinished), so what it calls before the last of them ends is of the round too. The script itself holds nothing up.
 *  A person's message ends the round: it is the answer. A row the timeline adds to a call's result (its sub-agent's start
 *  and end, a sign-in it waits for: the result's id with a suffix, or the call's own) is that call's, never something that
 *  came after. */
function roundOf(rows: readonly TimelineEvent[], result: TimelineEvent): { end: number | undefined; open: readonly string[]; script: boolean } {
  const ours = (row: TimelineEvent) => row.conversation_id === result.conversation_id;
  const asked = rows.indexOf(result);
  const from = rows.findLastIndex((row, at) => at < asked && ours(row) && isMessageRow(row));
  const said = rows.findIndex((row, at) => at > asked && ours(row) && row.kind === "user_message" && isMessageRow(row));
  const uses = rows.flatMap((row, at) => (row.kind === "tool_use" && row.tool_use_id && ours(row) && (at > from || sameRound(row, result)) ? [{ row, at, id: row.tool_use_id }] : []));
  const results = new Map(rows.flatMap((row, at) => (row.kind === "tool_result" && row.tool_use_id && ours(row) ? [[row.tool_use_id, at] as const] : [])));
  const scripts = new Set<string>();
  for (let parent = result.parent_tool_use_id; parent && !scripts.has(parent); parent = uses.find((use) => use.id === parent)?.row.parent_tool_use_id) scripts.add(parent);
  // On a record that names its requests, a script and what it calls are one round; on an older one, never.
  const scripted = uses.some((use) => scripts.has(use.id) && sameRound(use.row, result));
  const calls = new Set<string>(result.tool_use_id ? [result.tool_use_id] : []);
  const script = uses.some((use) => scripts.has(use.id) && !results.has(use.id));
  // The calls beside the question and, in turn, those begun before the last of these ended.
  let last = script ? rows.length : asked;
  const open: string[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const { row, at, id } of uses) {
      const done = results.get(id);
      if (calls.has(id) || !(sameRound(row, result) || (scripted && at < last && (done === undefined || done > asked)))) continue;
      calls.add(id);
      grew = true;
      if (done === undefined) {
        if (!scripts.has(id)) open.push(id);
      } else last = Math.max(last, done);
    }
  }
  if (open.length > 0 && said < 0) return { end: undefined, open, script };
  const ends = rows.filter((row) => row === result || (row.kind === "tool_result" && row.tool_use_id !== null && ours(row) && calls.has(row.tool_use_id)));
  const added = (row: TimelineEvent) => row.kind !== "tool_use" && ours(row) && ((row.tool_use_id !== null && calls.has(row.tool_use_id)) || ends.some((one) => row.id.startsWith(`${one.id}:`)));
  const end = rows.findLastIndex((row) => ends.includes(row) || added(row));
  return { end: said < 0 ? end : Math.min(end, said - 1), open, script };
}

/** Where the round of `result` ends in `rows` (roundOf): undefined while one of its calls has no result. */
export const roundEnd = (rows: readonly TimelineEvent[], result: TimelineEvent): number | undefined => roundOf(rows, result).end;

/** The question a turn stands at: the last successful call of a tool that ends its turn (registerTurnEnding, ask_person is
 *  serve's), with nothing the model or a person said or did after its round (roundOf); `open`, what of that round has no
 *  result yet: other calls of it (`calls`), or only the script the question was asked from. */
export function questionAsked(entries: readonly EntryLike[]): { callId: string; open?: "call" | "script"; calls?: readonly string[] } | undefined {
  // Not settled: a call of the round with no result yet is one the turn still waits for.
  const rows = timelineOf(entries, { settled: false });
  const asked = rows.findLast((row) => row.kind === "tool_result" && row.tool_name !== null && row.tool_status === "success" && endsTurn(row.tool_name));
  if (!asked?.tool_use_id) return undefined;
  const { end, open, script } = roundOf(rows, asked);
  if (end === undefined) return { callId: asked.tool_use_id, open: "call", calls: open };
  // A person's own command (isPersonShellRow) is no step of the turn's: one run after the turn ended on a person's
  // question leaves it ended there, its question still the person's to answer.
  if (rows.slice(end + 1).some((row) => row.kind !== "usage" && row.kind !== "phase" && !isPersonShellRow(row))) return undefined;
  return { callId: asked.tool_use_id, ...(script ? { open: "script" as const } : {}) };
}

/** The id of the call a run's turn ended waiting on a person by, or undefined: the question it stands at (questionAsked),
 *  once every call of its round has its result. This is the one rule the view reads a
 *  run `input_required` on a question by (the waiting rows withAsks adds sit right after that round), so the
 *  runner's loop parks on exactly the turn ends the view would call waiting, and the two can never disagree; the id is the
 *  call the park entry names. Truthy when it waits, undefined when it does not. */
export function endedOnTurnEndingTool(entries: readonly EntryLike[]): string | undefined {
  const question = questionAsked(entries);
  return question?.open === "call" ? undefined : question?.callId;
}

/** A workflow's decision receipt as its run's store keeps it (workflow/decisions.ts's DecisionRow): the fields
 *  runMetricsOf reads. */
export type DecisionLike = { usage?: unknown; model?: unknown; provider?: unknown; status?: unknown; driver_spend?: unknown };

/** What a run that ended used, from the entries of every conversation of its store, in log order (`SELECT record FROM
 *  entries ORDER BY id`): its model requests and their tokens, counted as its usage row counts them (a cut request's
 *  tokens are unknown), and its tool calls. One parameter, so `.map(runMetricsOf)` is safe. Pure, like timelineOf. */
export function runMetricsOf(records: readonly EntryLike[]): RunMetrics {
  return runMetricsWithDecisions(records, []);
}

/** runMetricsOf, with a workflow run's decision receipts beside its entries: each a request, its `usage`
 *  (`input_tokens`, `output_tokens`) in the token sums, and one with none, or cancelled, unmetered. */
export function runMetricsWithDecisions(records: readonly EntryLike[], decisions: readonly DecisionLike[]): RunMetrics {
  const meter = createMeter();
  const seen = new Set<string>();
  // Each call by `conversation:id`, its tool's name as kept and as called, and whether a result closed it, as the timeline
  // pairs them.
  const calls = new Map<string, { name: string; called: string; done: boolean }>();
  // Results stored before their call, by `conversation:id`: each counts once its call comes, under its name and rule.
  const early = new Map<string, { named: string | undefined; result: { text: string; isError: boolean; details?: unknown }; place: number }>();
  const tools = new Map<string, ToolMetrics>();
  // Each tool's place by its first call, or its first result with no call: a tie for the last kept place goes by it.
  const order = new Map<string, [number, number]>();
  // Each record's place: a tool's place is the record that first named it, though it counts later.
  let at = 0;
  const see = (name: string, place = at) => void (order.has(name) || order.set(name, [place, order.size]));
  const tally = (name: string, failed: boolean) => {
    see(name);
    const tool = tools.get(name) ?? { calls: 0, errors: 0 };
    tool.calls += 1;
    if (failed) tool.errors += 1;
    tools.set(name, tool);
  };
  // Failed as the call's row reads it: an error, or a result its tool reads as failed (callFailed: a refused fetch), but
  // never a call refused before it ran or one the run's end closed.
  const failedCall = (tool: string, result: { text: string; isError: boolean; details?: unknown }) => !refused(result) && !endedWithRun(result) && callFailed(tool, result);
  for (const entry of records) {
    at += 1;
    const conv = entry.conversationId ?? 0;
    if (entry.id !== undefined) {
      if (seen.has(`${conv}:${entry.id}`)) continue;
      seen.add(`${conv}:${entry.id}`);
    }
    const message = entry.model?.[0];
    const metered = meter.push(entry);
    if ((metered === "answer" || metered === "call" || metered === "continued") && message && message.stopReason !== "error" && message.stopReason !== "aborted") {
      for (const block of blocksOf(message)) {
        const [id, name] = [str(block.id), str(block.name)];
        if (block.type !== "toolCall" || !id || !name) continue;
        const key = metricName(name);
        // Its result came first: it counts now, once, under this call's name and by this call's tool's rule.
        const before = early.get(`${conv}:${id}`);
        early.delete(`${conv}:${id}`);
        calls.set(`${conv}:${id}`, { name: key, called: name, done: before !== undefined });
        see(key);
        if (before) tally(key, failedCall(name, before.result));
      }
    } else if (entry.kind === "pi.tool-result" && message) {
      const id = str(message.toolCallId);
      const call = calls.get(`${conv}:${id ?? ""}`);
      const named = str(message.toolName);
      // The text is read only by a tool that tells its outcome (most tell none; a fetch's is its whole page).
      const result = { get text() { return textOf(message); }, isError: message.isError === true, details: message.details };
      // A result before its call waits for it, to count under its name and by its rule.
      if (!call && id) {
        early.set(`${conv}:${id}`, { named, result, place: at });
        continue;
      }
      if (call) call.done = true;
      const called = call?.called ?? named ?? "";
      tally(call?.name ?? (named ? metricName(named) : METRIC_NAMES.unnamedTool), failedCall(called, result));
    }
  }
  for (const call of calls.values()) if (!call.done) tally(call.name, true);
  // A result whose call never came counts by its own name, as any result without a call does.
  for (const { named, result, place } of early.values()) {
    const name = named ? metricName(named) : METRIC_NAMES.unnamedTool;
    see(name, place);
    tally(name, failedCall(named ?? "", result));
  }
  for (const row of decisions) meter.decide(row);
  const ordered = new Map([...tools].sort(([a], [b]) => order.get(a)![0] - order.get(b)![0] || order.get(a)![1] - order.get(b)![1]));
  return { ...meter.settled(), tools: keepBusiest(ordered, (t) => t.calls, (a, b) => ({ calls: a.calls + b.calls, errors: a.errors + b.errors }), METRIC_NAMES.otherTools) };
}

const roleOf = (entry: unknown): unknown => {
  const model = obj(entry)?.model;
  return Array.isArray(model) ? obj(model[0])?.role : undefined;
};
const modelName = (agent: unknown): string | undefined => {
  const model = obj(obj(agent)?.model);
  return model && str(model.modelId) ? `${str(model.provider) ?? "model"}/${str(model.modelId)}` : undefined;
};

/** Live rows from `watchEvents` batches. Committed entries go through the same projector `timelineOf` uses. */
export function timelineReducer(options: TimelineOptions = {}) {
  const redactedWhy = redactOf(options);
  // Ids of live rows: events made them, and they go when they end (timelineReducer's isLive).
  const liveIds = new Set<string>();
  const now = options.now ?? Date.now;
  const thinkingCap = options.caps?.thinking ?? CAPS.thinking;
  let projector = createProjector(options);
  const store = new Map<string, TimelineEvent>();
  const streams = { thinking: new Map<number, string>(), text_block: new Map<number, string>() };
  let model: string | undefined;

  function apply(events: readonly AgentEventLike[]): { rows: TimelineEvent[]; drop: string[] } {
    const changed = new Map<string, TimelineEvent>();
    const dropped = new Set<string>();
    const put = (row: TimelineEvent) => { store.set(row.id, row); changed.set(row.id, row); dropped.delete(row.id); };
    const del = (id: string) => { if (store.delete(id)) { changed.delete(id); dropped.add(id); } };
    const live = (kind: TimelineKind, id: string, summary: string | undefined, fields: Partial<TimelineEvent> = {}) => {
      liveIds.add(id);
      const old = store.get(id);
      if (summary === undefined) return del(id);
      if (old && old.summary === summary && old.text === (fields.text ?? null)) return;
      put(projector.live(kind, id, { summary, ...fields, seq: old?.seq }));
    };
    let committed = false;
    const entry = (value: unknown) => {
      const e = obj(value);
      if (!e || typeof e.kind !== "string") return;
      for (const row of projector.push(e as EntryLike)) put(row);
      committed = true;
    };
    const conv = () => projector.conv();

    const showStreams = () => {
      for (const kind of ["thinking", "text_block"] as const) {
        // All that has streamed so far, as the host shows a streaming block (redactLive: redacted whole, a tail held back),
        // before a summary or a cut is taken. With only `redact`: redacted whole, then its trailing word held back until
        // whitespace follows it or the block ends, since it may be the head of a key whose tail has not streamed yet.
        const joined = [...streams[kind].values()].join("");
        const raw = joined.trim();
        const fallback = () => {
          const red = redactedWhy(raw);
          return options.redact && /\S$/.test(joined) ? red.replace(/\S+$/, "").trimEnd() : red;
        };
        const shown = options.redactLive ? options.redactLive(raw) : fallback();
        // The agent's text streams as it will settle, its URLs whole; its thinking is scrubbed, as when it settles.
        const text = kind === "thinking" ? scrubUrls(shown) : shown;
        const summary = kind === "thinking" ? `Thinking: ${cut(firstSentence(text), thinkingCap)}` : saidSummary(text);
        live(kind, `${conv()}:live:${kind}`, text ? summary : undefined, { text });
      }
    };
    const endStreams = () => {
      streams.thinking.clear();
      streams.text_block.clear();
      showStreams();
      wait("poll", undefined);
    };
    const readMessage = (message: Obj | undefined) => {
      streams.thinking.clear();
      streams.text_block.clear();
      blocksOf(message).forEach((block, index) => {
        if (block.type === "thinking") streams.thinking.set(index, str(block.thinking) ?? "");
        else if (block.type === "text") streams.text_block.set(index, str(block.text) ?? "");
      });
    };
    const change = (c: Obj) => {
      const index = typeof c.contentIndex === "number" ? c.contentIndex : 0;
      const block = obj(c.block);
      const append = (map: Map<number, string>) => map.set(index, (map.get(index) ?? "") + (str(c.delta) ?? ""));
      if (c.type === "text_delta") append(streams.text_block);
      else if (c.type === "thinking_delta") append(streams.thinking);
      else if (c.type === "text_start" || (c.type === "block" && block?.type === "text")) streams.text_block.set(index, str(block?.text) ?? "");
      else if (c.type === "thinking_start" || (c.type === "block" && block?.type === "thinking")) streams.thinking.set(index, str(block?.thinking) ?? "");
      else if (c.type === "message") readMessage(obj(c.message));
    };
    const wait = (slot: string, summary: string | undefined) => live("waiting", `${conv()}:waiting:${slot}`, summary);
    const seconds = (at: unknown) => Math.max(0, Math.round(((typeof at === "number" ? at : now()) - now()) / 1000));
    const nestedStart = (id: string, parent: string, name: string, args: Obj) => {
      if (projector.call(conv(), id)) return;
      put(projector.nested(conv(), id, parent, name, args));
      // The script's row, whose preview now names this call's tool.
      const script = projector.call(conv(), parent);
      if (script?.name === "codemode") put(script.use);
    };
    for (const event of events) {
      switch (event.type) {
        case "snapshot": {
          for (const id of store.keys()) dropped.add(id);
          store.clear();
          changed.clear();
          projector = createProjector(options);
          streams.thinking.clear();
          streams.text_block.clear();
          model = modelName(event.agent);
          for (const value of Array.isArray(event.entries) ? event.entries : []) entry(value);
          const generation = obj(event.generation);
          const retry = obj(generation?.retry);
          if (generation?.message) { readMessage(obj(generation.message)); showStreams(); }
          if (retry) wait("retry", `Retrying in ${seconds(retry.at)} s: ${firstLine(str(retry.error) ?? "")}`);
          if (obj(generation?.deferred)) wait("poll", "Waiting for the model provider");
          if (Array.isArray(event.inbox) && event.inbox.length) wait("queue", `${event.inbox.length} message${event.inbox.length === 1 ? "" : "s"} queued`);
          for (const slot of Array.isArray(event.nestedTools) ? event.nestedTools : []) {
            const s = obj(slot);
            const [callId, parentCallId, name] = [str(s?.callId), str(s?.parentCallId), str(s?.name)];
            if (s && callId && parentCallId && name) nestedStart(callId, parentCallId, name, obj(s.arguments) ?? {});
          }
          break;
        }
        case "message_start":
          if (obj(event.message)?.role === "assistant") endStreams();
          break;
        case "message_update":
          for (const c of Array.isArray(event.changes) ? event.changes : []) change(obj(c) ?? {});
          showStreams();
          break;
        case "message_end": {
          entry(event.entry);
          if (roleOf(event.entry) === "assistant") endStreams();
          break;
        }
        case "entry_appended":
          entry(event.entry);
          break;
        case "tool_execution_start": {
          const [parent, callId] = [str(event.parentToolCallId), str(event.toolCallId)];
          if (parent && callId) nestedStart(callId, parent, str(event.toolName) ?? "tool", obj(event.args) ?? {});
          break;
        }
        case "tool_execution_end": {
          const id = str(event.toolCallId) ?? "";
          if (event.entry) entry(event.entry);
          else if (obj(event.result)) for (const row of projector.nestedEnd(conv(), id, str(event.parentToolCallId), obj(event.result)!)) put(row);
          else {
            const call = projector.call(conv(), id);
            if (call && !call.done) for (const row of projector.interrupt(call, id)) put(row);
          }
          break;
        }
        case "run_start":
          live("phase", `${conv()}:run:start`, "Run started");
          break;
        case "run_end":
          for (const [id, call] of projector.open(conv())) for (const row of projector.interrupt(call, id)) put(row);
          wait("poll", undefined);
          wait("retry", undefined);
          live("phase", `${conv()}:run:end`, "Run finished");
          break;
        case "inbox_update": {
          const n = Array.isArray(event.items) ? event.items.length : 0;
          wait("queue", n ? `${n} message${n === 1 ? "" : "s"} queued` : undefined);
          break;
        }
        case "auto_retry_start":
          wait("poll", undefined);
          wait("retry", `Retrying in ${seconds(event.at)} s (attempt ${String(event.attempt)}): ${firstLine(str(event.errorMessage) ?? "")}`);
          break;
        case "auto_retry_end":
          wait("retry", undefined);
          break;
        case "deferred_poll":
          wait("poll", `Waiting for the model provider (next check in ${seconds(event.pollAt)} s)`);
          break;
        case "agent_changed": {
          const next = modelName(event.agent);
          if (next && model && next !== model) live("phase", `${conv()}:model:${next}`, `Model changed to ${next}`);
          model = next ?? model;
          break;
        }
        case "task_failed":
          wait("poll", undefined);
          { const why = str(event.message) === undefined ? undefined : redactedWhy(str(event.message)!); live("error", `${conv()}:task:${String(event.taskId)}`, `Task failed: ${firstLine(why ?? "")}`, { text: why ?? null }); }
          break;
        case "compaction_start":
          live("phase", `${conv()}:compaction:${String(event.taskId)}`, "Summarizing older context");
          break;
        case "compaction_end": {
          del(`${conv()}:compaction:${String(event.taskId)}`);
          const failed = str(event.error);
          if (failed) { const why = redactedWhy(failed); live("error", `${conv()}:compaction:${String(event.taskId)}:error`, `Compaction failed: ${firstLine(why)}`, { text: why }); }
          break;
        }
        case "tool_execution_update": {
          const child = obj(event.details)?.conversationId;
          const id = str(event.toolCallId);
          if (typeof child === "number" && id) for (const row of projector.adoptLive(conv(), id, child)) put(row);
          break;
        }
        default:
          break;
      }
    }
    const usage = committed ? projector.usage() : undefined;
    if (usage) put(usage);
    return { rows: [...changed.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)), drop: [...dropped] };
  }

  return {
    apply,
    /** Every row now, in log order. */
    rows: () => [...store.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)),
    /** The usage row read with nothing in flight, put in place of the live one: for a host whose turn was stopped and is
     *  over, so a request it cut counts as a charge with no price, as a settled read counts it. Undefined with no row. */
    idle: () => {
      const usage = projector.usage(true);
      if (usage) store.set(usage.id, usage);
      return usage;
    },
    /** Whether `id` is a live row (one the events made: a stream, a wait, a phase), not one a committed entry made.
     *  A live row ends when it is gone; a committed one was shown and stays, though a snapshot of a compacted
     *  conversation no longer holds it. */
    isLive: (id: string) => liveIds.has(id),
  };
}

/** The run's model requests that an answer of pi's carries, in log order: each `pi.assistant` entry the usage row counts
 *  as a request (createMeter's "answer"). A request the cap or the proxy refused before it left, a continuation of the
 *  answer before it and a call the loop's record kept (`recordedCall`) are none. An entry seen twice counts once. */
export function answeredRequests(entries: readonly EntryLike[]): EntryLike[] {
  const meter = createMeter();
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (entry.id !== undefined) {
      const key = `${entry.conversationId ?? 0}:${entry.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return meter.push(entry) === "answer";
  });
}
