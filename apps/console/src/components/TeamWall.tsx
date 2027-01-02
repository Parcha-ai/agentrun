import { Ban, CircleAlert, CirclePause, CircleSlash, Loader, MessageCircleQuestion, Moon } from "lucide-react";
import { type FocusEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Face } from "@/components/Face";
import { FactorySession } from "@/components/FactorySession";
import { NeedsAnswer } from "@/components/NeedsTile";
import { archiveWords } from "@/components/NeedsYou";
import { RowTitle } from "@/components/Timeline";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import type { Client } from "@/lib/client";
import { cost, runEnded, when } from "@/lib/format";
import type { MessageCaps } from "@/lib/liveRun";
import { ago } from "@/lib/needs";
import { useStill } from "@/lib/still";
import { handedIn, inOrder, keepPlace, lastWords, plainWords, type Start, STATE_WORDS, stepsOf, taskOf, TEAM_STATES, teamCostWords, teamState, type TeamState, type TileSize, tileSize, withStarts, workerName, workersWords } from "@/lib/team";
import { rowFailed } from "@/lib/timeline";
import { inTurn, readOnce, type Team, useSteps } from "@/lib/useTeam";
import { cn } from "@/lib/utils";
import { listedWords, NO_MESSAGES, runState, stateWords } from "@/lib/runState";
import type { Run, TimelineRow } from "@/lib/v2";

const ICON = { needs_you: MessageCircleQuestion, failed: CircleAlert, not_started: CircleSlash, working: Loader, starting: Loader, between: Moon, asleep: Moon, done: Moon, paused: CirclePause, stopped: Moon, cancelled: Ban } as const;
const TONE: Record<TeamState, string> = { needs_you: "", failed: "text-destructive-text", not_started: "text-destructive-text", working: "text-run-active", starting: "text-run-active", between: "text-muted-foreground", asleep: "text-muted-foreground", done: "text-muted-foreground", paused: "text-warning-text", stopped: "text-muted-foreground", cancelled: "text-muted-foreground" };
/** How many of its last steps a large tile holds: as many of them as it has room for show, the newest at the bottom. */
const LAST_STEPS = 14;

/** The tiles' columns: few workers share the whole pane, many stand side by side. Beside an open worker the wall is
 *  narrower, and moves together. */
function columns(size: TileSize, n: number, beside: boolean, needs: boolean): string {
  if (size === "small") return cn("items-start grid-cols-4 md:grid-cols-6", beside ? "xl:grid-cols-4" : "xl:grid-cols-8");
  if (size === "middle") return cn("grid-cols-2 md:grid-cols-3", beside ? "xl:grid-cols-2" : "2xl:grid-cols-4");
  if (n === 1 || beside) return "grid-cols-1";
  return n === 3 && !needs ? "grid-cols-1 md:grid-cols-2 xl:grid-cols-3" : "grid-cols-1 md:grid-cols-2";
}

/** The team of a run that leads: a tile for each worker, those that need a person first and orange, answered where they
 *  stand. With few workers a tile is large and shows the worker's last steps as they come. A tile opens its worker's own
 *  live view on the right, over the whole page on a narrow one. */
export function TeamWall({ v2, lead, team, caps, agentName, open, onOpen, onChanged }: {
  v2: Client; lead: Run; team: Team; caps: MessageCaps | null; agentName: (id: string) => string;
  /** The worker's run that is open beside the wall. */
  open: string | null; onOpen: (runId: string | null) => void;
  /** Something done here moved the lead's own run. */
  onChanged: () => void;
}) {
  const { workers, starts, tasks, failed, reload } = team;
  const [only, setOnly] = useState<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const byId = new Map(workers.map((run) => [run.run_id, run]));
  // The worker open or written to keeps its place, and no tile changes its size meanwhile.
  const held = useRef<{ order: string[]; size: TileSize }>({ order: [], size: "large" });
  const pinned = [open, writing].filter((id): id is string => id !== null && byId.has(id));
  const states = new Map(workers.map((run) => [run.run_id, teamState(run)]));
  const order = keepPlace(withStarts(inOrder(workers).map((run) => run.run_id), states, starts), held.current.order, pinned);
  const size = pinned.length && held.current.order.length ? held.current.size : tileSize(workers.length + starts.length);
  useEffect(() => { held.current = { order, size }; });
  const words = [...states.values(), ...starts.map((s) => s.state)].map((s) => STATE_WORDS[s]);
  const counts = [...new Set(TEAM_STATES.map((state) => STATE_WORDS[state]))].map((word) => [word, words.filter((w) => w === word).length] as const).filter(([, n]) => n > 0);
  // A word nobody has any more filters nothing.
  const filter = only && counts.some(([word]) => word === only) ? only : null;
  const startOf = new Map(starts.map((start) => [start.id, start]));
  const stateOf = (id: string) => states.get(id) ?? startOf.get(id)!.state;
  const shown = order.filter((id) => !filter || STATE_WORDS[stateOf(id)] === filter || pinned.includes(id));
  const asks = shown.length > 0 && stateOf(shown[0]!) === "needs_you";
  const mayAnswer = caps?.features.messages.answer === true;
  const archivedQuestion = lead.archived_at && lead.pending?.kind === "question";
  const opened = open === null ? undefined : byId.get(open);
  const wall = useRef<HTMLUListElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const still = useStill(pane);
  const close = () => {
    const back = open;
    onOpen(null);
    requestAnimationFrame(() => [...wall.current?.querySelectorAll<HTMLElement>("[data-open-worker]") ?? []].find((b) => b.dataset.openWorker === back)?.focus());
  };
  const field = (e: FocusEvent<HTMLElement>) => (e.target as HTMLElement).closest("input, textarea") ? (e.target as HTMLElement).closest<HTMLElement>("[data-worker]")?.dataset.worker ?? null : null;
  return (
    <div className="flex h-full min-h-0">
      <div ref={pane} data-scroll-pane {...still} className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-auto", opened && "max-xl:invisible")}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 pt-4 text-body md:px-8">
          <div role="group" aria-label="Workers by state" className="flex flex-wrap gap-x-4 gap-y-1">
            <Count n={order.length} word="all" on={!filter} onPress={() => setOnly(null)} />
            {counts.map(([word, n]) => <Count key={word} n={n} word={word.toLowerCase()} on={filter === word} onPress={() => setOnly(word)} />)}
          </div>
          <span className="ml-auto font-mono text-small text-muted-foreground">{teamCostWords([lead, ...workers])} for the team</span>
        </div>
        {failed && <div className="px-5 pt-3 md:px-8"><Banner tone="error" actions={<Button size="xs" onClick={reload}>Try again</Button>}>The team could not be read again. This is how it last stood.</Banner></div>}
        {teamState(lead) === "needs_you" && (
          <section aria-label="The lead needs you" data-still={aim(lead)} className={cn("mx-5 mt-4 p-4 md:mx-8", archivedQuestion ? "border bg-card text-card-foreground" : "bg-primary text-primary-foreground")}>
            <p className="caps mb-2 flex items-center gap-2 text-label"><MessageCircleQuestion className="size-3.5" aria-hidden /> The lead needs you</p>
            <NeedsAnswer v2={v2} run={lead} name="the lead" mayAnswer={mayAnswer}
              answerNotice={archivedQuestion && open !== null ? archiveWords(lead, "answer") : undefined}
              onAnswered={() => { reload(); onChanged(); }} />
          </section>
        )}
        <div className="min-h-0 flex-1 px-5 py-4 md:px-8">
          {order.length === 0 ? (
            <div className="flex flex-col gap-2 border bg-card p-6 text-body text-muted-foreground" data-empty-team>
              <p className="font-semibold text-foreground">
                {teamState(lead) === "working" || teamState(lead) === "starting"
                  ? "Team lead is planning and spinning up specialist agents"
                  : "No specialist agents have started yet"}
              </p>
              <p className="max-w-prose">
                {teamState(lead) === "working" || teamState(lead) === "starting"
                  ? "AgentRun spins up a team with a lead agent and specialist agents. Specialist tiles appear here as they start, and you can steer the mission with the team lead below until the goal is done."
                  : "Write to the team lead below to steer the mission or dispatch specialist agents."}
              </p>
            </div>
          ) : (
            <ul ref={wall} aria-label={workersWords(order.length)} data-size={size}
              onFocus={(e) => { const id = field(e); if (id) setWriting(id); }}
              onBlur={(e) => { if (!(e.relatedTarget as HTMLElement | null)?.closest?.(`[data-worker]`)) setWriting(null); }}
              className={cn("grid gap-3", size === "large" && "min-h-full auto-rows-[minmax(min-content,1fr)]", size === "large" && !opened && shown.length === 3 && asks && "md:grid-rows-[auto_minmax(min-content,1fr)]", columns(size, order.length, !!opened, asks))}>
              {shown.map((id, i) => {
                const run = byId.get(id);
                if (!run) { const start = startOf.get(id)!; return <StartTile key={id} start={start} size={size} agent={agentName(start.agent_id)} />; }
                return <Tile key={id} v2={v2} run={run} task={taskOf(run, tasks)} size={size} agent={agentName(run.agent_id)} open={run.run_id === open} now={now} mayAnswer={mayAnswer}
                  wide={teamState(run) === "needs_you" && !(size === "large" && (shown.length !== 3 || i > 0 || !!opened))} onOpen={() => onOpen(run.run_id)} onAnswered={reload} />;
              })}
            </ul>
          )}
        </div>
      </div>
      {opened && <FactorySession team v2={v2} runId={opened.run_id} caps={caps} agentName={agentName} label={workerName(opened)} onClose={close} onChanged={reload} />}
    </div>
  );
}

/** What a press on a run's tile is for, by name: another question or approval of the same run is another one. */
function aim(run: Run): string {
  const p = teamState(run) === "needs_you" ? run.pending as { id?: string; asked_at?: string; at?: string } | null | undefined : null;
  return `${run.run_id} ${p?.id ?? p?.asked_at ?? p?.at ?? ""}`;
}

const Count = ({ n, word, on, onPress }: { n: number; word: string; on: boolean; onPress: () => void }) => (
  <button type="button" aria-pressed={on} onClick={onPress} className={cn("border-b-2 py-0.5", on ? "border-primary" : "border-transparent text-muted-foreground hover:text-foreground")}><b className="font-semibold text-foreground">{n}</b> {word}</button>
);

const Mark = ({ state, size, className }: { state: TeamState; size: TileSize; className?: string }) => {
  const Icon = ICON[state];
  return (
    <span className={cn("caps inline-flex items-center gap-1 text-micro", className)}>
      <Icon className={cn("size-3", (state === "working" || state === "starting") && "animate-spin [animation-duration:2s]")} aria-hidden />
      <span className={size === "small" ? "sr-only xl:not-sr-only" : undefined}>{STATE_WORDS[state]}</span>
    </span>
  );
};
const FACE: Record<TileSize, string> = { small: "size-6", middle: "size-8", large: "size-10" };

/** A worker without a run: nothing of it can be opened, so its tile says only that it starts, or why it did not. */
function StartTile({ start, size, agent }: { start: Start; size: TileSize; agent: string }) {
  return (
    <li data-start={start.id} data-state={start.state} className={cn("flex min-w-0 flex-col border bg-card", size === "small" ? "gap-2 p-2 md:p-3" : "gap-3 p-4", start.state === "not_started" && "border-destructive/60")}>
      <div className="flex items-start justify-between gap-2"><Face name={start.name} className={cn(FACE[size], "text-muted-foreground")} /><Mark state={start.state} size={size} className={TONE[start.state]} /></div>
      <p className={cn("truncate font-mono font-semibold", size === "small" ? "text-label md:text-small" : "text-lead")} title={start.name}>{start.name}</p>
      {start.why && <p title={start.why} className={cn("break-words text-destructive-text", size === "large" ? "text-lead" : "text-body", size === "small" ? "truncate max-md:hidden" : size === "middle" && "line-clamp-2")}>{start.why}</p>}
      {start.state === "starting" && size !== "small" && <p className="text-body text-muted-foreground">Starting.</p>}
      {size !== "small" && <p className="mt-auto truncate font-mono text-small text-muted-foreground">{agent}</p>}
    </li>
  );
}

function Tile({ v2, run, task, size, agent, open, wide, now, mayAnswer, onOpen, onAnswered }: { v2: Client; run: Run; task: string; size: TileSize; agent: string; open: boolean; wide: boolean; now: number; mayAnswer: boolean; onOpen: () => void; onAnswered: () => void }) {
  const state = teamState(run), name = workerName(run), needs = state === "needs_you";
  // Not all that stands with the failed on the wall went wrong: a used-up model login, a run that escalated and one that
  // couldn't be woken have the warning colour of their badge (lib/runState).
  const amber = state === "failed" && runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run).tone === "warning";
  const tone = amber ? "text-warning-text" : TONE[state];
  const box = useRef<HTMLLIElement>(null);
  const seen = useSeen(box);
  const rows = useSteps(v2, run, seen && size !== "small" && !needs);
  const files = useHandedIn(v2, run, seen && size === "large" && state === "done");
  const about = [agent, cost(run.cost, { ended: runEnded(run.status), queued: run.status === "queued" }), took(run, state, now)].filter(Boolean).join(" · ");
  return (
    <li ref={box} data-worker={run.run_id} data-state={state} data-still={aim(run)}
      className={cn("relative flex min-w-0 flex-col border", size === "small" ? "gap-2 p-2 md:p-3" : "gap-3 p-4",
        needs ? "border-primary bg-primary text-primary-foreground" : cn("bg-card hover:border-border-strong", state === "failed" && (amber ? "border-warning/60" : "border-destructive/60")),
        wide && { small: "col-span-full md:col-span-2", middle: "col-span-2", large: "md:col-span-2" }[size], open && "border-foreground")}>
      <div className="flex items-start justify-between gap-2">
        <Face name={name} className={cn(FACE[size], state === "asleep" && "text-muted-foreground")} />
        <Mark state={state} size={size} className={needs ? undefined : tone} />
      </div>
      <div className="min-w-0">
        {/* The name opens the worker, and its press reaches over the whole tile; what is answered on the tile lies above it. */}
        <button type="button" data-open-worker={run.run_id} aria-expanded={open} onClick={onOpen} className={cn("block max-w-full truncate text-left font-mono font-semibold after:absolute after:inset-0", size === "small" ? "text-label md:text-small" : "text-lead")} title={name}>{name}</button>
        {/* On a phone a question stands before its worker's task, which its own page has. */}
        {size === "large" && <p className={cn("mt-1 line-clamp-3 break-words text-body", needs ? "max-sm:hidden" : "text-muted-foreground")} title={task || undefined}>{plainWords(task)}</p>}
      </div>
      {needs ? <div className="relative min-w-0"><NeedsAnswer v2={v2} run={run} name={name} mayAnswer={mayAnswer} onAnswered={onAnswered} /></div>
        : size === "large" ? <Large run={run} task={task} state={state} tone={tone} rows={rows} files={files} />
        : <p className={cn("break-words text-body", state === "failed" ? tone : "text-muted-foreground", size === "small" ? "truncate max-md:hidden" : "line-clamp-2")}>{line(run, task, state, rows)}</p>}
      {size !== "small" && <p className={cn("mt-auto truncate font-mono text-small", !needs && "text-muted-foreground")} title={`Started ${when(run.created_at)}`}>{about}</p>}
    </li>
  );
}

/** How long ago a worker began, or how long one that is through ran: nothing where its end has no time, as when its
 *  lead stopped it. */
const took = (run: Run, state: TeamState, now: number): string =>
  !["done", "failed", "paused", "stopped", "cancelled"].includes(state) ? ago(run.created_at, now) : run.ended_at ? `ran ${ago(run.created_at, Date.parse(run.ended_at))}` : "";
const newest = (rows: readonly TimelineRow[]) => stepsOf(rows).slice(-LAST_STEPS);

/** A tile's one sentence: why it stands as it does, what it does now, or what it said last. */
function line(run: Run, task: string, state: TeamState, rows: readonly TimelineRow[]): ReactNode {
  if (state === "failed" || state === "asleep" || state === "stopped" || state === "cancelled" || state === "paused" || state === "starting") return listedWords(run) ?? "Stopped.";
  if (state === "between" && stateWords(run)) return stateWords(run);
  if (state === "done" || state === "between") return lastWords(rows, run) ?? plainWords(task);
  const last = newest(rows).at(-1);
  return last ? <RowTitle row={last.row} /> : plainWords(task);
}

/** What a large tile has room for: a worker at work shows its last steps, one asleep until when and why over its last
 *  words, one that is done its last words and the files it wrote. All of it is text: no picture and no page is loaded. */
function Large({ run, task, state, tone, rows, files }: { run: Run; task: string; state: TeamState; tone: string; rows: readonly TimelineRow[]; files: readonly string[] }) {
  if (state === "failed" || state === "stopped" || state === "paused" || state === "cancelled" || state === "starting") return <p className={cn("break-words text-lead", state === "failed" && tone)}>{line(run, task, state, rows)}</p>;
  if (state === "asleep" || state === "done" || state === "between") {
    const said = lastWords(rows, run);
    return <>
      {(state === "asleep" || (state === "between" && stateWords(run))) && <p className="flex gap-2 break-words text-lead"><Moon className="mt-0.5 size-4 shrink-0" aria-hidden />{line(run, task, state, rows)}</p>}
      {said && <div className="relative min-h-24 flex-1 overflow-hidden"><p className={cn("absolute inset-0 overflow-hidden whitespace-pre-line break-words text-lead leading-relaxed", state === "asleep" && "text-muted-foreground")}>{said}</p></div>}
      {files.length > 0 && <p className="truncate font-mono text-small" title={files.join("\n")}>{files.slice(0, 3).join(" · ")}{files.length > 3 && ` · ${files.length - 3} more`}</p>}
    </>;
  }
  const last = newest(rows);
  return (
    <div className="relative min-h-32 flex-1 overflow-hidden" aria-label="Its last steps">
      <ol className="absolute inset-x-0 bottom-0 space-y-1.5">
        {last.map(({ row }, i) => (
          <li key={row.id} className={cn("flex min-w-0 items-baseline gap-2 text-body", i < last.length - 1 ? "text-muted-foreground" : "text-foreground", rowFailed(row) && "text-destructive-text")}>
            <span className={cn("size-1.5 shrink-0", i < last.length - 1 ? "bg-border-strong" : "bg-primary")} aria-hidden />
            <span className="min-w-0 flex-1 truncate"><RowTitle row={row} /></span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Whether the tile has come into view: what stands below the fold is read once somebody scrolls to it. */
function useSeen(box: { readonly current: HTMLElement | null }): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !box.current) return;
    const watch = new IntersectionObserver((hits) => { if (hits.some((hit) => hit.isIntersecting)) setSeen(true); });
    watch.observe(box.current);
    return () => watch.disconnect();
  }, [seen]); // eslint-disable-line react-hooks/exhaustive-deps
  return seen;
}

/** The names of the files a worker that is done wrote, read once for each end. */
function useHandedIn(v2: Client, run: Run, on: boolean): readonly string[] {
  const [files, setFiles] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!on) return;
    let mine = true;
    const stop = readOnce(async () => { const read = await inTurn(() => v2.listFiles(run.run_id)); if (mine) setFiles(handedIn(read.files)); });
    return () => { mine = false; stop(); };
  }, [run.run_id, run.ended_at, on]); // eslint-disable-line react-hooks/exhaustive-deps
  return files;
}
