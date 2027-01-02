import { isPersonWaitStatus } from "./run-status";
import { NO_MESSAGES, runState } from "./runState";
import type { FactoryRunPage, Run } from "./v2";
import { wakeOf } from "./wake";

// What Mission Control's "Needs you" strip reads from the runs lists: the choices a question offers, the failures
// grouped by their error, and whether the owner has run anything of their own yet.

/** A question's sentence that asks rather than offers: "Which…?", "Should I…?". Its "or" joins words, not answers. */
const ASKS = /^(which|what|who|whom|whose|where|when|why|how|should|shall|do|does|did|is|are|was|were|can|could|would|will|may|might)\b/i;
const MAX_CHOICE = 40;

/** The answers a question plainly offers, as one-tap choices: the options after its last colon ("…applies: the $5,000
 *  standard or the $25,000 preferred tier?"), or an either-or request ("Approve an exception, or offer store credit
 *  instead?"). An open or yes-or-no question offers none, and neither does one whose options are too long for a button. */
export function choicesOf(question: string): string[] {
  const text = question.trim().replace(/\?+$/, "");
  const colon = text.lastIndexOf(":");
  const sentence = (colon >= 0 ? text.slice(colon + 1) : text.split(/(?<=[.!?])\s+/).at(-1) ?? "").trim();
  if (colon < 0 && ASKS.test(sentence)) return [];
  const parts = sentence.split(/,?\s+or\s+|,\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4 || !/\bor\b/i.test(sentence)) return [];
  const choices = parts.map((p) => p.replace(/^(the|a|an)\s+/i, "").replace(/\s+instead$/i, ""));
  if (choices.some((c) => !c || c.length > MAX_CHOICE)) return [];
  // A phrase reads as a button label, capitalized; a bare token (us-east) is kept as written.
  return choices.map((c) => (/\s/.test(c) ? c[0]!.toUpperCase() + c.slice(1) : c));
}

/** Failures that need a person, grouped by what stopped them: the same error once, with every run it stopped, the most
 *  recent group first. Imported history is never here: it can't be run again. */
export function failureGroups(failed: readonly Run[]): { message: string; runs: Run[] }[] {
  const groups = new Map<string, Run[]>();
  for (const r of failed) {
    if (r.imported_from) continue;
    const message = r.error?.message?.trim() || "The run failed.";
    groups.set(message, [...(groups.get(message) ?? []), r]);
  }
  const at = (r: Run) => Date.parse(r.ended_at ?? r.created_at);
  return [...groups].map(([message, runs]) => ({ message, runs: runs.sort((a, b) => at(b) - at(a)) }))
    .sort((a, b) => at(b.runs[0]!) - at(a.runs[0]!));
}

/** How many failures Needs you lists of `failed` (imported history left out, as failureGroups leaves it): the count
 *  Mission Control's Failed tile shows beside it. */
export const failureCount = (failed: readonly Run[]) => failed.filter((r) => !r.imported_from).length;
/** The window Needs you lists failures over, and Mission Control's Failed tile with it. */
export const FAILED_WINDOW_MS = 86_400_000;

/** Whether the owner has run anything here yet: a recent run not imported, or the analytics' runs started here
 *  (`by_source` "live"). Until then Mission Control shows its start-here panel. */
export function hasOwnRun(recent: readonly Run[], bySource: readonly { source: string; runs: number }[]): boolean {
  return recent.some((r) => !r.imported_from) || bySource.some((g) => g.source === "live" && g.runs > 0);
}

/** How long ago `iso` was, as a person says it: "30 s", "9 min", "3 h", "1 day", "2 days". */
export function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h`;
  const d = Math.floor(s / 86_400);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

/** The start of "Run again", from the run's read (a list's run carries no input): its input as the read serves it, whole,
 *  and its files, with its effort and its spend cap, and its `egress: "none"`, which only narrows (an open egress is a
 *  server token's to ask, so it isn't sent); or why it can't be started again from here: a workflow run starts
 *  from its agent's page, and a run whose read serves no input (withheld, or one the server can't serve exactly as it was
 *  given) has none to send: never an altered one. */
export function rerunBody(run: Run): { body: { input: Record<string, unknown>; file_ids?: string[]; effort?: string; max_cost_usd?: number; egress?: "none" } } | { refusal: string } {
  if (run.kind === "workflow") return { refusal: `"${run.title}" is a workflow run: start it again from its agent's page` };
  if (!run.input) return { refusal: `"${run.title}": its input can't be read back exactly as it was given; start it again from its agent's page` };
  const cap = run.cost?.cap_usd;
  return { body: { input: run.input, ...(run.file_ids?.length ? { file_ids: run.file_ids } : {}), ...(run.effort ? { effort: run.effort } : {}), ...(typeof cap === "number" ? { max_cost_usd: cap } : {}), ...(run.egress === "none" ? { egress: run.egress } : {}) } };
}

/** Calls `read` now, and again `every` ms after each read has settled (landed or failed), never two at once: an older
 *  read can't land after a newer one. The answer stops it; a read in flight then lands into nothing more. */
export function pollSettled(read: () => Promise<unknown>, every: number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => { if (!stopped) void read().catch(() => {}).finally(() => { if (!stopped) timer = setTimeout(next, every); }); };
  next();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Why more may need a person than is listed: a run that would be listed was left out, or else the server has older runs
 *  that weren't read, which may hold none that would be. */
export type Unlisted = "left_out" | "older";
/** `more`: set where not all may be listed. `partial`: a count of the lists may not be all, for that or because the server
 *  couldn't check a run that isn't listed. */
export type Needs = { asking: Run[]; failed: Run[]; live: Run[]; paused: Run[]; more?: Unlisted; partial?: boolean };
/** Whether a run asks a person for something: its served `pending` names what it waits on (any kind the server sends
 *  counts but a stop's, none is named here). A run the person stopped (input_required, idle, pending kind stopped) asks
 *  nothing. */
export const asksPerson = (run: Pick<Run, "pending">) => run.pending != null && run.pending.kind !== "stopped";
/** Whether a run that didn't fail needs somebody, as its word says (lib/runState): it asks, somebody paused it, its turn
 *  broke off or its model login is used up and nothing wakes it, or it completed and missed its wake or waits for a
 *  review. Mission Control lists exactly these, and its Needs input tile counts them. */
export const needsPerson = (run: Run) =>
  asksPerson(run) || ((isPersonWaitStatus(run.status) || run.status === "completed") && runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run).label === "Needs you");

/** The section of Needs you that lists `run`, if any does: a failure within FAILED_WINDOW_MS of `now` that no wake goes on
 *  with, a paused run, or another that needs somebody. Never an imported run. */
function sectionOf(run: Run, now: number): "asking" | "failed" | "paused" | null {
  if (run.imported_from) return null;
  if (run.status === "failed") return !wakeOf(run) && Date.parse(run.ended_at ?? run.created_at) > now - FAILED_WINDOW_MS ? "failed" : null;
  if (!needsPerson(run)) return null;
  return run.status === "paused" ? "paused" : "asking";
}

/** The most rows Needs you lists from the server's `needs_person` scope, and the most pages one round reads for them. */
const NEEDS_MOST = 100;
const NEEDS_PAGES_MOST = 5;

/** A page of GET /v2/runs?scope=needs_person, its runs as every runs list answers them. */
export type NeedsPage = Pick<FactoryRunPage, "next_cursor" | "scope" | "wake_unreadable"> & { runs: Run[] };

/** What a round reads of the scope: the rows Needs you lists, newest start first; whether there may be more; the runs the
 *  server couldn't check (`wake_unreadable`); and, listed or not, every row read, by run id, and every failed run among
 *  them. */
export type Needed = { runs: Run[]; more?: Unlisted; unreadable: string[]; read: Map<string, Run>; failures: string[] };

/** Reads GET /v2/runs?scope=needs_person on by its `next_cursor`, also past a short or an empty page. Every page
 *  of a round asks to leave out the failures from before the same instant, the start of FAILED_WINDOW_MS at `now`: the
 *  server's cursor belongs to it. A server that doesn't know `failed_since` reads past it and lists failures of any age, so
 *  only rows Needs you lists count towards NEEDS_MOST. Null from a server of an earlier build: it refuses the scope (400),
 *  or answers without naming it. */
export async function readNeeded(page: (cursor: string | null, failedSince: string) => Promise<NeedsPage>, now: number): Promise<Needed | null> {
  const failedSince = new Date(now - FAILED_WINDOW_MS).toISOString();
  const runs = new Map<string, Run>(), rows = new Map<string, Run>();
  const unreadable = new Set<string>(), failures = new Set<string>();
  let cursor: string | null = null;
  let over = false;
  for (let i = 0; i < NEEDS_PAGES_MOST; i++) {
    let read: NeedsPage;
    try { read = await page(cursor, failedSince); }
    catch (e) {
      if (i === 0 && (e as { status?: number } | null)?.status === 400) return null;
      throw e;
    }
    if (i === 0 && read.scope !== "needs_person") return null;
    for (const id of read.wake_unreadable ?? []) unreadable.add(id);
    for (const run of read.runs) {
      rows.set(run.run_id, run);
      if (run.status === "failed") failures.add(run.run_id);
      if (runs.has(run.run_id) || !sectionOf(run, now)) continue;
      if (runs.size < NEEDS_MOST) runs.set(run.run_id, run); else over = true;
    }
    cursor = read.next_cursor;
    if (!cursor || over) break;
  }
  return { runs: [...runs.values()], more: over ? "left_out" : cursor ? "older" : undefined, unreadable: [...unreadable], read: rows, failures: [...failures] };
}
const SECTIONS = [["asking", "The runs asking a question"], ["failed", "The failed runs"], ["live", "The running runs"], ["paused", "The paused runs"]] as const;

/** The strip's four reads of a server of an earlier build (`readNeeded`), landed apart: each that landed is taken, one that failed keeps the section's last answer,
 *  and `problem` names what could not be read (null when all landed). */
export function mergeNeeds(prev: Needs | null, reads: readonly PromiseSettledResult<Run[]>[]): { needs: Needs; problem: string | null } {
  const needs = { asking: prev?.asking ?? [], failed: prev?.failed ?? [], live: prev?.live ?? [], paused: prev?.paused ?? [] };
  const problems: string[] = [];
  SECTIONS.forEach(([key, name], i) => {
    const read = reads[i];
    if (read?.status === "fulfilled") needs[key] = read.value;
    else if (read) problems.push(`${name} could not be read: ${read.reason instanceof Error ? read.reason.message : String(read.reason)}`);
  });
  return { needs, problem: problems.length ? problems.join(" · ") : null };
}

const said = (name: string, read: PromiseRejectedResult) => `${name} could not be read: ${read.reason instanceof Error ? read.reason.message : String(read.reason)}`;

/** mergeNeeds for a round that reads the scope. A read that failed keeps the last answer, and so does a run the server
 *  couldn't check. `questions`: where there are more runs than the scope's rows, the runs of status input_required; the
 *  ones asking are listed first. They and the runs kept take their place in the NEEDS_MOST rows before any other. Where
 *  their read failed, a question of the last round stands only as long as the scope says nothing newer of its run: a row
 *  read of it counts instead. */
export function mergeNeeded(prev: Needs | null, needed: PromiseSettledResult<Needed>, questions: PromiseSettledResult<Run[]> | null, live: PromiseSettledResult<Run[]>, now: number): { needs: Needs; problem: string | null } {
  const held = prev ? [...prev.asking, ...prev.failed, ...prev.paused] : [];
  const problems: string[] = [];
  const first = new Set<string>();
  let rows = held, more = prev?.more, partial = prev?.partial ?? false;
  if (needed.status === "rejected") problems.push(said("The runs that need you", needed));
  else {
    const { runs, unreadable } = needed.value;
    const listed = new Set(runs.map((r) => r.run_id));
    const kept = held.filter((r) => !listed.has(r.run_id) && unreadable.includes(r.run_id));
    for (const r of kept) first.add(r.run_id);
    rows = kept.length ? [...runs, ...kept].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)) : runs;
    more = needed.value.more;
    partial = !!more || unreadable.some((id) => !listed.has(id) && !kept.some((r) => r.run_id === id));
  }
  if (questions) {
    if (questions.status === "rejected") problems.push(said("The runs asking a question", questions));
    const read = needed.status === "fulfilled" ? needed.value.read : undefined;
    const asked = questions.status === "fulfilled" ? questions.value
      : held.filter((r) => r.status === "input_required").map((r) => read?.get(r.run_id) ?? r).filter((r) => r.status === "input_required");
    const asking = asked.filter((r) => sectionOf(r, now) === "asking");
    for (const r of asking) first.add(r.run_id);
    rows = [...asking, ...rows.filter((r) => !asking.some((q) => q.run_id === r.run_id))];
  }
  if (live.status === "rejected") problems.push(said("The running runs", live));
  const listable = rows.filter((r) => sectionOf(r, now));
  const room = new Set([...listable.filter((r) => first.has(r.run_id)), ...listable.filter((r) => !first.has(r.run_id))].slice(0, NEEDS_MOST).map((r) => r.run_id));
  if (listable.length > room.size) { more = "left_out"; partial = true; }
  const sections: Record<"asking" | "failed" | "paused", Run[]> = { asking: [], failed: [], paused: [] };
  for (const run of listable) if (room.has(run.run_id)) sections[sectionOf(run, now)!].push(run);
  return { needs: { ...sections, live: live.status === "fulfilled" ? live.value : prev?.live ?? [], more, partial }, problem: problems.length ? problems.join(" · ") : null };
}
