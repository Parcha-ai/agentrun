import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Bone } from "@/components/Skeleton";
import { ProblemCard } from "@/components/Problem";
import { problem } from "@/lib/problem";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { Slider } from "@/components/ui/slider";
import { GraphLegend, WorkflowGraph } from "@/workflow-ui/components/WorkflowGraph";
import { Chip } from "@/components/ui/chip";
import { ReplayRevision, replayable } from "@/components/ReplayRevision";
import { givenToRuns } from "@/lib/learning";
import { recordOf, replayLine, standingOf, stoppedOf } from "@/lib/learningLoop";
import type { Client } from "@/lib/client";
import { cn } from "@/lib/utils";
import { runLabel, when } from "@/lib/format";
import { replaySteps } from "@/lib/workflowReplay";
import type { LearningCost, Promotion, Serving, WorkflowRevisions } from "@/lib/v2";

// A learned workflow replayed across its revisions (GET /agents/{id}/learning/workflows/{name}/revisions): the workflow
// the agent runs now, drawn as the console's workflow graph, with a step for each revision that changed it. A step shows
// the graph as it was then, each node marked NEW (first in this revision) or EDITED (its prompt, code, inputs or tier
// changed), one line saying what changed and the revision's date. Play steps through them; the slider and the arrows go
// to any one. The marks are words on the nodes (NEW, EDITED), never colour alone. Each revision says where it stands (its
// newest promotion record: serving, held, replaying, with its check's numbers in one line).

/** The latest revisions the replay reads: the server's most. */
const LIMIT = 50;
/** How long a step stays up while playing. */
export const STEP_MS = 1800;

/** The learned workflows in use (`workflows`: the tab's list, those given to runs: neither pending nor retired), one replay
 *  at a time, the first by default. Nothing when none is. `v2` is read when it shows, and again on Try again. `className`
 *  is the card's, for where the tab stands it. */
export function WorkflowReplay({ v2, agentId, workflows, promotions = [], serving = [], cost = null, onReplayed, className }: { v2: Client; agentId: string; workflows: { name: string; status: string }[]; promotions?: readonly Promotion[]; serving?: readonly Serving[]; cost?: Pick<LearningCost, "workflows"> | null; onReplayed?: () => void; className?: string }) {
  const active = workflows.filter((w) => givenToRuns(w.status)).map((w) => w.name);
  const [picked, setPicked] = useState<string | null>(null);
  const name = picked !== null && active.includes(picked) ? picked : (active[0] ?? null);
  if (name === null) return null;
  return <Replay key={name} v2={v2} agentId={agentId} name={name} choices={active} onPick={setPicked} promotions={promotions} serving={serving} stopped={stoppedOf(cost, name)} onReplayed={onReplayed} className={className} />;
}

const TITLE = "Learned workflow";

function Replay({ v2, agentId, name, choices, onPick, promotions, serving, stopped, onReplayed, className }: { v2: Client; agentId: string; name: string; choices: string[]; onPick: (name: string) => void; promotions: readonly Promotion[]; serving: readonly Serving[]; stopped: string | null; onReplayed?: () => void; className?: string }) {
  const [data, setData] = useState<WorkflowRevisions | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    // A client without the read (a fake in a test) is a failed read, never a thrown render.
    Promise.resolve().then(() => v2.learnedWorkflowRevisions(agentId, name, LIMIT)).then((r) => { if (live) setData(r); }, (e) => { if (live) setError(e ?? new Error("unknown")); });
    return () => { live = false; };
  }, [v2, agentId, name, asked]);
  const heading = (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3">
      <h2 className="min-w-0 flex-1"><span className="caps text-small font-semibold">{TITLE}</span> <span className="ml-1 break-words font-mono text-body font-semibold">{name}</span></h2>
      {choices.length > 1 && <Picker small className="w-56 max-w-full" label="Learned workflow" value={name} onChange={onPick} options={choices.map((c) => ({ value: c, label: c }))} />}
    </header>
  );
  if (error && !data) return (
    <section className={cn("border", className)} aria-label={TITLE}>{heading}<div className="p-4"><ProblemCard problem={problem(error, "the learned workflow")} onRetry={() => setAsked((n) => n + 1)} className="" /></div></section>
  );
  if (!data) return <section className={cn("border", className)} aria-label={TITLE} aria-busy>{heading}<div className="p-4"><Bone className="h-48 w-full" /></div></section>;
  return <section className={cn("border", className)} aria-label={TITLE}>{heading}<Steps data={data} promotions={promotions} serving={serving.find((one) => one.workflow === data.name)?.digest ?? null} stopped={stopped} replay={{ v2, agentId, onStarted: onReplayed, onDecided: () => { setAsked((n) => n + 1); onReplayed?.(); } }} /></section>;
}

/** The replay of a read: the controls, the step's line and date, its graph. `stopped`: the digest the money rule stopped
 *  running first (stoppedOf), which says Stopped where it would say Serving. */
export function Steps({ data, stepMs = STEP_MS, promotions = [], serving = null, stopped = null, replay }: { data: WorkflowRevisions; stepMs?: number; promotions?: readonly Promotion[]; serving?: string | null; stopped?: string | null; replay?: { v2: Client; agentId: string; onStarted?: () => void; onDecided?: () => void } }) {
  const { steps, unreadable } = useMemo(() => replaySteps(data.revisions), [data.revisions]);
  const [at, setAt] = useState(Math.max(0, steps.length - 1));
  const [playing, setPlaying] = useState(false);
  // A new read lands on the newest revision, the workflow as it is now; a card that was on an older revision stays on it
  // (by digest), so the replay it just ran keeps its decision on screen.
  const shownAt = useRef(at);
  shownAt.current = at;
  const last = useRef(steps);
  useEffect(() => {
    const before = last.current;
    last.current = steps;
    const was = before[shownAt.current]?.digest ?? null;
    const same = before === steps || shownAt.current >= before.length - 1 || was === null ? -1 : steps.findIndex((s) => s.digest === was);
    setAt(same >= 0 ? same : Math.max(0, steps.length - 1));
    setPlaying(false);
  }, [steps]);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setAt((n) => Math.min(n + 1, steps.length - 1)), stepMs);
    return () => clearInterval(timer);
  }, [playing, steps.length, stepMs]);
  // Playing stops on the newest.
  useEffect(() => { if (playing && at >= steps.length - 1) setPlaying(false); }, [playing, at, steps.length]);
  if (!data.revisions.length) return null;
  if (!steps.length) return <p className="px-4 py-3 text-body text-muted-foreground" role="status">This workflow's revisions can't be read as a workflow{unreadable ? `: ${unreadable} ${unreadable === 1 ? "revision" : "revisions"} did not read` : ""}.</p>;
  const step = steps[Math.min(at, steps.length - 1)]!;
  const n = steps.length;
  const go = (to: number) => { setPlaying(false); setAt(Math.max(0, Math.min(n - 1, to))); };
  const play = () => { if (playing) return setPlaying(false); if (at >= n - 1) setAt(0); setPlaying(true); };
  const shown = `Revision ${Math.min(at, n - 1) + 1} of ${n}, ${when(step.at)}`;
  const record = recordOf(promotions, data.name, step.digest);
  // Serving is the champion's (the server's `serving`): a newer revision replaying or held never takes it from it.
  const standing = standingOf(record, { serving, stopped });
  // Wide, the revision's words stand left of its graph; narrow, above it. The card's own width decides.
  return (
    <div className="[container-type:inline-size]">
    <div className="grid grid-cols-1 gap-4 p-4 [@container(min-width:720px)]:grid-cols-[minmax(18rem,2fr)_minmax(0,3fr)]">
    <div className="min-w-0 space-y-3">
      {n > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button size="sm" onClick={play} aria-label={playing ? "Pause the replay" : "Play the replay"} aria-pressed={playing}>{playing ? <Pause aria-hidden /> : <Play aria-hidden />}{playing ? "Pause" : "Play"}</Button>
          <Button size="icon" onClick={() => go(at - 1)} disabled={at <= 0} aria-label="Previous revision"><ChevronLeft aria-hidden /></Button>
          <Button size="icon" onClick={() => go(at + 1)} disabled={at >= n - 1} aria-label="Next revision"><ChevronRight aria-hidden /></Button>
          <Slider min={1} max={n} value={at + 1} onChange={(v) => go(v - 1)} label="Revision" valueText={shown} className="basis-full sm:min-w-[10rem] sm:flex-1 sm:basis-0" />
        </div>
      )}
      <div className="min-w-0">
        <p className="font-mono text-label text-muted-foreground">
          <span>{n > 1 ? `Revision ${at + 1} of ${n}` : "One revision"}</span> · <time dateTime={step.at}>{when(step.at)}</time>
          {" · "}{step.run ? <a href={`#/runs/${encodeURIComponent(step.run)}`} className="whitespace-nowrap underline underline-offset-2 hover:text-foreground">run {runLabel(step.run)}</a> : "a person"}
        </p>
        <p className="mt-1 break-words text-lead" role="status" data-testid="replay-line">{step.line}</p>
        {step.reason && <p className="mt-0.5 line-clamp-2 break-words text-body text-muted-foreground">{step.reason}</p>}
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-body" data-testid="standing">
          {/* The standing and its proof are longer than a narrow card (beside the cost chart, or on a small phone): there
              the chip takes a second line, never the card's edge. */}
          <Chip tone={standing.tone} className="h-auto min-h-5 max-w-full shrink whitespace-normal py-0.5 leading-tight">{standing.text}</Chip>
          <span className="min-w-0 break-words text-muted-foreground">{record ? replayLine(record) : step.digest ? "No check yet: a new revision is checked on the inputs of the agent's own runs before it serves." : "Its file did not read: no standing."}</span>
        </p>
        {replay && step.digest && <ReplayRevision key={step.digest} v2={replay.v2} agentId={replay.agentId} workflow={data.name} digest={step.digest} offered={replayable(standing)} resume={record?.decided === "replaying" ? (record.replay_id ?? null) : null} onStarted={replay.onStarted} onDecided={replay.onDecided} />}
      </div>
      {(data.total > data.revisions.length || data.truncated || unreadable > 0) && (
        <p className="text-body text-muted-foreground">
          {data.total > data.revisions.length && `The latest ${data.revisions.length} of ${data.total} revisions. `}
          {data.truncated && "Older changes are past the log this server keeps. "}
          {unreadable > 0 && `${unreadable} ${unreadable === 1 ? "revision" : "revisions"} could not be read as a workflow and ${unreadable === 1 ? "is" : "are"} left out.`}
        </p>
      )}
    </div>
    <div className="min-w-0 space-y-3">
      {/* The graph takes the room: a short workflow is drawn up to 1.6x to the card's width, centred (by its margins, so a wide one still scrolls from its start) in a frame at least 280px tall. */}
      <div className="flex min-h-[280px] overflow-auto border bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:22px_22px] p-4">
        <WorkflowGraph graph={step.graph} marks={step.marks} label={`The workflow at revision ${at + 1} of ${n}, as a graph`} minScale={0.5} maxScale={1.6} className="m-auto" />
      </div>
      <div className="space-y-1.5">
        <GraphLegend graph={step.graph} marks={step.marks} />
        <p className="font-mono text-label text-muted-foreground"><span className="font-semibold text-foreground">NEW</span> first appears in this revision · <span className="font-semibold text-foreground">EDITED</span> its prompt, code, inputs or tier changed</p>
      </div>
    </div>
    </div>
    </div>
  );
}
