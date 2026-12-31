// What wakes a run that waits for a run it started: a trigger source of its own, which the server alone makes for a
// team's lead (team-workers.ts ensureTeamWake). The follower that tells the outbound webhook of a run's end and wait tells it too
// (jobs/run-notices.ts, triggers.ts ranNews), and so again after a restart. What the run is told is ids and fixed words,
// never the other run's text: it reads that itself, as a tool's answer.
import type { WaitsFor } from "./run-view.js";
import { closedSchema, type Source, type TriggerAdapter } from "./trigger-adapter.js";
import { isObject } from "./validate.js";

export const RUN = "run";
export { STARTED_BY } from "./team-start.js";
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

/** Whether a worker's wait of kind `waits` ("" when it names none) wakes its lead whatever the others do. A turn that broke
 *  off does: the lead can write to the worker. What the worker's person alone can settle does not (an approval, a computer,
 *  its cap, a sign-in, a question its host paused it for, told as it was asked: a stop with a `reason`): that is told once no
 *  other worker is at work (triggers.ts tellTeam). */
export const wakesLead = (waits: string, reason?: string): boolean => {
  if (waits === "question") return true;
  return waits === "stopped" && reason === undefined;
};

/** The line a woken run reads: `status` of an end, or `waits`, the kind of a wait that wakes it (wakesLead). `capped`: its
 *  row says its spend cap stopped it. */
export const runNewsLine = (runId: string, status: string, waits?: string, capped = false): string =>
  `Run ${runId} ${waits === undefined ? `ended: ${status}${capped ? ", at its spend cap" : ""}` : waits === "question" ? "asks a question" : `waits: ${waits}`}.`;
const WAITS_FOR: Readonly<Record<NonNullable<WaitsFor["kind"]>, string>> = {
  approval: "a tool call waits for approval",
  budget: "its spend cap is reached",
  browser: "it handed over its browser",
  computer: "it handed over its computer",
  question: "it asked a question",
  model_key_spent: "its model key is spent",
  model_login: "its model login stopped it",
};
const WAITS = " waits for its person";
/** The line of worker `name` that waits for its person: its name, and this server's own words for what it waits for. */
export const workerWaitsLine = (name: string, kind?: WaitsFor["kind"]): string => `${name}${WAITS}${kind ? `: ${WAITS_FOR[kind]}` : ""}.`;
/** Whether news `line` is one of those (runNewsLine has none). */
export const isWaitsLine = (line: string): boolean => line.includes(WAITS);
/** What news `line` of a wait says once that wait is over. */
export const waitOverLine = (line: string): string => `${line.slice(0, line.lastIndexOf(WAITS))} no longer waits for its person.`;

/** The lines of a team's lead for what came to nothing: a start of its, and a message in its team. */
export const NOT_STARTED = "A worker you started did not start: list of the team tool says why.";
export const NOT_DELIVERED = "A message in your team was not delivered: list of the team tool says why.";

/** One line of a lead's news as a launch hook's host is given it beside the text (HookMessage `news`): a worker's end, its
 *  wait, or a start or message in the team that came to nothing. Ids and this server's own words, never a run's. */
export type RunNews = { readonly run_id: string; readonly ended: string; /** Its spend cap stopped it. */ readonly capped?: true } | { readonly run_id: string; readonly waits: string } | { readonly team: "not_started" | "not_delivered" };
/** Where a firing keeps it, among its attrs. */
const NEWS_ATTR = "_news";
export const newsAttrs = (news: RunNews): Record<string, string> => ({ [NEWS_ATTR]: JSON.stringify(news) });
/** Where the firing of a worker's wait keeps which wait it tells of (triggers.ts waitEvent): its key is another one once the
 *  wake is fired again. */
export const WAIT_ATTR = "_wait";
/** The news the firings of `attrs` were made with, one for each: two starts refused are two. Undefined when one was written before firings kept it: a list
 *  that is there names every line. */
export function newsOf(attrs: readonly unknown[]): RunNews[] | undefined {
  const kept = attrs.map((one) => (isObject(one) && typeof one[NEWS_ATTR] === "string" ? one[NEWS_ATTR] : undefined));
  return kept.length === 0 || kept.includes(undefined) ? undefined : (kept as string[]).map((one) => JSON.parse(one) as RunNews);
}

/** The workers whose news the firings `of` hold, each once, in the order it came: what a team's wake keeps when it ends
 *  with no turn (store FiringChange `workers`). This server alone fires by RUN, so no name comes from outside. */
export function workersIn(of: readonly { readonly by: string; readonly nominalAt: number; readonly at: number; readonly attrs: unknown }[]): { readonly workers?: readonly string[] } {
  const names = [...of].sort((a, b) => a.nominalAt - b.nominalAt || a.at - b.at).flatMap(({ by, attrs }) => (by === RUN && isObject(attrs) && typeof attrs.worker === "string" ? [attrs.worker] : []));
  return names.length ? { workers: [...new Set(names)] } : {};
}

/** The wait of worker `run`, for its person, as a field. One whose kind can't be read waits for `person`. */
export const workerWaitsNews = (run: string, kind?: WaitsFor["kind"]): RunNews => ({ run_id: run, waits: kind ?? "person" });
/** newsOf as the text says it: the workers that wait for their person are `waiting`, as they stand now, whichever of them
 *  woke the lead. Undefined `waiting`: as it was heard. */
export function newsAsTold(attrs: readonly unknown[], waiting?: readonly { readonly run: string; readonly kind?: WaitsFor["kind"] }[]): RunNews[] | undefined {
  const news = newsOf(attrs);
  return news && waiting ? [...news.filter((one) => !("waits" in one) || wakesLead(one.waits)), ...waiting.map(({ run, kind }) => workerWaitsNews(run, kind))] : news;
}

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
