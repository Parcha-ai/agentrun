import type { ObservationRead } from "@/lib/observations";
import { queryPlaygroundHref } from "@/lib/playgroundRoutes";
import { Archive, ArrowUpRight, Flag, History, Play } from "lucide-react";
import { Picker } from "@/components/ui/picker";
import { ProblemCard } from "@/components/Problem";
import { RunKind } from "@/components/RunKind";
import { ScheduleChip } from "@/components/ScheduleChip";
import { ListSkeleton } from "@/components/Skeleton";
import { StatusBadge } from "@/components/StatusBadge";
import { stateWords } from "@/lib/runState";
import { missedWakeOf, missedWords } from "@/lib/wake";
import { Button, buttonVariants } from "@/components/ui/button";
import { Banner } from "@/components/ui/banner";
import type { RunsFilter } from "@/lib/client";
import { workersCount, workersWords } from "@/lib/team";
import { cost, runEnded, when, runTitle } from "@/lib/format";
import { STATUSES } from "@/lib/run-status";
import type { Problem } from "@/lib/problem";
import type { Run, RunStatus } from "@/lib/v2";
import { CodingAgentAction } from "@/components/CodingAgentAction";
import { queryRunsPrompt } from "@/lib/codingAgentPrompts";
import { pageTitleClass, pageToolbarClass } from "@/components/ui/toolbar";
import { cn } from "@/lib/utils";

/** The statuses GET /v2/runs filters by, in the order a run moves through them. */
export const RUN_STATUSES: readonly RunStatus[] = STATUSES;
/** The filter picks by the server's status, which tells apart what one word on a row does not: none of these is that word. */
const STATUS_LABEL: Record<RunStatus, string> = { queued: "Queued", working: "Working", paused: "Paused", input_required: "Asks, or was stopped", completed: "Turn ended", failed: "Failed", cancelled: "Cancelled" };

/** The window's button: its ends in this browser's time, to the minute. */
const runsWindowLabel = ({ from, to }: RunsFilter): string => {
  const at = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return from && to ? `${at(from)} to ${at(to)}` : from ? `Since ${at(from)}` : `Before ${at(to!)}`;
};

/** Every run on the server, newest first, as the hosted console's history table, with the status column it leaves out
 *  at desktop width. A row opens its run. With `onFilter`, a state filter and the archived runs, as the address keeps them.
 *  A read that failed says so in words, with Try again (`onRetry`); a failed Load more keeps the rows above it. */
export function RunsList({ runs, agentName, onOpen, error, onRetry, onMore, loadingMore, filter = {}, onFilter, agentId, observations }: { runs: Run[] | null; agentName: (id: string) => string; onOpen: (id: string) => void; error?: Problem | null; onRetry?: () => void; onMore?: () => void; loadingMore?: boolean; filter?: RunsFilter; onFilter?: (filter: RunsFilter) => void; agentId?: string; observations?: ObservationRead }) {
  const archived = !!filter.archived;
  const narrowed = !!(filter.source || filter.from || filter.to || filter.model);
  const connected = !archived && !filter.status && !agentId ? observations : undefined;
  const sourceAgents = !!connected?.data?.sessions.length;
  const sourceUnknown = !!connected && !connected.data && (connected.loading || !!connected.error);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className={cn(pageToolbarClass, "flex-wrap gap-2 px-5 md:px-6")}>
        <h1 className={cn(pageTitleClass, "mr-auto")}><History className="size-4" aria-hidden />{archived ? "Archived runs" : "Runs"}</h1>
        {onFilter && (
          <>
            <Picker label="Runs in one state" value={filter.status ?? ""} onChange={(v) => onFilter({ ...filter, status: (v || undefined) as RunStatus | undefined })} className="h-control-sm w-48"
              options={[{ value: "", label: "Any state" }, ...RUN_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))]} />
            <Button size="sm" variant={archived ? "primary" : "outline"} aria-pressed={archived} onClick={() => onFilter({ ...filter, archived: !archived })}><Archive aria-hidden /> Archived</Button>
            {filter.source && <Button size="sm" variant="primary" aria-pressed onClick={() => onFilter({ ...filter, source: undefined })}><History aria-hidden /> {filter.source === "live" ? "Made here" : `From ${filter.source}`}</Button>}
            {(filter.from || filter.to) && <Button size="sm" variant="primary" aria-pressed onClick={() => onFilter({ ...filter, from: undefined, to: undefined })}><History aria-hidden /> {runsWindowLabel(filter)}</Button>}
            {filter.model && <Button size="sm" variant="primary" aria-pressed onClick={() => onFilter({ ...filter, model: undefined })}><History aria-hidden /> Used {filter.model}</Button>}
          </>
        )}
        <a href="#/races/new" className={buttonVariants({ variant: "outline", size: "sm" })}><Flag aria-hidden />New race</a>
        <CodingAgentAction label="Ask about runs" prompt={`${queryRunsPrompt(location.origin, agentId)}\nCurrent view: ${filter.status ? `status ${filter.status}` : "all statuses"}; ${archived ? "archived runs" : "non-archived runs"}${filter.source && !agentId ? `; ${filter.source === "live" ? "runs made here" : `runs imported from ${filter.source}`}` : ""}${!agentId && (filter.from || filter.to) ? `; started ${filter.from ? `at or after ${filter.from}` : ""}${filter.from && filter.to ? " and " : ""}${filter.to ? `before ${filter.to}` : ""}` : ""}${filter.model && !agentId ? `; runs that used ${filter.model}` : ""}.`} playgroundHref={queryPlaygroundHref(agentId, filter)} />
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
      {error && !runs ? <ProblemCard problem={error} onRetry={onRetry} className="" />
        : !runs ? <ListSkeleton label="Loading the runs" />
        : !runs.length && (filter.status || archived || narrowed) ? <p className="px-4 py-16 text-center text-body text-muted-foreground">{filter.status || narrowed ? "No run matches." : "No archived runs."}</p>
        : !runs.length && (sourceAgents || sourceUnknown) ? <div className="space-y-3 p-5 md:p-8">
          <h2 className="text-lg font-semibold">No captured runs yet</h2>
          <p className="text-body text-muted-foreground">Continue working with your agents. Completed prompts appear here when they are recorded.</p>
          <a href="#/agents" className="inline-block text-body underline underline-offset-2">Connected agents</a>
        </div>
        : !runs.length ? <div className="p-5 md:p-8"><FirstRun /></div>
        : <RunsTable runs={runs} agentName={agentName} onOpen={onOpen} />}
      {connected?.error && <div className="p-5 md:p-8"><Banner tone="error" actions={<Button size="xs" disabled={connected.loading} onClick={connected.refresh}>Try again</Button>}>Could not refresh connected agents: {connected.error}</Banner></div>}
      {runs && error && <ProblemCard problem={error} className="mt-4" />}
      {runs && onMore && <div className="flex justify-center p-4"><Button type="button" size="sm" onClick={onMore} disabled={loadingMore}>{loadingMore ? "Loading" : "Load more"}</Button></div>}
      </div>
    </div>
  );
}

/** A server with no run yet: what a run is, and the two ways to the first one. The Playground starts a run on an agent
 *  (and says how to make one where there is none); a template makes its agent and runs it. */
function FirstRun() {
  return (
    <section aria-labelledby="first-run" className="border border-primary/50 bg-primary/5 p-5">
      <p className="caps text-label text-primary-text">No runs yet</p>
      <h2 id="first-run" className="mt-2 text-xl font-semibold">Start your first run</h2>
      <p className="mt-1 max-w-prose text-lead text-muted-foreground">A run is one piece of work an agent does: a question answered, a page researched, a file written. Each one is listed here with its state, when it started and what it cost.</p>
      <div className="mt-5 flex flex-wrap gap-2">
        <a href="#/playground" className={buttonVariants({ variant: "solid", size: "lg" })}><Play aria-hidden /> Start a run</a>
        <a href="#/templates" className={buttonVariants({ variant: "outline", size: "lg" })}>Browse templates</a>
      </div>
    </section>
  );
}

function RunsTable({ runs, agentName, onOpen }: { runs: Run[]; agentName: (id: string) => string; onOpen: (id: string) => void }) {
  return (
    <table className="w-full border-collapse text-body">
      <thead className="sticky top-0 z-sticky hidden bg-background md:table-header-group">
        <tr className="caps text-label text-muted-foreground">
          {["Status", "Run", "Agent", "Kind", "Started", "Cost"].map((h) => <th key={h} className="border-b border-r px-4 py-3 text-left font-normal last:border-r-0">{h}</th>)}
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.run_id} className="cursor-pointer border-b hover:bg-accent" onClick={() => onOpen(r.run_id)}>
            <td className="px-3 py-2.5 align-top"><StatusBadge run={r} /></td>
            <td className="px-3 py-2.5 align-top">
              <button type="button" className="flex items-start gap-1 text-left" onClick={(e) => { e.stopPropagation(); onOpen(r.run_id); }}>
                <span className="line-clamp-2">{runTitle(r)}</span><ArrowUpRight className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden />
              </button>
              {workersCount(r) > 0 && <span className="mt-1 block text-small text-muted-foreground">Leads {workersWords(workersCount(r))}</span>}
              {stateWords(r) && <span className={cn("mt-1 line-clamp-2 break-words text-small", r.review ? "text-warning-text" : "text-muted-foreground")}>{stateWords(r)}</span>}
              {missedWakeOf(r) && <span className="mt-1 line-clamp-2 break-words text-small text-warning-text">{missedWords(missedWakeOf(r)!)}</span>}
              {r.trigger && <span className="mt-1 flex"><ScheduleChip run={r} /></span>}
              <span className="mt-1 block font-mono text-label text-muted-foreground md:hidden">{agentName(r.agent_id)} · {when(r.created_at)}</span>
            </td>
            <td className="hidden px-3 py-2.5 align-top md:table-cell">{agentName(r.agent_id)}</td>
            <td className="hidden px-3 py-2.5 align-top font-mono text-small text-muted-foreground md:table-cell"><RunKind run={r} /></td>
            <td className="hidden px-3 py-2.5 align-top font-mono text-small text-muted-foreground md:table-cell">{when(r.created_at)}</td>
            <td className="hidden px-3 py-2.5 align-top font-mono text-small text-muted-foreground md:table-cell">{cost(r.cost, { ended: runEnded(r.status) })}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
