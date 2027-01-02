import { useEffect, useRef, useState } from "react";
import { useResumed } from "@/components/Connection";
import { NotHere, ProblemCard } from "@/components/Problem";
import { RunDetail } from "@/components/RunDetail";
import { paneFolderOf } from "@/components/RunFiles";
import { decisionIn, type InFlightItem } from "@/components/InFlight";
import { RunError } from "@/components/RunError";
import { type GraphActions, GraphUnavailable, isPermanent, RunGraphView, useRunGraph } from "@/workflow-ui/components/RunGraphView";
import { RunSkeleton } from "@/components/Skeleton";
import { TeamWall } from "@/components/TeamWall";
import { type Client, ClientError, follow } from "@/lib/client";
import { APPROVAL_ROW, approvalRefusal } from "@/lib/approval";
import { openHere } from "@/lib/back";
import { keeper, sendOnce } from "@/lib/idempotency";
import { problem, refusalTitle } from "@/lib/problem";
import { isServerRestart } from "@/lib/restart-policy";
import { isTerminalStatus } from "@/lib/run-status";
import { type HarnessRead, type MessageCaps, messageOffer, readHarness } from "@/lib/liveRun";
import { costOf, costsNothingYet, headerStatus, type RunGraph, usd } from "@/workflow-ui/lib/runGraph";
import { latest } from "@/lib/viewing";
import { pollSettled } from "@/lib/needs";
import { runTitle } from "@/lib/format";
import { isOpen, lastWords, mayLead, teamState, teamWaits, workerOf } from "@/lib/team";
import { useTeam } from "@/lib/useTeam";
import { wakeOf } from "@/lib/wake";
import { useLearningSettle } from "@/lib/useLearningSettle";
import type { ApiError, GradeBody, Run, RunFile, TimelineRow } from "@/lib/v2";

const graphCostText = (g: RunGraph, status: string) => { const c = costOf(g); return costsNothingYet(status, c) ? "" : `${usd(c.usd)}${c.unknown ? ` + ${c.unknown} unknown` : ""}`; };

const asApiError = (e: unknown): ApiError => (e instanceof ClientError ? e.toApiError() : { code: "network", message: e instanceof Error ? e.message : String(e), retryable: true });

/** A request that failed, kept as the page shows it: the server's error, and a title in words ("refused" only for a
 *  refusal; a server away or in trouble says that instead). */
type Failure = { api: ApiError; title: string; cause: unknown; readAfter?: number };
const failure = (e: unknown): Failure => ({ api: asApiError(e), title: refusalTitle(e), cause: e });
/** A refused act. One the server refused because it was starting keeps the number of the reads of the run begun by
 *  then (`readAfter`): a read begun after them that goes well ends it (`still`). */
const actRefusal = (e: unknown, reads: number): Failure =>
  e instanceof ClientError && isServerRestart(e.status, e) ? { ...failure(e), readAfter: reads } : failure(e);
/** A refused act while it is still to be said: `readWell` is the number of the newest read of the run that went well. */
const still = (f: Failure | null, readWell: number): Failure | null => (f?.readAfter !== undefined && readWell > f.readAfter ? null : f);
type Readback = "restart" | "read-and-restart" | "read-and-notify" | "restart-after-read" | "restart-during-read";
/** How often a run with a recording still being written is read again. */
const RECORDING_REREAD_MS = 3_000;
/** How often a sleeping run is read, so its next turn shows by itself. */
const SLEEPING_REREAD_MS = 5_000;
/** The least wait before a read that failed is made again (the server's own wait, when it names a longer one). */
const FAILED_REREAD_MS = 3_000;

/** A run from the live server: its record, its timeline followed from the cursor, its files, and stop, cancel and
 *  messages. A write's acceptance is not its effect: the page shows what the run and its timeline say afterwards.
 *  `embedded`: the run beside another page (Agent Factory's panel), which has its own way back, so the header has none
 *  and its title is a section's heading. `onChanged`: something a person did here has been read back (a message, an
 *  answer, a stop), or the run itself moved (it started, waits or ended), so a list beside it reads again at once. */
export function LiveRun({ v2, runId, caps, agentName, embedded, onChanged }: { v2: Client; runId: string; caps: MessageCaps | null; agentName: (id: string) => string; embedded?: boolean; onChanged?: () => void }) {
  const [run, setRun] = useState<Run | null>(null);
  // The newest timeline page's cost: each page carries the run's cost as it stands, so while the run works the header
  // follows it (the first read of the run can be older than every priced request); once it ends, the run's own read has it.
  const [pageCost, setPageCost] = useState<Run["cost"] | null>(null);
  // What the run waits on now, as the newest page says (its `in_flight`): shown while it is live.
  const [inFlight, setInFlight] = useState<InFlightItem[]>([]);
  const [rows, setRows] = useState<TimelineRow[]>([]);
  const [files, setFiles] = useState<RunFile[]>([]);
  // What a person did here and the server refused: said until they act again, or, when the server was starting, until
  // the run is read well again (actRefusal). Reads of the run are numbered as they begin.
  const readsBegun = useRef(0);
  const [readWell, setReadWell] = useState(0);
  const refusal = (e: unknown) => actRefusal(e, readsBegun.current);
  const [error, setError] = useState<Failure | null>(null);
  // A read of the run (with its files) or of its timeline that failed: said until that same read goes well.
  const [runError, setRunError] = useState<Failure | null>(null);
  const [timelineError, setTimelineError] = useState<Failure | null>(null);
  const readError = runError ?? timelineError;
  const [busy, setBusy] = useState<"stop" | "cancel" | "archive" | "wake" | null>(null);
  const [followGeneration, setFollowGeneration] = useState(0);

  const status = useRef<string>("");
  // The holder's `onChanged` as this render has it, for the timeline's follow, which outlives the render that started it.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  // Only the newest read of the run and of its files lands: an older one finishing last never puts back an old state.
  const runReads = useRef(latest()).current;
  const messageKeys = useRef(keeper()).current;
  const toolResults = useRef(0);
  // The approval rows as last seen (their ids and summaries): a run can wait on one call, then on the next, with its
  // status and state the same, so a change here reads the run again (its `pending` names the call that waits now).
  const approvals = useRef("");
  // The harness of the revision the run started from decides whether a message to a working run is a steer: until it
  // is known, no message is offered.
  const [harness, setHarness] = useState<HarnessRead>({ state: "loading" });
  useEffect(() => {
    if (run && harness.state === "loading") void readHarness(v2, run).then(setHarness);
  }, [run?.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  const offer = messageOffer(harness, caps);
  // `quiet`: a read made on a clock, whose failure the next one answers.
  const refresh = async (quiet = false): Promise<Run | undefined> => {
    const n = runReads.begin(), read = ++readsBegun.current;
    try {
      const [r, f] = await Promise.all([v2.getRun(runId), v2.listFiles(runId)]);
      if (runReads.current(n)) { setRun(r); setFiles(f.files); setRunError(null); setReadWell(read); return r; }
    } catch (e) { if (runReads.current(n) && !quiet) setRunError(failure(e)); }
  };
  const restartFollow = () => setFollowGeneration((n) => n + 1);
  // The holder reads the run's card after the snapshot. A computer action can report its answer and restart the
  // timeline while that snapshot is still on its way.
  const completeReadback = (policy: Readback) => {
    switch (policy) {
      case "restart":
        return restartFollow();
      case "read-and-restart":
        void refresh();
        return restartFollow();
      case "read-and-notify":
        return refresh().then(() => onChanged?.());
      case "restart-after-read":
        return refresh().then(() => { restartFollow(); onChanged?.(); });
      case "restart-during-read":
        void refresh().then(() => onChanged?.());
        return restartFollow();
    }
  };
  useLearningSettle(run, () => refresh(), () => completeReadback("restart"));
  useEffect(() => { void refresh(); }, [runId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Back after the server was away (a restart): the run and its files are read again, as the run may have moved on
  // meanwhile; the timeline's own read, which waited, carries on from its cursor.
  useResumed(() => { void refresh(); });
  // A failed read of the timeline ends its follow, and nothing else may read a quiet run again: while the page shows the
  // run, a read whose failure can pass is made again until it goes well.
  const hasRun = !!run, passing = [runError, timelineError].find((f) => f?.api.retryable);
  useEffect(() => {
    if (!hasRun || !passing) return;
    const asked = passing.cause instanceof ClientError ? passing.cause.retryAfterMs ?? 0 : 0;
    const timer = setTimeout(() => { void completeReadback("read-and-restart"); }, Math.max(FAILED_REREAD_MS, asked));
    return () => clearTimeout(timer);
  }, [hasRun, passing]); // eslint-disable-line react-hooks/exhaustive-deps
  // A recording being written grows, and is finished a few seconds after the run's end (its encoder lets go of it after
  // the end is saved): while one is unfinished the run is read again, so Export comes once its file is done.
  const recording = run?.recordings?.some((r) => !r.finished) === true;
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => { void refresh(); }, RECORDING_REREAD_MS);
    return () => clearInterval(timer);
  }, [recording, runId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A sleeping run's timeline is final, so nothing follows it: while it sleeps the run is read again, and once it woke
  // (also for a turn that has ended since) its timeline is followed anew.
  const asleep = !!run && !!wakeOf(run), sleptAt = run?.ended_at, sleptAs = run?.status;
  useEffect(() => {
    if (!asleep) return;
    return pollSettled(async () => {
      if (document.hidden) return;
      const now = await refresh(true);
      if (now && (now.status !== sleptAs || now.ended_at !== sleptAt)) { restartFollow(); changed.current?.(); }
    }, SLEEPING_REREAD_MS);
  }, [asleep, sleptAt, sleptAs, runId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const ctl = new AbortController();
    setPageCost(null);
    setInFlight([]);
    let open = false;
    follow(v2, runId, {
      signal: ctl.signal,
      // A tool round can write files, and start a recording of its computer's screen, while the run stays working: re-read
      // the run and its files when a call ends (its result row; with one row per action, its own row stopping running).
      onRows: (r) => { setRows(r); const seen = r.filter((x) => x.kind === APPROVAL_ROW).map((x) => `${x.id}\u0000${x.summary}`).join("\u0001"); if (seen !== approvals.current) { approvals.current = seen; void refresh(); } const n = r.filter((x) => x.kind === "tool_result").length; if (n > toolResults.current) { toolResults.current = n; void refresh(); } },
      // A page names the run's status and state: when they move, the run record (result, error, cost) and files move too.
      // A run that waits on the person can move from one wait to the next with the same status and state (a hand-back
      // answers the agent's browser ask and it asks its question at once, between two timeline reads, which sample the run
      // about once a second): while it waits, a page that brings anything new reads the run again, so its `pending` (the
      // card the person answers) is never an earlier wait's.
      // A move of the run's own (it started, waits, or ended; not the first look at it) is told to whoever holds this view
      // too, once the run is read back, as a person's act here is: the board beside it shows the move, not 10 s later.
      // A cancelled run reads cancelled before its files are copied out and its end is written, a minute later at most: the
      // page that says it is over reads the run again, though its status and state are the same.
      onPage: (p) => {
        const over = open && p.final;
        open = !p.final;
        setTimelineError(null);
        if (p.cost) setPageCost(p.cost); setInFlight(p.final ? [] : [...(p.in_flight ?? [])]);
        const s = `${p.status}/${p.state}`, moved = status.current !== "" && s !== status.current;
        if (s !== status.current || over || (p.status === "input_required" && !p.unchanged)) { status.current = s; void refresh().then(() => { if (moved || over) changed.current?.(); }); }
      },
    }).catch((e) => { if (!ctl.signal.aborted) setTimelineError(failure(e)); });
    return () => ctl.abort();
  }, [runId, followGeneration]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (what: "stop" | "cancel") => {
    setBusy(what);
    try { await v2[what](runId); setError(null); } catch (e) { setError(refusal(e)); }
    setBusy(null); await completeReadback("restart-after-read"); team.reload();
  };
  // Only the archive's own effect is taken from its answer, at once: the run may have moved on since it was read (a final
  // timeline page's read can land first). The run and its files are read again after it, and that read is the newest.
  const archive = async () => {
    if (!run) return;
    setBusy("archive");
    try {
      const r = await (run.archived_at ? v2.unarchiveRun(runId) : v2.archiveRun(runId));
      setRun((cur) => (cur ? { ...cur, archived_at: r.archived_at, archived_with: r.archived_with } : r)); setError(null);
    } catch (e) { setError(refusal(e)); }
    setBusy(null); void completeReadback("read-and-notify");
  };
  // A wake that is gone already (it woke the run, or somebody removed it) is what the person asked for: no error, and one from an earlier try goes.
  const removeWake = async (triggerId: string) => {
    setBusy("wake");
    try { await v2.deleteTrigger(triggerId); setError(null); } catch (e) { setError(e instanceof ClientError && e.status === 404 ? null : refusal(e)); }
    setBusy(null); void completeReadback("read-and-notify");
  };
  // A raise is taken from its answer only by reading the run again (the pause gives way), and the timeline is followed
  // anew; a refusal goes back to the raise control, which says it there.
  const thenReread = async <A,>(call: () => Promise<A>) => {
    const answer = await call();
    await completeReadback("restart-after-read");
    return answer;
  };
  const raiseCap = (usd: number) => thenReread(() => v2.raiseCap(runId, usd, run?.after_message_id));
  // A grade's answer goes back to the Grade control (what round it opened, or the refusal it throws); the run and its
  // timeline are read again after it, since a round opens the run again.
  const grade = (body: GradeBody) => thenReread(() => v2.gradeRun(runId, body));
  // A message whose reply was lost may have been taken: the same words sent again are that request, for the question it
  // was for. Once the run waits on something else, they are for that, and a new request.
  const lost = useRef<{ runId: string; text: string; askedAt?: string; on: string } | null>(null);
  const message = async (text: string, shown?: string) => {
    let ok = true;
    const pending = run?.pending as { kind: string; id?: string; asked_at?: string; at?: string } | null | undefined;
    const on = pending ? `${pending.kind} ${pending.id ?? pending.asked_at ?? pending.at ?? ""}` : "";
    const again = lost.current?.runId === runId && lost.current.text === text ? lost.current : null;
    if (again && on && on !== again.on) messageKeys.done();
    const askedAt = again && !on ? again.askedAt : shown;
    lost.current = null;
    // The same text sent again after a lost or refused answer goes under the same key: the server never takes it twice.
    try { await sendOnce(messageKeys, runId, text, v2.sendMessage, askedAt); setError(null); } catch (e) {
      if (!(e instanceof ClientError) || e.status >= 500) lost.current = { runId, text, askedAt, on: on || (again?.on ?? "") };
      setError(refusal(e));
      ok = false;
    }
    await completeReadback("restart-after-read");
    return ok;
  };

  // An answer to the call the run waits on the owner's approval of: what the run does next is the server's to say, so the
  // run and its timeline are read again after it, a refused one too (a stop, a cancel or another tab answered first).
  const approve = async (approvalId: string, decision: "allow" | "deny", note?: string, confirmed?: true) => {
    let refused: string | null = null;
    try { await v2.answerApproval(runId, approvalId, decision, note, confirmed); } catch (e) { refused = approvalRefusal(e); }
    await completeReadback("restart-after-read");
    return refused;
  };

  // A take-over or a hand-back of the run's computer (an ask's answer among them): its answer goes back to the Screen tab
  // (who drives, or the refusal) as soon as it comes, and the run and its timeline are read again after it either way (an
  // answered ask moves the run on), without the tab waiting for that read.
  const computerMove = async <T,>(go: () => Promise<T>): Promise<T> => {
    try { return await go(); } finally { void completeReadback("restart-during-read"); }
  };

  // A workflow run's graph is read here, outside the tabs, so the header's cost (its totals) stays current whichever tab is
  // open. A server without the route gives the run's other views only.
  const graph = useRunGraph((signal) => v2.getRunGraph(runId, signal), { key: runId, enabled: run?.kind === "workflow" });
  const noGraph = !graph.data && isPermanent(graph.error);
  // A pause or a resume as the server answered it, until a read of the graph made after it: the graph and the header both
  // read it, so they say the same.
  const [said, setSaid] = useState<Said | null>(null);
  const graphData = withSaid(graph.data, graph.readAt, said);
  // Its team, where it leads one, and the run that leads it, where it is a worker. Beside another page (`embedded`) the
  // run is shown alone.
  const team = useTeam(v2, runId, !embedded && !!run && mayLead(run, rows), !!run && !isTerminalStatus(run.status));
  const [worker, setWorker] = useOpenWorker();
  const by = run && !embedded ? workerOf(run) : null;
  const [lead, setLead] = useState<Run | null>(null);
  useEffect(() => {
    setLead(null);
    if (!by) return;
    let mine = true;
    // The way back is there only where the lead's run may be read.
    v2.getRun(by.lead).then((r) => { if (mine) setLead(r); }, () => {});
    return () => { mine = false; };
  }, [by?.lead]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!run) {
    if (!readError) return <RunSkeleton />;
    // A run this server has no record of: said so, with the runs list to find it in.
    if (readError.cause instanceof ClientError && readError.cause.status === 404) return <NotHere what="run" id={runId} list={{ href: "#/runs", label: "Open the runs list" }} />;
    // Try again reads the run and its files, and follows its timeline again (a failed first read ended that).
    return <ProblemCard problem={problem(readError.cause, "the run")} onRetry={() => { setRunError(null); setTimelineError(null); void completeReadback("read-and-restart"); }} />;
  }
  const failed = still(error, readWell) ?? readError;
  // While it works, the run with the newest page's cost; ended, the run as its own read says (the end-of-run read).
  const final = isTerminalStatus(run.status);
  // An ended workflow run's record carries its final cost (its graph's totals agree); while it goes, only the graph has it.
  const costed = pageCost && !final ? { ...run, cost: pageCost } : run;
  const headed = run.kind === "workflow" ? headerStatus(run.status, graphData?.run) as Run["status"] : run.status;
  // The lead's word follows from its workers, as this page has read them.
  const waiting = teamWaits(team.workers, team.starts);
  const shown = { ...costed, status: headed, ...(waiting > 0 ? { team: { ...run.team, waiting } } : {}) };
  return (
    <div className="flex h-full min-h-0 flex-col short:h-auto">
      {failed && <div className="border-b p-3"><RunError title={failed.title} error={failed.api} /></div>}
      <RunDetail key={run.run_id} run={shown} agentName={agentName(run.agent_id)} embedded={embedded} inFlight={final ? [] : inFlight} decisionAt={decisionIn(graph.data)} messages={offer.messages} harnessSteers={offer.steers}
        graphView={run.kind === "workflow" && !noGraph ? <LiveGraph v2={v2} runId={runId} graph={graph} data={graphData} onSaid={setSaid} refusal={refusal} readWell={readWell} onMoved={() => { void completeReadback("read-and-notify"); }} /> : undefined}
        ledBy={by && lead ? { run_id: lead.run_id, title: runTitle(lead), name: by.name } : undefined}
        team={team.workers.length + team.starts.length ? {
          workers: team.workers.length + team.starts.length, open: !!wakeOf(run) || team.workers.some(isOpen), said: lastWords(rows, run), asks: team.workers.some((w) => teamState(w) === "needs_you"), opened: worker !== null,
          view: <TeamWall v2={v2} lead={costed} team={team} caps={caps} agentName={agentName} open={worker} onOpen={setWorker} onChanged={() => { void completeReadback("restart-after-read"); }} />,
        } : undefined}
        costText={run.kind === "workflow" && !final && graph.data ? graphCostText(graph.data, run.status) : undefined}
        canStartAgent={harness.state === "read" && harness.canStartAgent}
        outputSchema={harness.state === "read" ? harness.outputSchema : undefined}
        rows={rows} files={files} readFile={(f) => v2.readFile(runId, f.path)} fileUrl={(path) => v2.fileUrl(runId, path)} readTrace={() => v2.runTrace(runId)} readUsage={() => v2.runUsage(runId)} readPaneFolder={() => paneFolderOf(v2, run.agent_id)} freeRequests={caps?.limits?.free_model_requests} readLearningDiff={() => v2.runLearningDiff(runId)} readLearning={() => v2.runLearning(runId)} readLearningResult={() => v2.runLearningResult(runId)} readComputer={() => v2.runComputer(runId)} onTakeOver={() => computerMove(() => v2.takeOverComputer(runId))} onHandBack={(outcome) => computerMove(() => v2.handBackComputer(runId, outcome))} readComputers={() => v2.computers()} onMessage={message} onApprove={approve} onGrade={grade}
        actions={{ onStop: () => void act("stop"), onCancel: () => void act("cancel"), onArchive: () => void archive(), onRaiseCap: raiseCap, onRemoveWake: (id) => void removeWake(id), busy }} />
    </div>
  );
}

/** The worker open beside the wall. It has a history entry of its own at the same address, so the browser's Back closes it
 *  before it leaves the run; another one opened meanwhile takes that entry over. The page is made anew for each run (its
 *  `key`), so the address it opened at stays its own. */
function useOpenWorker(): [string | null, (id: string | null) => void] {
  const held = () => { const id = (history.state as { worker?: unknown } | null)?.worker; return typeof id === "string" ? id : null; };
  const [worker, setWorker] = useState(held);
  // Set from a close until the browser has gone back: a second press meanwhile would leave the run.
  const closing = useRef(false);
  useEffect(() => {
    const here = location.hash;
    const moved = () => { closing.current = false; if (location.hash === here) setWorker(held()); };
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return [worker, (id) => {
    const open = held();
    if (id === null) { if (open !== null && !closing.current) { closing.current = true; history.back(); } } else if (open === null) openHere({ worker: id }); else history.replaceState({ ...(history.state ?? {}), worker: id }, "");
    setWorker(id);
  }];
}

/** A pause's or a resume's answer, and when it came. */
type Said = { paused: boolean; status?: string; at: number };

/** The graph as read, or, until a read made after it, with a pause or a resume as the server answered it: a paused run's
 *  graph can be slow to read, and the answer's `paused` is exact. */
const withSaid = (read: RunGraph | null, readAt: number, said: Said | null): RunGraph | null =>
  read && said && readAt < said.at ? { ...read, run: { ...read.run, paused: said.paused, ...(said.status ? { status: said.status } : {}) } } : read;

/** A workflow run's graph from the live server, read every second while the run goes, with pause and resume. `data` is
 *  the graph with the last pause or resume as answered (withSaid), which `onSaid` sets. */
function LiveGraph({ v2, runId, graph, data, onSaid, refusal, readWell, onMoved }: { v2: Client; runId: string; graph: ReturnType<typeof useRunGraph>; data: RunGraph | null; onSaid: (said: Said) => void; refusal: (e: unknown) => Failure; readWell: number; onMoved: () => void }) {
  const { error, readAt, reload } = graph;
  const [busy, setBusy] = useState<GraphActions["busy"]>(null);
  const [actError, setActError] = useState<Failure | null>(null);
  const act = async (what: "pause" | "resume") => {
    setBusy(what);
    try {
      const r = (await (what === "pause" ? v2.pauseRun(runId) : v2.resumeRun(runId))) as { paused: boolean; status?: string };
      onSaid({ paused: r.paused, status: r.status, at: Date.now() });
      setActError(null);
    } catch (e) { setActError(refusal(e)); }
    setBusy(null); reload(); onMoved();
  };
  const refused = still(actError, readWell);
  if (!data) return <GraphUnavailable error={error} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {refused && <div className="border-b p-3"><RunError title={refused.title} error={refused.api} /></div>}
      <div className="min-h-0 flex-1"><RunGraphView data={data} lastRead={readAt} readFile={(ref, signal) => v2.readFileBlob(runId, ref, signal)} actions={{ onPause: () => void act("pause"), onResume: () => void act("resume"), busy }} /></div>
    </div>
  );
}
