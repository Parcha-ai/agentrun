// A run's timeline, read as what to show in its Slack thread. Pure: it takes the timeline's pages as the server sends
// them (GET /v2/runs/{id}/timeline: upsert rows by id, delete the `drop` ids, a `reset` page replaces every row) and says
// what changed for a person reading the thread:
//   - text: more of the agent's words in this stretch of work (each text row, in `seq` order, joined), to stream;
//   - task: a tool call started or finished, for the stream's task list and the status line;
//   - wait: the run waits on a person (a question, an approval, its spend cap, a stopped turn);
//   - end: the run completed, failed or was cancelled, every row in (`final`).
// A stretch of work is the rows since the last wait or end shown; it ends at a wait or an end, read off a page that holds
// every row (`has_more` false), and the next one (a reply, a follow-up) streams as a new message. A wait or an end is
// shown only for a stretch that has rows: read again, a shown one has none left, while a reply or a follow-up brings its
// own, so its wait or end shows even when no page between said the run was working. Rows from before `since` (a run the
// bridge picks up after a restart, from the firing that reached it) and rows of a stretch already shown are never shown
// again, so a reconnect or a server restart's `reset` repeats nothing. A shown row is known by its id: a server restart
// numbers the timeline from 0 again, so a reset places the shown boundary at the shown rows' new seqs, and a reply's rows
// under the old numbers still show.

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
  /** More rows wait past this page (the server sends at most 500 a page). */
  has_more: boolean;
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
/** The server's bookkeeping rows, not the run's work: the cost row, rewritten and moved last as the run goes and once it
 *  ends, and the learning row, written when its learning ends. Neither starts a stretch. */
const BOOKKEEPING = new Set(["usage", "learning"]);

export class Projection {
  /** The timeline's rows as the server holds them now. */
  readonly #rows = new Map<string, Row>();
  /** Rows created before this (ms) are not shown. */
  readonly #since: number | undefined;
  /** The rows of every stretch already shown, by id: the server keeps a row's id across its restarts, not its seq. */
  readonly #shown = new Set<string>();
  /** Rows at or below this seq belong to a stretch already shown, in the timeline's numbering now: a reset (a server
   *  restart numbers its rows from 0) sets it again from the shown rows it holds. */
  #shownSeq = -1;
  /** The text this stretch has streamed (unescaped). */
  #streamed = "";
  /** Each text row of this stretch, by id, as it was streamed. */
  readonly #sent = new Map<string, string>();
  /** The tool calls shown, by id, with what was said of each. */
  readonly #tasks = new Map<string, "in_progress" | "complete" | "error">();

  /** `since`: rows created before it (ms) are not shown (a run picked up partway, after a restart: what it showed before
   *  that is not shown again). */
  constructor(options: { since?: number } = {}) {
    this.#since = options.since;
  }

  apply(page: Page): Action[] {
    if (page.reset) this.#rows.clear();
    for (const id of page.drop) this.#rows.delete(id);
    for (const row of page.rows) this.#rows.set(row.id, row);
    if (page.reset) this.#shownSeq = Math.max(-1, ...[...this.#rows.values()].filter((row) => this.#shown.has(row.id)).map((row) => row.seq));
    const actions: Action[] = [];
    // This stretch's rows, in order.
    const rows = [...this.#rows.values()]
      .filter((row) => !BOOKKEEPING.has(row.kind) && row.seq > this.#shownSeq && !this.#shown.has(row.id) && (this.#since === undefined || !(Date.parse(row.created_at) < this.#since)))
      .sort((a, b) => a.seq - b.seq);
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
        // A result with no status is a call the run closed without an outcome (it ended, or was stopped, mid-call): not
        // done, so not complete. Slack's task list has no "interrupted", and error is the nearest.
        const status = row.tool_status === "failed" || (row.kind === "tool_result" && row.tool_status === null) ? "error" : "complete";
        this.#tasks.set(id, status);
        actions.push({ kind: "task", id, title, status });
      }
    }
    // Each text row as streamed: one cut after it streamed whole (a long answer row turned into a capped text block when
    // the turn goes on) counts as what was streamed, so the rows after it still stream.
    const parts = rows
      .filter((row) => TEXT.has(row.kind) && row.text)
      .map((row) => {
        const now = row.text!.trim();
        const sent = this.#sent.get(row.id);
        return { id: row.id, text: sent !== undefined && sent.startsWith(now) ? sent : now };
      })
      .filter((part) => part.text);
    const text = parts.map((part) => part.text).join("\n\n");
    if (text.startsWith(this.#streamed)) {
      if (text.length > this.#streamed.length) actions.push({ kind: "text", text: text.slice(this.#streamed.length) });
      this.#streamed = text;
      for (const part of parts) this.#sent.set(part.id, part.text);
    }
    if (rows.length === 0 || page.has_more) return actions;
    if (page.status === "input_required") {
      actions.push({ kind: "wait" });
      this.#close(rows);
    } else if (TERMINAL.has(page.status) && page.final) {
      const answer = rows.filter((row) => row.kind === "final_answer").at(-1)?.text ?? undefined;
      actions.push({ kind: "end", status: page.status as "completed" | "failed" | "cancelled", streamed: this.#streamed, answer });
      this.#close(rows);
    }
    return actions;
  }

  /** The stretch is over: its rows are not shown again. */
  #close(rows: readonly Row[]): void {
    this.#shownSeq = Math.max(this.#shownSeq, ...rows.map((row) => row.seq));
    for (const row of rows) this.#shown.add(row.id);
    this.#streamed = "";
    this.#sent.clear();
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
