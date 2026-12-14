// The run reads behind dispatch. Scope, purge and access checks stay in the router.
import type { ServerResponse } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import { runComputerRead } from "../computer-held-routes.js";
import { ApiError } from "../errors.js";
import type { KeptAnswers, Sources } from "../kept-answers.js";
import type { LearningMode, Shown } from "../learning.js";
import { learningSpendOf } from "../learning-cost.js";
import { type Receipt, receiptOverStore, type ReceiptView, withLearningCost } from "../learning-receipt.js";
import { logLine } from "../print.js";
import { ExportFailed, restoreIdsOf } from "../run-export.js";
import { labelFilter } from "../run-labels.js";
import { rateOfLimits, runLimitsOf } from "../run-limits.js";
import { isRunStatus, STATUSES } from "../run-status.js";
import type { RunTrace } from "../run-trace.js";
import type { RunUsage } from "../run-usage.js";
import type { RunMoment } from "../run-view.js";
import { utcOf } from "../stats.js";
import type { ListedFilter, Store } from "../store/store.js";
import { billableUsdOf, runCostOverStore, runViewOverStore, type ViewDeps } from "../store-view.js";
import { ID } from "../validate.js";

export type ReadSources = Sources & Required<Pick<ViewDeps, "serverSecrets" | "signIns" | "keyEnv" | "statuses" | "recordings" | "artifactFile">>;

interface RunReadDeps {
  readonly readSources: ReadSources;
  readonly keptAnswers: Pick<KeptAnswers<ReadSources>, "read">;
  readonly ctx: Context;
  readonly learning: LearningMode;
  learningShown(agentId: string, from: ReadSources): Promise<Shown>;
  runReadDepsFor(origin: string, from: ReadSources): ViewDeps;
  needRun(id: string): Promise<RunMoment>;
  graphOf(id: string): Promise<Record<string, unknown>>;
  usageOf(id: string, from?: ReadSources): Promise<RunUsage | undefined>;
  exportView(): string;
  exportBundle(id: string, origin: string, restore: string[]): Promise<{ body: string }>;
  scopedRollouts(url: URL): Promise<Record<string, unknown>>;
  rolloutsOf(id: string, url: URL): Promise<Record<string, unknown>>;
  traceOf(id: string): Promise<RunTrace>;
  readonly log: ((line: string) => void) | undefined;
  send(res: ServerResponse, status: number, body: unknown): void;
  sendJson(res: ServerResponse, status: number, json: Buffer): void;
}

/** A list's `archived`: true lists only what is archived, false (the default) only what is not. */
export function archivedParam(url: URL): boolean {
  const value = url.searchParams.get("archived");
  if (value !== null && value !== "true" && value !== "false") throw new ApiError("bad_request", "archived is true or false");
  return value === "true";
}

/** GET /runs' `source`, once: a source's name (claude-code, codex, ...) keeps the runs imported from it, `live` the runs not imported. */
function sourceParam(url: URL): string | undefined {
  const given = url.searchParams.getAll("source");
  if (given.length === 0) return undefined;
  if (given.length > 1 || !/^[a-z][a-z0-9-]{0,31}$/.test(given[0]!)) throw new ApiError("bad_request", "source is one source's name (claude-code, codex, ...), or live; once");
  return given[0];
}

/** GET /runs' `from` and `to`, each once: ISO instants with a zone (the server reads no time zone of its own), the window
 *  [from, to) of the runs' starts, in ms. Either one alone; a `from` after `to` is 400, one equal to it an empty window. */
function windowParams(url: URL): { startedFrom?: number; startedBefore?: number } {
  const instant = (name: "from" | "to"): number | undefined => {
    const given = url.searchParams.getAll(name);
    if (given.length === 0) return undefined;
    // As the analytics' bounds read (stats.ts utcOf): an RFC 3339 date-time that exists, to the ms.
    const iso = given.length === 1 ? utcOf(given[0]!) : undefined;
    if (iso === undefined) throw new ApiError("bad_request", `${name} is one RFC 3339 date-time with its zone (2026-11-01T00:00:00Z, or an offset such as +01:00), to the millisecond; once`);
    return Date.parse(iso);
  };
  const from = instant("from"), to = instant("to");
  if (from !== undefined && to !== undefined && from > to) throw new ApiError("bad_request", "from is at or before to: the window [from, to) of the runs' starts");
  return { ...(from !== undefined ? { startedFrom: from } : {}), ...(to !== undefined ? { startedBefore: to } : {}) };
}

/** GET /runs' `model`, once: a model as a run's metrics name it, `provider/model`. */
function modelParam(url: URL): string | undefined {
  const given = url.searchParams.getAll("model");
  if (given.length === 0) return undefined;
  if (given.length > 1 || !/^[^\u0000-\u001f\u007f]{1,256}$/.test(given[0]!)) throw new ApiError("bad_request", "model is one model as a run's metrics name it (provider/model); once");
  return given[0];
}

/** GET /runs' own filters: `source`, the window (`from`, `to`) and `model`. */
export function runsOnly(url: URL): Pick<ListedFilter, "source" | "startedFrom" | "startedBefore" | "model"> {
  const source = sourceParam(url), model = modelParam(url);
  return { ...(source !== undefined ? { source } : {}), ...windowParams(url), ...(model !== undefined ? { model } : {}) };
}

export function runListFilters(url: URL, filter: { agent?: string; revision?: string }) {
  const status = url.searchParams.get("status");
  if (status !== null && !isRunStatus(status)) throw new ApiError("bad_request", `status is one of ${STATUSES.join(", ")}`);
  for (const [key, value] of Object.entries(filter)) if (value !== undefined && !ID.test(value)) throw new ApiError("bad_request", `${key} is an id`);
  const archived = archivedParam(url);
  // `label=<key>:<value>`, once: only the runs holding it (run-labels.ts), filtered in the store.
  const labels = labelFilter(url.searchParams.getAll("label"));
  return { status, archived, labels };
}

export function runReadRoutes({
  readSources, keptAnswers, ctx, learning, learningShown, runReadDepsFor, needRun, graphOf,
  usageOf, exportView, exportBundle, scopedRollouts, rolloutsOf, traceOf, log, send, sendJson,
}: RunReadDeps) {
  /** The run read's costs (A8, store-reads/learning.ts runAllInOverStore): `cost.usd` its own spend, the
   *  job's (its compile turn is learning's), null while unknown; what learning spent for it
   *  (`learning_usd`) and the two (`all_in_usd`), with what makes up `learning_usd` (`compile_usd`, `followup_usd`,
   *  `shadow_usd`, `check_usd`, `share_usd`): the figures the agent's cost page gives the run (learn/ledger.ts figuresOf, one formula).
   *  A cost known only as a bound keeps its bound, and all-in is unknown.
   *  `tools_usd`: the part of `usd` its paid tool calls cost (store-view.ts toolsUsdOverStore), read with `usd` at one
   *  moment (store-view.ts runCostOverStore). `billable_usd`: `usd` less its absorbed lines' cost (the infrastructure's,
   *  run-usage.ts absorbedUsdOf), what a caller bills: `usd` itself with none, null only when `usd` is or an absorbed
   *  line's cost is unknown. A bound stays a bound. `atWork`: what the view's own read found absorbed while the run was at
   *  work (store-view.ts runViewOverStore), so a run at work subtracts only time its `usd` holds. */
  const allInViewOf = async (from: Store, runId: string, view: Record<string, unknown>, atWork?: number | null): Promise<Record<string, unknown>> => {
    const cost = (view.cost ?? {}) as { usd?: unknown; upper_bound?: unknown };
    const own = typeof cost.usd === "number" && cost.upper_bound !== true ? cost.usd : null;
    const { all, tools_usd, absorbed_usd } = await runCostOverStore(from, runId, own, atWork);
    if (!all) return {};
    // A bound stays the view's bound. Otherwise usd is the job's (its ledger row's, the same figure the cost series
    // gives): known as it answered even when its compile turn's cost is not; the row's while the run is at work.
    const { learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd } = all;
    const usd = cost.upper_bound === true ? cost.usd : all.usd;
    const billable_usd = billableUsdOf(usd, absorbed_usd);
    // The learning it spent under its own cap and key, split at that cap (learning-cost.ts learningSpendOf): what fit
    // after its job is billable, what went past it absorbed, the server's. The cap bounds the agent's work, never its
    // learning, so a caller bills `billable_usd` and never `absorbed_usd`. A job known only as a bound splits nothing.
    // `bill_usd` takes the job's `billable_usd` at most up to the cap: a cache miss can book the job alone past it.
    // An end whose cost or metrics its runner still reads again (`repair: "pending"`, runner/end-repair.ts) splits nothing
    // yet: what the repair writes may still move it, so its bill is held (null) until the repair lands, never $0.
    const capUsd = typeof (cost as { cap_usd?: unknown }).cap_usd === "number" ? (cost as { cap_usd: number }).cap_usd : null;
    const rate = rateOfLimits(runLimitsOf((cost as { limits?: unknown }).limits))?.(undefined);
    const held = cost.upper_bound === true || (cost as { repair?: unknown }).repair === "pending";
    const learning_spend = learningSpendOf({ capUsd, usd: held ? null : all.usd, billableUsd: billable_usd, ...(rate !== undefined ? { rate } : {}), lines: { compile: compile_usd, followup: followup_usd, check: check_usd, shadow: shadow_usd } });
    // The view's own figure was known (the run's whole cost: its job and its compile turn together), but its end could
    // not split the job's part from learning's (a job request booked after its compile turn read the job's cost, reflect-
    // hook.ts), so `usd` reads null from the job's row: said in `unknown` (costunknown/2: `job_unsplit`), never a bare null.
    const unsplit = cost.upper_bound !== true && own !== null && all.usd === null && (cost as { unknown?: unknown }).unknown === undefined && (cost as { unpriced?: unknown }).unpriced === undefined ? { unknown: "job_unsplit" as const } : {};
    return { cost: { ...cost, ...(cost.upper_bound === true ? {} : { usd: all.usd }), ...unsplit, tools_usd, billable_usd, learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd, learning_spend } };
  };

  /** A run as GET /v2/runs/{run_id} answers it, its links at `origin`. */
  const runRead = async (runId: string, origin: string, from: ReadSources = readSources): Promise<Record<string, unknown> | undefined> => {
    const read = await runViewOverStore(from.store, runId, runReadDepsFor(origin, from));
    if (!read) return undefined;
    const { view, absorbedAtWork, withheld } = read;
    const whole = { ...view, ...(await runComputerRead(from.store, runId, view, { context: ctx })), ...(await allInViewOf(from.store, runId, view, absorbedAtWork)) };
    return { ...whole, learning_receipt: withheld ? null : await learningReceiptOf(runId, whole, from) };
  };
  /** The run read's learning receipt (learning-receipt.ts): what learning did on the run in one line, from the read's own
   *  fields and its records, its learning cost the read's `cost.learning_usd`; workflow names cut as the learning reads
   *  cut them. Null when it has none, and when the agent's learning can't be shown here (learningShown's 403). */
  const learningReceiptOf = async (runId: string, whole: Record<string, unknown>, from: ReadSources): Promise<Receipt | null> => {
    const agentId = typeof whole.agent_id === "string" ? whole.agent_id : undefined;
    if (agentId === undefined) return null;
    try {
      const receipt = await receiptOverStore(from.store, runId, whole as ReceiptView, { learning, shown: () => learningShown(agentId, from) });
      return withLearningCost(receipt, (whole.cost as { learning_usd?: number | null } | undefined)?.learning_usd);
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  };

  async function getRun(res: ServerResponse, id: string, origin: string, ended: boolean) {
    if (ended) {
      return sendJson(res, 200, await keptAnswers.read(id, `run ${origin}`, async (from) => {
        const run = await runRead(id, origin, from);
        if (!run) throw new ApiError("not_found", `no run ${id}`);
        return { body: run, final: run.poll_after_ms === 0 };
      }));
    }
    const run = await runRead(id, origin);
    if (!run) throw new ApiError("not_found", `no run ${id}`);
    return send(res, 200, run);
  }

  async function getRunGraph(res: ServerResponse, id: string) {
    await needRun(id);
    // The workflow run's graph from its journal over the store (run-reads-over-store): an agentic run has none (404),
    // a run whose output is withheld is refused (403), as the route refused it.
    return send(res, 200, await graphOf(id));
  }

  async function getRunUsage(res: ServerResponse, id: string, ended: boolean) {
    // The run's lines from its booking (run-usage.ts), the figures its cost.usd joins: none, with why, while it is at work
    // or where its figure is not its booking's.
    // Names through the run's cut, and a withheld run refused (403), as its trace is.
    if (!ended) {
      // Routing already checked workspace and purge. Check existence before the cut (a missing run has
      // no readable sign-ins). A live run has no end cost to heal, so it needs no view or timeline.
      if (!ID.test(id) || !(await readSources.store.runs.get(id))) throw new ApiError("not_found", `no run ${id}`);
      const usage = await usageOf(id);
      if (!usage) throw new ApiError("not_found", `no run ${id}`);
      return send(res, 200, usage);
    }
    return sendJson(res, 200, await keptAnswers.read(id, "usage", async (from) => {
      // Its view is read too, over the server's own store: a read of an ended run stores a cost its end could not (healStoredCost).
      await needRun(id);
      const usage = await usageOf(id, from);
      // A computer still open is billed up to now: its usage moves with the clock.
      return { body: usage, final: usage !== undefined && usage.reason !== "running" && (usage.computer_intervals ?? []).every((one) => one.ended_at !== null) };
    }));
  }

  async function getRunExport(res: ServerResponse, id: string, url: URL) {
    await needRun(id);
    const restore = restoreIdsOf(url);
    const origin = exportView();
    let bundle: { body: string };
    // Its scrubs run in the export worker (export-pool.ts exportOffLoop), never on this loop: a large run's took 58 s.
    try {
      bundle = await exportBundle(id, origin, restore);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Fails closed: a scrub that failed, a read-back that found a value, or anything else that threw while the
      // bundle was made. Not one byte of it: a 500 with an empty body. The log names why (what threw by its class),
      // never a word of the run. A scrub past its budget is no failure here: 413 export_too_large, an ApiError.
      log?.(logLine("export_failed", { run: id, why: error instanceof ExportFailed ? error.message : (error as Error)?.name ?? "error", level: "error" }));
      res.writeHead(500, { "cache-control": "no-store", "content-length": "0" });
      return void res.end();
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": String(Buffer.byteLength(bundle.body)) });
    return void res.end(bundle.body);
  }

  async function listRollouts(res: ServerResponse, url: URL) {
    // EXPERIMENTAL (rollouts.ts): the pane runs the caller reads, scoped as GET /runs is.
    return send(res, 200, await scopedRollouts(url));
  }

  async function listRunRollouts(res: ServerResponse, id: string, url: URL) {
    await needRun(id);
    // One pane run's pieces from its cursor, cut by the run's one cut, as its timeline is (rollouts.ts).
    return send(res, 200, await rolloutsOf(id, url));
  }

  async function getRunTrace(res: ServerResponse, id: string) {
    await needRun(id);
    // The run's spans over its served Timeline rows and its journal (run-trace.ts): cut by the run's one cut, as its
    // Timeline is; a run withheld is refused (403), as its graph is.
    return send(res, 200, await traceOf(id));
  }

  return { runRead, getRun, getRunGraph, getRunUsage, getRunExport, listRollouts, listRunRollouts, getRunTrace };
}
