import { type DecisionAt, InFlight, type InFlightItem } from "@/components/InFlight";
import { CliLearningRun } from "@/components/CliLearningRun";
import { cliRunOf, cliRunLabel } from "@/lib/cliLearning";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApprovalCard } from "@/components/ApprovalCard";
import { Composer } from "@/components/Composer";
import { archiveWords, BudgetPaused, capWords, leastCap, NeedsYou, RaiseCap, suggestedCap, atTurnFigure } from "@/components/NeedsYou";
import { type LeadsTeam, type LedBy, type RunActions, RunHeader } from "@/components/RunHeader";
import { RunError } from "@/components/RunError";
import { ArtifactViewer, listedFiles, RunFiles, unshownFile } from "@/components/RunFiles";
import { RunResult, rootAnswer } from "@/components/RunResult";
import { RunTrace } from "@/components/RunTrace";
import { NativeRun } from "@/components/NativeRun";
import { RunLearningResult } from "@/components/RunLearningResult";
import { keptUntilOf, ScreenPanel, useRunScreen } from "@/components/RunScreen";
import { ComputerAskCard } from "@/components/ComputerAskCard";
import { Button } from "@/components/ui/button";
import { RunChanges, useRunChanges } from "@/components/RunChanges";
import { RunGrade } from "@/components/RunGrade";
import { RunUsed, useRunLearning } from "@/components/RunUsed";
import { RunReceipt } from "@/components/RunReceipt";
import { Timeline, Working } from "@/components/Timeline";
import { tabPanelProps, Tabs } from "@/components/ui/tabs";
import { APPROVAL_ROW, approvalOf } from "@/lib/approval";
import { askedAt, askOf, computerRefusal } from "@/lib/computerAsk";
import { capDollars, chargeWords, runEnded, when } from "@/lib/format";
import { asksPerson } from "@/lib/needs";
import { wakeOf } from "@/lib/wake";
import { stepCall, videoSteps } from "@/lib/runVideo";
import { callSpanIds } from "@/lib/trace";
import { BY_THE_MINUTE, providerOf } from "@/lib/computers";
import { type LearningDiff, type RunLearningResultData, learningSteps } from "@/lib/learning";
import { isEscalated, keyOnlyWords, type MessageFeatures, type MessageMode, type RunView, runState, stateWords } from "@/lib/runState";
import { useStill } from "@/lib/still";
import { cn } from "@/lib/utils";
import { backendSdkLabel, backendSdkOf } from "@/lib/backendSdk";
import { isMedia, latest, NO_ANSWER, pendingQuestion, viewKind } from "@/lib/viewing";
import { embedKind } from "@/lib/artifact";
import type { ComputerHoldAnswer, Computers, GradeAnswer, GradeBody, HandBackOutcome, Run, RunComputer, RunFile, RunLearningRead, RunTrace as RunTraceData, RunUsage, TimelineRow } from "@/lib/v2";

export type RunDetailProps = {
  canStartAgent?: boolean;
  /** What the run waits on now (the timeline page's `in_flight`), shown under its header while it is live. */
  inFlight?: readonly InFlightItem[];
  /** A workflow run's decisions in flight by where it asks them, as its graph names them (InFlight's decisionIn). */
  decisionAt?: DecisionAt;
  run: Run;
  agentName: string;
  /** The server's `features.messages` from GET /v2/capabilities: the composer offers only the modes it takes. */
  messages: MessageFeatures;
  /** Whether the run's harness steers mid-turn (`harnessSteers`): on one that does not, a working run takes a follow_up. */
  harnessSteers: boolean;
  rows: TimelineRow[];
  files: RunFile[];
  /** The output schema of the revision the run started from: the Report reads an agentic run's result.output with it. */
  outputSchema?: Record<string, unknown>;
  /** Reads a file's text (the authenticated bytes from /v2/runs/{id}/files/{path}). */
  readFile?: (file: RunFile) => Promise<string>;
  /** A run file's URL on this origin (/v2/runs/{id}/files/{path}): the Screen tab's Export of a recording. None for a
   *  path the host refuses to address (client.ts fileUrl: a "." or ".." segment): that file has no link and no player. */
  fileUrl?: (path: string) => string | undefined;
  openFile?: RunFile | null;
  actions?: RunActions;
  /** The run beside another page, which has its own way back: the header has no breadcrumb and its title is a section's. */
  embedded?: boolean;
  /** Sends a message; resolves false when it failed, so the composer keeps the draft. `askedAt`: the question the run waits
   *  on as this page shows it, by when it was asked. */
  onMessage?: (text: string, askedAt?: string) => void | boolean | Promise<void | boolean>;
  /** Answers the tool call the run waits on the owner's approval of (`pending.id`): resolves with the refusal to show,
   *  in words, or null once the server took it. */
  onApprove?: (approvalId: string, decision: "allow" | "deny", note?: string, confirmed?: true) => Promise<string | null>;
  tab?: Tab;
  /** A workflow run's live graph (RunGraphView): the first tab when given. */
  graphView?: React.ReactNode;
  /** The header's cost when another source than the run record has it (a workflow run's graph totals). */
  costText?: string;
  /** Reads what the run's learning changed (GET /v2/runs/{id}/learning/diff): "What it changed", read only for a run
   *  that kept a note. */
  readLearningDiff?: () => Promise<LearningDiff>;
  /** Reads the run's learning (GET /v2/runs/{id}/learning) for what it used of what its agent learned (`used`): read only
   *  for a run that learns. */
  readLearning?: () => Promise<RunLearningRead>;
  /** Reads the run's screen (GET /v2/runs/{id}/computer): a Screen tab while it has one, its live view when one is up. */
  readComputer?: () => Promise<RunComputer>;
  /** How often the screen is read again while the run is live, in ms (tests read it faster). */
  computerEvery?: number;
  /** Takes the run's desktop or phone (POST /v2/runs/{id}/computer/take-over). */
  onTakeOver?: () => Promise<ComputerHoldAnswer>;
  /** Hands the run's computer back, answering the agent's ask with `outcome` when it asks (POST …/computer/hand-back). */
  onHandBack?: (outcome?: HandBackOutcome) => Promise<ComputerHoldAnswer>;
  /** Reads the computer kinds and providers (GET /v2/computers): whether the run's provider is metered. */
  readComputers?: () => Promise<Computers>;
  /** Where a pane run's files are (RunFiles paneFolderOf): its agent's folder on the workspace disk while it holds files,
   *  else null. */
  readPaneFolder?: () => Promise<string | null>;
  /** Grades the ended run's answer (PUT /v2/runs/{id}/grade) and reads the run again: the Grade control, on a run that
   *  learns. */
  onGrade?: (body: GradeBody) => Promise<GradeAnswer>;
  /** The recorded grader result and provenance, read only when the Learning tab opens. */
  readLearningResult?: () => Promise<RunLearningResultData | null>;
  /** Reads the run's trace (GET /v2/runs/{id}/trace): the Dev tools tab, offered when given and read only while it is open. */
  readTrace?: () => Promise<RunTraceData>;
  /** Reads the run's cost line by line (GET /v2/runs/{id}/usage), beside its trace, for the Dev tools tab's cost. */
  readUsage?: () => Promise<RunUsage>;
  /** How the Dev tools tab opens, for a story or a test: its clock (a span still going is drawn to it), the span open and
   *  the view shown. */
  traceAt?: { now?: number; open?: string; view?: "calls" | "breakdown" };
  /** The server's free-model request limit a run (capabilities' `limits.free_model_requests`), said on a free run's receipt. */
  freeRequests?: number;
  /** A run that leads workers: its team's view, the first tab, with how many they are. While a worker is open beside it
   *  (`open`), the message box is the worker's alone. */
  team?: LeadsTeam & { workers: number; view: React.ReactNode; opened: boolean };
  /** The run that started this one. */
  ledBy?: LedBy;
};
type Tab = "team" | "graph" | "report" | "timeline" | "trace" | "files" | "screen" | "learning";

/** The message box's words while a tool call waits on an approval: a message declines the call, and the agent reads it. */
const DECLINES = { label: "Decline and say what to do instead", placeholder: "Tell the agent what to do instead...", does: "Sending it declines the waiting call; the agent reads your message." };
/** The message box's words while the agent waits on the person at its computer: the server takes a message as one to a
 *  working run (steered into the turn, or after it where the harness doesn't steer), never as the ask's answer, which
 *  Done or Cancel is. */
const NOT_THE_ASK = {
  steer: { label: "Steer the run", placeholder: "Steer the run...", does: "A message steers the run; it doesn't answer the ask. Do it on the screen, then Done or Cancel above." },
  follow_up: { label: "Message the run", placeholder: "Message the run...", does: "A message goes to the run after its turn; it doesn't answer the ask. Do it on the screen, then Done or Cancel above." },
};

/** The message box's words under the team: it writes to the lead, never to a worker. */
const toTheLead = (does: string) => ({ label: "Write to the lead", placeholder: "Write to the lead...", does });
const TO_THE_LEAD = {
  steer: toTheLead("It reads it when its current step ends."),
  answer: toTheLead("Answers what it asked; it goes back to work."),
  follow_up: toTheLead("It goes on with your message; the same spend cap applies."),
};

const NO_MORE = "This run takes no more messages.", NOT_NOW = "It takes no message now.";
/** Why a box that has words in it sends none, for a run no message reaches now. A failed run that goes on by itself (`cause`)
 *  isn't over. */
function closedWords(run: Run, cause: RunView["cause"]) {
  const goesOn = run.status === "failed" && cause === "goes_on";
  if (run.status === "cancelled") return NO_MORE;
  // An archived run shows no wake, so whether a failed one would go on is not known here.
  if (run.archived_at) return archiveWords(run, "write");
  if (run.status === "failed" && !goesOn) return NO_MORE;
  if (run.pending?.kind === "budget") return atTurnFigure(run.pending) ? NOT_NOW : "It takes a message again once its cap is raised.";
  return runEnded(run.status) && !goesOn ? NO_MORE : NOT_NOW;
}
/** Each CLI a pane runs as a person says it, and the command that attaches to its pane (serve's attach-clis.ts
 *  PANE_CLI_WORDS). A pane takes its messages in its CLI: the server refuses them here (409 not_continuable). */
const CODEX_PANE = { name: "Codex", command: "agentrun codex" };
const paneCli = (pane: Run["pane"]) => pane === "codex" ? CODEX_PANE : undefined;

/** What a pane run's timeline says while the run has not ended, empty or below its last step: between its person's turns
 *  (working, idle) nothing is starting or working, so no spinner; mid-turn, its steps arrive as the runner mirrors the
 *  CLI's transcript every few seconds. */
export function paneTimelineLive(run: Pick<Run, "pane" | "status" | "state">): { title: string; note: string; spin: boolean } | undefined {
  const cli = paneCli(run.pane);
  if (!cli || (run.status !== "working" && run.status !== "queued")) return undefined;
  const note = `Steps appear here a few seconds after ${cli.name} takes them.`;
  if (run.status === "working" && run.state === "idle") return { title: "Resting", note: `The session waits for you in ${cli.name}. ${note}`, spin: false };
  return { title: `Working in ${cli.name}`, note, spin: true };
}

/** What the Report tab says while a run has no answer and has not ended: only a queued or working run is writing it. One
 *  that asked a question (named so, or with no `pending` served) waits for the answer, in the box below where the server
 *  takes one from here; a stopped one (input required, idle) stopped before it wrote one, and a message continues it; a
 *  paused workflow run starts no step until it is resumed. */
function beforeAnswer(run: Pick<Run, "status" | "state" | "pending" | "pane">, view: RunView): { title: string; note: string; spin: boolean } {
  // A pane between its person's turns: nothing is being written until they send the next one, in the CLI.
  const cli = paneCli(run.pane);
  if (cli && (view.cause === "stopped" || (run.status === "working" && run.state === "idle"))) return { title: "Resting", note: `The session waits for your next message in ${cli.name}.`, spin: false };
  // Paused at its spend cap: what it spent of its cap, from the served figures (without them, said without them).
  if (run.status === "input_required" && run.pending?.kind === "budget") {
    // Each figure only as served: a pause sent with its kind alone says so without an amount, as its banner does.
    // What it holds for steps still running is said beside what it spent, never as spend: each settles at what it cost.
    const { cap_usd: cap, spent_usd: spent, held_usd: held } = run.pending;
    const capped = typeof cap === "number" && Number.isFinite(cap);
    const holding = typeof held === "number" && held > 0 ? `, and holds ${capWords(held)} for steps still running` : "";
    if (atTurnFigure(run.pending)) {
      const turn = capped && typeof spent === "number" ? `This turn has spent ${capWords(spent)} of the ${capWords(cap)} it may cost${holding}.` : "";
      return { title: "Paused at what this turn may cost", note: [turn, view.canMessage && "Send a message below to go on."].filter(Boolean).join(" "), spin: false };
    }
    const words = capped && typeof spent === "number" ? `It has spent ${capWords(spent)} of its ${capWords(cap)} cap${holding}.` : capped ? `Its ${capWords(cap)} cap is reached.` : "Its spend cap is reached.";
    return { title: "Paused at its spend cap", note: `${words} Raise the cap above to continue.`, spin: false };
  }
  // A tool call waiting on the owner's approval: the card above answers it, and a message below declines it.
  if (run.status === "input_required" && run.pending?.kind === "approval") return { title: "Waiting for your approval", note: `The run continues once you answer the approval above${view.canMessage ? ", or send a message below to decline it" : ""}.`, spin: false };
  // The agent's ask at its computer: the card above says what, and Done answers it.
  const ask = askOf(run);
  if (ask) return { title: `Waiting for you at the ${askedAt(ask)}`, note: "The run continues once you answer the ask above, or hand the computer back on the Screen tab.", spin: false };
  if (run.status === "input_required" && run.state === "waiting") return { title: "Waiting for your answer", note: view.messageMode === "answer" ? "The run continues when you reply below." : "The run continues once the question is answered.", spin: false };
  // The model gateway refused the run's own key (on_model_key_spent "wait"): how it goes on is said above and below.
  if (run.status === "input_required" && run.pending?.kind === "model_key_spent") return { title: "Waiting on its model key", note: "The key's budget is spent or it is blocked.", spin: false };
  if (run.status === "input_required") return { title: view.label, note: `Stopped before it wrote an answer.${view.canMessage ? " Send a message below to continue it." : ""}`, spin: false };
  if (run.status === "paused") return { title: "Waiting to be resumed", note: "No new step starts until it's resumed. The answer appears here when it finishes.", spin: false };
  return { title: "Writing the answer", note: "The answer appears here when the run finishes. Follow it on the timeline.", spin: view.live };
}

/** What the Report says of a completed run that wound down for its spend cap (`stopped_for`) and wrote no answer:
 *  to its last message, when `earlier` (an earlier one was answered: the server then sends no final answer, though the
 *  timeline holds one). Each figure only as served and above zero, worded as the run header words it: one missing is left out, an estimate stays
 *  one ("about"), and a cost known only in part is not what was spent. */
function endedAtCap(cost: Run["cost"] | undefined, earlier: boolean): string {
  const known = (usd: number | null | undefined): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd > 0;
  const cap = known(cost?.cap_usd) ? `${capDollars(cost.cap_usd)} ` : "";
  const about = cost?.basis === "estimate" && !cost.upper_bound ? "about " : "";
  const spent = cost && known(cost.usd) ? `, having spent ${about}${chargeWords(cost)}` : "";
  return `This run stopped for its ${cap}spend cap before it answered${earlier ? " the last message" : ""}${spent}.`;
}

/** The run page: Report / Timeline / Files tabs over AgentRun Server's run, timeline and files. */
export function RunDetail({ run, agentName, canStartAgent, inFlight = [], decisionAt, messages, harnessSteers, rows, files, outputSchema, readFile, fileUrl, openFile = null, actions, embedded, onMessage, onApprove, tab: initial, graphView, costText, readLearningDiff, readLearning, readLearningResult, readComputer, computerEvery, onTakeOver, onHandBack, readComputers, readPaneFolder, onGrade, readTrace, readUsage, traceAt, freeRequests, team, ledBy }: RunDetailProps) {
  // A run paused at its spend cap takes no message until its cap is raised (409 budget_reached): no composer for it. One
  // paused at what its turn may cost takes its next message as a follow-up.
  const native = run.native;
  const sdk = backendSdkOf(run);
  const cli = cliRunOf(run);
  const budget = run.pending?.kind === "budget" ? run.pending : null;
  // The agent's ask at its computer: a message is no answer to it, but one to a working run.
  const ask = askOf(run);
  const askMode = !sdk && !cli && !native && ask ? (harnessSteers && messages.steer ? "steer" as const : messages.follow_up ? "follow_up" as const : null) : null;
  const state = runState(run.status, run.state, run.kind, messages, harnessSteers, run.error, run.review, run.computer, run.pending, run);
  // A pane takes its messages in its CLI, never here (the server answers 409 not_continuable): no composer for it.
  const pane = paneCli(run.pane);
  const turnFollowUp = atTurnFigure(budget) && messages.follow_up ? "follow_up" as const : null;
  const offered = sdk || cli || native || run.pane || run.imported_from ? { ...state, canMessage: false, messageMode: null } : budget ? { ...state, canMessage: turnFollowUp !== null, messageMode: turnFollowUp } : ask ? { ...state, canMessage: askMode !== null, messageMode: askMode } : state;
  // Archived, or resting on its caller's keys alone, it takes no message from here: a sentence stands where its box would.
  const noBox = !offered.canMessage ? null : run.archived_at ? archiveWords(run, "write") : keyOnlyWords(run);
  const view = noBox ? { ...offered, canMessage: false, messageMode: null } : offered;
  const defaultTab: Tab = team ? "team" : graphView ? "graph" : view.final && run.status === "completed" ? "report" : "timeline";
  const [picked, setPicked] = useState<Tab>(initial ?? defaultTab);
  // The team is known once the run's steps are read: its tab opens then, unless somebody chose another one by now.
  const chosen = useRef(initial !== undefined);
  const setTab = (next: Tab) => { chosen.current = true; setPicked(next); };
  const leads = !!team;
  // Its tabs' ids are its own: a worker's page stands beside its lead's.
  const views = useId();
  useEffect(() => { if (leads && !chosen.current) setPicked("team"); }, [leads]);
  // A Graph tab that went away (the graph's read was refused) leaves the run's default tab open, never a blank view.
  const tab = (picked === "graph" && !graphView) || (picked === "team" && !team) ? defaultTab : picked;
  // Files in hidden folders (.git, __pycache__…) show on asking; the Files tab and its count in the tab bar share this.
  const [showHidden, setShowHidden] = useState(false);
  const [open, setOpen] = useState<{ file: RunFile; text: string | null; notice?: string } | null>(openFile ? { file: openFile, text: null } : null);
  // A tool call waiting on the owner's approval takes the question's place: an earlier question, answered, may still be
  // the newest waiting row, and is no question now.
  const approval = approvalOf(run);
  const asked = approval || ask ? null : pendingQuestion(run.status, run.state, rows);
  // Every question of the answer that asked, as the run read says them: the newest row holds the last one alone.
  // The run read may come before its timeline does.
  const waiting = !approval && !ask && run.pending?.kind === "question" ? { summary: "", ...asked, text: run.pending.question } : asked;
  // Their timeline rows: the newest, and the others of its round.
  const askedRows = rows.filter((r) => r.id === asked?.id || (r.kind === "waiting" && asked?.round !== undefined && r.round === asked.round && r.conversation_id === asked.conversation_id)).map((r) => r.id);
  // The approval's timeline row, which follows the call's result: its step points to the card above.
  const approvalRow = approval ? rows.findLast((r) => r.kind === APPROVAL_ROW && r.tool_use_id === approval.call_id) : undefined;
  // A refused answer, in words. The run is read again after it, and when another answer, a stop or a cancel came first
  // the call no longer waits, so its card goes: the words stay here.
  // It is said apart from the card unless that same approval's card still shows (the card says it then): the run may
  // already wait on the next call, whose card is another.
  const [refused, setRefused] = useState<{ id: string; text: string } | null>(null);
  const approve = async (id: string, decision: "allow" | "deny", note?: string, confirmed?: true) => {
    const said = onApprove ? await (confirmed ? onApprove(id, decision, note, confirmed) : onApprove(id, decision, note)) : "This page can't answer an approval.";
    setRefused(said ? { id, text: said } : null);
    return said;
  };
  // Only the newest read lands: closing the viewer or opening another file retires a read still in flight.
  const reads = useRef(latest()).current;
  // What a page's frame reads of the run's files (ArtifactViewer, ArtifactFrame): only where the run's files can be read.
  const frameReads = useMemo(() => (readFile ? { files, readFile, fileUrl } : undefined), [files, readFile, fileUrl]);
  const show = async (file: RunFile) => {
    const token = reads.begin();
    // An image, a video or a sound shows from its file URL: it is never read as text.
    // A medium, or a PDF, shows from its route, never read as text.
    if ((isMedia(viewKind(file)) || embedKind(file.path) === "pdf") && fileUrl?.(file.path) !== undefined) return setOpen({ file, text: "" });
    setOpen({ file, text: null });
    if (!readFile) return;
    // The read is the run's cut read (client.ts readFile): a file it refuses says why, in the viewer's words (unshownFile).
    const read = await readFile(file).then((text) => ({ text }), (error: unknown) => ({ text: null, notice: unshownFile(error) }));
    if (reads.current(token)) setOpen({ file, ...read });
  };
  const close = () => { reads.cancel(); setOpen(null); };
  // What the run's learning changed: read once, shown under the report and under the timeline's look-back.
  const changes = useRunChanges(run, readLearningDiff);
  // The run's learning, read once and again when it ends: the learned workflows it used, and its grade with the
  // round it opened. A grade this page sends is kept beside it from the PUT's answer, so a tab switch, a read still
  // pending or one begun before the grade still shows it.
  const { read: learning, grade: runGrade, graded } = useRunLearning(run, view.final, readLearning);
  const grade = onGrade && (async (body: GradeBody) => {
    const answer = await onGrade(body);
    graded(answer);
    return answer;
  });
  const waitsFor = run.status !== "input_required" || run.pending?.kind === "stopped" ? undefined : atTurnFigure(budget) ? "message" : run.pending?.kind;
  // The run's screen, one tab for every kind of computer: while GET /computer has one (not `off`), or the run read names
  // the run's computer (a sandbox's too, or one the live view has no answer for yet).
  // The run can still open its computer while it is queued or working, waits on its question with its process held, or is
  // a paused workflow (a pause blocks new work; its session can stay open). It is read until the run is over (completed,
  // failed, cancelled): an ended run has nothing to watch.
  const screenOpens = view.live || (run.status === "input_required" && run.state === "waiting") || run.status === "paused";
  const machine = run.computer;
  // A queued run's claim is starting its turn (and its desktop or phone), and a desktop or phone kept at a park (its
  // park's row the newest of its kind) is opened again by the resume: a screen seen live before is not this one.
  const keptUntil = machine ? keptUntilOf(rows, machine.kind) : undefined;
  const { view: screen, held } = useRunScreen(readComputer, !view.final, computerEvery, undefined, run.status === "queued" || keptUntil !== undefined);
  // An ask names its computer, so the tab is there for it before the first read answers.
  const hasScreen = !!screen || !!machine || !!ask;
  // The Screen tab, selected, goes away (a read says off, or the route refuses): the run's default tab is selected, not
  // none. A tab opened on Screen before the first read is left until there is one to go away.
  const hadScreen = useRef(false);
  useEffect(() => {
    if (hasScreen) { hadScreen.current = true; return; }
    if (hadScreen.current && tab === "screen") setTab(defaultTab);
    hadScreen.current = false;
  }, [hasScreen, tab, defaultTab]);
  // A metered provider bills its own minutes (never a browser's): read once, for the run's computer of such a kind.
  const [metered, setMetered] = useState(false);
  useEffect(() => {
    if (!machine || !BY_THE_MINUTE.has(machine.kind) || !readComputers) return;
    let alive = true;
    readComputers().then((c) => { if (alive) setMetered(!!providerOf(c.kinds, machine.kind, machine.provider)?.metered); }).catch(() => {});
    return () => { alive = false; };
  }, [machine?.kind, machine?.provider]); // eslint-disable-line react-hooks/exhaustive-deps
  // A pane run lists no files of its own (it works in its agent's folder): where they are, read when its Files tab opens.
  // A folder found is kept for the page; none found (no disk, or nothing written there yet) is read again the next time
  // Files opens, and never two reads at once. Its answer lands though the tab closed meanwhile; only an unmounted page
  // drops it.
  const [paneFolder, setPaneFolder] = useState<string | undefined>(undefined);
  const paneFolderReading = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!run.pane || tab !== "files" || files.length > 0 || !readPaneFolder || paneFolder || paneFolderReading.current) return;
    paneFolderReading.current = true;
    readPaneFolder().then((folder) => { if (mounted.current && folder) setPaneFolder(folder); }, () => {}).finally(() => { paneFolderReading.current = false; });
  }, [run.pane, tab, files.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // The agent's ask at its computer: its card above the tabs' content, and the page moves to the Screen tab once per ask.
  const askKey = ask ? `${ask.kind}:${ask.asked_at}` : null;
  const askShown = useRef<string | null>(null);
  const waitsOn = approval?.id ?? askKey ?? (run.pending?.kind === "question" ? run.pending.asked_at : "");
  useEffect(() => {
    if (!askKey || askShown.current === askKey || !hasScreen) return;
    askShown.current = askKey;
    setTab("screen");
  }, [askKey, hasScreen]);
  // Take over, Hand back and the ask's answer: who drives is the answer's until the next read; a refusal is said in words.
  const take = async () => {
    if (!onTakeOver) return "This page can't take the computer over.";
    try { held((await onTakeOver()).hold); return null; } catch (e) { return computerRefusal(e, "take"); }
  };
  const hand = async (outcome?: HandBackOutcome) => {
    if (!onHandBack) return "This page can't hand the computer back.";
    try { held((await onHandBack(outcome)).hold); return null; } catch (e) { return computerRefusal(e, "hand"); }
  };
  // An answer to the ask, refused: by the ask it answered (its asked_at). The run is read again after it, and an ask
  // answered first elsewhere or expired is gone with its card, so the words stay here (the card says them while it shows).
  const [askRefused, setAskRefused] = useState<{ at: string; text: string } | null>(null);
  const answerAsk = async (outcome: HandBackOutcome) => {
    const at = ask?.asked_at ?? "";
    const said = await hand(outcome);
    setAskRefused(said ? { at, text: said } : null);
    return said;
  };
  // A story or a deep link can open a file on first render.
  useEffect(() => { if (openFile && readFile) void show(openFile); }, [openFile]); // eslint-disable-line react-hooks/exhaustive-deps

  // The run moved: its rows as held are another array each time a page added, dropped or changed one (a charge folded
  // into a call's own row changes it and adds none), so the Dev tools tab reads its trace again by that, never by a count.
  // A call and the recording made while it ran name each other. From a recording's step, the Dev tools tab opens the call.
  // From a call's panel, the Screen tab plays the recording from the call's time: offered once the run is over, when its
  // Screen tab plays its recordings (while it can open its computer the tab shows that live), and for a call that is a
  // step of a finished recording (lib/runVideo's videoSteps, the steps the recording lists). A call is known by its span
  // in the trace, never by its call id alone, which two conversations may share and one may use twice (callSpanIds).
  const [openCall, setOpenCall] = useState<{ span: string; n: number } | undefined>(undefined);
  const [seek, setSeek] = useState<{ path: string; at: number; n: number } | undefined>(undefined);
  const spanOf = useMemo(() => callSpanIds(rows), [rows]);
  const onVideo = useMemo(() => {
    const places = new Map<string, { path: string; at: number }>();
    if (!view.final || !fileUrl) return places;
    for (const recording of run.recordings ?? []) {
      if (!recording.finished || fileUrl(recording.path) === undefined) continue;
      for (const { step, at } of videoSteps(rows, recording)) { const span = stepCall(step) ? spanOf.get(step.row.id) : undefined; if (span && !places.has(span)) places.set(span, { path: recording.path, at }); }
    }
    return places;
  }, [rows, spanOf, run.recordings, view.final, fileUrl]);
  const recorded = (spanId: string) => {
    const place = onVideo.get(spanId);
    return place && hasScreen ? () => { setSeek((last) => ({ ...place, n: (last?.n ?? 0) + 1 })); setTab("screen"); } : undefined;
  };
  const openInTrace = readTrace ? (rowId: string) => { const span = spanOf.get(rowId); if (!span) return; setOpenCall((last) => ({ span, n: (last?.n ?? 0) + 1 })); setTab("trace"); } : undefined;

  const moved = useRef({ rows, times: 0 });
  if (moved.current.rows !== rows) moved.current = { rows, times: moved.current.times + 1 };
  // A run paused at its cap shows its raise form under the banner; the header's Raise the cap goes there (one form, not two).
  // The Graph and Dev tools tabs fill the page and show no banner, so from them the button opens the Timeline first. The
  // form is then the one the run has, whatever tab the person was on: no second form whose draft a tab change would drop.
  const bannerRaise = !!(view.needsYou && budget && !atTurnFigure(budget) && typeof budget.cap_usd === "number" && actions?.onRaiseCap);
  const bannerShown = tab !== "graph" && tab !== "team" && !(tab === "trace" && readTrace);
  const bannerRaiseRef = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const still = useStill(column);
  const [raiseAsked, setRaiseAsked] = useState(0);
  const toBannerRaise = () => { if (!bannerShown) setTab("timeline"); setRaiseAsked((n) => n + 1); };
  // After the render that shows the form (the tab may have just changed), bring it into view with the cursor in its amount.
  useEffect(() => {
    if (!raiseAsked) return;
    const box = bannerRaiseRef.current;
    box?.scrollIntoView({ block: "center" });
    box?.querySelector("input")?.focus();
  }, [raiseAsked]);
  // Where the box is the lead's to show: not beside an open worker or the lead's question.
  const boxHere = !(tab === "team" && team && (team.opened || asksPerson(run)));
  // A lead's question can reach the wall before the message capabilities arrive.
  const teamNotice = !boxHere && !team?.opened
    ? noBox ?? (run.archived_at && run.pending?.kind === "question" ? archiveWords(run, "write") : null)
    : null;
  // Once this run's page had a box, the box stays mounted, so what was written in it isn't lost: where no message can be
  // sent or none is to be shown, it shows only words already written. `mode` is the last one the run took.
  const had = useRef<{ run: string; mode: MessageMode } | null>(null);
  if (offered.messageMode) had.current = { run: run.run_id, mode: offered.messageMode };
  const box = had.current?.run === run.run_id ? had.current : null;
  const tabs: [Tab, string][] = [...(team ? [["team", `Team ${team.workers}`] as [Tab, string]] : []), ...(graphView ? [["graph", "Graph"] as [Tab, string]] : []), ["report", "Report"], ["timeline", "Timeline"], ...(readTrace ? [["trace", "Dev tools"] as [Tab, string]] : []), ...(run.learning ? [["learning", "Learning"] as [Tab, string]] : []), ["files", `Files ${listedFiles(files, showHidden).length}`], ...(hasScreen ? [["screen", "Screen"] as [Tab, string]] : [])];
  return (
    // On a short screen (a phone on its side) the page scrolls as a whole, in <main>: the header, the tabs and the composer
    // keep their own heights and the tab body takes what it needs, instead of what is left of 390 px (nothing).
    <div className="relative flex h-full min-h-0 flex-col short:h-auto">
      <RunHeader team={team && { open: team.open, ...(tab === "team" ? { shown: true, said: team.said, asks: team.asks } : {}) }} ledBy={ledBy} run={run} agentName={agentName} embedded={embedded} actions={actions} costText={costText} raiseBelow={bannerRaise ? toBannerRaise : undefined} readUsage={readUsage} />
      {/* What it waits on now, each with how long: under the header, whatever tab is open. */}
      <InFlight items={inFlight} decisionAt={decisionAt} />
      <Tabs id={views} label="Run views" value={tab} onChange={(value) => setTab(value as Tab)} tabs={tabs.map(([id, label]) => ({ id, label }))} />
      {tab === "team" && team ? <div {...tabPanelProps(views, tab)} className="min-h-0 flex-1 short:min-h-96">{team.view}</div>
        : tab === "graph" ? <div {...tabPanelProps(views, tab)} className="min-h-0 flex-1 short:min-h-96">{graphView}</div>
        // The Dev tools tab is a page of data: it fills the width and scrolls in its own panes.
        : tab === "trace" && readTrace ? <RunTrace run={run} read={readTrace} readUsage={readUsage} version={`${moved.current.times}:${run.status}:${run.ended_at ?? ""}`} live={view.live} panel={tabPanelProps(views, tab)} openCall={openCall} recorded={recorded} {...traceAt} />
        : <div {...tabPanelProps(views, tab)} data-scroll-pane className="min-h-0 flex-1 overflow-auto short:flex-none short:overflow-visible">
        {/* The reading column, then the Screen tab's panel in a box of its own: it is wider than the column when the
            run's steps sit beside its screen. A column with nothing in it takes no room above the panel. */}
        <div className="flex flex-col gap-6 py-8">
        <div ref={column} {...still} className="mx-auto w-full max-w-4xl space-y-6 px-5 empty:hidden md:px-8">
          {native && <NativeRun native={native} agentId={run.agent_id} />}
          {cli && <CliLearningRun cli={cli} ended={view.final} />}
          {run.status === "failed" && run.error && <RunError error={run.error} title={isEscalated(run.status, run.error) ? "The run escalated" : undefined} />}
          {run.status === "cancelled" && (
            <section className="border border-border-strong/60 p-4"><p className="text-lead text-muted-foreground">This run was cancelled. It keeps what it did before; it takes no more messages.</p></section>
          )}
          {run.review && (
            <section className="border border-warning/50 bg-warning/10 p-4" aria-label={run.status === "completed" ? "Needs review" : "Review"}><p className="caps text-label text-warning-text">{run.status === "completed" ? "Needs review" : "Review"}</p>
              <p className="mt-2 text-lead">{run.review.reason}</p>
              <p className="mt-1 font-mono text-small text-muted-foreground">{[run.review.node && `Stopped at ${run.review.node}`, run.review.kind].filter(Boolean).join(" · ")}. A person takes it from here.</p></section>
          )}
          {refused && refused.id !== approval?.id && <p className="border border-destructive/50 px-4 py-2.5 font-mono text-small text-destructive-text" role="alert">Your answer wasn't taken: {refused.text}</p>}
          {askRefused && askRefused.at !== ask?.asked_at && <p className="border border-destructive/50 px-4 py-2.5 font-mono text-small text-destructive-text" role="alert">Your answer wasn't taken: {askRefused.text}</p>}
          {run.folder_sync_failed && (
            <section className="border border-warning/50 bg-warning/10 p-4" aria-label="Files may be missing"><p className="caps text-label text-warning-text">Files may be missing</p>
              <p className="mt-2 break-words text-body">{run.folder_sync_failed.message}</p>
              {run.folder_sync_failed.at && <p className="mt-1 font-mono text-small text-muted-foreground">{when(run.folder_sync_failed.at)}</p>}</section>
          )}
          {!!run.refused_messages?.length && (
            <section className="border border-warning/50 bg-warning/10 p-4" aria-label="Messages not taken"><p className="caps text-label text-warning-text">Messages not taken</p>
              <ul className="mt-2 space-y-2">{run.refused_messages.map((one) => (
                <li key={one.message_id}><p className="break-words text-body">{one.reason}</p>
                  {one.content && <p className="mt-1 whitespace-pre-wrap break-words border-l-2 border-warning/50 pl-3 text-body">{one.content}</p>}
                  <p className="mt-1 break-all font-mono text-small text-muted-foreground">Message {one.message_id}, {when(one.refused_at)}</p></li>))}</ul></section>
          )}
          {approval ? <div key={approval.id} data-still={approval.id}><ApprovalCard pending={approval} canMessage={view.canMessage} onAnswer={(decision, note, confirmed) => (confirmed ? approve(approval.id, decision, note, confirmed) : approve(approval.id, decision, note))} /></div>
            : ask ? <div key={askKey} data-still={askKey!}><ComputerAskCard ask={ask} onAnswer={onHandBack ? answerAsk : undefined}
                open={tab !== "screen" ? <Button size="sm" variant="primary" onClick={() => setTab("screen")}>Open the screen</Button> : null} /></div>
            : !native && view.needsYou && (budget ? <BudgetPaused pending={budget} unwritable={!view.canMessage} /> : <NeedsYou waiting={waiting} state={state} why={stateWords(run)} unwritable={!!noBox} archived={!!run.archived_at} />)}
          {/* With no served cap the banner names none to raise above; the run header's raise reads the run's own cap. */}
          {bannerRaise && <div ref={bannerRaiseRef} data-still={`${run.run_id} ${budget!.at}`}><RaiseCap key={`${run.run_id}:${budget!.at}`} cap={budget!.cap_usd!} suggested={suggestedCap(budget)} least={leastCap(budget)} paused onRaise={actions!.onRaiseCap!} /></div>}
          {tab === "report" && <RunResult run={run} rows={rows} files={files} onOpen={show} schema={outputSchema} readFile={readFile} fileUrl={fileUrl} />}
          {/* What learning did on the run, in the server's one line (its learning receipt): none until the run settles. */}
          {tab === "report" && run.learning_receipt?.text && <p className="text-small text-muted-foreground" aria-label="What learning did">{run.learning_receipt.text}</p>}
          {tab === "report" && !run.result && !view.final && <Working {...beforeAnswer(run, view)} />}
          {tab === "report" && run.status === "completed" && run.stopped_for === "budget" && !(run.result ? run.result.final_answer : rootAnswer(run, rows))?.trim() && !run.result?.output && (
            <p className="text-body">{endedAtCap(run.cost, rows.some((r) => r.kind === "final_answer" && !r.parent_tool_use_id && Boolean(r.text?.trim())))}</p>
          )}
          {tab === "report" && view.final && !rootAnswer(run, rows)?.trim() && !run.result?.output && run.status !== "failed" && run.status !== "cancelled" && !run.review && (
            <p className="font-mono text-body text-muted-foreground">{NO_ANSWER}{view.canMessage ? " Send a follow-up below to ask for one." : ""}</p>
          )}
          {tab === "timeline" && <Timeline rows={learningSteps(rows, run.learning)} live={view.live} liveNote={paneTimelineLive(run)} ended={runEnded(run.status)} asking={approvalRow ? [approvalRow.id] : view.needsYou && !budget ? askedRows : undefined} waitingOn={waitsFor} files={files} onOpen={show} fileUrl={fileUrl} runId={run.run_id} />}
          {(tab === "report" || tab === "timeline") && <RunGrade run={run} graded={runGrade} onGrade={grade} onOpenTimeline={tab === "timeline" ? undefined : () => setTab("timeline")} />}
          {(tab === "report" || tab === "timeline") && <RunReceipt run={run} agentName={agentName} readUsage={readUsage} readTrace={readTrace} freeRequests={freeRequests} />}
          {(tab === "report" || tab === "timeline") && <RunUsed used={learning?.used ?? null} agentId={run.agent_id} />}
          {(tab === "report" || tab === "timeline") && changes && <RunChanges got={changes.got} retry={changes.retry} />}
          {tab === "learning" && <RunLearningResult key={run.run_id} run={run} read={readLearningResult} onViewChanges={changes ? () => setTab("report") : undefined} />}
          {tab === "files" && <RunFiles files={files} onOpen={show} showHidden={showHidden} onShowHidden={setShowHidden} pane={run.pane ? { name: pane?.name ?? run.pane, agent: agentName ?? run.agent_id, ...(paneFolder ? { folder: paneFolder } : {}) } : undefined} />}
        </div>
          {tab === "screen" && hasScreen && <ScreenPanel runId={run.run_id} screen={screen} machine={machine} opens={screenOpens} followUp={view.canMessage && view.messageMode === "follow_up"} metered={metered} waitsFor={waitsFor} keptUntil={run.status === "input_required" ? keptUntil : undefined}
            onTake={onTakeOver ? take : undefined} onHand={onHandBack ? () => hand() : undefined} recordings={run.recordings} fileUrl={fileUrl} rows={rows} working={view.live} onOpenCall={openInTrace} seek={seek} />}
        </div>
      </div>}
      {run.imported_from && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">This run was imported from {run.imported_from.source}: it is history, not run here, so it takes no message.{canStartAgent && !run.archived_at ? " Start a new run of the agent." : ""}</p>}
      {native && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">Native sessions cannot receive steering or follow-up messages. <a href={`#/playground?agent=${encodeURIComponent(run.agent_id)}`} className="underline underline-offset-2">Start a new native run</a> for another task.</p>}
      {cli && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">{cliRunLabel(cli.runtime)} runs in your CLI. Continue, interrupt or retry the task in that original session. AgentRun records completed prompt windows and checked learning.</p>}
      {run.pane && !pane && !view.final && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">This pane kind is no longer supported. Stop this run and use a regular run instead.</p>}
      {pane && !view.final && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">This run is a session in {pane.name}. Send it messages there: attach with <code className="font-mono">{pane.command} --run {run.run_id}</code>.</p>}
      {sdk && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">{backendSdkLabel(sdk)} runs in your backend. Start, stop and follow up through that application's controls. AgentRun records the result and checked learning.</p>}
      {/* While a call waits on an approval, a message declines it, as its reason: the box says so. */}
      {/* It answers nothing, so the lead's page shows it too, beside the lead's question. */}
      {teamNotice && <p className="border-t px-5 py-4 text-small text-muted-foreground md:px-8">{teamNotice}</p>}
      {/* One box whether it takes a message now or not, so a draft outlives the end of the turn or run it was written in,
          and a look at the lead's team. Keyed by the run: a draft never moves to another. */}
      {box && (
        <div key={box.run} hidden={!boxHere} className="border-t px-5 py-4 empty:hidden md:px-8"><Composer closed={noBox ?? (offered.canMessage ? undefined : closedWords(run, state.cause))} hidden={!boxHere} quiet={!offered.canMessage} mode={box.mode} asks={waitsOn} onSend={onMessage && ((text) => onMessage(text, run.pending?.kind === "question" ? run.pending.asked_at : undefined))} purpose={tab === "team" && team ? TO_THE_LEAD[box.mode] : approval ? DECLINES : ask && askMode ? NOT_THE_ASK[askMode] : undefined} /></div>
      )}
      {open && <ArtifactViewer file={open.file} text={open.text} notice={open.notice} onClose={close} files={files} onOpen={show} runId={run.run_id} src={fileUrl?.(open.file.path)} reads={frameReads} />}
    </div>
  );
}
