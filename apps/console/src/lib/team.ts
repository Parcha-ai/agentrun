import type { Client } from "./client";
import { soFar } from "./format";
import { appendRuns } from "./idempotency";
import { asksPerson } from "./needs";
import { type Step, steps } from "./timeline";
import type { Run, RunFile, TimelineRow, Trigger } from "./v2";
import { hiddenFile } from "./viewing";
import { stuckWakeOf, wakeOf } from "./wake";
import { teamOf, workerOf } from "./worker";

// A run that leads others (the tool `team`): who its workers are, how each stands, and what the team cost. Who is whose
// worker is the server's word alone, a run's `team`: the lead's run and the worker's name, only on a run it can prove that
// lead started. The label below narrows a list to a lead's runs and proves nothing: a caller may have written it.
const STARTED_BY = "started_by";

export type TeamState = "needs_you" | "failed" | "not_started" | "working" | "starting" | "between" | "asleep" | "done" | "paused" | "stopped" | "cancelled";
/** The states in the order the wall shows them: what a person can act on first. */
export const TEAM_STATES: readonly TeamState[] = ["needs_you", "failed", "not_started", "paused", "working", "starting", "between", "asleep", "done", "stopped", "cancelled"];
/** The word a person reads for each, as on every run (lib/runState): one that rests may have a wake ahead or none. */
export const STATE_WORDS: Record<TeamState, string> = { needs_you: "Needs you", failed: "Needs you", not_started: "Needs you", working: "Working", starting: "Working", between: "Resting", asleep: "Resting", done: "Resting", paused: "Needs you", stopped: "Resting", cancelled: "Resting" };

export { workerOf };
export const workerName = (run: Run): string => workerOf(run)?.name ?? run.title;

/** How many workers a run started, where the server says so (the run's `team`); 0 for a run that leads nobody. */
export function workersCount(run: Run): number {
  const n = teamOf(run).workers;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}
/** Whether the server explicitly identifies this run as a team lead (including 0 workers before the first specialist spawns). */
export function leadsTeam(run: Run): boolean {
  const n = teamOf(run).workers;
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}
export const workersWords = (n: number) => `${n} ${n === 1 ? "worker" : "workers"}`;

/** Whether a run may lead a team: the server marks it as a lead, or it has used the tool. Only then is its team read. */
export const mayLead = (run: Run, rows: readonly TimelineRow[]): boolean =>
  leadsTeam(run) || (!workerOf(run) && rows.some((r) => r.tool_name != null && /(^|__)team$/.test(r.tool_name)));

export function teamState(run: Run): TeamState {
  if (asksPerson(run) || (run.status === "completed" && run.review)) return "needs_you";
  if (wakeOf(run)) return "asleep";
  if (stuckWakeOf(run)) return "failed";
  if (run.status === "input_required") return run.state === "waiting" ? "needs_you" : run.pending?.kind === "stopped" && (run.pending.broke_off || run.pending.reason) ? "failed" : "stopped";
  if (run.status === "failed") return "failed";
  if (run.status === "cancelled") return "cancelled";
  if (run.status === "paused") return "paused";
  if (run.status === "queued") return "starting";
  if (run.status === "working") return run.kind === "agentic" && run.state === "idle" ? "between" : "working";
  return "done";
}
/** Whether a worker still has something to do by itself, or waits for somebody: what stopping its team would end. */
export const isOpen = (run: Run): boolean => ["needs_you", "working", "starting", "between", "asleep"].includes(teamState(run));
const moving = (run: Run) => ["working", "starting", "between"].includes(teamState(run));
/** How many of a team's workers wait for what a person alone settles, while none is at work or asleep: nothing brings the
 *  lead news then. A question goes to the lead, so it isn't counted. */
export function teamWaits(workers: readonly Run[], starts: readonly Start[] = []): number {
  if (starts.some((s) => s.state === "starting") || workers.some((run) => moving(run) || teamState(run) === "asleep")) return 0;
  return workers.filter(({ status, pending }) => status === "input_required" && !!pending && pending.kind !== "question" && (pending.kind !== "stopped" || !!pending.reason)).length;
}
/** Whether the team may change by itself soon: its page then reads it often. */
export const teamMoves = (workers: readonly Run[]): boolean => workers.some(moving);

/** When a worker came to stand as it does: it asked, it ended, or it started. Never its last step, or the tiles of the
 *  workers at work would change places with every one. */
function changedAt(run: Run): number {
  const p = run.pending as { asked_at?: string; requested_at?: string; at?: string } | null | undefined;
  const at = Date.parse(p?.asked_at ?? p?.requested_at ?? p?.at ?? run.ended_at ?? run.created_at);
  return Number.isFinite(at) ? at : 0;
}

/** The workers as the wall shows them: by state, and inside a state the newest change first. */
export const inOrder = (workers: readonly Run[]): Run[] =>
  [...workers].sort((a, b) => TEAM_STATES.indexOf(teamState(a)) - TEAM_STATES.indexOf(teamState(b)) || changedAt(b) - changedAt(a) || a.run_id.localeCompare(b.run_id));

/** `next`, with each of `pinned` left where `before` had it: the worker somebody has open or is writing to never moves. */
export function keepPlace(next: readonly string[], before: readonly string[], pinned: readonly string[]): string[] {
  const held = [...new Set(pinned)].filter((id) => next.includes(id) && before.includes(id)).sort((a, b) => before.indexOf(a) - before.indexOf(b));
  const out = next.filter((id) => !held.includes(id));
  for (const id of held) out.splice(Math.min(before.indexOf(id), out.length), 0, id);
  return out;
}

/** A worker its lead asked for that has no run: about to start, or refused before it had one. */
export type Start = { id: string; name: string; agent_id: string; state: "starting" | "not_started"; why: string | null };

/** Why a start was turned off, in words for a person: the server's own say how to turn a trigger on again. */
const OFF_WORDS: Record<string, string> = { agent_archived: "Its agent was archived before it could start.", turned_off_by_person: "A person stopped it before it started." };

/** The starts of run `lead` that never became a run, out of the server's triggers: a team's start is a row of its own there,
 *  with its lead and the worker's name in its target, and what refused it in its last firing, or what turned it off. One whose run began is left
 *  out, also where this person may not read that run: it did start. */
export function startsOf(triggers: readonly Trigger[], lead: string): Start[] {
  const out: Start[] = [];
  for (const row of triggers) {
    const { kind, team, agent_id } = row.target as { kind: string; agent_id?: string; team?: { lead?: unknown; name?: unknown } };
    if (kind !== "start_run" || team?.lead !== lead || typeof team.name !== "string" || row.last_run_id !== null) continue;
    const last = row.last_firing as { status?: string; reason?: string | null; error?: { message?: string } | null } | null | undefined;
    const refused = !!last && ["failed", "skipped", "missed"].includes(last.status ?? "");
    const off = row.disabled;
    const before = off?.reason === "team_stopped" ? off.before : undefined;
    const waits = row.next_at !== null || (!refused && (!!last || !off));
    // A stop skips a firing still due with a reason of its own, so what turned the start off first goes before it.
    const why = waits ? null : last?.error?.message ?? OFF_WORDS[before?.reason ?? ""] ?? last?.reason
      ?? OFF_WORDS[off?.reason ?? ""] ?? "It was stopped before it started.";
    out.push({ id: row.id, name: team.name, agent_id: agent_id ?? "", state: waits ? "starting" : "not_started", why });
  }
  return out;
}

/** `order`, the runs' as `inOrder` gives them, with each start put behind the last worker of its state or one before it. */
export function withStarts(order: readonly string[], states: ReadonlyMap<string, TeamState>, starts: readonly Start[]): string[] {
  const out = [...order], rank = (id: string) => TEAM_STATES.indexOf(states.get(id) ?? starts.find((s) => s.id === id)!.state);
  for (const start of starts) {
    const at = out.findIndex((id) => rank(id) > TEAM_STATES.indexOf(start.state));
    out.splice(at < 0 ? out.length : at, 0, start.id);
  }
  return out;
}

export type TileSize = "large" | "middle" | "small";
export const tileSize = (workers: number): TileSize => (workers <= 4 ? "large" : workers <= 12 ? "middle" : "small");

/** What the lead and its workers cost together. One whose cost isn't known in full makes the sum the least it can be. */
export function teamCost(runs: readonly Run[]): { usd: number; atLeast: boolean } {
  let usd = 0, atLeast = false;
  for (const { cost } of runs) {
    const known = soFar(cost);
    if (known) { usd += known.so_far_usd; atLeast = true; }
    else if (typeof cost?.usd === "number" && Number.isFinite(cost.usd)) usd += cost.usd;
    else atLeast = true;
  }
  return { usd, atLeast };
}
export function teamCostWords(runs: readonly Run[]): string {
  const { usd, atLeast } = teamCost(runs);
  const said = usd > 0 && usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
  return atLeast ? (usd > 0 ? `at least ${usd < 0.01 ? "$0.00" : said}` : "Cost unknown") : said;
}

const PAGE = 50, MOST_PAGES = 20;
/** Every worker of run `lead` this reader may read: those on the runs list, or the `archived` ones. */
export async function readTeam(v2: Pick<Client, "listRuns">, lead: string, archived: boolean): Promise<Run[]> {
  let runs: Run[] = [], cursor: string | null = null;
  for (let page = 0; page < MOST_PAGES; page++) {
    const read = await v2.listRuns(PAGE, cursor, { label: `${STARTED_BY}:${lead}`, ...(archived ? { archived } : {}) });
    runs = appendRuns(runs, read.runs);
    cursor = read.next_cursor;
    if (!cursor) break;
  }
  return runs.filter((run) => workerOf(run)?.lead === lead);
}

/** What run `lead` asked each of its workers to do, by the worker's name, out of the rows of its starts (startsOf). A
 *  worker's run has a title that says nothing of its task, and the runs list doesn't carry the task. */
export function tasksOf(triggers: readonly Trigger[], lead: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const { target } of triggers) {
    const { kind, team, input } = target as { kind: string; input?: { content?: unknown }; team?: { lead?: unknown; name?: unknown } };
    if (kind === "start_run" && team?.lead === lead && typeof team.name === "string" && typeof input?.content === "string" && input.content.trim()) out.set(team.name, input.content.trim());
  }
  return out;
}
/** Whether the rows of `lead`'s starts hold one for the worker `name`. */
export const hasStart = (triggers: readonly Trigger[], lead: string, name: string): boolean =>
  triggers.some(({ target }) => { const { team } = target as { team?: { lead?: unknown; name?: unknown } }; return team?.lead === lead && team.name === name; });
export const taskOf = (run: Run, tasks: ReadonlyMap<string, string>): string => tasks.get(workerName(run)) ?? (run.trigger ? "" : run.title);

/** The most of a text a tile cleans: more than it can show. The cut comes first, as the patterns below slow down with the
 *  square of what they are given. */
const MOST_SIGNS = 2_000;
const cut = (text: string) => (text.length > MOST_SIGNS ? `${text.slice(0, MOST_SIGNS)}…` : text);
/** An agent's Markdown as the words alone, for a place that shows a few lines: marks go, a link keeps its words. */
export const plainWords = (text: string): string => cut(text.trim())
  .replace(/^\s*```.*$\n?/gm, "")
  .replace(/^#{1,6}\s+/gm, "")
  .replace(/^\|[\s:|-]+\|[ \t]*$\n?/gm, "")
  .replace(/^\|(.+)\|[ \t]*$/gm, (_, cells: string) => cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" · "))
  .replace(/^(\s*)[-*]\s+/gm, "$1• ")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "$1")
  .replace(/(^|[^*\w])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![*\w])/g, "$1$2")
  .replace(/`([^`\n]+)`/g, "$1")
  .trim();

const MACHINERY = new Set<TimelineRow["kind"]>(["phase", "usage", "user_message"]);
/** A worker's own steps, as its page folds them: what it did and what it said, without its computer's and its cost's. */
export const stepsOf = (rows: readonly TimelineRow[]): Step[] => steps(rows).filter(({ row }) => !MACHINERY.has(row.kind) && !row.parent_tool_use_id && !!(row.summary || row.text));

/** The names of the files a worker hands in: those in its out folder and those at the top of its workspace. Another
 *  folder holds what it was given (inputs) or what it worked on, a repository say. */
export function handedIn(files: readonly RunFile[]): string[] {
  return files.map((f) => f.path).filter((path) => !hiddenFile(path) && (path.startsWith("out/") || !path.includes("/")));
}

/** The newest words an agent wrote for a person: its answer, or what it said between two steps. A sub-agent's aren't its. */
export function lastWords(rows: readonly TimelineRow[], run?: Pick<Run, "result">): string | null {
  const row = rows.findLast((r) => (r.kind === "final_answer" || r.kind === "text_block") && !r.parent_tool_use_id && !!r.text?.trim());
  return plainWords(row?.text ?? run?.result?.final_answer ?? "") || null;
}
