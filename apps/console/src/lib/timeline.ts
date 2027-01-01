import { visibleQuestionPlaces } from "@timeline/question-places";
import type { TimelinePage, TimelineRow } from "./v2";

/** The rows held after one timeline page: a reset replaces them, `drop` removes rows by id, and a row sent again (a
 *  reconnect resumes from its cursor) replaces its older copy instead of appearing twice. Ordered by `seq`. */
export function applyPage(held: TimelineRow[], page: TimelinePage): TimelineRow[] {
  if (page.unchanged && !page.reset && !page.drop.length && !page.rows.length) return held;
  const byId = new Map<string, TimelineRow>();
  if (!page.reset) for (const row of held) byId.set(row.id, row);
  for (const id of page.drop) byId.delete(id);
  for (const row of page.rows) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** Remove the wrapper around a standalone harness diagnostic in a displayed tool result. */
function displayedResult(text: string | null): string | null {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith("<harness>")) return text;
  const lines = trimmed.split("\n");
  if (lines[0].trim() !== "<harness>") return text;
  const end = lines.findIndex((line) => line.trim() === "</harness>");
  return end === lines.length - 1 ? lines.slice(1, end).join("\n").replace(/\r$/, "") : text;
}

/** What a row opens to on the timeline: a call's input, a result's output, or else its own text. */
export const rowDetail = (row: TimelineRow): string | null =>
  (row.kind === "tool_use" ? row.tool_input_preview : row.kind === "tool_result" ? displayedResult(row.tool_result_preview) : row.text) ?? null;
/** A call refused before it ran (the server's `refused` mark: a tool set to deny, a person's deny, a call held for an
 *  approval the run ended without): it never ran, so it never failed. */
export const rowRefused = (row: TimelineRow) => row.refused === true;
/** A call cut off before it ended (the server's `interrupted` mark): no failure of its own. */
export const rowInterrupted = (row: TimelineRow) => row.interrupted === true;
/** Of the cut calls, one that a stop or a cancel of the run cut (the server's `stopped` mark, beside `interrupted`). A
 *  row without it names no cause. */
export const rowStopped = (row: TimelineRow) => row.stopped === true;
/** A row that failed: a call that ran and whose result says it did not do its work, or an error. A refused call is not,
 *  nor one cut off. */
export const rowFailed = (row: TimelineRow) => (row.tool_status === "failed" && !rowRefused(row) && !rowInterrupted(row)) || row.kind === "error";
/** The server's mark of a run paused at its spend cap (a `phase` row it writes with `paused: true`): the run paused,
 *  nothing failed. A request that failed at the cap is an `error` row with no `paused`. */
export const rowPaused = (row: TimelineRow) => row.paused === true;

type AskedQuestion = NonNullable<TimelineRow["questions"]>[number] & { place: number; picked: string[] };

/** One step of a run as a person reads it: a row, and what folds into it. `ms`: how long a tool took (its call to its
 *  result; absent for a media job, whose end is not recorded); `saved`: the file it saved; `times` and `until`: a failure repeated in a row,
 *  how many times and its last; `detail`: what opens under it (a tool's input, then its result); `above`: a question
 *  the page shows above the timeline while the run waits on it, so the step points there instead of saying it again. */
export type Step = { row: TimelineRow; questions?: AskedQuestion[]; ms?: number; saved?: string; times?: number; until?: string; detail?: string | null; above?: boolean };

/** A run's rows told as steps. The server sends a call row, then its result row.
 *  - Each tool's result folds into its call: one step, its outcome without the trailing ": ok", how long it took. A
 *    phase that names the file a call saved folds into the step of the result it follows.
 *  - A question's `ask_person` rows fold away behind its own waiting row (the waiting row's id is its row's, plus
 *    ":waiting"), so an ask with no waiting row (one interrupted) still shows.
 *  - A failure repeated in a row is said once, with how many times: the same message, detail and agent.
 *  - What the server told the model about its computer (`phase: "model_note"`) asks nothing of a person: no step.
 *  - An unpriced tool's "Not metered:" phase row is shown once per tool (at its first row); later rows of the same
 *    tool make no step, without disturbing the row that follows.
 *  - Of the cumulative "cost so far" rows, only the last stays, at the end. */
export function steps(rows: readonly TimelineRow[]): Step[] {
  const results = new Map(rows.filter((r) => r.kind === "tool_result" && r.tool_use_id).map((r) => [r.tool_use_id!, r]));
  const called = new Set(rows.filter((r) => r.kind === "tool_use" && r.tool_use_id).map((r) => r.tool_use_id!));
  // The rows a waiting row stands for: a question's tool rows fold away behind it.
  const waited = new Set(rows.filter((r) => r.kind === "waiting" && r.id.endsWith(":waiting")).map((r) => r.id.slice(0, -":waiting".length)));
  const asked = (r: TimelineRow) => waited.has(r.id) || (r.tool_use_id ? waited.has(results.get(r.tool_use_id)?.id ?? "") : false);
  const lastUsage = rows.findLast((r) => r.kind === "usage");
  const out: Step[] = [];
  // One ask can span several waiting rows. The next user message in that conversation
  // answers the whole group, even when it contains only free text.
  const pending = new Map<number | undefined, Map<number, AskedQuestion>>();
  const byCall = new Map<string, Step>();
  const unmetered = new Set<string>();
  // The step the row before this one belongs to: a phase's saved file goes to the step of the result it follows.
  let before: Step | undefined;
  for (const r of rows) {
    if (r.kind === "usage" || r.phase === "model_note") continue;
    if (r.kind === "phase" && !r.usage && r.tool_name && !r.path && (r.summary ?? "").startsWith("Not metered:")) {
      if (unmetered.has(r.tool_name)) continue;
      unmetered.add(r.tool_name);
    }
    if (r.tool_name === "ask_person" && (r.kind === "tool_use" || r.kind === "tool_result") && asked(r)) { before = undefined; continue; }
    // A result whose call is on the timeline folds into the call's step.
    if (r.kind === "tool_result" && r.tool_use_id && called.has(r.tool_use_id)) { before = byCall.get(r.tool_use_id); continue; }
    const owner = r.tool_use_id ? byCall.get(r.tool_use_id) : before;
    if (r.kind === "phase" && r.path && owner && (owner.row.kind === "tool_result" || owner.row.kind === "tool_use") && !owner.saved) { owner.saved = r.path; continue; }
    const prev = out.at(-1);
    if (r.kind === "error" && prev?.row.kind === "error" && prev.row.summary === r.summary && prev.row.text === r.text && (prev.row.agent_label ?? null) === (r.agent_label ?? null)) {
      prev.times = (prev.times ?? 1) + 1; prev.until = r.timestamp; before = prev; continue;
    }
    let step: Step;
    const result = r.kind === "tool_use" && r.tool_use_id ? results.get(r.tool_use_id) : undefined;
    if (result) {
      const ok = result.tool_status !== "failed";
      const parts = [r.tool_input_preview, rowDetail(result)].filter(Boolean);
      // A result with no status (`tool_status: null`) is a call that has not run yet: one parked for the owner's
      // approval (a finished result is "success" or "failed"). The time to that row is no run of the tool's: no duration.
      const ran = result.tool_status !== null;
      // A media job's call and result both carry its admission time, and no completion time is recorded: no duration
      // (as its trace span has no end). Its `media_job` rides on the call row alone, so the step keeps it.
      const job = r.media_job;
      step = {
        // The call's charge (its usage: a browser call's session time) is the step's, never its result's.
        row: { ...result, id: r.id, seq: r.seq, timestamp: r.timestamp, summary: ok ? (result.summary ?? "").replace(/:\s*ok$/i, "") : result.summary, ...(r.usage ? { usage: r.usage } : {}), ...(job ? { media_job: job } : {}) },
        ...(ran && !job ? { ms: Math.max(0, Date.parse(result.timestamp) - Date.parse(r.timestamp)) } : {}),
        detail: parts.length === 2 ? `${parts[0]}\n\n→ ${parts[1]}` : parts[0] ?? null,
      };
    } else step = { row: r };
    const conversation = r.conversation_id;
    if (r.kind === "waiting" && r.questions?.length) {
      const first = r.first ?? 0;
      const group = (first > 0 && pending.get(conversation)) || new Map<number, AskedQuestion>();
      pending.set(conversation, group);
      const questions = r.questions;
      if (questions.some(q => q.options?.length)) {
        step.questions = visibleQuestionPlaces(questions).map(i => {
          const question: AskedQuestion = { ...questions[i], place: first + i, picked: [] };
          group.set(question.place, question);
          return question;
        });
      }
    } else if (r.kind === "user_message") {
      const group = pending.get(conversation);
      for (const answer of r.answers ?? []) {
        const question = group?.get(answer.question);
        if (question && answer.picked) question.picked = answer.picked;
      }
      pending.delete(conversation);
    }
    out.push(step);
    if (r.kind === "tool_use" && r.tool_use_id) byCall.set(r.tool_use_id, step);
    before = step;
  }
  if (lastUsage) out.push({ row: lastUsage });
  return out;
}
