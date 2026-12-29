import { useCallback, useEffect, useRef, useState } from "react";
import type { Client } from "./client";
import { pollSettled } from "./needs";
import { appendRuns } from "./idempotency";
import { readTeam, type Start, startsOf, teamMoves, teamState, workerName } from "./team";
import { applyPage } from "./timeline";
import type { Run, TimelineRow } from "./v2";

const SOON_MS = 4_000, LATER_MS = 15_000, STEPS_MS = 3_000;

export type Team = { workers: Run[]; /** Those that have no run (startsOf). */ starts: Start[]; failed: boolean; reload: () => void };

/** The workers of run `lead`, read again on a clock: often while the lead or one of them is at work, else now and then (a
 *  sleeping one wakes by itself). The archived ones, whose cost is the team's too, and the starts that have no run are read
 *  when the page opens and each time the lead starts or ends a turn (`live` changes), never on the clock. A read that failed keeps the last answer, and says so (`failed`). None is read while
 *  `on` is false: a run that leads nobody costs nothing. */
export function useTeam(v2: Client, lead: string, on: boolean, live: boolean): Team {
  const [listed, setListed] = useState<Run[]>([]);
  const [archived, setArchived] = useState<Run[]>([]);
  const workers = appendRuns(listed, archived);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  const soon = live || teamMoves(workers);
  useEffect(() => {
    if (!on) return;
    let mine = true;
    const stop = pollSettled(async () => {
      if (document.hidden) return;
      try {
        const read = await readTeam(v2, lead, false);
        if (mine) { setListed(read); setFailed(false); }
      } catch { if (mine) setFailed(true); }
    }, soon ? SOON_MS : LATER_MS);
    return () => { mine = false; stop(); };
  }, [lead, on, soon, again]); // eslint-disable-line react-hooks/exhaustive-deps
  const [starts, setStarts] = useState<Start[]>([]);
  useEffect(() => {
    if (!on) return;
    let mine = true;
    readTeam(v2, lead, true).then((read) => { if (mine) setArchived(read); }, () => {});
    v2.listTriggers().then((read) => { if (mine) setStarts(startsOf(read.triggers, lead)); }, () => {});
    return () => { mine = false; };
  }, [lead, on, live]); // eslint-disable-line react-hooks/exhaustive-deps
  const named = new Set(workers.map(workerName));
  return { workers, starts: starts.filter((start) => !named.has(start.name)), failed, reload: useCallback(() => setAgain((n) => n + 1), []) };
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
      if (document.hidden) return;
      for (;;) {
        const { after } = held.current;
        const page = await v2.getTimeline(run.run_id, { ...(after === undefined ? {} : { after }), signal: ctl.signal });
        if (ctl.signal.aborted) return;
        held.current = { rows: applyPage(held.current.rows, page), after: page.next_after };
        setRows(held.current.rows);
        if (!page.has_more) return;
      }
    };
    const stop = follows ? pollSettled(read, STEPS_MS) : (void read().catch(() => {}), () => {});
    return () => { stop(); ctl.abort(); };
  }, [run.run_id, on, follows, run.status, run.ended_at]); // eslint-disable-line react-hooks/exhaustive-deps
  return rows;
}
