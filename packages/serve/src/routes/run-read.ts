// The run reads behind dispatch. Scope, purge and access checks stay in the router.
import type { ServerResponse } from "node:http";
import { keptRead } from "../workspace/keep-computer.js";
import { send, sendJson } from "../http-reply.js";
import type { Context } from "@earendil-works/chord/context";
import { waitingForRunner } from "../capacity.js";
import { runComputerRead } from "../computer-held-routes.js";
import { EndedBuildSteps } from "../ended-builds.js";
import { ApiError } from "../errors.js";
import type { Asker, KeptAnswers, Sources } from "../kept-answers.js";
import type { LearningMode, Shown } from "../learning.js";
import { learningSpendOf } from "../learning-cost.js";
import { type Receipt, receiptOverStore, type ReceiptView, withLearningCost } from "../learning-receipt.js";
import { logLine } from "../print.js";
import { purgedRun } from "../purged-workflow.js";
import { ExportFailed, restoreIdsOf } from "../run-export.js";
import { runRecordings } from "../run-recordings-read.js";
import { rateOfLimits, runLimitsOf } from "../run-limits.js";
import type { RunChanges } from "../run-changes.js";
import type { RunTrace } from "../run-trace.js";
import type { CostWords } from "../runner/metrics.js";
import type { RunUsage } from "../run-usage.js";
import type { RunMoment } from "../run-view.js";
import { StoreLaunchMissing, type Store } from "../store/store.js";
import { UsageCutUnavailable } from "../store/usage-snapshots.js";
import { turnBudget, usageUnavailable } from "../turn-budget.js";
import { privateBudget } from "../turn-limits.js";
import { hostScopeOf, type HostScope } from "../run-launch.js";
import { type CheckedReceipts, billableOfRead, runCostOverStore, runViewOverStore, type ViewDeps } from "../store-view.js";
import { ID, isObject } from "../validate.js";
import type { RunCut } from "../run-cut.js";
import { teamsOf } from "../run-team-view.js";
import { runWakesOf } from "../run-wake-view.js";

export type ReadSources = Sources & Required<Pick<ViewDeps, "serverSecrets" | "signIns" | "keyEnv" | "statuses" | "recordings" | "artifactFile">>;

interface RunReadDeps {
  readonly readSources: ReadSources;
  readonly keptAnswers: Pick<KeptAnswers<ReadSources>, "read" | "placed">;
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
  traceOf(id: string, from?: ReadSources, unread?: () => void): Promise<RunTrace>;
  changesOf(id: string): Promise<RunChanges>;
  readonly log: ((line: string) => void) | undefined;
  /** A run's cut (run-cut.ts runCutValues), which its wake's reason is cut by. */
  runCut(runId: string): Promise<RunCut>;
  /** Runs are woken here (AGENTRUN_RUN_WAKES): a completed run that will wake says so. */
  readonly wakes?: boolean;
  /** This server asks a launch hook's host of a wake (runWakesOf). */
  readonly hooked?: boolean;
  /** Runs lead teams here (AGENTRUN_RUN_TEAMS): a run says how many workers it started, or whose it is. */
  readonly teams?: boolean;
}

export function runReadRoutes({
  readSources, keptAnswers, ctx, learning, learningShown, runReadDepsFor, needRun, graphOf,
  usageOf, exportView, exportBundle, scopedRollouts, rolloutsOf, traceOf, changesOf, log, runCut, wakes = false, hooked = false, teams = false,
}: RunReadDeps) {
  /** The run read's costs (A8, store-reads/learning.ts runAllInOverStore): `cost.usd` its own spend, the
   *  job's (its compile turn is learning's), null while unknown; what learning spent for it
   *  (`learning_usd`) and the two (`all_in_usd`), with what makes up `learning_usd` (`compile_usd`, `followup_usd`,
   *  `shadow_usd`, `check_usd`, `share_usd`): the figures the agent's cost page gives the run (learn/ledger.ts figuresOf, one formula).
   *  A cost known only as a bound keeps its bound, and all-in is unknown.
   *  `tools_usd`: the part of `usd` its paid tool calls cost (store-view.ts toolsUsdOverStore), read with `usd` at one
   *  moment (store-view.ts runCostOverStore). The bill excludes every non-billable usage line.
   *  An ended job can have an exact bill with absorbed unpriced calls (knownLinesOverStore)
   *  or with a matching bound entirely on excluded lines (billAtBound). While the run
   *  is at work, `atWork` supplies the deduction from the same snapshot as the total. */
  const allInViewOf = async (from: Store, runId: string, view: Record<string, unknown>, atWork?: number | null, checked?: CheckedReceipts): Promise<Record<string, unknown>> => {
    const cost = (view.cost ?? {}) as Partial<CostWords> & { repair?: string };
    const own = typeof cost.usd === "number" && cost.upper_bound !== true ? cost.usd : null;
    const unpriced = own === null && cost.upper_bound !== true && (cost as { repair?: unknown }).repair !== "pending" && typeof (cost as { unpriced?: unknown }).unpriced === "number";
    const bound = cost.upper_bound && typeof cost.usd === "number" && cost.repair !== "pending" ? { ...cost, usd: cost.usd } : undefined;
    const { all, tools_usd, absorbed_usd, known_lines, exactBill, exactKnownUsd } = await runCostOverStore(from, runId, own, atWork, unpriced, checked, bound);
    if (!all) return {};
    // Use the full bound to reserve room. Otherwise usd is the job's (its ledger row's, the same figure the cost series
    // gives): known as it answered even when its compile turn's cost is not; the row's while the run is at work.
    const { learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd } = all;
    const usd = cost.upper_bound === true ? cost.usd : all.usd;
    // Keep the whole hold reserved against learning room even if the bill excludes it.
    // Until the journal proves an exact bill, a bound is indivisible.
    const { billable_usd, usd: jobUsd } = exactBill ?? (cost.upper_bound
      ? { billable_usd: cost.usd ?? null, usd: null }
      : billableOfRead(usd, all.usd, absorbed_usd, known_lines));
    // The learning it spent under its own cap and key, split at that cap (learning-cost.ts learningSpendOf): what fit
    // after its job is billable, what went past it absorbed, the server's. The cap bounds the agent's work, never its
    // learning, so a caller bills `billable_usd` and never `absorbed_usd`. A bound on a billable charge leaves the split unknown.
    // `bill_usd` takes the job's `billable_usd` at most up to the cap: a cache miss can book the job alone past it.
    // An end whose cost or metrics its runner still reads again (`repair: "pending"`, runner/end-repair.ts) splits nothing
    // yet: what the repair writes may still move it, so its bill is held (null) until the repair lands, never $0.
    const capUsd = typeof (cost as { cap_usd?: unknown }).cap_usd === "number" ? (cost as { cap_usd: number }).cap_usd : null;
    const rate = rateOfLimits(runLimitsOf((cost as { limits?: unknown }).limits))?.(undefined);
    const held = (cost.upper_bound && exactBill === undefined) || cost.repair === "pending";
    const learning_spend = learningSpendOf({ capUsd, usd: held ? null : jobUsd, billableUsd: billable_usd, ...(rate !== undefined ? { rate } : {}), lines: { compile: compile_usd, followup: followup_usd, check: check_usd, shadow: shadow_usd } });
    // The view's own figure was known (the run's whole cost: its job and its compile turn together), but its end could
    // not split the job's part from learning's (a job request booked after its compile turn read the job's cost, reflect-
    // hook.ts), so `usd` reads null from the job's row: said in `unknown` (costunknown/2: `job_unsplit`), never a bare null.
    const unsplit = cost.upper_bound !== true && own !== null && all.usd === null && (cost as { unknown?: unknown }).unknown === undefined && (cost as { unpriced?: unknown }).unpriced === undefined ? { unknown: "job_unsplit" as const } : {};
    const display = { ...cost, usd: cost.upper_bound ? cost.usd : all.usd };
    if (exactBill !== undefined) {
      delete display.upper_bound;
      display.usd = null;
      if (exactKnownUsd !== undefined) display.so_far_usd = exactKnownUsd;
    }
    return { cost: { ...display, ...unsplit, tools_usd, billable_usd, learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd, learning_spend } };
  };

  /** A run as GET /v2/runs/{run_id} answers it, its links at `origin`; `readAgain` as runViewOverStore reads it. */
  const runRead = async (runId: string, origin: string, from: ReadSources = readSources, readAgain = true, steps?: EndedBuildSteps): Promise<Record<string, unknown> | undefined> => {
    steps?.next("view_ms");
    const read = await runViewOverStore(from.store, runId, { ...runReadDepsFor(origin, from), steps }, readAgain);
    if (!read) return undefined;
    const { view, absorbedAtWork, withheld } = read;
    steps?.next("computer_ms");
    const withComputer = { ...view, ...(await runComputerRead(from.store, runId, view, { context: ctx })) };
    // The cost's own journal belongs entirely to cost. The receipt and keeping the bytes count only in took_ms.
    steps?.next("cost_ms");
    const whole = { ...withComputer, ...(await allInViewOf(from.store, runId, view, absorbedAtWork, read.checked)) };
    steps?.next();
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

  /** `run` with why no runner has it yet (capacity.ts). Added to this read alone, never to the run's view: a create's
   *  answer, its replay and a kept answer are the same bytes whatever the runners do. Advice: a failed read says nothing. */
  async function withWaiting(run: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (run.claim || (run.status !== "queued" && run.status !== "working")) return run;
    const waiting = await waitingForRunner(readSources.store, String(run.run_id), Date.now() - Date.parse(String(run.updated_at))).catch(() => undefined);
    return waiting ? { ...run, waiting } : run;
  }

  /** The claims that held an ended or stopped run (`claim_history`), read afresh; undefined with no rows to say. */
  const claimsNow = async (run: Record<string, unknown>) => {
    const claims = await readSources.store.runAttempts.held(String(run.run_id));
    const at = (ms: number) => new Date(ms).toISOString();
    return claims.length ? { claim_history: claims.map((one) => ({ runner: one.runner, epoch: one.epoch, from: at(one.claimedAt), until: one.leftAt === null ? null : at(one.leftAt) })) } : undefined;
  };

  /** The wake a completed run has still to come, and the one it missed (run-wake-view.ts), added to this read alone, as withWaiting's. */
  const wakeNow = async (run: Record<string, unknown>) => (await runWakesOf(readSources.store, [run], runCut, hooked)).get(String(run.run_id));

  /** How many workers `run` leads, or whose it is (run-team-view.ts), added to this read alone: an ended lead's kept answer must not hold it,
   *  and a shared run's bundle, built from the view, never does. */
  const teamNow = async (run: Record<string, unknown>) => (teams ? (await teamsOf(readSources.store, [run])).get(String(run.run_id)) : undefined);

  /** Whether the read `run` shows it ended or stopped (a stopped run's `pending` says so, or that its model key was spent). */
  const atRest = (run: Record<string, unknown>) => run.poll_after_ms === 0 || ["stopped", "model_key_spent"].includes(String((run.pending as { kind?: unknown } | null | undefined)?.kind));

  async function getRun(res: ServerResponse, url: URL, id: string, origin: string, ended: boolean, trusted: boolean, showKeep: boolean, asker: Asker) {
    const steps = ended ? new EndedBuildSteps() : undefined;
    const kept_computer = showKeep ? await keptRead(readSources.store.settings, id).catch(() => void log?.("Could not read the kept computer.")) ?? undefined : undefined;
    const shape = url.searchParams.get("claims");
    if (shape !== null && shape !== "whole") throw new ApiError("bad_request", "claims is whole, or absent");
    // The run may have ended or stopped since `ended` was read; one at work pays no read for its claims.
    const claimsAsked = async (run: Record<string, unknown>) => (shape === "whole" && (ended || atRest(run)) ? await claimsNow(run) : undefined);
    let host_scope: HostScope | undefined;
    if (trusted) {
      const row = await readSources.store.runs.launch(id).catch(error => {
        if (!(error instanceof StoreLaunchMissing)) throw error;
        return undefined;
      });
      if (isObject(row?.body) && row.body.host_scope !== undefined) {
        host_scope = hostScopeOf(row.body.host_scope);
        if (!host_scope) throw new ApiError("unavailable", "The stored host scope is invalid.", { details: { reason: "invalid_host_scope" } });
      }
    }
    if (host_scope) {
      // A turn budget moves with each cut, so it is read live, never from kept answers.
      const usage = readSources.store.usageSnapshots;
      try {
        const head = await usage.head(id);
        if (head?.turnBudgetV1) {
          const run = await inPlace(id, ended, { ...asker, steps }, () => runRead(id, origin, readSources, true, steps));
          if (!run) throw new ApiError("not_found", `no run ${id}`);
          const cut = await usage.cut(id, head.sequence);
          const cost = run.cost as { cap_usd: number | null; limits?: unknown };
          const budgetCut = ended ? cut : cut.admission ?? cut;
          const current = Date.now() < Date.parse(budgetCut.validUntil) ? budgetCut : { ...cut, admission: undefined, complete: false };
          // A terminal answer is still readable while its fal cost is unknown. Report no budget from a partial cut.
          const budget = ended && run.poll_after_ms === 0 && current.falCostUnknown
            ? { host_scope: current.hostScope, turn_budget_unavailable: {
                reason: "fal_cost_unknown", turn_id: current.turnId, usage_sequence: current.sequence,
              } }
            : turnBudget(current, cost.cap_usd ?? undefined, runLimitsOf(cost.limits));
          if ((await usage.head(id))?.sequence !== head.sequence) throw usageUnavailable();
          return send(res, 200, { ...(await withWaiting(run)), kept_computer, ...budget, ...privateBudget(run.pending), ...(await teamNow(run)), ...(await claimsAsked(run)) });
        }
      } catch (error) {
        if (error instanceof UsageCutUnavailable) throw usageUnavailable();
        throw error;
      }
    }
    if (ended) {
      const kept = await keptAnswers.read(id, `run ${origin}`, async (from) => {
        const run = await runRead(id, origin, from, true, steps);
        if (!run) throw new ApiError("not_found", `no run ${id}`);
        return { body: run, final: run.poll_after_ms === 0 };
      }, { ...asker, steps });
      // The kept bytes are shared with delegated callers. Add scope only to this response.
      const wake = wakes && (await wakeNow(JSON.parse(kept.toString()) as Record<string, unknown>));
      const team = teams ? await teamNow(JSON.parse(kept.toString()) as Record<string, unknown>) : undefined;
      const claims = shape === "whole" ? await claimsAsked(JSON.parse(kept.toString()) as Record<string, unknown>) : undefined;
      if (!kept_computer && !host_scope && !wake && !team && !claims) return sendJson(res, 200, kept);
      return send(res, 200, { ...JSON.parse(kept.toString()), kept_computer, ...(host_scope ? { host_scope } : {}), ...(wake || {}), ...team, ...claims });
    }
    const read = await runRead(id, origin);
    if (!read) throw new ApiError("not_found", `no run ${id}`);
    const wake = wakes && (await wakeNow(read));
    const run = { ...(await withWaiting(read)), kept_computer, ...(wake || {}), ...(await teamNow(read)), ...(await claimsAsked(read)) };
    return send(res, 200, host_scope ? { ...run, host_scope } : run);
  }

  /** Read afresh each time, from no kept answer: it is small, and a recording grows while its run goes. */
  async function listRunRecordings(res: ServerResponse, id: string) {
    const read = ID.test(id) ? await runRecordings(readSources.store, id, { recordings: readSources.recordings, cut: runCut, purged: purgedRun }) : undefined;
    if (!read) throw new ApiError("not_found", `no run ${id}`);
    res.setHeader("cache-control", "no-store");
    return send(res, 200, read);
  }

  /** `build`, which reads run `id`'s whole journal: of an ended run, in its place (ended-builds.ts). */
  const inPlace = <T>(id: string, ended: boolean, asker: Asker, build: () => Promise<T>): Promise<T> => (ended ? keptAnswers.placed(id, build, asker) : build());

  async function getRunGraph(res: ServerResponse, id: string, ended: boolean, asker: Asker) {
    // The workflow run's graph from its journal over the store (run-reads-over-store): an agentic run has none (404),
    // a run whose output is withheld is refused (403), as the route refused it.
    return send(res, 200, await inPlace(id, ended, asker, async () => (await needRun(id), graphOf(id))));
  }

  async function getRunUsage(res: ServerResponse, id: string, ended: boolean, asker: Asker) {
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
    }, asker));
  }

  async function getRunExport(res: ServerResponse, id: string, url: URL, ended: boolean, asker: Asker) {
    const origin = exportView();
    let bundle: { body: string };
    let found = false;
    // Its scrubs run in the export worker (export-pool.ts exportOffLoop), never on this loop: a large run's took 58 s.
    try {
      bundle = await inPlace(id, ended, asker, async () => {
        await needRun(id);
        const restore = restoreIdsOf(url);
        found = true;
        return exportBundle(id, origin, restore);
      });
    } catch (error) {
      if (error instanceof ApiError || !found) throw error;
      // Fails closed: a scrub that failed, a read-back that found a value, or anything else that threw while the
      // bundle was made. Not one byte of it: a 500 with an empty body. The log names why (what threw by its class),
      // never a word of the run. A scrub past its budget is no failure here: 413 export_too_large, an ApiError.
      log?.(logLine("export_failed", { run: id, why: error instanceof ExportFailed ? error.message : (error as Error)?.name ?? "error", level: "error" }));
      res.writeHead(500, { "cache-control": "no-store", "content-length": "0" });
      return void res.end();
    }
    return sendJson(res, 200, bundle.body, { "content-length": String(Buffer.byteLength(bundle.body)) });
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

  async function getRunTrace(res: ServerResponse, id: string, ended: boolean, asker: Asker) {
    // The run's spans over its served Timeline rows and its journal (run-trace.ts): cut by the run's one cut, as its
    // Timeline is; a run withheld is refused (403), as its graph is.
    // Routing already checked workspace and purge, at every request, a kept trace's too.
    if (!ended) {
      await needRun(id);
      return send(res, 200, await traceOf(id));
    }
    return sendJson(res, 200, await keptAnswers.read(id, "trace", async (from) => {
      await needRun(id);
      let whole = true;
      const trace = await traceOf(id, from, () => void (whole = false));
      return { body: trace, final: whole };
    }, asker));
  }

  async function getRunChanges(res: ServerResponse, id: string, ended: boolean, asker: Asker) {
    // Over the run's served Timeline rows (run-changes.ts), so cut by its one cut; a run withheld is refused (403).
    return send(res, 200, await inPlace(id, ended, asker, async () => (await needRun(id), changesOf(id))));
  }

  return { runRead, getRun, getRunGraph, getRunUsage, getRunExport, listRollouts, listRunRollouts, listRunRecordings, getRunTrace, getRunChanges };
}
