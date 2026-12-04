// A run's timeline, read as what to show in its Slack thread. Pure: it takes the timeline's pages as the server sends
// them (GET /v2/runs/{id}/timeline: upsert rows by id, delete the `drop` ids, a `reset` page replaces every row) and says
// what changed for a person reading the thread:
//   - text: more of the agent's words in this stretch of work (each text row, in `seq` order, joined), to stream;
//   - task: a tool call started or finished, for the stream's task list and the status line;
//   - wait: the run waits on a person (a question, an approval, its spend cap, a stopped turn);
//   - end: the run completed, failed or was cancelled, every row in (`final`).
// A stretch of work ends at a wait or an end; the next one (a reply, a follow-up) streams as a new message. Rows from
// before `since` (a run the bridge picks up after a restart, from the firing that reached it) and rows of a stretch
// already shown are never shown again, so a reconnect or a server restart's `reset` repeats nothing.

/** The fields of a timeline row this reads (TimelineRow). */
export interface Row {
  id: string;
  kind: string;
  seq: number;
  created_at: string;
  text: string | null;
  summary: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  tool_status: string | null;
}

/** The fields of a timeline page this reads (TimelinePage). */
export interface Page {
  status: string;
  reset: boolean;
  rows: readonly Row[];
  drop: readonly string[];
  final: boolean;
  next_after: number;
}

export type Action =
  | { kind: "text"; text: string }
  | { kind: "task"; id: string; title: string; status: "in_progress" | "complete" | "error" }
  | { kind: "wait" }
  /** `streamed`: the stretch's text as streamed; `answer`: its last answer row's text (cut at 2,000 characters). */
  | { kind: "end"; status: "completed" | "failed" | "cancelled"; streamed: string; answer: string | undefined };

const TEXT = new Set(["text_block", "final_answer"]);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const WORKING = new Set(["queued", "working"]);

export class Projection {
  /** The timeline's rows as the server holds them now. */
  readonly #rows = new Map<string, Row>();
  /** Rows created before this (ms) are not shown. */
  readonly #since: number | undefined;
  /** Rows at or below this seq belong to a stretch already shown. */
  #shownSeq = -1;
  /** The text this stretch has streamed (unescaped). */
  #streamed = "";
  /** The tool calls shown, by id, with what was said of each. */
  readonly #tasks = new Map<string, "in_progress" | "complete" | "error">();
  #status: string | undefined;
  #ended = false;
  /** The first page's status is taken as already shown, when it brings nothing new to show. */
  #quiet: boolean;

  /** `since`: rows created before it (ms) are not shown. `quiet`: a run picked up partway (after a restart), whose
   *  first page's wait or end, if that page has nothing after `since`, was shown before. */
  constructor(options: { since?: number; quiet?: boolean } = {}) {
    this.#since = options.since;
    this.#quiet = options.quiet ?? false;
  }

  apply(page: Page): Action[] {
    if (page.reset) this.#rows.clear();
    for (const id of page.drop) this.#rows.delete(id);
    for (const row of page.rows) this.#rows.set(row.id, row);
    const actions: Action[] = [];
    const rows = [...this.#rows.values()]
      .filter((row) => row.seq > this.#shownSeq && (this.#since === undefined || !(Date.parse(row.created_at) < this.#since)))
      .sort((a, b) => a.seq - b.seq);
    if (this.#quiet) {
      this.#quiet = false;
      if (rows.length === 0) {
        this.#status = page.status;
        this.#ended = TERMINAL.has(page.status) && page.final;
        return actions;
      }
    }
    // A follow-up reopens a completed run: its new stretch may end again.
    if (WORKING.has(page.status)) this.#ended = false;
    for (const row of rows) {
      const id = row.tool_use_id;
      if (!id) continue;
      const title = row.tool_name ?? row.summary ?? "a tool";
      if (row.kind === "tool_use" && !this.#tasks.has(id)) {
        this.#tasks.set(id, "in_progress");
        actions.push({ kind: "task", id, title, status: "in_progress" });
      }
      const done = row.kind === "tool_result" || (row.kind === "tool_use" && row.tool_status !== null);
      if (done && this.#tasks.get(id) !== "complete" && this.#tasks.get(id) !== "error") {
        const status = row.tool_status === "failed" ? "error" : "complete";
        this.#tasks.set(id, status);
        actions.push({ kind: "task", id, title, status });
      }
    }
    const text = rows.filter((row) => TEXT.has(row.kind) && row.text).map((row) => row.text!.trim()).filter(Boolean).join("\n\n");
    if (text.length > this.#streamed.length && text.startsWith(this.#streamed)) {
      actions.push({ kind: "text", text: text.slice(this.#streamed.length) });
      this.#streamed = text;
    }
    const answer = rows.filter((row) => row.kind === "final_answer").at(-1)?.text ?? undefined;
    if (page.status === "input_required" && this.#status !== "input_required") {
      actions.push({ kind: "wait" });
      this.#close(rows);
    } else if (TERMINAL.has(page.status) && page.final && !this.#ended) {
      this.#ended = true;
      actions.push({ kind: "end", status: page.status as "completed" | "failed" | "cancelled", streamed: this.#streamed, answer });
      this.#close(rows);
    }
    this.#status = page.status;
    return actions;
  }

  /** The stretch is over: its rows are not shown again. */
  #close(rows: readonly Row[]): void {
    this.#shownSeq = Math.max(this.#shownSeq, ...rows.map((row) => row.seq));
    this.#streamed = "";
  }
}

/** What to add to a stretch that streamed `streamed` so it ends on the run's whole final answer `answer`: nothing when
 *  the stream holds it all; the rest of it when the stream ends on its answer row `row` and the answer goes on past it
 *  (the timeline cuts a row's text at 2,000 characters); else all of it, after a blank line when something came before. */
export function rest(streamed: string, row: string | undefined, answer: string | null | undefined): string {
  const whole = (answer ?? "").trim();
  if (whole === "" || streamed.includes(whole)) return "";
  const shown = (row ?? "").trim();
  if (shown !== "" && whole.startsWith(shown) && streamed.endsWith(shown)) return whole.slice(shown.length);
  return streamed.trim() === "" ? whole : `\n\n${whole}`;
}
