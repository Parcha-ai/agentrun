import { NO_MESSAGES, runState } from "./runState";
import type { Run } from "./v2";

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

/** How long ago `iso` was, as a person says it: "30 s", "9 min", "3 h", "2 days". */
export function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86_400)} days`;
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

export type Needs = { asking: Run[]; failed: Run[]; live: Run[] };
/** Whether a run asks a person for something: its served `pending` names what it waits on (any kind the server sends
 *  counts but a stop's, none is named here). A run the person stopped (input_required, idle, pending kind stopped) asks
 *  nothing. */
export const asksPerson = (run: Pick<Run, "pending">) => run.pending != null && run.pending.kind !== "stopped";
/** A run that waits for the person's message, never for an answer: input_required and idle, asking nothing (one they
 *  stopped, pending kind stopped, or one whose harness ended its turn on its own, nothing pending). */
export const stoppedRun = (run: Pick<Run, "status" | "state" | "pending">) => run.status === "input_required" && run.state !== "waiting" && !asksPerson(run);
/** Whether an open run needs somebody, as its word says (lib/runState): it asks, or its turn broke off or its model login
 *  is used up and nothing wakes it. Mission Control lists exactly these, and its Needs input tile counts them. */
export const needsPerson = (run: Run) =>
  asksPerson(run) || (run.status === "input_required" && runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run).label === "Needs you");
const SECTIONS = [["asking", "The runs asking a question"], ["failed", "The failed runs"], ["live", "The running runs"]] as const;

/** The strip's three reads, landed apart: each that landed is taken, one that failed keeps the section's last answer,
 *  and `problem` names what could not be read (null when all landed). */
export function mergeNeeds(prev: Needs | null, reads: readonly PromiseSettledResult<Run[]>[]): { needs: Needs; problem: string | null } {
  const needs = { asking: prev?.asking ?? [], failed: prev?.failed ?? [], live: prev?.live ?? [] };
  const problems: string[] = [];
  SECTIONS.forEach(([key, name], i) => {
    const read = reads[i];
    if (read?.status === "fulfilled") needs[key] = read.value;
    else if (read) problems.push(`${name} could not be read: ${read.reason instanceof Error ? read.reason.message : String(read.reason)}`);
  });
  return { needs, problem: problems.length ? problems.join(" · ") : null };
}
