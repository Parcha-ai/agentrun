// What wakes a run that waits for a run it started: a trigger source of its own, which the server alone makes for a
// team's lead (team-workers.ts ensureTeamWake). The follower that tells the outbound webhook of a run's end and wait tells it too
// (jobs/run-notices.ts, triggers.ts ranNews), and so again after a restart. What the run is told is ids and fixed words,
// never the other run's text: it reads that itself, as a tool's answer.
import { closedSchema, type Source, type TriggerAdapter } from "./trigger-adapter.js";

export const RUN = "run";
/** The label that says which run started a run. */
export const STARTED_BY = "started_by";
export const STARTED_BY_REFUSED = "labels.started_by is written by this server alone, on a run another run started.";
/** A wake for every run this run started, those it starts later too. */
export const ANY_RUN = "any";
export const RUN_ID_PATTERN = "^[A-Za-z0-9_-]{1,128}$";
const RUN_ID = new RegExp(RUN_ID_PATTERN);

export const isWatched = (value: unknown): value is string => typeof value === "string" && RUN_ID.test(value);
/** The run a trigger's source waits on, "any", or undefined for any other source. */
export const watchedRun = (source: unknown): string | undefined => {
  const { kind, run } = (typeof source === "object" && source !== null ? source : {}) as { kind?: unknown; run?: unknown };
  return kind === RUN && isWatched(run) ? run : undefined;
};
export const runSource = (run: string): Source => ({ kind: RUN, run });

/** The line a woken run reads: `status` of an end, or `waits` (the wait's kind, "" when it names none). `capped`: its
 *  row says its spend cap stopped it. The cap has words of its own: it is no question for the one woken. */
export const runNewsLine = (runId: string, status: string, waits?: string, capped = false): string => {
  const news = waits === "budget" || (waits === "" && capped) ? "stopped at its spend cap"
    : waits === undefined ? `ended: ${status}${capped ? ", at its spend cap" : ""}`
    : waits === "question" ? "asks a question" : `waits: ${waits || "for its person"}`;
  return `Run ${runId} ${news}.`;
};

/** The lines of a team's lead for what came to nothing: a start of its, and a message in its team. */
export const NOT_STARTED = "A worker you started did not start: list of the team tool says why.";
export const NOT_DELIVERED = "A message in your team was not delivered: list of the team tool says why.";

/** The source as the registry holds it. It has no shape a body may give (`schemas`), so no trigger of it is made through
 *  the API. */
export const run: TriggerAdapter = {
  id: RUN,
  label: "run wake",
  delivery: "push",
  owner: false,
  describe: "",
  fires: "",
  firedBy: "`run`: a run that a run started ended or waits, told to the one that waits for it with its own wake.",
  schemas: [],
  sent: [closedSchema({
    kind: { const: RUN },
    run: { type: "string", pattern: RUN_ID_PATTERN, description: "The id of the run it waits for, or \"any\" for every run it started. The server alone makes such a source, for a run that leads others." },
  })],
  parse: () => undefined,
  wellFormed: (source) => watchedRun(source) !== undefined,
};
