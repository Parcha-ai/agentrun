import { cliRunOf, cliRunLabel } from "@/lib/cliLearning";
import { Archive, ArchiveRestore, ArrowLeft, Ban, CircleDollarSign, FolderKanban, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { agentHash } from "@/components/AgentPage";
import { LearningChips } from "@/components/LearningChips";
import { RunKind } from "@/components/RunKind";
import { atTurnFigure, capWords, leastCap, RaiseCap, suggestedCap } from "@/components/NeedsYou";
import { ScheduleChip } from "@/components/ScheduleChip";
import { Face } from "@/components/Face";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { ConfirmDialog } from "@/components/ui/dialog";
import { pageToolbarClass } from "@/components/ui/toolbar";
import { cn } from "@/lib/utils";
import { goBack } from "@/lib/back";
import { ManageUsage } from "@/components/ChatGPTSignIn";
import { basisNote, costOfCap, planNoDollars, planOf, runEnded, runLabel, soFar, soFarNote, tokensWords, when, runTitle } from "@/lib/format";
import { agentArchived, NO_MESSAGES, runState, setbackWords, stateWords } from "@/lib/runState";
import type { RaiseAnswer, Run, RunUsage } from "@/lib/v2";
import { modelLabel, runModel } from "@/lib/models";
import { runPlaceWords } from "@/lib/place";
import { isPast, missedWakeOf, missedWords, sleepParts, wakeOf } from "@/lib/wake";
import { backendSdkLabel, backendSdkOf } from "@/lib/backendSdk";

/** `onRaiseCap`: raises the run's spend cap (PATCH /v2/runs/{id}) and reads the run again; offered on a capped agentic
 *  run that has not ended, here and beside a budget pause's banner. */
export type RunActions = { onStop?: () => void; onCancel?: () => void; onArchive?: () => void; onRaiseCap?: (usd: number) => Promise<RaiseAnswer>; onRemoveWake?: (triggerId: string) => void; busy?: "stop" | "cancel" | "archive" | "wake" | null };

/** A run that leads a team, as its header says it: what it said last (`said`) and whether a worker `asks`, both where the
 *  page shows the team (`shown`: a phone's header then leaves the run's facts to the other tabs, so the tiles are seen), and
 *  whether a stop would still end anything of it (`open`): a worker, or the wake of a lead that sleeps and could start more. */
export type LeadsTeam = { said?: string | null; open: boolean; shown?: boolean; asks?: boolean };
/** The run that started this one, as the way back to it, and this one's name in its team. */
export type LedBy = { run_id: string; title: string; name: string };

/** The cost's hover note: how a known cost was reached (a local estimate is not a bill; a reported one is the provider's
 *  or gateway's own figure; nothing priced says so); a cost known so far is not the whole cost. */
const costTitle = (c: Run["cost"], ended: boolean): string | undefined => {
  const known = soFar(c);
  const used = planOf(c);
  const plan = used ? planNoDollars(used) : undefined;
  if (known) return plan ? `${soFarNote(known, { ended })} ${plan}` : soFarNote(known, { ended });
  const basis = c && c.usd !== null ? basisNote(c) : undefined;
  if (basis) return plan ? `${basis}. ${plan}` : basis;
  return plan;
};

/** The tokens' hover note: what each count is. */
const TOKENS_TITLE = "The run's model requests' tokens, as the provider or gateway reported them: input (cached input apart), output, and the prompt cache's reads and writes. An unmetered request reported none.";

/** The run's title bar: back to its agent, the title, its status, what it cost so far, stop versus cancel, and archive.
 *  Stop ends the turn and keeps the run open (it waits for a message); cancel ends the run for good, after a confirm.
 *  Archive hides the run from the runs list and keeps it; the server takes it in any state, as serve's own page offers it. */
/** `raiseBelow`: the page already shows a raise form for this run (a run paused at its cap, under its banner). The header's
 *  Raise the cap button then takes the person to that form instead of opening a second one above it. */
/** `readUsage`: reads the run's cost line by line (GET /v2/runs/{id}/usage), where the header finds the model an agentic run
 *  ran on (runModel): read again as its requests grow, so a run on the host's default model names it too. */
export function RunHeader({ run, agentName, embedded = false, actions = {}, costText, raiseBelow, readUsage, team, ledBy }: { team?: LeadsTeam; ledBy?: LedBy; run: Run; agentName: string; embedded?: boolean; actions?: RunActions; costText?: string; raiseBelow?: () => void; readUsage?: () => Promise<RunUsage> }) {
  // Where it ran, as its start resolved it.
  const sdk = backendSdkOf(run);
  const cli = cliRunOf(run);
  const ranIn = cli ? "your CLI" : sdk ? "your backend" : runPlaceWords(run.place);
  const state = runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run);
  const view = sdk || cli ? { ...state, canStop: false, canCancel: false } : state;
  const [confirming, setConfirming] = useState(false);
  const missed = missedWakeOf(run), next = wakeOf(run);
  // Beside one that was missed, a wake whose time is past as well says nothing more.
  const wake = next && !(missed && isPast(next)) ? next : null;
  // Why it needs somebody, works on nothing yet or takes no more messages, whatever tab is open. What it asks stands in its card.
  const why = view.label === "Needs you" || ["queued", "starting", "cancelled"].includes(view.cause) ? stateWords(run) : setbackWords(run);
  // The wake the question is about: one that woke the run meanwhile, or gave way to the next, takes the question with it.
  const [toRemove, setToRemove] = useState<string | null>(null);
  const archived = !!run.archived_at;
  const archivedAgent = agentArchived(run);
  const stopsTeam = !!team && (view.canStop || team.open);
  const [stopping, setStopping] = useState(false);
  // A capped run that has not ended, agentic or workflow, takes a raise here too, so a working one is raised before it pauses.
  const cap = run.cost?.cap_usd;
  // A run that waits on the person for something other than its cap (its served `pending`: an approval, a question, its
  // browser or computer) is not held by its cap: a raise changes nothing it waits on, so none is offered there.
  const waitsOnOther = !!run.pending && run.pending.kind !== "budget" && run.pending.kind !== "stopped";
  const model = useRunModel(run, readUsage, !sdk && !cli && run.kind !== "workflow", view.final);
  const raisable = !sdk && !cli && !!actions.onRaiseCap && !view.final && typeof cap === "number" && !waitsOnOther;
  const [raising, setRaising] = useState(false);
  const budget = run.pending?.kind === "budget" ? run.pending : null;
  const Title = embedded ? "h2" : "h1";
  const fact = cn("font-mono", team?.shown && "max-sm:hidden");
  const onPlan = !!planOf(run.cost);
  // ChatGPT's usage page is for a ChatGPT plan's run only.
  const chatGPTPlan = onPlan && !["claude_code", "opencode_go"].includes(planOf(run.cost)?.on ?? "");
  return (
    <header>
      {/* The breadcrumb is the page's top bar, so its edge is level with the one under the navigation's logo. Beside
          another page (`embedded`) that page's panel has the way back and names the run, so there is none here. */}
      {!embedded && <nav className={cn(pageToolbarClass, "caps min-w-0 gap-2 px-5 text-label text-muted-foreground md:px-8")} aria-label="Breadcrumb">
        {/* Back where the person came from in the console (the runs list, the agent's page), else to the run's agent or missions. */}
        <button type="button" aria-label="Back" title="Back" onClick={() => goBack(run.mission ? "#/missions" : agentHash(run.agent_id))} className="-m-1.5 shrink-0 p-1.5 hover:text-foreground">
          <ArrowLeft className="size-3.5" aria-hidden />
        </button>
        {ledBy ? <>
          <a href={`#/runs/${encodeURIComponent(ledBy.run_id)}`} title={ledBy.title} className="-my-1 min-w-24 truncate py-1 hover:text-foreground hover:underline">Team: {ledBy.title}</a>
          <span aria-hidden>/</span>
          <span title={ledBy.name} className="min-w-12 truncate normal-case">{ledBy.name}</span>
        </> : run.mission ? <>
          <a href="#/missions" className="-my-1 truncate py-1 hover:text-foreground hover:underline">Missions</a>
          <span aria-hidden>/</span>
          <span className="truncate">{run.mission.title || `Run ${runLabel(run.run_id)}`}</span>
        </> : <>
          <a href={agentHash(run.agent_id)} className="-my-1 truncate py-1 hover:text-foreground hover:underline">{agentName}</a>
          <span aria-hidden>/</span>
          <span className="truncate">Run {runLabel(run.run_id)}</span>
        </>}
      </nav>}
      <div data-title-block className="border-b px-5 py-4 max-sm:py-3 md:px-8">
      {/* On a phone the title's column and the facts' box step aside (display: contents), so the facts and the actions
          share one wrapping row under a two-line title. 640 px and up keep the column and the actions beside it. */}
      <div data-phone-row className="flex flex-col items-start gap-x-6 gap-y-3 max-sm:mt-2 max-sm:flex-row max-sm:flex-wrap max-sm:items-center max-sm:gap-x-3 max-sm:gap-y-2 sm:flex-row sm:flex-wrap">
        {/* The title's column keeps 16rem to itself (sm:basis-64): when the actions would squeeze it below that, they wrap onto
            their own row (a Playground's half page at 1500 px, four actions while the run works). */}
        {team && <Face name={agentName} className="size-10 max-sm:hidden" />}
        <div className="min-w-0 flex-1 self-stretch max-sm:contents sm:basis-64">
          {/* A workflow run's title can be its input as JSON: then the agent's name reads better. */}
          {/* The page's one h1 is this title on the run's own page; beside another page it is a section's heading. */}
          <Title className="line-clamp-2 break-words text-2xl font-semibold leading-tight max-sm:basis-full max-sm:text-lg" title={runTitle(run)}>{run.kind === "workflow" && /^[[{]/.test(run.title.trim()) ? agentName : runTitle(run)}</Title>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-small text-muted-foreground max-sm:contents">
            <StatusBadge run={run} />
            {archivedAgent ? (
              <a href={agentHash(run.agent_id)} title="Opens the agent, where it can be unarchived." className="group inline-flex">
                <Chip tone="muted" className="group-hover:underline">Agent archived</Chip>
              </a>
            ) : archived && <Chip tone="muted">Archived</Chip>}
            {run.approvals === "never" && <Chip tone="warning" title="This run's agent never asks: no call of it waits for you.">Unattended</Chip>}
            <span className={fact}><RunKind run={run} named /> · rev {run.agent_version}{ranIn && ` · ${ranIn}`}</span>
            {model && <span className={fact} data-run-model title={modelLabel(model, null).title}>{modelLabel(model, null).text}</span>}
            {cli && <span className="font-mono">{cliRunLabel(cli.runtime)} · {cli.model ?? "Model not reported"}</span>}
            {sdk && <span className="font-mono">{backendSdkLabel(sdk)} · {run.sdk?.model ?? "Model not reported"}</span>}
            <span className={fact}>{when(run.created_at)}</span>
            {/* A workflow run's cost is its graph's totals (`costText`), the same the totals bar shows. Beside it, the run's
                spend cap when it has one, as the run is read now (a raise reads the run again, so the new cap shows). */}
            {/* A run on the ChatGPT plan says so, with where its usage is managed: ChatGPT's settings, in a new tab. The
                graph's totals are dollars alone, so a workflow on the plan reads its run's cost (tokens, the plan). */}
            {costText !== undefined && !onPlan ? <span className="font-mono" title="The run's decisions and model calls, as the providers priced them">{costOfCap(run.cost, cap, { text: costText })}</span>
              : <span className={fact} title={costTitle(run.cost, runEnded(run.status))}>{costOfCap(run.cost, cap, { ended: runEnded(run.status), queued: run.status === "queued" })}{chatGPTPlan && <> · <ManageUsage /></>}</span>}
            {/* Its model requests' tokens (costbasis/1 `cost.tokens`), beside what they cost. */}
            {tokensWords(run.cost) && <span className={fact} data-run-tokens title={TOKENS_TITLE}>{tokensWords(run.cost)}</span>}
            <LearningChips run={run} link />
            <ScheduleChip run={run} />
            {run.project_id && (
              <a href={`#/projects/${encodeURIComponent(run.project_id)}`} className="inline-flex max-w-full" title={`Project: ${run.project_id}`}>
                <Chip className="max-w-full"><FolderKanban className="size-3 shrink-0" aria-hidden /><span className="truncate">Project: {run.project_id}</span></Chip>
              </a>
            )}
          </div>
          {team?.said && <p className={cn("mt-2 line-clamp-2 max-w-prose break-words text-lead max-sm:mt-0 max-sm:basis-full", team.asks && "max-sm:hidden")} title={team.said}>{team.said}</p>}
          {why && <p data-why className={cn("mt-2 line-clamp-3 break-words text-body max-sm:mt-0 max-sm:basis-full", view.tone === "error" ? "text-destructive-text" : view.tone === "warning" ? "text-warning-text" : "text-muted-foreground")} title={why}>{why}</p>}
          {wake && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-body text-muted-foreground max-sm:mt-0 max-sm:basis-full">
              <p className="min-w-0 break-words">{sleepParts(wake).map((part, i) => (typeof part === "string" ? part
                : <a key={i} href={part.href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">{part.label}</a>))}</p>
              {actions.onRemoveWake && <Button size="xs" onClick={() => setToRemove(wake.trigger_id)} disabled={!!actions.busy}>Remove wake</Button>}
              <ConfirmDialog open={toRemove === wake.trigger_id} title="Remove this wake?" confirm="Remove" onConfirm={() => { setToRemove(null); actions.onRemoveWake?.(wake.trigger_id); }} onCancel={() => setToRemove(null)}>
                The run won't wake itself for this any more. You can still write to it.
              </ConfirmDialog>
            </div>
          )}
          {missed && !why && <p className="mt-2 break-words text-body text-warning-text max-sm:mt-0 max-sm:basis-full">{missedWords(missed)}</p>}
        </div>
        {(view.canStop || stopsTeam || view.canCancel || actions.onArchive || raisable) && (
          <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
            {raisable && (
              <Button size="sm" onClick={raiseBelow ?? (() => setRaising((r) => !r))} aria-expanded={raiseBelow ? undefined : raising} title={`Raise its ${capWords(cap!)} spend cap.`}>
                <CircleDollarSign aria-hidden /> Raise the cap
              </Button>
            )}
            {stopsTeam && <>
              <Button size="sm" onClick={() => setStopping(true)} disabled={!actions.onStop || !!actions.busy}><Square aria-hidden /> {actions.busy === "stop" ? "Stopping" : "Stop team"}</Button>
              <ConfirmDialog open={stopping} title="Stop the whole team?" confirm="Stop team" onConfirm={() => { setStopping(false); actions.onStop?.(); }} onCancel={() => setStopping(false)}>
                The lead and all its workers stop, and none of them wakes by itself any more. You can still write to the lead.
              </ConfirmDialog>
            </>}
            {view.canStop && !stopsTeam && (
              <Button size="sm" onClick={actions.onStop} disabled={!actions.onStop || !!actions.busy} title={run.native ? "Stop this native turn. Start a new run for another task." : "End this turn. The run stays open and waits for your next message."}>
                <Square aria-hidden /> {actions.busy === "stop" ? "Stopping" : "Stop"}
              </Button>
            )}
            {view.canCancel && !confirming && (
              <Button size="sm" variant="destructive" onClick={() => setConfirming(true)} disabled={!actions.onCancel || !!actions.busy} title="End the run for good.">
                <Ban aria-hidden /> {actions.busy === "cancel" ? "Cancelling" : "Cancel run"}
              </Button>
            )}
            {confirming && (
              <span className="flex items-center gap-2 border border-destructive/50 px-2 py-1 text-small" role="alertdialog" aria-label="Cancel this run?">
                <span>Cancel for good?</span>
                <Button size="sm" variant="destructive" onClick={() => { setConfirming(false); actions.onCancel?.(); }}>Yes, cancel</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
              </span>
            )}
            {actions.onArchive && !archivedAgent && (
              <Button size="sm" onClick={actions.onArchive} disabled={!!actions.busy} title={archived ? "Show it in the runs list again." : "Hide it from the runs list. Its history is kept."}>
                {archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />} {actions.busy === "archive" ? (archived ? "Unarchiving" : "Archiving") : archived ? "Unarchive" : "Archive"}
              </Button>
            )}
          </div>
        )}
      </div>
      {raisable && raising && !raiseBelow && (
        <div className="mt-3 max-w-xl">
          {/* Keyed on the pause, as the banner's form is: a new pause (or the first, on a working run) brings its suggestion. */}
          <RaiseCap key={budget ? `${run.run_id}:${budget.at}` : `${run.run_id}:working`} cap={cap!} suggested={suggestedCap(budget)} least={leastCap(budget)} paused={!!budget && !atTurnFigure(budget)} onRaise={actions.onRaiseCap!} />
        </div>
      )}
      </div>
    </header>
  );
}

/** The model `run` ran on (runModel), read with `read` once it has made a request, again each time its count grows and once
 *  more when it ends (`final`); undefined before that, where `on` is false (a workflow's, a CLI's or an SDK's run, which
 *  say theirs elsewhere), and where the read fails. */
function useRunModel(run: Run, read: (() => Promise<RunUsage>) | undefined, on: boolean, final: boolean): string | undefined {
  const [model, setModel] = useState<string>();
  const requests = run.cost?.tokens?.requests ?? 0;
  // The page makes a new `read` at each render: the latest is kept, and only a new run or request count reads again, or
  // the run's end (`final`): a read while it works can find no lines yet, and the end brings no new request.
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    if (!on || !reader.current || requests === 0) return;
    let live = true;
    reader.current().then((usage) => { if (live) setModel(runModel(usage)); }, () => {});
    return () => { live = false; };
  }, [run.run_id, requests, on, final]);
  return on ? model : undefined;
}
