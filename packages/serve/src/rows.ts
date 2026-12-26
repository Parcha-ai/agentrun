// A run's timeline as /v2 serves it: every row the run shows now, numbered by change, so `after=N` answers the rows
// changed after change N and the ids dropped after it.
//
// Rows come in whole (the reducer's rows of a live run, or a released store's rows) and are diffed against what was
// served. A row keeps the seq it was first served with while the rows keep their order; a row id that comes back after a
// drop is served under a new id, so one id never names two seqs. A row the rows now hold after one served later than it
// moves after that one (a new seq, as a change), so a live log and a fresh read of the same rows agree. The usage row is
// the run's running total, its time the latest entry's, so it is always the last row, and moves to the end (a new seq,
// as a change) when a row is served after it.
import { createHash, randomInt } from "node:crypto";
import type { TimelineEvent } from "./timeline/index.js";

export type Row = TimelineEvent & { seq: number };

let latest = 0;

/** How many marks a change number can carry. */
const MARKS = 4096;

/** One server's change numbers. Each is a count times MARKS plus the server's mark, and starts at the server's start time in
 *  microseconds: they increase strictly across its runs, and a cursor another server on the store handed out, whose numbers
 *  name other changes, is told by its mark (ours) however the two servers' numbers overlap. They stay in microseconds since
 *  1970 because a client may keep its own bits above them: below 2 ** 51 until 2041. */
export class ChangeClock {
  private count = Math.max(Math.floor((Date.now() * 1000) / MARKS), latest + 1);
  constructor(private readonly mark = randomInt(MARKS)) {}
  next(): number {
    latest = Math.max(latest, ++this.count);
    return this.current;
  }
  /** Whether this server handed out `cursor`, as far as its mark says. */
  ours(cursor: number): boolean {
    return cursor % MARKS === this.mark;
  }
  get current(): number {
    return this.count * MARKS + this.mark;
  }
}

export type Page = { reset: boolean; rows: Row[]; drop: string[]; next_after: number; unchanged: boolean; has_more: boolean };

/** `text` is the digest of the row as served, its seq and id left out (SEQ_FREE), and `bytes` that row's length: a slot
 *  never keeps a second copy of the row's words, which for a run's whole answer can be megabytes. */
type Slot = { id: string; source: string; seq: number; row: Row; change: number; dropped: boolean; text: string; bytes: number };

const SEQ_FREE = (row: TimelineEvent): { text: string; bytes: number } => {
  const json = JSON.stringify({ ...row, seq: undefined, id: undefined });
  return { text: createHash("sha256").update(json).digest("base64"), bytes: json.length };
};

/** Give socket and timer callbacks a turn between batches of expensive, independent row work.
 *  A long pass also yields at its end so its last batch does not run into the synchronous publish. */
export async function visitRows(rows: readonly TimelineEvent[], visit: (row: TimelineEvent) => void): Promise<void> {
  const started = performance.now();
  let from = started;
  for (const row of rows) {
    visit(row);
    if (performance.now() - from >= 8) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      from = performance.now();
    }
  }
  if (from !== started) await new Promise<void>((resolve) => setImmediate(resolve));
}

export class RowLog {
  private readonly slots = new Map<string, Slot>();
  private readonly uses = new Map<string, number>();
  private seq = 0;
  /** This log's first change number: a cursor below it came from before this log was made (before this process, or from
   *  a log of the same run its reader let go, rows-cache bound), so it answers every row with `reset`. */
  readonly base: number;
  /** The last change of this run: rows, drops and its status. */
  last: number;
  private stateChange: number;
  private state = "";
  private readonly waiters = new Set<() => void>();

  constructor(private readonly clock: ChangeClock) {
    this.base = clock.next();
    this.last = this.base;
    this.stateChange = this.base;
  }

  /** About how many characters the rows this log keeps hold, dropped ones too: what keeping it costs. */
  bytes = 0;

  private next(): number {
    return this.clock.next();
  }

  /** Hash before taking a shared log. Only the returned function touches it, synchronously, so another
   *  poll can never page a half-applied diff. Callers of sync outside the polling path still hash inline. */
  static async prepare(rows: readonly TimelineEvent[], fresh = false) {
    const hashes = new Map<TimelineEvent, ReturnType<typeof SEQ_FREE>>();
    // On a first poll, copying every row into its slot can cost as much as hashing it. Prepare those copies
    // in the same batches. The log can change while we yield, so only its first sync can take them.
    let initial: Row[] | undefined = fresh ? [] : undefined;
    await visitRows(rows, (row) => {
      hashes.set(row, SEQ_FREE(row));
      initial?.push({ ...row, seq: initial.length });
    });
    return { rows, apply: (log: RowLog) => {
      const copies = initial;
      initial = undefined;
      return log.apply(rows, (row) => hashes.get(row)!, undefined, log.seq === 0 ? copies : undefined);
    } };
  }

  /** Make the served rows equal `rows`, in their order: new ids are added after every row served so far, changed ones
   *  keep their seq, and ids no longer there are dropped, except those `keep` says stay (a row a committed entry made: the
   *  timeline only grows). A row that now comes after a row served later than it moves after it (a new seq, as a change),
   *  so this log reads as a fresh one synced from the same rows: the learning row, which the view adds after every row of
   *  the run, moves after a feedback round's rows or a follow-up's. Returns whether anything changed. */
  sync(rows: readonly TimelineEvent[], keep?: (id: string) => boolean): boolean {
    return this.apply(rows, SEQ_FREE, keep);
  }

  private apply(rows: readonly TimelineEvent[], digest: typeof SEQ_FREE, keep?: (id: string) => boolean, initial?: readonly Row[]): boolean {
    let changed = false;
    const present = new Set<string>();
    // The latest seq of the rows so far, the usage row's left out (it goes last below).
    let latest = -1;
    for (const row of rows) {
      present.add(row.id);
      const { text, bytes } = digest(row);
      const slot = this.slots.get(row.id);
      if (slot && !slot.dropped) {
        const behind = row.kind !== "usage" && slot.seq < latest;
        if (behind) slot.seq = this.seq++;
        if (row.kind !== "usage") latest = Math.max(latest, slot.seq);
        if (slot.text === text && !behind) continue;
        slot.text = text;
        this.bytes += bytes - slot.bytes;
        slot.bytes = bytes;
        slot.row = { ...row, id: slot.id, seq: slot.seq };
        slot.change = this.next();
        changed = true;
        continue;
      }
      const use = (this.uses.get(row.id) ?? 0) + 1;
      this.uses.set(row.id, use);
      const id = use === 1 ? row.id : `${row.id}~${use}`;
      if (slot) this.slots.set(`${row.id}\0${slot.change}`, slot);
      const seq = this.seq++;
      if (row.kind !== "usage") latest = seq;
      this.bytes += bytes;
      // A repeated id can put the sequence behind the input position.
      const copy = initial?.[seq];
      this.slots.set(row.id, { id, source: row.id, seq, row: copy?.id === id ? copy : { ...row, id, seq }, change: this.next(), dropped: false, text, bytes });
      changed = true;
    }
    for (const [key, slot] of this.slots) {
      if (slot.dropped || key !== slot.source || present.has(slot.source) || keep?.(slot.source)) continue;
      slot.dropped = true;
      slot.change = this.next();
      changed = true;
    }
    // The usage row stays last: one served after it moves it to the end.
    const shown = [...this.slots.values()].filter((s) => !s.dropped);
    const usage = shown.find((s) => s.row.kind === "usage");
    if (usage && shown.some((s) => s.seq > usage.seq)) {
      usage.seq = this.seq++;
      usage.row = { ...usage.row, seq: usage.seq };
      usage.change = this.next();
      changed = true;
    }
    if (changed) this.touch();
    return changed;
  }

  /** The run's status and state, as one more change when they move. */
  setState(value: string): boolean {
    if (value === this.state) return false;
    this.state = value;
    this.stateChange = this.next();
    this.touch();
    return true;
  }

  rows(): Row[] {
    return [...this.slots.values()].filter((s) => !s.dropped).map((s) => s.row).sort((a, b) => a.seq - b.seq);
  }

  /** The changes after `after`, at most `limit` rows. A cursor from before this log (this.base), from another server,
   *  ahead of this run, or 0 answers every row with `reset`. */
  page(after: number, limit: number): Page {
    return this.pages(after, limit, 1)[0]!;
  }

  /** page(after, limit) and up to `most` pages in all: each one after it as page() would answer it, asked with the
   *  next_after of the one before. All are cut at once, so they are of one state of the log, its rows sorted once. */
  pages(after: number, limit: number, most: number): Page[] {
    const reset = after <= 0 || after < this.base || after > this.last || !this.clock.ours(after);
    const slots = [...this.slots.values()];
    const changed = slots.filter((s) => !s.dropped && (reset || s.change > after)).sort((a, b) => a.change - b.change);
    const pages: Page[] = [];
    let from = after;
    for (let at = 0; pages.length < most; at += limit) {
      const has_more = changed.length > at + limit;
      const taken = changed.slice(at, at + limit);
      const upto = has_more ? taken.at(-1)!.change : this.last;
      // Every row is in a reset answer, whichever were dropped: only the first page of these can be one.
      const drop = reset && at === 0 ? [] : slots.filter((s) => s.dropped && s.change > from && s.change <= upto).map((s) => s.id);
      const rows = taken.map((s) => s.row).sort((a, b) => a.seq - b.seq);
      const unchanged = !reset && rows.length === 0 && drop.length === 0 && this.stateChange <= from;
      pages.push({ reset: reset && at === 0, rows, drop, next_after: upto, unchanged, has_more });
      if (!has_more) break;
      from = upto;
    }
    return pages;
  }

  /** Resolves on the next change, or after `ms`. */
  changed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => (clearTimeout(timer), this.waiters.delete(done), resolve());
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private touch(): void {
    this.last = this.clock.current;
    for (const wake of [...this.waiters]) wake();
  }
}
