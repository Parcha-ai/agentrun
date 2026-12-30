import { useCallback, useEffect, useRef, useState } from "react";
import { type Client, ClientError } from "./client";
import { pollSettled } from "./needs";
import { appendRuns } from "./idempotency";
import { hasStart, readTeam, type Start, startsOf, tasksOf, teamMoves, teamState, workerName } from "./team";
import { applyPage } from "./timeline";
import type { Run, TimelineRow, Trigger } from "./v2";

const SOON_MS = 4_000, LATER_MS = 15_000, STEPS_MS = 3_000, AGAIN_MS = 5_000;

/** The most of the tiles' reads under way at once. A server takes only a few of one caller's, and the page around the
 *  wall, and what a person does there, need theirs. */
const AT_ONCE = 2;
let underWay = 0;
const waiting: (() => void)[] = [];
/** `read` in its turn among the tiles' reads. */
export async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  if (underWay >= AT_ONCE) await new Promise<void>((go) => { waiting.push(go); });
  else underWay++;
  // The one that ends hands its place to the next.
  try { return await read(); } finally { const next = waiting.shift(); if (next) next(); else underWay--; }
}

/** Reads once, and again only while the read fails for now: a server that was busy just then must not leave a tile empty.
 *  A refusal that stands (no right to read it, or it is gone) is not asked again. */
export function readOnce(read: () => Promise<unknown>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => { void read().catch((e) => { if (!stopped && !(e instanceof ClientError && !e.retryable)) timer = setTimeout(next, AGAIN_MS); }); };
  next();
  return () => { stopped = true; clearTimeout(timer); };
}

export type Team = { workers: Run[]; /** Those that have no run (startsOf). */ starts: Start[]; /** Each worker's task, by its name (tasksOf). */ tasks: ReadonlyMap<string, string>; failed: boolean; reload: () => void };

/** The workers of run `lead`, read again on a clock: often while the lead or one of them is at work, else now and then (a
 *  sleeping one wakes by itself). The archived ones, whose cost is the team's too, and the rows of its starts (each worker's
 *  task, and the starts that have no run) are read when the page opens and each time the lead starts or ends a turn
 *  (`live` changes), those rows for a new worker too, and on the clock only while a start
 *  is under way or the lead works, which may start another. A read that failed keeps the last answer, and says so (`failed`). None is read while
 *  `on` is false: a run that leads nobody costs nothing. */
export function useTeam(v2: Client, lead: string, on: boolean, live: boolean): Team {
  const [listed, setListed] = useState<Run[]>([]);
  const [archived, setArchived] = useState<Run[]>([]);
  const workers = appendRuns(listed, archived);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  const shown = useRef<string[]>([]);
  const soon = live || teamMoves(workers);
  useEffect(() => {
    if (!on) return;
    let mine = true;
    const stop = pollSettled(async () => {
      if (document.hidden) return;
      try {
        const read = await readTeam(v2, lead, false);
        // One that left the list was archived: it stays the team's, so the two lists change together.
        const left = shown.current.some((id) => !read.some((run) => run.run_id === id));
        const put = left ? await readTeam(v2, lead, true) : null;
        if (!mine) return;
        shown.current = read.map((run) => run.run_id);
        setListed(read);
        if (put) setArchived(put);
        setFailed(false);
      } catch { if (mine) setFailed(true); }
    }, soon ? SOON_MS : LATER_MS);
    return () => { mine = false; stop(); };
  }, [lead, on, soon, again]); // eslint-disable-line react-hooks/exhaustive-deps
  const [rows, setRows] = useState<readonly Trigger[] | null>(null);
  // A worker the rows don't know yet: started since they were read, so they are read again, once for each.
  const asked = useRef(new Set<string>());
  const [more, setMore] = useState(0);
  useEffect(() => {
    const strangers = rows ? listed.filter((run) => !asked.current.has(run.run_id) && !hasStart(rows, lead, workerName(run))) : [];
    if (!strangers.length) return;
    for (const run of strangers) asked.current.add(run.run_id);
    setMore((n) => n + 1);
  }, [rows, listed, lead]);
  useEffect(() => {
    if (!on) return;
    let mine = true;
    const stop = readOnce(async () => { const read = await readTeam(v2, lead, true); if (mine) setArchived(read); });
    return () => { mine = false; stop(); };
  }, [lead, on, live]); // eslint-disable-line react-hooks/exhaustive-deps
  const named = new Set(workers.map(workerName));
  const starts = startsOf(rows ?? [], lead).filter((start) => !named.has(start.name));
  // A start ends in a run, which the list shows, or in a refusal, which only its row says.
  const starting = starts.some((start) => start.state === "starting");
  useEffect(() => {
    if (!on) return;
    let mine = true;
    // A hidden page rests its clock; its first read still comes, or its tiles would have no tasks.
    let had = false;
    const read = async () => { if (had && document.hidden) return; const { triggers } = await v2.listTriggers(); had = true; if (mine) setRows(triggers); };
    const stop = starting || live ? pollSettled(read, starting ? SOON_MS : LATER_MS) : readOnce(read);
    return () => { mine = false; stop(); };
  }, [lead, on, live, more, starting, again]); // eslint-disable-line react-hooks/exhaustive-deps
  return { workers, starts, tasks: tasksOf(rows ?? [], lead), failed, reload: useCallback(() => setAgain((n) => n + 1), []) };
}

/** A worker's timeline for its tile: followed by its cursor while it works, read once where it stands, and read on when it
 *  moves. Short reads, never held ones: a browser keeps six connections to a server, and a held read for each worker
 *  would leave none for what a person does. */
export function useSteps(v2: Client, run: Run, on: boolean): TimelineRow[] {
  const [rows, setRows] = useState<TimelineRow[]>([]);
  const held = useRef<{ rows: TimelineRow[]; after?: number }>({ rows: [] });
  const state = teamState(run), follows = state === "working" || state === "starting";
  useEffect(() => {
    if (!on) return;
    const ctl = new AbortController();
    const read = async () => {
      if (follows && document.hidden) return;
      for (;;) {
        const { after } = held.current;
        const page = await inTurn(() => v2.getTimeline(run.run_id, { ...(after === undefined ? {} : { after }), signal: ctl.signal }));
        if (ctl.signal.aborted) return;
        held.current = { rows: applyPage(held.current.rows, page), after: page.next_after };
        setRows(held.current.rows);
        if (!page.has_more) return;
      }
    };
    const stop = follows ? pollSettled(read, STEPS_MS) : readOnce(read);
    return () => { stop(); ctl.abort(); };
  }, [run.run_id, on, follows, run.status, run.ended_at]); // eslint-disable-line react-hooks/exhaustive-deps
  return rows;
}
